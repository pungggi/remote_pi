// Plan/188 — LocalBoxes.lastMessageTs, last_opened durable box, and
// SessionReadRepository.markOpened skipping kDeviceRoom.

import 'dart:io';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/local/records/message_record.dart';
import 'package:app/data/repositories/session_read_repository.dart';
import 'package:app/protocol/protocol.dart' show kDeviceRoom;
import 'package:flutter_test/flutter_test.dart';
import 'package:hive/hive.dart';

MessageRecord _row(int seq, MsgRole role, String text, {required int ts}) =>
    MessageRecord(
      id: 'id-$seq',
      seq: seq,
      role: role,
      text: text,
      ts: DateTime.fromMillisecondsSinceEpoch(ts),
    );

Future<void> _put(
  LocalBoxes boxes,
  String epk,
  String roomId,
  MessageRecord row,
) async {
  final box = await boxes.msgsBox(epk, roomId);
  await box.put(row.seq, row.toJson());
}

void main() {
  late Directory dir;
  late LocalBoxes boxes;

  setUp(() async {
    dir = Directory.systemTemp.createTempSync('rp_last_use_');
    await LocalBoxes.initForTest(dir.path);
    boxes = LocalBoxes();
  });

  tearDown(() async {
    await Hive.close();
    try {
      dir.deleteSync(recursive: true);
    } catch (_) {}
  });

  group('lastMessageTs', () {
    test('returns newest ts across any role, not storage seq', () async {
      await _put(boxes, 'A', 'r1', _row(0, MsgRole.user, 'hi', ts: 100));
      await _put(boxes, 'A', 'r1', _row(1, MsgRole.assistant, 'yo', ts: 200));
      await _put(boxes, 'A', 'r1', _row(2, MsgRole.tool, 'ran ls', ts: 450));
      await _put(boxes, 'A', 'r1', _row(3, MsgRole.user, 'older page', ts: 150));

      expect(boxes.lastMessageTs('A', 'r1'), 450);
      expect(boxes.lastAssistantTs('A', 'r1'), 200);
    });

    test('returns null when box is closed or empty', () async {
      expect(boxes.lastMessageTs('A', 'unopened'), isNull);
      await boxes.msgsBox('A', 'empty');
      expect(boxes.lastMessageTs('A', 'empty'), isNull);
    });
  });

  group('lastOpened box', () {
    test('survives restart, never moves backwards, and deletes cleanly', () async {
      expect(boxes.lastOpenedAt('epk1', 'r1'), isNull);

      boxes.markOpened('epk1', 'r1', 1000);
      expect(boxes.lastOpenedAt('epk1', 'r1'), 1000);

      // Older stamp must not move backwards.
      boxes.markOpened('epk1', 'r1', 500);
      expect(boxes.lastOpenedAt('epk1', 'r1'), 1000);

      // Newer stamp advances.
      boxes.markOpened('epk1', 'r1', 2000);
      expect(boxes.lastOpenedAt('epk1', 'r1'), 2000);

      // Simulated restart keeps durable stamp.
      await LocalBoxes.initForTest(dir.path);
      expect(boxes.lastOpenedAt('epk1', 'r1'), 2000);

      // Cleanup removes orphan stamp.
      boxes.deleteLastOpened('epk1', 'r1');
      expect(boxes.lastOpenedAt('epk1', 'r1'), isNull);
    });

    test('SessionReadRepository.markOpened skips kDeviceRoom', () {
      final read = SessionReadRepository(boxes);
      read.markOpened('epk1', kDeviceRoom);
      expect(boxes.lastOpenedAt('epk1', kDeviceRoom), isNull);

      read.markOpened('epk1', 'room-1');
      expect(boxes.lastOpenedAt('epk1', 'room-1'), isNotNull);
    });
  });
}
