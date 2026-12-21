// Plan/188 — ConnectionManager.isRoomLiveAsOfLastSnapshot: ungated twin of
// isRoomLive with isRoomRealLive's keeper rule.

import 'dart:async';

import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeChannel implements IChannel, IControlLink {
  final _serverCtrl = StreamController<ServerMessage>.broadcast();
  final _controlCtrl = StreamController<ControlInbound>.broadcast();

  @override
  Stream<ServerMessage> get serverMessages => _serverCtrl.stream;

  @override
  Stream<ControlInbound> get controlFrames => _controlCtrl.stream;

  @override
  Future<void> send(ClientMessage msg) async {}

  @override
  void sendControl(Map<String, dynamic> json) {}

  @override
  Future<void> close() async {
    await _serverCtrl.close();
    await _controlCtrl.close();
  }

  void pushControl(ControlInbound m) => _controlCtrl.add(m);
  Future<void> drop() => _serverCtrl.close();
}

class _FakeStorage extends PairingStorage {
  @override
  Future<List<PeerRecord>> listPeers() async => const [];
}

const _epk = 'epk_snapshot_test';
const _peer = PeerRecord(
  remoteEpk: _epk,
  sessionName: 'pi',
  relayUrl: 'ws://localhost',
  pairedAt: '2026-01-01T00:00:00Z',
);

Future<({ConnectionManager cm, _FakeChannel ch})> _setup() async {
  final ch = _FakeChannel();
  final cm = ConnectionManager(
    factory: (_, _) async => ch,
    storage: _FakeStorage(),
    emitDebounce: Duration.zero,
  );
  cm.adopt(ch, _peer);
  await Future<void>.delayed(const Duration(milliseconds: 5));
  return (cm: cm, ch: ch);
}

void main() {
  group('isRoomLiveAsOfLastSnapshot (plan/188)', () {
    test('cold start with no snapshot reports false', () async {
      final s = await _setup();
      addTearDown(s.cm.dispose);

      expect(s.cm.isRoomLive(_epk, 'r1'), isFalse);
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'r1'), isFalse);
    });

    test('WS drop leaves last-known live set untouched', () async {
      final s = await _setup();
      addTearDown(s.cm.dispose);

      s.ch.pushControl(
        const RoomsSnapshot(
          peer: _epk,
          rooms: [
            RoomInfo(roomId: 'r1', startedAt: 1),
            RoomInfo(roomId: 'keeper-room', startedAt: 2, keeper: true),
          ],
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 10));

      expect(s.cm.isRoomLive(_epk, 'r1'), isTrue);
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'r1'), isTrue);
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'keeper-room'), isFalse);

      // Simulate the WebSocket closing unexpectedly → StatusRetrying.
      await s.ch.drop();
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(s.cm.status, isA<StatusRetrying>());
      // Gated methods flip false on disconnect...
      expect(s.cm.isRoomLive(_epk, 'r1'), isFalse);
      expect(s.cm.isRoomWorking(_epk, 'r1'), isFalse);
      expect(s.cm.isRoomWaitingForInput(_epk, 'r1'), isFalse);
      // ...while last-known snapshot state stays intact.
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'r1'), isTrue);
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'keeper-room'), isFalse);
    });

    test('relay snapshot replaces the live set per peer and RoomEnded trims it', () async {
      final s = await _setup();
      addTearDown(s.cm.dispose);

      s.ch.pushControl(
        const RoomsSnapshot(
          peer: _epk,
          rooms: [
            RoomInfo(roomId: 'r1', startedAt: 1),
            RoomInfo(roomId: 'r2', startedAt: 2),
          ],
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'r1'), isTrue);
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'r2'), isTrue);

      // Replacement snapshot drops r1 and adds r3.
      s.ch.pushControl(
        const RoomsSnapshot(
          peer: _epk,
          rooms: [
            RoomInfo(roomId: 'r2', startedAt: 2),
            RoomInfo(roomId: 'r3', startedAt: 3),
          ],
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'r1'), isFalse);
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'r2'), isTrue);
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'r3'), isTrue);

      // RoomEnded trims r2.
      s.ch.pushControl(const RoomEnded(peer: _epk, roomId: 'r2', sinceTs: 3));
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'r2'), isFalse);
      expect(s.cm.isRoomLiveAsOfLastSnapshot(_epk, 'r3'), isTrue);
    });
  });
}
