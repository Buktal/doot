//! Absolute filesystem path redaction for dynamic host and runtime failure summaries.
//! Replaces Win32 extended-prefix (`\\?\C:\...`, `\\?\UNC\...`), Windows drive-letter,
//! UNC share, and multi-segment POSIX absolute paths with `[PATH]` while keeping surrounding
//! prose, slash commands, URLs, and relative fragments intact.

/// Replacement marker substituted for redacted absolute filesystem paths.
pub const REDACTED_PATH_MARKER: &str = "[PATH]";

/// Maximum interior spaces bridged when looking ahead for a backslash segment terminator
/// inside an unquoted Windows or UNC directory name (e.g. `Program Files\...`).
const MAX_UNQUOTED_SEGMENT_SPACES: usize = 3;

/// Redacts absolute filesystem paths (Win32 extended-prefix, Windows drive-letter, UNC, and
/// POSIX) so dynamic host error messages never expose raw filesystem locations while keeping
/// surrounding prose, slash commands, URLs, and relative fragments readable.
pub fn redact_absolute_paths(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while cursor < bytes.len() {
        let prev = if cursor == 0 {
            None
        } else {
            Some(bytes[cursor - 1])
        };
        if let Some(token_len) = match_absolute_path_at(&input[cursor..], prev) {
            out.push_str(REDACTED_PATH_MARKER);
            cursor += token_len;
            continue;
        }
        let ch = input[cursor..].chars().next().expect("char at boundary");
        out.push(ch);
        cursor += ch.len_utf8();
    }
    out
}

/// Returns the byte length of an absolute filesystem path token starting at the beginning of
/// `rest`, given the raw byte immediately before it, or `None` when this is not a path token.
fn match_absolute_path_at(rest: &str, prev: Option<u8>) -> Option<usize> {
    let bytes = rest.as_bytes();
    let enclosing_quote = prev.filter(|byte| matches!(byte, b'"' | b'\''));
    match bytes[0] {
        // POSIX absolute path (boundary rules also exclude URL path segments).
        b'/' if is_posix_path_boundary(prev) => match_posix_path(rest, enclosing_quote),
        // UNC share or Win32 extended-prefix path.
        b'\\' if bytes.len() >= 2 && bytes[1] == b'\\' && is_unc_path_boundary(prev) => {
            match_unc_path(rest, enclosing_quote)
        }
        // Windows drive-letter path; rejects `scheme://` separators so URLs never match.
        letter
            if letter.is_ascii_alphabetic()
                && bytes.len() >= 4
                && bytes[1] == b':'
                && matches!(bytes[2], b'\\' | b'/')
                && is_drive_path_boundary(prev) =>
        {
            match_drive_path(rest, enclosing_quote)
        }
        _ => None,
    }
}

/// Returns true when the preceding byte permits the start of a POSIX absolute path token.
/// Excludes alphanumerics and URL syntax (`scheme:`, `//`, `?`, `&`, `=`) so links stay intact.
fn is_posix_path_boundary(prev: Option<u8>) -> bool {
    prev.is_none_or(|byte| {
        !byte.is_ascii_alphanumeric() && !matches!(byte, b'/' | b':' | b'.' | b'?' | b'&' | b'=')
    })
}

/// Returns true when the preceding byte permits the start of a UNC share path token.
fn is_unc_path_boundary(prev: Option<u8>) -> bool {
    prev.is_none_or(|byte| !byte.is_ascii_alphanumeric() && !matches!(byte, b'\\' | b':' | b'.'))
}

/// Returns true when the preceding byte permits the start of a Windows drive-letter path token.
fn is_drive_path_boundary(prev: Option<u8>) -> bool {
    prev.is_none_or(|byte| {
        !byte.is_ascii_alphanumeric() && !matches!(byte, b'/' | b'\\' | b':' | b'.')
    })
}

/// Matches a Windows drive-letter absolute path (`C:\...` or `C:/...`).
fn match_drive_path(rest: &str, enclosing_quote: Option<u8>) -> Option<usize> {
    let first_after = rest[3..].chars().next()?;
    if matches!(first_after, '\\' | '/') || !is_path_char(first_after) {
        return None;
    }
    if let Some(end) = match_quoted_span(rest, 3, enclosing_quote) {
        return Some(end);
    }
    let bridge_backslash_spaces = rest.as_bytes()[2] == b'\\';
    consume_unquoted_path(rest, 3, bridge_backslash_spaces)
}

/// Matches a multi-segment POSIX absolute path (`/a/b...`), rejecting single-segment slash
/// commands such as `/plan` or `/compact`.
fn match_posix_path(rest: &str, enclosing_quote: Option<u8>) -> Option<usize> {
    let first_after = rest[1..].chars().next()?;
    if first_after == '/' || !is_path_char(first_after) {
        return None;
    }
    let end = match_quoted_span(rest, 1, enclosing_quote)
        .or_else(|| consume_unquoted_path(rest, 1, false))?;
    // Require at least two non-empty segments so `/plan` and `/plan/` stay intact.
    let inner = rest[1..end].trim_end_matches('/');
    inner.contains('/').then_some(end)
}

/// Matches Win32 extended-prefix (`\\?\C:\...`, `\\?\UNC\server\share...`) and plain UNC
/// (`\\server\share...`) paths, including bare share roots without a trailing subpath.
fn match_unc_path(rest: &str, enclosing_quote: Option<u8>) -> Option<usize> {
    if let Some(after_prefix) = rest.strip_prefix(r"\\?\") {
        // Extended UNC prefix: `\\?\UNC\server\share[\...]` (ASCII case-insensitive `UNC\`).
        if after_prefix.len() >= 4
            && after_prefix[..3].eq_ignore_ascii_case("UNC")
            && after_prefix.as_bytes()[3] == b'\\'
        {
            let share_end = consume_server_and_share(rest, r"\\?\UNC\".len())?;
            return Some(extend_unc_tail(rest, share_end, enclosing_quote));
        }
        // Extended drive prefix: `\\?\C:\[...]` or `\\?\C:/[...]`.
        let bytes = after_prefix.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/')
        {
            let root_end = r"\\?\C:\".len();
            return Some(extend_unc_tail(rest, root_end, enclosing_quote));
        }
        return None;
    }
    let share_end = consume_server_and_share(rest, 2)?;
    Some(extend_unc_tail(rest, share_end, enclosing_quote))
}

/// Consumes `<server>\<share>` starting at `start`, returning the byte offset immediately
/// after `<share>` when both segments are non-empty.
fn consume_server_and_share(rest: &str, start: usize) -> Option<usize> {
    let server_end = consume_segment(rest, start);
    if server_end == start || rest.as_bytes().get(server_end) != Some(&b'\\') {
        return None;
    }
    let share_start = server_end + 1;
    let share_end = consume_segment(rest, share_start);
    (share_end > share_start).then_some(share_end)
}

/// Extends a matched UNC or extended-prefix root through any optional subpath while preserving
/// the matched root itself when no subpath follows.
fn extend_unc_tail(rest: &str, root_end: usize, enclosing_quote: Option<u8>) -> usize {
    if let Some(quoted_end) = match_quoted_span(rest, root_end, enclosing_quote) {
        return quoted_end;
    }
    consume_unquoted_path(rest, root_end, true).unwrap_or(root_end)
}

/// Consumes a single path segment (excluding `/` and `\`) starting at `start`.
fn consume_segment(text: &str, start: usize) -> usize {
    let mut end = start;
    for (rel, ch) in text[start..].char_indices() {
        if matches!(ch, '\\' | '/') || !is_path_char(ch) {
            break;
        }
        end = start + rel + ch.len_utf8();
    }
    end
}

/// When the path is immediately preceded by `"` or `'`, consumes through the matching closing
/// quote on the same line so spaced filenames inside quotes stay fully covered.
fn match_quoted_span(text: &str, min_end: usize, enclosing_quote: Option<u8>) -> Option<usize> {
    let quote = enclosing_quote? as char;
    for (rel, ch) in text[min_end..].char_indices() {
        if matches!(ch, '\n' | '\r' | '\0') {
            return None;
        }
        if ch == quote {
            let end = min_end + rel;
            return (end >= min_end).then_some(end);
        }
    }
    None
}

/// Consumes the longest unquoted path-token run from `start`, optionally bridging interior
/// spaces only when a backslash segment separator follows within the same Windows/UNC segment,
/// then trims trailing ASCII sentence punctuation.
fn consume_unquoted_path(text: &str, start: usize, bridge_backslash_spaces: bool) -> Option<usize> {
    let mut end = start;
    let bytes = text.as_bytes();
    while end < bytes.len() {
        let ch = text[end..].chars().next().expect("char at boundary");
        if is_path_char(ch) {
            end += ch.len_utf8();
            continue;
        }
        if bridge_backslash_spaces
            && ch == ' '
            && end > start
            && has_backslash_segment_continuation(text, end)
        {
            end += 1;
            continue;
        }
        break;
    }
    while end > start && matches!(bytes[end - 1], b'.' | b',' | b';' | b':' | b'!' | b'?') {
        end -= 1;
    }
    (end > start).then_some(end)
}

/// Returns true when the space at `space_idx` sits inside an unquoted Windows/UNC directory
/// segment that continues to a `\` separator within `MAX_UNQUOTED_SEGMENT_SPACES` spaces,
/// preventing trailing English prose from being absorbed into `[PATH]`.
fn has_backslash_segment_continuation(text: &str, space_idx: usize) -> bool {
    let mut idx = space_idx + 1;
    let mut saw_word_char = false;
    let mut spaces = 0usize;
    while idx < text.len() {
        let ch = text[idx..].chars().next().expect("char at boundary");
        if ch == '\\' {
            // Reject a new UNC token (` \\server`) immediately after a space.
            return saw_word_char;
        }
        if ch == '/' {
            return false;
        }
        if is_path_char(ch) {
            saw_word_char = true;
            idx += ch.len_utf8();
            continue;
        }
        if ch == ' ' && saw_word_char && spaces < MAX_UNQUOTED_SEGMENT_SPACES {
            spaces += 1;
            saw_word_char = false;
            idx += 1;
            continue;
        }
        return false;
    }
    false
}

/// Returns true for characters allowed inside an unquoted filesystem path token.
/// Includes Unicode letters/digits (e.g. CJK folder names) while excluding whitespace,
/// quotes, brackets, and ASCII/CJK sentence punctuation.
fn is_path_char(ch: char) -> bool {
    if ch.is_ascii() {
        ch.is_ascii_alphanumeric()
            || matches!(
                ch,
                '\\' | '/' | '.' | '_' | '-' | '~' | '+' | '@' | '#' | '%' | '=' | '$'
            )
    } else {
        ch.is_alphanumeric()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies Windows drive, UNC, extended-prefix, non-ASCII, and POSIX absolute paths are
    /// replaced with `[PATH]` while trailing prose, slash commands, URLs, and relative fragments
    /// stay readable and intact.
    #[test]
    fn redacts_absolute_filesystem_paths_and_preserves_surrounding_prose() {
        // Quoted Windows path with spaces stays fully covered while keeping surrounding prose.
        let installer = "探测安装状态失败：无法启动安装进程：程序 \"C:\\Program Files\\Vendor App\\claude.exe\" 无法启动（os error 2）";
        assert_eq!(
            redact_absolute_paths(installer),
            "探测安装状态失败：无法启动安装进程：程序 \"[PATH]\" 无法启动（os error 2）"
        );

        // Unquoted Windows path with spaced directory segments redacts the path but keeps trailing English prose.
        let unquoted_spaced = r"failed to open C:\Program Files\Vendor App\claude.exe for reading";
        assert_eq!(
            redact_absolute_paths(unquoted_spaced),
            "failed to open [PATH] for reading"
        );

        // Non-ASCII (CJK) Windows path segments are fully redacted without leaking usernames.
        let unicode_win = r"无法读取 C:\Users\张三\项目\secret.txt 文件";
        assert_eq!(redact_absolute_paths(unicode_win), "无法读取 [PATH] 文件");

        // Win32 extended drive prefix and bare root are both redacted.
        assert_eq!(
            redact_absolute_paths(&format!("读取 {} 失败", r"\\?\C:\Users\Alice\config.toml")),
            "读取 [PATH] 失败"
        );
        assert_eq!(
            redact_absolute_paths(r"cannot stat \\?\C:\ now"),
            "cannot stat [PATH] now"
        );

        // Win32 extended UNC prefix (`\\?\UNC\server\share...`) is redacted.
        assert_eq!(
            redact_absolute_paths(r"failed to read \\?\UNC\FILESERVER\shared\secret.key now"),
            "failed to read [PATH] now"
        );
        assert_eq!(
            redact_absolute_paths(r"mount \\?\UNC\FILESERVER\shared failed"),
            "mount [PATH] failed"
        );

        // Plain UNC paths (full and bare share root) redact without swallowing trailing English prose.
        assert_eq!(
            redact_absolute_paths(r"cannot open \\FILESERVER\shared\secrets.txt for reading"),
            "cannot open [PATH] for reading"
        );
        assert_eq!(
            redact_absolute_paths(r"cannot open \\FILESERVER\shared for reading"),
            "cannot open [PATH] for reading"
        );

        // Two separate Windows/POSIX paths in one sentence stay distinct without bridging across prose.
        assert_eq!(
            redact_absolute_paths(r"copy C:\Users\Alice\a.txt to D:\Users\Bob\b.txt failed"),
            "copy [PATH] to [PATH] failed"
        );
        assert_eq!(
            redact_absolute_paths("copy /tmp/a.txt to /tmp/b.txt failed"),
            "copy [PATH] to [PATH] failed"
        );

        // Multi-segment POSIX paths (quoted and unquoted) redact while keeping trailing English prose.
        assert_eq!(
            redact_absolute_paths("找不到可执行的 claude：/Users/alice/.claude/local/claude"),
            "找不到可执行的 claude：[PATH]"
        );
        assert_eq!(
            redact_absolute_paths("failed to read /etc/a.toml due to permission denied"),
            "failed to read [PATH] due to permission denied"
        );
        assert_eq!(
            redact_absolute_paths("cannot run '/Users/Alice Smith/my app/bin' right now"),
            "cannot run '[PATH]' right now"
        );
        assert_eq!(
            redact_absolute_paths("写入 /var/log/pamu/run.log 失败"),
            "写入 [PATH] 失败"
        );

        // URLs, slash commands, relative fragments, times, and plain prose stay unchanged.
        for readable in [
            "登录地址 https://accounts.google.com/o/oauth2/auth?client_id=abc 已打开",
            "请求被拒绝：https://api.example.com/v1/chat 返回 403",
            "请先执行 /plan 或 /compact 命令再继续",
            "检测到 and/or 组合与 12:30 时间戳",
            "单文件编辑保存超过 2 MiB 上限",
            "找不到 Provider 实例：claude-work",
        ] {
            assert_eq!(
                redact_absolute_paths(readable),
                readable,
                "readable text must stay unchanged: {readable}"
            );
        }
    }
}
