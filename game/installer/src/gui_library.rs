//! Ripo Team Launcher — multi-game storefront and library UI.
//!
//! A game-library style launcher (Epic Games Launcher–inspired shell):
//! - Ripo Team shell with Store, Library, Downloads and Settings navigation.
//! - Flux Rec game card: banner, logo, description, live player count,
//!   PLAY button, uninstall.
//! - Settings: install location and light/dark theme (default: light).
//! - PLAY flow: update check -> install update if needed -> launch game ->
//!   close library -> "Launching..." splash.
//!
//! Design rules (same as gui.rs):
//! * Raw Win32 only, no GUI framework.
//! * Never panic, never print; any failure returns and the caller proceeds.
//! * All Win32 code behind `#[cfg(windows)]`; other platforms get stubs.
//! * No `unwrap`/`expect`/`println` anywhere.

use std::path::PathBuf;
use std::sync::mpsc::{Receiver, Sender};

#[cfg(any(windows, test))]
fn premultiply_channel(channel: u8, alpha: u8) -> u8 {
    ((channel as u16 * alpha as u16 + 127) / 255) as u8
}

#[cfg(test)]
mod alpha_tests {
    use super::premultiply_channel;

    #[test]
    fn premultiplication_obeys_alpha_blend_contract() {
        assert_eq!(premultiply_channel(200, 255), 200);
        assert_eq!(premultiply_channel(200, 128), 100);
        assert_eq!(premultiply_channel(200, 0), 0);
    }
}

/// UI theme. New installations start with Light; users can change it in Settings.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Theme {
    Light,
    Dark,
}

/// Which shell the launcher opens in (Settings -> Launch mode).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum LaunchMode {
    Pc,
    Console,
}

/// Config for the library window.
pub struct LibraryConfig {
    /// First paint completed; dropping this sender also releases failed startup.
    pub ready: Sender<()>,
    pub theme: Theme,
    pub version: String,
    pub install_dir: PathBuf,
    /// Show first-run onboarding until the player continues as a guest.
    pub show_onboarding: bool,
    pub cmd_tx: Sender<crate::library::LibCmd>,
    /// v1.1.80: launcher account signed in at startup (username only).
    pub account_user: Option<String>,
    pub launch_mode: LaunchMode,
    pub sfx_on: bool,
    pub music_on: bool,
}

/// Which view the library window is showing.
#[derive(Clone, Copy, PartialEq, Eq)]
enum View {
    Welcome,
    Onboarding,
    Library,
	Store,
	Downloads,
    Detail, // game detail view with owner-album gallery
    Account,
    Settings,
    Working, // PLAY was clicked; showing progress
}

// Launcher artwork: the game's own HQ room art (the same room images
// the img worker serves), embedded via assets/art/*.jpg.b64 decoded by
// build.rs. NOT owner screenshots (removed 2027-01-01) and never a
// blank/gradient surface: every hero/tile/banner/console slot below
// paints real art. Exact snow logo stays the logo everywhere.
#[cfg(windows)]
const OWNER: &[&[u8]] = &[
    include_bytes!("../assets/art/homestead.jpg"),
    include_bytes!("../assets/art/paintball.jpg"),
    include_bytes!("../assets/art/dorm-room.jpg"),
    include_bytes!("../assets/art/drive-in.jpg"),
    include_bytes!("../assets/art/cyber-junk-city.jpg"),
    include_bytes!("../assets/art/clearcut.jpg"),
    include_bytes!("../assets/art/quarry.jpg"),
    include_bytes!("../assets/art/laser-tag.jpg"),
    include_bytes!("../assets/art/spillway.jpg"),
    include_bytes!("../assets/art/rec-rally.jpg"),
];
#[cfg(windows)]
const OWNER_DIMS: [(i32, i32); 10] = [(1920, 1080), (1024, 512), (1024, 512), (1920, 1080), (1920, 1080), (1920, 1080), (2560, 1440), (1024, 512), (1920, 1080), (1200, 675)];
#[cfg(windows)]
const OWNER_NAMES: &[&str] = &["Homestead", "Paintball", "Dorm Room", "Drive-In", "Cyber Junk City", "Clearcut", "Quarry", "Laser Tag", "Spillway", "Rec Rally"];

// Named OWNER indices. Every art slot below uses these names, never a
// bare number: v1.2.5 replaced the OWNER album (owner photos -> HQ room
// art) but the console tile table kept the OLD album's indices, so the
// Dorm Room tile painted the Homestead barn as its background, the
// Paintball face was Laser Tag, Rec Center was Quarry/Clearcut, and so
// on. Names make that class of mismatch visible at the call site.
#[cfg(windows)]
#[allow(dead_code)] // full album named, even slots not currently painted
mod art {
    pub(crate) const HOMESTEAD: usize = 0;
    pub(crate) const PAINTBALL: usize = 1;
    pub(crate) const DORM_ROOM: usize = 2;
    pub(crate) const DRIVE_IN: usize = 3;
    pub(crate) const CYBER_JUNK_CITY: usize = 4;
    pub(crate) const CLEARCUT: usize = 5;
    pub(crate) const QUARRY: usize = 6;
    pub(crate) const LASER_TAG: usize = 7;
    pub(crate) const SPILLWAY: usize = 8;
    pub(crate) const REC_RALLY: usize = 9;
}

// The exact owner-supplied Flux Rec winter snow logo (1024x1024 master,
// embedded byte-for-byte; never a redrawn/upscaled lookalike). Decoded
// down to LOGO_SRC_PX with Lanczos so every on-screen size is a clean
// downscale of the master, never an upscale of a small bitmap.
#[cfg(windows)]
const FLUXREC_LOGO_PNG: &[u8] = include_bytes!("../assets/fluxrec-snow-logo.png");
#[cfg(windows)]
const LOGO_SRC_PX: i32 = 256;
#[cfg(windows)]
const TEAM_SRC_PX: i32 = 128;
#[cfg(windows)]
const RIPO_TEAM_LOGO_PNG: &[u8] = include_bytes!("../assets/ripo-team-logo.png");

/// Strip any internal tag prefix so it stays out of user-facing version labels.
fn display_update_version(tag: &str) -> &str {
    tag.rsplit_once("-v")
        .map(|(_, version)| version)
        .unwrap_or(tag)
        .trim_start_matches('v')
}

#[cfg(test)]
mod release_label_tests {
    use super::display_update_version;

    #[test]
    fn updater_label_hides_internal_release_prefix() {
        assert_eq!(display_update_version("legacy-launcher-v1.0.31"), "1.0.31");
        assert_eq!(display_update_version("v1.0.31"), "1.0.31");
        assert_eq!(display_update_version("1.0.31"), "1.0.31");
    }
}

// ---------------------------------------------------------------------------
// Non-Windows stubs.
// ---------------------------------------------------------------------------
#[cfg(not(windows))]
pub fn run_library_gui(_config: LibraryConfig, rx: Receiver<crate::library::LibMsg>) {
    let _ = _config.ready.send(());
    while rx.recv().is_ok() {}
}

#[cfg(not(windows))]
pub fn run_splash_gui(_theme: Theme, rx: Receiver<()>) {
    let _ = rx.recv();
}

// ---------------------------------------------------------------------------
// Windows implementation.
// ---------------------------------------------------------------------------
#[cfg(windows)]
pub fn run_library_gui(config: LibraryConfig, rx: Receiver<crate::library::LibMsg>) {
    let _ = imp::run_library(config, rx);
}

#[cfg(windows)]
pub fn run_splash_gui(theme: Theme, rx: Receiver<()>) {
    let _ = imp::run_splash(theme, rx);
}

#[cfg(windows)]
mod imp {
    use super::{
        display_update_version, premultiply_channel, LaunchMode, LibraryConfig, Theme, View,
        art, OWNER, OWNER_DIMS, OWNER_NAMES, FLUXREC_LOGO_PNG, LOGO_SRC_PX,
        TEAM_SRC_PX, RIPO_TEAM_LOGO_PNG,
    };
    use crate::CLIENT_BUILD;
    use crate::library::{LibCmd, LibMsg};
    use std::ffi::c_void;
    use std::{cell::RefCell, collections::HashMap};
    use std::path::{Path, PathBuf};
    use std::sync::mpsc::{Receiver, Sender, TryRecvError};
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::*;
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::System::LibraryLoader::*;
    use windows::Win32::UI::WindowsAndMessaging::*;

    type Silent = std::result::Result<(), ()>;

    #[repr(C)]
    struct BrowseInfoW {
        hwnd_owner: HWND,
        pidl_root: *const c_void,
        display_name: *mut u16,
        title: PCWSTR,
        flags: u32,
        callback: Option<unsafe extern "system" fn(HWND, u32, LPARAM, LPARAM) -> i32>,
        lparam: LPARAM,
        image: i32,
    }

    const BIF_RETURNONLYFSDIRS: u32 = 0x0001;
    const BIF_EDITBOX: u32 = 0x0010;
    const BIF_NEWDIALOGSTYLE: u32 = 0x0040;
    const BFFM_INITIALIZED: u32 = 1;
    const BFFM_SETSELECTIONW: u32 = WM_USER + 103;

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHBrowseForFolderW(info: *const BrowseInfoW) -> *mut c_void;
        fn SHGetPathFromIDListW(pidl: *const c_void, path: *mut u16) -> BOOL;
    }

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoTaskMemFree(pv: *mut c_void);
        fn CoInitializeEx(reserved: *mut c_void, apartment: u32) -> i32;
        fn CoUninitialize();
    }

    unsafe extern "system" fn browse_folder_callback(
        hwnd: HWND,
        message: u32,
        _wparam: LPARAM,
        lparam: LPARAM,
    ) -> i32 {
        if message == BFFM_INITIALIZED {
            let _ = SendMessageW(
                hwnd,
                BFFM_SETSELECTIONW,
                WPARAM(1),
                lparam,
            );
        }
        0
    }

    unsafe fn choose_install_directory(hwnd: HWND, current: &Path) -> Option<PathBuf> {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};

        // The modern shell folder dialog expects an STA. If the UI thread is
        // already initialized with a different apartment, use the legacy style.
        let initialized_com = CoInitializeEx(std::ptr::null_mut(), 0x2) >= 0;
        let current_wide: Vec<u16> = current
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut display_name = [0u16; 260];
        let title: Vec<u16> = "Choose a Flux Rec install folder"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let info = BrowseInfoW {
            hwnd_owner: hwnd,
            pidl_root: std::ptr::null(),
            display_name: display_name.as_mut_ptr(),
            title: PCWSTR(title.as_ptr()),
            flags: BIF_RETURNONLYFSDIRS
                | BIF_EDITBOX
                | if initialized_com { BIF_NEWDIALOGSTYLE } else { 0 },
            callback: Some(browse_folder_callback),
            lparam: LPARAM(current_wide.as_ptr() as isize),
            image: 0,
        };
        let pidl = SHBrowseForFolderW(&info);
        if pidl.is_null() {
            if initialized_com {
                CoUninitialize();
            }
            return None;
        }

        let mut selected = [0u16; 260];
        let result = if SHGetPathFromIDListW(pidl, selected.as_mut_ptr()).as_bool() {
            let len = selected.iter().position(|unit| *unit == 0).unwrap_or(selected.len());
            Some(PathBuf::from(std::ffi::OsString::from_wide(&selected[..len])))
        } else {
            None
        };
        CoTaskMemFree(pidl);
        if initialized_com {
            CoUninitialize();
        }
        result
    }

    // Window size.
    const WIN_W: i32 = 1500;
    const WIN_H: i32 = 920;
    // Flux Arena shell: floating navigation rail, airy content canvas.
    // Premium redesign (2026-12-30, owner rejected the sidebar shell):
    // no rail, no boxes-in-boxes. One quiet top bar, full-width canvas,
    // artwork does the talking.
    const TITLE_H: i32 = 76;
    const SIDE_W: i32 = 0;
    const CORNER: i32 = 28;

    fn content_left(_win_w: i32) -> i32 {
        48
    }

    const SPLASH_W: i32 = 760;
    const SPLASH_H: i32 = 428;

    const TIMER_ID: usize = 1;
    // 16ms (~60fps) animation/input tick. Repaints stay gated on
    // actual motion below, so an idle/settled window still does not
    // redraw; the faster tick only makes tile/hub/fade motion and
    // controller polling step at display rate instead of 30fps.
    const TIMER_MS: u32 = 16;

    thread_local! {
        /// Logical-to-physical scale from the display DPI (1.0 at 96 DPI).
        /// All layout/paint code works in logical pixels; the window and
        /// backbuffer are physical, bridged by a GDI world transform. At
        /// 100% scaling this is an exact no-op, so the proven layout cannot
        /// regress there; at 125%/150% Windows scaling the whole UI grows
        /// crisply instead of staying tiny (the manifest is PerMonitorV2,
        /// so Windows does not bitmap-stretch us — without this the UI
        /// just shrank).
        ///
        /// GDI+ shapes (gui_aa) must NOT apply this scale a second time:
        /// a Graphics created from an HDC snapshots that HDC's world
        /// transform as its device transform, and every gui_aa caller
        /// here paints under `set_paint_transform(.., true)`, so the
        /// shapes are already scaled once. Passing the scale through
        /// scaled them twice (scale^2) while text/images scaled once —
        /// at 125% the Library nav pill slid over Downloads, the
        /// Console pill and status dot overflowed the right edge, the
        /// Play button dropped below the hero, and console tiles grew
        /// over their labels/icons.
        static UI_SCALE: std::cell::Cell<f32> = const { std::cell::Cell::new(1.0) };
    }

    fn ui_scale() -> f32 {
        UI_SCALE.with(|s| s.get())
    }

    fn set_ui_scale(scale: f32) {
        let scale = scale.clamp(1.0, 1.75);
        UI_SCALE.with(|s| s.set(scale));
        // Deliberately 1.0, not `scale`: see UI_SCALE above. The HDC
        // world transform already scales GDI+ shapes; gui_aa applying
        // it again double-scales every pill/tile/icon. (The installer
        // window in gui.rs paints in physical pixels with no transform,
        // so 1.0 is also correct there.)
        crate::gui_aa::set_scale(1.0);
    }

    /// Current display scale from the screen DC (LOGPIXELSX / 96).
    unsafe fn display_scale() -> f32 {
        let dc = GetDC(None);
        if dc.is_invalid() {
            return 1.0;
        }
        let dpi = GetDeviceCaps(dc, LOGPIXELSX);
        ReleaseDC(None, dc);
        if dpi <= 0 {
            1.0
        } else {
            (dpi as f32 / 96.0).clamp(1.0, 1.75)
        }
    }

    /// Apply (or clear) the logical->physical transform on a paint DC.
    unsafe fn set_paint_transform(hdc: HDC, on: bool) {
        let scale = if on { ui_scale() } else { 1.0 };
        let _ = SetGraphicsMode(hdc, GM_ADVANCED);
        let xform = XFORM {
            eM11: scale,
            eM12: 0.0,
            eM21: 0.0,
            eM22: scale,
            eDx: 0.0,
            eDy: 0.0,
        };
        let _ = SetWorldTransform(hdc, &xform);
    }

    fn phys(logical: i32) -> i32 {
        (logical as f32 * ui_scale()).round() as i32
    }

    // ---- Palettes (COLORREF = 0x00BBGGRR) ----
    struct Palette {
        bg: COLORREF,
        bg_title: COLORREF,
        bg_side: COLORREF,
        bg_card: COLORREF,
        bg_alt: COLORREF,
        bg_hover: COLORREF,
        text: COLORREF,
        text_dim: COLORREF,
        nav_text: COLORREF,
        nav_text_dim: COLORREF,
        nav_card: COLORREF,
        accent: COLORREF,
        accent_dark: COLORREF,
        accent_soft: COLORREF,
        game_accent: COLORREF,
        game_accent_soft: COLORREF,
        success: COLORREF,
        shadow: COLORREF,
        track: COLORREF,
        border: COLORREF,
        banner_top: COLORREF,
        banner_bot: COLORREF,
    }

    // v1.1.46 Flux Arena: the classic Flux blue is back as the one brand
    // accent. Light = crisp sky canvas with a deep navy rail; Dark = midnight
    // blue-black with glass navy cards and blue glow. COLORREF is 0x00BBGGRR.
    const LIGHT: Palette = Palette {
        bg: COLORREF(0x00FCF8F4),        // #F4F8FC frost
        bg_title: COLORREF(0x00FCF8F4),
        bg_side: COLORREF(0x00FCF8F4),
        bg_card: COLORREF(0x00FFFFFF),
        bg_alt: COLORREF(0x00F6EFE7),    // #E7EFF6
        bg_hover: COLORREF(0x00F2E6DA),  // #DAE6F2
        text: COLORREF(0x0028160A),      // #0A1628 ink
        text_dim: COLORREF(0x00907A64),  // #647A90
        nav_text: COLORREF(0x0028160A),
        nav_text_dim: COLORREF(0x00907A64),
        nav_card: COLORREF(0x00FFFFFF),
        accent: COLORREF(0x00F09B1D),    // #1D9BF0 Flux blue
        accent_dark: COLORREF(0x00C46A08), // #086AC4
        accent_soft: COLORREF(0x00FCEBD6), // #D6EBFC
        game_accent: COLORREF(0x00C46A08),
        game_accent_soft: COLORREF(0x00FCEBD6),
        success: COLORREF(0x00539B16),
        shadow: COLORREF(0x00E8D8C8),
        track: COLORREF(0x00F2E6DA),
        border: COLORREF(0x00EBDFD3),    // #D3DFEB hairline
        banner_top: COLORREF(0x00F09B1D),
        banner_bot: COLORREF(0x00A55F0B),
    };

    const DARK: Palette = Palette {
        bg: COLORREF(0x00180D07),        // #070D18 glacier night
        bg_title: COLORREF(0x00180D07),
        bg_side: COLORREF(0x00180D07),
        bg_card: COLORREF(0x0026180E),   // #0E1826
        bg_alt: COLORREF(0x00322014),    // #142032
        bg_hover: COLORREF(0x00402A1A),  // #1A2A40
        text: COLORREF(0x00FCF8F4),
        text_dim: COLORREF(0x00B09A84),  // #849AB0
        nav_text: COLORREF(0x00FCF8F4),
        nav_text_dim: COLORREF(0x00B09A84),
        nav_card: COLORREF(0x00322014),
        accent: COLORREF(0x00F09B1D),
        accent_dark: COLORREF(0x00D67F0F),
        accent_soft: COLORREF(0x00452B0C),
        game_accent: COLORREF(0x00F9C063),
        game_accent_soft: COLORREF(0x00452B0C),
        success: COLORREF(0x0099D334),
        shadow: COLORREF(0x000C0602),
        track: COLORREF(0x00322014),
        border: COLORREF(0x003A2A1C),    // #1C2A3A
        banner_top: COLORREF(0x00F09B1D),
        banner_bot: COLORREF(0x00C46A08),
    };

    fn pal(theme: Theme) -> &'static Palette {
        match theme {
            Theme::Light => &LIGHT,
            Theme::Dark => &DARK,
        }
    }

    // Button ids for hit-testing.
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Hot {
        None,
		NavStore,
        NavLibrary,
		NavDownloads,
        NavSettings,
        NavAccount,
        Play,
        Uninstall,
        CheckForUpdates,
        OpenInstallFolder,
        ChangeInstallFolder,
        Details, // v1.0.6
        ThemeLight,
        ThemeDark,
        Close,
        Minimize,
        Card, // v1.0.4: click game card -> detail view
        Back, // v1.0.4: back from detail to library
        CarouselPrev,
        CarouselNext,
        CarouselSelect(usize),
        DetailPlay, // PLAY button in detail view
        WelcomeLogin,
        WelcomeSignup,
        WelcomeGuest,
        WelcomeContinue,
        WelcomeFluxSettings,
        OnboardingFinish,
        OnboardingBack,
        AccountLogin,
        AccountSignup,
        AccountFluxSettings,
        DevPlay, // v1.1.80: owner-only Flux Rec Dev entry
        BackToWelcome,
        VerifyFiles,
        PsToggle,
        PsMusic,
        PsTile(usize),
        PsPlay,
        PsCard(usize),
        PsHub,
        PsMedia,
        PsGear,
        PsAvatar,
        PsDots,
        LaunchPc,
        LaunchConsole,
        SfxToggle,
        MusicToggle,
        PlayingNow,
        CloseGameYes,
        CloseGameNo,
    }

    struct State {
        theme: Theme,
        version: String,
        win_w: i32,
        win_h: i32,
        view: View,
        onboarding_pending: bool,
        guest_mode: bool,
        cmd_tx: Sender<LibCmd>,
        // v1.1.80: signed-in launcher account (None = guest / signed out).
        account_user: Option<String>,
        // Library state
        ready: bool,
        install_required: bool,
        update_available: bool,
        update_version: String,
        update_size_bytes: Option<u64>,
        install_dir: String,
        install_dir_change_pending: bool,
        install_dir_status: String,
        install_dir_status_failed: bool,
        players: Option<u32>,
        player_count_pending: bool,
        checking: bool,
        install_dir_generation: u64,
        // Progress (Working view)
        percent: u8,
        stage: String,
        detail: String,
        // Animation
        hover: Hot,
        anim_t: u32,        // ticks for animations
        progress_anim: f32, // smoothed progress 0..100
        // Detail/Library album gallery (owner images only)
        carousel_idx: usize,
        carousel_tick: u32,             // for auto-advance
        // v1.0.5: real Flux Rec logo bitmap
        logo_bitmap: HBITMAP,
        // Launcher shell mark. Game views keep using `logo_bitmap` above.
        team_logo_bitmap: HBITMAP,
        // v1.0.5: update check error message (empty if none)
        check_error: String,
        verifying_files: bool,
        verification_message: String,
        verification_repaired: bool,
        uninstall_armed: bool,
        // v1.1.46 Flux Arena motion
        view_age: u32,
        mouse_down: bool,
        // v1.1.71: persistent backbuffer (rebuilt only on resize) so a
        // repaint does not allocate a full-window bitmap/DC every time.
        back_mem: HDC,
        back_bmp: HBITMAP,
        back_w: i32,
        back_h: i32,
        // v1.1.71: static backdrop (canvas, glow, rail, brand) rendered once
        // per window size + theme and blitted on each repaint.
        chrome_mem: HDC,
        chrome_bmp: HBITMAP,
        chrome_w: i32,
        chrome_h: i32,
        chrome_theme: u8,
        // Console (PS-style) mode
        ps_mode: bool,
        ps_focus: usize,
        ps_bg: usize,
        ps_bg_prev: usize,
        ps_fade: f32,
        ps_age: u32,
        ps_music_on: bool,
        ps_dwell: u32,
        ps_tile_anim: [f32; 8],
        ps_row_x: f32,
        ps_hub: bool,
        ps_hub_t: f32,
        ps_card: usize,
        ps_title_t: f32,
        // Owner album bitmaps, pre-sized to OWNER.len() (invalid until
        // decoded). JPEG decode + Lanczos scaling runs on a background
        // thread (see spawn_owner_decode); the timer only turns finished
        // RGBA frames into DIBs, so a 1920px decode never blocks a
        // 16ms animation frame on the UI thread.
        owner_bitmaps: Vec<HBITMAP>,
        owner_rx: Receiver<(usize, Option<image::RgbaImage>)>,
        // Settled console backdrop (fullscreen art + scrims) composited
        // once per background/size and blitted on each repaint, instead
        // of re-running the HALFTONE stretch and four fullscreen GDI+
        // gradients every frame. `ps_bg_cache_idx` is the gallery index
        // the cache was rendered for (usize::MAX = empty).
        ps_bg_cache_mem: HDC,
        ps_bg_cache_bmp: HBITMAP,
        ps_bg_cache_w: i32,
        ps_bg_cache_h: i32,
        ps_bg_cache_idx: usize,
        // Local tracked playtime (see crate::playtime).
        play_stats: crate::playtime::PlayStats,
        launch_mode: LaunchMode,
        sfx_on: bool,
        last_hover_sfx_ms: u64,
        // Controller (XInput) navigation state; see pad_poll.
        pad_connected: [bool; 4],
        pad_prev_buttons: u16,
        pad_prev_triggers: u8,
        pad_dir: i8,
        pad_dir_next: u32,
        pad_vert: i8,
        pad_popup_yes: bool,
        pad_seen: bool,
        last_tick_ms: u64,
        // Game session: launcher stays open while Flux Rec runs.
        playing: bool,
        // Play clicked, launch not yet resolved. Console mode stays on
        // the Play surface, so without this a second click re-fired Play.
        launching: bool,
        playing_since_epoch: u64,
        close_game_popup: bool,
    }

    impl State {
        /// Flux Rec Dev is listed only for the owner account (server-side gate on auth-dev).
        fn dev_visible(&self) -> bool {
            self.account_user.as_deref().map(crate::devchannel::is_owner).unwrap_or(false)
        }

        fn set_view(&mut self, view: View) {
            if self.view != view {
                self.view = view;
                self.view_age = 0;
            }
        }
    }

    // Button rects (computed per paint).
    struct Rects {
        nav_store: RECT,
        nav_library: RECT,
        nav_downloads: RECT,
        nav_settings: RECT,
        nav_account: RECT,
        play: RECT,
        library_play: RECT,
        library_dev_play: RECT,
        downloads_play: RECT,
        uninstall: RECT,
        details: RECT, // v1.0.6: explicit Details button
        theme_light: RECT,
        theme_dark: RECT,
        check_updates: RECT,
        open_folder: RECT,
        change_folder: RECT,
        close: RECT,
        minimize: RECT,
        card: RECT,
        library_card: RECT,
        downloads_card: RECT,
        downloads_check_updates: RECT,
        downloads_open_folder: RECT,
        // v1.0.4: detail view
        back: RECT,
        carousel: RECT,
        carousel_prev: RECT,
        carousel_next: RECT,
        detail_info: RECT,
        detail_play: RECT,
        welcome_login: RECT,
        welcome_signup: RECT,
        welcome_guest: RECT,
        welcome_continue: RECT,
        welcome_flux_settings: RECT,
        onboarding_finish: RECT,
        onboarding_back: RECT,
        account_login: RECT,
        account_signup: RECT,
        account_flux_settings: RECT,
        account_back: RECT,
        verify_files: RECT,
        ps_toggle: RECT,
        ps_music: RECT,
        ps_play: RECT,
        launch_pc: RECT,
        launch_console: RECT,
        sfx_toggle: RECT,
        music_toggle: RECT,
    }

    pub(super) fn run_library(config: LibraryConfig, rx: Receiver<LibMsg>) -> Silent {
        unsafe {
            let hinst = GetModuleHandleW(None).map_err(|_| ())?;
            let sw = GetSystemMetrics(SM_CXSCREEN);
            let sh = GetSystemMetrics(SM_CYSCREEN);
            set_ui_scale(display_scale());
            // Logical layout size (what all paint/hit-test code uses);
            // the actual window is created at physical size below.
            let window_w = WIN_W.min((((sw - 48) as f32 / ui_scale()) as i32).max(1024));
            let window_h = WIN_H.min((((sh - 80) as f32 / ui_scale()) as i32).max(660));
            let physical_w = phys(window_w);
            let physical_h = phys(window_h);

            let cls = w!("RipoTeamLauncherLib");
            let wc = WNDCLASSW {
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(wnd_proc),
                hInstance: hinst.into(),
                hIcon: LoadIconW(hinst, PCWSTR(1usize as *const u16))
                    .unwrap_or_default(),
                hCursor: LoadCursorW(None, IDC_ARROW).map_err(|_| ())?,
                hbrBackground: HBRUSH(std::ptr::null_mut()),
                lpszClassName: cls,
                ..Default::default()
            };
            if RegisterClassW(&wc) == 0 {
                return Err(());
            }

            let mut state = Box::new(State {
                theme: config.theme,
                version: config.version,
                win_w: window_w,
                win_h: window_h,
                install_dir: config.install_dir.to_string_lossy().into_owned(),
                install_dir_change_pending: false,
                install_dir_status: String::new(),
                install_dir_status_failed: false,
                view: if config.show_onboarding { View::Welcome } else { View::Store },
                onboarding_pending: config.show_onboarding,
                guest_mode: false,
                cmd_tx: config.cmd_tx,
                account_user: config.account_user,
                ready: false,
                install_required: false,
                update_available: false,
                update_version: String::new(),
                update_size_bytes: None,
                players: None,
                player_count_pending: true,
                checking: true,
                install_dir_generation: 0,
                percent: 0,
                stage: String::new(),
                detail: String::new(),
                hover: Hot::None,
                anim_t: 0,
                progress_anim: 0.0,
                carousel_idx: 0,
                carousel_tick: 0,
                logo_bitmap: HBITMAP(std::ptr::null_mut()),
                team_logo_bitmap: HBITMAP(std::ptr::null_mut()),
                check_error: String::new(),
                verifying_files: false,
                verification_message: String::new(),
                verification_repaired: false,
                uninstall_armed: false,
                view_age: 0,
                mouse_down: false,
                back_mem: HDC(std::ptr::null_mut()),
                back_bmp: HBITMAP(std::ptr::null_mut()),
                back_w: 0,
                back_h: 0,
                chrome_mem: HDC(std::ptr::null_mut()),
                chrome_bmp: HBITMAP(std::ptr::null_mut()),
                chrome_w: 0,
                chrome_h: 0,
                chrome_theme: 255,
                ps_mode: config.launch_mode == LaunchMode::Console && !config.show_onboarding,
                ps_focus: 1,
                ps_bg: art::CYBER_JUNK_CITY, // Flux Rec tile background (initial focus)
                ps_bg_prev: art::CYBER_JUNK_CITY,
                ps_fade: 1.0,
                ps_age: 0,
                ps_music_on: config.music_on,
                ps_dwell: 0,
                ps_tile_anim: [0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                ps_row_x: 0.0,
                ps_hub: false,
                ps_hub_t: 0.0,
                ps_card: 0,
                ps_title_t: 1.0,
                owner_bitmaps: vec![HBITMAP(std::ptr::null_mut()); OWNER.len()],
                owner_rx: spawn_owner_decode(),
                ps_bg_cache_mem: HDC(std::ptr::null_mut()),
                ps_bg_cache_bmp: HBITMAP(std::ptr::null_mut()),
                ps_bg_cache_w: 0,
                ps_bg_cache_h: 0,
                ps_bg_cache_idx: usize::MAX,
                play_stats: crate::playtime::load(),
                launch_mode: config.launch_mode,
                sfx_on: config.sfx_on,
                last_hover_sfx_ms: 0,
                pad_connected: [false; 4],
                pad_prev_buttons: 0,
                pad_prev_triggers: 0,
                pad_dir: 0,
                pad_dir_next: 0,
                pad_vert: 0,
                pad_popup_yes: false,
                pad_seen: false,
                last_tick_ms: 0,
                playing: false,
                launching: false,
                playing_since_epoch: 0,
                close_game_popup: false,
            });

            // Owner album images decode on a background thread (spawned
            // with the State above); startup never blocks on JPEG work
            // before the first paint, and art fades in as frames land.
            // v1.0.5: decode the real Flux Rec logo (128x128).
            state.logo_bitmap = png_to_bitmap(FLUXREC_LOGO_PNG, LOGO_SRC_PX, LOGO_SRC_PX);
            state.team_logo_bitmap = png_to_bitmap(RIPO_TEAM_LOGO_PNG, TEAM_SRC_PX, TEAM_SRC_PX);
            let state_ptr = Box::into_raw(state);

            // Center on screen (physical pixels).
            let x = (sw - physical_w) / 2;
            let y = (sh - physical_h) / 2;

            let hwnd = CreateWindowExW(
                WS_EX_APPWINDOW,
                cls,
                w!("Ripo Team Launcher"),
                WS_POPUP | WS_VISIBLE,
                x,
                y,
                physical_w,
                physical_h,
                None,
                None,
                hinst,
                Some(state_ptr as *const c_void),
            )
            .map_err(|_| {
                let failed_state = Box::from_raw(state_ptr);
                for bitmap in [failed_state.logo_bitmap, failed_state.team_logo_bitmap] {
                    if !bitmap.is_invalid() {
                        let _ = DeleteObject(bitmap);
                    }
                }
                for bitmap in failed_state.owner_bitmaps {
                    let _ = DeleteObject(bitmap);
                }
            })?;

            // Rounded corners.
            let rgn = CreateRoundRectRgn(0, 0, physical_w + 1, physical_h + 1, phys(CORNER), phys(CORNER));
            if !rgn.is_invalid() {
                SetWindowRgn(hwnd, rgn, true);
            }

            SetTimer(hwnd, TIMER_ID, TIMER_MS, None);

            let _ = UpdateWindow(hwnd);
            if (*state_ptr).ps_mode && (*state_ptr).ps_music_on { ps_music_start(); }
            let _ = config.ready.send(());

            // Pump LibMsg on the timer; run the message loop.
            let mut msg = MSG::default();
            loop {
                // Drain pending LibMsg (non-blocking) before blocking on messages.
                loop {
                    match rx.try_recv() {
                        Ok(m) => {
                            let st = &mut *state_ptr;
                            match m {
                                LibMsg::InstallDirChanged { path, generation } => {
                                    st.install_dir = path.to_string_lossy().into_owned();
                                    st.install_dir_generation = generation;
                                    st.install_dir_change_pending = false;
                                    st.install_dir_status = "Install location updated. New installs, updates and launches will use this folder.".to_string();
                                    st.install_dir_status_failed = false;
                                    st.ready = false;
                                    st.install_required = false;
                                    st.checking = true;
                                    st.update_available = false;
                                    st.update_version.clear();
                                    st.update_size_bytes = None;
                                    st.check_error.clear();
                                    st.verification_message.clear();
                                }
                                LibMsg::InstallDirChangeFailed(message) => {
                                    st.install_dir_change_pending = false;
                                    st.install_dir_status = message;
                                    st.install_dir_status_failed = true;
                                }
                                LibMsg::Ready {
                                    generation,
                                    update_available,
                                    update_version,
                                    update_size_bytes,
                                } => {
                                    if generation != st.install_dir_generation {
                                        continue;
                                    }
                                    st.ready = true;
                                    st.checking = false;
                                    st.install_required = false;
                                    st.update_available = update_available;
                                    st.update_version = update_version;
                                    st.update_size_bytes = update_size_bytes;
                                    st.check_error.clear();
                                }
                                LibMsg::Checking { generation } => {
                                    if generation == st.install_dir_generation {
                                        st.checking = true;
                                        st.check_error.clear();
                                    }
                                }
                                LibMsg::InstallRequired { generation } => {
                                    if generation != st.install_dir_generation {
                                        continue;
                                    }
                                    st.install_required = true;
                                    st.ready = true;
                                    st.checking = false;
                                    st.update_available = false;
                                    st.update_version.clear();
                                    st.update_size_bytes = None;
                                    st.check_error.clear();
                                }
                                LibMsg::CheckFailed { generation, message } => {
                                    if generation == st.install_dir_generation {
                                        st.checking = false;
                                        st.ready = true;
                                        st.check_error = message;
                                    }
                                }
                                LibMsg::VerificationFinished { generation, message, repaired } => {
                                    if generation != st.install_dir_generation {
                                        continue;
                                    }
                                    st.verifying_files = false;
                                    st.verification_message = message;
                                    st.verification_repaired = repaired;
                                    st.percent = 100;
                                    st.stage.clear();
                                    st.detail.clear();
                                    st.set_view(View::Settings);
                                }
                                LibMsg::PlayerCount(c) => {
                                    st.players = c;
                                    st.player_count_pending = false;
                                }
                                LibMsg::Progress {
                                    percent,
                                    stage,
                                    detail,
                                } => {
                                    if !st.verifying_files && !st.ps_mode {
                                        st.set_view(View::Working);
                                    }
                                    st.percent = percent;
                                    if !stage.is_empty() {
                                        st.stage = stage;
                                    }
                                    st.detail = detail;
                                }
                                LibMsg::GameStarted => {
                                    st.launching = false;
                                    st.playing = true;
                                    st.playing_since_epoch = crate::playtime::now_epoch();
                                    st.close_game_popup = false;
                                    st.play_stats = crate::playtime::load();
                                    // Launcher stays open in whichever mode
                                    // launched the game.
                                    if !st.ps_mode { st.set_view(View::Store); }
                                    // Menu music stops the moment the game
                                    // has actually launched (GameStarted is
                                    // the success signal; a failed launch
                                    // never silences the console). It
                                    // resumes on GameExited below if the
                                    // user is back in console mode with
                                    // music on. music_stop resets the
                                    // waveOut stream, so this is immediate,
                                    // not at the end of the loop buffer.
                                    ps_music_stop();
                                }
                                LibMsg::GameExited => {
                                    st.launching = false;
                                    st.playing = false;
                                    st.close_game_popup = false;
                                    st.play_stats = crate::playtime::load();
                                    // Back from the game: resume the menu
                                    // loop (from the top, with its fade-in)
                                    // only where it belongs — console mode
                                    // with music enabled.
                                    ps_music_sync(st);
                                }
                                LibMsg::LaunchFailed(message) => {
                                    st.launching = false;
                                    st.playing = false;
                                    st.stage = message;
                                    if !st.ps_mode { st.set_view(View::Store); }
                                }
                                LibMsg::CloseGui => {
                                    KillTimer(hwnd, TIMER_ID);
                                    DestroyWindow(hwnd);
                                }
                            }
                            let _ = InvalidateRect(hwnd, None, false);
                        }
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Disconnected) => break,
                    }
                }

                let ret = GetMessageW(&mut msg, None, 0, 0);
                if ret.0 == 0 {
                    break; // WM_QUIT
                }
                if ret.0 == -1 {
                    break;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);

                // Check if window was destroyed.
                if IsWindow(hwnd).as_bool() == false {
                    break;
                }
            }

            KillTimer(hwnd, TIMER_ID);
            let _ = Box::from_raw(state_ptr);
            Ok(())
        }
    }

    pub(super) fn run_splash(theme: Theme, rx: Receiver<()>) -> Silent {
        unsafe {
            let hinst = GetModuleHandleW(None).map_err(|_| ())?;
            let cls = w!("RipoTeamLauncherSplash");
            let wc = WNDCLASSW {
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(splash_proc),
                hInstance: hinst.into(),
                hIcon: LoadIconW(hinst, PCWSTR(1usize as *const u16))
                    .unwrap_or_default(),
                hCursor: LoadCursorW(None, IDC_ARROW).map_err(|_| ())?,
                hbrBackground: HBRUSH(std::ptr::null_mut()),
                lpszClassName: cls,
                ..Default::default()
            };
            if RegisterClassW(&wc) == 0 {
                return Err(());
            }

            let st = Box::new(SplashState {
                theme,
                t: 0,
                logo_bitmap: png_to_bitmap(FLUXREC_LOGO_PNG, LOGO_SRC_PX, LOGO_SRC_PX),
                // HQ Homestead room art at 2x splash size (the paint
                // StretchBlts from SPLASH_W*2 x SPLASH_H*2). v1.2.5
                // left this invalid: blank gradient splash.
                art_bitmap: jpeg_to_bitmap(OWNER[art::HOMESTEAD], SPLASH_W * 2, SPLASH_H * 2),
                back_mem: HDC(std::ptr::null_mut()),
                back_bmp: HBITMAP(std::ptr::null_mut()),
            });
            let ptr = Box::into_raw(st);

            let sw = GetSystemMetrics(SM_CXSCREEN);
            let sh = GetSystemMetrics(SM_CYSCREEN);
            set_ui_scale(display_scale());
            let hwnd = CreateWindowExW(
                WS_EX_APPWINDOW | WS_EX_TOPMOST,
                cls,
                w!("Launching Flux Rec"),
                WS_POPUP | WS_VISIBLE,
                (sw - phys(SPLASH_W)) / 2,
                (sh - phys(SPLASH_H)) / 2,
                phys(SPLASH_W),
                phys(SPLASH_H),
                None,
                None,
                hinst,
                Some(ptr as *const c_void),
            )
            .map_err(|_| {
                let failed_state = Box::from_raw(ptr);
                if !failed_state.logo_bitmap.is_invalid() {
                    let _ = DeleteObject(failed_state.logo_bitmap);
                }
            })?;

            let rgn = CreateRoundRectRgn(0, 0, phys(SPLASH_W) + 1, phys(SPLASH_H) + 1, phys(24), phys(24));
            if !rgn.is_invalid() {
                SetWindowRgn(hwnd, rgn, true);
            }
            SetTimer(hwnd, TIMER_ID, 50, None);

            // Wait for the close signal or 30s max.
            let mut msg = MSG::default();
            let start = std::time::Instant::now();
            loop {
                match rx.try_recv() {
                    Ok(()) | Err(TryRecvError::Disconnected) => break,
                    Err(TryRecvError::Empty) => {}
                }
                if start.elapsed().as_secs() > 30 {
                    break;
                }
                // Non-blocking message pump.
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    if msg.message == WM_QUIT {
                        break;
                    }
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
                if IsWindow(hwnd).as_bool() == false {
                    break;
                }
            }

            KillTimer(hwnd, TIMER_ID);
            DestroyWindow(hwnd);
            let _ = Box::from_raw(ptr);
            Ok(())
        }
    }

    struct SplashState {
        theme: Theme,
        t: u32,
        logo_bitmap: HBITMAP,
        art_bitmap: HBITMAP,
        // Persistent backbuffer: the splash repaints at 20fps for the
        // progress bar, so reuse the DC/bitmap instead of allocating a
        // fresh full-window surface (and re-zeroing it) every frame.
        back_mem: HDC,
        back_bmp: HBITMAP,
    }

    // ------------------------------------------------------------------
    // Drawing helpers
    // ------------------------------------------------------------------
    struct UiFontCache(HashMap<(i32, bool), HFONT>);

    impl Drop for UiFontCache {
        fn drop(&mut self) {
            for (_, font) in self.0.drain() {
                unsafe {
                    let _ = DeleteObject(font);
                }
            }
        }
    }

    thread_local! {
        /// The launcher repaints often while checking or installing. Reuse its small,
        /// finite font set instead of creating and deleting a GDI font for every label.
        static UI_FONTS: RefCell<UiFontCache> = RefCell::new(UiFontCache(HashMap::new()));
    }

    unsafe fn cached_font(size: i32, bold: bool) -> HFONT {
        let key = (size.max(1), bold);
        UI_FONTS.with(|fonts| {
            let mut fonts = fonts.borrow_mut();
            if let Some(font) = fonts.0.get(&key) {
                return *font;
            }
            let font = CreateFontW(
                -key.0,
                0,
                0,
                0,
                // v1.0.99: semibold for labels/buttons, bold only for display
                // sizes; a lighter type ramp reads cleaner on the dark UI.
                if bold {
                    if key.0 >= 22 { FW_BOLD.0 as i32 } else { FW_SEMIBOLD.0 as i32 }
                } else {
                    FW_NORMAL.0 as i32
                },
                0,
                0,
                0,
                DEFAULT_CHARSET.0 as u32,
                OUT_DEFAULT_PRECIS.0 as u32,
                CLIP_DEFAULT_PRECIS.0 as u32,
                CLEARTYPE_QUALITY.0 as u32,
                (DEFAULT_PITCH.0 | FF_DONTCARE.0) as u32,
                w!("Segoe UI"),
            );
            if !font.is_invalid() {
                fonts.0.insert(key, font);
            }
            font
        })
    }

    thread_local! {
        /// Solid brushes by COLORREF. The palette is a small finite set,
        /// so cache them for the process lifetime (like UI_FONTS) instead
        /// of creating/deleting a GDI brush for every fill.
        static UI_BRUSHES: RefCell<HashMap<u32, usize>> = RefCell::new(HashMap::new());
        /// One reusable memory DC for bitmap blit sources. Every image
        /// draw used to CreateCompatibleDC/DeleteDC around a single
        /// StretchBlt/AlphaBlend — dozens of DC create/teardown cycles
        /// per console-mode frame (background, tiles, cards, logos).
        /// Callers select their bitmap in, blit, and select the old
        /// bitmap back out; uses never nest. Never deleted, so no
        /// gui_aa::release_surface is needed for it (nothing draws
        /// GDI+ into it; it is only ever a blit source).
        static SCRATCH_DC: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    unsafe fn cached_brush(color: COLORREF) -> HBRUSH {
        UI_BRUSHES.with(|brushes| {
            let mut brushes = brushes.borrow_mut();
            if let Some(br) = brushes.get(&color.0) {
                return HBRUSH(*br as *mut c_void);
            }
            let br = CreateSolidBrush(color);
            if !br.is_invalid() && brushes.len() < 64 {
                brushes.insert(color.0, br.0 as usize);
            }
            br
        })
    }

    unsafe fn scratch_dc(hdc: HDC) -> HDC {
        let cached = SCRATCH_DC.with(|dc| dc.get());
        if cached != 0 {
            return HDC(cached as *mut c_void);
        }
        let dc = CreateCompatibleDC(hdc);
        if !dc.is_invalid() {
            SCRATCH_DC.with(|cell| cell.set(dc.0 as usize));
        }
        dc
    }

    unsafe fn fill_rect(hdc: HDC, r: &RECT, color: COLORREF) -> Silent {
        let br = cached_brush(color);
        if br.is_invalid() {
            return Err(());
        }
        FillRect(hdc, r, br);
        Ok(())
    }

    /// Measured text extent in LOGICAL pixels at the design size.
    /// The paint DC carries the DPI world transform; measuring under it
    /// can return device-scaled extents, which callers then treated as
    /// logical widths (groups shifted / boxes overshot at 125%+).
    /// Measure at identity so the result is always logical, matching
    /// the layout coordinates every caller uses.
    unsafe fn measure_text(hdc: HDC, text: &str, size: i32, bold: bool) -> (i32, i32) {
        let font = cached_font(size, bold);
        if font.is_invalid() {
            return (0, 0);
        }
        set_paint_transform(hdc, false);
        let old = SelectObject(hdc, font);
        let wide: Vec<u16> = text.encode_utf16().collect();
        let mut sz = SIZE::default();
        let _ = GetTextExtentPoint32W(hdc, &wide, &mut sz);
        SelectObject(hdc, old);
        set_paint_transform(hdc, true);
        (sz.cx, sz.cy)
    }

    /// Largest size <= `size` (floor `min_size`) at which `text`
    /// measurably fits `max_w`. Buttons/pills/nav shrink a point or
    /// two instead of ellipsising to "Consol.." / "Downloa..".
    unsafe fn fit_font_size(hdc: HDC, text: &str, size: i32, bold: bool, max_w: i32, min_size: i32) -> i32 {
        let mut sz = size;
        while sz > min_size && measure_text(hdc, text, sz, bold).0 > max_w {
            sz -= 1;
        }
        sz
    }

    /// Wrapped height of `text` in a `w`-wide box at `size`.
    unsafe fn wrapped_height(hdc: HDC, text: &str, w: i32, size: i32, bold: bool) -> i32 {
        let font = cached_font(size, bold);
        if font.is_invalid() || w <= 0 {
            return 0;
        }
        set_paint_transform(hdc, false);
        let old = SelectObject(hdc, font);
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        let mut r = RECT { left: 0, top: 0, right: w, bottom: 0 };
        let h = DrawTextW(hdc, &mut wide, &mut r, DT_WORDBREAK | DT_CALCRECT | DT_NOPREFIX);
        SelectObject(hdc, old);
        set_paint_transform(hdc, true);
        h
    }

    unsafe fn draw_text(
        hdc: HDC,
        text: &str,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        color: COLORREF,
        size: i32,
        bold: bool,
        center: bool,
    ) -> Silent {
        if w <= 0 || h <= 0 || text.is_empty() {
            return Ok(());
        }
        // Design size is the real size. This used to clamp every size
        // up to 12 (`size.max(12)`), so the 46 call sites asking for
        // 8-11px eyebrow/caption text got glyphs 10-50% wider and
        // taller than their boxes: ellipsised, clipped descenders and
        // text spilling over neighbours on every page, at any DPI.
        let font = cached_font(size, bold);
        if font.is_invalid() {
            return Err(());
        }
        // Measured wrap decision (was: `h >= 34` => wordbreak, which
        // wrapped single-line headings and never ellipsised). Wrap
        // only for explicit newlines or when the measured line is too
        // wide AND the box has room for at least two lines.
        let (text_w, line_h) = measure_text(hdc, text, size, bold);
        let wrap = text.contains('\n') || (text_w > w && line_h > 0 && h >= line_h * 2);
        // Wrapped text that still exceeds the box is truncated with an
        // ellipsis (binary search on measured wrapped height) instead
        // of being clipped mid-line at the box bottom.
        let mut owned: Option<String> = None;
        if wrap && wrapped_height(hdc, text, w, size, bold) > h {
            let chars: Vec<char> = text.chars().collect();
            let (mut lo, mut hi) = (0usize, chars.len());
            while lo < hi {
                let mid = (lo + hi + 1) / 2;
                let cand: String = chars[..mid].iter().collect::<String>() + "\u{2026}";
                if wrapped_height(hdc, &cand, w, size, bold) <= h {
                    lo = mid;
                } else {
                    hi = mid - 1;
                }
            }
            owned = Some(chars[..lo].iter().collect::<String>() + "\u{2026}");
        }
        let shown: &str = owned.as_deref().unwrap_or(text);
        let mut wide: Vec<u16> = shown.encode_utf16().chain(std::iter::once(0)).collect();
        let old = SelectObject(hdc, font);
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, color);
        let mut r = RECT {
            left: x,
            top: y,
            right: x + w,
            bottom: y + h,
        };
        let fmt = if wrap {
            DT_WORDBREAK
        } else {
            DT_SINGLELINE | DT_END_ELLIPSIS
        } | DT_NOPREFIX
            | if center { DT_CENTER } else { DT_LEFT };
        DrawTextW(hdc, &mut wide, &mut r, fmt);
        SelectObject(hdc, old);
        Ok(())
    }

    unsafe fn draw_text_ellipsis(
        hdc: HDC,
        text: &str,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        color: COLORREF,
        size: i32,
    ) -> Silent {
        if w <= 0 || h <= 0 || text.is_empty() {
            return Ok(());
        }
        let mut wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let font = cached_font(size, false);
        if font.is_invalid() {
            return Err(());
        }
        let old = SelectObject(hdc, font);
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, color);
        let mut r = RECT {
            left: x,
            top: y,
            right: x + w,
            bottom: y + h,
        };
        DrawTextW(
            hdc,
            &mut wide,
            &mut r,
            DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_LEFT | DT_NOPREFIX,
        );
        SelectObject(hdc, old);
        Ok(())
    }

    /// Vertical gradient fill. Smooth GDI+ gradient; the old 4px GDI
    /// strips banded visibly on the hero/rail washes.
    unsafe fn fill_gradient(hdc: HDC, r: &RECT, top: COLORREF, bot: COLORREF) -> Silent {
        if crate::gui_aa::gradient_v(hdc, r, top, 255, bot, 255) {
            return Ok(());
        }
        let h = (r.bottom - r.top).max(1);
        // Extract RGB (COLORREF is 0x00BBGGRR).
        let tr = (top.0 & 0xFF) as i32;
        let tg = ((top.0 >> 8) & 0xFF) as i32;
        let tb = ((top.0 >> 16) & 0xFF) as i32;
        let br = (bot.0 & 0xFF) as i32;
        let bg = ((bot.0 >> 8) & 0xFF) as i32;
        let bb = ((bot.0 >> 16) & 0xFF) as i32;
        // Fallback: 1px strips (no visible banding).
        let mut y = r.top;
        while y < r.bottom {
            let t = (y - r.top) as f32 / h as f32;
            let cr = (tr as f32 + (br - tr) as f32 * t) as u32;
            let cg = (tg as f32 + (bg - tg) as f32 * t) as u32;
            let cb = (tb as f32 + (bb - tb) as f32 * t) as u32;
            let brush = CreateSolidBrush(COLORREF(cb << 16 | cg << 8 | cr));
            if !brush.is_invalid() {
                let strip = RECT {
                    left: r.left,
                    top: y,
                    right: r.right,
                    bottom: (y + 1).min(r.bottom),
                };
                FillRect(hdc, &strip, brush);
                DeleteObject(brush);
            }
            y += 1;
        }
        Ok(())
    }

    unsafe fn round_rect_path(hdc: HDC, r: &RECT, rad: i32, color: COLORREF) -> Silent {
        // v1.0.99: smooth (anti-aliased) corners via GDI+, GDI fallback below.
        if crate::gui_aa::round_fill(hdc, r, rad, color, 255) {
            return Ok(());
        }
        let br = CreateSolidBrush(color);
        if br.is_invalid() {
            return Err(());
        }
        let pen = CreatePen(PS_SOLID, 1, color);
        let old_b = SelectObject(hdc, br);
        let old_p = SelectObject(hdc, pen);
        RoundRect(hdc, r.left, r.top, r.right, r.bottom, rad, rad);
        SelectObject(hdc, old_b);
        SelectObject(hdc, old_p);
        DeleteObject(br);
        DeleteObject(pen);
        Ok(())
    }

    unsafe fn round_rect_outline(hdc: HDC, r: &RECT, rad: i32, color: COLORREF) -> Silent {
        if crate::gui_aa::round_outline(hdc, r, rad, color, 255) {
            return Ok(());
        }
        let pen = CreatePen(PS_SOLID, 1, color);
        if pen.is_invalid() {
            return Err(());
        }
        let old_pen = SelectObject(hdc, pen);
        let old_brush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
        let _ = RoundRect(hdc, r.left, r.top, r.right, r.bottom, rad, rad);
        SelectObject(hdc, old_pen);
        SelectObject(hdc, old_brush);
        let _ = DeleteObject(pen);
        Ok(())
    }

    unsafe fn draw_logo_bitmap(hdc: HDC, bitmap: HBITMAP, src_px: i32, x: i32, y: i32, size: i32) -> Silent {
        if bitmap.is_invalid() || size <= 0 {
            return Err(());
        }
        let mem_dc = scratch_dc(hdc);
        if mem_dc.is_invalid() {
            return Err(());
        }
        let old = SelectObject(mem_dc, bitmap);
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        let _ = AlphaBlend(hdc, x, y, size, size, mem_dc, 0, 0, src_px, src_px, blend);
        SelectObject(mem_dc, old);
        Ok(())
    }

    /// Decode an embedded JPEG and Lanczos-scale it to the target size.
    /// Pure CPU work on static bytes: safe (and intended) to run on the
    /// background decode thread, never on the UI thread.
    fn decode_jpeg_scaled(jpeg_bytes: &[u8], target_w: i32, target_h: i32) -> Option<image::RgbaImage> {
        let img = image::load_from_memory_with_format(jpeg_bytes, image::ImageFormat::Jpeg)
            .ok()?
            .to_rgba8();
        if img.width() as i32 == target_w && img.height() as i32 == target_h {
            Some(img)
        } else {
            Some(image::imageops::resize(
                &img,
                target_w as u32,
                target_h as u32,
                image::imageops::FilterType::Lanczos3,
            ))
        }
    }

    /// Decode the whole owner album on one background thread, in OWNER
    /// order (hero/fullscreen art first), sending finished RGBA frames
    /// to the UI thread. Sequential on purpose: one core of JPEG work
    /// at startup, not ten threads fighting the update check. If the
    /// window closes first, sends fail and the thread exits.
    fn spawn_owner_decode() -> Receiver<(usize, Option<image::RgbaImage>)> {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            // First-paint surfaces first (hero/splash Homestead,
            // welcome Clearcut, store tiles Dorm/Paintball), not 0..9.
            for i in [0usize, 5, 2, 1, 4, 3, 6, 7, 8, 9] {
                let jpeg = OWNER[i];
                let (w, h) = OWNER_DIMS[i];
                if tx.send((i, decode_jpeg_scaled(jpeg, w, h))).is_err() {
                    return;
                }
            }
        });
        rx
    }

    /// Decode an embedded JPEG to an HBITMAP (32-bit). Returns invalid on failure.
    unsafe fn jpeg_to_bitmap(jpeg_bytes: &[u8], target_w: i32, target_h: i32) -> HBITMAP {
        match decode_jpeg_scaled(jpeg_bytes, target_w, target_h) {
            Some(img) => rgba_to_bitmap(&img, target_w, target_h),
            None => HBITMAP(std::ptr::null_mut()),
        }
    }

    /// Decode an embedded PNG to an HBITMAP (32-bit). Returns invalid on failure.
    unsafe fn png_to_bitmap(png_bytes: &[u8], target_w: i32, target_h: i32) -> HBITMAP {
        let img = match image::load_from_memory_with_format(png_bytes, image::ImageFormat::Png) {
            Ok(i) => i.to_rgba8(),
            Err(_) => return HBITMAP(std::ptr::null_mut()),
        };
        // Reuse the DIB creation logic from jpeg_to_bitmap.
        rgba_to_bitmap(&img, target_w, target_h)
    }

    /// Convert RGBA8 image to HBITMAP (shared by JPEG and PNG loaders).
    unsafe fn rgba_to_bitmap(img: &image::RgbaImage, target_w: i32, target_h: i32) -> HBITMAP {
        let (sw, sh) = (img.width() as i32, img.height() as i32);
        if sw <= 0 || sh <= 0 {
            return HBITMAP(std::ptr::null_mut());
        }
        // Scale to target. Skip the Lanczos pass (and the old full-frame
        // clone) when the source is already the target size, which is
        // the normal path now: the decode thread pre-scales to
        // OWNER_DIMS, so the UI thread only copies into the DIB.
        let scaled = if sw == target_w && sh == target_h {
            std::borrow::Cow::Borrowed(img)
        } else {
            std::borrow::Cow::Owned(image::imageops::resize(
                img,
                target_w as u32,
                target_h as u32,
                image::imageops::FilterType::Lanczos3,
            ))
        };
        let (w, h) = (scaled.width() as i32, scaled.height() as i32);

        // Create a 32-bit top-down DIB.
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // negative = top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0 as u32,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [RGBQUAD::default()],
        };
        let mut bits: *mut c_void = std::ptr::null_mut();
        let hdc = GetDC(None);
        let hbmp = match CreateDIBSection(hdc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
            Ok(h) => h,
            Err(_) => {
                ReleaseDC(None, hdc);
                return HBITMAP(std::ptr::null_mut());
            }
        };
        ReleaseDC(None, hdc);
        if bits.is_null() {
            let _ = DeleteObject(hbmp);
            return HBITMAP(std::ptr::null_mut());
        }
        // AlphaBlend expects premultiplied BGRA, not straight-alpha RGBA.
        let dst = std::slice::from_raw_parts_mut(bits as *mut u8, (w * h * 4) as usize);
        let src = scaled.as_raw();
        for i in 0..(w * h) as usize {
            let alpha = src[i * 4 + 3];
            dst[i * 4] = premultiply_channel(src[i * 4 + 2], alpha); // B
            dst[i * 4 + 1] = premultiply_channel(src[i * 4 + 1], alpha); // G
            dst[i * 4 + 2] = premultiply_channel(src[i * 4], alpha); // R
            dst[i * 4 + 3] = alpha;
        }
        hbmp
    }

    /// Draw the Flux Rec logo mark with the Rec Room face.
    unsafe fn draw_logo(hdc: HDC, x: i32, y: i32, size: i32, accent: COLORREF) -> Silent {
        let r = RECT {
            left: x,
            top: y,
            right: x + size,
            bottom: y + size,
        };
        round_rect_path(hdc, &r, size / 5, accent)?;
        // Keep the face readable at the sidebar size as well as on the larger
        // game card. The old geometric "R" did not match the desktop shortcut.
        // All face shapes go through the AA helpers: plain GDI
        // RoundRect/Ellipse/LineTo here were a visible source of jagged
        // curves in the normal launcher chrome.
        let white = COLORREF(0x00FFFFFF);
        let s = size as f32;
        let px = |fx: f32| x as f32 + s * fx;
        let py = |fy: f32| y as f32 + s * fy;
        let stroke = (s / 18.0).max(1.0);
        let _ = crate::gui_aa::round_outline_f(
            hdc,
            px(0.22),
            py(0.19),
            s * 0.56,
            s * 0.62,
            (s / 5.0).max(3.0),
            stroke,
            white,
            255,
        );
        let eye = (s / 11.0).max(2.0);
        let _ = crate::gui_aa::ellipse_fill_f(hdc, px(0.36), py(0.36), eye, eye, white, 255);
        let _ = crate::gui_aa::ellipse_fill_f(hdc, px(0.59), py(0.36), eye, eye, white, 255);
        // A short, rounded U-shaped smile made from AA line segments.
        let smile = [(0.36, 0.55), (0.41, 0.63), (0.49, 0.67), (0.57, 0.63), (0.63, 0.55)];
        for pair in smile.windows(2) {
            let _ = crate::gui_aa::line_f(
                hdc,
                px(pair[0].0),
                py(pair[0].1),
                px(pair[1].0),
                py(pair[1].1),
                stroke,
                white,
                255,
            );
        }
        Ok(())
    }
    // ------------------------------------------------------------------
    // Layout: compute button rects.
    // ------------------------------------------------------------------
    fn compute_rects(win_w: i32, win_h: i32) -> Rects {
        let content_x = content_left(win_w);
        let content_right = win_w - 48;
        let content_w = (content_right - content_x).max(420);
        // Top-bar navigation: five quiet text items, centred in the
        // space between the brand (ends ~300) and the right-hand
        // cluster. The Console pill starts at win_w - 260 and the
        // status dot + label sit just left of it, so reserve that
        // strip first and shrink the items on narrower windows
        // instead of letting Settings slide under the status text /
        // Console pill (at 1248 logical px the fixed 118px items
        // ended at 913, right where the status dot landed).
        // 170 = longest status label ("Checking for updates") + dot.
        let status_reserve = if win_w >= 1180 { 196 } else { 0 };
        let nav_region_right = win_w - 284 - status_reserve;
        let nav_item_w = ((nav_region_right - 300) / 5).clamp(76, 118);
        let nav_total = nav_item_w * 5;
        let nav_left = ((win_w - nav_total) / 2)
            .min(nav_region_right - nav_total)
            .max(300);
        let nav_item_h = 40;
        let nav_top = 18;
        // v1.0.99: the Store hero and Library card are full-width artwork with
        // the primary action anchored bottom-left on the art.
        let hero_top = TITLE_H + 4;
        let hero_bottom = hero_top + ((win_h - TITLE_H) * 64 / 100).clamp(350, 560);
        let hero_play_w = 220;
        let hero_btn_h = 56;
        let hero_btn_top = hero_bottom - 32 - hero_btn_h;
        let library_top = TITLE_H + 4;
        let library_bottom = library_top + ((win_h - TITLE_H) * 62 / 100).clamp(340, 520);
        let library_action_y = library_bottom - 32 - hero_btn_h;
        let settings_tools_y = TITLE_H + 282;
        let carousel_left = content_x;
        // The game page uses a media + details split on wide windows and a
        // stacked layout on smaller ones. This keeps the install state and Play
        // action visible without putting text over the game art.
        let detail_panel_w = if content_w >= 860 {
            ((content_w * 29) / 100).clamp(286, 336)
        } else {
            0
        };
        let carousel_width = if detail_panel_w > 0 {
            content_w - detail_panel_w - 18
        } else {
            content_w
        };
        let carousel_height = if detail_panel_w > 0 {
            ((win_h - TITLE_H - 200) * 55 / 100).clamp(270, 370)
        } else {
            ((win_h - TITLE_H - 370) * 40 / 100).clamp(190, 260)
        };
        let carousel_top = TITLE_H + 62;
        let carousel_bottom = carousel_top + carousel_height;
        let thumbs = carousel_thumbnail_rects(
            &RECT {
                left: carousel_left,
                top: carousel_top,
                right: carousel_left + carousel_width,
                bottom: carousel_bottom,
            },
            OWNER.len(),
        );
        let thumb_bottom = thumbs.last().map(|r| r.bottom).unwrap_or(carousel_bottom);
        let detail_info = if detail_panel_w > 0 {
            RECT {
                left: carousel_left + carousel_width + 18,
                top: carousel_top,
                right: content_right,
                bottom: win_h - 54,
            }
        } else {
            RECT {
                left: carousel_left,
                top: thumb_bottom + 42,
                right: content_right,
                bottom: win_h - 54,
            }
        };
        let downloads_top = TITLE_H + 86;
        let downloads_bottom = win_h - 82;
        let settings_left = content_x + 24;
        let settings_right = content_right - 24;
        let settings_gap = 14;
        let settings_action_w = ((settings_right - settings_left - settings_gap) / 2).max(120);
        let theme_card_left = content_left(win_w);
        let theme_card_right = theme_card_left + ((content_right - theme_card_left) * 49 / 100) - 10;
        let theme_button_gap = 12;
        let theme_button_width = ((theme_card_right - theme_card_left - 44 - theme_button_gap) / 2).max(120);
        let theme_button_left = theme_card_left + 22;
        let install_actions_top = TITLE_H + 180;
        let welcome_top = TITLE_H + 50;
        let welcome_art_w = ((content_w - 28) * 48 / 100).clamp(320, 600);
        let welcome_panel_left = content_x + welcome_art_w + 28;
        let welcome_panel_right = content_right;
        let welcome_pad = 28;
        let welcome_button_w = welcome_panel_right - welcome_panel_left - welcome_pad * 2;
        let welcome_compact = win_h < 760;
        let account_top = TITLE_H + 92;
        let account_left = content_x + 10;
        let account_right = content_right - 10;
        let account_card_w = ((account_right - account_left - 24) / 2).max(240);
        let account_button_w = ((account_card_w - 48) / 2).clamp(112, 250);
        let nav_row = |row: i32| {
            let left = nav_left + row * nav_item_w;
            RECT {
                left,
                top: nav_top,
                right: left + nav_item_w - 6,
                bottom: nav_top + nav_item_h,
            }
        };
        Rects {
            nav_store: nav_row(0),
            nav_library: nav_row(1),
            nav_downloads: nav_row(2),
            nav_account: nav_row(3),
            nav_settings: nav_row(4),
            // Home hero.
            card: RECT {
                left: content_x,
                top: hero_top,
                right: content_right,
                bottom: hero_bottom,
            },
            play: RECT {
                left: content_x + 36,
                top: hero_btn_top,
                right: content_x + 36 + hero_play_w,
                bottom: hero_btn_top + hero_btn_h,
            },
            library_play: RECT {
                left: content_x + 36,
                top: library_action_y,
                right: content_x + 36 + hero_play_w,
                bottom: library_action_y + hero_btn_h,
            },
            library_dev_play: RECT {
                left: content_x + 36 + hero_play_w + 12 + 150 + 12,
                top: library_action_y,
                right: content_x + 36 + hero_play_w * 2 + 12 + 150 + 12,
                bottom: library_action_y + hero_btn_h,
            },
            downloads_play: RECT {
                left: content_right - 220,
                top: downloads_bottom - 56,
                right: content_right,
                bottom: downloads_bottom - 8,
            },
            uninstall: RECT {
                left: content_x + 36 + hero_play_w + 12,
                top: library_action_y,
                right: content_x + 36 + hero_play_w + 12 + 150,
                bottom: library_action_y + hero_btn_h,
            },
            details: RECT {
                left: content_x + 36 + hero_play_w + 12,
                top: hero_btn_top,
                right: content_x + 36 + hero_play_w + 14 + 150,
                bottom: hero_btn_top + hero_btn_h,
            },
            // Settings view
            theme_light: RECT {
                left: theme_button_left,
                top: TITLE_H + 142,
                right: theme_button_left + theme_button_width,
                bottom: TITLE_H + 190,
            },
            theme_dark: RECT {
                left: theme_button_left + theme_button_width + theme_button_gap,
                top: TITLE_H + 142,
                right: theme_button_left + theme_button_width * 2 + theme_button_gap,
                bottom: TITLE_H + 190,
            },
            check_updates: RECT {
                left: settings_left,
                top: settings_tools_y + 54,
                right: settings_left + settings_action_w,
                bottom: settings_tools_y + 102,
            },
            open_folder: RECT {
                left: settings_right - 176,
                top: install_actions_top,
                right: settings_right,
                bottom: install_actions_top + 46,
            },
            change_folder: RECT {
                left: settings_right - 336,
                top: install_actions_top,
                right: settings_right - 186,
                bottom: install_actions_top + 46,
            },
            verify_files: RECT {
                left: settings_left + settings_action_w + settings_gap,
                top: settings_tools_y + 54,
                right: settings_right,
                bottom: settings_tools_y + 102,
            },
            downloads_check_updates: RECT {
                left: content_x + 24,
                top: downloads_bottom - 56,
                right: content_x + 244,
                bottom: downloads_bottom - 8,
            },
            downloads_open_folder: RECT {
                left: content_x + 258,
                top: downloads_bottom - 56,
                right: content_x + 492,
                bottom: downloads_bottom - 8,
            },
            close: RECT {
                left: win_w - 56,
                top: 16,
                right: win_w - 18,
                bottom: 54,
            },
            minimize: RECT {
                left: win_w - 100,
                top: 16,
                right: win_w - 62,
                bottom: 54,
            },
            library_card: RECT {
                left: content_x,
                top: library_top,
                right: content_right,
                bottom: library_bottom,
            },
            downloads_card: RECT {
                left: content_x,
                top: downloads_top,
                right: content_right,
                bottom: downloads_bottom,
            },
            // v1.0.4: detail view
            back: RECT {
                left: content_x + 4,
                top: TITLE_H + 14,
                right: content_x + 120,
                bottom: TITLE_H + 48,
            },
            carousel: RECT {
                left: carousel_left,
                top: carousel_top,
                right: carousel_left + carousel_width,
                bottom: carousel_bottom,
            },
            carousel_prev: RECT {
                left: carousel_left + 12,
                top: carousel_top + carousel_height / 2 - 20,
                right: carousel_left + 52,
                bottom: carousel_top + carousel_height / 2 + 20,
            },
            carousel_next: RECT {
                left: carousel_left + carousel_width - 52,
                top: carousel_top + carousel_height / 2 - 20,
                right: carousel_left + carousel_width - 12,
                bottom: carousel_top + carousel_height / 2 + 20,
            },
            detail_info,
            detail_play: RECT {
                left: detail_info.right - 212,
                top: detail_info.bottom - 70,
                right: detail_info.right - 18,
                bottom: detail_info.bottom - 18,
            },
            welcome_login: RECT { left: welcome_panel_left + welcome_pad, top: welcome_top + 196, right: welcome_panel_left + welcome_pad + (welcome_button_w - 12) / 2, bottom: welcome_top + 248 },
            welcome_signup: RECT { left: welcome_panel_left + welcome_pad + (welcome_button_w + 12) / 2, top: welcome_top + 196, right: welcome_panel_left + welcome_pad + welcome_button_w, bottom: welcome_top + 248 },
            welcome_guest: RECT { left: welcome_panel_left + welcome_pad, top: welcome_top + if welcome_compact { 252 } else { 266 }, right: welcome_panel_left + welcome_pad + welcome_button_w, bottom: welcome_top + if welcome_compact { 304 } else { 318 } },
            welcome_continue: RECT { left: welcome_panel_left + welcome_pad, top: welcome_top + if welcome_compact { 310 } else { 330 }, right: welcome_panel_left + welcome_pad + welcome_button_w, bottom: welcome_top + if welcome_compact { 356 } else { 376 } },
            welcome_flux_settings: RECT { left: welcome_panel_left + welcome_pad, top: win_h - 100, right: welcome_panel_left + welcome_pad + welcome_button_w, bottom: win_h - 52 },
            onboarding_finish: RECT { left: welcome_panel_left + welcome_pad, top: win_h - 138, right: welcome_panel_left + welcome_pad + welcome_button_w, bottom: win_h - 86 },
            onboarding_back: RECT { left: welcome_panel_left + welcome_pad, top: win_h - 80, right: welcome_panel_left + welcome_pad + welcome_button_w, bottom: win_h - 32 },
            account_login: RECT { left: account_left + 32, top: account_top + 176, right: account_left + 32 + account_button_w, bottom: account_top + 228 },
            account_signup: RECT { left: account_left + 32 + account_button_w + 16, top: account_top + 176, right: account_left + 32 + account_button_w * 2 + 16, bottom: account_top + 228 },
            account_flux_settings: RECT { left: account_right - account_button_w - 32, top: win_h - 108, right: account_right - 32, bottom: win_h - 56 },
            account_back: RECT { left: account_left + 2, top: TITLE_H + 16, right: account_left + 140, bottom: TITLE_H + 50 },
            ps_toggle: RECT { left: win_w - 260, top: 20, right: win_w - 108, bottom: 60 },
            ps_music: RECT { left: win_w - 310, top: 20, right: win_w - 270, bottom: 60 },
            ps_play: RECT { left: 64, top: win_h - 196, right: 336, bottom: win_h - 132 },
            launch_pc: RECT { left: settings_left, top: settings_tools_y + 112, right: settings_left + settings_action_w, bottom: settings_tools_y + 160 },
            launch_console: RECT { left: settings_left + settings_action_w + settings_gap, top: settings_tools_y + 112, right: settings_right, bottom: settings_tools_y + 160 },
            sfx_toggle: RECT { left: settings_left, top: settings_tools_y + 168, right: settings_left + settings_action_w, bottom: settings_tools_y + 216 },
            music_toggle: RECT { left: settings_left + settings_action_w + settings_gap, top: settings_tools_y + 168, right: settings_right, bottom: settings_tools_y + 216 },
        }
    }

    fn pt_in(r: &RECT, x: i32, y: i32) -> bool {
        x >= r.left && x < r.right && y >= r.top && y < r.bottom
    }

    fn carousel_thumbnail_rects(carousel: &RECT, count: usize) -> Vec<RECT> {
        let thumb_count = count.min(6);
        if thumb_count == 0 {
            return Vec::new();
        }

        let thumb_gap = 8;
        let width = (carousel.right - carousel.left).max(1);
        let thumb_w = ((width - 32 - thumb_gap * (thumb_count as i32 - 1))
            / thumb_count as i32)
            .clamp(56, 124);
        let thumb_h = thumb_w * 9 / 16;
        let thumbs_w = thumb_count as i32 * (thumb_w + thumb_gap) - thumb_gap;
        let thumb_x = carousel.left + (width - thumbs_w) / 2;

        (0..thumb_count)
            .map(|index| {
                let left = thumb_x + index as i32 * (thumb_w + thumb_gap);
                RECT {
                    left,
                    top: carousel.bottom + 19,
                    right: left + thumb_w,
                    bottom: carousel.bottom + 19 + thumb_h,
                }
            })
            .collect()
    }

    fn hit_test(rects: &Rects, view: View, x: i32, y: i32, carousel_count: usize) -> Hot { hit_test_ps(rects, view, x, y, carousel_count, false, 0, 1500, 920, false, &[0.0; 8], 0.0) }
    fn hit_test_ps(rects: &Rects, view: View, x: i32, y: i32, carousel_count: usize, ps_mode: bool, ps_focus: usize, win_w: i32, win_h: i32, ps_hub: bool, ps_anim: &[f32; 8], ps_row_x: f32) -> Hot {
        ps_set_tile_scale(win_w);
        if pt_in(&rects.close, x, y) {
            return Hot::Close;
        }
        if pt_in(&rects.minimize, x, y) {
            return Hot::Minimize;
        }
        if pt_in(&rects.ps_toggle, x, y) {
            return Hot::PsToggle;
        }
        if ps_mode {
            if pt_in(&rects.ps_music, x, y) { return Hot::PsMusic; }
            if ps_hub {
                for i in 0..4 {
                    if pt_in(&ps_card_rect(i, win_w, win_h, 1.0), x, y) { return Hot::PsCard(i); }
                }
                if y < 250 { return Hot::PsHub; }
                return Hot::None;
            }
            if pt_in(&rects.ps_play, x, y) { return Hot::PsPlay; }
            let dots = RECT { left: rects.ps_play.right + 16, top: rects.ps_play.top, right: rects.ps_play.right + 80, bottom: rects.ps_play.bottom };
            if pt_in(&dots, x, y) { return Hot::PsDots; }
            let media = RECT { left: 150, top: 24, right: 226, bottom: 56 };
            if pt_in(&media, x, y) { return Hot::PsMedia; }
            let gear = RECT { left: win_w - 404, top: 20, right: win_w - 364, bottom: 60 };
            if pt_in(&gear, x, y) { return Hot::PsGear; }
            let avatar = RECT { left: win_w - 354, top: 20, right: win_w - 314, bottom: 60 };
            if pt_in(&avatar, x, y) { return Hot::PsAvatar; }
            for i in 0..PS_TILES.len() {
                if pt_in(&ps_tile_rect_anim(i, ps_focus, ps_anim, ps_row_x), x, y) { return Hot::PsTile(i); }
            }
            if y > win_h - 122 { return Hot::PsHub; }
            return Hot::None;
        }
        let onboarding_screen = matches!(view, View::Welcome | View::Onboarding);
        if !onboarding_screen && pt_in(&rects.nav_store, x, y) {
            return Hot::NavStore;
        }
        if !onboarding_screen && pt_in(&rects.nav_library, x, y) {
            return Hot::NavLibrary;
        }
        if !onboarding_screen && pt_in(&rects.nav_downloads, x, y) {
            return Hot::NavDownloads;
        }
        if !onboarding_screen && pt_in(&rects.nav_account, x, y) {
            return Hot::NavAccount;
        }
        if !onboarding_screen && pt_in(&rects.nav_settings, x, y) {
            return Hot::NavSettings;
        }
        match view {
            View::Welcome => {
                if pt_in(&rects.welcome_login, x, y) {
                    return Hot::WelcomeLogin;
                }
                if pt_in(&rects.welcome_signup, x, y) {
                    return Hot::WelcomeSignup;
                }
                if pt_in(&rects.welcome_guest, x, y) {
                    return Hot::WelcomeGuest;
                }
                if pt_in(&rects.welcome_continue, x, y) {
                    return Hot::WelcomeContinue;
                }
                if pt_in(&rects.welcome_flux_settings, x, y) {
                    return Hot::WelcomeFluxSettings;
                }
            }
            View::Onboarding => {
                if pt_in(&rects.onboarding_finish, x, y) {
                    return Hot::OnboardingFinish;
                }
                if pt_in(&rects.onboarding_back, x, y) {
                    return Hot::OnboardingBack;
                }
            }
            View::Store => {
                if pt_in(&rects.play, x, y) {
                    return Hot::Play;
                }
                if pt_in(&rects.details, x, y) {
                    return Hot::Details;
                }
                if pt_in(&rects.card, x, y) {
                    return Hot::Card;
                }
            }
            View::Library => {
                if pt_in(&rects.library_play, x, y) {
                    return Hot::Play;
                }
                if pt_in(&rects.library_dev_play, x, y) {
                    return Hot::DevPlay;
                }
                if pt_in(&rects.uninstall, x, y) {
                    return Hot::Uninstall;
                }
                if pt_in(&rects.library_card, x, y) {
                    return Hot::Card;
                }
            }
            View::Detail => {
                if pt_in(&rects.back, x, y) {
                    return Hot::Back;
                }
                // Detail hero shows the room art above; no thumbnail gallery row.
                let _ = carousel_count;
                if pt_in(&rects.detail_play, x, y) {
                    return Hot::DetailPlay;
                }
            }
            View::Downloads => {
                if pt_in(&rects.downloads_play, x, y) {
                    return Hot::Play;
                }
                if pt_in(&rects.downloads_check_updates, x, y) {
                    return Hot::CheckForUpdates;
                }
                if pt_in(&rects.downloads_open_folder, x, y) {
                    return Hot::OpenInstallFolder;
                }
            }
            View::Settings => {
                if pt_in(&rects.theme_light, x, y) {
                    return Hot::ThemeLight;
                }
                if pt_in(&rects.theme_dark, x, y) {
                    return Hot::ThemeDark;
                }
                if pt_in(&rects.launch_pc, x, y) { return Hot::LaunchPc; }
                if pt_in(&rects.launch_console, x, y) { return Hot::LaunchConsole; }
                if pt_in(&rects.sfx_toggle, x, y) { return Hot::SfxToggle; }
                if pt_in(&rects.music_toggle, x, y) { return Hot::MusicToggle; }
                if pt_in(&rects.check_updates, x, y) {
                    return Hot::CheckForUpdates;
                }
                if pt_in(&rects.open_folder, x, y) {
                    return Hot::OpenInstallFolder;
                }
                if pt_in(&rects.change_folder, x, y) {
                    return Hot::ChangeInstallFolder;
                }
                if pt_in(&rects.verify_files, x, y) {
                    return Hot::VerifyFiles;
                }
            }
            View::Account => {
                if pt_in(&rects.account_back, x, y) {
                    return Hot::BackToWelcome;
                }
                if pt_in(&rects.account_login, x, y) {
                    return Hot::AccountLogin;
                }
                if pt_in(&rects.account_signup, x, y) {
                    return Hot::AccountSignup;
                }
                if pt_in(&rects.account_flux_settings, x, y) {
                    return Hot::AccountFluxSettings;
                }
            }
            View::Working => {}
        }
        Hot::None
    }

    // ------------------------------------------------------------------
    // Paint
    // ------------------------------------------------------------------
    /// v1.1.71: paints the static launcher backdrop (canvas, accent wash,
    /// glow, navigation rail + brand) into `hdc`. Called once per size/theme
    /// and cached; repaints blit the cached bitmap instead of re-running the
    /// GDI+ shapes.
    unsafe fn render_chrome(hdc: HDC, paint_w: i32, paint_h: i32, logo: HBITMAP, p: &Palette) -> Silent {
        let full = RECT { left: 0, top: 0, right: paint_w, bottom: paint_h };
        fill_rect(hdc, &full, p.bg)?;
        // Brand, top-left: exact snow logo + wordmark, nothing else.
        if draw_logo_bitmap(hdc, logo, TEAM_SRC_PX, 48, 20, 36).is_err() {
            draw_text(hdc, "FR", 48, 28, 36, 22, p.accent, 15, true, true)?;
        }
        draw_text(hdc, "FLUX REC", 96, 24, 220, 24, p.text, 16, true, false)?;
        draw_text(hdc, "by Ripo Team", 97, 46, 220, 16, p.text_dim, 11, false, false)?;
        Ok(())
    }

    /// Full-window paint surface as a 32bpp top-down DIB section,
    /// initialised to opaque black. `CreateCompatibleBitmap` leaves the
    /// pixels (including the alpha byte GDI never writes) uninitialised,
    /// so any pixel the frame's opaque base does not cover — and the
    /// destination alpha under every translucent GDI+ scrim — started as
    /// recycled memory, which showed up as RGB speckle over the hero /
    /// console artwork. A DIB section lets us pin every pixel to a known
    /// opaque value up front; GDI/GDI+ draw into it exactly as they did
    /// into the compatible bitmap.
    unsafe fn create_opaque_surface(hdc: HDC, w: i32, h: i32) -> HBITMAP {
        if w <= 0 || h <= 0 {
            return HBITMAP(std::ptr::null_mut());
        }
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // negative = top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0 as u32,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [RGBQUAD::default()],
        };
        let mut bits: *mut c_void = std::ptr::null_mut();
        let hbmp = match CreateDIBSection(hdc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
            Ok(hbmp) => hbmp,
            Err(_) => return HBITMAP(std::ptr::null_mut()),
        };
        if bits.is_null() {
            let _ = DeleteObject(hbmp);
            return HBITMAP(std::ptr::null_mut());
        }
        // BGRA little-endian u32: alpha 0xFF, RGB black.
        let pixels = std::slice::from_raw_parts_mut(bits as *mut u32, (w * h) as usize);
        pixels.fill(0xFF00_0000);
        hbmp
    }

    unsafe fn on_paint(hwnd: HWND, st: &mut State) -> Silent {
        let p = pal(st.theme);
        let rects = compute_rects(st.win_w, st.win_h);

        let mut ps = PAINTSTRUCT::default();
        let hdc = BeginPaint(hwnd, &mut ps);
        if hdc.is_invalid() {
            return Err(());
        }

        // Double buffer. v1.1.71: reuse the memory DC + bitmap across paints
        // (rebuilt only when the window size changes) so hover/click/page
        // repaints stop allocating a fresh full-window surface.
        let mut rc = RECT::default();
        let _ = GetClientRect(hwnd, &mut rc);
        let paint_w = (rc.right - rc.left).max(1);
        let paint_h = (rc.bottom - rc.top).max(1);
        if st.back_mem.is_invalid()
            || st.back_bmp.is_invalid()
            || st.back_w != paint_w
            || st.back_h != paint_h
        {
            if !st.back_mem.is_invalid() {
                crate::gui_aa::release_surface(st.back_mem);
                if !st.back_bmp.is_invalid() {
                    let _ = DeleteObject(st.back_bmp);
                }
                let _ = DeleteDC(st.back_mem);
            }
            st.back_mem = CreateCompatibleDC(hdc);
            if st.back_mem.is_invalid() {
                EndPaint(hwnd, &ps);
                return Err(());
            }
            st.back_bmp = create_opaque_surface(hdc, paint_w, paint_h);
            if st.back_bmp.is_invalid() {
                let _ = DeleteDC(st.back_mem);
                st.back_mem = HDC(std::ptr::null_mut());
                EndPaint(hwnd, &ps);
                return Err(());
            }
            let _ = SelectObject(st.back_mem, st.back_bmp);
            st.back_w = paint_w;
            st.back_h = paint_h;
        }
        let mem = st.back_mem;
        // A clipped block that returns early on `?` must not leave its
        // clip on the reused backbuffer for the next frame.
        crate::gui_aa::clear_clip(mem);

        // v1.1.71: the static backdrop is cached per (size, theme) and blitted
        // every repaint; only the dynamic content below is redrawn.
        let theme_ix: u8 = if st.theme == Theme::Dark { 1 } else { 0 };
        let chrome_ready = !st.chrome_mem.is_invalid()
            && !st.chrome_bmp.is_invalid()
            && st.chrome_w == paint_w
            && st.chrome_h == paint_h
            && st.chrome_theme == theme_ix;
        if !chrome_ready {
            if !st.chrome_mem.is_invalid() {
                crate::gui_aa::release_surface(st.chrome_mem);
                if !st.chrome_bmp.is_invalid() {
                    let _ = DeleteObject(st.chrome_bmp);
                }
                let _ = DeleteDC(st.chrome_mem);
                st.chrome_mem = HDC(std::ptr::null_mut());
                st.chrome_bmp = HBITMAP(std::ptr::null_mut());
            }
            st.chrome_mem = CreateCompatibleDC(hdc);
            if !st.chrome_mem.is_invalid() {
                st.chrome_bmp = create_opaque_surface(hdc, paint_w, paint_h);
                if !st.chrome_bmp.is_invalid() {
                    let _ = SelectObject(st.chrome_mem, st.chrome_bmp);
                    // Chrome is painted in logical coordinates into the
                    // physical-size cache bitmap under the DPI transform.
                    set_paint_transform(st.chrome_mem, true);
                    let chrome_ok = render_chrome(st.chrome_mem, st.win_w, st.win_h, st.team_logo_bitmap, p).is_ok();
                    set_paint_transform(st.chrome_mem, false);
                    if chrome_ok {
                        st.chrome_w = paint_w;
                        st.chrome_h = paint_h;
                        st.chrome_theme = theme_ix;
                    }
                }
            }
        }
        let chrome_ready = !st.chrome_mem.is_invalid()
            && !st.chrome_bmp.is_invalid()
            && st.chrome_w == paint_w
            && st.chrome_h == paint_h
            && st.chrome_theme == theme_ix;
        if chrome_ready && !st.ps_mode {
            // 1:1 physical blit before the transform goes on.
            let _ = BitBlt(mem, 0, 0, paint_w, paint_h, st.chrome_mem, 0, 0, SRCCOPY);
        } else if !st.ps_mode {
            set_paint_transform(mem, true);
            let _ = render_chrome(mem, st.win_w, st.win_h, st.logo_bitmap, p);
            set_paint_transform(mem, false);
        }
        // Dynamic content paints in logical coordinates.
        set_paint_transform(mem, true);
        if st.ps_mode {
            draw_ps_view(mem, st, &rects, p)?;
        } else if !matches!(st.view, View::Welcome | View::Onboarding) {
            for (rect, label, active, hot) in [
                (&rects.nav_store, "Home", matches!(st.view, View::Store | View::Detail), Hot::NavStore),
                (&rects.nav_library, "Library", st.view == View::Library, Hot::NavLibrary),
                (&rects.nav_downloads, "Downloads", st.view == View::Downloads, Hot::NavDownloads),
                (&rects.nav_account, "Account", st.view == View::Account, Hot::NavAccount),
                (&rects.nav_settings, "Settings", st.view == View::Settings, Hot::NavSettings),
            ] {
                draw_nav(mem, rect, label, active, st.hover == hot, p, st.anim_t)?;
            }
        }

        // Window buttons (top right of the content area).
        let close_hover = st.hover == Hot::Close;
        if close_hover {
            round_rect_path(mem, &rects.close, 18, COLORREF(0x004D48E5))?;
        }
        if st.hover == Hot::Minimize {
            round_rect_path(mem, &rects.minimize, 18, p.bg_hover)?;
        }
        draw_window_glyph(mem, &rects.close, true, if close_hover { COLORREF(0x00FFFFFF) } else { p.text_dim })?;
        draw_window_glyph(mem, &rects.minimize, false, if st.hover == Hot::Minimize { p.text } else { p.text_dim })?;

        // Quiet status text beside the window buttons. No pill, no box.
        let live_label = if st.checking {
            "Checking for updates"
        } else if st.update_available {
            "Update ready"
        } else if st.install_required {
            "Install needed"
        } else if !st.check_error.is_empty() {
            "Check failed"
        } else {
            "Up to date"
        };
        if !st.ps_mode && st.win_w >= 1180 && !matches!(st.view, View::Welcome | View::Onboarding) {
            let attention = st.update_available || st.install_required;
            let label_w = text_px_width(mem, live_label, 12, true);
            // Anchor to the Console pill: label ends 16px left of it,
            // dot 12px left of the label. Only draw when the dot's
            // pulse halo (radius <= 8) also clears the nav — on a
            // narrow window the status yields instead of overlapping
            // Settings or overflowing into the pill.
            let dot_x = rects.ps_toggle.left - 32 - label_w;
            if label_w > 0 && dot_x - 8 >= rects.nav_settings.right + 8 {
                draw_status_pulse(mem, dot_x, 36, st.anim_t, if attention { p.accent } else if st.check_error.is_empty() { p.success } else { p.text_dim })?;
                draw_text(mem, live_label, dot_x + 12, 27, label_w + 12, 20, if attention { p.accent_dark } else { p.text_dim }, 12, true, false)?;
            }
        }

        draw_ps_toggle(mem, st, &rects, p)?;
        // Content.
        if !st.ps_mode { match st.view {
            View::Welcome => draw_welcome_view(mem, st, &rects, p)?,
            View::Onboarding => draw_onboarding_view(mem, st, &rects, p)?,
            View::Store => draw_store_view(mem, st, &rects, p)?,
            View::Library => draw_library_installed(mem, st, &rects, p)?,
            View::Downloads => draw_downloads_view(mem, st, &rects, p)?,
            View::Detail => draw_detail_view(mem, st, &rects, p)?,
            View::Account => draw_account_view(mem, st, &rects, p)?,
            View::Settings => draw_settings_console(mem, st, &rects, p)?,
            View::Working => draw_working_view(mem, st, &rects, p)?,
        } }
        draw_close_game_popup(mem, st, p)?;

        crate::gui_aa::clear_clip(mem);
        set_paint_transform(mem, false);
        crate::gui_aa::flush_surface(mem);
        BitBlt(hdc, 0, 0, paint_w, paint_h, mem, 0, 0, SRCCOPY);
        EndPaint(hwnd, &ps);
        Ok(())
    }

    unsafe fn draw_nav(
        hdc: HDC,
        r: &RECT,
        label: &str,
        active: bool,
        hover: bool,
        p: &Palette,
        _tick: u32,
    ) -> Silent {
        if active {
            let sh = RECT { left: r.left, top: r.top + 2, right: r.right, bottom: r.bottom + 3 };
            let _ = crate::gui_aa::round_fill(hdc, &sh, 20, p.shadow, 110);
            round_rect_path(hdc, r, 20, p.nav_card)?;
            round_rect_outline(hdc, r, 20, p.border)?;
        } else if hover {
            let _ = crate::gui_aa::round_fill(hdc, r, 20, p.bg_hover, 160);
        }
        // Narrow windows shrink the nav items (see compute_rects);
        // draw_text_centered_line measurably shrinks the label to fit
        // its pill instead of ellipsising "Downloads".
        let size = 14;
        draw_text_centered_line(
            hdc,
            label,
            r,
            if active { p.text } else if hover { p.text } else { p.nav_text_dim },
            size,
            active,
        )
    }

    unsafe fn lets_fallback(hdc: HDC, r: &RECT, p: &Palette) -> Silent {
        if !crate::gui_aa::round_fill(hdc, r, 16, p.accent, 24) {
            round_rect_path(hdc, r, 16, p.nav_card)?;
        }
        let _ = crate::gui_aa::round_outline(hdc, r, 16, p.accent, 40);
        Ok(())
    }

    /// Minimize / close glyphs drawn with lines (no font-coverage risk).
    unsafe fn draw_window_glyph(hdc: HDC, r: &RECT, close: bool, color: COLORREF) -> Silent {
        let pen = CreatePen(PS_SOLID, 2, color);
        if pen.is_invalid() {
            return Err(());
        }
        let old = SelectObject(hdc, pen);
        let cx = (r.left + r.right) / 2;
        let cy = (r.top + r.bottom) / 2;
        if close {
            let _ = MoveToEx(hdc, cx - 6, cy - 6, None);
            let _ = LineTo(hdc, cx + 6, cy + 6);
            let _ = MoveToEx(hdc, cx + 6, cy - 6, None);
            let _ = LineTo(hdc, cx - 6, cy + 6);
        } else {
            let _ = MoveToEx(hdc, cx - 7, cy, None);
            let _ = LineTo(hdc, cx + 7, cy);
        }
        let _ = SelectObject(hdc, old);
        let _ = DeleteObject(pen);
        Ok(())
    }

    /// v1.1.46 Flux icon set: rounded, filled glyphs on a 20x20 grid (GDI+).
    /// Returns false when GDI+ is unavailable so the caller falls back.
    unsafe fn draw_nav_icon_aa(hdc: HDC, label: &str, x: i32, y: i32, color: COLORREF) -> bool {
        use crate::gui_aa::{ellipse_fill, ellipse_outline, polygon_fill, round_fill};
        let (fx, fy) = (x as f32, y as f32);
        let rr = |l: i32, t: i32, r: i32, b: i32| RECT { left: x + l, top: y + t, right: x + r, bottom: y + b };
        let white = COLORREF(0x00FFFFFF);
        let star = |cx: f32, cy: f32, ro: f32| -> [(f32, f32); 8] {
            let mut pts = [(0.0f32, 0.0f32); 8];
            for i in 0..8 {
                let rad = if i % 2 == 0 { ro } else { ro * 0.42 };
                let a = -std::f32::consts::FRAC_PI_2 + i as f32 * std::f32::consts::PI / 4.0;
                pts[i] = (fx + cx + rad * a.cos(), fy + cy + rad * a.sin());
            }
            pts
        };
        match label {
            "Store" => {
                // Tote bag with a sparkle.
                let mut ok = ellipse_outline(hdc, x + 5, y + 1, x + 15, y + 10, 1.8, color, 230);
                ok = ok && round_fill(hdc, &rr(2, 6, 18, 19), 4, color, 245);
                ok = ok && round_fill(hdc, &rr(8, 10, 12, 15), 2, white, 190);
                let sparkle = star(15.5, 4.5, 2.7);
                ok && polygon_fill(hdc, &sparkle, white, 230)
            }
            "Library" => {
                // Four rounded game tiles, one bright.
                round_fill(hdc, &rr(1, 1, 9, 9), 2, color, 150)
                    && round_fill(hdc, &rr(11, 1, 19, 9), 2, color, 235)
                    && round_fill(hdc, &rr(1, 11, 9, 19), 2, color, 235)
                    && round_fill(hdc, &rr(11, 11, 19, 19), 2, color, 150)
            }
            "Downloads" => {
                // Ring, downward arrow and tray line.
                let mut ok = ellipse_outline(hdc, x + 1, y + 1, x + 19, y + 19, 1.8, color, 220);
                ok = ok && round_fill(hdc, &rr(9, 4, 12, 12), 1, color, 255);
                ok = ok && polygon_fill(hdc, &[(fx + 5.5, fy + 10.0), (fx + 14.5, fy + 10.0), (fx + 10.0, fy + 15.5)], color, 255);
                ok
            }
            _ => {
                // Modern sliders with round knobs.
                let mut ok = true;
                for (i, k) in [(0i32, 13i32), (1, 6), (2, 11)] {
                    let ty = 3 + i * 6;
                    ok = ok
                        && round_fill(hdc, &rr(1, ty, 19, ty + 2), 1, color, 150)
                        && ellipse_fill(hdc, x + k - 3, y + ty - 2, x + k + 3, y + ty + 4, color, 255);
                }
                ok
            }
        }
    }

    unsafe fn draw_nav_icon(hdc: HDC, label: &str, x: i32, y: i32, color: COLORREF) -> Silent {
        if draw_nav_icon_aa(hdc, label, x, y, color) {
            return Ok(());
        }
        let pen = CreatePen(PS_SOLID, 2, color);
        if pen.is_invalid() {
            return Err(());
        }
        let old_pen = SelectObject(hdc, pen);
        let old_brush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
        match label {
            "Store" => {
                let _ = Rectangle(hdc, x + 2, y + 6, x + 18, y + 19);
                let _ = MoveToEx(hdc, x + 6, y + 6, None);
                let _ = LineTo(hdc, x + 7, y + 2);
                let _ = LineTo(hdc, x + 13, y + 2);
                let _ = LineTo(hdc, x + 14, y + 6);
            }
            "Library" => {
                let _ = Rectangle(hdc, x + 1, y + 2, x + 9, y + 10);
                let _ = Rectangle(hdc, x + 11, y + 2, x + 19, y + 10);
                let _ = Rectangle(hdc, x + 1, y + 12, x + 9, y + 20);
                let _ = Rectangle(hdc, x + 11, y + 12, x + 19, y + 20);
            }
            "Downloads" => {
                let _ = Ellipse(hdc, x + 1, y + 1, x + 19, y + 19);
                let _ = MoveToEx(hdc, x + 10, y + 4, None);
                let _ = LineTo(hdc, x + 10, y + 13);
                let _ = LineTo(hdc, x + 6, y + 9);
                let _ = MoveToEx(hdc, x + 10, y + 13, None);
                let _ = LineTo(hdc, x + 14, y + 9);
            }
            _ => {
                let _ = Ellipse(hdc, x + 3, y + 3, x + 17, y + 17);
                let _ = MoveToEx(hdc, x + 10, y, None);
                let _ = LineTo(hdc, x + 10, y + 4);
                let _ = MoveToEx(hdc, x + 10, y + 16, None);
                let _ = LineTo(hdc, x + 10, y + 20);
                let _ = MoveToEx(hdc, x, y + 10, None);
                let _ = LineTo(hdc, x + 4, y + 10);
                let _ = MoveToEx(hdc, x + 16, y + 10, None);
                let _ = LineTo(hdc, x + 20, y + 10);
            }
        }
        let _ = SelectObject(hdc, old_pen);
        let _ = SelectObject(hdc, old_brush);
        let _ = DeleteObject(pen);
        Ok(())
    }

    /// Card header used by the Settings page: a thin accent strip along the card's top
    /// edge, a rounded icon badge (the nav icon set, tinted) and the bold title beside it.
    unsafe fn draw_card_header(hdc: HDC, card: &RECT, title: &str, icon: &str, p: &Palette) -> Silent {
        let badge = RECT { left: card.left + 20, top: card.top + 16, right: card.left + 52, bottom: card.top + 48 };
        let _ = crate::gui_aa::round_fill(hdc, &badge, 11, p.accent, 42);
        let _ = crate::gui_aa::round_outline(hdc, &badge, 11, p.accent, 90);
        draw_nav_icon(hdc, icon, badge.left + 6, badge.top + 6, p.accent)?;
        draw_text(hdc, title, card.left + 64, card.top + 20, (card.right - card.left - 84).max(120), 24, p.text, 17, true, false)
    }

    unsafe fn draw_surface(hdc: HDC, r: &RECT, p: &Palette, radius: i32) -> Silent {
        let sh = RECT { left: r.left, top: r.top + 3, right: r.right, bottom: r.bottom + 4 };
        let _ = crate::gui_aa::round_fill(hdc, &sh, radius, p.shadow, 70);
        round_rect_path(hdc, r, radius, p.bg_card)?;
        round_rect_outline(hdc, r, radius, p.border)?;
        Ok(())
    }

    unsafe fn draw_pill(hdc: HDC, r: &RECT, label: &str, bg: COLORREF, fg: COLORREF) -> Silent {
        round_rect_path(hdc, r, r.bottom - r.top, bg)?;
        draw_text_centered_line(hdc, label, r, fg, 11, true)
    }

    /// Single centered line inside `r` (vertically centered too).
    unsafe fn draw_text_centered_line(hdc: HDC, text: &str, r: &RECT, color: COLORREF, size: i32, bold: bool) -> Silent {
        // Shrink to fit (floor 10) before ever ellipsising, and keep
        // 6px side padding so glyphs never touch the pill/button edge.
        let avail = (r.right - r.left - 12).max(8);
        let size = fit_font_size(hdc, text, size, bold, avail, 10.min(size));
        let mut wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let font = cached_font(size, bold);
        if font.is_invalid() {
            return Err(());
        }
        let old = SelectObject(hdc, font);
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, color);
        let mut rc = RECT { left: r.left + 6, right: r.right - 6, ..*r };
        DrawTextW(hdc, &mut wide, &mut rc, DT_SINGLELINE | DT_VCENTER | DT_CENTER | DT_END_ELLIPSIS | DT_NOPREFIX);
        SelectObject(hdc, old);
        Ok(())
    }

    unsafe fn text_px_width(hdc: HDC, text: &str, size: i32, bold: bool) -> i32 {
        measure_text(hdc, text, size, bold).0
    }

    /// Translucent dark pill with a colored status dot, for use on artwork.
    unsafe fn draw_glass_pill(hdc: HDC, r: &RECT, label: &str, dot: COLORREF) -> Silent {
        if !crate::gui_aa::round_fill(hdc, r, r.bottom - r.top, COLORREF(0x00140F0B), 200) {
            round_rect_path(hdc, r, r.bottom - r.top, COLORREF(0x00140F0B))?;
        }
        let cy = (r.top + r.bottom) / 2;
        if !crate::gui_aa::ellipse_fill(hdc, r.left + 13, cy - 4, r.left + 21, cy + 4, dot, 255) {
            round_rect_path(hdc, &RECT { left: r.left + 13, top: cy - 4, right: r.left + 21, bottom: cy + 4 }, 8, dot)?;
        }
        let text_r = RECT { left: r.left + 28, top: r.top, right: r.right - 12, bottom: r.bottom };
        let mut wide: Vec<u16> = label.encode_utf16().chain(std::iter::once(0)).collect();
        let font = cached_font(12, true);
        if font.is_invalid() {
            return Err(());
        }
        let old = SelectObject(hdc, font);
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, COLORREF(0x00FFFFFF));
        let mut rc = text_r;
        DrawTextW(hdc, &mut wide, &mut rc, DT_SINGLELINE | DT_VCENTER | DT_LEFT | DT_END_ELLIPSIS | DT_NOPREFIX);
        SelectObject(hdc, old);
        Ok(())
    }

    unsafe fn draw_action_button(
        hdc: HDC,
        r: &RECT,
        label: &str,
        hover: bool,
        primary: bool,
        p: &Palette,
    ) -> Silent {
        let radius = 14;
        if primary {
            round_rect_path(hdc, r, radius, if hover { p.accent } else { p.accent_dark })?;
        } else {
            let _ = crate::gui_aa::round_fill(hdc, r, radius, if hover { p.accent_soft } else { p.bg_card }, 255);
            round_rect_outline(hdc, r, radius, if hover { p.accent } else { p.border })?;
        }
        draw_text_centered_line(
            hdc,
            label,
            r,
            if primary { COLORREF(0x00FFFFFF) } else if hover { p.accent_dark } else { p.text },
            13,
            true,
        )
    }

    /// The hero call to action: a large accent button with a play glyph.
    unsafe fn draw_play_button(hdc: HDC, r: &RECT, label: &str, hover: bool, p: &Palette) -> Silent {
        let radius = 16;
        let sh = RECT { left: r.left + 4, top: r.top + 5, right: r.right - 4, bottom: r.bottom + 4 };
        let _ = crate::gui_aa::round_fill(hdc, &sh, radius, COLORREF(0x000E0A07), 45);
        round_rect_path(hdc, r, radius, if hover { COLORREF(0x00FFFFFF) } else { COLORREF(0x00FCF8F4) })?;
        // Dark edge so the near-white button stays visible on bright
        // artwork (it read as missing/invisible on light art).
        let _ = crate::gui_aa::round_outline(hdc, r, radius, COLORREF(0x00140E08), 70);
        // Measured fit: long labels ("Install Flux Rec", "Playing
        // Now") shrink instead of running past the button edge; the
        // group is clamped inside the button either way.
        let size = fit_font_size(hdc, label, 16, true, (r.right - r.left - 24 - 20).max(40), 12);
        let text_w = text_px_width(hdc, label, size, true);
        let total = 14 + 10 + text_w;
        let start = ((r.left + r.right) / 2 - total / 2).clamp(r.left + 10, (r.right - total - 10).max(r.left + 10));
        let cy = (r.top + r.bottom) / 2;
        let icon_ok = if label.to_lowercase().contains("install") {
            let stem = RECT { left: start + 5, top: cy - 8, right: start + 9, bottom: cy + 2 };
            let mut ok = crate::gui_aa::round_fill(hdc, &stem, 2, p.accent_dark, 255);
            ok = ok && crate::gui_aa::polygon_fill(hdc, &[(start as f32 + 1.0, cy as f32 + 1.0), (start as f32 + 13.0, cy as f32 + 1.0), (start as f32 + 7.0, cy as f32 + 9.0)], p.accent_dark, 255);
            ok
        } else {
            crate::gui_aa::polygon_fill(hdc, &[(start as f32 + 3.0, cy as f32 - 7.0), (start as f32 + 13.0, cy as f32), (start as f32 + 3.0, cy as f32 + 7.0)], p.accent_dark, 255)
        };
        if !icon_ok {
            draw_text(hdc, if label.to_lowercase().contains("install") { "\u{2193}" } else { "\u{25b6}" }, start, cy - 10, 20, 20, p.accent_dark, 12, false, true)?;
        }
        let text_r = RECT { left: start + 24, top: r.top, right: r.right - 10, bottom: r.bottom };
        let mut wide: Vec<u16> = label.encode_utf16().chain(std::iter::once(0)).collect();
        let font = cached_font(size, true);
        if font.is_invalid() { return Err(()); }
        let old = SelectObject(hdc, font);
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, COLORREF(0x0028160A));
        let mut rc = text_r;
        DrawTextW(hdc, &mut wide, &mut rc, DT_SINGLELINE | DT_VCENTER | DT_LEFT | DT_END_ELLIPSIS | DT_NOPREFIX);
        SelectObject(hdc, old);
        Ok(())
    }

    /// Secondary button that sits on top of artwork (translucent glass).
    unsafe fn draw_glass_button(hdc: HDC, r: &RECT, label: &str, hover: bool) -> Silent {
        let _ = crate::gui_aa::round_fill(hdc, r, 16, COLORREF(0x000E0A07), if hover { 120 } else { 70 });
        let _ = crate::gui_aa::round_outline(hdc, r, 16, COLORREF(0x00FFFFFF), if hover { 150 } else { 90 });
        draw_text_centered_line(hdc, label, r, COLORREF(0x00FFFFFF), 14, true)
    }

    /// Readability scrim over artwork: transparent at the top, dark at the bottom.
    /// Bottom scrim inside a rounded frame of corner `diameter`: fills
    /// the rounded path so its bottom corners never paint square over
    /// the backdrop (GDI+ may ignore the GDI clip region).
    unsafe fn draw_art_scrim(hdc: HDC, r: &RECT, strength: u8, diameter: i32) -> Silent {
        if crate::gui_aa::gradient_v_rounded(hdc, r, diameter, COLORREF(0x000E0A07), 0, COLORREF(0x000E0A07), strength) {
            return Ok(());
        }
        fill_gradient(hdc, r, COLORREF(0x00382B20), COLORREF(0x00180F09))
    }

    unsafe fn draw_status_pulse(hdc: HDC, x: i32, y: i32, tick: u32, color: COLORREF) -> Silent {
        let phase = ((tick / 2) % 24) as i32; // /2: 16ms tick, same pulse period
        let radius = 5 + phase / 6;
        let fade = (120 - phase * 5).clamp(0, 120) as u8;
        if crate::gui_aa::ellipse_fill(hdc, x - radius, y - radius, x + radius, y + radius, color, fade / 2)
            && crate::gui_aa::ellipse_fill(hdc, x - 4, y - 4, x + 4, y + 4, color, 255)
        {
            return Ok(());
        }
        let brush = CreateSolidBrush(color);
        if !brush.is_invalid() {
            let old = SelectObject(hdc, brush);
            let _ = Ellipse(hdc, x - 3, y - 3, x + 4, y + 4);
            let _ = SelectObject(hdc, old);
            let _ = DeleteObject(brush);
        }
        Ok(())
    }

    unsafe fn draw_people_icon(hdc: HDC, x: i32, y: i32, color: COLORREF) -> Silent {
        let pen = CreatePen(PS_SOLID, 2, color);
        if pen.is_invalid() {
            return Err(());
        }
        let old_pen = SelectObject(hdc, pen);
        let old_brush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
        let _ = Ellipse(hdc, x + 7, y, x + 19, y + 12);
        let _ = MoveToEx(hdc, x + 2, y + 28, None);
        let _ = LineTo(hdc, x + 4, y + 21);
        let _ = LineTo(hdc, x + 9, y + 16);
        let _ = LineTo(hdc, x + 16, y + 16);
        let _ = LineTo(hdc, x + 21, y + 21);
        let _ = LineTo(hdc, x + 23, y + 28);
        let _ = SelectObject(hdc, old_pen);
        let _ = SelectObject(hdc, old_brush);
        let _ = DeleteObject(pen);
        Ok(())
    }

    /// Decoded bitmap + pixel size for an owner-album index (0..10).
    /// `None` while that image is still decoding — callers paint their
    /// gradient instead of wrapping to a different image, so a slot
    /// never flashes another slot's picture.
    fn gallery_bitmap(st: &State, index: usize) -> Option<(HBITMAP, i32, i32)> {
        let bitmap = *st.owner_bitmaps.get(index)?;
        if bitmap.is_invalid() { return None; }
        let (w, h) = *OWNER_DIMS.get(index)?;
        Some((bitmap, w, h))
    }

    thread_local! {
        /// Pre-scaled thumbnails for small gallery frames, keyed by
        /// (gallery index, bucket w, bucket h). Console tiles/cards
        /// used to HALFTONE-downscale 1600x900 / 1920px sources into
        /// 84-350px frames on EVERY animation frame (7+ such stretches
        /// per frame); HALFTONE averages the whole source, so that
        /// alone could cost hundreds of ms/frame on software GDI.
        /// Now the HALFTONE scale happens once per bucket and frames
        /// blit the thumbnail near 1:1. Bounded; bitmaps live for the
        /// process. Bucket = frame size rounded up to 16px so the
        /// tile expand animation reuses a few buckets, not one per px.
        static GALLERY_THUMBS: RefCell<Vec<((usize, i32, i32), HBITMAP)>> =
            RefCell::new(Vec::new());
    }

    /// Cover a media frame with one owner-album image.
    unsafe fn draw_gallery_image(hdc: HDC, st: &State, index: usize, frame: &RECT, p: &Palette) -> Silent {
        let width = frame.right - frame.left;
        let height = frame.bottom - frame.top;
        if width <= 0 || height <= 0 {
            return fill_gradient(hdc, frame, p.banner_top, p.banner_bot);
        }
        let Some((bitmap, src_w, src_h)) = gallery_bitmap(st, index) else {
            return fill_gradient(hdc, frame, p.banner_top, p.banner_bot);
        };
        let source_ratio = src_w as f32 / src_h as f32;
        let target_ratio = width as f32 / height as f32;
        let (sx, sy, sw, sh) = if target_ratio > source_ratio {
            let crop_h = (src_w as f32 / target_ratio) as i32;
            (0, (src_h - crop_h) / 2, src_w, crop_h)
        } else {
            let crop_w = (src_h as f32 * target_ratio) as i32;
            ((src_w - crop_w) / 2, 0, crop_w, src_h)
        };
        // Small frames (console tiles/cards, store tiles) blit a cached
        // pre-scaled thumbnail; see GALLERY_THUMBS. The thumbnail is
        // rendered once with HALFTONE at bucket size (cover crop for
        // the bucket aspect, which matches the frame aspect to <16px),
        // then stretched near 1:1 with COLORONCOLOR per frame. The
        // bucket is in PHYSICAL pixels: paint runs under the DPI world
        // transform, so a logical-size bucket was stretched 1.25-1.5x
        // by GDI on scaled displays and tiles/cards read as pixelated
        // even though the source art is 1920px. Physical buckets blit
        // ~1:1 at any DPI (a DPI change just makes new buckets; the
        // bounded cache evicts the old ones).
        if width <= 420 && height <= 300 {
            let bw = phys(((width + 15) / 16 * 16).max(16));
            let bh = phys(((height + 15) / 16 * 16).max(16));
            let key = (index, bw, bh);
            let cached = GALLERY_THUMBS.with(|c| {
                c.borrow().iter().find(|e| e.0 == key).map(|e| e.1)
            });
            let thumb = match cached {
                Some(t) => t,
                None => {
                    let bmp = create_opaque_surface(hdc, bw, bh);
                    if bmp.is_invalid() {
                        return fill_gradient(hdc, frame, p.banner_top, p.banner_bot);
                    }
                    let dst = CreateCompatibleDC(hdc);
                    let src = CreateCompatibleDC(hdc);
                    if dst.is_invalid() || src.is_invalid() {
                        if !dst.is_invalid() { let _ = DeleteDC(dst); }
                        if !src.is_invalid() { let _ = DeleteDC(src); }
                        let _ = DeleteObject(bmp);
                        return fill_gradient(hdc, frame, p.banner_top, p.banner_bot);
                    }
                    let old_dst = SelectObject(dst, bmp);
                    let old_src = SelectObject(src, bitmap);
                    let _ = SetStretchBltMode(dst, HALFTONE);
                    let _ = SetBrushOrgEx(dst, 0, 0, None);
                    let _ = StretchBlt(dst, 0, 0, bw, bh, src, sx, sy, sw.max(1), sh.max(1), SRCCOPY);
                    let _ = SelectObject(dst, old_dst);
                    let _ = SelectObject(src, old_src);
                    let _ = DeleteDC(dst);
                    let _ = DeleteDC(src);
                    GALLERY_THUMBS.with(|c| {
                        let mut v = c.borrow_mut();
                        if v.len() >= 96 {
                            let (_, evicted) = v.remove(0);
                            let _ = DeleteObject(evicted);
                        }
                        v.push((key, bmp));
                    });
                    bmp
                }
            };
            let mem = scratch_dc(hdc);
            if mem.is_invalid() {
                return fill_gradient(hdc, frame, p.banner_top, p.banner_bot);
            }
            let old = SelectObject(mem, thumb);
            let old_mode = SetStretchBltMode(hdc, COLORONCOLOR);
            let _ = StretchBlt(hdc, frame.left, frame.top, width, height, mem, 0, 0, bw, bh, SRCCOPY);
            if old_mode != 0 {
                let _ = SetStretchBltMode(hdc, STRETCH_BLT_MODE(old_mode));
            }
            let _ = SelectObject(mem, old);
            return Ok(());
        }
        let mem = scratch_dc(hdc);
        if mem.is_invalid() {
            return fill_gradient(hdc, frame, p.banner_top, p.banner_bot);
        }
        let old = SelectObject(mem, bitmap);
        // HALFTONE is the only StretchBlt mode that averages source pixels
        // on downscale; the default dropped pixels and made artwork look
        // pixelated. Brush origin must be reset for halftone alignment.
        let old_mode = SetStretchBltMode(hdc, HALFTONE);
        let _ = SetBrushOrgEx(hdc, 0, 0, None);
        let _ = StretchBlt(hdc, frame.left, frame.top, width, height, mem, sx, sy, sw.max(1), sh.max(1), SRCCOPY);
        if old_mode != 0 {
            let _ = SetStretchBltMode(hdc, STRETCH_BLT_MODE(old_mode));
        }
        let _ = SelectObject(mem, old);
        Ok(())
    }

    /// Clip painting to a rounded frame (logical coords; the clip
    /// helper converts to device pixels with the current UI scale).
    /// Replaces the old opaque corner mask everywhere: corners now show
    /// the real backdrop instead of a painted near-black/flat-bg sliver.
    unsafe fn clip_rounded(hdc: HDC, r: &RECT, diameter: i32) {
        let _ = crate::gui_aa::clip_round_rect(hdc, r, diameter, ui_scale());
    }

    unsafe fn clip_rounded_f(hdc: HDC, x: f32, y: f32, w: f32, h: f32, diameter: f32) {
        let _ = crate::gui_aa::clip_round_rect_f(hdc, x, y, w, h, diameter, ui_scale());
    }

    unsafe fn unclip(hdc: HDC) {
        crate::gui_aa::clear_clip(hdc);
    }

    unsafe fn draw_welcome_view(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        let left = content_left(st.win_w) + 8;
        let right = st.win_w - 32;
        let content_w = (right - left).max(420);
        let top = TITLE_H + 50;
        let bottom = st.win_h - 30;
        let gap = 28;
        let art_w = ((content_w - gap) * 48 / 100).clamp(320, 600);
        let panel_left = left + art_w + gap;
        let panel = RECT { left: panel_left, top, right, bottom };
        let art = RECT { left, top, right: left + art_w, bottom };

        clip_rounded(hdc, &art, 24);
        draw_gallery_image(hdc, st, art::CLEARCUT, &art, p)?;
        let overlay = RECT { left: art.left, top: art.bottom - 230, right: art.right, bottom: art.bottom };
        draw_art_scrim(hdc, &overlay, 215, 24)?;
        unclip(hdc);
        let feature = RECT { left: art.left + 24, top: art.top + 24, right: art.left + 190, bottom: art.top + 54 };
        draw_pill(hdc, &feature, "WELCOME", p.game_accent, COLORREF(0x00FFFFFF))?;
        if draw_logo_bitmap(hdc, st.logo_bitmap, LOGO_SRC_PX, art.left + 28, art.bottom - 151, 68).is_err() {
            draw_logo(hdc, art.left + 28, art.bottom - 151, 68, COLORREF(0x00FFFFFF))?;
        }
        draw_text(hdc, "FLUX REC", art.left + 108, art.bottom - 151, art_w - 136, 40, COLORREF(0x00FFFFFF), 29, true, false)?;
        draw_text(hdc, "Play together. Explore new rooms.\nBuild something that feels like yours.", art.left + 30, art.bottom - 76, art_w - 60, 58, COLORREF(0x00F4EDE6), 14, true, false)?;
        round_rect_outline(hdc, &art, 20, p.border)?;

        draw_surface(hdc, &panel, p, 18)?;
        let pad = 28;
        let inner_x = panel.left + pad;
        let inner_w = panel.right - panel.left - pad * 2;
        draw_text(hdc, "", inner_x, panel.top + 25, inner_w, 18, p.game_accent, 10, true, false)?;
        draw_text(hdc, "Make it yours", inner_x, panel.top + 53, inner_w, 40, p.text, 29, true, false)?;
        draw_text(hdc, "Use your Flux account or start playing as a guest. You can install and play either way.", inner_x, panel.top + 101, inner_w, 56, p.text_dim, 12, false, false)?;
        draw_text(hdc, "Sign in or create your Flux Rec account right here in the launcher.", inner_x, panel.top + 161, inner_w, 34, p.text_dim, 10, false, false)?;

        draw_action_button(hdc, &rects.welcome_login, "Sign in", st.hover == Hot::WelcomeLogin, false, p)?;
        draw_action_button(hdc, &rects.welcome_signup, "Create account", st.hover == Hot::WelcomeSignup, true, p)?;
        draw_action_button(hdc, &rects.welcome_guest, "Continue as guest", st.hover == Hot::WelcomeGuest, false, p)?;
        draw_action_button(hdc, &rects.welcome_continue, "Continue to game as guest", st.hover == Hot::WelcomeContinue, false, p)?;

        let link_y = rects.welcome_flux_settings.top - 76;
        let link_rule = RECT { left: inner_x, top: link_y, right: panel.right - pad, bottom: link_y + 1 };
        fill_rect(hdc, &link_rule, p.border)?;
        draw_text(hdc, "", inner_x, link_y + 12, inner_w, 18, p.game_accent, 9, true, false)?;
        draw_text(hdc, "Generate a one-time code in the game, then enter it in Flux account settings.", inner_x, link_y + 32, inner_w, 42, p.text_dim, 10, false, false)?;
        draw_action_button(hdc, &rects.welcome_flux_settings, "Open Flux account settings", st.hover == Hot::WelcomeFluxSettings, false, p)?;
        Ok(())
    }

    unsafe fn draw_onboarding_view(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        let left = content_left(st.win_w) + 8;
        let right = st.win_w - 32;
        let content_w = (right - left).max(420);
        let top = TITLE_H + 50;
        let bottom = st.win_h - 30;
        let art_w = ((content_w - 28) * 48 / 100).clamp(320, 600);
        let panel_left = left + art_w + 28;
        let art = RECT { left, top, right: left + art_w, bottom };
        let panel = RECT { left: panel_left, top, right, bottom };

        clip_rounded(hdc, &art, 24);
        draw_gallery_image(hdc, st, art::HOMESTEAD, &art, p)?;
        let overlay = RECT { left: art.left, top: art.bottom - 225, right: art.right, bottom: art.bottom };
        draw_art_scrim(hdc, &overlay, 215, 24)?;
        unclip(hdc);
        let step = RECT { left: art.left + 24, top: art.top + 24, right: art.left + 152, bottom: art.top + 54 };
        draw_pill(hdc, &step, "", p.game_accent, COLORREF(0x00FFFFFF))?;
        if draw_logo_bitmap(hdc, st.logo_bitmap, LOGO_SRC_PX, art.left + 28, art.bottom - 149, 66).is_err() {
            draw_logo(hdc, art.left + 28, art.bottom - 149, 66, COLORREF(0x00FFFFFF))?;
        }
        draw_text(hdc, "", art.left + 108, art.bottom - 145, art_w - 136, 35, COLORREF(0x00FFFFFF), 23, true, false)?;
        draw_text(hdc, "Flux Rec is waiting in your library.", art.left + 108, art.bottom - 106, art_w - 136, 28, COLORREF(0x00E9E1DA), 11, false, false)?;

        draw_surface(hdc, &panel, p, 18)?;
        let inner_x = panel.left + 28;
        let inner_w = panel.right - panel.left - 56;
        draw_text(hdc, "", inner_x, panel.top + 27, inner_w, 18, p.game_accent, 10, true, false)?;
        draw_text(hdc, "Here is how to get started", inner_x, panel.top + 57, inner_w, 42, p.text, 25, true, false)?;
        draw_text(hdc, "A quick tour of the launcher before you jump in.", inner_x, panel.top + 105, inner_w, 28, p.text_dim, 11, false, false)?;

        let compact = st.win_h < 760;
        let row_top = panel.top + if compact { 142 } else { 158 };
        let row_step = if compact { 62 } else { 72 };
        for (index, (title, copy)) in [
            ("Find Flux Rec", "Open Store or Library to view the game."),
            ("Install and play", "Updates are checked before the game starts."),
            ("Connect Flux later", "Linking is optional and starts in the game settings."),
        ].iter().enumerate() {
            let y = row_top + index as i32 * row_step;
            let row = RECT { left: inner_x, top: y, right: panel.right - 28, bottom: y + if compact { 52 } else { 58 } };
            round_rect_path(hdc, &row, 12, p.bg_alt)?;
            let badge = RECT { left: row.left + 12, top: row.top + 12, right: row.left + 38, bottom: row.top + 38 };
            draw_pill(hdc, &badge, &(index + 1).to_string(), p.game_accent, COLORREF(0x00FFFFFF))?;
            draw_text(hdc, title, row.left + 50, row.top + 7, row.right - row.left - 60, 21, p.text, 12, true, false)?;
            draw_text_ellipsis(hdc, copy, row.left + 50, row.top + 30, row.right - row.left - 60, 18, p.text_dim, 9)?;
        }

        let note = if st.guest_mode {
            "Guest play is active. Sign in to Flux Social before linking a game profile with an in-game one-time code."
        } else {
            "The launcher does not verify browser sign-in. Flux Rec profile linking is completed with an in-game one-time code."
        };
        draw_text(hdc, note, inner_x, panel.bottom - 178, inner_w, 48, p.text_dim, 10, false, false)?;
        draw_action_button(hdc, &rects.onboarding_finish, "Go to the store", st.hover == Hot::OnboardingFinish, true, p)?;
        draw_action_button(hdc, &rects.onboarding_back, "Back to account options", st.hover == Hot::OnboardingBack, false, p)?;
        Ok(())
    }

    unsafe fn draw_account_view(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        let left = content_left(st.win_w) + 10;
        let right = st.win_w - 42;
        let middle = left + (right - left) / 2;
        let top = TITLE_H + 68;
        if st.onboarding_pending {
            draw_text(hdc, "‹  Back to welcome", rects.account_back.left + 6, rects.account_back.top + 6, 150, 22, p.text_dim, 11, true, false)?;
        } else {
            draw_text(hdc, "Sign in, create a Flux account or link your game profile.", left, TITLE_H + 26, right - left, 22, p.text_dim, 14, false, false)?;
        }

        let account_card = RECT { left, top, right: middle - 12, bottom: st.win_h - 34 };
        draw_surface(hdc, &account_card, p, 18)?;
        if draw_logo_bitmap(hdc, st.team_logo_bitmap, TEAM_SRC_PX, account_card.left + 24, account_card.top + 24, 62).is_err() {
            draw_text(hdc, "RT", account_card.left + 24, account_card.top + 34, 62, 38, p.accent, 25, true, true)?;
        }
        draw_text(hdc, "", account_card.left + 104, account_card.top + 25, account_card.right - account_card.left - 128, 18, p.game_accent, 10, true, false)?;
        let (heading, blurb, login_label, second_label) = match st.account_user.as_deref() {
            Some(name) => (
                format!("Signed in as {name}"),
                "Your launcher is signed in to your Flux Rec account. The launcher keeps only your username, never your password.".to_string(),
                "Switch account",
                "Sign out",
            ),
            None => (
                "Choose how to play".to_string(),
                "Sign in or create your Flux Rec account here. Your password is sent only to Flux Rec and is never saved by the launcher.".to_string(),
                "Sign in",
                "Create account",
            ),
        };
        draw_text(hdc, &heading, account_card.left + 104, account_card.top + 50, account_card.right - account_card.left - 128, 36, p.text, 24, true, false)?;
        draw_text(hdc, &blurb, account_card.left + 28, account_card.top + 108, account_card.right - account_card.left - 56, 58, p.text_dim, 11, false, false)?;
        draw_action_button(hdc, &rects.account_login, login_label, st.hover == Hot::AccountLogin, false, p)?;
        draw_action_button(hdc, &rects.account_signup, second_label, st.hover == Hot::AccountSignup, true, p)?;
        let account_note = RECT { left: account_card.left + 28, top: rects.account_login.bottom + 22, right: account_card.right - 28, bottom: account_card.bottom - 28 };
        draw_text(
            hdc,
            "Sign in to Flux Social before linking a game profile with an in-game one-time code.",
            account_note.left,
            account_note.top,
            account_note.right - account_note.left,
            account_note.bottom - account_note.top,
            p.text_dim,
            11,
            false,
            false,
        )?;

        let link_card = RECT { left: middle + 12, top, right, bottom: st.win_h - 34 };
        draw_surface(hdc, &link_card, p, 18)?;
        draw_text(hdc, "", link_card.left + 26, link_card.top + 25, link_card.right - link_card.left - 52, 18, p.game_accent, 10, true, false)?;
        draw_text(hdc, "Connect Flux Rec to Flux Social", link_card.left + 26, link_card.top + 51, link_card.right - link_card.left - 52, 34, p.text, 21, true, false)?;
        draw_text(hdc, "Linking uses a one-time code generated inside Flux Rec. The launcher cannot create this code.", link_card.left + 26, link_card.top + 98, link_card.right - link_card.left - 52, 52, p.text_dim, 11, false, false)?;

        for (index, (title, copy)) in [
            ("1", "Open Flux Rec and go to Settings."),
            ("2", "Generate a one-time account-link code."),
            ("3", "Enter the code in Flux account settings."),
        ].iter().enumerate() {
            let y = link_card.top + 176 + index as i32 * 68;
            let row = RECT { left: link_card.left + 24, top: y, right: link_card.right - 24, bottom: y + 54 };
            round_rect_path(hdc, &row, 10, p.bg_alt)?;
            let badge = RECT { left: row.left + 12, top: row.top + 12, right: row.left + 38, bottom: row.top + 38 };
            draw_pill(hdc, &badge, title, p.game_accent, COLORREF(0x00FFFFFF))?;
            draw_text_ellipsis(hdc, copy, row.left + 50, row.top + 8, row.right - row.left - 62, 38, p.text, 10)?;
        }
        draw_action_button(hdc, &rects.account_flux_settings, "Open Flux account settings", st.hover == Hot::AccountFluxSettings, true, p)?;
        Ok(())
    }

    unsafe fn draw_store_view(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        let hero = &rects.card;
        let content_x = hero.left;
        let content_w = hero.right - hero.left;

        // One big piece of artwork. No chips, no cards on top of it.
        clip_rounded(hdc, hero, 28);
        draw_gallery_image(hdc, st, art::HOMESTEAD, hero, p)?;
        let scrim_w = ((content_w * 58) / 100).max(440);
        let left_scrim = RECT { left: hero.left, top: hero.top, right: hero.left + scrim_w, bottom: hero.bottom };
        let _ = crate::gui_aa::gradient_h_rounded(hdc, &left_scrim, 28, COLORREF(0x000E0A07), 205, COLORREF(0x000E0A07), 0);
        let bottom_scrim = RECT { left: hero.left, top: hero.bottom - 260, right: hero.right, bottom: hero.bottom };
        draw_art_scrim(hdc, &bottom_scrim, 185, 28)?;
        unclip(hdc);
        round_rect_outline(hdc, hero, 28, p.border)?;

        let x = hero.left + 48;
        let play = &rects.play;
        // Eyebrow + huge title + one line. That is all.
        draw_text(hdc, "WINTER  ·  FREE TO PLAY", x, play.top - 196, 520, 18, COLORREF(0x00F9C063), 11, true, false)?;
        draw_text(hdc, "Flux Rec", x - 2, play.top - 172, 640, 76, COLORREF(0x00FFFFFF), 64, true, false)?;
        draw_text(hdc, "Meet friends. Explore rooms. Build your own.", x, play.top - 92, 640, 26, COLORREF(0x00F4EDE6), 17, false, false)?;

        // One quiet status line (real state + real player count only).
        let status = if st.checking {
            "Checking for updates".to_string()
        } else if st.install_required {
            format!("Free download  ·  {}", crate::progress::format_bytes(crate::CLIENT_ZIP_SIZE))
        } else if st.update_available {
            match st.update_size_bytes {
                Some(bytes) => format!("Update {} ready  ·  {}", display_update_version(&st.update_version), crate::progress::format_bytes(bytes)),
                None => format!("Update {} ready", display_update_version(&st.update_version)),
            }
        } else if !st.check_error.is_empty() {
            "Update check will retry".to_string()
        } else {
            match st.players {
                Some(count) => format!("Ready to play  ·  {count} online"),
                None => "Ready to play".to_string(),
            }
        };
        draw_text(hdc, &status, x, play.top - 56, 640, 22, COLORREF(0x00D9D2CC), 13, true, false)?;

        let play_label = if st.playing { "\u{25cf} Playing Now" } else if st.checking && !st.ready { "Checking\u{2026}" } else if st.install_required { "Install Flux Rec" } else if st.update_available { "Update & Play" } else { "Play" };
        draw_play_button(hdc, play, play_label, st.hover == Hot::Play, p)?;
        draw_glass_button(hdc, &rects.details, "Details", st.hover == Hot::Details)?;

        // Version, bottom-right, whisper-quiet.
        let ver = format!("v{}  ·  auto-updates on", st.version.trim_start_matches('v'));
        let ver_w = text_px_width(hdc, &ver, 11, false);
        draw_text(hdc, &ver, hero.right - 40 - ver_w, hero.bottom - 34, ver_w + 24, 18, COLORREF(0x00CFC4B8), 11, false, false)?;

        // Below: three clean images, captions underneath on the canvas.
        let gap = 20;
        let tile_w = (content_w - gap * 2) / 3;
        let tile_top = hero.bottom + 28;
        let tile_h = (st.win_h - tile_top - 62).clamp(90, 190);
        // Each caption sits under art of the thing it names: the
        // Drive-In is the social hangout, the Dorm Room is your own
        // space to build, Paintball is the game.
        let scenes = [
            (art::DRIVE_IN, "Meet up", "Find a room and say hello"),
            (art::DORM_ROOM, "Make", "Build a space of your own"),
            (art::PAINTBALL, "Play", "Jump into a game together"),
        ];
        for (i, (shot, title, sub)) in scenes.iter().enumerate() {
            let tx = content_x + i as i32 * (tile_w + gap);
            let tile = RECT { left: tx, top: tile_top, right: tx + tile_w, bottom: tile_top + tile_h };
            clip_rounded(hdc, &tile, 20);
            draw_gallery_image(hdc, st, *shot, &tile, p)?;
            unclip(hdc);
            round_rect_outline(hdc, &tile, 20, p.border)?;
            draw_text(hdc, title, tx + 2, tile.bottom + 12, tile_w - 4, 22, p.text, 15, true, false)?;
            draw_text_ellipsis(hdc, sub, tx + 2, tile.bottom + 34, tile_w - 4, 18, p.text_dim, 12)?;
        }
        Ok(())
    }

    unsafe fn draw_dashboard_view(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        let content_x = content_left(st.win_w);
        let content_right = st.win_w - 28;
        let status_x = content_right - 272;
        let card = &rects.card;

        draw_text(
            hdc,
            "STORE",
            content_x,
            TITLE_H + 12,
            400,
            18,
            p.accent,
            11,
            true,
            false,
        )?;
        let headline = if st.install_required {
            "Install Flux Rec"
        } else if st.update_available {
            "Update available"
        } else {
            "Flux Rec is ready"
        };
        draw_text(
            hdc,
            headline,
            content_x,
            TITLE_H + 31,
            460,
            32,
            p.text,
            24,
            true,
            false,
        )?;
        draw_text(
            hdc,
            "Browse Ripo Team games. Flux Rec is available.",
            content_x + 464,
            TITLE_H + 34,
            420,
            20,
            p.text_dim,
            12,
            false,
            false,
        )?;

        // Featured game: a wide media surface instead of the old single-card layout.
        round_rect_path(hdc, card, 22, p.bg_card)?;
        round_rect_outline(hdc, card, 22, p.border)?;
        let banner = RECT {
            left: card.left + 2,
            top: card.top + 2,
            right: card.right - 2,
            bottom: card.top + 242,
        };
        let banner_w = banner.right - banner.left;
        clip_rounded(hdc, &banner, 20);
        draw_gallery_image(hdc, st, art::CYBER_JUNK_CITY, &banner, p)?;
        // Solid brand bars keep the title readable over varied art.
        fill_rect(
            hdc,
            &RECT {
                left: banner.left,
                top: banner.top,
                right: banner.right,
                bottom: banner.top + 112,
            },
            COLORREF(0x0017100B),
        )?;
        fill_rect(
            hdc,
            &RECT {
                left: banner.left,
                top: banner.bottom - 42,
                right: banner.right,
                bottom: banner.bottom,
            },
            COLORREF(0x00A43C12),
        )?;
        unclip(hdc);
        draw_logo(hdc, banner.left + 22, banner.top + 22, 70, p.accent)?;
        draw_text(
            hdc,
            "FLUX REC",
            banner.left + 108,
            banner.top + 34,
            340,
            36,
            COLORREF(0x00FFFFFF),
            28,
            true,
            false,
        )?;
        draw_text(
            hdc,
            "",
            banner.left + 110,
            banner.top + 72,
            340,
            20,
            COLORREF(0x00FFFFFF),
            12,
            true,
            false,
        )?;
        draw_text(
            hdc,
            "Flux Rec",
            banner.left + 20,
            banner.bottom - 33,
            banner_w - 40,
            22,
            COLORREF(0x00FFFFFF),
            12,
            true,
            false,
        )?;

        draw_text(
            hdc,
            "Flux Rec",
            card.left + 24,
            banner.bottom + 18,
            360,
            28,
            p.text,
            20,
            true,
            false,
        )?;
        draw_text(
            hdc,
            "Explore player-created rooms, play with friends and build your own worlds.",
            card.left + 24,
            banner.bottom + 52,
            banner_w - 48,
            42,
            p.text_dim,
            13,
            false,
            false,
        )?;
        draw_text(
            hdc,
            &format!("Ripo Team Launcher  v{}", st.version),
            card.left + 24,
            banner.bottom + 112,
            banner_w - 48,
            22,
            p.text_dim,
            12,
            false,
            false,
        )?;

        // Live presence panel with an actual drawn person glyph.
        let player_card = RECT {
            left: status_x,
            top: card.top,
            right: content_right,
            bottom: card.top + 150,
        };
        round_rect_path(hdc, &player_card, 18, p.bg_card)?;
        round_rect_outline(hdc, &player_card, 18, p.border)?;
        draw_status_pulse(
            hdc,
            player_card.left + 20,
            player_card.top + 24,
            st.anim_t,
            COLORREF(0x0038A169),
        )?;
        draw_text(
            hdc,
            "ONLINE",
            player_card.left + 34,
            player_card.top + 15,
            150,
            18,
            p.text_dim,
            10,
            true,
            false,
        )?;
        draw_people_icon(hdc, player_card.left + 18, player_card.top + 54, p.accent)?;
        let players_text = match (st.players, st.player_count_pending) {
            (Some(count), _) => format!("{count} online"),
            (None, true) => "Checking…".to_string(),
            (None, false) => "Unavailable".to_string(),
        };
        draw_text(
            hdc,
            &players_text,
            player_card.left + 54,
            player_card.top + 57,
            190,
            28,
            p.text,
            20,
            true,
            false,
        )?;
        draw_text(
            hdc,
            "Live session count",
            player_card.left + 54,
            player_card.top + 88,
            184,
            20,
            p.text_dim,
            11,
            false,
            false,
        )?;
        // Update/install health card.
        let update_card = RECT {
            left: status_x,
            top: card.top + 166,
            right: content_right,
            bottom: card.top + 296,
        };
        round_rect_path(hdc, &update_card, 18, p.bg_card)?;
        round_rect_outline(hdc, &update_card, 18, p.border)?;
        draw_text(
            hdc,
            "UPDATES",
            update_card.left + 18,
            update_card.top + 16,
            220,
            18,
            p.text_dim,
            10,
            true,
            false,
        )?;
        let update_label = if st.checking {
            "Checking for updates"
        } else if st.install_required {
            "Install required"
        } else if st.update_available {
            "New update available"
        } else if !st.check_error.is_empty() {
            "Check could not complete"
        } else {
            "Ready to play"
        };
        let update_color = if !st.check_error.is_empty() {
            COLORREF(0x005050D8)
        } else if st.update_available || st.install_required {
            p.accent
        } else {
            p.text
        };
        draw_text(
            hdc,
            update_label,
            update_card.left + 18,
            update_card.top + 42,
            update_card.right - update_card.left - 36,
            25,
            update_color,
            16,
            true,
            false,
        )?;
        let update_sub = if st.checking {
            "Checking for the latest game update…".to_string()
        } else if st.update_available {
            format!(
                "Version {} installs when you press Play.",
                display_update_version(&st.update_version)
            )
        } else if !st.check_error.is_empty() {
            "Update check failed. You can still try launching; retry here.".to_string()
        } else {
            "Updates are checked before every launch.".to_string()
        };
        draw_text(
            hdc,
            &update_sub,
            update_card.left + 18,
            update_card.top + 74,
            update_card.right - update_card.left - 36,
            34,
            p.text_dim,
            11,
            false,
            false,
        )?;

        // Primary action.
        let play_hover = st.hover == Hot::Play;
        round_rect_path(
            hdc,
            &rects.play,
            15,
            if play_hover { p.accent_dark } else { p.accent },
        )?;
        let play_label = if st.install_required {
            "INSTALL FLUX REC"
        } else if st.update_available {
            "UPDATE & PLAY"
        } else {
            "PLAY FLUX REC"
        };
        draw_text(
            hdc,
            play_label,
            rects.play.left + 6,
            rects.play.top + 13,
            rects.play.right - rects.play.left - 12,
            28,
            COLORREF(0x00FFFFFF),
            15,
            true,
            true,
        )?;

        // Frequently used controls are separate, visible tiles rather than hidden in a context menu.
        let actions = [
            (
                &rects.check_updates,
                "Check for updates",
                "Check the latest setup release",
                Hot::CheckForUpdates,
            ),
            (
                &rects.open_folder,
                "Open install folder",
                "Browse local game files",
                Hot::OpenInstallFolder,
            ),
            (
                &rects.details,
                "Game details",
                "Gallery and overview",
                Hot::Details,
            ),
            (
                &rects.uninstall,
                if st.install_required {
                    "Not installed"
                } else if st.uninstall_armed {
                    "Click again to uninstall"
                } else {
                    "Uninstall"
                },
                if st.install_required {
                    "Install first to enable"
                } else if st.uninstall_armed {
                    "This deletes local game files"
                } else {
                    "Remove local game files"
                },
                Hot::Uninstall,
            ),
        ];
        for (r, title, subtitle, hot) in actions {
            let hover = st.hover == hot;
            round_rect_path(hdc, r, 14, if hover { p.bg_hover } else { p.bg_card })?;
            round_rect_outline(hdc, r, 14, p.border)?;
            draw_text(
                hdc,
                title,
                r.left + 8,
                r.top + 10,
                r.right - r.left - 16,
                21,
                if hover { p.accent } else { p.text },
                12,
                true,
                true,
            )?;
            draw_text(
                hdc,
                subtitle,
                r.left + 8,
                r.top + 33,
                r.right - r.left - 16,
                18,
                p.text_dim,
                9,
                false,
                true,
            )?;
        }
        Ok(())
    }

    unsafe fn draw_library_installed(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        let card = &rects.library_card;

        // The single game leads the page as one large artwork card,
        // rotating through the owner album.
        clip_rounded(hdc, card, 26);
        draw_gallery_image(hdc, st, st.carousel_idx % OWNER.len(), card, p)?;
        let scrim_w = (((card.right - card.left) * 62) / 100).max(440);
        let left_scrim = RECT { left: card.left, top: card.top, right: card.left + scrim_w, bottom: card.bottom };
        let _ = crate::gui_aa::gradient_h_rounded(hdc, &left_scrim, 26, COLORREF(0x000E0A07), 220, COLORREF(0x000E0A07), 0);
        let lower_scrim = RECT { left: card.left, top: card.bottom - 240, right: card.right, bottom: card.bottom };
        draw_art_scrim(hdc, &lower_scrim, 210, 26)?;
        unclip(hdc);
        round_rect_outline(hdc, card, 26, p.border)?;

        let x = card.left + 36;
        let tag = if st.install_required { "READY TO INSTALL" } else { "IN YOUR LIBRARY" };
        draw_text(hdc, tag, x, card.top + 36, 320, 18, COLORREF(0x00F9C063), 11, true, false)?;

        let play = &rects.library_play;
        let identity_y = play.top - 176;
        if draw_logo_bitmap(hdc, st.logo_bitmap, LOGO_SRC_PX, x, identity_y, 58).is_err() {
            draw_logo(hdc, x, identity_y, 58, COLORREF(0x00FFFFFF))?;
        }
        draw_text(hdc, "FLUX REC", x + 74, identity_y + 4, scrim_w - 110, 52, COLORREF(0x00FFFFFF), 42, true, false)?;
        draw_text(hdc, "Explore rooms. Play together. Create something yours.", x, identity_y + 70, scrim_w - 72, 24, COLORREF(0x00EFE8E2), 16, false, false)?;

        let (state, dot) = if st.checking {
            ("Checking for updates", p.text_dim)
        } else if st.install_required {
            ("Ready to install", p.accent)
        } else if st.update_available {
            ("Update available", p.accent)
        } else if !st.check_error.is_empty() {
            ("Update check will retry", p.text_dim)
        } else {
            ("Ready to play", p.success)
        };
        let meta_y = identity_y + 108;
        let players = match (st.players, st.player_count_pending) {
            (Some(count), _) => format!("{count} online"),
            (None, true) => "Checking online".to_string(),
            (None, false) => "Online count unavailable".to_string(),
        };
        draw_text(hdc, &format!("{state}  \u{00b7}  {players}"), x, meta_y, 640, 22, COLORREF(0x00D9D2CC), 13, true, false)?;

        let play_label = if st.playing { "\u{25cf} Playing Now" } else if st.install_required { "Install" } else if st.update_available { "Update & Play" } else { "Play" };
        draw_play_button(hdc, play, play_label, st.hover == Hot::Play, p)?;
        if st.dev_visible() && !st.install_required {
            // v1.1.80: second library entry, same installed files, dev overlay.
            let dev = &rects.library_dev_play;
            draw_pill(hdc, &RECT { left: dev.left, top: dev.top - 36, right: dev.left + 150, bottom: dev.top - 8 }, "FLUX REC DEV", p.game_accent, COLORREF(0x00FFFFFF))?;
            draw_play_button(hdc, dev, "Play Flux Rec Dev", st.hover == Hot::DevPlay, p)?;
        }
        if !st.install_required {
            draw_glass_button(hdc, &rects.uninstall, if st.uninstall_armed { "Click again?" } else { "Uninstall" }, st.hover == Hot::Uninstall)?;
        }

        // Three quiet facts under the card.
        let version = if st.update_available {
            format!("Version {} ready to apply", display_update_version(&st.update_version))
        } else if st.checking {
            "Checking now".to_string()
        } else if !st.check_error.is_empty() {
            "Retries before launch".to_string()
        } else {
            "Checked before every launch".to_string()
        };
        let foot_top = card.bottom + 18;
        let gap = 16;
        let seg_w = ((card.right - card.left) - gap * 2) / 3;
        for (i, (label, value)) in [
            ("INSTALL", if st.install_required { "Not installed yet".to_string() } else { "Installed on this PC".to_string() }),
            ("UPDATES", version),
            ("ONLINE", players.clone()),
        ].iter().enumerate() {
            let left = card.left + i as i32 * (seg_w + gap);
            let seg = RECT { left, top: foot_top, right: left + seg_w, bottom: foot_top + 72 };
            draw_surface(hdc, &seg, p, 18)?;
            draw_text(hdc, label, seg.left + 20, seg.top + 14, seg_w - 40, 16, p.game_accent, 11, true, false)?;
            draw_text_ellipsis(hdc, value, seg.left + 20, seg.top + 34, seg_w - 40, 24, p.text, 15)?;
        }
        Ok(())
    }

    unsafe fn draw_library_view(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        let cx = content_left(st.win_w);
        draw_text(
            hdc,
            "My Games",
            cx + 40,
            TITLE_H + 16,
            300,
            30,
            p.text,
            22,
            true,
            false,
        )?;

        // Game card.
        let card = &rects.card;
        // Card shadow (simple offset rect).
        let shadow = RECT {
            left: card.left + 4,
            top: card.top + 6,
            right: card.right + 4,
            bottom: card.bottom + 6,
        };
        round_rect_path(
            hdc,
            &shadow,
            20,
            if st.theme == Theme::Light {
                COLORREF(0x00D8D0C8)
            } else {
                COLORREF(0x00000000)
            },
        )?;
        round_rect_path(hdc, card, 20, p.bg_card)?;

        let banner = RECT {
            left: card.left + 2,
            top: card.top + 2,
            right: card.right - 2,
            bottom: card.top + 190,
        };
        clip_rounded(hdc, &banner, 20);
        draw_gallery_image(hdc, st, art::DRIVE_IN, &banner, p)?;
        unclip(hdc);
        // Note: text drawn below uses shadow for readability on the art.
        // Big logo on banner; fall back to a drawn mark if decoding failed.
        if draw_logo_bitmap(hdc, st.logo_bitmap, LOGO_SRC_PX, banner.left + 36, banner.top + 44, 96).is_err() {
            draw_logo(
                hdc,
                banner.left + 36,
                banner.top + 44,
                96,
                COLORREF(0x00FFFFFF),
            )?;
        }
        draw_text(
            hdc,
            "FLUX REC",
            banner.left + 158,
            banner.top + 58,
            400,
            50,
            COLORREF(0x00140D08),
            40,
            true,
            false,
        )?;
        draw_text(
            hdc,
            "FLUX REC",
            banner.left + 156,
            banner.top + 56,
            400,
            50,
            COLORREF(0x00FFFFFF),
            40,
            true,
            false,
        )?;
        draw_text(
            hdc,
            "Flux Rec",
            banner.left + 158,
            banner.top + 110,
            400,
            24,
            COLORREF(0x00140D08),
            15,
            false,
            false,
        )?;
        draw_text(
            hdc,
            "Flux Rec",
            banner.left + 158,
            banner.top + 108,
            400,
            24,
            COLORREF(0x00FFFFFF),
            15,
            false,
            false,
        )?;

        // Description.
        let desc = "Hang out with friends, play games, and create your own rooms in the private Rec Room revival by Ripo Team. No Steam required.";
        draw_text(
            hdc,
            desc,
            card.left + 36,
            card.top + 214,
            card.right - card.left - 320,
            60,
            p.text_dim,
            14,
            false,
            false,
        )?;

        // Stats row.
        let stats_y = card.top + 290;
        let players_txt = match st.players {
            Some(c) => format!("{} players online", c),
            None => "Player count unavailable".to_string(),
        };
        draw_text(
            hdc,
            &players_txt,
            card.left + 36,
            stats_y,
            200,
            24,
            p.text,
            14,
            true,
            false,
        )?;
        draw_text(
            hdc,
            &format!("v{}  •  © Ripo Team", st.version),
            card.left + 36,
            stats_y + 26,
            300,
            22,
            p.text_dim,
            12,
            false,
            false,
        )?;

        // Status chip: distinguish install, update, offline and ready states.
        let status = if st.checking {
            "Checking for updates…".to_string()
        } else if !st.check_error.is_empty() {
            st.check_error.clone()
        } else if st.install_required {
            "Ready to install".to_string()
        } else if st.update_available {
            let version = display_update_version(&st.update_version);
            format!("Update v{version} available")
        } else if st.ready {
            "Ready to play — updates are checked when you press Play".to_string()
        } else {
            "Preparing your library…".to_string()
        };
        let status_rect = RECT {
            left: card.left + 36,
            top: card.top + 348,
            right: card.right - 36,
            bottom: card.top + 376,
        };
        let highlighted = st.update_available || st.install_required;
        let status_error = !st.check_error.is_empty();
        let status_fill = if highlighted {
            p.accent
        } else if status_error && st.theme == Theme::Light {
            COLORREF(0x00E8E2FF)
        } else {
            p.bg_hover
        };
        let status_text = if highlighted {
            COLORREF(0x00FFFFFF)
        } else if status_error && st.theme == Theme::Light {
            COLORREF(0x002B39C0)
        } else if status_error {
            COLORREF(0x005E7BFF)
        } else {
            p.text_dim
        };
        round_rect_path(hdc, &status_rect, 10, status_fill)?;
        draw_text(
            hdc,
            &status,
            status_rect.left + 12,
            status_rect.top + 2,
            status_rect.right - status_rect.left - 24,
            24,
            status_text,
            13,
            highlighted,
            false,
        )?;

        // PLAY button.
        let play = &rects.play;
        let play_hover = st.hover == Hot::Play;
        let play_label = if st.install_required {
            "INSTALL"
        } else if st.update_available {
            "UPDATE & PLAY"
        } else {
            "PLAY"
        };
        let btn_color = if play_hover { p.accent_dark } else { p.accent };
        // Button pulse animation when ready.
        round_rect_path(hdc, play, 16, btn_color)?;
        draw_text(
            hdc,
            play_label,
            play.left,
            play.top + 12,
            play.right - play.left,
            28,
            COLORREF(0x00FFFFFF),
            16,
            true,
            true,
        )?;

        // Uninstall is only available after game files exist.
        if !st.install_required {
            let un = &rects.uninstall;
            if st.hover == Hot::Uninstall {
                round_rect_path(hdc, un, 10, p.bg_hover)?;
            }
            draw_text(
                hdc,
                if st.uninstall_armed { "Click again" } else { "Uninstall" },
                un.left,
                un.top + 6,
                un.right - un.left,
                22,
                p.text_dim,
                13,
                false,
                true,
            )?;
        }

        // v1.0.6: Details button (explicit, not just card click).
        let det = &rects.details;
        if st.hover == Hot::Details {
            round_rect_path(hdc, det, 10, p.bg_hover)?;
        } else {
            round_rect_path(hdc, det, 10, p.bg_card)?;
            round_rect_outline(hdc, det, 10, p.border)?;
        }
        draw_text(
            hdc,
            "Details",
            det.left,
            det.top + 14,
            det.right - det.left,
            22,
            p.accent,
            13,
            true,
            true,
        )?;

        Ok(())
    }

    /// Game page: media on the left, clear install/play status on the right.
    unsafe fn draw_detail_view(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        draw_action_button(hdc, &rects.back, "‹  Store", st.hover == Hot::Back, false, p)?;
        let car = &rects.carousel;
        let info = &rects.detail_info;
        let split_layout = info.left > car.left;
        let media_shadow = RECT {
            left: car.left + 2,
            top: car.top + 4,
            right: car.right + 2,
            bottom: car.bottom + 4,
        };
        round_rect_path(hdc, &media_shadow, 14, p.shadow)?;
        let idx = st.carousel_idx % OWNER.len();
        clip_rounded(hdc, car, 14);
        draw_gallery_image(hdc, st, idx, car, p)?;
        let media_footer = RECT { left: car.left, top: car.bottom - 48, right: car.right, bottom: car.bottom };
        draw_art_scrim(hdc, &media_footer, 215, 14)?;
        unclip(hdc);
        let screen_title = RECT { left: car.left + 18, top: car.bottom - 37, right: car.left + 280, bottom: car.bottom - 10 };
        draw_pill(hdc, &screen_title, "Flux Rec", p.game_accent, COLORREF(0x00FFFFFF))?;
        draw_text_ellipsis(hdc, OWNER_NAMES.get(idx).copied().unwrap_or("Flux Rec"), car.left + 304, car.bottom - 38, car.right - car.left - 330, 22, COLORREF(0x00FFFFFF), 11)?;
        round_rect_outline(hdc, car, 14, p.border)?;

        // No prev/next, thumbnails or GALLERY row: the hero art
        // above is the surface, not a fake album.

        let players = match (st.players, st.player_count_pending) {
            (Some(count), _) => format!("{count} players online"),
            (None, true) => "Checking online players".to_string(),
            (None, false) => "Online count unavailable".to_string(),
        };
        let state = if st.checking {
            "Checking for updates"
        } else if st.install_required {
            "Ready to install"
        } else if st.update_available {
            "Update available"
        } else if !st.check_error.is_empty() {
            "Update check will retry"
        } else {
            "Ready to play"
        };
        let status_tint = if st.update_available || st.install_required {
            p.game_accent
        } else if st.check_error.is_empty() {
            p.success
        } else {
            p.text_dim
        };
        let action = if st.install_required {
            "Install Flux Rec"
        } else if st.update_available {
            "Update & play"
        } else {
            "Play now"
        };

        draw_surface(hdc, info, p, 16)?;
        if split_layout {
            let left = info.left + 22;
            let right = info.right - 22;
            let width = right - left;
            draw_text(hdc, "", left, info.top + 18, width, 17, p.game_accent, 9, true, false)?;
            if draw_logo_bitmap(hdc, st.logo_bitmap, LOGO_SRC_PX, left, info.top + 48, 58).is_err() {
                draw_logo(hdc, left, info.top + 48, 58, p.accent)?;
            }
            draw_text(hdc, "Flux Rec", left + 72, info.top + 48, width - 72, 35, p.text, 25, true, false)?;
            draw_text_ellipsis(hdc, "Explore rooms, meet people and create together.", left + 73, info.top + 84, width - 75, 30, p.text_dim, 10)?;

            let status = RECT { left, top: info.top + 128, right, bottom: info.top + 158 };
            draw_pill(hdc, &status, state.to_uppercase().as_str(), if st.update_available || st.install_required { p.game_accent_soft } else { p.bg_alt }, status_tint)?;
            draw_people_icon(hdc, left + 1, info.top + 178, p.accent)?;
            draw_text_ellipsis(hdc, &players, left + 31, info.top + 177, width - 31, 22, p.text, 10)?;

            let rule_y = info.top + 218;
            fill_rect(hdc, &RECT { left, top: rule_y, right, bottom: rule_y + 1 }, p.border)?;
            draw_text(hdc, "CLIENT", left, rule_y + 18, width, 16, p.text_dim, 8, true, false)?;
            draw_text(hdc, CLIENT_BUILD, left, rule_y + 39, width, 24, p.text, 16, true, false)?;
            draw_text_ellipsis(hdc, "Verified with the current Flux Rec patch.", left, rule_y + 66, width, 18, p.text_dim, 9)?;

            let update_note = if st.update_available {
                format!("Launcher update {} is ready.", display_update_version(&st.update_version))
            } else if st.check_error.is_empty() {
                "Game files are checked before launch.".to_string()
            } else {
                "The update check will retry before launch.".to_string()
            };
            draw_text(hdc, "UPDATE STATUS", left, rule_y + 104, width, 16, p.text_dim, 8, true, false)?;
            draw_text_ellipsis(hdc, &update_note, left, rule_y + 124, width, 30, p.text, 9)?;

            draw_text_ellipsis(hdc, &st.install_dir, left, info.bottom - 111, width, 25, p.text_dim, 8)?;
            draw_text(hdc, "INSTALL LOCATION", left, info.bottom - 132, width, 15, p.text_dim, 8, true, false)?;
        } else {
            // Compact responsive card: artwork stays full-width, with the title,
            // live status and primary action aligned in one clean row beneath it.
            let logo_x = info.left + 16;
            let logo_y = info.top + 16;
            if draw_logo_bitmap(hdc, st.logo_bitmap, LOGO_SRC_PX, logo_x, logo_y, 42).is_err() {
                draw_logo(hdc, logo_x, logo_y, 42, p.accent)?;
            }
            let title_x = logo_x + 54;
            draw_text(hdc, "Flux Rec", title_x, logo_y - 1, (rects.detail_play.left - title_x - 10).max(1), 25, p.text, 18, true, false)?;
            let status_text = format!("{state}  ·  Build {CLIENT_BUILD}");
            draw_text_ellipsis(hdc, &status_text, title_x + 1, logo_y + 24, (rects.detail_play.left - title_x - 10).max(1), 18, status_tint, 8)?;
        }

        draw_action_button(hdc, &rects.detail_play, action, st.hover == Hot::DetailPlay, true, p)?;
        Ok(())
    }

    unsafe fn draw_settings_console(
        hdc: HDC,
        st: &mut State,
        rects: &Rects,
        p: &Palette,
    ) -> Silent {
        let left = content_left(st.win_w);
        let right = st.win_w - 36;
        let middle = left + (right - left) * 49 / 100;
        draw_text_ellipsis(
            hdc,
            "Personalize the launcher, manage the install and keep Flux Rec up to date.",
            left,
            TITLE_H + 30,
            right - left,
            22,
            p.text_dim,
            14,
        )?;

        let theme_card = RECT {
            left,
            top: TITLE_H + 82,
            right: middle - 10,
            bottom: TITLE_H + 258,
        };
        draw_surface(hdc, &theme_card, p, 18)?;
        draw_card_header(hdc, &theme_card, "Look & feel", "Store", p)?;
        draw_text(
            hdc,
            "Pick the palette that fits your setup. Changes apply instantly.",
            left + 22,
            theme_card.top + 48,
            theme_card.right - left - 44,
            34,
            p.text_dim,
            11,
            false,
            false,
        )?;
        for (r, label, active, hot) in [
            (
                &rects.theme_light,
                "Light theme",
                st.theme == Theme::Light,
                Hot::ThemeLight,
            ),
            (
                &rects.theme_dark,
                "Dark theme",
                st.theme == Theme::Dark,
                Hot::ThemeDark,
            ),
        ] {
            let hover = st.hover == hot;
            let _ = crate::gui_aa::round_fill(hdc, r, 12, if active { p.accent_soft } else if hover { p.bg_hover } else { p.bg_alt }, 255);
            round_rect_outline(hdc, r, 12, if active || hover { p.accent } else { p.border })?;
            let dot_cy = (r.top + r.bottom) / 2;
            let dot = RECT { left: r.left + 14, top: dot_cy - 7, right: r.left + 28, bottom: dot_cy + 7 };
            round_rect_path(hdc, &dot, 7, if active { p.accent } else { p.border })?;
            if active {
                let inner = RECT { left: dot.left + 4, top: dot.top + 4, right: dot.right - 4, bottom: dot.bottom - 4 };
                round_rect_path(hdc, &inner, 4, COLORREF(0x00FFFFFF))?;
            }
            draw_text(hdc, label, r.left + 38, r.top + (r.bottom - r.top - 20) / 2, r.right - r.left - 92, 20, if active { p.accent_dark } else { p.text }, 13, true, false)?;
            for (i, c) in [p.accent, p.game_accent, p.text].iter().enumerate() {
                let sw = RECT { left: r.right - 66 + i as i32 * 16, top: dot_cy - 6, right: r.right - 56 + i as i32 * 16, bottom: dot_cy + 6 };
                round_rect_path(hdc, &sw, 5, *c)?;
            }
        }
        let preview = RECT {
            left: theme_card.left + 22,
            top: theme_card.top + 132,
            right: theme_card.right - 22,
            bottom: theme_card.bottom - 14,
        };
        round_rect_path(hdc, &preview, 10, p.bg_alt)?;
        draw_text(
            hdc,
            if st.theme == Theme::Light { "LIGHT MODE  ·  DEFAULT" } else { "DARK MODE" },
            preview.left + 12,
            preview.top + 6,
            (preview.right - preview.left - 132).max(100),
            preview.bottom - preview.top - 12,
            p.text_dim,
            9,
            true,
            false,
        )?;
        let swatch_right = preview.right - 12;
        for (offset, color) in [(0, p.text), (34, p.game_accent), (68, p.accent_soft)] {
            let swatch = RECT {
                left: swatch_right - 24 - offset,
                top: preview.top + 8,
                right: swatch_right - offset,
                bottom: preview.bottom - 8,
            };
            round_rect_path(hdc, &swatch, 5, color)?;
        }

        let install_card = RECT {
            left: middle + 10,
            top: TITLE_H + 82,
            right,
            bottom: TITLE_H + 258,
        };
        draw_surface(hdc, &install_card, p, 18)?;
        draw_card_header(hdc, &install_card, "Install location", "Downloads", p)?;
        draw_text_ellipsis(
            hdc,
            &st.install_dir,
            install_card.left + 22,
            install_card.top + 52,
            install_card.right - install_card.left - 44,
            24,
            p.text_dim,
            11,
        )?;
        draw_text_ellipsis(
            hdc,
            "New installs, updates and launches use this location.",
            install_card.left + 22,
            install_card.top + 80,
            install_card.right - install_card.left - 44,
            18,
            p.text_dim,
            10,
        )?;
        draw_action_button(
            hdc,
            &rects.change_folder,
            if st.install_dir_change_pending { "Changing…" } else { "Change folder" },
            st.hover == Hot::ChangeInstallFolder,
            !st.install_dir_change_pending && !st.verifying_files,
            p,
        )?;
        draw_action_button(
            hdc,
            &rects.open_folder,
            "Open folder",
            st.hover == Hot::OpenInstallFolder,
            false,
            p,
        )?;
        if !st.install_dir_status.is_empty() {
            let status_color = if st.install_dir_change_pending {
                p.game_accent
            } else if st.install_dir_status_failed {
                COLORREF(0x005050D8)
            } else {
                p.success
            };
            draw_text_ellipsis(
                hdc,
                &st.install_dir_status,
                install_card.left + 22,
                install_card.top + 149,
                install_card.right - install_card.left - 44,
                18,
                status_color,
                9,
            )?;
        }

        let tools_top = TITLE_H + 278;
        let tools_bottom = st.win_h - 54;
        let tools_card = RECT {
            left,
            top: tools_top,
            right,
            bottom: tools_bottom,
        };
        draw_surface(hdc, &tools_card, p, 18)?;
        draw_card_header(hdc, &tools_card, "Maintenance & updates", "Settings", p)?;
        for (r, label, hot, primary) in [
            (
                &rects.check_updates,
                "Check for updates",
                Hot::CheckForUpdates,
                false,
            ),
            (
                &rects.verify_files,
                if st.verifying_files { "Verifying…" } else { "Verify game files" },
                Hot::VerifyFiles,
                true,
            ),
        ] {
            let hover = st.hover == hot;
            draw_action_button(hdc, r, label, hover, primary && !st.verifying_files, p)?;
        }

        for (r, label, active, hot) in [
            (&rects.launch_pc, "Launch in PC mode", st.launch_mode == LaunchMode::Pc, Hot::LaunchPc),
            (&rects.launch_console, "Launch in Console mode", st.launch_mode == LaunchMode::Console, Hot::LaunchConsole),
            (&rects.sfx_toggle, if st.sfx_on { "UI sounds: On" } else { "UI sounds: Off" }, st.sfx_on, Hot::SfxToggle),
            (&rects.music_toggle, if st.ps_music_on { "Console music: On" } else { "Console music: Off" }, st.ps_music_on, Hot::MusicToggle),
        ] {
            let hover = st.hover == hot;
            let _ = crate::gui_aa::round_fill(hdc, r, 12, if active { p.accent_soft } else if hover { p.bg_hover } else { p.bg_alt }, 255);
            round_rect_outline(hdc, r, 12, if active || hover { p.accent } else { p.border })?;
            let dot_cy = (r.top + r.bottom) / 2;
            let dot = RECT { left: r.left + 14, top: dot_cy - 7, right: r.left + 28, bottom: dot_cy + 7 };
            round_rect_path(hdc, &dot, 7, if active { p.accent } else { p.border })?;
            if active {
                let inner = RECT { left: dot.left + 4, top: dot.top + 4, right: dot.right - 4, bottom: dot.bottom - 4 };
                round_rect_path(hdc, &inner, 4, COLORREF(0x00FFFFFF))?;
            }
            draw_text(hdc, label, r.left + 38, r.top + (r.bottom - r.top - 20) / 2, r.right - r.left - 50, 20, if active { p.accent_dark } else { p.text }, 13, true, false)?;
        }
        let status = RECT {
            left: left + 20,
            top: tools_card.top + 224,
            right: right - 20,
            bottom: tools_card.bottom - 14,
        };
        round_rect_path(hdc, &status, 12, p.bg_alt)?;
        let status_label = if st.verifying_files {
            "Verifying launcher-managed core files"
        } else if !st.verification_message.is_empty() {
            "Verification result"
        } else {
            "Core file verification"
        };
        let status_color = if st.verifying_files {
            p.game_accent
        } else if !st.verification_message.is_empty() && st.verification_repaired {
            p.success
        } else {
            p.text
        };
        draw_text_ellipsis(hdc, status_label, status.left + 14, status.top + 7, status.right - status.left - 28, 19, status_color, 11)?;
        if st.verifying_files {
            let progress = RECT { left: status.left + 14, top: status.top + 31, right: status.right - 14, bottom: status.top + 41 };
            round_rect_path(hdc, &progress, 8, p.track)?;
            let fill_w = ((progress.right - progress.left) * st.percent as i32 / 100).clamp(0, progress.right - progress.left);
            if fill_w > 0 {
                let fill = RECT { left: progress.left, top: progress.top, right: progress.left + fill_w, bottom: progress.bottom };
                clip_rounded(hdc, &progress, 8);
                fill_gradient(hdc, &fill, p.game_accent, p.accent)?;
                unclip(hdc);
            }
            let detail = if !st.detail.is_empty() { st.detail.as_str() } else if !st.stage.is_empty() { st.stage.as_str() } else { "Checking required files…" };
            draw_text(hdc, detail, status.left + 14, status.top + 45, status.right - status.left - 28, status.bottom - status.top - 52, p.text_dim, 10, false, false)?;
        } else if !st.verification_message.is_empty() {
            let tint = if st.verification_repaired { p.success } else { p.text_dim };
            draw_text(hdc, &st.verification_message, status.left + 14, status.top + 29, status.right - status.left - 28, status.bottom - status.top - 36, tint, 11, false, false)?;
        } else {
            draw_text(hdc, "Checks and repairs launcher-managed files the installer can restore, including its patch, injector, launch components and branding. Game asset bundles are not fully verified because this build has no complete asset hash manifest.", status.left + 14, status.top + 29, status.right - status.left - 28, status.bottom - status.top - 36, p.text_dim, 10, false, false)?;
        }

        draw_text(
            hdc,
            &format!("Ripo Team Launcher v{}", st.version),
            left + 2,
            st.win_h - 38,
            right - left,
            20,
            p.text_dim,
            11,
            false,
            false,
        )?;
        Ok(())
    }

    unsafe fn draw_downloads_view(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        let card = &rects.downloads_card;
        draw_text(hdc, "Install activity · one place for Flux Rec setup and updates", card.left, TITLE_H + 38, card.right - card.left, 22, p.text_dim, 14, false, false)?;

        round_rect_path(hdc, card, 16, p.bg_card)?;
        round_rect_outline(hdc, card, 16, p.border)?;
        let art = RECT { left: card.left + 1, top: card.top + 1, right: card.left + 368, bottom: card.top + 208 };
        clip_rounded(hdc, &art, 16);
        draw_gallery_image(hdc, st, art::CYBER_JUNK_CITY, &art, p)?;
        let art_scrim = RECT { left: art.left, top: art.bottom - 58, right: art.right, bottom: art.bottom };
        fill_rect(hdc, &art_scrim, COLORREF(0x00221914))?;
        unclip(hdc);
        if draw_logo_bitmap(hdc, st.logo_bitmap, LOGO_SRC_PX, art.left + 14, art.bottom - 49, 38).is_err() {
            draw_logo(hdc, art.left + 14, art.bottom - 49, 38, p.accent)?;
        }
        draw_text(hdc, "Flux Rec", art.left + 62, art.bottom - 46, art.right - art.left - 74, 27, COLORREF(0x00FFFFFF), 18, true, false)?;

        let info_x = art.right + 32;
        let info_w = card.right - info_x - 28;
        let active_transfer = st.percent > 0 && st.percent < 100;
        let state = if active_transfer {
            "Installing or updating"
        } else if st.checking {
            "Checking for updates"
        } else if st.install_required {
            "Ready to install"
        } else if st.update_available {
            "Update available"
        } else if !st.check_error.is_empty() {
            "Update check will retry"
        } else {
            "No active downloads"
        };
        draw_text(hdc, if active_transfer { "ACTIVE" } else { "QUEUE" }, info_x, card.top + 28, info_w, 17, p.accent, 10, true, false)?;
        draw_text(hdc, state, info_x, card.top + 54, info_w, 34, p.text, 22, true, false)?;
        if active_transfer {
            let stage = if st.stage.is_empty() { "Working on game files…" } else { st.stage.as_str() };
            draw_text_ellipsis(hdc, stage, info_x, card.top + 98, info_w, 24, p.text_dim, 11)?;
            let bar = RECT { left: info_x, top: card.top + 136, right: info_x + info_w, bottom: card.top + 151 };
            round_rect_path(hdc, &bar, 12, p.track)?;
            let fill = RECT { left: bar.left, top: bar.top, right: bar.left + ((bar.right - bar.left) * st.percent as i32 / 100).max(12), bottom: bar.bottom };
            clip_rounded(hdc, &bar, 12);
            fill_gradient(hdc, &fill, p.accent, p.accent_dark)?;
            unclip(hdc);
            draw_text(hdc, &format!("{}%", st.percent), info_x, card.top + 160, 90, 20, p.text_dim, 10, false, false)?;
            if !st.detail.is_empty() {
                draw_text_ellipsis(hdc, &st.detail, info_x, card.top + 190, info_w, 34, p.text_dim, 10)?;
            }
        } else {
            let message = if st.install_required {
                format!(
                    "No transfer is active. The full game archive is {}; live speed and remaining time appear during download.",
                    crate::progress::format_bytes(crate::CLIENT_ZIP_SIZE)
                )
            } else if st.update_available {
                "An update is ready. The verified launcher package size appears below; live speed and remaining time appear during download.".to_string()
            } else if st.checking {
                "The launcher is checking the latest game version.".to_string()
            } else if !st.check_error.is_empty() {
                "The check will retry automatically before the next launch.".to_string()
            } else {
                "There are no active downloads. Flux Rec is ready in your library.".to_string()
            };
            draw_text(hdc, &message, info_x, card.top + 101, info_w, 52, p.text_dim, 12, false, false)?;
            if st.update_available {
                let size_line = st.update_size_bytes
                    .map(|bytes| format!("Launcher update · {}", crate::progress::format_bytes(bytes)))
                    .unwrap_or_else(|| "Launcher update · size unavailable until download".to_string());
                draw_text_ellipsis(hdc, &size_line, info_x, card.top + 153, info_w, 24, p.text, 11)?;
            }
            if !st.update_available && !st.install_required {
                draw_text(hdc, "Updates are checked automatically before launch.", info_x, card.top + 164, info_w, 22, p.text_dim, 10, false, false)?;
            }
        }

        let status_top = card.top + 250;
        let status_left = card.left + 28;
        let status_right = card.right - 28;
        let status_gap = 12;
        let status_w = (status_right - status_left - status_gap * 2) / 3;
        let status_bottom = (rects.downloads_play.top - 18).max(status_top + 92);
        let tile_h = (status_bottom - status_top - 30).max(78);
        let compact = tile_h < 170;
        let tile_top = status_top + if compact { 8 } else { 26 };
        let tile_bottom = (tile_top + tile_h).min(status_bottom);
        draw_text(hdc, "INSTALLATION OVERVIEW", status_left, status_top, 300, 18, p.game_accent, 9, true, false)?;
        let tiles = [
            RECT { left: status_left, top: tile_top, right: status_left + status_w, bottom: tile_bottom },
            RECT { left: status_left + status_w + status_gap, top: tile_top, right: status_left + (status_w + status_gap) * 2, bottom: tile_bottom },
            RECT { left: status_left + (status_w + status_gap) * 2, top: tile_top, right: status_right, bottom: tile_bottom },
        ];
        for tile in &tiles {
            draw_surface(hdc, tile, p, 14)?;
        }
        let install_title = if st.install_required { "Not installed" } else { "Installed" };
        let install_note = if st.install_required { "Ready to add to your library" } else { "Flux Rec is on this PC" };
        let update_title = if st.update_available {
            "Update available"
        } else if st.checking {
            "Checking now"
        } else if !st.check_error.is_empty() {
            "Check will retry"
        } else {
            "Checked before play"
        };
        let install_meta = if st.install_required { "Choose Install Flux Rec to begin." } else { "Installed game files are ready." };
        let location_meta = "Manage this folder in Settings.";
        let update_meta = if st.update_available {
            format!("Version {} is ready to apply.", display_update_version(&st.update_version))
        } else if st.checking {
            "The launcher is checking the latest version.".to_string()
        } else if !st.check_error.is_empty() {
            "The check will retry automatically at launch.".to_string()
        } else {
            "Updates are checked before every launch.".to_string()
        };
        for (tile, label, value, note, icon) in [
            (&tiles[0], "INSTALL STATUS", install_title, install_note, "Library"),
            (&tiles[1], "UPDATE STATUS", update_title, update_meta.as_str(), "Downloads"),
            (&tiles[2], "GAME FOLDER", "Install location", location_meta, "Store"),
        ] {
            if compact {
                draw_nav_icon(hdc, icon, tile.left + 15, tile.top + 10, p.game_accent)?;
                draw_text(hdc, label, tile.left + 43, tile.top + 11, tile.right - tile.left - 56, 18, p.game_accent, 8, true, false)?;
                draw_text_ellipsis(hdc, value, tile.left + 15, tile.top + 37, tile.right - tile.left - 30, 22, p.text, 13)?;
                let detail = if label == "GAME FOLDER" { st.install_dir.as_str() } else { note };
                draw_text_ellipsis(hdc, detail, tile.left + 15, tile.top + 61, tile.right - tile.left - 30, 15, p.text_dim, 9)?;
            } else {
                draw_nav_icon(hdc, icon, tile.left + 18, tile.top + 20, p.game_accent)?;
                draw_text(hdc, label, tile.left + 48, tile.top + 20, tile.right - tile.left - 66, 18, p.game_accent, 9, true, false)?;
                let value_color = if (label == "UPDATE STATUS" && st.update_available) || (label == "INSTALL STATUS" && st.install_required) { p.game_accent } else { p.text };
                draw_text_ellipsis(hdc, value, tile.left + 18, tile.top + 72, tile.right - tile.left - 36, 28, value_color, 17)?;
                let detail = if label == "GAME FOLDER" { st.install_dir.as_str() } else { note };
                draw_text(hdc, detail, tile.left + 18, tile.top + 108, tile.right - tile.left - 36, 42, p.text_dim, 10, false, false)?;
                let state = if label == "GAME FOLDER" {
                    "MANAGED BY LAUNCHER"
                } else if label == "UPDATE STATUS" {
                    if st.update_available { "UPDATE READY" } else if st.checking { "CHECK IN PROGRESS" } else if !st.check_error.is_empty() { "RETRY BEFORE PLAY" } else { "AUTOMATIC CHECKS" }
                } else if st.install_required {
                    "READY TO INSTALL"
                } else {
                    "READY ON THIS PC"
                };
                let state_tint = if (label == "UPDATE STATUS" && st.update_available) || (label == "INSTALL STATUS" && st.install_required) { p.game_accent } else { p.accent_soft };
                let state_fg = if (label == "UPDATE STATUS" && st.update_available) || (label == "INSTALL STATUS" && st.install_required) { COLORREF(0x00FFFFFF) } else { p.accent_dark };
                let state_badge = RECT { left: tile.left + 18, top: tile.top + 174, right: tile.right - 18, bottom: tile.top + 204 };
                draw_pill(hdc, &state_badge, state, state_tint, state_fg)?;
                let rule_y = tile.bottom - 54;
                fill_rect(hdc, &RECT { left: tile.left + 18, top: rule_y, right: tile.right - 18, bottom: rule_y + 1 }, p.border)?;
                let footer = if label == "GAME FOLDER" { "Change this in Settings" } else if label == "UPDATE STATUS" { "Automatic update checks" } else { install_meta };
                draw_text_ellipsis(hdc, footer, tile.left + 18, rule_y + 14, tile.right - tile.left - 36, 22, p.text_dim, 9)?;
            }
        }

        for (r, label, hot) in [
            (&rects.downloads_check_updates, "Check for updates", Hot::CheckForUpdates),
            (&rects.downloads_open_folder, "Open game folder", Hot::OpenInstallFolder),
        ] {
            round_rect_path(hdc, r, 10, if st.hover == hot { p.bg_hover } else { p.bg_card })?;
            round_rect_outline(hdc, r, 10, p.border)?;
            draw_text(hdc, label, r.left + 8, r.top + 13, r.right - r.left - 16, 22, p.text, 11, true, true)?;
        }
        let play_label = if st.install_required { "Install Flux Rec" } else if st.update_available { "Update & play" } else { "Play Flux Rec" };
        round_rect_path(hdc, &rects.downloads_play, 10, if st.hover == Hot::Play { p.accent_dark } else { p.accent })?;
        draw_text(hdc, play_label, rects.downloads_play.left + 8, rects.downloads_play.top + 12, rects.downloads_play.right - rects.downloads_play.left - 16, 23, COLORREF(0x00FFFFFF), 11, true, true)?;
        Ok(())
    }
    unsafe fn draw_working_view(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        let left = content_left(st.win_w) + 2;
        let right = st.win_w - 42;
        let top = TITLE_H + 4;
        let bottom = st.win_h - 32;
        let width = right - left;
        let title = if st.install_required { "Installing" } else if st.update_available { "Updating" } else { "Launching" };
        draw_text(hdc, title, left, 18, 400, 40, p.text, 30, true, false)?;

        let art_w = (width * 42 / 100).clamp(340, 520);
        let art = RECT { left, top, right: left + art_w, bottom };
        let panel = RECT { left: art.right + 20, top, right, bottom };
        clip_rounded(hdc, &art, 26);
        draw_gallery_image(hdc, st, st.carousel_idx % OWNER.len(), &art, p)?;
        let art_overlay = RECT { left: art.left, top: art.bottom - 220, right: art.right, bottom: art.bottom };
        draw_art_scrim(hdc, &art_overlay, 215, 26)?;
        unclip(hdc);
        round_rect_outline(hdc, &art, 26, p.border)?;
        draw_pill(hdc, &RECT { left: art.left + 28, top: art.top + 28, right: art.left + 140, bottom: art.top + 56 }, "FLUX REC", p.accent, COLORREF(0x00FFFFFF))?;
        if draw_logo_bitmap(hdc, st.logo_bitmap, LOGO_SRC_PX, art.left + 28, art.bottom - 112, 56).is_err() {
            draw_logo(hdc, art.left + 28, art.bottom - 112, 56, COLORREF(0x00FFFFFF))?;
        }
        draw_text(hdc, "FLUX REC", art.left + 98, art.bottom - 110, art_w - 120, 44, COLORREF(0x00FFFFFF), 34, true, false)?;
        draw_text(hdc, "A place to play, build and explore", art.left + 30, art.bottom - 46, art_w - 60, 22, COLORREF(0x00EFE8E2), 14, false, false)?;

        draw_surface(hdc, &panel, p, 26)?;
        let bx = panel.left + 40;
        let bw = panel.right - bx - 40;
        let by = panel.top + (panel.bottom - panel.top) / 2 - 120;
        let activity = if st.install_required { "INSTALLING FLUX REC" } else if st.update_available { "APPLYING GAME UPDATE" } else { "STARTING FLUX REC" };
        let chip_w = text_px_width(hdc, activity, 11, true) + 32;
        draw_pill(hdc, &RECT { left: bx, top: by, right: bx + chip_w, bottom: by + 28 }, activity, p.accent_soft, p.game_accent)?;
        draw_text(hdc, "Getting your game ready", bx, by + 44, bw, 40, p.text, 30, true, false)?;
        let subtitle = if st.stage.contains("Downloading") { "Downloading game files" } else { "The launcher continues on its own when this step finishes." };
        draw_text(hdc, subtitle, bx, by + 88, bw, 22, p.text_dim, 14, false, false)?;

        // Big percentage + stage, then a smooth progress bar.
        let pct = format!("{}%", st.percent);
        draw_text(hdc, &pct, bx, by + 132, 200, 60, p.text, 52, true, false)?;
        let stage = if !st.stage.is_empty() { st.stage.as_str() } else { "Preparing game files…" };
        let pct_w = text_px_width(hdc, &pct, 52, true);
        draw_text_ellipsis(hdc, stage, bx + pct_w + 20, by + 146, bw - pct_w - 20, 22, p.text, 15)?;
        if !st.detail.is_empty() {
            draw_text_ellipsis(hdc, &st.detail, bx + pct_w + 20, by + 170, bw - pct_w - 20, 20, p.text_dim, 12)?;
        }

        let bar = RECT { left: bx, top: by + 206, right: bx + bw, bottom: by + 218 };
        round_rect_path(hdc, &bar, 12, p.track)?;
        let target = st.percent as f32;
        if (st.progress_anim - target).abs() < 0.5 {
            st.progress_anim = target;
        } else if st.progress_anim < target {
            st.progress_anim += (target - st.progress_anim) * 0.18 + 0.4;
        } else {
            st.progress_anim = target;
        }
        let fill_w = (bw as f32 * st.progress_anim / 100.0) as i32;
        if fill_w > 0 {
            let fill = RECT { left: bx, top: bar.top, right: bx + fill_w.max(12).min(bw), bottom: bar.bottom };
            round_rect_path(hdc, &fill, 12, p.accent)?;
            let shine_w = (fill.right - fill.left).min(90);
            if shine_w > 4 {
                let shine = RECT { left: fill.right - shine_w, top: fill.top, right: fill.right, bottom: fill.bottom };
                clip_rounded(hdc, &fill, 12);
                let _ = crate::gui_aa::gradient_h_rounded(hdc, &shine, 12, p.game_accent, 0, COLORREF(0x00FFFFFF), 70);
                unclip(hdc);
            }
        }
        draw_text(hdc, "Please keep the launcher open while it works.", bx, by + 236, bw, 20, p.text_dim, 12, false, false)?;
        let _ = rects;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Splash paint
    // ------------------------------------------------------------------
    /// Fortnite-style launch splash: full-bleed in-game picture, Flux Rec
    /// logo/name, Referee anti-cheat badge, and animated progress.
    unsafe fn splash_paint(hwnd: HWND, st: &mut SplashState) -> Silent {
        let p = pal(st.theme);
        let mut ps = PAINTSTRUCT::default();
        let hdc = BeginPaint(hwnd, &mut ps);
        if hdc.is_invalid() {
            return Err(());
        }
        if st.back_mem.is_invalid() || st.back_bmp.is_invalid() {
            if !st.back_mem.is_invalid() {
                crate::gui_aa::release_surface(st.back_mem);
                let _ = DeleteDC(st.back_mem);
                st.back_mem = HDC(std::ptr::null_mut());
            }
            st.back_mem = CreateCompatibleDC(hdc);
            if st.back_mem.is_invalid() {
                EndPaint(hwnd, &ps);
                return Err(());
            }
            st.back_bmp = create_opaque_surface(hdc, phys(SPLASH_W), phys(SPLASH_H));
            if st.back_bmp.is_invalid() {
                crate::gui_aa::release_surface(st.back_mem);
                DeleteDC(st.back_mem);
                st.back_mem = HDC(std::ptr::null_mut());
                EndPaint(hwnd, &ps);
                return Err(());
            }
            let _ = SelectObject(st.back_mem, st.back_bmp);
        }
        let mem = st.back_mem;
        set_paint_transform(mem, true);
        let white = COLORREF(0x00FFFFFF);

        // In-game artwork fills the whole splash.
        let full = RECT { left: 0, top: 0, right: SPLASH_W, bottom: SPLASH_H };
        fill_gradient(mem, &full, p.banner_top, p.bg)?;
        if !st.art_bitmap.is_invalid() {
            let art_dc = scratch_dc(mem);
            if !art_dc.is_invalid() {
                let old_art = SelectObject(art_dc, st.art_bitmap);
                let old_mode = SetStretchBltMode(mem, HALFTONE);
                let _ = StretchBlt(mem, 0, 0, SPLASH_W, SPLASH_H, art_dc, 0, 0, SPLASH_W * 2, SPLASH_H * 2, SRCCOPY);
                if old_mode != 0 {
                    let _ = SetStretchBltMode(mem, STRETCH_BLT_MODE(old_mode));
                }
                SelectObject(art_dc, old_art);
            }
        }
        // Lower shade for readable identity/progress over the picture.
        let shade = RECT { left: 0, top: SPLASH_H - 170, right: SPLASH_W, bottom: SPLASH_H };
        let _ = crate::gui_aa::gradient_v(mem, &shade, COLORREF(0x000E0A07), 0, COLORREF(0x000E0A07), 235);

        // Flux Rec logo + name, lower-left.
        let base = SPLASH_H - 118;
        if draw_logo_bitmap(mem, st.logo_bitmap, LOGO_SRC_PX, 34, base - 34, 72).is_err() {
            draw_logo(mem, 34, base - 34, 72, p.accent)?;
        }
        draw_text(mem, "Flux Rec", 122, base - 38, 300, 48, white, 38, true, false)?;
        draw_text(mem, "FLUX REC", 124, base + 14, 200, 22, COLORREF(0x00F1E5D8), 13, true, false)?;

        // Referee anti-cheat badge, lower-right.
        let badge = RECT {
            left: SPLASH_W - 248,
            top: base - 30,
            right: SPLASH_W - 30,
            bottom: base + 28,
        };
        round_rect_path(mem, &badge, 16, COLORREF(0x00140B05))?;
        round_rect_outline(mem, &badge, 16, p.accent_soft)?;
        draw_referee_shield(mem, badge.left + 16, badge.top + 10, 34, 38, p.accent);
        draw_text(mem, "", badge.left + 62, badge.top + 6, 140, 28, white, 20, true, false)?;
        draw_text(mem, "", badge.left + 63, badge.top + 34, 140, 18, p.accent, 11, true, false)?;

        // Launch status + animated progress along the bottom edge.
        draw_text(mem, "Launching Flux Rec…", 34, SPLASH_H - 58, 420, 24, white, 15, false, false)?;
        let bar = RECT { left: 34, top: SPLASH_H - 28, right: SPLASH_W - 34, bottom: SPLASH_H - 20 };
        round_rect_path(mem, &bar, 8, p.track)?;
        let bw = bar.right - bar.left;
        let slide = ((st.t * 9) % (bw as u32 + 180)) as i32 - 90;
        let seg_l = (bar.left + slide).max(bar.left);
        let seg_r = (bar.left + slide + 180).min(bar.right);
        if seg_r > seg_l {
            let seg = RECT { left: seg_l, top: bar.top, right: seg_r, bottom: bar.bottom };
            round_rect_path(mem, &seg, 8, p.accent)?;
        }

        set_paint_transform(mem, false);
        crate::gui_aa::flush_surface(mem);
        BitBlt(hdc, 0, 0, phys(SPLASH_W), phys(SPLASH_H), mem, 0, 0, SRCCOPY);
        EndPaint(hwnd, &ps);
        Ok(())
    }

    unsafe fn draw_referee_shield(hdc: HDC, x: i32, y: i32, w: i32, h: i32, color: COLORREF) {
        let points = [
            POINT { x: x + w / 2, y },
            POINT { x: x + w, y: y + h / 5 },
            POINT { x: x + w, y: y + h / 2 },
            POINT { x: x + w / 2, y: y + h },
            POINT { x, y: y + h / 2 },
            POINT { x, y: y + h / 5 },
        ];
        let brush = CreateSolidBrush(color);
        let pen = CreatePen(PS_SOLID, 2, COLORREF(0x00FFFFFF));
        if brush.is_invalid() || pen.is_invalid() {
            if !brush.is_invalid() { DeleteObject(brush); }
            if !pen.is_invalid() { DeleteObject(pen); }
            return;
        }
        let old_brush = SelectObject(hdc, brush);
        let old_pen = SelectObject(hdc, pen);
        let _ = Polygon(hdc, &points);
        let check = CreatePen(PS_SOLID, 3, COLORREF(0x00FFFFFF));
        if !check.is_invalid() {
            let old_check = SelectObject(hdc, check);
            let _ = MoveToEx(hdc, x + w / 4, y + h / 2, None);
            let _ = LineTo(hdc, x + w * 2 / 5, y + h * 2 / 3);
            let _ = LineTo(hdc, x + w * 3 / 4, y + h / 3);
            SelectObject(hdc, old_check);
            DeleteObject(check);
        }
        SelectObject(hdc, old_brush);
        SelectObject(hdc, old_pen);
        DeleteObject(brush);
        DeleteObject(pen);
    }

    // ------------------------------------------------------------------
    // Window procedures
    // ------------------------------------------------------------------
    // ---------- Console mode v2 (PS5 home + game hub, Steam Big Picture) ----------
    // Tiles: (name, subtitle, bg art, face art, kind)
    // kind: 0 explore icon, 1 logo, 2 scene image, 3 library icon,
    // 4 downloads icon, 5 settings icon.
    // Art slots use the named `art::` indices and MUST match the tile
    // name: v1.2.5 swapped the OWNER album for HQ room art but left
    // this table on the old album's bare indices, so Dorm Room showed
    // the Homestead barn behind it, Paintball's face was Laser Tag and
    // Rec Center was Quarry over Clearcut. There is no Rec Center art
    // in the album, so that tile is Homestead (the barn it was already
    // showing) instead of a name its picture cannot match. Scene tiles
    // use the same room for face and background, so the tile you focus
    // is the room that fills the screen behind it.
    const PS_TILES: [(&str, &str, usize, usize, u8); 8] = [
        ("Explore", "News, events and what is new in Flux Rec.", art::DRIVE_IN, art::DRIVE_IN, 0),
        ("Flux Rec", "Meet friends. Explore rooms. Build your own.", art::CYBER_JUNK_CITY, art::CYBER_JUNK_CITY, 1),
        ("Homestead", "The barn, the windmill and room to hang out.", art::HOMESTEAD, art::HOMESTEAD, 2),
        ("Dorm Room", "Your own space. Decorate it your way.", art::DORM_ROOM, art::DORM_ROOM, 2),
        ("Paintball", "Team up and take the field.", art::PAINTBALL, art::PAINTBALL, 2),
        ("Library", "Your installed games and updates.", art::CLEARCUT, art::CLEARCUT, 3),
        ("Downloads", "Installs, updates and files.", art::SPILLWAY, art::SPILLWAY, 4),
        ("Settings", "Theme, install location and tools.", art::LASER_TAG, art::LASER_TAG, 5),
    ];
    const PS_CARDS: [(&str, &str, &str, usize); 4] = [
        ("Continue", "Jump back into the Homestead", "Resume", art::HOMESTEAD),
        ("Daily Quest", "Golden Trophy and today's objectives", "Play quest", art::REC_RALLY),
        ("Winter Event", "Snow UI, winter logo and holiday rooms", "Jump in", art::DORM_ROOM),
        ("What's New", "Faster loading and Discord Rich Presence", "See details", art::CYBER_JUNK_CITY),
    ];
    const PS_MUSIC_WAV: &[u8] = include_bytes!("../assets/flux-menu-loop.wav");

    fn ps_ease(t: f32) -> f32 { let t = t.clamp(0.0, 1.0); 1.0 - (1.0 - t).powi(3) }
    fn ps_lerp(a: f32, b: f32, t: f32) -> f32 { a + (b - a) * t }

    thread_local! {
        /// Measured focused-name widths (25px bold), filled on first
        /// console paint. The old reserve was a fake measure
        /// (`34 + len * 13.5`): whenever Segoe semibold ran wider,
        /// the name slid under the next tile.
        static PS_NAME_W: std::cell::Cell<[f32; 8]> = const { std::cell::Cell::new([0.0; 8]) };
        /// Responsive tile scale from window width, set by both the
        /// paint and hit-test paths so they always agree.
        static PS_TILE_SCALE: std::cell::Cell<f32> = const { std::cell::Cell::new(1.0) };
    }

    fn ps_set_tile_scale(win_w: i32) {
        // 132px focused tile at the 1500 design width, shrinking with
        // the window (floor ~96px at the 1024 minimum) so the row +
        // focused name fit instead of running off / over the hero.
        let scale = ((win_w as f32 - 128.0) / 1372.0).clamp(0.72, 1.0);
        PS_TILE_SCALE.with(|s| s.set(scale));
    }

    fn ps_name_w(i: usize) -> f32 {
        let measured = PS_NAME_W.with(|w| w.get()[i]);
        if measured > 0.0 {
            measured
        } else {
            // Pre-first-paint fallback (hit test only): conservative.
            44.0 + PS_TILES[i].0.len() as f32 * 15.0
        }
    }

    // Tile row geometry. 132/84 (was 150/92): the old row plus the
    // focused name ran ~1125px wide and the tiles read oversized
    // against the hero block below, especially on shorter windows
    // where the hero title starts at win_h - 380.
    const PS_TILE_FOCUSED: f32 = 132.0;
    const PS_TILE_SMALL: f32 = 84.0;
    fn ps_tile_focused() -> f32 { PS_TILE_FOCUSED * PS_TILE_SCALE.with(|s| s.get()) }
    fn ps_tile_small() -> f32 { PS_TILE_SMALL * PS_TILE_SCALE.with(|s| s.get()) }
    const PS_TILE_GAP: f32 = 12.0;
    const PS_TILE_TOP: f32 = 92.0;

    /// Animated tile geometry at true fractional position (x, y, size).
    /// Painting from this — instead of truncating to an integer RECT every
    /// frame — is what stops tile edges/curves stair-stepping while the
    /// row expands and slides.
    fn ps_tile_rect_anim_f(i: usize, focus: usize, anim: &[f32; 8], row_x: f32) -> (f32, f32, f32) {
        let mut x = 64.0 + row_x;
        for j in 0..i {
            x += ps_lerp(ps_tile_small(), ps_tile_focused(), ps_ease(anim[j])) + PS_TILE_GAP;
            if j == focus { x += ps_name_w(j) * ps_ease(anim[j]); }
        }
        let size = ps_lerp(ps_tile_small(), ps_tile_focused(), ps_ease(anim[i]));
        let top = PS_TILE_TOP + (ps_tile_focused() - size) / 2.0;
        (x, top, size)
    }

    fn ps_tile_rect_anim(i: usize, focus: usize, anim: &[f32; 8], row_x: f32) -> RECT {
        let (x, y, size) = ps_tile_rect_anim_f(i, focus, anim, row_x);
        RECT {
            left: x as i32,
            top: y as i32,
            right: (x + size) as i32,
            bottom: (y + size) as i32,
        }
    }

    fn ps_row_target(focus: usize, anim: &[f32; 8], win_w: i32) -> f32 {
        // Keep the focused tile + its name on screen; slide the row left
        // only as far as needed (PS5 keeps focus near the left).
        let r = ps_tile_rect_anim(focus, focus, anim, 0.0);
        let need = (r.right as f32 + ps_name_w(focus)) - (win_w as f32 - 64.0);
        if need > 0.0 { -need } else { 0.0 }
    }

    fn ps_hub_top_f(win_h: i32, hub_t: f32) -> f32 {
        // Open position rises on short windows so cards/strip/details
        // fit above the bottom edge instead of running off it.
        let open = if win_h < 760 { 150.0 } else if win_h < 860 { 200.0 } else { 252.0 };
        ps_lerp((win_h - 118) as f32, open, ps_ease(hub_t))
    }

    /// Hub card geometry (x, y, w, h) at fractional position while the hub
    /// slides; the integer wrapper is only for hit testing.
    fn ps_card_rect_f(i: usize, win_w: i32, win_h: i32, hub_t: f32) -> (f32, f32, f32, f32) {
        let top = ps_hub_top_f(win_h, hub_t) + 56.0;
        let gap = 18.0;
        let w = (win_w as f32 - 128.0 - gap * 3.0) / 4.0;
        let left = 64.0 + i as f32 * (w + gap);
        (left + 24.0, top, w - 48.0, 148.0)
    }

    fn ps_card_rect(i: usize, win_w: i32, win_h: i32, hub_t: f32) -> RECT {
        let (x, y, w, h) = ps_card_rect_f(i, win_w, win_h, hub_t);
        RECT {
            left: x as i32,
            top: y as i32,
            right: (x + w) as i32,
            bottom: (y + h) as i32,
        }
    }

    fn ps_set_focus(st: &mut State, i: usize) {
        let i = i.min(PS_TILES.len() - 1);
        if i == st.ps_focus && st.ps_bg == PS_TILES[i].2 { return; }
        st.ps_focus = i;
        st.ps_title_t = 0.0;
        let bg = PS_TILES[i].2;
        if bg != st.ps_bg {
            st.ps_bg_prev = st.ps_bg;
            st.ps_bg = bg;
            st.ps_fade = 0.0;
        }
    }

    fn ps_music_start() { crate::gui_audio::music_start(PS_MUSIC_WAV); }
    fn ps_music_stop() { crate::gui_audio::music_stop(); }
    /// The one place that decides whether menu music should be audible:
    /// console mode + music enabled + game NOT running. Every toggle,
    /// mode switch and game-exit path goes through here so music can
    /// never restart over a running game (e.g. toggling music on, or
    /// re-entering console mode, while Flux Rec is playing).
    fn ps_music_sync(st: &State) {
        if st.ps_mode && st.ps_music_on && !st.playing {
            ps_music_start();
        } else {
            ps_music_stop();
        }
    }
    fn sfx(st: &State, kind: crate::gui_audio::Sfx) {
        if st.sfx_on { crate::gui_audio::sfx(kind); }
    }

    /// Controller glyph: clean 2px outline family (same stroke as the
    /// monitor glyph). The old filled blob + near-black cut-outs read as
    /// a solid smudge on the dark PC-mode pill.
    unsafe fn draw_controller_glyph(hdc: HDC, cx: i32, cy: i32, color: COLORREF) -> Silent {
        use crate::gui_aa::{ellipse_fill_f, line_f, round_outline_f};
        let (x, y) = (cx as f32, cy as f32);
        // Body: wide rounded outline; grips implied by the corner radius.
        let _ = round_outline_f(hdc, x - 15.0, y - 9.0, 30.0, 18.0, 18.0, 2.0, color, 255);
        // D-pad (left).
        line_f(hdc, x - 11.0, y, x - 5.0, y, 2.0, color, 255);
        line_f(hdc, x - 8.0, y - 3.0, x - 8.0, y + 3.0, 2.0, color, 255);
        // Face buttons: four small dots in a diamond (right).
        for (dx, dy) in [(8.0, -4.0), (12.0, 0.0), (8.0, 4.0), (4.0, 0.0)] {
            let _ = ellipse_fill_f(hdc, x + dx - 1.4, y + dy - 1.4, 2.8, 2.8, color, 255);
        }
        // Centre dot.
        let _ = ellipse_fill_f(hdc, x - 1.2, y - 1.2, 2.4, 2.4, color, 200);
        Ok(())
    }

    /// Monitor glyph, same 2px outline family. No play triangle: it
    /// read as a video/YouTube button, not "PC mode".
    unsafe fn draw_pc_glyph(hdc: HDC, cx: i32, cy: i32, color: COLORREF) -> Silent {
        use crate::gui_aa::{line_f, round_fill_f, round_outline_f};
        let (x, y) = (cx as f32, cy as f32);
        let _ = round_outline_f(hdc, x - 14.0, y - 11.0, 28.0, 19.0, 6.0, 2.0, color, 255);
        line_f(hdc, x, y + 8.0, x, y + 12.0, 2.0, color, 255);
        let _ = round_fill_f(hdc, x - 8.0, y + 12.0, 16.0, 2.4, 2.4, color, 255);
        Ok(())
    }

    fn close_popup_rects(win_w: i32, win_h: i32) -> (RECT, RECT, RECT) {
        let (w, h) = (460, 240);
        let card = RECT { left: (win_w - w) / 2, top: (win_h - h) / 2, right: (win_w + w) / 2, bottom: (win_h + h) / 2 };
        let yes = RECT { left: card.left + 36, top: card.bottom - 76, right: card.left + 216, bottom: card.bottom - 28 };
        let no = RECT { left: card.right - 216, top: card.bottom - 76, right: card.right - 36, bottom: card.bottom - 28 };
        (card, yes, no)
    }

    unsafe fn draw_close_game_popup(hdc: HDC, st: &State, p: &Palette) -> Silent {
        if !st.close_game_popup { return Ok(()); }
        let full = RECT { left: 0, top: 0, right: st.win_w, bottom: st.win_h };
        let _ = crate::gui_aa::round_fill(hdc, &full, 0, COLORREF(0x00080604), 165);
        let (card, yes, no) = close_popup_rects(st.win_w, st.win_h);
        let _ = crate::gui_aa::round_fill(hdc, &card, 28, p.bg_card, 255);
        let _ = crate::gui_aa::round_outline(hdc, &card, 28, p.border, 255);
        draw_text(hdc, "Close Flux Rec?", card.left + 36, card.top + 34, card.right - card.left - 72, 34, p.text, 24, true, false)?;
        let mins = crate::playtime::now_epoch().saturating_sub(st.playing_since_epoch) / 60;
        let sub = if mins == 0 { "Flux Rec is playing now. Close the game? The launcher stays open.".to_string() }
            else { format!("Playing for {mins} min. Close the game? The launcher stays open.") };
        draw_text(hdc, &sub, card.left + 36, card.top + 82, card.right - card.left - 72, 44, p.text_dim, 13, false, false)?;
        for (r, label, primary, hot) in [(&yes, "Yes, close game", true, Hot::CloseGameYes), (&no, "No, keep playing", false, Hot::CloseGameNo)] {
            draw_action_button(hdc, r, label, st.hover == hot, primary, p)?;
        }
        // Focus ring on the controller/keyboard choice; it starts on
        // "No" (safe choice) every time the popup opens.
        let chosen = if st.pad_popup_yes { &yes } else { &no };
        let ring = RECT { left: chosen.left - 3, top: chosen.top - 3, right: chosen.right + 3, bottom: chosen.bottom + 3 };
        let _ = crate::gui_aa::round_outline(hdc, &ring, 20, p.accent, 255);
        draw_text(hdc, "\u{2190} \u{2192}  Choose     A  Select     B / Esc  Keep playing", card.left + 36, card.bottom - 24, card.right - card.left - 72, 16, p.text_dim, 11, false, true)?;
        Ok(())
    }

    unsafe fn draw_ps_toggle(hdc: HDC, st: &State, rects: &Rects, p: &Palette) -> Silent {
        if matches!(st.view, View::Welcome | View::Onboarding) { return Ok(()); }
        let r = &rects.ps_toggle;
        let on = st.ps_mode;
        let hover = st.hover == Hot::PsToggle;
        // The pill always shows where it TAKES you: in PC mode it offers
        // Console (controller), in console mode it offers PC (monitor).
        // Geometry: 152x40 pill, icon 30 + 10 gap + measured label,
        // group centred so both labels keep >=16px side padding.
        // (Was 104 wide with the text box ending exactly at the right
        // edge: "PC mode"/"Console" overflowed the pill.)
        let bg = if on { COLORREF(0x00F09B1D) } else if hover { p.bg_hover } else { p.bg_card };
        let _ = crate::gui_aa::round_fill(hdc, r, 40, bg, if on { 255 } else { 235 });
        let _ = crate::gui_aa::round_outline(hdc, r, 40, if on { COLORREF(0x00FFFFFF) } else { p.border }, if on { 70 } else { 255 });
        let fg = if on { COLORREF(0x00FFFFFF) } else { p.text };
        let label = if on { "PC mode" } else { "Console" };
        let text_w = text_px_width(hdc, label, 13, true);
        let group_w = 30 + 10 + text_w;
        let start_x = (r.left + r.right) / 2 - group_w / 2;
        let cy = (r.top + r.bottom) / 2;
        if on {
            draw_pc_glyph(hdc, start_x + 15, cy, fg)?;
        } else {
            draw_controller_glyph(hdc, start_x + 15, cy, fg)?;
        }
        // Left-align in the space remaining in the pill, not in a box
        // exactly `text_w + 4` wide: any under-measurement (semibold
        // metrics, DPI rounding) ellipsised the label to "Consol.."
        // even though the pill had room. The group stays centred via
        // start_x; the wider box only removes the clip.
        draw_text(hdc, label, start_x + 40, r.top + 12, r.right - 12 - (start_x + 40), 20, fg, 13, true, false)?;
        if on {
            let m = &rects.ps_music;
            let _ = crate::gui_aa::round_fill(hdc, m, 40, COLORREF(0x00140E08), 150);
            let _ = crate::gui_aa::round_outline(hdc, m, 40, COLORREF(0x00FFFFFF), 70);
            draw_text_centered_line(hdc, if st.ps_music_on { "\u{266a}" } else { "\u{2014}" }, m, COLORREF(0x00FFFFFF), 16, true)?;
        }
        Ok(())
    }

    unsafe fn draw_gallery_alpha(hdc: HDC, st: &State, index: usize, frame: &RECT, alpha: u8) {
        if alpha == 0 { return; }
        // No modulo wrap: an undecoded background stays the previous art /
        // dim scrim rather than flashing a different slot's image. The
        // incoming owner photo decodes at 1920 wide, so this AlphaBlend
        // runs near 1:1 against the physical window (its downscale is
        // poor; the opaque path uses HALFTONE StretchBlt instead).
        let Some((bitmap, src_w, src_h)) = gallery_bitmap(st, index) else { return };
        let mem = scratch_dc(hdc);
        if mem.is_invalid() { return; }
        let old = SelectObject(mem, bitmap);
        let width = frame.right - frame.left;
        let height = frame.bottom - frame.top;
        let target_ratio = width as f32 / height.max(1) as f32;
        let source_ratio = src_w as f32 / src_h as f32;
        let (sx, sy, sw, sh) = if target_ratio > source_ratio {
            let crop_h = (src_w as f32 / target_ratio) as i32;
            (0, (src_h - crop_h) / 2, src_w, crop_h)
        } else {
            let crop_w = (src_h as f32 * target_ratio) as i32;
            ((src_w - crop_w) / 2, 0, crop_w, src_h)
        };
        let blend = BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: alpha, AlphaFormat: 0 };
        let _ = AlphaBlend(hdc, frame.left, frame.top, width, height, mem, sx, sy, sw.max(1), sh.max(1), blend);
        let _ = SelectObject(mem, old);
    }

    // Vector icon centred in rect, drawn at ~46% of tile size. White on colour.
    unsafe fn draw_ps_icon(hdc: HDC, kind: u8, r: &RECT, color: COLORREF) {
        use crate::gui_aa::{ellipse_fill_f, ellipse_outline_f, polygon_fill, round_fill_f};
        let cx = (r.left + r.right) as f32 / 2.0;
        let cy = (r.top + r.bottom) as f32 / 2.0;
        let u = (r.right - r.left) as f32 / 100.0; // unit
        // Float box (x, y, w, h) in icon units: truncating each shape to an
        // integer RECT made small icons visibly pixel-stepped.
        let bx = |l: f32, t: f32, rr_: f32, b: f32| {
            (cx + l * u, cy + t * u, (rr_ - l) * u, (b - t) * u)
        };
        match kind {
            0 => { // Explore: compass
                let (x, y, w, h) = bx(-26.0, -26.0, 26.0, 26.0);
                let _ = ellipse_outline_f(hdc, x, y, w, h, 4.0 * u, color, 255);
                let _ = polygon_fill(hdc, &[(cx + 16.0 * u, cy - 16.0 * u), (cx + 4.0 * u, cy + 4.0 * u), (cx - 4.0 * u, cy - 4.0 * u)], color, 255);
                let _ = polygon_fill(hdc, &[(cx - 16.0 * u, cy + 16.0 * u), (cx - 4.0 * u, cy - 4.0 * u), (cx + 4.0 * u, cy + 4.0 * u)], color, 150);
                let (x, y, w, h) = bx(-4.0, -4.0, 4.0, 4.0);
                let _ = ellipse_fill_f(hdc, x, y, w, h, color, 255);
            }
            3 => { // Library: 4 tiles
                for (dx, dy, a) in [(-26.0, -26.0, 150u8), (4.0, -26.0, 255), (-26.0, 4.0, 255), (4.0, 4.0, 150)] {
                    let (x, y, w, h) = bx(dx, dy, dx + 22.0, dy + 22.0);
                    let _ = round_fill_f(hdc, x, y, w, h, 6.0 * u, color, a);
                }
            }
            4 => { // Downloads: arrow into tray
                let (x, y, w, h) = bx(-5.0, -28.0, 5.0, 2.0);
                let _ = round_fill_f(hdc, x, y, w, h, 3.0 * u, color, 255);
                let _ = polygon_fill(hdc, &[(cx - 17.0 * u, cy - 2.0 * u), (cx + 17.0 * u, cy - 2.0 * u), (cx, cy + 18.0 * u)], color, 255);
                let (x, y, w, h) = bx(-24.0, 24.0, 24.0, 30.0);
                let _ = round_fill_f(hdc, x, y, w, h, 3.0 * u, color, 255);
            }
            5 => { // Settings: gear (ring + spokes + hub)
                for k in 0..8 {
                    let a = k as f32 * std::f32::consts::PI / 4.0;
                    let (sx, sy) = (cx + 24.0 * u * a.cos(), cy + 24.0 * u * a.sin());
                    let _ = ellipse_fill_f(hdc, sx - 6.0 * u, sy - 6.0 * u, 12.0 * u, 12.0 * u, color, 255);
                }
                let (x, y, w, h) = bx(-22.0, -22.0, 22.0, 22.0);
                let _ = ellipse_fill_f(hdc, x, y, w, h, color, 255);
                let (x, y, w, h) = bx(-9.0, -9.0, 9.0, 9.0);
                let _ = ellipse_fill_f(hdc, x, y, w, h, COLORREF(0x00261A10), 255);
            }
            6 => { // Search
                let (x, y, w, h) = bx(-20.0, -20.0, 12.0, 12.0);
                let _ = ellipse_outline_f(hdc, x, y, w, h, 5.0 * u, color, 255);
                let _ = polygon_fill(hdc, &[(cx + 8.0 * u, cy + 10.0 * u), (cx + 24.0 * u, cy + 26.0 * u), (cx + 17.0 * u, cy + 29.0 * u), (cx + 2.0 * u, cy + 14.0 * u)], color, 255);
            }
            7 => { // Trophy
                let _ = polygon_fill(hdc, &[(cx - 18.0 * u, cy - 24.0 * u), (cx + 18.0 * u, cy - 24.0 * u), (cx + 13.0 * u, cy + 4.0 * u), (cx - 13.0 * u, cy + 4.0 * u)], color, 255);
                let (x, y, w, h) = bx(-4.0, 4.0, 4.0, 18.0);
                let _ = round_fill_f(hdc, x, y, w, h, 2.0, color, 255);
                let (x, y, w, h) = bx(-15.0, 18.0, 15.0, 25.0);
                let _ = round_fill_f(hdc, x, y, w, h, 3.0 * u, color, 255);
            }
            8 => { // Radio / music note
                let (x, y, w, h) = bx(-20.0, 8.0, -4.0, 22.0);
                let _ = ellipse_fill_f(hdc, x, y, w, h, color, 255);
                let (x, y, w, h) = bx(8.0, 4.0, 24.0, 18.0);
                let _ = ellipse_fill_f(hdc, x, y, w, h, color, 255);
                let (x, y, w, h) = bx(-8.0, -24.0, -4.0, 14.0);
                let _ = round_fill_f(hdc, x, y, w, h, 2.0, color, 255);
                let (x, y, w, h) = bx(20.0, -28.0, 24.0, 10.0);
                let _ = round_fill_f(hdc, x, y, w, h, 2.0, color, 255);
                let _ = polygon_fill(hdc, &[(cx - 8.0 * u, cy - 24.0 * u), (cx + 24.0 * u, cy - 28.0 * u), (cx + 24.0 * u, cy - 18.0 * u), (cx - 8.0 * u, cy - 14.0 * u)], color, 255);
            }
            9 => { // News / sparkle card
                let (x, y, w, h) = bx(-22.0, -26.0, 22.0, 26.0);
                let _ = round_fill_f(hdc, x, y, w, h, 5.0 * u, color, 255);
                let dark = COLORREF(0x00261A10);
                let (x, y, w, h) = bx(-14.0, -16.0, 14.0, -10.0);
                let _ = round_fill_f(hdc, x, y, w, h, 2.0, dark, 200);
                let (x, y, w, h) = bx(-14.0, -4.0, 14.0, 1.0);
                let _ = round_fill_f(hdc, x, y, w, h, 2.0, dark, 140);
                let (x, y, w, h) = bx(-14.0, 7.0, 6.0, 12.0);
                let _ = round_fill_f(hdc, x, y, w, h, 2.0, dark, 140);
            }
            _ => {}
        }
    }

    unsafe fn draw_ps_tile(hdc: HDC, st: &State, i: usize, x: f32, y: f32, size: f32, p: &Palette) -> Silent {
        let (_name, _sub, _bg, face, kind) = PS_TILES[i];
        let diameter = size * 0.4; // corner diameter (radius = size/5)
        // Soft shadow, offset in float so it glides with the tile.
        let _ = crate::gui_aa::round_fill_f(hdc, x + 3.0, y + 5.0, size - 6.0, size - 2.0, diameter, COLORREF(0x00000000), 55);
        // Image blits are integer-addressed; round the frame once and let
        // the feathered mask + outline carry the fractional edge.
        let frame = RECT {
            left: x.round() as i32,
            top: y.round() as i32,
            right: (x + size).round() as i32,
            bottom: (y + size).round() as i32,
        };
        // Corners are clipped, never painted over: the old mask filled
        // them with opaque near-black, which peeked out as black
        // squares against the fullscreen artwork behind the row.
        match kind {
            1 => { // Flux Rec: exact snow logo on deep blue
                let _ = crate::gui_aa::gradient_v_rounded_f(hdc, x, y, size, size, diameter, COLORREF(0x00C46A08), 255, COLORREF(0x005A2E04), 255);
                let inset = size / 8.0;
                let _ = draw_logo_bitmap(hdc, st.logo_bitmap, LOGO_SRC_PX, (x + inset).round() as i32, (y + inset).round() as i32, (size - inset * 2.0).round() as i32);
            }
            2 => { // Scene image tile: the room named on the tile
                clip_rounded_f(hdc, x, y, size, size, diameter);
                draw_gallery_image(hdc, st, face, &frame, p)?;
                unclip(hdc);
            }
            _ => { // Icon tile on coloured glass
                let (top_c, bot_c) = match kind {
                    0 => (COLORREF(0x00B45A7A), COLORREF(0x00662E4A)), // explore violet
                    3 => (COLORREF(0x004A4A4A), COLORREF(0x00222222)), // library graphite
                    4 => (COLORREF(0x007A5A2E), COLORREF(0x004A3418)), // downloads amber-brown
                    _ => (COLORREF(0x005A5A5A), COLORREF(0x00303030)), // settings grey
                };
                let _ = crate::gui_aa::gradient_v_rounded_f(hdc, x, y, size, size, diameter, top_c, 255, bot_c, 255);
                draw_ps_icon(hdc, kind, &frame, COLORREF(0x00FFFFFF));
            }
        }
        // 1.5px AA outline over the clipped edge covers the region's
        // non-anti-aliased stair without any painted corner.
        let _ = crate::gui_aa::round_outline_f(hdc, x, y, size, size, diameter, 1.5, COLORREF(0x00FFFFFF), 64);
        Ok(())
    }

    unsafe fn draw_ps_hub(hdc: HDC, st: &State, p: &Palette) -> Silent {
        let top_f = ps_hub_top_f(st.win_h, st.ps_hub_t);
        let top = top_f.round() as i32;
        let panel_w = (st.win_w - 80) as f32;
        let panel_h = st.win_h as f32 - 28.0 - top_f;
        let _ = crate::gui_aa::round_fill_f(hdc, 40.0, top_f, panel_w, panel_h, 72.0, COLORREF(0x00140E08), 205);
        let _ = crate::gui_aa::round_outline_f(hdc, 40.0, top_f, panel_w, panel_h, 72.0, 1.0, COLORREF(0x00FFFFFF), 40);
        let open = st.ps_hub_t > 0.5;
        draw_text(hdc, "Activity", 88, top + 18, 300, 26, COLORREF(0x00FFFFFF), 18, true, false)?;
        let hint = if open { "↑  Back to home" } else { "↓  Activity and details" };
        let hw = text_px_width(hdc, hint, 13, false);
        draw_text(hdc, hint, st.win_w - 88 - hw, top + 20, hw + 24, 22, COLORREF(0x00CFC4B8), 13, false, false)?;
        // Hub fully closed: only the Activity bar above is on screen.
        // The cards sit below it, yet they were still painted every
        // frame (4 image stretches + 8 corner masks + 4 gradients +
        // icons/text for a ~34px peek strip). Skip them until the hub
        // actually starts opening.
        if st.ps_hub_t <= 0.001 {
            return Ok(());
        }
        // Activity cards (float geometry while the hub slides; the image
        // frame is rounded once, mask/scrim/outline stay fractional).
        for (i, (title, sub, action, shot)) in PS_CARDS.iter().enumerate() {
            let (cx, mut cy, cw, ch) = ps_card_rect_f(i, st.win_w, st.win_h, st.ps_hub_t);
            let focused = open && i == st.ps_card;
            if focused { cy -= 6.0; }
            let card = RECT {
                left: cx.round() as i32,
                top: cy.round() as i32,
                right: (cx + cw).round() as i32,
                bottom: (cy + ch).round() as i32,
            };
            clip_rounded_f(hdc, cx, cy, cw, ch, 44.0);
            draw_gallery_image(hdc, st, *shot, &card, p)?;
            let _ = crate::gui_aa::gradient_v_rounded_f(hdc, cx, cy + ch - 78.0, cw, 78.0, 44.0, COLORREF(0x00080604), 0, COLORREF(0x00080604), 225);
            unclip(hdc);
            draw_ps_icon(hdc, [1, 7, 0, 9][i], &RECT { left: card.left + 10, top: card.top + 8, right: card.left + 46, bottom: card.top + 44 }, COLORREF(0x00FFFFFF));
            draw_text(hdc, title, card.left + 16, card.bottom - 72, card.right - card.left - 32, 24, COLORREF(0x00FFFFFF), 16, true, false)?;
            draw_text(hdc, sub, card.left + 16, card.bottom - 46, card.right - card.left - 32, 20, COLORREF(0x00E6DED4), 12, false, false)?;
            draw_text(hdc, action, card.left + 16, card.bottom - 24, 180, 18, COLORREF(0x00F9C063), 12, true, false)?;
            if focused {
                let _ = crate::gui_aa::round_outline_f(hdc, cx - 3.0, cy - 3.0, cw + 6.0, ch + 6.0, 52.0, 2.0, COLORREF(0x00FFFFFF), 255);
            } else {
                let _ = crate::gui_aa::round_outline_f(hdc, cx, cy, cw, ch, 44.0, 1.0, COLORREF(0x00FFFFFF), 46);
            }
        }
        if st.ps_hub_t < 0.35 { return Ok(()); }
        // The screenshots strip that used to sit here is removed
        // (owner's order, 2026-12-31); details columns take its place
        // directly under the cards, which also removes 4 image
        // stretches + masks from every hub animation frame.
        // Details columns
        let dy = top + 224;
        if dy + 185 > st.win_h - 28 { return Ok(()); }
        let col_w = (st.win_w - 176) / 3;
        draw_text(hdc, "About", 88, dy, col_w, 24, COLORREF(0x00FFFFFF), 16, true, false)?;
        draw_text(hdc, "Flux Rec is a free social game by Ripo Team. Meet friends, explore rooms, play quests and games, listen to radio and build your own rooms.", 88, dy + 30, col_w - 24, 84, COLORREF(0x00E6DED4), 13, false, false)?;
        let fx = 88 + col_w;
        draw_text(hdc, "Features", fx, dy, col_w, 24, COLORREF(0x00FFFFFF), 16, true, false)?;
        let chips = ["Free to play", "Cross-play", "Custom rooms", "Quests", "Radio", "Winter snow", "Discord Rich Presence"];
        let mut cx = fx;
        let mut cy = dy + 32;
        for chip in chips {
            let cw = text_px_width(hdc, chip, 12, true) + 28;
            if cx + cw > fx + col_w - 12 { cx = fx; cy += 40; }
            let pill = RECT { left: cx, top: cy, right: cx + cw, bottom: cy + 32 };
            let _ = crate::gui_aa::round_fill(hdc, &pill, 32, COLORREF(0x00FFFFFF), 34);
            let _ = crate::gui_aa::round_outline(hdc, &pill, 32, COLORREF(0x00FFFFFF), 60);
            draw_text_centered_line(hdc, chip, &pill, COLORREF(0x00FFFFFF), 12, true)?;
            cx += cw + 10;
        }
        let ix = 88 + col_w * 2;
        draw_text(hdc, "Info", ix, dy, col_w, 24, COLORREF(0x00FFFFFF), 16, true, false)?;
        let players = match st.players { Some(c) => format!("{c} online now"), None => "—".to_string() };
        let stats = &st.play_stats;
        let rows = [
            ("Developer", "Ripo Team".to_string()),
            ("Version", format!("v{}", st.version.trim_start_matches('v'))),
            ("Players", players),
            ("Platform", "Windows".to_string()),
            ("Played", crate::playtime::format_playtime(stats.total_seconds)),
            ("Last played", crate::playtime::format_last_played(stats.last_played_epoch, crate::playtime::now_epoch())),
            ("Launched", if stats.launches == 0 { "Never".to_string() } else if stats.launches == 1 { "1 time".to_string() } else { format!("{} times", stats.launches) }),
        ];
        for (k, (label, value)) in rows.iter().enumerate() {
            let y = dy + 30 + k as i32 * 23;
            draw_text(hdc, label, ix, y, 110, 20, COLORREF(0x009A8F84), 12, false, false)?;
            draw_text(hdc, value, ix + 116, y, col_w - 128, 20, COLORREF(0x00FFFFFF), 13, true, false)?;
        }
        Ok(())
    }

    /// Console backdrop: fullscreen art (with crossfade) + scrims.
    /// Painted in logical coordinates under the caller's transform.
    unsafe fn draw_ps_backdrop(hdc: HDC, st: &State, p: &Palette) -> Silent {
        let full = RECT { left: 0, top: 0, right: st.win_w, bottom: st.win_h };
        fill_rect(hdc, &full, COLORREF(0x00140E08))?;
        // Background crossfade with slight zoom-out on the incoming art.
        let ease = ps_ease(st.ps_fade);
        draw_gallery_image(hdc, st, st.ps_bg_prev, &full, p)?;
        if st.ps_bg != st.ps_bg_prev {
            let zoom = ((1.0 - ease) * 36.0) as i32;
            let frame = RECT { left: -zoom, top: -zoom * 2 / 3, right: st.win_w + zoom, bottom: st.win_h + zoom * 2 / 3 };
            draw_gallery_alpha(hdc, st, st.ps_bg, &frame, (ease * 255.0) as u8);
        }
        draw_ps_scrims(hdc, st, 1.0);
        Ok(())
    }

    /// Console backdrop scrims: top, left, bottom + flat dim for text
    /// legibility. `scale` fades the whole scrim stack in during a
    /// cached-backdrop crossfade (see draw_ps_view).
    unsafe fn draw_ps_scrims(hdc: HDC, st: &State, scale: f32) {
        let a = |v: u8| (v as f32 * scale).round() as u8;
        let full = RECT { left: 0, top: 0, right: st.win_w, bottom: st.win_h };
        let _ = crate::gui_aa::round_fill(hdc, &full, 0, COLORREF(0x00080604), a(46));
        let top_s = RECT { left: 0, top: 0, right: st.win_w, bottom: 280 };
        let _ = crate::gui_aa::gradient_v(hdc, &top_s, COLORREF(0x00080604), a(185), COLORREF(0x00080604), 0);
        let left_s = RECT { left: 0, top: 0, right: 900, bottom: st.win_h };
        let _ = crate::gui_aa::gradient_h(hdc, &left_s, COLORREF(0x00080604), a(150), COLORREF(0x00080604), 0);
        let bot_s = RECT { left: 0, top: st.win_h - 460, right: st.win_w, bottom: st.win_h };
        let _ = crate::gui_aa::gradient_v(hdc, &bot_s, COLORREF(0x00080604), 0, COLORREF(0x00080604), a(225));
    }

    unsafe fn draw_ps_view(hdc: HDC, st: &mut State, rects: &Rects, p: &Palette) -> Silent {
        // Once the crossfade has settled, the backdrop is static until
        // the focus (background) or window size changes, so composite it
        // once and blit it 1:1 on later repaints. That removes the
        // fullscreen HALFTONE stretch, the AlphaBlend pass and four
        // fullscreen GDI+ gradients from every tile/hub animation frame
        // and hover repaint. During the crossfade itself, and until the
        // background bitmap has decoded, paint it directly as before.
        let cache_w = phys(st.win_w);
        let cache_h = phys(st.win_h);
        let cacheable = st.ps_fade >= 1.0
            && cache_w == st.back_w
            && cache_h == st.back_h
            && gallery_bitmap(st, st.ps_bg).is_some();
        let mut backdrop_done = false;
        if cacheable {
            let cache_ready = !st.ps_bg_cache_mem.is_invalid()
                && !st.ps_bg_cache_bmp.is_invalid()
                && st.ps_bg_cache_w == cache_w
                && st.ps_bg_cache_h == cache_h
                && st.ps_bg_cache_idx == st.ps_bg;
            if !cache_ready {
                if !st.ps_bg_cache_mem.is_invalid()
                    && (st.ps_bg_cache_w != cache_w || st.ps_bg_cache_h != cache_h)
                {
                    crate::gui_aa::release_surface(st.ps_bg_cache_mem);
                    if !st.ps_bg_cache_bmp.is_invalid() {
                        let _ = DeleteObject(st.ps_bg_cache_bmp);
                    }
                    let _ = DeleteDC(st.ps_bg_cache_mem);
                    st.ps_bg_cache_mem = HDC(std::ptr::null_mut());
                    st.ps_bg_cache_bmp = HBITMAP(std::ptr::null_mut());
                    st.ps_bg_cache_idx = usize::MAX;
                }
                if st.ps_bg_cache_mem.is_invalid() {
                    st.ps_bg_cache_mem = CreateCompatibleDC(hdc);
                    if !st.ps_bg_cache_mem.is_invalid() {
                        st.ps_bg_cache_bmp = create_opaque_surface(hdc, cache_w, cache_h);
                        if st.ps_bg_cache_bmp.is_invalid() {
                            let _ = DeleteDC(st.ps_bg_cache_mem);
                            st.ps_bg_cache_mem = HDC(std::ptr::null_mut());
                        } else {
                            let _ = SelectObject(st.ps_bg_cache_mem, st.ps_bg_cache_bmp);
                        }
                    }
                }
                if !st.ps_bg_cache_mem.is_invalid() && !st.ps_bg_cache_bmp.is_invalid() {
                    // Same logical-coordinate render as the direct path,
                    // into the physical-size cache under the DPI
                    // transform (mirrors the chrome cache in on_paint).
                    set_paint_transform(st.ps_bg_cache_mem, true);
                    let rendered = draw_ps_backdrop(st.ps_bg_cache_mem, st, p).is_ok();
                    set_paint_transform(st.ps_bg_cache_mem, false);
                    if rendered {
                        st.ps_bg_cache_w = cache_w;
                        st.ps_bg_cache_h = cache_h;
                        st.ps_bg_cache_idx = st.ps_bg;
                    }
                }
            }
            if !st.ps_bg_cache_mem.is_invalid()
                && !st.ps_bg_cache_bmp.is_invalid()
                && st.ps_bg_cache_w == cache_w
                && st.ps_bg_cache_h == cache_h
                && st.ps_bg_cache_idx == st.ps_bg
            {
                // 1:1 physical blit, transform off (as with chrome).
                set_paint_transform(hdc, false);
                let _ = BitBlt(hdc, 0, 0, cache_w, cache_h, st.ps_bg_cache_mem, 0, 0, SRCCOPY);
                set_paint_transform(hdc, true);
                backdrop_done = true;
            }
        }
        if !backdrop_done && st.ps_fade < 1.0 && st.ps_bg != st.ps_bg_prev
            && !st.ps_bg_cache_mem.is_invalid()
            && !st.ps_bg_cache_bmp.is_invalid()
            && st.ps_bg_cache_w == cache_w
            && st.ps_bg_cache_h == cache_h
            && st.ps_bg_cache_idx == st.ps_bg_prev
            && gallery_bitmap(st, st.ps_bg).is_some()
        {
            // Crossfade fast path: the settled cache already holds the
            // outgoing backdrop (art + scrims) at physical size, so blit
            // it 1:1 instead of re-running a fullscreen HALFTONE stretch
            // of the outgoing art every fade frame (the heaviest part of
            // the old fade at 60fps). Incoming art AlphaBlends over it
            // and the scrims fade back in with the same ease, so at
            // ease=1 the result matches the settled cache exactly; the
            // outgoing art is briefly double-scrimmed as it fades out,
            // which reads as a normal crossfade dip. Rapid focus
            // surfing (cache holds an older background) falls through
            // to the direct path below.
            let ease = ps_ease(st.ps_fade);
            set_paint_transform(hdc, false);
            let _ = BitBlt(hdc, 0, 0, cache_w, cache_h, st.ps_bg_cache_mem, 0, 0, SRCCOPY);
            set_paint_transform(hdc, true);
            let zoom = ((1.0 - ease) * 36.0) as i32;
            let frame = RECT { left: -zoom, top: -zoom * 2 / 3, right: st.win_w + zoom, bottom: st.win_h + zoom * 2 / 3 };
            draw_gallery_alpha(hdc, st, st.ps_bg, &frame, (ease * 255.0) as u8);
            draw_ps_scrims(hdc, st, ease);
            backdrop_done = true;
        }
        if !backdrop_done {
            draw_ps_backdrop(hdc, st, p)?;
        }

        let hub_e = ps_ease(st.ps_hub_t);
        // Home content rises as the hub opens. Kept fractional: shapes
        // paint from the float value, only text positions round.
        let rise_f = hub_e * 54.0;
        let rise = rise_f.round() as i32;

        // Tabs top-left (Games / Media), gear + avatar + clock top-right.
        draw_text(hdc, "Games", 64, 28 - rise / 2, 90, 24, COLORREF(0x00FFFFFF), 17, true, false)?;
        let _ = crate::gui_aa::round_fill(hdc, &RECT { left: 64, top: 56 - rise / 2, right: 122, bottom: 59 - rise / 2 }, 3, COLORREF(0x00FFFFFF), 255);
        draw_text(hdc, "Media", 152, 28 - rise / 2, 90, 24, COLORREF(0x00CFC4B8), 17, false, false)?;
        #[repr(C)]
        struct SysTime { year: u16, month: u16, dow: u16, day: u16, hour: u16, min: u16, sec: u16, ms: u16 }
        unsafe extern "system" { fn GetLocalTime(t: *mut SysTime); }
        let mut now = SysTime { year: 0, month: 0, dow: 0, day: 0, hour: 0, min: 0, sec: 0, ms: 0 };
        GetLocalTime(&mut now);
        let clock = format!("{:02}:{:02}", now.hour, now.min);
        let cw = text_px_width(hdc, &clock, 16, true);
        // Box padded well past the measured width (was cw + 4): an
        // exact-fit box ellipsises/clips the last digit whenever the
        // scaled glyph run rounds 1px wider than the identity-scale
        // measurement. The gear circle starts at win_w - 404, so the
        // box may extend to win_w - 412 without touching it; the text
        // itself stays right-anchored where it was.
        draw_text(hdc, &clock, st.win_w - 420 - cw, 30, cw + 8, 22, COLORREF(0x00FFFFFF), 16, true, false)?;
        // Gear + avatar circles
        let gear = RECT { left: st.win_w - 404, top: 20, right: st.win_w - 364, bottom: 60 };
        let _ = crate::gui_aa::ellipse_fill(hdc, gear.left, gear.top, gear.right, gear.bottom, COLORREF(0x00140E08), 130);
        draw_ps_icon(hdc, 5, &RECT { left: gear.left + 7, top: gear.top + 7, right: gear.right - 7, bottom: gear.bottom - 7 }, COLORREF(0x00FFFFFF));
        let avatar = RECT { left: st.win_w - 354, top: 20, right: st.win_w - 314, bottom: 60 };
        let _ = crate::gui_aa::ellipse_fill(hdc, avatar.left, avatar.top, avatar.right, avatar.bottom, p.accent, 255);
        let initial = st.account_user.as_ref().map(|u| u.chars().take(1).collect::<String>().to_uppercase()).unwrap_or_else(|| "G".to_string());
        draw_text_centered_line(hdc, &initial, &avatar, COLORREF(0x00FFFFFF), 15, true)?;
        let _ = crate::gui_aa::ellipse_outline(hdc, avatar.left, avatar.top, avatar.right, avatar.bottom, 2.0, COLORREF(0x00FFFFFF), 190);

        ps_set_tile_scale(st.win_w);
        // Re-measure every paint (8 extent calls): the old measure-once
        // cache went stale across DPI/font changes and, combined with
        // an exact-fit draw box, ellipsised "Dorm Room" to "Dorm Roo".
        {
            let mut widths = [0.0f32; 8];
            for (i, tile) in PS_TILES.iter().enumerate() {
                // 20 gap + measured label + 16 clear of the next tile.
                widths[i] = 36.0 + text_px_width(hdc, tile.0, 25, true) as f32;
            }
            PS_NAME_W.with(|w| w.set(widths));
        }
        // Icon row: animated expand, name beside focused tile, row slides.
        // Painted at fractional positions so curves glide instead of
        // stair-stepping through integer rects.
        for i in 0..PS_TILES.len() {
            let (tx, ty, size) = ps_tile_rect_anim_f(i, st.ps_focus, &st.ps_tile_anim, st.ps_row_x);
            let ty = ty - rise_f;
            if tx + size < 0.0 || tx > st.win_w as f32 { continue; }
            draw_ps_tile(hdc, st, i, tx, ty, size, p)?;
            if i == st.ps_focus {
                let _ = crate::gui_aa::round_outline_f(hdc, tx - 7.0, ty - 7.0, size + 14.0, size + 14.0, (size / 5.0 + 12.0) * 2.0, 1.5, COLORREF(0x00FFFFFF), 70);
                let _ = crate::gui_aa::round_outline_f(hdc, tx - 3.0, ty - 3.0, size + 6.0, size + 6.0, (size / 5.0 + 6.0) * 2.0, 2.0, COLORREF(0x00FFFFFF), 255);
                let name_y = (ty + size / 2.0 - 16.0).round() as i32;
                // Box = measured label + the 16px clearance already
                // reserved before the next tile. The old exact-fit box
                // (measured width, no slack) made DrawText ellipsise
                // "Dorm Room" to "Dorm Roo" whenever the scaled glyph
                // run rounded wider than the measurement. Shrink a
                // point or two as a belt-and-braces fit, never clip.
                let name_box = (ps_name_w(i) as i32 - 20).max(40);
                let name_size = fit_font_size(hdc, PS_TILES[i].0, 25, true, name_box - 4, 18);
                draw_text(hdc, PS_TILES[i].0, (tx + size).round() as i32 + 20, name_y, name_box, 32, COLORREF(0x00FFFFFF), name_size, true, false)?;
            }
        }

        if st.ps_hub_t < 0.85 {
            // Hero block bottom-left, slides in on focus change.
            let (name, sub, _bg, _face, _kind) = PS_TILES[st.ps_focus];
            let slide = ((1.0 - ps_ease(st.ps_title_t)) * 26.0) as i32;
            // Hero block scales with window height/width: fixed 60px
            // title in an 820px box overflowed short/narrow windows
            // into the subtitle and play pill.
            let title_size = if st.win_h < 700 { 40 } else if st.win_h < 820 { 50 } else { 60 };
            let hero_w = (st.win_w - 132).clamp(420, 820);
            let ty = st.win_h - 380 - rise; // room for the playtime meta line above the pill
            draw_text(hdc, if st.ps_focus == 1 { "WINTER  ·  FREE TO PLAY" } else { "FLUX REC" }, 66 + slide, ty, hero_w, 18, COLORREF(0x00F9C063), 11, true, false)?;
            draw_text(hdc, name, 62 + slide, ty + 22, hero_w, title_size + 18, COLORREF(0x00FFFFFF), title_size, true, false)?;
            draw_text(hdc, sub, 66 + slide, ty + 106, hero_w, 26, COLORREF(0x00F4EDE6), 17, false, false)?;
            let status = if st.checking {
                "Checking for updates".to_string()
            } else if st.install_required {
                format!("Free download  ·  {}", crate::progress::format_bytes(crate::CLIENT_ZIP_SIZE))
            } else if st.update_available {
                "Update ready".to_string()
            } else if st.playing {
                "Playing Now  ·  click Playing Now to close the game".to_string()
            } else {
                match st.players { Some(c) => format!("Ready to play  ·  {c} online"), None => "Ready to play".to_string() }
            };
            draw_text(hdc, &status, 66, ty + 138, hero_w, 22, COLORREF(0x00D9D2CC), 13, true, false)?;
            // Tracked playtime meta (honest: fresh installs have no stats).
            let stats = &st.play_stats;
            let meta = if stats.launches == 0 {
                "Not played yet on this PC".to_string()
            } else {
                format!(
                    "{} played  ·  Last played {}  ·  Launched {}",
                    crate::playtime::format_playtime(stats.total_seconds),
                    crate::playtime::format_last_played(stats.last_played_epoch, crate::playtime::now_epoch()),
                    if stats.launches == 1 { "1 time".to_string() } else { format!("{} times", stats.launches) },
                )
            };
            draw_text(hdc, &meta, 66, ty + 162, hero_w, 20, COLORREF(0x00B8AEA2), 12, false, false)?;
            // Play pill + dots (hub) pill, fractional while rising.
            let play = RECT { top: rects.ps_play.top - rise, bottom: rects.ps_play.bottom - rise, ..rects.ps_play };
            let play_y = rects.ps_play.top as f32 - rise_f;
            let play_h = (rects.ps_play.bottom - rects.ps_play.top) as f32;
            let label = match st.ps_focus {
                0 => "Explore",
                1 | 2 | 3 | 4 => if st.playing { "Playing Now" } else if st.checking && !st.ready { "Checking…" } else if st.install_required { "Install" } else if st.update_available { "Update & Play" } else { "Play" },
                _ => "Open",
            };
            let hover = st.hover == Hot::PsPlay;
            let play_w = (play.right - play.left) as f32;
            let _ = crate::gui_aa::round_fill_f(hdc, play.left as f32, play_y, play_w, play_h, play_h, COLORREF(0x00FFFFFF), if hover { 255 } else { 238 });
            let _ = crate::gui_aa::round_outline_f(hdc, play.left as f32, play_y, play_w, play_h, play_h, 1.0, COLORREF(0x00140E08), 70);
            let tri_cx = play.left as f32 + 44.0;
            let tri_cy = play_y + play_h / 2.0;
            if st.playing && matches!(st.ps_focus, 1..=4) {
                // Playing Now: live dot, not a play triangle.
                let _ = crate::gui_aa::ellipse_fill_f(hdc, tri_cx - 7.0, tri_cy - 7.0, 14.0, 14.0, COLORREF(0x0071C42E), 255);
            } else {
                let _ = crate::gui_aa::polygon_fill(hdc, &[(tri_cx - 7.0, tri_cy - 10.0), (tri_cx + 10.0, tri_cy), (tri_cx - 7.0, tri_cy + 10.0)], COLORREF(0x00140E08), 255);
            }
            draw_text(hdc, label, play.left + 68, play.top + 18, 190, 30, COLORREF(0x00140E08), 19, true, false)?;
            let dots_x = play.right as f32 + 16.0;
            let _ = crate::gui_aa::round_fill_f(hdc, dots_x, play_y, 64.0, play_h, play_h, COLORREF(0x00140E08), if st.hover == Hot::PsDots { 170 } else { 120 });
            let _ = crate::gui_aa::round_outline_f(hdc, dots_x, play_y, 64.0, play_h, play_h, 1.0, COLORREF(0x00FFFFFF), 90);
            for k in 0..3 {
                let dx = dots_x + 17.0 + k as f32 * 12.0;
                let _ = crate::gui_aa::ellipse_fill_f(hdc, dx, tri_cy - 3.0, 6.0, 6.0, COLORREF(0x00FFFFFF), 255);
            }
        }

        draw_ps_hub(hdc, st, p)?;

        let hints = if st.pad_seen {
            if st.ps_hub { "D-pad  Cards     A  Select     B  Home     X  Music" } else { "D-pad / Stick  Move     A  Select     Y  Activity     X  Music     B  PC mode" }
        } else if st.ps_hub { "← →  Cards     Enter  Select     ↑  Home     M  Music" } else { "← →  Move     ↓  Activity & details     Enter  Select     M  Music     Esc  Exit" };
        let hw = text_px_width(hdc, hints, 12, false);
        draw_text(hdc, hints, st.win_w - 64 - hw, if st.ps_hub { st.win_h - 24 } else { st.win_h - 148 }, hw + 32, 16, COLORREF(0x008A7F74), 12, false, false)?;
        Ok(())
    }


    // ---------- Controller (XInput) navigation, v1.2.3 ----------
    // Xbox-style pads via xinput*.dll loaded dynamically at runtime:
    // no new crate, no import-library/link dependency, and a machine
    // without XInput (or without a pad) simply never navigates by
    // controller. Mouse and keyboard paths are untouched. Polled on
    // the existing WM_TIMER, only while this window is foreground, so
    // a pad driving the game behind the launcher cannot also drive
    // the launcher. Disconnected slots are re-scanned only ~1x/sec
    // (staggered): XInputGetState on an empty slot can stall on
    // device enumeration, so it must not run every 16ms tick.
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct XInputGamepad {
        buttons: u16,
        left_trigger: u8,
        right_trigger: u8,
        thumb_lx: i16,
        thumb_ly: i16,
        thumb_rx: i16,
        thumb_ry: i16,
    }
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct XInputState {
        packet: u32,
        gamepad: XInputGamepad,
    }
    type XInputGetStateFn = unsafe extern "system" fn(u32, *mut XInputState) -> u32;
    const PAD_DPAD_UP: u16 = 0x0001;
    const PAD_DPAD_DOWN: u16 = 0x0002;
    const PAD_DPAD_LEFT: u16 = 0x0004;
    const PAD_DPAD_RIGHT: u16 = 0x0008;
    const PAD_START: u16 = 0x0010;
    const PAD_LB: u16 = 0x0100;
    const PAD_RB: u16 = 0x0200;
    const PAD_A: u16 = 0x1000;
    const PAD_B: u16 = 0x2000;
    const PAD_X: u16 = 0x4000;
    const PAD_Y: u16 = 0x8000;
    /// Stick deflection that counts as a direction (~52% travel).
    /// High enough that a resting/worn stick never drifts the focus.
    const PAD_STICK_ON: i32 = 17000;

    thread_local! {
        /// Resolved XInputGetState: 0 = not tried yet, 1 = unavailable.
        static PAD_GET_STATE: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    unsafe fn pad_get_state_fn() -> Option<XInputGetStateFn> {
        let cached = PAD_GET_STATE.with(|c| c.get());
        if cached == 1 {
            return None;
        }
        if cached != 0 {
            return Some(std::mem::transmute::<usize, XInputGetStateFn>(cached));
        }
        unsafe extern "system" {
            fn LoadLibraryW(name: *const u16) -> *mut c_void;
            fn GetProcAddress(module: *mut c_void, name: *const u8) -> *mut c_void;
        }
        // 1_4 ships with Windows 8+; 1_3 / 9_1_0 cover older installs
        // and the DirectX redistributable. First hit wins.
        for dll in ["xinput1_4.dll", "xinput1_3.dll", "xinput9_1_0.dll"] {
            let wide: Vec<u16> = dll.encode_utf16().chain([0]).collect();
            let module = LoadLibraryW(wide.as_ptr());
            if module.is_null() {
                continue;
            }
            let proc = GetProcAddress(module, b"XInputGetState\0".as_ptr());
            if !proc.is_null() {
                PAD_GET_STATE.with(|c| c.set(proc as usize));
                return Some(std::mem::transmute::<usize, XInputGetStateFn>(proc as usize));
            }
        }
        PAD_GET_STATE.with(|c| c.set(1));
        None
    }

    /// One horizontal step (dir = -1/+1) in console mode / the popup.
    /// Same targets and clamping as the arrow keys: tiles clamp at
    /// the ends, hub cards wrap, the popup choice moves Yes/No.
    unsafe fn pad_step(st: &mut State, dir: i8) {
        if st.close_game_popup {
            st.pad_popup_yes = dir < 0;
            sfx(st, crate::gui_audio::Sfx::Hover);
        } else if st.ps_mode {
            sfx(st, crate::gui_audio::Sfx::Hover);
            if st.ps_hub {
                st.ps_card = (st.ps_card as i32 + dir as i32).rem_euclid(4) as usize;
            } else if dir < 0 {
                ps_set_focus(st, st.ps_focus.saturating_sub(1));
            } else {
                ps_set_focus(st, (st.ps_focus + 1).min(PS_TILES.len() - 1));
            }
        }
    }

    /// Poll every pad once; returns true when anything changed and
    /// the window should repaint. Mapping (console mode):
    /// D-pad / either stick move, Down opens Activity, Up/B go back,
    /// A select, Y Activity, X music, LB/RB + LT/RT prev/next,
    /// Start (Menu) toggles Console/PC. In PC mode only Start acts
    /// (enter Console); the close-game popup takes Left/Right + A/B.
    unsafe fn pad_poll(hwnd: HWND, st: &mut State) -> bool {
        unsafe extern "system" { fn GetForegroundWindow() -> HWND; }
        if GetForegroundWindow() != hwnd {
            // Never steal input from the game / another app, and drop
            // held state so returning cannot fire a stale press.
            st.pad_prev_buttons = 0;
            st.pad_prev_triggers = 0;
            st.pad_dir = 0;
            st.pad_vert = 0;
            return false;
        }
        let Some(get_state) = pad_get_state_fn() else { return false };
        let mut buttons: u16 = 0;
        let mut triggers: u8 = 0;
        let (mut lx, mut ly, mut rx) = (0i32, 0i32, 0i32);
        let mut any_connected = false;
        for slot in 0..4u32 {
            if !st.pad_connected[slot as usize]
                && (st.anim_t.wrapping_add(slot * 15)) % 60 != 0
            {
                continue; // empty slot: re-scan ~1x/sec, staggered
            }
            let mut state = XInputState::default();
            // ERROR_SUCCESS (0) = pad present in this slot.
            if get_state(slot, &mut state) == 0 {
                st.pad_connected[slot as usize] = true;
                any_connected = true;
                buttons |= state.gamepad.buttons;
                if state.gamepad.left_trigger > 180 { triggers |= 1; }
                if state.gamepad.right_trigger > 180 { triggers |= 2; }
                if (state.gamepad.thumb_lx as i32).abs() > lx.abs() {
                    lx = state.gamepad.thumb_lx as i32;
                }
                if (state.gamepad.thumb_ly as i32).abs() > ly.abs() {
                    ly = state.gamepad.thumb_ly as i32;
                }
                if (state.gamepad.thumb_rx as i32).abs() > rx.abs() {
                    rx = state.gamepad.thumb_rx as i32;
                }
            } else {
                st.pad_connected[slot as usize] = false;
            }
        }
        if !any_connected {
            st.pad_prev_buttons = 0;
            st.pad_prev_triggers = 0;
            st.pad_dir = 0;
            st.pad_vert = 0;
            return false;
        }
        let pressed = buttons & !st.pad_prev_buttons;
        let trig_pressed = triggers & !st.pad_prev_triggers;
        st.pad_prev_buttons = buttons;
        st.pad_prev_triggers = triggers;
        let mut changed = false;
        // Horizontal: D-pad or either stick, with key-style repeat
        // (first step at once, then after ~380ms every ~140ms).
        let left = buttons & PAD_DPAD_LEFT != 0 || lx < -PAD_STICK_ON || rx < -PAD_STICK_ON;
        let right = buttons & PAD_DPAD_RIGHT != 0 || lx > PAD_STICK_ON || rx > PAD_STICK_ON;
        let dir: i8 = if left == right { 0 } else if left { -1 } else { 1 };
        if dir != 0 && (st.ps_mode || st.close_game_popup) {
            if dir != st.pad_dir {
                pad_step(st, dir);
                st.pad_dir = dir;
                st.pad_dir_next = st.anim_t.wrapping_add(24);
                changed = true;
            } else if st.anim_t.wrapping_sub(st.pad_dir_next) < 1_000_000 {
                pad_step(st, dir);
                st.pad_dir_next = st.anim_t.wrapping_add(9);
                changed = true;
            }
        } else {
            st.pad_dir = 0;
        }
        // Vertical: edge-triggered only (hub open/close, no repeat).
        let up = buttons & PAD_DPAD_UP != 0 || ly > PAD_STICK_ON;
        let down = buttons & PAD_DPAD_DOWN != 0 || ly < -PAD_STICK_ON;
        let vert: i8 = if up == down { 0 } else if up { -1 } else { 1 };
        if vert != 0 && vert != st.pad_vert && st.ps_mode && !st.close_game_popup {
            if vert > 0 && !st.ps_hub {
                sfx(st, crate::gui_audio::Sfx::Hub);
                st.ps_hub = true;
                changed = true;
            } else if vert < 0 && st.ps_hub {
                sfx(st, crate::gui_audio::Sfx::Back);
                st.ps_hub = false;
                changed = true;
            }
        }
        st.pad_vert = vert;
        // Bumpers / triggers: prev/next tile or card.
        if st.ps_mode && !st.close_game_popup {
            if pressed & PAD_LB != 0 || trig_pressed & 1 != 0 {
                pad_step(st, -1);
                changed = true;
            }
            if pressed & PAD_RB != 0 || trig_pressed & 2 != 0 {
                pad_step(st, 1);
                changed = true;
            }
        }
        let rects = compute_rects(st.win_w, st.win_h);
        if pressed & PAD_A != 0 {
            if st.close_game_popup {
                handle_click(hwnd, st, if st.pad_popup_yes { Hot::CloseGameYes } else { Hot::CloseGameNo }, &rects);
                changed = true;
            } else if st.ps_mode {
                handle_click(hwnd, st, if st.ps_hub { Hot::PsCard(st.ps_card) } else { Hot::PsPlay }, &rects);
                changed = true;
            }
        }
        if pressed & PAD_B != 0 {
            if st.close_game_popup {
                handle_click(hwnd, st, Hot::CloseGameNo, &rects);
                changed = true;
            } else if st.ps_mode && st.ps_hub {
                sfx(st, crate::gui_audio::Sfx::Back);
                st.ps_hub = false;
                changed = true;
            } else if st.ps_mode {
                handle_click(hwnd, st, Hot::PsToggle, &rects);
                changed = true;
            }
        }
        if pressed & PAD_Y != 0 && st.ps_mode && !st.close_game_popup {
            st.ps_hub = !st.ps_hub;
            sfx(st, if st.ps_hub { crate::gui_audio::Sfx::Hub } else { crate::gui_audio::Sfx::Back });
            changed = true;
        }
        if pressed & PAD_X != 0 && st.ps_mode && !st.close_game_popup {
            handle_click(hwnd, st, Hot::PsMusic, &rects);
            changed = true;
        }
        if pressed & PAD_START != 0
            && !st.close_game_popup
            && !matches!(st.view, View::Welcome | View::Onboarding)
        {
            handle_click(hwnd, st, Hot::PsToggle, &rects);
            changed = true;
        }
        if changed {
            // The pad owns the highlight now: clear any stale mouse
            // hover so two controls never look focused at once. The
            // next real mouse move reclaims hover as before.
            st.hover = Hot::None;
            st.pad_seen = true;
        }
        changed
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_CREATE => {
                let cs = lparam.0 as *const CREATESTRUCTW;
                if cs.is_null() {
                    return LRESULT(-1);
                }
                let ptr = (*cs).lpCreateParams as *mut State;
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, ptr as isize);
                LRESULT(0)
            }
            WM_TIMER => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut State;
                if !ptr.is_null() {
                    let st = &mut *ptr;
                    st.anim_t = st.anim_t.wrapping_add(1);
                    // Real elapsed time for animation easing: motion
                    // keeps the same speed at 60fps, at 30fps, and
                    // under paint load, instead of stepping a fixed
                    // fraction per timer tick (which juddered and
                    // slowed whenever a frame ran long).
                    unsafe extern "system" { fn GetTickCount64() -> u64; }
                    let now_ms = GetTickCount64();
                    let dt_ms = if st.last_tick_ms == 0 {
                        16.0
                    } else {
                        (now_ms.saturating_sub(st.last_tick_ms) as f32).clamp(1.0, 50.0)
                    };
                    st.last_tick_ms = now_ms;
                    // Controller input rides the same tick; a pad
                    // action repaints immediately like a key press.
                    let pad_changed = pad_poll(hwnd, st);
                    let _ = dt_ms; // consumed by console easing below
                    if st.view_age < 5 {
                        st.view_age = st.view_age.saturating_add(1);
                    }
                    // Album art decodes on a background thread (drained
                    // below); startup stays instant on slow laptops.
                    //
                    // Repaint only while something on screen is actually
                    // moving. This timer also wakes the message loop to
                    // drain LibMsg, so it keeps ticking at 33ms, but a
                    // settled window must not redraw the full surface
                    // 30x/sec: console mode used to repaint unconditionally
                    // (fullscreen art + scrims + tiles every frame, even
                    // idle and even while the game was running behind it),
                    // which burned a CPU core and queued input behind
                    // paints. Hover/click/key/LibMsg/decode completions
                    // still invalidate immediately below and in their own
                    // handlers.
                    let mut repaint = !st.ps_mode
                        && st.view == View::Working
                        // Progress smoothing runs in the paint; once it has
                        // settled on the reported percent the only motion
                        // left is the status pulse (radius steps every 6
                        // ticks), so ~5fps is plenty until new progress
                        // arrives and invalidates on its own.
                        && ((st.progress_anim - st.percent as f32).abs() >= 0.5
                            || st.anim_t % 12 == 0);
                    let mut repaint = repaint || pad_changed;
                    // Playtime stats are written by other processes (the
                    // detached watcher, a desktop-shortcut / post-update
                    // launch), so reload about once a second instead of
                    // only at startup / GameStarted / GameExited. Without
                    // this the hero/hub kept showing the stale snapshot —
                    // "Not played yet on this PC" after a shortcut launch,
                    // frozen hours while the watcher accumulated, and the
                    // pre-final-tick total after the close-game popup.
                    // One small file read per second; repaint only when
                    // the numbers actually changed.
                    if st.anim_t % 60 == 0 {
                        let fresh = crate::playtime::load();
                        if fresh != st.play_stats {
                            st.play_stats = fresh;
                            repaint = true;
                        }
                    }
                    if st.ps_mode {
                        st.ps_age = st.ps_age.saturating_add(1);
                        // Same rates as the old per-33ms steps
                        // (0.14 / 0.16 per tick), now per real second.
                        if st.ps_fade < 1.0 { st.ps_fade = (st.ps_fade + dt_ms * 0.00424).min(1.0); }
                        if st.ps_title_t < 1.0 { st.ps_title_t = (st.ps_title_t + dt_ms * 0.00485).min(1.0); }
                        let hub_target = if st.ps_hub { 1.0 } else { 0.0 };
                        // Exponential ease with the old time constant
                        // (0.24 per 33ms), sampled by real dt.
                        st.ps_hub_t += (hub_target - st.ps_hub_t) * (1.0 - (-dt_ms / 120.0).exp());
                        if (hub_target - st.ps_hub_t).abs() < 0.002 { st.ps_hub_t = hub_target; }
                        // Snap the exponential easings once they are within
                        // a sub-pixel step of the target; without this they
                        // approach forever and the animation never settles.
                        let mut tiles_moving = false;
                        let tile_k = 1.0 - (-dt_ms / 85.0).exp(); // was 0.32 per 33ms
                        for i in 0..8 {
                            let target = if i == st.ps_focus { 1.0 } else { 0.0 };
                            st.ps_tile_anim[i] += (target - st.ps_tile_anim[i]) * tile_k;
                            if (target - st.ps_tile_anim[i]).abs() < 0.002 {
                                st.ps_tile_anim[i] = target;
                            } else {
                                tiles_moving = true;
                            }
                        }
                        let row_target = ps_row_target(st.ps_focus, &st.ps_tile_anim, st.win_w);
                        st.ps_row_x += (row_target - st.ps_row_x) * (1.0 - (-dt_ms / 92.0).exp()); // was 0.30 per 33ms
                        if (row_target - st.ps_row_x).abs() < 0.05 {
                            st.ps_row_x = row_target;
                        }
                        let animating = st.ps_fade < 1.0
                            || st.ps_title_t < 1.0
                            || st.ps_hub_t != hub_target
                            || tiles_moving
                            || st.ps_row_x != row_target;
                        // Settled console mode still repaints ~1x/sec so
                        // the clock (and Playing Now elapsed time) stays
                        // current without a 30fps full redraw.
                        if animating || st.anim_t % 60 == 0 {
                            repaint = true;
                        }
                    }
                    // Owner album frames arrive from the background
                    // decode thread; turning one into a DIB is a single
                    // 1920px copy, so drain at most 2 per tick to keep
                    // any one frame cheap. (The old path decoded JPEGs
                    // on this UI thread, one per 2 ticks: each decode
                    // blocked input/animation for its whole duration.)
                    for _ in 0..2 {
                        match st.owner_rx.try_recv() {
                            Ok((i, Some(img))) => {
                                let (w, h) = OWNER_DIMS[i];
                                let bmp = rgba_to_bitmap(&img, w, h);
                                if !bmp.is_invalid() {
                                    if let Some(slot) = st.owner_bitmaps.get_mut(i) {
                                        *slot = bmp;
                                    }
                                    repaint = true;
                                }
                            }
                            Ok((_, None)) => {}
                            Err(_) => break,
                        }
                    }
                    // Only animated views repaint continuously. The Store and the
                    // other pages repaint on hover/click/state change, so a slow
                    // laptop is not drawing the whole window ten times a second
                    // while the user is just moving between pages.
                    // No carousel auto-advance: hero art stays put.
                    if repaint {
                        let _ = InvalidateRect(hwnd, None, false);
                    }
                }
                LRESULT(0)
            }
            WM_PAINT => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut State;
                if !ptr.is_null() {
                    let _ = on_paint(hwnd, &mut *ptr);
                }
                LRESULT(0)
            }
            WM_NCHITTEST => {
                // Drag by the title bar (but not on the buttons).
                let x = (lparam.0 & 0xFFFF) as i16 as i32;
                let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
                let mut pt = POINT { x, y };
                let _ = ScreenToClient(hwnd, &mut pt);
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut State;
                if ptr.is_null() {
                    return LRESULT(HTCLIENT as isize);
                }
                let st = &*ptr;
                let rects = compute_rects(st.win_w, st.win_h);
                pt.x = (pt.x as f32 / ui_scale()) as i32;
                pt.y = (pt.y as f32 / ui_scale()) as i32;
                if pt_in(&rects.close, pt.x, pt.y)
                    || pt_in(&rects.minimize, pt.x, pt.y)
                    || pt_in(&rects.nav_store, pt.x, pt.y)
                    || pt_in(&rects.nav_library, pt.x, pt.y)
                    || pt_in(&rects.nav_downloads, pt.x, pt.y)
                    || pt_in(&rects.nav_account, pt.x, pt.y)
                    || pt_in(&rects.nav_settings, pt.x, pt.y)
                    || pt_in(&rects.ps_toggle, pt.x, pt.y)
                    || pt_in(&rects.ps_music, pt.x, pt.y)
                {
                    return LRESULT(HTCLIENT as isize);
                }
                if pt.y >= 0 && pt.y < TITLE_H {
                    return LRESULT(HTCAPTION as isize);
                }
                LRESULT(HTCLIENT as isize)
            }
            WM_MOUSEMOVE => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut State;
                if !ptr.is_null() {
                    let st = &mut *ptr;
                    let x = (((lparam.0 & 0xFFFF) as i16 as i32) as f32 / ui_scale()) as i32;
                    let y = ((((lparam.0 >> 16) & 0xFFFF) as i16 as i32) as f32 / ui_scale()) as i32;
                    let rects = compute_rects(st.win_w, st.win_h);
                    let mut hot = hit_test_ps(&rects, st.view, x, y, OWNER.len(), st.ps_mode, st.ps_focus, st.win_w, st.win_h, st.ps_hub, &st.ps_tile_anim, st.ps_row_x);
                    if hot == Hot::DevPlay && (!st.dev_visible() || st.install_required) {
                        hot = Hot::None;
                    }
                    if let Hot::PsTile(i) = hot { if !st.ps_hub { ps_set_focus(st, i); } }
                    if let Hot::PsCard(i) = hot { st.ps_card = i; }
                    if hot != st.hover {
                        let _prev = st.hover;
                        st.hover = hot;
                        // Soft PS-style tick on entering a control (console
                        // tiles/cards + toggle + popup buttons), throttled.
                        let tick = matches!(hot, Hot::PsTile(_) | Hot::PsCard(_) | Hot::PsToggle | Hot::PsPlay | Hot::CloseGameYes | Hot::CloseGameNo);
                        if tick && st.sfx_on {
                            // anim_t ticks ~16ms; use it as the throttle clock.
                            let t = st.anim_t as u64 * 16;
                            if t.saturating_sub(st.last_hover_sfx_ms) >= 90 || st.last_hover_sfx_ms == 0 {
                                st.last_hover_sfx_ms = t.max(1);
                                crate::gui_audio::sfx(crate::gui_audio::Sfx::Hover);
                            }
                        }
                        let _ = InvalidateRect(hwnd, None, false);
                    }
                }
                LRESULT(0)
            }
            WM_KEYDOWN => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut State;
                if !ptr.is_null() {
                    let st = &mut *ptr;
                    let key = wparam.0 as u32;
                    if st.close_game_popup {
                        match key {
                            0x59 => { let r = compute_rects(st.win_w, st.win_h); handle_click(hwnd, st, Hot::CloseGameYes, &r); }
                            0x4E | 0x1B => { let r = compute_rects(st.win_w, st.win_h); handle_click(hwnd, st, Hot::CloseGameNo, &r); }
                            0x25 => { st.pad_popup_yes = true; }
                            0x27 => { st.pad_popup_yes = false; }
                            0x0D | 0x20 => { let r = compute_rects(st.win_w, st.win_h); handle_click(hwnd, st, if st.pad_popup_yes { Hot::CloseGameYes } else { Hot::CloseGameNo }, &r); }
                            _ => {}
                        }
                        let _ = InvalidateRect(hwnd, None, false);
                    } else if st.ps_mode {
                        match key {
                            0x25 | 0x41 => { sfx(st, crate::gui_audio::Sfx::Hover); if st.ps_hub { st.ps_card = (st.ps_card + 3) % 4; } else { ps_set_focus(st, st.ps_focus.saturating_sub(1)); } }
                            0x27 | 0x44 => { sfx(st, crate::gui_audio::Sfx::Hover); if st.ps_hub { st.ps_card = (st.ps_card + 1) % 4; } else { ps_set_focus(st, (st.ps_focus + 1).min(PS_TILES.len() - 1)); } }
                            0x28 | 0x53 => { if !st.ps_hub { sfx(st, crate::gui_audio::Sfx::Hub); } st.ps_hub = true; }
                            0x26 | 0x57 => { if st.ps_hub { sfx(st, crate::gui_audio::Sfx::Back); } st.ps_hub = false; }
                            0x0D | 0x20 => { let r = compute_rects(st.win_w, st.win_h); handle_click(hwnd, st, if st.ps_hub { Hot::PsCard(st.ps_card) } else { Hot::PsPlay }, &r); }
                            0x1B => { if st.ps_hub { st.ps_hub = false; } else { let r = compute_rects(st.win_w, st.win_h); handle_click(hwnd, st, Hot::PsToggle, &r); } }
                            0x4D => { let r = compute_rects(st.win_w, st.win_h); handle_click(hwnd, st, Hot::PsMusic, &r); }
                            _ => {}
                        }
                        let _ = InvalidateRect(hwnd, None, false);
                    } else if key == 0x50 {
                        let r = compute_rects(st.win_w, st.win_h);
                        handle_click(hwnd, st, Hot::PsToggle, &r);
                    }
                }
                LRESULT(0)
            }
            0x020A => {
                // WM_MOUSEWHEEL: scroll down opens the hub, up closes it.
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut State;
                if !ptr.is_null() && (*ptr).ps_mode {
                    let delta = ((wparam.0 >> 16) & 0xFFFF) as i16;
                    (*ptr).ps_hub = delta < 0;
                    let _ = InvalidateRect(hwnd, None, false);
                }
                LRESULT(0)
            }
            WM_LBUTTONDOWN => {
                // (Dragging is handled by WM_NCHITTEST + HTCAPTION.)
                LRESULT(0)
            }
            WM_LBUTTONUP => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut State;
                if !ptr.is_null() {
                    let st = &mut *ptr;
                    let x = (((lparam.0 & 0xFFFF) as i16 as i32) as f32 / ui_scale()) as i32;
                    let y = ((((lparam.0 >> 16) & 0xFFFF) as i16 as i32) as f32 / ui_scale()) as i32;
                    let rects = compute_rects(st.win_w, st.win_h);
                    let hot = if st.close_game_popup {
                        let (_card, yes, no) = close_popup_rects(st.win_w, st.win_h);
                        if pt_in(&yes, x, y) { Hot::CloseGameYes } else if pt_in(&no, x, y) { Hot::CloseGameNo } else { Hot::None }
                    } else {
                        hit_test_ps(&rects, st.view, x, y, OWNER.len(), st.ps_mode, st.ps_focus, st.win_w, st.win_h, st.ps_hub, &st.ps_tile_anim, st.ps_row_x)
                    };
                    handle_click(hwnd, st, hot, &rects);
                }
                LRESULT(0)
            }
            0x02E0 => {
                // WM_DPICHANGED: moved to a monitor with different scaling.
                // Adopt the new scale and the suggested physical rect; the
                // logical layout stays the same and repaints crisply.
                let dpi = (wparam.0 & 0xFFFF) as u32;
                if dpi > 0 {
                    set_ui_scale(dpi as f32 / 96.0);
                }
                // Force the paint surfaces to rebuild even if the
                // physical size happens not to change: the cached GDI+
                // Graphics snapshot the HDC world transform at creation
                // (see UI_SCALE), so a stale surface would keep drawing
                // shapes at the old scale while text uses the new one.
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut State;
                if !ptr.is_null() {
                    (*ptr).back_w = 0;
                    (*ptr).back_h = 0;
                    (*ptr).chrome_w = 0;
                    (*ptr).chrome_h = 0;
                }
                let suggested = lparam.0 as *const RECT;
                if !suggested.is_null() {
                    let r = &*suggested;
                    let _ = SetWindowPos(
                        hwnd,
                        None,
                        r.left,
                        r.top,
                        r.right - r.left,
                        r.bottom - r.top,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    );
                    let rgn = CreateRoundRectRgn(
                        0,
                        0,
                        r.right - r.left + 1,
                        r.bottom - r.top + 1,
                        phys(CORNER),
                        phys(CORNER),
                    );
                    if !rgn.is_invalid() {
                        SetWindowRgn(hwnd, rgn, true);
                    }
                }
                let _ = InvalidateRect(hwnd, None, false);
                LRESULT(0)
            }
            WM_DESTROY => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut State;
                if !ptr.is_null() {
                    let _ = (*ptr).cmd_tx.send(LibCmd::Close);
                    // v1.1.71: drop the persistent backbuffer.
                    if !(*ptr).back_mem.is_invalid() {
                        crate::gui_aa::release_surface((*ptr).back_mem);
                        if !(*ptr).back_bmp.is_invalid() {
                            let _ = DeleteObject((*ptr).back_bmp);
                        }
                        let _ = DeleteDC((*ptr).back_mem);
                        (*ptr).back_mem = HDC(std::ptr::null_mut());
                        (*ptr).back_bmp = HBITMAP(std::ptr::null_mut());
                    }
                    // v1.1.71: drop the cached chrome layer.
                    if !(*ptr).chrome_mem.is_invalid() {
                        crate::gui_aa::release_surface((*ptr).chrome_mem);
                        if !(*ptr).chrome_bmp.is_invalid() {
                            let _ = DeleteObject((*ptr).chrome_bmp);
                        }
                        let _ = DeleteDC((*ptr).chrome_mem);
                        (*ptr).chrome_mem = HDC(std::ptr::null_mut());
                        (*ptr).chrome_bmp = HBITMAP(std::ptr::null_mut());
                    }
                    // Drop the cached console backdrop.
                    if !(*ptr).ps_bg_cache_mem.is_invalid() {
                        crate::gui_aa::release_surface((*ptr).ps_bg_cache_mem);
                        if !(*ptr).ps_bg_cache_bmp.is_invalid() {
                            let _ = DeleteObject((*ptr).ps_bg_cache_bmp);
                        }
                        let _ = DeleteDC((*ptr).ps_bg_cache_mem);
                        (*ptr).ps_bg_cache_mem = HDC(std::ptr::null_mut());
                        (*ptr).ps_bg_cache_bmp = HBITMAP(std::ptr::null_mut());
                        (*ptr).ps_bg_cache_idx = usize::MAX;
                    }
                    for hbmp in (*ptr).owner_bitmaps.drain(..) {
                        let _ = DeleteObject(hbmp);
                    }
                    // v1.0.5: free logo bitmap.
                    if !(*ptr).logo_bitmap.is_invalid() {
                        let _ = DeleteObject((*ptr).logo_bitmap);
                    }
                    if !(*ptr).team_logo_bitmap.is_invalid() {
                        let _ = DeleteObject((*ptr).team_logo_bitmap);
                    }
                }
                ps_music_stop();
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    /// v1.1.80: in-launcher sign in / sign up. Returns true when an account signed in.
    unsafe fn account_dialog(hwnd: HWND, st: &mut State, signup: bool) -> bool {
        match crate::gui_auth::run(hwnd, signup) {
            Some(username) => {
                crate::devchannel::save_account(&username);
                st.account_user = Some(username);
                st.guest_mode = false;
                true
            }
            None => false,
        }
    }

    unsafe fn start_play(hwnd: HWND, st: &mut State) {
        if st.launching {
            return;
        }
        if st.playing {
            st.close_game_popup = true;
            st.pad_popup_yes = false;
            sfx(st, crate::gui_audio::Sfx::Hub);
            let _ = InvalidateRect(hwnd, None, false);
            return;
        }
        st.launching = true;
        sfx(st, crate::gui_audio::Sfx::Select);
        if !st.ps_mode { st.set_view(View::Working); }
        st.percent = 0;
        st.stage = "Starting…".to_string();
        st.detail = String::new();
        st.progress_anim = 0.0;
        let _ = st.cmd_tx.send(LibCmd::Play);
        let _ = InvalidateRect(hwnd, None, false);
    }

    unsafe fn handle_click(hwnd: HWND, st: &mut State, hot: Hot, _rects: &Rects) {
        match hot {
            Hot::Close => {
                let _ = st.cmd_tx.send(LibCmd::Close);
                let _ = DestroyWindow(hwnd);
            }
            Hot::Minimize => {
                let _ = ShowWindow(hwnd, SW_MINIMIZE);
            }
            Hot::NavStore => {
                st.set_view(View::Store);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::NavLibrary => {
                st.set_view(View::Library);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::NavDownloads => {
                st.set_view(View::Downloads);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::NavSettings => {
                st.set_view(View::Settings);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::NavAccount => {
                st.set_view(View::Account);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::WelcomeLogin | Hot::WelcomeSignup => {
                if account_dialog(hwnd, st, hot == Hot::WelcomeSignup) {
                    st.set_view(View::Onboarding);
                }
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::WelcomeGuest => {
                st.guest_mode = true;
                st.set_view(View::Onboarding);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::WelcomeContinue => {
                // Browser sign-in is not exchanged for a game JWT by this launcher.
                st.guest_mode = true;
                st.set_view(View::Onboarding);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::OnboardingFinish => {
                st.onboarding_pending = false;
                st.set_view(View::Store);
                let _ = st.cmd_tx.send(LibCmd::CompleteOnboarding);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::OnboardingBack => {
                st.set_view(View::Welcome);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::WelcomeFluxSettings | Hot::AccountFluxSettings => {
                let _ = st.cmd_tx.send(LibCmd::OpenFluxSettings);
            }
            Hot::AccountLogin => {
                account_dialog(hwnd, st, false);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::AccountSignup => {
                if st.account_user.is_some() {
                    // Signed in: this button is "Sign out".
                    crate::devchannel::clear_account();
                    st.account_user = None;
                } else {
                    account_dialog(hwnd, st, true);
                }
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::DevPlay => {
                if st.view == View::Library && st.dev_visible() && !st.install_required {
                    st.set_view(View::Working);
                    st.percent = 0;
                    st.stage = "Starting Flux Rec Dev…".to_string();
                    st.detail = String::new();
                    st.progress_anim = 0.0;
                    let _ = st.cmd_tx.send(LibCmd::PlayDev);
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::BackToWelcome => {
                st.set_view(if st.onboarding_pending { View::Welcome } else { View::Store });
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::Play => {
                if matches!(st.view, View::Store | View::Library | View::Downloads) {
                    start_play(hwnd, st);
                }
            }
            Hot::DetailPlay => {
                if matches!(st.view, View::Library | View::Detail) {
                    start_play(hwnd, st);
                }
            }
            Hot::Card | Hot::Details => {
                if matches!(st.view, View::Store | View::Library) {
                    st.set_view(View::Detail);
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::Back => {
                if st.view == View::Detail {
                    st.set_view(View::Store);
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::CarouselPrev => {
                if matches!(st.view, View::Library | View::Detail) {
                    let n = OWNER.len();
                    st.carousel_idx = (st.carousel_idx + n - 1) % n;
                    st.carousel_tick = 0;
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::CarouselNext => {
                if matches!(st.view, View::Library | View::Detail) {
                    let n = OWNER.len();
                    st.carousel_idx = (st.carousel_idx + 1) % n;
                    st.carousel_tick = 0;
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::CarouselSelect(index) => {
                if st.view == View::Detail && index < OWNER.len() {
                    st.carousel_idx = index;
                    st.carousel_tick = 0;
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::Uninstall if !st.install_required => {
                // Inline two-click confirmation; no modal popup.
                if st.uninstall_armed {
                    st.uninstall_armed = false;
                    let _ = st.cmd_tx.send(LibCmd::Uninstall);
                } else {
                    st.uninstall_armed = true;
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::Uninstall => {}
            Hot::ThemeLight => {
                if st.theme != Theme::Light {
                    st.theme = Theme::Light;
                    let _ = st.cmd_tx.send(LibCmd::SetTheme(Theme::Light));
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::ThemeDark => {
                if st.theme != Theme::Dark {
                    st.theme = Theme::Dark;
                    let _ = st.cmd_tx.send(LibCmd::SetTheme(Theme::Dark));
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::CheckForUpdates => {
                if !st.checking {
                    st.checking = true;
                    st.check_error.clear();
                    let _ = st.cmd_tx.send(LibCmd::CheckForUpdates);
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::OpenInstallFolder => {
                let _ = st.cmd_tx.send(LibCmd::OpenInstallFolder);
            }
            Hot::ChangeInstallFolder => {
                if st.install_dir_change_pending || st.verifying_files {
                    return;
                }
                if let Some(selected) = choose_install_directory(hwnd, Path::new(&st.install_dir)) {
                    st.install_dir_change_pending = true;
                    st.install_dir_status_failed = false;
                    st.install_dir_status = "Saving install location…".to_string();
                    let _ = st.cmd_tx.send(LibCmd::SetInstallDir(selected));
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::VerifyFiles => {
                if !st.verifying_files {
                    st.verifying_files = true;
                    st.verification_message.clear();
                    st.verification_repaired = false;
                    st.percent = 0;
                    st.stage = "Checking launcher-managed core files…".to_string();
                    st.detail.clear();
                    let _ = st.cmd_tx.send(LibCmd::VerifyFiles);
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::PsToggle => {
                st.ps_mode = !st.ps_mode;
                st.ps_hub = false;
                st.ps_age = 0;
                st.ps_fade = 0.0;
                st.ps_bg_prev = st.ps_bg;
                sfx(st, if st.ps_mode { crate::gui_audio::Sfx::ToggleOn } else { crate::gui_audio::Sfx::ToggleOff });
                ps_music_sync(st);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::PsMusic => {
                st.ps_music_on = !st.ps_music_on;
                let _ = st.cmd_tx.send(LibCmd::SetMusic(st.ps_music_on));
                sfx(st, crate::gui_audio::Sfx::Select);
                ps_music_sync(st);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::LaunchPc | Hot::LaunchConsole => {
                let mode = if hot == Hot::LaunchConsole { LaunchMode::Console } else { LaunchMode::Pc };
                if st.launch_mode != mode {
                    st.launch_mode = mode;
                    let _ = st.cmd_tx.send(LibCmd::SetLaunchMode(mode));
                }
                sfx(st, crate::gui_audio::Sfx::Select);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::SfxToggle => {
                st.sfx_on = !st.sfx_on;
                let _ = st.cmd_tx.send(LibCmd::SetSfx(st.sfx_on));
                if st.sfx_on { sfx(st, crate::gui_audio::Sfx::ToggleOn); }
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::MusicToggle => {
                st.ps_music_on = !st.ps_music_on;
                let _ = st.cmd_tx.send(LibCmd::SetMusic(st.ps_music_on));
                sfx(st, crate::gui_audio::Sfx::Select);
                ps_music_sync(st);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::PlayingNow => {
                st.close_game_popup = true;
                st.pad_popup_yes = false;
                sfx(st, crate::gui_audio::Sfx::Hub);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::CloseGameYes => {
                st.close_game_popup = false;
                sfx(st, crate::gui_audio::Sfx::ToggleOff);
                let _ = st.cmd_tx.send(LibCmd::CloseGame);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::CloseGameNo => {
                st.close_game_popup = false;
                sfx(st, crate::gui_audio::Sfx::Back);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::PsTile(i) => {
                ps_set_focus(st, i);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::PsPlay => {
                match st.ps_focus {
                    0 => { st.ps_hub = true; }
                    1 | 2 | 3 | 4 => { st.ps_hub = false; start_play(hwnd, st); }
                    5 => { st.ps_mode = false; st.ps_hub = false; ps_music_stop(); st.set_view(View::Library); }
                    6 => { st.ps_mode = false; st.ps_hub = false; ps_music_stop(); st.set_view(View::Downloads); }
                    _ => { st.ps_mode = false; st.ps_hub = false; ps_music_stop(); st.set_view(View::Settings); }
                }
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::PsCard(i) => {
                st.ps_card = i;
                match i {
                    3 => { st.ps_mode = false; st.ps_hub = false; ps_music_stop(); st.set_view(View::Detail); }
                    _ => { st.ps_hub = false; start_play(hwnd, st); }
                }
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::PsHub => {
                st.ps_hub = !st.ps_hub;
                sfx(st, if st.ps_hub { crate::gui_audio::Sfx::Hub } else { crate::gui_audio::Sfx::Back });
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::PsDots => {
                st.ps_hub = true;
                sfx(st, crate::gui_audio::Sfx::Hub);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::PsMedia => {
                st.ps_mode = false; st.ps_hub = false; ps_music_stop(); st.set_view(View::Detail);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::PsGear => { ps_set_focus(st, 7); let _ = InvalidateRect(hwnd, None, false); }
            Hot::PsAvatar => {
                st.ps_mode = false; st.ps_hub = false; ps_music_stop(); st.set_view(View::Account);
                let _ = InvalidateRect(hwnd, None, false);
            }
            Hot::None => {}
        }
    }

    unsafe extern "system" fn splash_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_CREATE => {
                let cs = lparam.0 as *const CREATESTRUCTW;
                if cs.is_null() {
                    return LRESULT(-1);
                }
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, (*cs).lpCreateParams as isize);
                LRESULT(0)
            }
            WM_TIMER => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut SplashState;
                if !ptr.is_null() {
                    (*ptr).t = (*ptr).t.wrapping_add(1);
                    let _ = InvalidateRect(hwnd, None, false);
                }
                LRESULT(0)
            }
            WM_PAINT => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut SplashState;
                if !ptr.is_null() {
                    let _ = splash_paint(hwnd, &mut *ptr);
                }
                LRESULT(0)
            }
            WM_DESTROY => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut SplashState;
                if !ptr.is_null() {
                    if !(*ptr).logo_bitmap.is_invalid() {
                        let _ = DeleteObject((*ptr).logo_bitmap);
                        (*ptr).logo_bitmap = HBITMAP(std::ptr::null_mut());
                    }
                    if !(*ptr).art_bitmap.is_invalid() {
                        let _ = DeleteObject((*ptr).art_bitmap);
                        (*ptr).art_bitmap = HBITMAP(std::ptr::null_mut());
                    }
                    if !(*ptr).back_mem.is_invalid() {
                        crate::gui_aa::release_surface((*ptr).back_mem);
                        if !(*ptr).back_bmp.is_invalid() {
                            let _ = DeleteObject((*ptr).back_bmp);
                        }
                        let _ = DeleteDC((*ptr).back_mem);
                        (*ptr).back_mem = HDC(std::ptr::null_mut());
                        (*ptr).back_bmp = HBITMAP(std::ptr::null_mut());
                    }
                }
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }
}

