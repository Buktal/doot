//! Zero-dependency RFC 4648 base64 codec, MIME sniffing, and safe filename/ID helpers for managed attachments.

use std::path::Path;

const BASE64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Encodes raw bytes into standard base64 with `=` padding.
pub(crate) fn encode_base64(input: &[u8]) -> String {
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;

        output.push(BASE64_TABLE[((triple >> 18) & 0x3F) as usize] as char);
        output.push(BASE64_TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            output.push(BASE64_TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(BASE64_TABLE[(triple & 0x3F) as usize] as char);
        } else {
            output.push('=');
        }
    }
    output
}

/// Decodes a standard base64 string (ignoring ASCII whitespace and optional data URL prefix) into raw bytes.
pub(crate) fn decode_base64(raw: &str) -> Result<Vec<u8>, String> {
    let payload = raw
        .trim()
        .split_once(";base64,")
        .map(|(_, rest)| rest)
        .unwrap_or(raw.trim());
    let cleaned: Vec<u8> = payload
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.len() % 4 != 0 {
        return Err("无效的 Base64 编码长度".into());
    }
    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for chunk in cleaned.chunks_exact(4) {
        let mut vals = [0u8; 4];
        let mut pad = 0usize;
        for (i, &byte) in chunk.iter().enumerate() {
            if byte == b'=' {
                if i < 2 {
                    return Err("无效的 Base64 填充".into());
                }
                pad += 1;
                vals[i] = 0;
            } else {
                if pad > 0 {
                    return Err("无效的 Base64 填充位置".into());
                }
                vals[i] = decode_base64_digit(byte).ok_or_else(|| "无效的 Base64 字符".to_string())?;
            }
        }
        let triple = ((vals[0] as u32) << 18)
            | ((vals[1] as u32) << 12)
            | ((vals[2] as u32) << 6)
            | (vals[3] as u32);
        out.push(((triple >> 16) & 0xFF) as u8);
        if pad < 2 {
            out.push(((triple >> 8) & 0xFF) as u8);
        }
        if pad < 1 {
            out.push((triple & 0xFF) as u8);
        }
    }
    Ok(out)
}

/// Maps one standard base64 ASCII byte to its 6-bit value.
fn decode_base64_digit(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Infers a canonical MIME type from optional explicit hint, magic header bytes, and file extension.
pub(crate) fn detect_mime_type(
    file_name: &str,
    explicit_hint: Option<&str>,
    head_bytes: &[u8],
) -> String {
    if let Some(sniffed) = sniff_magic_mime(head_bytes) {
        return sniffed.to_string();
    }
    if let Some(hint) = explicit_hint
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.contains('/'))
    {
        let normalized = hint
            .split(';')
            .next()
            .unwrap_or(hint)
            .trim()
            .to_ascii_lowercase();
        if normalized != "application/octet-stream" {
            return normalized;
        }
    }
    mime_from_extension(file_name)
        .unwrap_or("application/octet-stream")
        .to_string()
}

/// Identifies common inline media formats from leading file magic bytes.
fn sniff_magic_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 5 && &bytes[..5] == b"%PDF-" {
        return Some("application/pdf");
    }
    None
}

/// Maps common file extensions to MIME types for documents, images, code, and archives.
fn mime_from_extension(file_name: &str) -> Option<&'static str> {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "bmp" => Some("image/bmp"),
        "pdf" => Some("application/pdf"),
        "txt" | "log" | "env" => Some("text/plain"),
        "md" | "markdown" => Some("text/markdown"),
        "json" | "jsonl" => Some("application/json"),
        "csv" => Some("text/csv"),
        "xml" => Some("application/xml"),
        "html" | "htm" => Some("text/html"),
        "css" => Some("text/css"),
        "js" | "mjs" | "cjs" => Some("text/javascript"),
        "ts" | "tsx" | "jsx" => Some("text/typescript"),
        "rs" | "py" | "go" | "java" | "c" | "cpp" | "h" | "hpp" | "sh" | "ps1" | "toml"
        | "yaml" | "yml" | "sql" => Some("text/plain"),
        "zip" => Some("application/zip"),
        _ => None,
    }
}

/// Returns whether a MIME type is a natively inlineable raster image across core providers.
pub(crate) fn is_native_inline_image(mime_type: &str) -> bool {
    matches!(
        mime_type,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}

/// Sanitizes an arbitrary filename to a safe basename without path separators or control characters.
pub(crate) fn sanitize_file_name(raw: &str, fallback: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(raw)
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '/' && *ch != '\\' && *ch != ':')
        .take(180)
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Extracts a safe lowercase ASCII file extension (max 10 chars) suitable for claimed storage file names.
pub(crate) fn safe_extension(file_name: &str, mime_type: &str) -> Option<String> {
    if let Some(ext) = Path::new(file_name).extension().and_then(|e| e.to_str()) {
        let cleaned: String = ext
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .take(10)
            .collect();
        if !cleaned.is_empty() {
            return Some(cleaned.to_ascii_lowercase());
        }
    }
    let inferred = match mime_type {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        "text/markdown" => "md",
        "application/json" => "json",
        _ => return None,
    };
    Some(inferred.to_string())
}

/// Validates that an attachment identifier contains only safe filename characters without traversal segments.
pub(crate) fn is_safe_attachment_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.contains("..")
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.')
}
