// Owner-only tools in Settings > Dev Only.
//
// Visible only to the owner accounts (@Ripo6000 and @FluxRec). The plugin
// never decides that by itself: it asks the server, which answers the admin
// API only for those two usernames (see requireAdminKey in
// server/apps/api/src/routes/admin.ts). Everyone else gets 401, so nothing is
// shown, and nobody can use the actions even with a modified client.
//
// Cards (all clones of the game's own Settings option card, see FluxUi):
//   Owner Tools     Fly · +10,000 Tokens · +5 Room Boosts · Online Players
//   Find Player     A-Z: lists players whose username starts with that letter
//   Players         up to 12 results; tap one to select it
//   Player Actions  Moderator · Developer · Remove Rank · +1,000 Tokens ·
//                   +5 Room Boosts · Send Gift · Timeout 1h · Ban · Unban ·
//                   Voice Ban 1h · Remove Voice Ban
// Results show in the Player Actions title.
using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;
using UnityEngine;

namespace RecNetPlugin.Patches;

internal static class OwnerTools
{
    private const string Marker = "FluxOwner";
    private static int _ownerState; // 0 unknown, 1 owner, -1 not owner
    private static float _nextCheck, _nextCard;
    private static string _me = "";

    private static FluxUi.OptionCard _tools, _find, _players, _actions;
    private static readonly List<string> _found = new List<string>();
    private static string _selected = "";
    private static bool _fly;
    private static bool _checkInFlight;
    // Cached rig/camera/body for FlyTick: Camera.main (scene search) and
    // GetComponentInChildren every frame were a steady frame cost while
    // flying. Unity fake-null invalidates them on room travel.
    private static Transform _rig, _camT;
    private static Rigidbody _rigBody;
    private static readonly Color SelectedColor = new Color(0.91f, 0.36f, 0.18f, 1f);
    private static readonly Color UnselectedColor = new Color(0.33f, 0.33f, 0.33f, 1f);

    internal static bool IsOwner => _ownerState == 1;

    private static readonly string[] ToolNames = { "Fly: Off", "Freeze: Off", "Maker Pen: On", "Spectate Shot", "+10,000 Tokens", "+5 Room Boosts", "Online Players" };
    private static readonly string[] Letters =
        { "A","B","C","D","E","F","G","H","I","J","K","L","M","N","O","P","Q","R","S","T","U","V","W","X","Y","Z" };
    private static readonly string[] ActionNames =
        { "Moderator", "Developer", "Remove Rank", "+1,000 Tokens", "+5 Room Boosts", "Send Gift",
          "Timeout 1h", "Ban", "Unban", "Voice Ban 1h", "Remove Voice Ban" };
    private const int PlayerSlots = 12;

    internal static void Tick()
    {
        var now = Time.realtimeSinceStartup;
        if (_ownerState == 0 && now >= _nextCheck) { _nextCheck = now + 10f; CheckOwner(); }
        if (_ownerState == 1 && now >= _nextCard) { _nextCard = now + 2.5f; EnsureCards(); }
        if (_fly) FlyTick();
    }

    private static void CheckOwner()
    {
        if (_checkInFlight) return;
        if (string.IsNullOrEmpty(SendRequestPatch.ConnectToRecNetPatch.LastAuthHeader)) return;
        _checkInFlight = true;
        bool sent = FluxHttp.Send("GET", FluxHttp.Api + "/api/admin/v1/whoami", null, null, (code, text) =>
        {
            _checkInFlight = false;
            if (code == 200)
            {
                _ownerState = 1;
                var m = UserRx.Match(text ?? "");
                if (m.Success) _me = m.Groups[1].Value;
                Plugin.Log.LogInfo($"[OWNER] owner tools unlocked for @{_me}");
            }
            else if (code == 401 || code == 403) { _ownerState = -1; Plugin.Log.LogInfo("[OWNER] not an owner account"); }
        });
        if (!sent) _checkInFlight = false;
    }

    // Re-check after an account switch.
    internal static void Reset() { _ownerState = 0; }

    private static void EnsureCards()
    {
        try
        {
            if (_tools != null && _tools.Card != null) return;
            var fps = FluxUi.FindLabel("FPS Monitor", false); // only while Dev Only is open
            if (fps == null) return;
            var page = FindPage(fps);
            if (page == null || page.Find(Marker + "Tools") != null) return;

            int at = page.childCount;
            _tools = FluxUi.CloneOptionCard(page, at, Marker + "Tools", "Owner Tools", ToolNames, 4, OnTool);
            _find = FluxUi.CloneOptionCard(page, at + 1, Marker + "Find", "Find Player", Letters, 7, i => Search(Letters[i]));
            var slots = new string[PlayerSlots];
            for (int i = 0; i < PlayerSlots; i++) slots[i] = "-";
            _players = FluxUi.CloneOptionCard(page, at + 2, Marker + "Players", "Players", slots, 4, OnPlayer);
            _actions = FluxUi.CloneOptionCard(page, at + 3, Marker + "Actions", "Player Actions (pick a player)", ActionNames, 4, OnAction);
            ShowPlayers(new List<string>());
            LoadOnline();
        }
        catch (Exception e)
        {
            Plugin.Log.LogDebug($"[OWNER] card build failed: {e.Message}");
        }
    }

    // The scrolling page that holds the Dev Only cards: the parent of the
    // card that holds "FPS Monitor" and also the "Performance HUD" card.
    private static Transform FindPage(object fpsLabel)
    {
        var t = FluxUi.GoOf(fpsLabel).transform.parent;
        for (int i = 0; t != null && i < 10; i++, t = t.parent)
            if (FluxUi.LabelUnder(t, "Performance HUD") != null && FluxUi.LabelUnder(t, "Developer Display") != null)
                return t;
        return null;
    }

    private static void Status(string msg)
    {
        Plugin.Log.LogInfo("[OWNER] " + msg);
        if (_actions?.Title != null) FluxUi.SetText(_actions.Title, msg);
    }

    // ---- Owner Tools -----------------------------------------------------------------
    private static void OnTool(int i)
    {
        switch (i)
        {
            case 0:
                _fly = !_fly;
                if (_tools?.OptionLabels[0] != null) FluxUi.SetText(_tools.OptionLabels[0], _fly ? "Fly: On" : "Fly: Off");
                Plugin.Log.LogInfo($"[OWNER] fly {(_fly ? "on" : "off")} (Space up, Left Ctrl down) rig='{RigPath()}'");
                break;
            case 1:
                TrollClientPatch.SetFrozen(!TrollClientPatch.Frozen);
                if (_tools?.OptionLabels[1] != null) FluxUi.SetText(_tools.OptionLabels[1], TrollClientPatch.Frozen ? "Freeze: On" : "Freeze: Off");
                break;
            case 2:
                TrollClientPatch.MakerPenGranted = !TrollClientPatch.MakerPenGranted;
                if (_tools?.OptionLabels[2] != null) FluxUi.SetText(_tools.OptionLabels[2], TrollClientPatch.MakerPenGranted ? "Maker Pen: On" : "Maker Pen: Off");
                break;
            case 3: TrollClientPatch.CaptureAndUpload(); Status("Spectate shot sent"); break;
            case 4: Post("tokens/grant", FluxHttp.Json(("username", Me()), ("amount", 10000)), "+10,000 tokens for you"); break;
            case 5: Post("boosts/grant", FluxHttp.Json(("username", Me()), ("count", 5)), "+5 Room Boosts for you"); break;
            case 6: LoadOnline(); break;
        }
    }

    private static string Me()
    {
        if (!string.IsNullOrEmpty(_me)) return _me;
        return "Ripo6000";
    }

    // ---- players ---------------------------------------------------------------------
    private static readonly Regex UserRx = new Regex("\"username\"\\s*:\\s*\"([^\"]+)\"");

    private static void LoadOnline()
    {
        FluxHttp.Send("GET", FluxHttp.Api + "/api/admin/v1/players/online", null, null, (code, text) =>
        {
            if (code != 200) { Status($"Online list failed (HTTP {code})"); return; }
            ShowPlayers(Parse(text));
            if (_players?.Title != null) FluxUi.SetText(_players.Title, $"Players online ({_found.Count})");
        });
    }

    private static void Search(string prefix)
    {
        FluxHttp.Send("GET", FluxHttp.Api + "/api/admin/v1/players/search?q=" + Uri.EscapeDataString(prefix), null, null, (code, text) =>
        {
            if (code != 200) { Status($"Search failed (HTTP {code})"); return; }
            ShowPlayers(Parse(text));
            if (_players?.Title != null) FluxUi.SetText(_players.Title, $"Players starting with {prefix} ({_found.Count})");
        });
    }

    private static List<string> Parse(string json)
    {
        var list = new List<string>();
        foreach (Match m in UserRx.Matches(json ?? ""))
            if (!list.Contains(m.Groups[1].Value)) list.Add(m.Groups[1].Value);
        return list;
    }

    private static void ShowPlayers(List<string> names)
    {
        _found.Clear();
        _found.AddRange(names);
        if (_players == null) return;
        for (int i = 0; i < _players.Options.Count; i++)
        {
            var opt = _players.Options[i];
            if (opt == null) continue;
            bool has = i < names.Count;
            opt.SetActive(has);
            if (has && _players.OptionLabels[i] != null) FluxUi.SetText(_players.OptionLabels[i], "@" + names[i]);
        }
        FluxUi.SetSelected(_players, _found.IndexOf(_selected), SelectedColor, UnselectedColor);
    }

    private static void OnPlayer(int i)
    {
        if (i >= _found.Count) return;
        _selected = _found[i];
        FluxUi.SetSelected(_players, i, SelectedColor, UnselectedColor);
        Status($"Player Actions: @{_selected}");
    }

    // ---- actions on the selected player -------------------------------------------------
    private static void OnAction(int i)
    {
        if (string.IsNullOrEmpty(_selected)) { Status("Pick a player first"); return; }
        var u = _selected;
        switch (ActionNames[i])
        {
            case "Moderator": Post("ranks/set", FluxHttp.Json(("username", u), ("rank", "community_mod")), $"@{u} is now a moderator (next login)"); break;
            case "Developer": Post("ranks/set", FluxHttp.Json(("username", u), ("rank", "developer")), $"@{u} is now a developer (next login)"); break;
            case "Remove Rank": Post("ranks/set", FluxHttp.Json(("username", u), ("rank", "none")), $"@{u} rank removed"); break;
            case "+1,000 Tokens": Post("tokens/grant", FluxHttp.Json(("username", u), ("amount", 1000)), $"+1,000 tokens to @{u}"); break;
            case "+5 Room Boosts": Post("boosts/grant", FluxHttp.Json(("username", u), ("count", 5)), $"+5 Room Boosts to @{u}"); break;
            case "Send Gift": Post("gifts/grant", FluxHttp.Json(("username", u)), $"Gift sent to @{u}"); break;
            case "Timeout 1h": Post("bans/create", FluxHttp.Json(("username", u), ("reason", "Timed out by Flux Rec staff"), ("duration_minutes", 60)), $"@{u} timed out for 1 hour"); break;
            case "Ban": Post("bans/create", FluxHttp.Json(("username", u), ("reason", "Banned by Flux Rec staff"), ("duration_minutes", 0)), $"@{u} banned"); break;
            case "Unban": Post("bans/lift", FluxHttp.Json(("username", u)), $"@{u} unbanned"); break;
            case "Voice Ban 1h": Post("voiceban/set", FluxHttp.Json(("username", u), ("duration_minutes", 60)), $"@{u} voice banned for 1 hour"); break;
            case "Remove Voice Ban": Post("voiceban/set", FluxHttp.Json(("username", u), ("duration_minutes", -1)), $"@{u} voice ban removed"); break;
        }
    }

    private static void Post(string path, string body, string ok)
    {
        Status("Working...");
        FluxHttp.Send("POST", FluxHttp.Api + "/api/admin/v1/" + path, body, "application/json", (code, text) =>
        {
            if (code == 200) Status(ok + " ✓");
            else
            {
                var m = Regex.Match(text ?? "", "\"error\"\\s*:\\s*\"([^\"]+)\"");
                Status($"Failed: {(m.Success ? m.Groups[1].Value : "HTTP " + code)}");
            }
        });
    }

    // ---- fly ---------------------------------------------------------------------------
    // Moves the local player's rig (the camera's top-level parent) up/down with
    // Space / Left Ctrl and forward with W while flying. Gravity keeps pulling, so
    // this is a hover-style fly; it only moves YOUR rig locally like walking does.
    private static Transform Rig()
    {
        if (_rig != null) return _rig;
        var cam = Camera.main;
        if (cam == null) return null;
        _camT = cam.transform;
        var t = _camT;
        while (t.parent != null) t = t.parent;
        _rig = t;
        _rigBody = null;
        return t;
    }

    private static string RigPath()
    {
        var cam = Camera.main;
        if (cam == null) return "no camera";
        var parts = new List<string>();
        for (var t = cam.transform; t != null; t = t.parent) parts.Add(t.name);
        parts.Reverse();
        return string.Join("/", parts);
    }

    private static void FlyTick()
    {
        try
        {
            var rig = Rig();
            if (rig == null) return;
            float dt = Time.unscaledDeltaTime;
            var move = Vector3.zero;
            if (Input.GetKey(KeyCode.Space)) move.y += 1f;
            if (Input.GetKey(KeyCode.LeftControl)) move.y -= 1f;
            if (Input.GetKey(KeyCode.W) && _camT != null) move += _camT.forward;
            if (move != Vector3.zero) rig.position += move * 6f * dt;
            // Cancel falling while flying.
            if (_rigBody == null) _rigBody = rig.GetComponentInChildren<Rigidbody>();
            var rb = _rigBody;
            if (rb != null && rb.velocity.y < 0f)
                rb.velocity = new Vector3(rb.velocity.x, 0f, rb.velocity.z);
        }
        catch { }
    }
}
