// Plan/31 — SyncService: the SINGLE writer of the local SSOT.
//
// Consumes the channel (ConnectionManager status + PeerChannel
// serverMessages) and writes row-granular records to Hive (v2 boxes). The UI
// never touches this stream — it reads the DB via the read repositories.
//
// Streaming is the ONE exception to SSOT (#7): AgentChunk deltas are coalesced
// into an in-memory Stream<StreamingMessage?> and NEVER written to the DB; only
// the finalized message lands in the box on `agent_done`.

import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/local/records/message_record.dart';
import 'package:app/data/local/records/parked_attachment_record.dart';
import 'package:app/data/local/records/runtime_record.dart';
import 'package:app/data/local/records/session_index_record.dart';
import 'package:app/data/share/shared_text_inbox.dart';
import 'package:app/data/sync/sync_events.dart';
import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/data/transport/epk_encoding.dart';
import 'package:app/data/transport/stream_probe.dart';
import 'package:app/domain/contracts/service.dart';
import 'package:app/domain/session_state.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/protocol/uuid7.dart';
import 'package:flutter/foundation.dart';

// ---------------------------------------------------------------------------
// Plan/158 — agent_file chunked fetch state (window = 1)
// ---------------------------------------------------------------------------

/// Per-chunk watchdog before the same offset is re-requested.
const Duration _agentFileChunkTimeout = Duration(seconds: 10);

/// Delay before re-sending after a `busy` rejection.
const Duration _agentFileBusyDelay = Duration(milliseconds: 1500);

/// Silent-chunk-loss budget: the same offset is re-asked at most this many
/// request rounds before the fetch gives up.
const int _agentFileMaxAttempts = 3;

/// `busy` auto-retry budget: one automatic re-ask, then surface to the UI.
const int _agentFileMaxBusyRetries = 1;

/// One in-flight `agent_file_fetch` transfer. Bytes accumulate in memory
/// only — plan/158 keeps base64 out of the persisted history; the caller
/// holds the result for the viewer / Save / Share call.
class _AgentFileFetch {
  final String fileId;
  final Completer<Uint8List> completer = Completer<Uint8List>();
  final BytesBuilder received = BytesBuilder(copy: false);
  int offset = 0;
  int total = 0;
  int attempts = 0;
  int busyRetries = 0;
  Timer? watchdog;
  void Function(int received, int total)? onProgress;
  _AgentFileFetch(this.fileId);
}

class SyncService extends Service {
  final ConnectionManager _conn;
  final LocalBoxes _boxes;

  StreamSubscription<ConnectionStatus>? _connSub;
  StreamSubscription<ServerMessage>? _msgSub;
  StreamSubscription<Map<String, List<RoomInfo>>>? _roomsSub;
  StreamSubscription<Map<String, PresenceState>>? _presenceSub;
  StreamSubscription<RouteErrorEvent>? _routeErrorSub;

  // Active session being written (follows ConnectionManager).
  String? _activeEpk;
  String _activeRoomId = 'main';

  // In-memory dedupe + ordering for the active session's msgs box. Rebuilt on
  // [activate]. Key = `<role>:<id>` so a user msg and the assistant reply that
  // shares its id don't collide.
  final Map<String, int> _idToSeq = {};
  int _nextSeq = 0;
  bool _indexLoaded = false;

  // Serialise box mutations so concurrent async writes stay ordered.
  Future<void> _writeChain = Future<void>.value();

  // Streaming — in-memory only (#7).
  final StringBuffer _chunkBuffer = StringBuffer();
  String _chunkReplyTo = '';
  Timer? _flushTimer;
  StreamingMessage? _streaming;

  /// Plan/172 — reply START of the text segment being streamed: the Pi's
  /// assistant-message timestamp (`agent_chunk.ts`) when the frame carries
  /// one, else the first chunk's arrival. One segment is one LLM message (a
  /// tool boundary / `agent_done` closes it in [_finalizeSegment]), so the
  /// value is constant within it. Null while nothing is streaming.
  DateTime? _segStart;
  final StreamController<StreamingMessage?> _streamingController =
      StreamController<StreamingMessage?>.broadcast();

  final StreamController<SessionEvent> _eventController =
      StreamController<SessionEvent>.broadcast();

  // Plan/100 — transient interactive extension prompts (ask_user via pi-ask).
  // Never persisted (live UI requests, not chat history); surfaced to the
  // ChatViewModel, which opens a full-screen modal.
  final StreamController<ExtensionUiRequest> _extensionUiController =
      StreamController<ExtensionUiRequest>.broadcast();

  // Plan/129 — durable current extension_ui_request (ask_user) for the active
  // session. The stream above is broadcast: an event fired with no
  // ChatViewModel mounted (app backgrounded, cold-start still on Home, or a
  // session_sync replay mid-reconnect) hits no listener and is lost. Holding
  // the current value here makes it the SSOT the ChatViewModel reads in its
  // `_compose`, so a request that arrived while no listener existed still
  // surfaces when the chat next opens.
  ExtensionUiRequest? _currentExtensionUiRequest;

  /// Plan/170 — stale-badge self-heal hook. Fired when a newest-page
  /// session_sync settled (eos + grace) with NO pending interactive request
  /// in the active room: any pending-ask badge claiming this room is asking
  /// is stale (the clear frame was missed while detached). Wired in main()
  /// to PendingAskNotifications.clearRoom; a callback (not a constructor
  /// dep) so the sync core stays notification-agnostic.
  void Function(String epk, String roomId)? onSyncSettledWithoutAsk;
  Timer? _askBadgeHealTimer;

  /// PR #49 review — ids of extension_ui_request flows this process has seen
  /// RESOLVED (a terminal `notify`, PR #50 review 1: recorded even when it
  /// matches no open sheet). A non-notify request whose id is in this set is
  /// a stale replay (out-of-order duplicate of a completed flow) and must
  /// not resurrect its sheet. Superseding does NOT add here (PR #50 review
  /// 2: a replaced flow can still be pending on the bridge and must stay
  /// presentable/answerable once the newer one closes). Bounded LRU; flow
  /// ids are unique per flow (the pi-ask contract), so an eviction can only
  /// ever re-admit an id.
  static const int _resolvedExtensionUiCap = 256;
  final Queue<String> _resolvedExtensionUiIds = Queue<String>();
  final Set<String> _resolvedExtensionUiIdSet = <String>{};

  void _markExtensionUiResolved(String id) {
    if (id.isEmpty) return;
    if (_resolvedExtensionUiIdSet.contains(id)) return;
    if (_resolvedExtensionUiIds.length >= _resolvedExtensionUiCap) {
      _resolvedExtensionUiIdSet.remove(_resolvedExtensionUiIds.removeFirst());
    }
    _resolvedExtensionUiIds.addLast(id);
    _resolvedExtensionUiIdSet.add(id);
  }

  bool _isExtensionUiResolved(String id) =>
      id.isNotEmpty && _resolvedExtensionUiIdSet.contains(id);

  List<QueuedMsg> _queuedMessages = const [];
  final StreamController<List<QueuedMsg>> _queuedController =
      StreamController<List<QueuedMsg>>.broadcast();

  bool _pendingSyncRequest = false;
  Timer? _syncDebounce;

  // Plan/111 — track whether session history is truncated (server has more
  // messages than returned). Streamed to ChatViewModel for "Load more" UI.
  bool _truncated = false;
  final StreamController<bool> _truncatedController =
      StreamController<bool>.broadcast();
  // Plan/128 — backward paging via cursor. `_nextBefore` threads the server's
  // `next_before`; loadMore sends it as `before` to fetch the next older page.
  // `_truncated` (mirrored from the server's `has_more`) gates the UI affordance.
  static const int _loadMorePageSize = 500;
  String? _nextBefore;

  // Whether the active session's agent is currently producing a reply. Spans
  // the WHOLE turn (send/echo → agent_done), not just the token-streaming
  // window — restoring the old broad "working" signal. Mirrored into the
  // session index (durable, for Home) and exposed in-memory (for the chat
  // pill, no box-key matching needed).
  bool _working = false;
  bool _sawRemoteWorking = false;
  // Id of the user message the in-flight reply is answering — the `cancel`
  // target while working. Null when idle.
  String? _workingReplyTo;
  final StreamController<bool> _workingController =
      StreamController<bool>.broadcast();

  // Reconciliation fallback (2026-08-22): cumulative AgentChunk deltas for
  // the turn identified by [_reconcileTurnId] — mirrors the Pi extension's
  // per-turn `_turnText` accumulator that now rides on `agent_done.text`.
  // Counted at chunk ARRIVAL (single place — never double-counted by the
  // 16ms flush or a tool-boundary finalize). Used only to heal a lost TAIL:
  // if the server's cumulative text is a strict prefix-extension of what we
  // streamed, the missing suffix is appended as an assistant row. Any other
  // divergence (shorter, non-prefix) is left alone — session_sync owns
  // full healing.
  String? _reconcileTurnId;
  String _reconcileStreamedText = '';

  // Plan/32 safety net — if the relay never echoes a sent message back, the
  // optimistic `pending:true` bubble would spin forever. After this window we
  // remove the bubble SILENTLY (no "failed" state, no spinner). The real fix
  // lives in the relay; this is the app-side backstop. Per-message (`id`)
  // timers are armed only when a send is actually attempted online, and
  // cancelled on echo, user-cancel, session switch, and dispose.
  final Duration pendingSendTimeout;

  /// Plan/189 — pause between "the turn ended" and a parked attachment
  /// leaving as the next message. The Pi is still closing its run when
  /// `agent_done` reaches the phone (its follow-ups drain in that moment), so
  /// a message sent inside the pause would be queued into the run that is
  /// ending instead of opening the next one. Injectable for tests, like
  /// [pendingSendTimeout].
  final Duration parkedSendDelay;

  /// Plan/189 review, F5 — where text the Pi returned on Stop goes back to:
  /// the composer. The inbox a shared text uses (plan/104). The composer
  /// takes it when it is empty and adds it on a new line when it has text.
  /// Null in tests that do not look at it.
  final SharedTextInbox? composerText;

  /// Plan/128 step 6 — optional on-device retention cap (rows/session).
  /// Default off (null): the box grows without bound (history is durable +
  /// append-only). When set (>0), each history merge trims the OLDEST rows
  /// (by ts; seq isn't chronological under backward paging) once the box
  /// exceeds cap+headroom, bounding storage for very long sessions. Resolved
  /// from `REMOTE_PI_LOCAL_HISTORY_MAX` at the wiring site
  /// (config/dependencies.dart). See plan/128 step 6.
  final int? localHistoryMax;

  /// Strategy fix (2026-08-21) — a session_sync reply can be silently
  /// DROPPED by the relay when the PC reconnects mid-request ("dest not
  /// found"); the app then sat on its stale cache forever. Every request is
  /// tracked by id and re-sent after [syncRetryDelay] until its terminal
  /// (eos) reply lands or attempts run out. History merges are idempotent
  /// (dedup by `<role>:<id>`), so duplicate replies are harmless.
  final Duration syncRetryDelay;

  static const int _syncRetryMax = 3;

  /// Safety valve for auto gap-fill: 20 pages × 500 = 10k events per
  /// catch-up chain before the manual "Load more" tile takes over.
  static const int _gapFillMaxPages = 20;
  int _gapFillPages = 0;
  final Map<String, _PendingSyncRequest> _pendingSyncs = {};
  Timer? _syncRetryTimer;

  final Map<String, Timer> _pendingSendTimers = {};

  /// Plan/189 — attachment sends waiting for the Pi's echo, by message id.
  /// A text send that gets no echo is dropped after [pendingSendTimeout]
  /// (plan/32); an attachment is handed back to the composer instead, and
  /// this is what it is handed back from. Survives a session switch (each
  /// entry knows its own session), so the row can be reaped on return.
  final Map<String, _AttachmentSend> _attachmentSends = {};

  /// Plan/189 — parked attachment sends (the Pi has not accepted them), per
  /// session key, oldest first. They survive a session switch and
  /// backgrounding in this map, and an app kill in the durable
  /// `parked_attachments` box: every park is written there and [activate]
  /// reads them back. A send that was on the wire when the app died is still
  /// parked again from its pending row by [_reapPendingRow] (first image).
  final Map<String, List<_AttachmentSend>> _parkedAttachments = {};

  /// Plan/189 — the order given to the last park written to the durable box.
  /// Rises with the clock and never repeats inside a process.
  int _parkOrder = 0;
  Timer? _turnEndSendTimer;
  final StreamController<List<PendingAttachment>> _pendingAttachmentsController =
      StreamController<List<PendingAttachment>>.broadcast();

  /// Plan/189 — the reason shown for a send the Pi never answered.
  static const String _noConfirmationDetail = 'Pi did not confirm the send.';

  /// Plan/189 — the reason shown when the user stopped the turn an
  /// attachment was queued for.
  static const String _turnStoppedDetail = 'The turn was stopped.';

  /// Plan/189 — the reason shown for an attachment the Pi took back when the
  /// user stopped: it was queued behind the turn and never started.
  static const String _stoppedBeforeRunDetail =
      'Stopped before it ran. Send it again when you are ready.';

  // ── Plan/145 — delivery ledger (active room) ─────────────────────────────
  //
  // The pi-extension stamps every owner-bound broadcast frame with
  // `(ledgerEpoch, ledgerSeq)` (per-room monotone; epoch == the Pi's
  // session_started_at). The gate applies stamped frames STRICTLY in order:
  //   - seq <= contig      → replay/dup → drop (counted)
  //   - seq == contig + 1  → apply, advance, drain newly-contiguous held frames
  //   - seq >  contig + 1  → hold (bounded map) + report our cursor; the Pi's
  //     journal replay re-delivers the hole — including this frame, so a held
  //     frame needs no separate re-request.
  // A held frame that outlives [_ledgerHoldEscapeAfter] is applied anyway
  // (skipping the hole) and a full session_sync is requested: a frozen chat
  // is worse than a momentarily missing chunk, and the sync merge heals rows.
  //
  // Unstamped frames (unicast query answers, pre-145 extensions) bypass the
  // gate entirely — a mixed old/new deployment degrades to the pre-145
  // heuristic healers instead of false gap alarms.
  //
  // In-memory only, reset on activate(): a process restart re-baselines from
  // the first stamped frame (adopt seq-1) or the next session_history's
  // currentSeq — no persisted cursor that could lie about a dead epoch.
  static const int _ledgerHeldCap = 64;
  static const Duration _defaultLedgerHoldEscapeAfter = Duration(seconds: 5);
  static const Duration _defaultLedgerTailReportEvery = Duration(seconds: 15);
  static const Duration _ledgerReportMinSpacing = Duration(seconds: 1);

  /// Injectable for tests (same seam as [syncRetryDelay]).
  final Duration ledgerHoldEscapeAfter;
  final Duration ledgerTailReportEvery;

  int? _ledgerEpoch;
  int _ledgerContig = 0;

  /// Plan/145 (verification round) — cursor persisted in the runtime box at
  /// safe points; loaded per room in [_loadIndex]. Same-epoch resume keeps a
  /// mid-stream hole DETECTABLE after a process death (the (b1) loss).
  int? _persistedLedgerEpoch;
  int _persistedLedgerContig = 0;

  /// Plan/145 (review) — the ledger gate stays CLOSED until [_loadIndex] has
  /// read the durable cursor for the active room. Stamped frames arriving
  /// earlier (the message subscription can go live before activation
  /// finishes) queue here and replay in arrival order once the cursor is
  /// known — otherwise the gate's adopt branch runs on an empty baseline
  /// and silently skips the very gap the saved cursor should have detected.
  bool _ledgerReady = false;
  final List<ServerMessage> _preLedgerQueue = [];
  static const int _preLedgerQueueCap = 512;
  int? _lastPersistedLedgerEpoch;
  int _lastPersistedLedgerContig = -1;

  final Map<int, ServerMessage> _ledgerHeld = {};
  Timer? _ledgerHoldTimer;
  Timer? _ledgerTailTimer;
  DateTime _lastLedgerReport = DateTime.fromMillisecondsSinceEpoch(0);
  // Refcounted (chat open/leave can overlap during navigation transitions).
  int _chatForegroundCount = 0;

  // Telemetry (plan/145 G3) — surfaced via [ledgerStats] on the debug UI, so
  // the next "response swallowed" report comes with evidence, not riddles.
  int ledgerFramesStamped = 0;
  int ledgerDupsDropped = 0;
  int ledgerGapsDetected = 0;
  int ledgerHeldApplied = 0;
  int ledgerHeldDropped = 0;
  int ledgerHoldEscapes = 0;
  int ledgerReportsSent = 0;
  int ledgerSyncNeeded = 0;

  /// Plan/145 telemetry snapshot for the session-info dialog.
  Map<String, int> get ledgerStats => {
    'stamped': ledgerFramesStamped,
    'dupsDropped': ledgerDupsDropped,
    'gapsDetected': ledgerGapsDetected,
    'heldApplied': ledgerHeldApplied,
    'heldDropped': ledgerHeldDropped,
    'holdEscapes': ledgerHoldEscapes,
    'reportsSent': ledgerReportsSent,
    'syncNeeded': ledgerSyncNeeded,
  };

  /// Test seams: the current ledger cursor (null epoch = no stamped frame
  /// seen yet) and the held-frame count.
  int? get ledgerEpoch => _ledgerEpoch;
  int get ledgerContig => _ledgerContig;
  int get ledgerHeldCount => _ledgerHeld.length;

  /// Test seams (plan/145 review): activation-race queue visibility.
  bool get ledgerReady => _ledgerReady;
  int get preLedgerQueueLength => _preLedgerQueue.length;

  /// Test seam (plan/145 review): simulates the pre-/post-activation ledger
  /// window; setting true flushes the pre-activation queue like [_loadIndex].
  @visibleForTesting
  set ledgerReadyForTest(bool v) {
    _ledgerReady = v;
    if (v) _flushPreLedgerQueue();
  }

  void _resetLedger() {
    _ledgerEpoch = null;
    _ledgerContig = 0;
    // Persisted cursor for the room we are LEAVING — stale until
    // _loadIndex reloads the incoming room's value.
    _persistedLedgerEpoch = null;
    _persistedLedgerContig = 0;
    _lastPersistedLedgerEpoch = null;
    _lastPersistedLedgerContig = -1;
    // Closed again until the incoming room's _loadIndex finishes.
    _ledgerReady = false;
    if (_preLedgerQueue.isNotEmpty) {
      ledgerHeldDropped += _preLedgerQueue.length;
      _preLedgerQueue.clear();
    }
    if (_ledgerHeld.isNotEmpty) {
      ledgerHeldDropped += _ledgerHeld.length;
      _ledgerHeld.clear();
    }
    _ledgerHoldTimer?.cancel();
    _ledgerHoldTimer = null;
  }

  /// Plan/145 — the apply gate for stamped frames. True when [msg] is the
  /// next in-order frame and the caller should apply it; false when the frame
  /// was dropped (duplicate) or held behind a gap.
  bool _ledgerGate(ServerMessage msg) {
    final seq = msg.ledgerSeq!;
    final epoch = msg.ledgerEpoch!;
    if (_ledgerEpoch != epoch) {
      // Epoch moved (Pi restart / session reset) — or the very first stamped
      // frame for this room (null baseline): adopt `seq - 1` as the cursor
      // and let this frame apply. Held frames from the old epoch can never
      // fill correctly — drop them.
      //
      // Plan/145 (verification round) — cold start: when the persisted
      // cursor is from the SAME epoch, the process died mid-stream and
      // RESUMES from it instead of adopting seq-1. Adopting here silently
      // skipped everything between death and this frame — the (b1) loss:
      // the hole was never detected, so no report/replay ever fired.
      // Resuming keeps the hole a GAP: hold → report → journal replay.
      _ledgerEpoch = epoch;
      _ledgerContig =
          _persistedLedgerEpoch == epoch ? _persistedLedgerContig : seq - 1;
      if (_ledgerHeld.isNotEmpty) {
        ledgerHeldDropped += _ledgerHeld.length;
        _ledgerHeld.clear();
      }
      _ledgerHoldTimer?.cancel();
      _ledgerHoldTimer = null;
    }
    if (seq <= _ledgerContig) {
      // Duplicate (journal/mailbox replay of an applied frame). Stronger than
      // the id-LRU in PlainPeerChannel: also covers id-less frames
      // (agent_chunk).
      ledgerDupsDropped++;
      return false;
    }
    if (seq > _ledgerContig + 1) {
      // Gap. Hold and report; the Pi replays the missing range in order.
      ledgerGapsDetected++;
      debugPrint(
        '[ledger] gap: cursor=$_ledgerContig, got seq=$seq — holding + reporting',
      );
      if (_ledgerHeld.length < _ledgerHeldCap) {
        _ledgerHeld[seq] = msg;
        _armLedgerHoldTimer();
      } else {
        ledgerHeldDropped++;
      }
      _reportLedgerSeq();
      return false;
    }
    _ledgerContig = seq;
    return true;
  }

  /// Apply held frames that became contiguous. Runs after every applied
  /// stamped frame and after a history re-baseline.
  ///
  /// Plan/145 (review): NEVER persists the durable cursor. This method runs
  /// after every stamped agent_chunk, and chunk text lives only in
  /// `_streaming`/`_chunkBuf` until finalization — persisting here (even
  /// only when frames drained) would let a process death restore a cursor
  /// past text that never reached the message box and suppress its replay.
  /// The in-memory cursor may run ahead; the durable one only moves at real
  /// safe points (agent_done, hold escape, history baseline).
  void _drainLedgerHeld() {
    while (true) {
      final next = _ledgerHeld.remove(_ledgerContig + 1);
      if (next == null) break;
      ledgerHeldApplied++;
      _onServerMessage(next); // in-order now; its tail recurses the drain
    }
    if (_ledgerHeld.isEmpty) {
      _ledgerHoldTimer?.cancel();
      _ledgerHoldTimer = null;
    }
  }

  void _armLedgerHoldTimer() {
    _ledgerHoldTimer ??= Timer(ledgerHoldEscapeAfter, _ledgerHoldEscape);
  }

  /// The replay never came (report lost, journal overflowed before answering,
  /// ...). Apply the held frames in seq order — skipping the hole — and let a
  /// full session_sync heal the rows. A frozen chat is worse than a skipped
  /// chunk.
  void _ledgerHoldEscape() {
    _ledgerHoldTimer = null;
    if (_ledgerHeld.isEmpty) return;
    ledgerHoldEscapes++;
    final seqs = _ledgerHeld.keys.toList()..sort();
    final frames = [for (final s in seqs) _ledgerHeld.remove(s)!];
    debugPrint(
      '[ledger] hold escape: applying ${frames.length} held frames '
      '(hole before seq ${seqs.first})',
    );
    for (final frame in frames) {
      // Admit exactly this frame: the gate drops anything <= contig.
      _ledgerContig = frame.ledgerSeq! - 1;
      _onServerMessage(frame);
    }
    _persistLedgerCursor();
    requestSync();
  }

  /// Plan/145 (verification round) — durable cursor for THIS (epk, room),
  /// written at safe points only (agent_done, hold escape, history
  /// baseline): a process death mid-stream must not silently skip the
  /// un-persisted hole on restart (see the adopt branch in [_ledgerGate]).
  /// Per-frame writes were deliberately rejected; these points bound the
  /// replayable tail to a single turn.
  void _persistLedgerCursor() {
    final epoch = _ledgerEpoch;
    if (epoch == null) return;
    if (epoch == _lastPersistedLedgerEpoch &&
        _ledgerContig == _lastPersistedLedgerContig) {
      return;
    }
    _lastPersistedLedgerEpoch = epoch;
    _lastPersistedLedgerContig = _ledgerContig;
    final epk = _activeEpk;
    if (epk == null) return;
    final room = _activeRoomId;
    final contig = _ledgerContig;
    // ignore: discarded_futures
    _enqueue(() async {
      if (_activeEpk != epk || _activeRoomId != room) return;
      _boxes.runtimeBox().put(
        'ledger:${LocalBoxes.sessionKey(epk, room)}',
        {'epoch': epoch, 'contig': contig},
      );
    });
  }

  /// Report our ledger cursor to the Pi (→ journal replay of the missing
  /// range, or `sync_needed` when the ring no longer covers the gap).
  /// Throttled to [_ledgerReportMinSpacing] unless [force]: a chunk flood
  /// after a flap must not amplify into a report storm (the Pi additionally
  /// rate-limits its replay bursts per channel).
  void _reportLedgerSeq({bool force = false}) {
    final epoch = _ledgerEpoch;
    final ch = _conn.channel;
    if (epoch == null || ch == null) return;
    final now = DateTime.now();
    if (!force &&
        now.difference(_lastLedgerReport) < _ledgerReportMinSpacing) {
      return;
    }
    _lastLedgerReport = now;
    ledgerReportsSent++;
    unawaited(
      ch
          .send(ReportSeq(id: _newId(), seq: _ledgerContig, epoch: epoch))
          .catchError((Object _) {
            // Lost to a teardown race — the next gap/tail report re-sends.
          }),
    );
  }

  /// Plan/145 — public hook for the ask-recovery card's Retry: re-report NOW
  /// (the 1s throttle could otherwise delay the sheet replay visibly).
  void reportLedgerNow() => _reportLedgerSeq(force: true);

  /// Plan/145 — the tail healer: while a chat is open, re-report the cursor
  /// every [ledgerTailReportEvery]. This is the ONLY mechanism that heals a
  /// loss at the END of the stream: a blocked ask_user turn emits no further
  /// frame that could reveal the gap (the 2026-10-21 screenshot case).
  /// Refcounted — chat open/leave can overlap during navigation transitions.
  void setChatForeground(bool value) {
    _chatForegroundCount += value ? 1 : -1;
    if (_chatForegroundCount < 0) _chatForegroundCount = 0;
    if (value && _chatForegroundCount == 1) {
      _ledgerTailTimer ??= Timer.periodic(ledgerTailReportEvery, (_) {
        if (_conn.status is! StatusOnline) return;
        if (_ledgerEpoch == null) return;
        _reportLedgerSeq();
      });
    } else if (!value && _chatForegroundCount == 0) {
      _ledgerTailTimer?.cancel();
      _ledgerTailTimer = null;
    }
  }

  /// Plan/145 — re-baseline the cursor from a session_history snapshot. The
  /// snapshot covers every frame up to [SessionHistory.currentSeq], so the
  /// cursor jumps there and older held frames drop (the merge just delivered
  /// their content). See the stamping contract in protocol.dart.
  ///
  /// Returns true when the cursor advanced. The CALLER persists it — only
  /// after the snapshot rows actually landed (see the SessionHistory case):
  /// persisting here would let a crash in between restore a cursor that
  /// acknowledges history the message box never received, suppressing its
  /// replay.
  bool _ledgerBaselineFromHistory(SessionHistory h) {
    final current = h.currentSeq;
    if (current == null) return false; // pre-145 Pi
    if (_ledgerEpoch != h.sessionStartedAt) {
      _ledgerEpoch = h.sessionStartedAt;
      _ledgerContig = current;
      if (_ledgerHeld.isNotEmpty) {
        ledgerHeldDropped += _ledgerHeld.length;
        _ledgerHeld.clear();
      }
      return true;
    }
    if (current > _ledgerContig) {
      _ledgerContig = current;
      final stale = _ledgerHeld.keys.where((k) => k <= current).toList();
      for (final k in stale) {
        _ledgerHeld.remove(k);
        ledgerDupsDropped++;
      }
      _drainLedgerHeld();
      return true;
    }
    return false;
  }

  SyncService(
    this._conn,
    this._boxes, {
    this.pendingSendTimeout = const Duration(seconds: 20),
    this.parkedSendDelay = const Duration(milliseconds: 500),
    this.localHistoryMax,
    this.syncRetryDelay = const Duration(seconds: 6),
    this.ledgerHoldEscapeAfter = _defaultLedgerHoldEscapeAfter,
    this.ledgerTailReportEvery = _defaultLedgerTailReportEvery,
    this.agentFileChunkTimeout = _agentFileChunkTimeout,
    this.agentFileBusyDelay = _agentFileBusyDelay,
    this.composerText,
  }) {
    _connSub = _conn.statusStream.listen(_onStatus);
    _roomsSub = _conn.roomsStream.listen((_) {
      _writeRuntime();
      _syncTurnStateFromRoomMeta();
    });
    _presenceSub = _conn.presenceStream.listen((_) => _writeRuntime());
    // Plan/137 — the relay NACKed a destination we tried to reach: the
    // Pi behind the active room is gone right now. Fail every pending
    // steer visually (the ⚠ row explains why) instead of letting
    // `steering…` spin forever; the no-echo backstop keeps handling the
    // optimistic bubbles that never got an echo.
    _routeErrorSub = _conn.routeErrorStream.listen(_onRouteError);
    // Plan/139 G2 → plan/140 C — a run finished (run_done control frame, all
    // rooms) but the data-frame `agent_done` for OUR active room may have
    // been lost (socket flap mid-turn). A debounced re-sync heals any
    // missing tail regardless of WHY the frame was lost.
    _runDoneSub = _conn.runDoneStream.listen(_onRunDone);
    _onStatus(_conn.status); // replay current
  }

  // Plan/140 C — debounced re-sync after run_done (see constructor).
  StreamSubscription<RunDoneEvent>? _runDoneSub;
  Timer? _runDoneSyncDebounce;

  void _onRunDone(RunDoneEvent evt) {
    final activeEpk = _activeEpk;
    if (activeEpk == null) return;
    final matchesActive = evt.epk == activeEpk && evt.roomId == _activeRoomId;
    if (!matchesActive) return; // only the open chat self-heals
    _runDoneSyncDebounce?.cancel();
    _runDoneSyncDebounce = Timer(const Duration(milliseconds: 1500), () {
      _runDoneSyncDebounce = null;
      requestSync();
    });
  }

  // Plan/140 C — true while the active session is served by the keeper
  // (durable-history mirror): the chat shows a persistent "Pi offline"
  // banner. Cleared by ANY live frame (chunk / done).
  bool _piOffline = false;
  final _piOfflineController = StreamController<bool>.broadcast();
  bool get piOffline => _piOffline;
  Stream<bool> get piOfflineStream => _piOfflineController.stream;

  void _setPiOffline(bool value) {
    if (_piOffline == value) return;
    _piOffline = value;
    if (!_piOfflineController.isClosed) _piOfflineController.add(value);
  }

  // ---------------------------------------------------------------------------
  // Public surface (commands + in-memory streams)
  // ---------------------------------------------------------------------------

  StreamingMessage? get streaming => _streaming;
  Stream<StreamingMessage?> get streamingStream => _streamingController.stream;
  Stream<SessionEvent> get events => _eventController.stream;

  /// Plan/100 — stream of interactive extension_ui_request prompts (ask_user
  /// via pi-ask). Transient: not written to the DB; the ChatViewModel renders
  /// a full-screen modal and replies via [respondExtensionUi].
  Stream<ExtensionUiRequest> get extensionUiRequestStream =>
      _extensionUiController.stream;

  /// Plan/129 — the current pending ask_user request for the active session
  /// (null when none / after the flow resolved). Durable SSOT — see
  /// [_currentExtensionUiRequest].
  ExtensionUiRequest? get currentExtensionUiRequest =>
      _currentExtensionUiRequest;
  List<QueuedMsg> get queuedMessages => _queuedMessages;
  String? get queuedText =>
      _queuedMessages.isEmpty ? null : _queuedMessages.first.text;
  Stream<List<QueuedMsg>> get queuedStream => _queuedController.stream;

  /// Plan/189 — attachment sends of the active session that the Pi has not
  /// accepted, oldest first. They wait in the composer until they leave.
  List<PendingAttachment> get pendingAttachments => List.unmodifiable(
    _activeParked().map((send) => send.toDomain()),
  );

  /// Plan/189 — emits [pendingAttachments] whenever it changes, and on every
  /// session switch (with the new session's list).
  Stream<List<PendingAttachment>> get pendingAttachmentsStream =>
      _pendingAttachmentsController.stream;

  /// Plan/189 — drop a parked attachment for good (the X on its row).
  Future<void> discardPendingAttachment(String id) async {
    _discardParked(id);
  }

  /// Plan/189 — send a parked attachment again now (the retry on its row).
  /// A no-op for an id the active session does not hold.
  Future<void> retryPendingAttachment(String id) async {
    for (final parked in _activeParked().toList()) {
      if (parked.id == id) return _sendParked(parked);
    }
  }

  /// True while the active session's agent is producing a reply (whole turn).
  bool get isWorking => _working;
  Stream<bool> get workingStream => _workingController.stream;

  /// `cancel` target for the in-flight reply (null when idle).
  String? get workingReplyTo => _workingReplyTo;

  // Plan/111 — session history truncation state and "load more" support.
  bool get truncated => _truncated;
  Stream<bool> get truncatedStream => _truncatedController.stream;

  String? get activeEpk => _activeEpk;
  String get activeRoomId => _activeRoomId;

  /// Bind the writer to a (peer, room). Opens the box and rebuilds the
  /// dedupe/seq index from it. Called by the chat when it mounts / switches
  /// rooms; also adopted automatically on the first StatusOnline.
  Future<void> activate(String epk, String roomId) async {
    final room = roomId.isEmpty ? 'main' : roomId;
    if (_activeEpk == epk && _activeRoomId == room && _indexLoaded) return;
    // Genuine session switch: drop the in-memory turn state so the
    // PREVIOUS session's streaming buffer + whole-turn working flag can't
    // bleed into the next chat (the bug where chat 2 looked "working"
    // because chat 1 was mid-turn). We deliberately do NOT clear the
    // durable session index — the previous room may still be running on
    // the Pi, and Home keeps showing it via the relay's per-room
    // `meta.working` broadcast.
    _resetTurnState();
    // Plan/111 — reset truncation state on session switch.
    if (_truncated) {
      _truncated = false;
      _truncatedController.add(false);
    }
    _nextBefore = null;
    // Session switch: prior pending syncs belong to the old transcript.
    _pendingSyncs.clear();
    _gapFillPages = 0;
    _cancelSyncRetryTimer();
    // Plan/145 — the new room has its own ledger; the first stamped frame
    // (or the history snapshot) re-baselines it.
    _resetLedger();
    _activeEpk = epk;
    _activeRoomId = room;
    await _loadIndex();
    _writeRuntime();
    // Plan/189 — the composer now shows this session's parked attachments
    // (those this process does not hold in memory come from the durable
    // box), and anything that only waited for a connection leaves if there
    // is one.
    _restoreParked(epk, room);
    _emitPendingAttachments();
    _sendParkedWhenReady();
  }

  /// Plan/189 — the moments when parked attachments may have become sendable
  /// without a trigger of their own: a session became active, or the relay
  /// came back. What only waited for a connection leaves now. What waited for
  /// the end of a turn leaves too when the room is idle: its turn may have
  /// ended while another chat was active, and nothing fires for it later.
  void _sendParkedWhenReady() {
    unawaited(
      _sendParkedByItself(const {PendingAttachmentStatus.waitingForConnection}),
    );
    if (!_roomIsBusy) _scheduleTurnEndSends();
  }

  /// Clears the in-memory streaming buffer + whole-turn working flag
  /// (emitting the cleared state so listeners update) WITHOUT touching the
  /// durable session index. Used on a session switch — see [activate].
  void _resetTurnState() {
    _flushTimer?.cancel();
    _flushTimer = null;
    _chunkBuffer.clear();
    _chunkReplyTo = '';
    _segStart = null;
    _reconcileTurnId = null;
    _reconcileStreamedText = '';
    _workingReplyTo = null;
    _sawRemoteWorking = false;
    _setQueuedMessages(const []);
    // Session switch: the previous chat's in-flight sends are no longer ours
    // to confirm — drop their backstops so a stale timer can't fire later.
    _cancelAllSendTimers();
    if (_streaming != null) _emitStreaming(null);
    if (_working) {
      _working = false;
      if (!_workingController.isClosed) _workingController.add(false);
    }
    // Plan/129 — a pending ask_user belongs to the session we just left; drop
    // it so it can't surface in the next chat. The new session's own request
    // (if any) arrives on its stream / session_sync replay.
    _currentExtensionUiRequest = null;
  }

  /// Plan/129 — apply an inbound [ExtensionUiRequest] to the durable current
  /// state (the SSOT the ChatViewModel reads). A terminal (non-warning)
  /// `notify` retires its flow id — ALWAYS, even when it matches no open
  /// sheet (PR #50 review 1): reordering can deliver the completion after a
  /// room switch cleared the current request, or before its request reached
  /// this client; if the id went unrecorded there, a later replayed `select`
  /// would reopen the same stuck sheet. A warning/error notify is a no-op
  /// here — the flow stays open for retry and the retry message is tracked
  /// in the ChatViewModel. An interactive request opens/replaces the current
  /// sheet; REPLACING does not retire the replaced flow (PR #50 review 2):
  /// the bridge supports several active flows and `session_sync` replays
  /// every open one, so a still-pending replaced flow must stay presentable
  /// (and answerable) once the newer one closes. Only a TERMINAL notify
  /// retires an id.
  ///
  /// PR #49 review — returns false when the frame is a STALE replay (a
  /// non-notify request for a flow this process already saw resolved), so
  /// the caller suppresses the live-stream ping too. The bridge legitimately
  /// re-sends still-PENDING requests with the SAME id on every `session_sync`
  /// (chat re-entry catch-up, plan/100), so the channel's replay LRU cannot
  /// distinguish a pending replay (deliver) from a post-completion duplicate
  /// (drop) — only this layer, which observes the completing `notify`, can.
  /// Resurrecting a resolved flow would re-open its sheet for a flow that no
  /// longer exists: answering it only yields pi-ask's `flow_not_found`
  /// dismissal (plan/137 review #3 turned that NACK from a stuck warning
  /// into a dismiss) — the sheet itself is already a phantom.
  bool _handleExtensionUiRequest(ExtensionUiRequest req) {
    if (req.method == ExtensionUiMethod.notify) {
      final isWarning =
          req.notifyType == 'warning' || req.notifyType == 'error';
      if (!isWarning) {
        // Terminal notify — retire the id even when it matches no open
        // sheet: the flow IS resolved on the bridge (pi-ask:completed), so
        // any `select` arriving later for this id is a stale replay.
        _markExtensionUiResolved(req.id);
      }
      final matchesOpen = _currentExtensionUiRequest != null &&
          req.id == _currentExtensionUiRequest!.id;
      if (matchesOpen && !isWarning) {
        _currentExtensionUiRequest = null;
      }
      return true;
    }
    if (_isExtensionUiResolved(req.id)) {
      debugPrint(
        '[extension-ui] drop replayed request for resolved flow '
        'id=${req.id}',
      );
      return false;
    }
    _currentExtensionUiRequest = req;
    return true;
  }

  Future<void> sendMessage(
    String text, {
    List<MessageImage>? images,
    UserMessageStreamingBehavior? streamingBehavior,
    ({String provider, String id})? model,
  }) async {
    final epk = _activeEpk;
    final id = _newId();
    // Plan/189 — an attachment has its own path from here: whatever goes
    // wrong on the way to the Pi hands it back to the composer instead of
    // dropping it. Text keeps the path below, unchanged.
    if (images != null && images.isNotEmpty && model == null && epk != null) {
      await _sendAttachment(
        _AttachmentSend(
          epk: epk,
          room: _activeRoomId,
          id: id,
          text: text,
          images: List<MessageImage>.unmodifiable(images),
          behavior: streamingBehavior,
          status: null,
        ),
        streamingBehavior,
      );
      return;
    }
    final now = DateTime.now();
    final isSteer = streamingBehavior == UserMessageStreamingBehavior.steer;
    final isFollowUp = streamingBehavior == UserMessageStreamingBehavior.followUp;
    // Both steer and follow-up are sent while the room is busy and must NOT
    // start a fresh assistant turn / cursor (steer injects; follow-up queues).
    final isDeferred = isSteer || isFollowUp;
    // Plan/105 — the DB record + preview carry the FIRST image only (the DB
    // message row is single-image); the wire message carries all of them. The
    // relay echoes the full set, so the row is replaced with every image on echo.
    final first = images != null && images.isNotEmpty ? images.first : null;
    // Optimistic pending row (#defaults: optimistic + dedupe by id).
    if (epk != null) {
      await _upsert(
        MsgRole.user,
        id,
        (seq, _) => MessageRecord(
          id: id,
          seq: seq,
          role: MsgRole.user,
          text: text,
          image: first,
          ts: now,
          pending: true,
          steering: isSteer,
          followUp: isFollowUp,
        ),
      );
      if (!isDeferred) {
        _setWorking(true, preview: _preview(text, first), replyTo: id);
      }
      // Arm the no-echo backstop for this row. The timeout is keyed off the
      // row's `ts`, NOT online-ness: an offline "held pending" send is reaped
      // 20s after its ts too, and ANY pending row is re-armed on session load
      // (see _loadIndex). So a quick session-switch or an app restart still
      // reaps a stale bubble instead of letting it spin "sending…" forever.
      _armSendTimeout(id, now);
    }
    final ch = _conn.channel;
    if (ch == null) {
      debugPrint(
        '[msg-send] id=$id (offline → held pending, reaped in '
        '${pendingSendTimeout.inSeconds}s)',
      );
      return;
    }
    // Seed an EMPTY streaming buffer so the blinking cursor shows during the
    // "thinking" gap before the first agent_chunk (pre-31 behavior). In-memory
    // only (#7) — never written to the DB. agent_chunk appends; agent_done
    // clears it (even for a text-less, tool-only turn).
    // Steering/follow-up messages should not create a new cursor, because
    // they do not start a fresh assistant turn (steer injects; follow-up queues).
    if (!isDeferred) {
      _emitStreaming(StreamingMessage(inReplyTo: id));
    }
    debugPrint('[msg-send] id=$id text=${_preview(text, first)}');
    await ch.send(
      UserMessage(
        id: id,
        text: text,
        streamingBehavior: streamingBehavior,
        images: (images == null || images.isEmpty)
            ? null
            : images.map((i) => WireImage(data: i.data, mime: i.mime)).toList(),
        model: model,
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // Plan/189 — attachments the Pi has not accepted
  //
  // An attachment is never dropped on this side. Before it is on the wire it
  // is only parked (no channel, a channel dying under the send) and leaves by
  // itself on the next connection. Once it is on the wire the Pi's answer
  // decides: its echo confirms the message; a refusal puts the attachment
  // back in the composer and says why; silence keeps it after the no-echo
  // window instead of dropping it like a text send (plan/32).
  // ---------------------------------------------------------------------------

  /// One attachment attempt: optimistic row, no-echo backstop, wire frame.
  /// Every attempt of a message runs through here under the same id.
  /// [behavior] is the delivery mode of THIS attempt: the caller decides it
  /// again each time, because the turn may have ended while the attachment
  /// waited.
  Future<void> _sendAttachment(
    _AttachmentSend send,
    UserMessageStreamingBehavior? behavior,
  ) async {
    final ch = _conn.channel;
    if (ch == null) {
      // Nothing left the phone, so nothing is written to the transcript: the
      // attachment waits in the composer and nothing has to be reaped.
      _park(send, PendingAttachmentStatus.waitingForConnection);
      return;
    }
    final id = send.id;
    final now = DateTime.now();
    final isSteer = behavior == UserMessageStreamingBehavior.steer;
    final isFollowUp = behavior == UserMessageStreamingBehavior.followUp;
    // Both steer and follow-up are sent while the room is busy and must NOT
    // start a fresh assistant turn / cursor (steer injects; follow-up queues).
    final isDeferred = isSteer || isFollowUp;
    final first = send.images.first;
    // Optimistic pending row (#defaults: optimistic + dedupe by id).
    await _upsert(
      MsgRole.user,
      id,
      (seq, _) => MessageRecord(
        id: id,
        seq: seq,
        role: MsgRole.user,
        text: send.text,
        image: first,
        ts: now,
        pending: true,
        steering: isSteer,
        followUp: isFollowUp,
      ),
    );
    if (!isDeferred) {
      _setWorking(true, preview: _preview(send.text, first), replyTo: id);
    }
    // Arm the no-echo backstop for this row (see sendMessage).
    _armSendTimeout(id, now);
    _attachmentSends[id] = send.inFlight();
    if (!isDeferred) _emitStreaming(StreamingMessage(inReplyTo: id));
    debugPrint('[msg-send] id=$id text=${_preview(send.text, first)}');
    try {
      await ch.send(
        UserMessage(
          id: id,
          text: send.text,
          streamingBehavior: behavior,
          images: send.images
              .map((i) => WireImage(data: i.data, mime: i.mime))
              .toList(),
        ),
      );
    } catch (error) {
      // The frame never left the phone: a channel closing under the send.
      debugPrint('[msg-send] id=$id channel send failed ($error) → parked');
      await _unwindUndelivered(id);
      _park(send, PendingAttachmentStatus.waitingForConnection);
    }
  }

  List<_AttachmentSend> _activeParked() =>
      _parkedAttachments[LocalBoxes.sessionKey(_activeEpk ?? '', _activeRoomId)] ??
      const <_AttachmentSend>[];

  void _emitPendingAttachments() {
    if (_pendingAttachmentsController.isClosed) return;
    _pendingAttachmentsController.add(pendingAttachments);
  }

  /// Keep an attachment the Pi has not accepted. It stays in the composer
  /// until it leaves by itself or the user decides.
  void _park(
    _AttachmentSend send,
    PendingAttachmentStatus status, {
    String? detail,
  }) {
    _attachmentSends.remove(send.id);
    final parked = send.parked(status, detail: detail);
    final list = _parkedAttachments.putIfAbsent(
      parked.sessionKey,
      () => <_AttachmentSend>[],
    );
    list.removeWhere((s) => s.id == parked.id);
    list.add(parked);
    _persistParked(parked);
    _emitPendingAttachments();
    // An extension that cannot follow up with an attachment refuses it at
    // once. If the turn already ended meanwhile, no turn end will trigger
    // the send, so check now.
    if (status == PendingAttachmentStatus.queuedUntilTurnEnd) {
      _scheduleTurnEndSends();
    }
  }

  /// Plan/189 (M7) — write a park to the durable box, in the composer's
  /// order. A park the OS kill would have lost is on disk from here on.
  void _persistParked(_AttachmentSend parked) {
    final status = parked.status;
    if (status == null) return;
    final now = DateTime.now().microsecondsSinceEpoch;
    _parkOrder = _parkOrder < now ? now : _parkOrder + 1;
    _boxes.putParkedAttachment(
      ParkedAttachmentRecord(
        epk: parked.epk,
        room: parked.room,
        id: parked.id,
        text: parked.text,
        images: parked.images,
        behavior: parked.behavior,
        status: status,
        detail: parked.detail,
        order: _parkOrder,
      ),
    );
  }

  void _forgetPersistedParked(String id) =>
      _boxes.forgetParkedAttachment(id);

  /// Plan/189 (M7) — read this session's parked attachments back from the
  /// durable box, as they were when the app died. The memory of this process
  /// is the newer one: it wins for an id it already holds.
  void _restoreParked(String epk, String room) {
    final list = _parkedAttachments.putIfAbsent(
      LocalBoxes.sessionKey(epk, room),
      () => <_AttachmentSend>[],
    );
    for (final record in _boxes.parkedAttachments(epk, room)) {
      if (_parkOrder < record.order) _parkOrder = record.order;
      if (list.any((s) => s.id == record.id)) continue;
      list.add(
        _AttachmentSend(
          epk: record.epk,
          room: record.room,
          id: record.id,
          text: record.text,
          images: record.images,
          behavior: record.behavior,
          status: record.status,
          detail: record.detail,
        ),
      );
    }
  }

  /// The Pi has this message (its echo or its history named the id):
  /// whatever became of an earlier attempt, nothing stays parked for it.
  void _discardParked(String id) {
    _forgetPersistedParked(id);
    var removed = false;
    for (final list in _parkedAttachments.values) {
      final before = list.length;
      list.removeWhere((s) => s.id == id);
      if (list.length != before) removed = true;
    }
    if (removed) _emitPendingAttachments();
  }

  /// Undo the optimistic state of a send that will not be confirmed in this
  /// attempt: backstop off, row out, and only the turn state this id owns.
  Future<void> _unwindUndelivered(String id) async {
    _pendingSendTimers.remove(id)?.cancel();
    await _reapPendingRow(id, parkAttachmentRow: false);
    if (_streaming?.inReplyTo == id) _emitStreaming(null);
    if (_workingReplyTo == id) _setWorking(false);
  }

  /// The Pi answered an attachment send it has NOT echoed with a refusal.
  /// The message is not on the Pi: its optimistic row goes and the
  /// attachment returns to the composer with the reason. Returns false for
  /// every other error, which keeps today's handling.
  ///
  /// Only two codes mean "not accepted": `unsupported_followup_image` (an
  /// extension before plan/189) and `internal_error` (the agent refused the
  /// handoff). A provider error names the turn's id too, but that turn exists
  /// because the message WAS accepted, and its echo already took the send
  /// out of [_attachmentSends].
  bool _parkRefusedAttachment(String? inReplyTo, String code, String message) {
    if (inReplyTo == null) return false;
    final unsupportedFollowUp = code == 'unsupported_followup_image';
    if (!unsupportedFollowUp && code != 'internal_error') return false;
    final send = _attachmentSends[inReplyTo];
    if (send == null) return false;
    unawaited(_unwindUndelivered(inReplyTo));
    if (unsupportedFollowUp) {
      // Queue-until-turn-end: a plain message is what that extension takes.
      _park(send, PendingAttachmentStatus.queuedUntilTurnEnd);
    } else {
      _park(send, PendingAttachmentStatus.notDelivered, detail: message);
    }
    return true;
  }

  /// Whether a send right now would land in a running turn.
  bool get _roomIsBusy {
    if (_working || _streaming != null) return true;
    final epk = _activeEpk;
    return epk != null && _conn.isRoomWorking(epk, _activeRoomId);
  }

  /// The turn ended: an attachment queued for after the turn leaves as the
  /// next message, after [parkedSendDelay].
  void _scheduleTurnEndSends() {
    _turnEndSendTimer?.cancel();
    _turnEndSendTimer = null;
    if (!_activeParked().any(
      (s) => s.status == PendingAttachmentStatus.queuedUntilTurnEnd,
    )) {
      return;
    }
    _turnEndSendTimer = Timer(parkedSendDelay, () {
      _turnEndSendTimer = null;
      // A new turn started in the pause: its end triggers the send instead.
      if (_roomIsBusy) return;
      unawaited(
        _sendParkedByItself(const {PendingAttachmentStatus.queuedUntilTurnEnd}),
      );
    });
  }

  /// Send again every parked attachment of the active session in [statuses]:
  /// the ones that leave without the user, when their moment has come.
  Future<void> _sendParkedByItself(Set<PendingAttachmentStatus> statuses) async {
    for (final parked in _activeParked().toList()) {
      if (statuses.contains(parked.status)) await _sendParked(parked);
    }
  }

  /// One parked attachment of the active session leaves, now.
  Future<void> _sendParked(_AttachmentSend snapshot) async {
    // Callers hold a snapshot taken before an await: the user may have
    // discarded the row since, and a second trigger (a reconnect flap, a retry
    // tap) may already have it on the wire. Only a row that is parked right
    // now leaves, and only once.
    final list = _parkedAttachments[snapshot.sessionKey];
    if (list == null || _attachmentSends.containsKey(snapshot.id)) return;
    final index = list.indexWhere((s) => s.id == snapshot.id);
    if (index < 0) return;
    final parked = list.removeAt(index);
    _forgetPersistedParked(parked.id);
    _emitPendingAttachments();
    // The mode is decided again, now. A turn that ended while it waited
    // makes it a normal message. What an older extension refused as a
    // follow-up is not offered to it that way twice: it goes as a normal
    // message (steered by the Pi if the turn is in fact still running).
    final behavior = parked.status == PendingAttachmentStatus.queuedUntilTurnEnd
        ? null
        : (_roomIsBusy ? parked.behavior : null);
    await _sendAttachment(parked, behavior);
  }

  /// Plan/189 — the Pi's Stop took back what it had echoed as queued. None of it ran, so none of it stays in the transcript as if sent. An
  /// attachment goes back to the composer whole. So does text (review, F5:
  /// the user's text is never lost).
  void _onQueuedReturned(List<QueuedReturnedItem> items) {
    final epk = _activeEpk;
    if (epk == null) return;
    final room = _activeRoomId;
    final returnedText = <String>[];
    for (final item in items) {
      _pendingSendTimers.remove(item.messageId)?.cancel();
      _attachmentSends.remove(item.messageId);
      // ignore: discarded_futures
      _reapPendingRow(item.messageId, parkAttachmentRow: false);
      if (item.images.isEmpty) {
        if (item.text.trim().isNotEmpty) returnedText.add(item.text);
        continue;
      }
      _park(
        _AttachmentSend(
          epk: epk,
          room: room,
          id: item.messageId,
          text: item.text,
          images: [
            for (final image in item.images)
              MessageImage(data: image.data, mime: image.mime),
          ],
          behavior: UserMessageStreamingBehavior.followUp,
          status: null,
        ),
        PendingAttachmentStatus.notDelivered,
        detail: _stoppedBeforeRunDetail,
      );
    }
    _giveBackToComposer(returnedText);
  }

  /// Review F5 — the returned text goes back where the user sends it again
  /// with one tap. One deposit for all of it: the inbox holds one text.
  void _giveBackToComposer(List<String> texts) {
    if (texts.isEmpty) return;
    composerText?.deposit(texts.join('\n'));
  }

  /// Plan/189 — the user stopped the turn. What was queued for after it is
  /// not sent behind the user's back: like the TUI, which returns queued
  /// messages to its editor on Escape, the attachment stays in the composer
  /// until the user sends it.
  void _holdQueuedForStoppedTurn() {
    _turnEndSendTimer?.cancel();
    _turnEndSendTimer = null;
    final held = _activeParked().where(
      (s) => s.status == PendingAttachmentStatus.queuedUntilTurnEnd,
    ).toList();
    for (final send in held) {
      _park(send, PendingAttachmentStatus.notDelivered, detail: _turnStoppedDetail);
    }
  }

  /// Arm (or re-arm) the silent no-echo backstop for a pending row, keyed by
  /// `id`. The window is the time REMAINING relative to the row's [ts], so a
  /// row loaded from disk already past [pendingSendTimeout] fires immediately
  /// (floored at zero). Idempotent — cancels any existing timer for `id`.
  void _armSendTimeout(String id, DateTime ts) {
    _pendingSendTimers.remove(id)?.cancel();
    final remaining = pendingSendTimeout - DateTime.now().difference(ts);
    _pendingSendTimers[id] = Timer(
      remaining > Duration.zero ? remaining : Duration.zero,
      () => _onSendTimeout(id),
    );
  }

  /// No echo arrived within [pendingSendTimeout]: drop the optimistic bubble
  /// silently and unwind only the turn state that belongs to THIS `id`.
  ///
  /// Plan/189 — an attachment is not dropped with its bubble: it goes back
  /// to the composer and the user decides. A restart in between loses the
  /// in-memory record, so a reaped row that still carries an image is parked
  /// from the row (its first image: a row keeps one).
  void _onSendTimeout(String id) {
    _pendingSendTimers.remove(id);
    final send = _attachmentSends.remove(id);
    if (send != null) {
      _park(
        send,
        PendingAttachmentStatus.notDelivered,
        detail: _noConfirmationDetail,
      );
    }
    // ignore: discarded_futures
    _reapPendingRow(id, parkAttachmentRow: send == null);
    // Clear the thinking cursor only if it's seeded for this message.
    if (_streaming?.inReplyTo == id) _emitStreaming(null);
    // Clear working ONLY if this id owns it — never knock down a turn that a
    // different (echoed) message is already driving.
    if (_workingReplyTo == id) _setWorking(false);
    debugPrint(
      '[msg-timeout] id=$id removed (no echo in '
      '${pendingSendTimeout.inSeconds}s)',
    );
  }

  void _cancelAllSendTimers() {
    for (final t in _pendingSendTimers.values) {
      t.cancel();
    }
    _pendingSendTimers.clear();
  }

  /// Test seam — number of armed no-echo timers (asserts no leak on reset).
  @visibleForTesting
  int get debugPendingSendTimerCount => _pendingSendTimers.length;

  Future<void> queueMessage(String text) async {
    final ch = _conn.channel;
    if (ch == null) return;
    final trimmed = text.trim();
    if (trimmed.isEmpty) return;
    final id = _newId();
    _setQueuedMessages([
      ..._queuedMessages,
      QueuedMsg(
        id: id,
        text: trimmed,
        editable: true,
        createdAt: DateTime.now(),
      ),
    ]);
    await ch.send(QueuedMessageSet(id: id, text: trimmed));
  }

  Future<void> setQueuedMessage(String text) => queueMessage(text);

  Future<void> clearQueuedMessage([String? targetId]) async {
    if (targetId == null) {
      _setQueuedMessages(const []);
    } else {
      _setQueuedMessages([
        for (final item in _queuedMessages)
          if (item.id != targetId) item,
      ]);
    }
    final ch = _conn.channel;
    if (ch == null) return;
    await ch.send(QueuedMessageClear(id: _newId(), targetId: targetId));
  }

  Future<void> clearQueuedMessages() => clearQueuedMessage();

  Future<void> cancel(String targetId) async {
    // User-driven cancel of this message → disarm its no-echo backstop too.
    _pendingSendTimers.remove(targetId)?.cancel();
    final ch = _conn.channel;
    if (ch == null) return;
    await ch.send(Cancel(id: _newId(), targetId: targetId));
  }

  /// Plan/100 — respond to an interactive extension_ui_request (ask_user).
  /// The ChatViewModel builds the [ExtensionUiResponse] (value/confirmed/
  /// cancelled + optional `ask` envelope); the SyncService just ships it.
  /// Returns false when there is no live channel or the send fails so the
  /// caller can surface a retryable failure immediately instead of waiting on
  /// the sheet's 25s backstop.
  Future<bool> respondExtensionUi(ExtensionUiResponse resp) async {
    final ch = _conn.channel;
    if (ch == null) return false;
    try {
      await ch.send(resp);
      return true;
    } catch (error) {
      debugPrint('[extension-ui] failed to send response: $error');
      return false;
    }
  }

  Future<void> approveTool(String toolCallId, ApproveDecision decision) async {
    final ch = _conn.channel;
    if (ch == null) return;
    await ch.send(
      ApproveTool(id: _newId(), toolCallId: toolCallId, decision: decision),
    );
    await _upsert(MsgRole.tool, toolCallId, (seq, existing) {
      final base =
          existing?.tool ??
          ToolEventData(toolCallId: toolCallId, tool: 'unknown');
      return (existing ??
              MessageRecord(
                id: toolCallId,
                seq: seq,
                role: MsgRole.tool,
                ts: DateTime.now(),
              ))
          .copyWith(
            tool: base.copyWith(
              status: decision == ApproveDecision.allow
                  ? ToolEventStatus.allowed
                  : ToolEventStatus.denied,
            ),
          );
    });
  }

  // ---------------------------------------------------------------------------
  // Plan/158 — agent_file chunked fetch loop (window = 1)
  // ---------------------------------------------------------------------------

  /// Fetch the bytes of a registered agent file from the Pi. Sends
  /// `agent_file_fetch` for [fileId] at the running offset; every
  /// `agent_file_payload` chunk is appended and the next offset requested
  /// (window = 1); `more: false` completes. A per-chunk watchdog re-requests
  /// the same offset up to [_agentFileMaxAttempts]; `busy` auto-retries once
  /// after a short delay; `changed` / `gone` surface as typed failures
  /// ([AgentFileChangedException], [AgentFileGoneException]) the UI turns
  /// into a "fetch current version" affordance / a disabled card. Bytes are
  /// NOT persisted (plan/158 keeps history metadata-only).
  Future<Uint8List> fetchAgentFile(
    String fileId, {
    void Function(int received, int total)? onProgress,
  }) {
    final existing = _agentFileFetches[fileId];
    if (existing != null) {
      // Concurrent callers (open + save racing) share one transfer.
      return existing.completer.future;
    }
    final f = _AgentFileFetch(fileId)..onProgress = onProgress;
    _agentFileFetches[fileId] = f;
    _agentFileRequestNext(f);
    return f.completer.future.whenComplete(() {
      f.watchdog?.cancel();
      _agentFileFetches.remove(fileId);
    });
  }

  void _agentFileRequestNext(_AgentFileFetch f) {
    final ch = _conn.channel;
    if (ch == null) {
      _agentFileFail(f, AgentFileUnavailableException('not connected'));
      return;
    }
    f.attempts += 1;
    _agentFileArmWatchdog(f);
    unawaited(
      ch
          .send(
            AgentFileFetch(id: _newId(), fileId: f.fileId, offset: f.offset),
          )
          .catchError((Object _) {
            // Teardown race — the watchdog owns recovery (re-send on the
            // reconnected channel) until the attempt budget runs out.
          }),
    );
  }

  void _agentFileArmWatchdog(_AgentFileFetch f) {
    f.watchdog?.cancel();
    f.watchdog = Timer(agentFileChunkTimeout, () {
      if (f.attempts < _agentFileMaxAttempts) {
        // Silent chunk loss (relay drop, Pi restart): re-ask the SAME offset.
        // The Pi re-reads from the offset (stateless ledger), so a resume is
        // always safe.
        _agentFileRequestNext(f);
      } else {
        _agentFileFail(f, AgentFileUnavailableException('timed out'));
      }
    });
  }

  void _agentFileHandlePayload(
    String fileId,
    int offset,
    int total,
    String data,
    bool more,
  ) {
    final f = _agentFileFetches[fileId];
    if (f == null) return; // late/stray chunk after the caller gave up
    if (offset != f.offset) {
      // Duplicate or out-of-order chunk: drop it; the watchdog re-requests.
      return;
    }
    final bytes = base64Decode(data);
    if (bytes.isNotEmpty) f.received.add(bytes);
    f.offset += bytes.length;
    f.total = total;
    f.onProgress?.call(f.offset, total);
    if (more) {
      _agentFileRequestNext(f);
    } else {
      _agentFileSucceed(f, f.received.toBytes());
    }
  }

  void _agentFileHandleError(String fileId, String code) {
    final f = _agentFileFetches[fileId];
    if (f == null) return;
    switch (code) {
      case 'busy':
        // Another transfer is in flight on the Pi; auto-retry once, then
        // surface (the bubble offers a Retry button).
        if (f.busyRetries < _agentFileMaxBusyRetries) {
          f.busyRetries += 1;
          f.watchdog?.cancel();
          f.watchdog = Timer(
            agentFileBusyDelay,
            () => _agentFileRequestNext(f),
          );
          return;
        }
        _agentFileFail(f, AgentFileUnavailableException('Pi is busy'));
      case 'changed':
        _agentFileFail(f, AgentFileChangedException());
      case 'gone' || 'not_found':
        _agentFileFail(f, AgentFileGoneException());
      default:
        _agentFileFail(
          f,
          AgentFileUnavailableException('Pi reported: $code'),
        );
    }
  }

  void _agentFileSucceed(_AgentFileFetch f, Uint8List bytes) {
    f.watchdog?.cancel();
    if (!f.completer.isCompleted) f.completer.complete(bytes);
  }

  void _agentFileFail(_AgentFileFetch f, AgentFileFetchException error) {
    f.watchdog?.cancel();
    if (!f.completer.isCompleted) f.completer.completeError(error);
  }

  /// Plan/158 — in-flight fetch transfers, keyed by fileId. Populated by
  /// [fetchAgentFile], drained on completion/failure.
  final Map<String, _AgentFileFetch> _agentFileFetches = {};

  /// Plan/158 — per-chunk watchdog window (short in tests).
  final Duration agentFileChunkTimeout;

  /// Plan/158 — delay before re-sending after a `busy` rejection.
  final Duration agentFileBusyDelay;

  /// Plan/128 — request session history. Normal sync asks for the newest page
  /// (limit omitted ⇒ the server serves its default, a few thousand); the
  /// durable append-only merge dedups on reconnect. `loadMore` pages OLDER
  /// history via the `before` cursor (threaded from the server's `next_before`),
  /// and is a no-op when there's no cursor or no more to load.
  void requestSync({bool loadMore = false}) {
    final ch = _conn.channel;
    if (ch == null || _activeEpk == null) {
      _pendingSyncRequest = true;
      return;
    }
    _pendingSyncRequest = false;

    if (loadMore) {
      if (_nextBefore == null) return; // nothing paged yet / no more to load
      _sendTrackedSync(
        ch,
        SessionSync(id: _newId(), limit: _loadMorePageSize, before: _nextBefore),
      );
    } else {
      _nextBefore = null; // newest page: discard any stale cursor
      _gapFillPages = 0; // newest chain restarts the gap-fill budget
      _sendTrackedSync(ch, SessionSync(id: _newId()));
    }
  }

  /// Sends [msg] on [ch] and arms the unanswered-request retry for its id.
  /// The send itself is guarded (see [_guardedSyncSend]): during teardown
  /// the ConnectionManager can still expose the old channel while close()
  /// is pending, and a rejection there would surface as an unhandled async
  /// error — instead the request simply stays tracked and the retry timer
  /// re-sends it on a healthy channel.
  void _sendTrackedSync(IChannel ch, SessionSync msg) {
    _pendingSyncs[msg.id] = _PendingSyncRequest(
      id: msg.id,
      limit: msg.limit,
      before: msg.before,
    );
    unawaited(_guardedSyncSend(ch, msg));
    _syncRetryTimer ??= Timer.periodic(
      syncRetryDelay,
      (t) => unawaited(_retryPendingSyncs(t)),
    );
  }

  /// Review #1 (PR #45) — a sync send on a channel that is mid-teardown can
  /// reject (close() races the exposed handle; WsTransport fails after
  /// signing). Swallow the rejection: the request is already tracked, so the
  /// retry timer owns recovery instead of the error surfacing unhandled.
  Future<void> _guardedSyncSend(IChannel ch, SessionSync msg) async {
    try {
      await ch.send(msg);
    } catch (_) {
      // Lost to teardown — leave tracked; retry re-sends on a live channel.
    }
  }

  /// Re-sends every session_sync that still has no terminal (eos) reply.
  /// Same id ⇒ the server re-serves the same page; the idempotent merge
  /// dedups whatever arrives twice. A send that rejects (teardown race)
  /// does NOT burn an attempt — the record stays pending for the next tick.
  Future<void> _retryPendingSyncs(Timer _) async {
    final ch = _conn.channel;
    if (ch == null) return; // offline: the reconnect flow re-syncs anyway
    final exhausted = <String>[];
    for (final entry in _pendingSyncs.entries.toList()) {
      final rec = entry.value;
      if (rec.attempts >= _syncRetryMax) {
        exhausted.add(entry.key);
        continue;
      }
      try {
        await ch.send(
          SessionSync(id: rec.id, limit: rec.limit, before: rec.before),
        );
        rec.attempts++;
      } catch (_) {
        // Channel died mid-close; next tick retries on whatever channel the
        // ConnectionManager exposes then.
      }
    }
    _pendingSyncs.removeWhere((id, _) => exhausted.contains(id));
    if (_pendingSyncs.isEmpty) _cancelSyncRetryTimer();
  }

  void _cancelSyncRetryTimer() {
    _syncRetryTimer?.cancel();
    _syncRetryTimer = null;
  }

  /// Plan/170 — arm the stale-badge healer for the ACTIVE room (see
  /// [onSyncSettledWithoutAsk]). Grace window: the bridge replays
  /// still-pending extension_ui_request frames AROUND the history reply
  /// (same session_sync burst, plan/100) — healing without the grace would
  /// clear a LIVE badge whose replay is still in flight. Re-armed on every
  /// newest-page settle; the callback re-checks room + request under the
  /// timer, so a mid-grace room switch makes it a no-op.
  void _armAskBadgeHeal() {
    final epk = _activeEpk;
    final room = _activeRoomId;
    if (epk == null || room.isEmpty) return;
    _askBadgeHealTimer?.cancel();
    _askBadgeHealTimer = Timer(const Duration(milliseconds: 1500), () {
      if (_activeEpk != epk || _activeRoomId != room) return;
      if (_currentExtensionUiRequest != null) return;
      onSyncSettledWithoutAsk?.call(epk, room);
    });
  }

  /// Strategy fix (2026-08-21) — "load ALL messages no matter how long the
  /// app was offline". A page that shares NO ids with the local box means
  /// the offline gap exceeds that page, so we keep auto-paging OLDER via the
  /// `before` cursor until a page overlaps history we already have (gap
  /// closed) or the cursor runs out. On a first-ever sync of a long session
  /// (empty box) this intentionally pages the whole transcript up to
  /// [_gapFillMaxPages] × 500 events; manual "Load more" extends beyond.
  void _maybeGapFill(
    SessionHistory h, {
    required bool hadOverlap,
    required bool wasLoadMore,
  }) {
    if (!wasLoadMore) _gapFillPages = 0;
    if (hadOverlap || h.nextBefore == null || h.events.isEmpty) return;
    if (_gapFillPages >= _gapFillMaxPages) return;
    _gapFillPages++;
    requestSync(loadMore: true);
  }

  /// Plan/28 — `session_new` acked: wipe the active session's rows + index.
  Future<void> clearActiveSession() async {
    final epk = _activeEpk;
    if (epk == null) return;
    final room = _activeRoomId;
    // Session wiped → any optimistic sends/streaming/working state are moot.
    _cancelAllSendTimers();
    _discardStreamingState();
    _setQueuedMessages(const []);
    _setWorking(false);
    // Plan/189 — the session is gone, and with it what it still held.
    _attachmentSends.removeWhere((_, s) => s.epk == epk && s.room == room);
    _turnEndSendTimer?.cancel();
    _turnEndSendTimer = null;
    if (_parkedAttachments.remove(LocalBoxes.sessionKey(epk, room)) != null) {
      _emitPendingAttachments();
    }
    _boxes.forgetParkedAttachments(epk, room);
    // Plan/111 — reset truncation state on session clear.
    if (_truncated) {
      _truncated = false;
      _truncatedController.add(false);
    }
    _nextBefore = null;
    await _enqueue(() async {
      if (_activeEpk != epk || _activeRoomId != room) return;
      final box = await _boxes.msgsBox(epk, room);
      await box.clear();
      _idToSeq.clear();
      _nextSeq = 0;
      // Plan/149 (PR #71 review) — seqs restart at 0; a stale read marker
      // would suppress the new conversation's unread until seq passes it.
      _boxes.clearReadMarker(epk, room);
      _indexLoaded = true;
      final idx = _boxes.sessionsIndexBox();
      await idx.delete(LocalBoxes.sessionKey(epk, room));
    });
  }

  // ---------------------------------------------------------------------------
  // Channel → DB
  // ---------------------------------------------------------------------------

  void _onStatus(ConnectionStatus s) {
    _msgSub?.cancel();
    _msgSub = null;
    if (s is StatusOnline) {
      // Plan/32f — bind this stream's writes to the PEER that owns the
      // channel RIGHT NOW. After a `switchTo`, a late frame from the OLD
      // peer's channel must not land in the NEW session's box: `_activeEpk`
      // has already moved (the chat calls `activate()` before `switchTo`), so
      // a straggler chat-1 frame would otherwise be written to chat-2's box
      // and bleed across until chat-2's history re-applied. We capture the
      // origin epk here and drop frames whose origin is no longer active.
      //
      // We gate on epk only — NOT room: rooms of the same peer share one
      // channel and `_onStatus` doesn't re-fire on a same-peer room switch
      // (the transport already demuxes by room), so a room gate would wrongly
      // drop everything after switching cwds on the same Mac.
      final originEpk = _conn.activePeer?.remoteEpk;
      _msgSub = s.channel.serverMessages.listen(
        (msg) => _onServerMessage(msg, originEpk),
        onError: (Object _, StackTrace _) {},
      );
      // ignore: discarded_futures
      _onlineActivated();
    }
    _writeRuntime();
  }

  Future<void> _onlineActivated() async {
    // Plan/189 — the relay is back: what only waited for a connection leaves
    // now, without waiting for the history sync.
    _sendParkedWhenReady();
    final peer = _conn.activePeer;
    if (peer != null && _activeEpk == null) {
      await activate(peer.remoteEpk, _conn.activeRoomId);
    }
    _syncDebounce?.cancel();
    _syncDebounce = Timer(const Duration(milliseconds: 200), () {
      requestSync();
      // Plan/145 — re-report the ledger cursor on every online edge: the Pi
      // replays any frames lost during the flap straight from its journal.
      _reportLedgerSeq(force: true);
    });
    if (_pendingSyncRequest) requestSync();
  }

  void _onServerMessage(ServerMessage msg, [String? originEpk]) {
    // Plan/32f — drop frames from a peer whose channel is no longer the active
    // session (a stale connection still draining after `switchTo`). Without
    // this, a straggler write targets `_activeEpk` — which already points at
    // the NEW chat — and bleeds the old session's messages into the new box.
    // Only gate when BOTH origin and active are set and differ: pre-bind
    // (`_activeEpk == null`, cold boot before `activate`) must still flow, and
    // direct test calls without an origin aren't gated.
    if (originEpk != null && _activeEpk != null && originEpk != _activeEpk) {
      return;
    }
    // Plan/145 — delivery-ledger gate: stamped broadcast frames apply
    // strictly in (epoch, seq) order; duplicates drop, ahead-of-gap frames
    // hold until the Pi's journal replay fills the hole. Unstamped frames
    // (unicast answers, pre-145 Pis) bypass the gate untouched.
    final stamped = msg.ledgerSeq != null && msg.ledgerEpoch != null;
    if (stamped) {
      // Plan/145 (review): before activation finished loading this room's
      // durable cursor, queue instead of gating — the adopt branch would
      // otherwise run on an empty baseline and silently skip the resume
      // hole the saved cursor should have detected.
      if (!_ledgerReady) {
        if (_preLedgerQueue.length < _preLedgerQueueCap) {
          _preLedgerQueue.add(msg);
        } else {
          ledgerHeldDropped++;
        }
        return;
      }
      ledgerFramesStamped++;
      if (!_ledgerGate(msg)) return;
    }
    switch (msg) {
      case AgentChunk(:final inReplyTo, :final delta, :final ts):
        // Plan/140 C — a live frame: the session is NOT keeper-served.
        _setPiOffline(false);
        StreamProbe.instance.chunk(inReplyTo, delta.length);
        // Reconciliation accounting — see [_reconcileTurnId]. A new
        // in_reply_to starts a fresh accumulator (turn boundary).
        if (_reconcileTurnId != inReplyTo) {
          _reconcileTurnId = inReplyTo;
          _reconcileStreamedText = '';
        }
        _reconcileStreamedText += delta;
        // Plan/172 — open a segment: stamp its reply start (see [_segStart]).
        if (_segStart == null || _chunkReplyTo != inReplyTo) {
          _segStart = ts != null
              ? DateTime.fromMillisecondsSinceEpoch(ts)
              : DateTime.now();
        }
        _chunkBuffer.write(delta);
        _chunkReplyTo = inReplyTo;
        // Keep the first timer running: restarting it for every chunk would
        // starve UI updates for as long as the producer stays busy (#136).
        // Long Markdown responses use a slower cadence to limit tail parsing,
        // layout, and full-buffer string copies; short replies stay at 16ms.
        final bufferedChars =
            (_streaming?.buffer.length ?? 0) + _chunkBuffer.length;
        _flushTimer ??= Timer(
          Duration(milliseconds: streamingFlushIntervalMs(bufferedChars)),
          () {
            _flushTimer = null;
            _flushChunks();
          },
        );
        _setWorking(true, replyTo: inReplyTo);

      case AgentDone(:final inReplyTo, :final text):
        // Plan/140 C — live frame (see AgentChunk).
        _setPiOffline(false);
        // Finalize whatever text accumulated since the last tool boundary.
        final segText = _finalizeSegment();
        _clearSteeringLabel(inReplyTo);
        _setWorking(false, preview: segText.isEmpty ? null : segText);
        // Plan/189 — an attachment queued for after the turn leaves now.
        _scheduleTurnEndSends();
        StreamProbe.instance.turnDone(inReplyTo);
        // Reconciliation fallback: heal a lost tail when the Pi's cumulative
        // turn text extends what we actually streamed.
        _reconcileTurnText(inReplyTo, text);
        // Plan/145 (verification round) — turn end is the primary safe point
        // for the durable cursor.
        _persistLedgerCursor();

      case AgentMessage(:final inReplyTo, :final text):
        // ignore: discarded_futures
        _upsert(
          MsgRole.assistant,
          inReplyTo,
          (seq, existing) =>
              existing ??
              MessageRecord(
                id: inReplyTo,
                seq: seq,
                role: MsgRole.assistant,
                text: text,
                ts: DateTime.now(),
              ),
        );

      case AgentImage(:final id, :final image, :final path, :final caption):
        // Plan/114 — agent-pushed image (show_image tool). Persist as an
        // assistant row carrying an image so it survives app restart; dedup
        // by the message id guards against rebroadcast. Caption rides in
        // `text`, the repo path in `imagePath` (viewer title).
        // ignore: discarded_futures
        _upsert(
          MsgRole.assistant,
          id,
          (seq, existing) =>
              existing ??
              MessageRecord(
                id: id,
                seq: seq,
                role: MsgRole.assistant,
                text: caption ?? '',
                image: MessageImage(data: image.data, mime: image.mime),
                imagePath: path,
                ts: DateTime.now(),
              ),
        );

      case AgentFile(
        :final id,
        :final kind,
        :final data,
        :final mime,
        :final path,
        :final caption,
        :final allowNetwork,
      ):
        // Plan/126 - agent-pushed document (show_file tool: md/text/pdf/html).
        // Persist as an assistant row carrying a file so it survives app
        // restart; dedup by the message id guards against rebroadcast. Caption
        // rides in `text`, the repo path in `imagePath` (viewer title).
        // ignore: discarded_futures
        _upsert(
          MsgRole.assistant,
          id,
          (seq, existing) =>
              existing ??
              MessageRecord(
                id: id,
                seq: seq,
                role: MsgRole.assistant,
                text: caption ?? '',
                file: MessageFile(
                  kind: kind,
                  data: data,
                  mime: mime,
                  allowNetwork: allowNetwork,
                ),
                imagePath: path,
                ts: DateTime.now(),
              ),
        );

      case AgentFileRef(
        :final fileId,
        :final ts,
        :final kind,
        :final viewer,
        :final mime,
        :final name,
        :final bytes,
        :final caption,
        :final allowNetwork,
      ):
        // Plan/158 — metadata-only file push (no bytes on the wire). Persist
        // the reference as an assistant row; the bubble pulls bytes on demand
        // via [fetchAgentFile]. Dedup by fileId guards rebroadcasts.
        // ignore: discarded_futures
        _upsert(
          MsgRole.assistant,
          fileId,
          (seq, existing) =>
              existing ??
              MessageRecord(
                id: fileId,
                seq: seq,
                role: MsgRole.assistant,
                text: caption ?? '',
                file: MessageFile(
                  kind: kind,
                  viewer: viewer,
                  data: null,
                  mime: mime,
                  allowNetwork: allowNetwork,
                  fileId: fileId,
                  name: name,
                  bytes: bytes,
                ),
                ts: ts != null
                    ? DateTime.fromMillisecondsSinceEpoch(ts)
                    : DateTime.now(),
              ),
        );

      case AgentFilePayload(
        :final fileId,
        :final offset,
        :final total,
        :final data,
        :final more,
      ):
        // Plan/158 — a chunk of an in-flight fetch. Routed to the transfer
        // state machine; stray chunks (no matching caller) are dropped.
        _agentFileHandlePayload(fileId, offset, total, data, more);

      case AgentFileError(:final fileId, :final code):
        _agentFileHandleError(fileId, code);

      case QueuedMessageState(:final items):
        _setQueuedMessages([
          for (final item in items)
            QueuedMsg(
              id: item.id,
              text: item.text,
              editable: item.editable,
              createdAt: item.createdAt,
            ),
        ]);

      case SteerConsumed(:final id):
        _clearSteeringLabel(id);

      case QueuedReturned(:final items):
        _onQueuedReturned(items);

      case UserInput(
        :final id,
        :final text,
        :final image,
        :final streamingBehavior,
        :final ts,
      ):
        // Echo dedupes against the optimistic row (same id): confirm it
        // (pending=false) or insert as confirmed (foreign device).
        debugPrint('[msg-echo] id=$id');
        // Echo arrived → the send landed; disarm the no-echo backstop.
        _pendingSendTimers.remove(id)?.cancel();
        // Plan/189 — the Pi has this message: whatever became of an earlier
        // attempt of it, nothing stays parked for it.
        _attachmentSends.remove(id);
        _discardParked(id);
        if (_queuedMessages.any((item) => item.id == id)) {
          _setQueuedMessages([
            for (final item in _queuedMessages)
              if (item.id != id) item,
          ]);
        }
        // Plan/172 — the Pi's accept time REPLACES the optimistic phone-clock
        // send time, so the whole transcript runs on one clock (a phone/PC
        // offset would otherwise render a reply before its question, and the
        // same message would show two different times before and after a
        // re-sync). Null on pre-172 extensions → the optimistic row keeps the
        // phone's time, exactly as before.
        final acceptedAt = ts != null
            ? DateTime.fromMillisecondsSinceEpoch(ts)
            : null;
        // ignore: discarded_futures
        _upsert(
          MsgRole.user,
          id,
          (seq, existing) => existing != null
              // `copyWith(ts: null)` keeps the stored ts — the fallback above.
              // Review F6 — a row that was confirmed already keeps its time:
              // the echo of a repeated id is not a new acceptance.
              ? existing.copyWith(
                  pending: false,
                  ts: existing.pending ? acceptedAt : null,
                )
              : MessageRecord(
                  id: id,
                  seq: seq,
                  role: MsgRole.user,
                  text: text,
                  image: image == null
                      ? null
                      : MessageImage(data: image.data, mime: image.mime),
                  ts: acceptedAt ?? DateTime.now(),
                  // Plan/127 — a foreign-device echo (no local optimistic
                  // row) must carry the delivery marker so every owner
                  // renders the same steer/follow-up bubble from the echoed
                  // streaming_behavior.
                  steering:
                      streamingBehavior == UserMessageStreamingBehavior.steer,
                  followUp:
                      streamingBehavior ==
                      UserMessageStreamingBehavior.followUp,
                ),
        );
        // Steering/follow-up input should not start/replace the working turn
        // bubble (steer injects into the running turn; follow-up queues behind
        // it — its own turn streams later, attributed to this id).
        if (streamingBehavior == UserMessageStreamingBehavior.steer ||
            streamingBehavior == UserMessageStreamingBehavior.followUp) {
          _setActivity(SessionActivity.working, preview: text);
        } else {
          _setWorking(true, preview: text, replyTo: id);
          // Show the thinking cursor for this turn (foreign-device echo, or the
          // local echo when the send-seed was already cleared). Guarded so it
          // never wipes a buffer that's already accumulating for this id.
          if (_streaming?.inReplyTo != id) {
            _emitStreaming(StreamingMessage(inReplyTo: id));
          }
        }

      case ToolRequest(
        :final toolCallId,
        :final tool,
        :final args,
        :final ts,
        :final replyTs,
      ):
        // Sequential ordering: close the current text segment as its own row
        // BEFORE the tool, so "narration → command → narration" renders in
        // order instead of all text landing after the commands.
        _finalizeSegment();
        // Plan/172 — execution START: the Pi's clock when the frame is
        // stamped, else its arrival (pre-172 extension). `reply_ts` names the
        // LLM reply that issued the call (null for synthetic pairs).
        final startedAt = ts != null
            ? DateTime.fromMillisecondsSinceEpoch(ts)
            : DateTime.now();
        // ignore: discarded_futures
        _upsert(
          MsgRole.tool,
          toolCallId,
          (seq, existing) =>
              existing ??
              MessageRecord(
                id: toolCallId,
                seq: seq,
                role: MsgRole.tool,
                ts: startedAt,
                tool: ToolEventData(
                  toolCallId: toolCallId,
                  tool: tool,
                  args: args,
                  startedAtMs: startedAt.millisecondsSinceEpoch,
                  replyAtMs: replyTs,
                ),
              ),
        );

      case ToolResult(
        :final toolCallId,
        :final result,
        :final error,
        :final ts,
        :final durationMs,
      ):
        // ignore: discarded_futures
        _upsert(MsgRole.tool, toolCallId, (seq, existing) {
          final base =
              existing?.tool ??
              ToolEventData(toolCallId: toolCallId, tool: 'unknown');
          // Plan/172 — execution END on the same clock as the start: the
          // Pi's when stamped, else this frame's arrival. The start is what
          // the request recorded live. A row first seen from HISTORY has no
          // live start, and its row time is the LLM reply's start (not an
          // execution start), so it is left alone: the replay path owns it.
          final endedAt = ts != null
              ? DateTime.fromMillisecondsSinceEpoch(ts)
              : DateTime.now();
          final endedMs = endedAt.millisecondsSinceEpoch;
          // Rows persisted before plan/172 have no timing fields; their row
          // time IS the request's arrival, so it still serves as the start.
          final recordedStart =
              base.startedAtMs ??
              (base.replyAtMs == null
                  ? existing?.ts.millisecondsSinceEpoch
                  : null);
          // Never a negative span: drop the start rather than show a lie if
          // the two ends ever disagree.
          final startMs = recordedStart != null && recordedStart <= endedMs
              ? recordedStart
              : null;
          final duration =
              durationMs ?? (startMs != null ? endedMs - startMs : null);
          return (existing ??
                  MessageRecord(
                    id: toolCallId,
                    seq: seq,
                    role: MsgRole.tool,
                    ts: endedAt,
                  ))
              .copyWith(
                tool: base.withTiming(
                  status: error != null
                      ? ToolEventStatus.failed
                      : ToolEventStatus.completed,
                  result: result,
                  error: error,
                  replyAtMs: base.replyAtMs,
                  startedAtMs: startMs,
                  endedAtMs: endedMs,
                  durationMs: duration,
                ),
              );
        });

      case Cancelled(:final targetId):
        _pendingSendTimers.remove(targetId)?.cancel();
        _discardStreamingState();
        // Plan/189 — like the TUI's Escape, which returns queued messages to
        // the editor, the stopped turn gives its attachments back. One it
        // never confirmed goes back with the reason; one that only waited for
        // after the turn simply stays in the composer.
        final stopped = _attachmentSends.remove(targetId);
        if (stopped != null) {
          _park(
            stopped,
            PendingAttachmentStatus.notDelivered,
            detail: _turnStoppedDetail,
          );
        }
        _holdQueuedForStoppedTurn();
        // Cancel is stop-generation, not delete-history. Only drop a local
        // optimistic row that never got confirmed by the Pi echo; preserve
        // confirmed user/tool rows as the audit trail of what happened.
        // ignore: discarded_futures
        _removePendingById(targetId);
        _clearSteeringLabels();
        _setWorking(false);

      case Bye(:final rawReason):
        if (!_eventController.isClosed) {
          _eventController.add(PeerWentOffline(rawReason));
        }
        _clearSteeringLabels();
        _setWorking(false);
        final peer = _conn.activePeer;
        if (peer != null) {
          // ignore: discarded_futures
          _conn.switchTo(peer);
        }

      case SessionHistory():
        // Retry bookkeeping: the terminal frame (eos) answers the request.
        final rec = _pendingSyncs[msg.inReplyTo];
        if (msg.eos) {
          _pendingSyncs.remove(msg.inReplyTo);
          if (_pendingSyncs.isEmpty) _cancelSyncRetryTimer();
          // Plan/170 — newest-page settle arms the stale-badge healer.
          if (rec?.limit == null) _armAskBadgeHeal();
        }
        // Plan/145 — re-baseline the ledger cursor to the snapshot (closes
        // the race with frames broadcast during the sync computation).
        // Review: the cursor is persisted only AFTER the snapshot rows
        // landed — a crash in between must not restore a cursor that
        // acknowledges history the message box never received.
        final baselineAdvanced = _ledgerBaselineFromHistory(msg);
        _applyHistory(msg, wasLoadMore: rec?.limit != null).then((_) {
          if (baselineAdvanced) _persistLedgerCursor();
        });

      case SyncNeeded(:final reason):
        // Plan/145 — the Pi's journal can't cover our gap (ring overflow) or
        // the epoch moved: heal via a full session_sync. Held frames flush
        // through the escape path so nothing stalls behind the hole.
        ledgerSyncNeeded++;
        debugPrint('[ledger] sync_needed ($reason) — full session_sync');
        if (_ledgerHeld.isNotEmpty) {
          _ledgerHoldTimer?.cancel();
          _ledgerHoldTimer = null;
          _ledgerHoldEscape();
        } else {
          requestSync();
        }

      case ErrorMessage(:final inReplyTo, :final code, :final message):
        // Plan/189 — the Pi refused one attachment send. That is about this
        // message, not about the turn: no warning row, the running turn stays.
        if (_parkRefusedAttachment(inReplyTo, code, message)) break;
        if (code.contains('unknown_peer')) {
          if (!_eventController.isClosed) {
            _eventController.add(const PairingRevoked());
          }
          break;
        }
        // PR #34 review — provider errors must not eat the streamed tail.
        // The last agent_chunk and this error can land inside the same 16ms
        // paint window; _discardStreamingState would cancel the flush timer
        // and silently drop it. Finalize like agent_done/tool boundaries do:
        // persist whatever text exists as an assistant row, then show the ⚠.
        _finalizeSegment();
        _clearSteeringLabels();
        _setWorking(false);
        // ignore: discarded_futures
        _upsert(
          MsgRole.assistant,
          _newId(),
          (seq, _) => MessageRecord(
            id: 'err_$seq',
            seq: seq,
            role: MsgRole.assistant,
            text: '⚠ $code: $message',
            ts: DateTime.now(),
          ),
        );

      case Compaction(:final summary, :final tokensBefore, :final ts):
        _writeCompaction(summary, tokensBefore, ts);

      case ExtensionUiRequest():
        // Plan/100/129 — update the durable current request (SSOT), then ping
        // live listeners. The cached value survives no-listener windows
        // (backgrounded / cold-start / mid-reconnect); the broadcast stream
        // alone does not. Stale replays (resolved flows, PR #49 review) are
        // dropped BEFORE the stream so they can't resurrect a sheet.
        if (_handleExtensionUiRequest(msg)) {
          _extensionUiController.add(msg);
        }
        break;
      case Pong():
      case PairOk():
      case PairError():
      case ActionOk():
      case ActionError():
      case ModelsList():
      // Plan/170 — pending-ask fanout hints are owned by ConnectionManager
      // (peer attribution) + PendingAskNotifications (badge/notification);
      // the ask sheet itself still arrives via the room's own frames below.
      case PendingAsk():
      // Plan/168 — daemon_control acks are owned by ActionsRepository
      // (device-daemon repair), not the message sync.
      case DaemonControlOk():
      // Plan/107 — git status replies are owned by ActionsRepository
      // (session-info dialog), not the message sync.
      case GitStatusResult():
      // Plan/157 — reset-card redemption replies are owned by
      // ActionsRepository (Home header chip), not the message sync.
      case PlanResetResult():
      // Plan/108 — terminal-launch replies are owned by ActionsRepository
      // (quick action / session menu), not the message sync.
      case OpenTerminalResult():
      // Plan/112 — worktree tracking replies are owned by ActionsRepository
      // (session-info dialog), not the message sync.
      case ListWorktreesResult():
      case RemoveWorktreeResult():
      // Plan/158 — forget_room replies are owned by ActionsRepository
      // (consolidated session cleanup), not the message sync.
      case ForgetRoomResult():
      // Plan/121 — discovered projects reply is owned by ActionsRepository
      // (Projects screen), not the message sync.
      case ListProjectsResult():
      // api.changeLayout — orchestrate reply is owned by ActionsRepository
      // (Quick Actions), not the message sync.
      case ChangeLayoutResult():
      // Plan/124 — start-session (revive) reply is owned by ActionsRepository
      // (Home session menu), not the message sync.
      case StartSessionResult():
      // Plan/173 — device_info replies are owned by ActionsRepository
      // (start sheet: device and agent pickers), not the message sync.
      case DeviceInfoResult():
      // Plan/149 — set-session-ref replies are owned by ActionsRepository,
      // not the message sync.
      case SetSessionRefResult():
        break;
    }
    // Plan/145 — with this frame applied, held followers may now be
    // contiguous (a journal replay just filled the hole).
    if (stamped) _drainLedgerHeld();
  }

  /// Plan/32 — persist a compaction as a system row so it renders a system
  /// bubble in the chat and survives a re-sync. Keyed by `ts` when present so
  /// the live message and its history replay collapse to one row.
  void _writeCompaction(String summary, int? tokensBefore, int? ts) {
    final id = 'compaction_${ts ?? uuid7()}';
    final when = ts != null
        ? DateTime.fromMillisecondsSinceEpoch(ts)
        : DateTime.now();
    // ignore: discarded_futures
    _upsert(
      MsgRole.compaction,
      id,
      (seq, existing) =>
          existing ??
          MessageRecord(
            id: id,
            seq: seq,
            role: MsgRole.compaction,
            text: summary,
            tokensBefore: tokensBefore,
            ts: when,
          ),
    );
  }

  Future<void> _applyHistory(SessionHistory h, {bool wasLoadMore = false}) async {
    final epk = _activeEpk;
    if (epk == null) return;
    // Plan/140 C — the keeper (durable-history mirror) served this page:
    // no live agent behind the session → chat shows the offline banner.
    _setPiOffline(h.offline);
    // Plan/111/128 — track truncation (mirrors the server's `has_more`) and
    // thread the backward-paging cursor for `loadMore`.
    if (h.truncated != _truncated) {
      _truncated = h.truncated;
      _truncatedController.add(_truncated);
    }
    _nextBefore = h.nextBefore;
    final room = _activeRoomId;
    final rows = _convertHistory(h.events);
    final started = h.sessionStartedAt;
    await _enqueue(() async {
      if (_activeEpk != epk || _activeRoomId != room) return;
      // Safety net: never merge before the dedupe index is loaded from the
      // box, or every existing row would look "new" and re-append as a
      // duplicate. `_loadIndex` (via activate) always runs first on the
      // serialized write chain, so this only guards an out-of-order frame.
      if (!_indexLoaded) {
        debugPrint('[history] drop frame: index not loaded yet');
        return;
      }
      final box = await _boxes.msgsBox(epk, room);
      // Strategy fix (2026-08-21): overlap vs PRE-merge local state decides
      // auto gap-fill after the merge (see _maybeGapFill).
      final hadOverlap = rows.any(
        (r) => _idToSeq.containsKey(_key(r.role, r.id)),
      );

      // Plan/128 — durable append-only merge. The box is NO LONGER a
      // substitutive mirror of the server's in-memory buffer. Each history
      // row is merged by `<role>:<id>`: a row new to this box appends at
      // `_nextSeq`; a row we already have is left untouched (its local content
      // is at least as rich as the replay — tool results, follow-up/steer
      // flags — so we never downgrade it). NOTHING is deleted on a
      // same-session sync.
      //
      // This fixes two symptoms at once:
      //  - "disappears offline / after Pi restart": an empty server history
      //    (buffer wiped by a process restart) used to delete every local row;
      //    now an empty `events` list with an unchanged session is a no-op.
      //  - "only the latest 30": rows that scrolled off the server window are
      //    kept locally instead of being reaped on the next reconnect.
      //
      // The ONLY path that clears the box is a genuine session change
      // (`session_started_at` differs from the one we persisted for this
      // (epk, room) and is non-zero — a fresh conversation). A `0` value means
      // a legacy/no-session Pi: treat as "nothing new", never wipe.
      // Plan/128 (review C1) — DON'T wipe on a bare session_started_at change:
      // a Pi PROCESS RESTART restamps it (Date.now()) even though the SAME
      // transcript is resumed, which would discard already-loaded history —
      // the core durability scenario. Treat it as a new session only when the
      // incoming page is also CONTENT-DISJOINT from local (no id overlap ⇒ not
      // a restart re-send) AND it's a newest-page sync (a backward loadMore's
      // older rows are disjoint by id but are the same session, excluded by
      // ts). A restart re-sends rows we already have ⇒ overlap ⇒ no wipe.
      var isNewSession = started != 0 &&
          _storedSessionStartedAtDiffers(epk, room, started) &&
          _idToSeq.isNotEmpty;
      if (isNewSession) {
        final overlaps =
            rows.any((r) => _idToSeq.containsKey(_key(r.role, r.id)));
        if (overlaps) {
          isNewSession = false;
        } else {
          // A loadMore page is disjoint by id but is the same session; its max
          // ts is strictly older than the local box's newest — exclude it.
          int? localMax;
          for (final k in box.keys) {
            final t = MessageRecord.fromJson(_coerce(box.get(k)))
                .ts
                .millisecondsSinceEpoch;
            if (localMax == null || t > localMax) localMax = t;
          }
          final incomingMax = rows.fold<int>(
            0,
            (m, r) {
              final t = r.ts.millisecondsSinceEpoch;
              return t > m ? t : m;
            },
          );
          if (localMax != null && incomingMax < localMax) isNewSession = false;
        }
      }
      if (isNewSession) {
        await box.clear();
        _idToSeq.clear();
        _nextSeq = 0;
        // Plan/149 (PR #71 review) — the local seq space restarts; the
        // durable read marker must restart with it (see clearActiveSession).
        _boxes.clearReadMarker(epk, room);
      }

      for (final row in rows) {
        final mapKey = _key(row.role, row.id);
        final existingSeq = _idToSeq[mapKey];
        if (existingSeq == null) {
          // Plan/178 step 3 — a history user row that names one of ours IS
          // that message. The local copy is the richer one (steer and
          // follow-up flags, the echo's time, an image), so it is kept and
          // moved under the Pi's id: the id every later re-sync names, so
          // the row is recognised instead of appended again. Our own id
          // stays as its alias, because a consumed steer looks the row up by
          // it. Before this, the echoed row and the re-synced one were two
          // bubbles of one message, and a pending send was never confirmed
          // by history.
          if (row.role == MsgRole.user) {
            final originId = row.originId;
            final oursSeq = originId == null
                ? null
                : _idToSeq[_key(MsgRole.user, originId)];
            final oursRaw = oursSeq == null ? null : box.get(oursSeq);
            final ours = oursRaw == null
                ? null
                : MessageRecord.fromJson(_coerce(oursRaw));
            if (ours != null && oursSeq != null) {
              if (ours.pending) _pendingSendTimers.remove(originId!)?.cancel();
              // Plan/189 — the Pi's history names one of ours: it has the
              // message, so nothing stays parked or in flight for it.
              if (originId != null) {
                _attachmentSends.remove(originId);
                _discardParked(originId);
              }
              _idToSeq[mapKey] = oursSeq;
              await box.put(
                oursSeq,
                ours
                    .copyWith(
                      id: row.id,
                      originId: originId,
                      pending: false,
                      // Plan/172 — a row the echo never reached takes the
                      // Pi's time from history: one clock per transcript.
                      ts: ours.pending ? row.ts : null,
                    )
                    .toJson(),
              );
              continue;
            }
          }
          // Plan/145 (verification round) — text that was live-streamed sits
          // in the box under a throwaway `agent_<uuid>` id (finalize rows are
          // per-segment; history rows are per-block with amsg ids / legacy
          // reply ids — different id spaces). Exact-text match (bounded to a
          // 5-minute window) ⇒ the sync row is the authoritative copy of the
          // same message: re-key the streamed row IN PLACE (same seq = same
          // chronology) instead of appending a duplicate bubble. Without
          // this, every post-turn re-sync duplicated the streamed text — and
          // a mid-turn reconnect (lost tail) duplicated the head AND dropped
          // the tail blocks that shared the legacy reply id.
          if (row.role == MsgRole.assistant) {
            MapEntry<String, int>? streamed;
            for (final e in _idToSeq.entries) {
              if (!e.key.startsWith('assistant:agent_')) continue;
              final rec = MessageRecord.fromJson(_coerce(box.get(e.value)));
              if (rec.text == row.text &&
                  (rec.ts.difference(row.ts).abs())
                      .compareTo(const Duration(minutes: 5)) <
                      0) {
                streamed = e;
                break;
              }
            }
            if (streamed != null) {
              _idToSeq.remove(streamed.key);
              _idToSeq[mapKey] = streamed.value;
              await box.put(
                streamed.value,
                row.copyWith(seq: streamed.value).toJson(),
              );
              continue;
            }
          }
          // New to this box → append. `_nextSeq` is a monotonic storage
          // identity; it stays chronological for the initial sync + live
          // appends (the only paths in this step). Backward paging
          // (plan/128 step 5) will switch display ordering to `ts` so older
          // pages can slot in correctly.
          final seq = _nextSeq++;
          _idToSeq[mapKey] = seq;
          await box.put(seq, row.copyWith(seq: seq).toJson());
        } else {
          // Already have it. History doesn't carry pending/follow-up/steer,
          // so keep the local row verbatim — only confirm delivery if it was a
          // pending user send the Pi has now echoed back, or complete a tool
          // row whose request/result arrived in separate pages (review C5).
          final curRaw = box.get(existingSeq);
          if (curRaw == null) {
            await box.put(existingSeq, row.copyWith(seq: existingSeq).toJson());
            continue;
          }
          final existing = MessageRecord.fromJson(_coerce(curRaw));
          if (existing.pending && !row.pending) {
            _pendingSendTimers.remove(row.id)?.cancel();
            await box.put(
              existingSeq,
              existing.copyWith(pending: false).toJson(),
            );
          } else if (existing.role == MsgRole.tool &&
              row.role == MsgRole.tool) {
            // Plan/128 (review C5) — a tool_request and its tool_result can
            // split across cursor pages (a result-only page makes an 'unknown'
            // tool row). Merge whichever side is missing so the persisted tool
            // event ends up complete (name/args + status/result/error).
            final merged = _mergeTool(existing, row);
            if (merged != null) {
              await box.put(existingSeq, existing.copyWith(tool: merged).toJson());
            }
          }
        }
      }
      // Plan/128 step 6 — optional local retention cap. Trim the OLDEST rows
      // (by ts; seq isn't chronological under backward paging) once the box
      // exceeds cap+headroom, down to `cap`. Hysteresis (cap+headroom trigger,
      // cap floor) avoids evicting on every single merge. Default off (null)
      // ⇒ the box grows without bound. Cost is O(N log N) with N = box.length,
      // and only runs when over the trigger, so steady-state merges skip it.
      final cap = localHistoryMax;
      if (cap != null &&
          cap > 0 &&
          box.length > cap + _retentionHeadroom(cap)) {
        final byTs = <MapEntry<int, DateTime>>[];
        for (final k in box.keys) {
          final seq = (k as num).toInt();
          byTs.add(
            MapEntry(seq, MessageRecord.fromJson(_coerce(box.get(k))).ts),
          );
        }
        byTs.sort((a, b) {
          final t = a.value.compareTo(b.value);
          return t != 0 ? t : a.key.compareTo(b.key);
        });
        final evictCount = box.length - cap;
        final victims = <int>{};
        for (final e in byTs.take(evictCount)) {
          victims.add(e.key);
          await box.delete(e.key);
        }
        // Drop dedupe entries pointing at evicted seqs so a later re-sync of
        // an evicted id re-appends cleanly instead of resurrecting at a stale
        // (now-vacant) seq.
        _idToSeq.removeWhere((_, seq) => victims.contains(seq));
      }
      _indexLoaded = true;
      _maybeGapFill(h, hadOverlap: hadOverlap, wasLoadMore: wasLoadMore);
    });
    if (_activeEpk == epk && _activeRoomId == room) {
      _updateIndex(
        (cur) => cur.copyWith(
          sessionStartedAt: DateTime.fromMillisecondsSinceEpoch(started),
        ),
      );
    }
  }

  /// Plan/128 — true if the session we persisted for `(epk, room)` has a
  /// different `session_started_at` than [started] (i.e. a new conversation
  /// started on the Pi). Sync read of the index box. False when nothing is
  /// stored yet (first sync) — the first contact never clears.
  bool _storedSessionStartedAtDiffers(String epk, String room, int started) {
    final raw = _boxes.sessionsIndexBox().get(LocalBoxes.sessionKey(epk, room));
    if (raw is! Map) return false;
    final stored = SessionIndexRecord.fromJson(
      raw.cast<String, dynamic>(),
    ).sessionStartedAt;
    return stored != null && stored.millisecondsSinceEpoch != started;
  }

  /// Hysteresis headroom for the retention cap (plan/128 step 6): evict only
  /// once the box exceeds `cap + headroom`, then trim down to `cap`. 10% of
  /// cap (min 1) so steady-state merges don't evict one row at a time.
  static int _retentionHeadroom(int cap) => math.max(1, cap ~/ 10);

  /// Plan/128 (review C5) — combine a tool_request and tool_result that arrived
  /// in separate cursor pages into one complete row: name/args from the
  /// request, status/result/error from the result. Returns null when the local
  /// row is already at least as complete (no write needed).
  ToolEventData? _mergeTool(MessageRecord a, MessageRecord b) {
    final ta = a.tool;
    final tb = b.tool;
    if (ta == null || tb == null) return null;
    bool hasName(ToolEventData t) => t.tool != 'unknown' && t.tool.isNotEmpty;
    final nameSrc = hasName(ta) ? ta : (hasName(tb) ? tb : ta);
    final args = ta.args ?? tb.args;
    final bDone = tb.status == ToolEventStatus.completed ||
        tb.status == ToolEventStatus.failed;
    // Prefer the completed side for status/result/error; falls back to `ta`.
    final status = bDone ? tb.status : ta.status;
    final result = bDone ? tb.result : ta.result;
    final error = bDone ? tb.error : ta.error;
    // Plan/172 — the execution window is taken as ONE SET from the side that
    // knows more. The local row may be on the phone's clock (a pre-172
    // extension left the app stamping arrival) while the replay is on the
    // Pi's: splicing a start from one with an end from the other would
    // fabricate a wrong span. Ranking: a complete window (start + end) wins,
    // then the richer set, then the local row (never downgrade on a tie).
    final timing = _richerTiming(ta, tb);
    if (nameSrc.tool == ta.tool &&
        args == ta.args &&
        status == ta.status &&
        result == ta.result &&
        error == ta.error &&
        timing.replyAtMs == ta.replyAtMs &&
        timing.startedAtMs == ta.startedAtMs &&
        timing.endedAtMs == ta.endedAtMs &&
        timing.durationMs == ta.durationMs) {
      return null; // local row already complete; no write
    }
    return ToolEventData(
      toolCallId: ta.toolCallId,
      tool: nameSrc.tool,
      args: args,
      status: status,
      result: result,
      error: error,
      replyAtMs: timing.replyAtMs,
      startedAtMs: timing.startedAtMs,
      endedAtMs: timing.endedAtMs,
      durationMs: timing.durationMs,
    );
  }

  static bool _hasWindow(ToolEventData t) =>
      t.startedAtMs != null && t.endedAtMs != null;

  /// Plan/172 — which of two tool rows carries the better execution window
  /// (see [_mergeTool]). Never mixes fields between the two.
  static ToolEventData _richerTiming(
    ToolEventData local,
    ToolEventData replay,
  ) {
    final windowLocal = _hasWindow(local);
    final windowReplay = _hasWindow(replay);
    if (windowLocal != windowReplay) return windowLocal ? local : replay;
    if (local.timingFieldCount != replay.timingFieldCount) {
      return local.timingFieldCount > replay.timingFieldCount ? local : replay;
    }
    return local;
  }

  List<MessageRecord> _convertHistory(List<SessionHistoryEvent> events) {
    final out = <MessageRecord>[];
    var seq = 0;
    for (final e in events) {
      switch (e) {
        case UserInputEvt(:final id, :final text, :final image, :final originId):
          out.add(
            MessageRecord(
              id: id,
              seq: seq++,
              role: MsgRole.user,
              text: text,
              image: image == null
                  ? null
                  : MessageImage(data: image.data, mime: image.mime),
              ts: DateTime.fromMillisecondsSinceEpoch(e.ts),
              // Plan/178 — kept, so that a sent delegation can be matched to
              // this row, and so that a later merge can tell it from the
              // echoed copy of the same message.
              originId: originId,
            ),
          );
        case AgentMessageEvt(:final inReplyTo, :final id, :final text):
          out.add(
            MessageRecord(
              // Plan/145 (verification round) — prefer the unique block id;
              // `inReplyTo` is shared by every block of a turn and collapses
              // them on the merge (first block wins, rest dropped).
              id: id ?? inReplyTo,
              seq: seq++,
              role: MsgRole.assistant,
              text: text,
              ts: DateTime.fromMillisecondsSinceEpoch(e.ts),
            ),
          );
        case ToolRequestEvt(:final toolCallId, :final tool, :final args):
          out.add(
            MessageRecord(
              id: toolCallId,
              seq: seq++,
              role: MsgRole.tool,
              ts: DateTime.fromMillisecondsSinceEpoch(e.ts),
              // Plan/172 — a replayed request carries the LLM reply's own START
              // (the SDK records no per-call start), so that is its replyAt.
              // The execution window comes from the result below; the row's
              // `ts` keeps its historical meaning (ordering, retention).
              tool: ToolEventData(
                toolCallId: toolCallId,
                tool: tool,
                args: args,
                replyAtMs: e.ts,
              ),
            ),
          );
        case ToolResultEvt(
          :final toolCallId,
          :final result,
          :final error,
          :final ts,
          :final durationMs,
        ):
          final idx = out.lastIndexWhere(
            (m) => m.role == MsgRole.tool && m.tool?.toolCallId == toolCallId,
          );
          final status = error != null
              ? ToolEventStatus.failed
              : ToolEventStatus.completed;
          // Plan/172 — the result's ts is the execution END. The SDK's
          // recorded wall time yields the START (= ts − duration) exactly; a
          // legacy session without it leaves the start UNKNOWN rather than
          // borrowing the reply time (which can be minutes too early for a
          // queued parallel call).
          final startMs = durationMs != null ? ts - durationMs : null;
          // The index filter above matched on `tool?.toolCallId`, so `cur`
          // is non-null here in practice; the null branch costs nothing.
          final cur = idx >= 0 ? out[idx].tool : null;
          if (idx >= 0 && cur != null) {
            out[idx] = out[idx].copyWith(
              tool: cur.withTiming(
                status: status,
                result: result,
                error: error,
                replyAtMs: cur.replyAtMs,
                startedAtMs: startMs,
                endedAtMs: ts,
                durationMs: durationMs,
              ),
            );
          } else {
            out.add(
              MessageRecord(
                id: toolCallId,
                seq: seq++,
                role: MsgRole.tool,
                ts: DateTime.fromMillisecondsSinceEpoch(ts),
                tool: ToolEventData(
                  toolCallId: toolCallId,
                  tool: 'unknown',
                  status: status,
                  result: result,
                  error: error,
                  startedAtMs: startMs,
                  endedAtMs: ts,
                  durationMs: durationMs,
                ),
              ),
            );
          }
        case CompactionEvt(:final summary, :final tokensBefore):
          out.add(
            MessageRecord(
              id: 'compaction_${e.ts}',
              seq: seq++,
              role: MsgRole.compaction,
              text: summary,
              tokensBefore: tokensBefore,
              ts: DateTime.fromMillisecondsSinceEpoch(e.ts),
            ),
          );
        case AgentFileRefEvt(
          :final fileId,
          :final kind,
          :final viewer,
          :final mime,
          :final name,
          :final bytes,
          :final caption,
          :final allowNetwork,
        ):
          // Plan/158 — a file ref merged into a history page. Metadata only
          // (the Pi never puts base64 in a history payload); the bubble
          // fetches bytes on demand. Row id = fileId, mirroring the live row
          // so a ref seen live AND replayed from history dedupes on merge.
          out.add(
            MessageRecord(
              id: fileId,
              seq: seq++,
              role: MsgRole.assistant,
              text: caption,
              file: MessageFile(
                kind: kind,
                viewer: viewer,
                data: null,
                mime: mime,
                allowNetwork: allowNetwork,
                fileId: fileId,
                name: name,
                bytes: bytes,
              ),
              ts: DateTime.fromMillisecondsSinceEpoch(e.ts),
            ),
          );
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Box write helpers (all serialised through _enqueue)
  // ---------------------------------------------------------------------------

  String _key(MsgRole role, String id) => '${role.name}:$id';

  Future<void> _loadIndex() {
    final epk = _activeEpk;
    if (epk == null) return Future<void>.value();
    final room = _activeRoomId;
    return _enqueue(() async {
      if (_activeEpk != epk || _activeRoomId != room) return;
      final box = await _boxes.msgsBox(epk, room);
      _idToSeq.clear();
      _nextSeq = 0;
      for (final k in box.keys) {
        final seq = (k as num).toInt();
        final r = MessageRecord.fromJson(_coerce(box.get(k)));
        _idToSeq[_key(r.role, r.id)] = seq;
        // Plan/178 step 3 — a row moved under the Pi's id keeps our id as an
        // alias (see _applyHistory), so a consumed steer still finds it.
        // Never over a real row that carries that id.
        final originId = r.originId;
        if (originId != null) {
          _idToSeq.putIfAbsent(_key(MsgRole.user, originId), () => seq);
        }
        _nextSeq = math.max(_nextSeq, seq + 1);
        // Re-arm the no-echo backstop for any pending row this session owns, so
        // a bubble persisted across an app restart / quick session-switch is
        // reaped by its `ts` instead of spinning forever (already-stale → fires
        // immediately). Timers were cleared by _resetTurnState before this load.
        if (r.role == MsgRole.user && r.pending) _armSendTimeout(r.id, r.ts);
      }
      _indexLoaded = true;
      // Plan/145 (verification round) — resume the room's persisted ledger
      // cursor: a process death mid-stream must still detect its hole.
      final ledgerRaw = _boxes
          .runtimeBox()
          .get('ledger:${LocalBoxes.sessionKey(epk, room)}');
      if (ledgerRaw is Map) {
        _persistedLedgerEpoch = (ledgerRaw['epoch'] as num?)?.toInt();
        _persistedLedgerContig = (ledgerRaw['contig'] as num?)?.toInt() ?? 0;
      } else {
        _persistedLedgerEpoch = null;
        _persistedLedgerContig = 0;
      }
      _ledgerReady = true;
      _flushPreLedgerQueue();
    });
  }

  /// Replays the pre-activation queue in arrival order once the durable
  /// cursor is known (see [_ledgerReady]).
  void _flushPreLedgerQueue() {
    if (_preLedgerQueue.isEmpty) return;
    final queued = _preLedgerQueue.toList();
    _preLedgerQueue.clear();
    for (final m in queued) {
      _onServerMessage(m);
    }
  }

  Future<void> _upsert(
    MsgRole role,
    String id,
    MessageRecord Function(int seq, MessageRecord? existing) build,
  ) {
    final epk = _activeEpk;
    if (epk == null) return Future<void>.value();
    final room = _activeRoomId;
    return _enqueue(() async {
      final active = _activeEpk == epk && _activeRoomId == room;
      if (!active) return;
      final box = await _boxes.msgsBox(epk, room);
      final mapKey = _key(role, id);
      final existingSeq = _idToSeq[mapKey];
      if (existingSeq != null) {
        final existing = MessageRecord.fromJson(_coerce(box.get(existingSeq)));
        await box.put(existingSeq, build(existingSeq, existing).toJson());
      } else {
        final seq = _nextSeq++;
        await box.put(seq, build(seq, null).toJson());
        _idToSeq[mapKey] = seq;
      }
    });
  }

  /// Remove a send's optimistic row from the box and the index. With
  /// [parkAttachmentRow] (plan/189), a user row that still carries an image
  /// is parked first instead of vanishing with it.
  Future<void> _reapPendingRow(String id, {required bool parkAttachmentRow}) {
    final epk = _activeEpk;
    if (epk == null) return Future<void>.value();
    final room = _activeRoomId;
    return _enqueue(() async {
      if (_activeEpk != epk || _activeRoomId != room) return;
      final box = await _boxes.msgsBox(epk, room);
      for (final role in MsgRole.values) {
        final seq = _idToSeq.remove(_key(role, id));
        if (seq == null) continue;
        final raw = parkAttachmentRow && role == MsgRole.user
            ? box.get(seq)
            : null;
        if (raw != null) {
          final row = MessageRecord.fromJson(_coerce(raw));
          final image = row.image;
          if (image != null) {
            _park(
              _AttachmentSend(
                epk: epk,
                room: room,
                id: id,
                text: row.text,
                images: [image],
                behavior: row.steering
                    ? UserMessageStreamingBehavior.steer
                    : row.followUp
                    ? UserMessageStreamingBehavior.followUp
                    : null,
                status: null,
              ),
              PendingAttachmentStatus.notDelivered,
              detail: _noConfirmationDetail,
            );
          }
        }
        await box.delete(seq);
      }
    });
  }

  void _clearSteeringLabel(String id) {
    final epk = _activeEpk;
    if (epk == null) return;
    final room = _activeRoomId;
    // ignore: discarded_futures
    _enqueue(() async {
      if (_activeEpk != epk || _activeRoomId != room) return;
      final box = await _boxes.msgsBox(epk, room);
      final seq = _idToSeq[_key(MsgRole.user, id)];
      if (seq == null) return;
      final raw = box.get(seq);
      if (raw == null) return;
      final existing = MessageRecord.fromJson(_coerce(raw));
      if (existing.role != MsgRole.user || !existing.steering) return;
      await box.put(seq, existing.copyWith(steering: false).toJson());
    });
  }

  void _clearSteeringLabels() {
    final epk = _activeEpk;
    if (epk == null) return;
    final room = _activeRoomId;
    // ignore: discarded_futures
    _enqueue(() async {
      if (_activeEpk != epk || _activeRoomId != room) return;
      final box = await _boxes.msgsBox(epk, room);
      for (final key in box.keys.toList()) {
        final raw = box.get(key);
        if (raw == null) continue;
        final existing = MessageRecord.fromJson(_coerce(raw));
        if (existing.role != MsgRole.user || !existing.steering) continue;
        await box.put(
          (key as num).toInt(),
          existing.copyWith(steering: false).toJson(),
        );
      }
    });
  }

  /// Plan/137 — relay NACK for the active room: the destination Pi is
  /// unreachable right now. Fail the pending steers (labels off) and surface
  /// one ⚠ row so the user knows WHY the message went nowhere — before this,
  /// a dead/phantom room black-holed the envelope and `steering…` spun
  /// forever (incident 2026-08-30, room `rcmoto_pi`).
  void _onRouteError(RouteErrorEvent e) {
    final epk = _activeEpk;
    if (epk == null || _activeRoomId != e.roomId) return;
    // RouteErrorEvent.epk is canonicalized by ConnectionManager; the active
    // epk may still be in the stored (url-safe) form — compare canonically.
    if (epk != e.epk && toStandardB64(epk) != e.epk) return;
    _clearSteeringLabels();
    // Reuse the provider-error rendering path (same ⚠ bubble).
    // ignore: discarded_futures
    _upsert(
      MsgRole.assistant,
      'route_err_${DateTime.now().millisecondsSinceEpoch}',
      (seq, _) => MessageRecord(
        id: 'route_err_$seq',
        seq: seq,
        role: MsgRole.assistant,
        text: '⚠ Not delivered — Pi is unreachable. It will reconnect '
            'automatically; resend when it is back online.',
        ts: DateTime.now(),
      ),
    );
  }

  Future<void> _removePendingById(String id) {
    final epk = _activeEpk;
    if (epk == null) return Future<void>.value();
    final room = _activeRoomId;
    return _enqueue(() async {
      if (_activeEpk != epk || _activeRoomId != room) return;
      final box = await _boxes.msgsBox(epk, room);
      for (final role in MsgRole.values) {
        final key = _key(role, id);
        final seq = _idToSeq[key];
        if (seq == null) continue;
        final raw = box.get(seq);
        if (raw == null) {
          _idToSeq.remove(key);
          continue;
        }
        final existing = MessageRecord.fromJson(_coerce(raw));
        if (!existing.pending) continue;
        _idToSeq.remove(key);
        await box.delete(seq);
      }
    });
  }

  void _setActivity(SessionActivity status, {String? preview}) {
    _updateIndex(
      (cur) => cur.copyWith(
        status: status,
        lastMessageAt: preview != null ? DateTime.now() : null,
        lastMessagePreview: preview,
      ),
    );
  }

  void _setQueuedMessages(List<QueuedMsg> items) {
    final next = List<QueuedMsg>.unmodifiable(items);
    if (_queuedMessages == next) return;
    _queuedMessages = next;
    if (!_queuedController.isClosed) _queuedController.add(next);
  }

  /// Single source of "the active session is working". Drives the in-memory
  /// flag/stream (chat pill) AND the durable session index (Home dot).

  void _syncTurnStateFromRoomMeta() {
    final epk = _activeEpk;
    if (epk == null) return;
    final remoteWorking = _conn.isRoomWorking(epk, _activeRoomId);
    if (remoteWorking) {
      _sawRemoteWorking = true;
      return;
    }
    if (_sawRemoteWorking && _working) {
      // Fix (2026-08-22, "final answer never renders"): the relay's
      // working=false fires on `turn_end`, which the Pi emits BEFORE
      // `agent_end` — so the room-meta broadcast can reach this listener
      // BEFORE the authoritative `agent_done` data frame clears the chain
      // of Ed25519 verifies. Discarding here erased the buffered turn text;
      // the late agent_done then finalized an EMPTY buffer and the final
      // answer never rendered. Finalize instead — persist the buffered text
      // as an assistant row (idempotent: agent_done's own finalize becomes a
      // no-op) and keep the stale-state self-healing for the empty case (no
      // text → no row, thinking cursor still clears).
      final text = _finalizeSegment();
      _setWorking(false, preview: text.isEmpty ? null : text);
    }
    _sawRemoteWorking = false;
    // Plan/189 — the relay says the room stopped working: an attachment
    // queued for after the turn may leave.
    _scheduleTurnEndSends();
  }

  void _setWorking(bool on, {String? preview, String? replyTo}) {
    _setActivity(
      on ? SessionActivity.working : SessionActivity.idle,
      preview: preview,
    );
    // Snapshot nullable field once; Dart won't promote mutable fields safely.
    final epk = _activeEpk;
    if (epk != null) {
      _conn.markRoomWorking(epk, _activeRoomId, on);
    }
    if (on) {
      if (replyTo != null) _workingReplyTo = replyTo;
    } else {
      _workingReplyTo = null;
      _sawRemoteWorking = false;
    }
    if (_working == on) return;
    _working = on;
    if (!_workingController.isClosed) _workingController.add(on);
  }

  void _updateIndex(SessionIndexRecord Function(SessionIndexRecord cur) build) {
    final epk = _activeEpk;
    if (epk == null) return;
    final room = _activeRoomId;
    // ignore: discarded_futures
    _enqueue(() async {
      final idx = _boxes.sessionsIndexBox();
      final key = LocalBoxes.sessionKey(epk, room);
      final raw = idx.get(key);
      final cur = raw is Map
          ? SessionIndexRecord.fromJson(raw.cast<String, dynamic>())
          : SessionIndexRecord(epk: epk, roomId: room);
      await idx.put(key, build(cur).toJson());
    });
  }

  void _writeRuntime() {
    final epk = _activeEpk;
    if (epk == null) return;
    final room = _activeRoomId;
    final s = _conn.status;
    final conn = switch (s) {
      StatusOnline() => RuntimeConnection.online,
      StatusConnecting() => RuntimeConnection.connecting,
      StatusRetrying() => RuntimeConnection.retrying,
      StatusOffline() => RuntimeConnection.offline,
      StatusSleeping() => RuntimeConnection.sleeping,
      StatusNoPeer() => RuntimeConnection.connecting,
    };
    final presence = (s is StatusOnline && _conn.isRoomLive(epk, room))
        ? RuntimePresence.alive
        : (s is StatusOnline ? RuntimePresence.stale : RuntimePresence.unknown);
    // ignore: discarded_futures
    _enqueue(() async {
      _boxes.runtimeBox().put(
        LocalBoxes.sessionKey(epk, room),
        RuntimeRecord(connection: conn, presence: presence).toJson(),
      );
    });
  }

  // ---------------------------------------------------------------------------
  // Streaming (in-memory only)
  // ---------------------------------------------------------------------------

  void _flushChunks() {
    if (_chunkBuffer.isEmpty) return;
    final delta = _chunkBuffer.toString();
    _chunkBuffer.clear();
    final cur = _streaming;
    if (cur != null && cur.inReplyTo == _chunkReplyTo) {
      _emitStreaming(cur.appendDelta(delta));
    } else {
      _emitStreaming(StreamingMessage(inReplyTo: _chunkReplyTo, buffer: delta));
    }
    StreamProbe.instance.emitted();
  }

  /// Persist the accumulated streaming text as a standalone assistant row
  /// (unique id, in chronological seq order) and clear the live cursor.
  /// Called at every tool boundary AND on agent_done so text/tool/text
  /// renders sequentially. No-op (just clears the cursor) when there's no
  /// text — so a tool-only or empty turn never leaves a blank bubble.
  /// Returns the finalized text (empty if none).
  String _finalizeSegment() {
    // Drain any coalesced delta still sitting in the 16ms buffer.
    _flushTimer?.cancel();
    _flushTimer = null;
    if (_chunkBuffer.isNotEmpty) {
      final delta = _chunkBuffer.toString();
      _chunkBuffer.clear();
      final cur = _streaming;
      _streaming = (cur != null && cur.inReplyTo == _chunkReplyTo)
          ? cur.appendDelta(delta)
          : StreamingMessage(inReplyTo: _chunkReplyTo, buffer: delta);
    }
    final text = _streaming?.buffer ?? '';
    if (text.isNotEmpty) {
      final id = 'agent_${uuid7()}';
      // Plan/172 — the row is stamped with the reply START (`_segStart`: the
      // Pi's assistant-message time when the chunks carried one), the same
      // value its replayed `agent_message` will carry. Finalization time is
      // not the message's time. Captured HERE: the upsert builder runs later
      // on the write chain, after `_segStart` has been reset below.
      final replyStartedAt = _segStart ?? DateTime.now();
      // ignore: discarded_futures
      _upsert(
        MsgRole.assistant,
        id,
        (seq, _) => MessageRecord(
          id: id,
          seq: seq,
          role: MsgRole.assistant,
          text: text,
          ts: replyStartedAt,
        ),
      );
    }
    _chunkReplyTo = '';
    _segStart = null;
    _emitStreaming(null);
    return text;
  }

  void _discardStreamingState() {
    _flushTimer?.cancel();
    _flushTimer = null;
    _chunkBuffer.clear();
    _chunkReplyTo = '';
    _segStart = null;
    // Cancel/Bye path: the turn is aborted or the channel is gone — a late
    // agent_done carrying the turn text must NOT resurrect healed rows for
    // a turn the user cancelled (session_sync remains the healing path).
    _reconcileTurnId = null;
    _reconcileStreamedText = '';
    _emitStreaming(null);
  }

  /// Reconciliation fallback (2026-08-22, "final answer never renders"):
  /// `agent_done.text` carries the Pi's cumulative turn text. If this turn
  /// was live-streamed here ([_reconcileTurnId] matches) and the server text
  /// is a strict prefix-extension of what we actually received, append the
  /// missing suffix as an assistant row. Deliberately conservative:
  ///  - no chunks seen for this turn in this process (app restart mid-turn,
  ///    replay) → skip — session_sync owns full healing (avoids duplicating
  ///    replayed rows);
  ///  - server text shorter than or not starting with the local stream →
  ///    skip — never fabricate or rewrite already-persisted segments;
  ///  - a duplicate agent_done → no-op (accumulator already advanced).
  void _reconcileTurnText(String turn, String? serverText) {
    if (serverText == null || serverText.isEmpty) return;
    if (_reconcileTurnId != turn) return;
    final local = _reconcileStreamedText;
    if (serverText.length <= local.length) return;
    if (!serverText.startsWith(local)) {
      debugPrint(
        '[reconcile] turn=$turn non-tail divergence '
        '(local=${local.length}ch) — leaving rows to session_sync',
      );
      return;
    }
    final missing = serverText.substring(local.length);
    _reconcileStreamedText = serverText;
    debugPrint(
      '[reconcile] turn=$turn healing lost tail (${missing.length}ch)',
    );
    final id = 'agent_${uuid7()}';
    // ignore: discarded_futures
    _upsert(
      MsgRole.assistant,
      id,
      (seq, _) => MessageRecord(
        id: id,
        seq: seq,
        role: MsgRole.assistant,
        text: missing,
        ts: DateTime.now(),
      ),
    );
  }

  void _emitStreaming(StreamingMessage? s) {
    _streaming = s;
    if (!_streamingController.isClosed) _streamingController.add(s);
  }

  // ---------------------------------------------------------------------------

  Future<void> _enqueue(Future<void> Function() op) {
    final next = _writeChain.then((_) => op());
    _writeChain = next.catchError((Object _, StackTrace _) {});
    return next;
  }

  static Map<String, dynamic> _coerce(dynamic raw) {
    if (raw is Map<String, dynamic>) return raw;
    if (raw is Map) return raw.cast<String, dynamic>();
    return <String, dynamic>{};
  }

  static String _preview(String text, MessageImage? image) {
    if (text.isEmpty && image != null) return '📷 Image';
    return text.length <= 80 ? text : '${text.substring(0, 80)}…';
  }

  static String _newId() => 'cli_${uuid7()}';

  @override
  void dispose() {
    _flushTimer?.cancel();
    _turnEndSendTimer?.cancel();
    _syncDebounce?.cancel();
    _runDoneSyncDebounce?.cancel();
    _ledgerHoldTimer?.cancel();
    _ledgerTailTimer?.cancel();
    _askBadgeHealTimer?.cancel();
    _cancelSyncRetryTimer();
    _cancelAllSendTimers();
    _connSub?.cancel();
    _msgSub?.cancel();
    _roomsSub?.cancel();
    _presenceSub?.cancel();
    _routeErrorSub?.cancel();
    _runDoneSub?.cancel();
    _streamingController.close();
    _eventController.close();
    _extensionUiController.close();
    _workingController.close();
    _queuedController.close();
    _pendingAttachmentsController.close();
    _truncatedController.close();
    _piOfflineController.close();
  }
}

/// Strategy fix (2026-08-21) — an in-flight session_sync awaiting its
/// terminal (eos) reply, tracked for re-send when the reply is lost to a
/// relay drop / PC reconnect. `limit != null` marks a backward (loadMore)
/// page, which the gap-fill logic treats differently from a newest page.
class _PendingSyncRequest {
  final String id;
  final int? limit;
  final String? before;
  int attempts = 0;

  _PendingSyncRequest({required this.id, this.limit, this.before});
}

/// Plan/189 — one attachment send and what became of it. It is the record
/// behind `SyncService._attachmentSends` while the phone waits for the Pi's
/// echo, and behind a `PendingAttachment` once the Pi has not taken it.
/// It knows its own session, so a failure after a session switch is still
/// given back to the right chat.
class _AttachmentSend {
  const _AttachmentSend({
    required this.epk,
    required this.room,
    required this.id,
    required this.text,
    required this.images,
    required this.behavior,
    required this.status,
    this.detail,
  });

  final String epk;
  final String room;
  final String id;
  final String text;

  /// Every attachment of the message (a transcript row keeps only the first).
  final List<MessageImage> images;

  /// The delivery mode the user chose when they pressed send.
  final UserMessageStreamingBehavior? behavior;

  /// Null while the phone waits for the Pi's echo; otherwise why the send is
  /// parked in the composer.
  final PendingAttachmentStatus? status;

  /// For [PendingAttachmentStatus.notDelivered]: what happened.
  final String? detail;

  String get sessionKey => LocalBoxes.sessionKey(epk, room);

  /// The Pi did not take it (yet): keep it, with the reason.
  _AttachmentSend parked(PendingAttachmentStatus next, {String? detail}) =>
      _AttachmentSend(
        epk: epk,
        room: room,
        id: id,
        text: text,
        images: images,
        behavior: behavior,
        status: next,
        detail: detail ?? this.detail,
      );

  /// On the wire again: waiting for the echo, with no reason attached.
  _AttachmentSend inFlight() => _AttachmentSend(
    epk: epk,
    room: room,
    id: id,
    text: text,
    images: images,
    behavior: behavior,
    status: null,
  );

  /// The composer's view of a parked send.
  PendingAttachment toDomain() {
    final current = status;
    if (current == null) {
      throw StateError('an attachment send still in flight is not parked');
    }
    return PendingAttachment(
      id: id,
      text: text,
      images: List<MessageImage>.unmodifiable(images),
      status: current,
      detail: detail,
    );
  }
}
