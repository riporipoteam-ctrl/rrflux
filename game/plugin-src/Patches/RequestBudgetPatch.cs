using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using BestHTTP;
using HarmonyLib;
using Il2CppInterop.Runtime.InteropTypes.Arrays;
using UnityEngine.Networking;

namespace RecNetPlugin.Patches;

// Workers request-budget cuts that live entirely in the plugin (shipped by
// the launcher's plugin auto-update — no game redownload):
//
//  1. Presence heartbeat throttle. The native client POSTs
//     /player/heartbeat every ~15-30s (120-240 req/player-hour, the single
//     biggest steady burner). The match worker's handler only echoes the
//     stored presence payload back and refreshes its TTL when expiry is
//     near (PRESENCE_TTL_SECONDS=900, refresh threshold 300s), so a beat
//     every 120s keeps presence comfortably alive. Beats inside the window
//     are answered locally by replaying the last real response body —
//     byte-for-byte what the server would have returned. A changed auth
//     header or request body (new session / LoginLock) always passes
//     through immediately, as does the first beat of a session. Trade-off:
//     superseded-session detection and the client's own presence echo can
//     lag up to the interval; friends still get live presence pushes from
//     matchmake/status changes, which are not throttled.
//
//  1b. Client-command piggyback. Real heartbeats carry `x-flux-commands: 1`;
//     the match worker drains the owner-command queue into the response's
//     clientCommands field, which we hand to TrollClientPatch and strip
//     before the game (or the replay cache) ever sees it. That replaces the
//     separate 120s command poll (30 req/player-hour) with zero extra
//     requests; the poll remains as fallback when heartbeats stop.
//
//  2. Static bootstrap cache. Login fires dozens of GETs; the static ones
//     (nameserver document, /api/config/*, gameconfigs, islanded versions,
//     voice config) are identical for every player and already carry
//     hour-scale Cache-Control, but BestHTTP does not disk-cache, so every
//     launch refetches them. They are cached on disk and replayed within
//     a TTL no longer than the server's own max-age. Version-check and
//     installer-version are deliberately NOT cached (update detection
//     must stay fresh), and nothing per-account is ever cached.
//
//  3. In-flight GET dedupe. Login/bootstrap and grid opens fire the same
//     GET from several UI systems at once; identical concurrent GETs
//     (same URL + same auth) share one network request. Side-effecting
//     GETs (storefront buy/trial, command poll, matchmake, presence) are
//     never deduped.
//
//  4. Image disk cache + in-flight dedupe. The img worker serves
//     immutable 30-day Cache-Control, but neither BestHTTP nor
//     UnityWebRequest keeps an HTTP disk cache, so every grid open
//     refetches 20-60 thumbnails. Image GETs (img/cdn hosts) are cached
//     on disk for 7 days (shorter than the server's 30, so a same-URL
//     image fix still lands within a week), concurrent duplicates of an
//     in-flight image share one network request, and UnityWebRequest
//     image loads are rewritten to the cached file when present.
//
//  5. Short-TTL UI response cache (v88 slow-UI audit). BestHTTP has no
//     HTTP cache, so reopening Watch/Play/a profile/a room page seconds
//     later refetched every list and detail serially — the blank page.
//     Safe GETs and the read-only bulk-lookup POSTs (account/rooms/
//     reputation/progression/events bulk) are replayed from memory for
//     15s, keyed by URL + auth (+ body for bulk). Any write (non-GET that
//     is not a bulk read, or a buy/claim-style GET) clears the whole
//     cache first, so read-your-write is never served stale. Chat,
//     messages, notifications, presence, balances and every dedupe-
//     excluded path are never cached.
//
// Everything fails open: any error in here lets the original request go to
// the network untouched. Knobs: [Network] in the plugin .cfg.
internal static class RequestBudgetPatch
{
    private static readonly object Gate = new object();

    // ---- heartbeat state ---------------------------------------------------
    private static long _lastHeartbeatSentUnix;
    private static string _lastHeartbeatKey;
    private static byte[] _lastHeartbeatBody;
    private static long _heartbeatsSuppressed;
    // While the owner is actively sending commands, beats go out every 5s
    // so piggybacked commands stay snappy (set by TrollClientPatch).
    internal static long FastHeartbeatUntilUnix;

    // ---- image dedupe state --------------------------------------------------
    private sealed class Waiter
    {
        public HTTPRequest Request;
        public long SinceUnix;
    }

    private static readonly Dictionary<string, List<Waiter>> _getWaiters =
        new Dictionary<string, List<Waiter>>();
    private static readonly ConditionalWeakTable<HTTPRequest, object> _bypass =
        new ConditionalWeakTable<HTTPRequest, object>();
    private static long _imagesServedFromCache;
    private static long _imagesDeduped;

    // ---- UI response cache state ---------------------------------------------
    private sealed class CachedUi
    {
        public byte[] Body;
        public long AtUnix;
    }

    private static readonly Dictionary<string, CachedUi> _uiCache =
        new Dictionary<string, CachedUi>();
    private const int UiCacheTtlSeconds = 15;
    private const int UiCacheMaxEntries = 256;
    private const int UiCacheMaxBodyBytes = 2 * 1024 * 1024;
    private static long _uiServedFromCache;

    // ---- UnityWebRequest image loads awaiting completion (cache fill) ------
    private sealed class PendingUwr
    {
        public UnityWebRequest Request;
        public string Url;
    }

    private static readonly List<PendingUwr> _pendingUwr = new List<PendingUwr>();

    private static long NowUnix() => DateTimeOffset.UtcNow.ToUnixTimeSeconds();

    private static int HeartbeatIntervalSeconds()
    {
        int v = Plugin.HeartbeatMinIntervalSeconds?.Value ?? 120;
        return Math.Max(30, Math.Min(300, v));
    }

    // ---- BestHTTP chokepoint -------------------------------------------------
    // SendRequestImpl is the last managed-visible funnel every BestHTTP
    // overload passes through (same reasoning as AmplitudePatch's second
    // net); hooking only here means each request is processed exactly once
    // and sees its final URI after SendRequestPatch's rewrites.
    [HarmonyPatch(typeof(HTTPManager), "SendRequestImpl", new[] { typeof(HTTPRequest) })]
    internal static class ImplPatch
    {
        private static bool Prefix(HTTPRequest request)
        {
            try
            {
                return !Handle(request);
            }
            catch (Exception e)
            {
                Plugin.Log.LogWarning($"[BUDGET] hook failed, passing through: {e.Message}");
                return true;
            }
        }
    }

    // True when the request was answered locally (skip the network).
    private static bool Handle(HTTPRequest request)
    {
        if (request == null || _bypass.TryGetValue(request, out _))
            return false;
        var uri = request.Uri;
        if (uri == null)
            return false;
        string path = uri.AbsolutePath ?? "";
        string host = uri.Host ?? "";
        bool isGet = request.MethodType == HTTPMethods.Get;

        if (path.EndsWith("/player/heartbeat", StringComparison.OrdinalIgnoreCase))
            return HandleHeartbeat(request);

        string url = uri.AbsoluteUri;

        if (!isGet)
        {
            // Read-only bulk lookups ride POST because the id list does not
            // fit a URL; they are page-open reads, cacheable like a GET.
            if (Plugin.UiResponseCache.Value && IsBulkReadPost(path))
                return HandleUiCached(request, url, isBulk: true);
            // Any real write invalidates every cached UI read, so the next
            // page open always sees the player's own change.
            ClearUiCache();
            return false;
        }

        if (Plugin.StaticConfigCache.Value && StaticTtlSeconds(host, path) is int ttl)
            return HandleStaticGet(request, url, ttl);

        if (Plugin.ImageDiskCache.Value && IsImageHost(host))
            return HandleImageGet(request, url);

        if (IsDedupeExcluded(path))
        {
            // Buy/claim-style GETs are writes dressed as reads.
            string p = path.ToLowerInvariant();
            if (p.Contains("buy") || p.Contains("purchase") || p.Contains("trial")
                || p.Contains("claim") || p.Contains("redeem"))
                ClearUiCache();
            return false;
        }

        if (Plugin.UiResponseCache.Value && IsUiCacheableGet(path))
        {
            // Fill the UI cache from the primary's response, then let the
            // dedupe layer share that same network request with twins.
            string key = UiCacheKey(request, url, isBulk: false);
            if (key != null && TryServeUiCached(request, key))
                return true;
            if (key != null)
                WrapCallback(request, (code, body) => StoreUiCached(key, code, body));
        }

        return HandleDedupedGet(request, url);
    }

    // ---- 1. heartbeat ---------------------------------------------------------
    private static bool HandleHeartbeat(HTTPRequest request)
    {
        int interval = NowUnix() < FastHeartbeatUntilUnix
            ? 5
            : HeartbeatIntervalSeconds();
        string key;
        try
        {
            string auth = request.GetFirstHeaderValue("Authorization") ?? "";
            byte[] entity = request.GetEntityBody() ?? Array.Empty<byte>();
            key = Sha256Hex(Encoding.UTF8.GetBytes(auth)) + ":" + Sha256Hex(entity);
        }
        catch
        {
            return false; // cannot identify the session: never suppress
        }

        byte[] replay = null;
        lock (Gate)
        {
            long now = NowUnix();
            if (_lastHeartbeatBody != null
                && key == _lastHeartbeatKey
                && now - _lastHeartbeatSentUnix < interval)
            {
                _heartbeatsSuppressed++;
                if (_heartbeatsSuppressed == 1 || _heartbeatsSuppressed % 100 == 0)
                    Plugin.Log.LogInfo(
                        $"[BUDGET] heartbeat throttled to 1/{interval}s " +
                        $"({_heartbeatsSuppressed} beats answered locally this session)");
                replay = _lastHeartbeatBody;
            }
            else
            {
                _lastHeartbeatKey = key;
                _lastHeartbeatSentUnix = now;
            }
        }
        if (replay != null)
        {
            CompleteSynthetic(request, 200, replay);
            return true;
        }

        // Opt in to the command piggyback on every real beat. An older
        // server ignores the header and answers the plain payload, and
        // TrollClientPatch keeps polling — fail-open either way.
        try { request.SetHeader("x-flux-commands", "1"); } catch { }
        WrapHeartbeatCallback(request);
        return false;
    }

    // Like WrapCallback, but for heartbeats: extract any piggybacked
    // clientCommands for TrollClientPatch and strip the field before the
    // game's own callback (and the replay cache) sees the body — the game
    // DTO never asked for it and a replay must not re-deliver commands.
    private static void WrapHeartbeatCallback(HTTPRequest request)
    {
        var original = request.Callback;
        var wrapper = (Action<HTTPRequest, HTTPResponse>)((req, resp) =>
        {
            try
            {
                int code = resp?.StatusCode ?? 0;
                byte[] body = ResponseBytes(resp);
                byte[] clean = StripClientCommands(body, code);
                if (clean != null && resp != null && !ReferenceEquals(clean, body))
                    resp.Data = new Il2CppStructArray<byte>(clean);
                lock (Gate)
                {
                    if (code == 200 && clean != null && clean.Length > 0)
                    {
                        _lastHeartbeatBody = clean;
                    }
                    else
                    {
                        // Failed/empty beat (e.g. superseded session): do not
                        // replay it, and let the next beat go straight out.
                        _lastHeartbeatBody = null;
                        _lastHeartbeatSentUnix = 0;
                    }
                }
            }
            catch (Exception e)
            {
                Plugin.Log.LogWarning($"[BUDGET] heartbeat observe failed: {e.Message}");
            }
            original?.Invoke(req, resp);
        });
        request.Callback = (OnRequestFinishedDelegate)Delegate.CreateDelegate(
            typeof(OnRequestFinishedDelegate), wrapper.Target, wrapper.Method);
    }

    // If the body carries "clientCommands":[...], hand the text to
    // TrollClientPatch (marks the channel live, applies commands) and
    // return the body with that field removed. Otherwise return it as-is.
    private static byte[] StripClientCommands(byte[] body, int code)
    {
        if (body == null || body.Length == 0 || code != 200) return body;
        string text = Encoding.UTF8.GetString(body);
        int keyAt = text.IndexOf("\"clientCommands\"", StringComparison.Ordinal);
        if (keyAt < 0) return body;
        TrollClientPatch.NotePiggyback(text);
        int arrayAt = text.IndexOf('[', keyAt);
        if (arrayAt < 0) return body;
        int depth = 0, end = -1;
        for (int i = arrayAt; i < text.Length; i++)
        {
            if (text[i] == '[' || text[i] == '{') depth++;
            else if (text[i] == ']' || text[i] == '}')
            {
                if (--depth == 0) { end = i; break; }
            }
        }
        if (end < 0) return body;
        int start = keyAt;
        // Swallow one separating comma, whichever side it is on.
        if (start > 0 && text[start - 1] == ',') start--;
        else if (end + 1 < text.Length && text[end + 1] == ',') end++;
        string clean = text.Remove(start, end - start + 1);
        return Encoding.UTF8.GetBytes(clean);
    }

    // ---- 2. static bootstrap GETs ---------------------------------------------
    // TTLs mirror (never exceed) the Cache-Control the workers already send.
    private static int? StaticTtlSeconds(string host, string path)
    {
        if (path.StartsWith("/api/config/", StringComparison.OrdinalIgnoreCase))
            return 3600;
        if (path.Equals("/api/gameconfigs/v1/all", StringComparison.OrdinalIgnoreCase))
            return 1800;
        if (path.Equals("/api/versioncheck/islandedversions", StringComparison.OrdinalIgnoreCase))
            return 1800;
        if (path.Equals("/voice/config", StringComparison.OrdinalIgnoreCase))
            return 3600;
        // Nameserver service-discovery document: first fetch of every launch.
        if ((path == "/" || path.Length == 0)
            && FirstLabel(host).Equals("ns", StringComparison.OrdinalIgnoreCase))
            return 1800;
        return null;
    }

    private static bool HandleStaticGet(HTTPRequest request, string url, int ttlSeconds)
    {
        string file = CacheFile("flux-http", url);
        byte[] cached = ReadFresh(file, ttlSeconds);
        if (cached != null)
        {
            CompleteSynthetic(request, 200, cached);
            return true;
        }
        WrapCallback(request, (code, body) =>
        {
            if (code == 200 && body != null && body.Length > 0)
                WriteCache(file, body);
        });
        return false;
    }

    // ---- 3. images --------------------------------------------------------------
    private const int ImageTtlSeconds = 7 * 24 * 3600;
    private const long ImageCacheMaxBytes = 512L * 1024 * 1024;
    private const int MaxImageBytes = 16 * 1024 * 1024;

    private static string FirstLabel(string host)
    {
        int dot = host.IndexOf('.');
        return dot < 0 ? host : host.Substring(0, dot);
    }

    private static bool IsImageHost(string host)
    {
        string label = FirstLabel(host);
        return label.Equals("img", StringComparison.OrdinalIgnoreCase)
            || label.Equals("cdn", StringComparison.OrdinalIgnoreCase);
    }

    private static bool HandleImageGet(HTTPRequest request, string url)
    {
        string file = CacheFile("flux-img", url);
        byte[] cached = ReadFresh(file, ImageTtlSeconds);
        if (cached != null)
        {
            lock (Gate) { _imagesServedFromCache++; }
            CompleteSynthetic(request, 200, cached);
            return true;
        }

        lock (Gate)
        {
            if (_getWaiters.TryGetValue("img|" + url, out var waiters))
            {
                waiters.Add(new Waiter { Request = request, SinceUnix = NowUnix() });
                _imagesDeduped++;
                return true; // answered when the in-flight twin completes
            }
            _getWaiters["img|" + url] = new List<Waiter>();
        }

        WrapCallback(request, (code, body) =>
        {
            List<Waiter> waiters;
            lock (Gate)
            {
                _getWaiters.TryGetValue("img|" + url, out waiters);
                _getWaiters.Remove("img|" + url);
            }
            if (code == 200 && body != null && body.Length > 0 && body.Length <= MaxImageBytes)
            {
                WriteCache(file, body);
                if (waiters != null)
                    foreach (var w in waiters)
                        CompleteSynthetic(w.Request, 200, body);
            }
            else if (waiters != null)
            {
                // Primary failed: release waiters to the network rather
                // than failing every copy of the image with it.
                foreach (var w in waiters)
                    ReleaseToNetwork(w.Request);
            }
        });
        return false;
    }

    // GETs that must never share a response: purchases/actions dressed as
    // GET, the command poll (marks commands delivered), matchmaking and
    // presence (stateful), and anything balance-shaped (a pre-purchase
    // balance must not answer a post-purchase read).
    private static bool IsDedupeExcluded(string path)
    {
        string p = path.ToLowerInvariant();
        return p.Contains("/storefronts/")
            || p.Contains("/client-commands/")
            || p.Contains("matchmake")
            || p.Contains("/player/")
            || p.Contains("buy")
            || p.Contains("purchase")
            || p.Contains("trial")
            || p.Contains("claim")
            || p.Contains("redeem")
            || p.Contains("balance");
    }

    private static bool HandleDedupedGet(HTTPRequest request, string url)
    {
        string auth;
        try { auth = request.GetFirstHeaderValue("Authorization") ?? ""; }
        catch { return false; }
        string key = url + "|" + Sha256Hex(Encoding.UTF8.GetBytes(auth));

        lock (Gate)
        {
            if (_getWaiters.TryGetValue(key, out var waiters))
            {
                waiters.Add(new Waiter { Request = request, SinceUnix = NowUnix() });
                return true;
            }
            _getWaiters[key] = new List<Waiter>();
        }

        WrapCallback(request, (code, body) =>
        {
            List<Waiter> waiters;
            lock (Gate)
            {
                _getWaiters.TryGetValue(key, out waiters);
                _getWaiters.Remove(key);
            }
            if (waiters == null)
                return;
            if (code >= 200 && code < 300 && body != null)
            {
                foreach (var w in waiters)
                    CompleteSynthetic(w.Request, code, body);
            }
            else
            {
                foreach (var w in waiters)
                    ReleaseToNetwork(w.Request);
            }
        });
        return false;
    }

    private static void ReleaseToNetwork(HTTPRequest request)
    {
        try
        {
            _bypass.Add(request, new object());
            HTTPManager.SendRequest(request);
        }
        catch (Exception e)
        {
            Plugin.Log.LogWarning($"[BUDGET] waiter release failed: {e.Message}");
        }
    }


    // ---- 5. short-TTL UI response cache ----------------------------------------
    // Read-only bulk lookups the client POSTs on page opens. Exact suffixes:
    // a new bulk path is added here deliberately, never by pattern.
    private static bool IsBulkReadPost(string path)
    {
        string p = path.ToLowerInvariant();
        return p.EndsWith("/account/bulk")
            || p.EndsWith("/rooms/bulk")
            || p.EndsWith("/playerreputation/v2/bulk")
            || p.EndsWith("/players/v1/progression/bulk")
            || p.EndsWith("/players/v2/progression/bulk")
            || p.EndsWith("/v1/progression/bulk")
            || p.EndsWith("/playerevents/v1/bulk");
    }

    // GETs that must always be live: conversation/notification surfaces
    // (hub pushes announce changes the player then opens), presence and
    // anything the dedupe layer already refuses to share.
    private static bool IsUiCacheableGet(string path)
    {
        string p = path.ToLowerInvariant();
        return !p.Contains("/thread")
            && !p.Contains("message")
            && !p.Contains("notification")
            && !p.Contains("presence")
            && !p.Contains("heartbeat")
            && !p.Contains("/hub")
            && !p.Contains("negotiate");
    }

    private static string UiCacheKey(HTTPRequest request, string url, bool isBulk)
    {
        try
        {
            string auth = request.GetFirstHeaderValue("Authorization") ?? "";
            string key = url + "|" + Sha256Hex(Encoding.UTF8.GetBytes(auth));
            if (isBulk)
            {
                byte[] entity = request.GetEntityBody() ?? Array.Empty<byte>();
                key += "|" + Sha256Hex(entity);
            }
            return key;
        }
        catch
        {
            return null; // cannot identify the caller: never cache
        }
    }

    private static bool TryServeUiCached(HTTPRequest request, string key)
    {
        byte[] body = null;
        lock (Gate)
        {
            if (_uiCache.TryGetValue(key, out var hit)
                && NowUnix() - hit.AtUnix < UiCacheTtlSeconds)
            {
                _uiServedFromCache++;
                if (_uiServedFromCache == 1 || _uiServedFromCache % 100 == 0)
                    Plugin.Log.LogInfo(
                        $"[BUDGET] UI cache served {_uiServedFromCache} page reads locally this session");
                body = hit.Body;
            }
        }
        if (body == null)
            return false;
        // Outside the lock: the game callback may fire its next request
        // synchronously from inside CompleteSynthetic.
        CompleteSynthetic(request, 200, body);
        return true;
    }

    private static void StoreUiCached(string key, int code, byte[] body)
    {
        if (code != 200 || body == null || body.Length == 0
            || body.Length > UiCacheMaxBodyBytes)
            return;
        lock (Gate)
        {
            if (_uiCache.Count >= UiCacheMaxEntries && !_uiCache.ContainsKey(key))
                _uiCache.Clear(); // bounded: a full reset beats an LRU here
            _uiCache[key] = new CachedUi { Body = body, AtUnix = NowUnix() };
        }
    }

    private static void ClearUiCache()
    {
        lock (Gate)
        {
            if (_uiCache.Count > 0)
                _uiCache.Clear();
        }
    }

    private static bool HandleUiCached(HTTPRequest request, string url, bool isBulk)
    {
        string key = UiCacheKey(request, url, isBulk);
        if (key == null)
            return false;
        if (TryServeUiCached(request, key))
            return true;
        WrapCallback(request, (code, body) => StoreUiCached(key, code, body));
        return false;
    }

    // ---- UnityWebRequest images (Store grid path) -------------------------------
    // Prefix on SendWebRequest: replay from the shared disk cache by
    // rewriting to file://, otherwise remember the request and fill the
    // cache from Tick() once it completes (no delegate conversion needed).
    [HarmonyPatch(typeof(UnityWebRequest), nameof(UnityWebRequest.SendWebRequest))]
    internal static class UwrPatch
    {
        private static void Prefix(UnityWebRequest __instance)
        {
            try
            {
                if (__instance == null || !Plugin.ImageDiskCache.Value)
                    return;
                if (!string.Equals(__instance.method, "GET", StringComparison.OrdinalIgnoreCase))
                    return;
                string url = __instance.url ?? "";
                if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed) || !IsImageHost(parsed.Host))
                    return;

                string file = CacheFile("flux-img", url);
                if (ReadFresh(file, ImageTtlSeconds) != null)
                {
                    __instance.url = new Uri(file).AbsoluteUri;
                    lock (Gate) { _imagesServedFromCache++; }
                    return;
                }
                lock (Gate)
                {
                    if (_pendingUwr.Count < 256)
                        _pendingUwr.Add(new PendingUwr { Request = __instance, Url = url });
                }
            }
            catch
            {
                // Fail open: the original URL stays and loads normally.
            }
        }
    }

    // Driven every frame by UiDiscoveryRetry; cheap no-op when idle.
    internal static void Tick()
    {
        // Fill the image cache from completed UnityWebRequest loads.
        lock (Gate)
        {
            for (int i = _pendingUwr.Count - 1; i >= 0; i--)
            {
                var pending = _pendingUwr[i];
                try
                {
                    if (pending.Request == null)
                    {
                        _pendingUwr.RemoveAt(i);
                        continue;
                    }
                    if (!pending.Request.isDone)
                        continue;
                    _pendingUwr.RemoveAt(i);
                    if (pending.Request.responseCode == 200)
                    {
                        byte[] data = pending.Request.downloadHandler?.data;
                        if (data != null && data.Length > 0 && data.Length <= MaxImageBytes)
                            WriteCache(CacheFile("flux-img", pending.Url), data);
                    }
                }
                catch
                {
                    _pendingUwr.RemoveAt(i);
                }
            }

            // A dedupe waiter whose primary never completes must not hang
            // forever: release it to the network after 30s.
            long now = NowUnix();
            foreach (var pair in _getWaiters)
            {
                for (int i = pair.Value.Count - 1; i >= 0; i--)
                {
                    if (now - pair.Value[i].SinceUnix < 30)
                        continue;
                    var waiter = pair.Value[i];
                    pair.Value.RemoveAt(i);
                    ReleaseToNetwork(waiter.Request);
                }
            }
        }
    }

    // ---- shared helpers ---------------------------------------------------------
    // Wrap the game's callback so we can observe the response (cache fill /
    // heartbeat body) before forwarding it untouched. Same pattern as
    // SendRequestPatch.LogResponseWhenDone.
    private static void WrapCallback(HTTPRequest request, Action<int, byte[]> observe)
    {
        var original = request.Callback;
        var wrapper = (Action<HTTPRequest, HTTPResponse>)((req, resp) =>
        {
            try
            {
                observe(resp?.StatusCode ?? 0, ResponseBytes(resp));
            }
            catch (Exception e)
            {
                Plugin.Log.LogWarning($"[BUDGET] response observe failed: {e.Message}");
            }
            original?.Invoke(req, resp);
        });
        request.Callback = (OnRequestFinishedDelegate)Delegate.CreateDelegate(
            typeof(OnRequestFinishedDelegate), wrapper.Target, wrapper.Method);
    }

    private static byte[] ResponseBytes(HTTPResponse resp)
    {
        var data = resp?.Data;
        if (data == null)
            return null;
        var bytes = new byte[data.Length];
        for (int i = 0; i < data.Length; i++)
            bytes[i] = data[i];
        return bytes;
    }

    // Answer a request locally with a synthetic 200, exactly the way
    // AmplitudePatch completes blocked analytics uploads.
    private static void CompleteSynthetic(HTTPRequest request, int status, byte[] body)
    {
        var response = new HTTPResponse(request, new Il2CppSystem.IO.MemoryStream(), false, false)
        {
            StatusCode = status,
            Message = "OK",
            Data = new Il2CppStructArray<byte>(body),
        };
        request.Response = response;
        request.State = HTTPRequestStates.Finished;
        request.Callback?.Invoke(request, response);
    }

    private static string Sha256Hex(byte[] bytes)
    {
        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(bytes);
        var sb = new StringBuilder(hash.Length * 2);
        foreach (byte b in hash)
            sb.Append(b.ToString("x2"));
        return sb.ToString();
    }

    private static string CacheFile(string bucket, string url)
    {
        string dir = Path.Combine(
            Directory.GetCurrentDirectory(), "BepInEx", "cache", bucket);
        return Path.Combine(dir, Sha256Hex(Encoding.UTF8.GetBytes(url)) + ".bin");
    }

    private static byte[] ReadFresh(string file, int ttlSeconds)
    {
        try
        {
            var info = new FileInfo(file);
            if (!info.Exists || info.Length == 0)
                return null;
            if ((DateTime.UtcNow - info.LastWriteTimeUtc).TotalSeconds > ttlSeconds)
                return null;
            return File.ReadAllBytes(file);
        }
        catch
        {
            return null;
        }
    }

    private static void WriteCache(string file, byte[] body)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            string tmp = file + ".tmp";
            File.WriteAllBytes(tmp, body);
            if (File.Exists(file))
                File.Delete(file);
            File.Move(tmp, file);
            PruneImageCache(Path.GetDirectoryName(file));
        }
        catch
        {
            // Cache fill is best-effort; a failed write just means the
            // next load goes to the network again.
        }
    }

    private static bool _prunedThisSession;

    private static void PruneImageCache(string dir)
    {
        if (_prunedThisSession || !dir.EndsWith("flux-img", StringComparison.Ordinal))
            return;
        _prunedThisSession = true;
        try
        {
            var files = new DirectoryInfo(dir).GetFiles("*.bin");
            long total = 0;
            foreach (var f in files)
                total += f.Length;
            if (total <= ImageCacheMaxBytes)
                return;
            Array.Sort(files, (a, b) => a.LastWriteTimeUtc.CompareTo(b.LastWriteTimeUtc));
            foreach (var f in files)
            {
                if (total <= ImageCacheMaxBytes)
                    break;
                total -= f.Length;
                f.Delete();
            }
        }
        catch
        {
        }
    }
}
