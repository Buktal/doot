//! On-demand Codex model catalog discovery via `codex app-server`'s paginated `model/list` RPC.
//! Extracts model identifiers, display names, descriptions, vision capability, and reasoning
//! effort levels without fabricating unsupported Step 22 slash commands.

use std::{path::PathBuf, time::Duration};

use serde_json::{Value, json};
use tokio::time::timeout;

use doot_adapter_support::process::{self, JsonProcess};
use doot_provider_api::{ModelInfo, ProviderCatalog, ProviderSettings};

use crate::{Peer, home, locate};

/// Bounded total time budget for one standalone `codex app-server` `model/list` probe.
const CATALOG_PROBE_TIMEOUT: Duration = Duration::from_secs(12);

/// Maximum number of `model/list` pagination pages fetched per catalog refresh.
const MAX_MODEL_LIST_PAGES: usize = 10;

/// Probes Codex's available models on demand using a short-lived `codex app-server` process.
pub(crate) async fn run_list_catalog(
    workspace: PathBuf,
    settings: ProviderSettings,
) -> Result<ProviderCatalog, String> {
    let path = locate(&settings)?;
    let resolved_home = home::prepare_codex_home(&settings);
    let mut command = process::cli_command(&path)?;
    command
        .args(&resolved_home.extra_args)
        .arg("app-server")
        .current_dir(&workspace);
    home::apply_codex_env(&mut command, &settings, &resolved_home);
    let process = JsonProcess::spawn(command)?;
    let mut peer = Peer::new(process);

    let result = timeout(CATALOG_PROBE_TIMEOUT, async {
        peer.call_within(
            "initialize",
            json!({
                "clientInfo": {
                    "name": "doot",
                    "title": "Doot",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "capabilities": { "experimentalApi": true },
            }),
            CATALOG_PROBE_TIMEOUT,
        )
        .await?;
        peer.process
            .send(&json!({ "method": "initialized" }))
            .await?;

        let mut models = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_MODEL_LIST_PAGES {
            let params = match cursor.as_deref() {
                Some(token) => json!({ "cursor": token }),
                None => json!({}),
            };
            let page = peer
                .call_within("model/list", params, CATALOG_PROBE_TIMEOUT)
                .await?;
            let (page_models, next_cursor) = parse_model_list_page(&page);
            models.extend(page_models);
            match next_cursor {
                Some(next) if !next.is_empty() => cursor = Some(next),
                _ => break,
            }
        }
        home::merge_custom_models(&mut models, home::custom_models(&settings));
        Ok::<ProviderCatalog, String>(ProviderCatalog {
            models,
            // Codex does not expose native interactive slash commands; do not fabricate Step 22 commands.
            slash_commands: Vec::new(),
        })
    })
    .await;

    peer.process.close().await;

    match result {
        Ok(inner) => inner,
        Err(_) => Err("Codex 模型目录查询超时".into()),
    }
}

/// Parses one `model/list` JSON-RPC response page into normalized `ModelInfo` items and optional next cursor.
pub(crate) fn parse_model_list_page(response: &Value) -> (Vec<ModelInfo>, Option<String>) {
    let mut models = Vec::new();
    if let Some(entries) = response.get("data").and_then(Value::as_array) {
        for entry in entries {
            if let Some(model) = parse_model_entry(entry) {
                models.push(model);
            }
        }
    }
    let next_cursor = response
        .get("nextCursor")
        .or_else(|| response.get("next_cursor"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    (models, next_cursor)
}

/// Converts a single raw `model/list` JSON object into a Doot `ModelInfo` descriptor.
fn parse_model_entry(entry: &Value) -> Option<ModelInfo> {
    let id = entry
        .get("model")
        .or_else(|| entry.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let display_name = entry
        .get("displayName")
        .or_else(|| entry.get("display_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| id.clone());
    let description = entry
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let supports_vision = entry
        .get("inputModalities")
        .or_else(|| entry.get("input_modalities"))
        .and_then(Value::as_array)
        .map(|modalities| {
            modalities.iter().any(|item| {
                item.as_str()
                    .is_some_and(|value| value.eq_ignore_ascii_case("image"))
            })
        })
        .or_else(|| entry.get("supportsVision").and_then(Value::as_bool))
        .unwrap_or(false);

    let effort_levels: Vec<String> = entry
        .get("supportedReasoningEfforts")
        .or_else(|| entry.get("supported_reasoning_efforts"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.as_str().or_else(|| {
                        item.get("reasoningEffort")
                            .or_else(|| item.get("reasoning_effort"))
                            .and_then(Value::as_str)
                    })
                })
                .map(|value| value.trim().to_ascii_lowercase())
                .filter(|value| !value.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let default_effort = entry
        .get("defaultReasoningEffort")
        .or_else(|| entry.get("default_reasoning_effort"))
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && effort_levels.contains(value));

    Some(ModelInfo {
        id,
        display_name,
        description,
        supports_vision,
        effort_levels,
        default_effort,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies `model/list` response parsing extracts model IDs, display names, vision support, efforts, and pagination cursor.
    #[test]
    fn parses_codex_model_list_page_with_efforts_and_cursor() {
        let page = json!({
            "data": [
                {
                    "model": "gpt-5.4",
                    "displayName": "GPT-5.4",
                    "description": "Flagship coding model",
                    "inputModalities": ["text", "image"],
                    "defaultReasoningEffort": "medium",
                    "supportedReasoningEfforts": [
                        { "reasoningEffort": "low" },
                        { "reasoningEffort": "medium" },
                        { "reasoningEffort": "high" },
                        { "reasoningEffort": "xhigh" }
                    ]
                }
            ],
            "nextCursor": "page-2"
        });
        let (models, cursor) = parse_model_list_page(&page);
        assert_eq!(cursor.as_deref(), Some("page-2"));
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gpt-5.4");
        assert_eq!(models[0].display_name, "GPT-5.4");
        assert!(models[0].supports_vision);
        assert_eq!(
            models[0].effort_levels,
            vec!["low", "medium", "high", "xhigh"]
        );
        assert_eq!(models[0].default_effort.as_deref(), Some("medium"));
    }
}
