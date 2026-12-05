// Plan 177 — the delegation queue keeps the user's words and only moves
// forward. These tests are the plan's acceptance for slice 2.1 and 2.3:
//   * text has no mutation path
//   * state never regresses, and removed is final
//   * a row survives a simulated restart
//   * a row aimed at a room that never appears stays queued, never dropped
//   * ids are short, and never reused
import 'dart:io';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/manager/delegation_entry.dart';
import 'package:app/data/manager/delegation_queue.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive_flutter/hive_flutter.dart';

final _t0 = DateTime.fromMillisecondsSinceEpoch(0);

void main() {
  late Directory tempDir;

  // One Hive directory for the whole file: LocalBoxes._initialized is a
  // process-wide latch, so a second initForTest would not reopen the
  // boxes. Isolation comes from clearing the queue box before each test.
  setUpAll(() async {
    tempDir = await Directory.systemTemp.createTemp('rp_queue_test');
    await LocalBoxes.initForTest(tempDir.path);
  });

  tearDownAll(() async {
    await Hive.close();
    if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
  });

  setUp(() async {
    await LocalBoxes().delegationQueueBox().clear();
  });

  DelegationQueue newQueue() => DelegationQueue(LocalBoxes());

  /// Close the box and open it again from the same file: what a process
  /// restart would read. Reopened BY NAME, because Hive keys boxes by name.
  Future<DelegationQueue> restart(DelegationQueue q) async {
    q.dispose();
    await q.debugBox.close();
    final reopened = await Hive.openBox<dynamic>(
      LocalBoxes.kDelegationQueue,
      path: tempDir.path,
    );
    return DelegationQueue.fromBox(reopened);
  }

  test('text is immutable: no setter, no copyWith, same after round trip', () {
    final e = DelegationEntry(
      id: 'q1',
      text: 'tell relay to add /health',
      queuedAt: _t0,
    );
    // There is deliberately no `e.text = …` and no `e.copyWith(text: …)`.
    // The round trip must give the identical string.
    final back = DelegationEntry.fromJson(e.toJson());
    expect(back.text, 'tell relay to add /health');
    expect(back, e);
  });

  test('state moves forward only and removed is final', () {
    final q = DelegationEntry(id: 'q1', text: 'x', queuedAt: _t0);
    final sent = q.transition(DelegationState.sent);
    expect(sent.state, DelegationState.sent);

    // delivered → queued is refused: the same instance comes back.
    final delivered = sent.transition(DelegationState.delivered);
    expect(delivered.state, DelegationState.delivered);
    expect(
      identical(delivered.transition(DelegationState.queued), delivered),
      isTrue,
    );

    // removed from any state; nothing leaves removed.
    final removed = delivered.transition(DelegationState.removed);
    expect(removed.state, DelegationState.removed);
    expect(identical(removed.transition(DelegationState.sent), removed), isTrue);
    // queued → delivered skips a step: refused.
    expect(identical(q.transition(DelegationState.delivered), q), isTrue);
  });

  test('withTarget works while queued, also to correct a target; not once sent',
      () {
    final q = DelegationEntry(id: 'q1', text: 'x', queuedAt: _t0);
    final first = q.withTarget(epk: 'pc', roomId: 'relay', confidence: 0.7);
    expect(first.targetRoomId, 'relay');

    // Correcting the destination before anything was sent is allowed.
    final corrected = first.withTarget(
      epk: 'pc',
      roomId: 'app',
      confidence: 0.9,
      decidedByBrain: true,
    );
    expect(corrected.targetRoomId, 'app');
    expect(corrected.decidedByBrain, isTrue);
    expect(corrected.state, DelegationState.queued);

    // Naming the same target again is a no-op: the same instance.
    final again = corrected.withTarget(
      epk: 'pc',
      roomId: 'app',
      confidence: 0.9,
      decidedByBrain: true,
    );
    expect(identical(again, corrected), isTrue);

    // After sending, the destination is history.
    final sent = corrected.transition(DelegationState.sent);
    expect(identical(sent.withTarget(epk: 'pc', roomId: 'relay'), sent), isTrue);
  });

  test('a refusal is a dead end until somebody retries it', () {
    final q = DelegationEntry(id: 'q1', text: 'x', queuedAt: _t0);
    final sent = q.transition(DelegationState.sent, wireId: 'dlv_1');
    final failed = sent.transition(DelegationState.failed);

    expect(failed.state, DelegationState.failed);
    expect(failed.wireId, 'dlv_1', reason: 'the refused wire id is history');
    expect(
      identical(failed.transition(DelegationState.sent), failed),
      isTrue,
      reason: 'not straight back out',
    );
    expect(failed.transition(DelegationState.queued).state, DelegationState.queued);
    expect(failed.transition(DelegationState.removed).state, DelegationState.removed);
    // A wire id is attached by the send and by nothing else.
    expect(q.transition(DelegationState.sent).wireId, isNull);
    // It survives the box round trip.
    expect(DelegationEntry.fromJson(sent.toJson()), sent);
  });

  test('markSent keeps the wire id; a refusal keeps it too', () async {
    final q = newQueue();
    final e = await q.enqueue(text: 'x', queuedAt: _t0);
    await q.markSent(e.id, wireId: 'dlv_1');
    expect(q.byId(e.id)?.wireId, 'dlv_1');
    expect(q.inFlight.map((x) => x.id), ['q1']);

    await q.markFailed(e.id);
    expect(q.byId(e.id)?.state, DelegationState.failed);
    expect(q.byId(e.id)?.wireId, 'dlv_1');
    expect(q.failed.map((x) => x.id), ['q1']);
    expect(q.inFlight, isEmpty);
    q.dispose();
  });

  test('retry only moves a failed row back to queued', () async {
    final q = newQueue();
    final e = await q.enqueue(text: 'x', queuedAt: _t0);
    expect(await q.retry(e.id), isFalse, reason: 'queued is not failed');

    await q.markSent(e.id, wireId: 'dlv_1');
    expect(await q.retry(e.id), isFalse, reason: 'sent is not failed');

    await q.markFailed(e.id);
    expect(await q.retry(e.id), isTrue);
    expect(q.byId(e.id)?.state, DelegationState.queued);
    expect(
      q.byId(e.id)?.wireId,
      'dlv_1',
      reason: 'kept as history; the next send writes a new one',
    );

    // …and the row can go all the way again.
    await q.markSent(e.id, wireId: 'dlv_2');
    expect(q.byId(e.id)?.wireId, 'dlv_2');
    await q.markDelivered(e.id);
    expect(q.byId(e.id)?.state, DelegationState.delivered);
    expect(await q.retry(e.id), isFalse);
    q.dispose();
  });

  test('an entry survives a simulated restart', () async {
    final q1 = newQueue();
    await q1.enqueue(
      text: 'please have a look at the failing build',
      queuedAt: DateTime.fromMillisecondsSinceEpoch(1000),
      targetEpk: 'epk-pc',
      targetRoomId: 'relay',
    );
    final q2 = await restart(q1);
    await q2.load();
    expect(q2.entries, hasLength(1));
    expect(q2.entries.single.text, 'please have a look at the failing build');
    expect(q2.entries.single.state, DelegationState.queued);
    q2.dispose();
  });

  test('ids run q1, q2, … and are never reused, not even after a removal and a restart',
      () async {
    final q = newQueue();
    final a = await q.enqueue(text: 'a', queuedAt: _t0);
    final b = await q.enqueue(text: 'b', queuedAt: _t0);
    expect((a.id, b.id), ('q1', 'q2'));

    await q.remove(b.id);
    final afterRestart = await restart(q);
    expect(await afterRestart.nextId(), 'q3');
    final c = await afterRestart.enqueue(text: 'c', queuedAt: _t0);
    expect(c.id, 'q3');
    afterRestart.dispose();
  });

  test(
      'writes take turns: two enqueues in flight at once never share an id',
      () async {
    final q = newQueue();
    // Twenty calls in one event-loop turn. Without the turn, every call
    // would read the same highest id before the first write landed, and
    // nineteen of the user's sentences would silently overwrite each other.
    final entries = await Future.wait([
      for (var i = 0; i < 20; i++) q.enqueue(text: 'row $i', queuedAt: _t0),
    ]);
    expect(entries.map((e) => e.id).toSet(), hasLength(20));
    expect(q.entries, hasLength(20));
    expect(
      {for (final e in q.entries) e.text},
      {for (var i = 0; i < 20; i++) 'row $i'},
    );
    expect(await q.nextId(), 'q21');

    // A failing write must not block the ones behind it.
    await expectLater(
      q.enqueue(id: 'q1', text: 'clash', queuedAt: _t0),
      throwsStateError,
    );
    expect((await q.enqueue(text: 'after the failure', queuedAt: _t0)).id, 'q21');
    q.dispose();
  });

  test('an explicit id that is already on disk is refused, never overwritten',
      () async {
    final q = newQueue();
    await q.enqueue(id: 'q1', text: 'first', queuedAt: _t0);
    await expectLater(
      q.enqueue(id: 'q1', text: 'second', queuedAt: _t0),
      throwsStateError,
    );
    expect(q.byId('q1')?.text, 'first');

    // Removed rows stay on disk, so their ids stay taken too.
    await q.remove('q1');
    await expectLater(
      q.enqueue(id: 'q1', text: 'third', queuedAt: _t0),
      throwsStateError,
    );
    expect(q.entries, isEmpty);
    q.dispose();
  });

  test("queuedFor returns that peer's waiting rows, oldest first", () async {
    final q = newQueue();
    await q.enqueue(
      text: 'second',
      queuedAt: DateTime.fromMillisecondsSinceEpoch(2000),
      targetEpk: 'pc',
      targetRoomId: 'relay',
    );
    await q.enqueue(
      text: 'first',
      queuedAt: DateTime.fromMillisecondsSinceEpoch(1000),
      targetEpk: 'pc',
      targetRoomId: 'app',
    );
    await q.enqueue(
      text: 'other peer',
      queuedAt: DateTime.fromMillisecondsSinceEpoch(1500),
      targetEpk: 'other',
      targetRoomId: 'x',
    );
    await q.enqueue(text: 'no target', queuedAt: DateTime.now());
    expect(q.queuedFor('pc').map((e) => e.id), ['q2', 'q1']);
    expect(q.queuedFor('other').map((e) => e.id), ['q3']);
    expect(q.queuedFor('nobody'), isEmpty);
    q.dispose();
  });

  test('retarget names the orchestrator of a saved row; false once sent or missing',
      () async {
    final q = newQueue();
    final saved = await q.enqueue(text: 'later', queuedAt: _t0);

    final ok = await q.retarget(
      id: saved.id,
      epk: 'pc',
      roomId: 'relay',
      decidedByBrain: true,
      context: const DelegationContext(repoPath: '/srv/relay'),
    );
    expect(ok, isTrue);
    final entry = q.byId(saved.id);
    expect(entry?.targetRoomId, 'relay');
    expect(entry?.decidedByBrain, isTrue);
    expect(entry?.context.repoPath, '/srv/relay');
    expect(entry?.text, 'later');

    await q.markSent(saved.id);
    expect(await q.retarget(id: saved.id, epk: 'pc', roomId: 'app'), isFalse);
    expect(await q.retarget(id: 'q99', epk: 'pc', roomId: 'app'), isFalse);
    q.dispose();
  });

  test(
      'a row for a room that never appears stays queued and goes stale, never dropped',
      () async {
    final q = newQueue();
    await q.enqueue(
      text: 'x',
      queuedAt: _t0,
      targetEpk: 'pc',
      targetRoomId: 'gone',
    );
    final muchLater = _t0.add(const Duration(days: 3));
    expect(q.entries, hasLength(1));
    expect(q.stale(muchLater).map((e) => e.id), ['q1']);
    // Reading staleness must not remove anything.
    expect(q.entries, hasLength(1));
    expect(q.byId('q1')?.state, DelegationState.queued);
    q.dispose();
  });

  test('a late "delivered" for a removed entry cannot resurrect it', () async {
    final q = newQueue();
    await q.enqueue(text: 'x', queuedAt: DateTime.now());
    await q.remove('q1');
    await q.markDelivered('q1');
    expect(q.entries, isEmpty);
    // And it is hidden, not deleted: the box still has the row.
    expect(LocalBoxes().delegationQueueBox().containsKey('q1'), isTrue);
    q.dispose();
  });

  test('changes emits a new snapshot after each mutation', () async {
    final q = newQueue();
    final sizes = <int>[];
    final sub = q.changes.listen((rows) => sizes.add(rows.length));
    await q.enqueue(text: 'x', queuedAt: DateTime.now());
    await q.enqueue(text: 'y', queuedAt: DateTime.now());
    await q.remove('q1');
    await Future<void>.delayed(Duration.zero);
    expect(
      sizes,
      // The leading 0 is the load-time snapshot: a listener subscribed
      // before the first read sees the current state, then every change.
      [0, 1, 2, 1],
    );
    await sub.cancel();
    q.dispose();
  });
}
