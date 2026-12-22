//! v1.1.80: native sign in / sign up window for the launcher account.
//! Talks to the public auth worker through `devchannel::authenticate`. The
//! password is only held in the edit control and the request body; it is never
//! written to disk.

use std::cell::RefCell;
use std::ffi::c_void;
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, SetFocus};
use windows::Win32::UI::WindowsAndMessaging::*;

const ID_USER: i32 = 101;
const ID_PASS: i32 = 102;
const ID_CONFIRM: i32 = 103;
const ID_SWITCH: i32 = 105;
const ID_OK: i32 = 1; // IDOK: Enter
const ID_CANCEL: i32 = 2; // IDCANCEL: Esc

#[derive(Default)]
struct Dialog {
    done: bool,
    switch_mode: bool,
    signup: bool,
    result: Option<String>,
    user: HWND,
    pass: HWND,
    confirm: HWND,
    status: HWND,
}

thread_local! {
    static DIALOG: RefCell<Dialog> = RefCell::new(Dialog::default());
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn read_text(hwnd: HWND) -> String {
    let len = GetWindowTextLengthW(hwnd).max(0) as usize;
    let mut buf = vec![0u16; len + 1];
    let got = GetWindowTextW(hwnd, &mut buf).max(0) as usize;
    String::from_utf16_lossy(&buf[..got.min(len)])
}

unsafe fn set_status(text: &str) {
    let status = DIALOG.with(|d| d.borrow().status);
    let text = wide(text);
    let _ = SetWindowTextW(status, PCWSTR(text.as_ptr()));
    let _ = UpdateWindow(status);
}

/// Shows the dialog modally over `parent`. Returns the signed-in username.
pub fn run(parent: HWND, signup: bool) -> Option<String> {
    let mut signup = signup;
    loop {
        let (result, switch_mode) = unsafe { run_once(parent, signup) };
        if switch_mode {
            signup = !signup;
            continue;
        }
        return result;
    }
}

unsafe fn control(
    parent: HWND,
    class: PCWSTR,
    text: &str,
    style: WINDOW_STYLE,
    ex: WINDOW_EX_STYLE,
    rect: (i32, i32, i32, i32),
    id: i32,
    font: HGDIOBJ,
) -> HWND {
    let text = wide(text);
    let hwnd = CreateWindowExW(
        ex,
        class,
        PCWSTR(text.as_ptr()),
        WS_CHILD | WS_VISIBLE | style,
        rect.0,
        rect.1,
        rect.2,
        rect.3,
        parent,
        HMENU(id as isize as *mut c_void),
        GetModuleHandleW(None).ok().map(|m| HINSTANCE(m.0)).unwrap_or_default(),
        None,
    )
    .unwrap_or_default();
    let _ = SendMessageW(hwnd, WM_SETFONT, WPARAM(font.0 as usize), LPARAM(1));
    hwnd
}

unsafe fn run_once(parent: HWND, signup: bool) -> (Option<String>, bool) {
    DIALOG.with(|d| *d.borrow_mut() = Dialog { signup, ..Default::default() });
    let Ok(module) = GetModuleHandleW(None) else { return (None, false) };
    let hinst = HINSTANCE(module.0);
    let cls = w!("RipoTeamLauncherAuth");
    let wc = WNDCLASSW {
        lpfnWndProc: Some(wnd_proc),
        hInstance: hinst,
        hIcon: LoadIconW(hinst, PCWSTR(1usize as *const u16)).unwrap_or_default(),
        hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
        hbrBackground: GetSysColorBrush(COLOR_BTNFACE),
        lpszClassName: cls,
        ..Default::default()
    };
    let _ = RegisterClassW(&wc); // 0 on a second open (already registered) is fine

    let (w, h) = (400, if signup { 330 } else { 280 });
    let mut pr = RECT::default();
    let _ = GetWindowRect(parent, &mut pr);
    let x = pr.left + ((pr.right - pr.left) - w) / 2;
    let y = pr.top + ((pr.bottom - pr.top) - h) / 2;
    let title = wide(if signup { "Create your Flux Rec account" } else { "Sign in to Flux Rec" });
    let Ok(hwnd) = CreateWindowExW(
        WS_EX_DLGMODALFRAME,
        cls,
        PCWSTR(title.as_ptr()),
        WS_POPUP | WS_CAPTION | WS_SYSMENU,
        x,
        y,
        w,
        h,
        parent,
        None,
        hinst,
        None,
    ) else {
        return (None, false);
    };
    let font = GetStockObject(DEFAULT_GUI_FONT);
    let edit = w!("EDIT");
    let label = w!("STATIC");
    let button = w!("BUTTON");
    let tab = WS_TABSTOP;
    let edit_style = tab | WINDOW_STYLE(ES_AUTOHSCROLL as u32);
    let pass_style = edit_style | WINDOW_STYLE(ES_PASSWORD as u32);
    let mut row = 16;
    control(hwnd, label, "Username", WINDOW_STYLE(0), WINDOW_EX_STYLE(0), (20, row, 340, 18), -1, font);
    row += 20;
    let user = control(hwnd, edit, "", edit_style, WS_EX_CLIENTEDGE, (20, row, 344, 24), ID_USER, font);
    row += 34;
    control(hwnd, label, "Password", WINDOW_STYLE(0), WINDOW_EX_STYLE(0), (20, row, 340, 18), -1, font);
    row += 20;
    let pass = control(hwnd, edit, "", pass_style, WS_EX_CLIENTEDGE, (20, row, 344, 24), ID_PASS, font);
    row += 34;
    let mut confirm = HWND::default();
    if signup {
        control(hwnd, label, "Confirm password", WINDOW_STYLE(0), WINDOW_EX_STYLE(0), (20, row, 340, 18), -1, font);
        row += 20;
        confirm = control(hwnd, edit, "", pass_style, WS_EX_CLIENTEDGE, (20, row, 344, 24), ID_CONFIRM, font);
        row += 34;
    }
    let status = control(hwnd, label, "", WINDOW_STYLE(0), WINDOW_EX_STYLE(0), (20, row, 344, 34), -1, font);
    row += 40;
    let ok_label = if signup { "Create account" } else { "Sign in" };
    control(hwnd, button, ok_label, tab | WINDOW_STYLE(BS_DEFPUSHBUTTON as u32), WINDOW_EX_STYLE(0), (20, row, 130, 30), ID_OK, font);
    control(hwnd, button, "Cancel", tab, WINDOW_EX_STYLE(0), (160, row, 90, 30), ID_CANCEL, font);
    let switch_label = if signup { "I have an account" } else { "Create account" };
    control(hwnd, button, switch_label, tab, WINDOW_EX_STYLE(0), (260, row, 104, 30), ID_SWITCH, font);
    DIALOG.with(|d| {
        let mut d = d.borrow_mut();
        d.user = user;
        d.pass = pass;
        d.confirm = confirm;
        d.status = status;
    });

    let _ = EnableWindow(parent, BOOL::from(false));
    let _ = ShowWindow(hwnd, SW_SHOW);
    let _ = SetFocus(user);
    let mut msg = MSG::default();
    while !DIALOG.with(|d| d.borrow().done) {
        let ret = GetMessageW(&mut msg, None, 0, 0);
        if ret.0 == 0 {
            PostQuitMessage(msg.wParam.0 as i32);
            break;
        }
        if ret.0 == -1 {
            break;
        }
        if !IsDialogMessageW(hwnd, &msg).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    let _ = EnableWindow(parent, BOOL::from(true));
    if IsWindow(hwnd).as_bool() {
        let _ = DestroyWindow(hwnd);
    }
    let _ = SetForegroundWindow(parent);
    DIALOG.with(|d| {
        let mut d = d.borrow_mut();
        (d.result.take(), d.switch_mode)
    })
}

unsafe fn submit(hwnd: HWND) {
    let (user, pass, confirm, signup) = DIALOG.with(|d| {
        let d = d.borrow();
        (d.user, d.pass, d.confirm, d.signup)
    });
    let username = read_text(user);
    let password = read_text(pass);
    if signup && read_text(confirm) != password {
        set_status("The passwords do not match.");
        return;
    }
    set_status(if signup { "Creating your account…" } else { "Signing in…" });
    match crate::devchannel::authenticate(&username, &password, signup) {
        Ok(name) => {
            DIALOG.with(|d| {
                let mut d = d.borrow_mut();
                d.result = Some(name);
                d.done = true;
            });
            let _ = DestroyWindow(hwnd);
        }
        Err(message) => set_status(&message),
    }
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_COMMAND => {
            match (wparam.0 & 0xFFFF) as i32 {
                ID_OK => submit(hwnd),
                ID_CANCEL => {
                    DIALOG.with(|d| d.borrow_mut().done = true);
                    let _ = DestroyWindow(hwnd);
                }
                ID_SWITCH => {
                    DIALOG.with(|d| {
                        let mut d = d.borrow_mut();
                        d.switch_mode = true;
                        d.done = true;
                    });
                    let _ = DestroyWindow(hwnd);
                }
                _ => return DefWindowProcW(hwnd, msg, wparam, lparam),
            }
            LRESULT(0)
        }
        WM_CLOSE => {
            DIALOG.with(|d| d.borrow_mut().done = true);
            let _ = DestroyWindow(hwnd);
            LRESULT(0)
        }
        WM_DESTROY => {
            DIALOG.with(|d| d.borrow_mut().done = true);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}
