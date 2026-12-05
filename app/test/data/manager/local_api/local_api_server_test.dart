// Plan 177 — the localhost API over a real socket: the token gate, the
// whitelist, the confirmation card and the audit trail. These are the
// plan's acceptance for slice 2.4.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/manager/delegation_entry.dart';
import 'package:app/data/manager/delegation_queue.dart';
import 'package:app/data/manager/local_api/api_audit.dart';
import 'package:app/data/manager/local_api/api_token.dart';
import 'package:app/data/manager/local_api/local_api_server.dart';
import 'package:app/data/manager/manager_inventory.dart';
import 'package:app/data/manager/manager_service.dart';
import 'package:app/data/manager/s1_router.dart';
import 'package:app/data/manager/task_ledger.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive_flutter/hive_flutter.dart';

final _now = DateTime(2026, 12, 4, 20);

const _relayLive = RouteTarget(
  epk: 'pc',
  roomId: 'relay',
  label: 'relay',
  live: true,
);
const _appDark = RouteTarget(epk: 'pc', roomId: 'app', label: 'app');

class _Inventory implements InventorySource {
  List<RouteTarget> targets = const [_relayLive, _appDark];
  final _changes = StreamController<void>.broadcast();

  @override
  String? get connectedPeerEpk => null;

  @override
  Future<List<RouteTarget>> current() async => targets;

  @override
  Stream<void> get changes => _changes.stream;
}

typedef _Reply = ({int status, Object? json, String? allow});

/// One request over a fresh connection. [raw] is sent as-is, so malformed
/// and oversized bodies can be exercised; without it nothing is sent.
Future<_Reply> _call(
  Uri base,
  String method,
  String path, {
  String? token,
  String scheme = 'bearer',
  String? raw,
  Map<String, Object?>? json,
}) async {
  final client = HttpClient();
  try {
    final request = await client.openUrl(method, base.resolve(path));
    if (token != null) {
      request.headers.set(
        HttpHeaders.authorizationHeader,
        '$scheme $token',
      );
    }
    if (raw != null) {
      request.headers.contentType = ContentType.text;
      request.write(raw);
    } else if (json != null) {
      request.headers.contentType = ContentType.json;
      request.write(jsonEncode(json));
    }
    final response = await request.close();
    final text = await utf8.decoder.bind(response).join();
    return (
      status: response.statusCode,
      json: text.isEmpty ? null : jsonDecode(text),
      allow: response.headers.value(HttpHeaders.allowHeader),
    );
  } finally {
    client.close(force: true);
  }
}

Map<String, dynamic> _body(_Reply reply) =>
    Map<String, dynamic>.from(reply.json as Map);

Future<List<String>> _auditTrail() async {
  final entries = await ApiAuditLog(LocalBoxes()).recent();
  return [
    for (final e in entries)
      '${e.method} ${e.path} ${e.decision}'
          '${e.reason == null ? '' : ' ${e.reason}'} ${e.status}',
  ];
}

void main() {
  late Directory tempDir;
  late _Inventory inventory;
  late ManagerService manager;
  late ApiAuditLog audit;
  late ApiTokenStore store;
  late LocalApiServer server;
  late Uri base;
  late String token;
  final secret = <String, String>{};

  setUpAll(() async {
    tempDir = await Directory.systemTemp.createTemp('rp_manager_api_test');
    await LocalBoxes.initForTest(tempDir.path);
  });

  tearDownAll(() async {
    await Hive.close();
    if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
  });

  setUp(() async {
    await LocalBoxes().delegationQueueBox().clear();
    await LocalBoxes().managerAuditBox().clear();
    inventory = _Inventory();
    manager = ManagerService(
      queue: DelegationQueue(LocalBoxes()),
      inventory: inventory,
      now: () => _now,
    );
    audit = ApiAuditLog(LocalBoxes());
    store = ApiTokenStore(
      read: (key) async => secret[key],
      write: (key, value) async => secret[key] = value,
    );
    server = LocalApiServer(
      manager: manager,
      audit: audit,
      tokens: store,
      confirmationTimeout: const Duration(milliseconds: 150),
    );
    token = await store.token();
    final port = await server.start(port: 0);
    base = Uri.parse('http://127.0.0.1:$port');
  });

  tearDown(() async {
    await server.stop();
    manager.dispose();
  });

  group('the gate', () {
    test('binds loopback only', () {
      expect(server.address, '127.0.0.1');
      expect(server.port, base.port);
    });

    test('no token is 401, and the refusal is on the trail', () async {
      final reply = await _call(base, 'GET', '/status');
      expect(reply.status, 401);
      expect(_body(reply)['error'], 'unauthorized');
      expect(await _auditTrail(), ['GET /status refused unauthorized 401']);
    });

    test('a wrong token is 401', () async {
      final reply = await _call(base, 'GET', '/status', token: 'nope');
      expect(reply.status, 401);
    });

    test('the Bearer scheme is accepted in lower case', () async {
      final reply = await _call(base, 'GET', '/status', token: token);
      expect(reply.status, 200);
    });

    test('the right token under another scheme is still 401', () async {
      final reply = await _call(
        base,
        'GET',
        '/status',
        token: token,
        scheme: 'Basic',
      );
      expect(reply.status, 401);
    });

    test('an unknown route is 404: there is no catch-all', () async {
      final reply = await _call(base, 'GET', '/session/start', token: token);
      expect(reply.status, 404);
      expect(_body(reply)['error'], 'unknown_route');
      final trail = await _auditTrail();
      expect(trail.last, 'GET /session/start refused unknown_route 404');
    });

    test('a known path with another verb is 405 and names the allowed ones',
        () async {
      final reply = await _call(base, 'PATCH', '/queue', token: token, raw: '{}');
      expect(reply.status, 405);
      expect(_body(reply)['error'], 'method_not_allowed');
      expect(reply.allow, 'GET, POST');
    });
  });

  group('reads', () {
    test('status lists the targets and counts the ledger by phase', () async {
      await manager.enqueue(
        text: 'a',
        targetEpk: 'pc',
        targetRoomId: 'relay',
      );
      await manager.enqueue(
        text: 'b',
        targetEpk: 'pc',
        targetRoomId: 'app',
      );
      await manager.saveForLater('c');

      final reply = await _call(base, 'GET', '/status', token: token);
      expect(reply.status, 200);
      final body = _body(reply);
      expect(body['ok'], isTrue);
      // The one device the socket can send to; null when offline.
      expect(body['connected_peer'], isNull);
      final counts = Map<String, dynamic>.from(body['counts'] as Map);
      expect(counts['ready_to_send'], 1);
      expect(counts['waiting_offline'], 1);
      expect(counts['waiting_untargeted'], 1);
      expect(counts['stale'], 0);
      final targets = (body['targets'] as List).cast<Map<String, dynamic>>();
      expect(targets.map((t) => t['room_id']), ['relay', 'app']);
      expect(targets.first['live'], isTrue);
    });

    test('ledger and queue return the rows with their phase', () async {
      await manager.enqueue(text: 'a', targetEpk: 'pc', targetRoomId: 'app');
      final ledger = _body(await _call(base, 'GET', '/ledger', token: token));
      final row = (ledger['rows'] as List).single as Map<String, dynamic>;
      expect(row['text'], 'a');
      expect(row['phase'], 'waiting_offline');
      expect(row['stale'], isFalse);

      final queue = _body(await _call(base, 'GET', '/queue', token: token));
      expect((queue['entries'] as List).single['id'], 'q1');
    });
  });

  group('queue a delegation', () {
    test('stores the text word for word and answers 201', () async {
      const text = '  tell relay to ship it\n🚑 urgent  ';
      final reply = await _call(base, 'POST', '/queue', token: token, json: {
        'text': text,
        'target_epk': 'pc',
        'target_room_id': 'relay',
        'context': {'repo_path': '/srv/relay', 'branch': 'main'},
      });
      expect(reply.status, 201);
      final entry =
          Map<String, dynamic>.from(_body(reply)['entry'] as Map);
      expect(entry['id'], 'q1');
      expect(entry['text'], text);
      expect(entry['target_room_id'], 'relay');
      expect(entry['decided_by_brain'], isTrue);
      expect(entry['context'], {'repo_path': '/srv/relay', 'branch': 'main'});
      expect(manager.queue.byId('q1')?.text, text);
      expect((await _auditTrail()).last, 'POST /queue ran 201');
    });

    test('without a target the row waits for a pick', () async {
      final reply = await _call(base, 'POST', '/queue', token: token, json: {
        'text': 'have a look at this',
      });
      expect(reply.status, 201);
      final entry = _body(reply)['entry'] as Map<String, dynamic>;
      expect(entry['target_room_id'], isNull);
      expect(entry['decided_by_brain'], isFalse);
      expect(
        (await manager.ledger()).single.phase,
        LedgerPhase.waitingUntargeted,
      );
    });

    test('a malformed request changes nothing', () async {
      Future<void> refuses(Map<String, Object?>? json, String error) async {
        final reply = await _call(base, 'POST', '/queue', token: token, json: json);
        expect(reply.status, 400, reason: error);
        expect(_body(reply)['error'], error);
      }

      await refuses({'text': '   '}, 'text_required');
      await refuses({'text': 42}, 'text_required');
      await refuses({}, 'text_required');
      await refuses({'text': 'x', 'target_epk': 'pc'}, 'target_incomplete');
      await refuses({'text': 'x', 'target_room_id': 'relay'}, 'target_incomplete');
      await refuses({'text': 'x', 'context': 'nope'}, 'invalid_context');
      // A typo in a field name is an error, not silently ignored: the
      // caller is a model.
      await refuses({'text': 'x', 'target_room': 'relay'}, 'unexpected_field');
      expect(manager.queue.entries, isEmpty);
    });

    test('a body that is not a JSON object is refused', () async {
      final broken = await _call(base, 'POST', '/queue', token: token, raw: '{"text": ');
      expect(broken.status, 400);
      expect(_body(broken)['error'], 'invalid_json');

      final array = await _call(base, 'POST', '/queue', token: token, raw: '[1, 2]');
      expect(array.status, 400);
      expect(_body(array)['error'], 'invalid_json');
    });

    test('a body over the cap is cut off and refused', () async {
      final huge = 'x' * (LocalApiServer.maxBodyBytes + 1);
      final reply = await _call(base, 'POST', '/queue', token: token, raw: huge);
      expect(reply.status, 413);
      expect(_body(reply)['error'], 'body_too_large');
    });
  });

  group('drop a delegation: ask first', () {
    Future<DelegationEntry> seeded() => manager.enqueue(
      text: 'tell relay to ship it',
      targetEpk: 'pc',
      targetRoomId: 'relay',
    );

    test('raises a card and does nothing until the user approves', () async {
      await seeded();
      final pending = _call(base, 'DELETE', '/queue/q1', token: token);

      final card = await server.confirmations.first;
      expect(card.summary, 'Drop queued delegation q1');
      expect(card.method, 'DELETE');
      expect(card.path, '/queue/q1');
      expect(manager.queue.byId('q1'), isNotNull,
          reason: 'nothing happens before the user answers');

      expect(server.approve(card.id), isTrue);
      final reply = await pending;
      expect(reply.status, 200);
      expect(manager.queue.byId('q1'), isNull);
      expect((await _auditTrail()).last, 'DELETE /queue/q1 confirmed 200');
    });

    test('a refusal leaves the row and is on the trail', () async {
      await seeded();
      final pending = _call(base, 'DELETE', '/queue/q1', token: token);
      final card = await server.confirmations.first;

      expect(server.deny(card.id), isTrue);
      final reply = await pending;
      expect(reply.status, 403);
      expect(_body(reply)['error'], 'denied');
      expect(manager.queue.byId('q1'), isNotNull);
      expect((await _auditTrail()).last, 'DELETE /queue/q1 denied 403');
    });

    test('nobody answering is a timeout, not a silent yes', () async {
      await seeded();
      final cards = <ApiConfirmation>[];
      final sub = server.confirmations.listen(cards.add);
      addTearDown(sub.cancel);

      final reply = await _call(base, 'DELETE', '/queue/q1', token: token);
      expect(reply.status, 403);
      expect(_body(reply)['error'], 'confirmation_timeout');
      expect(manager.queue.byId('q1'), isNotNull);
      expect((await _auditTrail()).last, 'DELETE /queue/q1 timeout 403');

      // The card is gone once the request ended: a late tap does nothing.
      expect(server.approve(cards.single.id), isFalse);
    });

    test('an unknown id is 404 and raises no card', () async {
      var raised = 0;
      final sub = server.confirmations.listen((_) => raised++);
      addTearDown(sub.cancel);

      final reply = await _call(base, 'DELETE', '/queue/q99', token: token);
      expect(reply.status, 404);
      expect(_body(reply)['error'], 'unknown_entry');
      expect(
        (await _auditTrail()).last,
        'DELETE /queue/q99 refused unknown_entry 404',
      );
      await pumpEventQueue();
      expect(raised, 0);
    });

    test('an id that is not an id is 400 and raises no card', () async {
      var raised = 0;
      final sub = server.confirmations.listen((_) => raised++);
      addTearDown(sub.cancel);

      final reply = await _call(base, 'DELETE', '/queue/q1x', token: token);
      expect(reply.status, 400);
      expect(_body(reply)['error'], 'bad_id');
      await pumpEventQueue();
      expect(raised, 0);
    });
  });

  group('the whitelist is code', () {
    test('a confirmation route that never asks gets no result through', () async {
      final rogue = LocalApiServer(
        manager: manager,
        audit: audit,
        tokens: store,
        additionalRoutes: [
          ApiRoute(
            method: 'POST',
            path: '/unsafe',
            risk: ApiRisk.requiresConfirmation,
            confirmSummary: 'Do something irreversible',
            // Forgets to call confirm(): a bug the server must catch.
            handler: (context) async => ApiResponse.ok({'done': true}),
          ),
        ],
      );
      final port = await rogue.start(port: 0);
      addTearDown(rogue.stop);

      final reply = await _call(
        Uri.parse('http://127.0.0.1:$port'),
        'POST',
        '/unsafe',
        token: token,
        raw: '{}',
      );
      expect(reply.status, 500);
      expect(_body(reply)['error'], 'confirmation_skipped');
    });

    test('a success after the user said no is refused too', () async {
      final reckless = LocalApiServer(
        manager: manager,
        audit: audit,
        tokens: store,
        additionalRoutes: [
          ApiRoute(
            method: 'POST',
            path: '/reckless',
            risk: ApiRisk.requiresConfirmation,
            confirmSummary: 'Do it anyway',
            // Asks, is told no, and reports success regardless.
            handler: (context) async {
              await context.confirm();
              return ApiResponse.ok({'done': true});
            },
          ),
        ],
      );
      final port = await reckless.start(port: 0);
      addTearDown(reckless.stop);
      final uri = Uri.parse('http://127.0.0.1:$port');

      final pending = _call(uri, 'POST', '/reckless', token: token, raw: '{}');
      final card = await reckless.confirmations.first;
      expect(card.summary, 'Do it anyway');
      expect(reckless.deny(card.id), isTrue);

      final reply = await pending;
      expect(reply.status, 500);
      expect(_body(reply)['error'], 'confirmation_ignored');
    });
  });

  group('a caller that will not stop', () {
    test('is cut off at the ceiling, and the server keeps serving', () async {
      final lowCeiling = LocalApiServer(
        manager: manager,
        audit: audit,
        tokens: store,
        discardLimitBytes: 32 * 1024,
      );
      final port = await lowCeiling.start(port: 0);
      addTearDown(lowCeiling.stop);
      final uri = Uri.parse('http://127.0.0.1:$port');

      // Twice the ceiling. The server stops reading and answers 413; a
      // caller still mid-write may see a closed connection instead.
      final payload = 'x' * (64 * 1024);
      Object outcome;
      try {
        outcome =
            (await _call(uri, 'POST', '/queue', token: token, raw: payload)).status;
      } on IOException catch (e) {
        outcome = e.runtimeType;
      }
      expect(outcome, anyOf(413, SocketException, HttpException));

      // Nothing is stored, and the next request is answered normally.
      expect(manager.queue.entries, isEmpty);
      expect((await _call(uri, 'GET', '/status', token: token)).status, 200);
    });
  });

  group('the trail', () {
    test('is readable through the API and outlives the log object', () async {
      await _call(base, 'GET', '/nowhere', token: token);
      await _call(base, 'GET', '/status', token: token);

      final reply = await _call(base, 'GET', '/audit?limit=2', token: token);
      final entries = (_body(reply)['entries'] as List)
          .cast<Map<String, dynamic>>();
      expect(entries.map((e) => e['path']), ['/nowhere', '/status']);
      expect(entries.first['reason'], 'unknown_route');

      // A new log over the same box: the app restarted.
      final afterRestart = await ApiAuditLog(LocalBoxes()).recent();
      expect(afterRestart.map((e) => e.path), containsAll(['/nowhere', '/status']));
    });
  });

  test('a rotated token locks the old one out at once', () async {
    final next = await store.rotate();
    final oldReply = await _call(base, 'GET', '/status', token: token);
    expect(oldReply.status, 401);
    final newReply = await _call(base, 'GET', '/status', token: next);
    expect(newReply.status, 200);
  });

  test('after stop the port is closed', () async {
    expect(server.isRunning, isTrue);
    await server.stop();
    expect(server.isRunning, isFalse);
    await expectLater(
      _call(base, 'GET', '/status', token: token),
      throwsA(anyOf(isA<SocketException>(), isA<HttpException>())),
    );
  });
}
