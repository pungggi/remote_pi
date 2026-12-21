import 'dart:async';

import 'package:app/data/actions/actions_repository.dart';
import 'package:app/data/local/boxes.dart';
import 'package:app/data/notifications/pending_ask_notifications.dart';
import 'package:app/data/notifications/session_completion_notifications.dart';
import 'package:app/data/preferences/preferences.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/data/transport/epk_encoding.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart';
import 'package:flutter/foundation.dart';
import 'package:hive_flutter/hive_flutter.dart' show BoxEvent, BoxX;
import 'package:app/ui/core/viewmodel/viewmodel.dart';
import 'package:app/ui/home/states/home_state.dart';
import 'package:app/ui/home/viewmodels/session_cleanup_report.dart';

/// HomeViewModel — passive list of paired peers + live presence dots
/// + rooms discovered on each peer (plan 17). A single tile per
/// (peer, room).
///
/// The WS connection is owned by [ConnectionManager] from app boot (plano
/// 12). Home only:
///   - reads the peer list from storage
///   - watches `presenceStream` + `roomsStream` to render dots / rooms
///     in real time
///   - writes [Preferences.selectedRoom] when the user taps a tile so
///     `/chat` knows which (peer, room) to address
///
/// Plan/108-offline — how long we wait for a peer to come online after a
/// [ConnectionManager.switchTo] before giving up on an [openTerminal] call.
const kTerminalOpenConnectTimeout = Duration(seconds: 15);

/// Issue #154 — how long a Home action waits for the app's OWN link when it
/// is not online at the moment of its liveness check. The 15 s above are for
/// a peer switch; this is the reconnect that lands between a check and the
/// dispatch. On 2026-11-30 and 12-01 that window answered "offline" on a
/// phone whose link was back seconds later.
const kReconnectGrace = Duration(seconds: 5);

/// Issue #144 — how long a repair waits for the restarted device daemon to
/// announce its room again. Plan/168 measured about 1 s for a crash-exit
/// restart and 41 s when the supervisor's ping loop has to bounce a wedged
/// daemon, which its own loop does without the app; this covers the first
/// and tells the user when the daemon did not come back.
const kDaemonReturnWait = Duration(seconds: 10);

/// Issue #144 — after a restart is acked, the daemon exits "soon". The room
/// is given this long to go dark before the wait for it to light up begins:
/// a still-cached entry would otherwise end that wait at once, and the retry
/// would race the exit.
const kDaemonGoneWait = Duration(seconds: 2);

class HomeViewModel extends ViewModel<HomeState> {
  final PairingStorage _storage;
  final Preferences _prefs;
  final ConnectionManager _conn;
  final IActionsRepository _actions;

  /// Plan/149 — local box facade for unread counts (msgs rows past the
  /// read marker). Optional so existing tests construct the VM unchanged;
  /// defaults to the shared global-boxes facade.
  final LocalBoxes _boxes;

  /// Plan/132 — per-session completion-notification toggles. The vm
  /// re-emits its HomeList when a toggle flips so the tile bell badges
  /// rebuild without a separate provider.
  final ICompletionNotifications _completion;

  /// Plan/170 — pending-ask badge source (device-room fanout hints).
  /// Optional so existing tests construct the VM unchanged; when null no
  /// tile ever shows the asking state.
  final PendingAskNotifications? _pendingAsk;
  StreamSubscription<void>? _pendingAskSub;
  StreamSubscription<Map<String, PresenceState>>? _presenceSub;
  StreamSubscription<Map<String, List<RoomInfo>>>? _roomsSub;
  StreamSubscription<ConnectionStatus>? _statusSub;
  bool _relayConnected = false;
  HomeGroupBy _homeGroupBy = HomeGroupBy.provider;
  Set<HomeStatusBucket> _homeStatusFilter = HomeStatusBucket.values.toSet();
  HomeSortBy _homeSortBy = HomeSortBy.name;
  HomeSortDirection _homeSortDirection = HomeSortDirection.newestFirst;

  // Plan/188 — per-session last-use cache (keyed 'stdB64(epk)|roomId').
  // Populated on box open and updated incrementally from box watch events so
  // sorting or widget build() never scans a Hive box.
  final Map<String, int?> _lastMsgByKey = {};
  final Map<String, int?> _lastOpenedByKey = {};
  final Map<String, int?> _lastUseByKey = {};
  final Map<String, StreamSubscription<BoxEvent>> _msgsWatchSubs = {};
  final Map<String, String> _sessionKeyToCacheKey = {};
  final Map<String, String> _cacheKeyToSessionKey = {};
  final Set<String> _openingMsgsKeys = {};
  StreamSubscription<BoxEvent>? _lastOpenedSub;
  int _lastUseVersion = 0;

  /// Security fix 2026-08 (H2) — Online over a non-confidential transport
  /// (`ws://` to a non-loopback host). Drives the persistent banner.
  bool _insecureBannerWanted = false;

  /// `true` when the app is Online over an insecure transport — exposed for
  /// tests and the banner widget.
  bool get isTransportInsecure => _insecureBannerWanted;
  bool _disposed = false;

  /// Plan/107b — git snapshots keyed `"${standardB64(epk)}|$roomId"`.
  /// Only the active session is populated (the action channel is
  /// active-peer-scoped); other tiles keep their model subtitle.
  Map<String, GitStatus?> _gitByKey = {};
  bool _gitBusy = false;
  // Plan 116 — sustained-offline → reliability banner (60s threshold).
  Timer? _sustainedOfflineTimer;
  bool _reliabilityDismissed = false;
  // Intent that survives a HomeLoading → HomeList transition: set when the
  // 60s timer fires, applied to every emitted HomeList via _emitHome.
  bool _reliabilityBannerWanted = false;

  /// Issue #154 / #144 — see [kReconnectGrace], [kDaemonReturnWait].
  final Duration _reconnectGrace;
  final Duration _daemonReturnWait;

  /// Issue #144 — short, human sentences about a repair in flight ("The
  /// device daemon on X is not answering. Restarting it…"). A Home action
  /// takes up to 15 s + 10 s while it heals the daemon; without a word the
  /// screen would look frozen. The page listens for the duration of one call.
  final _notices = StreamController<String>.broadcast();
  Stream<String> get notices => _notices.stream;

  /// One repair at a time PER PEER (`epk`): concurrent actions for the same
  /// device share its restart; actions for different devices repair
  /// independently and keep their own labels.
  final Map<String, Future<void>> _repairInFlightByPeer = {};

  /// Pending waits (`_waitForDaemonState` and `_waitForOnline`) tracked so
  /// [dispose] cancels their timers and subscriptions immediately.
  final Set<_PendingWait> _pendingWaits = {};

  HomeViewModel(
    this._storage,
    this._prefs,
    this._conn,
    this._actions,
    this._completion, {
    LocalBoxes? boxes,
    PendingAskNotifications? pendingAsk,
    Duration reconnectGrace = kReconnectGrace,
    Duration daemonReturnWait = kDaemonReturnWait,
  }) : _boxes = boxes ?? LocalBoxes(),
       _pendingAsk = pendingAsk,
       _reconnectGrace = reconnectGrace,
       _daemonReturnWait = daemonReturnWait,
       super(const HomeLoading()) {
    _homeGroupBy = _prefs.homeGroupBy;
    _homeStatusFilter = _prefs.homeStatusFilter.toSet();
    _homeSortBy = _prefs.homeSortBy;
    _homeSortDirection = _prefs.homeSortDirection;
    _relayConnected = _conn.status is StatusOnline;
    _load();
    _presenceSub = _conn.presenceStream.listen(_onPresence);
    _roomsSub = _conn.roomsStream.listen(_onRooms);
    _statusSub = _conn.statusStream.listen(_onStatus);
    // Settings (rename / revoke) and pairing flow both write through
    // PairingStorage; listening here keeps Home in sync without manual
    // notifications between screens.
    _storage.addListener(_onStorageChanged);
    // Plan/132 — a toggled session repaints its tile's bell badge.
    _completion.addListener(_reemitHomeList);
    // Plan/170 — a pending-ask open/clear repaints the tile's asking color.
    _pendingAskSub = _pendingAsk?.changes.listen((_) => _reemitHomeList());
    // Plan 116 — boot may already be offline; arm the banner timer.
    _reconcileReliability(_relayConnected);
  }

  void _onStorageChanged() {
    if (_disposed) return;
    _load();
  }

  /// `true` when the app's WS to the relay is alive (StatusOnline).
  /// When `false`, every room dot should render in the "reconnecting"
  /// colour (amber) regardless of `isRoomLive`, because the app has
  /// no fresh signal on any room.
  bool get isRelayConnected => _relayConnected;

  /// Deliberate Balanced idle sleep, not a relay failure.
  bool get isSleeping => _conn.status is StatusSleeping;

  /// Plan 114 (B) — force a reconnect now (resets the backoff and redials
  /// immediately). Surfaced as the tap target on the Home "Offline" status.
  Future<void> reconnect() => _conn.forceReconnect();

  /// Plan 116 — arm/disarm the sustained-offline banner. When the relay is
  /// non-Online for > 60 s, set [_reliabilityBannerWanted]; recovering to
  /// Online clears it. The intent survives a HomeLoading → HomeList
  /// transition because every HomeList is emitted via [_emitHome], which
  /// derives `showReliabilityBanner` from the wanted flag (review #5).
  void _reconcileReliability(bool online) {
    if (_disposed) return;
    if (_conn.status is StatusSleeping) {
      _sustainedOfflineTimer?.cancel();
      _sustainedOfflineTimer = null;
      _reliabilityBannerWanted = false;
      _reemitHomeList();
      return;
    }
    if (online) {
      _sustainedOfflineTimer?.cancel();
      _sustainedOfflineTimer = null;
      _reliabilityDismissed = false;
      _reliabilityBannerWanted = false;
      _reemitHomeList();
    } else {
      _sustainedOfflineTimer ??= Timer(const Duration(seconds: 60), () {
        if (!_disposed && !_relayConnected && !_reliabilityDismissed) {
          _reliabilityBannerWanted = true;
          _reemitHomeList();
        }
      });
    }
  }

  /// Emits a HomeList with the reliability-banner flag derived from
  /// [_reliabilityBannerWanted]. Single chokepoint so the banner is correct
  /// no matter which path produced the HomeList (review #5). Also derives
  /// the insecure-transport banner (security fix 2026-08) here.
  void _emitHome(HomeList s) {
    if (s.groupBy != _homeGroupBy) {
      s = s.copyWith(groupBy: _homeGroupBy);
    }
    if (!setEquals(s.statusFilter, _homeStatusFilter)) {
      s = s.copyWith(statusFilter: Set.unmodifiable(_homeStatusFilter));
    }
    if (s.sortBy != _homeSortBy) {
      s = s.copyWith(sortBy: _homeSortBy);
    }
    if (s.sortDirection != _homeSortDirection) {
      s = s.copyWith(sortDirection: _homeSortDirection);
    }
    if (s.lastUseVersion != _lastUseVersion) {
      s = s.copyWith(lastUseVersion: _lastUseVersion);
    }
    final want = _reliabilityBannerWanted && !_reliabilityDismissed;
    if (s.showReliabilityBanner != want) {
      s = s.copyWith(showReliabilityBanner: want);
    }
    final insecureWant = _insecureBannerWanted;
    if (s.showInsecureTransportBanner != insecureWant) {
      s = s.copyWith(showInsecureTransportBanner: insecureWant);
    }
    emit(s);
  }

  void _reemitHomeList() {
    final s = state;
    if (s is HomeList) _emitHome(s);
  }

  HomeGroupBy get groupBy => _homeGroupBy;

  /// Change and persist the Home session-list grouping. The state updates
  /// immediately; secure-storage persistence completes in the same call.
  Future<void> setGroupBy(HomeGroupBy value) async {
    if (_homeGroupBy == value) return;
    _homeGroupBy = value;
    _reemitHomeList();
    await _prefs.setHomeGroupBy(value);
  }

  // ---- Plan/188 — status filter & last-use sort ---------------------------

  Set<HomeStatusBucket> get statusFilter =>
      Set.unmodifiable(_homeStatusFilter);

  HomeSortBy get sortBy => _homeSortBy;

  HomeSortDirection get sortDirection => _homeSortDirection;

  /// Classify [item] into its mutually exclusive status bucket using the same
  /// inputs as `SessionTile._statusColor`, falling back to the last-known live
  /// set during a relay outage so a dropped socket keeps each session's bucket.
  HomeStatusBucket bucketOf(HomeItem item) {
    final epk = item.peer.remoteEpk;
    final roomId = item.room.roomId;
    final lastKnownLive = _conn.isRoomLiveAsOfLastSnapshot(epk, roomId);
    final working = _relayConnected
        ? isRoomWorking(epk, roomId)
        : (lastKnownLive && item.room.working);
    final waitingForInput = _relayConnected
        ? isRoomWaitingForInput(epk, roomId)
        : (lastKnownLive && item.room.waitingForInput);
    return homeStatusBucketFor(
      isLive: isRoomOnline(item),
      lastKnownLive: lastKnownLive,
      keeper: item.room.keeper,
      working: working,
      waitingForInput: waitingForInput,
      asking: isRoomAsking(epk, roomId),
      relayConnected: _relayConnected,
    );
  }

  /// Counts per bucket across ALL unfiltered items, so hidden buckets still
  /// display accurate counts on their chips.
  Map<HomeStatusBucket, int> get statusCounts {
    final counts = <HomeStatusBucket, int>{
      for (final b in HomeStatusBucket.values) b: 0,
    };
    for (final item in allItems) {
      final bucket = bucketOf(item);
      counts[bucket] = (counts[bucket] ?? 0) + 1;
    }
    return counts;
  }

  /// Toggle one status filter chip independently and persist the choice.
  Future<void> toggleStatus(HomeStatusBucket bucket) async {
    final next = _homeStatusFilter.toSet();
    if (!next.remove(bucket)) next.add(bucket);
    _homeStatusFilter = next;
    _reemitHomeList();
    await _prefs.setHomeStatusFilter(next);
  }

  /// Re-enable every status filter chip and persist the choice.
  Future<void> showAllStatuses() async {
    final all = HomeStatusBucket.values.toSet();
    if (setEquals(_homeStatusFilter, all)) return;
    _homeStatusFilter = all;
    _reemitHomeList();
    await _prefs.setHomeStatusFilter(all);
  }

  /// Change and persist the Home sort mode (`name` or `lastUse`).
  Future<void> setSortBy(HomeSortBy value) async {
    if (_homeSortBy == value) return;
    _homeSortBy = value;
    _reemitHomeList();
    await _prefs.setHomeSortBy(value);
  }

  /// Change and persist the sort direction used in `lastUse` mode.
  Future<void> setSortDirection(HomeSortDirection value) async {
    if (_homeSortDirection == value) return;
    _homeSortDirection = value;
    _reemitHomeList();
    await _prefs.setHomeSortDirection(value);
  }

  /// Cached last-use timestamp (later of last known message and last opened),
  /// or `null` when unknown. Pure O(1) map lookup — never scans a Hive box.
  DateTime? lastUseAt(HomeItem item) {
    final ms =
        _lastUseByKey[_itemCacheKey(item.peer.remoteEpk, item.room.roomId)];
    return ms == null ? null : DateTime.fromMillisecondsSinceEpoch(ms);
  }

  static String _itemCacheKey(String epk, String roomId) =>
      '${toStandardB64(epk)}|$roomId';

  void _ensureLastOpenedSubscription() {
    if (_lastOpenedSub != null || !_boxes.isLastOpenedBoxOpen) return;
    _lastOpenedSub = _boxes.lastOpenedBox().watch().listen(_onLastOpenedEvent);
  }

  void _onLastOpenedEvent(BoxEvent event) {
    if (_disposed) return;
    final keyObj = event.key;
    if (keyObj is! String) return;
    final cacheKey = _sessionKeyToCacheKey[keyObj];
    if (cacheKey == null) return;
    final nextOpened = event.deleted
        ? null
        : (event.value is num ? (event.value as num).toInt() : null);
    _lastOpenedByKey[cacheKey] = nextOpened;
    if (_recomputeLastUse(cacheKey)) {
      _reemitHomeList();
    }
  }

  bool _recomputeLastUse(String cacheKey) {
    final next = combineLastUseMs(
      lastMessageMs: _lastMsgByKey[cacheKey],
      lastOpenedMs: _lastOpenedByKey[cacheKey],
    );
    if (_lastUseByKey.containsKey(cacheKey) && _lastUseByKey[cacheKey] == next) {
      return false;
    }
    _lastUseByKey[cacheKey] = next;
    _lastUseVersion++;
    return true;
  }

  void _ensureLastUseWatch(String epk, String roomId) {
    if (_disposed || !LocalBoxes.isInitialized || roomId == kDeviceRoom) return;
    _ensureLastOpenedSubscription();
    final cacheKey = _itemCacheKey(epk, roomId);
    final sessKey = LocalBoxes.sessionKey(epk, roomId);
    _sessionKeyToCacheKey[sessKey] = cacheKey;
    _cacheKeyToSessionKey[cacheKey] = sessKey;
    final openedMs = _boxes.lastOpenedAt(epk, roomId);
    _lastOpenedByKey[cacheKey] = openedMs;
    if (_msgsWatchSubs.containsKey(cacheKey)) {
      _recomputeLastUse(cacheKey);
      return;
    }
    if (_boxes.isMsgsBoxOpen(epk, roomId)) {
      _lastMsgByKey[cacheKey] = _boxes.lastMessageTs(epk, roomId);
      _recomputeLastUse(cacheKey);
      _msgsWatchSubs[cacheKey] = _boxes
          .openMsgsBox(epk, roomId)
          .watch()
          .listen((event) => _onMsgsBoxEvent(epk, roomId, cacheKey, event));
    } else {
      _recomputeLastUse(cacheKey);
    }
  }

  void _onMsgsBoxEvent(
    String epk,
    String roomId,
    String cacheKey,
    BoxEvent event,
  ) {
    if (_disposed) return;
    if (event.deleted) {
      _lastMsgByKey[cacheKey] = _boxes.lastMessageTs(epk, roomId);
    } else if (event.value is Map) {
      final raw = event.value as Map;
      final ts = (raw['ts'] as num?)?.toInt() ?? 0;
      final current = _lastMsgByKey[cacheKey];
      if (current == null || ts >= current) {
        _lastMsgByKey[cacheKey] = ts;
      } else {
        return; // older row (e.g. backward history page) — cannot change max
      }
    } else {
      // Not a message row (not expected): rescan, so the cache cannot keep
      // a timestamp whose row was replaced by something else.
      _lastMsgByKey[cacheKey] = _boxes.lastMessageTs(epk, roomId);
    }
    if (_recomputeLastUse(cacheKey)) {
      _reemitHomeList();
    }
  }

  void _syncLastUseWatches(
    List<PeerRecord> peers,
    Map<String, List<RoomInfo>> roomsByPeer,
  ) {
    if (_disposed || !LocalBoxes.isInitialized) return;
    final activeKeys = <String>{};
    for (final p in peers) {
      final rooms = roomsByPeer[toStandardB64(p.remoteEpk)] ?? const <RoomInfo>[];
      for (final r in rooms) {
        if (r.roomId == kDeviceRoom) continue;
        final cacheKey = _itemCacheKey(p.remoteEpk, r.roomId);
        activeKeys.add(cacheKey);
        _ensureLastUseWatch(p.remoteEpk, r.roomId);
        if (!_boxes.isMsgsBoxOpen(p.remoteEpk, r.roomId)) {
          unawaited(_openMsgsBoxForLastUse(p.remoteEpk, r.roomId, cacheKey));
        }
      }
    }
    _pruneLastUseWatches(activeKeys);
  }

  Future<void> _openMsgsBoxForLastUse(
    String epk,
    String roomId,
    String cacheKey,
  ) async {
    if (_disposed || !LocalBoxes.isInitialized) return;
    if (!_openingMsgsKeys.add(cacheKey)) return;
    try {
      await _boxes.msgsBox(epk, roomId);
      if (_disposed) return;
      final prevVersion = _lastUseVersion;
      _ensureLastUseWatch(epk, roomId);
      if (_lastUseVersion != prevVersion) _reemitHomeList();
    } catch (e) {
      // Best-effort: last use falls back to the open stamp or unknown.
      // Logged, so a box that never opens is visible in the console.
      debugPrint('last-use: opening msgs box failed for $cacheKey: $e');
    } finally {
      _openingMsgsKeys.remove(cacheKey);
    }
  }

  void _pruneLastUseWatches(Set<String> activeKeys) {
    final removed = _cacheKeyToSessionKey.keys
        .where((k) => !activeKeys.contains(k))
        .toList();
    for (final key in removed) {
      _dropLastUseWatch(key);
    }
  }

  void _dropLastUseWatch(String cacheKey) {
    _msgsWatchSubs.remove(cacheKey)?.cancel();
    final sessKey = _cacheKeyToSessionKey.remove(cacheKey);
    if (sessKey != null) _sessionKeyToCacheKey.remove(sessKey);
    _lastMsgByKey.remove(cacheKey);
    _lastOpenedByKey.remove(cacheKey);
    _lastUseByKey.remove(cacheKey);
  }

  /// Plan 116 — user dismissed the banner; don't nag again until the
  /// connection recovers and drops once more.
  void dismissReliabilityBanner() {
    _reliabilityDismissed = true;
    _reemitHomeList();
  }

  /// `true` when `(epk, roomId)`'s agent is currently mid-turn. Drives
  /// the blue "working" dot on the Home tile.
  ///
  /// Plan/32 — single source of truth: the relay broadcasts `meta.working`
  /// (turn_start/turn_end from the Pi-extension) to ALL subscribed rooms,
  /// exactly like presence, so this reflects EVERY session — connected or
  /// not. We deliberately do NOT OR the DB session index here: that row is
  /// only kept fresh for the currently-connected room (the SyncService
  /// writer follows the active connection), so a session that finishes
  /// while the app is on a DIFFERENT chat would never get its index idled
  /// and the dot would stay blue forever. The relay flag has no such blind
  /// spot.
  bool isRoomWorking(String epk, String roomId) =>
      _conn.isRoomWorking(epk, roomId);

  /// Plan/134 — `true` when `(epk, roomId)`'s agent is blocked on a
  /// user-facing ctx.ui prompt (any extension's — pi-ask or foreign).
  /// Drives the amber "needs input" state on the Home tile; takes display
  /// priority over `working` (tri-state derivation lives in the tile).
  bool isRoomWaitingForInput(String epk, String roomId) =>
      _conn.isRoomWaitingForInput(epk, roomId);

  /// Plan/170 — the pending-ask badge source (device-room fanout hints),
  /// independent of the relay's `waiting_for_input` meta: it covers ask
  /// flows in rooms the app is NOT attached to (which is the whole point).
  bool isRoomAsking(String epk, String roomId) =>
      _pendingAsk?.isAsking(epk, roomId) ?? false;

  // ---- Plan/132 — completion notifications ---------------------------------

  /// Whether this session's completion notification is toggled on.
  bool notifyOnDone(String epk, String roomId) =>
      _completion.isEnabled(epk, roomId);

  /// Toggle this session's completion notification. Returns whether the
  /// notification permission ended up granted (an enable with a DENIED
  /// permission still persists the intent — caller surfaces the miss).
  Future<bool> setNotifyOnDone(String epk, String roomId, bool value) =>
      _completion.setEnabled(epk, roomId, value);

  /// Plan/149 — unread message count for a session tile (msgs box rows
  /// past the read marker). Never cached: the box rows are the SSOT.
  int unreadCount(String epk, String roomId) => _boxes.unreadCount(epk, roomId);

  /// Grouped Home (by-model) — the session's last user prompt as a
  /// single-line preview: whitespace collapsed, capped at 200 characters
  /// (grapheme-safe, ellipsis when capped). `null` when nothing is known
  /// yet; the tile falls back to its git/paired subtitle. Reads the same
  /// msgs box rows the unread count uses, so the tile's existing unread
  /// listenable refreshes this line too.
  String? lastUserPrompt(String epk, String roomId) =>
      previewPrompt(_boxes.lastUserPrompt(epk, roomId));

  /// Plan/160 — when the session's last agent response landed (subtitle
  /// cycling line). Reads the same msgs box rows as [lastUserPrompt], so
  /// the tile's existing unread listenable refreshes this line too.
  DateTime? lastResponseAt(String epk, String roomId) {
    final ts = _boxes.lastAssistantTs(epk, roomId);
    return ts == null ? null : DateTime.fromMillisecondsSinceEpoch(ts);
  }

  // -- Plan/160: swipe-cycled subtitle position -------------------------

  /// Plan/160 — raw swipe offset per session ('epk|roomId', the row's
  /// ValueKey string). Kept here, NOT in widget state: SliverList matches
  /// children positionally, so a reorder or a lazy scroll-out would discard
  /// a StatefulWidget's phase (review f1, PR #103). The tile normalizes the
  /// raw offset modulo its current line count, so the map stores unbounded
  /// ints and never needs pruning logic.
  final Map<String, int> _subtitlePhases = {};

  /// Plan/160 — current raw phase for a session (0 when never swiped).
  int subtitlePhaseFor(String sessionKey) => _subtitlePhases[sessionKey] ?? 0;

  /// Plan/160 — advance the phase by one swipe ([delta] contributes only
  /// its sign). Notifies so the row re-renders with the new line.
  void cycleSubtitle(String sessionKey, int delta) {
    if (delta == 0) return;
    _subtitlePhases[sessionKey] =
        (_subtitlePhases[sessionKey] ?? 0) + delta.sign;
    notifyListeners();
  }

  /// Collapses [raw] onto one line and caps it at 200 characters
  /// (code-point-safe — never splits a surrogate pair; ellipsis when
  /// capped). `null`/blank → `null`.
  static String? previewPrompt(String? raw) {
    if (raw == null) return null;
    final flattened = raw.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (flattened.isEmpty) return null;
    const maxChars = 200;
    if (flattened.runes.length <= maxChars) return flattened;
    final kept = String.fromCharCodes(flattened.runes.take(maxChars));
    return '${kept.trimRight()}…';
  }

  /// Plan/149 — listenable that fires whenever the session's unread can
  /// change: the msgs box (row delivery) and the read-markers box (chat
  /// open). A not-yet-open msgs box is opened lazily and triggers a Home
  /// re-emit so the next build merges it in.
  Listenable unreadListenable(String epk, String roomId) {
    final markers = _boxes.readMarkersBox().listenable();
    if (_boxes.isMsgsBoxOpen(epk, roomId)) {
      return Listenable.merge([
        _boxes.openMsgsBox(epk, roomId).listenable(),
        markers,
      ]);
    }
    unawaited(
      _boxes.msgsBox(epk, roomId).then((_) {
        if (!_disposed) {
          _ensureLastUseWatch(epk, roomId);
          _reemitHomeList();
        }
      }),
    );
    return markers;
  }

  /// Keep-alive mode as it affects completion notifications: `off` means
  /// the process is frozen in background and banners can never fire — the
  /// menu shows a hint pointing at Settings.
  KeepAliveMode get keepAliveMode => _prefs.keepAliveMode;

  Future<void> _load() async {
    final peers = await _storage.listPeers();
    if (_disposed) return;
    if (peers.isEmpty) {
      emit(const HomeNoPeer());
      return;
    }
    // Plan/149 / PR #71 review — open every room's msgs box BEFORE emitting
    // the HomeList: a tile's unread listenable merges the msgs box only
    // when it is already open, and ViewModel.emit suppresses identical
    // states, so a tile built against a closed box (cold start, offline
    // session) would show 0 unread and NEVER rebuild onto the merged
    // listenable. openBox is idempotent for open boxes, so reloads after
    // the first pay nothing. Boxes open with the RAW peer epk — the same
    // form the chat/SyncService writer uses. Skipped entirely when the
    // boxes namespace was never initialized (Hive-less environments).
    if (LocalBoxes.isInitialized) {
      for (final p in peers) {
        final rooms =
            _conn.roomsSnapshot[toStandardB64(p.remoteEpk)] ??
            const <RoomInfo>[];
        for (final r in rooms) {
          try {
            await _boxes.msgsBox(p.remoteEpk, r.roomId);
          } catch (_) {
            /* best-effort — this tile's unread stays 0 */
          }
        }
      }
    }
    if (_disposed) return;
    // Make sure the relay is pushing updates for everyone we know about;
    // the call is idempotent so this is safe even mid-session. The same
    // subscribe also covers rooms (plan 17 — replay block in
    // ConnectionManager sends both presence and rooms subscribes).
    _conn.subscribeToPeers(peers.map((p) => p.remoteEpk).toList());
    _syncLastUseWatches(peers, _conn.roomsSnapshot);
    _emitHome(
      HomeList(
        peers: peers,
        statusByEpk: _conn.presenceSnapshot,
        roomsByPeer: _conn.roomsSnapshot,
        gitByKey: _gitByKey,
      ),
    );
    // Plan/107b — seed the active session's git snapshot now that the
    // list is live (no-op when offline / no active peer yet).
    _maybeFetchGit();
  }

  void _onPresence(Map<String, PresenceState> snapshot) {
    final s = state;
    if (s is! HomeList) return;
    _emitHome(s.copyWith(statusByEpk: snapshot));
  }

  void _onRooms(Map<String, List<RoomInfo>> snapshot) {
    final s = state;
    if (s is! HomeList) return;
    _syncLastUseWatches(s.peers, snapshot);
    _emitHome(s.copyWith(roomsByPeer: snapshot));
  }

  void _onStatus(ConnectionStatus status) {
    final next = status is StatusOnline;
    // Security fix 2026-08 (H2) — track transport confidentiality at every
    // status flip; Online means the channel (and its transport) is attached.
    final insecureNow = next && !_conn.isTransportSecure;
    if (insecureNow != _insecureBannerWanted) {
      _insecureBannerWanted = insecureNow;
      if (state is HomeList) _reemitHomeList();
    }
    if (next == _relayConnected) {
      _reconcileReliability(next);
      return;
    }
    _relayConnected = next;
    // Trigger a re-render of any HomeList so tiles re-evaluate dot
    // colour (room-live vs reconnecting).
    final s = state;
    if (s is HomeList) {
      // emit a duplicate-looking HomeList so context.watch() triggers
      // even though peers / roomsByPeer / presence didn't change.
      _emitHome(
        HomeList(
          peers: s.peers,
          statusByEpk: s.statusByEpk,
          roomsByPeer: s.roomsByPeer,
          gitByKey: _gitByKey,
        ),
      );
    }
    // Plan/107b — relay just came online: refresh the active session's git.
    if (next) _maybeFetchGit();
    _reconcileReliability(next);
  }

  /// Plan/157 — redeem ONE z.ai quota reset card on the paired PC.
  /// Rethrows [ActionFailure] (offline/timeout) for the caller's snackbar;
  /// provider-level failures come back as PlanResetResult(ok:false).
  Future<PlanResetResult> redeemResetCard(String kind) =>
      _actions.planResetCard(kind: kind);

  /// Plan/107b — refresh the ACTIVE session's git status (the action
  /// channel is active-peer-scoped, so only the session the user is in /
  /// last opened can be queried). Stores the snapshot keyed by
  /// `"${standardB64(epk)}|$roomId"` so [SessionTile] can look it up.
  /// Never throws: an offline/timeout is recorded as `null` (unavailable).
  Future<void> refreshGitStatus() async {
    if (_gitBusy || _disposed) return;
    final epk = _conn.activePeer?.remoteEpk;
    if (epk == null) return;
    final key = '${toStandardB64(epk)}|${_conn.activeRoomId}';
    _gitBusy = true;
    try {
      final status = await _actions.gitStatus();
      if (_disposed) return;
      _gitByKey = {..._gitByKey, key: status};
    } on ActionFailure catch (_) {
      if (_disposed) return;
      _gitByKey = {..._gitByKey, key: null};
    } finally {
      _gitBusy = false;
    }
    _reemitWithGit();
  }

  /// Auto-fetch hook: seeds git once the list is live AND the relay is
  /// online AND there's an active peer. Idempotent (guarded by `_gitBusy`
  /// + the active-peer check). Called from `_load` + `_onStatus`.
  Future<void> _maybeFetchGit() async {
    if (_disposed) return;
    if (_conn.status is! StatusOnline) return;
    if (_conn.activePeer == null) return;
    await refreshGitStatus();
  }

  void _reemitWithGit() {
    final s = state;
    if (s is! HomeList) return;
    _emitHome(s.copyWith(gitByKey: _gitByKey));
  }

  /// `true` when this tile is a real live session on a reachable relay.
  /// Keeper mirrors always count as offline, including for the status color.
  bool isRoomOnline(HomeItem it) => _roomOnline(it.peer.remoteEpk, it.room);

  /// Plan/156 + Plan/161 — subscription usage for a PROVIDER section's
  /// header: the first ONLINE session's plan usage across the whole
  /// section (the quota is account-scoped, so ANY online session of that
  /// provider speaks for all of them). Null when every session is offline
  /// (stale quota must never read as live) or the provider has no usage
  /// probe. The fallback section (sessions from pre-161 extensions that
  /// publish no provider) never shows usage: it mixes providers, so no
  /// single account quota can be attributed to its header. Only
  /// meaningful for provider grouping.
  PlanUsage? planUsageForSection(HomeProviderSection section) =>
      section.isFallback
          ? null
          : firstOnlinePlanUsage(section.items, isRoomOnline);

  /// Plan/140 C — a keeper-held room is a durable-history mirror, not a live
  /// agent: it counts as offline for status and plan/148 cleanup gating.
  bool _roomOnline(String epk, RoomInfo room) =>
      !room.keeper && _relayConnected && _conn.isRoomLive(epk, room.roomId);

  /// Unfiltered session list: live, cached/offline, and keeper mirrors.
  /// Keeper mirrors sort last so real sessions stay prominent.
  List<HomeItem> get allItems {
    final s = state;
    if (s is! HomeList) return const [];
    return s.items(normalizeEpk: normalizeEpkForLookup)..sort((a, b) {
      if (a.room.keeper == b.room.keeper) return 0;
      return a.room.keeper ? 1 : -1;
    });
  }

  /// Session list after applying [statusFilter] and [sortBy]/[sortDirection].
  /// Default settings (all buckets enabled, sort by name) match [allItems].
  List<HomeItem> get visibleItems {
    final filtered = [
      for (final item in allItems)
        if (_homeStatusFilter.contains(bucketOf(item))) item,
    ];
    if (_homeSortBy == HomeSortBy.lastUse) {
      return sortHomeItemsByLastUse(filtered, lastUseAt, _homeSortDirection);
    }
    return filtered;
  }

  /// The active grouped projection for the Home session list. Includes the
  /// active session's on-demand git fallback, just like the tile subtitle.
  List<HomeGroup> get visibleGroups {
    final s = state;
    return groupHomeItems(
      visibleItems,
      groupBy,
      gitFor: (item) {
        if (s is! HomeList) return item.room.git;
        final key = '${toStandardB64(item.peer.remoteEpk)}|${item.room.roomId}';
        return item.room.git ?? s.gitByKey[key];
      },
    );
  }

  /// Plan/161 — the provider ▸ model projection for provider grouping:
  /// one section per provider slug (fallback section last), model groups
  /// nested inside. Same git fallback as [visibleGroups].
  List<HomeProviderSection> get visibleProviderSections {
    final s = state;
    return groupHomeItemsByProvider(
      visibleItems,
      gitFor: (item) {
        if (s is! HomeList) return item.room.git;
        final key = '${toStandardB64(item.peer.remoteEpk)}|${item.room.roomId}';
        return item.room.git ?? s.gitByKey[key];
      },
    );
  }

  /// Remember which (peer, room) the user picked. Falls back to
  /// `roomId='main'` when the caller doesn't supply one (legacy /
  /// pre-room-announce). Also flips the ConnectionManager's active
  /// room so subsequent sends carry the right outer envelope.
  ///
  /// Plan-24 follow-up: when the peer record in storage has no
  /// `roomId` yet (post-mesh-restore: the mesh blob doesn't carry
  /// per-device room data, so `PeerRecord.roomId` is null until the
  /// relay announces the room and `ConnectionManager._maybeAdoptLegacyRoom`
  /// catches up), persist the tapped roomId on the PeerRecord too.
  /// Without this, the next cold-start reads `peer.roomId=null` →
  /// `ConnectionManager._connect` falls back to room `'main'` → Pi
  /// never sees the frame → ChatViewModel sits on Connecting/offline
  /// even though the WS is alive.
  Future<void> openSession(String epk, {String? roomId}) async {
    final peers = await _storage.listPeers();
    if (_disposed) return;
    final match = peers.where((p) => p.remoteEpk == epk).cast<PeerRecord?>();
    if (match.isEmpty) return;
    final peer = match.first!;
    final effectiveRoom = (roomId == null || roomId.isEmpty) ? 'main' : roomId;
    await _prefs.setSelectedRoom(epk: epk, roomId: effectiveRoom);
    if (peer.roomId != effectiveRoom) {
      // ignore: unawaited_futures
      _storage.savePeer(peer.copyWith(roomId: effectiveRoom));
    }
    // Tell the manager which Pi-side room to address. Safe to call
    // even if the manager is mid-connect (room is applied on the next
    // send and any active StatusOnline channel).
    _conn.switchRoom(effectiveRoom);
  }

  /// Helper for widgets: pass a peer's url-safe epk → returns standard
  /// for indexing into [HomeList.roomsByPeer] / [HomeList.statusByEpk].
  static String normalizeEpkForLookup(String epk) => toStandardB64(epk);

  /// Plan-17 follow-up — `true` if `(epk, roomId)` is currently live on
  /// the relay. Drives the presence dot on each tile (per-room, not
  /// per-peer anymore).
  bool isRoomLive(String epk, String roomId) => _conn.isRoomLive(epk, roomId);

  /// Long-press menu — rename a single room locally (Pi never sees it).
  Future<void> renameRoom(String epk, String roomId, String? name) =>
      _conn.setRoomLocalName(epk, roomId, name);

  /// Long-press menu — delete a cached room locally. Caller should
  /// gate on `!isRoomLive` (only offline rooms can be removed).
  Future<void> deleteRoom(String epk, String roomId) async {
    await _conn.deleteCachedRoom(epk, roomId);
    _dropLastUseWatch(_itemCacheKey(epk, roomId));
    if (LocalBoxes.isInitialized && _boxes.isLastOpenedBoxOpen) {
      _boxes.deleteLastOpened(epk, roomId);
    }
  }

  // ---- Plan/148 — offline worktree cleanup ---------------------------------

  /// Plan/148 — tracked worktrees per peer, keyed by the RAW epk (the value
  /// the UI holds, not the wire encoding). Filled ONLY by [findWorktreeFor]
  /// at tap time: opening the long-press menu must never route the shared
  /// connection, or the next send of the chat visible in the tablet split
  /// view would go to whatever room the fetch was routed to (PR #70 review).
  final Map<String, List<WireWorktree>> _worktreesByEpk = {};

  /// Plan/158 — the long-press menu's cleanup gate: offered for EVERY
  /// offline session (keeper mirrors count as offline), live sessions never
  /// get it. Whether the folder is a tracked worktree is resolved at TAP
  /// time by [findWorktreeFor] — untracked folders clean up fine without
  /// one (forget + local delete IS the whole cleanup; the batch flow offers
  /// them too). The old plan/148 cache gate here returned false once
  /// `listWorktrees()` had been fetched and held no match for the cwd —
  /// with an empty registry that hid the entry for ALL sessions after the
  /// first cleanup, until an app restart cleared the cache (device review
  /// 1.5.5, PR #97).
  bool mayOfferCleanup(HomeItem it) => !_roomOnline(it.peer.remoteEpk, it.room);

  /// The tracked worktree whose folder IS [cwd], from the cached registry
  /// (cache-miss safe: returns null when the peer was never fetched).
  WireWorktree? _cachedMatchFor(String epk, String? cwd) {
    final list = _worktreesByEpk[epk];
    if (list == null || cwd == null || cwd.isEmpty) return null;
    for (final w in list) {
      if (_samePath(w.path, cwd)) return w;
    }
    return null;
  }

  /// Plan/148 — tap-time resolution for the cleanup entry: route to the peer
  /// (see [_routeToPeer]), fetch the tracked-worktree registry and return the
  /// entry whose folder IS the session's cwd, or `null` when that folder is
  /// not tracked (main checkout / created outside Piper). This is the FIRST
  /// moment the shared connection may be touched; the caller keeps the modal
  /// dialog barrier up from here on, so the visible chat cannot send into a
  /// misrouted room.
  ///
  /// Throws [ActionFailure] when the PC cannot be reached.
  Future<WireWorktree?> findWorktreeFor({
    required String epk,
    required String roomId,
  }) async {
    await _routeToPeer(epk);
    if (_disposed) return null;
    final room = _actionRoomFor(epk, roomId);
    if (room == null) {
      throw ActionFailure(
        'Could not reach ${_peerLabelForError()}. Start the Cockpit or Pi on '
        'that computer (the supervisor must be running).',
      );
    }
    _conn.switchRoom(room);
    final list = await _actions.listWorktrees();
    if (_disposed) return null;
    _worktreesByEpk[epk] = list;
    return _cachedMatchFor(epk, _roomOf(epk, roomId)?.cwd);
  }

  /// Plan/158 — THE consolidated cleanup: one call that makes a past session
  /// disappear for good. Supersedes plan/148's `cleanupWorktree` (which left
  /// the PC-side registry alive, so the keeper resurrected the tile) and the
  /// plan/17 local-only delete (which never touched the PC):
  ///
  /// 1. removes the worktree + branch on the PC (when [worktree] is given and
  ///    [removeWorktree] — the dialog's unchecked box skips this),
  /// 2. makes the PC FORGET the room (prunes `rooms.json`; the keeper releases
  ///    it on its next sweep, so it never re-announces → no resurrection),
  ///    deleting the chat-history transcripts too when [deleteHistory],
  /// 3. drops the phone-side room record so the tile disappears in the same
  ///    frame (the plan/17 delete path).
  ///
  /// Failure semantics: a git refusal (dirty tree) aborts BEFORE anything is
  /// forgotten — tile and PC state stay intact for a retry. Each later step
  /// is idempotent, so a failure after the worktree removal (e.g. PC dropped
  /// mid-flow) continues correctly on retry: the worktree is then untracked
  /// ([findWorktreeFor] → null) and the forget/delete steps re-run.
  /// Throws [ActionFailure] when the PC cannot be reached or the liveness
  /// guard trips (a same-peer session came online at the folder); throws
  /// nothing for server-side refusals — those come back as `ok:false`.
  Future<SessionCleanupReport> cleanupSession({
    required String epk,
    required String roomId,
    WireWorktree? worktree,
    bool removeWorktree = true,
    bool deleteHistory = false,
  }) async {
    await _routeToPeer(epk);
    if (_disposed) throw const ActionFailure('cancelled');
    // Race guard (plan/148, PR #70 review): the tile was offline at tap
    // time, but any session may have come back while the dialog was open.
    // Git happily removes a CLEAN worktree an agent is using — liveness,
    // not dirtiness, is what protects. With a worktree the guard covers the
    // folder AND anything nested inside it; without one it covers the room's
    // own cwd (a dead duplicate sharing the folder must not be forgotten
    // out from under a live sibling).
    final room = _roomOf(epk, roomId);
    final liveOwner = worktree != null
        ? _liveWorktreeOwner(epk, worktree, exceptRoomId: roomId)
        : _liveCwdOwner(epk, room?.cwd, exceptRoomId: roomId);
    if (liveOwner != null) {
      throw ActionFailure(
        liveOwner == roomId
            ? 'This session is running again — nothing was removed.'
            : 'Another session on this computer is using this folder — '
                  'nothing was removed.',
      );
    }
    final actionRoom = _actionRoomFor(epk, roomId);
    if (actionRoom == null) {
      throw ActionFailure(
        'Could not reach ${_peerLabelForError()}. Start the Cockpit or Pi on '
        'that computer (the supervisor must be running).',
      );
    }
    _conn.switchRoom(actionRoom);

    // Step 1 — worktree + branch (optional).
    var worktreeAttempted = false;
    String? worktreeMessage;
    if (worktree != null && removeWorktree) {
      worktreeAttempted = true;
      final res = await _actions.removeWorktree(worktree.id);
      if (_disposed) {
        return SessionCleanupReport(
          epk: epk,
          roomId: roomId,
          ok: false,
          message: 'cancelled',
          worktreeAttempted: true,
          worktreeMessage: res.message,
        );
      }
      worktreeMessage = res.message;
      if (!res.ok) {
        // Nothing else runs: git refused, so folder + branch + registry
        // entry + tile all stay — the only safe failure mode (plan/148).
        return SessionCleanupReport(
          epk: epk,
          roomId: roomId,
          ok: false,
          message: res.message,
          worktreeAttempted: true,
          worktreeMessage: res.message,
        );
      }
      // Keep the cached registry honest for the remaining tiles/batch items
      // (rebuilt, not mutated: the cached list may be unmodifiable).
      final cached = _worktreesByEpk[epk];
      if (cached != null) {
        _worktreesByEpk[epk] = cached
            .where((w) => w.id != worktree.id)
            .toList();
      }
    }

    // Step 2 — the PC forgets the room (no more keeper resurrection).
    ForgetRoomResult forget;
    try {
      forget = await _actions.forgetRoom(roomId, deleteHistory: deleteHistory);
    } on ActionFailure {
      rethrow; // PC dropped mid-flow — retry continues (worktree gone).
    }
    if (_disposed) {
      return SessionCleanupReport(
        epk: epk,
        roomId: roomId,
        ok: false,
        message: 'cancelled',
        worktreeAttempted: worktreeAttempted,
        worktreeMessage: worktreeMessage,
        roomForgotten: forget.registryRemoved,
        historyRemoved: forget.historyRemoved,
        historyNote: forget.historyNote,
      );
    }
    if (!forget.ok) {
      return SessionCleanupReport(
        epk: epk,
        roomId: roomId,
        ok: false,
        message: forget.message,
        worktreeAttempted: worktreeAttempted,
        worktreeMessage: worktreeMessage,
      );
    }

    // Step 3 — drop the phone-side record (plan/17 path) so the tile goes
    // away in the same frame instead of waiting for the keeper's sweep.
    await deleteRoom(epk, roomId);
    return SessionCleanupReport(
      epk: epk,
      roomId: roomId,
      ok: true,
      message: forget.message,
      worktreeAttempted: worktreeAttempted,
      worktreeMessage: worktreeMessage,
      roomForgotten: forget.registryRemoved,
      historyRemoved: forget.historyRemoved,
      historyNote: forget.historyNote,
    );
  }

  /// Plan/158 — batch cleanup for "Clean up finished sessions…": runs
  /// [cleanupSession] for every given item, grouped per peer so the shared
  /// connection routes once per PC. One item's failure NEVER aborts the
  /// batch — it becomes a `ok:false` report the summary sheet can show.
  /// Returns one report per input item, in input order.
  Future<List<SessionCleanupReport>> cleanupFinishedSessions({
    required List<HomeItem> items,
    bool removeWorktrees = true,
    bool deleteHistory = false,
  }) async {
    final byPeer = <String, List<HomeItem>>{};
    for (final it in items) {
      byPeer.putIfAbsent(it.peer.remoteEpk, () => []).add(it);
    }
    // Processed grouped per peer (routing once per PC), but reported in the
    // caller's input order — the batch sheet pairs rows by (epk, roomId),
    // so the order is cosmetic; keeping it stable keeps tests + debugging
    // simple (PR #94 review).
    final byKey = <String, SessionCleanupReport>{};
    for (final entry in byPeer.entries) {
      final epk = entry.key;
      // One registry fetch per PC refines worktree matching for the whole
      // group (same tap-time rule as the single-session flow).
      try {
        await _routeToPeer(epk);
        _worktreesByEpk[epk] = await _actions.listWorktrees();
      } on ActionFailure catch (e) {
        for (final it in entry.value) {
          byKey['$epk|${it.room.roomId}'] = SessionCleanupReport(
            epk: epk,
            roomId: it.room.roomId,
            ok: false,
            message: e.message,
          );
        }
        continue;
      }
      if (_disposed) break;
      for (final it in entry.value) {
        // Disposed mid-batch: stop here instead of routing+failing each
        // remaining item against a dead session (PR #94 review). The UI
        // that would show the reports is gone with the ViewModel anyway.
        if (_disposed) break;
        final worktree = _cachedMatchFor(epk, it.room.cwd);
        try {
          final report = await cleanupSession(
            epk: epk,
            roomId: it.room.roomId,
            worktree: worktree,
            // No tracked folder → nothing to remove; forget + local delete
            // still run (that IS the cleanup for main-checkout sessions).
            removeWorktree: removeWorktrees && worktree != null,
            deleteHistory: deleteHistory,
          );
          byKey['${report.epk}|${report.roomId}'] = report;
        } on ActionFailure catch (e) {
          byKey['$epk|${it.room.roomId}'] = SessionCleanupReport(
            epk: epk,
            roomId: it.room.roomId,
            ok: false,
            message: e.message,
          );
        }
      }
    }
    // Input order; anything never processed (disposed mid-batch) reports
    // 'cancelled' so the per-input-item contract holds.
    return [
      for (final it in items)
        byKey['${it.peer.remoteEpk}|${it.room.roomId}'] ??
            SessionCleanupReport(
              epk: it.peer.remoteEpk,
              roomId: it.room.roomId,
              ok: false,
              message: 'cancelled',
            ),
    ];
  }

  /// Plan/148 — the roomId of a LIVE same-peer session whose cwd is the
  /// worktree root or anywhere INSIDE it (a session running in
  /// `<worktree>/packages/foo` dies with the folder just as surely as one at
  /// the root — PR #70 review), or null. [exceptRoomId] (the tile being
  /// cleaned) is checked too, but reported separately so the UI can say
  /// "this session" vs "another session". Cross-peer rooms with identical
  /// paths are unrelated folders on other computers and never block.
  String? _liveWorktreeOwner(
    String epk,
    WireWorktree worktree, {
    required String exceptRoomId,
  }) {
    for (final it in _allItems()) {
      if (it.peer.remoteEpk != epk) continue;
      if (!_roomOnline(epk, it.room)) continue;
      final isTarget = it.room.roomId == exceptRoomId;
      if (isTarget || _insideWorktree(it.room.cwd, worktree.path)) {
        return it.room.roomId;
      }
    }
    return null;
  }

  /// Plan/158 — the roomId of a LIVE same-peer session whose cwd IS [cwd]
  /// (dead duplicates in the same folder must not be forgotten out from
  /// under a live sibling), or null — the no-worktree counterpart of
  /// [_liveWorktreeOwner]. The target room counts too, so a revived session
  /// aborts its own cleanup with "running again".
  String? _liveCwdOwner(
    String epk,
    String? cwd, {
    required String exceptRoomId,
  }) {
    for (final it in _allItems()) {
      if (it.peer.remoteEpk != epk) continue;
      if (!_roomOnline(epk, it.room)) continue;
      final isTarget = it.room.roomId == exceptRoomId;
      if (isTarget || _samePath(it.room.cwd, cwd)) return it.room.roomId;
    }
    return null;
  }

  /// Plan/158 — every offline tile (keeper mirrors count as offline), the
  /// batch cleanup's candidate pool. Tap-time refinement (liveness,
  /// worktree match, reachability) happens later in [batchCleanupCandidates].
  List<HomeItem> offlineCleanupItems() => _allItems()
      .where((it) => !_roomOnline(it.peer.remoteEpk, it.room))
      .toList();

  /// Plan/158 — resolve the batch sheet's rows at TAP time (same rule as the
  /// single-session flow: the menu/button never routes the shared
  /// connection, only the tap does). Filters the given offline items down to
  /// cleanable rows — dropping rooms that came back live meanwhile — and
  /// attaches each row's tracked-worktree match (one registry fetch per PC)
  /// + ref label for the open-PR warning. PCs that cannot be reached do not
  /// fail the whole batch: their sessions are skipped and reported via
  /// [CleanupBatchPrep.unreachablePeers].
  Future<CleanupBatchPrep> batchCleanupCandidates(List<HomeItem> items) async {
    final plans = <SessionCleanupPlan>[];
    final unreachable = <String>{};
    final byPeer = <String, List<HomeItem>>{};
    for (final it in items) {
      // Rooms that revived between tap and prep are not "finished" anymore.
      if (_roomOnline(it.peer.remoteEpk, it.room)) continue;
      byPeer.putIfAbsent(it.peer.remoteEpk, () => []).add(it);
    }
    for (final entry in byPeer.entries) {
      final epk = entry.key;
      try {
        await _routeToPeer(epk);
        _worktreesByEpk[epk] = await _actions.listWorktrees();
      } on ActionFailure {
        final peer = entry.value.first.peer;
        unreachable.add(
          (peer.nickname?.isNotEmpty ?? false)
              ? peer.nickname!
              : peer.sessionName,
        );
        continue;
      }
      if (_disposed)
        return CleanupBatchPrep(plans: const [], unreachablePeers: const []);
      for (final it in entry.value) {
        final ref = it.room.ghRef;
        plans.add(
          SessionCleanupPlan(
            epk: epk,
            roomId: it.room.roomId,
            // Same title the tile shows (name → cwd tail → nickname).
            sessionTitle: it.displayName,
            worktree: _cachedMatchFor(epk, it.room.cwd),
            ghRefLabel: ref?.display != null ? ref!.label : null,
            ghRefOpenPr: ref != null && _refIsOpenPr(ref),
          ),
        );
      }
    }
    return CleanupBatchPrep(
      plans: plans,
      unreachablePeers: unreachable.toList(),
    );
  }

  /// Plan/158 — the plan/148 open-PR rule (open or unknown state warns).
  static bool _refIsOpenPr(dynamic ref) {
    final pr = ref?.pr;
    if (pr == null) return false;
    final state = pr.state?.toUpperCase();
    return state == null || state == 'OPEN';
  }

  /// Plan/148 — route the action channel to [epk]: switch peer when needed and
  /// wait for the link. Same dance as [openTerminal] / [startSession]; shared
  /// here so both plan/148 calls do it once.
  Future<void> _routeToPeer(String epk) async {
    final peers = await _storage.listPeers();
    if (_disposed) throw const ActionFailure('cancelled');
    final match = peers.where((p) => p.remoteEpk == epk).cast<PeerRecord?>();
    if (match.isEmpty) throw const ActionFailure('peer not found');
    final peer = match.first!;
    final samePeer = _conn.activePeer?.remoteEpk == epk;
    if (!samePeer || !_relayConnected) {
      await _conn.switchTo(peer);
      if (_disposed) throw const ActionFailure('cancelled');
      if (_conn.status is! StatusOnline) {
        await _waitForOnline(kTerminalOpenConnectTimeout);
      }
    }
  }

  /// Plan/148 — which room of [epk] should carry an action request. The
  /// device daemon (plan/120) is the first choice: it runs even when every
  /// session room is dead, which is the offline-cleanup case. Then the
  /// target room itself, then any live room of that peer (the same handlers
  /// run in every pi-extension). Keeper-held rooms are skipped everywhere:
  /// their connection is relay-live but they only serve `session_sync`, so an
  /// action dispatched there would time out instead of reaching the fallback
  /// (PR #70 review). `null` = nobody can answer, so the caller fails fast
  /// instead of waiting out the dispatch timeout.
  String? _actionRoomFor(String epk, String targetRoomId) {
    if (_conn.isRoomLive(epk, kDeviceRoom)) return kDeviceRoom;
    String? fallback;
    for (final it in _allItems()) {
      if (it.peer.remoteEpk != epk || it.room.keeper) continue;
      if (it.room.roomId == targetRoomId) {
        if (_conn.isRoomLive(epk, it.room.roomId)) return it.room.roomId;
        continue;
      }
      if (fallback == null && _conn.isRoomLive(epk, it.room.roomId)) {
        fallback = it.room.roomId;
      }
    }
    return fallback;
  }

  /// The cached room record for `(epk, roomId)`, or null.
  RoomInfo? _roomOf(String epk, String roomId) {
    for (final it in _allItems()) {
      if (it.peer.remoteEpk == epk && it.room.roomId == roomId) return it.room;
    }
    return null;
  }

  List<HomeItem> _allItems() {
    final s = state;
    if (s is! HomeList) return const [];
    return s.items(normalizeEpk: normalizeEpkForLookup);
  }

  /// Label for an "unreachable PC" error: nickname → session name → generic.
  String _peerLabelForError() =>
      _conn.activePeer?.nickname ??
      _conn.activePeer?.sessionName ??
      'the computer';

  /// Plan/148 — folder compare that survives separator style. Windows reports
  /// `C:\\a\\b` from git and `C:/a/b` from Pi, so separators and a trailing
  /// slash are normalized away. Drive-letter paths compare case-insensitively
  /// (Windows semantics); POSIX paths stay case-sensitive because `A` and `a`
  /// are different folders there.
  static bool _samePath(String? a, String? b) {
    final x = _normalizePath(a);
    final y = _normalizePath(b);
    if (x.isEmpty || y.isEmpty) return false;
    if (x == y) return true;
    final windows = RegExp(r'^[a-zA-Z]:/');
    if (windows.hasMatch(x) && windows.hasMatch(y)) {
      return x.toLowerCase() == y.toLowerCase();
    }
    return false;
  }

  static String _normalizePath(String? raw) {
    var p = (raw ?? '').trim().replaceAll('\\', '/');
    while (p.length > 1 && p.endsWith('/')) {
      p = p.substring(0, p.length - 1);
    }
    return p;
  }

  /// Plan/148 — `true` when [child] IS [parent] or lives somewhere inside it
  /// (`/w1/packages/foo` dies with `/w1`). Same separator/case rules as
  /// [_samePath].
  static bool _insideWorktree(String? child, String parent) {
    final c = _normalizePath(child);
    final p = _normalizePath(parent);
    if (c.isEmpty || p.isEmpty) return false;
    final windows = RegExp(r'^[a-zA-Z]:/');
    if (windows.hasMatch(c) && windows.hasMatch(p)) {
      final cl = c.toLowerCase();
      final pl = p.toLowerCase();
      return cl == pl || cl.startsWith('$pl/');
    }
    return c == p || c.startsWith('$p/');
  }

  /// Plan/108 — open a terminal (worktree + `pi` tab) for a specific
  /// session straight from the Home list. The action channel is
  /// active-peer-scoped, so this first routes the connection to the
  /// tapped session's peer (a no-op `switchTo` when it is already the
  /// active+online one) and room, then dispatches
  /// [IActionsRepository.openTerminal] at that room's cwd. Unlike
  /// [openSession], it does NOT touch [Preferences] — switching here is
  /// just routing for this one action; the user's next chat open is
  /// unchanged.
  ///
  /// When the target peer is offline (e.g. the user tapped an item in the
  /// Offline tab), [switchTo] triggers a reconnect and this method waits
  /// up to [kTerminalOpenConnectTimeout] for the connection to come online
  /// before dispatching. If the peer stays unreachable the call throws
  /// [ActionFailure] with a descriptive message.
  ///
  /// Throws [ActionFailure] on transport issues (offline / timeout / peer
  /// not found); a launch failure comes back as `ok:false` in the result.
  Future<OpenTerminalResult> openTerminal({
    required String epk,
    required String roomId,
    String? cwd,
    bool runPi = true,
    String? branch,
  }) async {
    final peers = await _storage.listPeers();
    if (_disposed) {
      throw const ActionFailure('cancelled');
    }
    final match = peers.where((p) => p.remoteEpk == epk).cast<PeerRecord?>();
    if (match.isEmpty) {
      throw const ActionFailure('peer not found');
    }
    final peer = match.first!;
    // Route the action to the tapped session's Pi. The action channel
    // rides the active connection, so switch peer + room before
    // dispatching. Match ConnectionManager.switchTo's own no-op gate
    // (same peer AND online): if the active peer already matches but the
    // link is offline/connecting, we still switch so switchTo kicks a
    // reconnect instead of dispatching into a dead channel.
    final samePeer = _conn.activePeer?.remoteEpk == epk;
    if (!samePeer || !_relayConnected) {
      await _conn.switchTo(peer);
      if (_disposed) {
        throw const ActionFailure('cancelled');
      }
      // Plan/108-offline — wait for the connection to come online before
      // dispatching. switchTo returns as soon as the first connect attempt
      // settles (success or retry-scheduled); we block here until the
      // channel is actually available or the timeout fires.
      if (_conn.status is! StatusOnline) {
        await _waitForOnline(kTerminalOpenConnectTimeout);
      }
    }
    await _ensureLinkForAction();
    if (_disposed) throw const ActionFailure('cancelled');
    // After connecting, decide which room to dispatch to.
    // Plan/120 — if the target session room is offline but the supervisor's
    // device daemon is live, route to the device room instead. The device
    // daemon's pi-extension handles open_terminal_request at the requested
    // cwd (it creates the worktree there regardless of its own cwd).
    final targetLive = _conn.isRoomLive(epk, roomId);
    final deviceLive = _conn.isRoomLive(epk, kDeviceRoom);
    if (!targetLive && deviceLive) {
      // Issue #144 — the daemon may hold its room and still not answer.
      return _viaDeviceDaemon(
        epk,
        () => _actions.openTerminal(cwd: cwd, runPi: runPi, branch: branch),
      );
    }
    _conn.switchRoom(roomId);
    return _actions.openTerminal(cwd: cwd, runPi: runPi, branch: branch);
  }

  /// Plan/124 + plan/152 — bring an OFFLINE session back to life in its own
  /// cwd (no new worktree, no pin). Routes through the device daemon. A stored
  /// Pi session ID resumes exactly in a terminal; older rooms use visible
  /// `pi --continue` instead of hidden RPC. Either path re-announces
  /// the SAME room, so the tile flips live via the rooms push without polling.
  /// [name] scopes custom-named sessions.
  ///
  /// Throws [ActionFailure] when the peer is unreachable, the supervisor's
  /// device daemon isn't live on that PC, or the spawn itself fails.
  Future<StartSessionResult> startSession({
    required String epk,
    required String cwd,
    String? name,
  }) async {
    final peers = await _storage.listPeers();
    if (_disposed) {
      throw const ActionFailure('cancelled');
    }
    final match = peers.where((p) => p.remoteEpk == epk).cast<PeerRecord?>();
    if (match.isEmpty) {
      throw const ActionFailure('peer not found');
    }
    final peer = match.first!;
    final samePeer = _conn.activePeer?.remoteEpk == epk;
    if (!samePeer || !_relayConnected) {
      await _conn.switchTo(peer);
      if (_disposed) {
        throw const ActionFailure('cancelled');
      }
      if (_conn.status is! StatusOnline) {
        await _waitForOnline(kTerminalOpenConnectTimeout);
      }
    }
    await _ensureLinkForAction();
    if (_disposed) throw const ActionFailure('cancelled');
    // Revive always rides the device daemon: the target session's own room is
    // offline by definition. The daemon opens a visible terminal and resumes
    // the stored ID exactly or continues the latest session for older rooms.
    // Issue #144 — it also restarts a daemon that holds its room and does not
    // answer, instead of waiting out the dispatch timeout and saying "timeout".
    return _viaDeviceDaemon(
      epk,
      () => _actions.startSession(cwd: cwd, name: name),
    );
  }

  /// Issue #154 — after routing, the link may have dropped again between the
  /// view model's checks and the dispatch. `isRoomLive` is false while the
  /// status is not online, so without this step a reconnecting app would be
  /// told its computer is down. A few seconds of grace, then a message that
  /// names the app's own link as the cause.
  Future<void> _ensureLinkForAction() async {
    if (_conn.status is StatusOnline) return;
    try {
      await _waitForOnline(_reconnectGrace);
    } on ActionFailure catch (e) {
      if (e.message == 'cancelled') rethrow;
      throw const ActionFailure(
        'Not connected to the relay. Check the connection and try again.',
      );
    }
  }

  String _peerLabel() =>
      _conn.activePeer?.nickname ??
      _conn.activePeer?.sessionName ??
      'the computer';

  /// Issue #144 — send [send] to the device daemon of [epk], healing what can
  /// be healed on the way. The repair the Projects screen has had since
  /// plan/168, now where the user actually is:
  ///
  /// - **No device room at all**: nothing holds it, so the supervisor is not
  ///   running. Fail fast and say so.
  /// - **Only the keeper's control-only mirror holds it**: the daemon is dark
  ///   or dead. Restart it first, then send once.
  /// - **The daemon holds its room and does not answer**: the "registered,
  ///   alive, unanswered" state of the issue. Restart it, then ONE retry. A
  ///   start or a terminal is not idempotent, so never more than one.
  Future<T> _viaDeviceDaemon<T>(
    String epk,
    Future<T> Function() send,
  ) async {
    final label = _peerLabel();
    if (!_conn.isRoomLive(epk, kDeviceRoom)) {
      throw ActionFailure(
        'Could not reach $label. Start the Cockpit or Pi on that computer '
        '(the supervisor must be running).',
      );
    }
    _conn.switchRoom(kDeviceRoom);
    if (!_conn.isRoomRealLive(epk, kDeviceRoom)) {
      await _repairDeviceDaemon(epk, label);
    }
    if (_disposed) throw const ActionFailure('cancelled');
    try {
      // Re-assert the device room in case another action switched rooms
      // while the pre-send repair waited.
      _conn.switchRoom(kDeviceRoom);
      return await send();
    } on ActionFailure catch (e) {
      if (!e.timedOut || _disposed) rethrow;
      await _repairDeviceDaemon(epk, label);
      if (_disposed) throw const ActionFailure('cancelled');
      _conn.switchRoom(kDeviceRoom);
      return await send();
    }
  }

  /// Restart the device daemon of [epk] and wait until it is back. At most one
  /// repair per peer runs at a time. Throws [ActionFailure] with the cause
  /// when the restart cannot be sent, is refused, or the daemon does not return.
  Future<void> _repairDeviceDaemon(String epk, String label) {
    final inFlight = _repairInFlightByPeer[epk];
    if (inFlight != null) return inFlight;
    final repair = _runDeviceDaemonRepair(
      epk,
      label,
    ).whenComplete(() {
      _repairInFlightByPeer.remove(epk);
    });
    _repairInFlightByPeer[epk] = repair;
    return repair;
  }

  Future<void> _runDeviceDaemonRepair(String epk, String label) async {
    if (_notices.isClosed) throw const ActionFailure('cancelled');
    _notices.add(
      'The device daemon on $label is not answering. Restarting it…',
    );
    final DaemonControlResult res;
    try {
      _conn.switchRoom(kDeviceRoom);
      res = await _actions.restartDeviceDaemon();
    } on ActionFailure catch (e) {
      if (e.message == 'cancelled' || e.fromPeer) rethrow;
      throw ActionFailure(
        'The device daemon on $label is not answering, and the restart could '
        'not be sent. Open Projects and tap Retry, or restart the supervisor.',
      );
    }
    if (res is DaemonRestartResult && !res.restarted) {
      final note = res.note?.trim();
      throw ActionFailure(
        (note != null && note.isNotEmpty)
            ? note
            : 'The device daemon on $label could not be restarted.',
      );
    }
    if (_disposed) throw const ActionFailure('cancelled');
    // The acked daemon exits "soon". Let the room go dark first, or the
    // still-cached entry would end the wait below at once.
    await _waitForDaemonGone(epk, kDaemonGoneWait);
    if (_disposed) throw const ActionFailure('cancelled');
    try {
      await _waitForDaemonBack(epk, _daemonReturnWait);
    } on ActionFailure catch (e) {
      if (e.message == 'cancelled') rethrow;
      throw ActionFailure(
        'The device daemon on $label was restarted but did not come back. '
        'Try again in a moment, or restart the supervisor.',
      );
    }
  }

  Future<void> _waitForDaemonBack(String epk, Duration timeout) =>
      _waitForDaemonState(
        epk,
        timeout: timeout,
        failOnTimeout: true,
        ready: () => _conn.isRoomRealLive(epk, kDeviceRoom),
      );

  /// Resolves once the room is no longer held by a real daemon, or when
  /// [timeout] passes: a room that was already dark stays dark, and one whose
  /// daemon ignores the restart must not block the retry for long.
  Future<void> _waitForDaemonGone(String epk, Duration timeout) =>
      _waitForDaemonState(
        epk,
        timeout: timeout,
        failOnTimeout: false,
        ready: () => !_conn.isRoomRealLive(epk, kDeviceRoom),
      );

  /// Waits until [ready] describes the peer's device room, at most [timeout].
  /// [failOnTimeout] decides whether the deadline is an error (the daemon
  /// never came back) or simply the end of the wait (the room never went
  /// dark). Tracked in [_pendingWaits] so that [dispose] can end it.
  Future<void> _waitForDaemonState(
    String epk, {
    required Duration timeout,
    required bool failOnTimeout,
    required bool Function() ready,
  }) async {
    if (ready()) return;
    final wait = _PendingWait();
    _pendingWaits.add(wait);
    wait.sub = _conn.roomsStream.listen((_) {
      if (ready()) wait.complete();
    });
    wait.timer = Timer(timeout, () {
      if (failOnTimeout) {
        wait.fail(const ActionFailure('timeout', timedOut: true));
      } else {
        wait.complete();
      }
    });
    try {
      await wait.completer.future;
    } finally {
      wait.close();
      _pendingWaits.remove(wait);
    }
  }

  void _endPendingWaits(ActionFailure withError) {
    for (final w in List<_PendingWait>.of(_pendingWaits)) {
      w.close();
      w.fail(withError);
    }
    _pendingWaits.clear();
  }

  /// Waits up to [timeout] for the connection to reach [StatusOnline].
  /// Throws [ActionFailure] on timeout or if the VM is disposed mid-wait.
  Future<void> _waitForOnline(Duration timeout) async {
    if (_disposed) throw const ActionFailure('cancelled');
    if (_conn.status is StatusOnline) return;
    final wait = _PendingWait();
    _pendingWaits.add(wait);
    wait.sub = _conn.statusStream.listen((s) {
      if (s is StatusOnline) wait.complete();
    });
    wait.timer = Timer(timeout, () {
      final label =
          _conn.activePeer?.nickname ??
          _conn.activePeer?.sessionName ??
          'the computer';
      wait.fail(
        ActionFailure(
          'Could not reach $label. Make sure the relay is reachable and '
          'pi-supervisord is installed (`/remote-pi install`).',
        ),
      );
    });
    try {
      await wait.completer.future;
    } finally {
      wait.close();
      _pendingWaits.remove(wait);
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _presenceSub?.cancel();
    _roomsSub?.cancel();
    _statusSub?.cancel();
    _sustainedOfflineTimer?.cancel();
    _endPendingWaits(const ActionFailure('cancelled'));
    _notices.close();
    _storage.removeListener(_onStorageChanged);
    _completion.removeListener(_reemitHomeList);
    _pendingAskSub?.cancel();
    _pendingAskSub = null;
    _lastOpenedSub?.cancel();
    _lastOpenedSub = null;
    for (final sub in _msgsWatchSubs.values) {
      sub.cancel();
    }
    _msgsWatchSubs.clear();
    _sessionKeyToCacheKey.clear();
    _cacheKeyToSessionKey.clear();
    _openingMsgsKeys.clear();
    _lastMsgByKey.clear();
    _lastOpenedByKey.clear();
    _lastUseByKey.clear();
    super.dispose();
  }
}

/// Tracked async wait (subscription + timer) so [HomeViewModel.dispose]
/// cancels every pending wait immediately with no lingering timer.
class _PendingWait {
  final completer = Completer<void>();
  StreamSubscription<dynamic>? sub;
  Timer? timer;

  void complete() {
    if (!completer.isCompleted) completer.complete();
  }

  void fail(ActionFailure error) {
    if (!completer.isCompleted) completer.completeError(error);
  }

  void close() {
    sub?.cancel();
    timer?.cancel();
  }
}
