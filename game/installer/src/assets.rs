//! Branding assets for the Flux Rec installer GUI window.
//!
//! The logo is embedded at compile time as a 32-bit Windows BMP so the GUI
//! needs no runtime file lookup and no image-decoding dependency: hand the
//! bytes straight to `CreateDIBSection`/`StretchDIBits` (or an Image control).

/// The Flux Rec smile logo as a 256x256 32-bit (BGRA, BI_RGB) BMP byte slice.
///
/// Layout: 14-byte BITMAPFILEHEADER + 40-byte BITMAPINFOHEADER, then
/// bottom-up rows of BGRA pixels. The 4th byte of every pixel is a real
/// alpha channel (transparent background outside the smile mark).
pub static LOGO_BMP_BYTES: &[u8] = include_bytes!("../assets/logo.bmp");

/// The Flux Rec smile logo as a multi-size Windows `.ico` (16, 32, 48, 64,
/// 128, and 256 px; 32-bit PNG-compressed entries with alpha preserved),
/// generated from [`LOGO_BMP_BYTES`].
///
/// Written to disk by [`write_icon_ico`] so the shell can point a shortcut
/// at it via `IShellLinkW::SetIconLocation` — a `.ico` *file path* is
/// required there, an embedded byte slice is not enough.
pub static ICON_ICO_BYTES: &[u8] = include_bytes!("../assets/fluxrec.ico");

/// The exact Flux Rec winter snow logo (1024x1024, transparent PNG).
/// This is the owner-supplied master artwork, embedded byte-for-byte;
/// never substitute a redrawn or upscaled lookalike.
pub static FLUXREC_SNOW_LOGO_PNG: &[u8] = include_bytes!("../assets/fluxrec-snow-logo.png");

/// The Ripo Team mark used for the multi-game launcher shell and shortcut.
pub static RIPO_TEAM_LOGO_PNG: &[u8] = include_bytes!("../assets/ripo-team-logo.png");
pub static RIPO_TEAM_ICON_ICO_BYTES: &[u8] = include_bytes!("../assets/ripo-team.ico");

/// HQ Homestead room art (1920x1080 JPEG) for the setup window and
/// launch splash. Same embedded bytes the library hero uses
/// (`assets/art/homestead.jpg`, decoded from .b64 by build.rs);
/// room art, never an owner screenshot.
pub static GAME_ART_JPG: &[u8] = include_bytes!("../assets/art/homestead.jpg");

// No screenshot/slide art is embedded anywhere (owner order 2027-01-01).
// The former slide2-5.bmp screenshots were removed with their statics;
// surfaces paint the flat Flux-blue gradient + exact snow logo instead.

/// Write [`ICON_ICO_BYTES`] to `dest` (e.g. `<game dir>\fluxrec.ico`).
///
/// Overwrites any existing file. The caller should call this once per
/// install before assigning the path to a shortcut's icon location.
pub fn write_icon_ico(dest: &std::path::Path) -> std::io::Result<()> {
    std::fs::write(dest, ICON_ICO_BYTES)
}

/// Write the Ripo Team launcher icon for Windows shortcuts.
pub fn write_ripo_team_icon_ico(dest: &std::path::Path) -> std::io::Result<()> {
    std::fs::write(dest, RIPO_TEAM_ICON_ICO_BYTES)
}
