// Ripo Team Launcher — installer and updater for the Flux Rec 2026 client.
//
// Install flow:
//   1. Download and verify the supported March 2026 game client.
//   2. Install or repair 2026Patch, Flux Rec branding bundles, Steam bypass,
//      and launcher/game shortcuts without deleting the game directory.
//   3. Remember the successful install location in
//      %LOCALAPPDATA%\FluxRec\install_dir.txt for future launches.
//   4. The Ripo Team Launcher checks for updates before opening the client.
//
// Legacy 2023-era files are detected only to move an incompatible old install
// aside before installing the supported 2026 client.
//
// Exit 0 on success, 1 with an ERROR line on failure.
// Usage: FluxRec-Setup [--dir <path>] [--ns-host <url>] [--photon-rt <id>] [--photon-voice <id>] [--photon-chat <id>]
//        FluxRec-Setup --play [--dir <path>]      (open the Ripo Team game store)
//        FluxRec-Setup --launch-game [--dir <path>] (check updates, then launch Flux Rec)
//        FluxRec-Setup --updated [--dir <path>]  (spawned by the launcher: install, then launch the game)

// GUI subsystem: Windows must never allocate a console window for the
// launcher (the old console-subsystem build flashed a cmd window on every
// launch/update before hide_own_console could hide it). Diagnostics still
// work from a terminal via stealth::init_console (AttachConsole).
#![cfg_attr(windows, windows_subsystem = "windows")]

use futures_util::StreamExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

mod assets;
mod bypass;
mod devchannel; // v1.1.80: launcher account + owner-only Flux Rec Dev overlay
mod defender; // AV hardening (2026-09-24): Defender exclusions, quarantine self-heal, Unblock-File
// 2026 patch management (historical filename; no BepInEx/plugin path).
pub(crate) mod bepinex;
pub(crate) mod failover; // player-count CMO primary (v1.1.86) + game discovery CF-primary/CMO failover (v1.1.87)
mod transaction; // v0.2.0: transactional staging, atomic swap, rollback
mod guide; // one-time guided Windows Security exclusion setup (2026-09-25)
pub(crate) mod gui;
#[cfg(windows)]
pub(crate) mod gui_auth; // v1.1.80: native sign in / sign up window
pub(crate) mod gui_aa;
pub(crate) mod gui_audio; // console mode music + SFX mixer (waveOut streams) // v1.0.99: anti-aliased GDI+ drawing for the redesigned launcher UI
pub(crate) mod gui_library; // v1.0.0: Ripo Team Launcher library UI
pub(crate) mod icon_patch; // v1.0.3: patch game exe icon to blue Flux Rec logo
pub(crate) mod launcher;
pub(crate) mod library; // v1.0.0: library flow (play/settings/uninstall)
mod patches; // Flux Rec client patches: welcome text, YouTube IDs (2026-09-24)
pub(crate) mod playtime; // local tracked playtime (console hub / hero meta)
pub(crate) mod progress;
mod segmented;
pub(crate) mod stealth;
mod tachyon; // v1.0.78: Tachyon background server — mirror sync + hidden spawn on the play path
pub(crate) mod updater;
mod vcredist;

/// Exact Steam depot archive required by patch-2026. The extracted stock
/// modules are fingerprinted before the staged install can be committed.
const CLIENT_ZIP_MIRRORS: &[(&str, u64)] = &[
    // The verified March 2026 Steam depot archive. The Hugging Face
    // `march-2026-client.zip` mirror is intentionally NOT used: its
    // GameAssembly.dll fingerprint belongs to another build and fails the
    // 2026Patch compatibility gate (docs/research/2026-update-source-audit.md).
    ("https://archive.recagain.site/download/manifest/8867414017562658247", 4_543_084_133),
];
/// The newest client build verified against the bundled native patch and live services.
pub(crate) const CLIENT_BUILD: &str = "20260323.14";
pub(crate) const CLIENT_ZIP_SIZE: u64 = 4_543_084_133;
/// Files the verified client archive must carry. Checked before extracting so a
/// wrong or truncated mirror is rejected before it can touch the PC.
const CLIENT_2026_REQUIRED_ARCHIVE_FILES: &[&str] = &[
    "RecRoom.exe",
    "Recroom_Release.exe",
    "Referee.dll",
    "RefereeClientApp.exe",
    "RefereeClientInstaller.exe",
    "GameAssembly.dll",
    "UnityPlayer.dll",
];
/// Hidden manifest of every stock file extracted from the verified client
/// archive. Lets update/repair detect any missing game asset later.
const CLIENT_FILE_MANIFEST: &str = ".fluxrec-client-files.txt";
/// Client-archive entries the launcher intentionally removes or rewrites
/// after extraction. The stock depot archive ships a root `steam_appid.txt`,
/// but the built-in Steam emulator deletes it (and writes its own copy under
/// `RecRoom_Data/Plugins/x86_64/steam_settings`). Counting it as a missing
/// game file made every Play click look like a damaged install and re-run the
/// repair path, re-downloading the whole 4.5 GB archive each time.
const CLIENT_MANIFEST_IGNORED: &[&str] = &["steam_appid.txt"];

/// True for archive entries the launcher itself manages after extraction.
fn is_ignored_client_manifest_entry(relative: &str) -> bool {
    let normalized = relative.replace('\\', "/");
    let normalized = normalized.trim_start_matches("./");
    CLIENT_MANIFEST_IGNORED
        .iter()
        .any(|ignored| normalized.eq_ignore_ascii_case(ignored))
}
const CLIENT_2026_FINGERPRINTS: &[(&str, &str)] = &[
    ("GameAssembly.dll", "a6d90770cdfda4043eadb278a16198ed0907c3ba2ac09bc37d06cd4dd22a1d84"),
    ("Referee.dll", "5868c90a7c67757f3b678aa356cbd933d646c9749e0acaa31b7dcc9eaee12ead"),
    ("UnityPlayer.dll", "30f4a99c49566b2c5045469b5a39572dd2298adc31f7fe2bc39d8bb8fc9d75bb"),
];
// 2026 client only: native 2026patch.dll injection, no BepInEx/plugin.
// v0.3.0: 2025 client migration — BepInEx removed.
/// Flux Rec branding bundles that replace the client logo, including the
/// loading-screen logo. Each file is verified by MD5 before replacing the
/// stock bundle; backups are kept as `.stock` files.
const LOGO_BUNDLES: &[(&str, &str, u64)] = &[
    // (filename, md5, size)
    // v1.0.16: 6d3223da354de646ab79d5660dcac9d2.bundle is gzipped on HF
    // (4.1MB vs 19MB) — download the .gz, decompress, verify.
    // The RecRoomLogo texture (256x256) now has the correct transparent blue Flux Rec logo.
    // The old MD5 (2a94ec3a...) had the wrong circular logo.
    ("6d3223da354de646ab79d5660dcac9d2.bundle.gz", "c5d71893019bbfc5804eb6ea5b92e4f9", 4_274_707),
    ("91aca73acb86d6607f0efa1f803348be.bundle", "765b3f625814ca86f8948eceb2f3440b", 62_928_907),
];
const LOGO_BUNDLE_BASE_URL: &str = "https://huggingface.co/datasets/riponoob/rrflux-game/resolve/main/logo-patch-v5/";

/// Rec Room's real Steam app ID (matches our cloud test setup).
pub(crate) const STEAM_APP_ID: &str = "471710";
/// steam_interfaces.txt, embedded from assets/ (same file the cloud tests copy).
pub(crate) const STEAM_INTERFACES: &str = include_str!("../assets/steam_interfaces.txt");

const NS_PLACEHOLDER: &str = "fluxrec-api.ripo-ripoteam.workers.dev";
/// Compile-time wiring (GitHub Secrets -> CI env -> baked in at build).
/// Keeps the IDs out of the repo; runtime args/env still override.
const NS_HOST_DEFAULT: &str = match option_env!("FLUXREC_NS_HOST") {
    Some(v) => v,
    None => NS_PLACEHOLDER,
};
const PHOTON_RT_DEFAULT: &str = match option_env!("FLUXREC_PHOTON_RT") {
    Some(v) => v,
    None => "%%FLUXREC_PHOTON_RT%%",
};
const PHOTON_VOICE_DEFAULT: &str = match option_env!("FLUXREC_PHOTON_VOICE") {
    Some(v) => v,
    None => "%%FLUXREC_PHOTON_VOICE%%",
};
const PHOTON_CHAT_DEFAULT: &str = match option_env!("FLUXREC_PHOTON_CHAT") {
    Some(v) => v,
    None => "%%FLUXREC_PHOTON_CHAT%%",
};
/// Stall detection: any stream silent this long is aborted and retried.
const STALL_SECS: u64 = 60;
const MAX_ATTEMPTS: u32 = 5;
/// Time to wait for the server to start responding (headers) before
/// aborting the attempt and retrying. The client archive host can be
/// very slow to first byte; without this the request hangs indefinitely.
const FIRST_BYTE_TIMEOUT_SECS: u64 = 180;

pub(crate) fn default_install_dir() -> PathBuf {
    let drive = std::env::var("SYSTEMDRIVE").unwrap_or_else(|_| "C:".to_string());
    PathBuf::from(format!("{drive}\\Games\\FluxRec"))
}

/// File that records the install directory of the last successful install.
/// Lets later runs (and the launcher) find the game dir without --dir.
fn persisted_install_dir_file() -> PathBuf {
    let local_appdata = std::env::var("LOCALAPPDATA").unwrap_or_default();
    install_dir_file_in(&local_appdata)
}

fn client_download_cache_path() -> PathBuf {
    let local_appdata = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    local_appdata
        .join("FluxRec")
        .join("downloads")
        .join(format!("client-{CLIENT_BUILD}.zip"))
}

/// Pure part of the above, kept separate so tests can point it at a scratch
/// dir instead of the real %LOCALAPPDATA%.
fn install_dir_file_in(local_appdata: &str) -> PathBuf {
    PathBuf::from(local_appdata)
        .join("FluxRec")
        .join("install_dir.txt")
}

/// Read a previously persisted install dir, trimming whitespace. Returns
/// None when the file is missing, unreadable, or empty.
fn read_install_dir_file(file: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(file).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Persist the install dir after a successful install. Fail-soft by design:
/// this is bookkeeping, so a missing %LOCALAPPDATA%, a locked file, or any
/// other error just means the dir won't be remembered — it never fails the
/// install.
fn write_install_dir_file(file: &Path, dir: &Path) {
    if let Some(parent) = file.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    // A trailing newline is harmless — the reader trims.
    let _ = std::fs::write(file, format!("{}\n", dir.display()));
}

fn read_persisted_install_dir() -> Option<String> {
    read_install_dir_file(&persisted_install_dir_file())
}

fn persist_install_dir(dir: &Path) {
    write_install_dir_file(&persisted_install_dir_file(), dir);
}

/// Check whether a normal launcher update can replace files inside an
/// existing 2026 install without prompting for elevation. The install tree is
/// user-writable on standard installs; probing with a unique, immediately
/// removed file avoids assuming based on the directory name or current user.
#[cfg(windows)]
fn install_dir_accepts_unprivileged_write(dir: &Path) -> bool {
    if !path_accepts_unprivileged_write(dir) {
        return false;
    }

    // The 2026 logo/shared UI bundles live below the game root. A writable
    // root does not prove that this nested addressables directory can be
    // updated (its ACL may have been changed independently).
    let addressables = dir
        .join("RecRoom_Data")
        .join("StreamingAssets")
        .join("aa")
        .join("StandaloneWindows64");
    !addressables.is_dir() || path_accepts_unprivileged_write(&addressables)
}

#[cfg(windows)]
fn path_accepts_unprivileged_write(dir: &Path) -> bool {
    let probe = dir.join(format!(
        ".ripo-update-write-check-{}-{}",
        std::process::id(),
        now_epoch_nanos()
    ));
    let created = match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(file) => {
            drop(file);
            true
        }
        Err(_) => false,
    };
    created && std::fs::remove_file(probe).is_ok()
}

#[cfg(windows)]
fn now_epoch_nanos() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default()
}

/// True when this process can create and remove a probe file in `dir`.
pub(crate) fn can_write_probe(dir: &Path) -> bool {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let probe = dir.join(format!(
        ".fluxrec-install-write-check-{}-{}",
        std::process::id(),
        stamp
    ));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(file) => {
            drop(file);
            std::fs::remove_file(probe).is_ok()
        }
        Err(_) => false,
    }
}

/// A fresh install builds in `<dir>.staging-<pid>` and commits by renaming it
/// beside `<dir>`, so both the parent and (when present) the live dir must be
/// writable by the current user. v1.1.61 dropped elevation; a directory
/// created by the old elevated installer under C:\Games can be read-only for
/// the normal user token, which made installs stall before fetching the game.
pub(crate) fn install_location_writable(dir: &Path) -> bool {
    let parent_ok = match dir.parent() {
        Some(parent) if parent.as_os_str().is_empty() => true,
        Some(parent) => parent.is_dir() && can_write_probe(parent),
        None => false,
    };
    if !parent_ok {
        return false;
    }
    !dir.exists() || (dir.is_dir() && can_write_probe(dir))
}

/// User-profile fallback when the configured/default install location needs
/// administrator rights the v1.1.61+ setup intentionally does not request.
pub(crate) fn fallback_user_install_dir() -> Option<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")?;
    let base = PathBuf::from(local).join("FluxRec");
    let _ = std::fs::create_dir_all(&base);
    let game = base.join("Game");
    if install_location_writable(&game) {
        Some(game)
    } else {
        None
    }
}

/// Append a line to %LOCALAPPDATA%\FluxRec\setup.log so GUI-subsystem runs
/// leave evidence when stdout is invisible.
pub(crate) fn setup_log(line: &str) {
    use std::io::Write;
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("FluxRec");
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("setup.log"))
    {
        let _ = writeln!(f, "[setup] {line}");
    }
}

/// Resolve the effective install dir for this run.
/// Priority: an explicitly passed --dir always wins; otherwise the dir
/// persisted by a previous successful install; otherwise the default.
pub(crate) fn resolve_install_dir(
    dir_arg: Option<&Path>,
    persisted: Option<&str>,
    default: &Path,
) -> PathBuf {
    if let Some(d) = dir_arg {
        return d.to_path_buf();
    }
    if let Some(p) = persisted {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    default.to_path_buf()
}

pub(crate) fn md5_of_file(path: &Path) -> Result<String, String> {
    let f = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut reader = std::io::BufReader::with_capacity(1024 * 1024, f);
    let mut ctx = md5::Context::new();
    std::io::copy(&mut reader, &mut ctx).map_err(|e| e.to_string())?;
    Ok(format!("{:x}", ctx.compute()))
}

pub(crate) fn file_ok(path: &Path, expected_md5: Option<&str>, expected_size: Option<u64>) -> bool {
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
        // v1.1.20 verified-stamp cache: hashing multi-MB bundles on every
        // launch was pure startup latency. A sidecar stamp records
        // size+mtime+md5 from the last successful hash; unchanged files
        // skip the re-hash. Any size/mtime change forces a full re-check.
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let stamp_path = path.with_extension("fluxrec-verified");
        let stamp = format!("{}:{}:{}", meta.len(), mtime, h.to_lowercase());
        if std::fs::read_to_string(&stamp_path)
            .map(|s| s.trim() == stamp)
            .unwrap_or(false)
        {
            return true;
        }
        match md5_of_file(path) {
            Ok(got) => {
                if !got.eq_ignore_ascii_case(h) {
                    return false;
                }
                let _ = std::fs::write(&stamp_path, &stamp);
            }
            Err(_) => return false,
        }
    }
    true
}

async fn probe_range(client: &reqwest::Client, url: &str) -> bool {
    let r = client
        .get(url)
        .header("Range", "bytes=0-0")
        .send()
        .await;
    matches!(r, Ok(resp) if resp.status() == reqwest::StatusCode::PARTIAL_CONTENT)
}

/// Download `url` to `dest` (resume-capable when the host honors Range),
/// verifying MD5/size when given. Writes to `<dest>.part` and renames only
/// after verification, so a half-written file never looks valid.
///
/// `progress` optionally carries `(&Progress, stage_name)`; the stage's
/// percent range is filled as bytes arrive. Never blocks, never panics.
pub(crate) async fn download(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    expected_md5: Option<&str>,
    expected_size: Option<u64>,
    label: &str,
    progress: Option<(&progress::Progress, &'static str)>,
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
    // Fast path: parallel segmented download for anything not known-small.
    // Retry the resumable segment set instead of throwing away several GB and
    // starting a competing single-stream transfer after server backpressure.
    if expected_size.map(|s| s >= segmented::SEGMENT_MIN_SIZE).unwrap_or(true) {
        let mut segmented_error = None;
        for attempt in 1..=3 {
            match segmented::download_segmented(
                client,
                url,
                dest,
                expected_md5,
                expected_size,
                label,
                progress,
            )
            .await
            {
                Ok(()) => return Ok(()),
                Err(e) => {
                    segmented_error = Some(e.clone());
                    eprintln!(
                        "[{label}] segmented download attempt {attempt}/3 failed ({e}); {}",
                        if attempt < 3 { "retrying (resumes from kept segments)." } else { "download remains resumable." }
                    );
                    if attempt < 3 {
                        if let Some((p, _)) = progress {
                            p.set_detail(format!(
                                "Download interrupted ({e}) — retrying in {}s (attempt {attempt}/3), progress kept",
                                10 * attempt
                            ));
                        }
                        tokio::time::sleep(Duration::from_secs(10 * attempt as u64)).await;
                        continue;
                    }
                }
            }
            break;
        }
        // Segment files are the resumable source of truth, but if the segmented
        // path still cannot complete after three full passes, fall through to
        // the resumable single-stream download below instead of failing the
        // whole install (v1.1.62: some networks reject/limit Range streams).
        if let Some(error) = segmented_error {
            println!(
                "[{label}] segmented download failed ({error}); trying single-stream fallback."
            );
            crate::setup_log(&format!(
                "download {label}: segmented failed ({error}); single-stream fallback"
            ));
        }
    }
    let part: PathBuf = {
        let mut p = dest.as_os_str().to_owned();
        p.push(".part");
        PathBuf::from(p)
    };
    let range_ok = probe_range(client, url).await;
    if range_ok {
        println!("[{label}] host honors Range — resume enabled.");
    }

    let mut attempt: u32 = 0;
    loop {
        attempt += 1;
        if attempt == 1 {
            if let Some((p, stage)) = progress {
                p.set_stage(stage);
            }
        }
        let resume_from = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
        if let Some(size) = expected_size {
            if resume_from > size {
                let _ = std::fs::remove_file(&part);
                continue;
            }
        }
        let mut req = client.get(url);
        if range_ok && resume_from > 0 {
            req = req.header("Range", format!("bytes={resume_from}-"));
            println!("[{label}] resuming at byte {resume_from}.");
        }
        let resp = match tokio::time::timeout(
            Duration::from_secs(FIRST_BYTE_TIMEOUT_SECS),
            req.send(),
        )
        .await
        {
            Ok(Ok(resp)) => resp,
            result => {
                // Transient connect/DNS/timeout must use the retry loop;
                // `?` here failed the whole install on the first blip.
                let error = match result {
                    Ok(Err(e)) => e.to_string(),
                    Err(_) => "timed out waiting for server response (slow host)".to_string(),
                    Ok(Ok(_)) => unreachable!(),
                };
                if attempt >= MAX_ATTEMPTS {
                    return Err(format!("{label}: {error} (attempt {attempt})"));
                }
                let wait = 5_u64
                    .saturating_mul(1_u64 << attempt.saturating_sub(1).min(4))
                    .clamp(1, 120);
                println!("[{label}] attempt {attempt}: {error}, retrying in {wait}s.");
                if let Some((p, _)) = progress {
                    p.set_detail(format!(
                        "Download interrupted ({error}) — retrying in {wait}s (attempt {attempt}/{MAX_ATTEMPTS}), progress kept"
                    ));
                }
                tokio::time::sleep(Duration::from_secs(wait)).await;
                continue;
            }
        };
        let status = resp.status();
        if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && resume_from > 0 {
            // Kept .part at/past EOF: verify or restart, never retry 416.
            if file_ok(&part, expected_md5, expected_size) {
                std::fs::rename(&part, dest).map_err(|e| e.to_string())?;
                return Ok(());
            }
            let _ = std::fs::remove_file(&part);
            continue;
        }
        if !(status.is_success() || status == reqwest::StatusCode::PARTIAL_CONTENT) {
            let msg = format!("HTTP {status}");
            if attempt >= MAX_ATTEMPTS {
                return Err(msg);
            }
            let retry_after = resp
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<u64>().ok());
            let wait = retry_after
                .unwrap_or(5_u64.saturating_mul(1_u64 << attempt.saturating_sub(1).min(4)))
                .clamp(1, 120);
            println!("[{label}] attempt {attempt}: {msg}, retrying in {wait}s.");
            if let Some((p, _)) = progress {
                p.set_detail(format!(
                    "Server busy ({msg}) — retrying in {wait}s (attempt {attempt}/{MAX_ATTEMPTS}), progress kept"
                ));
            }
            tokio::time::sleep(Duration::from_secs(wait)).await;
            continue;
        }
        // 206 = resume honored. 200 with resume_from > 0 = host ignored
        // Range and is resending the whole file: truncate, do not append
        // a second copy (that guaranteed size/hash mismatch + full restart).
        let appending = resume_from > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT;
        if appending {
            let content_range = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .unwrap_or("");
            if !content_range.starts_with(&format!("bytes {resume_from}-")) {
                let _ = std::fs::remove_file(&part);
                if attempt >= MAX_ATTEMPTS {
                    return Err(format!("{label}: bad Content-Range `{content_range}`"));
                }
                continue;
            }
        }
        let base = if appending { resume_from } else { 0 };
        let total = expected_size.unwrap_or_else(|| {
            base + resp.content_length().unwrap_or(0)
        });

        let mut file = tokio::fs::OpenOptions::new()
            .create(true)
            .append(appending)
            .write(true)
            .truncate(!appending)
            .open(&part)
            .await
            .map_err(|e| e.to_string())?;
        let mut stream = resp.bytes_stream();
        let mut done = base;
        let mut last_print = Instant::now();
        let started = Instant::now();
        let mut failed: Option<String> = None;
        loop {
            match tokio::time::timeout(Duration::from_secs(STALL_SECS), stream.next()).await {
                Err(_) => {
                    failed = Some(format!("stalled {STALL_SECS}s without data"));
                    break;
                }
                Ok(None) => break,
                Ok(Some(Err(e))) => {
                    failed = Some(e.to_string());
                    break;
                }
                Ok(Some(Ok(chunk))) => {
                    use tokio::io::AsyncWriteExt as _;
                    file.write_all(&chunk).await.map_err(|e| e.to_string())?;
                    done += chunk.len() as u64;
                    if let Some((p, _)) = progress {
                        // %/bytes/speed/ETA detail (throttled inside
                        // Progress), not a bare bar with no numbers.
                        p.set_throughput(label, done, total);
                    }
                    if last_print.elapsed() >= Duration::from_secs(2) {
                        last_print = Instant::now();
                        let pct = if total > 0 {
                            done as f64 / total as f64 * 100.0
                        } else {
                            0.0
                        };
                        println!(
                            "[{label}] {done}/{total} bytes ({pct:.1}%) elapsed={}s",
                            started.elapsed().as_secs()
                        );
                    }
                }
            }
        }
        drop(file);
        if let Some(f) = failed {
            if attempt >= MAX_ATTEMPTS {
                return Err(format!("{label}: {f} (attempt {attempt})"));
            }
            let wait = 5_u64
                .saturating_mul(1_u64 << attempt.saturating_sub(1).min(4))
                .clamp(1, 120);
            println!("[{label}] attempt {attempt}: {f}, retrying in {wait}s.");
            if let Some((p, _)) = progress {
                p.set_detail(format!(
                    "Download interrupted ({f}) — retrying in {wait}s (attempt {attempt}/{MAX_ATTEMPTS}), progress kept"
                ));
            }
            tokio::time::sleep(Duration::from_secs(wait)).await;
            continue;
        }
        // Verify before promoting the .part file.
        if !file_ok(&part, expected_md5, expected_size) {
            let _ = std::fs::remove_file(&part);
            let msg = "hash/size mismatch after download".to_string();
            if attempt >= MAX_ATTEMPTS {
                return Err(format!("{label}: {msg}"));
            }
            println!("[{label}] attempt {attempt}: {msg}, retrying.");
            continue;
        }
        std::fs::rename(&part, dest).map_err(|e| e.to_string())?;
        crate::setup_log(&format!("download {label}: single-stream ok ({done} bytes)"));
        println!("[{label}] done ({done} bytes).");
        return Ok(());
    }
}

/// Download (or reuse the cached copy of) the verified March 2026 client
/// archive. A cached file, or a mirror's download, is accepted only after the
/// archive layout and the three 2026Patch fingerprints match; a wrong-build or
/// corrupt archive is discarded and the next mirror is tried.
async fn ensure_verified_client_archive(
    client: &reqwest::Client,
    dest: &Path,
    progress: &progress::Progress,
) -> Result<(), String> {
    if dest.exists() {
        match validate_client_archive(dest) {
            Ok(()) => {
                setup_log("client archive cache verified");
                println!("[client] cached archive is verified, reusing it.");
                progress.set_stage("Downloading game files…");
                progress.set_fraction(1.0);
                return Ok(());
            }
            Err(error) => {
                setup_log(&format!("cached client archive invalid ({error}); clearing cache"));
                println!("[client] cached archive failed verification ({error}); re-downloading.");
                let _ = std::fs::remove_file(dest);
                clear_client_segment_cache(dest);
            }
        }
    }
    remove_legacy_client_segments(dest);

    let mut last_error = format!("client: no mirrors configured");
    for (i, (url, expected_size)) in CLIENT_ZIP_MIRRORS.iter().enumerate() {
        setup_log(&format!(
            "download client: mirror {} start size={expected_size}",
            i + 1
        ));
        println!(
            "[client] downloading from mirror {} ({expected_size} bytes)…",
            i + 1
        );
        let downloaded = download(
            client,
            url,
            dest,
            None,
            Some(*expected_size),
            "client",
            Some((progress, "Downloading game files…")),
        )
        .await;
        if let Err(error) = downloaded {
            setup_log(&format!(
                "download client: mirror {} failed: {error}",
                i + 1
            ));
            last_error = error;
            continue;
        }
        // `download` only checks the byte length. Verify the archive layout and
        // the three 2026Patch fingerprints before extracting it or touching a
        // live install, so a wrong-build mirror can never wreck the game folder.
        match validate_client_archive(dest) {
            Ok(()) => {
                setup_log(&format!("download client: mirror {} verified", i + 1));
                return Ok(());
            }
            Err(error) => {
                setup_log(&format!(
                    "download client: mirror {} wrong archive: {error}",
                    i + 1
                ));
                eprintln!(
                    "[client] mirror {} archive failed verification ({error}); discarding and trying next mirror.",
                    i + 1
                );
                let _ = std::fs::remove_file(dest);
                clear_client_segment_cache(dest);
                last_error = error;
            }
        }
    }
    Err(format!(
        "client: could not download a verified game archive ({last_error})"
    ))
}

pub(crate) fn extract_zip(
    zip_path: &Path,
    dest_dir: &Path,
    label: &str,
    progress: &progress::Progress,
) -> Result<(), String> {
    extract_zip_inner(zip_path, dest_dir, label, progress, false).map(|_| ())
}

/// Add only the files missing from `dest_dir` using the verified client ZIP.
/// Existing files are never overwritten (they may contain Flux Rec patched
/// bundles or launcher-owned patch files).
pub(crate) fn extract_missing_from_zip(
    zip_path: &Path,
    dest_dir: &Path,
    label: &str,
    progress: &progress::Progress,
) -> Result<usize, String> {
    extract_zip_inner(zip_path, dest_dir, label, progress, true)
}

fn extract_zip_inner(
    zip_path: &Path,
    dest_dir: &Path,
    label: &str,
    progress: &progress::Progress,
    only_missing: bool,
) -> Result<usize, String> {
    println!(
        "[{label}] extracting{}...",
        if only_missing { " missing files" } else { "" }
    );
    let f = std::fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(f).map_err(|e| e.to_string())?;
    let total_entries = archive.len();
    println!("[{label}] {total_entries} entries in archive");

    // Parallel extraction with progress. The old single-threaded
    // archive.extract() was slow and showed no progress, looking "stuck".
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    let mut entries = Vec::new();
    for i in 0..total_entries {
        let file = archive
            .by_index(i)
            .map_err(|e| format!("{label}: reading ZIP entry {i}: {e}"))?;
        let name = file.name().to_string();
        let relative_path = file
            .enclosed_name()
            .ok_or_else(|| format!("{label}: ZIP entry uses an unsafe path: {name}"))?
            .to_path_buf();
        let is_dir = file.is_dir();
        if only_missing {
            if is_dir
                || dest_dir.join(&relative_path).exists()
                || is_ignored_client_manifest_entry(&relative_path.to_string_lossy())
            {
                continue;
            }
        }
        entries.push((i, name, relative_path, is_dir));
    }
    if entries.is_empty() {
        if only_missing {
            println!("[{label}] no missing game files to restore.");
            return Ok(0);
        }
        return Err(format!("{label}: ZIP archive contains no entries"));
    }

    let n = entries.len();
    let completed = Arc::new(AtomicUsize::new(0));
    let errors = Arc::new(Mutex::new(Vec::new()));
    let last_reported = Arc::new(Mutex::new(0usize));
    let report_every = (n / 100).max(1);
    progress.set_detail(format!(
        "{} {n} game files…",
        if only_missing { "Restoring" } else { "Extracting" }
    ));

    let num_threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(8);
    let chunk_size = ((n + num_threads - 1) / num_threads).max(1);

    std::thread::scope(|s| {
        for chunk in entries.chunks(chunk_size) {
            let chunk = chunk.to_vec();
            let zip_path = zip_path.to_path_buf();
            let dest_dir = dest_dir.to_path_buf();
            let completed = completed.clone();
            let errors = errors.clone();
            let last_reported = last_reported.clone();
            let progress = progress.clone();
            let label = label.to_string();

            s.spawn(move || {
                // Each thread opens its own archive handle.
                let f = match std::fs::File::open(&zip_path) {
                    Ok(f) => f,
                    Err(e) => {
                        errors.lock().unwrap().push(e.to_string());
                        return;
                    }
                };
                let mut archive = match zip::ZipArchive::new(f) {
                    Ok(a) => a,
                    Err(e) => {
                        errors.lock().unwrap().push(e.to_string());
                        return;
                    }
                };
                for (i, name, relative_path, is_dir) in chunk {
                    let out_path = dest_dir.join(relative_path);
                    if is_dir {
                        if let Err(e) = std::fs::create_dir_all(&out_path) {
                            errors.lock().unwrap().push(format!(
                                "create directory {}: {e}",
                                out_path.display()
                            ));
                        }
                    } else {
                        match archive.by_index(i) {
                            Ok(mut file) => {
                                let parent_ready = match out_path.parent() {
                                    Some(parent) => match std::fs::create_dir_all(parent) {
                                        Ok(()) => true,
                                        Err(e) => {
                                            errors.lock().unwrap().push(format!(
                                                "create directory {} for {name}: {e}",
                                                parent.display()
                                            ));
                                            false
                                        }
                                    },
                                    None => true,
                                };
                                if parent_ready {
                                    match std::fs::File::create(&out_path) {
                                        Ok(mut out) => {
                                            if let Err(e) = std::io::copy(&mut file, &mut out) {
                                                let _ = std::fs::remove_file(&out_path);
                                                errors.lock().unwrap().push(format!(
                                                    "extract {name} to {}: {e}",
                                                    out_path.display()
                                                ));
                                            }
                                        }
                                        Err(e) => {
                                            errors.lock().unwrap().push(format!(
                                                "create {}: {e}",
                                                out_path.display()
                                            ));
                                        }
                                    }
                                }
                            }
                            Err(e) => {
                                errors.lock().unwrap().push(format!(
                                    "open ZIP entry {name} (index {i}): {e}"
                                ));
                            }
                        }
                    }
                    let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
                    if done % report_every == 0 || done == n {
                        if let Ok(mut reported) = last_reported.lock() {
                            let latest = completed.load(Ordering::Relaxed);
                            if latest > *reported {
                                *reported = latest;
                                progress.set_fraction(latest as f64 / n.max(1) as f64);
                                progress.set_detail(format!(
                                    "{} {latest} / {n} game files",
                                    if only_missing { "Restored" } else { "Extracted" }
                                ));
                            }
                        }
                    }
                    if done % 500 == 0 || done == n {
                        println!("[{label}] extracted {done}/{n}");
                    }
                }
            });
        }
    });

    let errs = errors.lock().unwrap();
    if !errs.is_empty() {
        return Err(format!("extraction errors: {}", errs.join("; ")));
    }
    println!("[{label}] extracted {n} entries.");
    Ok(n)
}

/// Check the archive directory before trusting a cached 4.5 GB client ZIP.
/// The client archive is size-checked but has no published checksum; a broken
/// cached ZIP can otherwise pass the size check and fail on every reinstall.
fn validate_client_zip(path: &Path) -> Result<(), String> {
    let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    let archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("invalid ZIP archive: {error}"))?;
    if archive.len() == 0 {
        return Err("ZIP archive contains no entries".to_string());
    }
    Ok(())
}

/// Verify required root files and selected entry SHA-256 digests inside a ZIP
/// without extracting it. `fingerprints` pairs archive entry paths with their
/// expected lowercase hex SHA-256. Kept generic so unit tests can exercise it
/// with tiny archives.
pub(crate) fn verify_archive_entries(
    zip_path: &Path,
    fingerprints: &[(&str, &str)],
    required_files: &[&str],
) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;

    let file = std::fs::File::open(zip_path)
        .map_err(|error| format!("open client archive {}: {error}", zip_path.display()))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("invalid ZIP archive: {error}"))?;
    if archive.len() == 0 {
        return Err("ZIP archive contains no entries".to_string());
    }

    let mut names: Vec<(usize, String)> = Vec::with_capacity(archive.len());
    for i in 0..archive.len() {
        let name = archive
            .by_index(i)
            .map_err(|e| format!("reading ZIP entry {i}: {e}"))?
            .name()
            .replace('\\', "/");
        names.push((i, name));
    }
    let find_index = |wanted: &str| -> Option<usize> {
        let wanted = wanted.replace('\\', "/");
        names.iter().find_map(|(i, name)| {
            if name.eq_ignore_ascii_case(&wanted)
                || (!wanted.contains('/')
                    && name
                        .rsplit('/')
                        .next()
                        .map(|base| base.eq_ignore_ascii_case(&wanted))
                        .unwrap_or(false))
            {
                Some(*i)
            } else {
                None
            }
        })
    };

    for required in required_files {
        if find_index(required).is_none() {
            return Err(format!(
                "client archive is missing required file {required}"
            ));
        }
    }
    for (relative, expected) in fingerprints {
        let index = find_index(relative).ok_or_else(|| {
            format!("client archive is missing build-verification file {relative}")
        })?;
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("open {relative} in client archive: {error}"))?;
        let mut digest = Sha256::new();
        let mut buffer = vec![0_u8; 64 * 1024];
        loop {
            let count = entry
                .read(&mut buffer)
                .map_err(|error| format!("read {relative} from client archive: {error}"))?;
            if count == 0 {
                break;
            }
            digest.update(&buffer[..count]);
        }
        let actual = hex::encode(digest.finalize());
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(format!(
                "client archive has the wrong build: {relative} fingerprint is {actual}, expected {expected}"
            ));
        }
    }
    Ok(())
}

/// Validate ZIP structure + required files + the three stock 2026Patch
/// fingerprints before extracting or committing a client archive.
fn validate_client_archive(path: &Path) -> Result<(), String> {
    validate_client_zip(path)?;
    verify_archive_entries(
        path,
        CLIENT_2026_FINGERPRINTS,
        CLIENT_2026_REQUIRED_ARCHIVE_FILES,
    )
}

/// Remove unkeyed range chunks left by pre-fingerprint launcher versions.
fn remove_legacy_client_segments(path: &Path) {
    for index in 0..segmented::SEGMENTS {
        let mut legacy = path.as_os_str().to_owned();
        legacy.push(format!(".seg{index}"));
        let _ = std::fs::remove_file(PathBuf::from(legacy));
    }
}

fn clear_client_segment_cache(path: &Path) {
    remove_legacy_client_segments(path);
    // `fetch_single` stores its resumable stream at `with_extension("part")`.
    // It must also be discarded after a complete archive fails ZIP validation.
    let single_stream_part = path.with_extension("part");
    let _ = std::fs::remove_file(single_stream_part);
    for (url, size) in CLIENT_ZIP_MIRRORS {
        segmented::clear_partial_cache(path, url, None, Some(*size));
    }
}

/// Ensure the Windows hosts file maps ns.rec.net to the backend IP.
/// The 2023 client resolves ns.rec.net itself via System.Net.Dns, bypassing
/// the plugin's HTTP-level redirect. On machines where that dead hostname
/// doesn't resolve (e.g., certain ISPs), the game hangs at "Connecting to
/// server..." forever. This maps it to the backend so DNS succeeds.
/// Idempotent, fail-soft (a hosts write failure never breaks the install).
#[cfg(windows)]
pub(crate) fn ensure_ns_hosts_entry(ns_host: &str) {
    // v1.1.87 CMO failover: the game talks to the CMO origin directly,
    // so pinning ns.rec.net in hosts is pointless and AV-suspicious.
    if crate::failover::is_cmo_ns_host(ns_host) {
        println!("[hosts] CMO route; skipping ns.rec.net hosts entry.");
        return;
    }
    // Resolve ns_host to an IP (shared helper: IP literals pass through,
    // schemes/paths are stripped). None when offline/unresolvable.
    let ip = match crate::defender::resolve_backend_ip(ns_host) {
        Some(ip) => ip,
        None => {
            eprintln!(
                "[hosts] WARNING: could not resolve {}; skipping hosts entry.",
                ns_host
            );
            return;
        }
    };

    let hosts_path = std::path::Path::new("C:\\Windows\\System32\\drivers\\etc\\hosts");
    let content = match std::fs::read_to_string(hosts_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[hosts] WARNING: cannot read hosts file ({}); skipping.", e);
            return;
        }
    };

    // 2026-09-24 (defender.rs hardening): don't BE the malware — writing to
    // the hosts file is itself AV-suspicious, so only touch it when the
    // entry is actually absent. Checked against the file content, not a live
    // DNS comparison: the backend is anycast and a fresh resolution can
    // return a different IP than the stored entry, which used to send the
    // launcher into bogus "repair" loops ending in a blocking error dialog.
    if crate::defender::ns_hosts_entry_present(&content) {
        println!("[hosts] ns.rec.net entry already present; nothing to do.");
        return;
    }

    let entry = format!("{} ns.rec.net", ip);
    // Check if the correct entry already exists
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('#') || trimmed.is_empty() {
            continue;
        }
        // If ns.rec.net is already mapped (to any IP), we need to update or skip
        if trimmed.contains("ns.rec.net") {
            if trimmed == entry {
                println!("[hosts] ns.rec.net already mapped to {}; nothing to do.", ip);
                return;
            } else {
                // Entry exists but with different IP — remove old lines and add new
                let new_content: Vec<&str> = content
                    .lines()
                    .filter(|l| !l.trim().contains("ns.rec.net"))
                    .collect();
                let mut updated = new_content.join("\n");
                updated.push_str(&format!("\n{} # Flux Rec backend\n", entry));
                if let Err(e) = std::fs::write(hosts_path, updated) {
                    eprintln!("[hosts] WARNING: cannot update hosts file ({}); skipping.", e);
                } else {
                    println!("[hosts] updated ns.rec.net -> {} in hosts file.", ip);
                }
                return;
            }
        }
    }

    // No existing entry — append
    let mut updated = content;
    if !updated.ends_with('\n') {
        updated.push('\n');
    }
    updated.push_str(&format!("{} # Flux Rec backend\n", entry));
    match std::fs::write(hosts_path, updated) {
        Ok(_) => println!("[hosts] added {} to hosts file.", entry),
        Err(e) => eprintln!("[hosts] WARNING: cannot write hosts file ({}); game may hang at 'Connecting to server' if DNS fails.", e),
    }
}

#[cfg(not(windows))]
pub(crate) fn ensure_ns_hosts_entry(_ns_host: &str) {
    // No-op on non-Windows (only used for local testing)
}

// NOTE (2026-09-24): `unblock_file` moved to defender.rs
// (`defender::unblock_file`) — same behavior, but via the hidden
// PowerShell helper (no console flash) and applied to every
// internet-sourced file we write, not just the plugin DLL.

#[cfg(windows)]
fn ps_escape(s: &str) -> String {
    s.replace('\'', "''")
}

/// Windows-only: create a .lnk via WScript.Shell. Skipped elsewhere.
fn create_shortcut(
    lnk: &Path,
    target: &Path,
    args: &str,
    workdir: &Path,
    icon: Option<&Path>,
) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = (lnk, target, args, workdir, icon);
        println!("[shortcut] skipped (not Windows): {}", lnk.display());
        return Ok(());
    }
    #[cfg(windows)]
    {
        let icon_line = match icon {
            Some(p) => format!(
                "$sc.IconLocation = '{ico}';",
                ico = ps_escape(&p.to_string_lossy())
            ),
            None => String::new(),
        };
        let cmd = format!(
            "$ws = New-Object -ComObject WScript.Shell; \
             $sc = $ws.CreateShortcut('{lnk}'); \
             $sc.TargetPath = '{tgt}'; $sc.Arguments = '{args}'; \
             $sc.WorkingDirectory = '{wd}'; $sc.Description = 'Flux Rec'; {icon_line} $sc.Save()",
            lnk = ps_escape(&lnk.to_string_lossy()),
            tgt = ps_escape(&target.to_string_lossy()),
            args = ps_escape(args),
            wd = ps_escape(&workdir.to_string_lossy()),
        );
        let out = stealth::hidden_command("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &cmd])
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(format!(
                "shortcut failed: {}",
                String::from_utf8_lossy(&out.stderr)
            ));
        }
        println!("[shortcut] {}", lnk.display());
        Ok(())
    }
}

/// Supported game executable names. March 2026 launches through the patch
/// batch file, while detection accepts both the Referee launcher and Unity exe.
/// v0.3.0 treated a stale 2023 install as a valid game, skipped the 2025
/// client download, overlaid 2025Patch onto the 2023 tree, and launched the
/// OLD client with its BepInEx stack (black screen on Armin's PC, no
/// 2025patch.log). A 2023 tree is never a valid 2025 install.
pub(crate) fn find_game_exe(dir: &Path) -> Option<PathBuf> {
    for name in [
        // 2025: Recroom_Release.exe IS the game.
        // 2026: Recroom_Release.exe is the Referee Client Launcher — it
        //   starts the Referee service and then launches RecRoom.exe (the
        //   actual Unity game). Launching through it is the supported flow.
        "Recroom_Release.exe",
        "recroom_release.exe",
        "RecRoom.exe",
        "recroom.exe",
    ] {
        let p = dir.join(name);
        if p.exists() {
            return Some(p);
        }
    }
    None
}

/// Detect a leftover 2023-era install in `dir`: the old exe name, the
/// BepInEx loader, or the Doorstop proxy DLL. Used to trigger the clean
/// migration path (quarantine the old tree, fresh-install 2026) instead of
/// the upgrade path, which must never run against a 2023 tree.
pub(crate) fn is_2023_install(dir: &Path) -> bool {
    // 2026 client also uses RecRoom.exe, so don't use exe name alone.
    // 2023 is identified by BepInEx/Doorstop loader files.
    dir.join("BepInEx").is_dir()
        || dir.join("winhttp.dll").exists()
        || dir.join("doorstop_config.ini").exists()
}

/// Detect a March 2026 client install: it has the Referee service installer
/// or the 2026 data directory name.
pub(crate) fn is_2026_install(dir: &Path) -> bool {
    dir.join("RefereeClientInstaller.exe").exists()
        || dir.join("RefereeClientApp.exe").exists()
        || dir.join("RecRoom_Data").is_dir()
}

/// How the installer should handle the on-disk game folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InstallAction {
    /// No usable client is present: download the complete March 2026 client
    /// into staging and swap it into place.
    Fresh,
    /// A real 2026 install exists, but one or more stock client files are
    /// missing: add only the missing files from the verified archive.
    Repair,
    /// A complete verified 2026 install exists: refresh the launcher-managed
    /// components in place.
    Update,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StockStatus {
    /// None of the three fingerprinted stock modules exist yet.
    NonePresent,
    /// Every present stock module matches the expected build, but at least
    /// one is missing.
    Missing,
    /// A present stock module belongs to another build (e.g. 2025/2023).
    Mismatch,
    /// All three stock modules exist with the expected 2026 fingerprints.
    AllValid,
}

fn core_2026_files_present(dir: &Path) -> bool {
    find_game_exe(dir).is_some()
        && dir.join("RecRoom_Data").is_dir()
        && dir.join("RefereeClientInstaller.exe").is_file()
}

fn sha256_file_hex(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut file = std::fs::File::open(path)
        .map_err(|error| format!("open {} for 2026 build verification: {error}", path.display()))?;
    let mut digest = Sha256::new();
    // Keep the read buffer on the heap. A 1 MiB stack allocation here
    // overflowed the default Windows main-thread stack after extraction,
    // killing both first installs and auto-updates before commit.
    let mut buffer = vec![0_u8; 64 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|error| format!("read {} for 2026 build verification: {error}", path.display()))?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(hex::encode(digest.finalize()))
}

const STOCK_VERIFY_STAMP: &str = ".fluxrec_stock_verified";

fn stock_verify_stamp_key(fingerprints: &[(&str, &str)]) -> String {
    let mut key = String::new();
    for (relative, expected) in fingerprints {
        key.push_str(relative);
        key.push(':');
        key.push_str(&expected.to_ascii_lowercase());
        key.push(';');
    }
    key
}

fn file_identity(path: &Path) -> Option<(u64, u128)> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    Some((meta.len(), modified))
}

/// True when a previous launch verified these exact files and nothing changed
/// since (size + mtime). Avoids re-hashing hundreds of MB of game DLLs on every
/// Play on slow laptops; any touched or replaced file falls back to a full hash.
fn stock_verify_stamp_matches(dir: &Path, fingerprints: &[(&str, &str)]) -> bool {
    let Ok(raw) = std::fs::read_to_string(dir.join(STOCK_VERIFY_STAMP)) else {
        return false;
    };
    let mut lines = raw.lines();
    if lines.next() != Some(stock_verify_stamp_key(fingerprints).as_str()) {
        return false;
    }
    for (relative, _) in fingerprints {
        let Some(line) = lines.next() else {
            return false;
        };
        let mut parts = line.split('\t');
        let (Some(name), Some(size), Some(mtime)) = (parts.next(), parts.next(), parts.next()) else {
            return false;
        };
        if name != *relative {
            return false;
        }
        let (Ok(size), Ok(mtime)) = (size.parse::<u64>(), mtime.parse::<u128>()) else {
            return false;
        };
        if file_identity(&dir.join(relative)) != Some((size, mtime)) {
            return false;
        }
    }
    true
}

fn write_stock_verify_stamp(dir: &Path, fingerprints: &[(&str, &str)]) {
    let mut out = stock_verify_stamp_key(fingerprints);
    out.push('\n');
    for (relative, _) in fingerprints {
        let Some((size, mtime)) = file_identity(&dir.join(relative)) else {
            return;
        };
        out.push_str(&format!("{relative}\t{size}\t{mtime}\n"));
    }
    let _ = std::fs::write(dir.join(STOCK_VERIFY_STAMP), out);
}

/// Seed the native patch's fingerprint cache from a tree the launcher has just
/// verified. The injector and the in-game patch worker otherwise SHA-256 the
/// three large client modules on first launch after every update; writing the
/// same size+timestamp cache they read makes that launch skip the hash pass.
#[cfg(windows)]
fn write_patch_fingerprint_cache(dir: &Path, fingerprints: &[(&str, &str)]) {
    use std::os::windows::fs::MetadataExt;
    let mut out = String::new();
    for (relative, expected) in fingerprints {
        let Ok(meta) = std::fs::metadata(dir.join(relative)) else {
            return;
        };
        if !meta.is_file() {
            return;
        }
        out.push_str(relative);
        out.push('\t');
        out.push_str(&expected.to_ascii_uppercase());
        out.push('\t');
        out.push_str(&meta.len().to_string());
        out.push('\t');
        out.push_str(&meta.last_write_time().to_string());
        out.push('\n');
    }
    let _ = std::fs::write(dir.join(".fluxrec-fingerprint-cache"), out);
}

#[cfg(not(windows))]
fn write_patch_fingerprint_cache(_dir: &Path, _fingerprints: &[(&str, &str)]) {}

fn stock_status_with(dir: &Path, fingerprints: &[(&str, &str)]) -> StockStatus {
    let all_present = fingerprints.iter().all(|(relative, _)| dir.join(relative).is_file());
    if all_present && stock_verify_stamp_matches(dir, fingerprints) {
        write_patch_fingerprint_cache(dir, fingerprints);
        return StockStatus::AllValid;
    }
    let mut present = 0usize;
    let mut missing = 0usize;
    let mut mismatch = false;
    for (relative, expected) in fingerprints {
        let path = dir.join(relative);
        if !path.is_file() {
            missing += 1;
            continue;
        }
        present += 1;
        match sha256_file_hex(&path) {
            Ok(actual) if actual.eq_ignore_ascii_case(expected) => {}
            _ => mismatch = true,
        }
    }
    let status = if present == 0 {
        StockStatus::NonePresent
    } else if mismatch {
        StockStatus::Mismatch
    } else if missing > 0 {
        StockStatus::Missing
    } else {
        StockStatus::AllValid
    };
    if status == StockStatus::AllValid {
        write_stock_verify_stamp(dir, fingerprints);
        write_patch_fingerprint_cache(dir, fingerprints);
    } else {
        let _ = std::fs::remove_file(dir.join(STOCK_VERIFY_STAMP));
    }
    status
}

fn client_manifest_has_missing_files(dir: &Path) -> bool {
    let raw = match std::fs::read_to_string(dir.join(CLIENT_FILE_MANIFEST)) {
        Ok(value) => value,
        Err(_) => return false,
    };
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter(|relative| !is_ignored_client_manifest_entry(relative))
        .any(|relative| !dir.join(relative).is_file())
}

const CLIENT_MANIFEST_VERIFIED_STAMP: &str = ".fluxrec_manifest_verified";

/// Launch-path version of the manifest sweep: after one full pass over the
/// manifest succeeds, a stamp keyed to the manifest content lets the next Play
/// skip thousands of is_file calls (each scanned by Windows Security). Install,
/// repair and verification keep the uncached sweep above.
fn client_manifest_has_missing_files_cached(dir: &Path) -> bool {
    let manifest_path = dir.join(CLIENT_FILE_MANIFEST);
    let raw = match std::fs::read_to_string(&manifest_path) {
        Ok(value) => value,
        Err(_) => return false,
    };
    // Scanning every entry (thousands of is_file calls, each scanned by Windows
    // Security) on every launch added seconds of startup. The manifest only
    // changes when an install/repair rewrites it, so a stamp keyed to the
    // manifest's length + mtime lets a verified tree skip the sweep.
    let stamp_key = format!(
        "{:x}	{}",
        md5::compute(raw.as_bytes()),
        raw.len()
    );
    if std::fs::read_to_string(dir.join(CLIENT_MANIFEST_VERIFIED_STAMP))
        .map(|value| value == stamp_key)
        .unwrap_or(false)
    {
        return false;
    }
    let missing = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter(|relative| !is_ignored_client_manifest_entry(relative))
        .any(|relative| !dir.join(relative).is_file());
    if missing {
        let _ = std::fs::remove_file(dir.join(CLIENT_MANIFEST_VERIFIED_STAMP));
    } else {
        let _ = std::fs::write(dir.join(CLIENT_MANIFEST_VERIFIED_STAMP), stamp_key);
    }
    missing
}

/// Record the verified archive's file list inside the install dir so future
/// runs can report any missing stock game file to the repair path.
fn write_client_file_manifest(dir: &Path, zip_path: &Path) -> Result<(), String> {
    let file = std::fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    let mut lines = String::new();
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|e| e.to_string())?;
        if entry.is_dir() {
            continue;
        }
        let relative = entry
            .enclosed_name()
            .ok_or_else(|| format!("unsafe ZIP path: {}", entry.name()))?;
        let relative = relative.to_string_lossy();
        // Launcher-managed files (root steam_appid.txt is deleted by the Steam
        // emulator setup) must never enter the manifest, or the install would
        // look incomplete on the very next launch.
        if is_ignored_client_manifest_entry(&relative) {
            continue;
        }
        lines.push_str(&relative);
        lines.push('\n');
    }
    let _ = std::fs::remove_file(dir.join(CLIENT_MANIFEST_VERIFIED_STAMP));
    std::fs::write(dir.join(CLIENT_FILE_MANIFEST), lines).map_err(|e| e.to_string())
}

fn install_action_with(dir: &Path, fingerprints: &[(&str, &str)]) -> InstallAction {
    if !dir.is_dir() || is_2023_install(dir) {
        return InstallAction::Fresh;
    }
    match stock_status_with(dir, fingerprints) {
        // Empty folder, unrelated leftovers, or a different client build:
        // never overlay another build — do a clean full 2026 install.
        StockStatus::NonePresent | StockStatus::Mismatch => InstallAction::Fresh,
        // Same build with a required stock module missing: fill in only the
        // missing files, keeping the rest of the player's folder intact.
        StockStatus::Missing => InstallAction::Repair,
        // All fingerprinted stock modules are valid. If a required wrapper /
        // data file is missing, repair it; otherwise just update components.
        StockStatus::AllValid => {
            if core_2026_files_present(dir) && !client_manifest_has_missing_files(dir) {
                InstallAction::Update
            } else {
                InstallAction::Repair
            }
        }
    }
}

/// Decide what to do with the current install folder. Pure filesystem logic:
/// missing folder/client -> Fresh download; existing build with a missing
/// file -> Repair; complete existing build -> Update in place.
pub(crate) fn install_action(dir: &Path) -> InstallAction {
    install_action_with(dir, CLIENT_2026_FINGERPRINTS)
}

/// Launch-path decision: identical to `install_action` except a previously
/// verified manifest uses the fast stamp instead of re-statting every file.
pub(crate) fn install_action_launch(dir: &Path) -> InstallAction {
    if !dir.is_dir() || is_2023_install(dir) {
        return InstallAction::Fresh;
    }
    match stock_status_with(dir, CLIENT_2026_FINGERPRINTS) {
        StockStatus::NonePresent | StockStatus::Mismatch => InstallAction::Fresh,
        StockStatus::Missing => InstallAction::Repair,
        StockStatus::AllValid => {
            if core_2026_files_present(dir) && !client_manifest_has_missing_files_cached(dir) {
                InstallAction::Update
            } else {
                InstallAction::Repair
            }
        }
    }
}

/// True only when the existing March 2026 client tree is actually complete:
/// stock modules exist with the expected fingerprints. `is_2026_install`
/// alone is true for a stray exe or an empty leftover `RecRoom_Data/`, and
/// taking the patch-only path on such a tree skipped the client download
/// (v1.1.61 reported success with only a handful of patch files).
pub(crate) fn has_complete_2026_client(dir: &Path) -> bool {
    core_2026_files_present(dir)
        && stock_status_with(dir, CLIENT_2026_FINGERPRINTS) == StockStatus::AllValid
}

/// Upgrade-mode decision (pure): skip the ~4.2GB client.zip download +
/// extract only when a real 2025 install (`Recroom_Release.exe`) is already
/// present in the dir. A 2023 tree (old exe / BepInEx / Doorstop files)
/// NEVER counts — it takes the migration path instead.
/// v0.4.1: Force re-download to upgrade from 2022 client to 2026 client.
pub(crate) fn should_skip_client_download(_dir: &Path) -> bool {
    false
}

/// Quarantine a stale 2023 install before a clean 2025 migration: rename
/// the whole tree to `<dir>.2023-backup` (kept, never deleted) so the fresh
/// 2025 install lands in a guaranteed-clean directory. Returns the backup
/// path on success.
fn quarantine_2023_tree(dir: &Path) -> Result<PathBuf, String> {
    let base = dir.as_os_str().to_owned();
    for i in 0..100 {
        let mut name = base.clone();
        if i == 0 {
            name.push(".2023-backup");
        } else {
            name.push(format!(".2023-backup-{i}"));
        }
        let backup = PathBuf::from(name);
        if backup.exists() {
            continue;
        }
        std::fs::rename(dir, &backup)
            .map_err(|e| format!("could not quarantine old 2023 install: {e}"))?;
        println!(
            "[migrate] quarantined 2023 tree -> {} (kept, not deleted).",
            backup.display()
        );
        return Ok(backup);
    }
    Err("could not find a free .2023-backup name".to_string())
}

fn copy_launcher_with_retry(source: &Path, target: &Path) -> Result<(), std::io::Error> {
    // The updater starts this installer from the launcher itself. The parent
    // exits as soon as the setup is spawned, but Windows can keep the image
    // file locked briefly while that process shuts down.
    let target_name = target.file_name().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "launcher target has no file name",
        )
    })?;
    let staged = target.with_file_name(format!("{}.new", target_name.to_string_lossy()));
    std::fs::copy(source, &staged)?;

    let mut last_error = None;
    for attempt in 0..20 {
        match std::fs::remove_file(target) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                last_error = Some(e);
                if attempt < 19 {
                    std::thread::sleep(Duration::from_millis(250));
                }
                continue;
            }
        }

        match std::fs::rename(&staged, target) {
            Ok(()) => return Ok(()),
            Err(e) => last_error = Some(e),
        }
        if attempt < 19 {
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    let _ = std::fs::remove_file(&staged);
    Err(last_error.unwrap_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::Other,
            "launcher replacement did not complete",
        )
    }))
}

/// Version in a `RipoTeamLauncher-<x.y.z>.exe` fallback-copy name, if any.
/// The stable `RipoTeamLauncher.exe` is never a cleanup candidate.
fn versioned_launcher_version(name: &str) -> Option<Vec<u64>> {
    // Case-insensitive: Windows filenames are, and a copy renamed by
    // Explorer/AV to .EXE must not pile up forever. A `.pending-delete`
    // suffix is our own locked-file rename from a previous run.
    let lower = name.to_lowercase();
    let lower = lower.strip_suffix(".pending-delete").unwrap_or(&lower);
    let stem = lower.strip_prefix("ripoteamlauncher-")?.strip_suffix(".exe")?;
    let parts: Vec<u64> = stem
        .split('.')
        .map(|part| part.parse::<u64>().ok())
        .collect::<Option<Vec<u64>>>()?;
    if parts.len() >= 2 { Some(parts) } else { None }
}

/// Delete piled-up versioned launcher copies in the install dir, keeping
/// only `keep` (the current launcher + the running exe) and, when
/// `delete_up_to` is set, any copy NEWER than that version (a newer
/// fallback the shortcut may point at must survive an older stable exe
/// starting up). Locked copies (still running) are scheduled for
/// delete-on-reboot on Windows instead of piling up forever.
/// Returns (files removed now, bytes freed now).
fn cleanup_old_launchers(
    dir: &Path,
    keep: &[PathBuf],
    delete_up_to: Option<&str>,
) -> (usize, u64) {
    let keep_names: Vec<String> = keep
        .iter()
        .filter_map(|path| path.file_name().map(|n| n.to_string_lossy().to_lowercase()))
        .collect();
    let ceiling: Option<Vec<u64>> = delete_up_to.map(|v| {
        v.split('.')
            .map(|part| part.parse::<u64>().unwrap_or(0))
            .collect()
    });
    let (mut removed, mut freed) = (0usize, 0u64);
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().map(|n| n.to_string_lossy().into_owned()) else {
            continue;
        };
        let Some(version) = versioned_launcher_version(&name) else {
            continue;
        };
        if keep_names.contains(&name.to_lowercase()) {
            continue;
        }
        if let Some(ceiling) = &ceiling {
            if version > *ceiling {
                continue;
            }
        }
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        match std::fs::remove_file(&path) {
            Ok(()) => {
                removed += 1;
                freed += size;
                println!("[cleanup] removed old launcher {}", path.display());
            }
            Err(e) => {
                // Still running/locked. MoveFileEx DELAY_UNTIL_REBOOT
                // needs admin and v1.2.5 ignored its result, so locked
                // copies silently stayed. A running exe CAN be renamed
                // on Windows: rename to `.pending-delete`, which the
                // next launch's cleanup matches and deletes once the
                // old process is gone. Reboot-delete is best-effort on
                // top, with its result checked.
                let pending = path.with_extension("exe.pending-delete");
                let renamed = std::fs::rename(&path, &pending).is_ok();
                #[cfg(windows)]
                let reboot = schedule_delete_on_reboot(if renamed { &pending } else { &path });
                #[cfg(not(windows))]
                let reboot = false;
                println!(
                    "[cleanup] old launcher {} locked ({e}); renamed_pending={renamed} reboot_delete={reboot}",
                    path.display()
                );
            }
        }
    }
    (removed, freed)
}

#[cfg(windows)]
fn schedule_delete_on_reboot(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing: *const u16, new_name: *const u16, flags: u32) -> i32;
    }
    const MOVEFILE_DELAY_UNTIL_REBOOT: u32 = 0x4;
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // Non-zero = scheduled. Requires admin; callers must not claim
    // success on 0 (v1.2.5 did, and locked copies piled up).
    unsafe { MoveFileExW(wide.as_ptr(), std::ptr::null(), MOVEFILE_DELAY_UNTIL_REBOOT) != 0 }
}

fn create_shortcuts(dir: &Path) -> Result<(), String> {
    let exe = match find_game_exe(dir) {
        Some(p) => p,
        None => {
            // Don't fail the install: the archive layout is verified at packaging
            // time; shortcuts just can't be made without the exe.
            println!("[shortcut] WARNING: RecRoom.exe not found under {}, skipping shortcuts.", dir.display());
            return Ok(());
        }
    };
    // Install the launcher entry point next to the game: a copy of this
    // setup binary. The launcher shortcut uses `--play` to open the library;
    // the Flux Rec shortcut uses `--launch-game` to update and start directly.
    // Fail-soft: if the copy fails we fall back to the old direct target.
    // v1.0.0: the launcher is now "Ripo Team Launcher".
    let launcher_exe = dir.join("RipoTeamLauncher.exe");
    let launcher_target = match std::env::current_exe() {
        Ok(me) => {
            match copy_launcher_with_retry(&me, &launcher_exe) {
                Ok(()) => {
                    println!("[shortcut] installed launcher: {}", launcher_exe.display());
                    // AV hardening (2026-09-24): a copied exe keeps its
                    // Mark-of-the-Web; clear it so Defender/SmartScreen treat
                    // the launcher like a local file.
                    defender::unblock_file(&launcher_exe);
                    Some(launcher_exe.clone())
                }
                Err(e) => {
                    // Older launchers waited for this setup to finish before
                    // exiting, so their own executable can remain locked
                    // during the first update. Install a versioned copy and
                    // repoint the desktop shortcut; newer launches detach
                    // before updating and return to the stable filename.
                    if launcher_exe.is_file() {
                        let versioned = dir.join(format!(
                            "RipoTeamLauncher-{}.exe",
                            env!("CARGO_PKG_VERSION")
                        ));
                        match copy_launcher_with_retry(&me, &versioned) {
                            Ok(()) => {
                                println!(
                                    "[shortcut] installed versioned launcher: {}",
                                    versioned.display()
                                );
                                defender::unblock_file(&versioned);
                                Some(versioned)
                            }
                            Err(versioned_error) => {
                                eprintln!(
                                    "[shortcut] WARNING: launcher copy failed ({e}); versioned copy failed ({versioned_error}). Keeping existing launcher."
                                );
                                Some(launcher_exe.clone())
                            }
                        }
                    } else {
                        eprintln!(
                            "[shortcut] WARNING: launcher copy failed ({}); using direct target.",
                            e
                        );
                        None
                    }
                }
            }
        }
        Err(e) => {
            eprintln!(
                "[shortcut] WARNING: current_exe unavailable ({}); reusing any installed launcher.",
                e
            );
            if launcher_exe.is_file() {
                Some(launcher_exe.clone())
            } else {
                None
            }
        }
    };
    // The Ripo Team shortcut opens the game library, while the Flux Rec
    // shortcut is a direct game entry that runs repair and the live update
    // check before starting the client.
    // Keep only the current launcher: delete every older versioned
    // fallback copy (RipoTeamLauncher-<ver>.exe) the update history
    // piled into the install dir.
    {
        let mut keep: Vec<PathBuf> = Vec::new();
        if let Some(path) = &launcher_target {
            keep.push(path.clone());
        }
        if let Ok(me) = std::env::current_exe() {
            keep.push(me);
        }
        let (removed, freed) = cleanup_old_launchers(dir, &keep, None);
        if removed > 0 {
            println!(
                "[cleanup] removed {removed} old launcher copie(s), freed {} MB",
                freed / (1024 * 1024)
            );
        }
    }
    let (launcher_target, launcher_args, game_target, game_args): (PathBuf, &str, PathBuf, &str) =
        match launcher_target {
            Some(path) => (path.clone(), "--play", path, "--launch-game"),
            None => (exe.clone(), "+forcemode:screen", exe.clone(), "+forcemode:screen"),
        };
    #[cfg(windows)]
    {
        let appdata = std::env::var("APPDATA").map_err(|e| e.to_string())?;
        let start_menu = PathBuf::from(format!(
            "{appdata}\\Microsoft\\Windows\\Start Menu\\Programs\\Ripo Team Launcher.lnk"
        ));
        let desktop = stealth::hidden_command("powershell")
            .args([
                "-NoProfile", "-NonInteractive", "-Command",
                "[Environment]::GetFolderPath('Desktop')",
            ])
            .output()
            .map_err(|e| e.to_string())?;
        let desktop_dir = String::from_utf8_lossy(&desktop.stdout).trim().to_string();
        let desktop_lnk = PathBuf::from(format!("{desktop_dir}\\Ripo Team Launcher.lnk"));
        let old_start_menu = PathBuf::from(format!(
            "{appdata}\\Microsoft\\Windows\\Start Menu\\Programs\\Flux Rec.lnk"
        ));
        let old_desktop_lnk = PathBuf::from(format!("{desktop_dir}\\Flux Rec.lnk"));
        // Keep the studio shortcut branded Ripo Team and the game shortcut
        // branded Flux Rec.
        let team_icon_path = dir.join("ripo-team.ico");
        if let Err(e) = assets::write_ripo_team_icon_ico(&team_icon_path) {
            eprintln!("[shortcut] WARNING: Ripo Team icon write failed ({}).", e);
        }
        let game_icon_path = dir.join("fluxrec.ico");
        if let Err(e) = assets::write_icon_ico(&game_icon_path) {
            eprintln!("[shortcut] WARNING: Flux Rec icon write failed ({}).", e);
        }
        create_shortcut(
            &start_menu,
            &launcher_target,
            launcher_args,
            dir,
            Some(&team_icon_path),
        )?;
        create_shortcut(
            &desktop_lnk,
            &launcher_target,
            launcher_args,
            dir,
            Some(&team_icon_path),
        )?;
        create_shortcut(
            &old_start_menu,
            &game_target,
            game_args,
            dir,
            Some(&game_icon_path),
        )?;
        create_shortcut(
            &old_desktop_lnk,
            &game_target,
            game_args,
            dir,
            Some(&game_icon_path),
        )?;
    }
    #[cfg(not(windows))]
    {
        create_shortcut(
            &PathBuf::from("Ripo Team Launcher.lnk"),
            &launcher_target,
            launcher_args,
            dir,
            None,
        )?;
        create_shortcut(
            &PathBuf::from("Flux Rec.lnk"),
            &game_target,
            game_args,
            dir,
            None,
        )?;
    }
    Ok(())
}

/// Install a verified Unity bundle from a local .gz file: gunzip into a temp
/// file, verify the uncompressed bytes, back up the stock bundle once (never
/// overwriting an existing backup), then atomically replace the target.
/// The stock/current bundle is preserved on every failure path.
// Patched winter-logo bundle: assets/2026-fluxrec-winter-logo.bundle.gz,
// embedded with include_bytes! exactly like the normal logo/tiling bundles.
// Blue snow logo: assets/fluxrec-winter-logo.png.b64 (bd869a2b). The asset
// starts as an empty placeholder and the three WINTER_LOGO_* values below
// are placeholders until apply-fluxrec-winter-logo.yml runs
// tools/apply_fluxrec_winter_logo.py, which finds the bundle holding
// RecRoomLogo_WinterWonderland_Sprite in the cached client, patches it,
// commits the gzipped bundle as the asset, and rewrites these const
// declarations with the real bundle filename and patched-bundle md5/size.
// Until then the winter step in apply_logo_bundle() skips itself (the md5
// placeholder is not 32 hex chars), so a pre-CI build stays inert and safe.
// Filled by apply-fluxrec-winter-logo.yml (0af4faa, v1.1.85). The v1.1.86
// snapshot (915a165) accidentally reverted these to placeholders, silently
// disabling the winter step in v86/v87/v88 — the Rec Room snow logo came
// back, even though the patched bundle asset itself stayed in the repo.
// Do not revert: winter_logo_consts_are_filled_and_match_asset guards this.
const WINTER_LOGO_BUNDLE_FILE: &str = "6f30dd6f3c79b440aa7d68c3cb041eef.bundle";
const WINTER_LOGO_MD5: &str = "9db7645072b25b6ef53a8ec0d85b1fd5";
const WINTER_LOGO_SIZE: u64 = 1_237_493;

/// Branding revision stamped into `.fluxrec_branding_ok`. The marker used
/// to be an unversioned "1": v86-v88 wrote it while the winter step above
/// silently skipped itself, and every later PLAY launch then skipped
/// `apply_logo_bundle` forever, so even a fixed launcher never reapplied
/// the snow logo on existing installs. Bump this whenever a branding
/// bundle changes; a stale/absent marker reapplies branding once.
pub(crate) const BRANDING_REVISION: &str =
    "winter-9db7645072b25b6ef53a8ec0d85b1fd5";

pub(crate) fn branding_marker_current(dir: &Path) -> bool {
    std::fs::read_to_string(dir.join(".fluxrec_branding_ok"))
        .is_ok_and(|v| v.trim() == BRANDING_REVISION)
}

pub(crate) fn write_branding_marker(dir: &Path) {
    let _ = std::fs::write(dir.join(".fluxrec_branding_ok"), BRANDING_REVISION);
}

fn install_logo_bundle(
    gz_path: &Path,
    target: &Path,
    expected_md5: &str,
    expected_size: u64,
) -> Result<(), String> {
    // Gunzip into a temp file next to the target, then verify before touching it.
    let tmp_path = target.with_extension("bundle.logo-new");
    {
        let gz_file = std::fs::File::open(gz_path).map_err(|e| e.to_string())?;
        let mut decoder = flate2::read::GzDecoder::new(gz_file);
        let mut tmp = std::fs::File::create(&tmp_path).map_err(|e| e.to_string())?;
        std::io::copy(&mut decoder, &mut tmp).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            e.to_string()
        })?;
    }

    if !file_ok(&tmp_path, Some(expected_md5), Some(expected_size)) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err("logo bundle failed verification after gunzip".to_string());
    }

    // Back up the stock bundle once — never overwrite an existing backup.
    let backup_path = target.with_extension("bundle.stock");
    if !backup_path.exists() {
        std::fs::copy(target, &backup_path).map_err(|e| e.to_string())?;
        println!("[logo] backed up stock bundle.");
    }

    // Atomic replace: rename the verified temp file over the target.
    // NOTE: on Windows, rename() fails if the target already exists, so
    // remove it first. The .stock backup above guarantees we can restore
    // the original bundle if anything goes wrong here.
    #[cfg(windows)]
    if target.exists() {
        std::fs::remove_file(target).map_err(|e| e.to_string())?;
    }
    if let Err(e) = std::fs::rename(&tmp_path, target) {
        let _ = std::fs::remove_file(&tmp_path);
        // Never leave the game without this bundle: restore the stock backup.
        if backup_path.exists() {
            let _ = std::fs::copy(&backup_path, target);
        }
        return Err(e.to_string());
    }
    println!("[asset] verified Unity bundle applied.");
    Ok(())
}

// Restore only the known legacy replacement from verified 2026 bytes.
// Unknown files are left untouched, including bundles from newer game builds.
fn restore_2026_ui_bundle(target: &Path) -> Result<bool, String> {
    let cache = client_download_cache_path();
    let archived = if std::fs::metadata(&cache).map(|m| m.len()).ok().map(|len| CLIENT_ZIP_MIRRORS.iter().any(|(_, size)| *size == len)).unwrap_or(false) {
        Some((cache.as_path(), "RecRoom_Data/StreamingAssets/aa/StandaloneWindows64/6d3223da354de646ab79d5660dcac9d2.bundle"))
    } else {
        None
    };
    restore_ui_bundle(target, "1a8cdcfb9e56ef380db629469581829a", 19_822_299,
        "869c3734bd8470c237c8ab0efa8433e3", 15_994_007, archived)
}

fn restore_ui_bundle(target: &Path, legacy_md5: &str, legacy_size: u64,
    stock_md5: &str, stock_size: u64, archive: Option<(&Path, &str)>) -> Result<bool, String> {
    if !file_ok(target, Some(legacy_md5), Some(legacy_size)) {
        return Ok(false);
    }
    let backup = target.with_extension("bundle.stock");
    let staged = target.with_extension("bundle.restore-new");
    if file_ok(&backup, Some(stock_md5), Some(stock_size)) {
        std::fs::copy(&backup, &staged).map_err(|e| e.to_string())?;
    } else if let Some((archive_path, entry_name)) = archive {
        let result = (|| -> Result<(), String> {
            let file = std::fs::File::open(archive_path).map_err(|e| e.to_string())?;
            let mut zip = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
            let entry = zip.by_name(entry_name).map_err(|e| e.to_string())?;
            if entry.size() != stock_size { return Err("unexpected UI asset size".into()); }
            let mut bounded = std::io::Read::take(entry, stock_size + 1);
            let mut output = std::fs::File::create(&staged).map_err(|e| e.to_string())?;
            std::io::copy(&mut bounded, &mut output).map_err(|e| e.to_string())?;
            Ok(())
        })();
        if let Err(error) = result {
            let _ = std::fs::remove_file(&staged);
            return Err(format!("Could not recover the 2026 UI bundle from the cached game archive: {error}"));
        }
    } else {
        return Err("The 2026 UI bundle needs repair, but its verified original backup and cached game archive are missing. Reinstall the game.".into());
    }
    if !file_ok(&staged, Some(stock_md5), Some(stock_size)) {
        let _ = std::fs::remove_file(&staged);
        return Err("The restored UI bundle failed verification".into());
    }
    // Keep the legacy file until the verified replacement is staged. If the
    // swap fails, restore it so the game is never left without a bundle.
    let old = target.with_extension("bundle.restore-old");
    std::fs::rename(target, &old).map_err(|e| e.to_string())?;
    if let Err(error) = std::fs::rename(&staged, target) {
        let _ = std::fs::rename(&old, target);
        let _ = std::fs::remove_file(&staged);
        return Err(error.to_string());
    }
    let _ = std::fs::remove_file(&old);
    Ok(true)
}

pub(crate) async fn apply_logo_bundle(
    client: &reqwest::Client,
    dir: &Path,
    progress: &progress::Progress,
) -> Result<bool, String> {
    let is_2026 = is_2026_install(dir);
    let aa_dir = dir
        .join("RecRoom_Data")
        .join("StreamingAssets")
        .join("aa")
        .join("StandaloneWindows64");

    if !aa_dir.exists() {
        println!("[logo] Addressables dir not found (fresh layout?), skipping.");
        return Ok(false);
    }

    let mut changed = false;
    // The 2026 client moved its full-size sign-in/loading logo to this bundle.
    // Keep the verified patch in the installer so a fresh install works even
    // when the older branding CDN is unavailable.
    let logo_2026 = aa_dir.join("f124b399caea956fb2ae85b8413c07d2.bundle");
    if is_2026 && logo_2026.exists()
        && !file_ok(
            &logo_2026,
            Some("1f626b8e91b6c02920cc2d9d4fa9e0d9"),
            Some(13_600_222),
        )
    {
        let backup = logo_2026.with_extension("bundle.stock");
        if !backup.exists() {
            std::fs::copy(&logo_2026, &backup).map_err(|e| e.to_string())?;
        }
        let compressed = include_bytes!("../assets/2026-fluxrec-logo.bundle.gz");
        let mut decoder = flate2::read::GzDecoder::new(&compressed[..]);
        let staged = dir.join("2026-fluxrec-logo.bundle.tmp");
        let result = (|| -> Result<(), String> {
            let mut output = std::fs::File::create(&staged).map_err(|e| e.to_string())?;
            std::io::copy(&mut decoder, &mut output).map_err(|e| e.to_string())?;
            drop(output);
            if !file_ok(
                &staged,
                Some("1f626b8e91b6c02920cc2d9d4fa9e0d9"),
                Some(13_600_222),
            ) {
                return Err("2026 logo asset failed verification".to_string());
            }
            std::fs::remove_file(&logo_2026).map_err(|e| e.to_string())?;
            if let Err(error) = std::fs::rename(&staged, &logo_2026) {
                let _ = std::fs::copy(&backup, &logo_2026);
                return Err(error.to_string());
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&staged);
        }
        result?;
        println!("[logo] Applied 2026 Flux Rec sign-in/loading artwork.");
        changed = true;
    }
    // Square Rec Room logo tiling backgrounds (Watch/menus) -> Flux Rec icon pattern.
    let tiling_2026 = aa_dir.join("ae3d187bd734f8e3a2d81ed7bbd7c229.bundle");
    if is_2026 && tiling_2026.exists()
        && !file_ok(&tiling_2026, Some("27861c5bb17e723ddd07a445dafe687e"), Some(47_762))
    {
        let backup = tiling_2026.with_extension("bundle.stock");
        if !backup.exists() {
            std::fs::copy(&tiling_2026, &backup).map_err(|e| e.to_string())?;
        }
        let compressed = include_bytes!("../assets/2026-fluxrec-tiling-square.bundle.gz");
        let mut decoder = flate2::read::GzDecoder::new(&compressed[..]);
        let staged = dir.join("2026-fluxrec-tiling.bundle.tmp");
        let result = (|| -> Result<(), String> {
            let mut output = std::fs::File::create(&staged).map_err(|e| e.to_string())?;
            std::io::copy(&mut decoder, &mut output).map_err(|e| e.to_string())?;
            drop(output);
            if !file_ok(&staged, Some("27861c5bb17e723ddd07a445dafe687e"), Some(47_762)) {
                return Err("2026 tiling asset failed verification".to_string());
            }
            std::fs::remove_file(&tiling_2026).map_err(|e| e.to_string())?;
            if let Err(error) = std::fs::rename(&staged, &tiling_2026) {
                let _ = std::fs::copy(&backup, &tiling_2026);
                return Err(error.to_string());
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&staged);
        }
        result?;
        println!("[logo] Applied 2026 Flux Rec tiling background.");
        changed = true;
    }
    // Winter Wonderland snow UI swaps the login logo for a snow-covered
    // Rec Room mark (RecRoomLogo_WinterWonderland_Sprite) in its own
    // bundle, bypassing the Flux Rec logo patch above. Patch that bundle
    // too so the snow UI keeps the blue Flux Rec logo with snow. The
    // WINTER_LOGO_* consts are filled in by apply-fluxrec-winter-logo.yml
    // from the cached client; while they still hold placeholders (md5 not
    // 32 hex chars, size 0) this step skips itself. It also refuses to
    // touch a bundle another step already owns (logo/tiling/settings/shared
    // UI), so two whole-bundle replacements can never fight over one file.
    let winter_filled = WINTER_LOGO_MD5.len() == 32
        && WINTER_LOGO_MD5.bytes().all(|c| c.is_ascii_hexdigit())
        && WINTER_LOGO_SIZE > 0
        && WINTER_LOGO_BUNDLE_FILE.ends_with(".bundle")
        && !matches!(
            WINTER_LOGO_BUNDLE_FILE,
            "f124b399caea956fb2ae85b8413c07d2.bundle"
                | "ae3d187bd734f8e3a2d81ed7bbd7c229.bundle"
                | "96a9ca784433befa5280ecb885211558.bundle"
                | "6d3223da354de646ab79d5660dcac9d2.bundle"
        );
    let winter_logo_2026 = aa_dir.join(WINTER_LOGO_BUNDLE_FILE);
    if is_2026
        && winter_filled
        && winter_logo_2026.exists()
        && !file_ok(
            &winter_logo_2026,
            Some(WINTER_LOGO_MD5),
            Some(WINTER_LOGO_SIZE),
        )
    {
        let patch_gzip = dir.join("2026-fluxrec-winter-logo.bundle.gz");
        std::fs::write(
            &patch_gzip,
            include_bytes!("../assets/2026-fluxrec-winter-logo.bundle.gz"),
        )
        .map_err(|e| e.to_string())?;
        let applied = install_logo_bundle(
            &patch_gzip,
            &winter_logo_2026,
            WINTER_LOGO_MD5,
            WINTER_LOGO_SIZE,
        );
        let _ = std::fs::remove_file(&patch_gzip);
        applied?;
        println!("[logo] Applied 2026 Flux Rec winter (snow UI) logo.");
        changed = true;
    }
    // The 2026 settings page includes an Export tab that is not supported by
    // Flux Rec. Patch the exact Watch settings prefab in its Addressables bundle.
    // Keep the stock bundle alongside it so the installer can restore it safely.
    let watch_settings_2026 = aa_dir.join("96a9ca784433befa5280ecb885211558.bundle");
    if is_2026
        && watch_settings_2026.exists()
        && !file_ok(
            &watch_settings_2026,
            Some("d58776f171571aeb207b3b72050c3fd0"),
            Some(1_313_044),
        )
    {
        let patch_gzip = dir.join("2026-watch-settings-no-export.bundle.gz");
        std::fs::write(
            &patch_gzip,
            include_bytes!("../assets/2026-watch-settings-no-export.bundle.gz"),
        )
        .map_err(|e| e.to_string())?;
        let applied = install_logo_bundle(
            &patch_gzip,
            &watch_settings_2026,
            "d58776f171571aeb207b3b72050c3fd0",
            1_313_044,
        );
        let _ = std::fs::remove_file(&patch_gzip);
        applied?;
        println!("[watch] Removed the unsupported Export settings tab.");
        changed = true;
    }
    if is_2026 {
        let shared_ui = aa_dir.join("6d3223da354de646ab79d5660dcac9d2.bundle");
        if restore_2026_ui_bundle(&shared_ui)? {
            println!("[logo] Restored the verified 2026 shared UI bundle.");
            changed = true;
        }
        // The legacy branding bundles are from another client version; they
        // must never replace shared assets in the 2026 client.
        return Ok(changed);
    }
    // Apply each published branding bundle. The list deliberately contains
    // only assets currently present in `logo-patch-v5`; a missing URL must not
    // prevent the real loading-screen logo bundle from being applied.
    for (idx, (filename, expected_md5, expected_size)) in LOGO_BUNDLES.iter().enumerate() {
        // v1.0.21: The game stores decompressed .bundle files, not .gz.
        // Strip .gz from the filename to find the actual target.
        let target_name = filename.strip_suffix(".gz").unwrap_or(filename);
        let target = aa_dir.join(target_name);

        if !target.exists() {
            println!("[logo] target {} not found, skipping.", target_name);
            continue;
        }

        // Idempotency: if the installed bundle already has our patched hash, skip.
        // v1.0.21: Compare against the DECOMPRESSED hash (the .bundle in the game dir),
        // not the .gz hash from LOGO_BUNDLES.
        // Fast path: check file size first to avoid hashing large bundles on every launch.
        let mut needs_patch = true;
        // Decompressed bundle hashes (must match the hardcoded check below after download).
        let (decompressed_hash, decompressed_size): (&str, u64) =
            if filename.contains("6d3223da") {
                ("1a8cdcfb9e56ef380db629469581829a", 19_822_299) // v3 blue logo, decompressed
            } else {
                (expected_md5, *expected_size) // non-gzipped: file hash/size directly
            };
        if let Ok(meta) = std::fs::metadata(&target) {
            if meta.len() == decompressed_size {
                if let Ok(h) = md5_of_file(&target) {
                    if h.eq_ignore_ascii_case(decompressed_hash) {
                        println!("[logo] {} already patched, skipping.", target_name);
                        needs_patch = false;
                    }
                }
            }
        }
        if !needs_patch {
            continue;
        }

        // Download the patched bundle (verified by MD5 + size).
        let url = format!("{}{}", LOGO_BUNDLE_BASE_URL, filename);
        let tmp_path = dir.join(format!("logo-patch-{}.tmp", idx));
        download(
            client,
            &url,
            &tmp_path,
            Some(expected_md5),
            Some(*expected_size),
            filename,
            Some((progress, "Applying Flux Rec branding…")),
        )
        .await?;
        // AV hardening (defender.rs): strip the Mark of the Web.
        defender::unblock_file(&tmp_path);

        if !file_ok(&tmp_path, Some(expected_md5), Some(*expected_size)) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("logo bundle {} failed verification", filename));
        }

        // v1.0.16: If this is a gzipped bundle, decompress it now.
        let bundle_path = if filename.ends_with(".gz") {
            println!("[logo] decompressing {}...", filename);
            let gz_data = std::fs::read(&tmp_path).map_err(|e| e.to_string())?;
            let mut decoder = flate2::read::GzDecoder::new(&gz_data[..]);
            let mut decompressed = Vec::new();
            std::io::copy(&mut decoder, &mut decompressed).map_err(|e| e.to_string())?;
            let out_path = dir.join(format!("logo-patch-{}.bundle", idx));
            std::fs::write(&out_path, &decompressed).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_file(&tmp_path);
            // Verify decompressed MD5
            let decompressed_md5 = "1a8cdcfb9e56ef380db629469581829a";
            if !file_ok(&out_path, Some(decompressed_md5), Some(19_822_299)) {
                let _ = std::fs::remove_file(&out_path);
                return Err(format!("logo bundle {} decompressed verification failed", filename));
            }
            out_path
        } else {
            tmp_path
        };

        // Back up the stock bundle once — never overwrite an existing backup.
        let backup_path = target.with_extension("bundle.stock");
        if !backup_path.exists() {
            std::fs::copy(&target, &backup_path).map_err(|e| e.to_string())?;
            println!("[logo] backed up {}.", filename);
        }

        // Atomic replace.
        #[cfg(windows)]
        if target.exists() {
            std::fs::remove_file(&target).map_err(|e| e.to_string())?;
        }
        if let Err(e) = std::fs::rename(&bundle_path, &target) {
            let _ = std::fs::remove_file(&bundle_path);
            if backup_path.exists() {
                let _ = std::fs::copy(&backup_path, &target);
            }
            return Err(e.to_string());
        }
        println!("[logo] Applied {} (Flux Rec branding).", filename);
        changed = true;
    }
    Ok(changed)
}

pub(crate) async fn run_install(
    dir: &Path,
    ns_host: &str,
    photon_rt: &str,
    photon_voice: &str,
    photon_chat: &str,
    progress: &progress::Progress,
) -> Result<(), String> {
    progress.set_stage("Preparing…");
    // Clean staging/backup leftovers from crashed previous runs.
    if let Some(parent) = dir.parent() {
        if let Some(name) = dir.file_name().and_then(|n| n.to_str()) {
            transaction::cleanup_leftovers(parent, name);
        }
    }
    let client = reqwest::Client::builder()
        .user_agent(concat!("FluxRec-Setup/", env!("CARGO_PKG_VERSION"), " (Windows)"))
        .connect_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;

    let action = install_action(dir);
    setup_log(&format!(
        "install action={:?} dir={}",
        action,
        dir.display()
    ));

    match action {
        InstallAction::Update => {
            setup_log(&format!(
                "branch existing complete 2026 client dir={}",
                dir.display()
            ));
            // The supported 2026 patch owns this exact client version and has a
            // fingerprint guard. Keep the player's authorised client in place
            // and update the Flux Rec components beside RecRoom.exe.
            progress.set_stage("Updating Flux Rec files…");
            progress.set_detail(String::new());
            progress.set_stage("Applying Flux Rec branding…");
            if let Err(error) = apply_logo_bundle(&client, dir, progress).await {
                eprintln!("[logo] WARNING: branding update failed ({error}); continuing.");
            }
            patches::apply_client_patches(dir);
            bepinex::install_patch2026_embedded(dir, ns_host)?;
            install_referee_service(dir, progress);
            finish_live_dir(dir, ns_host, progress);
            progress.set_stage("Final checks…");
            progress.set_detail(String::new());
            verify_install(dir)?;
            persist_install_dir(dir);
            setup_log("existing install updated and verified");
            println!("[install] existing install updated and verified.");
            Ok(())
        }
        InstallAction::Repair => {
            repair_install(
                dir,
                &client,
                ns_host,
                photon_rt,
                photon_voice,
                photon_chat,
                progress,
            )
            .await
        }
        InstallAction::Fresh => {
            if is_2023_install(dir) {
                println!("[install] 2023-era install detected — migrating to a clean 2026 tree.");
                progress.set_stage("Migrating…");
                progress.set_detail("Moving the old 2023 install aside (kept as backup)…".to_string());
                quarantine_2023_tree(dir)?;
                progress.set_detail(String::new());
            }
            setup_log(&format!(
                "branch fresh full 2026 client dir={}",
                dir.display()
            ));
            println!("[install] missing or incompatible client detected — downloading the complete March 2026 client into staging.");
            progress.set_stage(if find_game_exe(dir).is_some() || dir.join("RecRoom_Data").is_dir() {
                "Upgrading to the 2026 client…"
            } else {
                "Installing Flux Rec…"
            });
            fresh_install(
                dir,
                &client,
                ns_host,
                photon_rt,
                photon_voice,
                photon_chat,
                progress,
            )
            .await
        }
    }
}

/// Repair a partially present 2026 install: keep every existing stock file,
/// add only the files missing from the verified client archive, then refresh
/// the launcher-managed components. This is the "folder exists but a file is
/// missing" path; it never replaces the whole tree.
async fn repair_install(
    dir: &Path,
    client: &reqwest::Client,
    ns_host: &str,
    photon_rt: &str,
    photon_voice: &str,
    photon_chat: &str,
    progress: &progress::Progress,
) -> Result<(), String> {
    setup_log(&format!(
        "branch repair missing 2026 client files dir={}",
        dir.display()
    ));
    println!("[install] existing 2026 client is incomplete — adding missing files in place.");
    progress.set_stage("Checking missing game files…");
    progress.set_detail("Checking your game folder for missing files…".to_string());
    let client_zip = client_download_cache_path();
    ensure_verified_client_archive(client, &client_zip, progress).await?;

    progress.set_stage("Adding missing game files…");
    progress.set_detail(String::new());
    let restored = extract_missing_from_zip(&client_zip, dir, "client", progress)?;
    if let Err(error) = write_client_file_manifest(dir, &client_zip) {
        eprintln!("[client] WARNING: could not refresh file manifest ({error}); continuing.");
    }
    setup_log(&format!("repair: restored {restored} missing client file(s)"));
    println!("[install] restored {restored} missing client file(s).");

    let mut backups = transaction::BackupSet::new();
    let refresh = refresh_components(
        dir,
        client,
        &mut backups,
        ns_host,
        photon_rt,
        photon_voice,
        photon_chat,
        progress,
    )
    .await;
    match refresh {
        Ok(()) => {
            install_referee_service(dir, progress);
            finish_live_dir(dir, ns_host, progress);
            progress.set_stage("Final checks…");
            progress.set_detail(String::new());
            if let Err(error) = verify_install(dir) {
                backups.rollback();
                return Err(format!(
                    "repair verification failed — managed components rolled back: {error}"
                ));
            }
            backups.commit();
            persist_install_dir(dir);
            let _ = std::fs::remove_file(&client_zip);
            setup_log("repair completed and verified");
            println!("[install] repair completed and verified.");
            Ok(())
        }
        Err(e) => {
            backups.rollback();
            Err(format!("repair failed — rolled back managed components: {e}"))
        }
    }
}

/// Fresh install: build the complete tree inside a staging directory, verify
/// it strictly, then atomically swap it into place. Any failure aborts the
/// staging tree and leaves the machine untouched.
async fn fresh_install(
    dir: &Path,
    client: &reqwest::Client,
    ns_host: &str,
    photon_rt: &str,
    photon_voice: &str,
    photon_chat: &str,
    progress: &progress::Progress,
) -> Result<(), String> {
    // A migration can fall back to a fresh staged install even when the old tree
    // contains a working voice key. Capture it before staging and carry only the
    // validated public key into the new tree.
    let existing_patch_ini = std::fs::read_to_string(dir.join("2026patch.ini")).ok();
    let staging = transaction::Staging::begin(dir).map_err(|e| e.to_string())?;
    let target = staging.path().to_path_buf();
    let build = build_full_install(
        &target,
        client,
        ns_host,
        photon_rt,
        photon_voice,
        photon_chat,
        progress,
    )
    .await;
    if let Err(e) = build {
        staging.abort();
        return Err(format!("fresh install failed (live directory untouched): {e}"));
    }
    if let Some(existing_ini) = existing_patch_ini.as_deref() {
        let refreshed_ini = bepinex::render_2026patch_ini(ns_host, Some(existing_ini));
        if let Err(e) = std::fs::write(target.join("2026patch.ini"), refreshed_ini) {
            staging.abort();
            return Err(format!("write Tachyon voice key in staged config: {e}"));
        }
    }
    // Validate the complete staged tree, including the three stock 2026
    // module fingerprints, before the old live installation is touched.
    if let Err(error) = verify_install(&target) {
        staging.abort();
        return Err(format!("staged 2026 client verification failed: {error}"));
    }
    setup_log("staged install verified; committing");
    progress.set_stage("Committing installation…");
    progress.set_detail("Swapping new installation into place…".to_string());
    staging.commit().map_err(|e| e.to_string())?;
    // Post-commit steps against the live dir — fail-soft, the game itself
    // is already installed and verified.
    install_referee_service(dir, progress);
    finish_live_dir(dir, ns_host, progress);
    progress.set_stage("Final checks…");
    verify_install(dir)?;
    persist_install_dir(dir);
    // The cache must survive every failure so setup can resume, but the full
    // verified archive is no longer needed after a successful installation.
    let _ = std::fs::remove_file(client_download_cache_path());
    setup_log("fresh install committed and verified");
    println!("[install] fresh install committed and verified.");
    Ok(())
}

/// Upgrade: refresh managed components in place. Every overwritten file is
/// backed up first; any failure restores the backups so the previous
/// working install is never left half-upgraded.
async fn upgrade_install(
    dir: &Path,
    client: &reqwest::Client,
    ns_host: &str,
    photon_rt: &str,
    photon_voice: &str,
    photon_chat: &str,
    progress: &progress::Progress,
) -> Result<(), String> {
    let mut backups = transaction::BackupSet::new();
    let refresh = refresh_components(
        dir,
        client,
        &mut backups,
        ns_host,
        photon_rt,
        photon_voice,
        photon_chat,
        progress,
    )
    .await;
    match refresh {
        Ok(()) => {
            backups.commit();
            // 2026: ensure the Referee service is installed and any v0.5.9
            // *.disabled renames are repaired (upgrade path skips the fresh
            // client download, so this wouldn't otherwise run).
            // v0.6.0: only for 2026 installs (2025 has no service files).
            if dir.join("RefereeClientInstaller.exe").exists() {
                install_referee_service(dir, progress);
            }
            finish_live_dir(dir, ns_host, progress);
            progress.set_stage("Final checks…");
            verify_install(dir)?;
            persist_install_dir(dir);
            println!("[install] upgrade completed and verified.");
            Ok(())
        }
        Err(e) => {
            backups.rollback();
            Err(format!("upgrade failed — rolled back to previous install: {e}"))
        }
    }
}

/// Build the complete installation tree inside `target` (staging dir or the
/// live dir for upgrades that need the client). Strict: any error aborts.
async fn build_full_install(
    target: &Path,
    client: &reqwest::Client,
    ns_host: &str,
    photon_rt: &str,
    photon_voice: &str,
    photon_chat: &str,
    progress: &progress::Progress,
) -> Result<(), String> {
    // 1. Game client (~4.2GB). Create target dir first — the download fails
    // with "system cannot find the path specified" if it doesn't exist.
    std::fs::create_dir_all(target).map_err(|e| format!("create game dir: {e}"))?;
    // Store the large archive outside the transactional staging directory.
    // If setup is rate-limited, closed, or restarted, completed range files
    // survive and the next attempt resumes instead of returning to zero.
    let client_zip = client_download_cache_path();
    ensure_verified_client_archive(client, &client_zip, progress).await?;
    setup_log("client archive downloaded and verified");
    // AV hardening (defender.rs): strip the Mark of the Web from the
    // archive before extracting it.
    setup_log("client ZIP valid; extracting game files");
    defender::unblock_file(&client_zip);
    progress.set_stage("Extracting game files…");
    progress.set_detail("Extracting game files…".to_string());
    extract_zip(&client_zip, target, "client", progress)?;
    if let Err(error) = write_client_file_manifest(target, &client_zip) {
        eprintln!("[client] WARNING: could not write file manifest ({error}); continuing.");
    }
    setup_log("game files extracted; applying common components");
    apply_common_components(
        target,
        client,
        &mut transaction::BackupSet::new(),
        ns_host,
        photon_rt,
        photon_voice,
        photon_chat,
        progress,
    )
    .await
}

/// 2026 client: install the Referee anti-cheat Windows service the way Steam
/// did (`installscript.vdf` runs `RefereeClientInstaller.exe -install` once on
/// first install). The March 2026 `RecRoom.exe` statically imports `TWpjzW`
/// from `Referee.dll`, and the anti-cheat terminates the game process when
/// its service isn't installed/running — so the service setup is part of a
/// working install, not optional.
///
/// Also repairs v0.5.9 installs: that version renamed the Referee files to
/// `*.disabled`, which broke the game load entirely. The files are restored
/// to their shipped names here.
///
/// Must run elevated (setup already relaunches as admin before installing).
/// Fail-soft: if the install fails, the Referee Client Launcher
/// (`Recroom_Release.exe`) retries the service start at play time, so a
/// failure here logs loudly but doesn't abort the install.
#[cfg(windows)]
fn install_referee_service(target: &Path, progress: &progress::Progress) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    // v0.5.9 renamed these to *.disabled — restore the shipped names.
    for referee_file in [
        "Referee.dll",
        "RefereeClientApp.exe",
        "RefereeClientInstaller.exe",
    ] {
        let disabled = target.join(format!("{referee_file}.disabled"));
        let src = target.join(referee_file);
        if disabled.is_file() && !src.is_file() {
            match std::fs::rename(&disabled, &src) {
                Ok(()) => println!("[referee] restored {referee_file}"),
                Err(e) => eprintln!("[referee] WARNING: could not restore {referee_file}: {e}"),
            }
        }
    }
    let installer = target.join("RefereeClientInstaller.exe");
    if !installer.is_file() {
        return; // not a Referee-era client, nothing to do
    }
    println!("[referee] installing Referee anti-cheat service…");
    progress.set_stage("Installing anti-cheat service…");
    match std::process::Command::new(&installer)
        .arg("-install")
        .creation_flags(CREATE_NO_WINDOW)
        .status()
    {
        Ok(s) if s.success() => println!("[referee] service installed."),
        Ok(s) => eprintln!(
            "[referee] WARNING: service installer exited with {s}; the game may fail to start."
        ),
        Err(e) => eprintln!("[referee] WARNING: could not run service installer: {e}"),
    }
    // Start it now so it's already running at first launch. `sc` failing
    // (already running, service not registered) is fine — the game launcher
    // starts it on demand.
    //
    // v0.5.9-fix: set the service to AUTO-START. The game launcher
    // (Recroom_Release.exe) runs non-elevated and cannot start a stopped
    // service (access denied) — if the service isn't already running, the
    // launcher retries and gives up ("banner then close"). Auto-start
    // ensures it's running after boot without needing elevation at play time.
    let _ = std::process::Command::new("sc")
        .args(["config", "RefereeClientApp", "start=", "auto"])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    let started = std::process::Command::new("sc")
        .args(["start", "RefereeClientApp"])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if started {
        println!("[referee] service started.");
    } else {
        eprintln!("[referee] note: service not started yet (the game launcher will start it).");
    }
}

#[cfg(not(windows))]
fn install_referee_service(_target: &Path, _progress: &progress::Progress) {}

/// Refresh managed components in an existing install. `backups` protects
/// every file that gets overwritten.
async fn refresh_components(
    dir: &Path,
    client: &reqwest::Client,
    backups: &mut transaction::BackupSet,
    ns_host: &str,
    photon_rt: &str,
    photon_voice: &str,
    photon_chat: &str,
    progress: &progress::Progress,
) -> Result<(), String> {
    // Protect the Steam bypass files before the pipeline touches them.
    let plug = dir.join("RecRoom_Data").join("Plugins").join("x86_64");
    for rel in [
        "steam_api64.dll",
        "steam_settings/steam_appid.txt",
        "steam_settings/steam_interfaces.txt",
    ] {
        // Best-effort: a missing file just means the bypass reinstalls it.
        let _ = backups.protect(&plug.join(rel));
    }
    apply_common_components(
        dir,
        client,
        backups,
        ns_host,
        photon_rt,
        photon_voice,
        photon_chat,
        progress,
    )
    .await
}

/// Steps shared by fresh installs and upgrades: Steam bypass, branding,
/// client patches, BepInEx. In fresh mode `target` is the staging dir
/// (the backups set is a throwaway — staging abort covers failures); in
/// upgrade mode it is the live dir and `backups` is the caller's set, so a
/// later failure rolls back these changes too.
async fn apply_common_components(
    target: &Path,
    client: &reqwest::Client,
    _backups: &mut transaction::BackupSet,
    ns_host: &str,
    _photon_rt: &str,
    _photon_voice: &str,
    _photon_chat: &str,
    progress: &progress::Progress,
) -> Result<(), String> {
    // 2. Steam bypass FIRST: the game cannot boot without this, and no
    // later step may ever prevent it from being in place.
    let bypass_method = bypass::apply_steam_bypass(client, target, progress).await?;
    println!("[install] Steam bypass in place: {bypass_method:?}.");

    // 3. Flux Rec logo bundle: patched loading-screen bundle over the stock one.
    // FAIL-SOFT: the logo is cosmetic. If it fails for any reason, warn and
    // continue — the game must always end up fully installed and playable.
    progress.set_stage("Applying Flux Rec branding…");
    if let Err(e) = apply_logo_bundle(client, target, progress).await {
        eprintln!("[logo] WARNING: logo bundle step failed ({}); continuing without it.", e);
    }

    // 4. Flux Rec client patches: welcome screen text, YouTube video IDs.
    // Same-length byte replacements, fail-soft.
    patches::apply_client_patches(target);

    // 5. Install the patch that exactly matches the extracted client. The
    // production archive is March 2026; keeping the conditional makes repair
    // safe for an existing authorised client while rejecting mixed layouts.
    if is_2026_install(target) {
        progress.set_stage("Installing 2026Patch…");
        bepinex::install_patch2026_embedded(target, ns_host)?;
    } else {
        return Err("downloaded client is not the supported March 2026 build".to_string());
    }

    // 6. Configuration lives in 2026patch.ini.
    progress.set_stage("Writing configuration…");
    println!("[install] configuration written.");
    Ok(())
}

/// Post-install steps against the live dir: hosts entry, shortcuts,
/// Defender exclusions. All fail-soft — the game is installed already.
fn finish_live_dir(dir: &Path, ns_host: &str, progress: &progress::Progress) {
    // Hosts entry for ns.rec.net: the client resolves this hostname itself
    // via System.Net.Dns, bypassing the plugin's HTTP redirect. Idempotent,
    // fail-soft.
    ensure_ns_hosts_entry(ns_host);
    // Shortcuts. Fail-soft: missing shortcuts never break the game.
    progress.set_stage("Creating shortcuts…");
    if let Err(e) = create_shortcuts(dir) {
        eprintln!("[shortcut] WARNING: shortcut step failed ({}); continuing.", e);
    }
    // v1.0.6 EMERGENCY: icon patch DISABLED (was corrupting the game exe).
    // {
    //     const ICON_BYTES: &[u8] = include_bytes!("../assets/fluxrec.ico");
    //     if let Some(exe) = find_game_exe(dir) {
    //         match icon_patch::patch_exe_icon(&exe, ICON_BYTES) {
    //             Ok(true) => println!("[icon] patched game exe icon to Flux Rec logo."),
    //             Ok(false) => println!("[icon] icon patch skipped."),
    //             Err(e) => eprintln!("[icon] WARNING: icon patch failed ({}); continuing.", e),
    //         }
    //     }
    // }
    // Defender exclusion (defender.rs, 2026-09-24): Windows Security
    // quarantined a game file on Armin's PC, hanging the game at
    // "Connecting to server...". Exclude the game dir so it can't happen
    // again. Idempotent, fail-soft, silent.
    defender::ensure_defender_exclusions(dir);
}

/// Strict final verification: a broken install is NEVER silent.
/// Fails hard — the caller rolls back / aborts on error.
///
/// Verifies the 2026 install. A non-2026 tree fails, never falls back.
fn verify_install(dir: &Path) -> Result<(), String> {
    let mut missing = Vec::new();
    if find_game_exe(dir).is_none() {
        missing.push("game exe (RecRoom.exe / Recroom_Release.exe)");
    }
    // 2026 client only.
    let data_dir = dir.join("RecRoom_Data");
    if !data_dir.is_dir() {
        missing.push("RecRoom_Data/");
    }
    if !is_2026_install(dir) {
        missing.push("2026 client layout (not a 2026 install)");
    }
    let required: &[&str] = &[
        "GameAssembly.dll",
        "Referee.dll",
        "RefereeClientApp.exe",
        "RefereeClientInstaller.exe",
        "Injector.exe",
        "2026patch.dll",
        "2026patch.ini",
        "RecRoomScreen.bat",
        "RecRoomVR.bat",
    ];
    for rel in required {
        if !dir.join(rel).is_file() {
            missing.push(rel);
        }
    }
    if is_2026_install(dir) {
        verify_2026_fingerprints(dir)?;
        bepinex::verify_for_launcher(dir)?;
    }
    let steam_settings = data_dir
        .join("Plugins")
        .join("x86_64")
        .join("steam_settings");
    if !steam_settings.join("steam_appid.txt").exists() {
        missing.push("steam_settings/steam_appid.txt (Steam bypass)");
    }
    if !steam_settings.join("steam_interfaces.txt").exists() {
        missing.push("steam_settings/steam_interfaces.txt (Steam bypass)");
    }
    if missing.is_empty() {
        println!("[verify] all critical files present: game is ready.");
        Ok(())
    } else {
        Err(format!(
            "installation verification FAILED, missing: {}.",
            missing.join(", ")
        ))
    }
}

fn verify_2026_fingerprints(dir: &Path) -> Result<(), String> {
    for (relative, expected) in CLIENT_2026_FINGERPRINTS {
        let path = dir.join(relative);
        let actual = sha256_file_hex(&path)?;
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(format!(
                "unsupported 2026 client: {} fingerprint is {}, expected {}",
                relative, actual, expected
            ));
        }
    }
    Ok(())
}

/// Priority: CLI arg > env var > value baked in at packaging time.
fn resolve_value(arg: Option<String>, env_name: &str, baked: &str) -> String {
    if let Some(v) = arg {
        if !v.is_empty() {
            return v;
        }
    }
    if let Ok(v) = std::env::var(env_name) {
        if !v.is_empty() {
            return v;
        }
    }
    baked.to_string()
}

/// Spawn the installer GUI on its own thread. The thread is infallible by
/// design (gui::run_gui swallows every failure); the extra catch_unwind is
/// belt-and-braces so a GUI panic can never take the install down.
pub(crate) fn spawn_gui(
    rx: std::sync::mpsc::Receiver<gui::GuiMsg>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(|| {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| gui::run_gui(rx)));
    })
}

/// Spawn the `--play` launcher GUI on its own thread: the compact launcher
/// window instead of the full installer window. Same infallible guarantees
/// as [`spawn_gui`].
pub(crate) fn spawn_gui_launcher(
    rx: std::sync::mpsc::Receiver<gui::GuiMsg>,
) -> std::thread::JoinHandle<()> {
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let thread = std::thread::spawn(move || {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            gui::run_gui_launcher(rx, ready_tx)
        }));
    });
    // Sender drop also releases this wait if window creation fails.
    let _ = ready_rx.recv();
    thread
}

/// Installer/update notices are rendered in the launcher window and log.
/// Native modal popups were removed in v1.1.21 so setup, repair, and
/// automatic updates never wait behind a dialog.
pub(crate) fn message_box(title: &str, text: &str, error: bool) {
    if error {
        eprintln!("[{title}] {text}");
    } else {
        println!("[{title}] {text}");
    }
}

/// Legacy confirmation call sites now continue without a popup. Actions
/// that need operating-system consent still use the OS prompt itself.
pub(crate) fn message_box_ok_cancel(_title: &str, _text: &str) -> bool {
    true
}

/// Legacy optional-offer call sites default to "no" without a popup.
pub(crate) fn message_box_yes_no(_title: &str, _text: &str) -> bool {
    false
}

/// Append one line to the silent-install log (%TEMP%\FluxRec-Setup.log)
/// and echo it to stdout. Fail-soft: logging never fails the install.
fn silent_log(line: &str) {
    println!("{line}");
    let log = std::env::temp_dir().join("FluxRec-Setup.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&log) {
        use std::io::Write as _;
        let _ = writeln!(f, "{line}");
    }
}

/// Run a command hidden, non-interactively, with a hard timeout so a
/// stuck child (reg.exe / PowerShell) can never hang a silent install.
#[cfg(windows)]
fn run_hidden_timeout(program: &str, args: &[&str], timeout_secs: u64) -> bool {
    let mut child = match stealth::hidden_command(program).args(args).spawn() {
        Ok(c) => c,
        Err(_) => return false,
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(_) => return false,
        }
    }
}

/// Write the Add/Remove Programs entry winget uses to detect the install.
/// HKLM first (machine scope / elevated), HKCU fallback (per-user).
/// Fail-soft but logged; returns true when an entry was written.
fn write_arp_entry(dir: &Path, launcher_exe: &Path) -> bool {
    #[cfg(not(windows))]
    {
        let _ = (dir, launcher_exe);
        return false;
    }
    #[cfg(windows)]
    {
        let uninstall = format!("\"{}\" --uninstall", launcher_exe.display());
        let values: [(&str, &str, String); 6] = [
            ("DisplayName", "REG_SZ", "Flux Rec".to_string()),
            ("DisplayVersion", "REG_SZ", env!("CARGO_PKG_VERSION").to_string()),
            ("Publisher", "REG_SZ", "Ripo Team".to_string()),
            ("InstallLocation", "REG_SZ", dir.display().to_string()),
            ("UninstallString", "REG_SZ", uninstall),
            ("NoModify", "REG_DWORD", "1".to_string()),
        ];
        for hive in ["HKLM", "HKCU"] {
            let key = format!(
                "{hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RipoTeam.FluxRec"
            );
            let mut ok = true;
            for (name, ty, value) in &values {
                if !run_hidden_timeout(
                    "reg.exe",
                    &["add", &key, "/v", name, "/t", ty, "/d", value, "/f"],
                    10,
                ) {
                    ok = false;
                    break;
                }
            }
            if ok {
                silent_log(&format!("[silent] ARP entry written under {hive}."));
                return true;
            }
        }
        silent_log("[silent] WARNING: could not write ARP entry (HKLM and HKCU failed).");
        false
    }
}

/// Truly silent, non-interactive install for winget / scripted installs.
/// No GUI, no elevation prompt, no game download: installs the launcher,
/// shortcuts and ARP entry, then exits. Game files download on first
/// launch from the library Install state. Returns the process exit code.
fn run_silent_install(dir: &Path) -> i32 {
    silent_log(&format!(
        "[silent] Flux Rec {} silent install to {}",
        env!("CARGO_PKG_VERSION"),
        dir.display()
    ));
    if let Err(e) = std::fs::create_dir_all(dir) {
        silent_log(&format!("[silent] ERROR: create install dir: {e}"));
        return 1;
    }
    // Probe writability up front: fail fast with a clear code instead of
    // prompting for elevation nobody can approve.
    let probe = dir.join(".fluxrec-write-probe");
    match std::fs::write(&probe, b"ok") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
        }
        Err(e) => {
            silent_log(&format!(
                "[silent] ERROR: install dir is not writable ({e}). \
                 Run elevated or pass --dir <writable path>."
            ));
            return 2;
        }
    }
    let launcher_exe = dir.join("RipoTeamLauncher.exe");
    match std::env::current_exe() {
        Ok(me) => {
            let same = me
                .canonicalize()
                .ok()
                .zip(launcher_exe.canonicalize().ok())
                .map(|(a, b)| a == b)
                .unwrap_or(false);
            if !same {
                if let Err(e) = copy_launcher_with_retry(&me, &launcher_exe) {
                    silent_log(&format!("[silent] ERROR: launcher copy failed: {e}"));
                    return 1;
                }
            }
            defender::unblock_file(&launcher_exe);
            silent_log(&format!("[silent] launcher installed: {}", launcher_exe.display()));
        }
        Err(e) => {
            silent_log(&format!("[silent] ERROR: current_exe unavailable: {e}"));
            return 1;
        }
    }
    // Icons + shortcuts, fail-soft, no PowerShell folder lookup (that
    // extra child process is a needless hang risk in silent mode).
    let team_icon = dir.join("ripo-team.ico");
    let _ = assets::write_ripo_team_icon_ico(&team_icon);
    let game_icon = dir.join("fluxrec.ico");
    let _ = assets::write_icon_ico(&game_icon);
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let start_menu = PathBuf::from(format!(
                "{appdata}\\Microsoft\\Windows\\Start Menu\\Programs\\Ripo Team Launcher.lnk"
            ));
            if let Some(parent) = start_menu.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            match create_shortcut(&start_menu, &launcher_exe, "--play", dir, Some(&team_icon)) {
                Ok(()) => silent_log("[silent] Start Menu shortcut created."),
                Err(e) => silent_log(&format!("[silent] WARNING: shortcut failed: {e}")),
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let desktop = PathBuf::from(format!("{profile}\\Desktop\\Flux Rec.lnk"));
            match create_shortcut(&desktop, &launcher_exe, "--launch-game", dir, Some(&game_icon)) {
                Ok(()) => silent_log("[silent] Desktop shortcut created."),
                Err(e) => silent_log(&format!("[silent] WARNING: desktop shortcut failed: {e}")),
            }
        }
    }
    write_arp_entry(dir, &launcher_exe);
    persist_install_dir(dir);
    let _ = std::fs::write(
        dir.join("fluxrec-install.json"),
        format!(
            "{{\"version\":\"{}\",\"silent\":true,\"gameInstalled\":{}}}\n",
            env!("CARGO_PKG_VERSION"),
            find_game_exe(dir).is_some()
        ),
    );
    silent_log("[silent] DONE — launcher installed; game downloads on first launch.");
    0
}

/// Silent uninstall for winget: remove ARP entry + shortcuts, then the
/// install tree (best effort; the running launcher exe may survive until
/// reboot, which winget tolerates once ARP is gone). Exit code returned.
fn run_silent_uninstall(dir: &Path) -> i32 {
    silent_log(&format!("[silent] Flux Rec silent uninstall from {}", dir.display()));
    #[cfg(windows)]
    {
        for hive in ["HKLM", "HKCU"] {
            let key = format!(
                "{hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RipoTeam.FluxRec"
            );
            let _ = run_hidden_timeout("reg.exe", &["delete", &key, "/f"], 10);
        }
        if let Ok(appdata) = std::env::var("APPDATA") {
            let _ = std::fs::remove_file(format!(
                "{appdata}\\Microsoft\\Windows\\Start Menu\\Programs\\Ripo Team Launcher.lnk"
            ));
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let _ = std::fs::remove_file(format!("{profile}\\Desktop\\Flux Rec.lnk"));
        }
    }
    // Remove install tree contents except this running exe.
    if let Ok(entries) = std::fs::read_dir(dir) {
        let me = std::env::current_exe().ok();
        for entry in entries.flatten() {
            let path = entry.path();
            if me.as_deref() == Some(path.as_path()) {
                continue;
            }
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(&path);
            } else {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    silent_log("[silent] uninstall DONE.");
    0
}


fn main() {
    stealth::init_console(); // first: GUI subsystem, no console window ever
    let mut dir = default_install_dir();
    let mut dir_arg: Option<PathBuf> = None;
    let mut ns_arg: Option<String> = None;
    let mut rt_arg: Option<String> = None;
    let mut voice_arg: Option<String> = None;
    let mut chat_arg: Option<String> = None;
    let mut play_mode = false;
    let mut launch_game_mode = false;
    let mut updated_mode = false;
    let mut updated_inline = false;
    let mut silent_mode = false;
    let mut uninstall_mode = false;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--dir" => {
                if let Some(v) = args.next() {
                    dir_arg = Some(PathBuf::from(v));
                }
            }
            "--ns-host" => ns_arg = args.next(),
            "--photon-rt" => rt_arg = args.next(),
            "--photon-voice" => voice_arg = args.next(),
            "--photon-chat" => chat_arg = args.next(),
            "--play" => play_mode = true,
            "--launch-game" => launch_game_mode = true,
            "--updated" => updated_mode = true,
            // Spawned by the launcher while it keeps its own window open on
            // the install; run headless so no second window appears.
            "--updated-inline" => {
                updated_mode = true;
                updated_inline = true;
            }
            // v0.1.18: skip all interactive prompts (the Defender exclusion
            // guide). For scripted/headless installs where no one can click
            // a dialog — a modal prompt there hangs the install forever.
            // Winget passes the manifest Silent switch; accept the common
            // spellings too so any package manager gets the same fast,
            // non-interactive path.
            "--silent" | "/silent" | "-silent" | "/S" | "--quiet" | "/quiet" => {
                silent_mode = true
            }
            "--uninstall" => uninstall_mode = true,
            // Detached playtime watcher spawned after a successful Play
            // launch: accumulate while the game runs, then exit. Handled
            // before any GUI/startup work below.
            "--track-playtime" => {
                let start: u64 = args.next().and_then(|v| v.parse().ok()).unwrap_or(0);
                if start > 0 {
                    playtime::watch_session(start);
                }
                return;
            }
            _ => {}
        }
    }
    // Paint before resolving state or doing any verification/network work.
    let startup = if play_mode || launch_game_mode || (updated_mode && !updated_inline) {
        let (progress, rx) = progress::channel();
        let gui = spawn_gui_launcher(rx);
        progress.set_status("Opening Flux Rec…", 0);
        Some((progress, gui))
    } else if updated_mode && updated_inline {
        // Headless update driven by the already-open launcher window.
        let (progress, _rx) = progress::channel();
        progress.set_status("Installing update…", 0);
        Some((progress, std::thread::spawn(|| {})))
    } else {
        None
    };
    // --dir always wins when explicitly passed; otherwise fall back to the
    // dir persisted by the last successful install, then the default. This
    // resolution happens before --play/--updated dispatch so the launcher
    // and update flows benefit from it too.
    dir = resolve_install_dir(
        dir_arg.as_deref(),
        read_persisted_install_dir().as_deref(),
        &dir,
    );
    // v1.1.62: without elevation the install must land where the signed-in
    // user can actually write. A dir created by the old elevated setup may be
    // read-only for the normal token; fall back to LOCALAPPDATA in that case.
    if !uninstall_mode && !install_location_writable(&dir) {
        if let Some(alt) = fallback_user_install_dir() {
            println!(
                "[install] {} is not writable for this user; using {}",
                dir.display(),
                alt.display()
            );
            dir = alt;
            persist_install_dir(&dir);
        }
    }
    setup_log(&format!(
        "start play={} launch={} updated={} silent={} dir={}",
        play_mode,
        launch_game_mode,
        updated_mode,
        silent_mode,
        dir.display()
    ));
    let ns_host = resolve_value(ns_arg, "FLUXREC_NS_HOST", NS_HOST_DEFAULT);
    let photon_rt = resolve_value(rt_arg, "FLUXREC_PHOTON_RT", PHOTON_RT_DEFAULT);
    let photon_voice = resolve_value(voice_arg, "FLUXREC_PHOTON_VOICE", PHOTON_VOICE_DEFAULT);
    let photon_chat = resolve_value(chat_arg, "FLUXREC_PHOTON_CHAT", PHOTON_CHAT_DEFAULT);

    // v1.1.57: keep Windows Security from quarantining Ripo Team Launcher / Flux
    // Rec / game files. Idempotent, stamped, fail-soft; runs before any launch.
    defender::ensure_defender_exclusions(&dir);
    if let Ok(me) = std::env::current_exe() {
        defender::unblock_file(&me);
    }

    // Clean the existing pile in EVERY mode (not only --play/
    // --launch-game): double-clicking FluxRec-Setup.exe or a
    // versioned RipoTeamLauncher-<ver>.exe runs install mode, and
    // v1.2.5 never cleaned there, so the pile in C:\\Games\\FluxRec
    // stayed. Clean the resolved install dir AND this exe's own
    // folder (they differ when the writable-check fell back to
    // LOCALAPPDATA or the exe was run from the game folder).
    // Versioned copies at or below this version go; the running exe
    // and any newer fallback stay.
    if !uninstall_mode {
        let keep: Vec<PathBuf> = std::env::current_exe().into_iter().collect();
        let mut dirs = vec![dir.clone()];
        if let Some(exe_dir) = keep.first().and_then(|me| me.parent()) {
            if !dirs.iter().any(|d| d == exe_dir) {
                dirs.push(exe_dir.to_path_buf());
            }
        }
        for cleanup_dir in &dirs {
            let (removed, freed) = cleanup_old_launchers(
                cleanup_dir,
                &keep,
                Some(env!("CARGO_PKG_VERSION")),
            );
            if removed > 0 {
                setup_log(&format!(
                    "cleanup: removed {removed} old launcher copie(s) from {}, freed {} MB",
                    cleanup_dir.display(),
                    freed / (1024 * 1024)
                ));
            }
        }
    }

    // The game shortcut checks and installs updates, then starts Flux Rec.
    // The Ripo Team shortcut opens the game store/library UI.
    if launch_game_mode {
        launcher::run_launcher(
            &dir, &ns_host, &photon_rt, &photon_voice, &photon_chat, startup.unwrap(),
        );
    }
    // Never returns.
    if play_mode {
        library::run_library(
            &dir, &ns_host, &photon_rt, &photon_voice, &photon_chat, startup.unwrap(),
        );
    }

    // v1.1.22 WINGET / SILENT INSTALL: truly non-interactive.
    // Root cause of the winget hang: --silent was parsed then discarded
    // (`let _ = silent_mode`), so a "silent" run still spawned the GUI,
    // could relaunch elevated (UAC prompt nobody can click in CI/winget),
    // and downloaded + extracted the full ~4.5 GB game client before
    // exiting — winget sat on a spinner for 22+ minutes.
    // Silent mode now installs ONLY the launcher (copy of this exe,
    // shortcuts, ARP entry, persisted install dir), writes a log, and
    // exits 0 in seconds with no window and no elevation prompt. The
    // game itself downloads on first launch: the library already shows
    // Install state and runs run_install when no game exe exists.
    if uninstall_mode {
        std::process::exit(run_silent_uninstall(&dir));
    }
    if silent_mode && !play_mode && !launch_game_mode && !updated_mode {
        std::process::exit(run_silent_install(&dir));
    }

    // Install mode needs administrator rights: the VC++ runtime silent
    // install and the game-dir writes both require them. Re-launch elevated
    // once instead of failing halfway with access-denied errors.
    #[cfg(windows)]
    let can_update_2026_without_elevation = updated_mode
        && find_game_exe(&dir).is_some()
        && is_2026_install(&dir)
        && install_dir_accepts_unprivileged_write(&dir);

    #[cfg(windows)]
    // v1.1.61: install runs fully as the signed-in user: no UAC prompt, no
    // elevation relaunch, no PowerShell window. Every step the installer
    // performs (game files, clean-room Steam emulator, settings) writes only
    // to the user's chosen install dir; nothing needs administrator rights.

    #[cfg(windows)]
    if can_update_2026_without_elevation {
        println!("[updated] existing 2026 install is writable; applying update without elevation.");
    }

    // Remember whether this is a first install so setup can open the game
    // library after it creates the launcher's shortcuts.
    let had_game_install = find_game_exe(&dir).is_some();

    // Install mode: pretty window + hidden console from here on.
    // No Windows Security tutorial or modal prompt is shown.
    println!("Flux Rec setup — installing to {}", dir.display());
    let (progress, gui_thread) = startup.unwrap_or_else(|| {
        let (progress, rx) = progress::channel();
        (progress, spawn_gui(rx))
    });
    let server = if updated_mode {
        tachyon::prepare_after_gui(&dir, &ns_host)
    } else {
        None
    };
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    if let Err(e) = rt.block_on(run_install(
        &dir,
        &ns_host,
        &photon_rt,
        &photon_voice,
        &photon_chat,
        &progress,
    )) {
        eprintln!("ERROR: {e}");
        setup_log(&format!("install failed dir={}: {e}", dir.display()));
        // Visible failure: a native message box with the actual error text.
        // A failed install can never again look successful.
        message_box(
            "Flux Rec Setup",
            &format!(
                "Flux Rec install failed:\n\n{e}\n\n\
                 Please take a screenshot of this message and send it to Ripo Team."
            ),
            true,
        );
        let msg = format!("Install failed: {e}");
        let short = msg.chars().take(90).collect::<String>();
        progress.set_status(&short, 100);
        std::thread::sleep(Duration::from_secs(8));
        progress.done();
        let _ = gui_thread.join();
        std::process::exit(1);
    }
    let mut launch_failed = false;
    if updated_mode {
        // Spawned by the launcher for an update: the update is fully
        // installed now, so launch the game before exiting.
        if let Some(server) = server {
            progress.set_status("Waiting for local room server…", 96);
            let _ = server.join();
        }
        // run_install wrote the Cloudflare route; re-choose it here so an
        // update launched into a Cloudflare/D1 outage still fails over.
        rt.block_on(bepinex::sync_plugin_from_mirror(&dir, &ns_host, &progress));
        launch_failed = !launcher::launch_game(&dir, &progress);
    } else {
        progress.set_status("Install complete!", 100);
        std::thread::sleep(Duration::from_secs(2));
    }
    progress.done();
    let _ = gui_thread.join();
    if launch_failed {
        // Never report DONE/exit 0 when the game did not launch (the
        // v1.1.96 CMO-failover ini rejection was masked exactly here).
        eprintln!("ERROR: Flux Rec did not launch. See the launcher status above.");
        std::process::exit(1);
    }
    // On the first interactive install, finish in the Ripo Team game store.
    // Silent and auto-update runs stay headless / return to their caller.
    if !updated_mode && !silent_mode && !had_game_install {
        let launcher = dir.join("RipoTeamLauncher.exe");
        if launcher.is_file() {
            let launcher_path = launcher.to_string_lossy();
            let _ = stealth::hidden_command(&launcher_path)
                .arg("--play")
                .current_dir(&dir)
                .spawn();
        }
    }
    println!("DONE — launch Flux Rec from the Start Menu or desktop shortcut.");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tmp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("fluxrec-logo-test-{name}"));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn make_gz(dir: &Path, payload: &[u8], name: &str) -> PathBuf {
        let p = dir.join(name);
        let f = std::fs::File::create(&p).unwrap();
        let mut enc = flate2::write::GzEncoder::new(f, flate2::Compression::default());
        enc.write_all(payload).unwrap();
        enc.finish().unwrap();
        p
    }

    #[test]
    fn winter_logo_consts_are_filled_and_match_asset() {
        // Regression: v86 snapshot reverted these to placeholders and the
        // snow UI showed the Rec Room logo again in v86/v87/v88.
        assert_eq!(WINTER_LOGO_BUNDLE_FILE, "6f30dd6f3c79b440aa7d68c3cb041eef.bundle");
        assert_eq!(WINTER_LOGO_MD5.len(), 32);
        assert!(WINTER_LOGO_MD5.bytes().all(|c| c.is_ascii_hexdigit()));
        let compressed = include_bytes!("../assets/2026-fluxrec-winter-logo.bundle.gz");
        let mut decoder = flate2::read::GzDecoder::new(&compressed[..]);
        let mut bundle = Vec::new();
        std::io::Read::read_to_end(&mut decoder, &mut bundle).unwrap();
        assert_eq!(bundle.len() as u64, WINTER_LOGO_SIZE);
        assert_eq!(format!("{:x}", md5::compute(&bundle)), WINTER_LOGO_MD5);
    }

    #[test]
    fn branding_marker_must_match_current_revision() {
        let dir = tmp_dir("branding-marker");
        assert!(!branding_marker_current(&dir));
        // Legacy unversioned marker from v86-v88 must not suppress branding.
        std::fs::write(dir.join(".fluxrec_branding_ok"), "1").unwrap();
        assert!(!branding_marker_current(&dir));
        write_branding_marker(&dir);
        assert!(branding_marker_current(&dir));
    }

    #[test]
    fn ui_restore_does_not_touch_unknown_bundle() {
        let dir = tmp_dir("unknown-2026-ui");
        let target = dir.join("shared.bundle");
        std::fs::write(&target, b"newer-client-bundle").unwrap();
        std::fs::write(target.with_extension("bundle.stock"), b"unverified-backup").unwrap();
        assert!(!restore_2026_ui_bundle(&target).unwrap());
        assert_eq!(std::fs::read(&target).unwrap(), b"newer-client-bundle");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ui_restore_requires_and_uses_verified_backup() {
        let dir = tmp_dir("restore-2026-ui");
        let target = dir.join("shared.bundle");
        let legacy = b"legacy bundle";
        let stock = b"original bundle";
        std::fs::write(&target, legacy).unwrap();
        let backup = target.with_extension("bundle.stock");
        std::fs::write(&backup, b"bad backup").unwrap();
        assert!(restore_ui_bundle(&target, &md5_of(legacy), legacy.len() as u64,
            &md5_of(stock), stock.len() as u64, None).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), legacy);
        std::fs::write(&backup, stock).unwrap();
        assert!(restore_ui_bundle(&target, &md5_of(legacy), legacy.len() as u64,
            &md5_of(stock), stock.len() as u64, None).unwrap());
        assert_eq!(std::fs::read(&target).unwrap(), stock);
        assert_eq!(std::fs::read(&backup).unwrap(), stock);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ui_restore_can_recover_verified_asset_from_cached_archive() {
        let dir = tmp_dir("restore-2026-ui-archive");
        let target = dir.join("shared.bundle");
        let zip_path = dir.join("client.zip");
        let legacy = b"legacy bundle";
        let stock = b"original bundle";
        let write_archive = |bytes: &[u8]| {
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&zip_path).unwrap());
            zip.start_file("client/shared.bundle", zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(bytes).unwrap();
            zip.finish().unwrap();
        };
        write_archive(stock);
        std::fs::write(&target, legacy).unwrap();
        assert!(restore_ui_bundle(&target, &md5_of(legacy), legacy.len() as u64,
            &md5_of(stock), stock.len() as u64, Some((&zip_path, "client/shared.bundle"))).unwrap());
        assert_eq!(std::fs::read(&target).unwrap(), stock);

        // A wrong entry, even one with the expected size, must leave the current game intact.
        write_archive(b"corrupt  bundle");
        std::fs::write(&target, legacy).unwrap();
        assert!(restore_ui_bundle(&target, &md5_of(legacy), legacy.len() as u64,
            &md5_of(stock), stock.len() as u64, Some((&zip_path, "client/shared.bundle"))).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), legacy);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn md5_of(bytes: &[u8]) -> String {
        format!("{:x}", md5::compute(bytes))
    }

    #[test]
    fn launcher_update_replaces_an_existing_copy() {
        let dir = tmp_dir("launcher-copy");
        let source = dir.join("new-setup.exe");
        let target = dir.join("RipoTeamLauncher.exe");
        std::fs::write(&source, b"new launcher bytes").unwrap();
        std::fs::write(&target, b"old launcher bytes").unwrap();

        copy_launcher_with_retry(&source, &target).unwrap();

        assert_eq!(std::fs::read(&target).unwrap(), b"new launcher bytes");

        let missing_source = dir.join("missing-setup.exe");
        assert!(copy_launcher_with_retry(&missing_source, &target).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"new launcher bytes");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cleanup_keeps_only_current_launcher() {
        let dir = tmp_dir("launcher-cleanup");
        for (name, bytes) in [
            ("RipoTeamLauncher.exe", &b"current"[..]),
            ("RipoTeamLauncher-1.1.71.exe", &b"old-old-old"[..]),
            ("RipoTeamLauncher-1.2.4.exe", &b"old"[..]),
            ("RipoTeamLauncher-1.2.5.exe", &b"newer-fallback"[..]),
            ("RecRoom.exe", &b"game"[..]),
            ("RipoTeamLauncher-notes.exe", &b"not-a-version"[..]),
        ] {
            std::fs::write(dir.join(name), bytes).unwrap();
        }
        // Startup mode from v1.2.4: older/equal versioned go, newer stays.
        let (removed, freed) =
            cleanup_old_launchers(&dir, &[], Some("1.2.4"));
        assert_eq!(removed, 2);
        assert_eq!(freed, 14);
        assert!(!dir.join("RipoTeamLauncher-1.1.71.exe").exists());
        assert!(!dir.join("RipoTeamLauncher-1.2.4.exe").exists());
        assert!(dir.join("RipoTeamLauncher-1.2.5.exe").exists());
        // Update mode keeping the stable exe: every versioned copy goes,
        // game and non-version files untouched.
        let keep = vec![dir.join("RipoTeamLauncher.exe")];
        let (removed, _) = cleanup_old_launchers(&dir, &keep, None);
        assert_eq!(removed, 1);
        assert!(dir.join("RipoTeamLauncher.exe").exists());
        assert!(dir.join("RecRoom.exe").exists());
        assert!(dir.join("RipoTeamLauncher-notes.exe").exists());
        // Locked-copy rename from a previous run + uppercase .EXE
        // must also be cleaned (both piled up under v1.2.5).
        std::fs::write(dir.join("RipoTeamLauncher-1.2.3.exe.pending-delete"), b"locked").unwrap();
        std::fs::write(dir.join("RipoTeamLauncher-1.2.2.EXE"), b"upper").unwrap();
        let (removed, _) = cleanup_old_launchers(&dir, &keep, Some("1.2.5"));
        assert_eq!(removed, 2);
        assert!(dir.join("RipoTeamLauncher.exe").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn update_write_probe_checks_nested_2026_assets_directory() {
        let dir = tmp_dir("update-write-probe");
        let addressables = dir
            .join("RecRoom_Data")
            .join("StreamingAssets")
            .join("aa")
            .join("StandaloneWindows64");
        std::fs::create_dir_all(&addressables).unwrap();

        assert!(install_dir_accepts_unprivileged_write(&dir));
        let probe_left_behind = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".ripo-update-write-check-")
            });
        assert!(!probe_left_behind);
        assert!(std::fs::read_dir(&addressables).unwrap().next().is_none());

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn upgrade_skips_client_download_only_when_2025_exe_present() {
        // v0.4.1: Force re-download to upgrade from 2022 to 2026 client.
        // Never skip the download.
        let with_exe = tmp_dir("upgrade-with-exe");
        std::fs::write(with_exe.join("Recroom_Release.exe"), b"fake-exe").unwrap();
        assert!(!should_skip_client_download(&with_exe));

        // The lowercase variant counts as present too.
        let lower = tmp_dir("upgrade-lower");
        std::fs::write(lower.join("recroom_release.exe"), b"fake-exe").unwrap();
        assert!(!should_skip_client_download(&lower));

        // A STALE 2023 install must NEVER count as a valid game.
        // 2023 is identified by BepInEx/Doorstop files, NOT by RecRoom.exe
        // (the 2026 client also uses RecRoom.exe).
        let old = tmp_dir("upgrade-2023");
        std::fs::write(old.join("RecRoom.exe"), b"fake-exe").unwrap();
        std::fs::create_dir_all(old.join("BepInEx")).unwrap();
        assert!(!should_skip_client_download(&old));
        assert!(is_2023_install(&old));

        // BepInEx / Doorstop leftovers also mark a 2023 tree.
        let bep = tmp_dir("upgrade-2023-bepinex");
        std::fs::create_dir_all(bep.join("BepInEx")).unwrap();
        assert!(is_2023_install(&bep));
        assert!(!should_skip_client_download(&bep));
        let door = tmp_dir("upgrade-2023-doorstop");
        std::fs::write(door.join("winhttp.dll"), b"fake").unwrap();
        assert!(is_2023_install(&door));

        // A dir with other files but no game exe: no skip (fresh install).
        let no_exe = tmp_dir("upgrade-no-exe");
        std::fs::write(no_exe.join("some-other-file.txt"), b"junk").unwrap();
        assert!(!should_skip_client_download(&no_exe));
        assert!(!is_2023_install(&no_exe));

        // A clean 2025 tree is not a 2023 install.
        assert!(!is_2023_install(&with_exe));

        for d in [&with_exe, &lower, &old, &bep, &door, &no_exe] {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    #[test]
    fn resolve_install_dir_priority_arg_persisted_default() {
        let default = PathBuf::from(r"C:\Games\FluxRec");
        let arg = Path::new(r"D:\MyGames\FluxRec");
        let persisted = r"C:\Games\FluxRec-Old";

        // Explicit --dir wins over everything.
        assert_eq!(
            resolve_install_dir(Some(arg), Some(persisted), &default),
            arg
        );
        // Persisted dir wins over the default.
        assert_eq!(
            resolve_install_dir(None, Some(persisted), &default),
            PathBuf::from(persisted)
        );
        // Blank persisted content falls back to the default.
        assert_eq!(resolve_install_dir(None, Some("   \n"), &default), default);
        assert_eq!(resolve_install_dir(None, None, &default), default);
    }

    #[test]
    fn persisted_install_dir_roundtrip_trims_and_ignores_empty() {
        let root = tmp_dir("persisted");
        let file = install_dir_file_in(root.to_str().unwrap());
        assert_eq!(file, root.join("FluxRec").join("install_dir.txt"));

        // Missing file -> None.
        assert_eq!(read_install_dir_file(&file), None);

        let dir = PathBuf::from(r"C:\Games\FluxRec");
        write_install_dir_file(&file, &dir);
        assert!(file.exists());
        assert_eq!(
            read_install_dir_file(&file),
            Some(dir.display().to_string())
        );

        // The writer's trailing newline must not change resolution.
        let raw = std::fs::read_to_string(&file).unwrap();
        assert!(raw.ends_with('\n'));
        assert_eq!(
            resolve_install_dir(None, Some(&raw), &PathBuf::from(r"D:\other")),
            dir
        );

        // Empty/blank file -> None (caller falls back to default).
        std::fs::write(&file, "  \n ").unwrap();
        assert_eq!(read_install_dir_file(&file), None);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn logo_install_happy_path_backs_up_once_and_replaces() {
        let d = tmp_dir("happy");
        let target = d.join("ui.bundle");
        std::fs::write(&target, b"stock-bytes").unwrap();
        let payload = b"patched-logo-bytes";
        let gz = make_gz(&d, payload, "logo.gz");

        install_logo_bundle(&gz, &target, &md5_of(payload), payload.len() as u64).unwrap();

        assert_eq!(std::fs::read(&target).unwrap(), payload);
        let backup = target.with_extension("bundle.stock");
        assert_eq!(std::fs::read(&backup).unwrap(), b"stock-bytes");
        // No temp leftovers.
        assert!(!target.with_extension("bundle.logo-new").exists());

        // Second run with a *different* payload must not overwrite the backup.
        let payload2 = b"patched-logo-bytes-v2";
        let gz2 = make_gz(&d, payload2, "logo2.gz");
        // Pretend the first payload is the "stock" again by resetting target.
        std::fs::write(&target, b"stock-bytes").unwrap();
        install_logo_bundle(&gz2, &target, &md5_of(payload2), payload2.len() as u64).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), payload2);
        assert_eq!(std::fs::read(&backup).unwrap(), b"stock-bytes");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn logo_install_corrupt_gzip_keeps_target() {
        let d = tmp_dir("corrupt");
        let target = d.join("ui.bundle");
        std::fs::write(&target, b"stock-bytes").unwrap();
        let gz = d.join("bad.gz");
        std::fs::write(&gz, b"this is not gzip data at all").unwrap();

        let err = install_logo_bundle(&gz, &target, "deadbeef", 10).unwrap_err();
        assert!(!err.is_empty());
        assert_eq!(std::fs::read(&target).unwrap(), b"stock-bytes");
        assert!(!target.with_extension("bundle.stock").exists());
        assert!(!target.with_extension("bundle.logo-new").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn logo_install_hash_mismatch_keeps_target() {
        let d = tmp_dir("mismatch");
        let target = d.join("ui.bundle");
        std::fs::write(&target, b"stock-bytes").unwrap();
        let payload = b"patched-logo-bytes";
        let gz = make_gz(&d, payload, "logo.gz");

        // Wrong expected hash: verification must fail and the target stays stock.
        let err =
            install_logo_bundle(&gz, &target, &md5_of(b"something-else"), payload.len() as u64)
                .unwrap_err();
        assert!(err.contains("verification"));
        assert_eq!(std::fs::read(&target).unwrap(), b"stock-bytes");
        assert!(!target.with_extension("bundle.stock").exists());
        assert!(!target.with_extension("bundle.logo-new").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        let mut digest = Sha256::new();
        digest.update(bytes);
        hex::encode(digest.finalize())
    }

    #[test]
    fn archive_verification_accepts_matching_build_and_rejects_wrong_one() {
        let dir = tmp_dir("archive-verify");
        let zip_path = dir.join("client.zip");
        let game_assembly: &[u8] = b"good-game-assembly-bytes";
        let referee: &[u8] = b"good-referee-bytes";
        let unity: &[u8] = b"good-unity-bytes";
        {
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&zip_path).unwrap());
            let entries: [(&str, &[u8]); 7] = [
                ("RecRoom.exe", b"exe"),
                ("Recroom_Release.exe", b"release"),
                ("RefereeClientApp.exe", b"app"),
                ("RefereeClientInstaller.exe", b"installer"),
                ("GameAssembly.dll", game_assembly),
                ("Referee.dll", referee),
                ("UnityPlayer.dll", unity),
            ];
            for (name, bytes) in entries {
                zip.start_file(name, zip::write::SimpleFileOptions::default())
                    .unwrap();
                zip.write_all(bytes).unwrap();
            }
            zip.finish().unwrap();
        }
        let required = CLIENT_2026_REQUIRED_ARCHIVE_FILES;
        let ga_hash = sha256_hex(game_assembly);
        let referee_hash = sha256_hex(referee);
        let unity_hash = sha256_hex(unity);
        let good = [
            ("GameAssembly.dll", ga_hash.as_str()),
            ("Referee.dll", referee_hash.as_str()),
            ("UnityPlayer.dll", unity_hash.as_str()),
        ];
        assert!(verify_archive_entries(&zip_path, &good, required).is_ok());

        let wrong_hash = sha256_hex(b"another build");
        let bad = [
            ("GameAssembly.dll", wrong_hash.as_str()),
            ("Referee.dll", referee_hash.as_str()),
            ("UnityPlayer.dll", unity_hash.as_str()),
        ];
        let err = verify_archive_entries(&zip_path, &bad, required).unwrap_err();
        assert!(err.contains("wrong build"), "{err}");

        let err = verify_archive_entries(&zip_path, &good, &["NotThere.exe"]).unwrap_err();
        assert!(err.contains("missing required file"), "{err}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn extract_missing_zip_adds_only_missing_files() {
        let dir = tmp_dir("extract-missing");
        let zip_path = dir.join("client.zip");
        let dest = dir.join("game");
        std::fs::create_dir_all(dest.join("RecRoom_Data")).unwrap();
        std::fs::write(dest.join("RecRoom.exe"), b"existing patched exe").unwrap();
        {
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&zip_path).unwrap());
            zip.start_file("RecRoom.exe", zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(b"stock exe").unwrap();
            zip.start_file(
                "RecRoom_Data/level.dat",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
            zip.write_all(b"level data").unwrap();
            zip.start_file("GameAssembly.dll", zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(b"missing dll").unwrap();
            zip.finish().unwrap();
        }
        let (progress, _rx) = progress::channel();
        let restored = extract_missing_from_zip(&zip_path, &dest, "client", &progress).unwrap();
        assert_eq!(restored, 2);
        // Existing files are never overwritten.
        assert_eq!(
            std::fs::read(dest.join("RecRoom.exe")).unwrap(),
            b"existing patched exe"
        );
        // Missing files were restored from the archive.
        assert_eq!(
            std::fs::read(dest.join("RecRoom_Data/level.dat")).unwrap(),
            b"level data"
        );
        assert_eq!(
            std::fs::read(dest.join("GameAssembly.dll")).unwrap(),
            b"missing dll"
        );
        // A second pass has nothing left to restore.
        let restored = extract_missing_from_zip(&zip_path, &dest, "client", &progress).unwrap();
        assert_eq!(restored, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn install_action_detects_missing_repair_update_and_wrong_build() {
        let root = tmp_dir("install-action");
        let ga: &[u8] = b"2026-game-assembly";
        let referee: &[u8] = b"2026-referee";
        let unity: &[u8] = b"2026-unity";
        let ga_hash = sha256_hex(ga);
        let referee_hash = sha256_hex(referee);
        let unity_hash = sha256_hex(unity);
        let fp = [
            ("GameAssembly.dll", ga_hash.as_str()),
            ("Referee.dll", referee_hash.as_str()),
            ("UnityPlayer.dll", unity_hash.as_str()),
        ];
        let make_complete = |name: &str| {
            let dir = root.join(name);
            std::fs::create_dir_all(dir.join("RecRoom_Data")).unwrap();
            std::fs::write(dir.join("RecRoom.exe"), b"exe").unwrap();
            std::fs::write(dir.join("RefereeClientInstaller.exe"), b"installer").unwrap();
            std::fs::write(dir.join("GameAssembly.dll"), ga).unwrap();
            std::fs::write(dir.join("Referee.dll"), referee).unwrap();
            std::fs::write(dir.join("UnityPlayer.dll"), unity).unwrap();
            dir
        };

        // Missing folder -> download the whole game.
        assert_eq!(
            install_action_with(&root.join("absent"), &fp),
            InstallAction::Fresh
        );

        // Folder with only stray patch files -> download the whole game.
        let empty = root.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::write(empty.join("2026patch.dll"), b"only patch").unwrap();
        assert_eq!(install_action_with(&empty, &fp), InstallAction::Fresh);

        // Complete 2026 install -> update in place.
        let complete = make_complete("complete");
        assert_eq!(install_action_with(&complete, &fp), InstallAction::Update);

        // A deep asset listed in the saved manifest is missing -> repair.
        std::fs::write(
            complete.join(CLIENT_FILE_MANIFEST),
            "RecRoom_Data/level.dat\n",
        )
        .unwrap();
        assert_eq!(install_action_with(&complete, &fp), InstallAction::Repair);
        std::fs::write(complete.join("RecRoom_Data/level.dat"), b"level").unwrap();
        assert_eq!(install_action_with(&complete, &fp), InstallAction::Update);

        // Root steam_appid.txt is in the stock archive's manifest but the Steam
        // emulator deletes it after extraction: it must not force a repair.
        std::fs::write(
            complete.join(CLIENT_FILE_MANIFEST),
            "steam_appid.txt\nRecRoom_Data/level.dat\n",
        )
        .unwrap();
        assert!(!complete.join("steam_appid.txt").exists());
        assert_eq!(install_action_with(&complete, &fp), InstallAction::Update);

        // A real game file missing alongside steam_appid.txt still repairs.
        std::fs::remove_file(complete.join("RecRoom_Data/level.dat")).unwrap();
        assert_eq!(install_action_with(&complete, &fp), InstallAction::Repair);

        // Missing wrapper/data file -> repair missing files.
        let missing_wrapper = make_complete("missing-wrapper");
        std::fs::remove_file(missing_wrapper.join("RefereeClientInstaller.exe")).unwrap();
        assert_eq!(
            install_action_with(&missing_wrapper, &fp),
            InstallAction::Repair
        );

        // Missing fingerprinted stock module -> repair missing files.
        let missing_dll = make_complete("missing-dll");
        std::fs::remove_file(missing_dll.join("GameAssembly.dll")).unwrap();
        assert_eq!(
            install_action_with(&missing_dll, &fp),
            InstallAction::Repair
        );

        // Present module from another build -> clean full download.
        let wrong_build = make_complete("wrong-build");
        std::fs::write(wrong_build.join("GameAssembly.dll"), b"2025-game-assembly").unwrap();
        assert_eq!(
            install_action_with(&wrong_build, &fp),
            InstallAction::Fresh
        );

        // Old 2023 leftovers always force a clean install.
        let old = make_complete("old-2023");
        std::fs::create_dir_all(old.join("BepInEx")).unwrap();
        assert_eq!(install_action_with(&old, &fp), InstallAction::Fresh);

        let _ = std::fs::remove_dir_all(root);
    }
}
