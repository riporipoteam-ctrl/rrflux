//! v1.1.80: launcher account (in-launcher sign in / sign up against the public auth
//! worker) and the owner-only "Flux Rec Dev" library entry.
//!
//! Flux Rec Dev reuses the ONE installed Flux Rec folder. Public files are never
//! written for a dev launch: the dev patch DLL and its 2026patch.ini (ApiHost =
//! the `-dev` workers) live in a separate overlay folder, and the injector from the
//! install folder is started with explicit `<client-folder> <overlay dll>` arguments.
//! The patch DLL reads the 2026patch.ini beside itself, so a public launch (drop-in
//! injector, no arguments) always loads the untouched public DLL + public ini.
//!
//! The entry is only shown for the owner account. That is cosmetic: the real gate
//! is server-side, where auth-dev refuses every account except the owner and refuses
//! all signups / guest accounts.

use std::path::{Path, PathBuf};
use std::time::Duration;

/// The public auth worker (same `/connect/token` the game uses).
pub const PUBLIC_AUTH_URL: &str = "https://auth.ripo-ripoteam.workers.dev/connect/token";
/// ns/api host of the `<name>-dev` workers.
pub const DEV_NS_HOST: &str = "api-dev.ripo-ripoteam.workers.dev";
/// The only account that sees the Flux Rec Dev entry.
pub const DEV_OWNER: &str = "Ripo6000";

fn state_dir() -> PathBuf {
    std::env::var("LOCALAPPDATA")
        .map(|l| PathBuf::from(l).join("RipoTeamLauncher"))
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// Persistent per-install device id, recorded backend-only (admin signup /
/// last / current device). NEVER displayed in the launcher UI.
fn device_id() -> String {
    let path = state_dir().join("device.json");
    if let Ok(text) = std::fs::read_to_string(&path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(id) = v.get("deviceId").and_then(|x| x.as_str()) {
                if id.len() >= 16 { return id.to_string(); }
            }
        }
    }
    // Random-enough install id from time+pid+address entropy (no new deps).
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let mut x = (nanos as u64) ^ ((std::process::id() as u64) << 32) ^ (&nanos as *const _ as u64);
    let mut id = String::from("launcher-");
    for _ in 0..32 { x ^= x << 13; x ^= x >> 7; x ^= x << 17; id.push_str(&format!("{:x}", x & 0xf)); }
    if let Some(parent) = path.parent() { let _ = std::fs::create_dir_all(parent); }
    let _ = std::fs::write(&path, serde_json::json!({"deviceId": id}).to_string());
    id
}

fn account_file() -> PathBuf {
    state_dir().join("account.json")
}

/// Overlay folder for the dev patch: `%LOCALAPPDATA%\RipoTeamLauncher\FluxRecDev`.
/// Drop a newer dev-built `2026patch.dll` into `<overlay>\override\` to test
/// not-yet-released patch changes; otherwise the public DLL is copied in.
pub fn overlay_dir() -> PathBuf {
    state_dir().join("FluxRecDev")
}

pub fn is_owner(username: &str) -> bool {
    username.trim().eq_ignore_ascii_case(DEV_OWNER)
}

/// The signed-in launcher account (username only; no password or token is stored).
pub fn load_account() -> Option<String> {
    let text = std::fs::read_to_string(account_file()).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let name = value.get("username")?.as_str()?.trim().to_string();
    (!name.is_empty()).then_some(name)
}

pub fn save_account(username: &str) {
    let path = account_file();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let body = serde_json::json!({ "username": username }).to_string();
    let _ = std::fs::write(path, body);
}

pub fn clear_account() {
    let _ = std::fs::remove_file(account_file());
}

pub fn signed_in_owner() -> bool {
    load_account().map(|name| is_owner(&name)).unwrap_or(false)
}

fn valid_username(name: &str) -> bool {
    (3..=20).contains(&name.len()) && name.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

/// Username the server issued the token for, read from the JWT payload when it
/// carries one; falls back to what the player typed.
fn token_username(token: &str, typed: &str) -> String {
    use self::base64_lite::decode_url;
    let payload = token.split('.').nth(1).and_then(decode_url);
    let name = payload
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|claims| {
            ["preferred_username", "username", "name"]
                .iter()
                .find_map(|key| claims.get(*key).and_then(|v| v.as_str()).map(str::to_string))
        })
        .filter(|name| valid_username(name));
    name.unwrap_or_else(|| typed.to_string())
}

/// Sign in (`signup == false`) or create an account (`signup == true`) on the
/// public auth worker. Returns the account's username on success, or a short
/// message to show the player.
pub fn authenticate(username: &str, password: &str, signup: bool) -> Result<String, String> {
    let username = username.trim();
    if !valid_username(username) {
        return Err("Usernames are 3-20 letters, numbers or underscores.".to_string());
    }
    if password.is_empty() {
        return Err("Enter your password.".to_string());
    }
    if signup && password.len() < 6 {
        return Err("Passwords need at least 6 characters.".to_string());
    }
    let grant = if signup { "create_account" } else { "password" };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| "Could not start the network client.".to_string())?;
    runtime.block_on(async move {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| "Could not start the network client.".to_string())?;
        let device = device_id();
        let response = client
            .post(PUBLIC_AUTH_URL)
            .header("x-flux-signup-source", "launcher")
            .header("x-flux-user-agent", concat!("RipoTeamLauncher/", env!("CARGO_PKG_VERSION"), " (Windows PC)"))
            .form(&[("grant_type", grant), ("username", username), ("password", password),
                    ("device_id", device.as_str()), ("device_class", "2"), ("platform", "7")])
            .send()
            .await
            .map_err(|_| "Could not reach Flux Rec. Check your connection and try again.".to_string())?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        let body: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
        if let Some(token) = body.get("access_token").and_then(|v| v.as_str()) {
            if status.is_success() && !token.is_empty() {
                return Ok(token_username(token, username));
            }
        }
        let description = body
            .get("error_description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Err(match description.as_str() {
            "invalid account_id or password" => "Wrong username or password.".to_string(),
            "" if status.as_u16() == 429 => "Too many attempts. Wait a minute and try again.".to_string(),
            "" => format!("Sign in failed (HTTP {}).", status.as_u16()),
            other => other.to_string(),
        })
    })
}

/// Build the dev overlay for `game_dir` and return the overlay DLL path. Only the
/// overlay folder is written; `game_dir` is read-only here.
pub fn prepare_overlay(game_dir: &Path) -> Result<PathBuf, String> {
    let overlay = overlay_dir();
    std::fs::create_dir_all(&overlay).map_err(|e| format!("create dev overlay: {e}"))?;
    let override_dll = overlay.join("override").join("2026patch.dll");
    let source = if override_dll.is_file() { override_dll } else { game_dir.join("2026patch.dll") };
    if !source.is_file() {
        return Err("The installed 2026 patch is missing. Verify files, then try again.".to_string());
    }
    let dll = overlay.join("2026patch.dll");
    std::fs::copy(&source, &dll).map_err(|e| format!("copy dev patch: {e}"))?;
    let ini = crate::bepinex::render_2026patch_ini(DEV_NS_HOST, None)
        .replace("Auto-generated by Ripo Team Launcher", "Flux Rec Dev overlay, generated by Ripo Team Launcher");
    std::fs::write(overlay.join("2026patch.ini"), ini).map_err(|e| format!("write dev ini: {e}"))?;
    Ok(dll)
}

/// Minimal base64url decoder for the JWT payload (no extra dependency).
mod base64_lite {
    pub fn decode_url(input: &str) -> Option<Vec<u8>> {
        let mut out = Vec::with_capacity(input.len() * 3 / 4);
        let mut buffer = 0u32;
        let mut bits = 0u32;
        for byte in input.bytes() {
            let value = match byte {
                b'A'..=b'Z' => byte - b'A',
                b'a'..=b'z' => byte - b'a' + 26,
                b'0'..=b'9' => byte - b'0' + 52,
                b'-' | b'+' => 62,
                b'_' | b'/' => 63,
                b'=' => continue,
                _ => return None,
            } as u32;
            buffer = (buffer << 6) | value;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push((buffer >> bits) as u8);
                buffer &= (1 << bits) - 1;
            }
        }
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_match_is_case_insensitive_and_exact() {
        assert!(is_owner("Ripo6000"));
        assert!(is_owner("ripo6000 "));
        assert!(!is_owner("Ripo60000"));
        assert!(!is_owner("FluxTester42"));
        assert!(!is_owner(""));
    }

    #[test]
    fn base64url_decodes_jwt_payload() {
        // {"username":"Ripo6000"}
        let decoded = base64_lite::decode_url("eyJ1c2VybmFtZSI6IlJpcG82MDAwIn0").unwrap();
        assert_eq!(decoded, br#"{"username":"Ripo6000"}"#);
    }

    #[test]
    fn dev_ini_points_at_dev_workers() {
        let ini = crate::bepinex::render_2026patch_ini(DEV_NS_HOST, None);
        assert!(ini.contains("ApiHost=api-dev.ripo-ripoteam.workers.dev"));
    }
}
