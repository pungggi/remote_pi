// Plan/188 — widget tests for Home status filter chips, sort control,
// disabled grouping control, tile last-use label, and filtered/lonely empty states.

import 'dart:async';
import 'dart:io';

import 'package:app/data/actions/actions_repository.dart';
import 'package:app/data/local/boxes.dart';
import 'package:app/data/notifications/session_completion_notifications.dart';
import 'package:app/data/preferences/preferences.dart';
import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/domain/contracts/dismissed_update_store.dart';
import 'package:app/domain/contracts/update_checker.dart';
import 'package:app/domain/contracts/url_opener.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/routing/adaptive.dart';
import 'package:app/ui/home/home_page.dart';
import 'package:app/ui/home/viewmodels/home_viewmodel.dart';
import 'package:app/ui/home/widgets/widgets.dart';
import 'package:app/ui/update/viewmodels/update_banner_viewmodel.dart';
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive/hive.dart';
import 'package:provider/provider.dart';

class _FakeStorage extends PairingStorage {
  final List<PeerRecord> peers;
  _FakeStorage(this.peers);
  @override
  Future<List<PeerRecord>> listPeers() async => List.of(peers);
  @override
  Future<List<PersistedRoom>> loadRooms(String epk) async => const [];
  @override
  Future<void> saveRooms(String epk, List<PersistedRoom> rooms) async {}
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

class _NoopUpdateChecker implements UpdateChecker {
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

class _NoopDismissedStore implements DismissedUpdateStore {
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

class _NoopUrlOpener implements UrlOpener {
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
  group('HomeStatusFilterControl & HomeSortControl', () {
    testWidgets('chips show counts and toggle independently', (tester) async {
      final toggled = <HomeStatusBucket>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: HomeStatusFilterControl(
              selected: const {
                HomeStatusBucket.working,
                HomeStatusBucket.offline,
              },
              counts: const {
                HomeStatusBucket.working: 1,
                HomeStatusBucket.online: 3,
                HomeStatusBucket.offline: 2,
              },
              onToggle: toggled.add,
            ),
          ),
        ),
      );

      expect(find.text('SHOW'), findsOneWidget);
      expect(find.text('Working (1)'), findsOneWidget);
      expect(find.text('Online (3)'), findsOneWidget);
      expect(find.text('Offline (2)'), findsOneWidget);

      await tester.tap(find.text('Online (3)'));
      await tester.tap(find.text('Working (1)'));
      expect(toggled, [HomeStatusBucket.online, HomeStatusBucket.working]);
    });

    testWidgets('sort direction button enabled only in Last use mode', (
      tester,
    ) async {
      HomeSortBy? chosenSort;
      HomeSortDirection? chosenDir;
      Future<void> pump(HomeSortBy sortBy) => tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: HomeSortControl(
              sortBy: sortBy,
              direction: HomeSortDirection.newestFirst,
              onSortByChanged: (v) => chosenSort = v,
              onDirectionChanged: (v) => chosenDir = v,
            ),
          ),
        ),
      );

      await pump(HomeSortBy.name);
      expect(find.text('SORT'), findsOneWidget);
      final disabledBtn = tester.widget<IconButton>(
        find.byKey(const ValueKey('home-sort-direction-toggle')),
      );
      expect(disabledBtn.onPressed, isNull);

      await tester.tap(find.text('Last use'));
      expect(chosenSort, HomeSortBy.lastUse);

      await pump(HomeSortBy.lastUse);
      await tester.tap(find.byKey(const ValueKey('home-sort-direction-toggle')));
      expect(chosenDir, HomeSortDirection.oldestFirst);
    });

    testWidgets('HomeGroupingControl disables interaction when enabled=false', (
      tester,
    ) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: HomeGroupingControl(
              value: HomeGroupBy.provider,
              enabled: false,
              onChanged: (_) {},
            ),
          ),
        ),
      );
      final seg = tester.widget<SegmentedButton<HomeGroupBy>>(
        find.byType(SegmentedButton<HomeGroupBy>),
      );
      expect(seg.onSelectionChanged, isNull);
    });
  });

  group('SessionTile last use', () {
    testWidgets('shows relative time or unknown only when showLastUse is true', (
      tester,
    ) async {
      Future<void> pump({DateTime? lastUseAt, bool showLastUse = true}) =>
          tester.pumpWidget(
            MaterialApp(
              home: Scaffold(
                body: SessionTile(
                  peer: _peerA,
                  isLive: false,
                  room: const RoomInfo(roomId: 'r1', startedAt: 1, name: 'Alpha'),
                  lastUseAt: lastUseAt,
                  showLastUse: showLastUse,
                  onOpen: () {},
                ),
              ),
            ),
          );

      await pump(showLastUse: false);
      expect(find.byKey(const ValueKey('session-tile-last-use')), findsNothing);

      await pump(lastUseAt: null, showLastUse: true);
      expect(find.text('unknown'), findsOneWidget);

      await pump(
        lastUseAt: DateTime.now().subtract(const Duration(hours: 3)),
        showLastUse: true,
      );
      expect(find.text('3h ago'), findsOneWidget);
    });
  });

  group('HomePage integration (plan/188)', () {
    late Directory dir;
    late LocalBoxes boxes;

    setUp(() async {
      dir = Directory.systemTemp.createTempSync('rp_home_page_188_');
      await LocalBoxes.initForTest(dir.path);
      boxes = LocalBoxes();
    });

    tearDown(() async {
      await Hive.close();
      try {
        dir.deleteSync(recursive: true);
      } catch (_) {}
    });

    Future<({HomeViewModel vm, ConnectionManager conn, _FakeChannel ch, _FakeSecureStorage secure})>
        pumpHome(WidgetTester tester, {required List<RoomInfo> rooms}) async {
      final setup = await tester.runAsync(() async {
        final storage = _FakeStorage([_peerA]);
        final secure = _FakeSecureStorage();
        final prefs = Preferences(secure);
        await prefs.load();
        final ch = _FakeChannel();
        final conn = ConnectionManager(
          factory: (_, _) async => ch,
          storage: storage,
          emitDebounce: Duration.zero,
        );
        conn.adopt(ch, _peerA);
        if (rooms.isNotEmpty) {
          ch.pushControl(RoomsSnapshot(peer: 'epk_A', rooms: rooms));
          await Future<void>.delayed(const Duration(milliseconds: 20));
        }
        final vm = HomeViewModel(
          storage,
          prefs,
          conn,
          _FakeActions(),
          _StubCompletion(),
          boxes: boxes,
        );
        await Future<void>.delayed(const Duration(milliseconds: 60));
        return (vm: vm, conn: conn, ch: ch, secure: secure);
      });
      final h = setup!;

      await tester.pumpWidget(
        MultiProvider(
          providers: [
            ChangeNotifierProvider<ShellLayout>(create: (_) => ShellLayout()),
            ChangeNotifierProvider<SessionSelection>(
              create: (_) => SessionSelection(),
            ),
            ChangeNotifierProvider<UpdateBannerViewModel>(
              create: (_) => UpdateBannerViewModel(
                _NoopUpdateChecker(),
                _NoopDismissedStore(),
                _NoopUrlOpener(),
                currentVersion: '1.0.0',
                enabled: false,
              ),
            ),
            ChangeNotifierProvider<HomeViewModel>.value(value: h.vm),
          ],
          child: const MaterialApp(home: HomePage()),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      return h;
    }

    testWidgets(
      'flat Last use view hides group headers, disables grouping, shows times, '
      'and filtered-empty Show all restores chips',
      (tester) async {
        final now = DateTime.now().millisecondsSinceEpoch;
        await tester.runAsync(() async {
          boxes.markOpened('epk_A', 'work', now - 10 * 60 * 1000);
          boxes.markOpened('epk_A', 'idle', now - 2 * 60 * 60 * 1000);
        });

        final h = await pumpHome(
          tester,
          rooms: const [
            RoomInfo(
              roomId: 'work',
              startedAt: 1,
              name: 'Alpha',
              provider: 'zai',
              model: 'GLM-4.7',
              working: true,
            ),
            RoomInfo(
              roomId: 'idle',
              startedAt: 2,
              name: 'Bravo',
              provider: 'zai',
              model: 'GLM-4.7',
            ),
            RoomInfo(
              roomId: 'off',
              startedAt: 3,
              name: 'Charlie',
              keeper: true,
            ),
          ],
        );
        try {
          // Default: grouped headers visible.
          expect(find.byType(SessionGroupHeader), findsWidgets);
          expect(find.byType(ModelGroupLabel), findsWidgets);

          // Switch to Last use: flat list, no headers, grouping disabled.
          await tester.tap(find.text('Last use'));
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 100));

          expect(find.byType(SessionGroupHeader), findsNothing);
          expect(find.byType(ModelGroupLabel), findsNothing);
          final groupSeg = tester.widget<SegmentedButton<HomeGroupBy>>(
            find.byType(SegmentedButton<HomeGroupBy>),
          );
          expect(groupSeg.onSelectionChanged, isNull);
          expect(find.text('10m ago'), findsOneWidget);
          expect(find.text('2h ago'), findsOneWidget);
          expect(find.text('unknown'), findsOneWidget);

          // Toggle all three chips off → filtered empty state, chips stay visible.
          await tester.tap(find.text('Working (1)'));
          await tester.tap(find.text('Online (1)'));
          await tester.tap(find.text('Offline (1)'));
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 100));

          expect(find.byType(HomeStatusFilterControl), findsOneWidget);
          expect(
            find.text('No sessions match the active filters.'),
            findsOneWidget,
          );
          expect(find.text('Nothing here…'), findsNothing);

          // Reloading preferences simulates a restart: filter & sort persist.
          final reloadedPrefs = Preferences(h.secure);
          await reloadedPrefs.load();
          expect(reloadedPrefs.homeStatusFilter, isEmpty);
          expect(reloadedPrefs.homeSortBy, HomeSortBy.lastUse);

          // "Show all" restores every bucket.
          await tester.tap(find.text('Show all'));
          await tester.pump();
          await tester.pump(const Duration(milliseconds: 100));
          expect(find.byType(SessionTile), findsNWidgets(3));
        } finally {
          h.vm.dispose();
          h.conn.dispose();
          await tester.runAsync(h.ch.close);
        }
      },
    );

    testWidgets('unfiltered empty list keeps lonely empty state and hides controls', (
      tester,
    ) async {
      final h = await pumpHome(tester, rooms: const []);
      try {
        expect(find.text('Nothing here…'), findsOneWidget);
        expect(find.byType(HomeStatusFilterControl), findsNothing);
        expect(find.byType(HomeSortControl), findsNothing);
        expect(find.byType(HomeGroupingControl), findsNothing);
      } finally {
        h.vm.dispose();
        h.conn.dispose();
        await tester.runAsync(h.ch.close);
      }
    });
  });
}
