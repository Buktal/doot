//! Shared cross-crate utilities used by both the orchestration core and protocol adapters:
//! RFC 4648 base64 encoding/decoding, native inline image MIME detection, and canonical path containment.

use std::path::Path;

use base64::{Engine as _, engine::general_purpose::STANDARD};

/// Encodes raw bytes into standard RFC 4648 base64 with `=` padding.
pub fn encode_base64(input: &[u8]) -> String {
    STANDARD.encode(input)
}

/// Decodes a standard RFC 4648 base64 string (ignoring ASCII whitespace) into raw bytes.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    STANDARD
        .decode(&cleaned)
        .map_err(|_| "无效的 Base64 编码".to_string())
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

    /// Verifies RFC 4648 base64 encoding and decoding across empty, 1-byte, 2-byte, and 3-byte inputs.
    #[test]
    fn encodes_standard_base64_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(decode_base64("Zm9v\nYmFy").unwrap(), b"foobar");
        assert!(decode_base64("not-base64!").is_err());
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
