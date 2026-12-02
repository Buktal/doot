//! Terminal output sanitization, secret scrubbing, 200-char line capping,
//! 64 KiB rolling log buffering, and 150 ms event throttling for installer streams.

use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

use pamu_agent_runtime::redact_secrets_with_values;

/// Maximum Unicode character length retained for any single sanitized output line.
pub const MAX_LINE_CHARS: usize = 200;

/// Maximum retained UTF-8 byte budget for a task's rolling log buffer (64 KiB).
pub const MAX_LOG_BYTES: usize = 64 * 1024;

/// Minimum interval between consecutive `output` progress events.
pub const OUTPUT_THROTTLE: Duration = Duration::from_millis(150);

/// Cleans raw terminal output by resolving CSI redraw sequences, stripping ANSI/OSC escapes,
/// dropping blank or spinner-only lines, scrubbing secrets, and capping to `MAX_LINE_CHARS`.
pub fn clean_progress_line(raw: &str, extra_secrets: &[String]) -> Option<String> {
    let segments = split_redraw_segments(raw);
    for segment in segments.into_iter().rev() {
        if let Some(cleaned) = clean_single_segment(&segment, extra_secrets) {
            return Some(cleaned);
        }
    }
    None
}

/// Splits a raw line on CSI cursor-movement and erase redraw sequences (`A/D/E/F/G/H/J/K/f`).
fn split_redraw_segments(raw: &str) -> Vec<String> {
    let bytes = raw.as_bytes();
    let mut segments = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] == 0x1b
            && i + 1 < bytes.len()
            && bytes[i + 1] == b'['
            && let Some((end, final_byte)) = parse_csi(bytes, i)
        {
            if is_redraw_final(final_byte) {
                segments.push(raw[start..i].to_string());
                i = end;
                start = i;
                continue;
            }
            i = end;
            continue;
        }
        i += 1;
    }
    segments.push(raw[start..].to_string());
    segments
}

/// Returns whether a CSI final byte performs cursor repositioning or line/screen erasure.
fn is_redraw_final(byte: u8) -> bool {
    matches!(
        byte,
        b'A' | b'D' | b'E' | b'F' | b'G' | b'H' | b'J' | b'K' | b'f'
    )
}

/// Parses an ANSI CSI sequence starting at `pos` (`ESC [`) and returns `(end_index, final_byte)`.
fn parse_csi(bytes: &[u8], pos: usize) -> Option<(usize, u8)> {
    let mut i = pos + 2;
    while i < bytes.len() && (0x30..=0x3f).contains(&bytes[i]) {
        i += 1;
    }
    while i < bytes.len() && (0x20..=0x2f).contains(&bytes[i]) {
        i += 1;
    }
    if i < bytes.len() && (0x40..=0x7e).contains(&bytes[i]) {
        Some((i + 1, bytes[i]))
    } else {
        None
    }
}

/// Strips remaining ANSI CSI, OSC, and 2-byte ESC sequences from a single redraw segment.
fn strip_ansi_sequences(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0usize;
    let mut copy_from = 0usize;

    while i < bytes.len() {
        if bytes[i] != 0x1b {
            i += 1;
            continue;
        }
        out.push_str(&raw[copy_from..i]);
        if i + 1 >= bytes.len() {
            i += 1;
            copy_from = i;
            break;
        }
        match bytes[i + 1] {
            b'[' => {
                if let Some((end, _)) = parse_csi(bytes, i) {
                    i = end;
                } else {
                    i += 2;
                }
            }
            b']' => {
                // OSC sequence terminated by BEL (0x07) or ST (`ESC \`).
                let mut j = i + 2;
                while j < bytes.len() {
                    if bytes[j] == 0x07 {
                        j += 1;
                        break;
                    }
                    if bytes[j] == 0x1b && j + 1 < bytes.len() && bytes[j + 1] == b'\\' {
                        j += 2;
                        break;
                    }
                    j += 1;
                }
                i = j;
            }
            next if (0x40..=0x5f).contains(&next) => {
                i += 2;
            }
            _ => {
                i += 1;
            }
        }
        copy_from = i;
    }
    if copy_from < raw.len() {
        out.push_str(&raw[copy_from..]);
    }
    out
}

/// Sanitizes one redraw segment, scrubs sensitive tokens, and truncates to `MAX_LINE_CHARS`.
fn clean_single_segment(raw: &str, extra_secrets: &[String]) -> Option<String> {
    let stripped = strip_ansi_sequences(raw);
    let visible: String = stripped
        .chars()
        .map(|c| if c == '\t' { ' ' } else { c })
        .filter(|c| !c.is_control())
        .collect();
    let trimmed = visible.trim();
    if !trimmed.chars().any(char::is_alphanumeric) {
        return None;
    }
    let scrubbed = scrub_secrets(trimmed, extra_secrets);
    Some(truncate_line(&scrubbed, MAX_LINE_CHARS))
}

/// Truncates `text` to at most `max_chars` Unicode scalar values, appending `…` when truncated.
pub fn truncate_line(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Redacts explicit secret values and common credential patterns (API keys, Bearer/Basic tokens,
/// key=value secrets, and URL credentials) via the shared runtime redaction engine.
pub fn scrub_secrets(input: &str, extra_secrets: &[String]) -> String {
    redact_secrets_with_values(input, extra_secrets)
}

/// Bounded FIFO rolling buffer retaining at most `max_bytes` of UTF-8 log lines.
/// Evicts the oldest lines immediately once the byte cap is exceeded.
#[derive(Clone, Debug)]
pub struct RollingLogBuffer {
    max_bytes: usize,
    lines: VecDeque<String>,
    total_bytes: usize,
    truncated: bool,
}

impl Default for RollingLogBuffer {
    fn default() -> Self {
        Self::new(MAX_LOG_BYTES)
    }
}

impl RollingLogBuffer {
    /// Creates an empty rolling log buffer capped at `max_bytes` UTF-8 bytes.
    pub fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            lines: VecDeque::new(),
            total_bytes: 0,
            truncated: false,
        }
    }

    /// Appends one sanitized line and evicts oldest entries until `total_bytes <= max_bytes`.
    pub fn push(&mut self, line: String) {
        let entry_bytes = line.len();
        if entry_bytes > self.max_bytes {
            self.lines.clear();
            self.total_bytes = 0;
            self.truncated = true;
            return;
        }
        self.lines.push_back(line);
        self.total_bytes += entry_bytes;
        while self.total_bytes > self.max_bytes {
            if let Some(evicted) = self.lines.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.len());
                self.truncated = true;
            } else {
                break;
            }
        }
    }

    /// Returns the total retained UTF-8 byte count across all buffered lines.
    #[cfg(test)]
    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    /// Returns whether one or more oldest lines have been evicted due to the byte cap.
    pub fn is_truncated(&self) -> bool {
        self.truncated
    }

    /// Returns a cloned snapshot of all currently retained log lines in chronological order.
    pub fn lines(&self) -> Vec<String> {
        self.lines.iter().cloned().collect()
    }
}

/// Time-based output throttle coalescing rapid lines within `interval` while preserving the latest line.
#[derive(Debug)]
pub struct OutputThrottle {
    interval: Duration,
    last_emitted: Option<Instant>,
    held: Option<String>,
}

impl OutputThrottle {
    /// Creates a throttle with the specified minimum emission interval.
    pub fn new(interval: Duration) -> Self {
        Self {
            interval,
            last_emitted: None,
            held: None,
        }
    }

    /// Offers a new line at timestamp `now`, returning `Some(line)` when due for immediate emission.
    pub fn offer_at(&mut self, line: String, now: Instant) -> Option<String> {
        let due = self
            .last_emitted
            .is_none_or(|prev| now.saturating_duration_since(prev) >= self.interval);
        if due {
            self.last_emitted = Some(now);
            self.held = None;
            Some(line)
        } else {
            self.held = Some(line);
            None
        }
    }

    /// Offers a new line using `Instant::now()`.
    pub fn offer(&mut self, line: String) -> Option<String> {
        self.offer_at(line, Instant::now())
    }

    /// Flushes any held trailing line so callers emit the final status before a terminal event.
    pub fn flush(&mut self) -> Option<String> {
        self.held.take()
    }
}

#[cfg(test)]
mod tests {
    use pamu_agent_runtime::REDACTED_MARKER;

    use super::*;

    /// Verifies ANSI/OSC stripping, redraw frame extraction, spinner-only filtering, and exact 200-char cap.
    #[test]
    fn cleans_ansi_redraw_lines_and_enforces_200_char_cap() {
        assert_eq!(
            clean_progress_line("\x1b[1;32m==>\x1b[0m [4/5] Installing\t pkg  ", &[]),
            Some("==> [4/5] Installing  pkg".to_string())
        );
        assert_eq!(clean_progress_line("\x1b]0;title\x07\x1b[2K   ", &[]), None);
        assert_eq!(
            clean_progress_line(
                "\x1b[?25l◒  Upgrading\x1b[999D\x1b[J◐  Upgrading\x1b[1G\x1b[2K◓  Upgrading\x1b[2K",
                &[]
            ),
            Some("◓  Upgrading".to_string())
        );
        assert_eq!(clean_progress_line("│ ⠋ ⠙ ⠹", &[]), None);
        assert_eq!(
            clean_progress_line("└  完成安装", &[]),
            Some("└  完成安装".to_string())
        );

        // Exactly at 200 Unicode characters stays intact.
        let exact = "中".repeat(MAX_LINE_CHARS);
        assert_eq!(
            clean_progress_line(&exact, &[]).unwrap().chars().count(),
            MAX_LINE_CHARS
        );

        // Over 200 Unicode characters truncates strictly to 200 chars ending with ellipsis.
        let over = "下".repeat(MAX_LINE_CHARS + 25);
        let cleaned = clean_progress_line(&over, &[]).unwrap();
        assert_eq!(cleaned.chars().count(), MAX_LINE_CHARS);
        assert!(cleaned.ends_with('…'));
    }

    /// Verifies sensitive API keys, Bearer headers, URL credentials, and explicit secrets are redacted.
    #[test]
    fn scrubs_sensitive_tokens_and_explicit_secrets() {
        let line = "GET https://alice:superpass123@proxy.local Authorization: Bearer tok_secret_987654321 ANTHROPIC_API_KEY=sk-ant-1234567890abcdef custom=my-vault-value";
        let scrubbed = clean_progress_line(line, &["my-vault-value".to_string()]).unwrap();
        assert!(!scrubbed.contains("superpass123"), "{scrubbed}");
        assert!(!scrubbed.contains("tok_secret_987654321"), "{scrubbed}");
        assert!(!scrubbed.contains("sk-ant-1234567890abcdef"), "{scrubbed}");
        assert!(!scrubbed.contains("my-vault-value"), "{scrubbed}");
        assert!(scrubbed.contains(REDACTED_MARKER), "{scrubbed}");
    }

    /// Verifies the rolling log buffer holds up to exactly 64 KiB and evicts oldest lines on overflow.
    #[test]
    fn rolling_log_buffer_enforces_exact_64kib_bound_and_evicts_oldest() {
        let mut buffer = RollingLogBuffer::default();
        let line_64 = "a".repeat(64);
        // 1024 * 64 bytes = 65_536 bytes (exact 64 KiB cap).
        for i in 0..1024 {
            let line = format!("{i:04}{}", &line_64[4..]);
            assert_eq!(line.len(), 64);
            buffer.push(line);
        }
        assert_eq!(buffer.total_bytes(), MAX_LOG_BYTES);
        assert!(!buffer.is_truncated());
        assert_eq!(buffer.lines().len(), 1024);
        assert!(buffer.lines()[0].starts_with("0000"));

        // Pushing one more 64-byte line triggers eviction of the oldest line (`0000...`).
        buffer.push(format!("1024{}", &line_64[4..]));
        assert!(buffer.is_truncated());
        assert_eq!(buffer.total_bytes(), MAX_LOG_BYTES);
        assert_eq!(buffer.lines().len(), 1024);
        assert!(buffer.lines()[0].starts_with("0001"));
        assert!(buffer.lines().last().unwrap().starts_with("1024"));
    }

    /// Verifies 150 ms output throttling coalesces bursts and flushes the final held line cleanly.
    #[test]
    fn throttle_coalesces_within_150ms_and_flushes_trailing_line() {
        let mut throttle = OutputThrottle::new(OUTPUT_THROTTLE);
        let t0 = Instant::now();
        assert_eq!(
            throttle.offer_at("line-1".into(), t0),
            Some("line-1".into())
        );
        assert_eq!(
            throttle.offer_at("line-2".into(), t0 + Duration::from_millis(40)),
            None
        );
        assert_eq!(
            throttle.offer_at("line-3".into(), t0 + Duration::from_millis(100)),
            None
        );
        assert_eq!(
            throttle.offer_at("line-4".into(), t0 + Duration::from_millis(150)),
            Some("line-4".into())
        );
        assert_eq!(
            throttle.offer_at("line-5".into(), t0 + Duration::from_millis(200)),
            None
        );
        assert_eq!(throttle.flush(), Some("line-5".into()));
        assert_eq!(throttle.flush(), None);
    }
}
