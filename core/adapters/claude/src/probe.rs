//! Probes Claude Code CLI launchability, Node 24 bridge readiness, and account auth status.
//! Uses `claude auth status` with bounded timeouts and never exposes raw credentials or tokens.

use std::{path::Path, process::Stdio, time::Duration};

use serde_json::Value;
use tokio::time::timeout;

use doot_adapter_support::process;
use doot_provider_api::{ProviderAuthStatus, ProviderSettings, ProviderStatus};

use crate::{Paths, locate};

const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(6);

/// Probes Claude Code CLI version, Node/bridge requirements, and independent account login state.
pub(crate) async fn run_probe(bridge: &Path, settings: ProviderSettings) -> ProviderStatus {
    let cli = async {
        let paths = locate(bridge, &settings).await?;
        let mut command = build_claude_command(&paths);
        command.env("DISABLE_AUTOUPDATER", "1");
        let version = process::read_version(command, "Claude Code").await?;
        Ok::<_, String>((paths, version))
    }
    .await;

    match cli {
        Ok((paths, version)) => {
            let auth = probe_auth(&paths).await;
            ProviderStatus::Available {
                version,
                executable_path: Some(paths.claude),
                auth,
            }
        }
        Err(reason) => ProviderStatus::Unavailable { reason },
    }
}

/// Builds a subprocess Command for the resolved Claude executable (native binary or Node script).
fn build_claude_command(paths: &Paths) -> tokio::process::Command {
    if process::is_node_script(&paths.claude) {
        let mut command = process::command(&paths.node);
        command.arg(&paths.claude);
        command
    } else {
        process::command(&paths.claude)
    }
}

/// Queries `claude auth status` with a bounded timeout to classify login status cleanly.
async fn probe_auth(paths: &Paths) -> ProviderAuthStatus {
    let mut command = build_claude_command(paths);
    command
        .args(["auth", "status"])
        .env("DISABLE_AUTOUPDATER", "1")
        .stdin(Stdio::null());
    let Ok(Ok(output)) = timeout(AUTH_STATUS_TIMEOUT, command.output()).await else {
        return ProviderAuthStatus::Unknown { detail: None };
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    parse_auth_status_output(output.status.success(), &stdout, &stderr)
}

/// Parses `claude auth status` JSON or text output into a secret-free authentication status.
pub(crate) fn parse_auth_status_output(
    success: bool,
    stdout: &str,
    stderr: &str,
) -> ProviderAuthStatus {
    if let Ok(value) = serde_json::from_str::<Value>(stdout.trim())
        && let Some(status) = parse_auth_status_json(&value)
    {
        return status;
    }

    let combined = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    if combined.contains("not logged in") || combined.contains("logged in: false") {
        return ProviderAuthStatus::Unauthenticated { detail: None };
    }
    if success && combined.contains("logged in") {
        let label = if combined.contains("api key") || combined.contains("api_key") {
            Some("Anthropic API Key".into())
        } else {
            Some("Claude".into())
        };
        return ProviderAuthStatus::Authenticated {
            label,
            account: None,
        };
    }
    ProviderAuthStatus::Unknown { detail: None }
}

/// Maps structured JSON from `claude auth status` into an independent authentication status.
fn parse_auth_status_json(value: &Value) -> Option<ProviderAuthStatus> {
    let logged_in = value.get("loggedIn").and_then(Value::as_bool)?;
    if !logged_in {
        return Some(ProviderAuthStatus::Unauthenticated { detail: None });
    }
    let account = process::non_empty_trimmed(value["email"].as_str());
    let label = format_claude_auth_label(
        value["authMethod"].as_str(),
        value["subscriptionType"].as_str(),
        value["apiProvider"].as_str(),
    );
    Some(ProviderAuthStatus::Authenticated { label, account })
}

/// Formats Claude auth method, subscription tier, or cloud API provider into a concise label.
fn format_claude_auth_label(
    auth_method: Option<&str>,
    subscription_type: Option<&str>,
    api_provider: Option<&str>,
) -> Option<String> {
    if let Some(provider) = api_provider.map(str::trim) {
        if provider.eq_ignore_ascii_case("bedrock") {
            return Some("AWS Bedrock".into());
        }
        if provider.eq_ignore_ascii_case("vertex") {
            return Some("Google Vertex AI".into());
        }
    }
    if let Some(method) = auth_method.map(str::trim) {
        let normalized = method.to_ascii_lowercase().replace(['_', '-', ' '], "");
        if matches!(
            normalized.as_str(),
            "apikey" | "anthropicapikey" | "anthropicauthtoken"
        ) {
            return Some("Anthropic API Key".into());
        }
    }
    if let Some(sub) = subscription_type.map(str::trim).filter(|s| !s.is_empty()) {
        let normalized = sub.to_ascii_lowercase().replace(['_', '-', ' '], "");
        let tier = match normalized.as_str() {
            "max" | "max5" | "maxplan" | "claudemaxsubscription" | "claudemax5xsubscription" => {
                "Claude Max"
            }
            "max20" | "claudemax20xsubscription" => "Claude Ultra",
            "pro" | "claudeprosubscription" => "Claude Pro",
            "team" | "claudeteamsubscription" => "Claude Team",
            "enterprise" | "claudeenterprisesubscription" => "Claude Enterprise",
            "free" | "claudefreesubscription" => "Claude Free",
            _ => return Some(format!("Claude {sub}")),
        };
        return Some(tier.into());
    }
    Some("Claude".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies JSON `claude auth status` payloads classify subscriptions, API keys, and logged-out states.
    #[test]
    fn parses_json_auth_status_variants() {
        assert_eq!(
            parse_auth_status_output(
                true,
                r#"{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max","email":"dev@example.com"}"#,
                "",
            ),
            ProviderAuthStatus::Authenticated {
                label: Some("Claude Max".into()),
                account: Some("dev@example.com".into()),
            }
        );

        assert_eq!(
            parse_auth_status_output(true, r#"{"loggedIn":true,"authMethod":"api_key"}"#, "",),
            ProviderAuthStatus::Authenticated {
                label: Some("Anthropic API Key".into()),
                account: None,
            }
        );

        assert_eq!(
            parse_auth_status_output(false, r#"{"loggedIn":false}"#, ""),
            ProviderAuthStatus::Unauthenticated { detail: None }
        );
    }

    /// Verifies text fallbacks detect safe login markers without leaking unrecognized raw payloads.
    #[test]
    fn parses_text_auth_status_fallbacks() {
        assert_eq!(
            parse_auth_status_output(false, "", "Not logged in. Run `claude auth login`."),
            ProviderAuthStatus::Unauthenticated { detail: None }
        );
        assert_eq!(
            parse_auth_status_output(true, "Logged in via API key", ""),
            ProviderAuthStatus::Authenticated {
                label: Some("Anthropic API Key".into()),
                account: None,
            }
        );
        assert_eq!(
            parse_auth_status_output(false, "error sk-ant-secret-token", ""),
            ProviderAuthStatus::Unknown { detail: None }
        );
    }
}
