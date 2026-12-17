/// Plan 177 — the front desk: accept, classify, remember.
///
/// This is the part of the manager that runs with no model loaded and with
/// Termux not installed. It keeps three promises from plan 177:
///
/// * **Quote, don't think.** The text is passed through unchanged.
/// * **Never guess.** The rules name a target only when exactly one room
///   fits. Otherwise the words are handed back, un-routed, for the brain
///   or the user to decide.
/// * **Answered without a model.** "What is in flight" comes from the
///   ledger, which is derived from the queue on every read.
///
/// What it deliberately does NOT do:
///
/// * **Send a delegation.** Sending goes through the app's active session
///   today, which is a decision still open in plan 177.
/// * **Act on the app.** Session and navigation decisions are returned to
///   the caller, which executes them.
/// * **Store an ambiguous sentence.** Only a delegation with a named
///   destination, or one the user explicitly saves for later, becomes a
///   queue row. A question to the brain must not pile up as fake work.
library;

import 'dart:async';

import 'package:app/data/manager/delegation_entry.dart';
import 'package:app/data/manager/delegation_queue.dart';
import 'package:app/data/manager/manager_inventory.dart';
import 'package:app/data/manager/s1_router.dart';
import 'package:app/data/manager/task_ledger.dart';
import 'package:app/domain/contracts/service.dart';
import 'package:flutter/foundation.dart';

/// What the front desk did with the user's words.
class ManagerSubmission {
  /// The routed intent, unchanged from the router.
  final ManagerIntent intent;
  final RouteDecision decision;

  /// The row that was added (delegate), or the one that was dropped
  /// (queueManage). Null when nothing was stored or removed.
  final DelegationEntry? delegation;

  /// The ledger after the call. Filled for status and queue requests.
  final List<LedgerRow> rows;

  /// Queue requests only: false when the id does not exist, or when the
  /// words after "queue" were not understood. Nothing changed then.
  final bool found;

  const ManagerSubmission({
    required this.intent,
    required this.decision,
    this.delegation,
    this.rows = const [],
    this.found = true,
  });
}

class ManagerService extends Service {
  ManagerService({
    required DelegationQueue queue,
    required InventorySource inventory,
    DateTime Function()? now,
  })  : _queue = queue,
        _inventory = inventory,
        _now = now ?? DateTime.now {
    _ready = _load();
    _queueSub = queue.changes.listen((_) => unawaited(_pushLedger()));
    _inventorySub = inventory.changes.listen((_) => unawaited(_pushLedger()));
  }

  final DelegationQueue _queue;
  final InventorySource _inventory;
  final DateTime Function() _now;
  late final Future<void> _ready;
  Object? _loadError;

  /// Waits for the saved queue to have been read once. Never fails: a
  /// failed load shows up in [loadError] instead. Every screen that shows
  /// the queue or the ledger waits for this, so it never shows "nothing
  /// saved" to someone who has saved rows.
  Future<void> get ready => _ready;

  /// Why the saved rows are missing, when the first load failed. The
  /// service goes on: new rows are still taken, sent and dropped. Only
  /// what was saved before is not there, and a screen says so instead of
  /// showing an empty queue.
  Object? get loadError => _loadError;

  Future<void> _load() async {
    try {
      await _queue.load();
    } on Object catch (e) {
      _loadError = e;
      debugPrint('[manager] could not load the delegation queue: $e');
    }
  }

  final _ledgerController = StreamController<List<LedgerRow>>.broadcast();
  late final StreamSubscription<List<DelegationEntry>> _queueSub;
  late final StreamSubscription<void> _inventorySub;
  List<LedgerRow> _ledger = const [];
  int _ledgerSeq = 0;

  /// The durable queue. Reads and removals go straight to it; every
  /// write lands in the ledger stream.
  DelegationQueue get queue => _queue;

  /// The ledger as last computed. Empty until the first refresh.
  List<LedgerRow> get lastLedger => _ledger;

  /// New ledger whenever the queue changes or a room goes live or dark.
  Stream<List<LedgerRow>> get ledgerStream => _ledgerController.stream;

  DateTime get now => _now();

  /// The device the app's live connection is bound to; null when offline.
  String? get connectedPeerEpk => _inventory.connectedPeerEpk;

  /// Every orchestrator the front desk can route to right now.
  Future<List<RouteTarget>> inventory() => _inventory.current();

  /// The ledger for this instant: recomputed, never cached here.
  Future<List<LedgerRow>> ledger() async {
    final targets = await _inventory.current();
    return buildLedger(
      _queue.entries,
      targets,
      now: _now(),
      connectedPeerEpk: _inventory.connectedPeerEpk,
    );
  }

  /// Take the user's words, exactly as typed, and do what the rules say.
  Future<ManagerSubmission> submit(String text) async {
    final targets = await _inventory.current();
    final d = route(text, targets);
    switch (d.intent) {
      case ManagerIntent.status:
        return ManagerSubmission(
          intent: d.intent,
          decision: d,
          rows: await ledger(),
        );
      case ManagerIntent.queueManage:
        return _runQueueCommand(d);
      case ManagerIntent.sessionControl:
      case ManagerIntent.navigate:
        // The caller executes these against the app (plan 177, slice 2.5).
        return ManagerSubmission(intent: d.intent, decision: d);
      case ManagerIntent.escalate:
        // Not the front desk's call whether this is work for an
        // orchestrator or a question for the brain. Nothing is stored.
        return ManagerSubmission(intent: d.intent, decision: d);
      case ManagerIntent.delegate:
        final entry = await enqueue(
          text: text,
          targetEpk: d.target?.epk,
          targetRoomId: d.target?.roomId,
          context: DelegationContext(
            repoPath: d.target?.repoPath,
            branch: d.target?.branch,
          ),
          confidence: d.confidence,
        );
        return ManagerSubmission(
          intent: d.intent,
          decision: d,
          delegation: entry,
        );
    }
  }

  /// Add a delegation. The one write path: the rules, "save for later"
  /// and the brain's API call all come through here, so the text is always
  /// stored verbatim and the id always comes from the queue.
  Future<DelegationEntry> enqueue({
    required String text,
    String? targetEpk,
    String? targetRoomId,
    DelegationContext context = const DelegationContext(),
    double confidence = 0,
    bool decidedByBrain = false,
  }) {
    return _queue.enqueue(
      text: text,
      queuedAt: _now(),
      targetEpk: targetEpk,
      targetRoomId: targetRoomId,
      context: context,
      confidence: confidence,
      decidedByBrain: decidedByBrain,
    );
  }

  /// Keep words the front desk could not route, until a target is picked.
  /// An explicit user action, never an automatic one.
  Future<DelegationEntry> saveForLater(String text) =>
      enqueue(text: text, confidence: 0);

  /// Drop a queued delegation. Terminal: the row stays on disk, hidden.
  /// Returns false when there is no such row.
  Future<bool> drop(String id) async {
    if (_queue.byId(id) == null) return false;
    await _queue.remove(id);
    return true;
  }

  /// Give a saved-for-later row its orchestrator: the user's pick, or the
  /// brain's answer. False when the row does not exist or was sent.
  Future<bool> retarget({
    required String id,
    required String epk,
    required String roomId,
    double confidence = 1,
    bool decidedByBrain = false,
    DelegationContext? context,
  }) {
    return _queue.retarget(
      id: id,
      epk: epk,
      roomId: roomId,
      confidence: confidence,
      decidedByBrain: decidedByBrain,
      context: context,
    );
  }

  Future<ManagerSubmission> _runQueueCommand(RouteDecision d) async {
    final cmd = QueueCommand.parse(d.argument);
    final dropId = cmd.drop ? cmd.id : null;
    if (dropId != null) {
      final entry = _queue.byId(dropId);
      if (entry == null) {
        return ManagerSubmission(
          intent: d.intent,
          decision: d,
          rows: await ledger(),
          found: false,
        );
      }
      await _queue.remove(entry.id);
      return ManagerSubmission(
        intent: d.intent,
        decision: d,
        delegation: entry,
      );
    }
    // A plain "queue", or words that are not a drop command: show the list.
    return ManagerSubmission(
      intent: d.intent,
      decision: d,
      rows: await ledger(),
      found: cmd.understood,
    );
  }

  Future<void> _pushLedger() async {
    final seq = ++_ledgerSeq;
    try {
      final rows = await ledger();
      // A newer refresh started meanwhile: its result wins.
      if (seq != _ledgerSeq) return;
      _ledger = rows;
      if (!_ledgerController.isClosed) _ledgerController.add(rows);
    } catch (e) {
      debugPrint('[manager] could not refresh the ledger: $e');
    }
  }

  @override
  void dispose() {
    _queueSub.cancel();
    _inventorySub.cancel();
    _ledgerController.close();
    super.dispose();
  }
}
