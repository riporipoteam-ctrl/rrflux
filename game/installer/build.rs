//! Windows resource embedding for FluxRec-Setup.exe.
//!
//! On Windows CI this embeds `ripo-team.ico` as the launcher's icon plus
//! version metadata (product name, file description, version), so the setup
//! file shows the Ripo Team mark in Explorer and its Properties dialog
//! instead of the default Rust placeholder.
//!
//! On any non-Windows host/target this is a silent no-op, so `cargo check`
//! / `cargo test` keep passing on Linux. A resource-compiler failure never
//! fails the build: the installer must compile even if the icon cannot be
//! embedded.

/// Launcher media assets (menu loop, SFX ticks, snow logo, owner photos)
/// are committed as base64 text (`assets/**/*.b64`) because the push route
/// available for this repo is text-only. Decode them back to the exact
/// binary files `include_bytes!` expects, on every platform, before the
/// crate compiles. Decoded files are gitignored build artifacts; the .b64
/// files are the source of truth.
fn decode_b64_assets() {
    const ASSETS: &[&str] = &[
        "assets/flux-menu-loop.wav",
        "assets/fluxrec-snow-logo.png",
        "assets/owner/avatar.jpg",
        "assets/owner/boombox-dorm.jpg",
        "assets/owner/buggy.jpg",
        "assets/owner/dorm-robot.jpg",
        "assets/owner/knight.jpg",
        "assets/owner/paintball-field.jpg",
        "assets/owner/quest-trophy.jpg",
        "assets/owner/recroom-sign.jpg",
        "assets/owner/stage.jpg",
        "assets/owner/welcome.jpg",
        "assets/sfx-back.wav",
        "assets/sfx-hover.wav",
        "assets/sfx-hub.wav",
        "assets/sfx-select.wav",
        "assets/sfx-toggle-off.wav",
        "assets/sfx-toggle-on.wav",
    ];
    fn val(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    for rel in ASSETS {
        // Single `{rel}.b64`, or `{rel}.b64.1`, `.2`, ... parts for large
        // assets (push request size limits).
        let mut text = String::new();
        if let Ok(single) = std::fs::read_to_string(format!("{rel}.b64")) {
            println!("cargo:rerun-if-changed={rel}.b64");
            text = single;
        } else {
            for i in 1.. {
                let part = format!("{rel}.b64.{i}");
                match std::fs::read_to_string(&part) {
                    Ok(chunk) => {
                        println!("cargo:rerun-if-changed={part}");
                        text.push_str(&chunk);
                    }
                    Err(_) => break,
                }
            }
        }
        if text.is_empty() {
            continue; // binary committed directly; nothing to decode
        }
        let clean: Vec<u8> = text.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
        let mut out: Vec<u8> = Vec::with_capacity(clean.len() * 3 / 4);
        for chunk in clean.chunks(4) {
            let mut acc: u32 = 0;
            let mut n = 0;
            for &c in chunk {
                if c == b'=' {
                    break;
                }
                acc = (acc << 6) | val(c).expect("invalid base64 in asset .b64 file");
                n += 1;
            }
            match n {
                4 => out.extend_from_slice(&[(acc >> 16) as u8, (acc >> 8) as u8, acc as u8]),
                3 => out.extend_from_slice(&[(acc >> 10) as u8, (acc >> 2) as u8]),
                2 => out.push((acc >> 4) as u8),
                _ => {}
            }
        }
        if std::fs::read(rel).ok().as_deref() != Some(out.as_slice()) {
            if let Some(parent) = std::path::Path::new(rel).parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            std::fs::write(rel, &out).expect("write decoded launcher asset");
        }
    }
}

fn main() {
    decode_b64_assets();
    if std::env::var("CARGO_CFG_WINDOWS").is_err() {
        return;
    }

    let pkg_version =
        std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.10".to_string());
    let mut nums = [0u16; 4];
    for (i, part) in pkg_version.split('.').take(4).enumerate() {
        nums[i] = part.parse::<u16>().unwrap_or(0);
    }
    let ver: u64 = ((nums[0] as u64) << 48)
        | ((nums[1] as u64) << 32)
        | ((nums[2] as u64) << 16)
        | (nums[3] as u64);

    let mut res = winres::WindowsResource::new();
    res.set_icon("assets/ripo-team.ico"); // was a bare name that does not exist at the crate root, so the exe shipped iconless
    // Full, consistent version metadata: SmartScreen/Defender heuristics
    // treat anonymous binaries (no company/product/original filename) as
    // higher risk, and per-hash reputation is all an unsigned exe gets.
    // Keep these strings identical across releases.
    res.set("FileDescription", "Flux Rec Setup - Ripo Team Launcher");
    res.set("ProductName", "Flux Rec");
    res.set("CompanyName", "Ripo Team");
    res.set("LegalCopyright", "Copyright (c) 2026 Ripo Team");
    res.set("LegalTrademarks", "Flux Rec and Ripo Team");
    res.set("CompanyWebSite", "https://flux.sitey.my");
    res.set("InternalName", "FluxRec-Setup");
    res.set("OriginalFilename", "FluxRec-Setup.exe");
    res.set("ProductVersion", &pkg_version);
    res.set("FileVersion", &pkg_version);
    res.set(
        "Comments",
        "Installs and updates Flux Rec. https://flux.sitey.my",
    );
    // asInvoker + supportedOS + DPI awareness (see assets/fluxrec.manifest).
    res.set_manifest_file("assets/fluxrec.manifest");
    res.set_version_info(winres::VersionInfo::FILEVERSION, ver);
    res.set_version_info(winres::VersionInfo::PRODUCTVERSION, ver);

    if let Err(e) = res.compile() {
        // Icon embedding is cosmetic: never fail the build over it.
        eprintln!("warning: winres failed ({e}); building without embedded icon");
    }
}
