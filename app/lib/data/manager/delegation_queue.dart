/// Plan 177 — the durable delegation queue.
///
/// One Hive box, one row per DelegationEntry, key = entry id. The box is
/// opened by LocalBoxes next to the other durable boxes, so a delegation
/// survives a process death and a reboot. The queue accepts entries
/// whenever the app process lives (foreground or the keep-alive window);
/// there is no separate "queue is open" switch to get wrong.
///
/// Ownership is the point of this class: the **phone** owns these rows.
/// The Pi-side QueuedMsg list is owned by the session and dies with the
/// connection. Nothing here writes to that list.
library;

import 'dart:async';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/manager/delegation_entry.dart';
import 'package:app/data/manager/s1_router.dart' show S1Thresholds;
import 'package:app/domain/contracts/service.dart';
import 'package:flutter/foundation.dart' show visibleForTesting;
import 'package:hive_flutter/hive_flutter.dart';

/// q + a number: short enough to type ("queue drop q3") and to read on a
/// card.
final RegExp _idPattern = RegExp(r'^q(\d+)$');

class DelegationQueue extends Service {
  final LocalBoxes _boxes;

  /// The box this queue reads and writes.
  late final Box<dynamic> _box;

  final _controller = StreamController<List<DelegationEntry>>.broadcast();
  List<DelegationEntry> _cache = const [];
  bool _loaded = false;

  /// Highest number ever handed out, read from the box (removed rows
  /// included, they stay on disk). An id is never reused.
  int _maxSeq = 0;

  /// Writes take turns. Two enqueues in flight at once must not pick the
  /// same id, and a transition must read the row a previous write left.
  Future<void> _writes = Future<void>.value();

  DelegationQueue(this._boxes) {
    _box = _boxes.delegationQueueBox();
  }

  /// Test seam: a queue over an already-open box. Proves a row survives a
  /// restart without resetting the process-wide LocalBoxes latch.
  @visibleForTesting
  DelegationQueue.fromBox(this._box) : _boxes = LocalBoxes();

  /// Every row that is not removed, oldest first. Empty until [load] has
  /// run (the first write loads implicitly).
  List<DelegationEntry> get entries => _cache;

  /// Emits the new snapshot after every change.
  Stream<List<DelegationEntry>> get changes => _controller.stream;

  /// Visible for tests: the underlying box, to close and reopen it.
  @visibleForTesting
  Box<dynamic> get debugBox => _box;

  Future<void> load() async {
    if (_loaded) return;
    _reload();
    _loaded = true;
  }

  /// Add the user's words exactly as given. [text] is stored untouched.
  /// Without [id], the next free short id is used. Throws [StateError] when
  /// an explicit [id] is already on disk, so one row can never overwrite
  /// another.
  Future<DelegationEntry> enqueue({
    required String text,
    required DateTime queuedAt,
    String? id,
    String? targetEpk,
    String? targetRoomId,
    DelegationContext context = const DelegationContext(),
    double confidence = 0,
    bool decidedByBrain = false,
  }) {
    return _inTurn(() async {
      final chosen = id ?? await nextId();
      await load();
      if (_box.containsKey(chosen)) {
        throw StateError('delegation $chosen already exists');
      }
      final entry = DelegationEntry(
        id: chosen,
        text: text,
        queuedAt: queuedAt,
        targetEpk: targetEpk,
        targetRoomId: targetRoomId,
        context: context,
        confidence: confidence,
        decidedByBrain: decidedByBrain,
      );
      await _put(entry);
      return entry;
    });
  }

  /// The next free id: `q<N>`, N = highest number ever used + 1.
  ///
  /// A preview. The id is only allocated inside [enqueue], where writes
  /// take turns, so two callers asking at once are not a problem.
  Future<String> nextId() async {
    await load();
    return 'q${_maxSeq + 1}';
  }

  /// Handed to the socket. [wireId] is the user message's id on the wire,
  /// kept so delivery can be confirmed from the echo or from the room's
  /// transcript, however late either shows up.
  Future<void> markSent(String id, {String? wireId}) =>
      _transition(id, DelegationState.sent, wireId: wireId);

  Future<void> markDelivered(String id) =>
      _transition(id, DelegationState.delivered);

  /// The Pi refused the message. Nothing ran. Only a retry moves the row
  /// on, never a timer.
  Future<void> markFailed(String id) =>
      _transition(id, DelegationState.failed);

  /// Queue a refused row again. False when there is no such row or it is
  /// not in the failed state: nothing else may go back to queued.
  Future<bool> retry(String id) {
    return _inTurn(() async {
      final current = byId(id);
      if (current == null || current.state != DelegationState.failed) {
        return false;
      }
      await _put(current.transition(DelegationState.queued));
      return true;
    });
  }

  /// Terminal. By the user, or by an orchestrator's dismissal.
  Future<void> remove(String id) =>
      _transition(id, DelegationState.removed);

  /// Give a still-queued row its orchestrator: the brain's answer or the
  /// user's pick after an escalation, or a correction of an earlier one.
  /// Returns false when there is no such row or it was already sent, in
  /// which case nothing changes.
  Future<bool> retarget({
    required String id,
    required String epk,
    required String roomId,
    double confidence = 1,
    bool decidedByBrain = false,
    DelegationContext? context,
  }) {
    return _inTurn(() async {
      final current = byId(id);
      if (current == null) return false;
      final updated = current.withTarget(
        epk: epk,
        roomId: roomId,
        confidence: confidence,
        decidedByBrain: decidedByBrain,
        context: context,
      );
      if (identical(updated, current)) return false;
      await _put(updated);
      return true;
    });
  }

  DelegationEntry? byId(String id) {
    for (final e in _cache) {
      if (e.id == id) return e;
    }
    return null;
  }

  /// Rows waiting for [epk], oldest first. Called when that peer comes
  /// back, to deliver in order.
  List<DelegationEntry> queuedFor(String epk) => _cache
      .where(
        (e) =>
            e.state == DelegationState.queued &&
            e.targetEpk == epk &&
            e.hasTarget,
      )
      .toList();

  /// Rows that have been sent but not confirmed.
  List<DelegationEntry> get inFlight =>
      _cache.where((e) => e.state == DelegationState.sent).toList();

  /// Rows the Pi refused. They wait for a retry or for removal.
  List<DelegationEntry> get failed =>
      _cache.where((e) => e.state == DelegationState.failed).toList();

  /// Rows still waiting after [Duration]. A flag for the UI, never a
  /// reason to drop anything.
  List<DelegationEntry> stale(DateTime now, {Duration? after}) {
    final limit = after ?? S1Thresholds.staleAfter;
    return _cache
        .where(
          (e) =>
              e.state == DelegationState.queued &&
              now.difference(e.queuedAt) > limit,
        )
        .toList();
  }

  /// Runs [action] after every write already in line, and lets the ones
  /// behind wait for it. A failed write is reported to its own caller and
  /// still frees the turn: one bad row must never block the queue.
  Future<T> _inTurn<T>(Future<T> Function() action) {
    final result = _writes.then((_) => action());
    _writes = result.then<void>((_) {}, onError: (Object _) {});
    return result;
  }

  Future<void> _transition(String id, DelegationState next, {String? wireId}) {
    return _inTurn(() async {
      final current = byId(id);
      if (current == null) return;
      // Disallowed transitions are no-ops: a late "delivered" for an
      // entry that was already removed cannot resurrect it.
      final updated = current.transition(next, wireId: wireId);
      if (identical(updated, current)) return;
      await _put(updated);
    });
  }

  Future<void> _put(DelegationEntry entry) async {
    await load();
    await _box.put(entry.id, entry.toJson());
    _reload();
  }

  void _reload() {
    if (!_box.isOpen) {
      _cache = const [];
      return;
    }
    final rows = <DelegationEntry>[];
    var maxSeq = 0;
    for (final v in _box.values) {
      if (v is! Map || v['id'] is! String) continue;
      final m = _idPattern.firstMatch(v['id'] as String);
      if (m != null) {
        final n = int.tryParse(m.group(1) ?? '') ?? 0;
        if (n > maxSeq) maxSeq = n;
      }
      // A row without text is not a delegation; leave it on disk untouched.
      if (v['text'] is! String) continue;
      final entry = DelegationEntry.fromJson(Map<String, dynamic>.from(v));
      // Removed rows are kept on disk (history) but hidden from every view.
      if (entry.state != DelegationState.removed) rows.add(entry);
    }
    rows.sort((a, b) => a.queuedAt.compareTo(b.queuedAt));
    _cache = List.unmodifiable(rows);
    _maxSeq = maxSeq;
    if (!_controller.isClosed) _controller.add(_cache);
  }

  @override
  void dispose() {
    _controller.close();
    super.dispose();
  }
}
