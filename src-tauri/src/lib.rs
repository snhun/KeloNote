mod backup;
mod commands;
mod db;
mod models;
mod webdav;

use db::Database;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let app_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("解析应用数据目录失败: {e}"))?;
            let db_path = app_dir.join("kelonote.sqlite3");
            let database = Database::open(&db_path)?;
            app.manage(database);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_workspace,
            commands::get_db_size,
            commands::import_snapshot,
            commands::save_notebook,
            commands::delete_notebook,
            commands::save_note,
            commands::save_notes_batch,
            commands::delete_note_permanently,
            commands::empty_trash,
            commands::search_notes,
            commands::export_zip_archive,
            commands::import_zip_archive,
            commands::test_webdav,
            commands::webdav_backup_now,
            commands::webdav_list_backups,
            commands::webdav_restore_backup,
            commands::webdav_delete_backup
        ])
        .run(tauri::generate_context!())
        .expect("error while running KeloNote");
}
