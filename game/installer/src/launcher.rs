//! `--launch-game` mode: the direct Flux Rec entry point.
//!
//! The desktop/Start Menu shortcut points at the installed
//! `RipoTeamLauncher.exe` (a copy of the setup binary) with `--launch-game`.
//! Launch flow, all behind the little Flux Rec window (the console stays
//! hidden the whole time):
//!
//!   0. Check for a newer setup before re-checking the installed game files.
//!   1. If a newer setup exists: "Downloading update\u{2026}" with progress,
//!      then the new setup is spawned with `--updated`. The current launcher
//!      exits so the setup can replace its executable; the setup shows its own
//!      progress window and launches the game after a successful update.
//!   2. Otherwise self-heal the installed components, then launch the game.
//!      `Injector.exe` is started first (it
//!      injects 2025Patch.dll once the game loads), then
//!      `Recroom_Release.exe +forcemode:screen` is spawned with no console
//!      window, the window lingers a moment, then this exits.
//!
//! v0.3.1: 2025-only. The 2023 client (`RecRoom.exe`, BepInEx) is never
//! launched — a 2023 tree triggers the setup migration path instead.
//!
//! Every failure path still ends with the game launching (or a readable
//! status) — an update check can never strand the player.

use std::path::Path;
use std::time::Duration;

use crate::progress::Progress;
use crate::updater::UpdateDecision;

/// Ensure rec.net resolves to localhost to prevent Store WebView hangs.
/// The 2023 client has hardcoded https://rec.net/shop URLs; rec.net is dead
/// (Rec Room shut down June 2026), causing 6s DNS timeouts. Adding a hosts
/// entry makes it fail fast. Fails silently without admin — not critical.
fn ensure_recnet_hosts_entry() {
    let hosts_path = "C:\\Windows\\System32\\drivers\\etc\\hosts";
    let entry = "127.0.0.1 rec.net";

    // Check if already present
    if let Ok(content) = std::fs::read_to_string(hosts_path) {
        if content.contains("rec.net") {
            return;
        }
    }

    // Try to append (fails silently without admin)
    if let Ok(mut file) = std::fs::OpenOptions::new().append(true).open(hosts_path) {
        use std::io::Write;
        let _ = writeln!(file, "\n{}", entry);
    }
}

/// `--launch-game` entry point. Never returns (exits the process).
pub fn run_launcher(
    dir: &Path,
    ns_host: &str,
    photon_rt: &str,
    photon_voice: &str,
    photon_chat: &str,
    startup: (Progress, std::thread::JoinHandle<()>),
) -> ! {
    let (progress, gui_thread) = startup;
    let server = crate::tachyon::prepare_after_gui(dir, ns_host);
    ensure_recnet_hosts_entry();

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();

    // 1. Decide from the actual game folder: missing/empty -> download the
    // full game; existing 2026 client with missing files -> repair only the
    // missing files in place; complete -> continue to update/launch.
    if crate::install_action_launch(dir) != crate::InstallAction::Update {
        progress.set_status("Checking game files\u{2026}", 2);
        let installed = match &rt {
            Ok(r) => r
                .block_on(crate::run_install(
                    dir,
                    ns_host,
                    photon_rt,
                    photon_voice,
                    photon_chat,
                    &progress,
                ))
                .is_ok(),
            Err(_) => false,
        };
        if !installed {
            progress.set_status("Install failed — please run FluxRec-Setup.", 100);
            std::thread::sleep(Duration::from_secs(6));
            progress.done();
            let _ = gui_thread.join();
            std::process::exit(1);
        }
    }

    // v1.1.20 parallel launch checks: local verification (loader, bypass,
    // VC++, quarantine targets) runs on a side thread while the update
    // check waits on the network, instead of serially after it.
    let checks_thread = {
        let dir_owned = dir.to_path_buf();
        let ns_owned = ns_host.to_string();
        std::thread::spawn(move || {
            (
                crate::bepinex::verify_for_launcher(&dir_owned),
                crate::bypass::verify(&dir_owned),
                true, // v1.1.61: clean-room emulator never needs the VC++ runtime
                crate::defender::verify_quarantine_targets(&dir_owned, &ns_owned),
            )
        })
    };

    // Update first, before expensive local component verification and repairs.
    // Reuse a recent successful
    // no-update result so repeated game launches do not block on GitHub.
    // Never sit on GitHub at launch: wait at most a moment for the update check
    // and launch the installed game regardless of the answer.
    let decision = match &rt {
        Ok(r) => r.block_on(crate::updater::check_for_updates_bounded(
            dir,
            &progress,
            Duration::from_millis(1200),
        )),
        Err(_) => UpdateDecision::CheckFailed,
    };
    match decision {
        UpdateDecision::Available {
            version,
            download_url,
            size_bytes,
        } => {
            progress.set_status(
                &format!("Update {version} found \u{2014} installing\u{2026}"),
                84,
            );
            let dest = std::env::temp_dir().join("FluxRec-Setup-update.exe");
            let downloaded = match &rt {
                Ok(r) => r
                    .block_on(crate::updater::download_update(
                        &download_url,
                        &dest,
                        size_bytes,
                        &progress,
                    ))
                    .is_ok(),
                Err(_) => false,
            };
            if downloaded {
                // Hand off to the fresh setup. This launcher is itself the file
                // being replaced, so it must exit before the installer copies
                // the new build into the game directory.
                let dir_s = dir.to_string_lossy().to_string();
                let update_ok = spawn_update(&dest, &dir_s, &progress);
                if update_ok {
                    progress.done();
                    let _ = gui_thread.join();
                    std::process::exit(0);
                }
                progress.set_status(
                    "Update failed \u{2014} launching installed version\u{2026}",
                    90,
                );
            }
            // Download or update failed: fall through and launch the installed
            // game anyway.
        }
        UpdateDecision::CheckFailed => progress.set_status(
            "Update check unavailable \u{2014} launching installed version\u{2026}",
            90,
        ),
        UpdateDecision::UpToDate => {}
    }

    // 1b. Self-heal: the Steam bypass must be intact or the game crashes at
    // launch / shows "Failed to initialize Steam Platform". Verify on every
    // v0.2.6: BepInEx self-heal (FluxLoader removed). Verify the loader is
    // intact; if it is broken, repair it by re-running the BepInEx install
    // step.
    let (loader_state, bypass_state, vcredist_ok, mut av_problems) =
            checks_thread.join().unwrap_or_else(|_| {
                (
                    crate::bepinex::verify_for_launcher(dir),
                    crate::bypass::verify(dir),
                    true, // v1.1.61: clean-room emulator never needs the VC++ runtime
                    crate::defender::verify_quarantine_targets(dir, ns_host),
                )
            });
        if let Err(reason) = loader_state {
            println!("[launcher] 2026 patch broken ({reason}) — repairing.");
            progress.set_status("Repairing game launch support…", 8);
            let client = reqwest::Client::builder()
                .user_agent("FluxRec-Setup/0.2.0")
                .connect_timeout(Duration::from_secs(30))
                .build();
            let repaired = match (&rt, client) {
                (Ok(r), Ok(c)) => r
                    .block_on(crate::bepinex::repair_for_launcher(
                        &c,
                        dir,
                        ns_host,
                        photon_rt,
                        photon_voice,
                        photon_chat,
                        &progress,
                    ))
                    .map_err(|e| {
                        eprintln!("[launcher] 2026 patch repair failed: {e}");
                        e
                    })
                    .is_ok(),
                _ => false,
            };
            if !repaired {
                progress.set_status(
                    "Game support repair failed — please run Ripo Team Launcher setup again.",
                    100,
                );
                std::thread::sleep(Duration::from_secs(6));
                progress.done();
                let _ = gui_thread.join();
                std::process::exit(1);
            }
            println!("[launcher] 2026 patch repaired.");
        }

    // 1c. Plugin auto-update: keep RecNetPlugin.dll in sync with the HF
    // mirror on every launch (fail-soft — offline keeps the installed one).
    // v1.1.87: this also chooses the game route (Cloudflare primary,
    // CMO only on proven CF discovery failure) and writes it into
    // 2026patch.ini; the route is kept so the AV self-heal below does
    // not undo it or demand the ns.rec.net hosts entry on CMO.
    let mut game_route = crate::failover::cf_game_route(ns_host);
    if let Ok(r) = &rt {
        game_route = r.block_on(crate::bepinex::sync_plugin_from_mirror(
            dir, ns_host, &progress,
        ));
    }
    if game_route.via_cmo {
        av_problems.retain(|p| {
            !matches!(p, crate::defender::QuarantineProblem::HostsEntryMissing)
        });
    }

    // Continue to the client only after repairing this state; never let the
    // game hit the broken state.
    //
    // 1d. AV self-heal (defender.rs, 2026-09-24): Windows Security
    // quarantined a game file on Armin's PC, hanging the game at
    // "Connecting to server...". Verify the quarantine-prone files too.
    {
        let broken_reason: Option<String> = match (&bypass_state, vcredist_ok) {
            (crate::bypass::BypassState::Ok(_), true) if av_problems.is_empty() => None,
            (crate::bypass::BypassState::Broken(r), _) => Some(r.clone()),
            (_, false) => Some("VC++ 2022 runtime is missing".to_string()),
            _ => Some(crate::defender::describe_problems(&av_problems)),
        };
        if let Some(reason) = broken_reason {
            println!("[launcher] Steam bypass broken ({reason}) — repairing.");
            progress.set_status("Repairing game files…", 8);
            // v1.1.61: repairs run as the signed-in user, no UAC prompt.
            let client = reqwest::Client::builder()
                .user_agent("FluxRec-Setup/0.1.8")
                .connect_timeout(Duration::from_secs(30))
                .build();
            let repaired = match (&rt, client) {
                (Ok(r), Ok(c)) => {
                    let mut ok = true;
                    // Only re-run the bypass pipeline when the bypass (or the
                    // VC++ runtime it needs) is actually broken.
                    if !matches!(bypass_state, crate::bypass::BypassState::Ok(_)) || !vcredist_ok {
                        ok &= r
                            .block_on(crate::bypass::repair_bypass(&c, dir, &progress))
                            .map_err(|e| {
                                eprintln!("[launcher] repair failed: {e}");
                                e
                            })
                            .is_ok();
                    }
                    // AV repair (defender.rs): re-download quarantined files,
                    // re-apply the hosts entry, re-add the Defender exclusion.
                    if !av_problems.is_empty() {
                        let left = r.block_on(crate::defender::repair_quarantine_targets(
                            &c,
                            dir,
                            ns_host,
                            &progress,
                            &av_problems,
                        ));
                        if !left.is_empty() {
                            eprintln!(
                                "[launcher] AV repair incomplete: {}",
                                crate::defender::describe_problems(&left)
                            );
                        }
                        // AV repair rewrites 2026patch.ini with the
                        // Cloudflare host; restore the chosen CMO
                        // route so failover survives the repair.
                        if game_route.via_cmo {
                            let _ = crate::bepinex::install_patch2026_embedded_routed(
                                dir, &game_route,
                            );
                        }
                        ok &= left.is_empty();
                    }
                    ok
                }
                _ => false,
            };
            if !repaired {
                crate::message_box(
                    "Flux Rec",
                    &format!(
                        "Flux Rec could not repair its game files ({reason}).\n\n\
                         Please re-run FluxRec-Setup as administrator."
                    ),
                    true,
                );
                progress.set_status("Repair failed — please re-run setup.", 100);
                std::thread::sleep(Duration::from_secs(6));
                progress.done();
                let _ = gui_thread.join();
                std::process::exit(1);
            }
            println!("[launcher] Steam bypass repaired.");
        }
    }

    // 1e. Logo bundle (v0.6.13): apply Flux Rec branding (loading screens,
    // etc.) on every launch so existing installs pick it up once the
    // bundles are uploaded. FAIL-SOFT: 404s are warnings, not errors —
    // the game launches regardless.
    if !crate::branding_marker_current(dir) {
        if let Ok(r) = &rt {
            let client = reqwest::Client::builder()
                .user_agent("FluxRec-Setup/0.6.13")
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(8))
                .build();
            if let Ok(c) = client {
                match r.block_on(crate::apply_logo_bundle(&c, dir, &progress)) {
                    Ok(_) => crate::write_branding_marker(dir),
                    Err(e) => {
                        eprintln!("[launcher] logo bundle failed ({e}); continuing.");
                    }
                }
            }
        }
    }

    // 2b. Flux account linking prompt (v0.6.13). Offer once: the choice is
    // persisted in %LOCALAPPDATA%\FluxRec\flux_link.txt and never asked
    // again. Fail-soft: any error skips the prompt and launches the game.
    // Account linking is available on flux.sitey.my; launch never prompts.

    // 3. Launch the game.
    if let Some(server) = server {
        progress.set_status("Waiting for local room server…", 92);
        let _ = server.join();
    }
    // A failed launch (e.g. the injector rejecting 2026patch.ini) must
    // exit nonzero: exiting 0 here masked the v1.1.96 CMO-failover
    // rejection as success and left automation waiting on a game
    // window that was never going to appear.
    let launched = launch_game(dir, &progress);
    progress.done();
    std::thread::sleep(Duration::from_millis(500));
    let _ = gui_thread.join();
    std::process::exit(if launched { 0 } else { 1 });
}

/// Start the downloaded setup with `--updated --dir <dir>` and detach it.
/// The caller exits immediately after success so Windows releases the running
/// launcher executable before the setup copies the replacement into place.
/// The setup displays its own progress and launches the game after installing.
/// v1.0.0: made pub(crate) for the library flow.
pub(crate) fn spawn_update(dest: &Path, dir_s: &str, progress: &Progress) -> bool {
    let mut child =
        match crate::stealth::hidden_command(dest.to_str().unwrap_or("FluxRec-Setup-update.exe"))
            .args(["--updated", "--updated-inline", "--dir", dir_s])
            // The launcher normally starts in the live game directory. A
            // child that inherits that working directory keeps Windows from
            // renaming the directory during the final installation swap.
            .current_dir(std::env::temp_dir())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                eprintln!("[launcher] could not spawn updater: {e}");
                return false;
            }
        };
    // Keep the caller's window alive and its progress bar moving while the
    // headless installer updates the game in place.
    progress.set_status("Installing update in the launcher…", 91);
    let mut pct: u8 = 91;
    loop {
        match child.try_wait() {
            Ok(Some(_status)) => {
                progress.set_status("Update installed — launching Flux Rec…", 99);
                return true;
            }
            Ok(None) => {
                if pct < 98 {
                    pct += 1;
                }
                progress.set_status("Installing update in the launcher…", pct);
                std::thread::sleep(std::time::Duration::from_millis(350));
            }
            Err(_) => return false,
        }
    }
}

/// v0.6.13: Offer to link the Flux Rec account with the Flux social media
/// account (flux.sitey.my). Asked at most once — the answer is persisted in
/// %LOCALAPPDATA%\FluxRec\flux_link.txt (`linked`, `pending`, or
/// `dismissed`). Fail-soft: any error returns silently and the game launches.
fn prompt_flux_account_link() {
    let flag_path = match std::env::var("LOCALAPPDATA") {
        Ok(local) => std::path::PathBuf::from(local)
            .join("FluxRec")
            .join("flux_link.txt"),
        Err(_) => return,
    };
    // Already answered? Never nag again.
    if let Ok(content) = std::fs::read_to_string(&flag_path) {
        match content.trim().to_lowercase().as_str() {
            "linked" | "pending" | "dismissed" => return,
            _ => {}
        }
    }
    let yes = crate::message_box_yes_no(
        "Flux Rec",
        "Do you wish to connect your Flux Rec account with your Flux social media account?\n\nYou can see your rooms and photos on flux.sitey.my after connecting.",
    );
    if let Some(parent) = flag_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if yes {
        open_url_in_browser("https://flux.sitey.my/settings?link=fluxrec");
        // Don't nag again; the user completes the link on the site.
        let _ = std::fs::write(&flag_path, "pending");
    } else {
        let _ = std::fs::write(&flag_path, "dismissed");
    }
}

/// Open a URL in the default browser. Fire-and-forget: failures are ignored.
#[cfg(windows)]
pub(crate) fn open_url_in_browser(url: &str) {
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let uri = HSTRING::from(url);
    unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(uri.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
    }
}

#[cfg(not(windows))]
pub(crate) fn open_url_in_browser(_url: &str) {}

/// Spawn the game with no console window. v0.3.0: 2025 client flow —
/// start `Injector.exe` FIRST (it waits for the game process, then injects
/// 2025Patch.dll once GameAssembly.dll + Referee.dll are loaded), then start
/// the game exe. Injector skips already-patched instances, so re-running is
/// v0.3.9: Clear Unity's HTTP cache so the client fetches fresh backend data
/// on every launch. Unity caches HTTP responses (including the storefront
/// JSON) in LocalLow; stale cache was causing the client to use old
/// AvatarItemType data even after backend fixes deployed.
/// v1.0.0: made pub(crate) for the library flow.
pub(crate) fn clear_unity_http_cache_once(dir: &Path, progress: &Progress) {
    // A full cache purge on every Play erased downloaded UI/addressable data and
    // forced the client to fetch the storefront, room feeds and thumbnails again.
    // In the library flow this was even called twice. Invalidate once for this
    // cache schema instead; future schema changes can deliberately bump the marker.
    const CACHE_SCHEMA: &str = "2";
    let marker = dir.join(".fluxrec_unity_cache_schema");
    if std::fs::read_to_string(&marker)
        .ok()
        .is_some_and(|value| value.trim() == CACHE_SCHEMA)
    {
        println!("[launcher] Unity cache schema is current; keeping warm cache.");
        return;
    }
    progress.set_status("Launching Flux Rec…", 100);
    // Unity player cache locations for Rec Room on Windows.
    // v0.6.16: Fast path — directly target known Unity cache dirs instead of
    // recursively walking all of AppData (which was slow).
    let mut cleared = 0;
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let base = std::path::PathBuf::from(profile);
        // Known Unity HTTP cache locations for Rec Room
        let cache_dirs = [
            base.join("AppData")
                .join("LocalLow")
                .join("Rec Room")
                .join("Rec Room")
                .join("cache"),
            base.join("AppData")
                .join("LocalLow")
                .join("Rec Room")
                .join("cache"),
            base.join("AppData")
                .join("Local")
                .join("Rec Room")
                .join("cache"),
        ];
        for cache_dir in &cache_dirs {
            if cache_dir.is_dir() {
                if std::fs::remove_dir_all(cache_dir).is_ok() {
                    cleared += 1;
                    println!("[launcher] cleared cache dir: {}", cache_dir.display());
                }
            }
        }
    }
    if cleared > 0 {
        println!("[launcher] cleared {cleared} Unity cache dir(s)");
    } else {
        println!("[launcher] no Unity cache dirs found to clear");
    }
    if let Err(error) = std::fs::write(&marker, CACHE_SCHEMA) {
        eprintln!("[launcher] could not stamp Unity cache schema: {error}");
    }
}

/// Mirrors Injector.exe's ReadyName(root): FNV-1a 64 over the lowercased
/// UTF-16 install path, prefixed with `Local\Patch2026InjectorReady-`.
pub(crate) fn injector_ready_event_name(root: &Path) -> String {
    let mut hash: u64 = 14695981039346656037;
    for unit in root.to_string_lossy().encode_utf16() {
        let lower = char::from_u32(unit as u32)
            .map(|c| c.to_lowercase().next().unwrap_or(c))
            .map(|c| c as u32)
            .unwrap_or(unit as u32);
        hash ^= lower as u64;
        hash = hash.wrapping_mul(1099511628211);
    }
    format!("Local\\Patch2026InjectorReady-{hash}")
}

#[cfg(windows)]
fn injector_ready_event_signaled(name: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    type Handle = *mut core::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenEventW(desired_access: u32, inherit: i32, name: *const u16) -> Handle;
        fn WaitForSingleObject(handle: Handle, milliseconds: u32) -> u32;
        fn CloseHandle(handle: Handle) -> i32;
    }
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_OBJECT_0: u32 = 0;
    let wide: Vec<u16> = std::ffi::OsStr::new(name)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let handle = OpenEventW(SYNCHRONIZE, 0, wide.as_ptr());
        if handle.is_null() {
            return false;
        }
        let signaled = WaitForSingleObject(handle, 0) == WAIT_OBJECT_0;
        CloseHandle(handle);
        signaled
    }
}

#[cfg(not(windows))]
fn injector_ready_event_signaled(_name: &str) -> bool {
    true
}

/// How long Play waits for the injector's ready event while the child
/// is still alive. Slow HDD/AV fingerprinting on a laptop can take well
/// past the old 45 s; killing a live, still-validating injector there
/// was an intermittent no-launch. A child that exits (real validation
/// failure) still fails fast — only a live child gets the full wait.
const INJECTOR_READY_TIMEOUT: Duration = Duration::from_secs(120);
/// Cadence for "still waiting" status lines (GUI + setup.log) during
/// that wait, so a long validation never reads as Play doing nothing.
const INJECTOR_STATUS_EVERY: Duration = Duration::from_secs(10);

/// Wait for the spawned injector to finish validation and start watching for
/// RecRoom.exe. Fails fast when the injector exits (validation failure)
/// instead of sitting through the timeout; while the child is alive it
/// waits up to `timeout`, logging status every `INJECTOR_STATUS_EVERY`.
fn wait_injector_ready(
    dir: &Path,
    child: &mut std::process::Child,
    timeout: Duration,
    progress: &Progress,
) -> Result<(), String> {
    let name = injector_ready_event_name(dir);
    let started = std::time::Instant::now();
    let deadline = started + timeout;
    let mut next_status = started + INJECTOR_STATUS_EVERY;
    loop {
        if injector_ready_event_signaled(&name) {
            return Ok(());
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                return Err(if status.success() {
                    "2026 patch injector exited before it was ready.".to_string()
                } else {
                    "2026 patch validation failed. Re-run setup.".to_string()
                });
            }
            Ok(None) => {}
            Err(e) => {
                return Err(format!("2026 patch injector status check failed: {e}"));
            }
        }
        let now = std::time::Instant::now();
        if now >= deadline {
            return Err(format!(
                "2026 patch injector did not become ready within {} seconds.",
                timeout.as_secs()
            ));
        }
        if now >= next_status {
            let waited = started.elapsed().as_secs();
            crate::setup_log(&format!(
                "launch: injector still validating after {waited} s (pid={} alive, waiting up to {} s)",
                child.id(),
                timeout.as_secs()
            ));
            progress.set_status(
                &format!("Starting Flux Rec\u{2026} ({waited}s)"),
                100,
            );
            next_status = now + INJECTOR_STATUS_EVERY;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

fn game_exe_for_launch(dir: &Path, is_2026: bool) -> Option<std::path::PathBuf> {
    if is_2026 {
        let game = dir.join("RecRoom.exe");
        return game.is_file().then_some(game);
    }
    crate::find_game_exe(dir)
}

fn diagnostic_log_path(dir: &Path) -> Option<std::path::PathBuf> {
    let mut folders = vec![dir.join("Diagnostics")];
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        folders.push(std::path::PathBuf::from(local).join("FluxRec").join("Diagnostics"));
    }
    for folder in folders {
        if std::fs::create_dir_all(&folder).is_err() { continue; }
        let log = folder.join("Player.log");
        if std::fs::OpenOptions::new().create(true).append(true).open(&log).is_ok() {
            return Some(log);
        }
    }
    None
}

/// A compact render target cuts the pixel workload on small laptop displays.
/// Desktop monitors and explicit player settings keep their chosen resolution.
fn use_compact_render_profile(width: i32, height: i32) -> bool {
    width > 0 && height > 0 && width <= 1366 && height <= 768
}

/// Weak laptops often have a 1080p panel and still cannot hold a room load.
/// Treat 12 GB of RAM or less as a low-power machine even on a large screen.
fn use_low_power_profile(ram_mb: u64, width: i32, height: i32) -> bool {
    use_compact_render_profile(width, height) || (ram_mb > 0 && ram_mb <= 12 * 1024)
}

#[cfg(windows)]
fn installed_ram_mb() -> u64 {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    unsafe {
        let mut mem = MEMORYSTATUSEX::default();
        mem.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        let _ = GlobalMemoryStatusEx(&mut mem);
        mem.ullTotalPhys / (1024 * 1024)
    }
}

#[cfg(not(windows))]
fn installed_ram_mb() -> u64 {
    0
}

fn cap_patch_framerate(dir: &Path, fps: u32) {
    let path = dir.join("2026patch.ini");
    let Ok(text) = std::fs::read_to_string(&path) else { return };
    let mut replaced = false;
    let mut out = String::with_capacity(text.len() + 24);
    for line in text.lines() {
        if line.trim_start().starts_with("FramesPerSecond=") {
            out.push_str(&format!("FramesPerSecond={fps}\n"));
            replaced = true;
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    if !replaced {
        if !out.ends_with('\n') && !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&format!("FramesPerSecond={fps}\n"));
    }
    if let Err(error) = std::fs::write(&path, out) {
        eprintln!("[launcher] could not cap patch framerate: {error}");
    }
}

#[cfg(windows)]
fn compact_render_profile() -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    unsafe { use_compact_render_profile(GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) }
}

#[cfg(not(windows))]
fn compact_render_profile() -> bool { false }

/// safe. Infallible: a missing exe shows a readable status instead of panicking.
///
/// v0.3.2: pre-flight check — the game is USELESS without the patch (it
/// boots unpatched, hits the dead backend, and dies on "An error occurred"
/// with no 2025patch.log). If Injector.exe / 2025Patch.dll / 2025patch.ini
/// is missing (e.g. antivirus quarantine), say so plainly instead of
/// launching into that guaranteed failure. Re-running setup restores them.
pub fn launch_game(dir: &Path, progress: &Progress) -> bool {
    launch_game_with_overlay(dir, None, progress)
}

/// v1.1.80: `overlay_dll` = Flux Rec Dev. The installed injector is started with
/// explicit `<client-folder> <overlay dll>` arguments so the patch (and the
/// 2026patch.ini beside it) load from the dev overlay folder. Nothing in `dir`
/// is written for a dev launch; `None` is the unchanged public launch.
pub fn launch_game_with_overlay(dir: &Path, overlay_dll: Option<&Path>, progress: &Progress) -> bool {
    // v1.1.76 ran ensure_radio_pack here, BEFORE the injector/game started.
    // On clients without the 9 local MP3s that downloads ~200 MB (or waits on
    // slow/rate-limited GitHub) before the game opens, which made laptops look
    // like the game would not launch at all. v1.1.77 downloads it AFTER launch.
    // v0.3.9: Clear Unity HTTP cache before launch so the client always
    // fetches fresh backend data (storefront types, box art, etc.) instead
    // of using stale cached responses from before backend fixes deployed.
    clear_unity_http_cache_once(dir, progress);
    match crate::find_game_exe(dir) {
        Some(exe) => {
            // 2026 only: a non-2026 tree is never launched or injected.
            // It must be replaced by a fresh 2026 install first.
            let is_2026 = dir.join("RefereeClientInstaller.exe").exists()
                || dir.join("RecRoom_Data").is_dir();
            if !is_2026 {
                let msg = "This is not the 2026 Flux Rec client. Re-run Ripo Team Launcher setup to install the 2026 client.";
                eprintln!("[launcher] {msg}");
                progress.set_status(msg, 100);
                std::thread::sleep(Duration::from_secs(10));
                return false;
            } else {
                let injector = dir.join("Injector.exe");
                if !injector.is_file() {
                    let msg = "2026 patch injector is missing. Re-run Ripo Team Launcher setup.";
                    eprintln!("[launcher] {msg}");
                    progress.set_status(msg, 100);
                    std::thread::sleep(Duration::from_secs(6));
                    return false;
                }
                progress.set_status("Launching game\u{2026}", 100);
                let injector_path = injector.to_string_lossy();
                // Spawn the injector once and wait for its readiness event in
                // this process. The old flow launched three extra processes
                // (--check-install, the watcher, --wait-ready) before the game,
                // which cost seconds on slow laptops and turned a stale
                // injector into a 30-second hang. The injector itself performs
                // the same validation before it signals ready.
                let mut injector_command = crate::stealth::hidden_command(&injector_path);
                injector_command.current_dir(dir);
                if let Some(dll) = overlay_dll {
                    injector_command.arg(dir).arg(dll);
                }
                let injector_started = std::time::Instant::now();
                let mut injector_child = match injector_command.spawn() {
                    Ok(child) => {
                        crate::setup_log(&format!(
                            "launch: injector spawned pid={} dir={}",
                            child.id(),
                            dir.display()
                        ));
                        child
                    }
                    Err(e) => {
                        crate::setup_log(&format!("launch: injector spawn FAILED: {e}"));
                        progress.set_status(
                            &format!("Could not start the 2026 patch injector: {e}"),
                            100,
                        );
                        return false;
                    }
                };
                // Low-end/HDD laptops can take far longer than 45 s to
                // write the ready event while the first fingerprint pass
                // hashes the game modules under AV scanning; aborting
                // there meant the game never launched. Wait up to 120 s
                // while the injector child is alive (it still returns
                // instantly on real validation failures via child exit),
                // with status lines so the wait is visible.
                match wait_injector_ready(
                    dir,
                    &mut injector_child,
                    INJECTOR_READY_TIMEOUT,
                    progress,
                ) {
                    Ok(()) => crate::setup_log(&format!(
                        "launch: injector ready in {} ms",
                        injector_started.elapsed().as_millis()
                    )),
                    Err(message) => {
                        let _ = injector_child.kill();
                        let _ = injector_child.wait();
                        crate::setup_log(&format!(
                            "launch: injector NOT ready after {} ms: {message}",
                            injector_started.elapsed().as_millis()
                        ));
                        eprintln!("[launcher] launch failed: {message}");
                        progress.set_status(&message, 100);
                        return false;
                    }
                }
                // The 2026 archive also contains Recroom_Release.exe, a
                // Referee launcher. The patch injector watches RecRoom.exe;
                // starting the wrapper here can leave it waiting forever.
                let Some(game_exe) = game_exe_for_launch(dir, true) else {
                    progress.set_status("2026 game executable is missing. Verify files.", 100);
                    return false;
                };
                let log = diagnostic_log_path(dir);
                let mut args = vec!["+forcemode:screen", "-force-d3d11"];
                let log_arg = log.as_ref().map(|path| path.to_string_lossy().into_owned());
                if let Some(path) = log_arg.as_deref() {
                    args.extend(["-logFile", path]);
                }
                let ram_mb = installed_ram_mb();
                let low_power = {
                    #[cfg(windows)]
                    {
                        use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
                        unsafe {
                            use_low_power_profile(
                                ram_mb,
                                GetSystemMetrics(SM_CXSCREEN),
                                GetSystemMetrics(SM_CYSCREEN),
                            )
                        }
                    }
                    #[cfg(not(windows))]
                    {
                        use_low_power_profile(ram_mb, 0, 0)
                    }
                };
                if low_power {
                    args.extend([
                        "-screen-width",
                        "1280",
                        "-screen-height",
                        "720",
                        "-screen-fullscreen",
                        "0",
                    ]);
                    match overlay_dll.and_then(|dll| dll.parent()) {
                        Some(overlay) => cap_patch_framerate(overlay, 30),
                        None => cap_patch_framerate(dir, 30),
                    }
                    println!(
                        "[launcher] low-power profile: 1280x720 windowed, DX11, 30 FPS (ram={ram_mb} MB)"
                    );
                } else if compact_render_profile() {
                    args.extend(["-screen-width", "1280", "-screen-height", "720", "-screen-fullscreen", "0"]);
                    println!("[launcher] compact laptop render profile: 1280x720 windowed");
                }
                // Spawn failure / instant exit must be a visible launch
                // failure, never "Playing Now": launch_hidden used to
                // swallow the spawn result and this returned true
                // unconditionally, so an AV-blocked or DLL-missing start
                // looked like Play randomly doing nothing.
                let mut game_child = match crate::stealth::launch_hidden(&game_exe, &args) {
                    Ok(child) => child,
                    Err(e) => {
                        crate::setup_log(&format!(
                            "launch: game spawn FAILED exe={} err={e}",
                            game_exe.display()
                        ));
                        progress.set_status(
                            &format!("Flux Rec could not start: {e}"),
                            100,
                        );
                        return false;
                    }
                };
                crate::setup_log(&format!(
                    "launch: game spawned pid={} exe={} args={args:?}",
                    game_child.id(),
                    game_exe.display()
                ));
                // Instant-exit check only (missing DLL / AV kill): a live
                // Unity client is still running after this window; dropping
                // the Child handle afterwards does not kill it.
                for _ in 0..12 {
                    match game_child.try_wait() {
                        Ok(Some(status)) => {
                            crate::setup_log(&format!(
                                "launch: game exited immediately status={status}"
                            ));
                            progress.set_status(
                                &format!(
                                    "Flux Rec exited immediately ({status}). See Diagnostics\\Player.log."
                                ),
                                100,
                            );
                            return false;
                        }
                        Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                        Err(_) => break,
                    }
                }
                // Record the launch + start the playtime watcher HERE, at
                // the one choke point every launch route funnels through:
                // library Play / PlayDev, the desktop shortcut
                // (--launch-game -> run_launcher) and the post-update
                // auto-launch (--updated in main). Recording only in the
                // library (the old code) meant shortcut and post-update
                // sessions never counted, so the console hero kept saying
                // "Not played yet on this PC" after real play.
                crate::playtime::record_launch_and_watch();
                return true;
            }
            println!("[launcher] starting game: {}", exe.display());
            match crate::stealth::launch_hidden(&exe, &["+forcemode:screen"]) {
                Ok(_) => {
                    std::thread::sleep(Duration::from_secs(3));
                    true
                }
                Err(e) => {
                    crate::setup_log(&format!("launch: game spawn FAILED: {e}"));
                    progress.set_status(&format!("Flux Rec could not start: {e}"), 100);
                    false
                }
            }
        }
        None => {
            progress.set_status("Game files not found \u{2014} please reinstall.", 100);
            std::thread::sleep(Duration::from_secs(5));
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::game_exe_for_launch;

    #[test]
    fn compact_render_profile_only_targets_small_displays() {
        assert!(super::use_compact_render_profile(1366, 768));
        assert!(super::use_compact_render_profile(1280, 720));
        assert!(!super::use_compact_render_profile(1920, 1080));
        assert!(!super::use_compact_render_profile(0, 0));
    }

    #[test]
    fn low_power_profile_covers_weak_1080p_laptops() {
        assert!(super::use_low_power_profile(8 * 1024, 1920, 1080));
        assert!(super::use_low_power_profile(16 * 1024, 1366, 768));
        assert!(!super::use_low_power_profile(16 * 1024, 1920, 1080));
        assert!(!super::use_low_power_profile(0, 1920, 1080));
    }

    #[test]
    fn cap_patch_framerate_rewrites_existing_line() {
        let dir = std::env::temp_dir().join(format!("fluxrec-fps-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("2026patch.ini"), "[config]\nFramesPerSecond=0\n").unwrap();
        super::cap_patch_framerate(&dir, 30);
        let text = std::fs::read_to_string(dir.join("2026patch.ini")).unwrap();
        assert!(text.contains("FramesPerSecond=30\n"));
        assert!(!text.contains("FramesPerSecond=0\n"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn creates_writable_game_folder_diagnostics() {
        let dir = std::env::temp_dir().join(format!("fluxrec-diagnostics-{}", std::process::id()));
        let log = super::diagnostic_log_path(&dir).unwrap();
        assert_eq!(log, dir.join("Diagnostics").join("Player.log"));
        assert!(log.is_file());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn launches_2026_unity_exe_when_both_executables_exist() {
        let dir = std::env::temp_dir().join(format!("fluxrec-2026-launch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Recroom_Release.exe"), []).unwrap();
        std::fs::write(dir.join("RecRoom.exe"), []).unwrap();
        assert_eq!(game_exe_for_launch(&dir, true), Some(dir.join("RecRoom.exe")));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
