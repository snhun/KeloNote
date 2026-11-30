use crate::models::PortableInfo;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const MAX_SETTINGS_BYTES: usize = 1024 * 1024; // 1 MiB 配置文件体积上限

/// 运行时绿色便携路径与配置状态（所有数据默认存放在程序同级 `data/` 目录内）
pub struct PortableState {
    pub data_dir: PathBuf,
    pub is_portable: bool,
    settings_lock: Mutex<()>,
}

impl PortableState {
    pub fn new(data_dir: PathBuf, is_portable: bool) -> Self {
        Self {
            data_dir,
            is_portable,
            settings_lock: Mutex::new(()),
        }
    }

    pub fn info(&self) -> PortableInfo {
        PortableInfo {
            data_dir: self.data_dir.to_string_lossy().into_owned(),
            is_portable: self.is_portable,
        }
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("kelonote.sqlite3")
    }

    pub fn settings_path(&self) -> PathBuf {
        self.data_dir.join("settings.json")
    }

    pub fn load_settings(&self) -> Result<String, String> {
        let _guard = self
            .settings_lock
            .lock()
            .map_err(|_| "配置锁异常，请重试".to_string())?;
        let path = self.settings_path();
        if !path.exists() {
            return Ok("{}".to_string());
        }
        let meta =
            std::fs::metadata(&path).map_err(|e| format!("读取本地配置文件信息失败: {e}"))?;
        if meta.len() > MAX_SETTINGS_BYTES as u64 {
            return Err("本地配置文件体积异常，超过安全限制 (1 MB)".to_string());
        }
        std::fs::read_to_string(&path).map_err(|e| format!("读取本地配置文件失败: {e}"))
    }

    pub fn save_settings(&self, json_str: &str) -> Result<(), String> {
        if json_str.len() > MAX_SETTINGS_BYTES {
            return Err("配置文件体积超过安全限制 (1 MB)".to_string());
        }
        // 校验 JSON 合法性，防止损坏配置文件
        serde_json::from_str::<serde_json::Value>(json_str)
            .map_err(|e| format!("配置 JSON 格式无效: {e}"))?;

        let _guard = self
            .settings_lock
            .lock()
            .map_err(|_| "配置锁异常，请重试".to_string())?;
        std::fs::create_dir_all(&self.data_dir)
            .map_err(|e| format!("创建数据目录失败: {e}"))?;

        let path = self.settings_path();
        let tmp_path = path.with_extension(format!("json.{}.tmp", std::process::id()));
        std::fs::write(&tmp_path, json_str.as_bytes())
            .map_err(|e| format!("写入临时配置文件失败: {e}"))?;
        restrict_owner_only_permissions(&tmp_path);
        if std::fs::rename(&tmp_path, &path).is_err() {
            // Windows 下目标文件存在时 rename 可能失败，降级为直接覆写并清理临时文件
            let write_res = std::fs::write(&path, json_str.as_bytes())
                .map_err(|e| format!("保存配置文件失败: {e}"));
            let _ = std::fs::remove_file(&tmp_path);
            write_res?;
            restrict_owner_only_permissions(&path);
        }
        Ok(())
    }
}


#[cfg(unix)]
fn restrict_owner_only_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_owner_only_permissions(_path: &Path) {}

/// 解析程序所在便携根目录（兼容 Windows exe、macOS .app 包外层目录、Linux AppImage 同级目录）
pub fn resolve_portable_base_dir() -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    if let Ok(appimage) = std::env::var("APPIMAGE") {
        let p = PathBuf::from(appimage);
        if let Some(parent) = p.parent() {
            if !parent.as_os_str().is_empty() {
                return Some(parent.to_path_buf());
            }
        }
    }

    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?.to_path_buf();

    #[cfg(target_os = "macos")]
    {
        // .../KeloNote.app/Contents/MacOS/kelonote -> 取 KeloNote.app 所在目录
        if let Some(bundle_parent) = macos_app_bundle_parent(&exe_dir) {
            return Some(bundle_parent);
        }
    }

    Some(exe_dir)
}

#[cfg(any(target_os = "macos", test))]
fn macos_app_bundle_parent(exe_dir: &Path) -> Option<PathBuf> {
    if exe_dir.file_name().and_then(|s| s.to_str()) != Some("MacOS") {
        return None;
    }
    let contents = exe_dir.parent()?;
    if contents.file_name().and_then(|s| s.to_str()) != Some("Contents") {
        return None;
    }
    let app_bundle = contents.parent()?;
    if app_bundle.extension().and_then(|s| s.to_str()) != Some("app") {
        return None;
    }
    app_bundle.parent().map(Path::to_path_buf)
}

/// 探测指定目录是否可创建且可写入（使用进程 PID 隔离探测文件，避免多实例并发启动竞争）
pub fn is_dir_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".kelonote_write_probe_{}", std::process::id()));
    if std::fs::write(&probe, b"ok").is_ok() {
        let _ = std::fs::remove_file(&probe);
        true
    } else {
        false
    }
}

/// 优先返回 `<程序目录>/data`；若程序目录只读则安全降级为系统应用数据目录
pub fn resolve_data_dir(fallback_dir: PathBuf) -> (PathBuf, bool) {
    if let Some(base) = resolve_portable_base_dir() {
        let portable_data = base.join("data");
        if is_dir_writable(&portable_data) {
            return (portable_data, true);
        }
    }
    let _ = std::fs::create_dir_all(&fallback_dir);
    (fallback_dir, false)
}

/// 在 Tauri/WebView2 初始化前配置 Windows WebView2 便携缓存目录（以及可选的离线 Fixed Runtime）
pub fn configure_portable_webview_env() {
    #[cfg(target_os = "windows")]
    if let Some(base) = resolve_portable_base_dir() {
        let portable_data = base.join("data");
        if is_dir_writable(&portable_data) {
            if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_none() {
                let webview_dir = portable_data.join("webview2");
                if std::fs::create_dir_all(&webview_dir).is_ok() {
                    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &webview_dir);
                }
            }
            // 若程序同级放置了 WebView2 Fixed Version 运行时目录，则自动优先使用
            if std::env::var_os("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER").is_none() {
                let runtime_dir = base.join("WebView2Runtime");
                if runtime_dir.join("msedgewebview2.exe").is_file() {
                    std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", &runtime_dir);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_macos_bundle_parent_detection() {
        let p = Path::new("/Users/me/Portable/KeloNote.app/Contents/MacOS");
        assert_eq!(
            macos_app_bundle_parent(p),
            Some(PathBuf::from("/Users/me/Portable"))
        );
        let non_bundle = Path::new("/Users/me/Portable/bin");
        assert_eq!(macos_app_bundle_parent(non_bundle), None);
    }

    #[test]
    fn test_settings_roundtrip_and_writable_probe() {
        let dir = std::env::temp_dir().join(format!(
            "kelonote_portable_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(is_dir_writable(&dir));
        let state = PortableState::new(dir.clone(), true);
        assert_eq!(state.load_settings().unwrap(), "{}");
        assert!(state.save_settings("not json").is_err());

        let sample = r#"{"theme":"dark","prefs":{"viewMode":"split"}}"#;
        state.save_settings(sample).unwrap();
        assert_eq!(state.load_settings().unwrap(), sample);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
