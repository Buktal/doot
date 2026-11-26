//! Bounded cursor-based thread history pagination and target-turn anchor window queries.
//! Enforces dual per-page bounds (<= 200 turns and <= 2 MiB serialized JSON bytes) while always
//! admitting at least one full turn so oversized turns never deadlock pagination.

use std::collections::HashMap;

use rusqlite::{OptionalExtension, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        HistoryPageDirection, InteractionRequest, ThreadHistoryPage, ThreadSnapshot, Turn,
        TurnItem, TurnStatus,
    },
    store::{Store, read_turn},
    turn_items::{
        legacy_text_item_id, project_item_for_snapshot, synthesize_legacy_failure_detail,
    },
};

/// Maximum number of turns returned in one snapshot or history page.
pub const HISTORY_PAGE_MAX_TURNS: usize = 200;

/// Maximum serialized JSON byte budget for one snapshot or history page (2 MiB).
pub const HISTORY_PAGE_MAX_BYTES: usize = 2 * 1024 * 1024;

/// Maximum accepted byte length for an opaque pagination cursor string.
const MAX_HISTORY_CURSOR_LEN: usize = 128;

/// Prefix identifying version-1 opaque history cursors (`v1:<rowid>:<turn_uuid>`).
const HISTORY_CURSOR_PREFIX: &str = "v1:";

/// Configurable dual upper bounds for history page selection.
/// Production callers use `Default` (200 turns / 2 MiB); tests may supply smaller bounds for fast boundary checks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct HistoryPagePolicy {
    pub max_turns: usize,
    pub max_encoded_bytes: usize,
}

impl Default for HistoryPagePolicy {
    /// Returns the production pagination limits (200 turns and 2 MiB encoded JSON budget).
    fn default() -> Self {
        Self {
            max_turns: HISTORY_PAGE_MAX_TURNS,
            max_encoded_bytes: HISTORY_PAGE_MAX_BYTES,
        }
    }
}

/// Decoded components of an opaque version-1 history cursor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct HistoryCursor {
    pub rowid: i64,
    pub turn_id: Uuid,
}

/// Encodes a turn's SQLite rowid and UUID into a stable opaque cursor string.
pub(crate) fn encode_history_cursor(rowid: i64, turn_id: Uuid) -> String {
    format!("{HISTORY_CURSOR_PREFIX}{rowid}:{turn_id}")
}

/// Validates and decodes an opaque version-1 history cursor string.
pub(crate) fn decode_history_cursor(raw: &str) -> Result<HistoryCursor, RuntimeError> {
    if raw.is_empty() || raw.len() > MAX_HISTORY_CURSOR_LEN {
        return Err(RuntimeError::InvalidHistoryCursor);
    }
    let rest = raw
        .strip_prefix(HISTORY_CURSOR_PREFIX)
        .ok_or(RuntimeError::InvalidHistoryCursor)?;
    let (rowid_raw, turn_id_raw) = rest
        .split_once(':')
        .ok_or(RuntimeError::InvalidHistoryCursor)?;
    let rowid: i64 = rowid_raw
        .parse()
        .map_err(|_| RuntimeError::InvalidHistoryCursor)?;
    if rowid <= 0 {
        return Err(RuntimeError::InvalidHistoryCursor);
    }
    let turn_id = Uuid::parse_str(turn_id_raw).map_err(|_| RuntimeError::InvalidHistoryCursor)?;
    Ok(HistoryCursor { rowid, turn_id })
}

/// Returns the serialized UTF-8 JSON byte footprint of one turn for page budget enforcement.
pub(crate) fn encoded_turn_bytes(turn: &Turn) -> usize {
    serde_json::to_vec(turn)
        .map(|bytes| bytes.len())
        .unwrap_or(0)
}

impl Store {
    /// Builds a bounded latest-page snapshot of a thread, overlaying an optional live active turn
    /// before enforcing the dual 200-turn / 2 MiB page limits.
    pub(crate) fn snapshot_page(
        &self,
        thread_id: Uuid,
        requests: Vec<InteractionRequest>,
        live_turn: Option<&Turn>,
        policy: HistoryPagePolicy,
    ) -> Result<ThreadSnapshot, RuntimeError> {
        let thread = self.thread(thread_id)?;
        let seq = self.thread_seq(thread_id)?;
        let plan = self.thread_plan(thread_id)?;
        let total_turn_count = self.count_turns(thread_id)?;

        let max_turns = policy.max_turns.max(1);
        let limit = (max_turns + 1) as i64;
        let raw_desc = self.load_raw_turns_desc(thread_id, None, limit)?;
        let candidates_desc = self.hydrate_turns_with_rowid(thread_id, raw_desc, live_turn)?;

        let (selected, has_more_history) = select_bounded_turns_desc(candidates_desc, policy);
        let older_cursor = has_more_history
            .then(|| {
                selected
                    .first()
                    .map(|(rowid, turn)| encode_history_cursor(*rowid, turn.id))
            })
            .flatten();

        let mut turns: Vec<Turn> = selected.into_iter().map(|(_, turn)| turn).collect();
        // If a live turn exists in memory before its SQLite row was queried, append it to keep live state visible.
        if let Some(live) = live_turn
            && !turns.iter().any(|turn| turn.id == live.id)
        {
            turns.push(live.clone());
        }

        Ok(ThreadSnapshot {
            thread,
            seq,
            turns,
            requests,
            plan,
            older_cursor,
            has_more_history,
            total_turn_count,
        })
    }

    /// Loads one bounded page strictly older or newer than `cursor` for a thread.
    pub(crate) fn history_page(
        &self,
        thread_id: Uuid,
        cursor: &str,
        direction: HistoryPageDirection,
        seq: i64,
        live_turn: Option<&Turn>,
        policy: HistoryPagePolicy,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        let _ = self.thread(thread_id)?;
        let decoded = decode_history_cursor(cursor)?;
        let boundary_rowid = self.resolve_cursor_rowid(thread_id, decoded)?;
        let total_turn_count = self.count_turns(thread_id)?;

        let max_turns = policy.max_turns.max(1);
        let limit = (max_turns + 1) as i64;

        match direction {
            HistoryPageDirection::Older => {
                let raw_desc = self.load_raw_turns_desc(thread_id, Some(boundary_rowid), limit)?;
                let candidates_desc =
                    self.hydrate_turns_with_rowid(thread_id, raw_desc, live_turn)?;
                let (selected, has_more_history) =
                    select_bounded_turns_desc(candidates_desc, policy);
                let older_cursor = has_more_history
                    .then(|| {
                        selected
                            .first()
                            .map(|(rowid, turn)| encode_history_cursor(*rowid, turn.id))
                    })
                    .flatten();
                let (newer_cursor, has_newer_history) = match selected.last() {
                    Some((last_rowid, last_turn)) => {
                        let has_newer = self.exists_turn_after(thread_id, *last_rowid)?;
                        let next_cursor =
                            has_newer.then(|| encode_history_cursor(*last_rowid, last_turn.id));
                        (next_cursor, has_newer)
                    }
                    None => (None, false),
                };
                Ok(ThreadHistoryPage {
                    thread_id,
                    seq,
                    turns: selected.into_iter().map(|(_, turn)| turn).collect(),
                    older_cursor,
                    has_more_history,
                    newer_cursor,
                    has_newer_history,
                    total_turn_count,
                    anchor_turn_id: None,
                })
            }
            HistoryPageDirection::Newer => {
                let raw_asc = self.load_raw_turns_asc(thread_id, boundary_rowid, limit)?;
                let candidates_asc =
                    self.hydrate_turns_with_rowid(thread_id, raw_asc, live_turn)?;
                let (selected, has_newer_history) =
                    select_bounded_turns_asc(candidates_asc, policy);
                let newer_cursor = has_newer_history
                    .then(|| {
                        selected
                            .last()
                            .map(|(rowid, turn)| encode_history_cursor(*rowid, turn.id))
                    })
                    .flatten();
                let (older_cursor, has_more_history) = match selected.first() {
                    Some((first_rowid, first_turn)) => {
                        let has_older = self.exists_turn_before(thread_id, *first_rowid)?;
                        let prev_cursor =
                            has_older.then(|| encode_history_cursor(*first_rowid, first_turn.id));
                        (prev_cursor, has_older)
                    }
                    None => (None, false),
                };
                Ok(ThreadHistoryPage {
                    thread_id,
                    seq,
                    turns: selected.into_iter().map(|(_, turn)| turn).collect(),
                    older_cursor,
                    has_more_history,
                    newer_cursor,
                    has_newer_history,
                    total_turn_count,
                    anchor_turn_id: None,
                })
            }
        }
    }

    /// Loads a contiguous bounded history window centered on `target_turn_id` for cross-page search jumps.
    pub(crate) fn history_around_turn(
        &self,
        thread_id: Uuid,
        target_turn_id: Uuid,
        seq: i64,
        live_turn: Option<&Turn>,
        policy: HistoryPagePolicy,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        let _ = self.thread(thread_id)?;
        let target_row: Option<(i64, Turn)> = self
            .connection
            .query_row(
                "SELECT rowid, id, prompt, response, status, error, started_at, completed_at, failure_json
                 FROM turns WHERE thread_id = ? AND id = ?",
                params![thread_id, target_turn_id],
                |row| Ok((row.get(0)?, read_turn(row)?)),
            )
            .optional()?;
        let Some((target_rowid, target_raw)) = target_row else {
            return Err(RuntimeError::TurnNotFound);
        };

        let total_turn_count = self.count_turns(thread_id)?;
        let max_turns = policy.max_turns.max(1);
        let side_limit = max_turns as i64;
        let before_raw = self.load_raw_turns_desc(thread_id, Some(target_rowid), side_limit)?;
        let after_raw = self.load_raw_turns_asc(thread_id, target_rowid, side_limit)?;

        let before_len = before_raw.len();
        let mut combined = Vec::with_capacity(1 + before_len + after_raw.len());
        combined.push((target_rowid, target_raw));
        combined.extend(before_raw);
        combined.extend(after_raw);

        let mut hydrated = self.hydrate_turns_with_rowid(thread_id, combined, live_turn)?;
        let target = hydrated.remove(0);
        let after_hydrated = hydrated.split_off(before_len);
        let before_hydrated = hydrated;

        let (window, has_more_history, has_newer_history) =
            build_anchor_window(target, before_hydrated, after_hydrated, policy);

        let older_cursor = has_more_history
            .then(|| {
                window
                    .first()
                    .map(|(rowid, turn)| encode_history_cursor(*rowid, turn.id))
            })
            .flatten();
        let newer_cursor = has_newer_history
            .then(|| {
                window
                    .last()
                    .map(|(rowid, turn)| encode_history_cursor(*rowid, turn.id))
            })
            .flatten();

        Ok(ThreadHistoryPage {
            thread_id,
            seq,
            turns: window.into_iter().map(|(_, turn)| turn).collect(),
            older_cursor,
            has_more_history,
            newer_cursor,
            has_newer_history,
            total_turn_count,
            anchor_turn_id: Some(target_turn_id),
        })
    }

    /// Resolves a cursor's turn UUID to its current SQLite rowid, falling back to the embedded rowid if absent.
    fn resolve_cursor_rowid(
        &self,
        thread_id: Uuid,
        cursor: HistoryCursor,
    ) -> Result<i64, RuntimeError> {
        let live_rowid: Option<i64> = self
            .connection
            .query_row(
                "SELECT rowid FROM turns WHERE thread_id = ? AND id = ?",
                params![thread_id, cursor.turn_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(live_rowid.unwrap_or(cursor.rowid))
    }

    /// Loads up to `limit` turns ordered by `rowid DESC`, optionally strictly older than `before_rowid`.
    fn load_raw_turns_desc(
        &self,
        thread_id: Uuid,
        before_rowid: Option<i64>,
        limit: i64,
    ) -> Result<Vec<(i64, Turn)>, RuntimeError> {
        match before_rowid {
            Some(boundary) => {
                let mut stmt = self.connection.prepare(
                    "SELECT rowid, id, prompt, response, status, error, started_at, completed_at, failure_json
                     FROM turns
                     WHERE thread_id = ? AND rowid < ?
                     ORDER BY rowid DESC
                     LIMIT ?",
                )?;
                let rows = stmt
                    .query_map(params![thread_id, boundary, limit], |row| {
                        Ok((row.get(0)?, read_turn(row)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            }
            None => {
                let mut stmt = self.connection.prepare(
                    "SELECT rowid, id, prompt, response, status, error, started_at, completed_at, failure_json
                     FROM turns
                     WHERE thread_id = ?
                     ORDER BY rowid DESC
                     LIMIT ?",
                )?;
                let rows = stmt
                    .query_map(params![thread_id, limit], |row| {
                        Ok((row.get(0)?, read_turn(row)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            }
        }
    }

    /// Loads up to `limit` turns strictly newer than `after_rowid` ordered by `rowid ASC`.
    fn load_raw_turns_asc(
        &self,
        thread_id: Uuid,
        after_rowid: i64,
        limit: i64,
    ) -> Result<Vec<(i64, Turn)>, RuntimeError> {
        let mut stmt = self.connection.prepare(
            "SELECT rowid, id, prompt, response, status, error, started_at, completed_at, failure_json
             FROM turns
             WHERE thread_id = ? AND rowid > ?
             ORDER BY rowid ASC
             LIMIT ?",
        )?;
        let rows = stmt
            .query_map(params![thread_id, after_rowid, limit], |row| {
                Ok((row.get(0)?, read_turn(row)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Returns whether any turn exists in `thread_id` strictly older than `rowid`.
    fn exists_turn_before(&self, thread_id: Uuid, rowid: i64) -> Result<bool, RuntimeError> {
        let found: Option<i64> = self
            .connection
            .query_row(
                "SELECT 1 FROM turns WHERE thread_id = ? AND rowid < ? LIMIT 1",
                params![thread_id, rowid],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    /// Returns whether any turn exists in `thread_id` strictly newer than `rowid`.
    fn exists_turn_after(&self, thread_id: Uuid, rowid: i64) -> Result<bool, RuntimeError> {
        let found: Option<i64> = self
            .connection
            .query_row(
                "SELECT 1 FROM turns WHERE thread_id = ? AND rowid > ? LIMIT 1",
                params![thread_id, rowid],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    /// Hydrates only the candidate turn slice's projected `turn_items` and overlays `live_turn` when matched.
    fn hydrate_turns_with_rowid(
        &self,
        thread_id: Uuid,
        raw_turns: Vec<(i64, Turn)>,
        live_turn: Option<&Turn>,
    ) -> Result<Vec<(i64, Turn)>, RuntimeError> {
        if raw_turns.is_empty() {
            return Ok(Vec::new());
        }

        let turn_ids: Vec<Uuid> = raw_turns.iter().map(|(_, turn)| turn.id).collect();
        let mut items_by_turn = self.load_projected_items_for_turns(thread_id, &turn_ids)?;

        Ok(raw_turns
            .into_iter()
            .map(|(rowid, mut turn)| {
                if let Some(live) = live_turn
                    && live.id == turn.id
                {
                    return (rowid, live.clone());
                }
                let mut items = items_by_turn.remove(&turn.id).unwrap_or_default();
                if items.is_empty() && !turn.response.is_empty() {
                    items.push(TurnItem::AssistantText {
                        id: legacy_text_item_id(turn.id),
                        text: turn.response.clone(),
                        created_at: turn.started_at,
                    });
                }
                if turn.status == TurnStatus::Failed
                    && turn.failure.is_none()
                    && let Some(error_text) = turn.error.as_deref()
                {
                    turn.failure = Some(synthesize_legacy_failure_detail(turn.id, error_text));
                }
                turn.items = items;
                (rowid, turn)
            })
            .collect())
    }

    /// Loads and snapshot-projects `turn_items` exclusively for the requested turn identifiers.
    fn load_projected_items_for_turns(
        &self,
        thread_id: Uuid,
        turn_ids: &[Uuid],
    ) -> Result<HashMap<Uuid, Vec<TurnItem>>, RuntimeError> {
        let mut items_by_turn: HashMap<Uuid, Vec<TurnItem>> = HashMap::new();
        if turn_ids.is_empty() {
            return Ok(items_by_turn);
        }

        // Chunk `IN (...)` clauses to stay well below SQLite's parameter limit even for wide anchor windows.
        for chunk in turn_ids.chunks(250) {
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let sql = format!(
                "SELECT turn_id, payload_json FROM turn_items
                 WHERE thread_id = ? AND turn_id IN ({placeholders})
                 ORDER BY turn_id, ordinal ASC"
            );
            let mut stmt = self.connection.prepare(&sql)?;
            let mut param_refs: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
            param_refs.push(&thread_id);
            for turn_id in chunk {
                param_refs.push(turn_id);
            }
            let rows = stmt.query_map(param_refs.as_slice(), |row| {
                let turn_id: Uuid = row.get(0)?;
                let payload_json: String = row.get(1)?;
                let item: TurnItem = serde_json::from_str(&payload_json)
                    .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
                Ok((turn_id, item))
            })?;
            for row in rows {
                let (turn_id, item) = row?;
                items_by_turn
                    .entry(turn_id)
                    .or_default()
                    .push(project_item_for_snapshot(&item, false));
            }
        }
        Ok(items_by_turn)
    }
}

/// Expands a chronological window symmetrically around `target` under dual turn-count and byte budgets.
fn build_anchor_window(
    target: (i64, Turn),
    before_hydrated: Vec<(i64, Turn)>,
    after_hydrated: Vec<(i64, Turn)>,
    policy: HistoryPagePolicy,
) -> (Vec<(i64, Turn)>, bool, bool) {
    let max_turns = policy.max_turns.max(1);
    // Always admit the target turn first so oversized turns remain reachable without deadlocking.
    let mut used_bytes = encoded_turn_bytes(&target.1);
    let mut selected_count = 1usize;
    let mut before_selected: Vec<(i64, Turn)> = Vec::new();
    let mut after_selected: Vec<(i64, Turn)> = Vec::new();

    let mut before_iter = before_hydrated.into_iter().peekable();
    let mut after_iter = after_hydrated.into_iter().peekable();
    let mut can_expand_before = before_iter.peek().is_some();
    let mut can_expand_after = after_iter.peek().is_some();

    while selected_count < max_turns && (can_expand_before || can_expand_after) {
        if can_expand_before {
            can_expand_before = try_expand_anchor_side(
                &mut before_iter,
                &mut before_selected,
                &mut used_bytes,
                &mut selected_count,
                policy.max_encoded_bytes,
            );
        }
        if selected_count >= max_turns {
            break;
        }
        if can_expand_after {
            can_expand_after = try_expand_anchor_side(
                &mut after_iter,
                &mut after_selected,
                &mut used_bytes,
                &mut selected_count,
                policy.max_encoded_bytes,
            );
        }
    }

    // Because side_limit == max_turns and target consumed 1 slot, any remaining item on either iterator means more history exists in that direction.
    let has_more_history = before_iter.peek().is_some();
    let has_newer_history = after_iter.peek().is_some();

    before_selected.reverse();
    let mut window = Vec::with_capacity(selected_count);
    window.extend(before_selected);
    window.push(target);
    window.extend(after_selected);
    (window, has_more_history, has_newer_history)
}

/// Admits the next turn from one anchor-expansion side if it fits inside `max_encoded_bytes`.
fn try_expand_anchor_side(
    iter: &mut std::iter::Peekable<std::vec::IntoIter<(i64, Turn)>>,
    selected: &mut Vec<(i64, Turn)>,
    used_bytes: &mut usize,
    selected_count: &mut usize,
    max_encoded_bytes: usize,
) -> bool {
    let Some((_, candidate)) = iter.peek() else {
        return false;
    };
    let bytes = encoded_turn_bytes(candidate);
    if used_bytes.saturating_add(bytes) > max_encoded_bytes {
        return false;
    }
    *used_bytes = used_bytes.saturating_add(bytes);
    *selected_count += 1;
    if let Some(item) = iter.next() {
        selected.push(item);
    }
    iter.peek().is_some()
}

/// Selects a chronological page from newest-first candidates under turn-count and byte budgets,
/// always admitting at least one full turn when non-empty.
fn select_bounded_turns_desc(
    candidates_desc: Vec<(i64, Turn)>,
    policy: HistoryPagePolicy,
) -> (Vec<(i64, Turn)>, bool) {
    let total_candidates = candidates_desc.len();
    if total_candidates == 0 {
        return (Vec::new(), false);
    }

    let max_turns = policy.max_turns.max(1);
    let mut selected = Vec::with_capacity(total_candidates.min(max_turns));
    let mut used_bytes = 0usize;

    for (rowid, turn) in candidates_desc {
        if !selected.is_empty() && selected.len() >= max_turns {
            break;
        }
        let turn_bytes = encoded_turn_bytes(&turn);
        if !selected.is_empty() && used_bytes.saturating_add(turn_bytes) > policy.max_encoded_bytes
        {
            break;
        }
        used_bytes = used_bytes.saturating_add(turn_bytes);
        selected.push((rowid, turn));
    }

    let has_more = selected.len() < total_candidates;
    selected.reverse();
    (selected, has_more)
}

/// Selects a chronological page from oldest-first candidates under turn-count and byte budgets,
/// always admitting at least one full turn when non-empty.
fn select_bounded_turns_asc(
    candidates_asc: Vec<(i64, Turn)>,
    policy: HistoryPagePolicy,
) -> (Vec<(i64, Turn)>, bool) {
    let total_candidates = candidates_asc.len();
    if total_candidates == 0 {
        return (Vec::new(), false);
    }

    let max_turns = policy.max_turns.max(1);
    let mut selected = Vec::with_capacity(total_candidates.min(max_turns));
    let mut used_bytes = 0usize;

    for (rowid, turn) in candidates_asc {
        if !selected.is_empty() && selected.len() >= max_turns {
            break;
        }
        let turn_bytes = encoded_turn_bytes(&turn);
        if !selected.is_empty() && used_bytes.saturating_add(turn_bytes) > policy.max_encoded_bytes
        {
            break;
        }
        used_bytes = used_bytes.saturating_add(turn_bytes);
        selected.push((rowid, turn));
    }

    let has_newer = selected.len() < total_candidates;
    (selected, has_newer)
}
