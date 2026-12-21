// ConnectionManager — lifecycle of the relay connection.
//
// State machine:
//
//   [noPeer] → connect() → [connecting] → success → [online]
//                              ↓                         ↓
//                           failure               (WS close or 2 ping misses)
//                              ↓                         ↓
//                          [offline] ←── canRetry=false
//                          [retrying] ←── backoff 1→2→5→10→30s
//                              ↓
//                          connect() → [connecting] → …
//
// Ping: every 25 s. `_missedPings` increments per tick BEFORE sending the
// next ping; inbound traffic (handled by the channel listener) resets the
// counter back to 0. Two consecutive misses (~50s of silence) → retrying.
//
// Post plan offline-loop (4 patches):
//
//  A) `_channelSub` is stored and cancelled on every transition. The old
//     channel's `onDone` (triggered by the relay killing it on duplicate
//     auth) can no longer leak into a retry storm.
//  B) `_retryAttempt` is no longer reset on factory success — only when
//     the channel listener receives real inbound traffic. With the Pi down
//     the WS keeps re-authenticating against the relay; without this fix
//     the backoff stayed pinned at 1s.
//  C) `_startPing` increments `_missedPings` per tick before sending the
//     ping. Inbound (`_watchChannel` listener) is the only path that
//     zeroes it; with the Pi offline two ticks elapse and we transition
//     to retrying without a leaky-bucket race.

import 'dart:async';

import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/epk_encoding.dart';
import 'package:app/domain/contracts/service.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart';

// ---------------------------------------------------------------------------
// Status model
// ---------------------------------------------------------------------------

sealed class ConnectionStatus {
  const ConnectionStatus();
}

class StatusNoPeer extends ConnectionStatus {
  const StatusNoPeer();
}

class StatusConnecting extends ConnectionStatus {
  const StatusConnecting();
}

class StatusOnline extends ConnectionStatus {
  final IChannel channel;
  const StatusOnline(this.channel);
}

class StatusRetrying extends ConnectionStatus {
  final Duration nextRetry;
  final int attempt; // 0-based
  const StatusRetrying({required this.nextRetry, required this.attempt});
}

class StatusOffline extends ConnectionStatus {
  final String reason;
  final bool canRetry;
  const StatusOffline({required this.reason, this.canRetry = true});
}

/// Balanced mode's real idle sleep. The selected peer, subscriptions and
/// cached rooms remain intact, but no socket or reconnect-producing timer is
/// active. A foreground transition, manual reconnect or accepted push wake
/// resumes from this state.
class StatusSleeping extends ConnectionStatus {
  const StatusSleeping();
}

// ---------------------------------------------------------------------------
// Backoff sequence (seconds)
// ---------------------------------------------------------------------------

const _kBackoff = [1, 2, 5, 10, 30];

Duration _backoffFor(int attempt) =>
    Duration(seconds: _kBackoff[attempt.clamp(0, _kBackoff.length - 1)]);

/// Flap dampening (2026-08-22, plan 114 follow-up): how long a quiet Online
/// link gets to prove itself after a network transition before it is declared
/// half-open and redialed — see [ConnectionManager.reconnectIfStale]. A
/// healthy path answers a protocol ping with a pong in well under a second
/// (and the relay's presence/rooms pushes count as inbound too), so 4 s is
/// generous while keeping worst-case recovery for a genuinely dead link far
/// below the 30 s backoff ceiling.
const _kStaleProbeWindow = Duration(seconds: 4);

/// Poll cadence of the liveness probe inside [ConnectionManager.reconnectIfStale].
const _kStalePollMs = 100;

/// Plan 114 (C) — inbound-liveness threshold. The relay pushes a frame at
/// least every ~60 s (its keep-alive — plan 125 raised the heartbeat from
/// ~25 s to 60 s), so a healthy link is never this quiet. A socket silent
/// beyond this while we believe we're Online is half-open (the WS-layer
/// ping interval can take *minutes* to notice on mobile) — the watchdog
/// force-closes it so the retry chain kicks in. ~2.5× the heartbeat
/// interval (150 s vs the 60 s default), so a live connection never trips
/// it — including on deployments that lower the heartbeat toward the 30 s
/// floor via `REMOTEPI_HEARTBEAT_SECS` (150 s ≈ 5× that floor).
const _kInboundTimeout = Duration(seconds: 150);

// ---------------------------------------------------------------------------
// Plan 125 (Layer 2) — adaptive power mode
// ---------------------------------------------------------------------------

/// Keep-alive cadence profile. [active] is the foreground default (reliability
/// priority); [lean] is used while the app is backgrounded (plan 125 Layer 2):
/// the relay's ~60 s inbound heartbeat (plan 125 Layer 3) already proves the
/// relay leg, so the protocol Ping (which only proves the Pi leg) can be slower
/// and the CPU-only watchdog can tick half as often. Driven from
/// `didChangeAppLifecycleState` via [ConnectionManager.setPowerMode].
enum PowerMode { active, lean }

/// Plan 125 (Layer 2) — protocol-Ping interval for [mode]: 25 s active, 90 s
/// lean. Pure so the cadence contract is pinned by a unit test.
Duration pingIntervalFor(PowerMode mode) {
  switch (mode) {
    case PowerMode.active:
      return const Duration(seconds: 25);
    case PowerMode.lean:
      return const Duration(seconds: 90);
  }
}

/// Plan 125 (Layer 2) — watchdog interval for [mode] as a multiple of the
/// (injected) active interval. Lean doubles it (active 30 s → lean 60 s in
/// production). Scales with the injected active interval so unit tests that
/// pass a fast active interval stay coherent in both modes.
Duration watchdogIntervalFor(PowerMode mode, Duration active) {
  switch (mode) {
    case PowerMode.active:
      return active;
    case PowerMode.lean:
      return active * 2;
  }
}

// ---------------------------------------------------------------------------
// Factory typedef — injectable for tests
// ---------------------------------------------------------------------------

/// Called to establish a new connection for a given peer.
/// Returns an [IChannel] on success, throws on failure.
typedef ConnectionFactory =
    Future<IChannel> Function(PeerRecord peer, CancelToken cancel);

class CancelToken {
  bool _cancelled = false;
  bool get isCancelled => _cancelled;
  void cancel() => _cancelled = true;
}

// ---------------------------------------------------------------------------
// ConnectionManager
// ---------------------------------------------------------------------------

class ConnectionManager extends Service {
  final ConnectionFactory _factory;
  final PairingStorage _storage;

  final _statusController = StreamController<ConnectionStatus>.broadcast();
  // Presence (plano 12): map per remote_epk + a broadcast stream the UI
  // listens to. The map is emitted whole on every change for simple
  // diffing on the consumer side.
  final Map<String, PresenceState> _presence = <String, PresenceState>{};
  final _presenceController =
      StreamController<Map<String, PresenceState>>.broadcast();
  // Plan 17 — rooms tracking. Keys are STANDARD base64 epks (matches
  // presence map). Each value is the canonical room list for that peer.
  // Plan-17 follow-up — `_roomsByPeer` is the CANONICAL set (cached +
  // currently announced). `_liveRoomIds` tracks which roomIds are
  // alive RIGHT NOW (in the relay snapshot). Rooms in `_roomsByPeer`
  // but not in `_liveRoomIds` are "offline" (last-seen state).
  final Map<String, List<RoomInfo>> _roomsByPeer = <String, List<RoomInfo>>{};
  final Map<String, Set<String>> _liveRoomIds = <String, Set<String>>{};
  final _roomsController =
      StreamController<Map<String, List<RoomInfo>>>.broadcast();
  // Plan/132 — run-completion markers (events, not cached state). Broadcast
  // so both the completion notifier and tests can subscribe.
  final _runDoneController = StreamController<RunDoneEvent>.broadcast();

  /// Plan/134 — waiting-for-input transitions (rising AND falling edges),
  /// fanned out before room-cache bookkeeping like [RunDoneEvent].
  final _waitingForInputController =
      StreamController<WaitingForInputEvent>.broadcast();

  /// Plan/170 — pending-ask fanout hints, attributed to the channel's peer
  /// (the PC whose `device` room delivered the frame). Every `pending_ask`
  /// ServerMessage is forwarded verbatim; dedupe/reply semantics live in the
  /// consumer (PendingAskService).
  final _pendingAskController = StreamController<PendingAskEvent>.broadcast();

  /// Plan/134 (PR #58 review) — the last `waiting_for_input` value observed
  /// on a LIVE `room_meta_updated` frame, per `<stdB64(epk)>:<roomId>`,
  /// for rooms the announce/snapshot cache hasn't landed yet. Without it,
  /// an uncached room reads `prevWaiting == false` on EVERY frame, and since
  /// each relay broadcast carries the full state, an unrelated patch
  /// (model/thinking change) would re-emit an apparent rising edge and
  /// re-alert. Volatile by design (event bookkeeping, not UI state);
  /// cleared on `RoomEnded` so a re-registered room's new prompt is a
  /// genuine new edge.
  final Map<String, bool> _waitingForInputSeen = {};

  /// Plan/137 — relay route NACKs for unroutable destinations (the app
  /// steered into a room whose Pi has no live relay connection). Events,
  /// not state: SyncService uses them to fail pending steers/sends
  /// immediately instead of an unbounded `steering…` spinner.
  final _routeErrorController = StreamController<RouteErrorEvent>.broadcast();
  // Plan/153 — relay responses for UnifiedPush configuration/registration.
  final _pushControlController = StreamController<ControlInbound>.broadcast();
  bool _roomsRestored = false;
  ConnectionStatus _status = const StatusNoPeer();
  PeerRecord? _activePeer;
  // Plan 17 — active room on the destination Pi. 'main' is the implicit
  // default and matches the per-cwd room a Pi opens.
  String _activeRoomId = 'main';

  Timer? _retryTimer;
  Timer? _pingTimer;
  // False-offline fix (2026-08-22): periodic authoritative recheck. While
  // Online, re-ask the relay for presence + rooms snapshots every
  // [_recheckInterval]. A RoomsSnapshot is AUTHORITATIVE for the live set
  // (see `_onControl`), so this self-heals any false-offline within one
  // interval even when every event-driven recovery path was missed — the
  // relay suppresses `peer_online`/`room_announced` when a zombie conn
  // raced the PC's reconnect (registry.rs `was_offline_before`). The relay
  // dedups identical presence replies per-conn and `_onControl` dedups
  // identical snapshots, so steady-state cost is two tiny frames/min.
  Timer? _recheckTimer;
  final Duration _recheckInterval;
  // Plan-18 follow-up — watchdog timer that periodically checks for
  // "stuck offline" state (active peer set but status not online and
  // no retry / connect in flight). When detected, forces a fresh
  // _scheduleRetry. Belt-and-suspenders against any code path that
  // accidentally drops the retry chain.
  Timer? _watchdogTimer;
  CancelToken? _connectCancel;
  StreamSubscription<ServerMessage>? _channelSub;
  StreamSubscription<ControlInbound>? _controlSub;
  // List currently subscribed for presence (so reconnect can replay it).
  List<String> _subscribedEpks = const [];
  int _missedPings = 0;
  int _retryAttempt = 0;
  // Plan 114 (C) — timestamp of the last inbound frame. The 30 s watchdog
  // (plan 125) force-closes a socket silent beyond [_kInboundTimeout] while we're
  // Online. [_lastInboundAt] is reset on every successful connect. [__now]
  // is injectable so unit tests can advance a virtual clock.
  late DateTime _lastInboundAt;
  final DateTime Function() _now;
  final Duration _watchdogInterval;
  // Plan 125 (Layer 2) — current keep-alive cadence profile. Default active
  // (foreground); [setPowerMode] flips to lean when the app is backgrounded.
  PowerMode _powerMode = PowerMode.active;
  // Tracks the last-running connect token so the watchdog can tell
  // whether a connect is in flight (without poking at the live token).
  bool _connectInFlight = false;

  // Debounce timers — relay's control-frame firehose (peer_online +
  // presence + rooms snapshots, often dozens per second when multiple
  // devices reconnect) is filtered upstream by the dedup in
  // [_onControl], but legitimate changes still arrive in tight bursts
  // (e.g. cwd switch publishes a new RoomAnnounced + RoomsSnapshot
  // back-to-back). Coalesce those into a single emit per window so
  // downstream listeners (HomeViewModel → Flutter widget rebuilds)
  // see one update instead of three.
  Timer? _presenceEmitTimer;
  Timer? _roomsEmitTimer;
  final Duration _emitDebounce;

  ConnectionManager({
    required ConnectionFactory factory,
    required PairingStorage storage,
    Duration emitDebounce = const Duration(milliseconds: 50),
    DateTime Function()? now,
    Duration watchdogInterval = const Duration(
      seconds: 30,
    ), // plan 125 — was 15s
    Duration recheckInterval = const Duration(seconds: 60),
  }) : _factory = factory,
       _storage = storage,
       _emitDebounce = emitDebounce,
       _now = now ?? DateTime.now,
       _recheckInterval = recheckInterval,
       _watchdogInterval = watchdogInterval {
    _lastInboundAt = _now();
    _startWatchdog();
  }

  /// Plan-18 follow-up — periodically checks for stuck offline state
  /// and forces a reconnect attempt. Runs every 30s (plan 125 — was 15s;
  /// `_kInboundTimeout` is 150s, so checking every 30s still detects a
  /// half-open link within ~30s of the threshold). Cheap; only fires the
  /// actual `_scheduleRetry` when the conditions match.
  void _startWatchdog() {
    _watchdogTimer?.cancel();
    _watchdogTimer = Timer.periodic(
      watchdogIntervalFor(_powerMode, _watchdogInterval),
      (_) {
        final peer = _activePeer;
        if (peer == null || _status is StatusSleeping) return;
        if (_status is StatusOnline) {
          // Plan 114 (C) — inbound-liveness watchdog. The WS-layer ping
          // interval can take minutes to surface a half-open socket on a
          // mobile network transition; we detect "silent beyond
          // [_kInboundTimeout] while we believe we're Online" and force the
          // existing close-and-retry path so recovery starts now.
          if (_now().difference(_lastInboundAt) > _kInboundTimeout) {
            _onChannelLost(peer, (_status as StatusOnline).channel);
          }
          return;
        }
        if (_connectInFlight) return;
        if (_retryTimer != null) return;
        // We SHOULD be reconnecting but nothing's scheduled and no
        // attempt is in flight. Kick the retry chain.
        _scheduleRetry(peer);
      },
    );
  }

  ConnectionStatus get status => _status;
  Stream<ConnectionStatus> get statusStream => _statusController.stream;

  /// Security fix 2026-08 (H2) — true when the CURRENT channel's transport
  /// is confidentiality-protected (`wss://`/`https://` or loopback). Drives
  /// the persistent insecure-transport banner on Home. When offline, falls
  /// back to `false` (banner hidden by the caller's connected-gate anyway).
  bool get isTransportSecure {
    final s = _status;
    if (s is StatusOnline) {
      final ch = s.channel;
      if (ch is ITransportSecurityInfo) {
        return (ch as ITransportSecurityInfo).isTransportSecure;
      }
    }
    return false;
  }

  IChannel? get channel =>
      _status is StatusOnline ? (_status as StatusOnline).channel : null;

  /// Plan 177 — the active channel's way into a room other than the
  /// active one, when its transport has one (production: WsTransport).
  /// Null when offline. The active session is never moved by it.
  IRoomChannel? get roomChannel {
    final active = channel;
    return active is IRoomChannel ? active as IRoomChannel : null;
  }

  /// The peer this manager is currently driving (online, connecting, or
  /// retrying). Null when there is no active peer (NoPeer / Offline-noRetry
  /// / fresh after disconnect()).
  PeerRecord? get activePeer => _activePeer;

  // ---- Presence (plano 12) -------------------------------------------------

  /// Stream of full presence-map snapshots. Subscribers should treat each
  /// event as the canonical state for all keys present in the map.
  Stream<Map<String, PresenceState>> get presenceStream =>
      _presenceController.stream;

  /// Current presence for an epk (or [PresenceUnknown] if never observed).
  /// Accepts either url-safe (PairingStorage) or standard base64; the map
  /// itself is keyed in standard form (see [_onControl]).
  PresenceState presenceFor(String epk) =>
      _presence[toStandardB64(epk)] ?? const PresenceUnknown();

  /// Full snapshot copy of the current presence map. Keys are standard
  /// base64 — UI code that compares against `PeerRecord.remoteEpk`
  /// (url-safe) should also call [toStandardB64] before lookup. The Home
  /// tile / chat resolver do this via [presenceFor].
  Map<String, PresenceState> get presenceSnapshot =>
      Map.unmodifiable(_presence);

  // ---- Rooms (plan 17) -----------------------------------------------------

  /// Stream of full room-map snapshots. Each event is the canonical
  /// list of rooms per peer (standard-base64 keys).
  Stream<Map<String, List<RoomInfo>>> get roomsStream =>
      _roomsController.stream;

  /// Plan/132 — stream of run-completion markers (`meta.run_done`) for
  /// EVERY subscribed room of every peer — control frames bypass the
  /// per-room payload demux in WsTransport, so this fires for sessions the
  /// user is NOT currently viewing. Events only; the relay never replays a
  /// marker (broadcast-only field), so there is no snapshot counterpart.
  Stream<RunDoneEvent> get runDoneStream => _runDoneController.stream;

  /// Plan/134 — stream of `meta.waiting_for_input` TRANSITIONS for every
  /// subscribed room (both edges; the notification layer only cares about
  /// the rising one). Emitted from live `room_meta_updated` frames only —
  /// never from app-open replays (`room_announced` / `rooms` snapshots) —
  /// so a reconnecting app cannot re-fire the notification.
  Stream<WaitingForInputEvent> get waitingForInputStream =>
      _waitingForInputController.stream;

  /// Plan/170 — see [_pendingAskController].
  Stream<PendingAskEvent> get pendingAskStream => _pendingAskController.stream;

  /// Plan/137 — route NACKs observed for any `(peer, room)` the app tried
  /// to reach. Fires as soon as the relay reports the destination gone.
  Stream<RouteErrorEvent> get routeErrorStream => _routeErrorController.stream;

  /// Authenticated relay responses consumed by UnifiedPushService.
  Stream<ControlInbound> get pushControlStream => _pushControlController.stream;

  Map<String, List<RoomInfo>> get roomsSnapshot => _roomsSnapshot();

  /// Aggregated live work across every subscribed room. This deliberately
  /// reuses the canonical room cache instead of maintaining a second view.
  bool get hasActiveRuns {
    if (_status is! StatusOnline) return false;
    for (final entry in _roomsByPeer.entries) {
      if (!_subscribedEpks.contains(entry.key)) continue;
      final live = _liveRoomIds[entry.key];
      if (live == null) continue;
      for (final room in entry.value) {
        if (live.contains(room.roomId) && room.working) return true;
      }
    }
    return false;
  }

  /// Rooms for a single peer (or empty list if none known yet). Accepts
  /// url-safe or standard base64.
  List<RoomInfo> roomsFor(String epk) =>
      List.unmodifiable(_roomsByPeer[toStandardB64(epk)] ?? const []);

  /// Active destination room (the Pi-side room id). 'main' = default.
  String get activeRoomId => _activeRoomId;

  /// Switch the destination room WITHOUT closing the current WS. The
  /// outer envelope's `room` field on subsequent sends will carry this
  /// value. Use when the user taps a different Pi cwd on Home.
  void switchRoom(String roomId) {
    if (roomId == _activeRoomId) {
      return;
    }
    _activeRoomId = roomId;
    final active = _activePeer;
    if (active != null) {
      _activePeer = active.copyWith(roomId: roomId);
    }
    // Push down to the underlying WS transport so outbound envelopes
    // get the right `room` value.
    final cur = _status;
    if (cur is StatusOnline) {
      _propagateActiveRoom(roomId, cur.channel);
    }
    // Re-emit the rooms snapshot so derived per-active-room state
    // (ActionsRepository.activeRoomMeta → the Quick Actions sheet's current
    // model/thinking) recomputes for the NEW room. Switching cwd-rooms on the
    // same Mac doesn't change status/rooms otherwise, so without this the
    // sheet kept showing the previous chat's model.
    if (!_roomsController.isClosed) {
      _roomsController.add(_roomsSnapshot());
    }
  }

  void _propagateActiveRoom(String roomId, IChannel link) {
    // Sends a synthetic control frame ourselves NOT to the relay — we
    // just need a hook into the transport. PlainPeerChannel exposes
    // `setActiveRoom` via a hidden interface; for typing simplicity we
    // try the dynamic call. If the transport doesn't support it, we
    // silently skip and the default 'main' room is used.
    try {
      (link as dynamic).setActiveRoom(roomId);
    } catch (_) {
      // Tests / non-WS transports — fine to ignore.
    }
  }

  /// Subscribe (or re-subscribe) the relay to push presence AND room
  /// updates for [epks] (`peer_online` / `peer_offline` and
  /// `room_announced` / `room_ended` / `rooms` snapshot). Idempotent.
  /// Stored so the subscription is replayed automatically on
  /// reconnect via [_replaySubscriptions].
  ///
  /// Both subscriptions are sent together — historically this method
  /// only emitted `subscribe_presence`, which left a hole after the
  /// first pairing: `adopt()` runs before [_BootState] has had a
  /// chance to call this with the new peer, so `_subscribedEpks` is
  /// empty and `_replaySubscriptions` short-circuits. Home then
  /// subscribed (here) for presence only — never asking the relay to
  /// push rooms — and the first session tile only appeared after the
  /// next cold start (when boot() runs the full subscribe + connect
  /// path). Keeping presence/rooms in lockstep here closes that hole.
  ///
  /// IMPORTANT: every epk on the wire is base64 STANDARD — the relay's
  /// registry is keyed by what comes in `hello.pubkey` (always standard).
  /// Callers may pass url-safe (PairingStorage default) and we normalise
  /// once here. The internal cache (`_subscribedEpks`, `_presence` keys)
  /// is also kept in standard form so lookups don't have to coerce again.
  /// See `epk_encoding.dart` for the recurring-bug history.
  void subscribeToPeers(List<String> epks) {
    final standard = epks.map(toStandardB64).toList();
    _subscribedEpks = standard;
    final link = _controlLink;
    if (link == null) {
      return;
    }
    link.sendControl(subscribePresenceFrame(standard));
    link.sendControl(subscribeRoomsFrame(standard));
    if (standard.isNotEmpty) {
      link.sendControl(presenceCheckFrame(standard));
      link.sendControl(roomsCheckFrame(standard));
    }
  }

  /// One-shot snapshot request without changing the subscription.
  void refreshPresence([List<String>? epks]) {
    final link = _controlLink;
    if (link == null) return;
    final list = (epks ?? _subscribedEpks).map(toStandardB64).toList();
    if (list.isEmpty) return;
    link.sendControl(presenceCheckFrame(list));
  }

  /// Send a push control frame on the authenticated relay channel.
  bool sendPushControl(Map<String, dynamic> frame) {
    final link = _controlLink;
    if (link == null) return false;
    link.sendControl(frame);
    return true;
  }

  /// Current online channel cast to its control side, when supported.
  IControlLink? get _controlLink {
    final s = _status;
    if (s is! StatusOnline) return null;
    final ch = s.channel;
    return ch is IControlLink ? ch as IControlLink : null;
  }

  /// Restore pairing/subscriptions for a connector-only background launch.
  /// No socket is opened: the first accepted wake can nevertheless resume the
  /// correct peer and replay the normal subscription set.
  Future<void> prepareForBackgroundSleep({String? preferredEpk}) async {
    await _restoreCachedRooms();
    if (_activePeer != null) {
      if (_status is StatusNoPeer) _emit(const StatusSleeping());
      return;
    }
    final peers = await _storage.listPeers();
    if (peers.isEmpty) {
      _emit(const StatusNoPeer());
      return;
    }
    subscribeToPeers(peers.map((p) => p.remoteEpk).toList());
    final target = preferredEpk == null
        ? peers.first
        : peers.firstWhere(
            (p) => p.remoteEpk == preferredEpk,
            orElse: () => peers.first,
          );
    _activePeer = target;
    _activeRoomId = target.roomId ?? 'main';
    _emit(const StatusSleeping());
  }

  /// Open the WS and start driving a peer. Accepts an optional
  /// [preferredEpk] (plano 13) so the caller can express the user's
  /// authoritative choice — typically `Preferences.selectedPeerEpk`.
  /// When the preferred epk is not in storage (or omitted), falls back
  /// to `peers.first`.
  ///
  /// No-op when there is already an active peer (online, connecting, or
  /// retrying). In that case we still re-subscribe presence with the
  /// full peer list, since the storage may have changed.
  Future<void> boot({String? preferredEpk}) async {
    // Plan-17 follow-up — restore cached rooms from disk FIRST so
    // Home tiles render with last-known state even before the relay
    // pushes a fresh snapshot. Idempotent so reentrant boots are
    // harmless.
    await _restoreCachedRooms();
    if (_activePeer != null) {
      final peers = await _storage.listPeers();
      subscribeToPeers(peers.map((p) => p.remoteEpk).toList());
      if (_status is StatusSleeping) {
        await resumeFromBalancedSleep();
      }
      return;
    }
    if (_status is StatusOnline) return;
    final peers = await _storage.listPeers();
    if (peers.isEmpty) {
      _emit(const StatusNoPeer());
      return;
    }
    // IMPORTANT: route through `subscribeToPeers` so the epks land in
    // `_subscribedEpks` already normalised to standard base64. Direct
    // assignment used to leave url-safe values here, and the
    // `_replaySubscriptions` call inside `_connect` would then send
    // `subscribe_presence` with the wrong encoding — relay indexes its
    // PresenceManager by standard (from `hello.pubkey`), would not
    // match, and Home dots stayed cinza intermittently (race with
    // `HomeViewModel._load` which DOES normalise). The WS isn't online
    // yet here, so subscribeToPeers will just store + defer; the actual
    // frames go out via `_replaySubscriptions` once `_connect` succeeds.
    subscribeToPeers(peers.map((p) => p.remoteEpk).toList());
    PeerRecord target;
    if (preferredEpk != null) {
      target = peers.firstWhere(
        (p) => p.remoteEpk == preferredEpk,
        orElse: () => peers.first,
      );
    } else {
      target = peers.first;
    }
    await _connect(target);
  }

  // Connect to a specific peer (used after fresh pairing).
  Future<void> connectTo(PeerRecord peer) => _connect(peer);

  /// Idempotent switch to another paired peer. If `peer` already matches
  /// [activePeer] AND we are Online, no-op. Otherwise tears down the
  /// current channel WITHOUT emitting a transient `StatusNoPeer` (plano
  /// 13) and starts a fresh connection — the visible transition becomes
  /// `Online → Connecting → Online`, never landing on NoPeer.
  Future<void> switchTo(PeerRecord peer) async {
    final fromEpk = _activePeer?.remoteEpk;
    if (fromEpk == peer.remoteEpk && _status is StatusOnline) {
      return;
    }
    await _teardownActive(emitNoPeer: false);
    await _connect(peer);
  }

  // Adopt a channel that was established by an external flow (e.g. the
  // pairing handshake). Skips the factory entirely — the channel is already
  // connected and ready for use.
  void adopt(IChannel channel, PeerRecord peer) {
    _cancelRetry();
    _cancelPing();
    _connectCancel?.cancel();
    _channelSub?.cancel();
    _channelSub = null;
    _controlSub?.cancel();
    _controlSub = null;
    if (_status is StatusOnline) {
      final old = (_status as StatusOnline).channel;
      // ignore: unawaited_futures
      Future(() async {
        try {
          await old.close();
        } catch (_) {}
      });
    }
    _retryAttempt = 0;
    _missedPings = 0;
    _lastInboundAt = _now();
    _activePeer = peer;
    _emit(StatusOnline(channel));
    _startPing(peer, channel);
    // Review fix #2 (PR #48): adopt() is the production post-pairing path
    // and must enter the same Online lifecycle as _connect — without this,
    // a freshly paired session had no periodic recovery loop until some
    // later reconnect started it.
    _startRecheck();
    // Review fix #2, second half: the recheck (and later replays) poll
    // `_subscribedEpks` — empty right after a FRESH pairing (boot()'s
    // subscribe hasn't run for this peer yet), so the timer would tick
    // but send nothing. Seed the adopted peer into the subscription list;
    // union, never replace — an adopt over an existing session must not
    // drop the other paired peers Home is watching.
    final adoptedStd = toStandardB64(peer.remoteEpk);
    if (!_subscribedEpks.contains(adoptedStd)) {
      subscribeToPeers([..._subscribedEpks, peer.remoteEpk]);
    }
    _watchChannel(peer, channel);
    _watchControl(channel);
    _replaySubscriptions();
  }

  // Permanently disconnect and go to NoPeer.
  Future<void> disconnect() => _teardownActive(emitNoPeer: true);

  /// Resume recovery immediately instead of waiting out a background backoff.
  ///
  /// A frozen process cannot run retry timers, so the first foreground attempt
  /// should happen now with a fresh backoff ladder. An Online socket is left
  /// alone: blindly replacing it could create an authenticated duplicate.
  void onForeground() {
    _cancelRetry();
    _retryAttempt = 0;
    final peer = _activePeer;
    if (peer == null) return;
    if (_connectInFlight) return;
    if (_status is StatusOnline) return;
    _connect(peer);
  }

  /// Enter real Balanced idle sleep. Pairing, active peer, room selection,
  /// subscriptions and caches survive; every reconnect-producing path stops.
  Future<void> suspendForBalancedSleep() async {
    final current = _status;
    if (current is StatusSleeping) return;
    _cancelRetry();
    _cancelPing();
    _connectCancel?.cancel();
    _connectCancel = null;
    _connectInFlight = false;
    _retryAttempt = 0;
    // Publish the guard BEFORE awaiting stream/socket teardown. No callback
    // racing this cleanup can schedule a retry or open another channel.
    _emit(const StatusSleeping());
    Future<void>? closeChannel;
    if (current is StatusOnline) {
      try {
        // Start closing immediately; do not wait for stream cancellation.
        closeChannel = current.channel.close();
      } catch (_) {
        // The socket is already gone. Local sleep must still take effect.
      }
    }
    await _channelSub?.cancel();
    _channelSub = null;
    await _controlSub?.cancel();
    _controlSub = null;
    if (closeChannel != null) {
      try {
        await closeChannel;
      } catch (_) {
        // Already closed remotely; sleeping remains the local source of truth.
      }
    }
  }

  /// Wake after an accepted push, explicit user action or foregrounding.
  /// Backoff resets and the normal Online path replays subscriptions and
  /// requests fresh presence/room snapshots.
  Future<void> resumeFromBalancedSleep() async {
    final peer = _activePeer;
    if (peer == null || _status is StatusOnline || _connectInFlight) return;
    _cancelRetry();
    _retryAttempt = 0;
    await _connect(peer);
  }

  /// Plan 114 — reset the backoff and dial the active peer *now*. The single
  /// chokepoint for the three resilience triggers: network-change detection
  /// (A), the manual Reconnect button (B), and the inbound-liveness watchdog
  /// (C). Tears down the current (possibly half-open) channel WITHOUT a
  /// transient [StatusNoPeer], resets [_retryAttempt], and reconnects
  /// immediately (status → Connecting). No-op if there is no active peer.
  Future<void> forceReconnect() async {
    final peer = _activePeer;
    if (peer == null) return;
    _retryAttempt = 0;
    await _teardownActive(emitNoPeer: false);
    await _connect(peer);
  }

  /// Flap dampening (2026-08-22, plan 114 follow-up): probe-gated variant of
  /// [forceReconnect] for the NetworkMonitor path. Android fires usable-network
  /// transitions constantly when the Tailscale VPN and Wi-Fi interact — and
  /// most of them leave a perfectly healthy socket. Blindly force-reconnecting
  /// on each one tore down working links and re-authenticated at the relay
  /// (observed: 6 auths in 30 s across LAN + Tailscale addrs, each one
  /// broadcasting presence/rooms to every subscriber — the control firehose).
  ///
  /// Contract:
  ///  - not Online (or no peer) → behave exactly like plan 114's fast path:
  ///    reset the backoff and dial NOW (returns true; false when no peer);
  ///  - Online with inbound traffic inside [probeWindow] → benign transition,
  ///    keep the socket (returns false — the churn killer);
  ///  - Online but quiet → send one protocol ping (the Pi answers with pong)
  ///    and poll for inbound; traffic within the window keeps the socket,
  ///    silence (or a ping-send failure) means half-open → force-reconnect
  ///    (returns true).
  ///
  /// [probeWindow] is injectable so tests can run the timeout path in
  /// milliseconds; production uses [_kStaleProbeWindow].
  Future<bool> reconnectIfStale({Duration? probeWindow}) async {
    final peer = _activePeer;
    if (peer == null || _status is StatusSleeping) return false;
    final s = _status;
    if (s is! StatusOnline) {
      // Nothing to probe — recover now (plan 114's fast-recovery path).
      await forceReconnect();
      return true;
    }
    final window = probeWindow ?? _kStaleProbeWindow;
    final before = _lastInboundAt;
    // Recent inbound (data OR control) → the link survived the transition.
    if (_now().difference(before) < window) return false;
    try {
      await s.channel.send(Ping(id: _newId()));
    } catch (_) {
      // Socket already dead — redial now.
      await forceReconnect();
      return true;
    }
    // Wait out the window for ANY inbound frame (pong, relay keep-alive,
    // presence push). Iteration-bounded (not clock-bounded) so an injected
    // frozen test clock can't wedge the loop.
    final polls = window.inMilliseconds ~/ _kStalePollMs;
    for (var i = 0; i < polls; i++) {
      await Future<void>.delayed(const Duration(milliseconds: _kStalePollMs));
      if (_lastInboundAt.isAfter(before)) return false;
    }
    await forceReconnect();
    return true;
  }

  /// Plan 125 (Layer 2) — switch the keep-alive cadence between foreground
  /// ([PowerMode.active]) and background ([PowerMode.lean]). Reschedules the
  /// ping + watchdog timers at the new interval WITHOUT touching the
  /// connection or the inbound-liveness logic (which is interval-agnostic).
  /// Driven from `didChangeAppLifecycleState` in main.dart. Idempotent.
  void setPowerMode(PowerMode mode) {
    if (_powerMode == mode) return;
    _powerMode = mode;
    // Re-create the watchdog at the new cadence (it always runs).
    _startWatchdog();
    // Re-create the ping only if we're currently Online — otherwise it starts
    // on the next successful connect and picks up the new mode automatically.
    final peer = _activePeer;
    if (_status is StatusOnline && peer != null) {
      _cancelPing();
      _startPing(peer, (_status as StatusOnline).channel);
      _startRecheck();
    }
  }

  /// Shared implementation between [disconnect] and [switchTo]. When
  /// [emitNoPeer] is false (switch path), the `_status` is left as-is so
  /// a subsequent `_connect` can emit `StatusConnecting` directly,
  /// avoiding the visible Online → NoPeer → Connecting flicker that used
  /// to trip up `ChatViewModel._bootstrap`.
  Future<void> _teardownActive({required bool emitNoPeer}) async {
    _cancelRetry();
    _cancelPing();
    _connectCancel?.cancel();
    _channelSub?.cancel();
    _channelSub = null;
    _controlSub?.cancel();
    _controlSub = null;
    if (_status is StatusOnline) {
      await (_status as StatusOnline).channel.close();
    }
    if (emitNoPeer) {
      _activePeer = null;
      _emit(const StatusNoPeer());
    }
    // When emitNoPeer is false, `_connect` will immediately overwrite
    // `_activePeer` and emit `StatusConnecting`, so we deliberately leave
    // the state alone here.
  }

  @override
  void dispose() {
    _cancelRetry();
    _cancelPing();
    _watchdogTimer?.cancel();
    _watchdogTimer = null;
    // plan/168 tests exposed a leak: the online recheck (Timer.periodic in
    // _startRecheck) survived dispose and tripped test teardown.
    _recheckTimer?.cancel();
    _recheckTimer = null;
    _presenceEmitTimer?.cancel();
    _presenceEmitTimer = null;
    _roomsEmitTimer?.cancel();
    _roomsEmitTimer = null;
    _channelSub?.cancel();
    _channelSub = null;
    _controlSub?.cancel();
    _controlSub = null;
    _statusController.close();
    _presenceController.close();
    // Plan/132 — events-only stream; safe to close on teardown.
    _runDoneController.close();
    _waitingForInputController.close();
    _routeErrorController.close();
    _pushControlController.close();
  }

  // ---------------------------------------------------------------------------

  Future<void> _connect(PeerRecord peer) async {
    _cancelRetry();
    _cancelPing();
    _connectCancel?.cancel();
    _channelSub?.cancel();
    _channelSub = null;
    _controlSub?.cancel();
    _controlSub = null;

    final token = CancelToken();
    _connectCancel = token;
    _connectInFlight = true;
    // Activation can fail after the factory has authenticated the socket.
    // Keep the candidate outside the try so the catch can always close it.
    IChannel? ch;
    // Plan 17 fix — set the destination room from the persisted
    // PeerRecord BEFORE emitting StatusOnline so the very first send
    // after connect goes to the right (peer, room) on the relay. If
    // the PeerRecord predates this fix (`roomId == null`), we keep
    // `_activeRoomId = 'main'` and rely on the discovery flow in
    // `_onControl` to learn the real room from a subsequent
    // `room_announced` push and then update _activeRoomId + persist.
    //
    // Same-peer reconnect (WS retry after backgrounding): the `peer`
    // argument is often a stale capture from `_watchChannel` while
    // `switchRoom` already moved `_activeRoomId` for the cwd the user
    // is viewing. Trust the live selection — never clobber it from a
    // lagging peer.roomId (fixes header=cwd-A, messages/sync=cwd-B).
    final samePeer = _activePeer?.remoteEpk == peer.remoteEpk;
    if (samePeer && _activePeer?.roomId != null) {
      _activePeer = peer.copyWith(roomId: _activeRoomId);
    } else {
      // Keep a legacy peer unbound until room discovery can persist its
      // canonical room. Assigning the implicit `main` here would make
      // `_maybeAdoptLegacyRoom` treat it as already bound.
      _activePeer = peer;
      final boundRoom = peer.roomId ?? 'main';
      if (boundRoom != _activeRoomId) {
        _activeRoomId = boundRoom;
      }
    }
    _emit(const StatusConnecting());

    try {
      ch = await _factory(peer, token);
      if (token.isCancelled) {
        await ch.close();
        return;
      }
      _missedPings = 0;
      _lastInboundAt = _now();
      // Push down the active room to the WS so the outer envelope
      // carries it from frame 1 (factory creates a fresh WsTransport
      // every reconnect — default _activeRoom='main' unless we set).
      _propagateActiveRoom(_activeRoomId, ch);
      _emit(StatusOnline(ch));
      _startPing(peer, ch);
      _startRecheck();
      _watchChannel(peer, ch);
      _watchControl(ch);
      _replaySubscriptions();
    } catch (e) {
      // Never leave an authenticated-but-unused relay connection behind when
      // room propagation or subscription replay fails after the handshake.
      try {
        await ch?.close();
      } catch (_) {
        // Already gone; local teardown can still continue.
      }
      if (!token.isCancelled) _scheduleRetry(peer);
    } finally {
      // Only clear the flight flag if THIS call is still the active
      // attempt — a newer _connect may have superseded us.
      if (identical(_connectCancel, token)) _connectInFlight = false;
    }
  }

  void _watchControl(IChannel ch) {
    _controlSub?.cancel();
    if (ch is! IControlLink) {
      _controlSub = null;
      return;
    }
    _controlSub = (ch as IControlLink).controlFrames.listen(_onControl);
  }

  void _onControl(ControlInbound c) {
    // Any inbound WS frame — data OR control — proves the relay link is
    // alive. Stamping here (2026-08-22) makes the watchdog's 150 s window
    // see the relay's presence/rooms keep-alive pushes (its own doc assumed
    // it did), and gives reconnectIfStale's probe the same evidence.
    _lastInboundAt = _now();
    // Relay-reported epks are base64 STANDARD (they came in from the
    // remote peer's `hello.pubkey`). Normalise once on insert so the map
    // is always keyed in the same canonical form regardless of what we
    // received on the wire — and so consumer-side lookups via
    // `presenceFor` (which coerces) round-trip.
    //
    // Dedup contract: relay re-pushes `peer_online`, `presence`, and
    // `rooms` aggressively (every reconnect of every device, every
    // pi-extension restart, periodically as keep-alive). Without
    // de-duplication every push fires `_presenceController` /
    // `_roomsController`, which propagates to `HomeViewModel`, which
    // rebuilds the whole list, which keeps the CPU busy and the
    // device hot. Each case below only flips its `*Dirty` flag if
    // the incoming payload actually changes our cached view.
    var presenceDirty = false;
    var roomsDirty = false;
    switch (c) {
      case PeerOnline(:final peer):
        final key = toStandardB64(peer);
        final prev = _presence[key];
        const next = PresenceOnline();
        if (!_presenceEquals(prev, next)) {
          _presence[key] = next;
          presenceDirty = true;
        }
      case PeerOffline(:final peer, :final sinceTs):
        final key = toStandardB64(peer);
        final prev = _presence[key];
        final next = PresenceOffline(sinceTs: sinceTs);
        if (!_presenceEquals(prev, next)) {
          _presence[key] = next;
          presenceDirty = true;
        }
      case PresenceSnapshot(:final states):
        for (final s in states) {
          final key = toStandardB64(s.peer);
          final prev = _presence[key];
          final next = s.online
              ? PresenceOnline(sinceTs: s.sinceTs)
              : PresenceOffline(sinceTs: s.sinceTs);
          if (!_presenceEquals(prev, next)) {
            _presence[key] = next;
            presenceDirty = true;
          }
        }
      case RoomAnnounced(
        :final peer,
        :final roomId,
        :final name,
        :final cwd,
        :final startedAt,
        :final model,
        :final provider,
        :final thinking,
        :final working,
        :final waitingForInput,
        :final providerError,
        :final git,
        :final contextUsage,
        :final planUsage,
        :final keeper,
        :final ghRef,
        :final ghSuggestion,
        :final stats,
      ):
        final key = toStandardB64(peer);
        final list = _roomsByPeer[key] ?? <RoomInfo>[];
        // Preserve any localName the user already set for this room
        // (long-press rename) — only the live metadata comes from the
        // wire, the rename is local-only.
        String? preservedName;
        // Plan/28 Wave D — also preserve a previously-learned thinking
        // level when the announce frame omits it. Relays that don't
        // flatten `meta.thinking` will keep `thinking == null` here;
        // the previously cached value (if any) survives until the
        // next genuine `room_meta_updated`.
        ThinkingLevel? preservedThinking;
        // Plan/32 — same preserve convention for `working`: a legacy
        // relay that omits it (null) keeps the cached value instead of
        // forcing the room back to idle.
        var preservedWorking = false;
        // Plan/134 — same preserve convention for the blocking-prompt flag.
        var preservedWaitingForInput = false;
        var preservedProviderError = false;
        String? preservedProvider;
        GitStatus? preservedGit;
        ContextUsage? preservedContextUsage;
        PlanUsage? preservedPlanUsage;
        final existingIdx = list.indexWhere((r) => r.roomId == roomId);
        if (existingIdx >= 0) {
          preservedName = list[existingIdx].name;
          preservedThinking = list[existingIdx].thinking;
          preservedWorking = list[existingIdx].working;
          preservedWaitingForInput = list[existingIdx].waitingForInput;
          preservedProviderError = list[existingIdx].providerError;
          preservedProvider = list[existingIdx].provider;
          preservedGit = list[existingIdx].git;
          preservedContextUsage = list[existingIdx].contextUsage;
          preservedPlanUsage = list[existingIdx].planUsage;
        }
        final next = RoomInfo(
          roomId: roomId,
          name: preservedName ?? name,
          cwd: cwd,
          startedAt: startedAt,
          model: model,
          // Plan/161 — provider: wire wins, preserved when an older
          // extension's announce omits it (same convention as thinking).
          provider: provider ?? preservedProvider,
          thinking: thinking ?? preservedThinking,
          working: working ?? preservedWorking,
          waitingForInput: waitingForInput ?? preservedWaitingForInput,
          providerError: providerError ?? preservedProviderError,
          git: git ?? preservedGit,
          contextUsage: contextUsage ?? preservedContextUsage,
          planUsage: planUsage ?? preservedPlanUsage,
          // Plan/140 C — wire wins: a real session re-announcing the room
          // (without the flag) flips the tile back to live; a keeper
          // re-taking a dark room re-marks it.
          keeper: keeper,
          // Plan/149 — announce is authoritative for the session slot:
          // live sessions carry registry+live state, keepers the durable
          // registry copy. Pre-149 extensions never set one, so wire-wins
          // (null clears) cannot lose data.
          ghRef: ghRef,
          ghSuggestion: ghSuggestion,
          stats: stats,
        );
        final liveAlready = _liveRoomIds[key]?.contains(roomId) ?? false;
        final identicalEntry = existingIdx >= 0 && list[existingIdx] == next;
        if (identicalEntry && liveAlready) {
          // No-op announce — relay re-broadcast. Skip to keep the UI
          // quiet.
          break;
        }
        list.removeWhere((r) => r.roomId == roomId);
        list.add(next);
        _roomsByPeer[key] = list;
        (_liveRoomIds[key] ??= <String>{}).add(roomId);
        roomsDirty = true;
        // Persist the new view so cold restart shows the same tiles.
        // ignore: unawaited_futures
        _persistRoomsForPeer(key);
        // Plan 17 fix — legacy discovery: if the active peer has no
        // persisted roomId yet (PeerRecord saved before this fix or
        // QR without `rm`), adopt the first room we learn about as
        // the canonical one. Persists the choice on the PeerRecord
        // so future reconnects address it directly.
        _maybeAdoptLegacyRoom(key, roomId);
      case RoomEnded(:final peer, :final roomId):
        final key = toStandardB64(peer);
        // Plan/140 C — a keeper-held mirror that ended has nothing behind
        // it (the real session, if any, holds its own connection): remove
        // the tile entirely. Real sessions keep their grey offline tile.
        final cachedList = _roomsByPeer[key];
        var wasKeeperMirror = false;
        if (cachedList != null &&
            cachedList.any((r) => r.roomId == roomId && r.keeper)) {
          cachedList.removeWhere((r) => r.roomId == roomId);
          wasKeeperMirror = true;
        }
        // Mark the room offline but KEEP it in the cached set so the
        // tile stays in Home (now grey). Removing from _liveRoomIds
        // is enough.
        final removed = _liveRoomIds[key]?.remove(roomId) ?? false;
        if (_liveRoomIds[key]?.isEmpty ?? false) {
          _liveRoomIds.remove(key);
        }
        // Plan/134 (PR #58 review) — the room lifecycle ended: forget the
        // observed waiting value so a re-registered room's new prompt is a
        // genuine new rising edge (not a no-op against a stale observation).
        _waitingForInputSeen.remove('$key:$roomId');
        if (removed || wasKeeperMirror) roomsDirty = true;
        if (wasKeeperMirror) {
          // Persist keeper removal so a cold start cannot restore the
          // released mirror as a keeper=false offline tile.
          // ignore: unawaited_futures
          _persistRoomsForPeer(key);
        }
      case RouteError(:final peer, :final room):
        // Plan/137 — the relay NACKed an envelope addressed to (peer,
        // room): no live connection there right now. Fan the event out
        // FIRST (it's a signal, not state), then flip the cached
        // presence to offline so the active chat reacts. The rooms
        // cache stays untouched — the periodic RoomsSnapshot recheck
        // self-heals a false offline within one interval, and a
        // reconnecting Pi re-announces.
        final key = toStandardB64(peer);
        if (!_routeErrorController.isClosed) {
          _routeErrorController.add(RouteErrorEvent(epk: key, roomId: room));
        }
        final prev = _presence[key];
        const next = PresenceOffline();
        if (!_presenceEquals(prev, next)) {
          _presence[key] = next;
          presenceDirty = true;
        }
      case PushConfig():
      case PushRegisterOk():
      case PushValidateOk():
      case PushUnregisterOk():
      case PushError():
        if (!_pushControlController.isClosed) _pushControlController.add(c);
      case RoomMetaUpdated(
        :final peer,
        :final roomId,
        :final model,
        :final provider,
        :final thinking,
        :final working,
        :final waitingForInput,
        :final providerError,
        :final git,
        :final hasModel,
        :final hasProvider,
        :final hasThinking,
        :final hasGit,
        :final contextUsage,
        :final hasContextUsage,
        :final planUsage,
        :final hasPlanUsage,
        :final runDone,
        :final ghRef,
        :final hasGhRef,
        :final ghSuggestion,
        :final hasGhSuggestion,
        :final stats,
        :final hasStats,
      ):
        final key = toStandardB64(peer);
        // Plan/132 — forward the run-completion marker FIRST: it is an event,
        // not state, so it must bypass both the identical-frame dedup below
        // and the "room not cached yet" early-out (a marker for a room we
        // haven't seen announced still belongs to a toggled session).
        if (runDone != null && !_runDoneController.isClosed) {
          _runDoneController.add(
            RunDoneEvent(epk: key, roomId: roomId, marker: runDone),
          );
        }
        // Plan/134 — forward waiting-for-input TRANSITIONS the same way
        // (event, not state): computed against the cached value BEFORE any
        // early-out below, so a rising edge for a not-yet-cached room still
        // notifies (unknown previous state reads as `false`). Snapshot /
        // announce paths never emit — app-open replays must not re-fire the
        // notification.
        //
        // PR #58 review fix — `_waitingForInputSeen` carries the value for
        // rooms whose announce/snapshot hasn't cached yet: every relay
        // broadcast re-carries the full state, so without recording the
        // first observation, each unrelated patch (model/thinking change)
        // would masquerade as a new rising edge and re-alert.
        final seenKey = '$key:$roomId';
        final list = _roomsByPeer[key];
        final cachedRoom = list?.cast<RoomInfo?>().firstWhere(
          (r) => r!.roomId == roomId,
          orElse: () => null,
        );
        final prevWaiting =
            _waitingForInputSeen[seenKey] ??
            cachedRoom?.waitingForInput ??
            false;
        final nextWaiting = waitingForInput ?? prevWaiting;
        if (nextWaiting != prevWaiting &&
            !_waitingForInputController.isClosed) {
          _waitingForInputController.add(
            WaitingForInputEvent(
              epk: key,
              roomId: roomId,
              waiting: nextWaiting,
            ),
          );
        }
        // Record every explicit observation (null = absent = preserve).
        if (waitingForInput != null) {
          _waitingForInputSeen[seenKey] = waitingForInput;
        }
        if (list == null) break;
        final idx = list.indexWhere((r) => r.roomId == roomId);
        if (idx < 0) break;
        // False-offline fix (2026-08-22) — meta arriving for a room means
        // the relay still has it REGISTERED (update_room_meta drops for
        // unknown rooms), i.e. a Pi is connected and driving it. A ping
        // miss (or the relay's suppressed `room_announced` race) may have
        // marked this room grey; the meta broadcast itself is proof of
        // life, so re-mark it live — BEFORE the dedup break below, since
        // an otherwise-identical meta patch still proves liveness.
        _restoreRoomIfOffline(peer, roomId);
        final current = list[idx];
        // Plan/28 Wave D — meta is open-ended; only update the fields
        // the broadcast actually carried. `hasModel` / `hasThinking`
        // distinguishes "field was absent from the meta envelope"
        // (preserve previous value) from "field was explicitly null"
        // (overwrite with null). Without this, a thinking-only update
        // would clobber the previously cached model with null.
        final nextModel = hasModel ? model : current.model;
        // Plan/161 — provider slug patch: same has-flag convention as the
        // model (absent preserves; a provider switch rides the same frame
        // as the model and lands here).
        final nextProvider = hasProvider ? provider : current.provider;
        final nextThinking = hasThinking ? thinking : current.thinking;
        // Plan/32 — `working` is nullable-as-absent: null preserves the
        // cached value (e.g. a model-only update must not flip the dot),
        // non-null sets it. This is what carries the relay's
        // turn_start/turn_end broadcast to the Home dot for EVERY room.
        final nextWorking = working ?? current.working;
        // Plan/134 — blocking-prompt flag: nullable-as-absent like `working`.
        final nextWaitingFlag = waitingForInput ?? current.waitingForInput;
        final nextProviderError = providerError ?? current.providerError;
        // Plan/107b — git snapshot patch: apply only when the meta
        // envelope carried a `git` key (hasGit), else preserve the cached
        // snapshot.
        final nextGit = hasGit ? git : current.git;
        // Plan/115 — context-usage patch: same has-flag convention as git.
        // PR #67 review — a model-only update that CHANGES the model
        // invalidates the cached usage: its tokens/window describe the
        // previous model, so keeping them would label e.g. a 1M-window
        // model `· 200k`. Clear instead; the first response on the new
        // model republishes fresh usage (and the extension sends an
        // explicit `context_usage: null` alongside its model switch).
        final nextContextUsage = hasContextUsage
            ? contextUsage
            : hasModel && model != current.model
            ? null
            : current.contextUsage;
        // Plan/156 — plan usage patch: has-flag convention, but NO
        // model-change invalidation: the quota is account-scoped (per
        // provider), so a model-only update keeps it. The extension sends
        // an explicit `plan_usage: null` when the PROVIDER changes.
        final nextPlanUsage = hasPlanUsage ? planUsage : current.planUsage;
        // Plan/149 — session-slot patches: has-flag convention (gh_ref and
        // stats can be explicitly null = cleared; absence preserves).
        final nextGhRef = hasGhRef ? ghRef : current.ghRef;
        final nextGhSuggestion = hasGhSuggestion
            ? ghSuggestion
            : current.ghSuggestion;
        final nextStats = hasStats ? stats : current.stats;
        if (current.model == nextModel &&
            current.provider == nextProvider &&
            current.thinking == nextThinking &&
            current.working == nextWorking &&
            current.waitingForInput == nextWaitingFlag &&
            current.providerError == nextProviderError &&
            current.git == nextGit &&
            current.contextUsage == nextContextUsage &&
            current.planUsage == nextPlanUsage &&
            current.ghRef == nextGhRef &&
            current.ghSuggestion == nextGhSuggestion &&
            current.stats == nextStats) {
          break; // dedup: nothing actually changed
        }
        list[idx] = current.copyWith(
          model: nextModel,
          provider: nextProvider,
          thinking: nextThinking,
          working: nextWorking,
          waitingForInput: nextWaitingFlag,
          providerError: nextProviderError,
          git: nextGit,
          contextUsage: nextContextUsage,
          planUsage: nextPlanUsage,
          ghRef: nextGhRef,
          ghSuggestion: nextGhSuggestion,
          stats: nextStats,
        );
        roomsDirty = true;
        // ignore: unawaited_futures
        _persistRoomsForPeer(key);
      case RoomsSnapshot(:final peer, :final rooms):
        final key = toStandardB64(peer);
        // Merge snapshot into cache: add unknown rooms, refresh
        // metadata (preserving local rename + previous model when
        // the snapshot omits it), update live set.
        final existing = _roomsByPeer[key] ?? <RoomInfo>[];
        final byId = {for (final r in existing) r.roomId: r};
        for (final r in rooms) {
          final preservedName = byId[r.roomId]?.name ?? r.name;
          final preservedModel = r.model ?? byId[r.roomId]?.model;
          // Plan/161 — preserve the provider slug like the model (older
          // relay snapshots don't carry it yet).
          final preservedProvider = r.provider ?? byId[r.roomId]?.provider;
          // PR #67 review — the locally cached usage may only survive a
          // snapshot that omits it when it belongs to the model we're
          // about to display: a snapshot carrying a DIFFERENT model (the
          // switch happened while this app was offline; the extension
          // already cleared its side) must not pair the old window with
          // the new model name.
          final preservedUsage = byId[r.roomId]?.model == preservedModel
              ? byId[r.roomId]?.contextUsage
              : null;
          // Plan/28 Wave D — same convention as model: keep the
          // previously-known thinking when the snapshot omits it.
          final preservedThinking = r.thinking ?? byId[r.roomId]?.thinking;
          // Plan/107b — preserve the last-known git snapshot when the
          // snapshot omits it (the relay's rooms_of carries git, but a
          // partial snapshot shouldn't blank the tile).
          final preservedGit = r.git ?? byId[r.roomId]?.git;
          // Plan/149 — preserve the last-known ref/stats when the snapshot
          // omits them (old relay), same convention as model/thinking/git.
          // `gh_suggestion` is ephemeral and never cached: snapshot wins.
          final preservedGhRef = r.ghRef ?? byId[r.roomId]?.ghRef;
          final preservedStats = r.stats ?? byId[r.roomId]?.stats;
          byId[r.roomId] = RoomInfo(
            roomId: r.roomId,
            name: preservedName,
            cwd: r.cwd,
            startedAt: r.startedAt,
            model: preservedModel,
            provider: preservedProvider,
            thinking: preservedThinking,
            git: preservedGit,
            // Plan/32 — the snapshot is authoritative for live state:
            // `rooms_of` reads the current registry meta, so its
            // `working` reflects the latest turn_start/turn_end.
            working: r.working,
            // Plan/134 — same authoritative read for the blocking-prompt
            // flag (never emits a transition event — app-open replay).
            waitingForInput: r.waitingForInput,
            providerError: r.providerError,
            contextUsage: r.contextUsage ?? preservedUsage,
          // Plan/156 — plan usage is account-scoped, so unlike context
          // usage it survives regardless of a model change in the
          // snapshot; the next live publish (connect/turn boundary)
          // refreshes or clears it within minutes.
          planUsage: r.planUsage ?? byId[r.roomId]?.planUsage,
            // Plan/140 C — the snapshot is authoritative for the keeper
            // marker too (the relay's `rooms_of` carries the live meta).
            keeper: r.keeper,
            ghRef: preservedGhRef,
            ghSuggestion: r.ghSuggestion,
            stats: preservedStats,
          );
        }
        final newList = byId.values.toList();
        final newLive = rooms.map((r) => r.roomId).toSet();
        // Plan/140 C — purge stale keeper mirrors: a keeper-marked room the
        // relay no longer lists was released (registry wipe, maxRooms cut,
        // supervisor restart) and has NO real session behind it — drop the
        // tile instead of keeping it as a ghost "offline session". Real
        // sessions (keeper=false) always keep their grey tile.
        newList.removeWhere((r) => r.keeper && !newLive.contains(r.roomId));
        final liveChanged = !_setEquals(
          newLive,
          _liveRoomIds[key] ?? const <String>{},
        );
        final listChanged = !_roomListEquals(newList, existing);
        if (!liveChanged && !listChanged) {
          // Relay re-emitted a snapshot identical to what we already
          // have. Skip — no listeners need to know.
          break;
        }
        _roomsByPeer[key] = newList;
        _liveRoomIds[key] = newLive;
        roomsDirty = true;
        // ignore: unawaited_futures
        _persistRoomsForPeer(key);
        // Same legacy-discovery hook as RoomAnnounced.
        if (rooms.isNotEmpty) {
          _maybeAdoptLegacyRoom(key, rooms.first.roomId);
        }
    }
    if (presenceDirty) _schedulePresenceEmit();
    if (roomsDirty) _scheduleRoomsEmit();
  }

  /// Coalesce presence emits within `_emitDebounce`. Each call resets
  /// the timer; the snapshot sent at fire time is whatever `_presence`
  /// looks like then (always the latest view).
  void _schedulePresenceEmit() {
    _presenceEmitTimer?.cancel();
    if (_emitDebounce == Duration.zero && !_presenceController.isClosed) {
      _presenceController.add(Map.unmodifiable(_presence));
      return;
    }
    _presenceEmitTimer = Timer(_emitDebounce, () {
      _presenceEmitTimer = null;
      if (_presenceController.isClosed) return;
      _presenceController.add(Map.unmodifiable(_presence));
    });
  }

  /// Same shape as [_schedulePresenceEmit] but for the rooms stream.
  void _scheduleRoomsEmit() {
    _roomsEmitTimer?.cancel();
    if (_emitDebounce == Duration.zero && !_roomsController.isClosed) {
      _roomsController.add(_roomsSnapshot());
      return;
    }
    _roomsEmitTimer = Timer(_emitDebounce, () {
      _roomsEmitTimer = null;
      if (_roomsController.isClosed) return;
      _roomsController.add(_roomsSnapshot());
    });
  }

  /// Value-equality helper for [PresenceState] — the sealed classes
  /// don't define their own `==`, and identity equality misfires
  /// because we construct fresh `PresenceOnline(...)` / `PresenceOffline(...)`
  /// objects on each control frame.
  bool _presenceEquals(PresenceState? a, PresenceState? b) {
    if (a == null) return b == null;
    if (b == null) return false;
    if (a.runtimeType != b.runtimeType) return false;
    if (a is PresenceOnline && b is PresenceOnline) {
      return a.sinceTs == b.sinceTs;
    }
    if (a is PresenceOffline && b is PresenceOffline) {
      return a.sinceTs == b.sinceTs;
    }
    // PresenceUnknown has no fields — same type ⇒ equal.
    return true;
  }

  /// `Set<String>` deep-equality (Dart sets don't have value-equality
  /// by default).
  bool _setEquals(Set<String> a, Set<String> b) {
    if (identical(a, b)) return true;
    if (a.length != b.length) return false;
    for (final x in a) {
      if (!b.contains(x)) return false;
    }
    return true;
  }

  /// `List<RoomInfo>` order-insensitive equality keyed by `roomId`.
  /// `RoomInfo` already defines value `==`.
  bool _roomListEquals(List<RoomInfo> a, List<RoomInfo> b) {
    if (identical(a, b)) return true;
    if (a.length != b.length) return false;
    final byIdB = {for (final r in b) r.roomId: r};
    for (final r in a) {
      if (byIdB[r.roomId] != r) return false;
    }
    return true;
  }

  Map<String, List<RoomInfo>> _roomsSnapshot() => Map.unmodifiable(
    _roomsByPeer.map((k, v) => MapEntry(k, List<RoomInfo>.unmodifiable(v))),
  );

  /// Returns `true` if `roomId` is currently announced live for the
  /// peer (the relay's last `room_announced` / `rooms` push included
  /// it). Cached rooms not in the live set return `false`. Used by
  /// the chat AppBar to render the online dot.
  ///
  /// Plan-18 follow-up: gated by `_status is StatusOnline`. When the
  /// WS to the relay drops (retrying / offline), we have no fresh
  /// signal that any room is reachable, so EVERY room is reported
  /// offline regardless of the cached `_liveRoomIds`. Home tiles +
  /// chat AppBar flip to grey immediately. On reconnect, the relay
  /// re-pushes the rooms snapshot which repopulates the live set
  /// and tiles go green again.
  bool isRoomLive(String epk, String roomId) {
    if (_status is! StatusOnline) return false;
    final live = _liveRoomIds[toStandardB64(epk)];
    return live != null && live.contains(roomId);
  }

  /// Plan/149 (PR #71 review) — `true` when a REAL session (not the
  /// supervisor's keeper mirror) holds `(epk, roomId)`. [isRoomLive]
  /// counts keeper-held rooms as live (they announce durable state), but
  /// the keeper only serves `session_sync` — routing any other control
  /// request (e.g. `set_session_ref_request`) at a keeper mirror just
  /// times out. Callers that need a live HANDLER, not just live state,
  /// must use this.
  bool isRoomRealLive(String epk, String roomId) {
    if (!isRoomLive(epk, roomId)) return false;
    final key = toStandardB64(epk);
    return !(_roomsByPeer[key]?.any((r) => r.roomId == roomId && r.keeper) ??
        false);
  }

  /// Plan/188 — ungated twin of [isRoomLive] with [isRoomRealLive]'s keeper
  /// rule: reports whether `(epk, roomId)` was held by a real (non-keeper)
  /// session in the last relay snapshot / announce, even while the relay WS is
  /// down. A flaky link must not move every session to `offline`; a cold start
  /// with no snapshot still returns `false`.
  bool isRoomLiveAsOfLastSnapshot(String epk, String roomId) {
    final key = toStandardB64(epk);
    if (!(_liveRoomIds[key]?.contains(roomId) ?? false)) return false;
    return !(_roomsByPeer[key]?.any((r) => r.roomId == roomId && r.keeper) ??
        false);
  }

  /// Plan/32 — `true` when the relay's last room-meta broadcast for
  /// `(epk, roomId)` carried `working: true` (an in-flight agent turn).
  /// Unlike the DB session-index signal (which only covers the single
  /// connected room), this reflects EVERY subscribed room because the
  /// relay broadcasts `meta.working` to all room subscribers — the same
  /// fan-out as presence. Drives the blue Home dot on non-active
  /// sessions.
  ///
  /// Gated on `StatusOnline` (same as [isRoomLive]): a dropped WS means
  /// we have no fresh signal, so we report not-working and let the tile
  /// fall back to the amber "reconnecting" / grey state.
  ///
  /// PR #58 review fix — ALSO gated on the room being LIVE
  /// ([isRoomLive]'s `_liveRoomIds` check): `RoomEnded` deliberately keeps
  /// the cached `RoomInfo` for offline display, and a Pi that dies
  /// mid-turn can't publish `working=false` (its WS is gone). Without the
  /// liveness gate the blue dot would outlive the room; with it the tile
  /// falls back to grey, and a re-announced room re-lights from its hello
  /// meta.
  bool isRoomWorking(String epk, String roomId) {
    if (_status is! StatusOnline) return false;
    final key = toStandardB64(epk);
    if (!(_liveRoomIds[key]?.contains(roomId) ?? false)) return false;
    final list = _roomsByPeer[key];
    if (list == null) return false;
    for (final r in list) {
      if (r.roomId == roomId) return r.working;
    }
    return false;
  }

  /// Plan/134 — `true` when the relay's last room-meta broadcast for
  /// `(epk, roomId)` carried `waiting_for_input: true` (a blocking
  /// user-facing ctx.ui prompt — any extension's, not just pi-ask). Like
  /// [isRoomWorking] it reflects EVERY subscribed room and is gated on
  /// [StatusOnline] AND the room being live (PR #58 review: a Pi that
  /// exits mid-prompt can't publish the clear — its WS is gone — so the
  /// retained cache entry must not keep the amber badge alive on a dead
  /// room). The UI derives the tri-state: waiting beats working beats idle.
  bool isRoomWaitingForInput(String epk, String roomId) {
    if (_status is! StatusOnline) return false;
    final key = toStandardB64(epk);
    if (!(_liveRoomIds[key]?.contains(roomId) ?? false)) return false;
    final list = _roomsByPeer[key];
    if (list == null) return false;
    for (final r in list) {
      if (r.roomId == roomId) return r.waitingForInput;
    }
    return false;
  }

  /// App-side correction for the connected room's working flag.
  ///
  /// The relay remains the source for non-active rooms, but the active channel
  /// also sees the actual `user_input` / `agent_done` frames. Use that local
  /// observation as a backstop so a missed or delayed `meta.working=false`
  /// broadcast cannot leave the active chat/Home tile stuck as working.
  void markRoomWorking(String epk, String roomId, bool working) {
    final key = toStandardB64(epk);
    final list = _roomsByPeer[key];
    if (list == null) return;
    final idx = list.indexWhere((r) => r.roomId == roomId);
    if (idx < 0 || list[idx].working == working) return;
    list[idx] = list[idx].copyWith(working: working);
    _scheduleRoomsEmit();
    // ignore: unawaited_futures
    _persistRoomsForPeer(key);
  }

  /// Plan-17 follow-up — hydrate `_roomsByPeer` from disk on boot so
  /// Home tiles persist across cold starts even before the relay
  /// pushes a fresh snapshot. Idempotent.
  Future<void> _restoreCachedRooms() async {
    if (_roomsRestored) return;
    _roomsRestored = true;
    final peers = await _storage.listPeers();
    for (final p in peers) {
      final cached = await _storage.loadRooms(p.remoteEpk);
      if (cached.isEmpty) continue;
      final key = toStandardB64(p.remoteEpk);
      _roomsByPeer[key] = cached
          .map(
            (c) => RoomInfo(
              roomId: c.roomId,
              name: c.localName ?? c.name,
              cwd: c.cwd,
              startedAt: c.startedAt,
              model: c.model,
              provider: c.provider,
              git: c.git,
              // Plan/149 — durable session-slot state from the cache
              // (offline tiles keep their ref + counters). Suggestions
              // are ephemeral and never restored.
              ghRef: c.ghRef,
              stats: c.stats,
            ),
          )
          .toList();
      // Note: nothing in _liveRoomIds yet — those rooms are "offline"
      // until the relay announces them again.
    }
    if (!_roomsController.isClosed) {
      _roomsController.add(_roomsSnapshot());
    }
  }

  Future<void> _persistRoomsForPeer(String peerKey) async {
    final peers = await _storage.listPeers();
    PeerRecord? match;
    for (final p in peers) {
      if (toStandardB64(p.remoteEpk) == peerKey) {
        match = p;
        break;
      }
    }
    if (match == null) return;
    final list = _roomsByPeer[peerKey] ?? const <RoomInfo>[];
    // Read the current on-disk localNames so we don't drop the user's
    // long-press rename when we re-persist in response to a wire
    // metadata refresh.
    final existing = await _storage.loadRooms(match.remoteEpk);
    final localById = {
      for (final p in existing)
        if (p.localName != null && p.localName!.isNotEmpty)
          p.roomId: p.localName!,
    };
    final persisted = list
        .map(
          (r) => PersistedRoom(
            roomId: r.roomId,
            name: r.name,
            cwd: r.cwd,
            startedAt: r.startedAt,
            localName: localById[r.roomId],
            model: r.model,
            provider: r.provider,
            git: r.git,
            ghRef: r.ghRef,
            stats: r.stats,
          ),
        )
        .toList();
    await _storage.saveRooms(match.remoteEpk, persisted);
  }

  /// Plan-17 follow-up — long-press menu support. Override the
  /// display name of a single room locally (Pi never sees this).
  /// Reflects immediately in the rooms snapshot.
  Future<void> setRoomLocalName(String epk, String roomId, String? name) async {
    final key = toStandardB64(epk);
    final list = _roomsByPeer[key];
    if (list == null) return;
    final idx = list.indexWhere((r) => r.roomId == roomId);
    if (idx < 0) return;
    final old = list[idx];
    // Use copyWith so EVERY field (model, cwd, startedAt, …) is
    // preserved. The previous explicit constructor call dropped
    // `model`, which made the tile subtitle fall back to
    // "Last Paired: …" right after a rename — bug.
    list[idx] = old.copyWith(
      name: (name != null && name.isNotEmpty) ? name : old.name,
    );
    // Persist with localName so it survives cold start.
    final cached = await _storage.loadRooms(epk);
    final updated = cached
        .map((c) => c.roomId == roomId ? c.copyWith(localName: name) : c)
        .toList();
    await _storage.saveRooms(epk, updated);
    if (!_roomsController.isClosed) {
      _roomsController.add(_roomsSnapshot());
    }
  }

  /// Plan-17 follow-up — delete a cached room locally. Only safe when
  /// the room is offline (not live); UI gates this.
  Future<void> deleteCachedRoom(String epk, String roomId) async {
    final key = toStandardB64(epk);
    final list = _roomsByPeer[key];
    if (list != null) {
      list.removeWhere((r) => r.roomId == roomId);
      if (list.isEmpty) _roomsByPeer.remove(key);
    }
    final live = _liveRoomIds[key];
    if (live != null) {
      live.remove(roomId);
      if (live.isEmpty) _liveRoomIds.remove(key);
    }
    final cached = await _storage.loadRooms(epk);
    final pruned = cached.where((c) => c.roomId != roomId).toList();
    await _storage.saveRooms(epk, pruned);
    if (!_roomsController.isClosed) {
      _roomsController.add(_roomsSnapshot());
    }
  }

  /// Plan 17 fix — legacy migration hook for peers paired before
  /// `PeerRecord.roomId` existed. When the relay tells us about rooms
  /// for the active peer, and that peer has no persisted roomId yet,
  /// we adopt the announced room as canonical:
  ///   1. Update `_activeRoomId` so outbound envelopes are routed.
  ///   2. Push the change down to the WS transport.
  ///   3. Persist the choice on the PeerRecord via storage so
  ///      subsequent app launches address (peer, room) from the start
  ///      and don't re-trigger discovery.
  void _maybeAdoptLegacyRoom(String peerKey, String discoveredRoom) {
    final active = _activePeer;
    if (active == null) return;
    if (toStandardB64(active.remoteEpk) != peerKey) return;
    if (active.roomId != null) {
      return; // explicit room selection — discovery must not override it
    }
    _activeRoomId = discoveredRoom;
    final cur = _status;
    if (cur is StatusOnline) {
      _propagateActiveRoom(discoveredRoom, cur.channel);
    }
    // Persist asynchronously — failure here is non-fatal (next discovery
    // round will re-adopt).
    final updated = active.copyWith(roomId: discoveredRoom);
    _activePeer = updated;
    // ignore: unawaited_futures
    _storage
        .savePeer(updated)
        .then((_) {})
        .catchError((Object e, StackTrace _) {});
  }

  /// On (re)connect, re-send the last subscribe_presence so the relay
  /// pushes updates again for our current peer list. Plan 17: also
  /// subscribe to rooms for the same peer set — the relay pushes
  /// `room_announced` / `room_ended` / `rooms` (snapshot) the same way
  /// presence does. Single subscription covers all per-cwd sessions on
  /// every paired Mac.
  void _replaySubscriptions() {
    if (_subscribedEpks.isEmpty) return;
    final link = _controlLink;
    if (link == null) return;
    link.sendControl(subscribePresenceFrame(_subscribedEpks));
    link.sendControl(presenceCheckFrame(_subscribedEpks));
    link.sendControl(subscribeRoomsFrame(_subscribedEpks));
    link.sendControl(roomsCheckFrame(_subscribedEpks));
  }

  void _watchChannel(PeerRecord peer, IChannel ch) {
    _channelSub?.cancel();
    _channelSub = ch.serverMessages.listen(
      (msg) {
        // Real inbound — the Pi is alive and reachable. Safe to reset
        // both the ping miss counter and the retry backoff.
        final wasMissed = _missedPings;
        if (wasMissed > 0) {}
        if (_retryAttempt != 0) {}
        _missedPings = 0;
        _retryAttempt = 0;
        _lastInboundAt = _now();
        // Plan/170 — fanout hints are peer-attributed HERE (the only place
        // that knows which PC's channel delivered the frame) and forwarded
        // as events; the badge/notification semantics live downstream.
        // The wire contract (PROTOCOL.md) binds pending_ask to the device
        // room ONLY — the relay is content-agnostic, so an out-of-room
        // frame is out-of-contract noise from a buggy/misbehaving PC:
        // drop it instead of badging arbitrary rooms (review #117).
        if (msg is PendingAsk &&
            _activeRoomId == kDeviceRoom &&
            !_pendingAskController.isClosed) {
          _pendingAskController.add(
            PendingAskEvent(
              epk: toStandardB64(peer.remoteEpk),
              roomId: msg.roomId,
              flowId: msg.flowId,
              open: msg.open,
              title: msg.title,
              questionCount: msg.questionCount,
            ),
          );
        }
        // False-offline fix (2026-08-22): inbound traffic proves the Pi
        // leg — if a ping-miss streak had marked the active room offline
        // (`_markActiveRoomOffline`), re-mark it live NOW instead of
        // waiting for a `room_announced` the relay suppresses when a
        // zombie conn raced the PC's reconnect. `serverMessages` is
        // demuxed to the ACTIVE room upstream, and the relay refuses to
        // route envelopes for unregistered rooms, so "a frame arrived for
        // this room" implies the room is registered → live. Cheap: the
        // restore early-returns when the room is already live.
        _restoreRoomIfOffline(_activePeer?.remoteEpk, _activeRoomId);
      },
      onError: (_) => _onChannelLost(peer, ch),
      onDone: () => _onChannelLost(peer, ch),
    );
  }

  void _onChannelLost(PeerRecord peer, IChannel ch) {
    if (_status is! StatusOnline) return;
    final cur = (_status as StatusOnline).channel;
    if (!identical(cur, ch)) {
      // Stale: this onDone came from a channel we already replaced. The
      // relay typically kicks the previous WS when our retry authenticates
      // again — that close would otherwise trigger an immediate
      // self-sustaining retry loop.
      return;
    }
    _cancelPing();
    _scheduleRetry(peer);
  }

  void _scheduleRetry(PeerRecord peer) {
    if (_status is StatusSleeping) return;
    final delay = _backoffFor(_retryAttempt);
    _emit(StatusRetrying(nextRetry: delay, attempt: _retryAttempt));
    // Cancel any previous timer before scheduling — prevents the
    // "two timers firing back-to-back" footgun.
    _retryTimer?.cancel();
    _retryTimer = Timer(delay, () {
      _retryTimer = null;
      if (_status is StatusSleeping) return;
      _retryAttempt++;
      _connect(peer);
    });
  }

  void _startPing(PeerRecord peer, IChannel ch) {
    _pingTimer = Timer.periodic(pingIntervalFor(_powerMode), (_) async {
      if (_status is! StatusOnline) return;
      // Plan-18 follow-up — DECOUPLED Pi-liveness from WS-liveness.
      //
      // Before: 3 missed Pongs from the Pi triggered `_onChannelLost`,
      // which tore down the WS to the relay. The relay only frees
      // the slot when its own `sink.send` returns an error (which
      // can take MINUTES on certain network failures — half-open
      // TCP), so every reconnect attempt during that window hit
      // `room_already_open` and the app sat permanently offline.
      // [ORCH:19-heartbeat-investigate] reported this.
      //
      // After: the WS↔relay keep-alive is handled by the relay's
      // inbound heartbeat (~60 s Ping — plan 125 Layer 3, was ~25 s,
      // auto-Pong'd by `ws`) plus a slow client-side WS ping backstop
      // (240 s — plan 125 Layer 1). Protocol
      // Ping/Pong here is a Pi-LIVENESS probe — when it
      // fails, we mark the active room as offline locally so Home /
      // chat reflect it; the WS stays online for presence updates
      // and other rooms. A real WS failure surfaces via the catch
      // below (ping SEND fails) or via the channel listener's
      // onError / onDone, both of which still trigger
      // `_onChannelLost`.
      _missedPings++;
      if (_missedPings == 3) {
        _markActiveRoomOffline();
        // No `return` — keep firing pings. When Pi comes back, the
        // inbound Pong (or any other frame) resets _missedPings via
        // _watchChannel, and `room_announced` repopulates
        // _liveRoomIds → tile + AppBar flip back to green
        // automatically.
      }
      try {
        final id = _newId();
        await ch.send(Ping(id: id));
      } catch (e) {
        _cancelPing();
        _onChannelLost(peer, ch);
      }
    });
  }

  /// Plan-18 follow-up — when the Pi stops responding to protocol
  /// Pings, mark its current cwd-room as offline locally so the UI
  /// reflects the degraded state. The WS↔relay stays up.
  void _markActiveRoomOffline() {
    final activeEpk = _activePeer?.remoteEpk;
    if (activeEpk == null) return;
    final key = toStandardB64(activeEpk);
    final live = _liveRoomIds[key];
    if (live == null || !live.contains(_activeRoomId)) return;
    live.remove(_activeRoomId);
    if (live.isEmpty) _liveRoomIds.remove(key);
    if (!_roomsController.isClosed) {
      _roomsController.add(_roomsSnapshot());
    }
  }

  void _cancelRetry() {
    _retryTimer?.cancel();
    _retryTimer = null;
  }

  /// False-offline fix (2026-08-22) — periodic authoritative recheck while
  /// Online. One `presence_check` + one `rooms` request per interval; the
  /// replies are AUTHORITATIVE (relay registry reads), so any locally
  /// mis-marked room/presence heals within one interval. Self-guards on
  /// status/subscription, so a stray tick after teardown is harmless.
  void _startRecheck() {
    _recheckTimer?.cancel();
    _recheckTimer = Timer.periodic(_recheckInterval, (_) {
      if (_status is! StatusOnline) return;
      final link = _controlLink;
      if (link == null) return;
      if (_subscribedEpks.isEmpty) return;
      link.sendControl(presenceCheckFrame(_subscribedEpks));
      link.sendControl(roomsCheckFrame(_subscribedEpks));
    });
  }

  /// False-offline fix (2026-08-22) — counterpart of
  /// [_markActiveRoomOffline] and the general "false grey dot" heal:
  /// if (epk, roomId) is a KNOWN room currently absent from the live set,
  /// re-add it and re-emit the rooms snapshot. Callers are paths that prove
  /// the room is alive on the relay RIGHT NOW (inbound envelope for the
  /// active room; `room_meta_updated` broadcast — the relay drops meta for
  /// unregistered rooms). No-op when already live or the room is unknown.
  void _restoreRoomIfOffline(String? epk, String roomId) {
    if (epk == null || _status is! StatusOnline) return;
    final key = toStandardB64(epk);
    final live = _liveRoomIds[key];
    if (live != null && live.contains(roomId)) return; // already live
    // Unknown room → wait for a real room_announced/snapshot instead of
    // inventing a live entry for something we can't even render.
    final known = _roomsByPeer[key]?.any((r) => r.roomId == roomId) ?? false;
    if (!known) return;
    (_liveRoomIds[key] ??= <String>{}).add(roomId);
    if (!_roomsController.isClosed) {
      _roomsController.add(_roomsSnapshot());
    }
  }

  void _cancelPing() {
    _pingTimer?.cancel();
    _pingTimer = null;
    _missedPings = 0;
    // Recheck timer shares the ping lifecycle (both start on connect,
    // stop on loss/teardown) — cancel it here so teardown paths
    // (disconnect/switchTo/dispose) don't need separate plumbing.
    _recheckTimer?.cancel();
    _recheckTimer = null;
  }

  void _emit(ConnectionStatus s) {
    // Plan-18 follow-up — when the connection-status flips ON or OFF
    // StatusOnline, every room's "live" answer changes too (see
    // `isRoomLive` gate). Re-emit the rooms snapshot so subscribers
    // (Home, Chat AppBar) re-evaluate dot color immediately, without
    // waiting for the relay's next push.
    final wasOnline = _status is StatusOnline;
    final nowOnline = s is StatusOnline;
    _status = s;
    if (!_statusController.isClosed) _statusController.add(s);
    if (wasOnline != nowOnline && !_roomsController.isClosed) {
      _roomsController.add(_roomsSnapshot());
    }
  }

  static int _idCounter = 0;
  static String _newId() => 'ping_${++_idCounter}';
}
