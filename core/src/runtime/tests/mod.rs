//! White-box runtime tests that assert internal SQLite write-transaction coalescing counts.

mod streaming;

use std::{path::Path, time::Duration};

use tokio::time::timeout;
use uuid::Uuid;

use crate::{
    AgentRuntime,
    model::{CreateThread, ProviderSettings, ThreadChange},
};

/// Creates a test thread bound to `workspace` and `provider`.
pub(super) async fn new_thread(runtime: &AgentRuntime, workspace: &Path, provider: &str) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.to_path_buf(),
            provider: ProviderSettings {
                provider: provider.into(),
                executable_path: None,
                server_url: None,
            },
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id
}

/// Waits until `subscription` yields a contiguous event matching `wanted` within `limit`.
pub(super) async fn next_change(
    subscription: &mut crate::ThreadSubscription,
    limit: Duration,
    wanted: impl Fn(&ThreadChange) -> bool,
) -> ThreadChange {
    timeout(limit, async {
        loop {
            let event = subscription.events.recv().await.unwrap();
            assert_eq!(event.seq, subscription.snapshot.seq + 1);
            subscription.snapshot.seq = event.seq;
            if wanted(&event.change) {
                return event.change;
            }
        }
    })
    .await
    .expect("Timed out waiting for runtime event")
}
