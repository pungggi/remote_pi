/// Plan 177 — the task ledger: what is in flight, answered without a model.
///
/// "What did I ask for, and where is it?" is the question the front desk
/// must answer instantly and correctly even with the brain dead. So it is
/// **derived**, never stored: every call recomputes from the queue rows
/// and the live rooms. A stored copy would drift (the plan 149 lesson:
/// derived state drifts; the rows are the source of truth).
library;

import 'package:app/data/manager/delegation_entry.dart';
import 'package:app/data/manager/s1_router.dart';

/// Where a delegation stands, from "nothing happening" to "done".
enum LedgerPhase {
  /// Has a target, and no real agent is holding that room.
  waitingOffline,

  /// No step has picked an orchestrator yet.
  waitingUntargeted,

  /// Queued, and a real agent holds the target room. Nothing sent yet.
  readyToSend,

  /// Sent, not yet confirmed by the delivery ledger.
  inFlight,

  /// Confirmed delivered.
  delivered;

  /// Name on the wire and in the API.
  String get wireName => switch (this) {
    LedgerPhase.waitingOffline => 'waiting_offline',
    LedgerPhase.waitingUntargeted => 'waiting_untargeted',
    LedgerPhase.readyToSend => 'ready_to_send',
    LedgerPhase.inFlight => 'in_flight',
    LedgerPhase.delivered => 'delivered',
  };
}

/// One row of the ledger, as shown on a card or returned by the API.
///
/// There is no prose here on purpose. The API is read by the brain, and the
/// UI renders from [phase] with its own localized strings (plan 177, 2.5).
class LedgerRow {
  final DelegationEntry delegation;
  final LedgerPhase phase;

  /// True once the row is older than the staleness threshold and still
  /// not delivered. A flag, never a reason to drop it.
  final bool stale;

  const LedgerRow({
    required this.delegation,
    required this.phase,
    required this.stale,
  });

  /// The entry's fields plus phase and stale, in one object.
  Map<String, dynamic> toJson() => {
    ...delegation.toJson(),
    'phase': phase.wireName,
    'stale': stale,
  };

  @override
  bool operator ==(Object other) =>
      other is LedgerRow &&
      other.delegation == delegation &&
      other.phase == phase &&
      other.stale == stale;

  @override
  int get hashCode => Object.hash(delegation, phase, stale);
}

/// Build the ledger for the current instant.
///
/// [inventory] is the same live list the router used, so "is the target
/// online" and "where would this route" can never disagree. Removed rows
/// are not in the ledger: the queue keeps them on disk for history only.
List<LedgerRow> buildLedger(
  Iterable<DelegationEntry> entries,
  List<RouteTarget> inventory, {
  required DateTime now,
  Duration? staleAfter,
}) {
  final live = <String>{
    for (final t in inventory)
      if (t.live) '${t.epk}:${t.roomId}',
  };
  final rows = <LedgerRow>[];
  for (final e in entries) {
    if (e.state == DelegationState.removed) continue;
    final key = e.hasTarget ? '${e.targetEpk}:${e.targetRoomId}' : null;
    final LedgerPhase phase;
    if (e.state == DelegationState.delivered) {
      phase = LedgerPhase.delivered;
    } else if (e.state == DelegationState.sent) {
      phase = LedgerPhase.inFlight;
    } else if (key == null) {
      phase = LedgerPhase.waitingUntargeted;
    } else if (!live.contains(key)) {
      phase = LedgerPhase.waitingOffline;
    } else {
      phase = LedgerPhase.readyToSend;
    }
    rows.add(
      LedgerRow(
        delegation: e,
        phase: phase,
        stale: e.state == DelegationState.queued &&
            now.difference(e.queuedAt) >
                (staleAfter ?? S1Thresholds.staleAfter),
      ),
    );
  }
  return rows;
}
