//! Shared attachment delivery helpers for Rust protocol adapters (Codex and Antigravity ACP).
//! Formats appended local file path notes without breaking leading native `/command` prefixes,
//! and reads/base64-encodes natively inlineable images within provider byte caps.

use std::{collections::HashSet, fs};

use doot_provider_api::TurnAttachmentMeta;

const BASE64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Encodes raw bytes into standard RFC 4648 base64 with `=` padding.
pub fn encode_base64(input: &[u8]) -> String {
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

/// Returns whether `mime_type` is a natively inlineable raster image across core providers.
pub fn is_native_inline_image(mime_type: &str) -> bool {
    matches!(
        mime_type,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}

/// Reads and base64-encodes a claimed raster image if it fits within single-file and remaining total caps.
pub fn read_inline_image_base64(
    attachment: &TurnAttachmentMeta,
    max_single_bytes: u64,
    remaining_total_bytes: &mut u64,
) -> Option<(String, String)> {
    if !is_native_inline_image(&attachment.mime_type) {
        return None;
    }
    if attachment.size_bytes > max_single_bytes || attachment.size_bytes > *remaining_total_bytes {
        return None;
    }
    let path = attachment.claimed_path.as_deref()?;
    let bytes = fs::read(path).ok()?;
    let actual_len = bytes.len() as u64;
    if actual_len == 0 || actual_len > max_single_bytes || actual_len > *remaining_total_bytes {
        return None;
    }
    *remaining_total_bytes = remaining_total_bytes.saturating_sub(actual_len);
    Some((attachment.mime_type.clone(), encode_base64(&bytes)))
}

/// Appends claimed attachment local file paths cleanly AFTER `prompt` so leading `/command` tokens stay intact.
pub fn append_attachment_paths(
    prompt: &str,
    attachments: &[TurnAttachmentMeta],
    inlined_ids: &HashSet<&str>,
) -> String {
    if attachments.is_empty() {
        return prompt.to_string();
    }
    let mut lines = Vec::with_capacity(attachments.len() + 1);
    lines.push("Attached files:".to_string());
    for attachment in attachments {
        let Some(path) = attachment.claimed_path.as_deref() else {
            continue;
        };
        let suffix = if inlined_ids.contains(attachment.id.as_str()) {
            ""
        } else {
            " (path reference)"
        };
        lines.push(format!(
            "- {} ({}, {} bytes): {}{}",
            attachment.file_name, attachment.mime_type, attachment.size_bytes, path, suffix
        ));
    }
    if lines.len() == 1 {
        return prompt.to_string();
    }
    let block = lines.join("\n");
    if prompt.trim().is_empty() {
        block
    } else {
        format!("{prompt}\n\n{block}")
    }
}
