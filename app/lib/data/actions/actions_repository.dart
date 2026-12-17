// ActionsRepository — Plan/28 typed app actions.
//
// Wraps the active `IChannel` exposed by [ConnectionManager] and turns
// the per-action wire dance into a typed Future<void> /
// Future<ModelsCatalogue>. Each call:
//   1. mints a UUIDv7 request id
//   2. registers a Completer in the pending map
//   3. sends the ClientMessage
//   4. resolves the Completer when the matching `action_ok` /
//      `action_error` / `models_list` arrives (or fails with
//      [ActionFailure] on disconnect / timeout)
//
// `list_models` results are cached per active (peer, room) for the
// session. Three cache-invalidation paths:
//
//   1. Local `setModel` — caller knows the cache is stale, drops it.
//   2. External `room_meta_updated` carrying a different model than
//      we last knew (Wave D: another app paired with this Pi, or the
//      TUI's `/model` switched it). Detected by listening to the
//      ConnectionManager's `roomsStream`.
//   3. Manual `forceRefresh: true` from the picker's pull-to-refresh.
//
// The repository also exposes [activeRoomMeta] — a typed snapshot of
// `(model, thinking)` for the active room — so the QuickActions
// ViewModel can hydrate the segmented control on first open instead
// of starting null.

import 'dart:async';

import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/domain/contracts/repository.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/protocol/uuid7.dart';

/// Reply for [ActionsRepository.listModels]. Captures both the catalogue
/// and the model the Pi reports as active right now.
class ModelsCatalogue {
  final List<WireModel> models;
  final WireModel? current;
  const ModelsCatalogue({required this.models, this.current});
}

/// Plan/28 Wave D — snapshot of the active room's meta, as broadcast
/// by the relay. Forwarded by [ActionsRepository.activeRoomMeta] so
/// the QuickActions ViewModel can hydrate its current model / thinking
/// without a round-trip.
class ActiveRoomMeta {
  /// Standard-b64 epk of the active peer, or `null` when no peer is
  /// active (offline, between switches, etc.). Helps a consumer ignore
  /// transient empty snapshots vs. honest "we're not paired" state.
  final String? peerEpk;
  /// Pi-side room id this snapshot describes — defaults to `'main'`.
  final String roomId;
  /// Display model name from `meta.model` (e.g. "Claude Opus 4.7").
  /// `null` until the Pi publishes it (or while disconnected).
  final String? model;
  /// Current thinking level from `meta.thinking`. Forward-compat — the
  /// relay does not yet flatten this field, so until the relay update
  /// ships this is always `null` in production. Kept on the API
  /// surface so the app stack lights up the moment the relay catches
  /// up, no further app changes required.
  final ThinkingLevel? thinking;
  const ActiveRoomMeta({
    this.peerEpk,
    this.roomId = 'main',
    this.model,
    this.thinking,
  });

  @override
  bool operator ==(Object other) =>
      other is ActiveRoomMeta &&
      other.peerEpk == peerEpk &&
      other.roomId == roomId &&
      other.model == model &&
      other.thinking == thinking;

  @override
  int get hashCode => Object.hash(peerEpk, roomId, model, thinking);
}

/// Typed failure thrown by [ActionsRepository] when an action cannot
/// complete. UI layer renders [message] as a snackbar.
class ActionFailure implements Exception {
  final String message;

  /// `true` when no answer arrived in time. A caller that can repair the far
  /// end (issue #144: restart a device daemon that stopped answering) keys
  /// off this flag, never off the wording of [message].
  final bool timedOut;

  /// `true` when the peer explicitly refused or failed the action (`ActionError`
  /// on the wire, e.g. `allow_remote_session_control: false`), as opposed to a
  /// transport/offline/timeout error.
  final bool fromPeer;

  const ActionFailure(
    this.message, {
    this.timedOut = false,
    this.fromPeer = false,
  });

  @override
  String toString() => 'ActionFailure: $message';
}

/// Issue #154 — how long a dispatch with no channel waits for the link to
/// come back before it gives up. A reconnect normally completes within a few
/// seconds; past that, a message that names the cause serves the user better
/// than a longer silent wait.
const kActionOfflineGrace = Duration(seconds: 5);

abstract class IActionsRepository extends Repository {
  Future<void> compact();
  Future<void> newSession();
  Future<void> shutdown();
  Future<void> setModel(String provider, String modelId);
  Future<void> setThinking(ThinkingLevel level);

  /// Fetches the model catalogue. When [forceRefresh] is `false`
  /// (default) returns the cached catalogue for the current
  /// (peer, room) session if one exists; otherwise hits the Pi.
  Future<ModelsCatalogue> listModels({bool forceRefresh = false});

  /// Plan/107 — on-demand git status of the session cwd (the same data
  /// pi-posh-git shows in its footer). Returns `null` when the cwd isn't a
  /// git repo / git unavailable; throws [ActionFailure] on offline/timeout.
  Future<GitStatus?> gitStatus();

  /// Plan/108 — open a new terminal tab at [cwd] (or the session cwd when
  /// null) on the paired PC, running `pi` when [runPi]. Returns the Pi's
  /// outcome (ok/message/method) — never throws on a launch failure, only
  /// on transport issues (offline / timeout).
  ///
  /// Plan/112 — [worktreePath] reopens an existing tracked worktree instead
  /// of creating a new one (skips creation, opens the terminal there).
  ///
  /// Plan/112b — [branch] names the new worktree's git branch (and folder).
  Future<OpenTerminalResult> openTerminal({
    String? cwd,
    bool runPi = true,
    String? worktreePath,
    String? branch,
  });

  /// Plan/112 — list tracked worktrees, optionally filtered by [base] repo
  /// path. The Pi reconciles the registry against the filesystem (stale
  /// entries auto-drop). Newest-first.
  Future<List<WireWorktree>> listWorktrees({String? base});

  /// Plan/112 — remove a tracked worktree by id (git worktree remove +
  /// branch delete + registry prune). Returns the Pi's ok/message.
  Future<RemoveWorktreeResult> removeWorktree(String worktreeId);

  /// Plan/158 — make the PC forget a past session (prune the rooms.json
  /// registry entry so the keeper stops re-announcing it → the phone tile
  /// never resurrects) and optionally delete the chat-history transcripts.
  /// [deleteHistory] is opt-in; the result's `historyNote` reports what
  /// actually happened. Throws [ActionFailure] on offline/timeout.
  Future<ForgetRoomResult> forgetRoom(String roomId, {bool deleteHistory});

  /// Plan/121 — list git projects discovered under the PC's configured roots
  /// (served by the always-on device daemon). Call after switching the
  /// connection to room [kDeviceRoom]; throws [ActionFailure] on
  /// offline/timeout. An empty list is a valid answer (no repos found).
  Future<List<WireProject>> listProjects();

  /// api.changeLayout — apply a NAMED `.ckp` layout on the PC via the
  /// Cockpit CLI (`orchestrate`). Call after switching the connection to
  /// room [kDeviceRoom]; the device daemon resolves [layout] (a plain name,
  /// basename without `.ckp`) under the projects roots and applies it.
  /// Returns the orchestrate report ([ChangeLayoutResult.created]/[skipped]).
  /// Throws [ActionFailure] on offline/timeout; `ok:false` (in the result's
  /// [ChangeLayoutResult.message]) for unknown layout / Cockpit missing.
  Future<ChangeLayoutResult> changeLayout(String layout);

  /// Plan/168 — restart the always-on device daemon (self-repair). Routed
  /// to room [kDeviceRoom]: the live daemon acks first, then crash-exits
  /// for the supervisor's respawn (`--continue` keeps its conversation);
  /// when the room is dark, the keeper's control-only presence answers and
  /// the supervisor respawns the daemon. Throws [ActionFailure] on
  /// offline/timeout or kill-switch refusal
  /// (`allow_remote_session_control:false`).
  Future<DaemonControlResult> restartDeviceDaemon();

  /// Plan/168 — live status rows (id/cwd/state/pid/uptime) for the device
  /// daemon, served by the daemon itself or — when room [kDeviceRoom] is
  /// dark — by the supervisor via the keeper's control-only presence.
  Future<DaemonControlResult> deviceStatus();

  /// Plan/124 + plan/152 — bring an OFFLINE session back to life in its own
  /// cwd (no new worktree, no pin). Call after switching to [kDeviceRoom].
  /// The daemon resumes a stored session ID in a terminal, or uses visible
  /// `pi --continue` for older rooms. Both re-announce the same room.
  /// [name] scopes custom-named sessions.
  /// Throws [ActionFailure] on offline/timeout or launch failure.
  Future<StartSessionResult> startSession({required String cwd, String? name});

  /// Plan/149 — store (or clear, [ghRef] null) the GitHub ref linked to a
  /// session. [cwd] is the fallback for rooms never registered on the PC
  /// (pre-plan/140 sessions). `ok:false` in the result carries the Pi's
  /// user-presentable reason; throws [ActionFailure] only on offline/timeout.
  Future<SetSessionRefResult> setSessionRef({
    required String roomId,
    required GhRef? ghRef,
    String? cwd,
  });

  /// Snapshot of the active room's meta. Recomputed on every rooms
  /// snapshot and on every connection-status change.
  ActiveRoomMeta get activeRoomMeta;

  /// Plan/157 — redeem ONE z.ai quota reset card ([kind] 'week' |
  /// 'five_hour'). Never throws on a provider-level failure — the result
  /// carries ok=false + the provider message; throws [ActionFailure] only
  /// on transport issues (offline / timeout).
  Future<PlanResetResult> planResetCard({required String kind});

  /// Stream of [activeRoomMeta] snapshots — deduplicated by equality
  /// so consumers don't rebuild on no-op emits.
  Stream<ActiveRoomMeta> get activeRoomMetaStream;
}

class ActionsRepository extends Repository implements IActionsRepository {
  final ConnectionManager _conn;
  final Duration _timeout;

  /// Issue #154 — see [kActionOfflineGrace].
  final Duration _offlineGrace;

  StreamSubscription<ConnectionStatus>? _statusSub;
  StreamSubscription<ServerMessage>? _msgSub;
  StreamSubscription<Map<String, List<RoomInfo>>>? _roomsSub;
  IChannel? _channel;

  /// Issue #154 — dispatches waiting for the link. Tracked so that [dispose]
  /// ends them: a repository thrown away mid-wait must not leave a timer or
  /// a status subscription behind (it did, and a widget test that builds a
  /// real repository caught it).
  final Set<_LinkWait> _linkWaits = {};
  bool _disposed = false;

  final Map<String, _Pending> _pending = {};
  final Map<String, ModelsCatalogue> _modelsCache = {};

  /// Plan/28 Wave D — last model name we observed via `roomsStream`
  /// per session key. Lets us detect "the model changed externally"
  /// without invalidating the cache on the local round-trip we just
  /// initiated (which has already cleared the cache directly).
  final Map<String, String?> _lastKnownModelName = {};

  ActiveRoomMeta _activeRoomMeta = const ActiveRoomMeta();
  final _activeRoomMetaController =
      StreamController<ActiveRoomMeta>.broadcast();

  ActionsRepository(
    this._conn, {
    Duration timeout = const Duration(seconds: 15),
    Duration offlineGrace = kActionOfflineGrace,
  }) : _timeout = timeout,
       _offlineGrace = offlineGrace {
    _statusSub = _conn.statusStream.listen(_onStatus);
    _roomsSub = _conn.roomsStream.listen(_onRooms);
    _onStatus(_conn.status);
    // Seed the meta snapshot synchronously so an early caller sees
    // whatever the ConnectionManager already cached at construction.
    _refreshActiveRoomMeta();
  }

  // ---------------------------------------------------------------------------
  // Wire glue
  // ---------------------------------------------------------------------------

  void _onStatus(ConnectionStatus s) {
    _msgSub?.cancel();
    _msgSub = null;
    if (s is StatusOnline) {
      _channel = s.channel;
      _msgSub = s.channel.serverMessages.listen(
        _onMessage,
        onError: (Object _, StackTrace _) {},
      );
    } else {
      _channel = null;
      _failAllPending('Connection lost before the answer arrived. Try again.');
    }
    _refreshActiveRoomMeta();
  }

  void _onRooms(Map<String, List<RoomInfo>> _) {
    _refreshActiveRoomMeta();
  }

  void _onMessage(ServerMessage msg) {
    switch (msg) {
      case ActionOk(:final inReplyTo):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) p.completer.complete(null);
      // Plan/168 — daemon_control ack (typed result rides in the payload;
      // failures arrive as plain ActionError below).
      case DaemonControlOk(:final inReplyTo, :final result):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) p.completer.complete(result);
      case ActionError(:final inReplyTo, :final error):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) {
          p.completer.completeError(
            ActionFailure(
              error.isEmpty ? 'action failed' : error,
              fromPeer: true,
            ),
          );
        }
      case ModelsList(:final inReplyTo, :final models, :final current):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) {
          p.completer.complete(
            ModelsCatalogue(models: models, current: current),
          );
        }
      // Plan/107 — git status snapshot reply (session-info dialog).
      case GitStatusResult(:final inReplyTo, :final status):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) p.completer.complete(status);
      // Plan/157 — reset-card redemption reply (ok=false is a RESULT, not
      // an error: the provider message rides in the payload).
      case PlanResetResult():
        final p = _pending.remove(msg.inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) p.completer.complete(msg);
      // Plan/108 — terminal-launch reply (quick action / session menu).
      case OpenTerminalResult(
        :final inReplyTo,
        :final ok,
        :final message,
        :final method,
        :final worktree,
      ):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) {
          p.completer.complete(
            OpenTerminalResult(
              inReplyTo: inReplyTo,
              ok: ok,
              message: message,
              method: method,
              worktree: worktree,
            ),
          );
        }
      // Plan/112 — worktree list reply (session-info dialog).
      case ListWorktreesResult(:final inReplyTo, :final worktrees):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) p.completer.complete(worktrees);
      // Plan/112 — worktree remove reply (session-info dialog).
      case RemoveWorktreeResult(:final inReplyTo, :final ok, :final message):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) {
          p.completer.complete(
            RemoveWorktreeResult(
              inReplyTo: inReplyTo,
              ok: ok,
              message: message,
            ),
          );
        }
      // Plan/158 — forget_room reply (consolidated session cleanup).
      case ForgetRoomResult(
        :final inReplyTo,
        :final ok,
        :final message,
        :final registryRemoved,
        :final historyRemoved,
        :final historyNote,
      ):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) {
          p.completer.complete(
            ForgetRoomResult(
              inReplyTo: inReplyTo,
              ok: ok,
              message: message,
              registryRemoved: registryRemoved,
              historyRemoved: historyRemoved,
              historyNote: historyNote,
            ),
          );
        }
      // Plan/121 — discovered projects reply (Projects screen).
      case ListProjectsResult(:final inReplyTo, :final ok, :final projects, :final message):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) {
          if (ok) {
            p.completer.complete(projects);
          } else {
            p.completer.completeError(
              ActionFailure(message.isEmpty ? 'discovery failed' : message),
            );
          }
        }
      // api.changeLayout — Cockpit orchestrate reply. Completes the future
      // with the full report (ok:false stays IN the result, not an exception
      // — the message is user-presentable: unknown name, Cockpit missing…).
      case ChangeLayoutResult(
        :final inReplyTo,
        :final ok,
        :final created,
        :final skipped,
        :final message,
      ):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) {
          p.completer.complete(
            ChangeLayoutResult(
              inReplyTo: inReplyTo,
              ok: ok,
              created: created,
              skipped: skipped,
              message: message,
            ),
          );
        }
      // Plan/124 — start-session (revive) reply. ok:false → ActionFailure
      // with the supervisor's message (e.g. "supervisor not running").
      case StartSessionResult(
        :final inReplyTo,
        :final ok,
        :final roomId,
        :final message,
      ):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) {
          // The wire protocol makes `room_id` optional, but a real spawn
          // always reports the room it will re-announce. Guard a malformed /
          // partial `ok:true` reply (null/empty room_id) as a failure so a
          // caller can never mistake it for success (review #2).
          if (ok && (roomId == null || roomId.isEmpty)) {
            p.completer.completeError(
              const ActionFailure('start_session reply missing room_id'),
            );
          } else if (ok) {
            p.completer.complete(
              StartSessionResult(
                inReplyTo: inReplyTo,
                ok: ok,
                roomId: roomId,
                message: message,
              ),
            );
          } else {
            p.completer.completeError(
              ActionFailure(message.isEmpty ? 'could not start session' : message),
            );
          }
        }
      // Plan/149 — set-session-ref compatibility reply.
      case SetSessionRefResult(
        :final inReplyTo,
        :final ok,
        :final message,
      ):
        final p = _pending.remove(inReplyTo);
        if (p == null) return;
        p.timeout.cancel();
        if (!p.completer.isCompleted) {
          p.completer.complete(
            SetSessionRefResult(
              inReplyTo: inReplyTo,
              ok: ok,
              message: message,
            ),
          );
        }
      default:
        // All other ServerMessages are owned by SessionRepository.
        break;
    }
  }

  void _failAllPending(String reason) {
    if (_pending.isEmpty) return;
    final snapshot = List<_Pending>.of(_pending.values);
    _pending.clear();
    for (final p in snapshot) {
      p.timeout.cancel();
      if (!p.completer.isCompleted) {
        p.completer.completeError(ActionFailure(reason));
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Active room meta + cache invalidation
  // ---------------------------------------------------------------------------

  void _refreshActiveRoomMeta() {
    final peer = _conn.activePeer;
    final epk = peer?.remoteEpk;
    final roomId = _conn.activeRoomId;

    RoomInfo? active;
    if (epk != null) {
      final rooms = _conn.roomsFor(epk);
      for (final r in rooms) {
        if (r.roomId == roomId) {
          active = r;
          break;
        }
      }
    }

    final next = ActiveRoomMeta(
      peerEpk: epk,
      roomId: roomId,
      model: active?.model,
      thinking: active?.thinking,
    );

    // Plan/28 Wave D — detect external model changes. The local
    // `setModel` path already drops the cache directly; here we only
    // care about transitions of model name learned via room broadcasts.
    final key = '$epk|$roomId';
    final previousModel = _lastKnownModelName[key];
    final hadPreviousKnowledge = _lastKnownModelName.containsKey(key);
    if (hadPreviousKnowledge && previousModel != next.model) {
      _modelsCache.remove(key);
    }
    _lastKnownModelName[key] = next.model;

    if (next == _activeRoomMeta) return;
    _activeRoomMeta = next;
    if (!_activeRoomMetaController.isClosed) {
      _activeRoomMetaController.add(next);
    }
  }

  @override
  ActiveRoomMeta get activeRoomMeta => _activeRoomMeta;

  @override
  Stream<ActiveRoomMeta> get activeRoomMetaStream =>
      _activeRoomMetaController.stream;

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  @override
  Future<void> compact() async {
    await _dispatch<void>((id) => SessionCompact(id: id));
  }

  @override
  Future<void> newSession() async {
    await _dispatch<void>((id) => SessionNew(id: id));
  }

  @override
  Future<void> shutdown() async {
    await _dispatch<void>((id) => SessionShutdown(id: id));
  }

  @override
  Future<void> setModel(String provider, String modelId) async {
    await _dispatch<void>(
      (id) => ModelSet(id: id, provider: provider, modelId: modelId),
    );
    // Invalidate the cached catalogue so the next picker open reflects
    // the new `current` highlight.
    _modelsCache.remove(_sessionKey());
  }

  @override
  Future<void> setThinking(ThinkingLevel level) async {
    await _dispatch<void>((id) => ThinkingSet(id: id, level: level));
  }

  @override
  Future<ModelsCatalogue> listModels({bool forceRefresh = false}) async {
    final key = _sessionKey();
    if (!forceRefresh) {
      final cached = _modelsCache[key];
      if (cached != null) return cached;
    }
    final result =
        await _dispatch<ModelsCatalogue>((id) => ListModels(id: id));
    // Re-evaluate the session key — the user may have switched rooms
    // mid-flight. We only cache against the key the *response* belongs
    // to, which is the live one when it resolves.
    _modelsCache[_sessionKey()] = result;
    return result;
  }

  @override
  Future<GitStatus?> gitStatus() =>
      _dispatch<GitStatus?>((id) => GitStatusRequest(id: id));

  @override
  Future<PlanResetResult> planResetCard({required String kind}) =>
      _dispatch<PlanResetResult>(
        (id) => PlanResetCard(id: id, kind: kind),
        // Redemption hits two provider round-trips (list + use) + the
        // forced quota probe is fire-and-forget — give it room over the
        // default 15s without hanging the UI forever.
        timeout: const Duration(seconds: 30),
      );

  @override
  Future<OpenTerminalResult> openTerminal({
    String? cwd,
    bool runPi = true,
    String? worktreePath,
    String? branch,
  }) =>
      _dispatch<OpenTerminalResult>(
        (id) => OpenTerminalRequest(
          id: id,
          cwd: cwd,
          runPi: runPi,
          worktreePath: worktreePath,
          branch: branch,
        ),
      );

  @override
  Future<List<WireWorktree>> listWorktrees({String? base}) =>
      _dispatch<List<WireWorktree>>(
        (id) => ListWorktreesRequest(id: id, base: base),
      );

  @override
  Future<RemoveWorktreeResult> removeWorktree(String worktreeId) =>
      _dispatch<RemoveWorktreeResult>(
        (id) => RemoveWorktreeRequest(id: id, worktreeId: worktreeId),
      );

  @override
  Future<ForgetRoomResult> forgetRoom(String roomId, {bool deleteHistory = false}) =>
      _dispatch<ForgetRoomResult>(
        (id) => ForgetRoomRequest(id: id, roomId: roomId, deleteHistory: deleteHistory),
      );

  @override
  Future<List<WireProject>> listProjects() =>
      _dispatch<List<WireProject>>((id) => ListProjectsRequest(id: id));

  @override
  Future<ChangeLayoutResult> changeLayout(String layout) =>
      _dispatch<ChangeLayoutResult>(
        (id) => ChangeLayoutRequest(id: id, layout: layout),
      );

  @override
  Future<DaemonControlResult> restartDeviceDaemon() =>
      _dispatch<DaemonControlResult>(
        (id) => DaemonControlRequest(id: id, op: 'restart'),
      );

  @override
  Future<DaemonControlResult> deviceStatus() =>
      _dispatch<DaemonControlResult>(
        (id) => DaemonControlRequest(id: id, op: 'status'),
      );

  @override
  Future<StartSessionResult> startSession({required String cwd, String? name}) =>
      _dispatch<StartSessionResult>(
        (id) => StartSessionRequest(id: id, cwd: cwd, name: name),
      );

  @override
  Future<SetSessionRefResult> setSessionRef({
    required String roomId,
    required GhRef? ghRef,
    String? cwd,
  }) =>
      _dispatch<SetSessionRefResult>(
        (id) => SetSessionRefRequest(
          id: id,
          roomId: roomId,
          ghRef: ghRef,
          cwd: cwd,
        ),
      );

  Future<T> _dispatch<T>(
    ClientMessage Function(String id) builder, {
    Duration? timeout,
  }) async {
    if (_disposed) throw const ActionFailure('cancelled');
    // Issue #154 — this used to throw "offline" at once, before anything
    // was sent. It fired whenever a reconnect landed between a caller's own
    // check and this send: on 2026-11-30 and 12-01 "Start session" answered
    // "offline" on a paired phone whose link came back seconds later. A
    // reconnect is usually that short, so wait for it.
    if (_channel == null && _conn.status is StatusOnline) {
      _onStatus(_conn.status);
    }
    final ch = _channel ?? await _waitForChannel();
    final id = 'act_${uuid7()}';
    final completer = Completer<dynamic>();
    final timer = Timer(timeout ?? _timeout, () {
      final p = _pending.remove(id);
      if (p == null) return;
      if (!p.completer.isCompleted) {
        p.completer.completeError(
          ActionFailure(_noAnswerMessage(), timedOut: true),
        );
      }
    });
    _pending[id] = _Pending(completer: completer, timeout: timer);

    try {
      await ch.send(builder(id));
    } catch (e) {
      timer.cancel();
      _pending.remove(id);
      throw ActionFailure(e.toString());
    }
    final value = await completer.future;
    return value as T;
  }

  /// Issue #154 — "No answer" instead of a bare "timeout": the owner of a
  /// dark device daemon (issue #144) got one word and no hint to retry.
  String _noAnswerMessage() {
    final label =
        _conn.activePeer?.nickname ??
        _conn.activePeer?.sessionName ??
        'the computer';
    return 'No answer from $label. It may be offline or busy; try again.';
  }

  /// Issue #154 — wait for [StatusOnline], at most [_offlineGrace]. The
  /// request is pinned to the peer and room that were active when it was
  /// made: a link that comes back on ANOTHER session must not receive it.
  /// Nothing is ever re-sent here; the caller decides what is safe to repeat.
  Future<IChannel> _waitForChannel() async {
    if (_disposed) throw const ActionFailure('cancelled');
    if (_channel == null && _conn.status is StatusOnline) {
      _onStatus(_conn.status);
    }
    final early = _channel;
    if (early != null) return early;
    final pinnedPeer = _conn.activePeer?.remoteEpk;
    final pinnedRoom = _conn.activeRoomId;
    final wait = _LinkWait();
    _linkWaits.add(wait);
    // First of these wins: the link, the grace, or the repository going away.
    wait.sub = _conn.statusStream.listen((s) {
      if (s is StatusOnline) wait.settle();
    });
    wait.timer = Timer(_offlineGrace, wait.settle);
    try {
      await wait.done.future;
    } finally {
      wait.close();
      _linkWaits.remove(wait);
    }
    if (_disposed) throw const ActionFailure('cancelled');
    final ch = _channel;
    if (ch == null) {
      throw const ActionFailure(
        'Not connected to the relay yet. Try again in a moment.',
      );
    }
    // A request made before the app ever connected has no peer to pin to.
    final moved =
        (pinnedPeer != null && _conn.activePeer?.remoteEpk != pinnedPeer) ||
        _conn.activeRoomId != pinnedRoom;
    if (moved) {
      throw const ActionFailure(
        'The connection moved to another session. Try again.',
      );
    }
    return ch;
  }

  String _sessionKey() {
    final epk = _conn.activePeer?.remoteEpk ?? '';
    final room = _conn.activeRoomId;
    return '$epk|$room';
  }

  @override
  void dispose() {
    _disposed = true;
    // Each waiting dispatch resumes with "cancelled" and cleans up its own
    // wait in `finally`.
    for (final w in List<_LinkWait>.of(_linkWaits)) {
      w.settle();
    }
    _statusSub?.cancel();
    _msgSub?.cancel();
    _roomsSub?.cancel();
    _failAllPending('disposed');
    _modelsCache.clear();
    _lastKnownModelName.clear();
    _activeRoomMetaController.close();
    super.dispose();
  }
}

class _Pending {
  final Completer<dynamic> completer;
  final Timer timeout;
  _Pending({required this.completer, required this.timeout});
}

/// One dispatch waiting for the link (issue #154). [settle] completes once;
/// the first of link-up, grace elapsed or dispose wins. [close] releases the
/// subscription and the timer.
class _LinkWait {
  final done = Completer<void>();
  StreamSubscription<ConnectionStatus>? sub;
  Timer? timer;

  void settle() {
    if (!done.isCompleted) done.complete();
  }

  void close() {
    sub?.cancel();
    timer?.cancel();
  }
}
