// Plan 177 — a room other than the active one, over a real socket.
//
// WsTransport drops every inbound frame whose room is not the active one,
// before it verifies anything. Delivery needs one exception: a caller that
// waits for one particular frame in another room. These tests run the real
// transport against a fake relay to pin four things down:
//   * sendToRoom addresses that room; the active room is not moved
//   * the awaited frame is handed to the waiter, and to nobody else
//   * nothing else changes for the active room
//   * awaited frames go through the same signature check as the rest
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:app/data/transport/ws_transport.dart';
import 'package:cryptography/cryptography.dart';
import 'package:flutter_test/flutter_test.dart';

/// Speaks the three frames of the handshake, then relays envelopes.
class _FakeRelay {
  late final HttpServer _server;
  WebSocket? _socket;

  /// The key the envelopes claim as their sender (the "Pi").
  late String piKey;

  /// Every envelope the app sent, in arrival order.
  final fromApp = <Map<String, dynamic>>[];

  Future<void> start() async {
    _server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    _server.listen((request) async {
      final socket = await WebSocketTransformer.upgrade(request);
      _socket = socket;
      socket.listen((raw) {
        final frame = jsonDecode(raw as String) as Map<String, dynamic>;
        switch (frame['type']) {
          case 'hello':
            socket.add(
              jsonEncode({
                'type': 'challenge',
                'nonce': base64Encode(List.filled(32, 1)),
              }),
            );
          case 'auth':
            break;
          default:
            fromApp.add(frame);
        }
      });
    });
  }

  String get url => 'http://127.0.0.1:${_server.port}';

  /// A frame from the "Pi", wrapped the way the relay forwards it.
  void toApp(String room, String payload, {String? sig}) {
    _socket?.add(
      jsonEncode({
        'peer': piKey,
        'room': room,
        'ct': base64Encode(utf8.encode(payload)),
        'sig': ?sig,
      }),
    );
  }

  Future<void> stop() async {
    await _socket?.close();
    await _server.close(force: true);
  }
}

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

String _text(Uint8List? bytes) => utf8.decode(bytes ?? Uint8List(0));

/// Resolves true the moment [future] yields a frame, false if it stays
/// quiet for a while.
Future<bool> _staysQuiet(Future<Uint8List?> future) => Future.any([
  future.then((frame) => frame != null),
  Future<bool>.delayed(const Duration(milliseconds: 250), () => false),
]);

void main() {
  late _FakeRelay relay;
  late WsTransport transport;

  /// Everything the transport handed to the active session.
  late List<Uint8List> activeRoom;
  late Future<void> drain;

  late SimpleKeyPair piKeyPair;
  late String piKey;

  setUpAll(() async {
    piKeyPair = await Ed25519().newKeyPair();
    piKey = base64Encode((await piKeyPair.extractPublicKey()).bytes);
  });

  setUp(() async {
    relay = _FakeRelay()..piKey = piKey;
    await relay.start();
    final deviceKey = await Ed25519().newKeyPair();
    transport = await WsTransport.connect(
      relayUrl: relay.url,
      peerPubkey: piKey,
      ed25519Key: deviceKey,
    );
    transport.setActiveRoom('work');
    activeRoom = [];
    // Reads like PlainPeerChannel does, so no frame is left waiting in a
    // stale waiter and every delivered frame is observed.
    drain = () async {
      try {
        while (true) {
          activeRoom.add(await transport.receive());
        }
      } on WsTransportError {
        // Closed at teardown: the loop ends here.
      }
    }();
  });

  tearDown(() async {
    await transport.close();
    await drain;
    await relay.stop();
  });

  test('sendToRoom addresses the other room and leaves the active one alone',
      () async {
    await transport.sendToRoom('relay', Uint8List.fromList(utf8.encode('one')));
    await transport.send(Uint8List.fromList(utf8.encode('two')));
    await _until(() => relay.fromApp.length >= 2);

    final first = relay.fromApp[0];
    expect(first['room'], 'relay');
    expect(first['peer'], piKey);
    expect(utf8.decode(base64Decode(first['ct'] as String)), 'one');
    expect(first['sig'], isA<String>(), reason: 'signed like any frame');

    expect(
      relay.fromApp[1]['room'],
      'work',
      reason: 'a normal send still goes to the active room',
    );
  });

  test('a frame for another room is dropped unless it is the one awaited',
      () async {
    const echo =
        '{"type":"user_message","id":"dlv_wait-for-me","text":"hi"}';

    // Nothing waited for: dropped at the door, exactly as before.
    relay.toApp('relay', echo);
    relay.toApp('relay', '{"type":"agent_chunk","in_reply_to":"x","text":"…"}');
    await Future<void>.delayed(const Duration(milliseconds: 300));
    expect(activeRoom, isEmpty);

    final waiting = transport.awaitRoomFrame(
      'relay',
      'dlv_wait-for-me',
      const Duration(seconds: 5),
    );
    // Same room, not the awaited frame: still dropped.
    relay.toApp('relay', '{"type":"agent_chunk","in_reply_to":"y","text":"…"}');
    expect(await _staysQuiet(waiting), isFalse);

    relay.toApp('relay', echo);
    final frame = await waiting;
    expect(frame, isNotNull);
    expect(_text(frame), contains('dlv_wait-for-me'));

    await Future<void>.delayed(const Duration(milliseconds: 300));
    expect(
      activeRoom,
      isEmpty,
      reason: 'handed to the waiter, never to the active session',
    );
  });

  test('one awaiter per room: a marker in the wrong room is dropped for both',
      () async {
    final inRelay = transport.awaitRoomFrame(
      'relay',
      'marker-a',
      const Duration(seconds: 3),
    );
    final inApp = transport.awaitRoomFrame(
      'app',
      'marker-b',
      const Duration(seconds: 3),
    );

    // B's marker, sent in A's room: wanted by neither.
    relay.toApp('relay', '{"type":"user_message","id":"marker-b"}');
    expect(await _staysQuiet(inRelay), isFalse);
    expect(await _staysQuiet(inApp), isFalse);

    relay.toApp('app', '{"type":"user_message","id":"marker-b"}');
    relay.toApp('relay', '{"type":"user_message","id":"marker-a"}');
    expect(_text(await inApp), contains('marker-b'));
    expect(_text(await inRelay), contains('marker-a'));
  });

  test('the active room keeps flowing while another room is awaited', () async {
    final waiting = transport.awaitRoomFrame(
      'relay',
      'never-comes',
      const Duration(seconds: 2),
    );
    relay.toApp('work', '{"type":"agent_chunk","in_reply_to":"w","text":"on"}');
    await _until(() => activeRoom.isNotEmpty);
    expect(_text(activeRoom.single), contains('"on"'));
    expect(await waiting, isNull);
  });

  test('a timeout resolves null and forgets the awaiter', () async {
    final waiting = transport.awaitRoomFrame(
      'relay',
      'gone',
      const Duration(milliseconds: 150),
    );
    expect(await waiting, isNull);

    // Too late: nobody waits, so the frame is dropped again.
    relay.toApp('relay', '{"type":"user_message","id":"gone"}');
    await Future<void>.delayed(const Duration(milliseconds: 300));
    expect(activeRoom, isEmpty);
  });

  test('closing the transport answers waiters with null instead of hanging',
      () async {
    final waiting = transport.awaitRoomFrame(
      'relay',
      'any',
      const Duration(minutes: 5),
    );
    await transport.close();
    expect(await waiting.timeout(const Duration(seconds: 2)), isNull);
  });

  test('an awaited frame passes the same signature check as any other',
      () async {
    // A signature that does not verify: dropped, waiter times out.
    final waitingForged = transport.awaitRoomFrame(
      'relay',
      'forged',
      const Duration(milliseconds: 600),
    );
    relay.toApp('relay', '{"type":"user_message","id":"forged"}',
        sig: base64Encode(List.filled(64, 1)));
    expect(await waitingForged, isNull, reason: 'a bad signature is never delivered');
    expect(activeRoom, isEmpty);

    // A real signature (v1, the Pi's key): delivered, and it ratchets.
    final good = base64Encode(
      utf8.encode('{"type":"user_message","id":"signed-ok"}'),
    );
    final signature = await Ed25519().sign(
      utf8.encode('$kInnerSigDomain$good'),
      keyPair: piKeyPair,
    );
    final waitingGood = transport.awaitRoomFrame(
      'relay',
      'signed-ok',
      const Duration(seconds: 3),
    );
    relay.toApp('relay', '{"type":"user_message","id":"signed-ok"}',
        sig: base64Encode(signature.bytes));
    expect(_text(await waitingGood), contains('signed-ok'));

    // Now the ratchet is on: an unsigned awaited frame is dropped too.
    final waitingUnsigned = transport.awaitRoomFrame(
      'relay',
      'unsigned',
      const Duration(milliseconds: 500),
    );
    relay.toApp('relay', '{"type":"user_message","id":"unsigned"}');
    expect(await waitingUnsigned, isNull);
    expect(activeRoom, isEmpty);
  });
}
