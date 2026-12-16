// Client-side troll/owner effects that have no server lever, implemented
// where they actually live: in the target's own client.
//
// What is real here:
//  - Hide "report card" UI on player profiles (label/GameObject scan, the
//    same discovery pattern FluxUi uses for settings cards). Reporting
//    itself is untouched — only the report-CARD entry point is hidden.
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
// Command channel: this client polls GET {api}/api/client-commands/poll
// every 2s while signed in (one in flight at a time) and applies any commands addressed to it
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
    private static float _nextHideScan, _nextPoll, _nextSlowScan;
    private static Vector3 _frozenAt;
    private static bool _frozenAtSet;
    private static bool _loggedHide;
    private static bool _pollInFlight;
    // Cached report-card targets + rig: the 1s full TMP-label scan
    // (FindObjectsOfType over every label + a wrapper alloc per label) and
    // per-frame Camera.main / GetComponentInChildren were a measurable
    // frame hitch. Full scan now runs only while no live target is cached
    // (profile not open yet, or its UI was destroyed); a cached target is
    // re-hidden with a cheap activeSelf check, so pooled profile UI that
    // reactivates on reopen is hidden the same frame it appears.
    private static readonly System.Collections.Generic.List<GameObject> _hiddenTargets =
        new System.Collections.Generic.List<GameObject>();
    private static Transform _rig;
    private static Rigidbody _rigBody;

    // ---- Harmony gates ------------------------------------------------------
    // Retried from Plugin.Load / OnSceneLoaded until both getters are found
    // (declaring type may not be loaded yet), same pattern as DeveloperPatch.
    internal static void Apply()
    {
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
        // Cheap path first: re-hide cached targets (no scan, no allocs).
        bool haveLiveTarget = RehideCached();
        // Full scan: 2s cadence until a target is cached, then only a 10s
        // sweep in case a different profile built a fresh report card while
        // the pooled one is still alive.
        if ((!haveLiveTarget && now >= _nextHideScan) || now >= _nextSlowScan)
        {
            _nextHideScan = now + 1f;
            _nextSlowScan = now + 10f;
            HideReportCard();
        }
        if (now >= _nextPoll) { _nextPoll = now + 10f; PollCommands(); }
        if (Frozen) FreezeTick();
    }

    // True while at least one cached target still exists (active or pooled
    // inactive). Destroyed entries (Unity fake-null) are pruned; when the
    // last one goes, Tick resumes the throttled full scan.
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

    // ---- hide report card ---------------------------------------------------
    private static void HideReportCard()
    {
        try
        {
            foreach (var label in FluxUi.AllLabels(false))
            {
                var text = FluxUi.GetText(label);
                var go = FluxUi.GoOf(label);
                bool hit = text.IndexOf("report card", StringComparison.OrdinalIgnoreCase) >= 0 || text.IndexOf("get report", StringComparison.OrdinalIgnoreCase) >= 0
                           || go.name.IndexOf("ReportCard", StringComparison.OrdinalIgnoreCase) >= 0;
                if (!hit) continue;
                // Deactivate the clickable ancestor (the button/card), not
                // just the text, so no invisible button remains.
                var t = go.transform;
                GameObject target = go;
                for (int i = 0; t != null && i < 6; i++, t = t.parent)
                {
                    if (t.GetComponent<Button>() != null) { target = t.gameObject; break; }
                    if (t.name.IndexOf("ReportCard", StringComparison.OrdinalIgnoreCase) >= 0) target = t.gameObject;
                }
                if (!_hiddenTargets.Contains(target)) _hiddenTargets.Add(target);
                if (target.activeSelf)
                {
                    target.SetActive(false);
                    if (!_loggedHide) { _loggedHide = true; Plugin.Log.LogInfo($"[TROLL] report card hidden ('{text}' on {target.name})"); }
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

    private static void PollCommands()
    {
        if (_pollInFlight) return; // slow network must not stack polls up
        if (string.IsNullOrEmpty(SendRequestPatch.ConnectToRecNetPatch.LastAuthHeader)) return;
        _pollInFlight = true;
        bool sent = FluxHttp.Send("GET", FluxHttp.Api + "/api/client-commands/poll", null, null, (code, text) =>
        {
            _pollInFlight = false;
            if (code != 200 || string.IsNullOrEmpty(text)) return; // no channel yet: harmless
            // Fast path: the common empty poll skips both regex scans.
            if (text.IndexOf("\"action\"", StringComparison.Ordinal) < 0) return;
            foreach (Match m in ActionRx.Matches(text))
            {
                switch (m.Groups[1].Value)
                {
                    case "fly_on": FlyGranted = true; break;
                    case "fly_off": FlyGranted = false; break;
                    case "makerpen_on": MakerPenGranted = true; break;
                    case "makerpen_off": MakerPenGranted = false; break;
                    case "freeze": SetFrozen(true); break;
                    case "unfreeze": SetFrozen(false); break;
                    case "screenshot": CaptureAndUpload(); break;
                    case "move": ApplyMove(text); break;
                }
                Plugin.Log.LogInfo($"[TROLL] command applied: {m.Groups[1].Value}");
            }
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
