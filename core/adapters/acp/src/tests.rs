//! Unit tests for the generic ACP adapter catalog, flavor policy, and permission handling.

mod catalog {
    use pamu_provider_api::{AcpInstanceConfig, ModelInfo, ProviderDriverConfig, ProviderSettings};

    use crate::catalog::*;

    /// Verifies generic ACP custom models are merged case-insensitively without duplicating discovered models.
    #[test]
    fn merges_generic_acp_custom_models_deduplicated() {
        let mut models = vec![ModelInfo {
            id: "gemini-2.5-pro".into(),
            display_name: "Gemini 2.5 Pro".into(),
            description: None,
            supports_vision: true,
            effort_levels: vec!["high".into()],
            default_effort: Some("high".into()),
        }];
        let settings = ProviderSettings {
            provider: "acp".into(),
            driver_config: Some(ProviderDriverConfig::Acp(AcpInstanceConfig {
                custom_models: vec![
                    "GEMINI-2.5-PRO".into(),
                    "  custom-acp-model  ".into(),
                    "custom-acp-model".into(),
                    "   ".into(),
                ],
                ..AcpInstanceConfig::default()
            })),
            ..ProviderSettings::default()
        };

        merge_generic_acp_custom_models(&mut models, &settings, false);
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["gemini-2.5-pro", "custom-acp-model"]);
    }
}

mod flavor {
    use pamu_provider_api::ProviderUnavailableKind;

    use crate::flavor::*;

    /// Verifies that subprocess launch failures during generic ACP handshake probing preserve
    /// `ProviderUnavailableKind::LaunchFailed` rather than collapsing to `Other`.
    #[tokio::test]
    async fn probe_via_initialize_reports_launch_failed_when_executable_cannot_spawn() {
        let missing =
            std::env::temp_dir().join(format!("pamu-acp-missing-probe-{}", std::process::id()));
        let resolved = ResolvedAcpCommand {
            executable: missing,
            args: Vec::new(),
            env_set: Vec::new(),
            env_remove: Vec::new(),
            temp_guard: None,
        };
        let error = probe_via_initialize(&resolved, GenericLocalFlavor.baseline_capabilities())
            .await
            .expect_err("missing executable must fail to launch");
        assert_eq!(error.kind, ProviderUnavailableKind::LaunchFailed);
    }
}

mod policy {
    use std::{
        fs,
        path::{Path, PathBuf},
    };

    use agent_client_protocol::v1::schema::{
        self, PermissionOption, PermissionOptionKind, RequestPermissionRequest,
    };
    use pamu_provider_api::PermissionMode;

    use crate::policy::*;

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
