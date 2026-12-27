use crate::models::{Note, Notebook, WorkspaceSnapshot};
use chrono::Utc;
use rusqlite::{params, Connection};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

const SCHEMA_VERSION: i64 = 4;

pub struct Database {
    conn: Mutex<Connection>,
    db_path: Option<PathBuf>,
}

impl Drop for Database {
    fn drop(&mut self) {
        self.checkpoint();
    }
}

impl Database {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败: {e}"))?;
        }
        let conn = Connection::open(path).map_err(|e| format!("打开 SQLite 失败: {e}"))?;
        Self::init_connection(conn, Some(path.to_path_buf()))
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, String> {
        let conn =
            Connection::open_in_memory().map_err(|e| format!("打开内存 SQLite 失败: {e}"))?;
        Self::init_connection(conn, None)
    }

    fn init_connection(conn: Connection, db_path: Option<PathBuf>) -> Result<Self, String> {
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA temp_store = MEMORY;
            PRAGMA cache_size = -2000;
            PRAGMA busy_timeout = 5000;
            PRAGMA wal_autocheckpoint = 400;
            PRAGMA journal_size_limit = 4194304;
            PRAGMA mmap_size = 16777216;
            ",
        )
        .map_err(|e| format!("初始化 SQLite PRAGMA 失败: {e}"))?;

        let db = Self {
            conn: Mutex::new(conn),
            db_path,
        };
        db.migrate()?;
        Ok(db)
    }

    /// 返回 SQLite 数据库文件（含 WAL）的真实磁盘占用字节数
    pub fn db_size_bytes(&self) -> u64 {
        let Some(ref path) = self.db_path else {
            return 0;
        };
        let mut total = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        let mut wal_os = path.as_os_str().to_os_string();
        wal_os.push("-wal");
        if let Ok(meta) = std::fs::metadata(PathBuf::from(wal_os)) {
            total = total.saturating_add(meta.len());
        }
        total
    }

    /// 轻量级非阻塞 WAL 刷盘（用于最小化到托盘等高频场景，避免阻塞 UI 线程）
    #[cfg(any(desktop, test))]
    pub fn checkpoint_passive(&self) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
        }
    }

    /// 主动优化查询计划并刷盘截断 WAL，确保绿色便携模式下主数据库文件自包含
    pub fn checkpoint(&self) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute_batch("PRAGMA optimize; PRAGMA incremental_vacuum(100); PRAGMA wal_checkpoint(TRUNCATE);");
        }
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>, String> {
        self.conn
            .lock()
            .map_err(|_| "数据库锁异常，请重试".to_string())
    }

    fn migrate(&self) -> Result<(), String> {
        let mut conn = self.lock()?;
        let current_version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap_or(0);

        if current_version >= SCHEMA_VERSION {
            return Ok(());
        }

        // v3 -> v4 轻量增量迁移：仅补充父级笔记本索引，无需重建 FTS5 全文表
        if current_version == 3 {
            let tx = conn
                .transaction()
                .map_err(|e| format!("开启迁移事务失败: {e}"))?;
            tx.execute_batch("CREATE INDEX IF NOT EXISTS idx_notebooks_parent ON notebooks(parent_id);")
                .map_err(|e| format!("数据库迁移失败: {e}"))?;
            tx.pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(|e| format!("更新数据库版本号失败: {e}"))?;
            tx.commit().map_err(|e| format!("提交迁移事务失败: {e}"))?;
            return Ok(());
        }

        // 仅在全新数据库建表前启用增量空间回收，避免大库全量 VACUUM 阻塞
        if current_version == 0 {
            let _ = conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL;");
        }

        let tx = conn
            .transaction()
            .map_err(|e| format!("开启迁移事务失败: {e}"))?;
        tx.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS notebooks (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                parent_id TEXT,
                icon TEXT NOT NULL DEFAULT '📁',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS notes (
                id TEXT PRIMARY KEY,
                notebook_id TEXT NOT NULL,
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                is_todo INTEGER NOT NULL DEFAULT 0,
                todo_completed INTEGER NOT NULL DEFAULT 0,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                is_trashed INTEGER NOT NULL DEFAULT 0,
                tags_json TEXT NOT NULL DEFAULT '[]',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                FOREIGN KEY (notebook_id) REFERENCES notebooks(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_notebooks_parent ON notebooks(parent_id);
            CREATE INDEX IF NOT EXISTS idx_notes_notebook ON notes(notebook_id);
            CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(is_trashed, is_pinned DESC, updated_at DESC);

            -- v3: 使用 rowid 对齐 notes.rowid 的 FTS5 表，将单条更新/删除从 O(N) 扫描优化为 O(log N)
            DROP TABLE IF EXISTS notes_fts;
            CREATE VIRTUAL TABLE notes_fts USING fts5(
                title,
                body,
                tags,
                tokenize = 'unicode61'
            );
            ",
        )
        .map_err(|e| format!("数据库迁移失败: {e}"))?;

        // 流式按 notes.rowid 重建 FTS5 索引，避免大库一次性载入全部笔记造成内存峰值
        {
            let mut sel = tx
                .prepare("SELECT rowid, title, body, tags_json FROM notes")
                .map_err(|e| e.to_string())?;
            let mut fts_stmt = tx
                .prepare("INSERT INTO notes_fts (rowid, title, body, tags) VALUES (?1, ?2, ?3, ?4)")
                .map_err(|e| e.to_string())?;
            let mut rows = sel.query([]).map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let rowid: i64 = row.get(0).map_err(|e| e.to_string())?;
                let title: String = row.get(1).map_err(|e| e.to_string())?;
                let body: String = row.get(2).map_err(|e| e.to_string())?;
                let tags_raw: String = row.get(3).map_err(|e| e.to_string())?;
                let tags_joined = if tags_raw == "[]" || tags_raw.is_empty() {
                    String::new()
                } else {
                    serde_json::from_str::<Vec<String>>(&tags_raw)
                        .unwrap_or_default()
                        .join(" ")
                };
                let body_for_fts = Self::strip_inline_data_images(&body);
                fts_stmt
                    .execute(params![rowid, title, body_for_fts.as_ref(), tags_joined])
                    .map_err(|e| e.to_string())?;
            }
        }

        tx.pragma_update(None, "user_version", SCHEMA_VERSION)
            .map_err(|e| format!("更新数据库版本号失败: {e}"))?;
        tx.commit().map_err(|e| format!("提交迁移事务失败: {e}"))?;
        Ok(())
    }

    fn list_notebooks_conn(conn: &Connection) -> Result<Vec<Notebook>, String> {
        let mut stmt = conn
            .prepare_cached(
                "SELECT id, title, parent_id, icon, created_at, updated_at
                 FROM notebooks ORDER BY created_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(Notebook {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    parent_id: row.get(2)?,
                    icon: row.get(3)?,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    fn list_notebook_parents_conn(
        conn: &Connection,
    ) -> Result<HashMap<String, Option<String>>, String> {
        let mut stmt = conn
            .prepare_cached("SELECT id, parent_id FROM notebooks")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<HashMap<_, _>, _>>()
            .map_err(|e| e.to_string())
    }

    fn list_notes_conn(conn: &Connection) -> Result<Vec<Note>, String> {
        let mut stmt = conn
            .prepare_cached(
                "SELECT id, notebook_id, title, body, is_todo, todo_completed,
                        is_pinned, is_trashed, tags_json, created_at, updated_at
                 FROM notes ORDER BY is_pinned DESC, updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::map_note_row)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    /// 剔除正文中的内联 Base64 图片载荷，避免污染 FTS5 倒排索引、膨胀数据库体积或导致检索误命中
    fn strip_inline_data_images(input: &str) -> Cow<'_, str> {
        if !input.contains("data:image/") {
            return Cow::Borrowed(input);
        }
        let mut out = String::with_capacity(input.len().min(4096));
        let mut rest = input;
        while let Some(pos) = rest.find("data:image/") {
            out.push_str(&rest[..pos]);
            let after = &rest[pos..];
            let mime_start = "data:image/".len();
            let matched_end = after[mime_start..].find(";base64,").and_then(|rel_b64| {
                if rel_b64 == 0 || rel_b64 > 32 {
                    return None;
                }
                let mime_bytes = &after.as_bytes()[mime_start..mime_start + rel_b64];
                if !mime_bytes
                    .iter()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'))
                {
                    return None;
                }
                let payload_start = mime_start + rel_b64 + ";base64,".len();
                let bytes = after.as_bytes();
                let mut end = payload_start;
                while end < bytes.len() {
                    let b = bytes[end];
                    if b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=') {
                        end += 1;
                    } else {
                        break;
                    }
                }
                Some(end)
            });
            if let Some(end) = matched_end {
                rest = &after[end..];
            } else {
                out.push_str("data:image/");
                rest = &after[mime_start..];
            }
        }
        out.push_str(rest);
        Cow::Owned(out)
    }

    /// 清理并去重标签（保留原始顺序）
    fn normalize_tags(tags: &[String]) -> Vec<String> {
        let mut seen = HashSet::with_capacity(tags.len());
        let mut cleaned = Vec::with_capacity(tags.len());
        for t in tags {
            let trimmed = t.trim().trim_start_matches('#').trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                cleaned.push(trimmed.to_string());
            }
        }
        cleaned
    }

    /// 检查将 `id` 的父级设置为 `candidate_parent` 是否会产生环状引用
    fn would_create_cycle(
        parent_map: &HashMap<String, Option<String>>,
        id: &str,
        candidate_parent: &str,
    ) -> bool {
        let mut cursor = Some(candidate_parent);
        let mut visited = HashSet::new();
        while let Some(curr) = cursor {
            if curr == id || !visited.insert(curr) {
                return true;
            }
            cursor = parent_map.get(curr).and_then(|p| p.as_deref());
        }
        false
    }

    pub fn upsert_notebook(&self, nb: &Notebook) -> Result<(), String> {
        if nb.id.trim().is_empty() {
            return Err("笔记本 ID 不能为空".to_string());
        }
        let conn = self.lock()?;
        let parent_map = Self::list_notebook_parents_conn(&conn)?;

        let mut clean_nb = nb.clone();
        if clean_nb.title.trim().is_empty() {
            clean_nb.title = "未命名笔记本".to_string();
        }
        if clean_nb.icon.trim().is_empty() {
            clean_nb.icon = "📁".to_string();
        }
        if let Some(ref pid) = clean_nb.parent_id {
            if !parent_map.contains_key(pid)
                || Self::would_create_cycle(&parent_map, &clean_nb.id, pid)
            {
                clean_nb.parent_id = None;
            }
        }
        Self::upsert_notebook_conn(&conn, &clean_nb).map_err(|e| e.to_string())
    }

    /// 单事务批量写入笔记本（含环状层级检测），消除目录树导入时的 N 次 IPC 与事务开销
    pub fn upsert_notebooks_batch(&self, notebooks: &[Notebook]) -> Result<(), String> {
        if notebooks.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut parent_map = Self::list_notebook_parents_conn(&tx)?;
        for nb in notebooks {
            if !nb.id.trim().is_empty() {
                parent_map.insert(nb.id.clone(), nb.parent_id.clone());
            }
        }
        for nb in notebooks {
            if nb.id.trim().is_empty() {
                continue;
            }
            let mut clean_nb = nb.clone();
            if clean_nb.title.trim().is_empty() {
                clean_nb.title = "未命名笔记本".to_string();
            }
            if clean_nb.icon.trim().is_empty() {
                clean_nb.icon = "📁".to_string();
            }
            if let Some(ref pid) = clean_nb.parent_id {
                if pid == &clean_nb.id
                    || !parent_map.contains_key(pid)
                    || Self::would_create_cycle(&parent_map, &clean_nb.id, pid)
                {
                    clean_nb.parent_id = None;
                }
            }
            parent_map.insert(clean_nb.id.clone(), clean_nb.parent_id.clone());
            Self::upsert_notebook_conn(&tx, &clean_nb).map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    }

    fn upsert_notebook_conn(conn: &Connection, nb: &Notebook) -> rusqlite::Result<()> {
        let safe_parent = nb.parent_id.as_deref().filter(|p| *p != nb.id);
        let mut stmt = conn.prepare_cached(
            "INSERT INTO notebooks (id, title, parent_id, icon, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title,
               parent_id = excluded.parent_id,
               icon = excluded.icon,
               updated_at = excluded.updated_at",
        )?;
        stmt.execute(params![
            nb.id,
            nb.title,
            safe_parent,
            nb.icon,
            nb.created_at,
            nb.updated_at
        ])?;
        Ok(())
    }

    /// 安全删除笔记本：在事务中迁移笔记并将子笔记本提升到被删节点的父级，避免数据丢失与层级断裂
    pub fn delete_notebook(
        &self,
        id: &str,
        fallback_notebook_id: Option<&str>,
    ) -> Result<(), String> {
        if id.trim().is_empty() {
            return Err("笔记本 ID 不能为空".to_string());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        // 获取被删除笔记本的父级，用于平滑提升子笔记本
        let parent_of_deleted: Option<String> = tx
            .query_row(
                "SELECT parent_id FROM notebooks WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .ok()
            .flatten()
            .filter(|p: &String| p != id);

        // 校验 fallback_notebook_id 是否真实存在；若调用方明确请求迁移但目标已失效，自动回退至首个剩余笔记本防止误删数据
        let valid_fallback: Option<String> = match fallback_notebook_id {
            Some(f) => {
                let requested = if f != id {
                    let exists: bool = tx
                        .query_row(
                            "SELECT EXISTS(SELECT 1 FROM notebooks WHERE id = ?1)",
                            params![f],
                            |row| row.get(0),
                        )
                        .unwrap_or(false);
                    if exists {
                        Some(f.to_string())
                    } else {
                        None
                    }
                } else {
                    None
                };
                requested.or_else(|| {
                    tx.query_row(
                        "SELECT id FROM notebooks WHERE id != ?1 ORDER BY created_at ASC LIMIT 1",
                        params![id],
                        |row| row.get::<_, String>(0),
                    )
                    .ok()
                })
            }
            None => None,
        };

        if let Some(ref fallback) = valid_fallback {
            tx.execute(
                "UPDATE notes SET notebook_id = ?1 WHERE notebook_id = ?2",
                params![fallback, id],
            )
            .map_err(|e| e.to_string())?;
        } else {
            tx.execute(
                "DELETE FROM notes_fts WHERE rowid IN (SELECT rowid FROM notes WHERE notebook_id = ?1)",
                params![id],
            )
            .map_err(|e| e.to_string())?;
        }

        tx.execute(
            "UPDATE notebooks SET parent_id = ?1 WHERE parent_id = ?2",
            params![parent_of_deleted, id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM notebooks WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn upsert_note(&self, note: &Note) -> Result<(), String> {
        if note.id.trim().is_empty() {
            return Err("笔记 ID 不能为空".to_string());
        }
        if note.notebook_id.trim().is_empty() {
            return Err("笔记所属笔记本 ID 不能为空".to_string());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        Self::upsert_note_conn(&tx, note).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn upsert_notes_batch(&self, notes: &[Note]) -> Result<(), String> {
        if notes.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for note in notes {
            if note.id.trim().is_empty() || note.notebook_id.trim().is_empty() {
                continue;
            }
            Self::upsert_note_conn(&tx, note).map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    }

    fn upsert_note_conn(conn: &Connection, note: &Note) -> rusqlite::Result<()> {
        let clean_tags = Self::normalize_tags(&note.tags);
        let tags_json = serde_json::to_string(&clean_tags).unwrap_or_else(|_| "[]".into());

        // 确保外键目标笔记本存在：若延迟自动保存与删除笔记本发生竞态，自动回退至首个有效笔记本防止保存失败
        let resolved_nb_id: String = {
            let mut nb_check = conn.prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM notebooks WHERE id = ?1)",
            )?;
            let exists: bool = nb_check.query_row(params![note.notebook_id], |row| row.get(0))?;
            if exists {
                note.notebook_id.clone()
            } else {
                let fallback_res = {
                    let mut fallback_stmt = conn
                        .prepare_cached("SELECT id FROM notebooks ORDER BY created_at ASC LIMIT 1")?;
                    fallback_stmt.query_row([], |row| row.get::<_, String>(0))
                };
                match fallback_res {
                    Ok(fid) => fid,
                    Err(rusqlite::Error::QueryReturnedNoRows) => {
                        let now = Utc::now().timestamp_millis();
                        let default_nb = Notebook {
                            id: "nb-default".to_string(),
                            title: "默认笔记本".to_string(),
                            parent_id: None,
                            icon: "📁".to_string(),
                            created_at: now,
                            updated_at: now,
                        };
                        Self::upsert_notebook_conn(conn, &default_nb)?;
                        default_nb.id
                    }
                    Err(e) => return Err(e),
                }
            }
        };

        // 在 SQLite 内部零拷贝比对文本字段，避免高频自动保存时将整篇正文拷贝到 Rust 堆内存
        let existing_text_unchanged: bool = {
            let mut check = conn.prepare_cached(
                "SELECT (title = ?2 AND body = ?3 AND tags_json = ?4) FROM notes WHERE id = ?1",
            )?;
            match check.query_row(params![note.id, note.title, note.body, tags_json], |row| {
                Ok(row.get::<_, i32>(0)? != 0)
            }) {
                Ok(same) => same,
                Err(rusqlite::Error::QueryReturnedNoRows) => false,
                Err(e) => return Err(e),
            }
        };

        let rowid: i64 = {
            let mut stmt = conn.prepare_cached(
                "INSERT INTO notes (
                    id, notebook_id, title, body, is_todo, todo_completed,
                    is_pinned, is_trashed, tags_json, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT(id) DO UPDATE SET
                    notebook_id = excluded.notebook_id,
                    title = excluded.title,
                    body = excluded.body,
                    is_todo = excluded.is_todo,
                    todo_completed = excluded.todo_completed,
                    is_pinned = excluded.is_pinned,
                    is_trashed = excluded.is_trashed,
                    tags_json = excluded.tags_json,
                    updated_at = excluded.updated_at
                 RETURNING rowid",
            )?;
            stmt.query_row(
                params![
                    note.id,
                    resolved_nb_id,
                    note.title,
                    note.body,
                    note.is_todo as i32,
                    note.todo_completed as i32,
                    note.is_pinned as i32,
                    note.is_trashed as i32,
                    tags_json,
                    note.created_at,
                    note.updated_at
                ],
                |row| row.get(0),
            )?
        };

        if !existing_text_unchanged {
            let tags_joined = clean_tags.join(" ");
            {
                let mut del_fts = conn.prepare_cached("DELETE FROM notes_fts WHERE rowid = ?1")?;
                del_fts.execute(params![rowid])?;
            }
            {
                let mut ins_fts = conn.prepare_cached(
                    "INSERT INTO notes_fts (rowid, title, body, tags) VALUES (?1, ?2, ?3, ?4)",
                )?;
                let body_for_fts = Self::strip_inline_data_images(&note.body);
                ins_fts.execute(params![rowid, note.title, body_for_fts.as_ref(), tags_joined])?;
            }
        }
        Ok(())
    }

    pub fn delete_note_permanently(&self, id: &str) -> Result<(), String> {
        if id.trim().is_empty() {
            return Err("笔记 ID 不能为空".to_string());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM notes_fts WHERE rowid IN (SELECT rowid FROM notes WHERE id = ?1)",
            params![id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM notes WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn empty_trash(&self) -> Result<usize, String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM notes_fts WHERE rowid IN (SELECT rowid FROM notes WHERE is_trashed = 1)",
            [],
        )
        .map_err(|e| e.to_string())?;
        let removed = tx
            .execute("DELETE FROM notes WHERE is_trashed = 1", [])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        if removed > 0 {
            let _ = conn.execute_batch(
                "PRAGMA incremental_vacuum(200); PRAGMA wal_checkpoint(TRUNCATE);",
            );
        }
        Ok(removed)
    }

    fn escape_like(input: &str) -> String {
        let mut out = String::with_capacity(input.len());
        for c in input.chars() {
            match c {
                '\\' | '%' | '_' => {
                    out.push('\\');
                    out.push(c);
                }
                _ => out.push(c),
            }
        }
        out
    }

    fn build_fts_query(tokens: &[&str]) -> Option<String> {
        if tokens.is_empty()
            || !tokens
                .iter()
                .all(|t| t.chars().all(|c| c.is_ascii_alphanumeric()))
        {
            return None;
        }
        Some(
            tokens
                .iter()
                .map(|t| format!("\"{t}\"*"))
                .collect::<Vec<_>>()
                .join(" "),
        )
    }

    /// 选择可安全用于 SQLite LIKE 预过滤的锚点词（SQLite LIKE 仅对 ASCII 大小写不敏感，
    /// 若词含带大小写的非 ASCII 字母则跳过该词，避免如 Ü/ü、É/é 漏检；CJK 无大小写可安全预过滤）
    fn select_anchor_pattern(tokens: &[&str]) -> Option<String> {
        let anchor_token = tokens
            .iter()
            .filter(|t| {
                !t.chars()
                    .any(|c| !c.is_ascii() && (c.is_uppercase() || c.is_lowercase()))
            })
            .max_by_key(|t| t.chars().count())
            .copied()?;
        Some(format!("%{}%", Self::escape_like(anchor_token)))
    }

    /// 轻量级全文检索：仅返回匹配的笔记 ID 列表，供前端大库检索零正文 IPC 传输使用
    pub fn search_note_ids(&self, query: &str) -> Result<Vec<String>, String> {
        let q = query.trim();
        let conn = self.lock()?;
        if q.is_empty() {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT id FROM notes WHERE is_trashed = 0 ORDER BY is_pinned DESC, updated_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            return rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string());
        }

        let tokens: Vec<&str> = q.split_whitespace().take(16).collect();
        if let Some(fts_query) = Self::build_fts_query(&tokens) {
            let fts_result = (|| -> Result<Vec<String>, rusqlite::Error> {
                let mut stmt = conn.prepare_cached(
                    "SELECT n.id
                     FROM notes n
                     INNER JOIN notes_fts f ON f.rowid = n.rowid
                     WHERE n.is_trashed = 0 AND notes_fts MATCH ?1
                     ORDER BY n.is_pinned DESC, n.updated_at DESC",
                )?;
                let rows = stmt.query_map(params![fts_query], |row| row.get::<_, String>(0))?;
                rows.collect()
            })();
            if let Ok(ids) = fts_result {
                if !ids.is_empty() {
                    return Ok(ids);
                }
            }
        }

        // 直接检索已剔除 Base64 图片载荷且标签已展开的 notes_fts 视图，避免大图片磁盘 I/O 与 JSON 反序列化开销
        let lower_tokens: Vec<String> = tokens.iter().map(|t| t.to_lowercase()).collect();
        let mut matched_ids = Vec::new();
        let mut collect_matches = |rows: &mut rusqlite::Rows<'_>| -> Result<(), String> {
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let id: String = row.get(0).map_err(|e| e.to_string())?;
                let title: String = row.get(1).map_err(|e| e.to_string())?;
                let body: String = row.get(2).map_err(|e| e.to_string())?;
                let tags: String = row.get(3).map_err(|e| e.to_string())?;
                let title_l = title.to_lowercase();
                let tags_l = tags.to_lowercase();
                let mut body_l: Option<String> = None;
                let matched = lower_tokens.iter().all(|t| {
                    if title_l.contains(t) || tags_l.contains(t) {
                        return true;
                    }
                    let bl = body_l.get_or_insert_with(|| body.to_lowercase());
                    bl.contains(t)
                });
                if matched {
                    matched_ids.push(id);
                }
            }
            Ok(())
        };

        if let Some(anchor_pattern) = Self::select_anchor_pattern(&tokens) {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT n.id, f.title, f.body, f.tags
                     FROM notes n
                     INNER JOIN notes_fts f ON f.rowid = n.rowid
                     WHERE n.is_trashed = 0 AND (
                        f.title LIKE ?1 ESCAPE '\\'
                        OR f.body LIKE ?1 ESCAPE '\\'
                        OR f.tags LIKE ?1 ESCAPE '\\'
                     )
                     ORDER BY n.is_pinned DESC, n.updated_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let mut rows = stmt.query(params![anchor_pattern]).map_err(|e| e.to_string())?;
            collect_matches(&mut rows)?;
        } else {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT n.id, f.title, f.body, f.tags
                     FROM notes n
                     INNER JOIN notes_fts f ON f.rowid = n.rowid
                     WHERE n.is_trashed = 0
                     ORDER BY n.is_pinned DESC, n.updated_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
            collect_matches(&mut rows)?;
        }
        Ok(matched_ids)
    }

    /// 单锁一致性导出完整工作区快照
    pub fn export_snapshot(&self) -> Result<WorkspaceSnapshot, String> {
        let conn = self.lock()?;
        let notebooks = Self::list_notebooks_conn(&conn)?;
        let notes = Self::list_notes_conn(&conn)?;
        Ok(WorkspaceSnapshot {
            version: env!("CARGO_PKG_VERSION").to_string(),
            exported_at: Utc::now().timestamp_millis(),
            notebooks,
            notes,
        })
    }

    /// 原子事务导入快照：自动校验外键、空 ID、孤儿笔记本及环状层级（支持合法父子反转）
    pub fn import_snapshot(&self, snap: &WorkspaceSnapshot) -> Result<(), String> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        let existing_nbs = Self::list_notebooks_conn(&tx)?;
        let mut parent_map: HashMap<String, Option<String>> = existing_nbs
            .iter()
            .map(|n| (n.id.clone(), n.parent_id.clone()))
            .collect();
        let mut valid_nb_ids: HashSet<String> = parent_map.keys().cloned().collect();

        // 先合并快照中所有有效笔记本的目标父子关系，再统一破环，避免合法父子反转被误判为环
        for nb in &snap.notebooks {
            if !nb.id.trim().is_empty() {
                valid_nb_ids.insert(nb.id.clone());
                parent_map.insert(nb.id.clone(), nb.parent_id.clone());
            }
        }

        // 严格过滤空 ID，避免 fallback_nb_id 指向无效笔记本导致外键约束失败
        let mut fallback_nb_id = snap
            .notebooks
            .iter()
            .find(|n| !n.id.trim().is_empty())
            .map(|n| n.id.clone())
            .or_else(|| existing_nbs.first().map(|n| n.id.clone()));

        if fallback_nb_id.is_none() {
            let now = Utc::now().timestamp_millis();
            let default_nb = Notebook {
                id: "nb-default".to_string(),
                title: "默认笔记本".to_string(),
                parent_id: None,
                icon: "📁".to_string(),
                created_at: now,
                updated_at: now,
            };
            Self::upsert_notebook_conn(&tx, &default_nb).map_err(|e| e.to_string())?;
            valid_nb_ids.insert(default_nb.id.clone());
            parent_map.insert(default_nb.id.clone(), None);
            fallback_nb_id = Some(default_nb.id);
        }

        for nb in &snap.notebooks {
            if nb.id.trim().is_empty() {
                continue;
            }
            let mut clean_nb = nb.clone();
            if clean_nb.title.trim().is_empty() {
                clean_nb.title = "未命名笔记本".to_string();
            }
            if clean_nb.icon.trim().is_empty() {
                clean_nb.icon = "📁".to_string();
            }
            if let Some(ref pid) = clean_nb.parent_id {
                if pid == &clean_nb.id
                    || !valid_nb_ids.contains(pid)
                    || Self::would_create_cycle(&parent_map, &clean_nb.id, pid)
                {
                    clean_nb.parent_id = None;
                }
            }
            parent_map.insert(clean_nb.id.clone(), clean_nb.parent_id.clone());
            Self::upsert_notebook_conn(&tx, &clean_nb).map_err(|e| e.to_string())?;
        }

        let fallback = fallback_nb_id.unwrap_or_else(|| "nb-default".to_string());
        for note in &snap.notes {
            if note.id.trim().is_empty() {
                continue;
            }
            let mut clean_note = note.clone();
            if !valid_nb_ids.contains(&clean_note.notebook_id) {
                clean_note.notebook_id = fallback.clone();
            }
            Self::upsert_note_conn(&tx, &clean_note).map_err(|e| e.to_string())?;
        }

        tx.commit().map_err(|e| e.to_string())?;
        let _ = conn.execute_batch("PRAGMA optimize;");
        Ok(())
    }

    fn map_note_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Note> {
        let tags_raw: String = row.get(8)?;
        let tags: Vec<String> = if tags_raw == "[]" || tags_raw.is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&tags_raw).unwrap_or_default()
        };
        Ok(Note {
            id: row.get(0)?,
            notebook_id: row.get(1)?,
            title: row.get(2)?,
            body: row.get(3)?,
            is_todo: row.get::<_, i32>(4)? != 0,
            todo_completed: row.get::<_, i32>(5)? != 0,
            is_pinned: row.get::<_, i32>(6)? != 0,
            is_trashed: row.get::<_, i32>(7)? != 0,
            tags,
            created_at: row.get(9)?,
            updated_at: row.get(10)?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_nb(id: &str, title: &str, parent_id: Option<&str>) -> Notebook {
        Notebook {
            id: id.to_string(),
            title: title.to_string(),
            parent_id: parent_id.map(String::from),
            icon: "📁".to_string(),
            created_at: 1000,
            updated_at: 1000,
        }
    }

    fn sample_note(id: &str, nb: &str, title: &str, body: &str) -> Note {
        Note {
            id: id.to_string(),
            notebook_id: nb.to_string(),
            title: title.to_string(),
            body: body.to_string(),
            is_todo: false,
            todo_completed: false,
            is_pinned: false,
            is_trashed: false,
            tags: vec!["rust".to_string(), "笔记".to_string()],
            created_at: 1000,
            updated_at: 2000,
        }
    }

    #[test]
    fn test_notebook_cycle_prevention_and_reparenting() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_notebook(&sample_nb("nb-1", "Root", None)).unwrap();
        db.upsert_notebook(&sample_nb("nb-2", "Child", Some("nb-1")))
            .unwrap();
        db.upsert_notebook(&sample_nb("nb-3", "GrandChild", Some("nb-2")))
            .unwrap();

        // 尝试将 Root 的父级设为 GrandChild，应自动阻断环状引用
        db.upsert_notebook(&sample_nb("nb-1", "Root", Some("nb-3")))
            .unwrap();
        let snap = db.export_snapshot().unwrap();
        let nb1 = snap.notebooks.iter().find(|n| n.id == "nb-1").unwrap();
        assert_eq!(nb1.parent_id, None);

        // 删除 Child 时，GrandChild 应提升至 Root 下而非丢失层级
        db.delete_notebook("nb-2", Some("nb-1")).unwrap();
        let snap2 = db.export_snapshot().unwrap();
        let nb3 = snap2.notebooks.iter().find(|n| n.id == "nb-3").unwrap();
        assert_eq!(nb3.parent_id.as_deref(), Some("nb-1"));
    }

    #[test]
    fn test_import_snapshot_parent_child_reversal() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_notebook(&sample_nb("nb-a", "A", None)).unwrap();
        db.upsert_notebook(&sample_nb("nb-b", "B", Some("nb-a")))
            .unwrap();

        // 快照合法反转父子关系：B 成为根，A 成为 B 的子级（且 A 排在 B 之前）
        let snap = WorkspaceSnapshot {
            version: "1.0.0".to_string(),
            exported_at: 2000,
            notebooks: vec![
                sample_nb("nb-a", "A", Some("nb-b")),
                sample_nb("nb-b", "B", None),
            ],
            notes: vec![],
        };
        db.import_snapshot(&snap).unwrap();
        let exported = db.export_snapshot().unwrap();
        let a = exported.notebooks.iter().find(|n| n.id == "nb-a").unwrap();
        let b = exported.notebooks.iter().find(|n| n.id == "nb-b").unwrap();
        assert_eq!(a.parent_id.as_deref(), Some("nb-b"));
        assert_eq!(b.parent_id, None);
    }

    #[test]
    fn test_search_fts_cjk_update_and_delete() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_notebook(&sample_nb("nb-1", "Default", None))
            .unwrap();
        let mut trashed = sample_note("n-trash", "nb-1", "Trashed Note", "Should not appear");
        trashed.is_trashed = true;
        db.upsert_notes_batch(&[
            sample_note("n1", "nb-1", "Tauri SQLite Guide", "Fast 100% native"),
            sample_note("n2", "nb-1", "柯洛笔记使用手册", "支持中文全文检索与备份"),
            trashed,
        ])
        .unwrap();

        // 空查询不应返回回收站笔记
        let all_active = db.search_note_ids("").unwrap();
        assert_eq!(all_active.len(), 2);
        assert!(!all_active.contains(&"n-trash".to_string()));

        // 多词 ASCII FTS5 检索
        let r1 = db.search_note_ids("tauri sqlite").unwrap();
        assert_eq!(r1, vec!["n1"]);

        // 更新笔记后，旧关键词应不再命中，新关键词应命中
        let mut updated_n1 = sample_note("n1", "nb-1", "Rust Performance", "Zero overhead");
        db.upsert_note(&updated_n1).unwrap();
        assert!(db.search_note_ids("tauri").unwrap().is_empty());
        assert_eq!(db.search_note_ids("overhead").unwrap(), vec!["n1"]);

        // 仅更新元数据（置顶）跳过 FTS 重建后，检索仍保持准确且置顶状态已持久化
        updated_n1.is_pinned = true;
        db.upsert_note(&updated_n1).unwrap();
        assert_eq!(db.search_note_ids("overhead").unwrap(), vec!["n1"]);
        let snap_pinned = db.export_snapshot().unwrap();
        assert!(snap_pinned.notes.iter().find(|n| n.id == "n1").unwrap().is_pinned);

        // 中文子串检索
        let r2 = db.search_note_ids("全文检索").unwrap();
        assert_eq!(r2, vec!["n2"]);

        // 特殊字符 % 不应匹配所有笔记
        db.upsert_note(&sample_note("n3", "nb-1", "Discount", "Save 50% now"))
            .unwrap();
        let r3 = db.search_note_ids("50%").unwrap();
        assert_eq!(r3, vec!["n3"]);

        // 带大小写的非 ASCII Unicode 检索不应受 SQLite LIKE 大小写敏感限制影响
        db.upsert_note(&sample_note("n4", "nb-1", "Übung", "Café résumé"))
            .unwrap();
        assert_eq!(db.search_note_ids("übung").unwrap(), vec!["n4"]);
        assert_eq!(db.search_note_ids("CAFÉ").unwrap(), vec!["n4"]);
        db.delete_note_permanently("n4").unwrap();

        // 彻底删除后 FTS 索引应同步清理
        db.delete_note_permanently("n1").unwrap();
        assert!(db.search_note_ids("overhead").unwrap().is_empty());

        // 清空回收站应删除 trashed 笔记并返回正确计数
        assert_eq!(db.empty_trash().unwrap(), 1);
        assert_eq!(db.export_snapshot().unwrap().notes.len(), 2);
    }

    #[test]
    fn test_tag_normalization_and_import_orphans() {
        let db = Database::open_in_memory().unwrap();
        let mut orphan = sample_note("n-orphan", "nb-missing", "Orphan", "Body");
        orphan.tags = vec![
            " #rust ".to_string(),
            "rust".to_string(),
            "   ".to_string(),
            "笔记".to_string(),
        ];
        let snap = WorkspaceSnapshot {
            version: "1.0.0".to_string(),
            exported_at: 1000,
            notebooks: vec![
                sample_nb("   ", "Invalid", None),
                sample_nb("nb-valid", "Valid", None),
            ],
            notes: vec![orphan],
        };
        db.import_snapshot(&snap).unwrap();
        let exported = db.export_snapshot().unwrap();
        assert_eq!(exported.notebooks.len(), 1);
        assert_eq!(exported.notes.len(), 1);
        assert_eq!(exported.notes[0].notebook_id, "nb-valid");
        assert_eq!(
            exported.notes[0].tags,
            vec!["rust".to_string(), "笔记".to_string()]
        );
    }

    #[test]
    fn test_upsert_notebooks_batch_and_search_note_ids() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_notebooks_batch(&[
            sample_nb("nb-child", "Child", Some("nb-root")),
            sample_nb("nb-root", "Root", None),
        ])
        .unwrap();
        let snap = db.export_snapshot().unwrap();
        assert_eq!(snap.notebooks.len(), 2);
        let child = snap.notebooks.iter().find(|n| n.id == "nb-child").unwrap();
        assert_eq!(child.parent_id.as_deref(), Some("nb-root"));

        db.upsert_notes_batch(&[
            sample_note("n1", "nb-root", "SQLite FTS5 Engine", "Native fast search"),
            sample_note("n2", "nb-child", "中文索引测试", "验证轻量级 ID 检索"),
        ])
        .unwrap();
        assert_eq!(db.search_note_ids("sqlite fts5").unwrap(), vec!["n1"]);
        assert_eq!(db.search_note_ids("轻量级").unwrap(), vec!["n2"]);

        // 延迟保存与删除笔记本竞态时，缺失的 notebook_id 应自动回退至首个有效笔记本而非触发外键失败
        let race_note = sample_note("n-race", "nb-deleted", "Race Safe", "Fallback test");
        db.upsert_note(&race_note).unwrap();
        let snap2 = db.export_snapshot().unwrap();
        let saved_race = snap2.notes.iter().find(|n| n.id == "n-race").unwrap();
        assert!(saved_race.notebook_id == "nb-root" || saved_race.notebook_id == "nb-child");

        // Base64 内联图片不应污染 FTS5 索引或触发检索误命中
        assert_eq!(
            Database::strip_inline_data_images("plain text").as_ref(),
            "plain text"
        );
        assert_eq!(
            Database::strip_inline_data_images("hi ![img](data:image/webp;base64,UklGRh4AAABXRUJQ==) end").as_ref(),
            "hi ![img]() end"
        );
        db.upsert_note(&sample_note(
            "n-img",
            "nb-root",
            "Screenshot Note",
            "Diagram ![shot](data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBE=)",
        ))
        .unwrap();
        assert_eq!(db.search_note_ids("diagram").unwrap(), vec!["n-img"]);
        assert!(db.search_note_ids("uklgrh4").unwrap().is_empty());

        db.checkpoint_passive();
        db.checkpoint();
    }

    #[test]
    fn test_delete_notebook_invalid_fallback_rescues_notes() {
        let db = Database::open_in_memory().unwrap();
        db.upsert_notebook(&sample_nb("nb-keep", "Keep", None)).unwrap();
        db.upsert_notebook(&sample_nb("nb-del", "DeleteMe", None)).unwrap();
        db.upsert_note(&sample_note("n-save", "nb-del", "Important", "Do not lose"))
            .unwrap();

        // 传入不存在的 fallback ID 时，应自动回退至剩余有效笔记本而非静默级联删除笔记
        db.delete_notebook("nb-del", Some("nb-gone")).unwrap();
        let snap = db.export_snapshot().unwrap();
        assert_eq!(snap.notebooks.len(), 1);
        assert_eq!(snap.notes.len(), 1);
        assert_eq!(snap.notes[0].notebook_id, "nb-keep");
    }
}
