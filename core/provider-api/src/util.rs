//! Shared cross-crate utilities used by both the orchestration core and protocol adapters:
//! RFC 4648 base64 encoding, native inline image MIME detection, and canonical path containment.

use std::path::Path;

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

/// Verifies that a canonical target path stays strictly inside `canonical_root` without matching sibling prefixes.
/// Applies case-insensitive prefix matching on Windows while requiring a path separator boundary.
pub fn is_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    #[cfg(not(windows))]
    {
        candidate.starts_with(canonical_root)
    }
    #[cfg(windows)]
    {
        if candidate.starts_with(canonical_root) {
            return true;
        }
        let root_str = canonical_root
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        let cand_str = candidate
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        if cand_str == root_str {
            return true;
        }
        cand_str
            .strip_prefix(&root_str)
            .is_some_and(|rest| rest.starts_with('\\') || rest.starts_with('/'))
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    /// Verifies RFC 4648 base64 encoding across empty, 1-byte, 2-byte, and 3-byte inputs.
    #[test]
    fn encodes_standard_base64_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    /// Verifies native inline raster image MIME classification.
    #[test]
    fn classifies_native_inline_images() {
        assert!(is_native_inline_image("image/png"));
        assert!(is_native_inline_image("image/jpeg"));
        assert!(is_native_inline_image("image/gif"));
        assert!(is_native_inline_image("image/webp"));
        assert!(!is_native_inline_image("image/svg+xml"));
        assert!(!is_native_inline_image("application/pdf"));
    }

    /// Verifies canonical root containment rejects sibling directory prefixes.
    #[test]
    fn rejects_sibling_prefix_escape() {
        let root = Path::new("/tmp/workspace");
        assert!(is_within_canonical_root(root, Path::new("/tmp/workspace")));
        assert!(is_within_canonical_root(
            root,
            Path::new("/tmp/workspace/src/main.rs")
        ));
        assert!(!is_within_canonical_root(
            root,
            Path::new("/tmp/workspace-other/secret.txt")
        ));
    }
}
