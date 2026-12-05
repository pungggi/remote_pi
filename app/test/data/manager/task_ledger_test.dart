// Plan 177 — the ledger is derived from the queue rows and the live rooms.
// These tests feed it both and read the phase back. Nothing here stores a
// ledger, which is the point: a stored copy would drift.
import 'package:app/data/manager/delegation_entry.dart';
import 'package:app/data/manager/s1_router.dart';
import 'package:app/data/manager/task_ledger.dart';
import 'package:flutter_test/flutter_test.dart';

final _t0 = DateTime.fromMillisecondsSinceEpoch(0);

const _relayDark = <RouteTarget>[
  RouteTarget(epk: 'pc', roomId: 'relay', label: 'relay'),
];
const _relayLive = <RouteTarget>[
  RouteTarget(epk: 'pc', roomId: 'relay', label: 'relay', live: true),
];
const _noRooms = <RouteTarget>[];

DelegationEntry _entry(DelegationState state, {bool targeted = true}) =>
    DelegationEntry(
      id: 'q1',
      text: 'x',
      queuedAt: _t0,
      targetEpk: targeted ? 'pc' : null,
      targetRoomId: targeted ? 'relay' : null,
      state: state,
    );

LedgerPhase _phase(
  DelegationState state, {
  bool targeted = true,
  required List<RouteTarget> inventory,
}) => buildLedger(
  [_entry(state, targeted: targeted)],
  inventory,
  now: _t0,
).single.phase;

void main() {
  group('phase, from the row state and whether a real agent holds the room', () {
    test('queued without a target waits for a pick, whatever is online', () {
      expect(
        _phase(DelegationState.queued, targeted: false, inventory: _relayLive),
        LedgerPhase.waitingUntargeted,
      );
    });

    test('queued for a dark room waits for that room', () {
      expect(
        _phase(DelegationState.queued, inventory: _relayDark),
        LedgerPhase.waitingOffline,
      );
      expect(
        _phase(DelegationState.queued, inventory: _noRooms),
        LedgerPhase.waitingOffline,
      );
    });

    test('queued for a live room is ready to send, NOT "sent"', () {
      // Nothing has been delivered yet. Calling this "in flight" would be
      // a lie the user can see.
      expect(
        _phase(DelegationState.queued, inventory: _relayLive),
        LedgerPhase.readyToSend,
      );
    });

    test('sent is in flight even when the room went dark meanwhile', () {
      expect(
        _phase(DelegationState.sent, inventory: _relayDark),
        LedgerPhase.inFlight,
      );
    });

    test('delivered is delivered', () {
      expect(
        _phase(DelegationState.delivered, inventory: _relayDark),
        LedgerPhase.delivered,
      );
    });

    test('a live room on ANOTHER device than the connected one waits for it',
        () {
      // One socket reaches one device. Calling the row "ready" would promise
      // a send that cannot happen yet.
      expect(
        buildLedger([_entry(DelegationState.queued)], _relayLive,
                now: _t0, connectedPeerEpk: 'laptop')
            .single
            .phase,
        LedgerPhase.waitingForDevice,
      );
      expect(
        buildLedger([_entry(DelegationState.queued)], _relayLive,
                now: _t0, connectedPeerEpk: 'pc')
            .single
            .phase,
        LedgerPhase.readyToSend,
      );
      // Connection unknown: "live" is taken at face value.
      expect(
        _phase(DelegationState.queued, inventory: _relayLive),
        LedgerPhase.readyToSend,
      );
    });

    test('a refused row is failed, and never stale', () {
      final row = buildLedger(
        [_entry(DelegationState.failed)],
        _relayLive,
        now: _t0.add(const Duration(days: 3)),
      ).single;
      expect(row.phase, LedgerPhase.failed);
      expect(row.stale, isFalse);
      expect(row.toJson()['phase'], 'failed');
    });
  });

  test('a removed row is history, not a ledger row', () {
    final rows = buildLedger(
      [_entry(DelegationState.removed), _entry(DelegationState.queued)],
      _relayDark,
      now: _t0,
    );
    expect(rows, hasLength(1));
    expect(rows.single.phase, LedgerPhase.waitingOffline);
  });

  group('the stale flag marks, never drops', () {
    final dayAndMinute = _t0.add(const Duration(hours: 24, minutes: 1));

    test('a queued row older than the threshold is stale', () {
      final rows = buildLedger([_entry(DelegationState.queued)], _relayDark, now: dayAndMinute);
      expect(rows.single.stale, isTrue);
      expect(rows, hasLength(1));
    });

    test('a fresh row, a sent row and a delivered row are not stale', () {
      final fresh = buildLedger([_entry(DelegationState.queued)], _relayDark, now: _t0);
      final sent = buildLedger([_entry(DelegationState.sent)], _relayDark, now: dayAndMinute);
      final delivered = buildLedger([_entry(DelegationState.delivered)], _relayDark, now: dayAndMinute);
      expect(fresh.single.stale, isFalse);
      expect(sent.single.stale, isFalse);
      expect(delivered.single.stale, isFalse);
    });

    test('the threshold can be overridden', () {
      final rows = buildLedger(
        [_entry(DelegationState.queued)],
        _relayDark,
        now: _t0.add(const Duration(minutes: 2)),
        staleAfter: const Duration(minutes: 1),
      );
      expect(rows.single.stale, isTrue);
    });
  });

  test('rows keep the queue order and carry the entry plus phase', () {
    final second = DelegationEntry(id: 'q2', text: 'y', queuedAt: _t0);
    final rows = buildLedger([_entry(DelegationState.queued), second], _relayDark, now: _t0);
    expect(rows.map((r) => r.delegation.id), ['q1', 'q2']);

    final json = rows.first.toJson();
    expect(json['id'], 'q1');
    expect(json['text'], 'x');
    expect(json['phase'], 'waiting_offline');
    expect(json['stale'], isFalse);
    expect(json.containsKey('queued_at'), isTrue);
  });

  test('every phase has its own snake_case wire name', () {
    final names = [for (final p in LedgerPhase.values) p.wireName];
    expect(names.toSet(), hasLength(LedgerPhase.values.length));
    for (final n in names) {
      expect(n, matches(RegExp(r'^[a-z]+(_[a-z]+)*$')), reason: n);
    }
  });
}
