using System;
using System.Collections.Generic;

namespace TachyonServer;

/// <summary>
/// v29 — ownership/grab sync hardening for the Photon-over-Tachyon relay.
///
/// Why this exists (sword-steal / dupe / desync report, 2026-12-30):
/// neither the client patch nor this relay contains any Tool/grab/ownership
/// code (grep + GitHub code search over rrflux and patch-2026: zero hits).
/// Held-tool state is native-client logic carried as opaque proxied room
/// events (kind 3-&gt;4, Photon RaiseEvent semantics: header byte 2 is
/// EventCaching, byte 4 is ReceiverGroup, optional TargetActors list).
/// The relay therefore cannot lock a specific sword by object id until a
/// duo capture names the grab event code + oid key. What it CAN do — and
/// what v28 got wrong in ways that produce exactly steal/dupe/desync — is
/// preserve Photon delivery/cache semantics faithfully:
///
///   1. Scene-ready gate DROPPED non-cached proxied events addressed to a
///      still-loading peer (only cached ones were sent). A grab raised
///      while the other player was loading never reached them: on their
///      client the sword still looked free, so they could grab a held
///      sword. Fix: hold those events (bounded, per sender+code capped so
///      a 30 Hz stream cannot evict the grab) and deliver in order once
///      both peers are scene-ready. Event 28 (avatar transform stream)
///      stays drop-on-gate: stale transforms are useless and it resyncs
///      continuously.
///   2. EventCaching MergeCache (1), ReplaceCache (2) and
///      RemoveFromRoomCacheForActorsLeft (7) were forwarded live but
///      never cached, so a late joiner never received object/tool state
///      raised with those modes. Fix: cache them with Photon granularity
///      (Replace = latest per code+sender; Merge = ordered sequence,
///      capped per code+sender; 7 = sender-owned, trimmed on leave).
///   3. Targeted events (TargetActors) with a caching byte entered the
///      room cache and were replayed to every later joiner — one player's
///      addressed state sync (e.g. master -&gt; joiner) became everyone's,
///      a dupe source. Photon only caches Others/All events. Fix: never
///      cache targeted events. Targeted cache-removal filters (6/3) were
///      also delivered to their target; v28 stopped delivering removal
///      filters only on the untargeted path. Fix: never deliver them.
///   4. A session that had left the room (RR_Leave) or never joined could
///      still inject proxied/room-data events into the instance: targeted
///      events had no joined check at all, and cached events from an
///      unjoined sender were sent to joined peers. A ghost could keep
///      grabbing/stealing after leaving. Fix: proxied + room-data lanes
///      require a joined sender (kill switch TACHYON_REQUIRE_JOINED=off).
///   5. A second session for the same account was never kicked, so one
///      account could exist as two bodies in one instance (presence shard
///      is per account), confusing held-tool ownership and duplicating
///      the player. Fix: new approved session kicks the old one, with the
///      normal PlayerLeft + cache-trim release path (kill switch
///      TACHYON_KICK_DUPLICATE_ACCOUNT=off).
///
/// Release on drop/death/disconnect stays native: drop is a proxied event
/// (now held instead of dropped for loading peers), death is native, and
/// disconnect/leave/duplicate-kick all run NotifyRoomMemberLeft
/// (RR_PlayerLeft + new-master announce + sender cache trim).
/// </summary>
internal static class OwnershipSync
{
    /// <summary>Photon EventCaching values (header byte 2).</summary>
    public const byte CacheDoNotCache = 0;
    public const byte CacheMerge = 1;
    public const byte CacheReplace = 2;
    public const byte CacheRemove = 3;
    public const byte CacheAddToRoom = 4;
    public const byte CacheAddToRoomGlobal = 5;
    public const byte CacheRemoveFromRoom = 6;
    public const byte CacheRemoveForActorsLeft = 7;

    /// <summary>Avatar transform stream: never held for loading peers.</summary>
    public const byte StreamEventAvatar = 28;

    public enum CacheAction
    {
        None,        // live delivery only
        Add,         // append to room cache (4 sender-owned, 5 global, 7 sender-owned)
        Replace,     // latest per (event code, sender) only
        Merge,       // ordered sequence per (event code, sender), capped
        Remove,      // cache-removal filter: edit cache, never deliver
    }

    public static CacheAction ClassifyCaching(byte caching) => caching switch
    {
        CacheMerge => CacheAction.Merge,
        CacheReplace => CacheAction.Replace,
        CacheRemove or CacheRemoveFromRoom => CacheAction.Remove,
        CacheAddToRoom or CacheAddToRoomGlobal or CacheRemoveForActorsLeft => CacheAction.Add,
        _ => CacheAction.None, // 0 DoNotCache, 10-13 slice ops (not modelled), unknown
    };

    /// <summary>
    /// Photon caches only Others/All events. A targeted event is addressed
    /// state for named actors; replaying it to later joiners duplicates it.
    /// </summary>
    public static bool ShouldCache(byte caching, bool targeted) =>
        !targeted && ClassifyCaching(caching) is CacheAction.Add or CacheAction.Replace or CacheAction.Merge;

    public static bool IsRemovalFilter(byte caching) =>
        ClassifyCaching(caching) == CacheAction.Remove;

    /// <summary>Global (survives sender leave) only for AddToRoomCacheGlobal.</summary>
    public static bool IsGlobal(byte caching) => caching == CacheAddToRoomGlobal;

    /// <summary>Events worth holding for a still-loading peer instead of dropping.</summary>
    public static bool ShouldHoldForLoadingPeer(byte eventCode) =>
        eventCode != StreamEventAvatar;
}

/// <summary>
/// Bounded FIFO of proxied events held for one still-loading recipient.
/// Caps: total entries, and entries per (sender, event code) so a
/// high-frequency stream from one sender cannot evict another sender's
/// grab/drop. Oldest entries of the capped pair go first; the latest
/// state per pair always survives, which is what final held/free state
/// depends on. Delivery preserves enqueue order behind the first entry
/// whose sender is not yet exchangeable (same rule as PendingRoomData).
/// </summary>
internal sealed class HeldProxiedQueue<TSender> where TSender : class
{
    public const int MaxTotal = 512;
    public const int MaxPerSenderCode = 8;

    private readonly List<(TSender From, byte EventCode, byte[] Body)> _items = new();

    public int Count => _items.Count;

    /// <returns>True when an older entry was evicted to make room.</returns>
    public bool Add(TSender from, byte eventCode, byte[] body)
    {
        bool evicted = false;
        int pairCount = 0;
        foreach (var item in _items)
            if (ReferenceEquals(item.From, from) && item.EventCode == eventCode)
                pairCount++;
        while (pairCount >= MaxPerSenderCode)
        {
            int idx = _items.FindIndex(i => ReferenceEquals(i.From, from) && i.EventCode == eventCode);
            if (idx < 0) break;
            _items.RemoveAt(idx);
            pairCount--;
            evicted = true;
        }
        while (_items.Count >= MaxTotal)
        {
            _items.RemoveAt(0);
            evicted = true;
        }
        _items.Add((from, eventCode, body));
        return evicted;
    }

    /// <summary>
    /// Deliver from the head while <paramref name="canExchange"/> accepts the
    /// sender; drop entries whose sender <paramref name="senderGone"/>
    /// rejects. Stops at the first still-blocked entry to preserve order.
    /// </summary>
    public (int delivered, int dropped) Flush(
        Func<TSender, bool> canExchange,
        Func<TSender, bool> senderGone,
        Action<byte[]> deliver)
    {
        int delivered = 0, dropped = 0;
        var keep = new List<(TSender, byte, byte[])>();
        foreach (var item in _items)
        {
            if (senderGone(item.From)) { dropped++; continue; }
            if (keep.Count == 0 && canExchange(item.From))
            {
                deliver(item.Body);
                delivered++;
            }
            else keep.Add(item);
        }
        _items.Clear();
        _items.AddRange(keep);
        return (delivered, dropped);
    }

    public int RemoveFrom(TSender from) =>
        _items.RemoveAll(i => ReferenceEquals(i.From, from));

    public void Clear() => _items.Clear();
}
