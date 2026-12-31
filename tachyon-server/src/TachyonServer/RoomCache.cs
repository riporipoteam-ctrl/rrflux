using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;

namespace TachyonServer;

/// <summary>
/// v17 — the per-instance room state a LATE JOINER needs, which Photon used to keep for us:
/// the room event cache and the room properties.
///
/// Evidence (2026-12-04 two-player Rec Center run, relay log + both Player.logs): the first
/// player (master) loads the room through a "send/receive" barrier of RRBufferedRoomEvent
/// (proxied event 22) slices and sets room properties with RR_RoomUpdate (op 102 mask 4). A
/// second player joining that instance gets RR_JoinResponse, loads the scene, then logs
/// "[BufferedEventHelper] Waiting to receive buffered message" for the master's RoomLoad
/// slice and sits at 25% forever: nothing ever sends it the master's buffered events, because
/// v16 echoed event 22 to the sender only and kept no cache, and room properties were only
/// broadcast live (the joiner wasn't there yet).
///
/// The client->server proxied header is [byte event][byte target][byte caching][byte][byte]
/// then the tagged payload. Across ~650 captured events the caching byte takes exactly
/// Photon's EventCaching values: 0 (DoNotCache: the 30 Hz streams), 4/5 (AddToRoomCache /
/// AddToRoomCacheGlobal: slice barriers, scene state), 6 (RemoveFromRoomCache: the
/// "cleared slice" notifications, whose payload is a filter) and 3 (RemoveCache). So this
/// cache follows Photon's semantics:
///   * 4/5 append the event (already in its server->client proxied form) to the instance cache;
///     4 is owned by its sender and dropped when the sender leaves, 5 survives the sender;
///   * 6/3 remove cached events with the same event code whose payload contains the filter;
///   * a late joiner gets, right after its RR_JoinResponse: every stored room-property update,
///     then every cached event, in the order they were raised;
///   * an instance with no members left forgets everything (a fresh solo session therefore
///     behaves exactly like v16 — nothing is replayed to the first player in).
/// Live delivery is unchanged from v16 (event 22 still echoes to its sender only).
/// </summary>
internal sealed class RoomCache
{
    public sealed class Entry
    {
        public ulong SenderClientId;
        public byte EventCode;
        public bool Global;
        public byte[] Payload = Array.Empty<byte>();   // tagged payload after the 5-byte header
        public byte[] ServerToClientBody = Array.Empty<byte>(); // ready-to-send named body
        public byte Caching; // v29: Photon EventCaching byte that raised this entry
    }

    private sealed class InstanceState
    {
        public readonly List<Entry> Events = new();
        public readonly List<byte[]> PropertyUpdates = new(); // RR_RoomUpdate named bodies
        public long Bytes;
    }

    /// <summary>Per-instance memory cap; the oldest cached events go first past it.</summary>
    public const long MaxBytesPerInstance = 32L * 1024 * 1024;
    public const int MaxEventsPerInstance = 20000;
    public const int MaxPropertyUpdatesPerInstance = 4000;

    private readonly Dictionary<string, InstanceState> _instances = new(StringComparer.Ordinal);
    private readonly Action<string> _log;

    public RoomCache(Action<string> log) => _log = log;

    private InstanceState State(string instance)
    {
        if (!_instances.TryGetValue(instance, out var s))
            _instances[instance] = s = new InstanceState();
        return s;
    }

    public (int events, int properties) Count(string instance) =>
        _instances.TryGetValue(instance, out var s) ? (s.Events.Count, s.PropertyUpdates.Count) : (0, 0);

    public void Forget(string instance, string why)
    {
        if (_instances.Remove(instance, out var s) && (s.Events.Count > 0 || s.PropertyUpdates.Count > 0))
            _log($"[cache] instance '{instance}' forgotten ({why}): {s.Events.Count} event(s), {s.PropertyUpdates.Count} property update(s)");
    }

    public void AddEvent(string instance, Entry e)
    {
        var s = State(instance);
        // v29 Photon cache granularity: ReplaceCache (2) keeps only the
        // latest event per (code, sender); MergeCache (1) keeps an ordered
        // sequence per (code, sender) capped so a merge stream cannot
        // evict other senders' state. Without this, object/tool state
        // raised with caching 1/2/7 never reached late joiners at all.
        if (e.Caching == OwnershipSync.CacheReplace)
        {
            s.Events.RemoveAll(x => x.EventCode == e.EventCode && x.SenderClientId == e.SenderClientId);
        }
        else if (e.Caching == OwnershipSync.CacheMerge)
        {
            var samePair = s.Events.Where(x => x.EventCode == e.EventCode && x.SenderClientId == e.SenderClientId).ToList();
            while (samePair.Count >= 64)
            {
                s.Events.Remove(samePair[0]);
                samePair.RemoveAt(0);
            }
        }
        s.Events.Add(e);
        s.Bytes = s.Events.Sum(x => (long)x.ServerToClientBody.Length);
        while ((s.Bytes > MaxBytesPerInstance || s.Events.Count > MaxEventsPerInstance) && s.Events.Count > 0)
        {
            s.Bytes -= s.Events[0].ServerToClientBody.Length;
            s.Events.RemoveAt(0);
        }
    }

    public void AddPropertyUpdate(string instance, byte[] namedBody)
    {
        var s = State(instance);
        s.PropertyUpdates.Add(namedBody);
        if (s.PropertyUpdates.Count > MaxPropertyUpdatesPerInstance) s.PropertyUpdates.RemoveAt(0);
    }

    /// <summary>
    /// Photon RemoveFromRoomCache: drop cached events with this code whose payload matches the
    /// filter payload. The filter is a tagged dictionary ([0x34][int32 count][entries]); an
    /// event matches when its payload contains the filter's entry bytes, or — when the entries
    /// are not contiguous in the cached event — every GUID string the filter names (slice ids).
    /// An empty filter removes all of the sender's cached events with that code.
    /// </summary>
    public int Remove(string instance, byte eventCode, ulong senderClientId, byte[] filterPayload)
    {
        if (!_instances.TryGetValue(instance, out var s)) return 0;
        byte[] entries = filterPayload.Length > 5 && filterPayload[0] == 0x34 ? filterPayload[5..] : filterPayload;
        var guids = Utf16Guids(filterPayload);
        int removed = s.Events.RemoveAll(e =>
        {
            if (e.EventCode != eventCode) return false;
            if (entries.Length == 0) return e.SenderClientId == senderClientId;
            if (IndexOf(e.Payload, entries) >= 0) return true;
            return guids.Count > 0 && guids.All(g => IndexOf(e.Payload, g) >= 0);
        });
        if (removed > 0) s.Bytes = s.Events.Sum(e => (long)e.ServerToClientBody.Length);
        return removed;
    }

    /// <summary>Photon AddToRoomCache (non-global) events belong to their sender.</summary>
    public int RemoveSender(string instance, ulong senderClientId)
    {
        if (!_instances.TryGetValue(instance, out var s)) return 0;
        int removed = s.Events.RemoveAll(e => !e.Global && e.SenderClientId == senderClientId);
        if (removed > 0) s.Bytes = s.Events.Sum(e => (long)e.ServerToClientBody.Length);
        return removed;
    }

    public IReadOnlyList<byte[]> PropertyUpdates(string instance) =>
        _instances.TryGetValue(instance, out var s) ? s.PropertyUpdates.ToList() : new List<byte[]>();

    public IReadOnlyList<Entry> Events(string instance) =>
        _instances.TryGetValue(instance, out var s) ? s.Events.ToList() : new List<Entry>();

    private static List<byte[]> Utf16Guids(byte[] payload)
    {
        var found = new List<byte[]>();
        // GUID text "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" as UTF-16LE = 72 bytes.
        for (int i = 0; i + 72 <= payload.Length; i++)
        {
            if (!IsGuidUtf16(payload, i)) continue;
            found.Add(payload[i..(i + 72)]);
            i += 71;
        }
        return found;
    }

    private static bool IsGuidUtf16(byte[] b, int at)
    {
        for (int k = 0; k < 36; k++)
        {
            byte lo = b[at + 2 * k], hi = b[at + 2 * k + 1];
            if (hi != 0) return false;
            char c = (char)lo;
            bool dash = k is 8 or 13 or 18 or 23;
            if (dash ? c != '-' : !Uri.IsHexDigit(c)) return false;
        }
        return true;
    }

    public static int IndexOf(byte[] haystack, byte[] needle)
    {
        if (needle.Length == 0) return 0;
        for (int i = 0; i + needle.Length <= haystack.Length; i++)
        {
            int j = 0;
            while (j < needle.Length && haystack[i + j] == needle[j]) j++;
            if (j == needle.Length) return i;
        }
        return -1;
    }
}
