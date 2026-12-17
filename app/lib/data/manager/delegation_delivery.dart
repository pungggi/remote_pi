/// Plan 177 — delivers queued delegations to rooms the user is not looking
/// at (owner's decision, 2026-12-05: option C).
///
/// DelegationDelivery hands each waiting row to its orchestrator over the
/// app's existing socket, addressed to the row's room, without moving the
/// user's active session. Five rules, each with a reason:
///
/// * **Only the connected device's rooms.** A socket is bound to one paired
///   device. A row for another device waits until that device is the
///   connected one; the ledger says so (`waiting_for_device`).
/// * **Only to a room a real agent holds.** A keeper mirror serves history;
///   nobody there would do the work.
/// * **As a follow-up.** A plain message to a busy session is steered into
///   the running turn. Background work must queue behind it, never
///   interrupt it.
/// * **At most once, from the phone.** A row is sent exactly one time. The
///   echo confirms it. A missing echo never causes a second send, because a
///   duplicate would start the work twice.
/// * **The wait stays open.** The Pi echoes a message the moment it
///   accepts it, a follow-up behind a running turn too. So the wait is not
///   long because the echo is late; it is opened again after a timeout so
///   that an echo is never lost to a socket that drops at that moment.
///   An echo that arrives while the app is closed, or bound to another
///   device, is lost for good.
/// * **History answers for a lost echo (plan 178).** The Pi's history
///   names each message under its app id (`origin_id`). After a grace
///   period a row still unconfirmed has its room asked from the side, and
///   is confirmed from the reply. Nobody has to open the room. A page that
///   does not name it is not an answer: the row stays sent, never resent.
library;

import 'dart:async';
import 'dart:convert';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/manager/delegation_entry.dart';
import 'package:app/data/manager/delegation_queue.dart';
import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/domain/contracts/service.dart';
import 'package:app/protocol/codec.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/protocol/uuid7.dart';
import 'package:flutter/foundation.dart';
import 'package:hive_flutter/hive_flutter.dart';

/// What delivery needs from the app's connection.
abstract class DeliveryLink {
  /// The device the live connection is bound to; null when offline.
  String? get connectedPeerEpk;

  /// Fires when that may have changed, or when a room went live or dark.
  Stream<void> get changes;

  /// Whether a real agent holds (epk, roomId) right now.
  bool isRealLive(String epk, String roomId);

  /// The way into another room on the connected device; null when offline.
  IRoomChannel? get roomChannel;

  /// The room the user has open on that device; null when none. Frames of
  /// that room go to the app's own sync, never to a side wait.
  String? get activeRoomId;
}

/// Reads the link off ConnectionManager: its device, its live rooms and
/// the active channel's room capability.
class ConnectionDeliveryLink extends Service implements DeliveryLink {
  ConnectionDeliveryLink(this._conn) {
    _changes = StreamController<void>.broadcast();
    _subs.add(_conn.statusStream.listen((_) => _notify()));
    _subs.add(_conn.roomsStream.listen((_) => _notify()));
    _subs.add(_conn.presenceStream.listen((_) => _notify()));
  }

  final ConnectionManager _conn;
  late final StreamController<void> _changes;
  final List<StreamSubscription<void>> _subs = [];

  @override
  String? get connectedPeerEpk {
    if (_conn.status is! StatusOnline) return null;
    return _conn.activePeer?.remoteEpk;
  }

  @override
  Stream<void> get changes => _changes.stream;

  @override
  bool isRealLive(String epk, String roomId) => _conn.isRoomRealLive(epk, roomId);

  @override
  IRoomChannel? get roomChannel => _conn.roomChannel;

  @override
  String? get activeRoomId => _conn.activeRoomId;

  void _notify() {
    if (_changes.hasListener) _changes.add(null);
  }

  @override
  void dispose() {
    for (final sub in _subs) {
      sub.cancel();
    }
    _changes.close();
    super.dispose();
  }
}

class DelegationDelivery extends Service {
  DelegationDelivery({
    required DelegationQueue queue,
    required DeliveryLink link,
    required LocalBoxes boxes,
    this.echoTimeout = const Duration(minutes: 30),
    this.historyAfter = const Duration(seconds: 30),
    this.historyEvery = const Duration(minutes: 5),
    this.historyTimeout = const Duration(seconds: 20),
  })  : _queue = queue,
        _link = link,
        _boxes = boxes {
    // Reads do not load the queue on their own, and a row may be waiting
    // already, so the first pass starts here.
    _queueSub = queue.changes.listen((_) => _kick());
    _linkSub = link.changes.listen((_) => _kick());
    _kick();
  }

  final DelegationQueue _queue;
  final DeliveryLink _link;
  final LocalBoxes _boxes;

  /// How long one wait for an echo lasts. The echo comes as soon as the Pi
  /// accepts the message, so this only bounds how long a dead wait sits
  /// before it is opened again.
  final Duration echoTimeout;

  /// How long a sent row is left to its echo before its room is asked
  /// (plan 178). The echo comes at once, so this is a grace period, not a
  /// wait for something slow.
  final Duration historyAfter;

  /// At most one ask per row in this span. A page that does not name the
  /// row is not an answer, and the room need not be asked for it again
  /// right away.
  final Duration historyEvery;

  /// How long one ask waits for a page of history.
  final Duration historyTimeout;

  /// When this process first saw each row as sent, and when it last asked
  /// its room. For sent rows only.
  final Map<String, DateTime> _knownSince = {};
  final Map<String, DateTime> _asked = {};

  /// History asks in flight, by entry id, with the channel each one is on.
  final Map<String, ({Future<void> task, IRoomChannel channel})> _asking = {};

  /// One timer per sent row, opening a pass when its grace period ends.
  /// Nothing else is guaranteed to start a pass then: passes run on queue
  /// and connection changes, and an app that just restarted with a stale
  /// row can sit idle past the grace period with nobody asking.
  final Map<String, Timer> _grace = {};

  /// Newest events asked for. A row's message sits near the top of its
  /// room unless the room has moved on a long way since it was sent.
  static const int _historyLimit = 24;

  /// A page can arrive as several frames; this bounds a reply that never
  /// says it is done.
  static const int _historyMaxFrames = 8;

  late final StreamSubscription<List<DelegationEntry>> _queueSub;
  late final StreamSubscription<void> _linkSub;

  bool _again = false;
  bool _disposed = false;

  /// The pass in flight, if any. One at a time: two passes could hand the
  /// same row to the socket twice.
  Future<void>? _pass;

  /// Echo waits in flight, by entry id, with the channel each one waits
  /// on. One per row AND connection: a wait bound to a closed socket is
  /// left to end on its own, and must not block the wait that replaces it.
  final Map<String, ({Future<void> task, IRoomChannel channel})>
      _confirming = {};

  /// Transcript watchers for sent rows, by entry id.
  final Map<String, ({ValueListenable<dynamic> listenable, VoidCallback listener})>
      _watching = {};

  /// Runs delivery passes until there is nothing left to do, and waits
  /// for them. In the app the queue and the connection start passes on
  /// their own; tests want them on demand.
  @visibleForTesting
  Future<void> runNow() async {
    _kick();
    while (_pass != null) {
      await _pass;
    }
  }

  void _kick() {
    if (_pass != null) {
      _again = true;
      return;
    }
    _pass = _run().whenComplete(() {
      _pass = null;
      if (_again && !_disposed) {
        _again = false;
        _kick();
      }
    });
  }

  Future<void> _run() async {
    try {
      await _rearmSentRows();
      var guard = 0;
      while (!_disposed && guard++ < 500) {
        final entry = _nextDeliverable();
        if (entry == null) break;
        // Order per room matters, so the loop stops at the first row that
        // has to stay queued rather than skipping ahead through its room.
        if (!await _handOver(entry)) break;
      }
    } catch (e) {
      debugPrint('[delivery] pass stopped: $e');
    }
  }

  /// The first waiting row that can leave right now.
  DelegationEntry? _nextDeliverable() {
    final peer = _link.connectedPeerEpk;
    if (peer == null || _link.roomChannel == null) return null;
    for (final entry in _queue.entries) {
      if (entry.state != DelegationState.queued || !entry.hasTarget) continue;
      final room = entry.targetRoomId;
      if (entry.targetEpk != peer || room == null) continue;
      if (!_link.isRealLive(peer, room)) continue;
      return entry;
    }
    return null;
  }

  /// Sends one row. True once it has left the phone (the next row may
  /// follow); false when it has to stay queued.
  Future<bool> _handOver(DelegationEntry entry) async {
    final channel = _link.roomChannel;
    final peer = _link.connectedPeerEpk;
    final room = entry.targetRoomId;
    if (channel == null || peer == null || room == null) return false;
    if (entry.targetEpk != peer || !_link.isRealLive(peer, room)) return false;
    // The row may have been dropped while it waited its turn.
    if (_queue.byId(entry.id)?.state != DelegationState.queued) return false;

    final wireId = 'dlv_${uuid7()}';
    // Wait first, send second: whatever happens in between, the echo has
    // a place to go.
    final echo = channel.awaitRoomFrame(room, wireId, echoTimeout);
    try {
      await channel.sendToRoom(
        room,
        UserMessage(
          id: wireId,
          text: entry.text,
          streamingBehavior: UserMessageStreamingBehavior.followUp,
        ),
      );
    } catch (e) {
      // Still queued. The next change (the room back, a reconnect) tries
      // again; a send that did not leave the phone is safe to repeat.
      channel.cancelRoomFrame(wireId);
      debugPrint('[delivery] ${entry.id} not sent: $e');
      return false;
    }
    await _queue.markSent(entry.id, wireId: wireId);
    _knownSince[entry.id] = DateTime.now();
    if (!_disposed) {
      _track(entry.id, channel, _settle(entry.id, peer, room, wireId, echo));
    }
    return true;
  }

  /// Waits for the echo of a sent row on the current connection. Used after
  /// a reconnect, with the wire id the row remembers. No-op while a wait
  /// for that row is already open on this same connection.
  void _confirm(String id, String peer, String room, String wireId) {
    final channel = _link.roomChannel;
    if (channel == null || _link.connectedPeerEpk != peer) return;
    if (_confirming[id]?.channel == channel) return;
    _track(
      id,
      channel,
      _settle(
        id,
        peer,
        room,
        wireId,
        channel.awaitRoomFrame(room, wireId, echoTimeout),
      ),
    );
  }

  /// Keeps one wait per row and connection, and forgets it when it ends.
  void _track(String id, IRoomChannel channel, Future<void> task) {
    _confirming[id] = (task: task, channel: channel);
    unawaited(
      task.whenComplete(() {
        // A newer wait for the same row is not this one's to remove.
        if (identical(_confirming[id]?.task, task)) _confirming.remove(id);
      }),
    );
  }

  Future<void> _settle(
    String id,
    String peer,
    String room,
    String wireId,
    Future<Uint8List?> echo,
  ) async {
    try {
      await _watchTranscript(id, peer, room, wireId);
      while (!_disposed) {
        final frame = await echo;
        if (_disposed) return;
        final channel = _link.roomChannel;
        // The connection this wait was on is gone, or another device is
        // connected now. The next pass re-arms the row on the new one.
        if (channel == null || _link.connectedPeerEpk != peer) return;
        if (frame == null) {
          // A timed-out wait is not the end. The echo is sent at once,
          // so what this guards against is a socket that dropped while
          // nothing was watching. Open the wait again, as long as the row
          // still needs it.
          if (_queue.byId(id)?.state != DelegationState.sent) return;
          echo = channel.awaitRoomFrame(room, wireId, echoTimeout);
          continue;
        }
        final message = _decode(frame);
        if (_accepted(message, wireId)) {
          await _queue.markDelivered(id);
          return;
        }
        if (message is ErrorMessage && message.inReplyTo == wireId) {
          await _queue.markFailed(id);
          return;
        }
        // Another frame that happens to mention the id: wait again.
        echo = channel.awaitRoomFrame(room, wireId, echoTimeout);
      }
    } catch (e) {
      debugPrint('[delivery] $id: confirmation stopped: $e');
    }
  }

  /// Whether [message] proves the Pi accepted the message [wireId]: its
  /// echo, or any reply streamed for it. The echo comes first, so a reply
  /// only matters when the echo was lost.
  static bool _accepted(ServerMessage? message, String wireId) =>
      switch (message) {
        UserInput(:final id) when id == wireId => true,
        AgentChunk(:final inReplyTo) when inReplyTo == wireId => true,
        AgentDone(:final inReplyTo) when inReplyTo == wireId => true,
        _ => false,
      };

  /// Rows that were already sent when this pass starts: after a restart or
  /// a reconnect nothing is waiting for their echo any more. Watch each
  /// one's transcript, wait for its echo again on the current connection,
  /// and ask its room once the echo has had its chance (plan/178).
  Future<void> _rearmSentRows() async {
    for (final entry in _queue.entries) {
      if (entry.state != DelegationState.sent) continue;
      final wireId = entry.wireId;
      final peer = entry.targetEpk;
      final room = entry.targetRoomId;
      if (wireId == null || peer == null || room == null) continue;
      _knownSince.putIfAbsent(entry.id, DateTime.now);
      await _watchTranscript(entry.id, peer, room, wireId);
      _confirm(entry.id, peer, room, wireId);
      _askHistory(entry.id, peer, room, wireId);
    }
    _pruneWatchers();
  }

  /// Asks the room itself whether it holds a sent row's message. The echo
  /// is the normal confirmation. This is for the row whose echo never
  /// reached this app, because the app was closed or on another device at
  /// that moment, and for a room nobody has to open.
  ///
  /// The history of that room names the message under its app id (plan
  /// 178, `origin_id`). The reply comes to this wait alone: it is not the
  /// app's own sync, and the transcript is not touched.
  ///
  /// The cooldown counts an ask that left the phone, answered or not. One
  /// that failed to send does not: the next pass may try again.
  void _askHistory(String id, String peer, String room, String wireId) {
    final channel = _link.roomChannel;
    if (channel == null || _link.connectedPeerEpk != peer) return;
    // The open room is synced by the app itself, and its frames never
    // reach a side wait. Its transcript watcher is the path there.
    if (_link.activeRoomId == room) return;
    if (_asking[id]?.channel == channel) return;
    final now = DateTime.now();
    // The echo has its chance first. If the grace ends with the row still
    // unconfirmed, a pass must open by itself.
    final waited = now.difference(_knownSince[id] ?? now);
    if (waited < historyAfter) {
      _grace.putIfAbsent(
        id,
        () => Timer(historyAfter - waited, () {
          _grace.remove(id);
          _kick();
        }),
      );
      return;
    }
    final last = _asked[id];
    if (last != null && now.difference(last) < historyEvery) return;
    final task = _settleFromHistory(id, room, wireId, channel);
    _asking[id] = (task: task, channel: channel);
    unawaited(
      task.whenComplete(() {
        if (identical(_asking[id]?.task, task)) _asking.remove(id);
      }),
    );
  }

  /// One ask: the newest page of the room's history, read for the row's
  /// message under its app id.
  Future<void> _settleFromHistory(
    String id,
    String room,
    String wireId,
    IRoomChannel channel,
  ) async {
    final askId = 'dlq_${uuid7()}';
    var frames = 0;
    // Wait first, send second, as for the echo.
    var reply = channel.awaitRoomFrame(room, askId, historyTimeout);
    try {
      try {
        await channel.sendToRoom(
          room,
          SessionSync(id: askId, limit: _historyLimit),
        );
      } catch (e) {
        // Never left the phone. The wait is not left hanging, and the row
        // has not used up its cooldown: the next pass may ask again.
        channel.cancelRoomFrame(askId);
        debugPrint('[delivery] $id: history ask not sent: $e');
        return;
      }
      // Asked for real. From here the cooldown applies, answered or not.
      _asked[id] = DateTime.now();
      while (!_disposed && frames++ < _historyMaxFrames) {
        final frame = await reply;
        if (_disposed || frame == null) return;
        final message = _decode(frame);
        // An answer to something else, or a refusal naming this ask: not a
        // page to read.
        if (message is! SessionHistory || message.inReplyTo != askId) return;
        for (final event in message.events) {
          if (event is UserInputEvt && event.originId == wireId) {
            await _queue.markDelivered(id);
            return;
          }
        }
        // Several frames make one page; the last one says so.
        if (message.eos) return;
        reply = channel.awaitRoomFrame(room, askId, historyTimeout);
      }
    } catch (e) {
      debugPrint('[delivery] $id: history ask stopped: $e');
    }
  }

  /// Watches the room's transcript for the sent message. When the echo
  /// arrives while that room is the open one, the app's own sync stores it
  /// under the wire id, and this sees it. A history row of the same message
  /// keeps its own id (`sync_<ts>`) and names the message in `origin_id`
  /// (plan/178), so that counts too.
  Future<void> _watchTranscript(
    String id,
    String epk,
    String roomId,
    String wireId,
  ) async {
    if (_disposed || _watching.containsKey(id)) return;
    Box<dynamic> box;
    try {
      box = await _boxes.msgsBox(epk, roomId);
    } catch (e) {
      debugPrint('[delivery] $id: cannot read the transcript of $roomId: $e');
      return;
    }
    if (_disposed || _watching.containsKey(id)) return;

    void check() {
      for (final value in box.values) {
        if (value is! Map || value['role'] != 'user') continue;
        // The echo is stored under the wire id. A history row (plan 178)
        // keeps the Pi's id and names the message in origin_id.
        if (value['id'] == wireId || value['origin_id'] == wireId) {
          unawaited(_queue.markDelivered(id));
          return;
        }
      }
    }

    final listenable = box.listenable();
    listenable.addListener(check);
    _watching[id] = (listenable: listenable, listener: check);
    // The history may hold the message already.
    check();
  }

  /// Stops watching rows that are no longer sent.
  void _pruneWatchers() {
    final stillSent = <String>{
      for (final e in _queue.entries)
        if (e.state == DelegationState.sent) e.id,
    };
    for (final id in _watching.keys.toList()) {
      if (stillSent.contains(id)) continue;
      final watcher = _watching.remove(id);
      if (watcher == null) continue;
      watcher.listenable.removeListener(watcher.listener);
    }
    _knownSince.removeWhere((id, _) => !stillSent.contains(id));
    _asked.removeWhere((id, _) => !stillSent.contains(id));
    for (final id in _grace.keys.toList()) {
      if (stillSent.contains(id)) continue;
      _grace.remove(id)?.cancel();
    }
  }

  ServerMessage? _decode(Uint8List frame) {
    try {
      return decodeServer(utf8.decode(frame));
    } catch (e) {
      debugPrint('[delivery] undecodable frame: $e');
      return null;
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _queueSub.cancel();
    _linkSub.cancel();
    for (final id in _watching.keys.toList()) {
      final watcher = _watching.remove(id);
      if (watcher == null) continue;
      watcher.listenable.removeListener(watcher.listener);
    }
    for (final timer in _grace.values) {
      timer.cancel();
    }
    _grace.clear();
    super.dispose();
  }
}
