//! Implements thread organization operations on `AgentRuntime`: manual rename with title lock,
//! pin/unpin toggling, delete impact preview, and safe hard deletion with active-turn teardown.

use std::time::Duration;

use doot_provider_api::ProviderCommand;
use uuid::Uuid;

use crate::{
    AgentRuntime, RuntimeError,
    model::{DeleteThreadResult, Thread, ThreadChange, ThreadDeletePreview},
    store_threads::normalize_and_validate_title,
    workspace::now_epoch_millis,
};

/// Bounded wait for a deleted thread's active provider session to terminate before deleting SQLite rows.
const THREAD_DELETE_SHUTDOWN_DEADLINE: Duration = Duration::from_secs(5);

impl AgentRuntime {
    /// Renames a thread with a validated non-empty title (<= 120 chars), locks it, and broadcasts metadata update.
    pub async fn rename_thread(
        &self,
        thread_id: Uuid,
        raw_title: String,
    ) -> Result<Thread, RuntimeError> {
        let normalized = normalize_and_validate_title(&raw_title)?;
        let mut state = self.inner.state.lock().await;
        if state.shutting_down {
            return Err(RuntimeError::ShuttingDown);
        }
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        let existing = state.store.thread(thread_id)?;
        let next_seq = state.current_seq(thread_id)? + 1;
        let updated = state.store.rename_thread(thread_id, &normalized, next_seq)?;
        state.publish_metadata_update(
            thread_id,
            next_seq,
            ThreadChange::ThreadMetadataUpdated {
                title: updated.title.clone(),
                title_locked: updated.title_locked,
                pinned_at: updated.pinned_at,
                archived_at: existing.archived_at,
            },
        );
        Ok(updated)
    }

    /// Pins or unpins a non-archived thread and broadcasts the updated metadata frame to live subscribers.
    pub async fn set_thread_pinned(
        &self,
        thread_id: Uuid,
        pinned: bool,
    ) -> Result<Thread, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.shutting_down {
            return Err(RuntimeError::ShuttingDown);
        }
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        let pinned_at = pinned.then(now_epoch_millis);
        let next_seq = state.current_seq(thread_id)? + 1;
        let updated = state
            .store
            .set_thread_pinned(thread_id, pinned_at, next_seq)?;
        state.publish_metadata_update(
            thread_id,
            next_seq,
            ThreadChange::ThreadMetadataUpdated {
                title: updated.title.clone(),
                title_locked: updated.title_locked,
                pinned_at: updated.pinned_at,
                archived_at: updated.archived_at,
            },
        );
        Ok(updated)
    }

    /// Summarizes local turn count, live execution state, and native session binding before thread deletion.
    pub async fn preview_thread_delete(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadDeletePreview, RuntimeError> {
        let state = self.inner.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        let thread = state.store.thread(thread_id)?;
        let local_turn_count = state.store.count_turns(thread_id)?;
        let (has_active_turn, pending_interaction_count) = state
            .connections
            .get(&thread_id)
            .map(|conn| (conn.turn.is_some(), conn.requests.len()))
            .unwrap_or((false, 0));

        Ok(ThreadDeletePreview {
            thread_id,
            thread_title: thread.title,
            provider: thread.provider.provider,
            local_turn_count,
            has_active_turn,
            pending_interaction_count,
            has_native_session: thread
                .native_session
                .as_deref()
                .is_some_and(|session| !session.trim().is_empty()),
            is_archived: thread.archived_at.is_some(),
        })
    }

    /// Safely stops any active turn/pending interaction and reclaims its provider subprocess,
    /// then hard-deletes local SQLite records and runs bounded incremental vacuum.
    pub async fn delete_thread(
        &self,
        thread_id: Uuid,
    ) -> Result<DeleteThreadResult, RuntimeError> {
        let (stopped_active_turn, closed_pending_interactions, active_connection) = {
            let mut state = self.inner.state.lock().await;
            if state.shutting_down {
                return Err(RuntimeError::ShuttingDown);
            }
            if state.deleting_threads.contains(&thread_id) {
                return Err(RuntimeError::ThreadNotFound);
            }
            let _ = state.store.thread(thread_id)?;
            state.deleting_threads.insert(thread_id);

            // Detach the connection immediately so late provider events cannot write to SQLite during teardown.
            let detached = state.connections.remove(&thread_id);
            state.live_turns.remove(&thread_id);

            if let Some(connection) = detached {
                let stopped = connection.turn.is_some();
                let closed_count = connection.requests.len();
                for request in &connection.requests {
                    let _ = state.broadcast_change(
                        thread_id,
                        ThreadChange::InteractionClosed {
                            request_id: request.id,
                        },
                    );
                }
                (
                    stopped,
                    closed_count,
                    Some((connection.turn, connection.commands, connection.closed)),
                )
            } else {
                (false, 0, None)
            }
        };

        // Shut down the provider session outside the runtime mutex so its subprocess tree exits cleanly.
        if let Some((active_turn, commands, mut closed)) = active_connection {
            if let Some(turn) = active_turn {
                let _ = commands.try_send(ProviderCommand::Interrupt { turn_id: turn.id });
            }
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                commands.send(ProviderCommand::Shutdown),
            )
            .await;
            let _ = tokio::time::timeout(THREAD_DELETE_SHUTDOWN_DEADLINE, closed.changed()).await;
        }

        let mut state = self.inner.state.lock().await;
        state.deleting_threads.remove(&thread_id);
        state.thread_seqs.remove(&thread_id);
        state.subscriptions.remove(&thread_id);
        let reclaimed_pages = state.store.delete_thread(thread_id)?;

        Ok(DeleteThreadResult {
            thread_id,
            stopped_active_turn,
            closed_pending_interactions,
            reclaimed_pages,
        })
    }
}
