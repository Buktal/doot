//! Unit tests for SQLite session store migrations (v0/v2 -> v3), version safety, workspace caps,
//! turn item preview bounds, execution plan persistence, and on-demand detail retrieval.

use super::{migrations::MIGRATIONS, threads::SQLITE_AUTO_VACUUM_INCREMENTAL, *};
use crate::{
    model::{
        InteractionRequest, PlanStep, PlanStepStatus, ThreadSnapshot, ToolCallStatus, ToolKind,
    },
    turn::terminal::{
        MAX_SNAPSHOT_PREVIEW_BYTES, MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES,
    },
    workspace::canonicalize_local_workspace,
};

/// Test helper opening a default-policy snapshot directly through `Store::snapshot_page`.
fn snapshot_default(
    store: &Store,
    id: Uuid,
    requests: Vec<InteractionRequest>,
) -> Result<ThreadSnapshot, RuntimeError> {
    store.snapshot_page(id, requests, None, HistoryPagePolicy::default())
}

/// Builds a dummy `Thread` bound to the given workspace path and provider identifier.
fn sample_thread(workspace: PathBuf, provider: &str) -> Thread {
    Thread {
        id: Uuid::new_v4(),
        workspace_id: None,
        workspace,
        provider: ProviderSettings::new(provider),
        instance_id: provider.into(),
        instance_display_name: None,
        instance_accent_color: None,
        instance_deleted: false,
        title: None,
        title_locked: false,
        native_session: None,
        permission_mode: PermissionMode::ReadOnly,
        model_id: None,
        reasoning_effort: None,
        pinned_at: None,
        archived_at: None,
        created_at: 1000,
        updated_at: 1000,
    }
}

/// Verifies legacy v0 databases upgrade through v1 -> v2 -> v3, backfill workspaces and M1 turn items.
#[test]
fn migrates_legacy_v0_database_to_current_version() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE threads (
                 id BLOB PRIMARY KEY NOT NULL,
                 workspace TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 executable_path TEXT,
                 native_session TEXT,
                 seq INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE turns (
                 thread_id BLOB NOT NULL REFERENCES threads(id),
                 id BLOB NOT NULL,
                 prompt TEXT NOT NULL,
                 response TEXT NOT NULL DEFAULT '',
                 status TEXT NOT NULL,
                 error TEXT,
                 PRIMARY KEY (thread_id, id)
             );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, workspace, provider, native_session, seq) VALUES (?, ?, ?, ?, ?)",
            params![thread_id, "/tmp/demo", "codex", "native-1", 3_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status) VALUES (?, ?, ?, ?, ?)",
            params![thread_id, turn_id, "hi", "hello", "completed"],
        )
        .unwrap();
    }

    let (store, reconciled) = Store::open(&path).unwrap();
    assert!(reconciled.is_empty());
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    let workspaces = store.list_workspaces().unwrap();
    assert_eq!(workspaces.len(), 1);
    assert_eq!(workspaces[0].name, "demo");
    let snapshot = snapshot_default(&store, thread_id, Vec::new()).unwrap();
    assert_eq!(snapshot.thread.workspace_id, Some(workspaces[0].id));
    assert_eq!(snapshot.thread.native_session.as_deref(), Some("native-1"));
    assert_eq!(snapshot.thread.provider.server_url, None);
    assert_eq!(snapshot.turns.len(), 1);
    assert_eq!(snapshot.turns[0].response, "hello");
    assert_eq!(snapshot.turns[0].items.len(), 1);
    assert!(matches!(
        &snapshot.turns[0].items[0],
        TurnItem::AssistantText { text, .. } if text == "hello"
    ));
}

/// Verifies v2 databases migrate cleanly to v3, preserving M1 plain-text turns as `assistant_text` items
/// and synthesizing structured `FailureDetail` for legacy failed turns.
#[test]
fn migrates_v2_database_to_v3_preserving_plain_text_and_legacy_failures() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let ws_id = Uuid::new_v4();
    let thread_id = Uuid::new_v4();
    let ok_turn = Uuid::new_v4();
    let fail_turn = Uuid::new_v4();
    let err_id = Uuid::new_v4();
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE workspaces (
                 id BLOB PRIMARY KEY NOT NULL,
                 path TEXT NOT NULL,
                 identity_key TEXT NOT NULL UNIQUE,
                 name TEXT NOT NULL,
                 last_opened_at INTEGER NOT NULL
             );
             CREATE TABLE threads (
                 id BLOB PRIMARY KEY NOT NULL,
                 workspace TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 executable_path TEXT,
                 native_session TEXT,
                 seq INTEGER NOT NULL DEFAULT 0,
                 server_url TEXT,
                 workspace_id BLOB REFERENCES workspaces(id),
                 created_at INTEGER NOT NULL DEFAULT 0,
                 updated_at INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE turns (
                 thread_id BLOB NOT NULL REFERENCES threads(id),
                 id BLOB NOT NULL,
                 prompt TEXT NOT NULL,
                 response TEXT NOT NULL DEFAULT '',
                 status TEXT NOT NULL,
                 error TEXT,
                 PRIMARY KEY (thread_id, id)
             );",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 2_i64).unwrap();
        conn.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
            params![ws_id, "/tmp/v2", "/tmp/v2", "v2", 100_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, workspace, provider, seq, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![thread_id, "/tmp/v2", "claude", 5_i64, ws_id, 100_i64, 200_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status) VALUES (?, ?, ?, ?, ?)",
            params![thread_id, ok_turn, "explain", "## Markdown ok", "completed"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status, error) VALUES (?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                fail_turn,
                "broken",
                "",
                "failed",
                format!("HTTP 429 rate limit exceeded\n错误编号：{err_id}"),
            ],
        )
        .unwrap();
    }

    let (store, reconciled) = Store::open(&path).unwrap();
    assert!(reconciled.is_empty());
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );

    let snapshot = snapshot_default(&store, thread_id, Vec::new()).unwrap();
    assert_eq!(snapshot.plan, None);
    assert_eq!(snapshot.turns.len(), 2);
    assert_eq!(snapshot.turns[0].response, "## Markdown ok");
    assert_eq!(snapshot.turns[0].items.len(), 1);
    assert!(matches!(
        &snapshot.turns[0].items[0],
        TurnItem::AssistantText { text, .. } if text == "## Markdown ok"
    ));
    let failure = snapshot.turns[1].failure.as_ref().unwrap();
    assert_eq!(failure.error_id, err_id);
    assert_eq!(failure.category, crate::model::FailureCategory::RateLimit);
    assert!(failure.retryable);
}

/// Verifies snapshots project completed tool/reasoning items to `<= 4 KiB` previews while
/// `get_turn_item_detail` returns the full retained 64 KiB / 32 KiB payload and plans persist cleanly.
#[test]
fn projects_lightweight_snapshot_previews_and_loads_full_item_details_and_plan() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let ws = CanonicalWorkspace {
        path: PathBuf::from("/virtual/detail"),
        path_str: "/virtual/detail".into(),
        identity_key: "/virtual/detail".into(),
        name: "detail".into(),
    };
    let mut thread = sample_thread(ws.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&ws), &mut thread, 100)
        .unwrap();

    let turn_id = Uuid::new_v4();
    let turn = Turn {
        id: turn_id,
        prompt: "run checks".into(),
        response: String::new(),
        status: TurnStatus::Running,
        permission_mode: PermissionMode::ReadOnly,
        attachments: Vec::new(),
        references: Vec::new(),
        queue: None,
        error: None,
        items: Vec::new(),
        failure: None,
        started_at: 100,
        completed_at: None,
    };
    store.insert_turn(thread.id, &turn, 1, 100).unwrap();

    let full_reasoning = "r".repeat(MAX_STRUCTURED_ITEM_BYTES);
    let full_output = format!("\x1b[32m{}", "o".repeat(MAX_TOOL_OUTPUT_BYTES - 5));
    let full_input = "i".repeat(MAX_SNAPSHOT_PREVIEW_BYTES + 512);
    let items = vec![
        (
            0_i64,
            TurnItem::Reasoning {
                id: "reason-1".into(),
                text: full_reasoning.clone(),
                truncated: true,
                has_more_detail: false,
                created_at: 101,
                completed_at: Some(102),
            },
        ),
        (
            1_i64,
            TurnItem::ToolCall {
                id: "tool-1".into(),
                call_id: "call-1".into(),
                tool_kind: ToolKind::Command,
                tool_name: "Bash".into(),
                title: "cargo test".into(),
                status: ToolCallStatus::Completed,
                command: Some("cargo test".into()),
                input: Some(full_input.clone()),
                input_truncated: false,
                output: Some(full_output.clone()),
                output_truncated: true,
                result: None,
                result_truncated: false,
                exit_code: Some(0),
                error: None,
                has_more_detail: false,
                started_at: 102,
                completed_at: Some(150),
            },
        ),
    ];
    let plan = ExecutionPlan {
        explanation: Some("Running verification".into()),
        steps: vec![
            PlanStep {
                id: "s1".into(),
                content: "Run cargo test".into(),
                status: PlanStepStatus::Completed,
            },
            PlanStep {
                id: "s2".into(),
                content: "Check lint".into(),
                status: PlanStepStatus::InProgress,
            },
        ],
        updated_at: 155,
    };

    store
        .persist_turn_checkpoint(
            thread.id,
            &TurnCheckpoint {
                turn_id,
                response: "All green",
                status: TurnStatus::Completed,
                error: None,
                failure: None,
                completed_at: Some(160),
                items: &items,
                plan: Some(&plan),
            },
            2,
            160,
        )
        .unwrap();

    let snapshot = snapshot_default(&store, thread.id, Vec::new()).unwrap();
    assert_eq!(snapshot.plan.as_ref(), Some(&plan));
    assert_eq!(snapshot.turns[0].items.len(), 2);

    match &snapshot.turns[0].items[0] {
        TurnItem::Reasoning {
            text,
            truncated,
            has_more_detail,
            ..
        } => {
            assert!(text.len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
            assert!(*truncated);
            assert!(*has_more_detail);
        }
        other => panic!("expected reasoning item, got {other:?}"),
    }

    match &snapshot.turns[0].items[1] {
        TurnItem::ToolCall {
            input,
            output,
            output_truncated,
            has_more_detail,
            ..
        } => {
            assert!(input.as_deref().unwrap().len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
            let out_preview = output.as_deref().unwrap();
            assert!(out_preview.len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
            assert!(out_preview.starts_with("\x1b[32m"));
            assert!(*output_truncated);
            assert!(*has_more_detail);
        }
        other => panic!("expected tool_call item, got {other:?}"),
    }

    let detail_reason = store
        .get_turn_item_detail(thread.id, turn_id, "reason-1")
        .unwrap()
        .unwrap();
    assert_eq!(
        detail_reason,
        TurnItemDetail::Reasoning {
            item_id: "reason-1".into(),
            text: full_reasoning,
            truncated: true,
        }
    );

    let detail_tool = store
        .get_turn_item_detail(thread.id, turn_id, "tool-1")
        .unwrap()
        .unwrap();
    assert_eq!(
        detail_tool,
        TurnItemDetail::ToolCall {
            item_id: "tool-1".into(),
            input: Some(full_input),
            input_truncated: false,
            output: Some(full_output),
            output_truncated: true,
            result: None,
            result_truncated: false,
            error: None,
        }
    );
}

/// Verifies databases from newer Pamu versions are rejected without modifying their contents.
#[test]
fn rejects_newer_database_version_without_modifying_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let future_version = CURRENT_SCHEMA_VERSION + 1;
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE future_state (key TEXT PRIMARY KEY);")
            .unwrap();
        conn.pragma_update(None, "user_version", future_version)
            .unwrap();
    }

    let error = match Store::open(&path) {
        Ok(_) => panic!("expected newer database version to be rejected"),
        Err(error) => error,
    };
    assert!(matches!(
        error,
        RuntimeError::Storage(crate::error::StorageError::UnsupportedDatabaseVersion)
    ));

    let conn = Connection::open(&path).unwrap();
    assert_eq!(read_schema_version(&conn).unwrap(), future_version);
    let threads_table: Option<String> = conn
        .query_row(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'",
            [],
            |row| row.get(0),
        )
        .optional()
        .unwrap();
    assert_eq!(threads_table, None);
}

/// Verifies a second store open against the same database path fails with DatabaseInUse.
#[test]
fn rejects_concurrent_database_open() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let (_first, _) = Store::open(&path).unwrap();
    let error = match Store::open(&path) {
        Ok(_) => panic!("expected second open to fail with lock conflict"),
        Err(error) => error,
    };
    assert!(matches!(
        error,
        RuntimeError::Storage(crate::error::StorageError::DatabaseInUse)
    ));
}

/// Verifies the registered migration table covers versions 1..=CURRENT_SCHEMA_VERSION without gaps.
#[test]
fn migration_table_is_strictly_contiguous() {
    let versions: Vec<i64> = MIGRATIONS
        .iter()
        .map(|migration| migration.target_version)
        .collect();
    let expected: Vec<i64> = (1..=CURRENT_SCHEMA_VERSION).collect();
    assert_eq!(versions, expected);
}

/// Verifies registering the same physical directory via different paths deduplicates and bumps recency.
#[test]
fn deduplicates_workspace_and_orders_by_recency() {
    let dir = tempfile::tempdir().unwrap();
    let repo_a = dir.path().join("Alpha");
    let repo_b = dir.path().join("Beta");
    std::fs::create_dir_all(repo_a.join("sub")).unwrap();
    std::fs::create_dir_all(&repo_b).unwrap();

    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let first = store
        .upsert_workspace(&canonicalize_local_workspace(&repo_a).unwrap(), 100)
        .unwrap();
    let second = store
        .upsert_workspace(&canonicalize_local_workspace(&repo_b).unwrap(), 200)
        .unwrap();
    let reopened = store
        .upsert_workspace(
            &canonicalize_local_workspace(&repo_a.join("sub").join("..")).unwrap(),
            300,
        )
        .unwrap();

    assert_eq!(first.id, reopened.id);
    let listed = store.list_workspaces().unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].id, first.id);
    assert_eq!(listed[1].id, second.id);
}

/// Verifies relocating a workspace updates bound threads and merges cleanly when targeting an existing workspace.
#[test]
fn relocates_and_merges_workspaces_without_losing_threads() {
    let dir = tempfile::tempdir().unwrap();
    let old_dir = dir.path().join("OldRepo");
    let moved_dir = dir.path().join("MovedRepo");
    let existing_dir = dir.path().join("ExistingRepo");
    std::fs::create_dir_all(&old_dir).unwrap();
    std::fs::create_dir_all(&moved_dir).unwrap();
    std::fs::create_dir_all(&existing_dir).unwrap();

    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let old_canonical = canonicalize_local_workspace(&old_dir).unwrap();
    let mut thread_a = sample_thread(old_canonical.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&old_canonical), &mut thread_a, 100)
        .unwrap();
    store.bind_session(thread_a.id, "native-session-a").unwrap();
    let ws_a_id = thread_a.workspace_id.unwrap();

    let moved_canonical = canonicalize_local_workspace(&moved_dir).unwrap();
    let relocated = store
        .relocate_workspace(ws_a_id, &moved_canonical, 200)
        .unwrap();
    assert_eq!(relocated.id, ws_a_id);
    assert_eq!(relocated.path, moved_canonical.path);
    let loaded = store.thread(thread_a.id).unwrap();
    assert_eq!(loaded.workspace, moved_canonical.path);
    assert_eq!(loaded.native_session.as_deref(), Some("native-session-a"));

    let existing_canonical = canonicalize_local_workspace(&existing_dir).unwrap();
    let ws_existing = store.upsert_workspace(&existing_canonical, 250).unwrap();
    let merged = store
        .relocate_workspace(ws_a_id, &existing_canonical, 300)
        .unwrap();
    assert_eq!(merged.id, ws_existing.id);
    assert_eq!(store.list_workspaces().unwrap().len(), 1);
    let reloaded = store.thread(thread_a.id).unwrap();
    assert_eq!(reloaded.workspace_id, Some(ws_existing.id));
    assert_eq!(reloaded.workspace, existing_canonical.path);
}

/// Verifies `MAX_WORKSPACES` allows the exact cap, evicts empty oldest on overflow, and rejects when all have threads.
#[test]
fn enforces_max_workspaces_at_exact_cap_and_overflow() {
    let dir = tempfile::tempdir().unwrap();
    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();

    let mut first_empty_id = None;
    for index in 0..MAX_WORKSPACES {
        let ws_path = PathBuf::from(format!("/virtual/ws-{index}"));
        let canonical = CanonicalWorkspace {
            path: ws_path.clone(),
            path_str: ws_path.to_string_lossy().into_owned(),
            identity_key: format!("/virtual/ws-{index}"),
            name: format!("ws-{index}"),
        };
        if index == 0 {
            let stored = store.upsert_workspace(&canonical, index as i64).unwrap();
            first_empty_id = Some(stored.id);
        } else {
            let mut thread = sample_thread(ws_path, "codex");
            store
                .insert_thread_with_workspace(Some(&canonical), &mut thread, index as i64)
                .unwrap();
        }
    }
    assert_eq!(store.list_workspaces().unwrap().len(), MAX_WORKSPACES);

    // Overflow #1: evicts the oldest workspace with zero threads (ws-0).
    let extra_one = CanonicalWorkspace {
        path: PathBuf::from("/virtual/ws-overflow-1"),
        path_str: "/virtual/ws-overflow-1".into(),
        identity_key: "/virtual/ws-overflow-1".into(),
        name: "ws-overflow-1".into(),
    };
    let mut extra_thread = sample_thread(extra_one.path.clone(), "claude");
    store
        .insert_thread_with_workspace(Some(&extra_one), &mut extra_thread, 999)
        .unwrap();
    let after_eviction = store.list_workspaces().unwrap();
    assert_eq!(after_eviction.len(), MAX_WORKSPACES);
    assert!(
        after_eviction
            .iter()
            .all(|ws| Some(ws.id) != first_empty_id)
    );

    // Overflow #2: all MAX_WORKSPACES now have threads, so another new workspace is rejected cleanly.
    let extra_two = CanonicalWorkspace {
        path: PathBuf::from("/virtual/ws-overflow-2"),
        path_str: "/virtual/ws-overflow-2".into(),
        identity_key: "/virtual/ws-overflow-2".into(),
        name: "ws-overflow-2".into(),
    };
    let error = store.upsert_workspace(&extra_two, 1000).unwrap_err();
    assert!(matches!(
        error,
        RuntimeError::Core(crate::error::RuntimeCoreError::WorkspaceLimitReached)
    ));
}

/// Verifies removing a workspace succeeds when empty and fails while threads remain bound.
#[test]
fn removes_only_empty_workspaces() {
    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("Removable");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let canonical = canonicalize_local_workspace(&ws_dir).unwrap();

    let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
    let empty_ws = store.upsert_workspace(&canonical, 100).unwrap();
    store.remove_workspace(empty_ws.id).unwrap();
    assert!(store.list_workspaces().unwrap().is_empty());

    let mut thread = sample_thread(canonical.path.clone(), "codex");
    store
        .insert_thread_with_workspace(Some(&canonical), &mut thread, 200)
        .unwrap();
    let error = store
        .remove_workspace(thread.workspace_id.unwrap())
        .unwrap_err();
    assert!(matches!(
        error,
        RuntimeError::Core(crate::error::RuntimeCoreError::WorkspaceHasThreads)
    ));
}

/// Verifies v3 databases migrate losslessly to v4, enable `auto_vacuum = INCREMENTAL`,
/// backfill FTS5 for titles/prompts/assistant text (excluding tool outputs), and stay untouched on v5+.
#[test]
fn migrates_v3_database_to_v4_enables_incremental_vacuum_and_backfills_fts5() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let ws_id = Uuid::new_v4();
    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();
    {
        let conn = Connection::open(&path).unwrap();
        // Force legacy NONE auto_vacuum to prove v4 upgrade runs one-time VACUUM to activate INCREMENTAL.
        conn.execute_batch(
            "PRAGMA auto_vacuum = NONE;
             CREATE TABLE workspaces (
                 id BLOB PRIMARY KEY NOT NULL,
                 path TEXT NOT NULL,
                 identity_key TEXT NOT NULL UNIQUE,
                 name TEXT NOT NULL,
                 last_opened_at INTEGER NOT NULL
             );
             CREATE TABLE threads (
                 id BLOB PRIMARY KEY NOT NULL,
                 workspace TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 executable_path TEXT,
                 native_session TEXT,
                 seq INTEGER NOT NULL DEFAULT 0,
                 server_url TEXT,
                 workspace_id BLOB REFERENCES workspaces(id),
                 created_at INTEGER NOT NULL DEFAULT 0,
                 updated_at INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE turns (
                 thread_id BLOB NOT NULL REFERENCES threads(id),
                 id BLOB NOT NULL,
                 prompt TEXT NOT NULL,
                 response TEXT NOT NULL DEFAULT '',
                 status TEXT NOT NULL,
                 error TEXT,
                 started_at INTEGER NOT NULL DEFAULT 0,
                 completed_at INTEGER,
                 failure_json TEXT,
                 PRIMARY KEY (thread_id, id)
             );
             CREATE TABLE turn_items (
                 thread_id BLOB NOT NULL,
                 turn_id BLOB NOT NULL,
                 item_id TEXT NOT NULL,
                 ordinal INTEGER NOT NULL,
                 kind TEXT NOT NULL,
                 status TEXT,
                 payload_json TEXT NOT NULL,
                 created_at INTEGER NOT NULL DEFAULT 0,
                 completed_at INTEGER,
                 PRIMARY KEY (thread_id, turn_id, item_id),
                 FOREIGN KEY (thread_id, turn_id) REFERENCES turns(thread_id, id) ON DELETE CASCADE
             );
             CREATE TABLE thread_plans (
                 thread_id BLOB PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                 explanation TEXT,
                 steps_json TEXT NOT NULL,
                 updated_at INTEGER NOT NULL
             );",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 3_i64).unwrap();
        conn.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
            params![ws_id, "/tmp/v3", "/tmp/v3", "v3", 100_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, workspace, provider, native_session, seq, workspace_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![thread_id, "/tmp/v3", "codex", "native-v3", 2_i64, ws_id, 100_i64, 250_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status, started_at, completed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                turn_id,
                "排查登录鉴权超时",
                "已定位令牌刷新异常",
                "completed",
                120_i64,
                250_i64
            ],
        )
        .unwrap();
        let tool_item = TurnItem::ToolCall {
            id: "tool-1".into(),
            call_id: "call-1".into(),
            tool_kind: ToolKind::Command,
            tool_name: "Bash".into(),
            title: "run diagnostics".into(),
            status: ToolCallStatus::Completed,
            command: Some("echo SECRET_TOOL_NOISE_XYZ".into()),
            input: None,
            input_truncated: false,
            output: Some("RAW_TOOL_NOISE_99999".into()),
            output_truncated: false,
            result: None,
            result_truncated: false,
            exit_code: Some(0),
            error: None,
            has_more_detail: false,
            started_at: 130,
            completed_at: 140.into(),
        };
        conn.execute(
            "INSERT INTO turn_items (thread_id, turn_id, item_id, ordinal, kind, status, payload_json, created_at, completed_at)
             VALUES (?, ?, ?, 0, 'tool_call', 'completed', ?, 130, 140)",
            params![
                thread_id,
                turn_id,
                "tool-1",
                serde_json::to_string(&tool_item).unwrap()
            ],
        )
        .unwrap();
    }

    let (store, reconciled) = Store::open(&path).unwrap();
    assert!(reconciled.is_empty());
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    assert_eq!(
        store.auto_vacuum_mode().unwrap(),
        SQLITE_AUTO_VACUUM_INCREMENTAL
    );

    let thread = store.thread(thread_id).unwrap();
    assert_eq!(thread.title.as_deref(), Some("排查登录鉴权超时"));
    assert!(!thread.title_locked);
    assert_eq!(thread.pinned_at, None);
    assert_eq!(thread.archived_at, None);
    assert_eq!(thread.created_at, 100);
    assert_eq!(thread.updated_at, 250);

    // Backfilled FTS5 matches title/prompt/assistant prose, and excludes raw tool output noise.
    assert_eq!(
        store.search_fts_thread_ids("鉴权超时").unwrap(),
        vec![thread_id]
    );
    assert_eq!(
        store.search_fts_thread_ids("令牌刷新").unwrap(),
        vec![thread_id]
    );
    assert!(
        store
            .search_fts_thread_ids("RAW_TOOL_NOISE_99999")
            .unwrap()
            .is_empty()
    );
}

/// Verifies freshly created v5 databases start with `auto_vacuum = INCREMENTAL` immediately.
#[test]
fn fresh_v5_database_enables_incremental_auto_vacuum() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(&dir.path().join("fresh.sqlite3")).unwrap();
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    assert_eq!(
        store.auto_vacuum_mode().unwrap(),
        SQLITE_AUTO_VACUUM_INCREMENTAL
    );
}

/// Verifies v4 databases migrate losslessly to v5 with safe `read_only` defaults,
/// preserve `auto_vacuum = INCREMENTAL`, and reconcile `'queued'` turns on startup restart.
#[test]
fn migrates_v4_database_to_v5_and_reconciles_queued_turns_on_startup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agent.sqlite3");
    let ws_id = Uuid::new_v4();
    let thread_id = Uuid::new_v4();
    let completed_turn = Uuid::new_v4();
    let queued_turn = Uuid::new_v4();
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "PRAGMA auto_vacuum = INCREMENTAL;
             CREATE TABLE workspaces (
                 id BLOB PRIMARY KEY NOT NULL,
                 path TEXT NOT NULL,
                 identity_key TEXT NOT NULL UNIQUE,
                 name TEXT NOT NULL,
                 last_opened_at INTEGER NOT NULL
             );
             CREATE TABLE threads (
                 id BLOB PRIMARY KEY NOT NULL,
                 workspace TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 executable_path TEXT,
                 native_session TEXT,
                 seq INTEGER NOT NULL DEFAULT 0,
                 server_url TEXT,
                 workspace_id BLOB REFERENCES workspaces(id),
                 created_at INTEGER NOT NULL DEFAULT 0,
                 updated_at INTEGER NOT NULL DEFAULT 0,
                 title TEXT,
                 title_locked INTEGER NOT NULL DEFAULT 0,
                 pinned_at INTEGER,
                 archived_at INTEGER
             );
             CREATE TABLE turns (
                 thread_id BLOB NOT NULL REFERENCES threads(id),
                 id BLOB NOT NULL,
                 prompt TEXT NOT NULL,
                 response TEXT NOT NULL DEFAULT '',
                 status TEXT NOT NULL,
                 error TEXT,
                 started_at INTEGER NOT NULL DEFAULT 0,
                 completed_at INTEGER,
                 failure_json TEXT,
                 PRIMARY KEY (thread_id, id)
             );
             CREATE TABLE turn_items (
                 thread_id BLOB NOT NULL,
                 turn_id BLOB NOT NULL,
                 item_id TEXT NOT NULL,
                 ordinal INTEGER NOT NULL,
                 kind TEXT NOT NULL,
                 status TEXT,
                 payload_json TEXT NOT NULL,
                 created_at INTEGER NOT NULL DEFAULT 0,
                 completed_at INTEGER,
                 PRIMARY KEY (thread_id, turn_id, item_id),
                 FOREIGN KEY (thread_id, turn_id) REFERENCES turns(thread_id, id) ON DELETE CASCADE
             );
             CREATE TABLE thread_plans (
                 thread_id BLOB PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                 explanation TEXT,
                 steps_json TEXT NOT NULL,
                 updated_at INTEGER NOT NULL
             );",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 4_i64).unwrap();
        conn.execute(
            "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
            params![ws_id, "/tmp/v4", "/tmp/v4", "v4", 100_i64],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, workspace, provider, seq, workspace_id, created_at, updated_at, title)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![thread_id, "/tmp/v4", "claude", 4_i64, ws_id, 100_i64, 200_i64, "Legacy v4"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status, started_at, completed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                completed_turn,
                "hello",
                "world",
                "completed",
                110_i64,
                150_i64
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (thread_id, id, prompt, response, status, started_at)
             VALUES (?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                queued_turn,
                "pending edit",
                "",
                "queued",
                180_i64
            ],
        )
        .unwrap();
    }

    let (store, reconciled) = Store::open(&path).unwrap();
    assert_eq!(
        read_schema_version(&store.connection).unwrap(),
        CURRENT_SCHEMA_VERSION
    );
    assert_eq!(
        store.auto_vacuum_mode().unwrap(),
        SQLITE_AUTO_VACUUM_INCREMENTAL
    );

    assert_eq!(reconciled.len(), 1);
    assert_eq!(reconciled[0].thread_id, thread_id);
    assert_eq!(reconciled[0].turn_id, queued_turn);
    assert_eq!(reconciled[0].previous_status, TurnStatus::Queued);

    let snapshot = snapshot_default(&store, thread_id, Vec::new()).unwrap();
    assert_eq!(snapshot.thread.permission_mode, PermissionMode::ReadOnly);
    assert_eq!(snapshot.thread.model_id, None);
    assert_eq!(snapshot.thread.reasoning_effort, None);
    assert_eq!(snapshot.turns.len(), 2);
    assert_eq!(snapshot.turns[0].permission_mode, PermissionMode::ReadOnly);
    assert!(snapshot.turns[0].attachments.is_empty());
    assert!(snapshot.turns[0].references.is_empty());
    assert_eq!(snapshot.turns[1].status, TurnStatus::Interrupted);
    assert_eq!(
        snapshot.turns[1].error.as_deref(),
        Some(INTERRUPTED_UNSTARTED_BY_RESTART_REASON)
    );
    assert_eq!(snapshot.turns[1].queue, None);
}
