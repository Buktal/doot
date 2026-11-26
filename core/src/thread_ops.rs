//! Implements thread organization operations on `AgentRuntime`: manual rename with title lock,
//! pin/unpin toggling, archive/restore lifecycle with read-only protection, delete impact previews,
//! and safe single or batch hard deletion with active-turn teardown and page reclamation.

use std::{collections::HashSet, time::Duration};

use doot_provider_api::ProviderCommand;
use uuid::Uuid;

use crate::{
    AgentRuntime, RuntimeError,
    model::{
        ArchivedThreadsQuery, BatchDeleteThreadsResult, BatchThreadDeletePreview,
        DeleteThreadResult, Thread, ThreadChange, ThreadDeletePreview,
    },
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
        let updated = state
            .store
            .rename_thread(thread_id, &normalized, next_seq)?;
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

    /// Archives an idle thread (auto-unpinning it and tearing down any idle provider session)
    /// while rejecting threads that still have an active turn or pending interaction request.
    pub async fn archive_thread(&self, thread_id: Uuid) -> Result<Thread, RuntimeError> {
        let (updated, idle_connection) = {
            let mut state = self.inner.state.lock().await;
            if state.shutting_down {
                return Err(RuntimeError::ShuttingDown);
            }
            if state.deleting_threads.contains(&thread_id) {
                return Err(RuntimeError::ThreadNotFound);
            }
            let _ = state.store.thread(thread_id)?;

            let has_live_work = state
                .connections
                .get(&thread_id)
                .is_some_and(|conn| conn.turn.is_some() || !conn.requests.is_empty())
                || state.live_turns.contains_key(&thread_id);
            if has_live_work {
                return Err(RuntimeError::ActiveTurnCannotArchive);
            }

            let next_seq = state.current_seq(thread_id)? + 1;
            let updated = state
                .store
                .archive_thread(thread_id, now_epoch_millis(), next_seq)?;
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

            // Detach any idle provider connection so archived threads do not retain live child processes.
            let idle = state
                .connections
                .remove(&thread_id)
                .map(|conn| (conn.commands, conn.closed));
            (updated, idle)
        };

        if let Some((commands, mut closed)) = idle_connection {
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                commands.send(ProviderCommand::Shutdown),
            )
            .await;
            let _ = tokio::time::timeout(THREAD_DELETE_SHUTDOWN_DEADLINE, closed.changed()).await;
        }

        Ok(updated)
    }

    /// Restores an archived thread back to its workspace's active list and broadcasts updated metadata.
    pub async fn restore_thread(&self, thread_id: Uuid) -> Result<Thread, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.shutting_down {
            return Err(RuntimeError::ShuttingDown);
        }
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        let next_seq = state.current_seq(thread_id)? + 1;
        let updated = state.store.restore_thread(thread_id, next_seq)?;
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

    /// Lists archived threads filtered by workspace, keyword, and sort order.
    pub async fn list_archived_threads(
        &self,
        query: ArchivedThreadsQuery,
    ) -> Result<Vec<Thread>, RuntimeError> {
        self.inner
            .state
            .lock()
            .await
            .store
            .list_archived_threads(&query)
    }

    /// Summarizes aggregated local turns, native bindings, and live activity before batch deletion.
    pub async fn preview_batch_thread_delete(
        &self,
        thread_ids: Vec<Uuid>,
    ) -> Result<BatchThreadDeletePreview, RuntimeError> {
        let state = self.inner.state.lock().await;
        let mut seen = HashSet::new();
        let mut thread_count = 0usize;
        let mut total_local_turn_count = 0u64;
        let mut native_session_count = 0usize;
        let mut active_turn_count = 0usize;
        let mut pending_interaction_count = 0usize;

        for thread_id in thread_ids {
            if !seen.insert(thread_id) || state.deleting_threads.contains(&thread_id) {
                continue;
            }
            let Ok(thread) = state.store.thread(thread_id) else {
                continue;
            };
            thread_count += 1;
            total_local_turn_count =
                total_local_turn_count.saturating_add(state.store.count_turns(thread_id)?);
            if thread
                .native_session
                .as_deref()
                .is_some_and(|session| !session.trim().is_empty())
            {
                native_session_count += 1;
            }
            if let Some(conn) = state.connections.get(&thread_id) {
                if conn.turn.is_some() {
                    active_turn_count += 1;
                }
                pending_interaction_count += conn.requests.len();
            }
        }

        Ok(BatchThreadDeletePreview {
            thread_count,
            total_local_turn_count,
            native_session_count,
            active_turn_count,
            pending_interaction_count,
        })
    }

    /// Permanently deletes a batch of archived threads in one transaction and reclaims SQLite pages.
    /// Non-archived or missing IDs are reported in `skipped_thread_ids` without aborting the batch.
    pub async fn delete_archived_threads(
        &self,
        thread_ids: Vec<Uuid>,
    ) -> Result<BatchDeleteThreadsResult, RuntimeError> {
        let (target_ids, skipped_ids, detached_connections) = {
            let mut state = self.inner.state.lock().await;
            if state.shutting_down {
                return Err(RuntimeError::ShuttingDown);
            }
            let mut seen = HashSet::new();
            let mut targets = Vec::new();
            let mut skipped = Vec::new();
            let mut connections = Vec::new();

            for thread_id in thread_ids {
                if !seen.insert(thread_id) {
                    continue;
                }
                if state.deleting_threads.contains(&thread_id) {
                    skipped.push(thread_id);
                    continue;
                }
                let Ok(thread) = state.store.thread(thread_id) else {
                    skipped.push(thread_id);
                    continue;
                };
                if thread.archived_at.is_none() {
                    skipped.push(thread_id);
                    continue;
                }
                state.deleting_threads.insert(thread_id);
                state.live_turns.remove(&thread_id);
                if let Some(connection) = state.connections.remove(&thread_id) {
                    connections.push((connection.turn, connection.commands, connection.closed));
                }
                targets.push(thread_id);
            }
            (targets, skipped, connections)
        };

        for (active_turn, commands, mut closed) in detached_connections {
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
        for &thread_id in &target_ids {
            state.deleting_threads.remove(&thread_id);
            state.thread_seqs.remove(&thread_id);
            state.subscriptions.remove(&thread_id);
        }
        let reclaimed_pages = state.store.delete_threads_batch(&target_ids)?;
        state.publish_quota_if_changed();

        Ok(BatchDeleteThreadsResult {
            deleted_thread_ids: target_ids,
            skipped_thread_ids: skipped_ids,
            reclaimed_pages,
        })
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
    pub async fn delete_thread(&self, thread_id: Uuid) -> Result<DeleteThreadResult, RuntimeError> {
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
        state.publish_quota_if_changed();

        Ok(DeleteThreadResult {
            thread_id,
            stopped_active_turn,
            closed_pending_interactions,
            reclaimed_pages,
        })
    }
}
