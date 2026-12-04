// Plan 177 — the audit trail of the localhost API: one durable line per
// request, newest last, capped, with keys that are never reused.
import 'dart:io';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/manager/local_api/api_audit.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive_flutter/hive_flutter.dart';

// The box stores an instant (ms since epoch) without the UTC flag, as it
// does for every timestamp in the app, so the fixture uses local time too.
final _at = DateTime.fromMillisecondsSinceEpoch(0);

ApiAuditEntry _entry(String path, {String decision = ApiDecision.ran}) =>
    ApiAuditEntry(
      at: _at,
      method: 'POST',
      path: path,
      decision: decision,
      status: decision == ApiDecision.ran ? 201 : 401,
      ms: 3,
      reason: decision == ApiDecision.ran ? null : 'unauthorized',
    );

void main() {
  late Directory tempDir;

  setUpAll(() async {
    tempDir = await Directory.systemTemp.createTemp('rp_audit_test');
    await LocalBoxes.initForTest(tempDir.path);
  });

  tearDownAll(() async {
    await Hive.close();
    if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
  });

  setUp(() async {
    await LocalBoxes().managerAuditBox().clear();
  });

  test('one line, in the plan 171 room-log style', () {
    expect(
      _entry('/queue').toLine(),
      '1970-01-01T00:00:00.000Z api method=POST path=/queue '
      'decision=ran status=201 ms=3',
    );
    expect(
      _entry('/status', decision: ApiDecision.refused).toLine(),
      '1970-01-01T00:00:00.000Z api method=POST path=/status '
      'decision=refused status=401 ms=3 reason="unauthorized"',
    );
  });

  test('a line survives the box round trip', () {
    final back = ApiAuditEntry.fromJson(_entry('/queue').toJson());
    expect(back, _entry('/queue'));
    expect(back.at, _at);
  });

  test('recent is oldest first and honors the limit', () async {
    final log = ApiAuditLog(LocalBoxes());
    for (var i = 0; i < 5; i++) {
      await log.append(_entry('/p$i'));
    }
    final all = await log.recent();
    expect(all.map((e) => e.path), ['/p0', '/p1', '/p2', '/p3', '/p4']);
    final lastTwo = await log.recent(limit: 2);
    expect(lastTwo.map((e) => e.path), ['/p3', '/p4']);
  });

  test('the trail is capped, and keys keep growing after a restart', () async {
    final log = ApiAuditLog(LocalBoxes(), maxEntries: 3);
    for (var i = 0; i < 6; i++) {
      await log.append(_entry('/p$i'));
    }
    expect((await log.recent()).map((e) => e.path), ['/p3', '/p4', '/p5']);

    // A new log over the same box = the app restarted. It must continue
    // the key sequence; reusing a key would overwrite the oldest line.
    final afterRestart = ApiAuditLog(LocalBoxes(), maxEntries: 3);
    await afterRestart.append(_entry('/p6'));
    expect(
      (await afterRestart.recent()).map((e) => e.path),
      ['/p4', '/p5', '/p6'],
    );
    expect(LocalBoxes().managerAuditBox().length, 3);
  });

  test('appends take turns: nothing is lost and the cap holds exactly', () async {
    final log = ApiAuditLog(LocalBoxes(), maxEntries: 10);
    await Future.wait([for (var i = 0; i < 30; i++) log.append(_entry('/p$i'))]);

    final kept = await log.recent();
    expect(kept, hasLength(10), reason: 'the cap holds exactly');
    // The newest ten survive, in arrival order, with no gap.
    expect(
      kept.map((e) => e.path),
      [for (var i = 20; i < 30; i++) '/p$i'],
    );
    expect(LocalBoxes().managerAuditBox().length, 10);
  });
}
