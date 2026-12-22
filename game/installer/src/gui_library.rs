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
}

/// Which view the library window is showing.
#[derive(Clone, Copy, PartialEq, Eq)]
enum View {
    Welcome,
    Onboarding,
    Library,
	Store,
	Downloads,
    Detail, // v1.0.4: game detail view with screenshot carousel
    Account,
    Settings,
    Working, // PLAY was clicked; showing progress
}

// v1.0.4: embedded screenshots for the detail carousel.
#[cfg(windows)]
const SCREENSHOTS: &[&[u8]] = &[
    include_bytes!("../assets/screenshots/rec-center-1.jpg"),
    include_bytes!("../assets/screenshots/rec-center-2.jpg"),
    include_bytes!("../assets/screenshots/rec-center-3.jpg"),
    include_bytes!("../assets/screenshots/rec-center-4.jpg"),
    include_bytes!("../assets/screenshots/dorm-room.jpg"),
    include_bytes!("../assets/screenshots/paintball.jpg"),
];

#[cfg(windows)]
const SCREENSHOT_NAMES: &[&str] = &[
    "Rec Center",
    "Rec Center Stage",
    "Rec Center Marquee",
    "Rec Center Avatar",
    "Dorm Room",
    "Paintball",
];

// v1.0.5: the real Flux Rec logo (not the drawn approximation).
#[cfg(windows)]
// A 32-bit PNG with real alpha. Keep the launcher mark usable over either light
// or dark cards instead of drawing the previous opaque black square.
const FLUXREC_LOGO_PNG: &[u8] = include_bytes!("../assets/fluxrec-logo-transparent-v2.png");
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
        display_update_version, premultiply_channel, LibraryConfig, Theme, View, FLUXREC_LOGO_PNG,
        SCREENSHOTS, SCREENSHOT_NAMES, RIPO_TEAM_LOGO_PNG,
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
    const TITLE_H: i32 = 84;
    const SIDE_W: i32 = 244;
    const CORNER: i32 = 30;

    fn content_left(_win_w: i32) -> i32 {
        SIDE_W + 28
    }

    const SPLASH_W: i32 = 760;
    const SPLASH_H: i32 = 428;

    const TIMER_ID: usize = 1;
    const TIMER_MS: u32 = 100;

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
        bg: COLORREF(0x00FAF5F1),        // #F1F5FA
        bg_title: COLORREF(0x00FAF5F1),
        bg_side: COLORREF(0x002D1B0F),   // #0F1B2D navy rail
        bg_card: COLORREF(0x00FFFFFF),
        bg_alt: COLORREF(0x00F8F0E9),    // #E9F0F8
        bg_hover: COLORREF(0x00F5E8DC),  // #DCE8F5
        text: COLORREF(0x002B1A0E),      // #0E1A2B
        text_dim: COLORREF(0x00856F5D),  // #5D6F85
        nav_text: COLORREF(0x00FFF9F5),
        nav_text_dim: COLORREF(0x00C8B09D), // #9DB0C8
        nav_card: COLORREF(0x0058351B),  // #1B3558 active rail item
        accent: COLORREF(0x00F09B1D),    // #1D9BF0 Flux blue
        accent_dark: COLORREF(0x00D67B0B), // #0B7BD6
        accent_soft: COLORREF(0x00FCEBD6), // #D6EBFC
        game_accent: COLORREF(0x00C9810A), // #0A81C9
        game_accent_soft: COLORREF(0x00FBEEDB),
        success: COLORREF(0x00539B16),   // #169B53
        shadow: COLORREF(0x00F0E3D8),
        track: COLORREF(0x00F3E7DC),
        border: COLORREF(0x00EEDFD2),    // #D2DFEE
        banner_top: COLORREF(0x00F09B1D), // #1D9BF0
        banner_bot: COLORREF(0x00A55F0B), // #0B5FA5
    };

    const DARK: Palette = Palette {
        bg: COLORREF(0x00140B05),        // #050B14
        bg_title: COLORREF(0x00140B05),
        bg_side: COLORREF(0x00100904),   // #040910
        bg_card: COLORREF(0x00321C0D),   // #0D1C32 glass navy
        bg_alt: COLORREF(0x003E2410),    // #10243E
        bg_hover: COLORREF(0x004E2F16),  // #162F4E
        text: COLORREF(0x00F9F5F2),      // #F2F5F9
        text_dim: COLORREF(0x00B8A38F),  // #8FA3B8
        nav_text: COLORREF(0x00F9F5F2),
        nav_text_dim: COLORREF(0x00A8917C), // #7C91A8
        nav_card: COLORREF(0x00472A0E),  // #0E2A47 active rail item
        accent: COLORREF(0x00F09B1D),    // #1D9BF0 Flux blue
        accent_dark: COLORREF(0x00D67F0F), // #0F7FD6
        accent_soft: COLORREF(0x00452B0C), // #0C2B45
        game_accent: COLORREF(0x00F9C063), // #63C0F9
        game_accent_soft: COLORREF(0x00452B0C),
        success: COLORREF(0x0099D334),   // #34D399
        shadow: COLORREF(0x000C0602),
        track: COLORREF(0x003F2813),
        border: COLORREF(0x005C3A1F),    // #1F3A5C
        banner_top: COLORREF(0x00F09B1D), // #1D9BF0
        banner_bot: COLORREF(0x00C46A08), // #086AC4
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
        // v1.0.4: detail view carousel
        carousel_idx: usize,
        carousel_bitmaps: Vec<HBITMAP>, // decoded screenshots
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
        // v1.1.71: screenshot carousel decoded lazily on timer ticks so the
        // window shows up before any image work runs.
        carousel_next: usize,
        // v1.1.71: static backdrop (canvas, glow, rail, brand) rendered once
        // per window size + theme and blitted on each repaint.
        chrome_mem: HDC,
        chrome_bmp: HBITMAP,
        chrome_w: i32,
        chrome_h: i32,
        chrome_theme: u8,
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
    }

    pub(super) fn run_library(config: LibraryConfig, rx: Receiver<LibMsg>) -> Silent {
        unsafe {
            let hinst = GetModuleHandleW(None).map_err(|_| ())?;
            let sw = GetSystemMetrics(SM_CXSCREEN);
            let sh = GetSystemMetrics(SM_CYSCREEN);
            let window_w = WIN_W.min((sw - 48).max(1024));
            let window_h = WIN_H.min((sh - 80).max(660));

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
                carousel_bitmaps: Vec::new(),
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
                carousel_next: 0,
                chrome_mem: HDC(std::ptr::null_mut()),
                chrome_bmp: HBITMAP(std::ptr::null_mut()),
                chrome_w: 0,
                chrome_h: 0,
                chrome_theme: 255,
            });

            // v1.1.71: carousel screenshots are decoded one per timer tick
            // after the window is on screen (see WM_TIMER); startup no longer
            // blocks on JPEG decoding before the first paint.
            // v1.0.5: decode the real Flux Rec logo (128x128).
            state.logo_bitmap = png_to_bitmap(FLUXREC_LOGO_PNG, 128, 128);
            state.team_logo_bitmap = png_to_bitmap(RIPO_TEAM_LOGO_PNG, 128, 128);
            let state_ptr = Box::into_raw(state);

            // Center on screen.
            let x = (sw - window_w) / 2;
            let y = (sh - window_h) / 2;

            let hwnd = CreateWindowExW(
                WS_EX_APPWINDOW,
                cls,
                w!("Ripo Team Launcher"),
                WS_POPUP | WS_VISIBLE,
                x,
                y,
                window_w,
                window_h,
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
                for bitmap in failed_state.carousel_bitmaps {
                    let _ = DeleteObject(bitmap);
                }
            })?;

            // Rounded corners.
            let rgn = CreateRoundRectRgn(0, 0, window_w + 1, window_h + 1, CORNER, CORNER);
            if !rgn.is_invalid() {
                SetWindowRgn(hwnd, rgn, true);
            }

            SetTimer(hwnd, TIMER_ID, TIMER_MS, None);

            let _ = UpdateWindow(hwnd);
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
                                    if !st.verifying_files {
                                        st.set_view(View::Working);
                                    }
                                    st.percent = percent;
                                    if !stage.is_empty() {
                                        st.stage = stage;
                                    }
                                    st.detail = detail;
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
                logo_bitmap: png_to_bitmap(FLUXREC_LOGO_PNG, 128, 128),
                art_bitmap: SCREENSHOTS
                    .first()
                    .map(|jpeg| jpeg_to_bitmap(jpeg, SPLASH_W, SPLASH_H))
                    .unwrap_or(HBITMAP(std::ptr::null_mut())),
            });
            let ptr = Box::into_raw(st);

            let sw = GetSystemMetrics(SM_CXSCREEN);
            let sh = GetSystemMetrics(SM_CYSCREEN);
            let hwnd = CreateWindowExW(
                WS_EX_APPWINDOW | WS_EX_TOPMOST,
                cls,
                w!("Launching Flux Rec"),
                WS_POPUP | WS_VISIBLE,
                (sw - SPLASH_W) / 2,
                (sh - SPLASH_H) / 2,
                SPLASH_W,
                SPLASH_H,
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

            let rgn = CreateRoundRectRgn(0, 0, SPLASH_W + 1, SPLASH_H + 1, 24, 24);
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

    unsafe fn fill_rect(hdc: HDC, r: &RECT, color: COLORREF) -> Silent {
        let br = CreateSolidBrush(color);
        if br.is_invalid() {
            return Err(());
        }
        FillRect(hdc, r, br);
        DeleteObject(br);
        Ok(())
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
        let mut wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let font = cached_font(size.max(12), bold);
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
        let fmt = DT_WORDBREAK | DT_NOPREFIX | if center { DT_CENTER } else { DT_LEFT };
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

    /// Vertical gradient fill.
    unsafe fn fill_gradient(hdc: HDC, r: &RECT, top: COLORREF, bot: COLORREF) -> Silent {
        let h = (r.bottom - r.top).max(1);
        // Extract RGB (COLORREF is 0x00BBGGRR).
        let tr = (top.0 & 0xFF) as i32;
        let tg = ((top.0 >> 8) & 0xFF) as i32;
        let tb = ((top.0 >> 16) & 0xFF) as i32;
        let br = (bot.0 & 0xFF) as i32;
        let bg = ((bot.0 >> 8) & 0xFF) as i32;
        let bb = ((bot.0 >> 16) & 0xFF) as i32;
        // Draw in strips of 4px for speed.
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
                    bottom: (y + 4).min(r.bottom),
                };
                FillRect(hdc, &strip, brush);
                DeleteObject(brush);
            }
            y += 4;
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

    unsafe fn draw_logo_bitmap(hdc: HDC, bitmap: HBITMAP, x: i32, y: i32, size: i32) -> Silent {
        if bitmap.is_invalid() || size <= 0 {
            return Err(());
        }
        let mem_dc = CreateCompatibleDC(hdc);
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
        let _ = AlphaBlend(hdc, x, y, size, size, mem_dc, 0, 0, 128, 128, blend);
        SelectObject(mem_dc, old);
        crate::gui_aa::release_surface(mem_dc);
        let _ = DeleteDC(mem_dc);
        Ok(())
    }

    /// Decode an embedded JPEG to an HBITMAP (32-bit). Returns invalid on failure.
    unsafe fn jpeg_to_bitmap(jpeg_bytes: &[u8], target_w: i32, target_h: i32) -> HBITMAP {
        let img = match image::load_from_memory_with_format(jpeg_bytes, image::ImageFormat::Jpeg) {
            Ok(i) => i.to_rgba8(),
            Err(_) => return HBITMAP(std::ptr::null_mut()),
        };
        rgba_to_bitmap(&img, target_w, target_h)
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
        // Scale to target.
        let scaled = image::imageops::resize(
            img,
            target_w as u32,
            target_h as u32,
            image::imageops::FilterType::Triangle,
        );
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
        let white = COLORREF(0x00FFFFFF);
        let pen = CreatePen(PS_SOLID, (size / 18).max(1), white);
        if pen.is_invalid() {
            return Err(());
        }
        let old = SelectObject(hdc, pen);
        let old_brush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
        let s = size as f32;
        let px = |fx: f32| x + (s * fx) as i32;
        let py = |fy: f32| y + (s * fy) as i32;
        let face = RECT {
            left: px(0.22),
            top: py(0.19),
            right: px(0.78),
            bottom: py(0.81),
        };
        let _ = RoundRect(
            hdc,
            face.left,
            face.top,
            face.right,
            face.bottom,
            (size / 5).max(3),
            (size / 5).max(3),
        );

        let white_brush = CreateSolidBrush(white);
        if !white_brush.is_invalid() {
            let previous_brush = SelectObject(hdc, white_brush);
            let eye = (size / 11).max(2);
            let _ = Ellipse(hdc, px(0.36), py(0.36), px(0.36) + eye, py(0.36) + eye);
            let _ = Ellipse(hdc, px(0.59), py(0.36), px(0.59) + eye, py(0.36) + eye);
            let _ = SelectObject(hdc, previous_brush);
            let _ = DeleteObject(white_brush);
        }

        // A short, rounded U-shaped smile made from simple line segments.
        MoveToEx(hdc, px(0.36), py(0.55), None);
        LineTo(hdc, px(0.41), py(0.63));
        LineTo(hdc, px(0.49), py(0.67));
        LineTo(hdc, px(0.57), py(0.63));
        LineTo(hdc, px(0.63), py(0.55));
        SelectObject(hdc, old_brush);
        SelectObject(hdc, old);
        DeleteObject(pen);
        Ok(())
    }

    // ------------------------------------------------------------------
    // Layout: compute button rects.
    // ------------------------------------------------------------------
    fn compute_rects(win_w: i32, win_h: i32) -> Rects {
        let content_x = content_left(win_w) + 2;
        let content_right = win_w - 42;
        let content_w = (content_right - content_x).max(420);
        let nav_left = 14;
        let nav_right = SIDE_W - 14;
        let nav_item_h = 50;
        let nav_gap = 8;
        let nav_top = TITLE_H + 92;
        // v1.0.99: the Store hero and Library card are full-width artwork with
        // the primary action anchored bottom-left on the art.
        let hero_top = TITLE_H + 4;
        let hero_bottom = hero_top + ((win_h - TITLE_H) * 58 / 100).clamp(330, 500);
        let hero_play_w = 236;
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
            SCREENSHOTS.len(),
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
            let top = nav_top + row * (nav_item_h + nav_gap);
            RECT {
                left: nav_left,
                top,
                right: nav_right,
                bottom: top + nav_item_h,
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
                right: content_x + 36 + hero_play_w + 12 + 176,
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

    fn hit_test(rects: &Rects, view: View, x: i32, y: i32, carousel_count: usize) -> Hot {
        if pt_in(&rects.close, x, y) {
            return Hot::Close;
        }
        if pt_in(&rects.minimize, x, y) {
            return Hot::Minimize;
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
                for (index, thumbnail) in
                    carousel_thumbnail_rects(&rects.carousel, carousel_count).iter().enumerate()
                {
                    if pt_in(thumbnail, x, y) {
                        return Hot::CarouselSelect(index);
                    }
                }
                if pt_in(&rects.carousel_prev, x, y) {
                    return Hot::CarouselPrev;
                }
                if pt_in(&rects.carousel_next, x, y) {
                    return Hot::CarouselNext;
                }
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
        let wash = RECT { left: SIDE_W, top: 0, right: paint_w, bottom: 320 };
        let _ = crate::gui_aa::gradient_v(hdc, &wash, p.accent_soft, 70, p.bg, 0);
        let glow_r = 280;
        let _ = crate::gui_aa::ellipse_fill(
            hdc,
            paint_w - glow_r,
            -glow_r,
            paint_w + glow_r / 2,
            glow_r / 2 + 120,
            p.accent,
            16,
        );

        // Floating navigation rail with rounded corners and a soft shadow.
        let rail = RECT { left: 12, top: 12, right: SIDE_W - 12, bottom: paint_h - 12 };
        let rail_shadow = RECT { left: rail.left + 2, top: rail.top + 5, right: rail.right + 4, bottom: rail.bottom + 6 };
        let _ = crate::gui_aa::round_fill(hdc, &rail_shadow, 26, p.shadow, 90);
        round_rect_path(hdc, &rail, 26, p.bg_side)?;
        let _ = crate::gui_aa::round_outline(hdc, &rail, 26, p.accent, 44);
        if draw_logo_bitmap(hdc, logo, 28, 24, 46).is_err() {
            draw_text(hdc, "RT", 28, 34, 46, 26, p.accent, 17, true, true)?;
        }
        draw_text(hdc, "Ripo Team", 84, 24, SIDE_W - 100, 24, p.nav_text, 17, true, false)?;
        draw_text(hdc, "", 85, 49, SIDE_W - 100, 16, p.accent, 10, true, false)?;
        let brand_line = RECT { left: 26, top: 82, right: SIDE_W - 26, bottom: 84 };
        fill_gradient(hdc, &brand_line, p.accent, p.game_accent)?;
        Ok(())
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
            st.back_bmp = CreateCompatibleBitmap(hdc, paint_w, paint_h);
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
                st.chrome_bmp = CreateCompatibleBitmap(hdc, paint_w, paint_h);
                if !st.chrome_bmp.is_invalid() {
                    let _ = SelectObject(st.chrome_mem, st.chrome_bmp);
                    if render_chrome(st.chrome_mem, paint_w, paint_h, st.team_logo_bitmap, p).is_ok() {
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
        if chrome_ready {
            let _ = BitBlt(mem, 0, 0, paint_w, paint_h, st.chrome_mem, 0, 0, SRCCOPY);
        } else {
            let _ = render_chrome(mem, paint_w, paint_h, st.team_logo_bitmap, p);
        }
        if !matches!(st.view, View::Welcome | View::Onboarding) {
            draw_text(mem, "NAVIGATION", 30, TITLE_H + 58, SIDE_W - 60, 16, p.nav_text_dim, 10, true, false)?;
            for (rect, label, active, hot) in [
                (&rects.nav_store, "Store", matches!(st.view, View::Store | View::Detail), Hot::NavStore),
                (&rects.nav_library, "Library", st.view == View::Library, Hot::NavLibrary),
                (&rects.nav_downloads, "Downloads", st.view == View::Downloads, Hot::NavDownloads),
                (&rects.nav_account, "Account", st.view == View::Account, Hot::NavAccount),
                (&rects.nav_settings, "Settings", st.view == View::Settings, Hot::NavSettings),
            ] {
                draw_nav(mem, rect, label, active, st.hover == hot, p, st.anim_t)?;
            }
        } else {
            draw_text(mem, "WELCOME", 30, TITLE_H + 58, SIDE_W - 60, 16, p.nav_text_dim, 10, true, false)?;
            draw_text(
                mem,
                "Your games, installs and updates in one calm place.",
                30,
                TITLE_H + 82,
                SIDE_W - 64,
                54,
                p.nav_text_dim,
                12,
                false,
                false,
            )?;
        }

        // Rail footer: frosted game-state card with a live pulse.
        let game_state = if st.install_required {
            "Flux Rec not installed"
        } else if st.update_available {
            "Update ready"
        } else if st.checking {
            "Checking for updates"
        } else if !st.check_error.is_empty() {
            "Update check will retry"
        } else {
            "Flux Rec ready"
        };
        let rail_card = RECT { left: 24, top: paint_h - 104, right: SIDE_W - 24, bottom: paint_h - 28 };
        let _ = crate::gui_aa::round_fill(mem, &rail_card, 18, p.nav_card, 230);
        let _ = crate::gui_aa::round_outline(mem, &rail_card, 18, p.accent, 70);
        draw_status_pulse(
            mem,
            rail_card.left + 22,
            rail_card.top + 24,
            st.anim_t,
            if st.update_available || st.install_required { p.accent } else if st.check_error.is_empty() { p.success } else { p.nav_text_dim },
        )?;
        draw_text_ellipsis(mem, game_state, rail_card.left + 38, rail_card.top + 13, rail_card.right - rail_card.left - 50, 24, p.nav_text, 12)?;
        draw_text(
            mem,
            &format!("v{}  ·  auto-updates on", st.version.trim_start_matches('v')),
            rail_card.left + 18,
            rail_card.top + 42,
            rail_card.right - rail_card.left - 30,
            18,
            p.nav_text_dim,
            11,
            false,
            false,
        )?;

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

        // Compact, truthful update status chip beside the window buttons.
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
        if paint_w >= 1180 && !matches!(st.view, View::Welcome | View::Onboarding) {
            let top_status = RECT { left: paint_w - 340, top: 18, right: paint_w - 116, bottom: 54 };
            let attention = st.update_available || st.install_required;
            let _ = crate::gui_aa::round_fill(mem, &top_status, 18, if attention { p.accent_soft } else { p.bg_card }, 255);
            round_rect_outline(mem, &top_status, 18, if attention { p.accent } else { p.border })?;
            draw_status_pulse(mem, top_status.left + 22, top_status.top + 18, st.anim_t, if attention { p.accent } else if st.check_error.is_empty() { p.success } else { p.text_dim })?;
            draw_text_ellipsis(mem, live_label, top_status.left + 38, top_status.top + 8, top_status.right - top_status.left - 50, 22, if attention { p.accent_dark } else { p.text }, 12)?;
        }

        // Page-change sweep: a blue streak glides across the top edge.
        if st.view_age < 5 {
            let total = (paint_w - SIDE_W - 36).max(1);
            let frac = (5 - st.view_age.min(5)) as f32 / 5.0;
            let sweep_w = (total as f32 * (1.0 - frac * frac)) as i32;
            let sweep = RECT { left: SIDE_W + 20, top: 0, right: SIDE_W + 20 + sweep_w.max(1), bottom: 3 };
            fill_gradient(mem, &sweep, p.accent, p.game_accent)?;
        }

        // Content.
        match st.view {
            View::Welcome => draw_welcome_view(mem, st, &rects, p)?,
            View::Onboarding => draw_onboarding_view(mem, st, &rects, p)?,
            View::Store => draw_store_view(mem, st, &rects, p)?,
            View::Library => draw_library_installed(mem, st, &rects, p)?,
            View::Downloads => draw_downloads_view(mem, st, &rects, p)?,
            View::Detail => draw_detail_view(mem, st, &rects, p)?,
            View::Account => draw_account_view(mem, st, &rects, p)?,
            View::Settings => draw_settings_console(mem, st, &rects, p)?,
            View::Working => draw_working_view(mem, st, &rects, p)?,
        }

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
        tick: u32,
    ) -> Silent {
        let h = r.bottom - r.top;
        if active {
            let _ = crate::gui_aa::round_fill(hdc, r, 16, p.nav_card, 255);
            let _ = crate::gui_aa::round_outline(hdc, r, 16, p.accent, 95);
            let pulse = (160u32 + (tick % 20) * 4).min(235) as u8;
            let marker = RECT { left: r.left + 4, top: r.top + 12, right: r.left + 8, bottom: r.bottom - 12 };
            if !crate::gui_aa::round_fill(hdc, &marker, 2, p.accent, pulse) {
                round_rect_path(hdc, &marker, 2, p.accent)?;
            }
        } else if hover {
            lets_fallback(hdc, r, p)?;
        }
        let tile = RECT {
            left: r.left + 18,
            top: r.top + (h - 30) / 2,
            right: r.left + 48,
            bottom: r.top + (h - 30) / 2 + 30,
        };
        let tile_alpha = if active { 60 } else if hover { 28 } else { 0 };
        if tile_alpha > 0 {
            let _ = crate::gui_aa::round_fill(hdc, &tile, 10, p.accent, tile_alpha);
        }
        let icon_color = if active { p.accent } else if hover { p.nav_text } else { p.nav_text_dim };
        draw_nav_icon(hdc, label, tile.left + 5, tile.top + 5, icon_color)?;
        draw_text(
            hdc,
            label,
            r.left + 60,
            r.top + (h - 22) / 2,
            r.right - r.left - 68,
            22,
            if active || hover { p.nav_text } else { p.nav_text_dim },
            14,
            active,
            false,
        )?;
        Ok(())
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
        // Two-step soft shadow, then the card and a hairline edge.
        let sh_far = RECT { left: r.left - 2, top: r.top + 6, right: r.right + 2, bottom: r.bottom + 8 };
        let _ = crate::gui_aa::round_fill(hdc, &sh_far, radius + 2, p.shadow, 55);
        let sh_near = RECT { left: r.left, top: r.top + 2, right: r.right, bottom: r.bottom + 3 };
        let _ = crate::gui_aa::round_fill(hdc, &sh_near, radius, p.shadow, 120);
        round_rect_path(hdc, r, radius, p.bg_card)?;
        round_rect_outline(hdc, r, radius, p.border)?;
        // Blue accent line that fades across the top edge.
        let hi = RECT { left: r.left + radius / 2, top: r.top, right: r.right - radius / 2, bottom: r.top + 1 };
        let _ = crate::gui_aa::gradient_h(hdc, &hi, p.accent, 55, p.accent, 0);
        Ok(())
    }

    unsafe fn draw_pill(hdc: HDC, r: &RECT, label: &str, bg: COLORREF, fg: COLORREF) -> Silent {
        round_rect_path(hdc, r, r.bottom - r.top, bg)?;
        draw_text_centered_line(hdc, label, r, fg, 11, true)
    }

    /// Single centered line inside `r` (vertically centered too).
    unsafe fn draw_text_centered_line(hdc: HDC, text: &str, r: &RECT, color: COLORREF, size: i32, bold: bool) -> Silent {
        let mut wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let font = cached_font(size.max(12), bold);
        if font.is_invalid() {
            return Err(());
        }
        let old = SelectObject(hdc, font);
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, color);
        let mut rc = *r;
        DrawTextW(hdc, &mut wide, &mut rc, DT_SINGLELINE | DT_VCENTER | DT_CENTER | DT_END_ELLIPSIS | DT_NOPREFIX);
        SelectObject(hdc, old);
        Ok(())
    }

    unsafe fn text_px_width(hdc: HDC, text: &str, size: i32, bold: bool) -> i32 {
        let font = cached_font(size.max(12), bold);
        if font.is_invalid() {
            return 0;
        }
        let old = SelectObject(hdc, font);
        let wide: Vec<u16> = text.encode_utf16().collect();
        let mut sz = SIZE::default();
        let _ = GetTextExtentPoint32W(hdc, &wide, &mut sz);
        SelectObject(hdc, old);
        sz.cx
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
        let radius = ((r.bottom - r.top) / 4).clamp(10, 16);
        if primary {
            if hover {
                let glow = RECT { left: r.left - 2, top: r.top - 2, right: r.right + 2, bottom: r.bottom + 2 };
                let _ = crate::gui_aa::round_fill(hdc, &glow, radius + 2, p.accent, 50);
            }
            round_rect_path(hdc, r, radius, if hover { p.accent } else { p.accent_dark })?;
            let hi = RECT { left: r.left + radius, top: r.top + 1, right: r.right - radius, bottom: r.top + 2 };
            let _ = crate::gui_aa::round_fill(hdc, &hi, 1, COLORREF(0x00FFFFFF), 60);
        } else {
            let _ = crate::gui_aa::round_fill(hdc, r, radius, if hover { p.accent_soft } else { p.bg_alt }, 255);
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
        let radius = (r.bottom - r.top) / 2;
        if hover {
            let glow = RECT { left: r.left - 5, top: r.top - 5, right: r.right + 5, bottom: r.bottom + 5 };
            let _ = crate::gui_aa::round_fill(hdc, &glow, radius + 5, p.accent, 58);
        }
        let shadow = RECT { left: r.left, top: r.top + 5, right: r.right, bottom: r.bottom + 7 };
        let _ = crate::gui_aa::round_fill(hdc, &shadow, radius, p.shadow, 90);
        round_rect_path(hdc, r, radius, if hover { p.accent } else { p.accent_dark })?;
        let hi = RECT { left: r.left + radius / 2, top: r.top + 1, right: r.right - radius / 2, bottom: r.top + 2 };
        let _ = crate::gui_aa::round_fill(hdc, &hi, 1, COLORREF(0x00FFFFFF), 75);

        let size = 17;
        let text_w = text_px_width(hdc, label, size, true);
        let badge = 30;
        let gap = 12;
        let total = badge + gap + text_w;
        let start = (r.left + r.right) / 2 - total / 2;
        let cy = (r.top + r.bottom) / 2;
        let circle = RECT { left: start, top: cy - badge / 2, right: start + badge, bottom: cy + badge / 2 };
        round_rect_path(hdc, &circle, badge / 2, COLORREF(0x00FFFFFF))?;
        let icon_ok = if label.to_lowercase().contains("install") {
            let stem = RECT { left: start + 13, top: cy - 8, right: start + 17, bottom: cy + 2 };
            let mut ok = crate::gui_aa::round_fill(hdc, &stem, 2, p.accent, 255);
            ok = ok
                && crate::gui_aa::polygon_fill(
                    hdc,
                    &[
                        (start as f32 + 9.0, cy as f32 + 1.0),
                        (start as f32 + 21.0, cy as f32 + 1.0),
                        (start as f32 + 15.0, cy as f32 + 9.0),
                    ],
                    p.accent,
                    255,
                );
            ok
        } else {
            crate::gui_aa::polygon_fill(
                hdc,
                &[
                    (start as f32 + 12.0, cy as f32 - 7.0),
                    (start as f32 + 21.0, cy as f32),
                    (start as f32 + 12.0, cy as f32 + 7.0),
                ],
                p.accent,
                255,
            )
        };
        if !icon_ok {
            draw_text(
                hdc,
                if label.to_lowercase().contains("install") { "⬇" } else { "▶" },
                start + 4,
                cy - 10,
                24,
                20,
                p.accent,
                12,
                false,
                true,
            )?;
        }
        let text_r = RECT { left: start + badge + gap, top: r.top, right: r.right - 12, bottom: r.bottom };
        let mut wide: Vec<u16> = label.encode_utf16().chain(std::iter::once(0)).collect();
        let font = cached_font(size, true);
        if font.is_invalid() {
            return Err(());
        }
        let old = SelectObject(hdc, font);
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, COLORREF(0x00FFFFFF));
        let mut rc = text_r;
        DrawTextW(hdc, &mut wide, &mut rc, DT_SINGLELINE | DT_VCENTER | DT_LEFT | DT_NOPREFIX);
        SelectObject(hdc, old);
        Ok(())
    }

    /// Secondary button that sits on top of artwork (translucent glass).
    unsafe fn draw_glass_button(hdc: HDC, r: &RECT, label: &str, hover: bool) -> Silent {
        let radius = (r.bottom - r.top) / 2;
        if !crate::gui_aa::round_fill(hdc, r, radius, COLORREF(0x00FFFFFF), if hover { 72 } else { 38 }) {
            round_rect_path(hdc, r, radius, COLORREF(0x00463A30))?;
        }
        let _ = crate::gui_aa::round_outline(hdc, r, radius, COLORREF(0x00FFFFFF), if hover { 130 } else { 76 });
        draw_text_centered_line(hdc, label, r, COLORREF(0x00FFFFFF), 14, true)
    }

    /// Readability scrim over artwork: transparent at the top, dark at the bottom.
    unsafe fn draw_art_scrim(hdc: HDC, r: &RECT, strength: u8) -> Silent {
        if crate::gui_aa::gradient_v(hdc, r, COLORREF(0x000E0A07), 0, COLORREF(0x000E0A07), strength) {
            return Ok(());
        }
        fill_gradient(hdc, r, COLORREF(0x00382B20), COLORREF(0x00180F09))
    }

    unsafe fn draw_status_pulse(hdc: HDC, x: i32, y: i32, tick: u32, color: COLORREF) -> Silent {
        let phase = (tick % 24) as i32;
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

    /// Cover a media frame with one of the embedded 16:9 game screenshots.
    unsafe fn draw_gallery_image(hdc: HDC, st: &State, index: usize, frame: &RECT, p: &Palette) -> Silent {
        let width = frame.right - frame.left;
        let height = frame.bottom - frame.top;
        if width <= 0 || height <= 0 || st.carousel_bitmaps.is_empty() {
            return fill_gradient(hdc, frame, p.banner_top, p.banner_bot);
        }
        let bitmap = st.carousel_bitmaps[index % st.carousel_bitmaps.len()];
        if bitmap.is_invalid() {
            return fill_gradient(hdc, frame, p.banner_top, p.banner_bot);
        }
        let mem = CreateCompatibleDC(hdc);
        if mem.is_invalid() {
            return fill_gradient(hdc, frame, p.banner_top, p.banner_bot);
        }
        let old = SelectObject(mem, bitmap);
        let source_ratio = 16.0f32 / 9.0;
        let target_ratio = width as f32 / height as f32;
        let (sx, sy, sw, sh) = if target_ratio > source_ratio {
            let crop_h = (640.0 / target_ratio) as i32;
            (0, (360 - crop_h) / 2, 640, crop_h)
        } else {
            let crop_w = (360.0 * target_ratio) as i32;
            ((640 - crop_w) / 2, 0, crop_w, 360)
        };
        let old_mode = SetStretchBltMode(hdc, HALFTONE);
        let _ = StretchBlt(hdc, frame.left, frame.top, width, height, mem, sx, sy, sw.max(1), sh.max(1), SRCCOPY);
        if old_mode != 0 {
            let _ = SetStretchBltMode(hdc, STRETCH_BLT_MODE(old_mode));
        }
        let _ = SelectObject(mem, old);
        crate::gui_aa::release_surface(mem);
        let _ = DeleteDC(mem);
        Ok(())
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

        draw_gallery_image(hdc, st, 0, &art, p)?;
        let overlay = RECT { left: art.left, top: art.bottom - 230, right: art.right, bottom: art.bottom };
        draw_art_scrim(hdc, &overlay, 215)?;
        let _ = crate::gui_aa::round_corners_mask(hdc, &art, 24, p.bg);
        let feature = RECT { left: art.left + 24, top: art.top + 24, right: art.left + 190, bottom: art.top + 54 };
        draw_pill(hdc, &feature, "WELCOME", p.game_accent, COLORREF(0x00FFFFFF))?;
        if draw_logo_bitmap(hdc, st.logo_bitmap, art.left + 28, art.bottom - 151, 68).is_err() {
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

        draw_gallery_image(hdc, st, 4, &art, p)?;
        let overlay = RECT { left: art.left, top: art.bottom - 225, right: art.right, bottom: art.bottom };
        draw_art_scrim(hdc, &overlay, 215)?;
        let _ = crate::gui_aa::round_corners_mask(hdc, &art, 24, p.bg);
        let step = RECT { left: art.left + 24, top: art.top + 24, right: art.left + 152, bottom: art.top + 54 };
        draw_pill(hdc, &step, "", p.game_accent, COLORREF(0x00FFFFFF))?;
        if draw_logo_bitmap(hdc, st.logo_bitmap, art.left + 28, art.bottom - 149, 66).is_err() {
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
            draw_text(hdc, "Account", content_left(st.win_w) + 2, 18, 360, 40, p.text, 30, true, false)?;
            draw_text(hdc, "Sign in, create a Flux account or link your game profile.", left, TITLE_H + 26, right - left, 22, p.text_dim, 14, false, false)?;
        }

        let account_card = RECT { left, top, right: middle - 12, bottom: st.win_h - 34 };
        draw_surface(hdc, &account_card, p, 18)?;
        if draw_logo_bitmap(hdc, st.team_logo_bitmap, account_card.left + 24, account_card.top + 24, 62).is_err() {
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
        draw_text(hdc, "Store", content_x, 18, 360, 40, p.text, 30, true, false)?;

        // Full-bleed hero artwork, darkened on the left and bottom so the
        // title, status and actions stay readable over any screenshot.
        draw_gallery_image(hdc, st, st.carousel_idx, hero, p)?;
        let scrim_w = ((content_w * 64) / 100).max(440);
        let left_scrim = RECT { left: hero.left, top: hero.top, right: hero.left + scrim_w, bottom: hero.bottom };
        let _ = crate::gui_aa::gradient_h(hdc, &left_scrim, COLORREF(0x000E0A07), 225, COLORREF(0x000E0A07), 0);
        let bottom_scrim = RECT { left: hero.left, top: hero.bottom - 230, right: hero.right, bottom: hero.bottom };
        draw_art_scrim(hdc, &bottom_scrim, 200)?;
        // Moving blue sheen over the key art.
        let span = (content_w + 360).max(1);
        let sweep = ((st.anim_t as i32).wrapping_mul(26) % span) - 180;
        let sheen = RECT { left: hero.left + sweep, top: hero.top, right: hero.left + sweep + 180, bottom: hero.bottom };
        let _ = crate::gui_aa::gradient_h(hdc, &sheen, COLORREF(0x00FFFFFF), 0, COLORREF(0x00FFFFFF), 24);
        let _ = crate::gui_aa::round_corners_mask(hdc, hero, 26, p.bg);
        round_rect_outline(hdc, hero, 26, p.border)?;

        let x = hero.left + 36;
        let chip = RECT { left: x, top: hero.top + 30, right: x + 150, bottom: hero.top + 58 };
        draw_pill(hdc, &chip, "FEATURED GAME", p.accent, COLORREF(0x00FFFFFF))?;

        let play = &rects.play;
        let text_w = (scrim_w - 72).max(320);
        let logo_y = play.top - 176;
        if draw_logo_bitmap(hdc, st.logo_bitmap, x, logo_y, 58).is_err() {
            draw_logo(hdc, x, logo_y, 58, COLORREF(0x00FFFFFF))?;
        }
        draw_text(hdc, "FLUX REC", x + 74, logo_y + 4, text_w - 74, 52, COLORREF(0x00FFFFFF), 42, true, false)?;
        draw_text(
            hdc,
            "Meet friends, explore thousands of rooms and build your own.",
            x,
            logo_y + 70,
            text_w,
            24,
            COLORREF(0x00EFE8E2),
            16,
            false,
            false,
        )?;

        // Status + players row.
        let (status, dot) = if st.checking {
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
        let meta_y = logo_y + 108;
        let status_w = text_px_width(hdc, status, 12, true) + 64;
        let status_chip = RECT { left: x, top: meta_y, right: x + status_w, bottom: meta_y + 30 };
        draw_glass_pill(hdc, &status_chip, status, dot)?;
        let players = match (st.players, st.player_count_pending) {
            (Some(count), _) => format!("{count} players online"),
            (None, true) => "Checking who is online".to_string(),
            (None, false) => "Online count unavailable".to_string(),
        };
        let players_w = text_px_width(hdc, &players, 12, true) + 64;
        let players_chip = RECT { left: status_chip.right + 10, top: meta_y, right: status_chip.right + 10 + players_w, bottom: meta_y + 30 };
        draw_glass_pill(hdc, &players_chip, &players, p.success)?;

        let play_label = if st.install_required { "Install" } else if st.update_available { "Update & Play" } else { "Play" };
        draw_play_button(hdc, play, play_label, st.hover == Hot::Play, p)?;
        draw_glass_button(hdc, &rects.details, "Game details", st.hover == Hot::Details)?;

        // Download facts in a glass card on the right of wide heroes.
        if content_w >= 900 {
            let card = RECT { left: hero.right - 32 - 300, top: hero.bottom - 32 - 104, right: hero.right - 32, bottom: hero.bottom - 32 };
            if !crate::gui_aa::round_fill(hdc, &card, 18, COLORREF(0x00140F0B), 190) {
                round_rect_path(hdc, &card, 18, COLORREF(0x00140F0B))?;
            }
            let _ = crate::gui_aa::round_outline(hdc, &card, 18, COLORREF(0x00FFFFFF), 40);
            let (head, body) = if st.update_available {
                (
                    format!("Update {}", display_update_version(&st.update_version)),
                    st.update_size_bytes
                        .map(|bytes| format!("{} download · installs before launch", crate::progress::format_bytes(bytes)))
                        .unwrap_or_else(|| "Installs automatically before launch".to_string()),
                )
            } else if st.install_required {
                (
                    "Free download".to_string(),
                    format!("{} · Windows · multiplayer", crate::progress::format_bytes(crate::CLIENT_ZIP_SIZE)),
                )
            } else {
                ("Installed".to_string(), "Flux Rec 2026 build · Windows".to_string())
            };
            draw_text(hdc, "DOWNLOAD", card.left + 20, card.top + 16, 260, 16, COLORREF(0x00F9C063), 11, true, false)?;
            draw_text_ellipsis(hdc, &head, card.left + 20, card.top + 36, 262, 26, COLORREF(0x00FFFFFF), 18)?;
            draw_text_ellipsis(hdc, &body, card.left + 20, card.top + 66, 262, 20, COLORREF(0x00D9D2CC), 12)?;
        }

        // "Step inside" gallery row.
        let section_y = hero.bottom + 26;
        draw_text(hdc, "Step inside", content_x, section_y, 430, 28, p.text, 20, true, false)?;
        draw_text(hdc, "A first look at what is waiting in Flux Rec.", content_x + text_px_width(hdc, "Step inside", 20, true) + 16, section_y + 6, 520, 20, p.text_dim, 13, false, false)?;
        let gap = 16;
        let tile_w = (content_w - gap * 2) / 3;
        let tile_top = section_y + 42;
        let tile_h = (st.win_h - tile_top - 28).clamp(96, 210);
        let scenes = [
            (0usize, "Meet up", "Find a room and say hello"),
            (4usize, "Make", "Build a space of your own"),
            (5usize, "Play", "Jump into a game together"),
        ];
        for (i, (shot, title, sub)) in scenes.iter().enumerate() {
            let tx = content_x + i as i32 * (tile_w + gap);
            let tile = RECT { left: tx, top: tile_top, right: tx + tile_w, bottom: tile_top + tile_h };
            draw_gallery_image(hdc, st, *shot, &tile, p)?;
            let scrim = RECT { left: tile.left, top: tile.bottom - 90.min(tile_h), right: tile.right, bottom: tile.bottom };
            draw_art_scrim(hdc, &scrim, 220)?;
            let _ = crate::gui_aa::round_corners_mask(hdc, &tile, 18, p.bg);
            round_rect_outline(hdc, &tile, 18, p.border)?;
            draw_text(hdc, title, tile.left + 18, tile.bottom - 54, tile_w - 36, 24, COLORREF(0x00FFFFFF), 17, true, false)?;
            draw_text_ellipsis(hdc, sub, tile.left + 18, tile.bottom - 30, tile_w - 36, 18, COLORREF(0x00D9D2CC), 12)?;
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
        let banner_h = banner.bottom - banner.top;
        if !st.carousel_bitmaps.is_empty() {
            let hbmp = st.carousel_bitmaps[0];
            let mem_dc = CreateCompatibleDC(hdc);
            if !mem_dc.is_invalid() {
                let old = SelectObject(mem_dc, hbmp);
                let source_h = ((640 * banner_h) / banner_w).clamp(1, 360);
                let source_y = (360 - source_h) / 2;
                let _ = StretchBlt(
                    hdc,
                    banner.left,
                    banner.top,
                    banner_w,
                    banner_h,
                    mem_dc,
                    0,
                    source_y,
                    640,
                    source_h,
                    SRCCOPY,
                );
                let _ = SelectObject(mem_dc, old);
                crate::gui_aa::release_surface(mem_dc);
                let _ = DeleteDC(mem_dc);
            }
        } else {
            fill_gradient(hdc, &banner, p.banner_top, p.banner_bot)?;
        }
        // Solid brand bars keep the title readable over varied screenshots.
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
                "Screenshots and overview",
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
        draw_text(hdc, "Library", card.left, 18, 360, 40, p.text, 30, true, false)?;

        // The single game leads the page as one large artwork card.
        draw_gallery_image(hdc, st, st.carousel_idx, card, p)?;
        let scrim_w = (((card.right - card.left) * 62) / 100).max(440);
        let left_scrim = RECT { left: card.left, top: card.top, right: card.left + scrim_w, bottom: card.bottom };
        let _ = crate::gui_aa::gradient_h(hdc, &left_scrim, COLORREF(0x000E0A07), 220, COLORREF(0x000E0A07), 0);
        let lower_scrim = RECT { left: card.left, top: card.bottom - 240, right: card.right, bottom: card.bottom };
        draw_art_scrim(hdc, &lower_scrim, 210)?;
        let _ = crate::gui_aa::round_corners_mask(hdc, card, 26, p.bg);
        round_rect_outline(hdc, card, 26, p.border)?;

        let x = card.left + 36;
        let tag = if st.install_required { "READY TO INSTALL" } else { "IN YOUR LIBRARY" };
        let tag_w = text_px_width(hdc, tag, 11, true) + 32;
        draw_pill(hdc, &RECT { left: x, top: card.top + 30, right: x + tag_w, bottom: card.top + 58 }, tag, p.accent, COLORREF(0x00FFFFFF))?;

        let play = &rects.library_play;
        let identity_y = play.top - 176;
        if draw_logo_bitmap(hdc, st.logo_bitmap, x, identity_y, 58).is_err() {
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
        let state_w = text_px_width(hdc, state, 12, true) + 64;
        let state_chip = RECT { left: x, top: meta_y, right: x + state_w, bottom: meta_y + 30 };
        draw_glass_pill(hdc, &state_chip, state, dot)?;
        let players = match (st.players, st.player_count_pending) {
            (Some(count), _) => format!("{count} online"),
            (None, true) => "Checking online".to_string(),
            (None, false) => "Online count unavailable".to_string(),
        };
        let players_w = text_px_width(hdc, &players, 12, true) + 64;
        draw_glass_pill(hdc, &RECT { left: state_chip.right + 10, top: meta_y, right: state_chip.right + 10 + players_w, bottom: meta_y + 30 }, &players, p.success)?;

        let play_label = if st.install_required { "Install" } else if st.update_available { "Update & Play" } else { "Play" };
        draw_play_button(hdc, play, play_label, st.hover == Hot::Play, p)?;
        if st.dev_visible() && !st.install_required {
            // v1.1.80: second library entry, same installed files, dev overlay.
            let dev = &rects.library_dev_play;
            draw_pill(hdc, &RECT { left: dev.left, top: dev.top - 36, right: dev.left + 150, bottom: dev.top - 8 }, "FLUX REC DEV", p.game_accent, COLORREF(0x00FFFFFF))?;
            draw_play_button(hdc, dev, "Play Flux Rec Dev", st.hover == Hot::DevPlay, p)?;
        }
        if !st.install_required {
            draw_glass_button(hdc, &rects.uninstall, if st.uninstall_armed { "Click again to uninstall" } else { "Uninstall" }, st.hover == Hot::Uninstall)?;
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

        // Banner (v1.0.9): screenshot background.
        let banner = RECT {
            left: card.left + 2,
            top: card.top + 2,
            right: card.right - 2,
            bottom: card.top + 190,
        };
        let banner_w = banner.right - banner.left;
        let banner_h = banner.bottom - banner.top;
        // Draw screenshot background (use first carousel image).
        if !st.carousel_bitmaps.is_empty() {
            let hbmp = st.carousel_bitmaps[0];
            let mem_dc = CreateCompatibleDC(hdc);
            if !mem_dc.is_invalid() {
                let old = SelectObject(mem_dc, hbmp);
                // Crop the 16:9 screenshot to fill the wide banner without
                // distorting the artwork.
                let source_h = ((640 * banner_h) / banner_w).clamp(1, 360);
                let source_y = (360 - source_h) / 2;
                let _ = StretchBlt(
                    hdc,
                    banner.left,
                    banner.top,
                    banner_w,
                    banner_h,
                    mem_dc,
                    0,
                    source_y,
                    640,
                    source_h,
                    SRCCOPY,
                );
                SelectObject(mem_dc, old);
                crate::gui_aa::release_surface(mem_dc);
                DeleteDC(mem_dc);
            }
        } else {
            fill_gradient(hdc, &banner, p.banner_top, p.banner_bot)?;
        }
        // Note: text drawn below uses shadow for readability on the screenshot.
        // Big logo on banner; fall back to a drawn mark if decoding failed.
        if draw_logo_bitmap(hdc, st.logo_bitmap, banner.left + 36, banner.top + 44, 96).is_err() {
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
        let idx = if st.carousel_bitmaps.is_empty() { 0 } else { st.carousel_idx % st.carousel_bitmaps.len() };
        draw_gallery_image(hdc, st, idx, car, p)?;
        let media_footer = RECT { left: car.left, top: car.bottom - 48, right: car.right, bottom: car.bottom };
        draw_art_scrim(hdc, &media_footer, 215)?;
        let screen_title = RECT { left: car.left + 18, top: car.bottom - 37, right: car.left + 280, bottom: car.bottom - 10 };
        draw_pill(hdc, &screen_title, "Flux Rec", p.game_accent, COLORREF(0x00FFFFFF))?;
        draw_text_ellipsis(hdc, SCREENSHOT_NAMES.get(idx).copied().unwrap_or("Flux Rec"), car.left + 304, car.bottom - 38, car.right - car.left - 330, 22, COLORREF(0x00FFFFFF), 11)?;
        round_rect_outline(hdc, car, 14, p.border)?;

        for (r, label, hot) in [
            (&rects.carousel_prev, "‹", Hot::CarouselPrev),
            (&rects.carousel_next, "›", Hot::CarouselNext),
        ] {
            round_rect_path(hdc, r, 20, if st.hover == hot { p.accent } else { p.bg_card })?;
            round_rect_outline(hdc, r, 20, if st.hover == hot { p.accent } else { p.border })?;
            draw_text(hdc, label, r.left, r.top + 1, r.right - r.left, r.bottom - r.top, if st.hover == hot { COLORREF(0x00FFFFFF) } else { p.text }, 22, true, true)?;
        }
        let count = st.carousel_bitmaps.len();
        let thumbnails = carousel_thumbnail_rects(car, count);
        let thumb_h = thumbnails
            .first()
            .map(|thumb| thumb.bottom - thumb.top)
            .unwrap_or(0);
        let thumb_bottom = thumbnails
            .last()
            .map(|thumb| thumb.bottom)
            .unwrap_or(car.bottom + 19);
        for (i, thumb) in thumbnails.iter().enumerate() {
            draw_gallery_image(hdc, st, i, thumb, p)?;
            let outline = if i == idx {
                p.game_accent
            } else if st.hover == Hot::CarouselSelect(i) {
                p.accent
            } else {
                p.border
            };
            round_rect_outline(hdc, thumb, 7, outline)?;
        }
        let screenshot_name = SCREENSHOT_NAMES.get(idx).copied().unwrap_or("Game screenshot");
        let gallery_y = thumb_bottom + 11;
        let gallery_label = if count > 0 {
            format!("{}  ·  {} / {}", screenshot_name.to_uppercase(), idx + 1, count)
        } else {
            "NO SCREENSHOTS AVAILABLE".to_string()
        };
        draw_text(hdc, "SCREENSHOTS", car.left, gallery_y, 118, 18, p.game_accent, 9, true, false)?;
        draw_text_ellipsis(
            hdc,
            &gallery_label,
            car.left + 126,
            gallery_y,
            (car.right - car.left - 126).max(1),
            18,
            p.text_dim,
            9,
        )?;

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
            if draw_logo_bitmap(hdc, st.logo_bitmap, left, info.top + 48, 58).is_err() {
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
            if draw_logo_bitmap(hdc, st.logo_bitmap, logo_x, logo_y, 42).is_err() {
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
        draw_text(hdc, "Settings", left + 2, 18, 360, 40, p.text, 30, true, false)?;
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
        draw_card_header(hdc, &theme_card, "Look & feel", "01", p)?;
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
        draw_card_header(hdc, &install_card, "Install location", "02", p)?;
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
        draw_card_header(hdc, &tools_card, "Maintenance & updates", "03", p)?;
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

        let status = RECT {
            left: left + 20,
            top: tools_card.top + 112,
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
                fill_gradient(hdc, &fill, p.game_accent, p.accent)?;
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
        draw_text(hdc, "Downloads", card.left, 18, 360, 40, p.text, 30, true, false)?;
        draw_text(hdc, "Install activity · one place for Flux Rec setup and updates", card.left, TITLE_H + 38, card.right - card.left, 22, p.text_dim, 14, false, false)?;

        round_rect_path(hdc, card, 16, p.bg_card)?;
        round_rect_outline(hdc, card, 16, p.border)?;
        let art = RECT { left: card.left + 1, top: card.top + 1, right: card.left + 368, bottom: card.top + 208 };
        draw_gallery_image(hdc, st, 0, &art, p)?;
        let art_scrim = RECT { left: art.left, top: art.bottom - 58, right: art.right, bottom: art.bottom };
        fill_rect(hdc, &art_scrim, COLORREF(0x00221914))?;
        if draw_logo_bitmap(hdc, st.logo_bitmap, art.left + 14, art.bottom - 49, 38).is_err() {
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
            fill_gradient(hdc, &fill, p.accent, p.accent_dark)?;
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
        draw_gallery_image(hdc, st, st.carousel_idx, &art, p)?;
        let art_overlay = RECT { left: art.left, top: art.bottom - 220, right: art.right, bottom: art.bottom };
        draw_art_scrim(hdc, &art_overlay, 215)?;
        let _ = crate::gui_aa::round_corners_mask(hdc, &art, 26, p.bg);
        round_rect_outline(hdc, &art, 26, p.border)?;
        draw_pill(hdc, &RECT { left: art.left + 28, top: art.top + 28, right: art.left + 140, bottom: art.top + 56 }, "FLUX REC", p.accent, COLORREF(0x00FFFFFF))?;
        if draw_logo_bitmap(hdc, st.logo_bitmap, art.left + 28, art.bottom - 112, 56).is_err() {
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
                let _ = crate::gui_aa::gradient_h(hdc, &shine, p.game_accent, 0, COLORREF(0x00FFFFFF), 70);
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
        let mem = CreateCompatibleDC(hdc);
        if mem.is_invalid() {
            EndPaint(hwnd, &ps);
            return Err(());
        }
        let bmp = CreateCompatibleBitmap(hdc, SPLASH_W, SPLASH_H);
        if bmp.is_invalid() {
            crate::gui_aa::release_surface(mem);
            DeleteDC(mem);
            EndPaint(hwnd, &ps);
            return Err(());
        }
        let old = SelectObject(mem, bmp);
        let white = COLORREF(0x00FFFFFF);

        // In-game artwork fills the whole splash.
        let full = RECT { left: 0, top: 0, right: SPLASH_W, bottom: SPLASH_H };
        fill_gradient(mem, &full, p.banner_top, p.bg)?;
        if !st.art_bitmap.is_invalid() {
            let art_dc = CreateCompatibleDC(mem);
            if !art_dc.is_invalid() {
                let old_art = SelectObject(art_dc, st.art_bitmap);
                let _ = BitBlt(mem, 0, 0, SPLASH_W, SPLASH_H, art_dc, 0, 0, SRCCOPY);
                SelectObject(art_dc, old_art);
                crate::gui_aa::release_surface(art_dc);
                DeleteDC(art_dc);
            }
        }
        // Lower shade for readable identity/progress over the picture.
        let shade = RECT { left: 0, top: SPLASH_H - 170, right: SPLASH_W, bottom: SPLASH_H };
        let _ = crate::gui_aa::gradient_v(mem, &shade, COLORREF(0x000E0A07), 0, COLORREF(0x000E0A07), 235);

        // Flux Rec logo + name, lower-left.
        let base = SPLASH_H - 118;
        if draw_logo_bitmap(mem, st.logo_bitmap, 34, base - 34, 72).is_err() {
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

        BitBlt(hdc, 0, 0, SPLASH_W, SPLASH_H, mem, 0, 0, SRCCOPY);
        SelectObject(mem, old);
        DeleteObject(bmp);
        crate::gui_aa::release_surface(mem);
        DeleteDC(mem);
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
                    if st.view_age < 5 {
                        st.view_age = st.view_age.saturating_add(1);
                    }
                    // v1.1.71: decode one carousel screenshot per tick after
                    // the window is visible; keeps startup instant and spreads
                    // the JPEG work out on slow laptops.
                    let mut repaint = matches!(st.view, View::Working) || st.view_age < 5;
                    if st.carousel_next < SCREENSHOTS.len() {
                        let bmp = jpeg_to_bitmap(SCREENSHOTS[st.carousel_next], 640, 360);
                        st.carousel_next += 1;
                        if !bmp.is_invalid() {
                            st.carousel_bitmaps.push(bmp);
                            if matches!(st.view, View::Library | View::Detail) {
                                repaint = true;
                            }
                        }
                    }
                    // Only animated views repaint continuously. The Store and the
                    // other pages repaint on hover/click/state change, so a slow
                    // laptop is not drawing the whole window ten times a second
                    // while the user is just moving between pages.
                    if st.view == View::Library && !st.carousel_bitmaps.is_empty() {
                        st.carousel_tick += 1;
                        if st.carousel_tick >= 80 {
                            st.carousel_tick = 0;
                            st.carousel_idx = (st.carousel_idx + 1) % st.carousel_bitmaps.len();
                            repaint = true;
                        }
                    }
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
                if pt_in(&rects.close, pt.x, pt.y)
                    || pt_in(&rects.minimize, pt.x, pt.y)
                    || pt_in(&rects.nav_store, pt.x, pt.y)
                    || pt_in(&rects.nav_library, pt.x, pt.y)
                    || pt_in(&rects.nav_downloads, pt.x, pt.y)
                    || pt_in(&rects.nav_account, pt.x, pt.y)
                    || pt_in(&rects.nav_settings, pt.x, pt.y)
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
                    let x = (lparam.0 & 0xFFFF) as i16 as i32;
                    let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
                    let rects = compute_rects(st.win_w, st.win_h);
                    let mut hot = hit_test(&rects, st.view, x, y, st.carousel_bitmaps.len());
                    if hot == Hot::DevPlay && (!st.dev_visible() || st.install_required) {
                        hot = Hot::None;
                    }
                    if hot != st.hover {
                        st.hover = hot;
                        let _ = InvalidateRect(hwnd, None, false);
                    }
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
                    let x = (lparam.0 & 0xFFFF) as i16 as i32;
                    let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
                    let rects = compute_rects(st.win_w, st.win_h);
                    let hot = hit_test(&rects, st.view, x, y, st.carousel_bitmaps.len());
                    handle_click(hwnd, st, hot, &rects);
                }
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
                    // v1.0.4: free carousel bitmaps.
                    for hbmp in (*ptr).carousel_bitmaps.drain(..) {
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
        st.set_view(View::Working);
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
                if matches!(st.view, View::Library | View::Detail) && !st.carousel_bitmaps.is_empty() {
                    let n = st.carousel_bitmaps.len();
                    st.carousel_idx = (st.carousel_idx + n - 1) % n;
                    st.carousel_tick = 0;
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::CarouselNext => {
                if matches!(st.view, View::Library | View::Detail) && !st.carousel_bitmaps.is_empty() {
                    let n = st.carousel_bitmaps.len();
                    st.carousel_idx = (st.carousel_idx + 1) % n;
                    st.carousel_tick = 0;
                    let _ = InvalidateRect(hwnd, None, false);
                }
            }
            Hot::CarouselSelect(index) => {
                if st.view == View::Detail && index < st.carousel_bitmaps.len() {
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
                if !ptr.is_null() && !(*ptr).logo_bitmap.is_invalid() {
                    let _ = DeleteObject((*ptr).logo_bitmap);
                    (*ptr).logo_bitmap = HBITMAP(std::ptr::null_mut());
                }
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }
}

