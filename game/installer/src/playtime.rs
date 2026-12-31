//! Local playtime tracking for the launcher (console-mode hub / hero meta).
//!
//! Honest by construction: a fresh install has no stats file and shows
//! "Not played yet". Nothing is estimated or backfilled. When the game is
//! actually launched (library Play, the desktop `--launch-game` shortcut,
//! or the post-update auto-launch — all funnel through
//! `launcher::launch_game_with_overlay`, the single recording point), the
//! launcher records the launch (count + last-played
//! timestamp) and spawns a detached copy of itself with
//! `--track-playtime <session-start-epoch>`; that watcher polls for the game
//! process and accumulates real elapsed seconds into the same stats file
//! while the game is running, then exits when the game closes. Because the
//! watcher accumulates incrementally (and caps each tick, so sleep/hibernate
//! time is not counted), killing it mid-session loses at most one tick.
//!
//! Storage follows the existing launcher pattern (see `library::state_dir`):
//! `%LOCALAPPDATA%\RipoTeamLauncher\playtime.txt`, plain `key=value` lines
//! like `theme.txt` / `onboarding.txt` beside it.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

/// Longest single session the watcher will credit (24h). Guards against a
/// stuck watcher or a same-named process crediting forever.
pub const MAX_SESSION_SECONDS: u64 = 24 * 60 * 60;
/// Longest gap between two watcher ticks that still counts as played time.
/// A longer gap means the PC slept/hibernated (or the watcher was starved),
/// so only this much is credited for that tick.
pub const MAX_TICK_SECONDS: u64 = 120;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PlayStats {
    /// Total seconds the game process was observed running after a
    /// launcher-started session.
    pub total_seconds: u64,
    /// How many times Play successfully launched the game.
    pub launches: u64,
    /// Unix epoch of the most recent successful launch (0 = never).
    pub last_played_epoch: u64,
    /// Unix epoch the current tracked session started (0 = none running).
    pub session_start_epoch: u64,
}

pub fn now_epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Same state folder as the rest of the launcher's small state files.
fn state_dir() -> PathBuf {
    std::env::var("LOCALAPPDATA")
        .map(|l| PathBuf::from(l).join("RipoTeamLauncher"))
        .unwrap_or_else(|_| PathBuf::from("."))
}

pub fn stats_path() -> PathBuf {
    state_dir().join("playtime.txt")
}

pub fn load() -> PlayStats {
    std::fs::read_to_string(stats_path())
        .map(|text| parse(&text))
        .unwrap_or_default()
}

pub fn save(stats: &PlayStats) {
    let path = stats_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    // Write-then-rename, never truncate in place: the GUI reloads this
    // file about once a second and a second launch can read it while the
    // watcher writes. A reader that caught a truncated/partial file used
    // to parse zeroes, and the next save from that state wiped the real
    // totals. Rename replaces atomically (MoveFileEx REPLACE_EXISTING on
    // Windows via std), so readers only ever see a complete file. The
    // pid suffix keeps the watcher and a launching process from sharing
    // one temp file.
    let tmp = path.with_extension(format!("txt.tmp{}", std::process::id()));
    if std::fs::write(&tmp, serialize(stats)).is_ok() {
        if std::fs::rename(&tmp, &path).is_err() {
            // Fall back to a direct write rather than losing the update.
            let _ = std::fs::write(&path, serialize(stats));
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

pub fn parse(text: &str) -> PlayStats {
    let mut stats = PlayStats::default();
    for line in text.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let Ok(value) = value.trim().parse::<u64>() else {
            continue;
        };
        match key.trim() {
            "total_seconds" => stats.total_seconds = value,
            "launches" => stats.launches = value,
            "last_played_epoch" => stats.last_played_epoch = value,
            "session_start_epoch" => stats.session_start_epoch = value,
            _ => {}
        }
    }
    stats
}

pub fn serialize(stats: &PlayStats) -> String {
    format!(
        "total_seconds={}\nlaunches={}\nlast_played_epoch={}\nsession_start_epoch={}\n",
        stats.total_seconds, stats.launches, stats.last_played_epoch, stats.session_start_epoch
    )
}

/// Record a successful launch. Returns the session start to hand to the
/// watcher process.
pub fn record_launch(stats: &mut PlayStats, now: u64) -> u64 {
    stats.launches = stats.launches.saturating_add(1);
    stats.last_played_epoch = now;
    stats.session_start_epoch = now;
    now
}

/// Credit one watcher tick: `elapsed` real seconds since the previous tick,
/// capped so sleep/hibernate gaps and runaway sessions cannot inflate the
/// total. `session_elapsed` is seconds since the session started.
pub fn accumulate_tick(stats: &mut PlayStats, elapsed: u64, session_elapsed: u64) {
    if session_elapsed > MAX_SESSION_SECONDS {
        return;
    }
    stats.total_seconds = stats
        .total_seconds
        .saturating_add(elapsed.min(MAX_TICK_SECONDS));
}

/// "0 min" / "45 min" under an hour, then "1 hour" / "1.5 hours" / "12 hours".
pub fn format_playtime(total_seconds: u64) -> String {
    if total_seconds < 3600 {
        let minutes = total_seconds / 60;
        return format!("{minutes} min");
    }
    let hours = total_seconds as f64 / 3600.0;
    if (hours - hours.round()).abs() < 0.05 {
        let whole = hours.round() as u64;
        if whole == 1 {
            "1 hour".to_string()
        } else {
            format!("{whole} hours")
        }
    } else {
        format!("{hours:.1} hours")
    }
}

/// Days since the Unix epoch -> (year, month, day), proleptic Gregorian
/// (Howard Hinnant's civil-from-days algorithm).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m, d)
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// "Not played yet" / "Today" / "Yesterday" / "12 Dec 2026" (UTC day
/// boundaries; the label is a date, not a clock time).
pub fn format_last_played(last_played_epoch: u64, now: u64) -> String {
    if last_played_epoch == 0 {
        return "Not played yet".to_string();
    }
    let day = (last_played_epoch / 86_400) as i64;
    let today = (now / 86_400) as i64;
    if day >= today {
        return "Today".to_string();
    }
    if day == today - 1 {
        return "Yesterday".to_string();
    }
    let (year, month, date) = civil_from_days(day);
    format!("{date} {} {year}", MONTHS[(month - 1) as usize])
}

/// Record the launch in the stats file and spawn the detached watcher that
/// accumulates time while the game runs. Call only after the game process
/// was actually started. Infallible: tracking must never block a launch.
pub fn record_launch_and_watch() {
    let mut stats = load();
    let start = record_launch(&mut stats, now_epoch());
    save(&stats);
    if let Ok(exe) = std::env::current_exe() {
        let _ = crate::stealth::hidden_command(&exe.to_string_lossy())
            .arg("--track-playtime")
            .arg(start.to_string())
            .spawn();
    }
}

/// Watcher body (`--track-playtime <start>`): poll for the game process,
/// credit elapsed time while it runs, clear the session and exit when it
/// closes. If the game never appears within the grace period (launch died
/// after spawn), exit without crediting anything.
pub fn watch_session(session_start: u64) {
    // 5s, not 20s: with a 20s tick a short session (open the game, check
    // something, close) credited 0 seconds, and the final partial tick of
    // every session was lost. One tasklist poll per 5s is negligible next
    // to the game (the library's Playing Now poll already runs every 3s).
    const TICK: std::time::Duration = std::time::Duration::from_secs(5);
    const GRACE_SECONDS: u64 = 180;
    let mut last_tick = now_epoch().max(session_start);
    let mut seen_running = false;
    loop {
        std::thread::sleep(TICK);
        let now = now_epoch();
        if now.saturating_sub(session_start) > MAX_SESSION_SECONDS {
            break;
        }
        if game_running() {
            seen_running = true;
            let mut stats = load();
            // Only the watcher for the recorded session credits time; a
            // newer launch replaces the session and this watcher stands down.
            if stats.session_start_epoch != session_start {
                return;
            }
            accumulate_tick(
                &mut stats,
                now.saturating_sub(last_tick),
                now.saturating_sub(session_start),
            );
            save(&stats);
        } else if seen_running {
            // Game just closed: credit the final partial tick (capped at
            // one tick, since exit is only observed at this poll) instead
            // of dropping up to a tick of real play every session.
            let mut stats = load();
            if stats.session_start_epoch == session_start {
                accumulate_tick(
                    &mut stats,
                    now.saturating_sub(last_tick).min(TICK.as_secs()),
                    now.saturating_sub(session_start),
                );
                save(&stats);
            }
            break;
        } else if now.saturating_sub(session_start) > GRACE_SECONDS {
            break;
        }
        last_tick = now;
    }
    let mut stats = load();
    if stats.session_start_epoch == session_start {
        stats.session_start_epoch = 0;
        save(&stats);
    }
}

/// Does `tasklist /NH` output show the game? Both process names count:
/// `RecRoom.exe` is the 2026 client, `Recroom_Release.exe` is the wrapper
/// name the close-game popup also kills (library::CloseGame) — watching
/// only the first meant a session running under the second name never
/// accumulated a second. Case-insensitive: tasklist echoes the image
/// name as stored on disk, which is not guaranteed to match our casing.
pub(crate) fn tasklist_shows_game(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    lower.contains("recroom.exe") || lower.contains("recroom_release.exe")
}

#[cfg(windows)]
pub(crate) fn game_running() -> bool {
    // tasklist is present on every supported Windows; one unfiltered
    // poll per watcher tick is negligible next to the game itself.
    let output = crate::stealth::hidden_command("tasklist.exe")
        .arg("/NH")
        .output();
    match output {
        Ok(out) => tasklist_shows_game(&String::from_utf8_lossy(&out.stdout)),
        Err(_) => false,
    }
}

#[cfg(not(windows))]
pub(crate) fn game_running() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_install_is_zero_and_not_played_yet() {
        let stats = parse("");
        assert_eq!(stats, PlayStats::default());
        assert_eq!(format_playtime(stats.total_seconds), "0 min");
        assert_eq!(format_last_played(stats.last_played_epoch, 1_800_000_000), "Not played yet");
    }

    #[test]
    fn parse_serialize_roundtrip_and_garbage_tolerated() {
        let stats = PlayStats {
            total_seconds: 5_400,
            launches: 3,
            last_played_epoch: 1_767_225_600,
            session_start_epoch: 1_767_225_600,
        };
        assert_eq!(parse(&serialize(&stats)), stats);
        let messy = "total_seconds=90\nnonsense\nlaunches=abc\nlaunches=2\nunknown=9\n";
        let parsed = parse(messy);
        assert_eq!(parsed.total_seconds, 90);
        assert_eq!(parsed.launches, 2);
    }

    #[test]
    fn record_launch_counts_and_stamps() {
        let mut stats = PlayStats::default();
        let start = record_launch(&mut stats, 1_000);
        assert_eq!(start, 1_000);
        assert_eq!(stats.launches, 1);
        assert_eq!(stats.last_played_epoch, 1_000);
        assert_eq!(stats.session_start_epoch, 1_000);
        record_launch(&mut stats, 2_000);
        assert_eq!(stats.launches, 2);
        assert_eq!(stats.last_played_epoch, 2_000);
    }

    #[test]
    fn accumulate_caps_sleep_gaps_and_runaway_sessions() {
        let mut stats = PlayStats::default();
        accumulate_tick(&mut stats, 20, 20);
        assert_eq!(stats.total_seconds, 20);
        // PC slept for an hour between ticks: only the cap is credited.
        accumulate_tick(&mut stats, 3600, 3620);
        assert_eq!(stats.total_seconds, 20 + MAX_TICK_SECONDS);
        // Past the 24h session cap nothing more is credited.
        accumulate_tick(&mut stats, 20, MAX_SESSION_SECONDS + 1);
        assert_eq!(stats.total_seconds, 20 + MAX_TICK_SECONDS);
    }

    #[test]
    fn tasklist_matches_both_game_process_names_any_case() {
        assert!(tasklist_shows_game("RecRoom.exe  1234 Console  1  500,000 K"));
        assert!(tasklist_shows_game("Recroom_Release.exe  1234 Console"));
        assert!(tasklist_shows_game("RECROOM.EXE  1234 Console"));
        assert!(!tasklist_shows_game("explorer.exe  1234 Console"));
        assert!(!tasklist_shows_game("INFO: No tasks are running"));
        assert!(!tasklist_shows_game(""));
    }

    #[test]
    fn format_playtime_minutes_then_hours() {
        assert_eq!(format_playtime(0), "0 min");
        assert_eq!(format_playtime(59), "0 min");
        assert_eq!(format_playtime(45 * 60), "45 min");
        assert_eq!(format_playtime(3600), "1 hour");
        assert_eq!(format_playtime(5400), "1.5 hours");
        assert_eq!(format_playtime(12 * 3600), "12 hours");
        assert_eq!(format_playtime(100 * 3600 + 1800), "100.5 hours");
    }

    #[test]
    fn format_last_played_labels_and_dates() {
        // 2026-12-30 12:00 UTC.
        let now = 1_798_632_000;
        assert_eq!(format_last_played(now - 3600, now), "Today");
        assert_eq!(format_last_played(now - 86_400, now), "Yesterday");
        // 2026-12-12 12:00 UTC.
        assert_eq!(format_last_played(1_797_076_800, now), "12 Dec 2026");
        // Leap day: 2024-02-29 12:00 UTC, seen from 2026.
        assert_eq!(format_last_played(1_709_208_000, now), "29 Feb 2024");
        // Epoch itself is "never", not 1 Jan 1970.
        assert_eq!(format_last_played(0, now), "Not played yet");
    }
}
