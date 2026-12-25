using System;
using BepInEx;
using BepInEx.Configuration;
using BepInEx.Logging;
using BepInEx.Unity.IL2CPP;
using HarmonyLib;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace RecNetPlugin;

[BepInPlugin("net.rec.plugin", "RecNet Plugin", "1.0.0")]
public class Plugin : BasePlugin
{
    internal static new ManualLogSource Log;

    /// Append a line to STOREBUGLOG.txt in the game dir. Append-only, so it
    /// survives the crash + relaunch that wipes BepInEx's LogOutput.log.
    /// Used for Store-page diagnostics.
    public static void StoreBugLog(string line)
    {
        try
        {
            var logPath = System.IO.Path.Combine(System.IO.Directory.GetCurrentDirectory(), "STOREBUGLOG.txt");
            System.IO.File.AppendAllText(logPath, $"[{System.DateTime.Now:HH:mm:ss.fff}] {line}\n");
        }
        catch { }
    }

    public static ConfigEntry<string> AppIdRT { get; private set; }
    public static ConfigEntry<string> AppIdVoice { get; private set; }
    public static ConfigEntry<string> AppIdChat { get; private set; }
    public static ConfigEntry<string> ServerHostname { get; private set; }
    public static ConfigEntry<bool> MidSessionFailover { get; private set; }
    public static ConfigEntry<string> FailoverHost { get; private set; }
    public static ConfigEntry<string> FluxTheme { get; private set; }
    public static ConfigEntry<bool> EnableAdvancedSettings { get; private set; }
    public static ConfigEntry<string> PhotonHostname { get; private set; }
    public static ConfigEntry<int> PhotonPort { get; private set; }
    public static ConfigEntry<bool> Debug { get; private set; }
    public static ConfigEntry<bool> SimulateDUIDMismatch { get; private set; }
    public static ConfigEntry<bool> SuppressDUIDMismatch { get; private set; }
    public static ConfigEntry<bool> CorruptStoredDUID { get; private set; }
    public static ConfigEntry<bool> RestoreStoredDUID { get; private set; }
    public static ConfigEntry<string> DeviceIdResponseOverride { get; private set; }
    public static ConfigEntry<int> DeviceIdResponseStatus { get; private set; }
    public static ConfigEntry<bool> DisableSignatureVerification { get; private set; }
    public static ConfigEntry<bool> DisableTelemetry { get; private set; }
    public static ConfigEntry<bool> ForceNewWatchUI { get; private set; }
    public static ConfigEntry<bool> ForceIsDeveloper { get; private set; }
    public static ConfigEntry<bool> EnableFluxPlus { get; private set; }
    public static ConfigEntry<bool> EnablePlusBalance { get; private set; }
    public static ConfigEntry<bool> FixPresenceMapping { get; private set; }
    public static ConfigEntry<bool> EnableUltraGraphics { get; private set; }
    public static ConfigEntry<bool> EnableFluxPairing { get; private set; }
    public static ConfigEntry<bool> EnablePlayButton { get; private set; }
    public static ConfigEntry<string> PairingAuthHostOverride { get; private set; }
    public static ConfigEntry<string> PairedFluxAccount { get; private set; }
    public static ConfigEntry<bool> EnableDevNametagBadge { get; private set; }
    public static ConfigEntry<bool> EnableFluxHomeBranding { get; private set; }
    public static ConfigEntry<string> HomeTabLabels { get; private set; }
    public static ConfigEntry<bool> EnableModBadge { get; private set; }
    public static ConfigEntry<string> ModeratorAccountIds { get; private set; }
    public static ConfigEntry<int> HeartbeatMinIntervalSeconds { get; private set; }
    public static ConfigEntry<int> CommandPollIntervalSeconds { get; private set; }
    public static ConfigEntry<bool> ImageDiskCache { get; private set; }
    public static ConfigEntry<bool> StaticConfigCache { get; private set; }
    public static ConfigEntry<bool> UiResponseCache { get; private set; }

    private static bool _corruptDone;

    public override void Load()
    {
        Log = base.Log;

        // STOREBUGLOG: session header so Armin knows where a new run starts
        StoreBugLog("\n===== STOREBUGLOG session started " +
                    System.DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " =====");

        AppIdRT = Config.Bind("Photon", "App Id Realtime", "", "Photon Realtime App ID");
        AppIdVoice = Config.Bind("Photon", "App Id Voice", "", "Photon Voice App ID");
        AppIdChat = Config.Bind("Photon", "App Id Chat", "", "Photon Chat App ID");
        EnableAdvancedSettings = Config.Bind("Advanced", "Enabled Advanced Settings", false, "Allows other fields below in the advanced section to be modified.");
        PhotonHostname = Config.Bind("Advanced", "Photon NameServer", "", "Custom Photon NameServer");
        PhotonPort = Config.Bind("Advanced", "Photon NameServer Port", 0, "Custom Photon NameServer Port (if 0, it will be default)");
        ServerHostname = Config.Bind("Server", "RecNet NameServer Host", "https://ns.ripo-ripoteam.workers.dev", "Host for the RecNet NameServer.");
        MidSessionFailover = Config.Bind("Server", "Mid-Session CMO Failover", true, "If Cloudflare answers 5xx / stops answering mid-session (daily limit), silently point FUTURE game requests at the CMO host so play continues in the dorm without a relaunch. Failed requests are never replayed (no double purchase/matchmake/chat); only new requests move. Set false to stay on Cloudflare no matter what.");
        FailoverHost = Config.Bind("Server", "Failover Host", "vm-server.madebycmo.com", "CMO host used by mid-session failover. Must serve the full game API on one origin.");
        Debug = Config.Bind("Advanced", "Debug", false, "Show debug logs (HTTP tracing, etc. WARNING: will include sensitive information such as passwords and auth tokens in the logs, be careful when sharing them!)");
        SimulateDUIDMismatch = Config.Bind("Advanced", "Simulate DUID Mismatch", false, "Force CheckForDUIDMismatch to return TRUE (fakes the comparison only). Reproduces the hang path but does not corrupt any stored value. Leave false for normal play.");
        SuppressDUIDMismatch = Config.Bind("Advanced", "Suppress DUID Mismatch", true, "Force CheckForDUIDMismatch to return FALSE (the workaround fix, ON by default): the client never migrates and never takes the Create Account hang path. No-op on healthy machines (the real check returns false anyway); on mismatched machines it skips the hang. Set false only to observe the real mismatch behavior for debugging.");
        CorruptStoredDUID = Config.Bind("Advanced", "Corrupt Stored DUID", false, "ONE-SHOT TEST: on next launch, write a truncated device id into the DUID pref via the game's own WriteDUIDs, producing a genuinely corrupt STORED value (real current id) — exactly the friend's condition. After it logs '[CORRUPT] wrote', set this back to false and relaunch to drive the real mismatch path. Use 'Restore Stored DUID' to undo.");
        RestoreStoredDUID = Config.Bind("Advanced", "Restore Stored DUID", false, "ONE-SHOT UNDO: on next launch, call WriteDUIDs with the real device id, overwriting any corrupt stored value with a good one. Set back to false after it logs '[CORRUPT] restored'.");
        DeviceIdResponseOverride = Config.Bind("Advanced", "DeviceId Response Override", "", "Replace the body of the PlayerReporting/v1/deviceId response with this text, to test what shape the client will accept. Empty = leave the server's response alone.");
        DeviceIdResponseStatus = Config.Bind("Advanced", "DeviceId Response Status", 200, "HTTP status to force on the PlayerReporting/v1/deviceId response. Only applies when the override body is set.");

        DisableSignatureVerification = Config.Bind("Signing", "Disable Signature Verification", true, "Force RSA signature verification to succeed (ON by default), so the client stops checking that images are signed with Rec Room's private key. This is what lets a self-hosted server serve its own images without the baked-in modulus matching. NOTE: this forces ALL mscorlib RSA verification to pass, not just image signatures — that breadth is deliberate, see CLAUDE.md.");

        DisableTelemetry = Config.Bind("Analytics", "Disable Telemetry", true, "Stop the client reporting to third-party telemetry services (ON by default). Covers: Amplitude analytics (every AmplitudeAnalyticsClient.Log* call plus any upload to amplitude.com, so batches queued in earlier sessions can't be flushed later); the data-collection endpoint (any host whose name starts with 'datacollection', e.g. datacollection.recflare.net); and Backtrace crash reports, minidumps and metrics to submit.backtrace.io. Blocked uploads get a synthetic 200 so the client carries on as if they had been accepted. It also asks Unity's own Analytics and Performance Reporting to switch off, but that part is KNOWN NOT TO WORK on this game build — those send from native engine code and the opt-out is refused, so perf-events.cloud.unity3d.com uploads continue; see the [UNITY-TELEMETRY] line in LogOutput.log. Not covered: RudderStack, gamesight, and minidumps sent by the native crash handler on the launch after a hard crash. Set false to let all of it through.");

        ForceNewWatchUI = Config.Bind("Watch", "Force New Watch UI", true, "Force the 2023 client's new Watch UI (RRUI) on by forcing its Statsig gate getters to true (ON by default). The client fetches Statsig gates directly from statsigapi.net — not from our backend — so without this the client always renders the legacy watch UI. Set false to fall back to the legacy watch if the new UI renders empty tabs.");

        ForceIsDeveloper = Config.Bind("Developer", "Force IsDeveloper", true, "Force SessionManager.get_IsDeveloper() to true, unlocking the client's developer-gated UI (ON by default). This reveals the developer slider in Settings, the dev badge on profiles, and other HideIfNotDeveloper UI elements. The backend also flags the account, but this works even if the backend flag is lost.");

        EnableFluxPlus = Config.Bind("Plus", "Enable Flux Rec Plus", true, "Rebrand Rec Room Plus to Flux Rec Plus and replace the Steam real-money purchase with a 10,000-token purchase (ON by default). Intercepts BuyRRPlusMembership() to prevent the Steam store from opening. Set false to restore the original (broken) Steam flow.");

        EnablePlusBalance = Config.Bind("Plus", "Show Token Balance", true, "Show the player's token balance next to the Buy button on the Flux Rec+ membership page (ON by default). Refreshes from GET /api/storefronts/v4/balance/2 each time the page opens. Set false to hide it.");

        FixPresenceMapping = Config.Bind("Presence", "Fix Appear Online To Mapping", true, "Fix the Game Settings -> Experience -> PRESENCE slider so All/Friends/Favorites/No One store the correct values (ON by default). The slider's notch labels run opposite to the internal enum order, so without this selecting \"All\" stores Offline (\"No One\"). Set false if a future client build ships the labels in enum order.");

        EnableUltraGraphics = Config.Bind("Graphics", "Enable Ultra Graphics", true, "High already maps to Ultra=3 (the PC ceiling in this build) — this patch just ensures the 4 runtime-settable Unity quality knobs are maxed when the game boots: 8x MSAA, 4 pixel lights, 150m shadow distance, 2x LOD bias (ON by default). Low/Medium/High presets are untouched. Set false to skip the knob maxing.");

        EnableFluxPairing = Config.Bind("Pairing", "Enable Flux Pairing", true, "Link the in-game account to a Flux Social account via a 6-digit pairing code (OAuth 2.0 device flow, RFC 8628). Press F8 in-game to open the Flux Connect window. Set false to disable the overlay.");
        PairingAuthHostOverride = Config.Bind("Pairing", "Auth Host Override", "", "Override the auth worker host used for pairing (empty = derived from the RecNet NameServer host by swapping ns. -> auth.).");
        PairedFluxAccount = Config.Bind("Pairing", "Paired Flux Account", "", "Flux account this game is paired with (set automatically after pairing completes; clear to unpair).");

        EnableDevNametagBadge = Config.Bind("Badges", "Enable Dev Nametag Badge", true, "Render an orange \"DEV\" badge above the nametag of developer players (ON by default). The badge is created once per nametag and follows the nametag's own visibility. Set false to disable.");

        EnableModBadge = Config.Bind("Badges", "Enable Mod Badge", true, "Render a blue/green \"MOD\" badge above the nametag of community moderators (ON by default). The badge is created once per nametag and follows the nametag's own visibility. Set false to disable.");
        ModeratorAccountIds = Config.Bind("Badges", "Moderator Account IDs", "", "Comma-separated list of account IDs or usernames that should show the MOD badge. Fallback used when the client's own IsModerator flag is unavailable. Empty = rely on the client flag only.");

        EnableFluxHomeBranding = Config.Bind("Home", "Enable Flux Home Branding", true, "Show the \"FLUX REC\" logo above the tab row on the home screen and ensure the tab icon labels (\"Rooms\" labels) are visible (ON by default). Covers HomeLogoPatch + HomeLabelsPatch; coexists with the Play button and the Flux Connect button. Set false to keep the stock home screen.");
        FluxTheme = Config.Bind("Themes", "Theme", "Default", "Colour theme for the Watch, Maker Pen and world UI: Default, Light, Dark, Flux Rec, Animated, Purple, Green or Pink. Pick it in Settings > Visuals > Themes; it is also saved to your account.");
        Patches.FluxThemes.Init();
        HomeTabLabels = Config.Bind("Home", "Home Tab Labels", "Rec Center;Dorm Room;Club;This Room;Events", "Semicolon-separated labels applied left-to-right to the home screen tab buttons (\"Rooms\" labels). The patch logs each tab's ORIGINAL label at Info on first run so you can verify the order and names against your client build — adjust this list if they don't match. Labels are only applied when the count matches the tab count; empty = leave label text unchanged.");

        HeartbeatMinIntervalSeconds = Config.Bind("Network", "Heartbeat Min Interval Seconds", 120, "Minimum seconds between real presence heartbeats sent to the server (ON at 120 by default). The client heartbeats every ~15-30s; beats inside this window are answered locally by replaying the last real response, which is what the server would return anyway (presence TTL is 900s server-side). Lower = fresher presence echo, more requests. Clamped to 30-300.");
        CommandPollIntervalSeconds = Config.Bind("Network", "Command Poll Interval Seconds", 120, "Seconds between client-command polls while idle (default 120; polls stay at 5s for 2 minutes after a command lands, and back off to 600s on failure). Commands normally ride the presence heartbeat at no extra request cost; this poll is only the fallback when heartbeats are not flowing. The server may override this per-poll with pollAfterSeconds. Clamped to 30-600.");
        ImageDiskCache = Config.Bind("Network", "Image Disk Cache", true, "Cache img/cdn images on disk (BepInEx/cache/flux-img, 7 days, 512MB cap) and dedupe concurrent loads of the same image, so reopening store/profile/room grids does not refetch every thumbnail (ON by default). Set false to always load images from the network.");
        UiResponseCache = Config.Bind("Network", "UI Response Cache", true, "Cache safe UI GETs and read-only bulk lookups in memory for 15 seconds, so reopening Watch/Play/profile/room pages is instant instead of refetching every list (ON by default). Any write clears the cache, and chat/messages/notifications/presence/balances are never cached. Set false to always fetch fresh.");
        StaticConfigCache = Config.Bind("Network", "Static Config Cache", true, "Cache the static login GETs (nameserver document, /api/config/*, gameconfigs, islanded versions, voice config) on disk within the server's own Cache-Control TTLs, so relaunches skip them (ON by default). Version-check and per-account requests are never cached. Set false to always fetch fresh.");

        EnablePlayButton = Config.Bind("Home", "Enable Play Button", true, "Add a \"Play\" tab to the home screen tab row (Rooms/Clubs/Items/Inventions/Creators). The tab is a same-style clone of the Rooms tab, relabeled \"Play\", with its click handler replaced by the game's own Play navigation (WatchUI.ShowScreenAndGoToPlay). Set false to skip it.");

        // Not a patch — Unity's telemetry has a real opt-out, so we just set it. Retried from
        // OnSceneLoaded until it takes, since the native setters can refuse this early.
        Patches.UnityTelemetryPatch.Apply();

        // Statsig-gate force-on: retried from OnSceneLoaded until every getter is patched, since
        // the declaring type may live in an assembly that isn't loaded yet at plugin Load().
        // DISABLED v0.1.45: Causing black screen crash. Re-enable after fixing.
        // Patches.WatchUIPatch.Apply();

        // Developer flag force-on: retried from OnSceneLoaded until patched, since
        // SessionManager may not be loaded yet at plugin Load().
        Patches.DeveloperPatch.Apply();
        Patches.TrollClientPatch.Apply();

        // Flux Rec Plus rebrand + token purchase: retried from OnSceneLoaded
        // until patched, since the commerce types may not be loaded yet.
        Patches.FluxPlusPatch.Apply();

        // Plus price display fix: replaces the red "Error loading membership prices"
        // with the Flux Rec+ token price. Retried from OnSceneLoaded.
        Patches.PlusPricePatch.Apply();

        // Token balance label next to the Plus page Buy button.
        Patches.PlusBalancePatch.Apply();

        // Nametag badge patch: renders Dev/Community Mod badges above nametag
        // (precise, minimal — no broad method scanning).
        Patches.NametagBadgePatch.Apply();
        // StoreCrashGuardPatch REMOVED 2026-09-25: the user explicitly rejected
        // broad exception suppression. The Store blank page needs a real root-cause
        // fix, not a guard that masks it.

        // Presence slider mapping fix (write+read inversion) and the Ultra
        // graphics hook: same retry-on-scene-load pattern as the watch gates.
        Patches.PresenceMappingPatch.Apply();
        Patches.LowEndGraphicsPatch.Apply();
        Patches.UltraGraphicsPatch.Apply();

        // Flux Connect pairing overlay (F8): standalone IMGUI window, no game
        // types touched — safe to retry from OnSceneLoaded like the rest.
        Patches.FluxPairingPatch.Apply();

        // Visible "Flux Connect" button: floating top-right IMGUI button that
        // opens the pairing overlay (same as F8). Also standalone IMGUI.
        Patches.FluxConnectButton.Apply();

        // Play button beside Create on the home screen (clone + relabel):
        // retried from OnSceneLoaded until the home screen exists (no-op once done).
        // DISABLED v0.1.45: Causing black screen crash. Re-enable after fixing.
        // Patches.PlayButtonPatch.Apply();

        // Play button visibility: DISABLED - the Statsig hide patch did not work
        // on the 2023 client (v0.1.39). Reverting to legacy UI approach instead.
        // Patches.PlayButtonVisibilityPatch.Apply();

        // Flux home logo above the tab row: retried from OnSceneLoaded until
        // the RRUI home screen exists (no-op once inserted).
        Patches.HomeLogoPatch.Apply();

        // Rooms labels under the home tab icons: same retry pattern (no-op
        // once verified). Re-activates disabled labels, then sets label text
        // from [Home] Home Tab Labels. Only touches stock tab buttons — never
        // the Play clone ("_Play" suffix).
        Patches.HomeLabelsPatch.Apply();

        // Play button on the 2023.04.14 home screen icon row: unhides the
        // existing (hidden) Play button, or clones Create as fallback.
        Patches.HomePlayButtonPatch.Apply();

        // Persistent time-based retry driver for the UI-discovery patches
        // above (Play button, Connect tab, Ultra, home logo, home labels):
        // their targets all build asynchronously INSIDE a scene (home tab
        // row post-login, Settings page on first open), long after
        // sceneLoaded fires, so scene-load retries alone never coincide
        // with the UI existing. The driver re-ticks each patch every 2s
        // until it reports IsSettled, then idles — it never self-destructs,
        // because home UI rebuilds on login. Idempotent — also re-armed from
        // OnSceneLoaded in case plugin-load-time creation failed.
        Patches.UiDiscoveryRetry.Ensure();

        Harmony.CreateAndPatchAll(typeof(Plugin).Assembly);

        // be.788: UnityAction<T0,T1> ctor no longer accepts a managed method group;
        // convert via DelegateSupport instead.
        SceneManager.sceneLoaded += Il2CppInterop.Runtime.DelegateSupport.ConvertDelegate<UnityEngine.Events.UnityAction<Scene, LoadSceneMode>>(
            new Action<Scene, LoadSceneMode>(OnSceneLoaded));
    }

    private void OnSceneLoaded(Scene scene, LoadSceneMode mode)
    {
        // Keep the UI-discovery retry driver alive (idempotent): covers the
        // case where plugin-load-time creation failed. Re-arms every patch
        // for immediate retry — scene transitions rebuild the home UI
        // (login rebuilds it entirely), so a patch settled in the previous
        // scene must not stay silent. The driver itself never destroys
        // itself; it idles once every patch is settled.
        Patches.UiDiscoveryRetry.Ensure();
        Patches.UiDiscoveryRetry.NotifySceneChanged();

        // No-op once the switches have stuck; must run before the early return below.
        Patches.UnityTelemetryPatch.Apply();

        // Retry until every Statsig watch gate is patched (no-op once done).
        // DISABLED v0.1.45: Causing black screen crash. Re-enable after fixing.
        // Patches.WatchUIPatch.Apply();

        // Retry the developer flag force until patched (no-op once done).
        Patches.DeveloperPatch.Apply();
        Patches.TrollClientPatch.Apply();

        // Retry the Flux Rec Plus patch until patched (no-op once done).
        Patches.FluxPlusPatch.Apply();

        // Retry the Plus price display fix (no-op once done).
        Patches.PlusPricePatch.Apply();

        // Retry the Plus balance label setup (no-op once installed).
        Patches.PlusBalancePatch.Apply();

        // Retry the nametag badge patch until patched (no-op once done).
        Patches.NametagBadgePatch.Apply();

        // StoreCrashGuardPatch REMOVED 2026-09-25 (see above) — not retried.

        // Retry the presence-mapping fix and the Ultra graphics button until
        // their target types / the settings page are available (no-op once done).
        Patches.PresenceMappingPatch.Apply();
        Patches.LowEndGraphicsPatch.Apply();
        Patches.UltraGraphicsPatch.Apply();

        // Retry the Flux Connect pairing overlay setup (no-op once created).
        Patches.FluxPairingPatch.Apply();

        // Retry the floating Flux Connect button setup (no-op once created).
        Patches.FluxConnectButton.Apply();

        // Retry the Flux home logo insertion until the RRUI home screen
        // exists (no-op once inserted).
        Patches.HomeLogoPatch.Apply();

        // Retry the Rooms-labels pass until the home tab row exists (no-op
        // once verified).
        Patches.HomeLabelsPatch.Apply();

        // Retry the home-screen Play button unhide until the icon row exists.
        Patches.HomePlayButtonPatch.Apply();

        // Retry the Play button clone until the home screen exists (no-op once done).
        // DISABLED v0.1.45: Causing black screen crash. Re-enable after fixing.
        // Patches.PlayButtonPatch.Apply();

        // CheatManager boots us out of rooms when it runs, but it's ALSO the DUID service the DI
        // container resolves for account creation / login (destroying it removes that service).
        // So instead of destroying it, *deactivate* the GameObject: it stops running (no Update /
        // coroutines, so no boot) while the component still exists, so the DI container can still
        // resolve PGECJHKNIEN and call its DUID methods. It's recreated per scene, so deactivate
        // each freshly-spawned (active) instance on every load. (GameObject.Find only returns active
        // objects, so once deactivated it isn't found again.)
        var cheatMgr = GameObject.Find("GameRoot/(Startup)(Clone)/Core Systems/[CheatManager]");
        if (cheatMgr == null)
            return;

        // One-shot corruption for testing: must run while the component is still active (before we
        // deactivate it below), because it calls the live CheatManager.WriteDUIDs().
        if (CorruptStoredDUID.Value && !_corruptDone)
            _corruptDone = Patches.CorruptDUIDPatch.CorruptStored(cheatMgr);
        else if (RestoreStoredDUID.Value && !_corruptDone)
            _corruptDone = Patches.CorruptDUIDPatch.RestoreStored(cheatMgr);

        cheatMgr.SetActive(false);
        Log.LogInfo("cheatmanager deactivated");
    }
}
