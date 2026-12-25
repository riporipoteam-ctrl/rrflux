using System;
using System.Collections.Generic;
using BestHTTP;
using HarmonyLib;
using Il2CppInterop.Runtime;

namespace RecNetPlugin.Patches;

/**
    Intercept a variety of HTTP requests and rewrite them to point to our own custom server.
 */
public class SendRequestPatch
{
    // Official name server host to redirect away from, swapped for the custom server.
    private const string OfficialNameServer = "ns.rec.net";

    // Skip when HTTP-logging so we don't spam the logs.
    private static readonly string[] LogIgnoreSubstrings =
    {
        "/api/gamesight/event",
        "/data/heartbeat",
        "/identify",
        "/httpapi",
        "/data/event",
    };

    private static bool IsIgnoredForLogging(string url)
    {
        foreach (var s in LogIgnoreSubstrings)
            if (url.Contains(s, StringComparison.OrdinalIgnoreCase))
                return true;
        return false;
    }

    // Cap logged bodies so a large response/request doesn't flood the log.
    private const int MaxLoggedBodyLength = 10000;

    private static string Truncate(string s)
    {
        if (string.IsNullOrEmpty(s) || s.Length <= MaxLoggedBodyLength)
            return s;
        return s.Substring(0, MaxLoggedBodyLength) + $"... <truncated {s.Length - MaxLoggedBodyLength} chars>";
    }

        // ---- Mid-session CMO failover (Lane D drill) ----
        // Launcher routing (choose_game_ns_host) only runs at launch.
        // If Cloudflare dies mid-session (daily D1/Workers limit), the
        // client keeps hammering dead workers.dev hosts until relaunch.
        // After 3 consecutive CF 5xx/no-response outcomes we rewrite
        // FUTURE requests (this Prefix runs before send, never touches
        // an in-flight request) to the single CMO origin, which serves
        // every discovery label. The failed request itself is NEVER
        // replayed: token mint, matchmake, purchases and chat sends
        // must not double-fire; the client's own next action/retry is
        // the first CMO request. Excluded: img/cdn (bytes stay on CF
        // R2), ai (Roomie is CF-only), /connect/token (held JWT is
        // verified by CMO via shared secret; re-minting mid-session
        // risks session churn). Photon realtime is untouched, so the
        // dorm session itself never drops. SignalR notify is not
        // BestHTTP and stays CF: chat REST moves, live push may lag
        // until relaunch (documented gap, not silent corruption).
        internal static int _cfFailStreak;
        internal static bool _failedOver;
        internal static readonly object _failoverLock = new object();

        internal static bool IsCfGameHost(string host)
        {
            if (string.IsNullOrEmpty(host)) return false;
            if (!host.EndsWith(".ripo-ripoteam.workers.dev", StringComparison.OrdinalIgnoreCase))
                return false;
            var label = host.Split('.')[0];
            return label != "img" && label != "cdn" && label != "ai";
        }

        internal static void NoteOutcome(string host, int statusCode)
        {
            if (!IsCfGameHost(host)) return;
            lock (_failoverLock)
            {
                if (_failedOver) return;
                if (statusCode == 0 || statusCode >= 500)
                {
                    _cfFailStreak++;
                    if (_cfFailStreak >= 3)
                    {
                        _failedOver = true;
                        Plugin.Log.LogWarning(
                            "[FAILOVER] Cloudflare failing mid-session; future requests -> CMO " +
                            Plugin.FailoverHost.Value + " (failed requests not replayed)");
                    }
                }
                else if (statusCode < 400)
                {
                    _cfFailStreak = 0;
                }
            }
        }

        internal static bool FailedOver
        {
            get { lock (_failoverLock) return _failedOver; }
        }

    [HarmonyPatch(typeof(HTTPManager), "SendRequest", [typeof(HTTPRequest)])]
    public class ConnectToRecNetPatch
    {
        // Last seen Authorization header value, captured for reuse by
        // FluxPlusPatch when it needs to make authenticated backend calls.
        public static string LastAuthHeader { get; private set; }

        private static void Prefix(ref HTTPRequest request)
        {
            // Capture the auth header for reuse (FluxPlus token purchase flow).
            try
            {
                var auth = request.GetFirstHeaderValue("Authorization");
                if (!string.IsNullOrEmpty(auth))
                    LastAuthHeader = auth;
                FluxHttp.Capture(request.Uri);
            }
            catch { }

            var debug = Plugin.Debug.Value && !IsIgnoredForLogging(request.Uri.AbsoluteUri);

            if (debug)
            {
                var entityBody = request.GetEntityBody();
                string body;
                if (entityBody == null)
                    body = "<none>";
                else if (IsBinaryContentType(request.GetFirstHeaderValue("content-type")) || LooksBinary(entityBody))
                    body = BinaryPreview(entityBody);
                else
                    body = System.Text.Encoding.UTF8.GetString(entityBody);
                Plugin.Log.LogInfo($"[HTTP] {request.MethodType} {request.Uri.AbsoluteUri} body={Truncate(body)}");
            }

            var host = request.Uri.Host;
            if (host == OfficialNameServer)
            {
                // Redirect the nameserver lookup to the custom server, swapping only the host.
                var newHost = new System.Uri(Plugin.ServerHostname.Value).Host;
                var builder = new Il2CppSystem.UriBuilder(request.Uri) { Host = newHost };
                request.Uri = builder.Uri;

                if (debug)
                    Plugin.Log.LogInfo($"[HTTP] intercepted {host} -> {newHost}");
            }

            // Mid-session failover rewrite (future requests only).
            try
            {
                if (Plugin.MidSessionFailover.Value && FailedOver && IsCfGameHost(request.Uri.Host)
                    && !request.Uri.AbsolutePath.StartsWith("/connect/token", StringComparison.OrdinalIgnoreCase))
                {
                    var builder = new Il2CppSystem.UriBuilder(request.Uri)
                    {
                        Scheme = "https",
                        Host = Plugin.FailoverHost.Value,
                        Port = -1,
                    };
                    request.Uri = builder.Uri;
                }
            }
            catch { }

            // Storefront endpoint compatibility (comprehensive, 2026-09-26) —
            // see ApplyStorefrontFixes below for the full endpoint enumeration.
            ApplyStorefrontFixes(request);

            if (debug)
                LogResponseWhenDone(request);
            else if (Plugin.MidSessionFailover.Value && IsCfGameHost(request.Uri.Host))
                TrackOutcomeWhenDone(request);
        }
    }

    // ------------------------------------------------------------------
    // Storefront endpoint compatibility (comprehensive, 2026-09-26,
    // re-verified live 2026-09-29 against the deployed econ worker at
    // econ.ripo-ripoteam.workers.dev — the host the client actually uses,
    // proven by the CachedNameServerResponse_ log line).
    //
    // Complete enumeration of the storefront endpoints baked into the 2023
    // client, extracted from GameAssembly's global-metadata.dat (2026-09-26).
    // The string table holds ONLY v1/v2 storefront routes (no v3/v4/v5/v6),
    // and the base const is literally "api/storefronts/" concatenated with
    // the versioned paths below — so this list is exhaustive, not sampled.
    //
    //   SERVED — no rewrite needed (live-verified):
    //     GET  /api/storefronts/v1/adcarouselitems -> 200, bare JSON array of
    //            StorefrontAdCarouselItem {AdCarouselItemId, ImageName, Title,
    //            Description, PurchasableItemIds, PurchaseReminderId?} — shape
    //            matches the client's DTO field-for-field.
    //     POST /api/storefronts/v2/buyItem      -> implemented (purchase)
    //     GET  /api/storefronts/v2/buyInvention  -> implemented (purchase)
    //     POST /api/ugcPurchasables/v1/items/bulk -> implemented (item resolve)
    //   REWRITTEN — see StorefrontRewrites:
    //     v2/balance -> v4/balance/2
    //   NO BACKEND EQUIVALENT — see UnmappedStorefrontPaths (telemetry only):
    //     v1/PurchaseRoomKeyWithCurrency, v1/buyForFreeGiftButton,
    //     v1/buyProgressionEventXpBoost, v1/buyPurchaseReminder, v1/buyRoomKey,
    //     v1/trialInvention, v1/trialInvention/duration, v2/buyElite, v2/buyTier,
    //     v1/toptoday, v1/objectives
    //
    // Notes:
    // - v1/toptoday and v1/objectives are PAGE-OPEN fetches (the Store page's
    //   item-list sources are Store/AdCarousel/Wishlist/TopToday, and the
    //   client fires adcarouselitems + toptoday as a paired async fetch).
    //   They 404'd on the old recflare.net host, but on the live worker
    //   (econ.ripo-ripoteam.workers.dev, verified 2026-09-29) both return
    //   200 with `[]`. The empty-then-crash is NOT explained by a 404 here
    //   anymore — the persistent STOREBUGLOG.txt telemetry above exists to
    //   capture what the Store page actually fires before it dies.
    // - v2/balance has NO native backend route (404 live); the v4/balance/2
    //   rewrite is load-bearing, not optional. v4/balance/:currencyType
    //   answers `[{CurrencyType, Platform, Balance}]` (single-entry array);
    //   the client wants List<BalanceResponseDTO> {Balance, CurrencyType,
    //   BalanceType} — BalanceType is absent and deserializes to default 0,
    //   which the balance-summing code tolerates.
    // - Response synthesis was considered for the 404 set and REJECTED:
    //   their shapes are not recoverable from any parsing code in the plugin
    //   or backend, and inventing one risks a worse crash than the 404.
    //   Fabricating a BestHTTP HTTPResponse was likewise rejected (no
    //   verifiable constructor contract; the v0.1.30 hang came from touching
    //   game callbacks). Balance is the one shape we CAN verify, and its
    //   rewrite target is a real, working endpoint, so no synthesis is needed.
    // - /api/items/purchaseInfos exists on the backend but the 2023 client
    //   NEVER calls it (zero occurrences in the client's string table) —
    //   not a crash factor.
    // ------------------------------------------------------------------
    private static readonly (string From, string To)[] StorefrontRewrites =
    {
        // The 2023 client fetches its token balance here (all-balances array
        // on the real server). The backend serves the per-currency v4 route
        // instead; the entry shape is identical ([{CurrencyType, Platform,
        // Balance}]). currencyType 2 = RecCenterTokens — the same bucket the
        // token purchase flow reads and charges (FluxPlusPatch,
        // PlusBuyDialog, PlusBalancePatch all use /api/storefronts/v4/balance/2).
        ("/api/storefronts/v2/balance", "/api/storefronts/v4/balance/2"),
    };

    // Client-called storefront paths with no backend equivalent. The buy*/trial*
    // entries are all purchase/action endpoints (room keys, try-on, elite
    // tiers, gift button, …), never page-open fetches — EXCEPT v1/toptoday and
    // v1/objectives, which ARE page-open fetches (paired with adcarouselitems)
    // and the prime suspects for the empty-then-crash Store page. The 404
    // passes through untouched; each is logged ONCE per session so the next
    // Store crash report names the exact endpoint the client tried.
    private static readonly string[] UnmappedStorefrontPaths =
    {
        "/api/storefronts/v1/PurchaseRoomKeyWithCurrency",
        "/api/storefronts/v1/buyForFreeGiftButton",
        "/api/storefronts/v1/buyProgressionEventXpBoost",
        "/api/storefronts/v1/buyPurchaseReminder",
        "/api/storefronts/v1/buyRoomKey",
        "/api/storefronts/v1/trialInvention",
        "/api/storefronts/v1/trialInvention/duration",
        "/api/storefronts/v1/toptoday",
        "/api/storefronts/v1/objectives",
        "/api/storefronts/v2/buyElite",
        "/api/storefronts/v2/buyTier",
    };

    private static readonly HashSet<string> _loggedUnmappedStorefronts =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase);

    private static void ApplyStorefrontFixes(HTTPRequest request)
    {
        string path;
        try { path = request.Uri.AbsolutePath; }
        catch { return; }
        if (string.IsNullOrEmpty(path))
            return;

        // Trailing-slash tolerance: the client's metadata strings carry no
        // trailing slash, but be lenient in case a call site adds one.
        var normPath = path.EndsWith("/", StringComparison.Ordinal) && path.Length > 1
            ? path.Substring(0, path.Length - 1)
            : path;

        // Persistent Store telemetry (2026-09-29): log EVERY storefront
        // request to STOREBUGLOG.txt (append-only — it survives the crash +
        // relaunch that wipes LogOutput.log). This captures exactly what the
        // Store page fires before it dies.
        if (normPath.StartsWith("/api/storefronts/", StringComparison.OrdinalIgnoreCase))
        {
            var note = "served";
            foreach (var (from, to) in StorefrontRewrites)
            {
                if (normPath.Equals(from, StringComparison.OrdinalIgnoreCase))
                {
                    note = "rewrite->" + to;
                    break;
                }
            }
            if (note == "served")
            {
                foreach (var unmapped in UnmappedStorefrontPaths)
                {
                    if (normPath.Equals(unmapped, StringComparison.OrdinalIgnoreCase))
                    {
                        note = "UNMAPPED (no backend equivalent)";
                        break;
                    }
                }
            }
            try { Plugin.StoreBugLog($"STOREFRONT {request.MethodType} {request.Uri.Host}{normPath} [{note}]"); }
            catch { }
        }

        foreach (var (from, to) in StorefrontRewrites)
        {
            if (!normPath.Equals(from, StringComparison.OrdinalIgnoreCase))
                continue;
            try
            {
                var builder = new Il2CppSystem.UriBuilder(request.Uri) { Path = to };
                request.Uri = builder.Uri;
                Plugin.Log.LogInfo($"[HTTP] rewrote {from} -> {to} (storefront compat)");
            }
            catch (Exception e)
            {
                Plugin.Log.LogWarning($"[HTTP] storefront rewrite {from} -> {to} failed: {e.Message}");
            }
            return;
        }

        foreach (var unmapped in UnmappedStorefrontPaths)
        {
            if (!normPath.Equals(unmapped, StringComparison.OrdinalIgnoreCase))
                continue;
            lock (_loggedUnmappedStorefronts)
            {
                if (_loggedUnmappedStorefronts.Add(normPath))
                    Plugin.Log.LogWarning(
                        $"[HTTP] storefront endpoint {normPath} has no backend equivalent " +
                        "(404 expected, no rewrite applied) — include this line with any Store crash report.");
            }
            return;
        }
    }

        // Minimal callback wrap: record CF outcome for failover, then
        // forward to the game's callback untouched.
        private static void TrackOutcomeWhenDone(HTTPRequest request)
        {
            try
            {
                var original = request.Callback;
                var host = request.Uri.Host;
                var action = (Action<HTTPRequest, HTTPResponse>)((req, resp) =>
                    {
                        NoteOutcome(host, resp?.StatusCode ?? 0);
                        original?.Invoke(req, resp);
                    });
                request.Callback = (OnRequestFinishedDelegate)Delegate.CreateDelegate(
                    typeof(OnRequestFinishedDelegate), action.Target, action.Method);
            }
            catch { }
        }

        // Wraps the request's completion callback so we log the response (status + body) when it
    // finishes, then forwards to the game's original callback. This is how we see *which*
    // request comes back empty (RecNet throws "Response was empty" on a blank body).
    private static void LogResponseWhenDone(HTTPRequest request)
    {
        try
        {
            var original = request.Callback;
            var url = request.Uri.AbsoluteUri;

            // NOTE: Was DelegateSupport.ConvertDelegate<OnRequestFinishedDelegate>(action).
            // See DeviceIdResponsePatch.cs for why CreateDelegate is used here.
            var logAction = (Action<HTTPRequest, HTTPResponse>)((req, resp) =>
                {
                    if (resp == null)
                        Plugin.Log.LogWarning($"[HTTP] <- {url} NO RESPONSE (state={req.State})");
                    else
                    {
                        string text;
                        if (IsBinaryContentType(resp.GetFirstHeaderValue("content-type")))
                            text = "<binary>";
                        else
                        {
                            text = resp.DataAsText;
                            if (string.IsNullOrEmpty(text)) text = "<empty>";
                        }
                        var msg = $"[HTTP] <- {resp.StatusCode} {url} body={Truncate(text)}";
                        if (resp.StatusCode is >= 200 and < 300)
                            Plugin.Log.LogInfo(msg);
                        else
                            Plugin.Log.LogError(msg);
                    }

                    try { NoteOutcome(new System.Uri(url).Host, resp?.StatusCode ?? 0); } catch { }
                    original?.Invoke(req, resp);
                });
            request.Callback = (OnRequestFinishedDelegate)Delegate.CreateDelegate(
                typeof(OnRequestFinishedDelegate), logAction.Target, logAction.Method);
        }
        catch (Exception e)
        {
            Plugin.Log.LogError($"[HTTP] failed to attach response logger: {e}");
        }
    }

    // Content-Type prefixes/keywords we treat as textual; anything else is logged as <binary> so we
    // don't dump image/asset bytes into the log.
    private static readonly string[] TextContentTypes =
    {
        "text/", "application/json", "application/xml", "application/javascript",
        "application/x-www-form-urlencoded", "+json", "+xml",
    };

    // True if the body is (probably) binary and shouldn't be logged as text. Defaults to text when
    // there's no Content-Type, so we err toward logging rather than hiding.
    private static bool IsBinaryContentType(string contentType)
    {
        if (string.IsNullOrEmpty(contentType)) return false;

        foreach (var t in TextContentTypes)
            if (contentType.Contains(t, StringComparison.OrdinalIgnoreCase))
                return false;
        return true;
    }

    // Render the leading bytes of a binary body as text so structured framing (e.g. multipart form
    // boundaries and part headers) stays readable, while raw bytes are shown as \xNN escapes. Capped
    // at MaxLoggedBodyLength since the interesting framing is at the front.
    private static string BinaryPreview(byte[] data)
    {
        if (data.Length == 0) return "<binary empty>";

        var sb = new System.Text.StringBuilder(MaxLoggedBodyLength + 32);
        sb.Append("<binary ").Append(data.Length).Append(" bytes> ");
        var i = 0;
        // Cap on rendered length, not byte count: escapes expand a byte to 4 chars, so this keeps the
        // preview near MaxLoggedBodyLength and avoids a second pass by Truncate at the log site.
        for (; i < data.Length && sb.Length < MaxLoggedBodyLength; i++)
        {
            var b = data[i];
            if (b == 0x09 || b == 0x0A || b == 0x0D || (b >= 0x20 && b < 0x7F))
                sb.Append((char)b);
            else
                sb.Append("\\x").Append(b.ToString("x2"));
        }
        if (i < data.Length)
            sb.Append($"... <truncated {data.Length - i} bytes>");
        return sb.ToString();
    }

    // Content sniff for raw request bytes — the Content-Type header isn't reliably set at
    // SendRequest time (e.g. multipart form bodies set it lazily, and the body still embeds the
    // raw image), so look at the bytes: a NUL byte, or a high ratio of non-text control bytes in
    // the first chunk, means it's binary (or binary-mixed like a multipart upload).
    private static bool LooksBinary(byte[] data)
    {
        if (data.Length == 0) return false;

        var sample = Math.Min(data.Length, 4096);
        var nonText = 0;
        for (var i = 0; i < sample; i++)
        {
            var b = data[i];
            if (b == 0) return true;
            // Control chars other than tab/newline/carriage-return.
            if (b < 0x20 && b != 0x09 && b != 0x0A && b != 0x0D) nonText++;
        }
        return nonText * 100 / sample > 10;
    }
}
