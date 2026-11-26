//! Client-side permission gate for Antigravity ACP sessions.
//! Evaluates incoming `session/request_permission` requests against the thread's `PermissionMode`
//! and canonical workspace `realpath` boundaries before deciding to auto-allow, hard-reject, or prompt.

use std::{
    collections::VecDeque,
    ffi::OsString,
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

use agent_client_protocol::v1::schema::{
    self, PermissionOption, PermissionOptionKind, RequestPermissionOutcome,
    RequestPermissionRequest, RequestPermissionResponse, SelectedPermissionOutcome,
};
use doot_provider_api::{PermissionMode, util::is_within_canonical_root};
use serde_json::Value;

/// Maximum symlink/junction resolution hops tolerated before failing closed on a potential cycle.
const MAX_SYMLINK_HOPS: usize = 40;

/// Owned path component used while iteratively resolving symlinks (including dangling symlinks).
enum PathStep {
    Prefix(OsString),
    RootDir,
    CurDir,
    ParentDir,
    Normal(OsString),
}

/// Outcome of evaluating an ACP permission request on the client side.
#[derive(Debug, PartialEq, Eq)]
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
/// inside `workspace_root` without escaping through `..`, existing symlinks, or dangling symlinks.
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

/// Converts a `Path` into owned `PathStep` components for iterative symlink-aware resolution.
fn path_to_steps(path: &Path) -> Vec<PathStep> {
    path.components()
        .map(|component| match component {
            Component::Prefix(prefix) => PathStep::Prefix(prefix.as_os_str().to_os_string()),
            Component::RootDir => PathStep::RootDir,
            Component::CurDir => PathStep::CurDir,
            Component::ParentDir => PathStep::ParentDir,
            Component::Normal(part) => PathStep::Normal(part.to_os_string()),
        })
        .collect()
}

/// Resolves `candidate` relative to `canonical_root` component-by-component using `symlink_metadata`
/// and `read_link` so dangling symlinks, NTFS junctions, symlink chains, and `..` traversals cannot
/// escape `canonical_root`. Fails closed whenever any component cannot be proven inside the root.
fn is_path_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        canonical_root.join(candidate)
    };

    if let Ok(resolved) = dunce::canonicalize(&joined) {
        return is_within_canonical_root(canonical_root, &resolved);
    }

    let mut queue: VecDeque<PathStep> = path_to_steps(dunce::simplified(&joined)).into();
    let mut resolved = PathBuf::new();
    let mut symlink_hops = 0usize;

    while let Some(step) = queue.pop_front() {
        match step {
            PathStep::Prefix(prefix) => resolved.push(prefix),
            PathStep::RootDir => resolved.push(Component::RootDir.as_os_str()),
            PathStep::CurDir => {}
            PathStep::ParentDir => {
                if !resolved.pop() {
                    return false;
                }
            }
            PathStep::Normal(part) => {
                resolved.push(part);
                match fs::symlink_metadata(&resolved) {
                    Ok(meta) => {
                        // Inspect both POSIX/Windows symlinks and Windows directory junctions via `read_link`.
                        if let Ok(target) = fs::read_link(&resolved) {
                            if symlink_hops >= MAX_SYMLINK_HOPS {
                                return false;
                            }
                            symlink_hops += 1;
                            let simplified_target = dunce::simplified(&target);
                            let next_steps = path_to_steps(simplified_target);
                            if simplified_target.is_absolute() {
                                resolved.clear();
                            } else {
                                resolved.pop();
                            }
                            for next in next_steps.into_iter().rev() {
                                queue.push_front(next);
                            }
                        } else if meta.file_type().is_symlink() {
                            // Unreadable symlink target: fail closed so auto-edit never approves it.
                            return false;
                        } else if let Ok(canonical) = dunce::canonicalize(&resolved) {
                            resolved = canonical;
                        } else {
                            return false;
                        }
                    }
                    Err(err) if err.kind() == ErrorKind::NotFound => {
                        // Truly missing path segment (not a dangling symlink): keep traversing lexically.
                    }
                    Err(_) => return false,
                }
            }
        }
    }

    is_within_canonical_root(canonical_root, &resolved)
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Creates a dangling file/dir symlink or Windows junction pointing to an out-of-workspace missing target.
    fn create_dangling_escape_link(workspace: &Path, outside_missing: &Path) -> Option<PathBuf> {
        let link_path = workspace.join("escape");
        #[cfg(unix)]
        {
            if std::os::unix::fs::symlink(outside_missing, &link_path).is_ok() {
                return Some(link_path);
            }
            None
        }
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_file(outside_missing, &link_path).is_ok() {
                return Some(link_path);
            }
            // Fallback for Windows environments without Developer Mode symlink privilege:
            // create a directory junction to an external directory and then delete the target so it dangles.
            let outside_dir = outside_missing.parent()?.join("dangling-target-dir");
            fs::create_dir_all(&outside_dir).ok()?;
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    link_path.to_str()?,
                    outside_dir.to_str()?,
                ])
                .status()
                .ok()?;
            if !status.success() {
                return None;
            }
            fs::remove_dir(&outside_dir).ok()?;
            Some(link_path)
        }
    }

    /// Verifies `auto_edit` rejects dangling symlinks/junctions pointing outside the workspace root
    /// while still permitting plain non-existent new files strictly inside the workspace.
    #[test]
    fn auto_edit_blocks_dangling_symlink_escape_outside_workspace() {
        let outer = tempfile::tempdir().unwrap();
        let workspace = outer.path().join("workspace");
        let outside = outer.path().join("outside");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let canonical_root = dunce::canonicalize(&workspace).unwrap();

        // Plain new file under workspace is allowed.
        assert!(is_path_within_canonical_root(
            &canonical_root,
            Path::new("src/new_file.rs")
        ));
        // Parent traversal out of workspace is blocked.
        assert!(!is_path_within_canonical_root(
            &canonical_root,
            Path::new("src/../../outside/new.txt")
        ));

        let outside_missing = outside.join("new.txt");
        let escape_link = create_dangling_escape_link(&workspace, &outside_missing)
            .expect("expected dangling symlink or Windows junction to be created");

        // Writing directly to the dangling link or beneath it must NOT be treated as inside workspace.
        assert!(!is_path_within_canonical_root(
            &canonical_root,
            Path::new("escape")
        ));
        assert!(!is_path_within_canonical_root(
            &canonical_root,
            &escape_link
        ));
        assert!(!is_path_within_canonical_root(
            &canonical_root,
            Path::new("escape/nested.txt")
        ));

        // Verify full `evaluate_permission_request` in `AutoEdit` mode prompts instead of auto-allowing.
        let mut fields = schema::ToolCallUpdateFields::new();
        fields.kind = Some(schema::ToolKind::Edit);
        fields.locations = Some(vec![schema::ToolCallLocation::new(PathBuf::from("escape"))]);
        let tool_call = schema::ToolCallUpdate::new(schema::ToolCallId::from("edit-1"), fields);
        let request = RequestPermissionRequest::new(
            schema::SessionId::from("sess-1"),
            tool_call,
            vec![
                PermissionOption::new(
                    schema::PermissionOptionId::from("allow_once"),
                    "Allow",
                    PermissionOptionKind::AllowOnce,
                ),
                PermissionOption::new(
                    schema::PermissionOptionId::from("reject_once"),
                    "Reject",
                    PermissionOptionKind::RejectOnce,
                ),
            ],
        );
        let decision = evaluate_permission_request(PermissionMode::AutoEdit, &workspace, &request);
        assert_eq!(decision, GateDecision::PromptUser);
    }
}
