//! Managed two-phase turn attachment store (`attachments/staged/` and `attachments/<thread_id>/`).
//! Enforces count (8), total size (50 MiB), per-scope staging concurrency (2), cancellation cleanup,
//! single transient I/O retry, atomic claim/rollback, lightweight previews, quota byte accounting,
//! and startup/periodic expiration sweeps (1h `.part` / 24h unclaimed staged files).

pub(crate) mod encoding;

use std::{
    collections::HashMap,
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, SystemTime},
};

use doot_provider_api::{
    ProviderCapabilities, TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource,
};
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{AttachmentSweepReport, StageAttachmentInput, StagedAttachment},
    time::now_epoch_millis,
};

use self::encoding::{
    decode_base64, detect_mime_type, encode_base64, is_native_inline_image, is_safe_attachment_id,
    safe_extension, sanitize_file_name,
};

/// Maximum number of attachments permitted in a single turn submission.
pub const MAX_TURN_ATTACHMENTS: usize = 8;

/// Maximum combined attachment byte size permitted in a single turn submission (50 MiB).
pub const MAX_TURN_ATTACHMENTS_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// UTF-8 byte threshold at which pasted plain text automatically converts to a `.txt` attachment (15 KiB).
pub const OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES: usize = 15 * 1024;

/// Maximum concurrent attachment staging operations permitted per composer/thread scope.
pub const MAX_STAGING_CONCURRENCY_PER_SCOPE: usize = 2;

/// Expiration age for abandoned `.part` staging fragments (1 hour).
pub const STAGED_PART_TTL: Duration = Duration::from_secs(60 * 60);

/// Expiration age for unclaimed staged attachments (24 hours).
pub const STAGED_FILE_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// Background sweep cadence for cleaning expired staging fragments and unclaimed attachments.
pub(crate) const PERIODIC_SWEEP_INTERVAL: Duration = Duration::from_secs(15 * 60);

/// Maximum raw image bytes embedded directly as a lightweight `thumbnail_data_url` inside SQLite metadata.
/// Larger images keep `thumbnail_data_url = None` in SQLite and serve previews on demand via IPC.
const MAX_INLINE_THUMBNAIL_BYTES: u64 = 32 * 1024;

/// Maximum image file size served by on-demand `read_preview` IPC (10 MiB).
const MAX_ON_DEMAND_PREVIEW_BYTES: u64 = 10 * 1024 * 1024;

/// Chunk size used during streaming `.part` staging copies so cancellation interrupts I/O promptly.
const COPY_CHUNK_BYTES: usize = 64 * 1024;

/// Subdirectory under `<db_parent>/attachments/` holding pending staged uploads and `.part` fragments.
const STAGED_DIR_NAME: &str = "staged";

/// Suffix for lightweight JSON sidecar metadata accompanying each committed staged file.
const META_SUFFIX: &str = ".meta.json";

/// Sidecar metadata stored alongside each committed file under `attachments/staged/`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StagedSidecar {
    id: String,
    file_name: String,
    mime_type: String,
    size_bytes: u64,
    source: TurnAttachmentSource,
    thumbnail_data_url: Option<String>,
}

/// Manages two-phase attachment staging, cancellation, claiming, rollback, previews, and quota byte scans.
#[derive(Clone)]
pub(crate) struct AttachmentManager {
    root_dir: PathBuf,
    scope_semaphores: Arc<Mutex<HashMap<String, Arc<Semaphore>>>>,
    in_flight: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

/// Tracks claimed files written during Phase 2 so a failed SQLite commit rolls back cleanly.
pub(crate) struct ClaimedBatch {
    pub attachments: Vec<TurnAttachmentMeta>,
    claimed_paths: Vec<PathBuf>,
    consumed_staged_ids: Vec<String>,
}

impl AttachmentManager {
    /// Derives `<db_parent>/attachments/` as the managed attachment root and prepares directory structure.
    pub(crate) fn for_database(database_path: &Path) -> Self {
        let root_dir = database_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .join("attachments");
        Self {
            root_dir,
            scope_semaphores: Arc::new(Mutex::new(HashMap::new())),
            in_flight: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Returns the managed staging directory path (`<root>/staged`).
    fn staged_dir(&self) -> PathBuf {
        self.root_dir.join(STAGED_DIR_NAME)
    }

    /// Returns the claimed attachments directory path for one thread (`<root>/<thread_id>`).
    fn thread_dir(&self, thread_id: Uuid) -> PathBuf {
        self.root_dir.join(thread_id.to_string())
    }

    /// Returns or creates the per-scope semaphore enforcing at most 2 concurrent staging jobs.
    fn scope_semaphore(&self, scope_key: &str) -> Arc<Semaphore> {
        let mut map = self
            .scope_semaphores
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.entry(scope_key.to_string())
            .or_insert_with(|| Arc::new(Semaphore::new(MAX_STAGING_CONCURRENCY_PER_SCOPE)))
            .clone()
    }

    /// Registers an in-flight cancellation flag for `staged_id`, replacing any prior stale handle.
    fn register_in_flight(&self, staged_id: &str) -> Arc<AtomicBool> {
        let cancel = Arc::new(AtomicBool::new(false));
        let mut map = self
            .in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.insert(staged_id.to_string(), cancel.clone());
        cancel
    }

    /// Removes the in-flight cancellation flag once staging finishes or aborts.
    fn clear_in_flight(&self, staged_id: &str) {
        let mut map = self
            .in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.remove(staged_id);
    }

    /// Stages one attachment asynchronously (max concurrency 2 per scope) via `.part` write and atomic rename.
    /// Automatically retries once on transient I/O errors and cleans up `.part` on cancellation or failure.
    pub(crate) async fn stage(
        &self,
        scope_key: String,
        requested_id: Option<String>,
        input: StageAttachmentInput,
    ) -> Result<StagedAttachment, RuntimeError> {
        let staged_id = normalize_staged_id(requested_id)?;
        let semaphore = self.scope_semaphore(&scope_key);
        let cancel_flag = self.register_in_flight(&staged_id);
        let permit = semaphore
            .acquire_owned()
            .await
            .map_err(|_| RuntimeError::AttachmentCancelled)?;

        if cancel_flag.load(Ordering::Acquire) {
            self.clear_in_flight(&staged_id);
            drop(permit);
            return Err(RuntimeError::AttachmentCancelled);
        }

        let staged_dir = self.staged_dir();
        let id_for_task = staged_id.clone();
        let cancel_for_task = cancel_flag.clone();
        let result = tokio::task::spawn_blocking(move || {
            stage_with_single_transient_retry(&staged_dir, &id_for_task, input, &cancel_for_task)
        })
        .await
        .map_err(|_| RuntimeError::AttachmentInvalid("附件暂存任务意外中止".into()))?;

        self.clear_in_flight(&staged_id);
        drop(permit);
        result
    }

    /// Aborts any in-flight staging job for `attachment_id` and deletes its `.part`, staged file, and sidecar.
    pub(crate) fn cancel_staged(&self, attachment_id: &str) -> Result<(), RuntimeError> {
        if !is_safe_attachment_id(attachment_id) {
            return Err(RuntimeError::AttachmentInvalid("无效的附件标识符".into()));
        }
        {
            let map = self
                .in_flight
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(flag) = map.get(attachment_id) {
                flag.store(true, Ordering::Release);
            }
        }
        let staged_dir = self.staged_dir();
        remove_if_exists(&staged_dir.join(format!("{attachment_id}.part")));
        remove_if_exists(&staged_dir.join(attachment_id));
        remove_if_exists(&staged_dir.join(format!("{attachment_id}{META_SUFFIX}")));
        Ok(())
    }

    /// Phase 2: validates staged attachments against count (8), total bytes (50 MiB), and disk integrity,
    /// then claims them into `attachments/<thread_id>/` with provider-specific delivery metadata.
    pub(crate) fn claim_for_turn(
        &self,
        thread_id: Uuid,
        requested: &[TurnAttachmentMeta],
        capabilities: ProviderCapabilities,
    ) -> Result<ClaimedBatch, RuntimeError> {
        if requested.is_empty() {
            return Ok(ClaimedBatch {
                attachments: Vec::new(),
                claimed_paths: Vec::new(),
                consumed_staged_ids: Vec::new(),
            });
        }
        if requested.len() > MAX_TURN_ATTACHMENTS {
            return Err(RuntimeError::AttachmentCountLimitExceeded);
        }

        let staged_dir = self.staged_dir();
        struct VerifiedStaged {
            staged_id: String,
            staged_path: PathBuf,
            file_name: String,
            mime_type: String,
            size_bytes: u64,
            source: TurnAttachmentSource,
            thumbnail_data_url: Option<String>,
        }

        let mut verified = Vec::with_capacity(requested.len());
        let mut total_bytes = 0u64;
        for item in requested {
            if !is_safe_attachment_id(&item.id) {
                return Err(RuntimeError::AttachmentInvalid("无效的附件标识符".into()));
            }
            let staged_path = staged_dir.join(&item.id);
            let meta = fs::metadata(&staged_path).map_err(|err| match err.kind() {
                ErrorKind::NotFound => RuntimeError::AttachmentNotFound,
                _ => RuntimeError::AttachmentInvalid("无法读取已暂存的附件".into()),
            })?;
            if !meta.is_file() {
                return Err(RuntimeError::AttachmentInvalid("附件不是常规文件".into()));
            }
            let disk_size = meta.len();
            if item.size_bytes > 0 && item.size_bytes != disk_size {
                return Err(RuntimeError::AttachmentInvalid(
                    "已暂存附件大小校验不一致，请重新添加".into(),
                ));
            }
            total_bytes = total_bytes.saturating_add(disk_size);
            if total_bytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
                return Err(RuntimeError::AttachmentSizeLimitExceeded);
            }

            let sidecar = read_sidecar(&staged_dir, &item.id);
            let file_name = sidecar
                .as_ref()
                .map(|s| s.file_name.clone())
                .unwrap_or_else(|| sanitize_file_name(&item.file_name, "attachment"));
            let mime_type = sidecar
                .as_ref()
                .map(|s| s.mime_type.clone())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| item.mime_type.clone());
            let source = sidecar.as_ref().map(|s| s.source).unwrap_or(item.source);
            let thumbnail_data_url = sidecar
                .as_ref()
                .and_then(|s| s.thumbnail_data_url.clone())
                .or_else(|| {
                    item.thumbnail_data_url
                        .as_ref()
                        .filter(|url| url.len() <= (MAX_INLINE_THUMBNAIL_BYTES as usize * 2))
                        .cloned()
                });

            verified.push(VerifiedStaged {
                staged_id: item.id.clone(),
                staged_path,
                file_name,
                mime_type,
                size_bytes: disk_size,
                source,
                thumbnail_data_url,
            });
        }

        let thread_dir = self.thread_dir(thread_id);
        fs::create_dir_all(&thread_dir)?;

        let mut claimed_attachments = Vec::with_capacity(verified.len());
        let mut claimed_paths: Vec<PathBuf> = Vec::with_capacity(verified.len());
        let mut consumed_staged_ids = Vec::with_capacity(verified.len());
        let mut inline_used_bytes = 0u64;

        for entry in verified {
            let ext = safe_extension(&entry.file_name, &entry.mime_type);
            let claimed_id = match ext {
                Some(ref extension) => format!("{}.{extension}", Uuid::new_v4()),
                None => Uuid::new_v4().to_string(),
            };
            let dest_path = thread_dir.join(&claimed_id);
            if let Err(err) = claim_copy_atomic(&entry.staged_path, &dest_path) {
                // Roll back any files already copied for this turn before propagating error.
                for path in &claimed_paths {
                    remove_if_exists(path);
                }
                return Err(err);
            }
            let delivery = resolve_delivery(
                &entry.mime_type,
                entry.size_bytes,
                capabilities,
                &mut inline_used_bytes,
            );
            let canonical_dest = dunce::canonicalize(&dest_path).unwrap_or_else(|_| dest_path.clone());
            claimed_paths.push(dest_path);
            consumed_staged_ids.push(entry.staged_id);
            claimed_attachments.push(TurnAttachmentMeta {
                id: claimed_id,
                file_name: entry.file_name,
                mime_type: entry.mime_type,
                size_bytes: entry.size_bytes,
                source: entry.source,
                delivery,
                claimed_path: Some(canonical_dest.to_string_lossy().into_owned()),
                thumbnail_data_url: entry.thumbnail_data_url,
            });
        }

        Ok(ClaimedBatch {
            attachments: claimed_attachments,
            claimed_paths,
            consumed_staged_ids,
        })
    }

    /// Removes staged originals after SQLite turn persistence commits successfully.
    pub(crate) fn commit_claimed(&self, batch: &ClaimedBatch) {
        let staged_dir = self.staged_dir();
        for staged_id in &batch.consumed_staged_ids {
            remove_if_exists(&staged_dir.join(staged_id));
            remove_if_exists(&staged_dir.join(format!("{staged_id}{META_SUFFIX}")));
        }
    }

    /// Deletes all claimed copies written for a turn when SQLite persistence fails before commit.
    pub(crate) fn rollback_claimed(&self, batch: &ClaimedBatch) {
        for path in &batch.claimed_paths {
            remove_if_exists(path);
        }
    }

    /// Reads an image preview as a `data:<mime>;base64,...` URL from either a claimed thread file or `staged/`.
    pub(crate) fn read_preview(
        &self,
        thread_id: Option<Uuid>,
        attachment_id: &str,
    ) -> Result<Option<String>, RuntimeError> {
        if !is_safe_attachment_id(attachment_id) {
            return Err(RuntimeError::AttachmentInvalid("无效的附件标识符".into()));
        }
        let path = match thread_id {
            Some(tid) => self.thread_dir(tid).join(attachment_id),
            None => self.staged_dir().join(attachment_id),
        };
        let meta = match fs::metadata(&path) {
            Ok(meta) if meta.is_file() => meta,
            Ok(_) => return Ok(None),
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(RuntimeError::Io(err)),
        };
        if meta.len() > MAX_ON_DEMAND_PREVIEW_BYTES {
            return Ok(None);
        }
        let bytes = fs::read(&path)?;
        let mime = detect_mime_type(attachment_id, None, &bytes);
        if !is_native_inline_image(&mime) {
            return Ok(None);
        }
        Ok(Some(format!("data:{mime};base64,{}", encode_base64(&bytes))))
    }

    /// Sums disk bytes of all claimed attachments across `attachments/<thread_id>/`, excluding `staged/`.
    pub(crate) fn claimed_bytes(&self) -> u64 {
        let Ok(entries) = fs::read_dir(&self.root_dir) else {
            return 0;
        };
        let mut total = 0u64;
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name == STAGED_DIR_NAME {
                continue;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                total = total.saturating_add(sum_dir_bytes(&entry.path()));
            }
        }
        total
    }

    /// Permanently removes a thread's claimed attachment directory (`attachments/<thread_id>/`).
    pub(crate) fn delete_thread_dir(&self, thread_id: Uuid) {
        let dir = self.thread_dir(thread_id);
        if dir.exists() {
            let _ = fs::remove_dir_all(&dir);
        }
    }

    /// Sweeps expired `.part` fragments (> `part_ttl`) and unclaimed staged files (> `staged_ttl`).
    pub(crate) fn sweep_expired(
        &self,
        part_ttl: Duration,
        staged_ttl: Duration,
    ) -> Result<AttachmentSweepReport, RuntimeError> {
        let staged_dir = self.staged_dir();
        let Ok(entries) = fs::read_dir(&staged_dir) else {
            return Ok(AttachmentSweepReport::default());
        };
        let now = SystemTime::now();
        let mut report = AttachmentSweepReport::default();

        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.ends_with(META_SUFFIX) {
                // Remove orphaned sidecars whose backing staged file is already gone.
                let stem = name.trim_end_matches(META_SUFFIX);
                if !staged_dir.join(stem).exists() {
                    remove_if_exists(&path);
                }
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let modified = meta.modified().unwrap_or(now);
            let age = now.duration_since(modified).unwrap_or(Duration::ZERO);
            if name.ends_with(".part") {
                if age >= part_ttl {
                    remove_if_exists(&path);
                    report.removed_parts += 1;
                }
            } else if name.starts_with("pending-") && age >= staged_ttl {
                remove_if_exists(&path);
                remove_if_exists(&staged_dir.join(format!("{name}{META_SUFFIX}")));
                report.removed_staged += 1;
            }
        }

        Ok(report)
    }
}

/// Generates or validates a `pending-<id>` staged attachment identifier.
fn normalize_staged_id(requested: Option<String>) -> Result<String, RuntimeError> {
    let id = match requested {
        Some(raw) if !raw.trim().is_empty() => {
            let trimmed = raw.trim().to_string();
            if trimmed.starts_with("pending-") {
                trimmed
            } else {
                format!("pending-{trimmed}")
            }
        }
        _ => format!("pending-{}", Uuid::new_v4()),
    };
    if !is_safe_attachment_id(&id) {
        return Err(RuntimeError::AttachmentInvalid("无效的暂存附件标识符".into()));
    }
    Ok(id)
}

/// Runs staging with up to one automatic retry when a transient I/O error interrupts reading or writing.
fn stage_with_single_transient_retry(
    staged_dir: &Path,
    staged_id: &str,
    input: StageAttachmentInput,
    cancel: &AtomicBool,
) -> Result<StagedAttachment, RuntimeError> {
    let mut attempt = 0u8;
    loop {
        match stage_once(staged_dir, staged_id, &input, cancel) {
            Ok(staged) => return Ok(staged),
            Err(err) => {
                if attempt == 0 && is_transient_stage_error(&err) && !cancel.load(Ordering::Acquire)
                {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(40));
                    continue;
                }
                return Err(err);
            }
        }
    }
}

/// Executes one staging attempt: validates source, streams into `.part`, atomically renames, and writes sidecar.
fn stage_once(
    staged_dir: &Path,
    staged_id: &str,
    input: &StageAttachmentInput,
    cancel: &AtomicBool,
) -> Result<StagedAttachment, RuntimeError> {
    fs::create_dir_all(staged_dir)?;
    let part_path = staged_dir.join(format!("{staged_id}.part"));
    let final_path = staged_dir.join(staged_id);
    let sidecar_path = staged_dir.join(format!("{staged_id}{META_SUFFIX}"));

    remove_if_exists(&part_path);

    let result = match input {
        StageAttachmentInput::LocalFile { path, source } => {
            stage_local_file(Path::new(path), *source, &part_path, cancel)
        }
        StageAttachmentInput::InlineBytes {
            file_name,
            mime_type,
            data_base64,
            source,
        } => stage_inline_bytes(
            file_name,
            mime_type.as_deref(),
            data_base64,
            *source,
            &part_path,
            cancel,
        ),
        StageAttachmentInput::Text {
            file_name,
            text,
            source,
        } => stage_text_attachment(file_name.as_deref(), text, *source, &part_path, cancel),
    };

    let staged = match result {
        Ok(staged) => staged,
        Err(err) => {
            remove_if_exists(&part_path);
            return Err(err);
        }
    };

    if cancel.load(Ordering::Acquire) {
        remove_if_exists(&part_path);
        return Err(RuntimeError::AttachmentCancelled);
    }

    // Replace any previous staged copy of the same ID atomically on rename.
    remove_if_exists(&final_path);
    if let Err(err) = fs::rename(&part_path, &final_path) {
        remove_if_exists(&part_path);
        return Err(RuntimeError::Io(err));
    }

    let sidecar = StagedSidecar {
        id: staged_id.to_string(),
        file_name: staged.file_name.clone(),
        mime_type: staged.mime_type.clone(),
        size_bytes: staged.size_bytes,
        source: staged.source,
        thumbnail_data_url: staged.thumbnail_data_url.clone(),
    };
    if let Ok(json) = serde_json::to_vec(&sidecar) {
        let _ = fs::write(&sidecar_path, json);
    }

    Ok(StagedAttachment {
        id: staged_id.to_string(),
        file_name: staged.file_name,
        mime_type: staged.mime_type,
        size_bytes: staged.size_bytes,
        source: staged.source,
        thumbnail_data_url: staged.thumbnail_data_url,
    })
}

/// Intermediate metadata returned after writing a `.part` staging file.
struct StagedPartMeta {
    file_name: String,
    mime_type: String,
    size_bytes: u64,
    source: TurnAttachmentSource,
    thumbnail_data_url: Option<String>,
}

/// Validates and copies a local file into `part_path` in 64 KiB chunks while checking cancellation.
fn stage_local_file(
    source_path: &Path,
    source: TurnAttachmentSource,
    part_path: &Path,
    cancel: &AtomicBool,
) -> Result<StagedPartMeta, RuntimeError> {
    let meta = fs::metadata(source_path).map_err(|err| match err.kind() {
        ErrorKind::NotFound => RuntimeError::AttachmentInvalid("所选文件不存在或已被移走".into()),
        ErrorKind::PermissionDenied => RuntimeError::AttachmentInvalid("所选文件不可读".into()),
        _ => RuntimeError::Io(err),
    })?;
    if !meta.is_file() {
        return Err(RuntimeError::AttachmentInvalid("仅支持添加常规文件作为附件".into()));
    }
    if meta.len() > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
        return Err(RuntimeError::AttachmentSizeLimitExceeded);
    }

    let mut reader = File::open(source_path).map_err(|err| match err.kind() {
        ErrorKind::PermissionDenied => RuntimeError::AttachmentInvalid("所选文件不可读".into()),
        ErrorKind::NotFound => RuntimeError::AttachmentInvalid("所选文件不存在或已被移走".into()),
        _ => RuntimeError::Io(err),
    })?;
    let mut writer = File::create(part_path)?;
    let mut buf = vec![0u8; COPY_CHUNK_BYTES];
    let mut head = Vec::with_capacity(64);
    let mut total_written = 0u64;
    let mut small_bytes = Vec::new();
    let capture_small = meta.len() <= MAX_INLINE_THUMBNAIL_BYTES;

    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(RuntimeError::AttachmentCancelled);
        }
        let read_len = reader.read(&mut buf)?;
        if read_len == 0 {
            break;
        }
        total_written = total_written.saturating_add(read_len as u64);
        if total_written > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
            return Err(RuntimeError::AttachmentSizeLimitExceeded);
        }
        if head.len() < 64 {
            let take = (64 - head.len()).min(read_len);
            head.extend_from_slice(&buf[..take]);
        }
        if capture_small && small_bytes.len() + read_len <= MAX_INLINE_THUMBNAIL_BYTES as usize {
            small_bytes.extend_from_slice(&buf[..read_len]);
        }
        writer.write_all(&buf[..read_len])?;
    }
    writer.flush()?;

    let raw_name = source_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("attachment");
    let file_name = sanitize_file_name(raw_name, "attachment");
    let mime_type = detect_mime_type(&file_name, None, &head);
    let thumbnail_data_url = build_lightweight_thumbnail(&mime_type, &small_bytes, total_written);

    Ok(StagedPartMeta {
        file_name,
        mime_type,
        size_bytes: total_written,
        source,
        thumbnail_data_url,
    })
}

/// Decodes inline base64 bytes (e.g. clipboard screenshot) and writes them into `part_path`.
fn stage_inline_bytes(
    raw_name: &str,
    mime_hint: Option<&str>,
    data_base64: &str,
    source: TurnAttachmentSource,
    part_path: &Path,
    cancel: &AtomicBool,
) -> Result<StagedPartMeta, RuntimeError> {
    if cancel.load(Ordering::Acquire) {
        return Err(RuntimeError::AttachmentCancelled);
    }
    let decoded = decode_base64(data_base64).map_err(RuntimeError::AttachmentInvalid)?;
    let size_bytes = decoded.len() as u64;
    if size_bytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
        return Err(RuntimeError::AttachmentSizeLimitExceeded);
    }
    write_bytes_chunked(&decoded, part_path, cancel)?;

    let file_name = sanitize_file_name(raw_name, "clipboard-attachment");
    let mime_type = detect_mime_type(&file_name, mime_hint, &decoded[..decoded.len().min(64)]);
    let thumbnail_data_url = build_lightweight_thumbnail(&mime_type, &decoded, size_bytes);

    Ok(StagedPartMeta {
        file_name,
        mime_type,
        size_bytes,
        source,
        thumbnail_data_url,
    })
}

/// Stages oversized pasted plain text into a UTF-8 `.txt` file under `staged/`.
fn stage_text_attachment(
    raw_name: Option<&str>,
    text: &str,
    source: TurnAttachmentSource,
    part_path: &Path,
    cancel: &AtomicBool,
) -> Result<StagedPartMeta, RuntimeError> {
    let bytes = text.as_bytes();
    let size_bytes = bytes.len() as u64;
    if size_bytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
        return Err(RuntimeError::AttachmentSizeLimitExceeded);
    }
    write_bytes_chunked(bytes, part_path, cancel)?;

    let default_name = format!("pasted-text-{}.txt", now_epoch_millis());
    let mut file_name = sanitize_file_name(raw_name.unwrap_or(&default_name), &default_name);
    if !file_name.to_ascii_lowercase().ends_with(".txt") {
        file_name.push_str(".txt");
    }

    Ok(StagedPartMeta {
        file_name,
        mime_type: "text/plain".to_string(),
        size_bytes,
        source,
        thumbnail_data_url: None,
    })
}

/// Writes an in-memory byte slice to `part_path` in 64 KiB chunks while checking cancellation.
fn write_bytes_chunked(
    bytes: &[u8],
    part_path: &Path,
    cancel: &AtomicBool,
) -> Result<(), RuntimeError> {
    let mut writer = File::create(part_path)?;
    for chunk in bytes.chunks(COPY_CHUNK_BYTES) {
        if cancel.load(Ordering::Acquire) {
            return Err(RuntimeError::AttachmentCancelled);
        }
        writer.write_all(chunk)?;
    }
    writer.flush()?;
    Ok(())
}

/// Builds a lightweight inline `data:` thumbnail only when the raster image fits within `MAX_INLINE_THUMBNAIL_BYTES`.
fn build_lightweight_thumbnail(mime_type: &str, bytes: &[u8], total_bytes: u64) -> Option<String> {
    if !is_native_inline_image(mime_type)
        || total_bytes == 0
        || total_bytes > MAX_INLINE_THUMBNAIL_BYTES
        || bytes.len() as u64 != total_bytes
    {
        return None;
    }
    Some(format!("data:{mime_type};base64,{}", encode_base64(bytes)))
}

/// Resolves whether a claimed attachment can be delivered inline or must degrade to a path reference.
fn resolve_delivery(
    mime_type: &str,
    size_bytes: u64,
    capabilities: ProviderCapabilities,
    inline_used_bytes: &mut u64,
) -> TurnAttachmentDelivery {
    let within_single_cap = capabilities
        .max_inline_attachment_bytes
        .is_none_or(|cap| size_bytes <= cap);
    let within_total_cap = capabilities
        .max_inline_total_bytes
        .is_none_or(|cap| inline_used_bytes.saturating_add(size_bytes) <= cap);

    if !within_single_cap || !within_total_cap {
        return TurnAttachmentDelivery::PathReference;
    }
    if capabilities.image_inline && is_native_inline_image(mime_type) {
        *inline_used_bytes = inline_used_bytes.saturating_add(size_bytes);
        return TurnAttachmentDelivery::InlineImage;
    }
    if capabilities.pdf_inline && mime_type == "application/pdf" {
        *inline_used_bytes = inline_used_bytes.saturating_add(size_bytes);
        return TurnAttachmentDelivery::InlinePdf;
    }
    TurnAttachmentDelivery::PathReference
}

/// Copies a staged file to its thread-owned destination via a `.part` sibling and atomic rename so
/// the staged original stays intact until SQLite commits (enabling clean rollback on commit error).
fn claim_copy_atomic(src: &Path, dest: &Path) -> Result<(), RuntimeError> {
    let tmp_dest = dest.with_extension("claim.part");
    remove_if_exists(&tmp_dest);
    if let Err(err) = fs::copy(src, &tmp_dest) {
        remove_if_exists(&tmp_dest);
        return Err(RuntimeError::Io(err));
    }
    if let Err(err) = fs::rename(&tmp_dest, dest) {
        remove_if_exists(&tmp_dest);
        return Err(RuntimeError::Io(err));
    }
    Ok(())
}

/// Reads optional sidecar metadata for a staged attachment if present and valid JSON.
fn read_sidecar(staged_dir: &Path, staged_id: &str) -> Option<StagedSidecar> {
    let raw = fs::read(staged_dir.join(format!("{staged_id}{META_SUFFIX}"))).ok()?;
    serde_json::from_slice(&raw).ok()
}

/// Returns whether a staging failure looks like a transient I/O error eligible for one automatic retry.
fn is_transient_stage_error(err: &RuntimeError) -> bool {
    let RuntimeError::Io(io_err) = err else {
        return false;
    };
    matches!(
        io_err.kind(),
        ErrorKind::Interrupted | ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Other
    )
}

/// Recursively sums regular file sizes inside `dir`, skipping symlinks and unreadable entries.
fn sum_dir_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut sum = 0u64;
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_file() {
            if let Ok(meta) = entry.metadata() {
                sum = sum.saturating_add(meta.len());
            }
        } else if file_type.is_dir() {
            sum = sum.saturating_add(sum_dir_bytes(&entry.path()));
        }
    }
    sum
}

/// Removes a file path silently if it exists.
fn remove_if_exists(path: &Path) {
    let _ = fs::remove_file(path);
}
