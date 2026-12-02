use crate::models::{Note, Notebook, WorkspaceSnapshot};
use serde::Deserialize;
use std::collections::HashSet;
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

    let idx = manifest_index.ok_or_else(|| "ZIP 备份中缺少 manifest.json 文件".to_string())?;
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
}
