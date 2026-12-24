//! CMO-primary / Cloudflare-fallback failover (launcher side).
//!
//! Mirror of `client/failover/failover.mjs`; see
//! `docs/cmo-failover-client.md` for the full contract. In short:
//! - Active by default since launcher v1.1.86: the proven-live CMO host
//!   below is the baked-in primary for the player count. An operator
//!   override (`FLUXREC_CMO_API_BASE`, runtime env first, then baked at
//!   build time like `FLUXREC_NS_HOST`) still wins; the primary is never
//!   taken from a server response or user input.
//! - An explicitly set but invalid override fails closed to Cloudflare-only
//!   (it never silently falls through to the baked host the operator was
//!   trying to replace), and `off`/`none`/`disabled` disables the primary
//!   outright — the no-update rollback switch.
//! - Only read-only hot paths use it here (player count). Game discovery
//!   (`ApiHost` in 2026patch.ini) and auth stay on Cloudflare, which remains
//!   the DB-of-record — failover can never split or reset accounts, and
//!   never forces a game re-download.
//! - Fallback is silent: any primary failure returns the Cloudflare answer
//!   (or `None`, exactly as the old fail-soft path did). No UI, no prompt.

use std::time::Duration;

pub(crate) const CF_PLAYER_COUNT_URL: &str =
    "https://www.ripo-ripoteam.workers.dev/server-status";
/// Baked-in CMO primary (v1.1.86). Live vm-server on CMO Studio; used for
/// the read-only player count only until replication/parity is proven.
pub(crate) const DEFAULT_CMO_API_BASE: &str = "https://vm-server.madebycmo.com";
const HEALTH_TIMEOUT: Duration = Duration::from_millis(2500);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

/// Resolved CMO primary: runtime override, then build-time override, then
/// the baked default. `None` means Cloudflare-only (explicitly disabled or
/// an invalid override — see `resolve_primary`).
pub(crate) fn resolved_primary() -> Option<String> {
    resolve_primary(
        std::env::var("FLUXREC_CMO_API_BASE").ok().as_deref(),
        option_env!("FLUXREC_CMO_API_BASE"),
    )
}

/// Pure resolution, split out for tests. Empty/whitespace counts as unset
/// and falls through; the first non-empty override decides on its own:
/// `off`/`none`/`disabled` (any case) disables the primary, a valid origin
/// wins, and an invalid value fails closed to `None` instead of silently
/// using the next host in the chain.
fn resolve_primary(runtime: Option<&str>, build: Option<&str>) -> Option<String> {
    for candidate in [runtime, build] {
        let Some(raw) = candidate.map(str::trim).filter(|v| !v.is_empty()) else {
            continue;
        };
        if matches!(raw.to_ascii_lowercase().as_str(), "off" | "none" | "disabled") {
            return None;
        }
        return normalize_base(raw);
    }
    Some(DEFAULT_CMO_API_BASE.to_string())
}

/// Normalise an operator-configured base to an origin, or `None` if unsafe.
/// HTTPS only (http allowed for localhost dev/tests); no credentials, path,
/// query or fragment.
pub(crate) fn normalize_base(input: &str) -> Option<String> {
    let raw = input.trim().trim_end_matches('/');
    let (scheme, rest) = raw.split_once("://")?;
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest.chars().any(char::is_whitespace)
    {
        return None;
    }
    let host = rest.rsplit(':').next_back().unwrap_or(rest);
    let host_only = if rest.starts_with('[') {
        rest.split(']').next()?.trim_start_matches('[')
    } else {
        host
    };
    let is_local = matches!(host_only, "localhost" | "127.0.0.1" | "::1");
    match scheme {
        "https" => Some(format!("https://{rest}")),
        "http" if is_local => Some(format!("http://{rest}")),
        _ => None,
    }
    .filter(|base| base != "https://www.ripo-ripoteam.workers.dev")
}

/// vm-server `/health` is healthy only on 200 with `{"ok": true, ...}`
/// (a 200 with `ok:false` means e.g. the DB is not writable).
pub(crate) fn health_ok(status: u16, body: &str) -> bool {
    status == 200
        && serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v.get("ok").and_then(|ok| ok.as_bool()))
            == Some(true)
}

/// CMO `/fluxsocial/stats` shape: `{"playersOnline": n, ...}`.
pub(crate) fn parse_stats_count(body: &str) -> Option<u32> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    u32::try_from(json.get("playersOnline")?.as_u64()?).ok()
}

/// Cloudflare `www/server-status` shape: `{"status":"online","players":n}`.
pub(crate) fn parse_cf_count(body: &str) -> Option<u32> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    if json.get("status")?.as_str()? != "online" {
        return None;
    }
    u32::try_from(json.get("players")?.as_u64()?).ok()
}

async fn get_text(client: &reqwest::Client, url: &str, timeout: Duration) -> Option<(u16, String)> {
    let response = client.get(url).timeout(timeout).send().await.ok()?;
    let status = response.status().as_u16();
    let text = response.text().await.ok()?;
    Some((status, text))
}

/// Player count with silent failover: healthy CMO primary first, Cloudflare
/// otherwise. `primary: None` is exactly the old Cloudflare-only behaviour.
pub(crate) async fn fetch_player_count(
    client: &reqwest::Client,
    primary: Option<&str>,
    cf_url: &str,
) -> Option<u32> {
    if let Some(base) = primary {
        let healthy = get_text(client, &format!("{base}/health"), HEALTH_TIMEOUT)
            .await
            .is_some_and(|(status, body)| health_ok(status, &body));
        if healthy {
            if let Some((200, body)) =
                get_text(client, &format!("{base}/fluxsocial/stats"), REQUEST_TIMEOUT).await
            {
                if let Some(count) = parse_stats_count(&body) {
                    return Some(count);
                }
            }
        }
        // Any primary failure falls through silently — no UI, no retry storm.
    }
    let (status, body) = get_text(client, cf_url, REQUEST_TIMEOUT).await?;
    if !(200..300).contains(&status) {
        return None;
    }
    parse_cf_count(&body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn normalize_base_accepts_https_origin_and_localhost_http() {
        assert_eq!(
            normalize_base("https://flux-vm.example.madebycmo.com/").as_deref(),
            Some("https://flux-vm.example.madebycmo.com")
        );
        assert_eq!(
            normalize_base("http://127.0.0.1:8787").as_deref(),
            Some("http://127.0.0.1:8787")
        );
    }

    #[test]
    fn normalize_base_rejects_unsafe_values() {
        for bad in [
            "",
            "http://flux-vm.example.madebycmo.com",
            "https://user:pass@flux-vm.example.madebycmo.com",
            "https://flux-vm.example.madebycmo.com/api",
            "https://flux-vm.example.madebycmo.com/?x=1",
            "flux-vm.example.madebycmo.com",
            // Primary identical to the Cloudflare fallback is not failover.
            "https://www.ripo-ripoteam.workers.dev",
        ] {
            assert_eq!(normalize_base(bad), None, "{bad}");
        }
    }

    #[test]
    fn resolve_primary_defaults_to_baked_cmo_and_override_wins() {
        // Nothing configured: baked CMO primary is active (v1.1.86).
        assert_eq!(resolve_primary(None, None).as_deref(), Some(DEFAULT_CMO_API_BASE));
        assert_eq!(
            resolve_primary(Some("  "), Some("")).as_deref(),
            Some(DEFAULT_CMO_API_BASE)
        );
        assert_eq!(normalize_base(DEFAULT_CMO_API_BASE).as_deref(), Some(DEFAULT_CMO_API_BASE));
        // Runtime override beats build-time, which beats the default.
        assert_eq!(
            resolve_primary(
                Some("https://runtime.example.com/"),
                Some("https://build.example.com")
            )
            .as_deref(),
            Some("https://runtime.example.com")
        );
        assert_eq!(
            resolve_primary(None, Some("https://build.example.com")).as_deref(),
            Some("https://build.example.com")
        );
    }

    #[test]
    fn resolve_primary_invalid_or_disabled_override_fails_closed() {
        // Invalid override: Cloudflare-only, never the baked/next host.
        assert_eq!(resolve_primary(Some("http://evil.example.com"), None), None);
        assert_eq!(
            resolve_primary(Some("not a url"), Some("https://build.example.com")),
            None
        );
        assert_eq!(resolve_primary(None, Some("https://host.example.com/path")), None);
        // Explicit disable is the rollback switch, at either level.
        for off in ["off", "OFF", "none", "disabled"] {
            assert_eq!(resolve_primary(Some(off), None), None, "{off}");
            assert_eq!(resolve_primary(None, Some(off)), None, "{off}");
        }
    }

    #[test]
    fn health_requires_200_and_ok_true() {
        assert!(health_ok(200, r#"{"ok":true,"dbWritable":true}"#));
        assert!(!health_ok(200, r#"{"ok":false,"dbWritable":false}"#));
        assert!(!health_ok(503, r#"{"ok":true}"#));
        assert!(!health_ok(200, "not json"));
    }

    #[test]
    fn parses_both_count_shapes_and_rejects_garbage() {
        assert_eq!(parse_stats_count(r#"{"playersOnline":7}"#), Some(7));
        assert_eq!(parse_stats_count(r#"{"playersOnline":0}"#), Some(0));
        assert_eq!(parse_stats_count(r#"{}"#), None);
        assert_eq!(parse_cf_count(r#"{"status":"online","players":12}"#), Some(12));
        assert_eq!(parse_cf_count(r#"{"status":"offline","players":12}"#), None);
    }

    /// One-shot HTTP server: answers each request path from `routes`.
    fn serve(routes: Vec<(&'static str, u16, &'static str)>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req.split_whitespace().nth(1).unwrap_or("/");
                let (status, body) = routes
                    .iter()
                    .find(|(p, _, _)| *p == path)
                    .map(|(_, s, b)| (*s, *b))
                    .unwrap_or((404, "{}"));
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn healthy_primary_wins_and_unhealthy_falls_back() {
        let client = reqwest::Client::new();
        let cf = serve(vec![("/server-status", 200, r#"{"status":"online","players":12}"#)]);
        let cf_url = format!("{cf}/server-status");

        // No primary: Cloudflare only (old behaviour).
        assert_eq!(fetch_player_count(&client, None, &cf_url).await, Some(12));

        // Healthy primary: its count wins.
        let cmo = serve(vec![
            ("/health", 200, r#"{"ok":true}"#),
            ("/fluxsocial/stats", 200, r#"{"playersOnline":7}"#),
        ]);
        assert_eq!(
            fetch_player_count(&client, Some(&cmo), &cf_url).await,
            Some(7)
        );

        // Unhealthy primary (DB not writable): silent Cloudflare fallback.
        let sick = serve(vec![
            ("/health", 200, r#"{"ok":false,"dbWritable":false}"#),
            ("/fluxsocial/stats", 200, r#"{"playersOnline":99}"#),
        ]);
        assert_eq!(
            fetch_player_count(&client, Some(&sick), &cf_url).await,
            Some(12)
        );

        // Primary down entirely: silent Cloudflare fallback.
        assert_eq!(
            fetch_player_count(&client, Some("http://127.0.0.1:1"), &cf_url).await,
            Some(12)
        );
    }
}
