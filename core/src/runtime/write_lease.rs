//! Per-physical-workspace-directory FIFO write lease scheduler with transient external write leases.
//! Guarantees that at most one mutating Agent turn (`ask`, `auto_edit`, `full_access`) executes per
//! canonical workspace `identity_key` at a time, and coordinates mutual exclusion with transient
//! local Git writes across overlapping `repo_root` / subdirectory workspace paths.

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

/// Returns whether two canonical local workspace/repository identity keys refer to the same directory
/// or an ancestor/descendant pair without false positives on sibling prefix names (e.g. `/repo` vs `/repo-2`).
pub(super) fn identity_keys_overlap(left: &str, right: &str) -> bool {
    if left == right {
        return true;
    }
    if left.starts_with("remote:") || right.starts_with("remote:") {
        return false;
    }
    let a = left.replace('\\', "/");
    let b = right.replace('\\', "/");
    let a_trimmed = trim_slash_except_root(&a);
    let b_trimmed = trim_slash_except_root(&b);
    a_trimmed == b_trimmed
        || is_path_ancestor(a_trimmed, b_trimmed)
        || is_path_ancestor(b_trimmed, a_trimmed)
}

/// Trims trailing forward slashes while preserving POSIX `/` and Windows drive roots (`c:/`).
fn trim_slash_except_root(path: &str) -> &str {
    if path == "/" || (path.len() == 3 && path.as_bytes()[1] == b':' && path.ends_with('/')) {
        return path;
    }
    let stripped = path.trim_end_matches('/');
    if stripped.is_empty() { path } else { stripped }
}

/// Returns whether `parent` is a strict directory ancestor of `child` at a `/` path boundary.
fn is_path_ancestor(parent: &str, child: &str) -> bool {
    if parent == "/" {
        return child.starts_with('/') && child.len() > 1;
    }
    if parent.len() == 3 && parent.as_bytes()[1] == b':' && parent.ends_with('/') {
        return child.starts_with(parent) && child.len() > parent.len();
    }
    child.starts_with(parent) && child.as_bytes().get(parent.len()) == Some(&b'/')
}

/// In-memory registry coordinating exclusive write leases, transient external (Git) leases,
/// and FIFO wait queues keyed by physical directory.
#[derive(Default)]
pub(super) struct WriteLeaseRegistry {
    slots: HashMap<String, WorkspaceLeaseSlot>,
    held_by_thread: HashMap<Uuid, (String, Uuid)>,
    queued_by_thread: HashMap<Uuid, String>,
    external_leases: HashMap<Uuid, String>,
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

    /// Returns whether any active Agent turn holds a write lease overlapping `scope_key`.
    pub(super) fn has_overlapping_agent_holder(&self, scope_key: &str) -> bool {
        self.slots
            .iter()
            .any(|(key, slot)| slot.holder.is_some() && identity_keys_overlap(scope_key, key))
    }

    /// Returns the identifier of any active transient external lease overlapping `scope_key`.
    fn overlapping_external_lease_id(&self, scope_key: &str) -> Option<Uuid> {
        self.external_leases
            .iter()
            .find_map(|(id, ext_scope)| identity_keys_overlap(scope_key, ext_scope).then_some(*id))
    }

    /// Attempts to acquire a transient external (local Git) write lease for `scope_key`.
    /// Rejects immediately if any overlapping Agent write turn or external lease is active.
    pub(super) fn try_acquire_external_lease(&mut self, scope_key: String) -> Option<Uuid> {
        if self.has_overlapping_agent_holder(&scope_key)
            || self.overlapping_external_lease_id(&scope_key).is_some()
        {
            return None;
        }
        let lease_id = Uuid::new_v4();
        self.external_leases.insert(lease_id, scope_key);
        Some(lease_id)
    }

    /// Releases a transient external write lease and promotes FIFO heads of any now-unblocked waiting slots.
    pub(super) fn release_external_lease(&mut self, lease_id: Uuid) -> Vec<LeaseReleaseOutcome> {
        let Some(released_scope) = self.external_leases.remove(&lease_id) else {
            return Vec::new();
        };

        let mut candidate_keys: Vec<String> = self
            .slots
            .iter()
            .filter(|(key, slot)| {
                slot.holder.is_none()
                    && !slot.queue.is_empty()
                    && identity_keys_overlap(&released_scope, key)
            })
            .map(|(key, _)| key.clone())
            .collect();
        candidate_keys.sort();

        let mut outcomes = Vec::new();
        for key in candidate_keys {
            if self.overlapping_external_lease_id(&key).is_some() {
                continue;
            }
            let Some(slot) = self.slots.get_mut(&key) else {
                continue;
            };
            if slot.holder.is_some() {
                continue;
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
            let holder_id = slot.holder.as_ref().map(|holder| holder.thread_id);
            let queue_updates = collect_queue_updates(slot, holder_id);
            if slot.holder.is_none() && slot.queue.is_empty() {
                self.slots.remove(&key);
            }
            if promoted.is_some() || !queue_updates.is_empty() {
                outcomes.push(LeaseReleaseOutcome {
                    promoted,
                    queue_updates,
                });
            }
        }
        outcomes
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

    /// Attempts to acquire the exclusive write lease for `identity_key`, or enqueues in FIFO order
    /// when held by an active Agent turn or an overlapping transient Git write lease.
    pub(super) fn acquire_or_enqueue(
        &mut self,
        identity_key: String,
        thread_id: Uuid,
        turn_id: Uuid,
        input: TurnInput,
    ) -> LeaseAcquisition {
        let external_holder = self.overlapping_external_lease_id(&identity_key);
        let slot = self.slots.entry(identity_key.clone()).or_default();
        if let Some(holder_thread_id) = slot
            .holder
            .as_ref()
            .map(|holder| holder.thread_id)
            .or(external_holder)
        {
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
        let external_holder = self.overlapping_external_lease_id(&key);
        let slot = self.slots.get_mut(&key)?;
        let pos = slot.queue.iter().position(|entry| {
            entry.thread_id == thread_id
                && expected_turn_id.is_none_or(|wanted| entry.turn_id == wanted)
        })?;
        let removed = slot.queue.remove(pos)?;
        self.queued_by_thread.remove(&thread_id);
        let holder_id = slot
            .holder
            .as_ref()
            .map(|holder| holder.thread_id)
            .or(external_holder);
        let updates = collect_queue_updates(slot, holder_id);
        if slot.holder.is_none() && slot.queue.is_empty() {
            self.slots.remove(&key);
        }
        Some((removed, updates))
    }

    /// Releases the write lease held by `thread_id` (optionally matching `turn_id`) and promotes the FIFO head if unblocked.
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
        let external_holder = self.overlapping_external_lease_id(&key);
        let slot = self.slots.get_mut(&key)?;
        if slot
            .holder
            .as_ref()
            .is_some_and(|holder| holder.thread_id == thread_id && holder.turn_id == held_turn_id)
        {
            slot.holder = None;
        }
        let promoted = if external_holder.is_none() {
            slot.queue.pop_front()
        } else {
            None
        };
        if let Some(next) = &promoted {
            self.queued_by_thread.remove(&next.thread_id);
            slot.holder = Some(LeaseHolder {
                thread_id: next.thread_id,
                turn_id: next.turn_id,
            });
            self.held_by_thread
                .insert(next.thread_id, (key.clone(), next.turn_id));
        }
        let holder_id = slot
            .holder
            .as_ref()
            .map(|holder| holder.thread_id)
            .or(external_holder);
        let queue_updates = collect_queue_updates(slot, holder_id);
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
fn collect_queue_updates(
    slot: &WorkspaceLeaseSlot,
    holder_thread_id: Option<Uuid>,
) -> Vec<QueuePositionUpdate> {
    let Some(holder_thread_id) = holder_thread_id else {
        return Vec::new();
    };
    slot.queue
        .iter()
        .enumerate()
        .map(|(index, entry)| QueuePositionUpdate {
            thread_id: entry.thread_id,
            turn_id: entry.turn_id,
            position: index + 1,
            holder_thread_id,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use doot_provider_api::PermissionMode;

    use super::*;

    /// Builds a minimal mutating `TurnInput` for write-lease unit tests.
    fn dummy_input() -> TurnInput {
        TurnInput {
            prompt: "edit".into(),
            attachments: Vec::new(),
            references: Vec::new(),
            permission_mode: PermissionMode::AutoEdit,
            model_id: None,
            reasoning_effort: None,
        }
    }

    /// Verifies canonical path overlap checks handle exact matches, parent/child paths, and sibling prefix traps.
    #[test]
    fn identity_key_overlap_respects_path_boundaries() {
        assert!(identity_keys_overlap("/tmp/repo", "/tmp/repo"));
        assert!(identity_keys_overlap("/tmp/repo", "/tmp/repo/packages/app"));
        assert!(identity_keys_overlap("/tmp/repo/packages/app", "/tmp/repo"));
        assert!(!identity_keys_overlap("/tmp/repo", "/tmp/repo-2"));
        assert!(!identity_keys_overlap(
            "/tmp/repo/packages/app",
            "/tmp/repo/packages/lib"
        ));
        assert!(identity_keys_overlap(
            r"d:\work\repo",
            r"d:\work\repo\packages\app"
        ));
        assert!(!identity_keys_overlap(r"d:\work\repo", r"d:\work\repo2"));
        assert!(!identity_keys_overlap(
            "remote:https://a:/repo",
            "remote:https://a:/repo/sub"
        ));
        assert!(identity_keys_overlap(
            "remote:https://a:/repo",
            "remote:https://a:/repo"
        ));
    }

    /// Verifies transient external leases reject overlapping active Agent holders and queue/promote concurrent turns.
    #[test]
    fn transient_external_lease_enforces_bidirectional_mutual_exclusion() {
        let mut registry = WriteLeaseRegistry::default();
        let t1 = Uuid::new_v4();
        let turn1 = Uuid::new_v4();
        let t2 = Uuid::new_v4();
        let turn2 = Uuid::new_v4();

        // Active Agent lease in a subdirectory blocks acquiring an external lease at `repo_root`.
        assert_eq!(
            registry.acquire_or_enqueue(
                "/tmp/repo/packages/app".into(),
                t1,
                turn1,
                dummy_input()
            ),
            LeaseAcquisition::Acquired
        );
        assert!(registry.has_overlapping_agent_holder("/tmp/repo"));
        assert!(registry.try_acquire_external_lease("/tmp/repo".into()).is_none());

        // Releasing Agent turn allows acquiring the transient external lease at `repo_root`.
        registry.release_holder(t1, Some(turn1));
        let ext_id = registry
            .try_acquire_external_lease("/tmp/repo".into())
            .expect("external lease should acquire when idle");

        // While the external lease is held, Agent turns in `packages/app` queue behind it in FIFO order.
        assert!(matches!(
            registry.acquire_or_enqueue(
                "/tmp/repo/packages/app".into(),
                t1,
                turn1,
                dummy_input()
            ),
            LeaseAcquisition::Queued { position: 1, .. }
        ));
        assert!(matches!(
            registry.acquire_or_enqueue(
                "/tmp/repo/packages/app".into(),
                t2,
                turn2,
                dummy_input()
            ),
            LeaseAcquisition::Queued { position: 2, .. }
        ));

        // Releasing the external lease promotes `t1` immediately and updates `t2` to position 1.
        let outcomes = registry.release_external_lease(ext_id);
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].promoted.as_ref().map(|p| p.thread_id), Some(t1));
        assert_eq!(outcomes[0].queue_updates.len(), 1);
        assert_eq!(outcomes[0].queue_updates[0].thread_id, t2);
        assert_eq!(outcomes[0].queue_updates[0].position, 1);
        assert_eq!(outcomes[0].queue_updates[0].holder_thread_id, t1);
        assert!(registry.holds_lease(t1));
        assert!(registry.has_queued_turn(t2));
    }
}
