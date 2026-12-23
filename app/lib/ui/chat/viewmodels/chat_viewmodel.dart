import 'dart:async';
import 'dart:typed_data';

import 'package:app/data/local/records/message_record.dart';
import 'package:app/data/local/records/runtime_record.dart';
import 'package:app/data/preferences/preferences.dart';
import 'package:app/data/repositories/session_read_repository.dart';
import 'package:app/data/sync/sync_events.dart';
import 'package:app/data/sync/sync_service.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/domain/session_state.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/ui/chat/states/chat_state.dart';
import 'package:app/ui/core/viewmodel/viewmodel.dart';
import 'package:flutter/widgets.dart';

/// Plan/31 — ChatViewModel is now a thin composer over the local SSOT.
///
/// It reads messages + runtime from [SessionReadRepository] (the DB), composes
/// the in-memory streaming buffer from [SyncService] (#7), and issues commands
/// (send/cancel/approve) through [SyncService]. Connection lifecycle +
/// presence/rooms queries (AppBar) stay on [ConnectionManager]. It NEVER
/// subscribes to the channel directly — that's the SyncService's job.
class ChatViewModel extends ViewModel<ChatState> {
  final SessionReadRepository _read;
  final SyncService _sync;

  /// Plan/140 C — the active session is served by the PC's room-keeper
  /// (durable-history mirror): full history, no live agent behind it.
  /// The chat shows a persistent offline banner; any live frame clears it.
  bool get piOffline => _sync.piOffline;
  Stream<bool> get piOfflineStream => _sync.piOfflineStream;
  final ConnectionManager _conn;
  final Preferences _prefs;
  final PairingStorage _storage;

  StreamSubscription<List<MessageRecord>>? _msgsSub;
  StreamSubscription<RuntimeRecord>? _runtimeSub;
  StreamSubscription<StreamingMessage?>? _streamingSub;
  StreamSubscription<bool>? _workingSub;
  StreamSubscription<List<QueuedMsg>>? _queuedSub;
  // Plan/189 — attachment sends the Pi has not accepted (the SyncService queue).
  StreamSubscription<List<PendingAttachment>>? _pendingAttachmentsSub;
  StreamSubscription<SessionEvent>? _eventSub;
  StreamSubscription<ExtensionUiRequest>? _uiReqSub;
  StreamSubscription<Map<String, List<RoomInfo>>>? _roomsSub;
  StreamSubscription<ConnectionStatus>? _statusSub;
  // Plan/111 — truncation subscription and state.
  StreamSubscription<bool>? _truncatedSub;
  bool _truncated = false;

  PeerRecord? _activePeer;
  String _activeRoomId = 'main';
  bool _bootstrapping = true;
  bool _disposed = false;

  /// Plan/149 (PR #71 review) — the chat VM + its message subscription stay
  /// alive while the phone is locked / the app is backgrounded: keep-alive
  /// deliveries keep firing [_onMessages]. Advancing the durable read marker
  /// then would mark messages the user has NOT seen. Lifecycle-gated: only
  /// deliveries while the app is at least `inactive` (foreground, maybe
  /// transiently obscured) count as seen; `paused`/`hidden`/`detached`
  /// accumulate in [_newestSeq] and are marked the moment the chat returns.
  bool _chatVisible = true;
  int? _newestSeq;

  List<ChatMessage> _messages = const [];
  StreamingMessage? _streaming;
  bool _working = false;
  List<QueuedMsg> _queuedMessages = const [];
  List<PendingAttachment> _pendingAttachments = const [];
  // Plan/129 — the pending ask_user request itself now lives in the
  // SyncService (durable SSOT — SyncService.currentExtensionUiRequest) and is
  // read live in [_compose]. We only track the submit-result error here.
  // Plan/100 — last submit-result error for the pending request (null when none
  // / resolved). Surfaced to the modal so the user can retry instead of staring
  // at a closed/dismissed flow that's still blocked on desktop.
  String? _pendingUiError;
  RuntimeRecord _runtime = const RuntimeRecord();
  bool _pairingRevoked = false;
  String? _peerOfflineReason;
  ConnectionStatus? _lastStatus;

  ChatViewModel(this._read, this._sync, this._conn, this._prefs, this._storage)
    : super(const ChatReady(messages: [])) {
    // Plan/32f — do NOT seed _streaming/_working from the shared SyncService
    // here: it may still be bound to the PREVIOUS chat (this VM is recreated
    // on session switch, before _bootstrap rebinds via activate). Seeding now
    // would briefly paint the old chat's streaming bubble / working pill. We
    // seed AFTER activate() in _bootstrap, when the sync owns THIS session.
    _streamingSub = _sync.streamingStream.listen(_onStreaming);
    _workingSub = _sync.workingStream.listen(_onWorking);
    _queuedSub = _sync.queuedStream.listen(_onQueued);
    _pendingAttachmentsSub = _sync.pendingAttachmentsStream.listen(_onPendingAttachments);
    _eventSub = _sync.events.listen(_onEvent);
    _uiReqSub = _sync.extensionUiRequestStream.listen(_onExtensionUiRequest);
    // Plan/111 — track session history truncation state.
    _truncatedSub = _sync.truncatedStream.listen(_onTruncated);
    _roomsSub = _conn.roomsStream.listen((_) => _recompute());
    _statusSub = _conn.statusStream.listen(_onStatus);
    // Plan/145 — foreground refcount for the ledger tail healer (a 15s
    // cursor report while the chat is open; heals losses no further frame
    // would ever reveal, e.g. a blocked ask_user turn).
    _sync.setChatForeground(true);
    // ignore: discarded_futures
    _bootstrap();
  }

  // --- AppBar-facing getters (relay/connection queries, not message data) ---

  PeerRecord? get activePeer => _activePeer;

  RoomInfo? get activeRoom {
    final epk = _activePeer?.remoteEpk;
    if (epk == null) return null;
    for (final r in _conn.roomsFor(epk)) {
      if (r.roomId == _activeRoomId) return r;
    }
    return null;
  }

  bool get isRoomLive {
    final epk = _activePeer?.remoteEpk;
    if (epk == null) return false;
    return _conn.isRoomLive(epk, _activeRoomId);
  }

  bool get isSleeping =>
      _runtime.connection == RuntimeConnection.sleeping ||
      _conn.status is StatusSleeping;

  /// Whole-turn working signal for the room THIS chat is viewing — the
  /// same mechanism as the Home dot. The relay broadcasts `meta.working`
  /// per-room (turn_start/turn_end), so switching to another chat never
  /// inherits the previous one's working state (previously `_working`
  /// was a single global flag that leaked across sessions).
  ///
  /// OR'd with the local SyncService signals for the CONNECTED session:
  /// `_working` is set optimistically on send (before the relay's
  /// turn_start round-trips) and `_streaming != null` keeps the pill blue
  /// during token flow — both are reset by [SyncService.activate] on a
  /// session switch, so they only ever refer to the current chat.
  bool get isWorking {
    final epk = _activePeer?.remoteEpk;
    final roomWorking = epk != null && _conn.isRoomWorking(epk, _activeRoomId);
    return roomWorking || _working || _streaming != null;
  }

  /// Plan/134 — `true` while THIS chat's room is blocked on a user-facing
  /// ctx.ui prompt (relay `meta.waiting_for_input`; pi 0.84.4
  /// ui_prompt_start/end). Relay-only signal (no local optimistic part —
  /// prompts originate on the Pi, never on the phone). Takes display
  /// priority over [isWorking]: the agent isn't computing, it's waiting
  /// for the human. When the prompt is a pi-ask flow the answer sheet
  /// already opens (plan/100/101) — the pill annotates, never duplicates.
  bool get isWaitingForInput {
    final epk = _activePeer?.remoteEpk;
    return epk != null && _conn.isRoomWaitingForInput(epk, _activeRoomId);
  }

  /// The id to `cancel` to stop the in-flight reply (the user message the
  /// agent is answering). Null when idle. Prefers the live streaming target,
  /// falls back to the SyncService's tracked turn id.
  String? get cancelTargetId =>
      _streaming?.inReplyTo ??
      _sync.workingReplyTo ??
      (isWorking ? 'working' : null);

  List<QueuedMsg> get queuedMessages => _queuedMessages;

  /// Plan/189 — attachments the Pi has not accepted, waiting in the composer.
  List<PendingAttachment> get pendingAttachments => _pendingAttachments;

  /// Plan/189 — drop a parked attachment for good (the X on its row).
  void discardPendingAttachment(String id) {
    unawaited(_sync.discardPendingAttachment(id));
  }

  /// Plan/189 — send a parked attachment again now (the retry on its row).
  void retryPendingAttachment(String id) {
    unawaited(_sync.retryPendingAttachment(id));
  }
  String? get queuedText =>
      _queuedMessages.isEmpty ? null : _queuedMessages.first.text;

  /// Plan/145 — delivery-ledger telemetry for the session-info dialog
  /// (gap/dup/replay counters of the active room's frame stream).
  Map<String, int> get ledgerStats => _sync.ledgerStats;

  void queueMessage(String text) {
    unawaited(_sync.queueMessage(text));
  }

  void setQueuedMessage(String text) => queueMessage(text);

  void clearQueuedMessage([String? id]) {
    unawaited(_sync.clearQueuedMessage(id));
  }

  void clearQueuedMessages() {
    unawaited(_sync.clearQueuedMessages());
  }

  // ---------------------------------------------------------------------------

  Future<void> _bootstrap() async {
    final epk = _prefs.selectedPeerEpk;
    final roomId = _prefs.selectedRoomId ?? 'main';
    if (epk == null) {
      _bootstrapping = false;
      emit(const ChatNoPeer());
      return;
    }
    final peer = await _storage.loadPeer(epk);
    if (_disposed) return;
    if (peer == null) {
      _bootstrapping = false;
      emit(const ChatNoPeer());
      return;
    }
    final sessionPeer = peer.copyWith(roomId: roomId);
    _activePeer = sessionPeer;
    _activeRoomId = roomId;

    // Bind transport before the singleton writer. Otherwise a same-peer room
    // switch can briefly accept old-room frames while SyncService already
    // writes to the new room.
    _conn.switchRoom(roomId);
    if (_conn.activePeer?.remoteEpk != sessionPeer.remoteEpk) {
      await _conn.switchTo(sessionPeer);
      if (_disposed) return;
      _conn.switchRoom(roomId);
    }

    // Bind the writer + watch the DB for this (peer, room).
    await _sync.activate(epk, roomId);
    if (_disposed) return;
    // Plan/188 — single chokepoint shared by Home tap, tablet two-pane
    // selection, notification deep links, and share-to-chat (unlike
    // SyncService._onlineActivated, which also runs on cold start).
    _read.markOpened(epk, roomId);
    // Plan/32f — now that the writer owns THIS session (activate reset the
    // turn state on a switch, or kept it when re-entering the same session),
    // seed the in-memory streaming/working from it. Doing this here instead of
    // the constructor avoids inheriting the previous chat's bubble/pill.
    _streaming = _sync.streaming;
    _working = _sync.isWorking;
    _queuedMessages = _sync.queuedMessages;
    // Plan/189 — seeded after activate() for the same reason: it is this
    // session's list, not the previous chat's.
    _pendingAttachments = _sync.pendingAttachments;
    _msgsSub = _read.watchMessages(epk, roomId).listen(_onMessages);
    _runtimeSub = _read.watchRuntime(epk, roomId).listen(_onRuntime);

    // Plan/149 — opening the chat marks the session read. The initial
    // watchMessages snapshot then re-marks to the newest seq below (it
    // fires immediately after listen), covering the "opened an already-
    // caught-up session" case in one path.

    _bootstrapping = false;
    _sync.requestSync();
    _recompute();
  }

  void _onMessages(List<MessageRecord> rows) {
    _messages = [for (final r in rows) r.toChatMessage()];
    // Plan/149 — the chat is on screen: everything delivered up to the
    // newest row counts as read (marker only ever moves forward; older
    // backward-paged rows can't un-read newer ones). PR #71 review: gated
    // on [_chatVisible] — a backgrounded app must not burn unread for
    // keep-alive deliveries the user hasn't seen.
    final epk = _activePeer?.remoteEpk;
    if (rows.isNotEmpty) {
      _newestSeq = rows.reduce((a, b) => a.seq >= b.seq ? a : b).seq;
      if (_chatVisible && epk != null) {
        _read.markReadUpTo(epk, _activeRoomId, _newestSeq!);
      }
    }
    _recompute();
  }

  /// Plan/149 (PR #71 review) — app-lifecycle hook, forwarded by the
  /// chat page's WidgetsBindingObserver. Returning to the foreground
  /// re-marks the session read up to everything delivered while invisible
  /// — the user is looking at the transcript again.
  void onAppLifecycleStateChanged(AppLifecycleState state) {
    _chatVisible = state == AppLifecycleState.resumed ||
        state == AppLifecycleState.inactive;
    if (_chatVisible && !_disposed) {
      final epk = _activePeer?.remoteEpk;
      final newest = _newestSeq;
      if (epk != null && newest != null) {
        _read.markReadUpTo(epk, _activeRoomId, newest);
      }
    }
  }

  /// Debounce for the ask-recovery card: the waiting meta and the sheet
  /// frame land ~1s apart, so the card stays hidden for [askRecoveryDelay]
  /// before we conclude the sheet is lost. Also re-armed as a one-shot timer
  /// so the card appears without any further state change (nothing else
  /// fires while the agent sits blocked in the tool).
  static const Duration askRecoveryDelay = Duration(seconds: 3);
  Timer? _askRecoveryTimer;

  /// Plan/145 — first moment the room was seen waiting-for-input WITHOUT an
  /// open sheet while online. Null whenever the trio breaks (sheet open /
  /// not waiting / offline) so a fresh loss window re-arms the debounce.
  DateTime? _waitingNoSheetSince;

  /// Plan/145 — state-driven ask recovery. The card keys off the durable
  /// `waiting_for_input` room meta — the channel that survives every frame
  /// loss — instead of a pending ask_user ToolEvent in the local DB
  /// (plan/137's event-derived condition). The tool-start frame and the
  /// sheet frame leave the Pi milliseconds apart, so one socket flap kills
  /// BOTH: pill on, no sheet, no ToolEvent in the DB, and the blocked turn
  /// never reaches run_done — no heuristic healer ever fired (the
  /// 2026-10-21 screenshot deadlock). The room meta is replayed on every
  /// announce, so this condition is reconstructible from durable state alone.
  ///
  /// The card offers Retry (ledger report + full sync, so the bridge
  /// replays the flow / the journal replays the sheet frame) and Cancel
  /// (aborts the blocked turn, releasing queued steering). For a FOREIGN
  /// (non-ask) prompt the same card is still correct: Pi waits on a desktop
  /// dialog, and Cancel is the working remote escape hatch.
  void _trackAskRecovery() {
    final active = isWaitingForInput &&
        _sync.currentExtensionUiRequest == null &&
        _runtime.connection == RuntimeConnection.online;
    if (active) {
      final since = _waitingNoSheetSince ??= DateTime.now();
      // Arm the one-shot recompute only while the card is still pending.
      // Re-arming AFTER it fired would turn into a 3s heartbeat whose pending
      // timer then occupies the slot across an idle window, shifting the next
      // window's debounce (PR #59 review #1, state-driven edition).
      if (DateTime.now().difference(since) < askRecoveryDelay) {
        _askRecoveryTimer ??= Timer(askRecoveryDelay, () {
          _askRecoveryTimer = null;
          _recompute();
        });
      }
    } else {
      _waitingNoSheetSince = null;
      _askRecoveryTimer?.cancel();
      _askRecoveryTimer = null;
    }
  }

  /// `true` when the room has been waiting-for-input WITHOUT a rendered
  /// sheet for longer than [askRecoveryDelay] (see [_trackAskRecovery]).
  bool get _needsAskRecovery {
    final since = _waitingNoSheetSince;
    return since != null &&
        DateTime.now().difference(since) >= askRecoveryDelay;
  }

  void _onStreaming(StreamingMessage? s) {
    _streaming = s;
    _recompute();
  }

  void _onWorking(bool working) {
    _working = working;
    _recompute();
  }

  void _onQueued(List<QueuedMsg> messages) {
    _queuedMessages = messages;
    _recompute();
  }

  void _onPendingAttachments(List<PendingAttachment> pending) {
    _pendingAttachments = pending;
    _recompute();
  }

  /// Plan/32g — `true` once a real runtime (connection/presence) has been read
  /// from the box. Until then the AppBar trusts the `initialOnline` hint Home
  /// passed (the tile's live state) so the status dot doesn't flash
  /// "reconnecting" on the default runtime before the first read.
  bool get connectionResolved => _connectionResolved;
  bool _connectionResolved = false;

  void _onRuntime(RuntimeRecord r) {
    _runtime = r;
    _connectionResolved = true;
    _recompute();
  }

  void _onStatus(ConnectionStatus s) {
    final wasOnline = _lastStatus is StatusOnline;
    final nowOnline = s is StatusOnline;
    _lastStatus = s;
    // Auto re-sync on a fresh online edge so the chat catches up.
    if (nowOnline && !wasOnline) {
      // WS retry can snap ConnectionManager to a stale cwd — re-align
      // before SessionSync so history + sends target THIS chat.
      if (_conn.activeRoomId != _activeRoomId) {
        _conn.switchRoom(_activeRoomId);
      }
      _sync.requestSync();
    }
    _recompute();
  }

  void _onEvent(SessionEvent e) {
    if (e is PairingRevoked) {
      _pairingRevoked = true;
    } else if (e is PeerWentOffline) {
      _peerOfflineReason = e.rawReason;
    }
    _recompute();
  }

  // Plan/111 — truncation state changed (more history available).
  void _onTruncated(bool truncated) {
    _truncated = truncated;
    _recompute();
  }

  /// Plan/100/129 — extension_ui_request changed. The request itself is the
  /// SyncService's durable SSOT (read live in [_compose]); here we only react
  /// to submit-result feedback so the modal can show a retry message:
  ///  - a warning/error `notify` matching the open request → surface its
  ///    message (the flow stays open for retry),
  ///  - a completed/info `notify` that RESOLVES the open flow (the SyncService
  ///    drops the current request), or any new interactive request → clear
  ///    the error. A stand-alone notify for some OTHER flow is ignored, so it
  ///    can't hide this flow's rejection reason.
  void _onExtensionUiRequest(ExtensionUiRequest req) {
    if (req.method == ExtensionUiMethod.notify) {
      final isWarning =
          req.notifyType == 'warning' || req.notifyType == 'error';
      if (isWarning) {
        final current = _sync.currentExtensionUiRequest;
        if (current != null && req.id == current.id) {
          _pendingUiError = (req.message?.isNotEmpty ?? false)
              ? req.message
              : 'Answer was not accepted.';
        }
      } else {
        // Only clear the error when the open flow actually resolved — i.e.
        // the SyncService dropped the current request. A stand-alone notify
        // for another flow leaves the current request untouched, so we must
        // not hide this flow's rejection reason (plan/129 review).
        if (_sync.currentExtensionUiRequest == null) {
          _pendingUiError = null;
        }
      }
    } else {
      _pendingUiError = null;
    }
    _recompute();
  }

  void _recompute() {
    if (_disposed) return;
    _trackAskRecovery();
    emit(_compose());
  }

  ChatState _compose() {
    // No "loading"/connecting screen — once a peer is selected we always
    // render ChatReady (empty until the DB/stream delivers rows) and just
    // replace it as updates arrive. The connecting/offline status is shown
    // inline (banner + presence dot via isOffline/peerPresence), never as a
    // full-screen spinner, so entering the chat doesn't flicker.
    if (_activePeer == null) {
      return _bootstrapping
          ? const ChatReady(messages: [])
          : const ChatNoPeer();
    }
    final isOnline = _runtime.connection == RuntimeConnection.online;
    final isOffline = !isOnline;
    final peerPresence = _runtime.presence == RuntimePresence.alive
        ? const PresenceOnline() as PresenceState
        : const PresenceOffline(sinceTs: 0);

    // model + contextUsage are part of ChatReady's identity so a pure
    // room_meta flip (model_set / usage tick) rebuilds the AppBar and
    // composer hint. See ChatReady.model docs.
    final room = activeRoom;
    return ChatReady(
      messages: _messages,
      streaming: _streaming,
      isOffline: isOffline,
      pairingRevoked: _pairingRevoked,
      peerOfflineReason: _peerOfflineReason,
      peerPresence: peerPresence,
      isWorking: isWorking,
      isWaitingForInput: isWaitingForInput,
      model: room?.model,
      contextUsage: room?.contextUsage,
      queuedMessages: _queuedMessages,
      pendingUiRequest: _sync.currentExtensionUiRequest,
      pendingUiError: _pendingUiError,
      truncated: _truncated,
      askRecovery: _needsAskRecovery,
      pendingAttachments: _pendingAttachments,
    );
  }

  // --- Commands (writer = SyncService; lifecycle = ConnectionManager) ---

  Future<void> sendMessage(
    String text, {
    List<MessageImage>? images,
    ({String provider, String id})? model,
    UserMessageStreamingBehavior? streamingBehavior,
  }) =>
      _sync.sendMessage(
        text,
        images: images,
        // Plan/127 — the composer toggle passes the explicit choice while
        // working (steer | followUp). Callers that don't pass one get the
        // legacy auto-derive (steer while busy, else a normal turn).
        streamingBehavior: streamingBehavior ??
            (isWorking ? UserMessageStreamingBehavior.steer : null),
        model: model,
      );

  Future<void> cancel(String targetId) => _sync.cancel(targetId);

  /// Plan/137/144 — Retry on the ask-recovery card: re-report the ledger
  /// cursor (the Pi replays the lost sheet frame straight from its journal)
  /// AND force a fresh session_sync (the bridge replays any still-pending
  /// flow). Two independent healers — whichever path delivers first wins.
  void retryAskRecovery() {
    _sync.reportLedgerNow();
    _sync.requestSync();
  }

  Future<void> approveTool(String toolCallId, ApproveDecision decision) =>
      _sync.approveTool(toolCallId, decision);

  /// Plan/158 — fetch the bytes of an `agent_file_ref` from the Pi (chunked
  /// unicast, window = 1). Thin pass-through to the SyncService fetch loop;
  /// [onProgress] reports (received, total) for the bubble's progress bar.
  /// Throws typed [AgentFileFetchException]s the bubble can distinguish.
  Future<Uint8List> fetchAgentFile(
    String fileId, {
    void Function(int received, int total)? onProgress,
  }) => _sync.fetchAgentFile(fileId, onProgress: onProgress);

  // Plan/111 — load more history from the Pi (progressive limit increase).
  Future<void> loadMoreHistory() async {
    _sync.requestSync(loadMore: true);
  }

  /// Plan/100 — submit (or cancel) an interactive extension_ui_request.
  ///
  /// Does NOT clear the pending request optimistically: pi-ask may reject the
  /// answer (`invalid_answer`) without emitting `completed`, which would close
  /// the modal and leave the flow blocked on desktop (dead end). The modal stays
  /// open in a "submitting" state and closes only on the `completed` dismiss
  /// notify. A rejected answer surfaces as [_pendingUiError] for retry. We do
  /// clear any prior error here so a retry stops showing the old message.
  /// A send that never left the device (no live channel) errors immediately —
  /// no point spinning 25s toward the sheet's backstop.
  Future<void> respondExtensionUi(ExtensionUiResponse resp) async {
    _pendingUiError = null;
    _recompute();
    final sent = await _sync.respondExtensionUi(resp);
    if (!sent) {
      _pendingUiError = 'Not connected — check the link to Pi and retry.';
      _recompute();
    }
  }

  Future<void> clearActiveSession() async {
    _messages = const [];
    _streaming = null;
    _working = false;
    _queuedMessages = const [];
    _pendingAttachments = const [];
    _recompute();
    await _sync.clearActiveSession();
  }

  Future<void> reconnect() async {
    final peer = _activePeer;
    if (peer == null) return;
    _peerOfflineReason = null;
    // No connecting spinner — keep the current messages on screen and let the
    // status update inline as the connection comes back.
    _recompute();
    // Plan 114 (B) — forceReconnect resets the backoff and redials now,
    // instead of switchTo which (for the same peer while not Online) would
    // reconnect but leave the retry attempt counter climbing.
    await _conn.forceReconnect();
  }

  @override
  void dispose() {
    _disposed = true;
    _msgsSub?.cancel();
    _runtimeSub?.cancel();
    _streamingSub?.cancel();
    _workingSub?.cancel();
    _queuedSub?.cancel();
    _pendingAttachmentsSub?.cancel();
    _eventSub?.cancel();
    _uiReqSub?.cancel();
    _truncatedSub?.cancel();
    _roomsSub?.cancel();
    _statusSub?.cancel();
    _askRecoveryTimer?.cancel();
    // Plan/145 — release the tail-healer foreground refcount.
    _sync.setChatForeground(false);
    super.dispose();
  }
}
