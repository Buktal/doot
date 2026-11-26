//! Client-side permission gate for Antigravity ACP sessions.
//! Evaluates incoming `session/request_permission` requests against the thread's `PermissionMode`
//! and canonical workspace `realpath` boundaries before deciding to auto-allow, hard-reject, or prompt.

use std::path::{Component, Path, PathBuf};

use agent_client_protocol::v1::schema::{
    self, PermissionOption, PermissionOptionKind, RequestPermissionOutcome,
    RequestPermissionRequest, RequestPermissionResponse, SelectedPermissionOutcome,
};
use doot_provider_api::PermissionMode;
use serde_json::Value;

/// Outcome of evaluating an ACP permission request on the client side.
#[derive(Debug)]
pub(super) enum GateDecision {
    /// Respond immediately without opening a user interaction card.
    Respond(RequestPermissionResponse),
    /// Forward to the user as an interactive approval request.
    PromptUser,
}

/// Evaluates an incoming ACP `session/request_permission` request under `mode` and `workspace_root`.
pub(super) fn evaluate_permission_request(
    mode: PermissionMode,
    workspace_root: &Path,
    request: &RequestPermissionRequest,
) -> GateDecision {
    let fields = &request.tool_call.fields;
    let kind = fields.kind;

    // Interactive choice prompts (e.g. non-mutating user choices without reject options) always prompt the user.
    if is_user_choice_prompt(kind, &request.options, fields.raw_input.as_ref()) {
        return GateDecision::PromptUser;
    }

    // Pure read/search/think tool calls never mutate workspace files and are allowed in every mode.
    if is_read_only_acp_kind(kind) {
        return auto_allow_or_prompt(&request.options);
    }

    match mode {
        PermissionMode::ReadOnly => {
            // Hard-reject every write, delete, move, execute, or unclassified potentially mutating tool call.
            GateDecision::Respond(hard_reject_response(&request.options))
        }
        PermissionMode::Ask => GateDecision::PromptUser,
        PermissionMode::AutoEdit => {
            if is_workspace_file_mutation_kind(kind)
                && all_targets_within_workspace(
                    workspace_root,
                    fields.locations.as_deref().unwrap_or(&[]),
                    fields.raw_input.as_ref(),
                )
            {
                auto_allow_or_prompt(&request.options)
            } else {
                GateDecision::PromptUser
            }
        }
        PermissionMode::FullAccess => auto_allow_or_prompt(&request.options),
    }
}

/// Returns whether an ACP `ToolKind` is strictly read-only (`Read`, `Search`, `Think`).
fn is_read_only_acp_kind(kind: Option<schema::ToolKind>) -> bool {
    matches!(
        kind,
        Some(schema::ToolKind::Read | schema::ToolKind::Search | schema::ToolKind::Think)
    )
}

/// Returns whether an ACP `ToolKind` represents a workspace file mutation (`Edit`, `Delete`, `Move`).
fn is_workspace_file_mutation_kind(kind: Option<schema::ToolKind>) -> bool {
    matches!(
        kind,
        Some(schema::ToolKind::Edit | schema::ToolKind::Delete | schema::ToolKind::Move)
    )
}

/// Detects multi-option user choice prompts encoded as `Other` permission requests with no reject option.
fn is_user_choice_prompt(
    kind: Option<schema::ToolKind>,
    options: &[PermissionOption],
    raw_input: Option<&Value>,
) -> bool {
    if !matches!(kind, Some(schema::ToolKind::Other) | None) {
        return false;
    }
    if raw_input.and_then(|v| v.get("question")).is_some() {
        return true;
    }
    let has_reject = options.iter().any(|opt| {
        matches!(
            opt.kind,
            PermissionOptionKind::RejectOnce | PermissionOptionKind::RejectAlways
        )
    });
    let allow_count = options
        .iter()
        .filter(|opt| {
            matches!(
                opt.kind,
                PermissionOptionKind::AllowOnce | PermissionOptionKind::AllowAlways
            )
        })
        .count();
    !has_reject && allow_count > 1
}

/// Selects the first allow option (`AllowOnce` preferred over `AllowAlways`), or falls back to prompting.
fn auto_allow_or_prompt(options: &[PermissionOption]) -> GateDecision {
    let chosen = options
        .iter()
        .find(|opt| opt.kind == PermissionOptionKind::AllowOnce)
        .or_else(|| {
            options
                .iter()
                .find(|opt| opt.kind == PermissionOptionKind::AllowAlways)
        });
    match chosen {
        Some(option) => GateDecision::Respond(RequestPermissionResponse::new(
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
                option.option_id.clone(),
            )),
        )),
        None => GateDecision::PromptUser,
    }
}

/// Builds a deterministic rejection response (`RejectOnce` preferred, otherwise `Cancelled`).
fn hard_reject_response(options: &[PermissionOption]) -> RequestPermissionResponse {
    let chosen = options
        .iter()
        .find(|opt| opt.kind == PermissionOptionKind::RejectOnce)
        .or_else(|| {
            options
                .iter()
                .find(|opt| opt.kind == PermissionOptionKind::RejectAlways)
        });
    match chosen {
        Some(option) => RequestPermissionResponse::new(RequestPermissionOutcome::Selected(
            SelectedPermissionOutcome::new(option.option_id.clone()),
        )),
        None => RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled),
    }
}

/// Verifies that at least one target path is declared and every target resolves via `realpath`
/// inside `workspace_root` without escaping through `..` or symlinks.
pub(super) fn all_targets_within_workspace(
    workspace_root: &Path,
    locations: &[schema::ToolCallLocation],
    raw_input: Option<&Value>,
) -> bool {
    let Ok(canonical_root) = dunce::canonicalize(workspace_root) else {
        return false;
    };
    let mut targets: Vec<PathBuf> = locations.iter().map(|loc| loc.path.clone()).collect();
    if let Some(input) = raw_input {
        collect_input_paths(input, &mut targets);
    }
    if targets.is_empty() {
        return false;
    }
    targets
        .into_iter()
        .all(|target| is_path_within_canonical_root(&canonical_root, &target))
}

/// Extracts common file-path keys from an ACP tool call's `raw_input` JSON payload.
fn collect_input_paths(input: &Value, out: &mut Vec<PathBuf>) {
    const SINGLE_PATH_KEYS: &[&str] = &[
        "file_path",
        "filePath",
        "path",
        "target_path",
        "targetPath",
        "old_path",
        "oldPath",
        "new_path",
        "newPath",
        "source",
        "destination",
        "TargetFile",
        "AbsolutePath",
    ];
    const MULTI_PATH_KEYS: &[&str] = &["paths", "files", "file_paths", "filePaths"];

    let Some(map) = input.as_object() else {
        return;
    };
    for key in SINGLE_PATH_KEYS {
        if let Some(raw) = map.get(*key).and_then(Value::as_str) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                out.push(PathBuf::from(trimmed));
            }
        }
    }
    for key in MULTI_PATH_KEYS {
        if let Some(items) = map.get(*key).and_then(Value::as_array) {
            for item in items {
                if let Some(raw) = item.as_str() {
                    let trimmed = raw.trim();
                    if !trimmed.is_empty() {
                        out.push(PathBuf::from(trimmed));
                    }
                }
            }
        }
    }
}

/// Resolves `candidate` relative to `canonical_root` (handling non-existent leaf files via their
/// nearest existing ancestor) and verifies the resolved realpath stays inside `canonical_root`.
fn is_path_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        canonical_root.join(candidate)
    };

    if let Ok(resolved) = dunce::canonicalize(&joined) {
        return path_starts_with_root(&resolved, canonical_root);
    }

    // For new files not yet created on disk, canonicalize the deepest existing ancestor
    // and ensure no parent-traversal (`..`) escapes above the root.
    let mut missing_tail = Vec::new();
    let mut cursor = joined.as_path();
    loop {
        if cursor.exists() {
            let Ok(canonical_ancestor) = dunce::canonicalize(cursor) else {
                return false;
            };
            let mut normalized = canonical_ancestor;
            for segment in missing_tail.into_iter().rev() {
                match segment {
                    Component::Normal(part) => normalized.push(part),
                    Component::CurDir => {}
                    _ => return false,
                }
            }
            return path_starts_with_root(&normalized, canonical_root);
        }
        let Some(name) = cursor.file_name() else {
            return false;
        };
        missing_tail.push(Component::Normal(name));
        let Some(parent) = cursor.parent() else {
            return false;
        };
        cursor = parent;
    }
}

/// Compares canonical paths respecting Windows case-insensitive filesystem semantics.
fn path_starts_with_root(resolved: &Path, canonical_root: &Path) -> bool {
    #[cfg(windows)]
    {
        let resolved_lower = PathBuf::from(resolved.to_string_lossy().to_lowercase());
        let root_lower = PathBuf::from(canonical_root.to_string_lossy().to_lowercase());
        resolved_lower.starts_with(&root_lower)
    }
    #[cfg(not(windows))]
    {
        resolved.starts_with(canonical_root)
    }
}

/// Picks a read-only/plan session mode identifier from agent-advertised ACP session modes, if any.
pub(super) fn pick_read_only_mode_id(mode_ids: &[String]) -> Option<String> {
    for candidate in ["read_only", "readonly", "read-only", "plan", "ask"] {
        if let Some(found) = mode_ids
            .iter()
            .find(|id| id.eq_ignore_ascii_case(candidate))
        {
            return Some(found.clone());
        }
    }
    mode_ids
        .iter()
        .find(|id| {
            let lower = id.to_ascii_lowercase();
            lower.contains("read") || lower.contains("plan")
        })
        .cloned()
}
