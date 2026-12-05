// Plan 177 — PlainPeerChannel's room capability is pure forwarding: the
// room goes to the wire, the message is encoded like any other, and a
// transport without the capability says so instead of quietly sending to
// the active room.
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/peer_channel.dart';
import 'package:app/pairing/pair_request_flow.dart';
import 'package:app/protocol/protocol.dart';
import 'package:flutter_test/flutter_test.dart';

/// A transport WITH the room capability, recording what it is asked to do.
class _RoomWireTransport implements PeerTransport, RoomWire {
  final sent = <({String? room, Uint8List bytes})>[];
  Uint8List? nextFrame;
  Completer<Uint8List>? _incoming;

  @override
  Future<void> send(Uint8List data, {String? room}) async {
    sent.add((room: room, bytes: data));
  }

  @override
  Future<void> sendToRoom(String roomId, Uint8List data) =>
      send(data, room: roomId);

  ({String room, String marker}) awaited = (room: '', marker: '');

  final cancelled = <String>[];

  @override
  void cancelRoomFrame(String marker) => cancelled.add(marker);

  @override
  Future<Uint8List?> awaitRoomFrame(
    String roomId,
    String marker,
    Duration timeout,
  ) async {
    awaited = (room: roomId, marker: marker);
    return nextFrame;
  }

  @override
  Future<Uint8List> receive() => (_incoming ??= Completer()).future;

  @override
  Future<void> close() async {}
}

/// A transport WITHOUT it, like the in-memory fakes in other tests.
class _PlainTransport implements PeerTransport {
  final sent = <Uint8List>[];

  @override
  Future<void> send(Uint8List data) async => sent.add(data);

  @override
  Future<Uint8List> receive() => Completer<Uint8List>().future;

  @override
  Future<void> close() async {}
}

void main() {
  final message = UserMessage(
    id: 'dlv_1',
    text: 'tell relay to add /health',
    streamingBehavior: UserMessageStreamingBehavior.followUp,
  );

  group('over a transport with the capability', () {
    late _RoomWireTransport wire;
    late PlainPeerChannel channel;

    setUp(() {
      wire = _RoomWireTransport();
      channel = PlainPeerChannel(transport: wire);
    });

    test('sendToRoom encodes like any send and names the room', () async {
      await channel.sendToRoom('relay', message);

      expect(wire.sent, hasLength(1));
      expect(wire.sent.single.room, 'relay');
      final json =
          jsonDecode(utf8.decode(wire.sent.single.bytes)) as Map<String, dynamic>;
      expect(json['type'], 'user_message');
      expect(json['id'], 'dlv_1');
      expect(json['text'], 'tell relay to add /health', reason: 'verbatim');
      expect(json['streaming_behavior'], 'followUp');
    });

    test('a normal send still carries no room of its own', () async {
      await channel.send(message);
      expect(wire.sent.single.room, isNull);
    });

    test('awaitRoomFrame forwards room, marker and the frame', () async {
      wire.nextFrame = Uint8List.fromList(utf8.encode('{"type":"user_message"}'));
      final frame = await channel.awaitRoomFrame(
        'app',
        'dlv_2',
        const Duration(seconds: 9),
      );
      expect(wire.awaited, (room: 'app', marker: 'dlv_2'));
      expect(utf8.decode(frame ?? Uint8List(0)), contains('user_message'));
    });

    test('the channel is an IRoomChannel for whoever asks', () {
      expect(channel, isA<IRoomChannel>());
    });

    test('cancelRoomFrame forwards the marker', () {
      channel.cancelRoomFrame('dlv_3');
      expect(wire.cancelled, ['dlv_3']);
    });
  });

  group('over a transport without the capability', () {
    late _PlainTransport plain;
    late PlainPeerChannel channel;

    setUp(() {
      plain = _PlainTransport();
      channel = PlainPeerChannel(transport: plain);
    });

    test('reaching another room is refused, loudly', () {
      expect(
        () => channel.sendToRoom('relay', message),
        throwsA(isA<UnsupportedError>()),
      );
      expect(
        () => channel.awaitRoomFrame('relay', 'x', const Duration(seconds: 1)),
        throwsA(isA<UnsupportedError>()),
      );
      expect(
        () => channel.cancelRoomFrame('x'),
        throwsA(isA<UnsupportedError>()),
      );
      expect(plain.sent, isEmpty, reason: 'nothing went to the active room');
    });

    test('the active room works as before', () async {
      await channel.send(message);
      expect(plain.sent, hasLength(1));
    });
  });
}
