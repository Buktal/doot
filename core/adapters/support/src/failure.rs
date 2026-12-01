//! Structured provider failure classification helpers shared across Rust adapters.
//! Maps native error codes, HTTP statuses, JSON-RPC codes, and error messages into Pamu's
//! `ProviderFailure` contract before runtime redaction and error numbering.

use pamu_provider_api::{FailureCategory, ProviderFailure};

/// Classifies a provider failure by optional error code, HTTP status, and error message.
pub fn classify_provider_failure(
    code: Option<&str>,
    http_status: Option<u16>,
    message: &str,
) -> (FailureCategory, bool) {
    if let Some(status) = http_status {
        match status {
            401 | 403 => return (FailureCategory::Auth, false),
            429 => return (FailureCategory::RateLimit, true),
            408 | 502 | 503 | 504 => return (FailureCategory::Network, true),
            500..=599 => return (FailureCategory::Provider, true),
            400..=499 => return (FailureCategory::Provider, false),
            _ => {}
        }
    }

    if let Some(raw_code) = code.map(str::trim).filter(|c| !c.is_empty()) {
        let lower = raw_code.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "auth"
                | "auth_required"
                | "authentication_failed"
                | "unauthenticated"
                | "unauthorized"
                | "invalid_api_key"
                | "oauth_org_not_allowed"
                | "account_on_hold"
                | "verification_required"
                | "billing_error"
                | "cloud_credential_error"
                | "-32000"
        ) {
            return (FailureCategory::Auth, false);
        }
        if matches!(
            lower.as_str(),
            "rate_limit"
                | "rate_limit_exceeded"
                | "usage_limit_exceeded"
                | "usagelimitexceeded"
                | "too_many_requests"
                | "overloaded"
                | "quota_exceeded"
        ) {
            return (FailureCategory::RateLimit, true);
        }
        if matches!(
            lower.as_str(),
            "network"
                | "network_error"
                | "timeout"
                | "httpconnectionfailed"
                | "http_connection_failed"
                | "responsestreamdisconnected"
                | "response_stream_disconnected"
                | "connection_error"
        ) {
            return (FailureCategory::Network, true);
        }
        if matches!(
            lower.as_str(),
            "process_exited" | "spawn_failed" | "sandboxerror" | "sandbox_error"
        ) {
            return (FailureCategory::Process, true);
        }
        if matches!(
            lower.as_str(),
            "internal"
                | "internal_error"
                | "internalservererror"
                | "-32600"
                | "-32601"
                | "-32602"
                | "-32603"
                | "-32700"
        ) {
            return (FailureCategory::Internal, false);
        }
        if matches!(
            lower.as_str(),
            "error_max_turns"
                | "error_max_budget_usd"
                | "error_max_structured_output_retries"
                | "invalid_request"
                | "model_not_found"
                | "max_output_tokens"
                | "contextwindowexceeded"
                | "context_window_exceeded"
                | "badrequest"
                | "bad_request"
        ) {
            return (FailureCategory::Provider, false);
        }
        if matches!(
            lower.as_str(),
            "error_during_execution"
                | "server_error"
                | "provider_error"
                | "other"
                | "responsetoomanyfailedattempts"
        ) {
            return (FailureCategory::Provider, true);
        }
    }

    classify_from_message(message)
}

/// Builds a structured `ProviderFailure` from optional code, HTTP status, summary, and detail.
pub fn build_provider_failure(
    code: Option<String>,
    http_status: Option<u16>,
    summary: impl Into<String>,
    detail: Option<String>,
) -> ProviderFailure {
    let summary = summary.into();
    let trimmed_code = code.map(|c| c.trim().to_string()).filter(|c| !c.is_empty());
    let combined = match detail.as_deref() {
        Some(extra) if !extra.trim().is_empty() && extra.trim() != summary.trim() => {
            format!("{summary}\n{extra}")
        }
        _ => summary.clone(),
    };
    let (category, retryable) =
        classify_provider_failure(trimmed_code.as_deref(), http_status, &combined);
    // Retain detail whenever it differs from summary or holds multi-line/long text that summary may truncate.
    let clean_detail = detail
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty() && (d != summary.trim() || d.contains('\n') || d.len() > 240));
    ProviderFailure {
        category,
        code: trimmed_code,
        summary,
        detail: clean_detail,
        retryable,
    }
}

/// Falls back to message keyword heuristics when structured status and code are absent.
fn classify_from_message(raw_message: &str) -> (FailureCategory, bool) {
    let trimmed = raw_message.trim();
    if trimmed.is_empty() {
        return (FailureCategory::Unknown, true);
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("401")
        || lower.contains("403")
        || lower.contains("unauthorized")
        || lower.contains("unauthenticated")
        || lower.contains("invalid api key")
        || lower.contains("invalid_api_key")
        || lower.contains("authentication")
        || trimmed.contains("未登录")
        || trimmed.contains("认证失败")
    {
        return (FailureCategory::Auth, false);
    }
    if lower.contains("429")
        || lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("too many requests")
        || lower.contains("quota")
        || lower.contains("overloaded")
        || trimmed.contains("限流")
        || trimmed.contains("配额")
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
        || trimmed.contains("网络")
        || trimmed.contains("超时")
    {
        return (FailureCategory::Network, true);
    }
    if lower.contains("exited")
        || lower.contains("spawn")
        || lower.contains("broken pipe")
        || trimmed.contains("进程已退出")
        || trimmed.contains("连接已断开")
        || trimmed.contains("连接已关闭")
    {
        return (FailureCategory::Process, true);
    }
    (FailureCategory::Provider, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies HTTP status, structured codes, and message fallbacks classify accurately.
    #[test]
    fn classifies_http_codes_and_messages() {
        assert_eq!(
            classify_provider_failure(None, Some(401), "Unauthorized"),
            (FailureCategory::Auth, false)
        );
        assert_eq!(
            classify_provider_failure(None, Some(429), "Too many requests"),
            (FailureCategory::RateLimit, true)
        );
        assert_eq!(
            classify_provider_failure(Some("usageLimitExceeded"), None, "Usage limit"),
            (FailureCategory::RateLimit, true)
        );
        assert_eq!(
            classify_provider_failure(Some("-32000"), None, "Authentication required"),
            (FailureCategory::Auth, false)
        );
        assert_eq!(
            classify_provider_failure(Some("-32603"), None, "Internal error"),
            (FailureCategory::Internal, false)
        );
        assert_eq!(
            classify_provider_failure(Some("contextWindowExceeded"), None, "Too long"),
            (FailureCategory::Provider, false)
        );
        assert_eq!(
            classify_provider_failure(None, None, "ECONNRESET while streaming"),
            (FailureCategory::Network, true)
        );
        assert_eq!(
            classify_provider_failure(None, None, ""),
            (FailureCategory::Unknown, true)
        );
    }

    /// Verifies `build_provider_failure` suppresses redundant detail matching the summary.
    #[test]
    fn builds_failure_payload_without_duplicate_detail() {
        let same = build_provider_failure(
            Some("rate_limit".into()),
            Some(429),
            "Rate limited",
            Some("Rate limited".into()),
        );
        assert_eq!(same.category, FailureCategory::RateLimit);
        assert!(same.retryable);
        assert_eq!(same.code.as_deref(), Some("rate_limit"));
        assert_eq!(same.detail, None);

        let distinct = build_provider_failure(
            Some("server_error".into()),
            Some(500),
            "Upstream failure",
            Some("HTTP 500 internal server error".into()),
        );
        assert_eq!(distinct.category, FailureCategory::Provider);
        assert!(distinct.retryable);
        assert_eq!(
            distinct.detail.as_deref(),
            Some("HTTP 500 internal server error")
        );
    }
}
