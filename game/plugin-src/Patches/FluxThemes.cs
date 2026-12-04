// Flux Rec colour themes.
//
// Settings > Visuals gets a "Themes" card right under Graphics Quality, built
// from a clone of the game's own Graphics Quality card (same look, same radio
// buttons). Picking a theme recolours every live uGUI/TextMeshPro graphic:
// the Watch UI, its background panels, text, icons, the Maker Pen menus and
// world-space screens/buttons.
//
// How the recolour works (and why it doesn't lag):
//  - Every 0.75 s we look at the active Graphic components (one FindObjectsOfType
//    call). Each graphic's ORIGINAL colour is remembered, and the theme colour
//    is derived from it by role: accent (the game's oranges/reds), light
//    surfaces (cream panels, chips), dark ink (text and icons) and greys.
//    Dark mode flips surfaces and ink together, so text always stays readable.
//  - If the game changes a colour itself (hover, selection), the new value is
//    taken as the original and re-themed on the next pass — no fighting.
//  - Pure white sprite tints (full-colour icons, thumbnails) and RawImages
//    (photos, room images, avatars) are never touched.
//  - The animated theme only re-tints the remembered accent graphics, at 20 Hz.
//
// The pick is saved locally (BepInEx config) and to the player's account via
// the playersettings service (key "FluxTheme"), and read back after login, so
// it follows the player to any PC.
using System;
using System.Collections.Generic;
using UnityEngine;
using UnityEngine.UI;

namespace RecNetPlugin.Patches;

internal static class FluxThemes
{
    internal const string SettingKey = "FluxTheme";
    private const string CardMarker = "FluxThemesCard";

    internal static readonly string[] Names =
        { "Default", "Light", "Dark", "Flux Rec", "Animated", "Purple", "Green", "Pink" };

    private static int _current;            // index into Names
    private static bool _loadedFromAccount;
    private static FluxUi.OptionCard _card;

    private sealed class Entry { public Graphic G; public Color Orig; public Color Applied; public bool Accent; }
    private static readonly Dictionary<int, Entry> Tracked = new Dictionary<int, Entry>();

    internal static string CurrentName => Names[_current];

    internal static void Init()
    {
        _current = Math.Max(0, Array.IndexOf(Names, Plugin.FluxTheme.Value));
        Plugin.Log.LogInfo($"[THEME] start theme '{CurrentName}' (local)");
    }

    // ---- driver hooks (called from UiDiscoveryRetry's behaviour) -------------------
    private static float _nextScan, _nextAnim, _nextCard;

    internal static void Tick()
    {
        var now = Time.realtimeSinceStartup;
        if (!_loadedFromAccount) TryLoadFromAccount();
        if (now >= _nextCard) { _nextCard = now + 1f; EnsureCard(); }
        if (now >= _nextScan) { _nextScan = now + 0.75f; Scan(); }
        if (Names[_current] == "Animated" && now >= _nextAnim) { _nextAnim = now + 0.05f; Animate(now); }
    }

    // ---- picking ---------------------------------------------------------------------
    internal static void Pick(int index, bool save)
    {
        if (index < 0 || index >= Names.Length) return;
        _current = index;
        Plugin.FluxTheme.Value = Names[index];
        RestoreAll();
        Scan();
        RefreshCardSelection();
        Plugin.Log.LogInfo($"[THEME] picked '{Names[index]}'");
        if (save) SaveToAccount();
    }

    private static void SaveToAccount()
    {
        var b = FluxHttp.SettingsBase;
        if (string.IsNullOrEmpty(b)) { Plugin.Log.LogInfo("[THEME] playersettings host not seen yet; saved locally only"); return; }
        var body = $"key={SettingKey}&value={Uri.EscapeDataString(CurrentName)}";
        FluxHttp.Send("PUT", b + "/playersettings", body, "application/x-www-form-urlencoded",
            (code, _) => Plugin.Log.LogInfo($"[THEME] saved to account: HTTP {code}"));
    }

    private static float _nextLoadTry;
    private static void TryLoadFromAccount()
    {
        if (Time.realtimeSinceStartup < _nextLoadTry) return;
        _nextLoadTry = Time.realtimeSinceStartup + 5f;
        var b = FluxHttp.SettingsBase;
        if (string.IsNullOrEmpty(b) || string.IsNullOrEmpty(SendRequestPatch.ConnectToRecNetPatch.LastAuthHeader)) return;
        _loadedFromAccount = true;
        FluxHttp.Send("GET", b + "/playersettings", null, null, (code, text) =>
        {
            if (code != 200) { Plugin.Log.LogInfo($"[THEME] account read HTTP {code}"); return; }
            // [{"PlayerId":1,"Key":"FluxTheme","Value":"Dark"}, ...]
            int k = text.IndexOf("\"" + SettingKey + "\"", StringComparison.Ordinal);
            if (k < 0) return;
            int v = text.IndexOf("\"Value\"", k, StringComparison.Ordinal);
            if (v < 0) return;
            int q1 = text.IndexOf('"', text.IndexOf(':', v) + 1);
            int q2 = q1 >= 0 ? text.IndexOf('"', q1 + 1) : -1;
            if (q1 < 0 || q2 < 0) return;
            var name = text.Substring(q1 + 1, q2 - q1 - 1);
            int idx = Array.IndexOf(Names, name);
            Plugin.Log.LogInfo($"[THEME] account theme '{name}'");
            if (idx >= 0 && idx != _current) Pick(idx, false);
        });
    }

    // ---- the Settings card -----------------------------------------------------------
    private static void EnsureCard()
    {
        try
        {
            if (_card != null && _card.Card != null) return;
            var gq = FluxUi.FindLabel("Graphics Quality", false); // only while Visuals is open
            if (gq == null) return;
            var srcCard = FluxUi.AncestorContaining(gq, "High");
            if (srcCard == null || srcCard.parent == null) return;
            var existing = srcCard.parent.Find(CardMarker);
            if (existing != null) return;
            _card = FluxUi.CloneOptionCard(srcCard.parent, srcCard.GetSiblingIndex() + 1, CardMarker,
                "Themes", Names, 4, i => Pick(i, true));
            RefreshCardSelection();
        }
        catch (Exception e)
        {
            Plugin.Log.LogDebug($"[THEME] card build failed: {e.Message}");
        }
    }

    private static void RefreshCardSelection()
    {
        var on = Accent(new Color(0.91f, 0.36f, 0.18f, 1f));
        FluxUi.SetSelected(_card, _current, on, new Color(0.33f, 0.33f, 0.33f, 1f));
    }

    internal static void Forget(Graphic g)
    {
        try { Tracked.Remove(g.GetInstanceID()); } catch { }
    }

    // ---- recolouring -----------------------------------------------------------------
    private static void Scan()
    {
        try
        {
            var all = UnityEngine.Object.FindObjectsOfType<Graphic>();
            bool isDefault = _current == 0;
            foreach (var g in all)
            {
                if (g == null) continue;
                if (g.TryCast<RawImage>() != null) continue;
                var go = g.gameObject;
                if (go.name.StartsWith("FluxHomeLogo")) continue;

                int id = g.GetInstanceID();
                var c = g.color;
                if (!Tracked.TryGetValue(id, out var e))
                {
                    if (isDefault) continue;
                    e = new Entry { G = g, Orig = c, Applied = c };
                    Tracked[id] = e;
                }
                else if (!Same(c, e.Applied))
                {
                    e.Orig = c; // the game changed it (hover, state) — re-theme from the new value
                }
                if (isDefault) { e.Applied = e.Orig; continue; }

                var img = g.TryCast<Image>();
                bool sprited = img != null && img.sprite != null;
                var mapped = Map(e.Orig, sprited, out e.Accent);
                if (!Same(mapped, c)) g.color = mapped;
                e.Applied = mapped;
            }
            if (Tracked.Count > 20000) PruneDead();
        }
        catch (Exception ex)
        {
            Plugin.Log.LogDebug($"[THEME] scan failed: {ex.Message}");
        }
    }

    private static void RestoreAll()
    {
        foreach (var e in Tracked.Values)
        {
            try { if (e.G != null && Same(e.G.color, e.Applied)) e.G.color = e.Orig; } catch { }
        }
        Tracked.Clear();
    }

    private static void PruneDead()
    {
        var dead = new List<int>();
        foreach (var kv in Tracked) if (kv.Value.G == null) dead.Add(kv.Key);
        foreach (var k in dead) Tracked.Remove(k);
    }

    private static void Animate(float now)
    {
        foreach (var e in Tracked.Values)
        {
            if (!e.Accent || e.G == null) continue;
            try
            {
                var m = Map(e.Orig, false, out _, now);
                e.G.color = m;
                e.Applied = m;
            }
            catch { }
        }
    }

    private static bool Same(Color a, Color b)
        => Mathf.Abs(a.r - b.r) < 0.004f && Mathf.Abs(a.g - b.g) < 0.004f
        && Mathf.Abs(a.b - b.b) < 0.004f && Mathf.Abs(a.a - b.a) < 0.004f;

    private static float AccentHue(float now)
    {
        switch (Names[_current])
        {
            case "Flux Rec": return 0.565f;   // logo blue
            case "Animated": return (now * 0.06f) % 1f;
            case "Purple": return 0.76f;
            case "Green": return 0.38f;
            case "Pink": return 0.9f;
            default: return -1f;              // keep the game's orange
        }
    }

    private static Color Accent(Color orig) => Map(orig, false, out _);

    // Role-based remap of one colour for the current theme.
    private static Color Map(Color c, bool sprited, out bool accent, float now = -1f)
    {
        accent = false;
        if (now < 0f) now = Time.realtimeSinceStartup;
        Color.RGBToHSV(c, out var h, out var s, out var v);
        var name = Names[_current];
        bool dark = name == "Dark";
        bool light = name == "Light";

        // Full-colour sprites tinted white: never touch (icons, illustrations).
        if (sprited && s < 0.03f && v > 0.97f) return c;

        bool isAccent = s >= 0.35f && v >= 0.35f && (h <= 0.14f || h >= 0.95f);
        if (isAccent)
        {
            accent = true;
            float hue = AccentHue(now);
            if (hue < 0f) return c;
            var o = Color.HSVToRGB(hue, Mathf.Clamp01(s * 0.95f), v);
            o.a = c.a;
            return o;
        }

        bool surface = s < 0.3f && v > 0.72f;   // cream/white panels, chips
        bool ink = v < 0.38f;                   // text, outlines, icon glyphs
        float tintHue = AccentHue(now);

        if (dark)
        {
            if (surface) { var o = Color.HSVToRGB(0.62f, 0.12f, 0.10f + (1f - v) * 0.9f); o.a = c.a; return o; }
            if (ink) { var o = Color.HSVToRGB(h, s * 0.3f, 0.92f - v * 0.3f); o.a = c.a; return o; }
            var m = Color.HSVToRGB(h, s * 0.5f, Mathf.Clamp01(0.62f - (v - 0.38f) * 0.6f)); m.a = c.a; return m;
        }
        if (light)
        {
            if (surface) { var o = Color.HSVToRGB(h, s * 0.15f, Mathf.Min(1f, v + 0.05f)); o.a = c.a; return o; }
            return c;
        }
        if (surface && tintHue >= 0f)
        {
            // A faint wash of the theme colour over light panels.
            var o = Color.HSVToRGB(tintHue, Mathf.Min(0.16f, s * 0.6f + 0.06f), v); o.a = c.a; return o;
        }
        return c;
    }
}
