// Plan 177 — the front desk keeps the user's words word for word, never
// guesses a target, and answers "what is in flight" from the ledger.
// These tests are the plan's acceptance for slice 2.2 and 2.3 (everything
// but delivery).
import 'dart:async';
import 'dart:io';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/manager/delegation_entry.dart';
import 'package:app/data/manager/delegation_queue.dart';
import 'package:app/data/manager/manager_inventory.dart';
import 'package:app/data/manager/manager_service.dart';
import 'package:app/data/manager/s1_router.dart';
import 'package:app/data/manager/task_ledger.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive_flutter/hive_flutter.dart';

final _now = DateTime(2026, 12, 4, 20);

const _relayDark = RouteTarget(
  epk: 'pc',
  roomId: 'relay',
  label: 'relay',
  repoPath: '/srv/relay',
  branch: 'main',
);
const _relayLive = RouteTarget(
  epk: 'pc',
  roomId: 'relay',
  label: 'relay',
  repoPath: '/srv/relay',
  branch: 'main',
  live: true,
);
const _app = RouteTarget(epk: 'pc', roomId: 'app', label: 'app');
const _cockpit = RouteTarget(epk: 'pc', roomId: 'cockpit', label: 'cockpit');

class _Inventory implements InventorySource {
  List<RouteTarget> targets = const [_relayDark, _app, _cockpit];

  /// The device the connection is bound to. Null by default, so "live"
  /// is taken at face value as before delivery existed.
  @override
  String? connectedPeerEpk;
  final _changes = StreamController<void>.broadcast();

  @override
  Future<List<RouteTarget>> current() async => targets;

  @override
  Stream<void> get changes => _changes.stream;

  void changed() => _changes.add(null);
}

/// A queue whose first load fails, as it would over a broken box. It
/// works from then on, so the service can be seen going on.
class _BrokenQueue extends DelegationQueue {
  _BrokenQueue(super.boxes);

  bool _failNext = true;

  @override
  Future<void> load() {
    if (!_failNext) return super.load();
    _failNext = false;
    throw StateError('box is closed');
  }
}

void main() {
  late Directory tempDir;
  late _Inventory inventory;
  late ManagerService manager;

  setUpAll(() async {
    tempDir = await Directory.systemTemp.createTemp('rp_manager_test');
    await LocalBoxes.initForTest(tempDir.path);
  });

  tearDownAll(() async {
    await Hive.close();
    if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
  });

  setUp(() async {
    await LocalBoxes().delegationQueueBox().clear();
    inventory = _Inventory();
    manager = ManagerService(
      queue: DelegationQueue(LocalBoxes()),
      inventory: inventory,
      now: () => _now,
    );
  });

  tearDown(() {
    manager.dispose();
  });

  test('an unambiguous delegation is stored word for word, with its target',
      () async {
    const words = '  tell relay to add a /health endpoint\n(no auth) 🚑  ';
    final s = await manager.submit(words);

    expect(s.intent, ManagerIntent.delegate);
    expect(s.found, isTrue);
    final entry = s.delegation;
    expect(entry, isNotNull);
    expect(entry?.text, words, reason: 'not trimmed, not rewritten');
    expect(entry?.targetEpk, 'pc');
    expect(entry?.targetRoomId, 'relay');
    expect(entry?.context.repoPath, '/srv/relay');
    expect(entry?.context.branch, 'main');
    expect(entry?.confidence, 1);
    expect(entry?.decidedByBrain, isFalse);
    expect(entry?.queuedAt, _now);
    expect(entry?.id, 'q1');
    // A dark room is still a target: the row waits, it is not refused.
    expect(entry?.state, DelegationState.queued);
  });

  test('a failed first load is visible, and the service goes on', () async {
    manager.dispose();
    manager = ManagerService(
      queue: _BrokenQueue(LocalBoxes()),
      inventory: inventory,
      now: () => _now,
    );

    await manager.ready;
    expect(manager.loadError, isA<StateError>());
    expect(manager.queue.entries, isEmpty);

    // Nothing saved is there, but new work is still taken.
    final s = await manager.submit('tell relay to add a /health endpoint');
    expect(s.intent, ManagerIntent.delegate);
    expect(manager.queue.entries, hasLength(1));
    expect(
      manager.loadError,
      isA<StateError>(),
      reason: 'later work does not hide what went wrong',
    );
  });

  test('ready waits until the saved rows are there', () async {
    // Saved by an earlier run of the app, through a queue this service
    // never saw.
    final earlier = DelegationQueue(LocalBoxes());
    await earlier.enqueue(text: 'tell relay to run the tests', queuedAt: _now);

    manager.dispose();
    manager = ManagerService(
      queue: DelegationQueue(LocalBoxes()),
      inventory: inventory,
      now: () => _now,
    );

    await manager.ready;
    expect(manager.loadError, isNull);
    expect(manager.queue.entries.single.text, 'tell relay to run the tests');
    expect((await manager.ledger()).single.delegation.id, 'q1');
  });

  test('an ambiguous sentence is handed back un-routed and nothing is stored',
      () async {
    final s = await manager.submit('tell relay and cockpit to sync');
    expect(s.intent, ManagerIntent.escalate);
    expect(s.delegation, isNull);
    expect(manager.queue.entries, isEmpty);
  });

  test('blank words are neither routed nor stored', () async {
    final s = await manager.submit('   ');
    expect(s.intent, ManagerIntent.escalate);
    expect(manager.queue.entries, isEmpty);
  });

  test('saveForLater keeps unrouted words, and retarget names the orchestrator',
      () async {
    final saved = await manager.saveForLater('have a look at this, please');
    expect(saved.hasTarget, isFalse);

    final before = await manager.ledger();
    expect(before.single.phase, LedgerPhase.waitingUntargeted);

    final ok = await manager.retarget(
      id: saved.id,
      epk: 'pc',
      roomId: 'relay',
      confidence: 0.85,
      decidedByBrain: true,
    );
    expect(ok, isTrue);
    final after = await manager.ledger();
    expect(after.single.phase, LedgerPhase.waitingOffline);
    expect(after.single.delegation.decidedByBrain, isTrue);
    expect(after.single.delegation.text, 'have a look at this, please');

    expect(await manager.retarget(id: 'q99', epk: 'pc', roomId: 'relay'), isFalse);
  });

  test('ids run q1, q2, … across every write path', () async {
    final a = await manager.submit('tell relay to ship it');
    final b = await manager.saveForLater('later');
    final c = await manager.enqueue(text: 'c', targetEpk: 'pc', targetRoomId: 'app');
    expect([a.delegation?.id, b.id, c.id], ['q1', 'q2', 'q3']);
  });

  test('the ledger names the one device the socket can send to', () async {
    inventory.targets = const [_relayLive, _app, _cockpit];
    inventory.connectedPeerEpk = 'laptop';
    await manager.submit('tell relay to ship it');

    // relay is live, but on pc: not ready, and not offline either.
    expect(
      (await manager.ledger()).single.phase,
      LedgerPhase.waitingForDevice,
    );
    expect(manager.connectedPeerEpk, 'laptop');

    inventory.connectedPeerEpk = 'pc';
    expect((await manager.ledger()).single.phase, LedgerPhase.readyToSend);
  });

  test('status is answered from the ledger and adds no row', () async {
    inventory.targets = const [_relayLive, _app, _cockpit];
    await manager.submit('tell relay to ship it');
    await manager.submit('tell app to bump the version');
    await manager.saveForLater('tell someone to look at this');

    final s = await manager.submit('status');
    expect(s.intent, ManagerIntent.status);
    final byText = {for (final r in s.rows) r.delegation.text: r.phase};
    expect(byText['tell relay to ship it'], LedgerPhase.readyToSend);
    expect(byText['tell app to bump the version'], LedgerPhase.waitingOffline);
    expect(
      byText['tell someone to look at this'],
      LedgerPhase.waitingUntargeted,
    );
    expect(manager.queue.entries, hasLength(3));
  });

  test('the queue lists on request, and drops by id', () async {
    final first = await manager.saveForLater('a');
    await manager.saveForLater('b');

    final list = await manager.submit('queue');
    expect(list.intent, ManagerIntent.queueManage);
    expect(list.found, isTrue);
    expect(list.rows, hasLength(2));

    final dropped = await manager.submit('queue drop ${first.id}');
    expect(dropped.found, isTrue);
    expect(dropped.delegation?.text, 'a');
    expect(manager.queue.entries.map((e) => e.id), ['q2']);
  });

  test('an unknown id or unknown words remove nothing', () async {
    await manager.saveForLater('keep me');

    final missing = await manager.submit('queue drop q99');
    expect(missing.found, isFalse);
    expect(missing.delegation, isNull);

    final gibberish = await manager.submit('queue frobnicate');
    expect(gibberish.found, isFalse);
    expect(gibberish.rows, hasLength(1), reason: 'the list is still shown');

    expect(await manager.drop('q99'), isFalse);
    expect(manager.queue.entries, hasLength(1));
  });

  test('session control and navigation come back as decisions, and store nothing',
      () async {
    final stop = await manager.submit('stop relay');
    expect(stop.intent, ManagerIntent.sessionControl);
    expect(stop.decision.argument, 'stop');
    expect(stop.decision.target?.roomId, 'relay');

    final open = await manager.submit('open cockpit');
    expect(open.intent, ManagerIntent.navigate);
    expect(open.decision.target?.roomId, 'cockpit');

    expect(manager.queue.entries, isEmpty);
  });

  test('the ledger stream follows the queue, and a room coming back online',
      () async {
    final seen = <List<LedgerRow>>[];
    final sub = manager.ledgerStream.listen(seen.add);
    addTearDown(sub.cancel);

    await manager.submit('tell relay to ship it');
    await pumpEventQueue();
    expect(seen, isNotEmpty);
    expect(seen.last.single.phase, LedgerPhase.waitingOffline);

    // The orchestrator comes online: no queue change, only the inventory.
    inventory.targets = const [_relayLive, _app, _cockpit];
    inventory.changed();
    await pumpEventQueue();
    expect(seen.last.single.phase, LedgerPhase.readyToSend);
  });
}
