//! Host-independent offline diagnostic bundle generator (`<= 10 MiB` strict `.zip` cap).
//! Assembles whitelisted metadata and redacted local logs, prioritizing `ERROR`/`WARN` records
//! before newest `INFO` records when over budget, and produces bounded preview excerpts.

mod logs;
pub mod model;
mod redaction;

use std::{
    collections::BTreeMap,
    io::{Cursor, Read, Write},
};

use zip::{CompressionMethod, DateTime, ZipArchive, ZipWriter, write::SimpleFileOptions};

use crate::turn::terminal::truncate_utf8_head;

use self::{
    logs::{LogPriority, RedactedLogRecord, collect_redacted_log_records},
    redaction::{BundleRedactor, RedactionCounters},
};

pub use self::model::{
    BuiltDiagnosticBundle, DIAGNOSTIC_BUNDLE_EXCLUDED_STORES, DIAGNOSTIC_BUNDLE_MAX_BYTES,
    DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES, DIAGNOSTIC_BUNDLE_SCHEMA_VERSION,
    DiagnosticBundleError, DiagnosticBundleExportResult, DiagnosticBundleFileEntry,
    DiagnosticBundleFileExcerpt, DiagnosticBundleInput, DiagnosticBundleManifest,
    DiagnosticBundlePreview, DiagnosticBundleRedactionSummary, DiagnosticBundleTimeRange,
    DiagnosticEnvironmentReport, DiagnosticProviderEnvSnapshot, DiagnosticProviderSnapshot,
    DiagnosticSettingsSnapshot,
};

/// Static base JSON payloads packaged alongside `manifest.json` and `logs/*.jsonl`.
struct StaticPayloads {
    environment_json: String,
    settings_json: String,
    providers_json: String,
}

/// Statistics computed for one candidate subset of diagnostic log records.
struct SelectionStats {
    truncated: bool,
    included_events: u64,
    omitted_events: u64,
    included_error_warn: u64,
    included_info: u64,
    omitted_error_warn: u64,
    omitted_info: u64,
    time_range: Option<DiagnosticBundleTimeRange>,
}

/// Stateless builder assembling strict-whitelist, redacted, `<= 10 MiB` diagnostic `.zip` bundles.
pub struct DiagnosticBundleBuilder;

impl DiagnosticBundleBuilder {
    /// Builds a redacted `.zip` archive in memory together with its pre-export preview summary.
    pub fn build(
        mut input: DiagnosticBundleInput,
    ) -> Result<BuiltDiagnosticBundle, DiagnosticBundleError> {
        let max_bytes = if input.max_bytes == 0 {
            DIAGNOSTIC_BUNDLE_MAX_BYTES
        } else {
            input.max_bytes
        };
        let known_secrets = std::mem::take(&mut input.known_secrets);
        let redactor = BundleRedactor::new(
            known_secrets,
            input.home_dir.as_deref(),
            &input.workspace_roots,
        );
        let mut counters = RedactionCounters::default();

        let static_payloads = build_static_payloads(&input, &redactor, &mut counters)?;
        let all_records = input
            .log_dir
            .as_deref()
            .map(|dir| collect_redacted_log_records(dir, &redactor, &mut counters))
            .unwrap_or_default();
        let redaction_summary = counters.into_summary();

        let (zip_bytes, selected_indices, stats) = pack_under_budget(
            &input,
            &static_payloads,
            &all_records,
            &redaction_summary,
            max_bytes,
        )?;

        let preview = build_preview(
            &input,
            &zip_bytes,
            &stats,
            &redaction_summary,
            max_bytes,
            &selected_indices,
            &all_records,
        )?;

        Ok(BuiltDiagnosticBundle { preview, zip_bytes })
    }
}

/// Constructs redacted JSON documents for `environment.json`, `settings.redacted.json`, and `providers.redacted.json`.
fn build_static_payloads(
    input: &DiagnosticBundleInput,
    redactor: &BundleRedactor,
    counters: &mut RedactionCounters,
) -> Result<StaticPayloads, DiagnosticBundleError> {
    let log_dir_redacted = input
        .log_dir
        .as_ref()
        .map(|path| redactor.redact_text(&path.to_string_lossy(), counters));

    let environment = DiagnosticEnvironmentReport {
        app_version: input.app_version.clone(),
        os: input.os.clone(),
        arch: input.arch.clone(),
        packaging: input.packaging.clone(),
        log_dir_available: input.log_dir.is_some(),
        log_dir_redacted,
        log_failure_id: input.log_failure_id.clone(),
        registered_workspace_count: input.workspace_roots.len(),
    };

    let redacted_settings = DiagnosticSettingsSnapshot {
        version: input.settings.version,
        theme: input.settings.theme.clone(),
        language: input.settings.language.clone(),
        window_maximized: input.settings.window_maximized,
        default_provider_instance_id: input.settings.default_provider_instance_id.clone(),
        onboarding_dismissed: input.settings.onboarding_dismissed,
        terminal_shell: redactor
            .redact_optional_text(input.settings.terminal_shell.as_deref(), counters),
        provider_instance_count: input.settings.provider_instance_count,
    };

    let redacted_providers: Vec<DiagnosticProviderSnapshot> = input
        .providers
        .iter()
        .map(|provider| redact_provider_snapshot(provider, redactor, counters))
        .collect();

    Ok(StaticPayloads {
        environment_json: serde_json::to_string_pretty(&environment)?,
        settings_json: serde_json::to_string_pretty(&redacted_settings)?,
        providers_json: serde_json::to_string_pretty(&redacted_providers)?,
    })
}

/// Redacts all free-text paths, URLs, launch arguments, and environment values in one provider snapshot.
fn redact_provider_snapshot(
    provider: &DiagnosticProviderSnapshot,
    redactor: &BundleRedactor,
    counters: &mut RedactionCounters,
) -> DiagnosticProviderSnapshot {
    let environment = provider
        .environment
        .iter()
        .map(|entry| {
            let value = if entry.sensitive {
                None
            } else if crate::turn::is_sensitive_key(&entry.name) {
                if entry.value.as_deref().is_some_and(|v| !v.is_empty()) {
                    counters.sensitive_field_replacements =
                        counters.sensitive_field_replacements.saturating_add(1);
                }
                entry
                    .value
                    .as_ref()
                    .map(|_| crate::turn::REDACTED_MARKER.to_string())
            } else {
                redactor.redact_optional_text(entry.value.as_deref(), counters)
            };
            DiagnosticProviderEnvSnapshot {
                name: entry.name.clone(),
                sensitive: entry.sensitive,
                configured: entry.configured,
                value,
            }
        })
        .collect();

    DiagnosticProviderSnapshot {
        id: provider.id.clone(),
        driver: provider.driver.clone(),
        display_name: redactor.redact_text(&provider.display_name, counters),
        enabled: provider.enabled,
        builtin_default: provider.builtin_default,
        executable_path: redactor
            .redact_optional_text(provider.executable_path.as_deref(), counters),
        home_path: redactor.redact_optional_text(provider.home_path.as_deref(), counters),
        shadow_home_path: redactor
            .redact_optional_text(provider.shadow_home_path.as_deref(), counters),
        server_url: redactor.redact_optional_text(provider.server_url.as_deref(), counters),
        auth_method: provider.auth_method.clone(),
        has_api_key: provider.has_api_key,
        has_server_password: provider.has_server_password,
        launch_args: provider
            .launch_args
            .iter()
            .map(|arg| redactor.redact_text(arg, counters))
            .collect(),
        custom_models: provider.custom_models.clone(),
        environment,
    }
}

/// Packs the bundle within `max_bytes`, keeping all records if they fit or prioritizing `ERROR`/`WARN` + newest `INFO`.
fn pack_under_budget(
    input: &DiagnosticBundleInput,
    static_payloads: &StaticPayloads,
    all_records: &[RedactedLogRecord],
    redaction_summary: &DiagnosticBundleRedactionSummary,
    max_bytes: u64,
) -> Result<(Vec<u8>, Vec<usize>, SelectionStats), DiagnosticBundleError> {
    let all_indices: Vec<usize> = (0..all_records.len()).collect();
    let full_stats = compute_selection_stats(all_records, &all_indices, false);
    let full_zip = assemble_zip(
        input,
        static_payloads,
        all_records,
        &all_indices,
        &full_stats,
        redaction_summary,
        max_bytes,
    )?;
    if full_zip.len() as u64 <= max_bytes {
        return Ok((full_zip, all_indices, full_stats));
    }

    let mut priority_indices = Vec::new();
    let mut info_indices = Vec::new();
    for (idx, record) in all_records.iter().enumerate() {
        match record.priority {
            LogPriority::ErrorOrWarn => priority_indices.push(idx),
            LogPriority::Info => info_indices.push(idx),
        }
    }

    let priority_only_stats = compute_selection_stats(all_records, &priority_indices, true);
    let priority_only_zip = assemble_zip(
        input,
        static_payloads,
        all_records,
        &priority_indices,
        &priority_only_stats,
        redaction_summary,
        max_bytes,
    )?;

    if priority_only_zip.len() as u64 <= max_bytes {
        return fill_newest_info_records(
            input,
            static_payloads,
            all_records,
            &priority_indices,
            &info_indices,
            priority_only_zip,
            priority_only_stats,
            redaction_summary,
            max_bytes,
        );
    }

    trim_priority_records_newest_first(
        input,
        static_payloads,
        all_records,
        &priority_indices,
        redaction_summary,
        max_bytes,
    )
}

/// Binary-searches the largest newest suffix of `info_indices` that fits alongside all `priority_indices` within `max_bytes`.
#[allow(clippy::too_many_arguments)]
fn fill_newest_info_records(
    input: &DiagnosticBundleInput,
    static_payloads: &StaticPayloads,
    all_records: &[RedactedLogRecord],
    priority_indices: &[usize],
    info_indices: &[usize],
    mut best_zip: Vec<u8>,
    mut best_stats: SelectionStats,
    redaction_summary: &DiagnosticBundleRedactionSummary,
    max_bytes: u64,
) -> Result<(Vec<u8>, Vec<usize>, SelectionStats), DiagnosticBundleError> {
    let mut best_indices = priority_indices.to_vec();
    if info_indices.is_empty() {
        return Ok((best_zip, best_indices, best_stats));
    }

    let mut lo: usize = 0;
    // Exclude the full set so truncation always omits at least one oldest INFO record (`truncated == (omitted > 0)`).
    let mut hi: usize = info_indices.len().saturating_sub(1);

    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        let candidate_indices =
            merge_sorted_indices(priority_indices, &info_indices[info_indices.len() - mid..]);
        let candidate_stats = compute_selection_stats(all_records, &candidate_indices, true);
        let candidate_zip = assemble_zip(
            input,
            static_payloads,
            all_records,
            &candidate_indices,
            &candidate_stats,
            redaction_summary,
            max_bytes,
        )?;
        if candidate_zip.len() as u64 <= max_bytes {
            best_zip = candidate_zip;
            best_indices = candidate_indices;
            best_stats = candidate_stats;
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }

    Ok((best_zip, best_indices, best_stats))
}

/// Keeps the newest suffix of `priority_indices` when even `ERROR`/`WARN` records alone exceed `max_bytes`.
fn trim_priority_records_newest_first(
    input: &DiagnosticBundleInput,
    static_payloads: &StaticPayloads,
    all_records: &[RedactedLogRecord],
    priority_indices: &[usize],
    redaction_summary: &DiagnosticBundleRedactionSummary,
    max_bytes: u64,
) -> Result<(Vec<u8>, Vec<usize>, SelectionStats), DiagnosticBundleError> {
    let empty_stats = compute_selection_stats(all_records, &[], true);
    let empty_zip = assemble_zip(
        input,
        static_payloads,
        all_records,
        &[],
        &empty_stats,
        redaction_summary,
        max_bytes,
    )?;
    if empty_zip.len() as u64 > max_bytes {
        return Err(DiagnosticBundleError::BudgetTooSmall);
    }

    let mut best_zip = empty_zip;
    let mut best_indices = Vec::new();
    let mut best_stats = empty_stats;
    let mut lo: usize = 0;
    // Exclude the full priority set so overflow trimming always omits at least one oldest record.
    let mut hi: usize = priority_indices.len().saturating_sub(1);

    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        let candidate_indices = priority_indices[priority_indices.len() - mid..].to_vec();
        let candidate_stats = compute_selection_stats(all_records, &candidate_indices, true);
        let candidate_zip = assemble_zip(
            input,
            static_payloads,
            all_records,
            &candidate_indices,
            &candidate_stats,
            redaction_summary,
            max_bytes,
        )?;
        if candidate_zip.len() as u64 <= max_bytes {
            best_zip = candidate_zip;
            best_indices = candidate_indices;
            best_stats = candidate_stats;
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }

    Ok((best_zip, best_indices, best_stats))
}

/// Merges two ascending index slices while preserving chronological record order.
fn merge_sorted_indices(left: &[usize], right: &[usize]) -> Vec<usize> {
    let mut merged = Vec::with_capacity(left.len() + right.len());
    let (mut i, mut j) = (0, 0);
    while i < left.len() && j < right.len() {
        if left[i] <= right[j] {
            merged.push(left[i]);
            i += 1;
        } else {
            merged.push(right[j]);
            j += 1;
        }
    }
    merged.extend_from_slice(&left[i..]);
    merged.extend_from_slice(&right[j..]);
    merged
}

/// Computes exact included/omitted counts and timestamp range for `selected_indices`.
fn compute_selection_stats(
    all_records: &[RedactedLogRecord],
    selected_indices: &[usize],
    truncated: bool,
) -> SelectionStats {
    let mut total_error_warn: u64 = 0;
    let mut total_info: u64 = 0;
    for record in all_records {
        match record.priority {
            LogPriority::ErrorOrWarn => total_error_warn += 1,
            LogPriority::Info => total_info += 1,
        }
    }

    let mut included_error_warn: u64 = 0;
    let mut included_info: u64 = 0;
    let mut min_ts: Option<u64> = None;
    let mut max_ts: Option<u64> = None;

    for &idx in selected_indices {
        let record = &all_records[idx];
        match record.priority {
            LogPriority::ErrorOrWarn => included_error_warn += 1,
            LogPriority::Info => included_info += 1,
        }
        if let Some(ts) = record.timestamp_ms {
            min_ts = Some(min_ts.map_or(ts, |curr| curr.min(ts)));
            max_ts = Some(max_ts.map_or(ts, |curr| curr.max(ts)));
        }
    }

    let included_events = selected_indices.len() as u64;
    let total_events = all_records.len() as u64;
    SelectionStats {
        truncated,
        included_events,
        omitted_events: total_events.saturating_sub(included_events),
        included_error_warn,
        included_info,
        omitted_error_warn: total_error_warn.saturating_sub(included_error_warn),
        omitted_info: total_info.saturating_sub(included_info),
        time_range: min_ts
            .zip(max_ts)
            .map(|(start_ms, end_ms)| DiagnosticBundleTimeRange { start_ms, end_ms }),
    }
}

/// Writes `manifest.json`, static JSON files, and selected `logs/*.jsonl` files into a deterministic `.zip`.
fn assemble_zip(
    input: &DiagnosticBundleInput,
    static_payloads: &StaticPayloads,
    all_records: &[RedactedLogRecord],
    selected_indices: &[usize],
    stats: &SelectionStats,
    redaction_summary: &DiagnosticBundleRedactionSummary,
    max_bytes: u64,
) -> Result<Vec<u8>, DiagnosticBundleError> {
    let mut log_files: BTreeMap<&str, String> = BTreeMap::new();
    for &idx in selected_indices {
        let record = &all_records[idx];
        let buf = log_files.entry(&record.archive_path).or_default();
        buf.push_str(&record.line);
        buf.push('\n');
    }

    let mut file_names = vec![
        "manifest.json".to_string(),
        "environment.json".to_string(),
        "settings.redacted.json".to_string(),
        "providers.redacted.json".to_string(),
    ];
    for name in log_files.keys() {
        file_names.push((*name).to_string());
    }

    let content_uncompressed_bytes: u64 = static_payloads.environment_json.len() as u64
        + static_payloads.settings_json.len() as u64
        + static_payloads.providers_json.len() as u64
        + log_files.values().map(|s| s.len() as u64).sum::<u64>();

    let manifest = DiagnosticBundleManifest {
        schema_version: DIAGNOSTIC_BUNDLE_SCHEMA_VERSION,
        generated_at_ms: input.generated_at_ms,
        app_version: input.app_version.clone(),
        run_id: input.run_id.clone(),
        max_bytes,
        total_uncompressed_bytes: content_uncompressed_bytes,
        truncated: stats.truncated,
        included_events: stats.included_events,
        omitted_events: stats.omitted_events,
        included_error_warn_events: stats.included_error_warn,
        included_info_events: stats.included_info,
        omitted_error_warn_events: stats.omitted_error_warn,
        omitted_info_events: stats.omitted_info,
        included_time_range: stats.time_range.clone(),
        files: file_names,
        excluded_stores: DIAGNOSTIC_BUNDLE_EXCLUDED_STORES
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        redaction_summary: redaction_summary.clone(),
    };
    let manifest_json = serde_json::to_string_pretty(&manifest)?;

    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .compression_level(Some(1))
        .last_modified_time(DateTime::default());

    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = ZipWriter::new(&mut cursor);
        write_zip_entry(
            &mut writer,
            "manifest.json",
            manifest_json.as_bytes(),
            options,
        )?;
        write_zip_entry(
            &mut writer,
            "environment.json",
            static_payloads.environment_json.as_bytes(),
            options,
        )?;
        write_zip_entry(
            &mut writer,
            "settings.redacted.json",
            static_payloads.settings_json.as_bytes(),
            options,
        )?;
        write_zip_entry(
            &mut writer,
            "providers.redacted.json",
            static_payloads.providers_json.as_bytes(),
            options,
        )?;
        for (path, body) in &log_files {
            write_zip_entry(&mut writer, path, body.as_bytes(), options)?;
        }
        writer.finish()?;
    }

    Ok(cursor.into_inner())
}

/// Appends one UTF-8 file entry into `writer` with deterministic options.
fn write_zip_entry(
    writer: &mut ZipWriter<&mut Cursor<Vec<u8>>>,
    path: &str,
    bytes: &[u8],
    options: SimpleFileOptions,
) -> Result<(), DiagnosticBundleError> {
    writer.start_file(path, options)?;
    writer.write_all(bytes)?;
    Ok(())
}

/// Inspects the assembled `.zip` archive to populate exact file sizes and bounded redacted excerpts.
fn build_preview(
    input: &DiagnosticBundleInput,
    zip_bytes: &[u8],
    stats: &SelectionStats,
    redaction_summary: &DiagnosticBundleRedactionSummary,
    max_bytes: u64,
    _selected_indices: &[usize],
    _all_records: &[RedactedLogRecord],
) -> Result<DiagnosticBundlePreview, DiagnosticBundleError> {
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes))?;
    let mut files = Vec::with_capacity(archive.len());
    let mut excerpts = Vec::with_capacity(archive.len());
    let mut total_uncompressed_bytes: u64 = 0;

    for index in 0..archive.len() {
        let mut entry = archive.by_index(index)?;
        let path = entry.name()?.into_owned();
        let uncompressed_bytes = entry.size();
        let compressed_bytes = entry.compressed_size();
        total_uncompressed_bytes = total_uncompressed_bytes.saturating_add(uncompressed_bytes);

        files.push(DiagnosticBundleFileEntry {
            path: path.clone(),
            uncompressed_bytes,
            compressed_bytes,
        });

        let mut buf = Vec::new();
        entry
            .by_ref()
            .take((DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES + 1) as u64)
            .read_to_end(&mut buf)?;
        let raw_text = String::from_utf8_lossy(&buf);
        let (excerpt_text, truncated) =
            truncate_utf8_head(&raw_text, DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES);
        excerpts.push(DiagnosticBundleFileExcerpt {
            path,
            content: excerpt_text,
            truncated: truncated
                || uncompressed_bytes > DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES as u64,
            total_bytes: uncompressed_bytes,
        });
    }

    Ok(DiagnosticBundlePreview {
        schema_version: DIAGNOSTIC_BUNDLE_SCHEMA_VERSION,
        generated_at_ms: input.generated_at_ms,
        app_version: input.app_version.clone(),
        run_id: input.run_id.clone(),
        suggested_file_name: format_suggested_file_name(&input.app_version, input.generated_at_ms),
        max_bytes,
        total_compressed_bytes: zip_bytes.len() as u64,
        total_uncompressed_bytes,
        truncated: stats.truncated,
        included_events: stats.included_events,
        omitted_events: stats.omitted_events,
        included_error_warn_events: stats.included_error_warn,
        omitted_error_warn_events: stats.omitted_error_warn,
        included_time_range: stats.time_range.clone(),
        files,
        excluded_stores: DIAGNOSTIC_BUNDLE_EXCLUDED_STORES
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        redaction_summary: redaction_summary.clone(),
        excerpts,
    })
}

/// Formats `doot-diagnostics-v<version>-<YYYYMMDD-HHMMSSZ>.zip` using pure UTC civil-date math.
pub fn format_suggested_file_name(app_version: &str, generated_at_ms: u64) -> String {
    let clean_version: String = app_version
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let version = if clean_version.is_empty() {
        "0.0.0"
    } else {
        clean_version.as_str()
    };
    let timestamp = format_utc_compact_timestamp(generated_at_ms / 1000);
    format!("doot-diagnostics-v{version}-{timestamp}.zip")
}

/// Converts Unix epoch seconds into compact UTC `YYYYMMDD-HHMMSSZ` using Howard Hinnant's civil algorithm.
fn format_utc_compact_timestamp(epoch_secs: u64) -> String {
    let secs_of_day = epoch_secs % 86_400;
    let days = (epoch_secs / 86_400) as i64;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    format!("{year:04}{m:02}{d:02}-{hour:02}{minute:02}{second:02}Z")
}

#[cfg(test)]
mod tests;
