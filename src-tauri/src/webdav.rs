use crate::models::{RemoteBackupEntry, WebDavConfig};
use quick_xml::events::Event;
use quick_xml::Reader;
use reqwest::blocking::{Client, RequestBuilder};
use reqwest::Method;
use std::collections::HashSet;
use std::io::Read;
use std::sync::OnceLock;
use std::time::Duration;

const MAX_DOWNLOAD_BYTES: u64 = 80 * 1024 * 1024; // 80 MiB 远程下载上限，防止内存耗尽
const MAX_PROPFIND_BYTES: u64 = 4 * 1024 * 1024; // 4 MiB PROPFIND XML 响应上限
const PROPFIND_MIN_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>"#;

static HTTP_CLIENT: OnceLock<Result<Client, String>> = OnceLock::new();

fn client() -> Result<&'static Client, String> {
    let res = HTTP_CLIENT.get_or_init(|| {
        Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(120))
            .pool_idle_timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(2)
            .redirect(reqwest::redirect::Policy::limited(5))
            .user_agent(concat!("KeloNote-WebDAV/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
    });
    res.as_ref().map_err(|e| e.clone())
}

fn dav_method(name: &[u8]) -> Result<Method, String> {
    Method::from_bytes(name).map_err(|e| e.to_string())
}

fn apply_auth(req: RequestBuilder, cfg: &WebDavConfig) -> RequestBuilder {
    if cfg.username.is_empty() && cfg.password.is_empty() {
        req
    } else {
        req.basic_auth(&cfg.username, Some(&cfg.password))
    }
}

fn format_http_error(action: &str, code: u16) -> String {
    match code {
        401 => format!("{action}失败 (HTTP 401)：认证未通过，请检查用户名与应用专用密码"),
        403 => format!("{action}失败 (HTTP 403)：无访问权限，请检查远程目录权限"),
        404 => format!("{action}失败 (HTTP 404)：远程路径或文件不存在"),
        405 => format!("{action}失败 (HTTP 405)：服务端不支持 WebDAV 方法，请确认地址正确"),
        409 => format!("{action}失败 (HTTP 409)：父级目录不存在或存在冲突"),
        429 => format!("{action}失败 (HTTP 429)：请求过于频繁，请稍后重试"),
        503 => format!("{action}失败 (HTTP 503)：远程服务暂时不可用，请稍后重试"),
        507 => format!("{action}失败 (HTTP 507)：远程存储空间不足"),
        _ => format!("{action}返回错误状态码: HTTP {code}"),
    }
}

fn validate_config(cfg: &WebDavConfig) -> Result<(), String> {
    let url = cfg.url.trim();
    if url.contains('?') || url.contains('#') || url.chars().any(char::is_control) {
        return Err("WebDAV 服务器地址不能包含查询参数、锚点或控制字符".to_string());
    }
    let rest = if url.len() >= 8 && url[..8].eq_ignore_ascii_case("https://") {
        &url[8..]
    } else if url.len() >= 7 && url[..7].eq_ignore_ascii_case("http://") {
        &url[7..]
    } else {
        return Err("WebDAV 服务器地址必须以 https:// 或 http:// 开头".to_string());
    };
    let host = rest.split('/').next().unwrap_or("").trim();
    if host.is_empty() || host.chars().any(char::is_whitespace) {
        return Err("WebDAV 服务器地址缺少有效主机名".to_string());
    }
    if cfg
        .remote_dir
        .split('/')
        .any(|seg| seg.trim() == ".." || seg.contains('\\') || seg.chars().any(char::is_control))
    {
        return Err("远程备份目录包含非法路径段".to_string());
    }
    Ok(())
}

fn validate_filename(filename: &str) -> Result<(), String> {
    let trimmed = filename.trim();
    if trimmed.is_empty()
        || trimmed != filename
        || filename == "."
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
        || filename.chars().any(char::is_control)
    {
        return Err("非法的远程备份文件名".to_string());
    }
    Ok(())
}

fn join_url(base: &str, path: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    let encoded_parts: Vec<String> = path
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != ".")
        .map(percent_encode_segment)
        .collect();
    if encoded_parts.is_empty() {
        format!("{b}/")
    } else {
        format!("{b}/{}", encoded_parts.join("/"))
    }
}

/// 集合目录 URL 统一以 `/` 结尾，避免部分 WebDAV 服务端返回 301 重定向并丢失鉴权头
fn join_dir_url(base: &str, path: &str) -> String {
    let joined = join_url(base, path);
    if joined.ends_with('/') {
        joined
    } else {
        format!("{joined}/")
    }
}

fn join_file_url(cfg: &WebDavConfig, filename: &str) -> String {
    let dir_url = join_url(&cfg.url, &cfg.remote_dir);
    join_url(&dir_url, filename)
}

pub fn test_connection(cfg: &WebDavConfig) -> Result<String, String> {
    validate_config(cfg)?;
    let http = client()?;
    let target = join_dir_url(&cfg.url, &cfg.remote_dir);
    let resp = apply_auth(http.request(dav_method(b"PROPFIND")?, &target), cfg)
        .timeout(Duration::from_secs(15))
        .header("Depth", "0")
        .header("Content-Type", "application/xml; charset=utf-8")
        .body(PROPFIND_MIN_BODY)
        .send()
        .map_err(|e| format!("连接 WebDAV 失败: {e}"))?;

    let code = resp.status().as_u16();
    if resp.status().is_success() {
        Ok(format!("连接成功 (HTTP {code})"))
    } else if code == 404 {
        let has_remote_dir = cfg
            .remote_dir
            .split('/')
            .map(str::trim)
            .any(|s| !s.is_empty() && s != ".");
        if !has_remote_dir {
            return Err(format_http_error("连接 WebDAV", code));
        }
        ensure_remote_dir(http, cfg, true)?;
        Ok("连接成功，已自动创建远程备份目录".to_string())
    } else {
        Err(format_http_error("连接 WebDAV", code))
    }
}

fn ensure_remote_dir(http: &Client, cfg: &WebDavConfig, skip_probe: bool) -> Result<(), String> {
    let segments: Vec<&str> = cfg
        .remote_dir
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if segments.is_empty() {
        return Ok(());
    }

    // 先检查目标目录是否已存在，避免每次备份都逐级 MKCOL（已知 404 时跳过重复探测）
    if !skip_probe {
        let target = join_dir_url(&cfg.url, &cfg.remote_dir);
        if let Ok(resp) = apply_auth(http.request(dav_method(b"PROPFIND")?, &target), cfg)
            .timeout(Duration::from_secs(15))
            .header("Depth", "0")
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(PROPFIND_MIN_BODY)
            .send()
        {
            let code = resp.status().as_u16();
            if resp.status().is_success() {
                return Ok(());
            }
            if code == 401 || code == 403 {
                return Err(format_http_error("访问 WebDAV 目录", code));
            }
        }
    }

    let mkcol = dav_method(b"MKCOL")?;
    let mut current = cfg.url.trim().trim_end_matches('/').to_string();
    for seg in segments {
        current = format!("{}/{}", current, percent_encode_segment(seg));
        let dir_target = format!("{current}/");
        let resp = apply_auth(http.request(mkcol.clone(), &dir_target), cfg)
            .timeout(Duration::from_secs(20))
            .send()
            .map_err(|e| format!("创建远程目录失败: {e}"))?;
        let code = resp.status().as_u16();
        if code == 401 || code == 403 {
            return Err(format_http_error("创建远程目录", code));
        }
        if !(matches!(code, 200 | 201 | 204 | 301 | 302 | 405)) {
            return Err(format!("创建远程目录失败 ({seg}): HTTP {code}"));
        }
    }
    Ok(())
}

pub fn delete_zip(cfg: &WebDavConfig, filename: &str) -> Result<(), String> {
    validate_config(cfg)?;
    validate_filename(filename)?;
    let http = client()?;
    let file_url = join_file_url(cfg, filename);
    let resp = apply_auth(http.delete(&file_url), cfg)
        .timeout(Duration::from_secs(20))
        .send()
        .map_err(|e| format!("删除远程备份失败: {e}"))?;
    let code = resp.status().as_u16();
    if resp.status().is_success() || code == 404 {
        Ok(())
    } else {
        Err(format_http_error("删除远程备份", code))
    }
}

pub fn upload_zip(cfg: &WebDavConfig, filename: &str, data: Vec<u8>) -> Result<String, String> {
    validate_config(cfg)?;
    validate_filename(filename)?;
    let http = client()?;
    ensure_remote_dir(http, cfg, false)?;
    let file_url = join_file_url(cfg, filename);

    let resp = apply_auth(http.put(&file_url), cfg)
        .header("Content-Type", "application/zip")
        .body(data)
        .send()
        .map_err(|e| format!("WebDAV 上传失败: {e}"))?;

    let code = resp.status().as_u16();
    if resp.status().is_success() {
        Ok(file_url)
    } else {
        Err(format_http_error("上传 WebDAV 备份", code))
    }
}

pub fn list_backups(cfg: &WebDavConfig) -> Result<Vec<RemoteBackupEntry>, String> {
    validate_config(cfg)?;
    let http = client()?;
    let target = join_dir_url(&cfg.url, &cfg.remote_dir);
    let resp = apply_auth(http.request(dav_method(b"PROPFIND")?, &target), cfg)
        .timeout(Duration::from_secs(30))
        .header("Depth", "1")
        .header("Content-Type", "application/xml; charset=utf-8")
        .body(PROPFIND_MIN_BODY)
        .send()
        .map_err(|e| format!("读取远程列表失败: {e}"))?;

    let code = resp.status().as_u16();
    if code == 404 {
        return Ok(Vec::new());
    }
    if !resp.status().is_success() {
        return Err(format_http_error("读取远程备份列表", code));
    }
    let mut xml_bytes = Vec::with_capacity(
        resp.content_length()
            .unwrap_or(4096)
            .min(256 * 1024) as usize,
    );
    resp.take(MAX_PROPFIND_BYTES + 1)
        .read_to_end(&mut xml_bytes)
        .map_err(|e| format!("读取 XML 响应失败: {e}"))?;
    if xml_bytes.len() as u64 > MAX_PROPFIND_BYTES {
        return Err("WebDAV 目录响应体积超过安全限制 (4 MB)".to_string());
    }
    let xml = String::from_utf8_lossy(&xml_bytes);
    let mut entries = parse_propfind_zip_entries(&xml);
    entries.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(entries)
}

pub fn download_zip(cfg: &WebDavConfig, filename: &str) -> Result<Vec<u8>, String> {
    validate_config(cfg)?;
    validate_filename(filename)?;
    let http = client()?;
    let file_url = join_file_url(cfg, filename);
    let resp = apply_auth(http.get(&file_url), cfg)
        .send()
        .map_err(|e| format!("下载远程备份失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format_http_error("下载远程备份", resp.status().as_u16()));
    }
    let mut reserve = 0usize;
    if let Some(len) = resp.content_length() {
        if len > MAX_DOWNLOAD_BYTES {
            return Err("远程备份体积超过安全限制 (80 MB)".to_string());
        }
        reserve = len.min(4 * 1024 * 1024) as usize;
    }
    let mut buf = Vec::with_capacity(reserve);
    resp.take(MAX_DOWNLOAD_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取下载内容失败: {e}"))?;
    if buf.len() as u64 > MAX_DOWNLOAD_BYTES {
        return Err("远程备份体积超过安全限制 (80 MB)".to_string());
    }
    Ok(buf)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DavTag {
    Other,
    Response,
    Propstat,
    Status,
    Href,
    ContentLength,
    LastModified,
    Collection,
}

fn classify_dav_tag(name: &[u8]) -> DavTag {
    if name.eq_ignore_ascii_case(b"response") {
        DavTag::Response
    } else if name.eq_ignore_ascii_case(b"propstat") {
        DavTag::Propstat
    } else if name.eq_ignore_ascii_case(b"status") {
        DavTag::Status
    } else if name.eq_ignore_ascii_case(b"href") {
        DavTag::Href
    } else if name.eq_ignore_ascii_case(b"getcontentlength") {
        DavTag::ContentLength
    } else if name.eq_ignore_ascii_case(b"getlastmodified") {
        DavTag::LastModified
    } else if name.eq_ignore_ascii_case(b"collection") {
        DavTag::Collection
    } else {
        DavTag::Other
    }
}

fn is_propstat_status_ok(status_text: &str) -> bool {
    let trimmed = status_text.trim();
    if trimmed.is_empty() {
        return true;
    }
    // RFC 4918: e.g. "HTTP/1.1 200 OK" -> second whitespace-separated token is the 3-digit status code
    trimmed
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .map(|code| (200..300).contains(&code))
        .unwrap_or(true)
}

fn parse_propfind_zip_entries(xml: &str) -> Vec<RemoteBackupEntry> {
    let mut reader = Reader::from_str(xml);
    let mut entries = Vec::new();
    let mut seen_names = HashSet::new();
    let mut current_tag = DavTag::Other;
    let mut text_buf = String::new();
    let mut href = String::new();
    let mut size: Option<u64> = None;
    let mut modified: Option<String> = None;
    let mut is_collection = false;
    let mut in_response = false;
    // RFC 4918 <propstat> 局部缓冲，防止 404 propstat 中的空/占位属性覆盖 200 OK 属性
    let mut in_propstat = false;
    let mut ps_status_ok = true;
    let mut ps_size: Option<u64> = None;
    let mut ps_modified: Option<String> = None;
    let mut ps_collection = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let tag = classify_dav_tag(e.local_name().as_ref());
                if tag == DavTag::Response {
                    in_response = true;
                    in_propstat = false;
                    href.clear();
                    size = None;
                    modified = None;
                    is_collection = false;
                } else if in_response && tag == DavTag::Propstat {
                    in_propstat = true;
                    ps_status_ok = true;
                    ps_size = None;
                    ps_modified = None;
                    ps_collection = false;
                } else if in_response && tag == DavTag::Collection {
                    if in_propstat {
                        ps_collection = true;
                    } else {
                        is_collection = true;
                    }
                }
                current_tag = tag;
                text_buf.clear();
            }
            Ok(Event::Empty(e)) if in_response => {
                if classify_dav_tag(e.local_name().as_ref()) == DavTag::Collection {
                    if in_propstat {
                        ps_collection = true;
                    } else {
                        is_collection = true;
                    }
                }
            }
            Ok(Event::Text(t)) if in_response => {
                if matches!(
                    current_tag,
                    DavTag::Href | DavTag::ContentLength | DavTag::LastModified | DavTag::Status
                ) {
                    if let Ok(unescaped) = t.unescape() {
                        text_buf.push_str(&unescaped);
                    }
                }
            }
            Ok(Event::CData(c)) if in_response => {
                if matches!(
                    current_tag,
                    DavTag::Href | DavTag::ContentLength | DavTag::LastModified | DavTag::Status
                ) {
                    text_buf.push_str(&String::from_utf8_lossy(c.as_ref()));
                }
            }
            Ok(Event::End(e)) => {
                let tag = classify_dav_tag(e.local_name().as_ref());
                if in_response {
                    if current_tag == tag {
                        let val = text_buf.trim();
                        if !val.is_empty() {
                            match tag {
                                DavTag::Href => {
                                    if href.is_empty() {
                                        href = val.to_string();
                                    }
                                }
                                DavTag::Status if in_propstat => {
                                    ps_status_ok = is_propstat_status_ok(val);
                                }
                                DavTag::ContentLength => {
                                    if let Ok(parsed) = val.parse::<u64>() {
                                        if in_propstat {
                                            ps_size = Some(parsed);
                                        } else {
                                            size = Some(parsed);
                                        }
                                    }
                                }
                                DavTag::LastModified => {
                                    if in_propstat {
                                        ps_modified = Some(val.to_string());
                                    } else {
                                        modified = Some(val.to_string());
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    if tag == DavTag::Propstat && in_propstat {
                        if ps_status_ok {
                            if ps_size.is_some() {
                                size = ps_size;
                            }
                            if ps_modified.is_some() {
                                modified = ps_modified.take();
                            }
                            if ps_collection {
                                is_collection = true;
                            }
                        }
                        in_propstat = false;
                    } else if tag == DavTag::Response {
                        if !is_collection {
                            let href_no_query = href.split(['?', '#']).next().unwrap_or(&href);
                            let is_zip = href_no_query.len() >= 4
                                && href_no_query.as_bytes()[href_no_query.len() - 4..]
                                    .eq_ignore_ascii_case(b".zip");
                            if !href_no_query.ends_with('/') && is_zip {
                                let raw_name =
                                    href_no_query.rsplit('/').next().unwrap_or(href_no_query);
                                let name = percent_decode(raw_name);
                                if validate_filename(&name).is_ok()
                                    && seen_names.insert(name.clone())
                                {
                                    entries.push(RemoteBackupEntry {
                                        name,
                                        href: std::mem::take(&mut href),
                                        size_bytes: size,
                                        last_modified: modified.take(),
                                    });
                                }
                            }
                        }
                        in_response = false;
                        in_propstat = false;
                    }
                }
                current_tag = DavTag::Other;
                text_buf.clear();
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    entries
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn percent_encode_segment(input: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{:02X}", b);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_join_dir_url_and_validation() {
        assert_eq!(
            join_dir_url("https://dav.jianguoyun.com/dav/", "/KeloNoteBackups"),
            "https://dav.jianguoyun.com/dav/KeloNoteBackups/"
        );
        assert!(validate_filename("backup-1.zip").is_ok());
        assert!(validate_filename("../evil.zip").is_err());
        assert!(validate_filename("a/b.zip").is_err());
        assert!(validate_filename(" bad.zip").is_err());
        assert!(validate_filename(".").is_err());

        let bad_host = WebDavConfig {
            url: "https://".to_string(),
            username: String::new(),
            password: String::new(),
            remote_dir: "/KeloNoteBackups".to_string(),
        };
        assert!(validate_config(&bad_host).is_err());

        let bad_query = WebDavConfig {
            url: "https://dav.example.com/dav?token=1".to_string(),
            username: String::new(),
            password: String::new(),
            remote_dir: "/KeloNoteBackups".to_string(),
        };
        assert!(validate_config(&bad_query).is_err());

        let bad_dir = WebDavConfig {
            url: "https://dav.example.com/dav".to_string(),
            username: String::new(),
            password: String::new(),
            remote_dir: "/../secret".to_string(),
        };
        assert!(validate_config(&bad_dir).is_err());
    }

    #[test]
    fn test_parse_propfind_ignores_404_propstat_overrides() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/dav/KeloNoteBackups/kelonote-backup-20260401.zip</d:href>
            <d:propstat>
              <d:prop>
                <d:getcontentlength>4096</d:getcontentlength>
                <d:getlastmodified>Wed, 01 Apr 2026 10:00:00 GMT</d:getlastmodified>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
            <d:propstat>
              <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:getcontentlength>0</d:getcontentlength>
              </d:prop>
              <d:status>HTTP/1.1 404 Not Found</d:status>
            </d:propstat>
          </d:response>
        </d:multistatus>"#;
        let list = parse_propfind_zip_entries(xml);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "kelonote-backup-20260401.zip");
        assert_eq!(list[0].size_bytes, Some(4096));
        assert_eq!(
            list[0].last_modified.as_deref(),
            Some("Wed, 01 Apr 2026 10:00:00 GMT")
        );
    }

    #[test]
    fn test_parse_propfind_with_entities_collections_and_dedup() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/dav/KeloNoteBackups/folder.zip/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/dav/KeloNoteBackups/implicit-dir.zip/</d:href>
            <d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/dav/KeloNoteBackups/..%2Fevil.zip</d:href>
            <d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/dav/KeloNoteBackups/kelonote%20a&amp;b.zip</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype/>
                <d:getcontentlength>4096</d:getcontentlength>
                <d:getlastmodified>Mon, 30 Nov 2026 06:00:00 GMT</d:getlastmodified>
                <d:lockdiscovery><d:activelock><d:locktoken><d:href>opaquelocktoken:12345</d:href></d:locktoken></d:activelock></d:lockdiscovery>
              </d:prop>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>/dav/KeloNoteBackups/kelonote%20a&amp;b.zip</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype/>
                <d:getcontentlength>4096</d:getcontentlength>
              </d:prop>
            </d:propstat>
          </d:response>
        </d:multistatus>"#;
        let entries = parse_propfind_zip_entries(xml);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "kelonote a&b.zip");
        assert_eq!(entries[0].size_bytes, Some(4096));
    }
}
