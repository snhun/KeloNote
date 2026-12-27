mod backup;
mod commands;
mod db;
mod models;
mod portable;
mod webdav;

use db::Database;
use portable::PortableState;
use tauri::Manager;

#[cfg(desktop)]
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[cfg(desktop)]
fn setup_system_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show_item = MenuItem::with_id(app, "tray_show", "显示 KeloNote", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "tray_quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("kelonote-tray")
        .tooltip("KeloNote · 柯洛笔记")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray_show" => show_main_window(app),
            "tray_quit" => {
                if let Some(db) = app.try_state::<Database>() {
                    db.checkpoint();
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 绿色便携模式：在 WebView2 初始化前将其缓存/配置目录重定向至程序同级 data/webview2
    portable::configure_portable_webview_env();

    // 桌面端单实例保护（必须作为首个插件注册）：重复启动时自动唤起并聚焦已有后台/托盘窗口
    #[cfg(desktop)]
    let builder = tauri::Builder::default().plugin(tauri_plugin_single_instance::init(
        |app, _args, _cwd| {
            show_main_window(app);
        },
    ));
    #[cfg(not(desktop))]
    let builder = tauri::Builder::default();

    let builder = builder
        .setup(|app| {
            let fallback_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("解析应用数据目录失败: {e}"))?;
            let (data_dir, is_portable) = portable::resolve_data_dir(fallback_dir);
            let portable_state = PortableState::new(data_dir, is_portable);
            let db_path = portable_state.db_path();
            let database = Database::open(&db_path)?;
            app.manage(portable_state);
            app.manage(database);

            #[cfg(desktop)]
            if let Err(err) = setup_system_tray(app) {
                eprintln!("初始化系统托盘失败（已安全忽略）: {err}");
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_portable_info,
            commands::load_app_settings,
            commands::save_app_settings,
            commands::set_close_to_tray,
            commands::get_workspace,
            commands::get_db_size,
            commands::import_snapshot,
            commands::save_notebook,
            commands::save_notebooks_batch,
            commands::delete_notebook,
            commands::save_note,
            commands::save_notes_batch,
            commands::delete_note_permanently,
            commands::empty_trash,
            commands::search_note_ids,
            commands::export_zip_archive,
            commands::import_zip_archive,
            commands::test_webdav,
            commands::webdav_backup_now,
            commands::webdav_list_backups,
            commands::webdav_restore_backup,
            commands::webdav_delete_backup
        ]);

    #[cfg(desktop)]
    let builder = builder.on_window_event(|window, event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            let close_to_tray = window
                .try_state::<PortableState>()
                .map(|p| p.close_to_tray())
                .unwrap_or(false);
            if close_to_tray {
                if let Some(db) = window.try_state::<Database>() {
                    db.checkpoint_passive();
                }
                api.prevent_close();
                let _ = window.hide();
            } else if let Some(db) = window.try_state::<Database>() {
                db.checkpoint();
            }
        }
    });

    builder
        .run(tauri::generate_context!())
        .expect("error while running KeloNote");
}
