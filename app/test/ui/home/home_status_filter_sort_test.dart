// Plan/188 — classifier, last-use helpers, HomeList equality, and
// HomeViewModel filtering/sorting/caching behavior.

import 'dart:async';
import 'dart:io';

import 'package:app/data/actions/actions_repository.dart';
import 'package:app/data/local/boxes.dart';
import 'package:app/data/notifications/pending_ask_notifications.dart';
import 'package:app/data/notifications/session_completion_notifications.dart';
import 'package:app/data/preferences/preferences.dart';
import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/ui/home/states/home_state.dart';
import 'package:app/ui/home/viewmodels/home_viewmodel.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive/hive.dart';

class _FakeStorage extends PairingStorage {
  final List<PeerRecord> peers;
  final Map<String, List<PersistedRoom>> _rooms = {};
  _FakeStorage(this.peers);

  @override
  Future<List<PeerRecord>> listPeers() async => List.of(peers);
  @override
  Future<void> savePeer(PeerRecord r) async {}
  @override
  Future<List<PersistedRoom>> loadRooms(String epk) async =>
      _rooms[epk] ?? const [];
  @override
  Future<void> saveRooms(String epk, List<PersistedRoom> rooms) async =>
      _rooms[epk] = rooms;
  @override
  Future<void> deleteRooms(String epk) async => _rooms.remove(epk);
}

class _FakeSecureStorage implements FlutterSecureStorage {
  final Map<String, String> _store = {};
  @override
  Future<String?> read({
    required String key,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async => _store[key];
  @override
  Future<void> write({
    required String key,
    required String? value,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    if (value == null) {
      _store.remove(key);
    } else {
      _store[key] = value;
    }
  }

  @override
  Future<void> delete({
    required String key,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async => _store.remove(key);
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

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

class _FakeActions implements IActionsRepository {
  @override
  Future<GitStatus?> gitStatus() async => null;
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

class _StubCompletion extends ICompletionNotifications {
  @override
  bool isEnabled(String epk, String roomId) => false;
  @override
  Future<bool> setEnabled(String epk, String roomId, bool value) async => true;
}

class _FakePendingAsk implements PendingAskNotifications {
  final Set<String> askingKeys = {};
  final _ctrl = StreamController<void>.broadcast();
  @override
  Stream<void> get changes => _ctrl.stream;
  @override
  bool isAsking(String epk, String roomId) =>
      askingKeys.contains('$epk|$roomId');
  void notify() => _ctrl.add(null);
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

const _peerA = PeerRecord(
  remoteEpk: 'epk_A',
  sessionName: 'Pi A',
  relayUrl: 'ws://localhost',
  pairedAt: '2026-01-01T00:00:00Z',
);

void main() {
  group('homeStatusBucketFor', () {
    test('every bucket is reachable', () {
      expect(
        homeStatusBucketFor(
          isLive: true,
          lastKnownLive: true,
          keeper: false,
          working: true,
          waitingForInput: false,
          asking: false,
          relayConnected: true,
        ),
        HomeStatusBucket.working,
      );
      expect(
        homeStatusBucketFor(
          isLive: true,
          lastKnownLive: true,
          keeper: false,
          working: false,
          waitingForInput: false,
          asking: false,
          relayConnected: true,
        ),
        HomeStatusBucket.online,
      );
      expect(
        homeStatusBucketFor(
          isLive: false,
          lastKnownLive: false,
          keeper: false,
          working: false,
          waitingForInput: false,
          asking: false,
          relayConnected: true,
        ),
        HomeStatusBucket.offline,
      );
    });

    test('waiting and asking beat idle', () {
      expect(
        homeStatusBucketFor(
          isLive: true,
          lastKnownLive: true,
          keeper: false,
          working: false,
          waitingForInput: true,
          asking: false,
          relayConnected: true,
        ),
        HomeStatusBucket.working,
      );
      expect(
        homeStatusBucketFor(
          isLive: false,
          lastKnownLive: false,
          keeper: false,
          working: false,
          waitingForInput: false,
          asking: true,
          relayConnected: true,
        ),
        HomeStatusBucket.working,
      );
    });

    test('keeper mirror is always offline', () {
      expect(
        homeStatusBucketFor(
          isLive: true,
          lastKnownLive: true,
          keeper: true,
          working: true,
          waitingForInput: true,
          asking: true,
          relayConnected: true,
        ),
        HomeStatusBucket.offline,
      );
    });

    test('relay outage keeps last-known online and working buckets', () {
      expect(
        homeStatusBucketFor(
          isLive: false,
          lastKnownLive: true,
          keeper: false,
          working: false,
          waitingForInput: false,
          asking: false,
          relayConnected: false,
        ),
        HomeStatusBucket.online,
      );
      expect(
        homeStatusBucketFor(
          isLive: false,
          lastKnownLive: true,
          keeper: false,
          working: true,
          waitingForInput: false,
          asking: false,
          relayConnected: false,
        ),
        HomeStatusBucket.working,
      );
    });

    test('cold start without relay is offline', () {
      expect(
        homeStatusBucketFor(
          isLive: false,
          lastKnownLive: false,
          keeper: false,
          working: false,
          waitingForInput: false,
          asking: false,
          relayConnected: false,
        ),
        HomeStatusBucket.offline,
      );
      // Stale working flag on a non-live room stays offline too.
      expect(
        homeStatusBucketFor(
          isLive: false,
          lastKnownLive: false,
          keeper: false,
          working: true,
          waitingForInput: false,
          asking: false,
          relayConnected: false,
        ),
        HomeStatusBucket.offline,
      );
    });
  });

  group('combineLastUseMs & sortHomeItemsByLastUse', () {
    test('later of both stamps wins; either alone works; neither is null', () {
      expect(combineLastUseMs(lastMessageMs: 100, lastOpenedMs: 250), 250);
      expect(combineLastUseMs(lastMessageMs: 400, lastOpenedMs: 250), 400);
      expect(combineLastUseMs(lastMessageMs: 100), 100);
      expect(combineLastUseMs(lastOpenedMs: 250), 250);
      expect(combineLastUseMs(), isNull);
    });

    test('sorts both directions with unknown always last', () {
      const a = HomeItem(peer: _peerA, room: RoomInfo(roomId: 'a', startedAt: 1, name: 'A'));
      const b = HomeItem(peer: _peerA, room: RoomInfo(roomId: 'b', startedAt: 2, name: 'B'));
      const c = HomeItem(peer: _peerA, room: RoomInfo(roomId: 'c', startedAt: 3, name: 'C'));
      final stamps = <String, DateTime?>{
        'a': DateTime.fromMillisecondsSinceEpoch(100),
        'b': DateTime.fromMillisecondsSinceEpoch(300),
        'c': null,
      };
      DateTime? lookup(HomeItem i) => stamps[i.room.roomId];

      expect(
        sortHomeItemsByLastUse([a, b, c], lookup, HomeSortDirection.newestFirst)
            .map((i) => i.room.roomId),
        ['b', 'a', 'c'],
      );
      expect(
        sortHomeItemsByLastUse([a, b, c], lookup, HomeSortDirection.oldestFirst)
            .map((i) => i.room.roomId),
        ['a', 'b', 'c'],
      );
    });
  });

  group('HomeList equality', () {
    test('includes statusFilter, sortBy, sortDirection, and lastUseVersion', () {
      const base = HomeList(peers: [_peerA]);
      expect(
        base == base.copyWith(statusFilter: {HomeStatusBucket.online}),
        isFalse,
      );
      expect(base == base.copyWith(sortBy: HomeSortBy.lastUse), isFalse);
      expect(
        base == base.copyWith(sortDirection: HomeSortDirection.oldestFirst),
        isFalse,
      );
      expect(base == base.copyWith(lastUseVersion: 1), isFalse);
      expect(
        base.hashCode,
        isNot(equals(base.copyWith(sortBy: HomeSortBy.lastUse).hashCode)),
      );
    });
  });

  group('HomeViewModel filter, sort, and last-use cache', () {
    late Directory dir;
    late LocalBoxes boxes;

    setUp(() async {
      dir = Directory.systemTemp.createTempSync('rp_home_vm_188_');
      await LocalBoxes.initForTest(dir.path);
      boxes = LocalBoxes();
    });

    tearDown(() async {
      await Hive.close();
      try {
        dir.deleteSync(recursive: true);
      } catch (_) {}
    });

    Future<({HomeViewModel vm, ConnectionManager conn, _FakeChannel ch, Preferences prefs, _FakePendingAsk pendingAsk})>
        buildVm() async {
      final storage = _FakeStorage([_peerA]);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.load();
      final ch = _FakeChannel();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
        emitDebounce: Duration.zero,
      );
      conn.adopt(ch, _peerA);
      ch.pushControl(
        const RoomsSnapshot(
          peer: 'epk_A',
          rooms: [
            RoomInfo(roomId: 'work', startedAt: 1, name: 'Alpha', working: true),
            RoomInfo(
              roomId: 'err',
              startedAt: 2,
              name: 'Bravo',
              providerError: true,
            ),
            RoomInfo(roomId: 'idle', startedAt: 3, name: 'Charlie'),
            RoomInfo(roomId: 'keep', startedAt: 4, name: 'Delta', keeper: true),
          ],
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final pendingAsk = _FakePendingAsk();
      final vm = HomeViewModel(
        storage,
        prefs,
        conn,
        _FakeActions(),
        _StubCompletion(),
        boxes: boxes,
        pendingAsk: pendingAsk,
      );
      await Future<void>.delayed(const Duration(milliseconds: 30));
      return (vm: vm, conn: conn, ch: ch, prefs: prefs, pendingAsk: pendingAsk);
    }

    test('counts cover all items; provider error is online; keeper is offline; '
        'all chips off gives empty visible list', () async {
      final h = await buildVm();
      addTearDown(() async {
        h.vm.dispose();
        h.conn.dispose();
        await h.ch.close();
      });

      expect(h.vm.statusCounts, {
        HomeStatusBucket.working: 1,
        HomeStatusBucket.online: 2, // idle + providerError
        HomeStatusBucket.offline: 1, // keeper
      });
      final errItem = h.vm.allItems.firstWhere((i) => i.room.roomId == 'err');
      expect(h.vm.bucketOf(errItem), HomeStatusBucket.online);

      // Hide online — counts must still report 2.
      await h.vm.toggleStatus(HomeStatusBucket.online);
      expect(h.vm.visibleItems.map((i) => i.room.roomId), ['work', 'keep']);
      expect(h.vm.statusCounts[HomeStatusBucket.online], 2);

      // Hide remaining two → visible empty, allItems intact.
      await h.vm.toggleStatus(HomeStatusBucket.working);
      await h.vm.toggleStatus(HomeStatusBucket.offline);
      expect(h.vm.allItems, hasLength(4));
      expect(h.vm.visibleItems, isEmpty);

      await h.vm.showAllStatuses();
      expect(h.vm.visibleItems, hasLength(4));
    });

    test('relay drop keeps working and online buckets', () async {
      final h = await buildVm();
      addTearDown(() async {
        h.vm.dispose();
        h.conn.dispose();
        await h.ch.close();
      });

      expect(h.vm.statusCounts[HomeStatusBucket.working], 1);
      expect(h.vm.statusCounts[HomeStatusBucket.online], 2);
      expect(h.vm.statusCounts[HomeStatusBucket.offline], 1);

      await h.ch.drop();
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(h.vm.isRelayConnected, isFalse);
      expect(h.vm.statusCounts, {
        HomeStatusBucket.working: 1,
        HomeStatusBucket.online: 2,
        HomeStatusBucket.offline: 1,
      });
    });

    test('lastUse orders live updates from msgs and last_opened without leaving Home, '
        'and deleteRoom removes the open stamp', () async {
      final workBox = await boxes.msgsBox('epk_A', 'work');
      await workBox.put(0, {'role': 'user', 'text': 'hi', 'ts': 200});
      boxes.markOpened('epk_A', 'err', 500);
      // idle & keep have no stamps → unknown, always last.

      final h = await buildVm();
      addTearDown(() async {
        h.vm.dispose();
        h.conn.dispose();
        await h.ch.close();
      });

      await h.vm.setSortBy(HomeSortBy.lastUse);
      expect(
        h.vm.visibleItems.map((i) => i.room.roomId).toList(),
        ['err', 'work', 'idle', 'keep'],
      );

      await h.vm.setSortDirection(HomeSortDirection.oldestFirst);
      expect(
        h.vm.visibleItems.map((i) => i.room.roomId).toList(),
        ['work', 'err', 'idle', 'keep'],
      );

      // New message lands in 'idle' → cache updates via box watch, list reorders.
      final idleBox = await boxes.msgsBox('epk_A', 'idle');
      await idleBox.put(0, {'role': 'assistant', 'text': 'done', 'ts': 900});
      await Future<void>.delayed(const Duration(milliseconds: 20));

      await h.vm.setSortDirection(HomeSortDirection.newestFirst);
      expect(
        h.vm.visibleItems.map((i) => i.room.roomId).toList(),
        ['idle', 'err', 'work', 'keep'],
      );

      // New open stamp on 'work' beats 'idle'.
      boxes.markOpened('epk_A', 'work', 1500);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(
        h.vm.visibleItems.map((i) => i.room.roomId).toList(),
        ['work', 'idle', 'err', 'keep'],
      );

      // Plan 158 cleanup path deletes the open stamp.
      expect(boxes.lastOpenedAt('epk_A', 'err'), 500);
      await h.vm.deleteRoom('epk_A', 'err');
      expect(boxes.lastOpenedAt('epk_A', 'err'), isNull);
    });

    test('pending ask moves an idle session into working and dispose cancels box watches', () async {
      final h = await buildVm();
      var notifications = 0;
      h.vm.addListener(() => notifications++);

      h.pendingAsk.askingKeys.add('epk_A|idle');
      h.pendingAsk.notify();
      await Future<void>.delayed(const Duration(milliseconds: 10));

      final idle = h.vm.allItems.firstWhere((i) => i.room.roomId == 'idle');
      expect(h.vm.bucketOf(idle), HomeStatusBucket.working);
      expect(h.vm.statusCounts[HomeStatusBucket.working], 2);

      // Disposing cancels msgs & last_opened subscriptions without error.
      h.vm.dispose();
      final before = notifications;
      final workBox = await boxes.msgsBox('epk_A', 'work');
      await workBox.put(99, {'role': 'user', 'text': 'after dispose', 'ts': 9999});
      boxes.markOpened('epk_A', 'work', 10000);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(notifications, before);

      h.conn.dispose();
      await h.ch.close();
    });
  });
}
