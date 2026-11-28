//! Failure classification, credential redaction, and structured `FailureDetail` construction.
//! Ensures URL credentials, Authorization tokens, API keys, JWTs, and secret key-value pairs
//! are scrubbed before failure details are persisted or pushed to the desktop UI.

use doot_provider_api::{FailureCategory, FailureDetail, ProviderFailure};
use uuid::Uuid;

use super::terminal::{MAX_STRUCTURED_ITEM_BYTES, truncate_utf8_head};

/// Replacement marker substituted for redacted secret values.
pub const REDACTED_MARKER: &str = "[REDACTED]";

/// Default Chinese summary used when a failed turn lacks a provider-supplied error summary.
pub(crate) const DEFAULT_TURN_FAILURE_SUMMARY: &str = "Provider 轮次失败";

/// Maximum byte length for a compact failure summary line.
const MAX_FAILURE_SUMMARY_BYTES: usize = 1024;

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

/// Classifies an unstructured provider error string into a `FailureCategory` and default retryability.
pub fn classify_failure(raw_message: &str) -> (FailureCategory, bool) {
    let lower = raw_message.to_ascii_lowercase();
    if lower.contains("401")
        || lower.contains("403")
        || lower.contains("unauthorized")
        || lower.contains("unauthenticated")
        || lower.contains("invalid api key")
        || lower.contains("invalid_api_key")
        || lower.contains("authentication")
        || raw_message.contains("未登录")
        || raw_message.contains("认证失败")
    {
        return (FailureCategory::Auth, false);
    }
    if lower.contains("429")
        || lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("too many requests")
        || lower.contains("quota")
        || raw_message.contains("限流")
        || raw_message.contains("配额")
    {
        return (FailureCategory::RateLimit, true);
    }
    if lower.contains("timeout")
        || lower.contains("timed out")
        || lower.contains("connection refused")
        || lower.contains("connection reset")
        || lower.contains("dns")
        || lower.contains("network")
        || lower.contains("tls")
        || lower.contains("econnreset")
        || lower.contains("enotfound")
        || raw_message.contains("网络")
        || raw_message.contains("超时")
    {
        return (FailureCategory::Network, true);
    }
    if lower.contains("exited")
        || lower.contains("spawn")
        || lower.contains("broken pipe")
        || raw_message.contains("连接已断开")
        || raw_message.contains("连接已关闭")
        || raw_message.contains("无法接收命令")
        || raw_message.contains("无法启动")
    {
        return (FailureCategory::Process, true);
    }
    (FailureCategory::Provider, true)
}

/// Builds a redacted, bounded, and error-numbered `FailureDetail` from provider or fallback failure info.
pub fn build_failure_detail(
    provider_failure: Option<ProviderFailure>,
    fallback_error: Option<&str>,
    default_summary: &str,
    error_id: Uuid,
) -> FailureDetail {
    build_failure_detail_with_secrets(
        provider_failure,
        fallback_error,
        default_summary,
        error_id,
        &[],
    )
}

/// Builds a redacted, bounded, and error-numbered `FailureDetail`, additionally scrubbing `known_secrets`.
pub fn build_failure_detail_with_secrets(
    provider_failure: Option<ProviderFailure>,
    fallback_error: Option<&str>,
    default_summary: &str,
    error_id: Uuid,
    known_secrets: &[String],
) -> FailureDetail {
    match provider_failure {
        Some(failure) => {
            let redacted_summary =
                redact_secrets_with_values(failure.summary.trim(), known_secrets);
            let base_summary = if redacted_summary.is_empty() {
                default_summary.to_string()
            } else {
                redacted_summary
            };
            let (summary, _) = truncate_utf8_head(&base_summary, MAX_FAILURE_SUMMARY_BYTES);
            let (raw_detail, raw_detail_truncated) = match failure
                .detail
                .as_deref()
                .map(str::trim)
                .filter(|detail| !detail.is_empty())
            {
                Some(raw) => {
                    let redacted = redact_secrets_with_values(raw, known_secrets);
                    let (bounded, truncated) =
                        truncate_utf8_head(&redacted, MAX_STRUCTURED_ITEM_BYTES);
                    (Some(bounded), truncated)
                }
                None => (None, false),
            };
            FailureDetail {
                category: failure.category,
                code: failure.code.filter(|code| !code.trim().is_empty()),
                summary,
                error_id,
                retryable: failure.retryable,
                raw_detail,
                raw_detail_truncated,
            }
        }
        None => {
            let raw_text = fallback_error
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or(default_summary);
            let (category, retryable) = classify_failure(raw_text);
            let redacted = redact_secrets_with_values(raw_text, known_secrets);
            let (summary, summary_truncated) =
                truncate_utf8_head(&redacted, MAX_FAILURE_SUMMARY_BYTES);
            // Keep full redacted detail when it spans multiple lines or exceeds the compact summary.
            let (raw_detail, raw_detail_truncated) =
                if summary_truncated || redacted.contains('\n') || redacted != summary {
                    let (bounded, truncated) =
                        truncate_utf8_head(&redacted, MAX_STRUCTURED_ITEM_BYTES);
                    (Some(bounded), truncated)
                } else {
                    (None, false)
                };
            FailureDetail {
                category,
                code: None,
                summary,
                error_id,
                retryable,
                raw_detail,
                raw_detail_truncated,
            }
        }
    }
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
                let raw_val = &input[val_start..val_end];
                // For `Authorization: <scheme> <credential>`, preserve the scheme word and redact the credential token.
                if key.eq_ignore_ascii_case("authorization") {
                    let after_val = &input[val_end..];
                    let ws_len = after_val
                        .bytes()
                        .take_while(|b| *b == b' ' || *b == b'\t')
                        .count();
                    if ws_len > 0 {
                        let cred_start = val_end + ws_len;
                        if input[cred_start..].starts_with(REDACTED_MARKER) {
                            out.push_str(&input[idx..cred_start + REDACTED_MARKER.len()]);
                            idx = cred_start + REDACTED_MARKER.len();
                            continue;
                        }
                        let cred_len = input[cred_start..]
                            .bytes()
                            .take_while(|b| {
                                !b.is_ascii_whitespace()
                                    && !matches!(
                                        *b,
                                        b',' | b';' | b')' | b']' | b'}' | b'"' | b'\''
                                    )
                            })
                            .count();
                        if cred_len > 0 {
                            out.push_str(&input[idx..cred_start]);
                            out.push_str(REDACTED_MARKER);
                            idx = cred_start + cred_len;
                            continue;
                        }
                    }
                }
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
        // Safe non-secret fields must remain intact.
        assert!(redacted.contains("\"max_tokens\": 4096"));
        assert!(redacted.contains("\"token_count\": 12"));
        // None of the raw secrets may survive.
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

    /// Verifies `build_failure_detail` classifies fallback errors, redacts secrets, and caps raw_detail at 32 KiB.
    #[test]
    fn builds_classified_redacted_and_bounded_failure_detail() {
        let error_id = Uuid::new_v4();
        let huge_detail = format!(
            "HTTP 401 unauthorized with Bearer secret_token_abcdef123\n{}",
            "x".repeat(MAX_STRUCTURED_ITEM_BYTES + 2048)
        );
        let detail = build_failure_detail(None, Some(&huge_detail), "Provider 轮次失败", error_id);
        assert_eq!(detail.category, FailureCategory::Auth);
        assert!(!detail.retryable);
        assert_eq!(detail.error_id, error_id);
        assert!(!detail.summary.contains("secret_token_abcdef123"));
        assert!(detail.raw_detail_truncated);
        let raw = detail.raw_detail.as_deref().unwrap();
        assert!(raw.len() <= MAX_STRUCTURED_ITEM_BYTES);
        assert!(!raw.contains("secret_token_abcdef123"));
        assert!(raw.contains("Bearer [REDACTED]"));

        // Exact at-limit summary (1024 bytes) stays inline without generating raw_detail.
        let at_limit_summary = "s".repeat(MAX_FAILURE_SUMMARY_BYTES);
        let at_limit = build_failure_detail(
            None,
            Some(&at_limit_summary),
            DEFAULT_TURN_FAILURE_SUMMARY,
            error_id,
        );
        assert_eq!(at_limit.summary.len(), MAX_FAILURE_SUMMARY_BYTES);
        assert_eq!(at_limit.raw_detail, None);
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

        // Query parameters with secrets are redacted while benign query params stay intact.
        assert!(
            redacted.contains(
                "https://api.example.com/v1/chat?api_key=[REDACTED]&model=gpt-5&access_token=[REDACTED]&key=[REDACTED]#sec"
            ),
            "unexpected query redaction: {redacted}"
        );

        // Allowlisted LLM token-count/budget keys and benign words survive intact.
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

        // No sensitive value may leak.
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
