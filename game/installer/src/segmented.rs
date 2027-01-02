//! Parallel segmented downloading for large files.
//!
//! Splits a download into parallel HTTP Range segments, then concatenates
//! them. Falls back to a plain single-stream download when the server does
//! not honor Range requests. Same verification contract as `download()` in
//! the crate root (size + MD5), so it is a drop-in accelerator.
//!
//! Robustness rules (learned the hard way):
//! - every segment has a stall timeout: no data for STALL_SECS -> retry;
//! - segments RESUME across retries (Range from the bytes already on disk),
//!   so a flaky connection never restarts a 475MB chunk from zero;
//! - a progress-pump task updates the GUI ~4x/sec from the shared byte
//!   counter, with live MB/s + ETA text — the bar can never look frozen.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;

/// Number of parallel segments for large files.
///
/// Keep a stable layout so interrupted downloads from this build remain
/// resumable; smaller segments also shorten the single-connection tail at the
/// end of a download.
pub const SEGMENTS: usize = 32;
/// Hugging Face returned HTTP 429 for two of eight concurrent 1 MiB range
/// requests in a live probe, while four concurrent requests all returned 206.
const CONCURRENT_REQUESTS: usize = 4;
/// The RecAgain archive host served eight concurrent 32 MiB ranges at ~48 MB/s
/// aggregate in a live probe (HTTP 206 for all eight), vs ~45 MB/s with four.
/// 429/503 responses are handled per segment with Retry-After backoff.
const ARCHIVE_CONCURRENT_REQUESTS: usize = 4;
/// Files smaller than this just use a single stream (segments add nothing).
pub const SEGMENT_MIN_SIZE: u64 = 8 * 1024 * 1024;
/// Per-segment attempts before the whole download fails.
const SEGMENT_ATTEMPTS: u32 = 30;
/// No data for this long -> the segment is stalled, abort and retry.
/// 30s: fail fast on dead connections so a retry can resume quickly.
const STALL_SECS: u64 = 30;
/// Time to wait for response headers before aborting the attempt.
const FIRST_BYTE_TIMEOUT_SECS: u64 = 45;

/// Compute inclusive byte ranges for `n` segments covering `total` bytes.
/// Pure and unit-tested.
pub fn segment_ranges(total: u64, n: usize) -> Vec<(u64, u64)> {
    if total == 0 || n == 0 {
        return Vec::new();
    }
    let n = n.min(total as usize);
    let base = total / n as u64;
    let mut ranges = Vec::with_capacity(n);
    let mut start = 0u64;
    for i in 0..n {
        let extra = if (i as u64) < total % n as u64 { 1 } else { 0 };
        let end = start + base + extra - 1;
        ranges.push((start, end));
        start = end + 1;
    }
    ranges
}

fn md5_of_file(path: &Path) -> Result<String, String> {
    let mut f = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut ctx = md5::Context::new();
    std::io::copy(&mut f, &mut ctx).map_err(|e| e.to_string())?;
    Ok(format!("{:x}", ctx.compute()))
}

fn file_ok(path: &Path, expected_md5: Option<&str>, expected_size: Option<u64>) -> bool {
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return false,
    };
    if let Some(s) = expected_size {
        if meta.len() != s {
            return false;
        }
    }
    if let Some(h) = expected_md5 {
        match md5_of_file(path) {
            Ok(got) => {
                if !got.eq_ignore_ascii_case(h) {
                    return false;
                }
            }
            Err(_) => return false,
        }
    }
    true
}

async fn probe_range(client: &reqwest::Client, url: &str) -> Result<bool, String> {
    let r = tokio::time::timeout(
        Duration::from_secs(FIRST_BYTE_TIMEOUT_SECS),
        client.get(url).header("Range", "bytes=0-0").send(),
    )
    .await
    .map_err(|_| "range probe timed out waiting for response".to_string())?
    .map_err(|e| format!("range probe failed: {e}"))?;
    if matches!(r.status(), reqwest::StatusCode::TOO_MANY_REQUESTS | reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::SERVICE_UNAVAILABLE) {
        // 403 from the archive host is rate-limit/backpressure (plain fetch
        // returned 403 live 2027-01-01), not "Range unsupported". Returning
        // Ok(false) here sent the install into fetch_single, which failed
        // instantly on the same 403 with no backoff.
        return Err(format!("range probe rate limited: HTTP {}", r.status()));
    }
    Ok(r.status() == reqwest::StatusCode::PARTIAL_CONTENT)
}

/// Download one byte range into `dest`, with retries and resume.
/// Partial segment files are kept between attempts: a retry resumes via
/// `Range: bytes={already_have}-` instead of restarting the chunk.
/// Reports progress as absolute bytes written into the shared atomic counter.
async fn fetch_segment(
    client: &reqwest::Client,
    url: &str,
    start: u64,
    end: u64,
    dest: &Path,
    done: &AtomicU64,
    label: &str,
    limiter: &Arc<tokio::sync::Semaphore>,
) -> Result<(), String> {
    let want = end - start + 1;
    let mut attempt = 0u32;
    loop {
        attempt += 1;
        // Permit is per attempt, not per segment: holding it across retry
        // backoff sleeps starved the other 28 segments behind 4 sleeping
        // 403 retries. It is released before every sleep below by dropping
        // `permit` (sleeps happen after the response handling that owns it
        // only via explicit drops inserted before each sleep in this loop).
        let mut permit = Some(
            limiter
                .clone()
                .acquire_owned()
                .await
                .map_err(|e| e.to_string())?,
        );
        let existing = std::fs::metadata(dest)
            .map(|m| m.len())
            .unwrap_or(0);
        // A previous launcher may have written this segment using a different
        // partition size. Never concatenate bytes past this segment's range.
        let have = if existing > want {
            let _ = std::fs::remove_file(dest);
            done.fetch_sub(want, Ordering::Relaxed);
            0
        } else {
            existing
        };
        if have == want {
            return Ok(()); // already complete from an earlier attempt/run
        }
        let resuming = have > 0;
        let requested_start = start + have;
        let range_hdr = format!("bytes={requested_start}-{end}");
        let response = tokio::time::timeout(
            Duration::from_secs(FIRST_BYTE_TIMEOUT_SECS),
            client.get(url).header("Range", range_hdr).send(),
        )
        .await;
        let resp = match response {
            Ok(Ok(response)) => response,
            result => {
                let error = match result {
                    Ok(Err(error)) => error.to_string(),
                    Err(_) => format!("timed out waiting for response after {FIRST_BYTE_TIMEOUT_SECS}s"),
                    Ok(Ok(_)) => unreachable!(),
                };
                if attempt >= SEGMENT_ATTEMPTS {
                    return Err(format!("[{label}] segment {start}-{end}: {error}"));
                }
                let wait = retry_delay_seconds(attempt, None, start);
                println!("[{label}] segment {start}-{end}: {error}; retrying in {wait}s.");
                drop(permit.take());
            tokio::time::sleep(Duration::from_secs(wait)).await;
                continue;
            }
        };
        if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            let status = resp.status();
            let msg = format!("segment {start}-{end}: HTTP {}", resp.status());
            // HTTP 429/503 are temporary server backpressure. Keep every byte
            // already downloaded and honor Retry-After instead of deleting the
            // partial segment and immediately hammering the mirror again.
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS
                || status == reqwest::StatusCode::FORBIDDEN
                || status == reqwest::StatusCode::SERVICE_UNAVAILABLE
            {
                if attempt >= SEGMENT_ATTEMPTS {
                    return Err(format!("[{label}] {msg}"));
                }
                let retry_after = resp
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.parse::<u64>().ok());
                let wait = retry_delay_seconds(attempt, retry_after, start);
                println!("[{label}] {msg}; preserving {have} bytes and retrying in {wait}s.");
                drop(permit.take());
            tokio::time::sleep(Duration::from_secs(wait)).await;
                continue;
            }
            if resuming && status.is_success() {
                // Server ignored our resume offset: restart this chunk clean.
                let _ = std::fs::remove_file(dest);
                done.fetch_sub(have, Ordering::Relaxed);
            }
            if attempt >= SEGMENT_ATTEMPTS {
                return Err(format!("[{label}] {msg}"));
            }
            let wait = retry_delay_seconds(attempt, None, start);
            drop(permit.take());
            tokio::time::sleep(Duration::from_secs(wait)).await;
            continue;
        }
        let content_range = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        let expected_range = format!("bytes {requested_start}-{end}/");
        // A 206 with NO Content-Range but an exact Content-Length for
        // the requested range is accepted (some signed-redirect hosts
        // strip the header; final size+MD5 verification still gates
        // the assembled file). A present-but-wrong Content-Range, or
        // a missing header with a wrong/absent length, retries.
        // v1.2.5 rejected the missing-header case and then retried
        // 30x with up to 80s backoff (~35min stall) — its own unit
        // test for this path failed exactly that way.
        let missing_range_ok = content_range.is_empty()
            && resp.content_length() == Some(end - requested_start + 1);
        if !missing_range_ok && !content_range.starts_with(&expected_range) {
            let msg = format!(
                "segment {start}-{end}: server returned Content-Range `{content_range}` for bytes {requested_start}-{end}"
            );
            if attempt >= SEGMENT_ATTEMPTS {
                return Err(format!("[{label}] {msg}"));
            }
            let wait = retry_delay_seconds(attempt, None, start);
            println!("[{label}] {msg}; retrying in {wait}s.");
            drop(permit.take());
            tokio::time::sleep(Duration::from_secs(wait)).await;
            continue;
        }
        let expected_response_bytes = end - requested_start + 1;
        if let Some(content_length) = resp.content_length() {
            if content_length != expected_response_bytes {
                let msg = format!(
                    "segment {start}-{end}: server declared {content_length} bytes, expected {expected_response_bytes}"
                );
                if attempt >= SEGMENT_ATTEMPTS {
                    return Err(format!("[{label}] {msg}"));
                }
                let wait = retry_delay_seconds(attempt, None, start);
                println!("[{label}] {msg}; retrying in {wait}s.");
                drop(permit.take());
            tokio::time::sleep(Duration::from_secs(wait)).await;
                continue;
            }
        }
        let mut file = tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(!resuming)
            .append(resuming)
            .open(dest)
            .await
            .map_err(|e| e.to_string())?;
        let mut stream = resp.bytes_stream();
        let mut written = 0u64;
        let mut failed: Option<String> = None;
        loop {
            match tokio::time::timeout(Duration::from_secs(STALL_SECS), stream.next()).await {
                Err(_) => {
                    failed = Some(format!(
                        "segment {start}-{end}: stalled {STALL_SECS}s without data"
                    ));
                    break;
                }
                Ok(None) => break, // server closed the stream
                Ok(Some(Err(e))) => {
                    failed = Some(e.to_string());
                    break;
                }
                Ok(Some(Ok(bytes))) => {
                    if bytes.len() as u64 > expected_response_bytes.saturating_sub(written) {
                        failed = Some(format!(
                            "segment {start}-{end}: server sent more than {expected_response_bytes} bytes"
                        ));
                        break;
                    }
                    if let Err(e) = file.write_all(&bytes).await {
                        failed = Some(e.to_string());
                        break;
                    }
                    written += bytes.len() as u64;
                    done.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                }
            }
        }
        let _ = file.flush().await;
        let _ = file.sync_all().await;
        drop(file);
        // Partial file is KEPT: the next attempt resumes from have + written.
        // The shared counter already includes those bytes, so no rewind.
        if failed.is_none() && have + written == want {
            return Ok(());
        }
        let msg = failed.unwrap_or_else(|| {
            format!(
                "segment {start}-{end}: got {}/{} bytes",
                have + written,
                want
            )
        });
        if attempt >= SEGMENT_ATTEMPTS {
            return Err(format!("[{label}] {msg}"));
        }
        let wait = retry_delay_seconds(attempt, None, start);
        println!("[{label}] segment {start}-{end} attempt {attempt}: {msg} — resuming in {wait}s.");
        drop(permit.take());
        tokio::time::sleep(Duration::from_secs(wait)).await;
    }
}

fn retry_delay_seconds(attempt: u32, retry_after: Option<u64>, segment_start: u64) -> u64 {
    let exponential = 5_u64.saturating_mul(1_u64 << attempt.saturating_sub(1).min(4));
    let base = retry_after.unwrap_or(exponential).clamp(1, 120);
    // Small deterministic stagger prevents all segments retrying on the same tick.
    base + (segment_start / (1024 * 1024)) % 5
}

fn segment_cache_paths(
    dest: &Path,
    url: &str,
    expected_md5: Option<&str>,
    expected_size: Option<u64>,
) -> Vec<PathBuf> {
    let mut cache_fingerprint = md5::Context::new();
    cache_fingerprint.consume(url.as_bytes());
    cache_fingerprint.consume(expected_md5.unwrap_or("").as_bytes());
    if let Some(size) = expected_size {
        cache_fingerprint.consume(size.to_le_bytes());
    }
    cache_fingerprint.consume((SEGMENTS as u64).to_le_bytes());
    let cache_fingerprint = format!("{:x}", cache_fingerprint.compute());
    (0..SEGMENTS)
        .map(|index| {
            let mut path = dest.as_os_str().to_owned();
            path.push(format!(".{cache_fingerprint}.seg{index}"));
            PathBuf::from(path)
        })
        .collect()
}

/// Clear resumable ranges after the assembled file fails format validation.
/// Otherwise a clean retry could concatenate the same bad cached chunks again.
pub fn clear_partial_cache(
    dest: &Path,
    url: &str,
    expected_md5: Option<&str>,
    expected_size: Option<u64>,
) {
    for path in segment_cache_paths(dest, url, expected_md5, expected_size) {
        let _ = std::fs::remove_file(path);
    }
}

/// Single-stream fallback with progress + verification.
/// Retries transient failures (send/timeout/stall and HTTP 403/429/503
/// backpressure) with backoff and resumes from the kept `.part` file via
/// Range when the host honors it. Previously this failed instantly on the
/// first 403/timeout, truncated the `.part` on every call (so the stall
/// message's "progress is kept" was false), and renamed short bodies to
/// `dest` before verification deleted them.
async fn fetch_single(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    expected_md5: Option<&str>,
    expected_size: Option<u64>,
    label: &str,
    progress: Option<(&crate::progress::Progress, &'static str)>,
) -> Result<(), String> {
    if let Some((p, stage)) = progress {
        p.set_stage(stage);
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create dest dir: {e}"))?;
    }
    let part = dest.with_extension("part");
    const ATTEMPTS: u32 = 5;
    let mut attempt = 0u32;
    loop {
        attempt += 1;
        let resume_from = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
        if let Some(size) = expected_size {
            if resume_from > size {
                let _ = std::fs::remove_file(&part);
                continue;
            }
        }
        let mut req = client.get(url);
        if resume_from > 0 {
            req = req.header("Range", format!("bytes={resume_from}-"));
        }
        let resp = match tokio::time::timeout(
            Duration::from_secs(FIRST_BYTE_TIMEOUT_SECS),
            req.send(),
        )
        .await
        {
            Ok(Ok(resp)) => resp,
            result => {
                let error = match result {
                    Ok(Err(e)) => e.to_string(),
                    Err(_) => "timed out waiting for server response (slow host)".to_string(),
                    Ok(Ok(_)) => unreachable!(),
                };
                if attempt >= ATTEMPTS {
                    return Err(format!("[{label}] {error}"));
                }
                let wait = retry_delay_seconds(attempt, None, 0);
                if let Some((p, _)) = progress {
                    p.set_detail(format!(
                        "Download interrupted ({error}) — retrying in {wait}s (attempt {attempt}/{ATTEMPTS}), progress kept"
                    ));
                }
                tokio::time::sleep(Duration::from_secs(wait)).await;
                continue;
            }
        };
        let status = resp.status();
        if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && resume_from > 0 {
            // Kept .part is at/past the end: verify it, else restart clean
            // instead of retrying the same 416 forever.
            if file_ok(&part, expected_md5, expected_size) {
                std::fs::rename(&part, dest).map_err(|e| e.to_string())?;
                return Ok(());
            }
            let _ = std::fs::remove_file(&part);
            continue;
        }
        if !status.is_success() {
            if attempt >= ATTEMPTS {
                return Err(format!("[{label}] HTTP {status}"));
            }
            let retry_after = resp
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<u64>().ok());
            let wait = retry_delay_seconds(attempt, retry_after, 0);
            if let Some((p, _)) = progress {
                p.set_detail(format!(
                    "Server busy (HTTP {status}) — retrying in {wait}s (attempt {attempt}/{ATTEMPTS}), progress kept"
                ));
            }
            tokio::time::sleep(Duration::from_secs(wait)).await;
            continue;
        }
        // 206 = resume honored; 200 = host ignored Range and is sending the
        // whole file, so truncate instead of appending a second copy.
        let appending = resume_from > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT;
        if appending {
            let content_range = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .unwrap_or("");
            if !content_range.starts_with(&format!("bytes {resume_from}-")) {
                let _ = std::fs::remove_file(&part);
                if attempt >= ATTEMPTS {
                    return Err(format!("[{label}] bad Content-Range `{content_range}`"));
                }
                continue;
            }
        }
        let base = if appending { resume_from } else { 0 };
        let total = expected_size.unwrap_or_else(|| base + resp.content_length().unwrap_or(0));
        let mut file = tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .append(appending)
            .truncate(!appending)
            .open(&part)
            .await
            .map_err(|e| e.to_string())?;
        let mut stream = resp.bytes_stream();
        let mut written = base;
        let mut failed: Option<String> = None;
        loop {
            match tokio::time::timeout(Duration::from_secs(STALL_SECS), stream.next()).await {
                Err(_) => {
                    failed = Some(format!("download stalled {STALL_SECS}s without data"));
                    break;
                }
                Ok(None) => break,
                Ok(Some(Err(e))) => {
                    failed = Some(e.to_string());
                    break;
                }
                Ok(Some(Ok(bytes))) => {
                    if let Err(e) = file.write_all(&bytes).await {
                        return Err(e.to_string());
                    }
                    written += bytes.len() as u64;
                    if let Some((p, _)) = progress {
                        p.set_throughput(label, written, total);
                    }
                }
            }
        }
        let _ = file.flush().await;
        drop(file);
        if let Some(error) = failed {
            if attempt >= ATTEMPTS {
                return Err(format!("[{label}] {error} — check connection and retry; progress is kept"));
            }
            let wait = retry_delay_seconds(attempt, None, 0);
            if let Some((p, _)) = progress {
                p.set_detail(format!(
                    "Download interrupted ({error}) — retrying in {wait}s (attempt {attempt}/{ATTEMPTS}), progress kept"
                ));
            }
            tokio::time::sleep(Duration::from_secs(wait)).await;
            continue;
        }
        if !file_ok(&part, expected_md5, expected_size) {
            // Short/corrupt body: keep bytes only if they can still resume
            // toward the expected size; otherwise restart clean.
            let keep = expected_size.map(|size| written < size).unwrap_or(false);
            if !keep {
                let _ = std::fs::remove_file(&part);
            }
            if attempt >= ATTEMPTS {
                return Err(format!("[{label}] verification failed after download"));
            }
            continue;
        }
        std::fs::rename(&part, dest).map_err(|e| e.to_string())?;
        return Ok(());
    }
}

/// Retry a large download as one stream when its range-assembled archive fails
/// format validation. This is intentionally a recovery path; normal downloads
/// continue using the faster segmented path.
pub async fn download_single_stream(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    expected_md5: Option<&str>,
    expected_size: Option<u64>,
    label: &str,
    progress: Option<(&crate::progress::Progress, &'static str)>,
) -> Result<(), String> {
    fetch_single(client, url, dest, expected_md5, expected_size, label, progress).await
}

fn fmt_eta(secs: u64) -> String {
    if secs < 90 {
        format!("~{secs}s left")
    } else {
        format!("~{}m {}s left", secs / 60, secs % 60)
    }
}

/// Segmented download with the same contract as `crate::download`.
/// Uses parallel Range segments when the server honors them and the
/// file is large enough; otherwise a single stream.
pub async fn download_segmented(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    expected_md5: Option<&str>,
    expected_size: Option<u64>,
    label: &str,
    progress: Option<(&crate::progress::Progress, &'static str)>,
) -> Result<(), String> {
    if file_ok(dest, expected_md5, expected_size) {
        println!("[{label}] already present and verified, skipping.");
        if let Some((p, stage)) = progress {
            p.set_stage(stage);
            p.set_fraction(1.0);
        }
        return Ok(());
    }
    if dest.exists() {
        println!("[{label}] existing file failed verification, re-downloading.");
        std::fs::remove_file(dest).map_err(|e| e.to_string())?;
    }
    // Ensure parent dir exists.
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create dest dir: {e}"))?;
    }
    if let Some((p, stage)) = progress {
        p.set_stage(stage);
    }

    let big_enough = expected_size.map(|s| s >= SEGMENT_MIN_SIZE).unwrap_or(true);
    if !big_enough || !probe_range(client, url).await? {
        if big_enough {
            println!("[{label}] host does not honor Range — single stream.");
        }
        return fetch_single(client, url, dest, expected_md5, expected_size, label, progress)
            .await;
    }

    // Total size: prefer the known expected size, else the probe's
    // Content-Range. Without a size we cannot segment — fall back.
    let total: u64 = match expected_size {
        Some(s) => s,
        None => {
            let r = tokio::time::timeout(
                Duration::from_secs(FIRST_BYTE_TIMEOUT_SECS),
                client.get(url).header("Range", "bytes=0-0").send(),
            )
            .await
            .map_err(|_| "timed out waiting for server response (slow host)".to_string())?
            .map_err(|e| e.to_string())?;
            match r.headers().get("content-range").and_then(|v| v.to_str().ok()) {
                Some(cr) => cr
                    .rsplit('/')
                    .next()
                    .and_then(|t| t.parse::<u64>().ok())
                    .unwrap_or(0),
                None => 0,
            }
        }
    };
    if total < SEGMENT_MIN_SIZE {
        return fetch_single(client, url, dest, expected_md5, expected_size, label, progress)
            .await;
    }

    println!("[{label}] segmented download: {SEGMENTS} parallel ranges ({total} bytes).");
    let ranges = segment_ranges(total, SEGMENTS);
    // Resume only chunks downloaded from the same immutable source and with
    // the same expected file identity. Older builds stored chunks as `.seg0`,
    // etc.; those unkeyed files could be mixed into a later download and yield
    // a same-size but invalid ZIP archive.
    let seg_paths = segment_cache_paths(dest, url, expected_md5, expected_size);
    // v1.0.14: Ensure parent dir exists (os error 3 fix). The dest's parent
    // should exist, but be explicit — a missing dir gives the cryptic
    // "system cannot find the path specified" error.
    if let Some(parent) = dest.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| {
                format!("create download dir {}: {e}", parent.display())
            })?;
        }
    }
    // Bytes already on disk from an earlier interrupted run count from the start.
    // Cap each resumed segment at its range length: an oversize stale
    // segment otherwise pushes progress past 100% before it is discarded.
    let ranges_for_initial = segment_ranges(total, SEGMENTS);
    let initial: u64 = seg_paths
        .iter()
        .zip(ranges_for_initial.iter())
        .map(|(p, (start, end))| {
            std::fs::metadata(p)
                .map(|m| m.len().min(end - start + 1))
                .unwrap_or(0)
        })
        .sum();
    let done = Arc::new(AtomicU64::new(initial));

    // Progress pump: smooth bar updates ~4x/sec plus live MB/s + ETA text,
    // so the GUI can never look frozen while bytes are arriving.
    let pump_progress = progress.map(|(p, _)| p.clone());
    let pump_done = done.clone();
    let pump = tokio::spawn(async move {
        let started = Instant::now();
        let mut last_bytes = initial;
        let mut last_tick = started;
        let mut last_text = Instant::now() - Duration::from_secs(10);
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let d = pump_done.load(Ordering::Relaxed);
            let elapsed = started.elapsed().as_secs_f64().max(0.001);
            if let Some(ref p) = pump_progress {
                p.set_fraction((d as f64 / total as f64).min(1.0));
                if last_text.elapsed() >= Duration::from_secs(1) {
                    last_text = Instant::now();
                    let tick_dt = last_tick.elapsed().as_secs_f64().max(0.001);
                    let mbps = d.saturating_sub(last_bytes) as f64 / tick_dt / 1_048_576.0;
                    last_bytes = d;
                    last_tick = Instant::now();
                    // Resumed bytes count toward completion but were not received
                    // during this run; exclude them from the current transfer rate.
                    let avg_mbps = d.saturating_sub(initial) as f64 / elapsed / 1_048_576.0;
                    let eta = if avg_mbps > 0.05 {
                        let s = ((total.saturating_sub(d)) as f64
                            / (avg_mbps * 1_048_576.0))
                            as u64;
                        format!(" — {}", fmt_eta(s))
                    } else {
                        String::new()
                    };
                    // Keep the size, current measured rate and ETA together on
                    // the detail line while the segmented workers stream.
                    let dl_pct = (d as f64 * 100.0 / total as f64).min(100.0);
                    if mbps < 0.01 && d < total {
                        p.set_detail(format!(
                            "Downloading {dl_pct:.1}% · {} / {} · connection slow, retrying automatically — keep launcher open",
                            crate::progress::format_bytes(d),
                            crate::progress::format_bytes(total)
                        ));
                    } else {
                        p.set_detail(format!(
                            "Downloading {dl_pct:.1}% · {} / {} · {mbps:.1} MiB/s{eta}",
                            crate::progress::format_bytes(d),
                            crate::progress::format_bytes(total)
                        ));
                    }
                }
            }
        }
    });

    let max_active = if url.contains("huggingface.co") { CONCURRENT_REQUESTS } else { ARCHIVE_CONCURRENT_REQUESTS };
    let limiter = Arc::new(tokio::sync::Semaphore::new(max_active));
    let mut tasks = Vec::with_capacity(ranges.len());
    for (i, (start, end)) in ranges.into_iter().enumerate() {
        let c = client.clone();
        let u = url.to_string();
        let d = seg_paths[i].clone();
        let done_c = done.clone();
        let label_s = label.to_string();
        let limiter_c = limiter.clone();
        tasks.push(tokio::spawn(async move {
            fetch_segment(&c, &u, start, end, &d, &done_c, &label_s, &limiter_c).await
        }));
    }
    let mut failed: Option<String> = None;
    for t in tasks {
        match t.await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                if failed.is_none() {
                    failed = Some(e);
                }
            }
            Err(e) => {
                if failed.is_none() {
                    failed = Some(format!("segment task panicked: {e}"));
                }
            }
        }
    }
    pump.abort();
    // Restore the plain stage text for whatever comes next.
    if let Some((p, stage)) = progress {
        p.set_stage(stage);
    }
    if let Some(e) = failed {
        // v1.0.12: DON'T delete successful segments! Keep them for resume.
        // The next attempt will skip completed segments and only retry failed ones.
        // Deleting everything caused the "flickering" — progress would jump
        // back to 0 and restart, over and over.
        eprintln!("[{label}] segmented download had failures, keeping {} segments for resume: {}", seg_paths.len(), e);
        return Err(e);
    }

    // Concatenate in order, then verify.
    {
        let mut out = std::fs::File::create(dest).map_err(|e| e.to_string())?;
        for p in &seg_paths {
            let mut f = std::fs::File::open(p).map_err(|e| e.to_string())?;
            std::io::copy(&mut f, &mut out).map_err(|e| e.to_string())?;
        }
        out.sync_all().map_err(|e| e.to_string())?;
    }
    for p in &seg_paths {
        let _ = std::fs::remove_file(p);
    }
    if let Some((p, _)) = progress {
        p.set_fraction(1.0);
    }
    if !file_ok(dest, expected_md5, expected_size) {
        let _ = std::fs::remove_file(dest);
        return Err(format!("[{label}] verification failed after segmented download"));
    }
    println!("[{label}] segmented download complete + verified.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn ranges_split_evenly() {
        assert_eq!(
            segment_ranges(100, 4),
            vec![(0, 24), (25, 49), (50, 74), (75, 99)]
        );
    }

    #[test]
    fn ranges_spread_remainder() {
        // 10 bytes over 3 segments: 4,3,3.
        assert_eq!(segment_ranges(10, 3), vec![(0, 3), (4, 6), (7, 9)]);
    }

    #[test]
    fn ranges_cover_every_byte_exactly_once() {
        for total in [1u64, 7, 8, 9, 100, 1000, 1 << 20] {
            let rs = segment_ranges(total, SEGMENTS);
            assert_eq!(rs.len(), SEGMENTS.min(total as usize));
            let mut expect = 0u64;
            for (s, e) in &rs {
                assert_eq!(*s, expect);
                assert!(*e >= *s);
                expect = e + 1;
            }
            assert_eq!(expect, total);
        }
    }

    #[test]
    fn ranges_clamp_when_smaller_than_segment_count() {
        let rs = segment_ranges(3, 8);
        assert_eq!(rs, vec![(0, 0), (1, 1), (2, 2)]);
    }

    #[test]
    fn ranges_empty_on_zero() {
        assert!(segment_ranges(0, 8).is_empty());
        assert!(segment_ranges(100, 0).is_empty());
    }

    #[test]
    fn file_ok_checks_size_and_md5() {
        let d = std::env::temp_dir().join("fluxrec-seg-test");
        let _ = std::fs::create_dir_all(&d);
        let f = d.join("f.bin");
        std::fs::write(&f, b"hello").unwrap();
        assert!(file_ok(&f, None, None));
        assert!(file_ok(&f, None, Some(5)));
        assert!(!file_ok(&f, None, Some(6)));
        assert!(file_ok(&f, Some("5d41402abc4b2a76b9719d911017c592"), None)); // md5("hello")
        assert!(!file_ok(&f, Some("00000000000000000000000000000000"), None));
        assert!(!file_ok(&d.join("missing"), None, None));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn fmt_eta_reads_sane() {
        assert_eq!(fmt_eta(45), "~45s left");
        assert_eq!(fmt_eta(150), "~2m 30s left");
    }

    #[test]
    fn rate_limit_backoff_honors_header_and_staggers_segments() {
        assert_eq!(retry_delay_seconds(1, Some(17), 0), 17);
        assert_eq!(retry_delay_seconds(2, None, 0), 10);
        assert_eq!(retry_delay_seconds(2, Some(17), 3 * 1024 * 1024), 20);
        assert_eq!(retry_delay_seconds(20, Some(999), 0), 120);
    }

    #[test]
    fn rate_limit_keeps_partial_segment_and_resumes_same_range() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for response in [
                "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
                "HTTP/1.1 206 Partial Content\r\nContent-Length: 5\r\nConnection: close\r\n\r\n56789".to_string(),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 1024];
                loop {
                    let read = stream.read(&mut chunk).unwrap();
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&chunk[..read]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                let request = String::from_utf8_lossy(&request);
                assert!(request.to_ascii_lowercase().contains("range: bytes=5-9"));
                stream.write_all(response.as_bytes()).unwrap();
            }
        });

        let scratch = std::env::temp_dir().join(format!(
            "fluxrec-segment-rate-limit-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&scratch).unwrap();
        let segment = scratch.join("client.seg0");
        std::fs::write(&segment, b"01234").unwrap();
        let done = AtomicU64::new(5);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime
            .block_on(fetch_segment(
                &reqwest::Client::new(),
                &format!("http://{address}/client.zip"),
                0,
                9,
                &segment,
                &done,
                "test",
                &Arc::new(tokio::sync::Semaphore::new(4)),
            ))
            .unwrap();

        server.join().unwrap();
        assert_eq!(std::fs::read(&segment).unwrap(), b"0123456789");
        assert_eq!(done.load(Ordering::Relaxed), 10);
        let _ = std::fs::remove_dir_all(scratch);
    }
}
