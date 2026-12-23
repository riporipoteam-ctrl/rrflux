// Client-side troll/owner effects that have no server lever, implemented
// where they actually live: in the target's own client.
//
// What is real here:
//  - Hide "Get Report Card" UI on player profiles, hide the "Limited Time"
//    challenges tab, and make "Daily" the default challenges page (clicked
//    once each time the tab row becomes active, never fought while open).
//    All three are event-driven off a TMP_Text.set_text Harmony postfix —
//    the old periodic full-label scan (FindObjectsOfType over every TMP
//    label) was a profile-open hitch and is now only a fallback if the
//    set_text patch cannot be applied. Reporting itself is untouched.
//    NOTE: this plugin runs on the 2023 client only; the 2026 client gets
//    the same three fixes natively in patch-2026 Themes.inc TextFix.
//  - Fly + Maker Pen gates: the client's own role checks
//    (RecRoom.Systems.PlayerRoles.GameRole.get_CanFly / get_CanUseMakerPen,
//    verified in the 20230414 interop Assembly-CSharp) are forced true
//    while the corresponding grant flag is on. Owner accounts get both;
//    other players only when a client-command grants them (below).
//  - Freeze: pins the local rig every frame and zeroes its velocity
//    (PlayerMovement.AddFreezeMovement exists but its restriction-object
//    argument shape is unverified, so the rig pin is the honest version).
//  - Spectate shot: captures this client's screen as JPEG and uploads it
//    when a client-command asks. There is no live video spectate — the
//    client renders locally and never streams frames; a still on demand
//    is what is actually possible.
//  - Takeover nudge: a client-command can move/turn the local rig by a
//    delta. Full input takeover is NOT possible this way (no input
//    injection into the game's own control scheme); delta movement is.
//
// Command channel: commands ride the presence heartbeat. RequestBudgetPatch
// sends `x-flux-commands: 1` on real heartbeats and the match worker drains
// the queue into the response's clientCommands field — zero extra counted
// Worker requests. The old GET {api}/api/client-commands/poll (120s idle,
// 5s for 2 min after a command lands, backoff to 10 min on failure,
// server-tunable via pollAfterSeconds) remains as the fallback for when
// heartbeats aren't flowing or the server predates the piggyback: it only
// runs while no piggyback response has been seen for 5 minutes. Either way
// this client applies any commands addressed to it
// (fly_on/off, makerpen_on/off, freeze/unfreeze, screenshot,
// move {dx,dy,dz,yaw}). The server side of that channel (queue + owner
// enqueue + screenshot sink) must exist for remote use; without it the
// poll 404s harmlessly and only the local owner toggles work.
using System;
using System.Linq;
using System.Reflection;
using System.Text.RegularExpressions;
using HarmonyLib;
using UnityEngine;
using UnityEngine.UI;

namespace RecNetPlugin.Patches;

internal static class TrollClientPatch
{
    internal static bool FlyGranted;
    internal static bool MakerPenGranted;
    internal static bool Frozen;

    private static bool _patched;
    private static bool _uiPatched;
    private static float _nextHideScan, _nextPoll, _nextSlowScan;
    private static Vector3 _frozenAt;
    private static bool _frozenAtSet;
    private static bool _loggedHide, _loggedLimitedHide, _loggedDailyClick;
    private static bool _pollInFlight;
    // Workers free quota: at 10s this poll alone was 360 req/player/hour,
    // at 30s still 120/hr. 120s idle = 30/hr; the owner-active window
    // (5s for 2 min after a command lands) keeps commands snappy exactly
    // when someone is sending them, at negligible total cost.
    private static float _pollInterval = 120f;
    private static float _serverPollSeconds; // 0 = server has not said

    private static float IdlePollSeconds()
    {
        float configured = Plugin.CommandPollIntervalSeconds?.Value ?? 120;
        float wanted = _serverPollSeconds > 0f ? _serverPollSeconds : configured;
        return Math.Max(30f, Math.Min(600f, wanted));
    }
    private static float _pollFastUntil;
    // Cached hidden targets + rig. A cached target is re-hidden with a cheap
    // activeSelf check, so pooled profile/tab UI that reactivates on reopen
    // is hidden the same frame it appears — no label scan needed.
    private static readonly System.Collections.Generic.List<GameObject> _hiddenTargets =
        new System.Collections.Generic.List<GameObject>();
    // Labels queued by the set_text postfix, applied on the next Tick (outside
    // the text/activation pass). Kind: 0 = report card, 1 = limited time.
    private static readonly System.Collections.Generic.List<(object label, int kind)> _pendingHides =
        new System.Collections.Generic.List<(object, int)>();
    private static object _dailyLabel;
    private static GameObject _dailyGo;
    private static Component _dailyComp;
    private static bool _dailyIsToggle, _dailyWasActive, _dailyClickedThisOpen;
    private static Transform _rig;
    private static Rigidbody _rigBody;

    // ---- Harmony gates ------------------------------------------------------
    // Retried from Plugin.Load / OnSceneLoaded until both getters are found
    // (declaring type may not be loaded yet), same pattern as DeveloperPatch.
    internal static void Apply()
    {
        ApplyUiTextHook();
        if (_patched) return;
        try
        {
            var methods = AppDomain.CurrentDomain.GetAssemblies()
                .SelectMany(a => { try { return a.GetTypes(); } catch { return Array.Empty<Type>(); } })
                .Where(t => t.Name == "GameRole")
                .SelectMany(t => { try { return t.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance); } catch { return Array.Empty<MethodInfo>(); } })
                .ToList();
            var canFly = methods.FirstOrDefault(m => m.Name == "get_CanFly" && m.ReturnType == typeof(bool));
            var canPen = methods.FirstOrDefault(m => m.Name == "get_CanUseMakerPen" && m.ReturnType == typeof(bool));
            if (canFly == null && canPen == null) return; // retry next scene

            var harmony = new Harmony("com.fluxrec.trollclient");
            if (canFly != null)
                harmony.Patch(canFly, prefix: new HarmonyMethod(
                    typeof(TrollClientPatch).GetMethod(nameof(CanFlyPrefix), BindingFlags.NonPublic | BindingFlags.Static)));
            if (canPen != null)
                harmony.Patch(canPen, prefix: new HarmonyMethod(
                    typeof(TrollClientPatch).GetMethod(nameof(CanPenPrefix), BindingFlags.NonPublic | BindingFlags.Static)));
            _patched = true;
            Plugin.Log.LogInfo($"[TROLL] GameRole gates patched (fly={canFly != null}, makerpen={canPen != null})");
        }
        catch (Exception e)
        {
            Plugin.Log.LogWarning($"[TROLL] gate patch failed: {e.Message}");
        }
    }

    // Only force true while granted; otherwise run the game's own check so
    // normal room role rules are untouched for everyone else.
    private static bool CanFlyPrefix(ref bool __result)
    {
        if (!(FlyGranted || OwnerTools.IsOwner)) return true;
        __result = true;
        return false;
    }

    private static bool CanPenPrefix(ref bool __result)
    {
        if (!(MakerPenGranted || OwnerTools.IsOwner)) return true;
        __result = true;
        return false;
    }

    // ---- per-frame tick (driven by UiDiscoveryRetry) ------------------------
    internal static void Tick()
    {
        var now = Time.realtimeSinceStartup;
        ProcessPendingHides();
        bool haveLiveTarget = RehideCached();
        DailyTick();
        // Fallback only: if the set_text postfix could not be applied, keep
        // the old throttled scan (2s until a target is cached, then a 10s
        // sweep). With the postfix live there is NO periodic label scan.
        if (!_uiPatched && ((!haveLiveTarget && now >= _nextHideScan) || now >= _nextSlowScan))
        {
            _nextHideScan = now + 2f;
            _nextSlowScan = now + 10f;
            HideReportCardScan();
        }
        if (now >= _nextPoll)
        {
            // Piggyback live (a heartbeat carried clientCommands recently):
            // polling would only re-ask a queue the heartbeat already drains.
            // Recheck in 30s; if heartbeats stop, the poll resumes on its own.
            if (now - _lastPiggybackAt < 300f) { _nextPoll = now + 30f; }
            else { _nextPoll = now + _pollInterval + UnityEngine.Random.Range(0f, 15f); PollCommands(); }
        }
        if (Frozen) FreezeTick();
    }

    // True while at least one cached target still exists (active or pooled
    // inactive). Destroyed entries (Unity fake-null) are pruned.
    private static bool RehideCached()
    {
        bool live = false;
        for (int i = _hiddenTargets.Count - 1; i >= 0; i--)
        {
            var t = _hiddenTargets[i];
            if (t == null) { _hiddenTargets.RemoveAt(i); continue; }
            live = true;
            if (t.activeSelf) t.SetActive(false);
        }
        return live;
    }

    // ---- UiFix: report card / limited time / Daily default ------------------
    // Harmony postfix on TMP_Text.set_text (resolved via FluxUi.TmpType, the
    // same reflection route FluxUi uses for labels). __0 is the positional
    // string argument; obfuscated parameter names shift between builds.
    private static void ApplyUiTextHook()
    {
        if (_uiPatched) return;
        try
        {
            var tmp = FluxUi.TmpType;
            var setter = tmp?.GetMethod("set_text",
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
            if (setter == null) return; // retry on next scene load; scan fallback covers us
            var harmony = new Harmony("com.fluxrec.trollclient.ui");
            harmony.Patch(setter, postfix: new HarmonyMethod(
                typeof(TrollClientPatch).GetMethod(nameof(TmpSetTextPostfix),
                    BindingFlags.NonPublic | BindingFlags.Static)));
            _uiPatched = true;
            Plugin.Log.LogInfo("[TROLL] TMP_Text.set_text UiFix hook applied (no label scans)");
        }
        catch (Exception e)
        {
            Plugin.Log.LogWarning($"[TROLL] UiFix hook failed, scan fallback stays: {e.Message}");
        }
    }

    private static void TmpSetTextPostfix(object __instance, string __0)
    {
        try
        {
            var text = Normalize(__0);
            if (text.Length == 0) return;
            if (text.Contains("report card") || text.Contains("get report"))
                QueueHide(__instance, 0);
            else if (text.Contains("limited time"))
                QueueHide(__instance, 1);
            else if ((text == "daily" || text == "daily challenges") && !ReferenceEquals(__instance, _dailyLabel))
            {
                _dailyLabel = __instance;
                _dailyGo = null;
                _dailyComp = null;
                _dailyWasActive = false;
                _dailyClickedThisOpen = false;
            }
        }
        catch { }
    }

    // Lowercase, strip <rich-text> tags, collapse non-alphanumeric runs to one
    // space: "Get Report\nCard" / "<b>GET REPORT-CARD</b>" -> "get report card".
    private static string Normalize(string s)
    {
        if (string.IsNullOrEmpty(s) || s.Length > 48) return "";
        var sb = new System.Text.StringBuilder(s.Length);
        bool inTag = false, pendingSpace = false;
        foreach (char raw in s)
        {
            if (raw == '<') { inTag = true; continue; }
            if (raw == '>') { inTag = false; continue; }
            if (inTag) continue;
            char ch = char.ToLowerInvariant(raw);
            if (!char.IsLetterOrDigit(ch)) { pendingSpace = sb.Length > 0; continue; }
            if (pendingSpace) sb.Append(' ');
            pendingSpace = false;
            sb.Append(ch);
        }
        return sb.ToString();
    }

    private static void QueueHide(object label, int kind)
    {
        foreach (var p in _pendingHides)
            if (ReferenceEquals(p.label, label) && p.kind == kind) return;
        _pendingHides.Add((label, kind));
    }

    // Nearest ancestor (label's own GameObject first, up to 6 levels) carrying
    // a Button, else a Toggle — deactivate/click that, not just the text, so
    // no invisible clickable remains.
    private static GameObject ClickableAncestor(object label, out Component comp, out bool isToggle)
    {
        comp = null;
        isToggle = false;
        var t = FluxUi.GoOf(label)?.transform;
        for (int i = 0; t != null && i < 6; i++, t = t.parent)
        {
            var btn = t.GetComponent<Button>();
            if (btn != null) { comp = btn; return t.gameObject; }
            var tog = t.GetComponent<Toggle>();
            if (tog != null) { comp = tog; isToggle = true; return t.gameObject; }
        }
        return null;
    }

    // True when an ancestor within 4 levels also holds a label starting with
    // `other` ("weekly"/"daily") — i.e. this label sits in the challenges tab row.
    private static bool HasTabContext(object label, string other)
    {
        var t = FluxUi.GoOf(label)?.transform;
        for (int i = 0; t != null && i < 4; i++, t = t.parent)
            foreach (var l in FluxUi.LabelsUnder(t))
            {
                var text = Normalize(FluxUi.GetText(l));
                if (text == other || text.StartsWith(other + " ")) return true;
            }
        return false;
    }

    private static void ProcessPendingHides()
    {
        if (_pendingHides.Count == 0) return;
        try
        {
            foreach (var (label, kind) in _pendingHides)
            {
                var go = FluxUi.GoOf(label);
                if (go == null) continue;
                // Limited Time only inside the challenges tab row (a Weekly or
                // Daily sibling label nearby) — never a store badge elsewhere.
                if (kind == 1 && !HasTabContext(label, "weekly") && !HasTabContext(label, "daily"))
                    continue;
                var target = ClickableAncestor(label, out _, out _) ?? go;
                if (!_hiddenTargets.Contains(target)) _hiddenTargets.Add(target);
                if (target.activeSelf)
                {
                    target.SetActive(false);
                    if (kind == 0 && !_loggedHide)
                    { _loggedHide = true; Plugin.Log.LogInfo("[TROLL] report card button hidden"); }
                    if (kind == 1 && !_loggedLimitedHide)
                    { _loggedLimitedHide = true; Plugin.Log.LogInfo("[TROLL] limited-time challenges tab hidden"); }
                }
            }
        }
        catch { }
        _pendingHides.Clear();
    }

    // Daily default: resolve the tab once (requiring a Weekly sibling so a
    // random "Daily" button elsewhere is never clicked), then click it on
    // each inactive -> active transition of the tab row (page open). While
    // the page stays open the user can switch to Weekly freely.
    private static void DailyTick()
    {
        try
        {
            if (_dailyLabel != null && _dailyGo == null)
            {
                if (FluxUi.GoOf(_dailyLabel) == null || !HasTabContext(_dailyLabel, "weekly"))
                {
                    _dailyLabel = null;
                }
                else
                {
                    _dailyGo = ClickableAncestor(_dailyLabel, out _dailyComp, out _dailyIsToggle);
                    if (_dailyGo == null)
                    {
                        Plugin.Log.LogInfo("[TROLL] Daily tab has no Button/Toggle ancestor; cannot make it default");
                        _dailyLabel = null;
                    }
                }
            }
            if (_dailyGo == null) return;
            if (_dailyComp == null) { _dailyGo = null; _dailyLabel = null; _dailyWasActive = false; return; }
            bool active = _dailyGo.activeInHierarchy;
            if (active && !_dailyWasActive) _dailyClickedThisOpen = false;
            if (active && !_dailyClickedThisOpen)
            {
                _dailyClickedThisOpen = true;
                if (_dailyIsToggle) ((Toggle)_dailyComp).isOn = true;
                else ((Button)_dailyComp).onClick.Invoke();
                if (!_loggedDailyClick)
                { _loggedDailyClick = true; Plugin.Log.LogInfo("[TROLL] Daily made the default challenges page"); }
            }
            _dailyWasActive = active;
        }
        catch { }
    }

    // Fallback scan (only while the set_text hook is not applied).
    private static void HideReportCardScan()
    {
        try
        {
            foreach (var label in FluxUi.AllLabels(false))
            {
                var text = Normalize(FluxUi.GetText(label));
                var go = FluxUi.GoOf(label);
                bool hit = text.Contains("report card") || text.Contains("get report")
                           || go.name.IndexOf("ReportCard", StringComparison.OrdinalIgnoreCase) >= 0;
                if (!hit) continue;
                var target = ClickableAncestor(label, out _, out _) ?? go;
                if (!_hiddenTargets.Contains(target)) _hiddenTargets.Add(target);
                if (target.activeSelf)
                {
                    target.SetActive(false);
                    if (!_loggedHide) { _loggedHide = true; Plugin.Log.LogInfo($"[TROLL] report card hidden (scan, on {target.name})"); }
                }
            }
        }
        catch { }
    }

    // ---- freeze -------------------------------------------------------------
    // Cached: Camera.main is a scene search, far too costly per frame.
    // Invalidated by Unity fake-null when the rig is destroyed (room travel).
    private static Transform Rig()
    {
        if (_rig != null) return _rig;
        var cam = Camera.main;
        if (cam == null) return null;
        var t = cam.transform;
        while (t.parent != null) t = t.parent;
        _rig = t;
        _rigBody = null;
        return t;
    }

    private static Rigidbody RigBody(Transform rig)
    {
        if (_rigBody == null && rig != null) _rigBody = rig.GetComponentInChildren<Rigidbody>();
        return _rigBody;
    }

    internal static void SetFrozen(bool on)
    {
        Frozen = on;
        _frozenAtSet = false;
        Plugin.Log.LogInfo($"[TROLL] freeze {(on ? "on" : "off")}");
    }

    private static void FreezeTick()
    {
        try
        {
            var rig = Rig();
            if (rig == null) return;
            if (!_frozenAtSet) { _frozenAt = rig.position; _frozenAtSet = true; }
            rig.position = _frozenAt;
            var rb = RigBody(rig);
            if (rb != null && rb.velocity != Vector3.zero) rb.velocity = Vector3.zero;
        }
        catch { }
    }

    // ---- spectate still -------------------------------------------------------
    internal static void CaptureAndUpload()
    {
        try
        {
            var tex = ScreenCapture.CaptureScreenshotAsTexture();
            if (tex == null) return;
            var jpg = tex.EncodeToJPG(70);
            UnityEngine.Object.Destroy(tex);
            var body = "{\"image\":\"" + Convert.ToBase64String(jpg) + "\"}";
            FluxHttp.Send("POST", FluxHttp.Api + "/api/client-commands/screenshot", body, "application/json",
                (code, _) => Plugin.Log.LogInfo($"[TROLL] spectate shot upload HTTP {code} ({jpg.Length} bytes)"));
        }
        catch (Exception e)
        {
            Plugin.Log.LogWarning($"[TROLL] screenshot failed: {e.Message}");
        }
    }

    // ---- command channel ------------------------------------------------------
    private static readonly Regex ActionRx = new Regex("\"action\"\\s*:\\s*\"([a-z_]+)\"");
    private static readonly Regex NumRx = new Regex("\"(dx|dy|dz|yaw)\"\\s*:\\s*(-?[0-9.]+)");
    private static readonly Regex PollAfterRx = new Regex("\"pollAfterSeconds\"\\s*:\\s*([0-9.]+)");
    private static readonly Regex CommandObjRx = new Regex("\\{[^{}]*\\}");
    private static readonly Regex CommandIdRx = new Regex("\"id\"\\s*:\\s*([0-9]+)");
    // Command ids already applied this session. Delivery is at-most-once
    // server-side, but a replayed heartbeat body or a poll/piggyback race
    // must never apply one twice (a second `move`/`screenshot` is visible).
    private static readonly System.Collections.Generic.HashSet<long> _appliedCommandIds =
        new System.Collections.Generic.HashSet<long>();
    // realtimeSinceStartup of the last heartbeat that carried the
    // clientCommands field (empty or not) — proof the piggyback is live.
    private static float _lastPiggybackAt = -10000f;

    // Called by RequestBudgetPatch for every real heartbeat response that
    // carries clientCommands. Marks the channel live and applies any
    // commands in the body.
    internal static void NotePiggyback(string text)
    {
        _lastPiggybackAt = Time.realtimeSinceStartup;
        if (text.IndexOf("\"action\"", StringComparison.Ordinal) >= 0)
            ApplyCommands(text);
    }

    // Apply every command object in a poll/piggyback body, deduped by id.
    // Shared by both delivery paths so they can never drift.
    private static void ApplyCommands(string text)
    {
        bool any = false;
        foreach (Match obj in CommandObjRx.Matches(text))
        {
            var action = ActionRx.Match(obj.Value);
            if (!action.Success) continue;
            var idMatch = CommandIdRx.Match(obj.Value);
            if (idMatch.Success && long.TryParse(idMatch.Groups[1].Value, out var commandId))
            {
                if (_appliedCommandIds.Count > 512) _appliedCommandIds.Clear();
                if (!_appliedCommandIds.Add(commandId)) continue;
            }
            any = true;
            switch (action.Groups[1].Value)
            {
                case "fly_on": FlyGranted = true; break;
                case "fly_off": FlyGranted = false; break;
                case "makerpen_on": MakerPenGranted = true; break;
                case "makerpen_off": MakerPenGranted = false; break;
                case "freeze": SetFrozen(true); break;
                case "unfreeze": SetFrozen(false); break;
                case "screenshot": CaptureAndUpload(); break;
                case "move": ApplyMove(obj.Value); break;
            }
            Plugin.Log.LogInfo($"[TROLL] command applied: {action.Groups[1].Value}");
        }
        if (!any) return;
        // Owner is actively sending commands: keep the channel snappy for
        // 2 minutes — fast heartbeats (piggyback) and fast polls (fallback)
        // alike, at the same cost the fast poll always had.
        _pollFastUntil = Time.realtimeSinceStartup + 120f;
        _pollInterval = 5f;
        _nextPoll = Math.Min(_nextPoll, Time.realtimeSinceStartup + 5f);
        RequestBudgetPatch.FastHeartbeatUntilUnix =
            DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 120;
    }

    private static void PollCommands()
    {
        if (_pollInFlight) return; // slow network must not stack polls up
        if (string.IsNullOrEmpty(SendRequestPatch.ConnectToRecNetPatch.LastAuthHeader)) return;
        _pollInFlight = true;
        bool sent = FluxHttp.Send("GET", FluxHttp.Api + "/api/client-commands/poll", null, null, (code, text) =>
        {
            _pollInFlight = false;
            if (code != 200 || string.IsNullOrEmpty(text))
            {
                // Back off (idle -> x2 -> ... -> 600 cap): a 429/quota
                // outage must not be retried at full rate by every client.
                _pollInterval = Math.Min(600f, Math.Max(IdlePollSeconds(), _pollInterval * 2f));
                _nextPoll = Math.Max(_nextPoll, Time.realtimeSinceStartup + _pollInterval);
                return;
            }
            // Server-tunable idle interval (lets quota pressure be eased
            // without a plugin update); absent on older servers.
            var hint = PollAfterRx.Match(text);
            if (hint.Success && float.TryParse(hint.Groups[1].Value,
                    System.Globalization.NumberStyles.Float,
                    System.Globalization.CultureInfo.InvariantCulture, out var hinted))
                _serverPollSeconds = hinted;
            _pollInterval = Time.realtimeSinceStartup < _pollFastUntil ? 5f : IdlePollSeconds();
            // Fast path: the common empty poll skips the regex scans.
            if (text.IndexOf("\"action\"", StringComparison.Ordinal) < 0) return;
            ApplyCommands(text);
        });
        if (!sent) _pollInFlight = false;
    }

    private static void ApplyMove(string json)
    {
        try
        {
            var rig = Rig();
            if (rig == null) return;
            float dx = 0, dy = 0, dz = 0, yaw = 0;
            foreach (Match m in NumRx.Matches(json))
            {
                float v = float.Parse(m.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture);
                switch (m.Groups[1].Value)
                {
                    case "dx": dx = v; break;
                    case "dy": dy = v; break;
                    case "dz": dz = v; break;
                    case "yaw": yaw = v; break;
                }
            }
            rig.position += new Vector3(dx, dy, dz);
            if (yaw != 0) rig.Rotate(0f, yaw, 0f);
        }
        catch { }
    }
}
