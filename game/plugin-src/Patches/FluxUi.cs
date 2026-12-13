// Shared helpers for the Flux Rec settings additions (Themes, Owner Tools):
//  - finding live TextMeshPro labels by their text (TMPro via reflection, the
//    same way HomeLabelsPatch / FluxConnectButton do it);
//  - cloning one of the game's own Settings option cards (the "Graphics
//    Quality" radio card) so new rows look exactly like the game's controls;
//  - a tiny BestHTTP helper for our own authenticated calls.
//
// IL2CPP rules honored: generic GetComponent/AddComponent only for Unity
// built-ins (Button, Image, LayoutElement); click handlers are OUR OWN
// delegates converted with DelegateSupport.ConvertDelegate; HTTP callbacks are
// built from our own method groups (same pattern as FluxPlusPatch).
using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using BestHTTP;
using Il2CppInterop.Runtime;
using UnityEngine;
using UnityEngine.Events;
using UnityEngine.UI;

namespace RecNetPlugin.Patches;

internal static class FluxUi
{
    private static Type _tmpType;
    private static System.Reflection.PropertyInfo _tmpText;

    internal static Type TmpType
    {
        get
        {
            if (_tmpType != null) return _tmpType;
            var asm = AppDomain.CurrentDomain.GetAssemblies()
                .FirstOrDefault(a => a.GetName().Name == "Unity.TextMeshPro");
            _tmpType = asm?.GetType("TMPro.TMP_Text");
            _tmpText = _tmpType?.GetProperty("text");
            return _tmpType;
        }
    }

    // Every TMP label in loaded scenes (active or not), as interop objects.
    internal static List<object> AllLabels(bool includeInactive)
    {
        List<object> result = null;
        var t = TmpType;
        if (t == null) return new List<object>();
        try
        {
            var il2 = Il2CppType.From(t);
            var arr = includeInactive
                ? Resources.FindObjectsOfTypeAll(il2)
                : UnityEngine.Object.FindObjectsOfType(il2);
            result = new List<object>(arr.Length);
            foreach (var o in arr)
            {
                var comp = o.TryCast<Component>();
                if (comp == null) continue;
                var go = comp.gameObject;
                if (go == null || !go.scene.IsValid()) continue; // skip prefabs/assets
                result.Add(Activator.CreateInstance(t, o.Pointer));
            }
        }
        catch (Exception e)
        {
            Plugin.Log.LogDebug($"[FLUXUI] label scan failed: {e.Message}");
        }
        return result ?? new List<object>();
    }

    internal static string GetText(object tmp)
    {
        try { return (_tmpText?.GetValue(tmp, null) as string)?.Trim() ?? ""; }
        catch { return ""; }
    }

    internal static void SetText(object tmp, string value)
    {
        try { _tmpText?.SetValue(tmp, value, null); } catch { }
    }

    internal static GameObject GoOf(object tmp) => ((Component)tmp).gameObject;

    internal static object FindLabel(string text, bool includeInactive, Transform under = null)
    {
        foreach (var l in AllLabels(includeInactive))
        {
            if (!string.Equals(GetText(l), text, StringComparison.OrdinalIgnoreCase)) continue;
            if (under != null && !GoOf(l).transform.IsChildOf(under)) continue;
            return l;
        }
        return null;
    }

    internal static List<object> LabelsUnder(Transform root)
    {
        var list = new List<object>();
        var t = TmpType;
        if (t == null || root == null) return list;
        try
        {
            var comps = root.GetComponentsInChildren(Il2CppType.From(t), true);
            foreach (var c in comps) list.Add(Activator.CreateInstance(t, c.Pointer));
        }
        catch { }
        return list;
    }

    internal static object LabelUnder(Transform root, string text)
        => LabelsUnder(root).FirstOrDefault(l => string.Equals(GetText(l), text, StringComparison.OrdinalIgnoreCase));

    // Smallest ancestor of `label` whose subtree also holds a label reading `mustContain`.
    internal static Transform AncestorContaining(object label, string mustContain)
    {
        var t = GoOf(label).transform.parent;
        for (int i = 0; t != null && i < 8; i++, t = t.parent)
            if (LabelUnder(t, mustContain) != null) return t;
        return null;
    }

    internal static Transform CommonAncestor(Transform a, Transform b)
    {
        for (var t = a; t != null; t = t.parent)
            if (b.IsChildOf(t)) return t;
        return null;
    }

    // Direct child of `container` that holds `node`.
    internal static Transform ChildHolding(Transform container, Transform node)
    {
        for (var t = node; t != null; t = t.parent)
            if (t.parent == container) return t;
        return null;
    }

    // Removes the game's own behaviours from a cloned subtree so a cloned
    // control can't fire the original's action (e.g. change graphics quality).
    // Unity's own UI/layout/text components are kept, so it still looks and
    // lays out the same.
    internal static void StripGameBehaviours(GameObject root)
    {
        int removed = 0;
        foreach (var c in root.GetComponentsInChildren<Component>(true))
        {
            if (c == null) continue;
            string full;
            try { full = c.GetIl2CppType().FullName ?? ""; } catch { continue; }
            if (full.StartsWith("UnityEngine.") || full.StartsWith("TMPro.")) continue;
            try { UnityEngine.Object.DestroyImmediate(c); removed++; } catch { }
        }
        Plugin.Log.LogDebug($"[FLUXUI] stripped {removed} game behaviours from '{root.name}'");
    }

    internal static Button MakeClickable(GameObject go, Action onClick)
    {
        foreach (var g in go.GetComponentsInChildren<Graphic>(true)) g.raycastTarget = true;
        if (go.GetComponent<Graphic>() == null)
        {
            var hit = go.AddComponent<Image>();
            hit.color = new Color(0f, 0f, 0f, 0f);
            hit.raycastTarget = true;
        }
        var btn = go.GetComponent<Button>() ?? go.AddComponent<Button>();
        btn.transition = Selectable.Transition.None;
        btn.onClick.RemoveAllListeners();
        btn.onClick.AddListener(DelegateSupport.ConvertDelegate<UnityAction>(onClick));
        return btn;
    }

    // ---- The option card builder --------------------------------------------------
    // Clones the game's "Graphics Quality" card (title + Low/Medium/High radio
    // row) and turns it into a card with our own title and options, laid out
    // `perRow` per row. Returns the option GameObjects in order.
    internal sealed class OptionCard
    {
        public GameObject Card;
        public object Title;
        public readonly List<GameObject> Options = new List<GameObject>();
        public readonly List<object> OptionLabels = new List<object>();
    }

    internal static OptionCard CloneOptionCard(Transform insertParent, int siblingIndex, string markerName,
        string title, IList<string> options, int perRow, Action<int> onPick)
    {
        var srcLabel = FindLabel("Graphics Quality", true);
        if (srcLabel == null) return null;
        var srcCard = AncestorContaining(srcLabel, "High");
        if (srcCard == null) return null;

        var cardGo = UnityEngine.Object.Instantiate(srcCard.gameObject).TryCast<GameObject>();
        if (cardGo == null) return null;
        cardGo.name = markerName;
        cardGo.transform.SetParent(insertParent, false);
        cardGo.transform.SetSiblingIndex(Math.Max(0, Math.Min(siblingIndex, insertParent.childCount - 1)));
        cardGo.SetActive(true);
        StripGameBehaviours(cardGo);

        var card = new OptionCard { Card = cardGo };
        card.Title = LabelUnder(cardGo.transform, "Graphics Quality");
        if (card.Title != null) SetText(card.Title, title);

        var low = LabelUnder(cardGo.transform, "Low");
        var high = LabelUnder(cardGo.transform, "High");
        if (low == null || high == null) return card;
        var row = CommonAncestor(GoOf(low).transform, GoOf(high).transform);
        var template = ChildHolding(row, GoOf(low).transform);
        if (row == null || template == null) return card;

        // Clear the row down to the unselected "Low" option, used as the template.
        for (int i = row.childCount - 1; i >= 0; i--)
        {
            var ch = row.GetChild(i);
            if (ch != template) { ch.gameObject.SetActive(false); UnityEngine.Object.Destroy(ch.gameObject); }
        }

        int rows = (options.Count + perRow - 1) / perRow;
        var rowParent = row.parent;
        var rowList = new List<Transform> { row };
        for (int r = 1; r < rows; r++)
        {
            var extra = UnityEngine.Object.Instantiate(row.gameObject).TryCast<GameObject>();
            extra.transform.SetParent(rowParent, false);
            extra.transform.SetSiblingIndex(row.GetSiblingIndex() + r);
            rowList.Add(extra.transform);
        }
        // Grow the card for the extra rows.
        var rowRt = row.GetComponent<RectTransform>();
        float rowH = rowRt != null ? Mathf.Max(48f, rowRt.rect.height) : 60f;
        var le = cardGo.GetComponent<LayoutElement>();
        if (le != null && le.preferredHeight > 0) le.preferredHeight += rowH * (rows - 1);
        var cardRt = cardGo.GetComponent<RectTransform>();
        if (cardRt != null) cardRt.sizeDelta += new Vector2(0f, rowH * (rows - 1));

        for (int i = 0; i < options.Count; i++)
        {
            var parent = rowList[i / perRow];
            GameObject opt;
            if (i % perRow == 0 && parent.childCount > 0)
                opt = parent.GetChild(0).gameObject;
            else
            {
                opt = UnityEngine.Object.Instantiate(template.gameObject).TryCast<GameObject>();
                opt.transform.SetParent(parent, false);
            }
            opt.name = $"{markerName}_Opt{i}";
            opt.SetActive(true);
            var lbl = LabelsUnder(opt.transform).FirstOrDefault();
            if (lbl != null) SetText(lbl, options[i]);
            int index = i;
            MakeClickable(opt, () => { try { onPick(index); } catch (Exception e) { Plugin.Log.LogWarning($"[FLUXUI] pick failed: {e.Message}"); } });
            card.Options.Add(opt);
            card.OptionLabels.Add(lbl);
        }
        Plugin.Log.LogInfo($"[FLUXUI] built card '{title}' with {options.Count} options in {rows} row(s) under '{insertParent.name}'");
        return card;
    }

    // Marks one option as selected by colouring its radio dot (first Graphic
    // that isn't text) with `on`, the rest with `off`.
    internal static void SetSelected(OptionCard card, int selected, Color on, Color off)
    {
        if (card == null) return;
        for (int i = 0; i < card.Options.Count; i++)
        {
            var opt = card.Options[i];
            if (opt == null) continue;
            foreach (var g in opt.GetComponentsInChildren<Graphic>(true))
            {
                string full;
                try { full = g.GetIl2CppType().FullName ?? ""; } catch { continue; }
                if (full.StartsWith("TMPro.")) continue;
                if (g.gameObject == opt) continue; // our transparent hit area / the option background
                g.color = i == selected ? on : off;
                FluxThemes.Forget(g);
                break;
            }
        }
    }
}

// Minimal authenticated HTTP using the game's own BestHTTP stack.
internal static class FluxHttp
{
    // Bases captured from the game's own traffic (see SendRequestPatch).
    internal static string ApiBase = "";
    internal static string SettingsBase = "";

    internal static void Capture(Il2CppSystem.Uri uri)
    {
        try
        {
            var path = uri.AbsolutePath ?? "";
            var b = uri.Scheme + "://" + uri.Authority;
            if (path.StartsWith("/api/", StringComparison.OrdinalIgnoreCase)) ApiBase = b;
            else if (path.StartsWith("/playersettings", StringComparison.OrdinalIgnoreCase)) SettingsBase = b;
        }
        catch { }
    }

    internal static string Api => !string.IsNullOrEmpty(ApiBase) ? ApiBase : Plugin.ServerHostname.Value.TrimEnd('/');

    internal static bool Send(string method, string url, string body, string contentType, Action<int, string> done)
    {
        var auth = SendRequestPatch.ConnectToRecNetPatch.LastAuthHeader;
        if (string.IsNullOrEmpty(auth)) { done?.Invoke(0, "not signed in"); return false; }
        try
        {
            var call = new Call { Done = done };
            Action<HTTPRequest, HTTPResponse> a = call.OnFinished;
            var cb = (OnRequestFinishedDelegate)Delegate.CreateDelegate(typeof(OnRequestFinishedDelegate), a.Target, a.Method);
            var req = new HTTPRequest(new Il2CppSystem.Uri(url), cb);
            req.MethodType = method switch
            {
                "POST" => HTTPMethods.Post,
                "PUT" => HTTPMethods.Put,
                _ => HTTPMethods.Get,
            };
            req.SetHeader("Authorization", auth);
            if (body != null)
            {
                req.SetHeader("Content-Type", contentType ?? "application/json");
                req.RawData = Encoding.UTF8.GetBytes(body);
            }
            HTTPManager.SendRequest(req);
            return true;
        }
        catch (Exception e)
        {
            Plugin.Log.LogWarning($"[FLUXHTTP] {method} {url} failed: {e.Message}");
            done?.Invoke(0, e.Message);
            return false;
        }
    }

    private sealed class Call
    {
        public Action<int, string> Done;
        public void OnFinished(HTTPRequest req, HTTPResponse resp)
        {
            try { Done?.Invoke(resp?.StatusCode ?? 0, resp?.DataAsText ?? ""); }
            catch (Exception e) { Plugin.Log.LogWarning($"[FLUXHTTP] callback failed: {e.Message}"); }
        }
    }

    internal static string Json(params (string k, object v)[] pairs)
    {
        var sb = new StringBuilder("{");
        for (int i = 0; i < pairs.Length; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append('"').Append(pairs[i].k).Append("\":");
            var v = pairs[i].v;
            if (v is string s) sb.Append('"').Append(s.Replace("\\", "\\\\").Replace("\"", "\\\"")).Append('"');
            else if (v is bool bo) sb.Append(bo ? "true" : "false");
            else sb.Append(Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture));
        }
        return sb.Append('}').ToString();
    }
}
