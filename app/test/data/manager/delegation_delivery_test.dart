// Plan 177 — delivery to a room the user is not looking at (option C).
//
// One test per rule in delegation_delivery.dart's header:
//   * only the connected device's rooms   * only to a room a real agent holds
//   * as a follow-up, word for word       * at most once, from the phone
//   * the wait stays open                 * history answers for a lost echo
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/manager/delegation_delivery.dart';
import 'package:app/data/manager/delegation_entry.dart';
import 'package:app/data/manager/delegation_queue.dart';
import 'package:app/data/manager/s1_router.dart';
import 'package:app/data/manager/task_ledger.dart';
import 'package:app/data/transport/channel.dart';
import 'package:app/protocol/protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive_flutter/hive_flutter.dart';

final _t0 = DateTime(2026, 12, 5, 9);

/// The app's connection, as delivery sees it.
class _Link implements DeliveryLink {
  String? peer = 'pc';
  final live = <String>{};
  _Room? room;

  /// The room the user has open; null when none.
  String? active;
  final _changes = StreamController<void>.broadcast();

  @override
  String? get activeRoomId => active;

  @override
  String? get connectedPeerEpk => peer;

  @override
  Stream<void> get changes => _changes.stream;

  @override
  bool isRealLive(String epk, String roomId) =>
      peer == epk && live.contains('$epk:$roomId');

  @override
  IRoomChannel? get roomChannel => room;

  void setLive(String epk, String roomId) {
    live.add('$epk:$roomId');
    changed();
  }

  void changed() => _changes.add(null);
}

/// A room on the connected device. Waits are completed by hand, so a late
/// echo and a lost echo can both be acted out.
class _Room implements IRoomChannel {
  /// Delegations that left the phone.
  final sent = <({String room, UserMessage msg})>[];

  /// History requests (plan 178), kept apart so "sent" keeps its meaning.
  final asked = <({String room, SessionSync msg})>[];
  final cancelled = <String>[];
  final waiting = <String, Completer<Uint8List?>>{};
  bool failSends = false;

  /// A socket that drops under a history ask (plan/178).
  bool failAsks = false;

  @override
  Future<void> sendToRoom(String roomId, ClientMessage msg) async {
    if (failSends) throw const SocketException('socket gone');
    switch (msg) {
      case UserMessage():
        sent.add((room: roomId, msg: msg));
      case SessionSync():
        if (failAsks) throw const SocketException('socket gone');
        asked.add((room: roomId, msg: msg));
      default:
        throw StateError('unexpected room message: ${msg.runtimeType}');
    }
  }

  @override
  Future<Uint8List?> awaitRoomFrame(
    String roomId,
    String marker,
    Duration timeout,
  ) {
    final completer = Completer<Uint8List?>();
    waiting[marker] = completer;
    return completer.future;
  }

  @override
  void cancelRoomFrame(String marker) {
    cancelled.add(marker);
    waiting.remove(marker)?.complete(null);
  }

  /// The Pi accepted the message.
  void echo(String marker) => waiting
      .remove(marker)
      ?.complete(_frame('{"type":"user_message","id":"$marker","text":"x"}'));

  /// The Pi refused it.
  void refuse(String marker) => waiting.remove(marker)?.complete(
    _frame(
      '{"type":"error","code":"session_gone","in_reply_to":"$marker",'
      '"message":"gone"}',
    ),
  );

  /// The wait ran out with no echo.
  void timeOut(String marker) =>
      waiting.remove(marker)?.complete(null);

  /// Whether a history ask is waiting for its page.
  bool get asking => waiting.keys.any((m) => m.startsWith('dlq_'));

  /// The Pi answered a history ask: one page, complete unless [eos] is
  /// false.
  void historyFor(String askId, String eventsJson, {bool eos = true}) =>
      waiting.remove(askId)?.complete(
        _frame(
          '{"type":"session_history","in_reply_to":"$askId",'
          '"session_started_at":1,"events":$eventsJson,"eos":$eos}',
        ),
      );

  /// The Pi started answering the message: a chunk that replies to it.
  void replyTo(String marker) => waiting.remove(marker)?.complete(
    _frame(
      '{"type":"agent_chunk","in_reply_to":"$marker","delta":"ok"}',
    ),
  );

  /// The socket closed under the waits, as a real transport does.
  void close() {
    for (final completer in waiting.values.toList()) {
      if (!completer.isCompleted) completer.complete(null);
    }
    waiting.clear();
  }
}

Uint8List _frame(String json) => Uint8List.fromList(utf8.encode(json));

Future<void> _until(
  bool Function() ready, [
  Duration limit = const Duration(seconds: 5),
]) async {
  final deadline = DateTime.now().add(limit);
  while (!ready()) {
    if (DateTime.now().isAfter(deadline)) {
      throw TimeoutException('condition not reached within $limit');
    }
    await Future<void>.delayed(const Duration(milliseconds: 10));
  }
}

Future<DelegationEntry> _row(
  DelegationQueue queue,
  String text, {
  String epk = 'pc',
  String room = 'relay',
}) => queue.enqueue(
  text: text,
  queuedAt: _t0,
  targetEpk: epk,
  targetRoomId: room,
);

void main() {
  late Directory tempDir;
  late _Link link;
  late DelegationQueue queue;
  late DelegationDelivery delivery;

  setUpAll(() async {
    tempDir = await Directory.systemTemp.createTemp('rp_delivery_test');
    await LocalBoxes.initForTest(tempDir.path);
  });

  tearDownAll(() async {
    await Hive.close();
    if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
  });

  setUp(() async {
    await LocalBoxes().delegationQueueBox().clear();
    // Transcript boxes are opened lazily by delivery; start each test with
    // none of them on disk.
    for (final room in const [('pc', 'relay'), ('pc', 'app'), ('laptop', 'relay')]) {
      final name = LocalBoxes.msgsBoxName(room.$1, room.$2);
      if (Hive.isBoxOpen(name)) await Hive.deleteBoxFromDisk(name);
    }
    link = _Link()..room = _Room();
    queue = DelegationQueue(LocalBoxes());
  });

  tearDown(() => delivery.dispose());

  DelegationEntry? byId(DelegationEntry e) => queue.byId(e.id);

  test('sends in order, as a follow-up, word for word; the echo confirms',
      () async {
    link.setLive('pc', 'relay');
    final first = await _row(queue, 'first  ');
    final second = await _row(queue, '  second');

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();

    final room = link.room!;
    expect(room.sent.map((s) => s.msg.text), ['first  ', '  second']);
    expect(room.sent.map((s) => s.room), everyElement('relay'));
    for (final s in room.sent) {
      expect(
        s.msg.streamingBehavior,
        UserMessageStreamingBehavior.followUp,
        reason: 'never steer into a running turn',
      );
    }
    final ids = room.sent.map((s) => s.msg.id).toList();
    expect(ids.toSet(), hasLength(2), reason: 'a fresh wire id per row');
    expect(byId(first)?.state, DelegationState.sent);
    expect(byId(second)?.state, DelegationState.sent);
    expect(byId(first)?.wireId, ids[0]);
    expect(byId(second)?.wireId, ids[1]);

    // Echoes may come in any order and long after: a busy session echoes a
    // follow-up only when its running turn ends.
    room.echo(ids[1]);
    await _until(() => byId(second)?.state == DelegationState.delivered);
    expect(byId(first)?.state, DelegationState.sent);

    room.echo(ids[0]);
    await _until(() => byId(first)?.state == DelegationState.delivered);
  });

  test('a live room on another device waits, and is sent once it is connected',
      () async {
    link.setLive('laptop', 'relay');
    final row = await _row(queue, 'for the laptop', epk: 'laptop');

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    expect(link.room!.sent, isEmpty, reason: 'the socket is bound to pc');
    expect(byId(row)?.state, DelegationState.queued);

    // The ledger says why, so nobody has to guess.
    final ledger = buildLedger(
      queue.entries,
      const [RouteTarget(epk: 'laptop', roomId: 'relay', label: 'relay', live: true)],
      now: _t0,
      connectedPeerEpk: 'pc',
    );
    expect(ledger.single.phase, LedgerPhase.waitingForDevice);

    // The user opens a session on the laptop: that device is now the
    // connected one.
    link.peer = 'laptop';
    link.changed();
    await delivery.runNow();
    expect(link.room!.sent.map((s) => s.msg.text), ['for the laptop']);
    expect(byId(row)?.state, DelegationState.sent);
  });

  test('a dark room is not sent to, even on the connected device', () async {
    final row = await _row(queue, 'nobody home');
    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    expect(link.room!.sent, isEmpty);
    expect(byId(row)?.state, DelegationState.queued);

    link.setLive('pc', 'relay');
    await delivery.runNow();
    expect(link.room!.sent, hasLength(1));
    expect(byId(row)?.state, DelegationState.sent);
  });

  test('a send that does not leave the phone keeps the row and forgets its wait',
      () async {
    link.setLive('pc', 'relay');
    final row = await _row(queue, 'try me twice');
    final room = link.room!..failSends = true;

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    expect(byId(row)?.state, DelegationState.queued, reason: 'safe to repeat');
    expect(room.sent, isEmpty, reason: 'nothing left the phone');
    // Every wait that was opened for a failed send was closed again. The
    // startup pass and runNow() each try once, so there can be two.
    expect(room.cancelled, isNotEmpty);
    expect(room.waiting, isEmpty, reason: 'no wait is left behind');

    room.failSends = false;
    link.changed();
    await delivery.runNow();
    expect(room.sent, hasLength(1));
    expect(byId(row)?.state, DelegationState.sent);
  });

  test('a refusal marks the row failed; only an explicit retry sends it again',
      () async {
    link.setLive('pc', 'relay');
    final row = await _row(queue, 'please do this');
    final other = await _row(queue, 'and this');
    final room = link.room!;

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    final firstWireId = room.sent[0].msg.id;

    room.refuse(firstWireId);
    await _until(() => byId(row)?.state == DelegationState.failed);
    expect(byId(other)?.state, DelegationState.sent);

    // Never retried on its own.
    link.changed();
    await delivery.runNow();
    expect(room.sent, hasLength(2));

    expect(await queue.retry(other.id), isFalse, reason: 'it was not refused');
    expect(await queue.retry(row.id), isTrue);
    await delivery.runNow();
    expect(room.sent, hasLength(3));
    expect(room.sent[2].msg.text, 'please do this');
    expect(room.sent[2].msg.id, isNot(firstWireId));
    expect(byId(row)?.state, DelegationState.sent);

    room.echo(room.sent[2].msg.id);
    await _until(() => byId(row)?.state == DelegationState.delivered);
  });

  test('an echo the app missed is caught when it arrives in the open room',
      () async {
    link.setLive('pc', 'app');
    final row = await _row(queue, 'sent before the app died', room: 'app');

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    final wireId = byId(row)?.wireId;
    expect(wireId, isNotNull);
    expect(byId(row)?.state, DelegationState.sent);

    // The app restarts while the Pi is still busy; the echo is still to come.
    delivery.dispose();
    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    expect(link.room!.sent, hasLength(1), reason: 'never sent twice');

    // The user opens the room before the echo arrives. When it then lands
    // in the open room, the app's own sync stores it under the wire id.
    // (A later history re-sync would NOT: the Pi keys history by time.)
    final box = await LocalBoxes().msgsBox('pc', 'app');
    await box.put(0, {
      'id': wireId,
      'seq': 0,
      'role': 'user',
      'text': 'sent before the app died',
      'ts': 1,
      'pending': false,
    });
    await _until(() => byId(row)?.state == DelegationState.delivered);
  });

  test('after a reconnect a sent row waits for its echo again, same wire id',
      () async {
    link.setLive('pc', 'relay');
    final row = await _row(queue, 'still out there');
    final firstConnection = link.room!;

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    final wireId = byId(row)?.wireId;
    expect(firstConnection.waiting.keys, [wireId]);

    // A new connection: the old waits ended when the old socket closed.
    final secondConnection = _Room();
    firstConnection.close();
    link.room = secondConnection;
    link.changed();
    await delivery.runNow();

    expect(secondConnection.waiting.keys, contains(wireId));
    expect(secondConnection.sent, isEmpty, reason: 'at most once');

    secondConnection.echo(wireId ?? '');
    await _until(() => byId(row)?.state == DelegationState.delivered);
  });

  test('a wait left hanging on a dead socket does not block the new one',
      () async {
    link.setLive('pc', 'relay');
    final row = await _row(queue, 'out there');
    final dead = link.room!;

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    final wireId = byId(row)?.wireId;
    expect(dead.waiting.keys, [wireId]);

    // The socket is gone WITHOUT a clean close: its wait simply hangs.
    final current = _Room();
    link.room = current;
    link.changed();
    await delivery.runNow();

    expect(current.waiting.keys, contains(wireId));
    expect(current.sent, isEmpty, reason: 'at most once');
    current.echo(wireId ?? '');
    await _until(() => byId(row)?.state == DelegationState.delivered);
  });

  test('a timed-out wait is opened again, so a late echo still lands',
      () async {
    link.setLive('pc', 'relay');
    final row = await _row(queue, 'long turn ahead');
    final room = link.room!;

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    final wireId = byId(row)?.wireId ?? '';

    // The first wait runs out. Nothing else happens: no queue change, no
    // connection event. The echo may still be hours away.
    room.timeOut(wireId);
    await _until(() => room.waiting.containsKey(wireId));
    expect(room.sent, hasLength(1), reason: 'and the row was not sent again');

    room.echo(wireId);
    await _until(() => byId(row)?.state == DelegationState.delivered);
  });

  test('a reply streamed for the message proves it was accepted', () async {
    link.setLive('pc', 'relay');
    final row = await _row(queue, 'echo went missing');

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    final wireId = byId(row)?.wireId ?? '';

    link.room!.replyTo(wireId);
    await _until(() => byId(row)?.state == DelegationState.delivered);
  });

  test('once a row is confirmed another way, its wait is not reopened',
      () async {
    link.setLive('pc', 'app');
    final row = await _row(queue, 'seen while the room was open', room: 'app');
    final room = link.room!;

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    final wireId = byId(row)?.wireId ?? '';

    // The echo arrived while the room was open: the app's own sync stored
    // it under the wire id.
    final box = await LocalBoxes().msgsBox('pc', 'app');
    await box.put(0, {
      'id': wireId,
      'seq': 0,
      'role': 'user',
      'text': 'x',
      'ts': 1,
      'pending': false,
    });
    await _until(() => byId(row)?.state == DelegationState.delivered);

    room.timeOut(wireId);
    await Future<void>.delayed(const Duration(milliseconds: 100));
    expect(room.waiting, isEmpty, reason: 'nothing left to wait for');
  });

  group('plan/178: history answers for a lost echo', () {
    const sentJson =
        '[{"ts":1,"type":"user_input","id":"sync_1",'
        '"origin_id":"WIRE","text":"lost in the post"}]';

    /// A row sent with the grace period over, so the next pass asks.
    Future<({DelegationEntry row, String wireId})> sentAndUnanswered(
      String text,
    ) async {
      link.setLive('pc', 'relay');
      final row = await _row(queue, text);
      delivery = DelegationDelivery(
        queue: queue,
        link: link,
        boxes: LocalBoxes(),
        historyAfter: Duration.zero,
      );
      await delivery.runNow();
      final wireId = byId(row)?.wireId ?? '';
      expect(byId(row)?.state, DelegationState.sent);
      return (row: row, wireId: wireId);
    }

    test('a history row that names the message confirms it', () async {
      link.setLive('pc', 'relay');
      final row = await _row(queue, 'ask the room');
      delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
      await delivery.runNow();
      final wireId = byId(row)?.wireId ?? '';

      // The room was opened and synced. The row lands under the Pi's id,
      // and names the message in origin_id.
      final box = await LocalBoxes().msgsBox('pc', 'relay');
      await box.put(0, {
        'id': 'sync_1',
        'origin_id': wireId,
        'seq': 0,
        'role': 'user',
        'text': 'ask the room',
        'ts': 1,
        'pending': false,
      });
      await _until(() => byId(row)?.state == DelegationState.delivered);
    });

    test('a row whose echo was lost has its room asked, and is confirmed',
        () async {
      final room = link.room!;
      final r = await sentAndUnanswered('lost in the post');

      // The echo never came. The next pass asks the room itself.
      await delivery.runNow();
      await _until(() => room.asking);
      final ask = room.asked.single;
      expect(ask.room, 'relay');
      expect(ask.msg.limit, isNotNull, reason: 'a page, not the whole room');

      room.historyFor(
        ask.msg.id,
        sentJson.replaceAll('WIRE', r.wireId),
      );
      await _until(() => byId(r.row)?.state == DelegationState.delivered);
      expect(room.sent, hasLength(1), reason: 'and was not sent again');
    });

    test('a page that does not name it leaves the row sent', () async {
      final room = link.room!;
      final r = await sentAndUnanswered('lost in the post');
      await delivery.runNow();
      await _until(() => room.asking);

      // The room moved on: the newest page no longer holds the message.
      room.historyFor(room.asked.single.msg.id, '[]');
      await _until(() => !room.asking);
      expect(byId(r.row)?.state, DelegationState.sent);
      expect(room.sent, hasLength(1), reason: 'never resent on a maybe');
    });

    test('the open room is not asked: the app syncs it itself', () async {
      final room = link.room!;
      link.active = 'relay';
      await sentAndUnanswered('lost in the post');

      await delivery.runNow();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(room.asked, isEmpty);
      expect(room.asking, isFalse);
    });

    test('a failed ask leaves no wait behind and does not use the cooldown',
        () async {
      final room = link.room!;
      room.failAsks = true;
      final r = await sentAndUnanswered('lost in the post');
      await delivery.runNow();

      // Every ask so far failed to leave the phone, and each one released
      // its wait: that is what a cancelled one shows.
      await _until(() => room.cancelled.isNotEmpty);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(room.asked, isEmpty, reason: 'nothing left the phone');
      expect(room.asking, isFalse, reason: 'no wait is left hanging');

      // The socket is back. The next pass asks again, at once: a failed
      // ask did not use up the cooldown.
      room.failAsks = false;
      await delivery.runNow();
      await _until(() => room.asking);
      expect(room.asked, hasLength(1));
      room.historyFor(
        room.asked.last.msg.id,
        sentJson.replaceAll('WIRE', r.wireId),
      );
      await _until(() => byId(r.row)?.state == DelegationState.delivered);
    });

    test('the grace period ends on its own: a pass opens with no other change',
        () async {
      final room = link.room!;
      link.setLive('pc', 'relay');
      final row = await _row(queue, 'ask in good time');
      delivery = DelegationDelivery(
        queue: queue,
        link: link,
        boxes: LocalBoxes(),
        historyAfter: const Duration(milliseconds: 200),
      );
      await delivery.runNow();
      expect(byId(row)?.state, DelegationState.sent);
      expect(room.asked, isEmpty, reason: 'the echo has its chance first');

      // Nothing else changes: no queue write, no connection event. An app
      // that just restarted with a stale row can sit like this for hours.
      await _until(() => room.asking);
      room.historyFor(
        room.asked.single.msg.id,
        sentJson.replaceAll('WIRE', byId(row)?.wireId ?? ''),
      );
      await _until(() => byId(row)?.state == DelegationState.delivered);
    });

    test('a row is not asked again before the cooldown', () async {
      final room = link.room!;
      final r = await sentAndUnanswered('lost in the post');
      await delivery.runNow();
      await _until(() => room.asking);
      room.historyFor(room.asked.single.msg.id, '[]');
      await _until(() => !room.asking);

      await delivery.runNow();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(room.asked, hasLength(1), reason: 'once per cooldown');
      expect(byId(r.row)?.state, DelegationState.sent);
    });
  });

  test('a row dropped while it waited is not sent', () async {
    final row = await _row(queue, 'changed my mind');
    await queue.remove(row.id);
    link.setLive('pc', 'relay');

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    expect(link.room!.sent, isEmpty);
  });

  test('dispose stops the waiting without a sound', () async {
    link.setLive('pc', 'relay');
    final row = await _row(queue, 'unconfirmed');
    final room = link.room!;

    delivery = DelegationDelivery(queue: queue, link: link, boxes: LocalBoxes());
    await delivery.runNow();
    final wireId = room.sent.single.msg.id;

    delivery.dispose();
    room.echo(wireId);
    await Future<void>.delayed(const Duration(milliseconds: 100));
    expect(byId(row)?.state, DelegationState.sent);
  });
}
