//! Shared credential-redaction engine used by turn failure construction, offline diagnostic
//! bundles, desktop host IPC error sanitization, and desktop updater error sanitization.
//! Scrubs URL userinfo, URL query secrets, Bearer/Basic headers, standalone API keys/JWTs,
//! sensitive key-value assignments, absolute filesystem paths, and transient instance secrets
//! while honoring explicit LLM token-count/budget allowlist keys.

/// Replacement marker substituted for redacted secret values.
pub const REDACTED_MARKER: &str = "[REDACTED]";

/// Replacement marker substituted for redacted absolute filesystem paths.
pub const REDACTED_PATH_MARKER: &str = "[PATH]";

/// Redacts absolute filesystem paths (Win32 extended-prefix, Windows drive-letter, UNC, and
/// POSIX) so dynamic host error messages never expose raw filesystem locations while keeping
/// surrounding prose, URLs, and relative fragments readable.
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
    match bytes[0] {
        // POSIX absolute path (boundary rules also exclude URL path segments).
        b'/' if is_posix_path_boundary(prev) => match_posix_path(rest),
        // UNC share or Win32 extended-prefix path.
        b'\\' if bytes.len() >= 2 && bytes[1] == b'\\' && is_unc_path_boundary(prev) => {
            match_unc_path(rest)
        }
        // Windows drive-letter path; rejects `scheme://` separators so URLs never match.
        letter
            if letter.is_ascii_alphabetic()
                && bytes.len() >= 4
                && bytes[1] == b':'
                && matches!(bytes[2], b'\\' | b'/')
                && bytes[3] != b'\\'
                && bytes[3] != b'/'
                && is_path_byte(bytes[3])
                && is_drive_path_boundary(prev) =>
        {
            consume_path_token(rest, 3)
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

/// Matches a POSIX absolute path, requiring either a second segment or a reasonably long
/// single segment so short prose fragments such as `/x` never match.
fn match_posix_path(rest: &str) -> Option<usize> {
    let bytes = rest.as_bytes();
    if bytes
        .get(1)
        .is_none_or(|byte| !is_path_byte(*byte) || *byte == b'/')
    {
        return None;
    }
    let end = consume_path_token(rest, 1)?;
    (end >= 4 || rest[1..end].contains('/')).then_some(end)
}

/// Matches a UNC path: `\\?\` extended prefixes dispatch onto their drive path, while plain
/// `\\server\share` tokens require non-empty server and share segments.
fn match_unc_path(rest: &str) -> Option<usize> {
    if let Some(after_prefix) = rest.strip_prefix(r"\\?\") {
        let bytes = after_prefix.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/')
        {
            return consume_path_token(rest, r"\\?\C:\".len());
        }
        return None;
    }
    let bytes = rest.as_bytes();
    let mut idx = 2;
    while idx < bytes.len() && bytes[idx] != b'\\' && bytes[idx] != b'/' && is_path_byte(bytes[idx])
    {
        idx += 1;
    }
    if idx == 2 || idx >= bytes.len() || bytes[idx] != b'\\' {
        return None;
    }
    idx += 1;
    let share_start = idx;
    while idx < bytes.len() && bytes[idx] != b'\\' && bytes[idx] != b'/' && is_path_byte(bytes[idx])
    {
        idx += 1;
    }
    if idx == share_start {
        return None;
    }
    consume_path_token(rest, idx)
}

/// Consumes the longest path-token run from `start`, joining interior single spaces so spaced
/// Windows install paths stay fully covered, then trims trailing sentence punctuation.
/// Returns the exclusive end offset relative to the token start, or `None` when empty.
fn consume_path_token(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut end = start;
    while end < bytes.len() {
        let byte = bytes[end];
        if is_path_byte(byte) {
            end += 1;
            continue;
        }
        if byte == b' '
            && end > start
            && is_path_byte(bytes[end - 1])
            && bytes.get(end + 1).is_some_and(|next| is_path_byte(*next))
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

/// Returns true for ASCII characters consumed inside a filesystem path token.
/// Deliberately excludes quotes, brackets, whitespace, and punctuation terminators.
fn is_path_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'\\' | b'/' | b'.' | b'_' | b'-' | b'~' | b'+' | b'@' | b'#' | b'%' | b'=' | b'$'
        )
}

/// Redacts common credential patterns (URL userinfo, URL query secrets, Bearer/Basic headers, API keys, JWTs, and secret key-value pairs).
pub fn redact_secrets(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let step1 = redact_url_credentials(input);
    let step2 = redact_url_query_secrets(&step1);
    let step3 = redact_auth_schemes(&step2);
    let step4 = redact_key_value_secrets(&step3);
    redact_known_key_tokens(&step4)
}

/// Scrubs both exact active instance secret values and general credential patterns from text.
pub fn redact_secrets_with_values(input: &str, known_secrets: &[String]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut scrubbed = input.to_string();
    // Replace longer secrets first so substrings never leave partial matches behind.
    let mut sorted: Vec<&str> = known_secrets
        .iter()
        .map(String::as_str)
        .filter(|value| value.len() >= 4)
        .collect();
    sorted.sort_by_key(|value| std::cmp::Reverse(value.len()));
    for secret in sorted {
        if scrubbed.contains(secret) {
            scrubbed = scrubbed.replace(secret, REDACTED_MARKER);
        }
    }
    redact_secrets(&scrubbed)
}

/// Identifies key names whose assigned values carry credentials or secrets.
/// Enforces ZCode's sensitive-key family while explicitly allowlisting LLM token-count/budget keys
/// and never allowlisting wildcard `*_tokens` (so `access_tokens`, `refresh_tokens`, `session_tokens` are always redacted).
pub fn is_sensitive_key(key: &str) -> bool {
    let compact: String = key
        .chars()
        .filter(|ch| *ch != '_' && *ch != '-')
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    if compact.is_empty() || is_allowlisted_non_sensitive_key(&compact) {
        return false;
    }
    const SENSITIVE_SUBSTRINGS: &[&str] = &[
        "password",
        "passwd",
        "pwd",
        "secret",
        "token",
        "credential",
        "apikey",
        "accesskey",
        "privatekey",
        "auth",
        "cookie",
        "dsn",
        "connstr",
        "connstring",
        "connectionstr",
        "connectionstring",
        "databaseurl",
        "dburl",
    ];
    SENSITIVE_SUBSTRINGS
        .iter()
        .any(|needle| compact.contains(needle))
}

/// Replaces embedded `scheme://userinfo@host` credentials with `scheme://[REDACTED]@host`.
fn redact_url_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(scheme_sep) = rest.find("://") {
        let authority_start = scheme_sep + 3;
        let after_scheme = &rest[authority_start..];
        let authority_end = after_scheme
            .find(|ch: char| {
                ch.is_whitespace() || matches!(ch, '/' | '?' | '#' | '"' | '\'' | ')' | '>' | ']')
            })
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];
        if let Some(at_pos) = authority.rfind('@') {
            out.push_str(&rest[..authority_start]);
            out.push_str(REDACTED_MARKER);
            out.push_str(&authority[at_pos..]);
            rest = &after_scheme[authority_end..];
        } else {
            out.push_str(&rest[..authority_start]);
            rest = after_scheme;
        }
    }
    out.push_str(rest);
    out
}

/// Redacts sensitive URL query parameter values (such as `?api_key=...&access_token=...`) while preserving benign params.
fn redact_url_query_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut idx = 0;

    while idx < bytes.len() {
        if matches!(bytes[idx], b'?' | b'&') {
            let key_start = idx + 1;
            if key_start < bytes.len() && is_key_start_byte(bytes[key_start]) {
                let key_end = key_start
                    + input[key_start..]
                        .bytes()
                        .take_while(|b| is_key_byte(*b))
                        .count();
                let key = &input[key_start..key_end];
                if key_end < bytes.len()
                    && bytes[key_end] == b'='
                    && (is_sensitive_key(key) || key.eq_ignore_ascii_case("key"))
                {
                    let val_start = key_end + 1;
                    let val_end = val_start
                        + input[val_start..]
                            .bytes()
                            .take_while(|b| {
                                !b.is_ascii_whitespace()
                                    && !matches!(
                                        *b,
                                        b'&' | b'#'
                                            | b'"'
                                            | b'\''
                                            | b')'
                                            | b']'
                                            | b'}'
                                            | b','
                                            | b';'
                                            | b'>'
                                    )
                            })
                            .count();
                    let raw_val = &input[val_start..val_end];
                    if !raw_val.is_empty() && raw_val != REDACTED_MARKER {
                        out.push_str(&input[idx..val_start]);
                        out.push_str(REDACTED_MARKER);
                        idx = val_end;
                        continue;
                    }
                }
            }
        }

        let ch = input[idx..].chars().next().unwrap();
        out.push(ch);
        idx += ch.len_utf8();
    }
    out
}

/// Redacts HTTP `Bearer <token>` and `Basic <token>` authorization values case-insensitively.
fn redact_auth_schemes(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut idx = 0;

    while idx < bytes.len() {
        let matched_scheme = if starts_with_word_ci(input, idx, "Bearer") {
            Some("Bearer")
        } else if starts_with_word_ci(input, idx, "Basic") {
            Some("Basic")
        } else {
            None
        };

        if let Some(scheme) = matched_scheme {
            let after_scheme = idx + scheme.len();
            let ws_len = input[after_scheme..]
                .bytes()
                .take_while(|b| *b == b' ' || *b == b'\t')
                .count();
            if ws_len > 0 {
                let token_start = after_scheme + ws_len;
                let token_len = input[token_start..]
                    .bytes()
                    .take_while(|b| is_token_byte(*b))
                    .count();
                if token_len >= 1 {
                    out.push_str(&input[idx..token_start]);
                    out.push_str(REDACTED_MARKER);
                    idx = token_start + token_len;
                    continue;
                }
            }
        }

        let ch = input[idx..].chars().next().unwrap();
        out.push(ch);
        idx += ch.len_utf8();
    }
    out
}

/// Redacts sensitive key-value assignments such as `api_key=...`, `"password": "..."`, or `x-api-key: ...`.
fn redact_key_value_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut idx = 0;

    while idx < bytes.len() {
        if is_key_start_byte(bytes[idx]) && (idx == 0 || !is_key_byte(bytes[idx - 1])) {
            let key_end = idx + input[idx..].bytes().take_while(|b| is_key_byte(*b)).count();
            let key = &input[idx..key_end];
            let preceded_by_query = idx > 0 && matches!(bytes[idx - 1], b'?' | b'&');
            if is_sensitive_key(key)
                && let Some((val_start, val_end)) =
                    locate_assigned_value(input, key_end, preceded_by_query)
            {
                if key.eq_ignore_ascii_case("authorization")
                    && let Some(next_idx) = redact_auth_header_scheme(input, idx, val_end, &mut out)
                {
                    idx = next_idx;
                    continue;
                }
                let raw_val = &input[val_start..val_end];
                if !raw_val.is_empty() && raw_val != REDACTED_MARKER {
                    out.push_str(&input[idx..val_start]);
                    if raw_val.starts_with('[') || raw_val.starts_with('{') {
                        out.push('"');
                        out.push_str(REDACTED_MARKER);
                        out.push('"');
                    } else {
                        out.push_str(REDACTED_MARKER);
                    }
                    idx = val_end;
                    continue;
                }
            }
        }

        let ch = input[idx..].chars().next().unwrap();
        out.push(ch);
        idx += ch.len_utf8();
    }
    out
}

/// Preserves the scheme token in `Authorization: <scheme> <credential>` and redacts the credential value.
fn redact_auth_header_scheme(
    input: &str,
    key_start: usize,
    scheme_end: usize,
    out: &mut String,
) -> Option<usize> {
    let ws_len = input[scheme_end..]
        .bytes()
        .take_while(|b| *b == b' ' || *b == b'\t')
        .count();
    if ws_len == 0 {
        return None;
    }
    let cred_start = scheme_end + ws_len;
    if input[cred_start..].starts_with(REDACTED_MARKER) {
        let end = cred_start + REDACTED_MARKER.len();
        out.push_str(&input[key_start..end]);
        return Some(end);
    }
    let cred_len = input[cred_start..]
        .bytes()
        .take_while(|b| {
            !b.is_ascii_whitespace()
                && !matches!(*b, b',' | b';' | b')' | b']' | b'}' | b'"' | b'\'')
        })
        .count();
    if cred_len == 0 {
        return None;
    }
    out.push_str(&input[key_start..cred_start]);
    out.push_str(REDACTED_MARKER);
    Some(cred_start + cred_len)
}

/// Redacts standalone provider API keys and JWTs wherever they appear in text.
fn redact_known_key_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut idx = 0;

    while idx < bytes.len() {
        if is_secret_token_byte(bytes[idx]) && (idx == 0 || !is_secret_token_byte(bytes[idx - 1])) {
            let token_end = idx
                + input[idx..]
                    .bytes()
                    .take_while(|b| is_secret_token_byte(*b))
                    .count();
            let token = &input[idx..token_end];
            if is_known_secret_token(token) {
                out.push_str(REDACTED_MARKER);
                idx = token_end;
                continue;
            }
        }

        let ch = input[idx..].chars().next().unwrap();
        out.push(ch);
        idx += ch.len_utf8();
    }
    out
}

/// Checks whether `input[idx..]` begins with ASCII `word` on a leading word boundary.
fn starts_with_word_ci(input: &str, idx: usize, word: &str) -> bool {
    if idx > 0 && input.as_bytes()[idx - 1].is_ascii_alphanumeric() {
        return false;
    }
    let Some(slice) = input.get(idx..idx + word.len()) else {
        return false;
    };
    slice.eq_ignore_ascii_case(word)
}

/// Checks whether a normalized lowercase key without `_`/`-` belongs to the explicit non-sensitive allowlist.
fn is_allowlisted_non_sensitive_key(compact: &str) -> bool {
    if matches!(
        compact,
        "publickey"
            | "keyword"
            | "keywords"
            | "tokenizer"
            | "tokencount"
            | "buildsnapshot"
            | "author"
            | "authors"
            | "authority"
            | "authored"
    ) {
        return true;
    }
    if is_allowlisted_token_count_key(compact) {
        return true;
    }
    if let Some(without_total) = compact.strip_prefix("total")
        && is_allowlisted_token_count_key(without_total)
    {
        return true;
    }
    false
}

/// Checks whether a compact lowercase key matches an explicit LLM token-count or budget field.
fn is_allowlisted_token_count_key(compact: &str) -> bool {
    let prefix = compact
        .strip_suffix("tokensdetails")
        .or_else(|| compact.strip_suffix("tokens"))
        .or_else(|| compact.strip_suffix("tokencount"));
    let Some(prefix) = prefix else {
        return false;
    };
    if matches!(
        prefix,
        "prompt"
            | "completion"
            | "total"
            | "input"
            | "output"
            | "reasoning"
            | "max"
            | "budget"
            | "audio"
            | "candidates"
            | "thoughts"
            | "acceptedprediction"
            | "rejectedprediction"
            | "tooluseprompt"
            | "maxoutput"
            | "maxcompletion"
            | "promptcachehit"
            | "promptcachemiss"
            | "cached"
            | "uncached"
            | "cachedinput"
            | "uncachedinput"
            | "cachedread"
            | "cachedwrite"
            | "cachedcontent"
            | "cachedreadinput"
            | "cachedwriteinput"
            | "cachedcontentinput"
            | "uncachedread"
            | "uncachedwrite"
            | "uncachedcontent"
            | "uncachedreadinput"
            | "uncachedwriteinput"
            | "uncachedcontentinput"
            | "cacheread"
            | "cachewrite"
            | "cachecreation"
            | "cachereadinput"
            | "cachewriteinput"
            | "cachecreationinput"
    ) {
        return true;
    }
    // Also allow ephemeral_<N>[m|h]_input_tokens (e.g., Anthropic cache TTL usage breakdown).
    if let Some(rest) = prefix
        .strip_prefix("ephemeral")
        .and_then(|s| s.strip_suffix("input"))
        && rest.len() >= 2
        && matches!(rest.as_bytes().last(), Some(b'm' | b'h'))
        && rest[..rest.len() - 1]
            .bytes()
            .all(|byte| byte.is_ascii_digit())
    {
        return true;
    }
    false
}

/// Locates the value span immediately following a key and `=` or `:` delimiter, handling quotes and JSON containers.
fn locate_assigned_value(
    input: &str,
    mut cursor: usize,
    preceded_by_query: bool,
) -> Option<(usize, usize)> {
    let bytes = input.as_bytes();
    // Allow an optional closing quote around a JSON key name before `:`.
    if cursor < bytes.len() && (bytes[cursor] == b'"' || bytes[cursor] == b'\'') {
        cursor += 1;
    }
    while cursor < bytes.len() && (bytes[cursor] == b' ' || bytes[cursor] == b'\t') {
        cursor += 1;
    }
    if cursor >= bytes.len() || (bytes[cursor] != b'=' && bytes[cursor] != b':') {
        return None;
    }
    cursor += 1;
    while cursor < bytes.len() && (bytes[cursor] == b' ' || bytes[cursor] == b'\t') {
        cursor += 1;
    }
    if cursor >= bytes.len() {
        return None;
    }

    if bytes[cursor] == b'"' || bytes[cursor] == b'\'' {
        let quote = bytes[cursor];
        let val_start = cursor + 1;
        let mut end = val_start;
        while end < bytes.len() && bytes[end] != quote && bytes[end] != b'\n' && bytes[end] != b'\r'
        {
            if bytes[end] == b'\\' && end + 1 < bytes.len() {
                end += 2;
                continue;
            }
            end += 1;
        }
        return Some((val_start, end));
    }

    if (bytes[cursor] == b'[' || bytes[cursor] == b'{')
        && let Some(end) = scan_balanced_container(bytes, cursor)
    {
        return Some((cursor, end));
    }

    let val_start = cursor;
    let mut end = val_start;
    while end < bytes.len()
        && !bytes[end].is_ascii_whitespace()
        && !matches!(bytes[end], b',' | b';' | b')' | b']' | b'}' | b'"' | b'\'')
        && (!preceded_by_query || !matches!(bytes[end], b'&' | b'#'))
    {
        end += 1;
    }
    Some((val_start, end))
}

/// Scans a balanced `[...]` or `{...}` JSON container respecting quoted strings and escapes.
fn scan_balanced_container(bytes: &[u8], start: usize) -> Option<usize> {
    let mut depth: usize = 0;
    let mut idx = start;
    let mut in_quote: Option<u8> = None;

    while idx < bytes.len() {
        let b = bytes[idx];
        if let Some(quote) = in_quote {
            if b == b'\\' && idx + 1 < bytes.len() {
                idx += 2;
                continue;
            }
            if b == quote {
                in_quote = None;
            }
        } else {
            match b {
                b'"' | b'\'' => in_quote = Some(b),
                b'[' | b'{' => {
                    depth = depth.saturating_add(1);
                    if depth > 64 {
                        return None;
                    }
                }
                b']' | b'}' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some(idx + 1);
                    }
                }
                b'\n' | b'\r' => return None,
                _ => {}
            }
        }
        idx += 1;
    }
    None
}

/// Checks whether a standalone token matches a well-known API key prefix or 3-segment JWT format.
fn is_known_secret_token(token: &str) -> bool {
    if token.len() >= 20
        && (token.starts_with("sk-ant-")
            || token.starts_with("sk-proj-")
            || token.starts_with("sk-")
            || token.starts_with("AIza")
            || token.starts_with("ghp_")
            || token.starts_with("gho_")
            || token.starts_with("ghu_")
            || token.starts_with("ghs_")
            || token.starts_with("ghr_")
            || token.starts_with("github_pat_")
            || token.starts_with("xoxb-")
            || token.starts_with("xoxp-")
            || token.starts_with("xoxa-")
            || token.starts_with("xoxr-"))
    {
        return true;
    }
    if token.len() == 20
        && token.starts_with("AKIA")
        && token[4..]
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    {
        return true;
    }
    if token.starts_with("eyJ") && token.len() >= 36 {
        let mut parts = token.split('.');
        if let (Some(h), Some(p), Some(s), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        {
            return h.len() >= 10 && p.len() >= 10 && s.len() >= 10;
        }
    }
    false
}

/// Returns true for ASCII characters valid at the start of an identifier/header key.
fn is_key_start_byte(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

/// Returns true for ASCII characters valid inside an identifier/header key.
fn is_key_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

/// Returns true for ASCII characters valid inside `Bearer`/`Basic` auth scheme credentials.
fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'+' | b'/' | b'=')
}

/// Returns true for ASCII characters valid inside standalone API keys and base64url JWTs.
/// Excludes `=` and `/` so assignments (`jwt=eyJ...`, `k=sk-...`) and URL paths split cleanly.
fn is_secret_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies Windows drive, UNC, extended-prefix, and POSIX absolute paths are replaced
    /// with `[PATH]` while surrounding prose, URLs, and relative fragments stay readable.
    #[test]
    fn redacts_absolute_filesystem_paths_and_keeps_prose_and_urls_readable() {
        // Windows drive-letter path with user profile prefix and spaces.
        let installer = "探测安装状态失败：无法启动安装进程：程序 \"C:\\Program Files\\Vendor App\\claude.exe\" 无法启动（os error 2）";
        let installer_redacted = redact_absolute_paths(installer);
        assert!(installer_redacted.contains("探测安装状态失败"));
        assert!(installer_redacted.contains("[PATH]"));
        assert!(!installer_redacted.contains("C:\\"));
        assert!(!installer_redacted.contains("Vendor App"));
        assert!(!installer_redacted.contains("claude.exe"));

        // Win32 extended prefix is redacted together with the drive path.
        let extended = format!("读取 {} 失败", r"\\?\C:\Users\Alice\config.toml");
        let extended_redacted = redact_absolute_paths(&extended);
        assert!(!extended_redacted.contains("Alice"));
        assert!(!extended_redacted.contains("C:\\Users"));
        assert!(extended_redacted.contains("[PATH]"));

        // UNC share paths are redacted.
        let unc = r"cannot open \\FILESERVER\shared\secrets.txt for reading";
        let unc_redacted = redact_absolute_paths(unc);
        assert!(!unc_redacted.contains("FILESERVER"));
        assert!(unc_redacted.contains("[PATH]"));

        // POSIX absolute paths are redacted including single multi-segment tokens.
        let posix = "找不到可执行的 claude：/Users/alice/.claude/local/claude";
        let posix_redacted = redact_absolute_paths(posix);
        assert!(posix_redacted.starts_with("找不到可执行的 claude："));
        assert!(posix_redacted.contains("[PATH]"));
        assert!(!posix_redacted.contains("alice"));

        // POSIX paths remain redacted when followed by sentence punctuation.
        let posix_trailing = "写入 /var/log/pamu/run.log 失败";
        assert!(!redact_absolute_paths(posix_trailing).contains("/var/log"));

        // URLs, relative fragments, times, and plain prose stay readable.
        for readable in [
            "登录地址 https://accounts.google.com/o/oauth2/auth?client_id=abc 已打开",
            "请求被拒绝：https://api.example.com/v1/chat 返回 403",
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

    /// Verifies URL credentials, Bearer/Basic headers, API keys, JWTs, and key-value secrets are redacted cleanly.
    #[test]
    fn redacts_all_credential_patterns_without_touching_safe_fields() {
        let raw = concat!(
            "Proxy https://alice:supersecret@proxy.example.com:8443/v1 failed; ",
            "Authorization: Bearer tok_1234567890abcdef and Basic dXNlcjpwYXNz; ",
            "Authorization: Token custom_tok_xyz and Bearer abc; ",
            "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456; ",
            "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart12345; ",
            "x=sk-proj-assignedsecret9876543210; ",
            "{\"api_key\": \"raw-secret-val\", \"max_tokens\": 4096, \"token_count\": 12} ",
            "GITHUB_TOKEN=ghp_1234567890abcdefghij123456"
        );
        let redacted = redact_secrets(raw);
        assert!(redacted.contains("https://[REDACTED]@proxy.example.com:8443/v1"));
        assert!(redacted.contains("Bearer [REDACTED]"));
        assert!(redacted.contains("Basic [REDACTED]"));
        assert!(redacted.contains("Authorization: Token [REDACTED]"));
        assert!(redacted.contains("\"api_key\": \"[REDACTED]\""));
        assert!(redacted.contains("GITHUB_TOKEN=[REDACTED]"));
        assert!(redacted.contains("\"max_tokens\": 4096"));
        assert!(redacted.contains("\"token_count\": 12"));
        for leaked in [
            "alice:supersecret",
            "tok_1234567890abcdef",
            "dXNlcjpwYXNz",
            "sk-ant-api03",
            "sk-proj-assignedsecret9876543210",
            "eyJhbGciOiJIUzI1NiJ9",
            "raw-secret-val",
            "ghp_1234567890",
            "custom_tok_xyz",
            "Bearer abc",
        ] {
            assert!(!redacted.contains(leaked), "secret leaked: {leaked}");
        }
    }

    /// Verifies ZCode sensitive-key families, URL query params, and plural credential tokens are redacted
    /// while explicit LLM token-count/budget allowlist fields remain intact across casing conventions.
    #[test]
    fn enforces_sensitive_key_family_and_explicit_token_count_allowlist() {
        let raw = concat!(
            "https://api.example.com/v1/chat?api_key=sk_query_secret_123&model=gpt-5&access_token=tok_query_456&key=raw_qkey_789#sec ",
            "{\"access_tokens\": [\"at_1\", \"at_2\"], \"refresh_tokens\": \"rt_secret\", ",
            "\"session_tokens\": \"st_secret\", \"cookie\": \"sid=cookie_val_99\", ",
            "\"credential\": \"cred_secret_1\", \"dsn\": \"postgres://u:p@db/app\", ",
            "\"database_url\": \"mysql://admin:pass@host/db\", \"connection_string\": \"Server=my;Pwd=abc;\", ",
            "\"max_tokens\": 4096, \"budget_tokens\": 2048, \"maxTokens\": 8192, \"budget-tokens\": 1024, ",
            "\"input_tokens\": 120, \"output_tokens\": 340, \"prompt_tokens\": 100, \"completion_tokens\": 200, ",
            "\"total_tokens\": 460, \"reasoning_tokens\": 64, \"max_output_tokens\": 4096, ",
            "\"max_completion_tokens\": 4096, \"cache_read_input_tokens\": 50, ",
            "\"cache_creation_input_tokens\": 25, \"cacheReadInputTokens\": 12, \"tokenCount\": 99, ",
            "\"author\": \"alice\", \"tokenizer\": \"cl100k_base\"}"
        );
        let redacted = redact_secrets(raw);

        assert!(
            redacted.contains(
                "https://api.example.com/v1/chat?api_key=[REDACTED]&model=gpt-5&access_token=[REDACTED]&key=[REDACTED]#sec"
            ),
            "unexpected query redaction: {redacted}"
        );
        for preserved in [
            "\"max_tokens\": 4096",
            "\"budget_tokens\": 2048",
            "\"maxTokens\": 8192",
            "\"budget-tokens\": 1024",
            "\"input_tokens\": 120",
            "\"output_tokens\": 340",
            "\"prompt_tokens\": 100",
            "\"completion_tokens\": 200",
            "\"total_tokens\": 460",
            "\"reasoning_tokens\": 64",
            "\"max_output_tokens\": 4096",
            "\"max_completion_tokens\": 4096",
            "\"cache_read_input_tokens\": 50",
            "\"cache_creation_input_tokens\": 25",
            "\"cacheReadInputTokens\": 12",
            "\"tokenCount\": 99",
            "\"author\": \"alice\"",
            "\"tokenizer\": \"cl100k_base\"",
        ] {
            assert!(
                redacted.contains(preserved),
                "expected allowlisted field {preserved} in: {redacted}"
            );
        }
        for leaked in [
            "sk_query_secret_123",
            "tok_query_456",
            "raw_qkey_789",
            "at_1",
            "at_2",
            "rt_secret",
            "st_secret",
            "cookie_val_99",
            "cred_secret_1",
            "postgres://u:p@db/app",
            "mysql://admin:pass@host/db",
            "Server=my;Pwd=abc;",
        ] {
            assert!(
                !redacted.contains(leaked),
                "secret leaked: {leaked} in {redacted}"
            );
        }
    }
}
