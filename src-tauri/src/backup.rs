use crate::models::{Note, Notebook, WorkspaceSnapshot};
use chrono::Utc;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read, Write};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

#[derive(Deserialize)]
struct RawBackupSnapshot {
    #[serde(default)]
    version: String,
    #[serde(default)]
    exported_at: i64,
    notebooks: Vec<Notebook>,
    notes: Vec<Note>,
}

const MAX_ZIP_BYTES: usize = 80 * 1024 * 1024; // 80 MiB 原始 ZIP 体积上限（与前端/WebDAV 一致）
const MAX_MANIFEST_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB 防解压炸弹上限
const MAX_ARCHIVE_ENTRIES: usize = 50_000; // 防止恶意归档目录项遍历 DoS

/// 构建标准 Deflate ZIP 备份归档（含紧凑 manifest.json 与带 YAML Frontmatter 的 notes/*.md）
pub fn create_zip_bytes(snapshot: &WorkspaceSnapshot) -> Result<Vec<u8>, String> {
    let manifest_json =
        serde_json::to_string(snapshot).map_err(|e| format!("序列化 manifest 失败: {e}"))?;
    let est_cap = (manifest_json.len() / 2).clamp(4096, 8 * 1024 * 1024);
    let mut buffer = Cursor::new(Vec::with_capacity(est_cap));
    {
        let mut zip = ZipWriter::new(&mut buffer);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .compression_level(Some(6));

        zip.start_file("manifest.json", options)
            .map_err(|e| format!("写入 ZIP 失败: {e}"))?;
        zip.write_all(manifest_json.as_bytes())
            .map_err(|e| format!("写入 ZIP 失败: {e}"))?;
        drop(manifest_json);

        let mut used_paths = HashSet::with_capacity(snapshot.notes.len());
        for (idx, note) in snapshot.notes.iter().enumerate() {
            let safe_name = sanitize_filename(&note.title);
            let safe_short_id = sanitize_id_fragment(&note.id, idx);
            let mut entry_path = format!("notes/{}_{}.md", safe_name, safe_short_id);
            let mut suffix = idx;
            while used_paths.contains(&entry_path) {
                entry_path = format!("notes/{}_{}_{}.md", safe_name, safe_short_id, suffix);
                suffix = suffix.saturating_add(1);
            }
            let md_doc = format_note_as_markdown(note);
            zip.start_file(&entry_path, options)
                .map_err(|e| format!("写入笔记条目失败: {e}"))?;
            zip.write_all(md_doc.as_bytes())
                .map_err(|e| format!("写入笔记内容失败: {e}"))?;
            used_paths.insert(entry_path);
        }

        zip.finish().map_err(|e| format!("完成 ZIP 归档失败: {e}"))?;
    }
    Ok(buffer.into_inner())
}

/// 从 KeloNote ZIP 归档解析工作区快照（带解压体积保护与条目数量限制）
pub fn parse_zip_bytes(bytes: &[u8]) -> Result<WorkspaceSnapshot, String> {
    if bytes.len() > MAX_ZIP_BYTES {
        return Err("ZIP 备份文件体积超过安全限制 (80 MB)".to_string());
    }
    let reader = Cursor::new(bytes);
    let mut archive = ZipArchive::new(reader).map_err(|e| format!("无效的 ZIP 归档: {e}"))?;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err("ZIP 归档包含过多文件条目，超过安全限制".to_string());
    }

    // 优先匹配根目录 manifest.json，兼容子目录下的 manifest.json（仅读取中央目录名，零解压器分配）
    let mut manifest_index: Option<usize> = None;
    for i in 0..archive.len() {
        if let Some(name) = archive.name_for_index(i) {
            if name.ends_with('/') || name.ends_with('\\') {
                continue;
            }
            if name == "manifest.json" {
                manifest_index = Some(i);
                break;
            }
            if manifest_index.is_none()
                && (name.ends_with("/manifest.json") || name.ends_with("\\manifest.json"))
            {
                manifest_index = Some(i);
            }
        }
    }

    let Some(idx) = manifest_index else {
        return parse_markdown_only_zip(&mut archive);
    };
    let manifest_file = archive
        .by_index(idx)
        .map_err(|_| "ZIP 备份中缺少 manifest.json 文件".to_string())?;
    if manifest_file.size() > MAX_MANIFEST_BYTES {
        return Err("manifest.json 体积超过安全限制 (64 MB)".to_string());
    }
    let reserve = manifest_file.size().min(4 * 1024 * 1024) as usize;
    let mut json_str = String::with_capacity(reserve);
    manifest_file
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_string(&mut json_str)
        .map_err(|e| format!("读取 manifest.json 失败: {e}"))?;
    if json_str.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("manifest.json 解压后体积超过安全限制 (64 MB)".to_string());
    }
    // 单次反序列化直接校验必填 notebooks/notes 数组，避免先构建 serde_json::Value DOM 造成的双倍内存峰值
    let raw: RawBackupSnapshot = serde_json::from_str(&json_str).map_err(|e| {
        format!("manifest.json 格式无效或缺少有效的 notebooks/notes 数据: {e}")
    })?;
    Ok(WorkspaceSnapshot {
        version: if raw.version.trim().is_empty() {
            env!("CARGO_PKG_VERSION").to_string()
        } else {
            raw.version
        },
        exported_at: raw.exported_at,
        notebooks: raw.notebooks,
        notes: raw.notes,
    })
}


/// 兼容解析不含 manifest.json 的纯 Markdown ZIP 归档（按目录层级自动构建嵌套笔记本并解析 Frontmatter）
fn parse_markdown_only_zip<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
) -> Result<WorkspaceSnapshot, String> {
    let now = Utc::now().timestamp_millis();
    let mut notebooks: Vec<Notebook> = Vec::new();
    let mut nb_by_path: HashMap<String, String> = HashMap::new();
    let mut notes: Vec<Note> = Vec::new();
    let mut total_uncompressed: u64 = 0;

    for i in 0..archive.len() {
        let raw_name = match archive.name_for_index(i) {
            Some(n) => n.to_string(),
            None => continue,
        };
        if raw_name.ends_with('/') || raw_name.ends_with('\\') {
            continue;
        }
        let normalized = raw_name.replace('\\', "/");
        let segs: Vec<&str> = normalized
            .split('/')
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != ".")
            .collect();
        if segs.is_empty()
            || segs.iter().any(|s| {
                *s == ".."
                    || s.starts_with('.')
                    || matches!(
                        *s,
                        "__MACOSX" | "node_modules" | ".git" | ".obsidian" | ".vscode"
                    )
            })
        {
            continue;
        }
        let file_name = *segs.last().unwrap_or(&"");
        let lower = file_name.to_ascii_lowercase();
        if !(lower.ends_with(".md") || lower.ends_with(".markdown")) {
            continue;
        }

        let entry = archive
            .by_index(i)
            .map_err(|e| format!("读取 ZIP 条目失败: {e}"))?;
        if entry.size() > 16 * 1024 * 1024 {
            continue;
        }
        let remaining = MAX_MANIFEST_BYTES.saturating_sub(total_uncompressed);
        if remaining == 0 {
            return Err("ZIP 解压总体积超过安全限制 (64 MB)".to_string());
        }
        let mut content = String::new();
        entry
            .take(remaining + 1)
            .read_to_string(&mut content)
            .map_err(|e| format!("读取 Markdown 条目失败: {e}"))?;
        total_uncompressed = total_uncompressed.saturating_add(content.len() as u64);
        if total_uncompressed > MAX_MANIFEST_BYTES {
            return Err("ZIP 解压总体积超过安全限制 (64 MB)".to_string());
        }

        let dir_segs = &segs[..segs.len() - 1];
        let mut parent_id: Option<String> = None;
        let mut path_key = String::new();
        for dir in dir_segs {
            if !path_key.is_empty() {
                path_key.push('/');
            }
            path_key.push_str(dir);
            if let Some(existing_id) = nb_by_path.get(&path_key) {
                parent_id = Some(existing_id.clone());
            } else {
                let nb_id = format!("nb-zip-{}-{}", now, notebooks.len());
                notebooks.push(Notebook {
                    id: nb_id.clone(),
                    title: (*dir).to_string(),
                    parent_id: parent_id.clone(),
                    icon: "📁".to_string(),
                    created_at: now + notebooks.len() as i64,
                    updated_at: now + notebooks.len() as i64,
                });
                nb_by_path.insert(path_key.clone(), nb_id.clone());
                parent_id = Some(nb_id);
            }
        }

        let notebook_id = match parent_id {
            Some(pid) => pid,
            None => {
                if let Some(root_id) = nb_by_path.get("__root__") {
                    root_id.clone()
                } else {
                    let nb_id = format!("nb-zip-{}-root", now);
                    notebooks.push(Notebook {
                        id: nb_id.clone(),
                        title: "导入的笔记".to_string(),
                        parent_id: None,
                        icon: "📁".to_string(),
                        created_at: now,
                        updated_at: now,
                    });
                    nb_by_path.insert("__root__".to_string(), nb_id.clone());
                    nb_id
                }
            }
        };

        let fallback_title = file_name
            .rsplit_once('.')
            .map(|(stem, _)| stem)
            .unwrap_or(file_name)
            .to_string();
        let (title, body, tags, is_todo, todo_completed, is_pinned, created_at, updated_at) =
            parse_simple_frontmatter(&content, &fallback_title, now);
        notes.push(Note {
            id: format!("n-zip-{}-{}", now, notes.len()),
            notebook_id,
            title,
            body,
            is_todo,
            todo_completed,
            is_pinned,
            is_trashed: false,
            tags,
            created_at,
            updated_at,
        });
    }

    if notes.is_empty() {
        return Err("ZIP 备份中缺少 manifest.json 或有效的 Markdown (.md) 文件".to_string());
    }

    Ok(WorkspaceSnapshot {
        version: env!("CARGO_PKG_VERSION").to_string(),
        exported_at: now,
        notebooks,
        notes,
    })
}

fn unquote_yaml(raw: &str) -> String {
    let trimmed = raw.trim();
    let inner = if (trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2)
        || (trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2)
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('r') => out.push('\r'),
                Some('t') => out.push('\t'),
                Some('"') => out.push('"'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn parse_simple_frontmatter(
    raw: &str,
    fallback_title: &str,
    now: i64,
) -> (String, String, Vec<String>, bool, bool, bool, i64, i64) {
    let norm = raw
        .strip_prefix('\u{feff}')
        .unwrap_or(raw)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut title = fallback_title.to_string();
    let mut tags: Vec<String> = Vec::new();
    let mut is_todo = false;
    let mut todo_completed = false;
    let mut is_pinned = false;
    let mut created_at = now;
    let mut updated_at = now;

    if let Some(rest) = norm.strip_prefix("---\n") {
        if let Some(end_idx) = rest.find("\n---") {
            let fm_block = &rest[..end_idx];
            let after_delim = &rest[end_idx + 4..];
            if after_delim.is_empty() || after_delim.starts_with('\n') {
                let mut in_tags = false;
                let mut parsed_any = false;
                for line in fm_block.lines() {
                    if in_tags {
                        if let Some(item) = line.trim_start().strip_prefix("- ") {
                            let v = unquote_yaml(item);
                            if !v.is_empty() {
                                tags.push(v);
                            }
                            continue;
                        }
                        in_tags = false;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        let key = k.trim();
                        let val = v.trim();
                        if !key.is_empty()
                            && key
                                .chars()
                                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
                        {
                            parsed_any = true;
                            match key {
                                "title" if !val.is_empty() => title = unquote_yaml(val),
                                "is_todo" => is_todo = val.eq_ignore_ascii_case("true"),
                                "todo_completed" => {
                                    todo_completed = val.eq_ignore_ascii_case("true")
                                }
                                "is_pinned" => is_pinned = val.eq_ignore_ascii_case("true"),
                                "created_at" => {
                                    if let Ok(ts) = val.parse::<i64>() {
                                        if ts > 0 {
                                            created_at = ts;
                                        }
                                    }
                                }
                                "updated_at" => {
                                    if let Ok(ts) = val.parse::<i64>() {
                                        if ts > 0 {
                                            updated_at = ts;
                                        }
                                    }
                                }
                                "tags" => {
                                    if val.is_empty() {
                                        in_tags = true;
                                    } else if val.starts_with('[') && val.ends_with(']') {
                                        for part in val[1..val.len() - 1].split(',') {
                                            let tag = unquote_yaml(part);
                                            if !tag.is_empty() {
                                                tags.push(tag);
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
                if parsed_any {
                    let body = after_delim.trim_start_matches('\n').to_string();
                    return (
                        title,
                        body,
                        tags,
                        is_todo,
                        todo_completed,
                        is_pinned,
                        created_at,
                        updated_at,
                    );
                }
            }
        }
    }

    (
        title,
        norm,
        tags,
        is_todo,
        todo_completed,
        is_pinned,
        created_at,
        updated_at,
    )
}

/// 取安全过滤后 ID 的末尾 8 位（保留随机熵，避免同时段创建的 uid 前缀碰撞）
fn sanitize_id_fragment(id: &str, fallback_idx: usize) -> String {
    let cleaned: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .collect();
    if cleaned.is_empty() {
        return format!("n{fallback_idx}");
    }
    let start = cleaned.len().saturating_sub(8);
    cleaned[start..].to_string()
}

fn escape_yaml_str(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            _ => out.push(c),
        }
    }
    out
}

fn format_note_as_markdown(note: &Note) -> String {
    let tags_yaml = note
        .tags
        .iter()
        .map(|t| format!("\"{}\"", escape_yaml_str(t)))
        .collect::<Vec<_>>()
        .join(", ");
    let safe_title = escape_yaml_str(&note.title);
    format!(
        "---\nid: \"{}\"\nnotebook_id: \"{}\"\ntitle: \"{}\"\nis_todo: {}\ntodo_completed: {}\nis_pinned: {}\nis_trashed: {}\ntags: [{}]\ncreated_at: {}\nupdated_at: {}\n---\n\n{}\n",
        escape_yaml_str(&note.id),
        escape_yaml_str(&note.notebook_id),
        safe_title,
        note.is_todo,
        note.todo_completed,
        note.is_pinned,
        note.is_trashed,
        tags_yaml,
        note.created_at,
        note.updated_at,
        note.body.trim_end_matches(['\r', '\n'])
    )
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_control()
                || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            {
                '_'
            } else {
                c
            }
        })
        .take(48)
        .collect();
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        return "untitled".to_string();
    }
    let stem_upper = trimmed
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        stem_upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        format!("_{trimmed}")
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_zip_roundtrip_and_sanitize() {
        assert_eq!(sanitize_filename("CON"), "_CON");
        assert_eq!(sanitize_filename("CON.txt"), "_CON.txt");
        assert_eq!(sanitize_filename("a/b:c*d?\n"), "a_b_c_d__");
        assert_eq!(sanitize_filename("   ... "), "untitled");
        assert_eq!(sanitize_id_fragment("../../evil", 3), "evil");
        assert_eq!(sanitize_id_fragment("///", 5), "n5");
        assert_eq!(sanitize_id_fragment("id-m4x9a123-abc123", 0), "3-abc123");
        assert_ne!(
            sanitize_id_fragment("id-m4x9a123-abc123", 0),
            sanitize_id_fragment("id-m4x9a123-xyz789", 1)
        );
        assert_eq!(escape_yaml_str("a\tb\n\"c\""), "a\\tb\\n\\\"c\\\"");

        let snap = WorkspaceSnapshot {
            version: "1.0.0".to_string(),
            exported_at: 123456,
            notebooks: vec![Notebook {
                id: "nb-1".to_string(),
                title: "默认".to_string(),
                parent_id: None,
                icon: "📁".to_string(),
                created_at: 1,
                updated_at: 1,
            }],
            notes: vec![Note {
                id: "../../n-1".to_string(),
                notebook_id: "nb-1".to_string(),
                title: "带\"引号\"\n标题".to_string(),
                body: "# Hello".to_string(),
                is_todo: true,
                todo_completed: false,
                is_pinned: true,
                is_trashed: false,
                tags: vec!["测试".to_string()],
                created_at: 1,
                updated_at: 2,
            }],
        };

        let bytes = create_zip_bytes(&snap).unwrap();
        let restored = parse_zip_bytes(&bytes).unwrap();
        assert_eq!(restored.notebooks.len(), 1);
        assert_eq!(restored.notes.len(), 1);
        assert_eq!(restored.notes[0].title, snap.notes[0].title);
        assert!(parse_zip_bytes(b"not a zip").is_err());
    }

    #[test]
    fn test_parse_markdown_only_zip_fallback() {
        let mut buffer = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut buffer);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("Work/Specs/arch.md", opts).unwrap();
            zip.write_all(b"---\ntitle: \"Architecture\"\ntags: [\"design\", \"rust\"]\n---\n\n# Core\n")
                .unwrap();
            zip.finish().unwrap();
        }
        let snap = parse_zip_bytes(&buffer.into_inner()).unwrap();
        assert_eq!(snap.notebooks.len(), 2);
        assert_eq!(snap.notes.len(), 1);
        assert_eq!(snap.notes[0].title, "Architecture");
        assert_eq!(snap.notes[0].tags, vec!["design", "rust"]);
        assert_eq!(snap.notes[0].body, "# Core\n");
    }
}
