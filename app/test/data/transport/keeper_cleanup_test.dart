// Regression tests for duplicate/surviving keeper mirrors when cleaning up
// sessions in the "Unknown provider" section.
//
// Covers the exact chain that lets a cleaned-up keeper mirror survive
// alongside a newly promoted keeper room:
//   * RoomInfo.copyWith must preserve `keeper` (RoomMetaUpdated from the
//     keeper's git/gh_ref/stats push and setRoomLocalName both use copyWith;
//     dropping `keeper` turns the mirror into a permanent offline tile that
//     RoomEnded and RoomsSnapshot never remove).
//   * RoomInfo equality/hashCode must include `keeper` so an authoritative
//     RoomsSnapshot repairs a keeper=false -> keeper=true transition even
//     when _liveRoomIds is unchanged.
//   * RoomEnded removing a keeper mirror must persist the removal so a cold
//     start does not restore it as a keeper=false offline tile.
//   * deleteCachedRoom must also drop the room from _liveRoomIds.

import 'dart:async';

import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/data/transport/epk_encoding.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeChannel implements IChannel, IControlLink {
  final _ctrl = StreamController<ServerMessage>.broadcast();
  final _controlCtrl = StreamController<ControlInbound>.broadcast();

  @override
  Stream<ServerMessage> get serverMessages => _ctrl.stream;

  @override
  Stream<ControlInbound> get controlFrames => _controlCtrl.stream;

  @override
  Future<void> send(ClientMessage msg) async {}

  @override
  void sendControl(Map<String, dynamic> json) {}

  @override
  Future<void> close() async {
    await _ctrl.close();
    await _controlCtrl.close();
  }

  void pushControl(ControlInbound m) => _controlCtrl.add(m);
}

class _InMemoryStorage extends PairingStorage {
  final List<PeerRecord> peers;
  final Map<String, List<PersistedRoom>> roomsByEpk = {};

  _InMemoryStorage(this.peers);

  @override
  Future<List<PeerRecord>> listPeers() async => List.of(peers);

  @override
  Future<List<PersistedRoom>> loadRooms(String remoteEpk) async =>
      List.of(roomsByEpk[remoteEpk] ?? const []);

  @override
  Future<void> saveRooms(String remoteEpk, List<PersistedRoom> rooms) async {
    roomsByEpk[remoteEpk] = List.of(rooms);
    notifyListeners();
  }
}

const _epk = 'epk_keeper_cleanup';
final _peer = const PeerRecord(
  remoteEpk: _epk,
  sessionName: 'pc',
  relayUrl: 'ws://localhost',
  pairedAt: '2026-01-01T00:00:00Z',
);

Future<({ConnectionManager cm, _FakeChannel ch, _InMemoryStorage storage})>
_setup() async {
  final ch = _FakeChannel();
  final storage = _InMemoryStorage([_peer]);
  final cm = ConnectionManager(
    factory: (_, _) async => ch,
    storage: storage,
    emitDebounce: Duration.zero,
  );
  cm.adopt(ch, _peer);
  await Future<void>.delayed(const Duration(milliseconds: 10));
  return (cm: cm, ch: ch, storage: storage);
}

void main() {
  group('keeper mirror cleanup regressions', () {
    test('RoomInfo.copyWith, ==, and hashCode preserve/compare keeper', () {
      const mirror = RoomInfo(
        roomId: 'r1',
        name: 'proj',
        cwd: '/work/proj',
        startedAt: 1,
        keeper: true,
      );
      const live = RoomInfo(
        roomId: 'r1',
        name: 'proj',
        cwd: '/work/proj',
        startedAt: 1,
        keeper: false,
      );

      expect(mirror.copyWith(name: 'renamed').keeper, isTrue);
      expect(mirror.copyWith(keeper: false).keeper, isFalse);
      expect(mirror == live, isFalse);
      expect(mirror.hashCode == live.hashCode, isFalse);
    });

    test(
      'RoomMetaUpdated on a keeper mirror keeps keeper=true so RoomEnded '
      'removes it instead of leaving a duplicate next to a promoted room',
      () async {
        final s = await _setup();
        addTearDown(s.cm.dispose);

        s.ch.pushControl(
          const RoomAnnounced(
            peer: _epk,
            roomId: 'r1',
            name: 'proj-1',
            cwd: '/work/proj-1',
            startedAt: 1,
            keeper: true,
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 10));
        expect(s.cm.roomsFor(_epk).single.keeper, isTrue);

        // Keeper pushes a registry-sourced stats refresh (room_keeper.ts).
        s.ch.pushControl(
          const RoomMetaUpdated(
            peer: _epk,
            roomId: 'r1',
            stats: SessionStats(turns: 2, userMsgs: 3),
            hasModel: false,
            hasProvider: false,
            hasThinking: false,
            hasGit: false,
            hasContextUsage: false,
            hasPlanUsage: false,
            hasGhRef: false,
            hasGhSuggestion: false,
            hasStats: true,
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 10));
        expect(s.cm.roomsFor(_epk).single.keeper, isTrue);

        // Keeper sweeps: releases r1 and promotes r2 (maxRooms backfill).
        s.ch.pushControl(
          const RoomEnded(peer: _epk, roomId: 'r1', sinceTs: 2),
        );
        s.ch.pushControl(
          const RoomAnnounced(
            peer: _epk,
            roomId: 'r2',
            name: 'proj-2',
            cwd: '/work/proj-2',
            startedAt: 3,
            keeper: true,
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 10));

        // Only r2 should remain; r1 must NOT linger alongside it.
        expect(s.cm.roomsFor(_epk).map((r) => r.roomId).toList(), ['r2']);
      },
    );

    test(
      'setRoomLocalName preserves keeper=true so a renamed mirror is still '
      'removed on RoomEnded',
      () async {
        final s = await _setup();
        addTearDown(s.cm.dispose);

        s.ch.pushControl(
          const RoomAnnounced(
            peer: _epk,
            roomId: 'r1',
            name: 'proj-1',
            cwd: '/work/proj-1',
            startedAt: 1,
            keeper: true,
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 10));

        await s.cm.setRoomLocalName(_epk, 'r1', 'My archive');
        expect(s.cm.roomsFor(_epk).single.keeper, isTrue);

        s.ch.pushControl(
          const RoomEnded(peer: _epk, roomId: 'r1', sinceTs: 2),
        );
        await Future<void>.delayed(const Duration(milliseconds: 10));
        expect(s.cm.roomsFor(_epk), isEmpty);
      },
    );

    test(
      'RoomsSnapshot repairs keeper=false -> keeper=true when live set is unchanged',
      () async {
        final s = await _setup();
        addTearDown(s.cm.dispose);

        s.ch.pushControl(
          const RoomAnnounced(
            peer: _epk,
            roomId: 'r1',
            name: 'proj-1',
            cwd: '/work/proj-1',
            startedAt: 1,
            keeper: false,
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 10));
        expect(s.cm.roomsFor(_epk).single.keeper, isFalse);

        s.ch.pushControl(
          const RoomsSnapshot(
            peer: _epk,
            rooms: [
              RoomInfo(
                roomId: 'r1',
                name: 'proj-1',
                cwd: '/work/proj-1',
                startedAt: 1,
                keeper: true,
              ),
            ],
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 10));
        expect(s.cm.roomsFor(_epk).single.keeper, isTrue);
      },
    );

    test(
      'RoomEnded persists keeper mirror removal so cold start does not resurrect it',
      () async {
        final s = await _setup();
        addTearDown(s.cm.dispose);

        s.ch.pushControl(
          const RoomAnnounced(
            peer: _epk,
            roomId: 'r1',
            name: 'proj-1',
            cwd: '/work/proj-1',
            startedAt: 1,
            keeper: true,
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(s.storage.roomsByEpk[_epk]?.map((r) => r.roomId), ['r1']);

        s.ch.pushControl(
          const RoomEnded(peer: _epk, roomId: 'r1', sinceTs: 2),
        );
        await Future<void>.delayed(const Duration(milliseconds: 20));
        expect(s.cm.roomsFor(_epk), isEmpty);
        expect(s.storage.roomsByEpk[_epk], isEmpty);
      },
    );

    test(
      'deleteCachedRoom also clears _liveRoomIds for the deleted room',
      () async {
        final s = await _setup();
        addTearDown(s.cm.dispose);

        s.ch.pushControl(
          const RoomAnnounced(
            peer: _epk,
            roomId: 'r1',
            name: 'proj-1',
            cwd: '/work/proj-1',
            startedAt: 1,
            keeper: true,
          ),
        );
        await Future<void>.delayed(const Duration(milliseconds: 10));
        expect(s.cm.isRoomLive(toStandardB64(_epk), 'r1'), isTrue);

        await s.cm.deleteCachedRoom(_epk, 'r1');

        expect(s.cm.roomsFor(_epk), isEmpty);
        expect(s.cm.isRoomLive(toStandardB64(_epk), 'r1'), isFalse);
      },
    );
  });
}
