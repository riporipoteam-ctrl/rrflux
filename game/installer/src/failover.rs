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
//! - Player count reads Cloudflare `www/server-status` first (the
//!   authority Discord/the game use); CMO stats is fallback only.
//!   Game discovery is the opposite way round (v1.1.87, `choose_game_ns_host`): Cloudflare
//!   is primary and fail-closed — `ApiHost` in 2026patch.ini only moves
//!   to CMO when the Cloudflare probe fails AND CMO `/health` is ok AND
//!   the CMO discovery document validates (every label the exact CMO
//!   origin, WWW the Flux social site). The Cloudflare probe is not
//!   discovery alone (v1.1.89): the ns document is static/memoized with
//!   no D1 behind it, so it stayed 200 while the D1 daily cap made the
//!   accounts worker 5xx ("failed to load Rec Room accounts") and
//!   failover never engaged. A valid document must therefore also pass
//!   one live accounts read (see `cf_accounts_ok`). Any doubt keeps the
//!   Cloudflare route byte-identical to v1.1.86, and switching hosts
//!   never forces a game re-download.
//! - Mid-session failover (v1.1.90): a Cloudflare route also carries
//!   `failover_host` (the resolved CMO host) into 2026patch.ini as
//!   `FailoverHost` + `MidSessionFailover=true`, so the native 2026
//!   patch can latch future requests onto CMO if Cloudflare starts
//!   failing after launch (the duo v2 drill: launch-time routing alone
//!   stranded the session on blocked CF hosts). The CMO route leaves it
//!   empty (already there), and `off`/`none`/`disabled`/invalid CMO
//!   config empties it too — one rollback switch for both failovers.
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

/// GET with `Cache-Control: no-cache` (live read, no edge copy).
async fn get_text_no_cache(
    client: &reqwest::Client,
    url: &str,
    timeout: Duration,
) -> Option<(u16, String)> {
    let response = client
        .get(url)
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .timeout(timeout)
        .send()
        .await
        .ok()?;
    let status = response.status().as_u16();
    let text = response.text().await.ok()?;
    Some((status, text))
}

/// Status-only GET with `Cache-Control: no-cache`, which both the bulk
/// cache and the public edge cache honour as a live-read bypass.
async fn get_status_no_cache(
    client: &reqwest::Client,
    url: &str,
    timeout: Duration,
) -> Option<u16> {
    let response = client
        .get(url)
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .timeout(timeout)
        .send()
        .await
        .ok()?;
    Some(response.status().as_u16())
}

/// Player count: Cloudflare `www/server-status` FIRST — it is the
/// authority the game and the Discord status bot read, so the launcher
/// number matches them. CMO stats is only a fallback when Cloudflare
/// is unreachable (its presence table lags/diverges: live 2027-01-02
/// CF said 1 online while CMO said 0, and CMO-first showed the wrong
/// count). `Cache-Control: no-cache` so no edge copy goes stale.
pub(crate) async fn fetch_player_count(
    client: &reqwest::Client,
    primary: Option<&str>,
    cf_url: &str,
) -> Option<u32> {
    if let Some((status, body)) = get_text_no_cache(client, cf_url, REQUEST_TIMEOUT).await {
        if (200..300).contains(&status) {
            if let Some(count) = parse_cf_count(&body) {
                return Some(count);
            }
        }
    }
    if let Some(base) = primary {
        let healthy = get_text(client, &format!("{base}/health"), HEALTH_TIMEOUT)
            .await
            .is_some_and(|(status, body)| health_ok(status, &body));
        if healthy {
            if let Some((200, body)) =
                get_text_no_cache(client, &format!("{base}/fluxsocial/stats"), REQUEST_TIMEOUT)
                    .await
            {
                if let Some(count) = parse_stats_count(&body) {
                    return Some(count);
                }
            }
        }
    }
    None
}

/// Every label in the nameserver discovery document
/// (`server/apps/ns/src/endpoints.ts` SERVICE_SUBDOMAINS). A document
/// missing any of these would strand the client on dead defaults, so
/// both probes below require the full set.
pub(crate) const DISCOVERY_LABELS: &[&str] = &[
    "Accounts", "AI", "API", "Auth", "BugReporting", "Cards", "CDN", "Chat",
    "Clubs", "CMS", "Commerce", "Data", "DataCollection", "Discovery",
    "Econ", "GameLogs", "Geo", "Images", "Leaderboard", "Link", "Lists",
    "Matchmaking", "Moderation", "Notifications", "PlatformNotifications",
    "PlayerSettings", "RoomComments", "RoomieIntegrations", "Rooms",
    "Storage", "Strings", "StringsCDN", "Studio", "Thorn", "Videos", "WWW",
];
/// WWW is the photo share-link base on both routes (see endpoints.ts).
pub(crate) const DISCOVERY_WWW: &str = "https://flux.sitey.my";
const DISCOVERY_TIMEOUT: Duration = Duration::from_millis(2500);
/// Total wall-clock budget for the whole launch-time discovery/failover
/// probe sequence (CF doc + CF accounts + CMO health + CMO doc). Each
/// probe used to get its own 2.5 s, so four slow answers burned ~10 s
/// before Play spawned anything and looked like a no-launch on a laptop.
/// Now the sequence shares 4 s; when the budget runs out the route
/// defaults to Cloudflare (armed for mid-session failover) instead of
/// flipping to CMO on a rushed/ambiguous probe.
const PROBE_TOTAL_BUDGET: Duration = Duration::from_secs(4);
/// A probe with less than this left cannot prove anything; treat the
/// budget as exhausted and default to Cloudflare.
const PROBE_MIN_REMAINING: Duration = Duration::from_millis(100);

/// Per-probe timeout under the shared budget: the probe's own cap,
/// clipped to whatever budget remains. `None` = budget exhausted.
fn probe_timeout(deadline: std::time::Instant, cap: Duration) -> Option<Duration> {
    let remaining = deadline.saturating_duration_since(std::time::Instant::now());
    (remaining >= PROBE_MIN_REMAINING).then(|| remaining.min(cap))
}

/// The hosts written into 2026patch.ini for one launch. Explicit
/// (not re-derived from `api_host`) because the CMO host is a single
/// origin: deriving `madebycmo.com` / `ai.madebycmo.com` from it would
/// invent hosts that do not exist. `failover_host` is the mid-session
/// target for a Cloudflare route (v1.1.90, see module docs); empty on
/// the CMO route and whenever CMO is disabled/invalid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GameNsRoute {
    pub(crate) api_host: String,
    pub(crate) service_domain: String,
    pub(crate) roomie_host: String,
    pub(crate) via_cmo: bool,
    pub(crate) failover_host: String,
}

/// Bare hostname from a host/origin string: scheme, path and port off,
/// exactly as `render_2026patch_ini` has always stripped `ApiHost`.
fn bare_host(input: &str) -> String {
    input
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or_default()
        .split(':')
        .next()
        .unwrap_or_default()
        .to_string()
}

/// Cloudflare route: service domain is the ns host minus its first
/// label, Roomie on `ai.<domain>` — the v1.1.86 derivation, unchanged.
pub(crate) fn cf_game_route(cf_ns_host: &str) -> GameNsRoute {
    let host = bare_host(cf_ns_host);
    let labels: Vec<&str> = host.split('.').filter(|label| !label.is_empty()).collect();
    let service_domain = if labels.len() >= 3 {
        labels[1..].join(".")
    } else {
        host.clone()
    };
    GameNsRoute {
        roomie_host: format!("ai.{service_domain}"),
        api_host: host,
        service_domain,
        via_cmo: false,
        failover_host: String::new(),
    }
}

/// A hostname the native patch will accept as `FailoverHost`: dotted,
/// lowercase ASCII labels of letters/digits/hyphens (no leading or
/// trailing hyphen, no empty label, label <= 63, total <= 253), and
/// not an IPv4 literal (all-numeric final label). Anything else is
/// rejected here rather than written into the ini, where the native
/// `Valid()` check would fail client startup.
fn valid_failover_hostname(host: &str) -> bool {
    if host.len() > 253 || !host.contains('.') || !host.is_ascii() {
        return false;
    }
    let labels: Vec<&str> = host.split('.').collect();
    labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    }) && !labels
        .last()
        .is_some_and(|tld| tld.chars().all(|c| c.is_ascii_digit()))
}

/// Cloudflare route armed for mid-session failover (v1.1.90):
/// `failover_host` is the bare CMO host when CMO is configured, else
/// empty. Fail-closed to empty (launch routing unchanged) when the
/// CMO base is disabled/invalid, is not plain https on the default
/// port (the native rewrite forces https and drops any port, so an
/// http-localhost or ported CMO origin cannot be expressed), is not a
/// valid hostname, or sits on/inside the Cloudflare service domain
/// (the native patch rejects a `FailoverHost` there at startup).
pub(crate) fn cf_game_route_with_failover(
    cf_ns_host: &str,
    cmo_base: Option<&str>,
) -> GameNsRoute {
    let mut route = cf_game_route(cf_ns_host);
    let Some(base) = cmo_base.and_then(normalize_base) else {
        return route;
    };
    let Some(authority) = base.strip_prefix("https://") else {
        return route;
    };
    // An explicit :443 is the https default the native rewrite uses;
    // any other port would be silently dropped, so disarm instead.
    let host = authority.strip_suffix(":443").unwrap_or(authority);
    if host.contains(':') {
        return route;
    }
    let host = host.to_ascii_lowercase();
    let service_domain = route.service_domain.to_ascii_lowercase();
    let inside_service_domain = !service_domain.is_empty()
        && (host == service_domain
            || host
                .strip_suffix(&service_domain)
                .is_some_and(|prefix| prefix.ends_with('.')));
    if valid_failover_hostname(&host)
        && !inside_service_domain
        && host != route.api_host.to_ascii_lowercase()
    {
        route.failover_host = host;
    }
    route
}

/// CMO route: the single vm-server origin is both ApiHost and service
/// domain (its discovery document names that exact origin for every
/// label; vm-server routes services by path). Roomie realtime has no
/// CMO equivalent, so it is left blank: the native patch requires
/// RoomieRealtimeHost to sit inside ServerDomain and rejects the
/// whole ini otherwise (v1.1.96 wrote the Cloudflare `ai.` host here,
/// so every CMO-failover launch died in the injector before the game
/// window appeared). Blank disables the Roomie redirect only; the
/// game launches on CMO and Roomie realtime stays degraded while
/// Cloudflare is down.
fn cmo_game_route(_cf_ns_host: &str, cmo_base: &str) -> GameNsRoute {
    let host = bare_host(cmo_base);
    GameNsRoute {
        roomie_host: String::new(),
        service_domain: host.clone(),
        api_host: host,
        via_cmo: true,
        // Already on CMO: no mid-session target to latch onto.
        failover_host: String::new(),
    }
}

/// True when `host` is the configured CMO host — the ns.rec.net hosts
/// entry must be skipped then (it would pin the dead hostname to an
/// anycast IP the CMO route never uses, and writing hosts is itself
/// AV-suspicious; see defender.rs).
pub(crate) fn is_cmo_ns_host(host: &str) -> bool {
    is_cmo_host(host, resolved_primary().as_deref())
}

fn is_cmo_host(host: &str, cmo_base: Option<&str>) -> bool {
    let host = bare_host(host);
    !host.is_empty()
        && cmo_base
            .and_then(normalize_base)
            .is_some_and(|base| bare_host(&base) == host)
}

/// Origin to probe for a bare ns host (https; an explicit scheme in
/// the input — localhost dev/tests — is preserved).
fn probe_origin(ns_host: &str) -> String {
    let raw = ns_host.trim().trim_end_matches('/');
    if raw.starts_with("https://") || raw.starts_with("http://") {
        raw.to_string()
    } else {
        format!("https://{raw}")
    }
}

/// One label value is a usable service origin: https (http only as the
/// exact localhost CMO base, via `normalize_base`), no credentials,
/// path, query or fragment.
fn label_origin_ok(value: &str) -> bool {
    normalize_base(value).as_deref() == Some(value.trim_end_matches('/'))
        || value == DISCOVERY_WWW
}

/// Cloudflare discovery document is trustworthy: full label set, every
/// value a bare https origin. (Fetched over TLS from the baked CF
/// host; per-service subdomain overrides are legitimate, so no domain
/// pinning here — a captive-portal/garbage 200 still fails.)
pub(crate) fn cf_discovery_ok(body: &str) -> bool {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    let Some(doc) = json.as_object() else { return false };
    DISCOVERY_LABELS.iter().all(|label| {
        doc.get(*label)
            .and_then(|v| v.as_str())
            // https anywhere; http only for an exact localhost origin
            // (label_origin_ok/normalize_base enforce that), for tests/dev.
            .is_some_and(label_origin_ok)
    })
}

/// CMO discovery document is trustworthy only fail-closed: full label
/// set, every label except WWW is EXACTLY the configured CMO origin
/// (https same-origin — never a host the document itself invents),
/// WWW is the Flux social site.
pub(crate) fn cmo_discovery_ok(body: &str, cmo_base: &str) -> bool {
    let Some(base) = normalize_base(cmo_base) else { return false };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    let Some(doc) = json.as_object() else { return false };
    DISCOVERY_LABELS.iter().all(|label| {
        let Some(value) = doc.get(*label).and_then(|v| v.as_str()) else {
            return false;
        };
        if *label == "WWW" {
            value == DISCOVERY_WWW
        } else {
            value.trim_end_matches('/') == base
        }
    })
}

/// The Accounts origin named by a validated Cloudflare discovery doc.
fn cf_accounts_origin(body: &str) -> Option<String> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    let value = json.get("Accounts")?.as_str()?;
    label_origin_ok(value).then(|| value.trim_end_matches('/').to_string())
}

/// One live, D1-backed accounts read: `GET /account/bulk?id=1` with
/// `Cache-Control: no-cache` (bypasses bulk + edge caches, one row).
/// The worker is up unless it 5xxes or is unreachable — a 4xx still
/// proves it answered. This is what makes a D1-cap outage visible to
/// failover; discovery alone cannot see it.
async fn cf_accounts_ok(
    client: &reqwest::Client,
    discovery_body: &str,
    timeout: Duration,
) -> bool {
    let Some(accounts) = cf_accounts_origin(discovery_body) else {
        return false;
    };
    get_status_no_cache(client, &format!("{accounts}/account/bulk?id=1"), timeout)
    .await
    .is_some_and(|status| status < 500)
}

/// Choose the game nameserver route for this launch (v1.1.87).
/// Cloudflare-primary, fail-closed: probe CF discovery (`GET /`);
/// a valid document keeps the Cloudflare route untouched. The whole
/// probe sequence shares `PROBE_TOTAL_BUDGET` (4 s): each probe is
/// capped at 2.5 s and at the remaining budget, and exhausting the
/// budget defaults to the Cloudflare route rather than blocking Play
/// for ~10 s or flipping to CMO on an ambiguous slow answer.
/// Only if that fails AND CMO `/health` is ok AND the CMO discovery
/// document validates does the route move to CMO. No CMO configured,
/// an invalid override, or CMO == CF host returns Cloudflare without
/// probing at all — exactly the v1.1.86 behaviour. Callers should
/// pass a no-redirect client so a probe cannot be bounced elsewhere.
///
/// Every Cloudflare return is armed for mid-session failover
/// (v1.1.90, `cf_game_route_with_failover`) except one: a CMO that
/// answered discovery with an invalid document is not trusted as the
/// latch target either, so that return disarms. A CMO that was merely
/// unreachable/unhealthy at launch stays armed — it may recover while
/// Cloudflare is failing mid-session, which is the case the latch
/// exists for.
pub(crate) async fn choose_game_ns_host(
    client: &reqwest::Client,
    cf_ns_host: &str,
    cmo_base: Option<&str>,
) -> GameNsRoute {
    let cf = cf_game_route_with_failover(cf_ns_host, cmo_base);
    let Some(cmo) = cmo_base.and_then(normalize_base) else {
        return cf;
    };
    if probe_origin(cf_ns_host) == cmo {
        return cf;
    }
    let probe_started = std::time::Instant::now();
    let deadline = probe_started + PROBE_TOTAL_BUDGET;
    // Budget exhausted: default Cloudflare (still armed for mid-session
    // failover) and say so in setup.log — a slow network must not read
    // as Play doing nothing.
    let budget_exhausted = |stage: &str| {
        crate::setup_log(&format!(
            "launch: discovery probe budget exhausted at {stage} after {} ms; defaulting to Cloudflare",
            probe_started.elapsed().as_millis()
        ));
    };
    let Some(timeout) = probe_timeout(deadline, DISCOVERY_TIMEOUT) else {
        budget_exhausted("cf-discovery");
        return cf;
    };
    let cf_doc = get_text(client, &format!("{}/", probe_origin(cf_ns_host)), timeout)
        .await
        .filter(|(status, body)| *status == 200 && cf_discovery_ok(body))
        .map(|(_, body)| body);
    if let Some(body) = &cf_doc {
        let Some(timeout) = probe_timeout(deadline, DISCOVERY_TIMEOUT) else {
            budget_exhausted("cf-accounts");
            return cf;
        };
        if cf_accounts_ok(client, body, timeout).await {
            return cf;
        }
    }
    let Some(timeout) = probe_timeout(deadline, HEALTH_TIMEOUT) else {
        budget_exhausted("cmo-health");
        return cf;
    };
    let healthy = get_text(client, &format!("{cmo}/health"), timeout)
        .await
        .is_some_and(|(status, body)| health_ok(status, &body));
    if !healthy {
        return cf;
    }
    let Some(timeout) = probe_timeout(deadline, DISCOVERY_TIMEOUT) else {
        budget_exhausted("cmo-discovery");
        return cf;
    };
    let doc = get_text(client, &format!("{cmo}/"), timeout).await;
    match &doc {
        Some((200, body)) if cmo_discovery_ok(body, &cmo) => {}
        Some((200, _)) => {
            // Answered with an invalid document: do not move the route
            // and do not arm mid-session failover onto this host.
            let mut disarmed = cf;
            disarmed.failover_host = String::new();
            return disarmed;
        }
        _ => return cf,
    }
    cmo_game_route(cf_ns_host, &cmo)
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
    async fn cloudflare_count_wins_and_cmo_is_fallback_only() {
        let client = reqwest::Client::new();
        let cf = serve(vec![("/server-status", 200, r#"{"status":"online","players":12}"#)]);
        let cf_url = format!("{cf}/server-status");

        // No primary: Cloudflare only (old behaviour).
        assert_eq!(fetch_player_count(&client, None, &cf_url).await, Some(12));

        // Healthy CMO with a DIFFERENT count: Cloudflare still wins
        // (CMO presence diverges from the authority Discord reads).
        let cmo = serve(vec![
            ("/health", 200, r#"{"ok":true}"#),
            ("/fluxsocial/stats", 200, r#"{"playersOnline":7}"#),
        ]);
        assert_eq!(
            fetch_player_count(&client, Some(&cmo), &cf_url).await,
            Some(12)
        );
        // Cloudflare down: healthy CMO is the fallback.
        assert_eq!(
            fetch_player_count(&client, Some(&cmo), "http://127.0.0.1:1/server-status").await,
            Some(7)
        );

        // Unhealthy CMO: Cloudflare count, as always.
        let sick = serve(vec![
            ("/health", 200, r#"{"ok":false,"dbWritable":false}"#),
            ("/fluxsocial/stats", 200, r#"{"playersOnline":99}"#),
        ]);
        assert_eq!(
            fetch_player_count(&client, Some(&sick), &cf_url).await,
            Some(12)
        );

        // CMO down entirely: Cloudflare count, as always.
        assert_eq!(
            fetch_player_count(&client, Some("http://127.0.0.1:1"), &cf_url).await,
            Some(12)
        );
    }

    fn discovery_doc(value: &str) -> &'static str {
        let doc: serde_json::Map<String, serde_json::Value> = DISCOVERY_LABELS
            .iter()
            .map(|label| {
                let v = if *label == "WWW" { DISCOVERY_WWW } else { value };
                (label.to_string(), serde_json::Value::String(v.to_string()))
            })
            .collect();
        Box::leak(serde_json::Value::Object(doc).to_string().into_boxed_str())
    }

    #[test]
    fn game_routes_derive_cf_and_pin_cmo() {
        let cf = cf_game_route("ns.ripo-ripoteam.workers.dev");
        assert_eq!(cf.api_host, "ns.ripo-ripoteam.workers.dev");
        assert_eq!(cf.service_domain, "ripo-ripoteam.workers.dev");
        assert_eq!(cf.roomie_host, "ai.ripo-ripoteam.workers.dev");
        assert!(!cf.via_cmo);
        // Pure CF route is unarmed; arming is explicit (v1.1.90).
        assert_eq!(cf.failover_host, "");
        let cmo = cmo_game_route("ns.ripo-ripoteam.workers.dev", DEFAULT_CMO_API_BASE);
        assert_eq!(cmo.api_host, "vm-server.madebycmo.com");
        // Single origin: domain is the host itself, never madebycmo.com.
        // Roomie is blank, never the Cloudflare ai. host: the native
        // patch rejects a RoomieRealtimeHost outside ServerDomain, and
        // that rejection killed every CMO-failover launch in v1.1.96.
        assert_eq!(cmo.service_domain, "vm-server.madebycmo.com");
        assert_eq!(cmo.roomie_host, "");
        assert!(cmo.via_cmo);
        assert_eq!(cmo.failover_host, "");
        assert!(is_cmo_host("vm-server.madebycmo.com", Some(DEFAULT_CMO_API_BASE)));
        assert!(!is_cmo_host("ns.ripo-ripoteam.workers.dev", Some(DEFAULT_CMO_API_BASE)));
        assert!(!is_cmo_host("vm-server.madebycmo.com", None));
    }

    #[test]
    fn cf_route_failover_host_arms_only_for_valid_cmo() {
        let ns = "ns.ripo-ripoteam.workers.dev";
        // Configured CMO (the baked default): armed with the bare host.
        let armed = cf_game_route_with_failover(ns, Some(DEFAULT_CMO_API_BASE));
        assert_eq!(armed.failover_host, "vm-server.madebycmo.com");
        assert!(!armed.via_cmo);
        assert_eq!(armed.api_host, ns);
        // Explicit :443 is the https default; host is lowercased.
        assert_eq!(
            cf_game_route_with_failover(ns, Some("https://VM-Server.MadeByCMO.com:443"))
                .failover_host,
            "vm-server.madebycmo.com"
        );
        // A suffix that merely ends with the service domain without a
        // dot boundary is a different domain, not inside it.
        assert_eq!(
            cf_game_route_with_failover(ns, Some("https://xripo-ripoteam.workers.dev"))
                .failover_host,
            "xripo-ripoteam.workers.dev"
        );
        // Disabled / invalid / absent CMO: one rollback switch, empty.
        for cmo in [
            None,
            Some("off"),
            Some("none"),
            Some("disabled"),
            Some("not a url"),
            Some("http://vm-server.madebycmo.com"),
            // Native rewrite forces https and drops ports: an
            // http-localhost or ported origin cannot be expressed.
            Some("http://127.0.0.1:8787"),
            Some("https://vm-server.madebycmo.com:8443"),
            // On/inside the CF service domain: native Valid() would
            // reject the ini at startup, so never write it.
            Some("https://ripo-ripoteam.workers.dev"),
            Some("https://vm.ripo-ripoteam.workers.dev"),
            Some("https://NS.RIPO-RIPOTEAM.WORKERS.DEV"),
            // Not a hostname the native patch accepts.
            Some("https://1.2.3.4"),
            Some("https://-bad.example.com"),
            Some("https://bad-.example.com"),
            Some("https://bad..example.com"),
            Some("https://localhost"),
        ] {
            assert_eq!(
                cf_game_route_with_failover(ns, cmo).failover_host,
                "",
                "{cmo:?}"
            );
        }
    }

    #[test]
    fn discovery_docs_validate_fail_closed() {
        let cf_doc = discovery_doc("https://api.ripo-ripoteam.workers.dev");
        assert!(cf_discovery_ok(cf_doc));
        assert!(!cf_discovery_ok("{}"));
        assert!(!cf_discovery_ok("not json"));
        assert!(!cf_discovery_ok(discovery_doc("http://api.ripo-ripoteam.workers.dev")));
        assert!(!cf_discovery_ok(discovery_doc("https://api.ripo-ripoteam.workers.dev/path")));
        // CMO: exact same-origin only; a CF-shaped doc never validates.
        assert!(cmo_discovery_ok(discovery_doc(DEFAULT_CMO_API_BASE), DEFAULT_CMO_API_BASE));
        assert!(!cmo_discovery_ok(cf_doc, DEFAULT_CMO_API_BASE));
        assert!(!cmo_discovery_ok(
            discovery_doc("https://evil.example.com"),
            DEFAULT_CMO_API_BASE
        ));
        assert!(!cmo_discovery_ok("{}", DEFAULT_CMO_API_BASE));
    }

    #[test]
    fn probe_budget_is_total_4s_and_clips_each_probe() {
        assert_eq!(PROBE_TOTAL_BUDGET, Duration::from_secs(4));
        let now = std::time::Instant::now();
        // Plenty left: the probe's own 2.5 s cap wins.
        assert_eq!(
            probe_timeout(now + PROBE_TOTAL_BUDGET, DISCOVERY_TIMEOUT),
            Some(DISCOVERY_TIMEOUT)
        );
        // 1 s left: clipped to the remaining budget, not a fresh 2.5 s.
        let clipped = probe_timeout(now + Duration::from_secs(1), DISCOVERY_TIMEOUT).unwrap();
        assert!(clipped <= Duration::from_secs(1) && clipped > Duration::from_millis(900));
        // Exhausted / nearly exhausted: no probe, caller defaults to CF.
        assert_eq!(probe_timeout(now, DISCOVERY_TIMEOUT), None);
        assert_eq!(
            probe_timeout(now + Duration::from_millis(50), DISCOVERY_TIMEOUT),
            None
        );
    }

    #[tokio::test]
    async fn choose_game_ns_host_is_cf_primary_fail_closed() {
        let client = reqwest::Client::new();
        // Healthy CMO whose discovery doc names its own origin: bind
        // first so the document can carry the exact base it serves on.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let cmo = format!("http://{}", listener.local_addr().unwrap());
        let cmo_doc = discovery_doc(Box::leak(cmo.clone().into_boxed_str()));
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.split_whitespace().nth(1) == Some("/health") {
                    r#"{"ok":true}"#
                } else {
                    cmo_doc
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });

        // CF discovery valid + accounts answering: Cloudflare route.
        // The doc names the local server as every origin so the accounts
        // probe stays on loopback.
        let cf_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let cf_origin = format!("http://{}", cf_listener.local_addr().unwrap());
        let cf_doc = discovery_doc(Box::leak(cf_origin.clone().into_boxed_str()));
        std::thread::spawn(move || {
            for stream in cf_listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.split_whitespace().nth(1) == Some("/account/bulk?id=1") {
                    "[]"
                } else {
                    cf_doc
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        let route = choose_game_ns_host(&client, &cf_origin, Some(&cmo)).await;
        assert!(!route.via_cmo);
        assert_eq!(route.api_host, "127.0.0.1");
        // Loopback http CMO cannot be a native FailoverHost (https +
        // default port only), so this route stays unarmed.
        assert_eq!(route.failover_host, "");

        // Healthy CF + configured https CMO: CF route armed for
        // mid-session failover, CMO never probed at launch.
        let route =
            choose_game_ns_host(&client, &cf_origin, Some(DEFAULT_CMO_API_BASE)).await;
        assert!(!route.via_cmo);
        assert_eq!(route.failover_host, "vm-server.madebycmo.com");

        // Discovery valid but accounts 5xx (D1 cap): CMO route. This is
        // the v87 "failed to load Rec Room accounts" case discovery-only
        // probing missed.
        let capped_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let capped_origin = format!("http://{}", capped_listener.local_addr().unwrap());
        let capped_doc = discovery_doc(Box::leak(capped_origin.clone().into_boxed_str()));
        std::thread::spawn(move || {
            for stream in capped_listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (status, body) =
                    if req.split_whitespace().nth(1) == Some("/account/bulk?id=1") {
                        (503, "{}")
                    } else {
                        (200, capped_doc)
                    };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        let route = choose_game_ns_host(&client, &capped_origin, Some(&cmo)).await;
        assert!(route.via_cmo);
        assert_eq!(route.failover_host, "");

        // CF discovery failing + healthy CMO + valid doc: CMO route.
        let cf_down = serve(vec![("/", 503, "{}")]);
        let route = choose_game_ns_host(&client, &cf_down, Some(&cmo)).await;
        assert!(route.via_cmo);
        assert_eq!(route.service_domain, route.api_host);

        // CF unreachable + CMO unhealthy: fail closed to Cloudflare.
        let sick = serve(vec![("/health", 503, r#"{"ok":false}"#), ("/", 200, cmo_doc)]);
        let route = choose_game_ns_host(&client, "http://127.0.0.1:1", Some(&sick)).await;
        assert!(!route.via_cmo);

        // CF garbage 200 + CMO doc pointing elsewhere: Cloudflare.
        let cf_garbage = serve(vec![("/", 200, "{}")]);
        let bad_doc = discovery_doc("https://evil.example.com");
        let bad_cmo = serve(vec![("/health", 200, r#"{"ok":true}"#), ("/", 200, bad_doc)]);
        let route = choose_game_ns_host(&client, &cf_garbage, Some(&bad_cmo)).await;
        assert!(!route.via_cmo);

        // No/invalid CMO configured: Cloudflare, no probing needed,
        // and no mid-session failover armed (rollback switch).
        let route = choose_game_ns_host(&client, &cf_down, None).await;
        assert!(!route.via_cmo);
        assert_eq!(route.failover_host, "");
        let route = choose_game_ns_host(&client, &cf_down, Some("off")).await;
        assert!(!route.via_cmo);
        assert_eq!(route.failover_host, "");
    }
}
