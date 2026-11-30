use crate::backup;
use crate::db::Database;
use crate::models::{
    BackupResult, Note, Notebook, PortableInfo, RemoteBackupEntry, WebDavConfig, WorkspaceSnapshot,
};
use crate::portable::PortableState;
use crate::webdav;
use chrono::Local;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::State;

#[tauri::command]
pub fn get_portable_info(portable: State<'_, PortableState>) -> PortableInfo {
    portable.info()
}

#[tauri::command]
pub fn load_app_settings(portable: State<'_, PortableState>) -> Result<String, String> {
    portable.load_settings()
}

#[tauri::command]
pub fn save_app_settings(
    portable: State<'_, PortableState>,
    settings_json: String,
) -> Result<(), String> {
    portable.save_settings(&settings_json)
}

#[tauri::command]
pub fn set_close_to_tray(portable: State<'_, PortableState>, enabled: bool) {
    portable.set_close_to_tray(enabled);
}

#[tauri::command]
pub fn get_workspace(db: State<'_, Database>) -> Result<WorkspaceSnapshot, String> {
    db.export_snapshot()
}

#[tauri::command]
pub fn get_db_size(db: State<'_, Database>) -> u64 {
    db.db_size_bytes()
}

#[tauri::command]
pub fn import_snapshot(
    db: State<'_, Database>,
    snapshot: WorkspaceSnapshot,
) -> Result<WorkspaceSnapshot, String> {
    db.import_snapshot(&snapshot)?;
    db.export_snapshot()
}

#[tauri::command]
pub fn save_notebook(db: State<'_, Database>, notebook: Notebook) -> Result<(), String> {
    db.upsert_notebook(&notebook)
}

#[tauri::command]
pub fn save_notebooks_batch(
    db: State<'_, Database>,
    notebooks: Vec<Notebook>,
) -> Result<(), String> {
    db.upsert_notebooks_batch(&notebooks)
}

#[tauri::command]
pub fn delete_notebook(
    db: State<'_, Database>,
    id: String,
    fallback_notebook_id: Option<String>,
) -> Result<(), String> {
    db.delete_notebook(&id, fallback_notebook_id.as_deref())
}

#[tauri::command]
pub fn save_note(db: State<'_, Database>, note: Note) -> Result<(), String> {
    db.upsert_note(&note)
}

#[tauri::command]
pub fn save_notes_batch(db: State<'_, Database>, notes: Vec<Note>) -> Result<(), String> {
    db.upsert_notes_batch(&notes)
}

#[tauri::command]
pub fn delete_note_permanently(db: State<'_, Database>, id: String) -> Result<(), String> {
    db.delete_note_permanently(&id)
}

#[tauri::command]
pub fn empty_trash(db: State<'_, Database>) -> Result<usize, String> {
    db.empty_trash()
}

#[tauri::command]
pub fn search_notes(db: State<'_, Database>, query: String) -> Result<Vec<Note>, String> {
    db.search_notes(&query)
}

#[tauri::command]
pub fn search_note_ids(db: State<'_, Database>, query: String) -> Result<Vec<String>, String> {
    db.search_note_ids(&query)
}

/// 使用 Tauri 2 零拷贝二进制 IPC 返回 ZIP 字节流，避免 JSON 整数数组序列化带来的内存膨胀
#[tauri::command]
pub async fn export_zip_archive(db: State<'_, Database>) -> Result<Response, String> {
    let snap = db.export_snapshot()?;
    let bytes = tauri::async_runtime::spawn_blocking(move || backup::create_zip_bytes(&snap))
        .await
        .map_err(|e| format!("任务执行异常: {e}"))??;
    Ok(Response::new(bytes))
}

/// 使用 Tauri 2 原始二进制请求体零拷贝接收 ZIP 数据（同步命令确保 Request<'_> 生命周期严格合法）
#[tauri::command]
pub fn import_zip_archive(
    db: State<'_, Database>,
    request: Request<'_>,
) -> Result<WorkspaceSnapshot, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(data) => data.as_slice(),
        InvokeBody::Json(_) => return Err("导入 ZIP 归档需要原始二进制数据".to_string()),
    };
    let snap = backup::parse_zip_bytes(bytes)?;
    db.import_snapshot(&snap)?;
    db.export_snapshot()
}

#[tauri::command]
pub async fn test_webdav(config: WebDavConfig) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || webdav::test_connection(&config))
        .await
        .map_err(|e| format!("任务执行异常: {e}"))?
}

#[tauri::command]
pub async fn webdav_backup_now(
    db: State<'_, Database>,
    config: WebDavConfig,
) -> Result<BackupResult, String> {
    let snap = db.export_snapshot()?;
    let note_count = snap.notes.len();
    let notebook_count = snap.notebooks.len();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = backup::create_zip_bytes(&snap)?;
        let filename = format!("kelonote-backup-{}.zip", Local::now().format("%Y%m%d-%H%M%S"));
        let compressed_bytes = bytes.len();
        let url = webdav::upload_zip(&config, &filename, bytes)?;
        Ok(BackupResult {
            filename,
            note_count,
            notebook_count,
            compressed_bytes,
            location: url,
        })
    })
    .await
    .map_err(|e| format!("任务执行异常: {e}"))?
}

#[tauri::command]
pub async fn webdav_list_backups(config: WebDavConfig) -> Result<Vec<RemoteBackupEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || webdav::list_backups(&config))
        .await
        .map_err(|e| format!("任务执行异常: {e}"))?
}

#[tauri::command]
pub async fn webdav_restore_backup(
    db: State<'_, Database>,
    config: WebDavConfig,
    filename: String,
) -> Result<WorkspaceSnapshot, String> {
    let snap = tauri::async_runtime::spawn_blocking(move || {
        let bytes = webdav::download_zip(&config, &filename)?;
        backup::parse_zip_bytes(&bytes)
    })
    .await
    .map_err(|e| format!("任务执行异常: {e}"))??;
    db.import_snapshot(&snap)?;
    db.export_snapshot()
}

#[tauri::command]
pub async fn webdav_delete_backup(config: WebDavConfig, filename: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || webdav::delete_zip(&config, &filename))
        .await
        .map_err(|e| format!("任务执行异常: {e}"))?
}
