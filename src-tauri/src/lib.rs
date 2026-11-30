mod backup;
mod commands;
mod db;
mod models;
mod portable;
mod webdav;

use db::Database;
use portable::PortableState;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 绿色便携模式：在 WebView2 初始化前将其缓存/配置目录重定向至程序同级 data/webview2
    portable::configure_portable_webview_env();

    tauri::Builder::default()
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
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_portable_info,
            commands::load_app_settings,
            commands::save_app_settings,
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
