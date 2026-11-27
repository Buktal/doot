//! Per-physical-workspace-directory FIFO write lease scheduler.
//! Guarantees that at most one mutating turn (`ask`, `auto_edit`, `full_access`) executes
//! per canonical workspace `identity_key` at a time while `read_only` turns execute freely.

use std::collections::{HashMap, VecDeque};

use doot_provider_api::TurnInput;
use uuid::Uuid;

use crate::{model::Thread, workspace::identity_key_for_stored_path};

/// Identifies the active thread and turn currently holding a workspace's exclusive write lease.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct LeaseHolder {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
}

/// One mutating turn queued in FIFO order awaiting its workspace's write lease.
#[derive(Clone, Debug)]
pub(super) struct QueuedWriteTurn {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub input: TurnInput,
}

/// Updated queue metadata broadcast to waiting turns when a lease holder or queue order changes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct QueuePositionUpdate {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub position: usize,
    pub holder_thread_id: Uuid,
}

/// Outcome returned when a mutating turn requests a workspace's write lease.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum LeaseAcquisition {
    Acquired,
    Queued {
        position: usize,
        holder_thread_id: Uuid,
    },
}

/// Result returned after releasing a workspace's write lease and optionally promoting the next waiter.
pub(super) struct LeaseReleaseOutcome {
    pub promoted: Option<QueuedWriteTurn>,
    pub queue_updates: Vec<QueuePositionUpdate>,
}

/// Tracks the current write-lease holder and FIFO wait queue for one canonical workspace directory.
#[derive(Default)]
struct WorkspaceLeaseSlot {
    holder: Option<LeaseHolder>,
    queue: VecDeque<QueuedWriteTurn>,
}

/// Derives the normalized lease key for a thread's workspace.
/// Local directories share the exact physical `identity_key` used by `workspaces.identity_key`;
/// remote workspaces scope by server URL + trimmed remote path so distinct servers never collide.
pub(super) fn lease_key_for_thread(thread: &Thread) -> String {
    if let Some(url) = thread.provider.server_url.as_deref() {
        return format!("remote:{url}:{}", thread.workspace.to_string_lossy().trim());
    }
    let (_, identity_key, _) = identity_key_for_stored_path(&thread.workspace.to_string_lossy());
    identity_key
}

/// In-memory registry coordinating exclusive write leases and FIFO queues keyed by physical directory.
#[derive(Default)]
pub(super) struct WriteLeaseRegistry {
    slots: HashMap<String, WorkspaceLeaseSlot>,
    held_by_thread: HashMap<Uuid, (String, Uuid)>,
    queued_by_thread: HashMap<Uuid, String>,
}

impl WriteLeaseRegistry {
    /// Returns whether `thread_id` currently has a write turn waiting in a lease queue.
    pub(super) fn has_queued_turn(&self, thread_id: Uuid) -> bool {
        self.queued_by_thread.contains_key(&thread_id)
    }

    /// Returns whether `thread_id` currently holds an active workspace write lease.
    pub(super) fn holds_lease(&self, thread_id: Uuid) -> bool {
        self.held_by_thread.contains_key(&thread_id)
    }

    /// Returns whether any active Agent turn currently holds the write lease for `identity_key`.
    pub(super) fn has_active_holder(&self, identity_key: &str) -> bool {
        self.slots
            .get(identity_key)
            .is_some_and(|slot| slot.holder.is_some())
    }

    /// Lists all currently queued `(thread_id, turn_id)` pairs ordered by thread identifier.
    pub(super) fn all_queued(&self) -> Vec<(Uuid, Uuid)> {
        let mut items = Vec::with_capacity(self.queued_by_thread.len());
        for (thread_id, key) in &self.queued_by_thread {
            if let Some(slot) = self.slots.get(key)
                && let Some(entry) = slot.queue.iter().find(|item| item.thread_id == *thread_id)
            {
                items.push((entry.thread_id, entry.turn_id));
            }
        }
        items.sort_by_key(|(thread_id, _)| *thread_id);
        items
    }

    /// Attempts to acquire the exclusive write lease for `identity_key`, or enqueues in FIFO order if held.
    pub(super) fn acquire_or_enqueue(
        &mut self,
        identity_key: String,
        thread_id: Uuid,
        turn_id: Uuid,
        input: TurnInput,
    ) -> LeaseAcquisition {
        let slot = self.slots.entry(identity_key.clone()).or_default();
        if let Some(holder) = &slot.holder {
            let holder_thread_id = holder.thread_id;
            slot.queue.push_back(QueuedWriteTurn {
                thread_id,
                turn_id,
                input,
            });
            let position = slot.queue.len();
            self.queued_by_thread.insert(thread_id, identity_key);
            LeaseAcquisition::Queued {
                position,
                holder_thread_id,
            }
        } else {
            slot.holder = Some(LeaseHolder { thread_id, turn_id });
            self.held_by_thread.insert(thread_id, (identity_key, turn_id));
            LeaseAcquisition::Acquired
        }
    }

    /// Removes a queued turn for `thread_id` (optionally matching `turn_id`) and returns updated positions for remaining waiters.
    pub(super) fn remove_queued(
        &mut self,
        thread_id: Uuid,
        expected_turn_id: Option<Uuid>,
    ) -> Option<(QueuedWriteTurn, Vec<QueuePositionUpdate>)> {
        let key = self.queued_by_thread.get(&thread_id)?.clone();
        let slot = self.slots.get_mut(&key)?;
        let pos = slot.queue.iter().position(|entry| {
            entry.thread_id == thread_id
                && expected_turn_id.is_none_or(|wanted| entry.turn_id == wanted)
        })?;
        let removed = slot.queue.remove(pos)?;
        self.queued_by_thread.remove(&thread_id);
        let updates = collect_queue_updates(slot);
        if slot.holder.is_none() && slot.queue.is_empty() {
            self.slots.remove(&key);
        }
        Some((removed, updates))
    }

    /// Releases the write lease held by `thread_id` (optionally matching `turn_id`) and promotes the FIFO head if any.
    pub(super) fn release_holder(
        &mut self,
        thread_id: Uuid,
        expected_turn_id: Option<Uuid>,
    ) -> Option<LeaseReleaseOutcome> {
        let (key, held_turn_id) = self.held_by_thread.get(&thread_id)?.clone();
        if expected_turn_id.is_some_and(|wanted| held_turn_id != wanted) {
            return None;
        }
        self.held_by_thread.remove(&thread_id);
        let slot = self.slots.get_mut(&key)?;
        if slot
            .holder
            .as_ref()
            .is_some_and(|holder| holder.thread_id == thread_id && holder.turn_id == held_turn_id)
        {
            slot.holder = None;
        }
        let promoted = slot.queue.pop_front();
        if let Some(next) = &promoted {
            self.queued_by_thread.remove(&next.thread_id);
            slot.holder = Some(LeaseHolder {
                thread_id: next.thread_id,
                turn_id: next.turn_id,
            });
            self.held_by_thread
                .insert(next.thread_id, (key.clone(), next.turn_id));
        }
        let queue_updates = collect_queue_updates(slot);
        if slot.holder.is_none() && slot.queue.is_empty() {
            self.slots.remove(&key);
        }
        Some(LeaseReleaseOutcome {
            promoted,
            queue_updates,
        })
    }

    /// Drains every queued write turn across all workspaces without promoting any during shutdown.
    pub(super) fn drain_all_queued(&mut self) -> Vec<QueuedWriteTurn> {
        self.queued_by_thread.clear();
        let mut drained = Vec::new();
        let mut empty_keys = Vec::new();
        for (key, slot) in &mut self.slots {
            drained.extend(slot.queue.drain(..));
            if slot.holder.is_none() {
                empty_keys.push(key.clone());
            }
        }
        for key in empty_keys {
            self.slots.remove(&key);
        }
        drained
    }
}

/// Builds updated 1-based queue positions for every waiting turn in a workspace slot.
fn collect_queue_updates(slot: &WorkspaceLeaseSlot) -> Vec<QueuePositionUpdate> {
    let Some(holder) = &slot.holder else {
        return Vec::new();
    };
    slot.queue
        .iter()
        .enumerate()
        .map(|(index, entry)| QueuePositionUpdate {
            thread_id: entry.thread_id,
            turn_id: entry.turn_id,
            position: index + 1,
            holder_thread_id: holder.thread_id,
        })
        .collect()
}
