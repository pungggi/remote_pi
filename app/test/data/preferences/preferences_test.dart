import 'package:app/data/preferences/preferences.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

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
  }) async {
    _store.remove(key);
  }

  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

void main() {
  group('Preferences', () {
    test('defaults to hideToolCalls=false before load()', () {
      final p = Preferences(_FakeSecureStorage());
      expect(p.hideToolCalls, isFalse);
    });

    test('load() hydrates from storage', () async {
      final store = _FakeSecureStorage();
      await store.write(key: 'prefs.hide_tool_calls', value: 'true');
      final p = Preferences(store);
      await p.load();
      expect(p.hideToolCalls, isTrue);
    });

    test('setHideToolCalls writes to storage and notifies', () async {
      final store = _FakeSecureStorage();
      final p = Preferences(store);
      var notifs = 0;
      p.addListener(() => notifs++);

      await p.setHideToolCalls(true);
      expect(p.hideToolCalls, isTrue);
      expect(await store.read(key: 'prefs.hide_tool_calls'), 'true');
      expect(notifs, 1);

      // No-op if value unchanged.
      await p.setHideToolCalls(true);
      expect(notifs, 1);

      await p.setHideToolCalls(false);
      expect(p.hideToolCalls, isFalse);
      expect(notifs, 2);
    });

    test('relayUrl defaults to null and round-trips via setRelayUrl',
        () async {
      final store = _FakeSecureStorage();
      final p = Preferences(store);
      expect(p.relayUrl, isNull);

      await p.setRelayUrl('wss://custom.example.com');
      expect(p.relayUrl, 'wss://custom.example.com');
      expect(await store.read(key: 'prefs.relay_url'),
          'wss://custom.example.com');

      // Reload from cold start → value survives.
      final p2 = Preferences(store);
      await p2.load();
      expect(p2.relayUrl, 'wss://custom.example.com');

      // Clearing sends null and removes the key.
      await p.setRelayUrl(null);
      expect(p.relayUrl, isNull);
      expect(await store.read(key: 'prefs.relay_url'), isNull);

      // Empty string also clears.
      await p.setRelayUrl('wss://x');
      await p.setRelayUrl('');
      expect(p.relayUrl, isNull);
    });

    test(
      'onboardingCompleted defaults to false and round-trips via '
      'setOnboardingCompleted',
      () async {
        final store = _FakeSecureStorage();
        final p = Preferences(store);
        expect(p.onboardingCompleted, isFalse);

        await p.setOnboardingCompleted(true);
        expect(p.onboardingCompleted, isTrue);
        expect(
          await store.read(key: 'prefs.onboarding_completed'),
          'true',
        );

        final p2 = Preferences(store);
        await p2.load();
        expect(p2.onboardingCompleted, isTrue);
      },
    );

    test('selectedRoom round-trips epk + roomId composite (plan 17)',
        () async {
      final store = _FakeSecureStorage();
      final p = Preferences(store);
      await p.setSelectedRoom(epk: 'abc123', roomId: 'room-xyz');
      expect(p.selectedPeerEpk, 'abc123');
      expect(p.selectedRoomId, 'room-xyz');
      expect(p.selectedRoomRaw, 'abc123:room-xyz');

      // Reload from cold → preserved
      final p2 = Preferences(store);
      await p2.load();
      expect(p2.selectedPeerEpk, 'abc123');
      expect(p2.selectedRoomId, 'room-xyz');
    });

    test(
      'backward-compat: legacy value (no `:room` suffix) returns epk '
      'and null roomId so caller defaults to "main"',
      () async {
        final store = _FakeSecureStorage();
        // Pre-populate with legacy format (just the epk, no suffix).
        await store.write(
          key: 'prefs.selected_peer_epk',
          value: 'legacy_epk',
        );
        final p = Preferences(store);
        await p.load();
        expect(p.selectedPeerEpk, 'legacy_epk');
        expect(p.selectedRoomId, isNull);
      },
    );

    // Plan 131 (upstream #114) — in-app text size (our UiFontScale port of the
    // upstream feature; composes onto the OS text scale instead of replacing).
    test('uiFontScale defaults to normal and round-trips through storage', () async {
      final store = _FakeSecureStorage();
      final p = Preferences(store);
      await p.load();
      expect(p.uiFontScale, UiFontScale.normal);

      await p.setUiFontScale(UiFontScale.large);
      expect(p.uiFontScale, UiFontScale.large);

      final reloaded = Preferences(store);
      await reloaded.load();
      expect(reloaded.uiFontScale, UiFontScale.large);
    });

    test('an unknown persisted font scale falls back to normal', () async {
      final store = _FakeSecureStorage();
      // A stale/corrupt value must never leave the app at an unreadable size.
      await store.write(key: 'prefs.ui_font_scale', value: 'gigantic');
      final p = Preferences(store);
      await p.load();
      expect(p.uiFontScale, UiFontScale.normal);
    });

    test('setUiFontScale notifies listeners only on a real change', () async {
      final p = Preferences(_FakeSecureStorage());
      var calls = 0;
      p.addListener(() => calls++);

      await p.setUiFontScale(UiFontScale.small);
      expect(calls, 1);
      await p.setUiFontScale(UiFontScale.small);
      expect(calls, 1);
    });

    test('setSelectedRoom with null epk clears the selection', () async {
      final store = _FakeSecureStorage();
      final p = Preferences(store);
      await p.setSelectedRoom(epk: 'abc', roomId: 'r');
      expect(p.selectedPeerEpk, 'abc');
      await p.setSelectedRoom(epk: null);
      expect(p.selectedPeerEpk, isNull);
      expect(p.selectedRoomRaw, isNull);
    });

    // ── Plan 115 — LAN endpoints + last-good winner ─────────────────────
    group('plan 115 — lanEndpoints', () {
      test('defaults to empty before load()', () {
        expect(Preferences(_FakeSecureStorage()).lanEndpoints, isEmpty);
      });

      test('setLanEndpoints round-trips and survives cold start', () async {
        final store = _FakeSecureStorage();
        final p = Preferences(store);
        await p.setLanEndpoints([
          'http://192.168.1.10:3000',
          'http://10.0.0.5:3000',
        ]);
        expect(p.lanEndpoints, [
          'http://192.168.1.10:3000',
          'http://10.0.0.5:3000',
        ]);

        final p2 = Preferences(store);
        await p2.load();
        expect(p2.lanEndpoints, [
          'http://192.168.1.10:3000',
          'http://10.0.0.5:3000',
        ]);
      });

      test('setLanEndpoints dedupes + drops empties', () async {
        final p = Preferences(_FakeSecureStorage());
        await p.setLanEndpoints([
          'http://192.168.1.10:3000',
          'http://192.168.1.10:3000', // dup
          '',
          '   ',
          'http://10.0.0.5:3000',
        ]);
        expect(p.lanEndpoints, [
          'http://192.168.1.10:3000',
          'http://10.0.0.5:3000',
        ]);
      });

      test('setLanEndpoints([]) clears and removes the key', () async {
        final store = _FakeSecureStorage();
        final p = Preferences(store);
        await p.setLanEndpoints(['http://192.168.1.10:3000']);
        await p.setLanEndpoints(const []);
        expect(p.lanEndpoints, isEmpty);
        expect(await store.read(key: 'prefs.lan_endpoints'), isNull);
      });

      test('mergeLanEndpoints unions with existing, dedupes', () async {
        final p = Preferences(_FakeSecureStorage());
        await p.setLanEndpoints(['http://192.168.1.10:3000']);
        await p.mergeLanEndpoints([
          'http://192.168.1.10:3000', // already known
          'http://192.168.1.11:3000',
        ]);
        expect(p.lanEndpoints, [
          'http://192.168.1.10:3000',
          'http://192.168.1.11:3000',
        ]);
      });

      // Plan 115 review fix — merge must normalise dirty advertised input
      // the same way setLanEndpoints does, otherwise a whitespace-padded
      // URL sneaks in untrimmed and later fails to dedupe / connect.
      test('mergeLanEndpoints trims, drops empties, and dedupes dirty input',
          () async {
        final p = Preferences(_FakeSecureStorage());
        await p.setLanEndpoints(['http://192.168.1.10:3000']);
        await p.mergeLanEndpoints([
          '  http://192.168.1.10:3000  ', // dirty dup of existing
          '   ', // whitespace-only → dropped
          '', // empty → dropped
          ' http://192.168.1.11:3000 ', // dirty new → trimmed, kept
        ]);
        expect(p.lanEndpoints, [
          'http://192.168.1.10:3000',
          'http://192.168.1.11:3000',
        ]);
      });

      test('mergeLanEndpoints is a no-op when nothing new', () async {
        final store = _FakeSecureStorage();
        final p = Preferences(store);
        var notifs = 0;
        p.addListener(() => notifs++);
        await p.setLanEndpoints(['http://192.168.1.10:3000']);
        notifs = 0;
        await p.mergeLanEndpoints(['http://192.168.1.10:3000']);
        expect(notifs, 0); // no change → no notification
      });

      test('corrupt persisted blob hydrates as empty (never blocks boot)',
          () async {
        final store = _FakeSecureStorage();
        await store.write(key: 'prefs.lan_endpoints', value: 'not-json{');
        final p = Preferences(store);
        await p.load();
        expect(p.lanEndpoints, isEmpty);
      });
    });

    group('plan 115 — lastGoodRelayUrl', () {
      test('defaults to null and round-trips WITHOUT notifying', () async {
        final store = _FakeSecureStorage();
        final p = Preferences(store);
        var notifs = 0;
        p.addListener(() => notifs++);
        expect(p.lastGoodRelayUrl, isNull);

        await p.setLastGoodRelayUrl('http://192.168.1.10:3000');
        expect(p.lastGoodRelayUrl, 'http://192.168.1.10:3000');
        expect(notifs, 0); // internal bookkeeping → no UI rebuild

        final p2 = Preferences(store);
        await p2.load();
        expect(p2.lastGoodRelayUrl, 'http://192.168.1.10:3000');
      });

      test('clearing sends null and removes the key', () async {
        final store = _FakeSecureStorage();
        final p = Preferences(store);
        await p.setLastGoodRelayUrl('http://192.168.1.10:3000');
        await p.setLastGoodRelayUrl(null);
        expect(p.lastGoodRelayUrl, isNull);
        expect(await store.read(key: 'prefs.last_good_relay_url'), isNull);
      });
    });

    group('collapseToolCalls', () {
      test('defaults to true before load()', () {
        final p = Preferences(_FakeSecureStorage());
        expect(p.collapseToolCalls, isTrue);
      });

      test('load() hydrates from storage', () async {
        final store = _FakeSecureStorage();
        await store.write(
            key: 'prefs.collapse_tool_calls', value: 'false');
        final p = Preferences(store);
        await p.load();
        expect(p.collapseToolCalls, isFalse);
      });

      test('load() defaults to true when key is absent', () async {
        final p = Preferences(_FakeSecureStorage());
        await p.load();
        expect(p.collapseToolCalls, isTrue);
      });

      test('setCollapseToolCalls writes to storage and notifies', () async {
        final store = _FakeSecureStorage();
        final p = Preferences(store);
        var notifs = 0;
        p.addListener(() => notifs++);

        await p.setCollapseToolCalls(false);
        expect(p.collapseToolCalls, isFalse);
        expect(
            await store.read(key: 'prefs.collapse_tool_calls'), 'false');
        expect(notifs, 1);
      });
    });

    // ── Plan/172 — clock stamps under user / assistant messages ─────
    group('showMessageTimestamps (plan/172)', () {
      test('defaults to true before load()', () {
        final p = Preferences(_FakeSecureStorage());
        expect(p.showMessageTimestamps, isTrue);
      });

      test('load() hydrates from storage', () async {
        final store = _FakeSecureStorage();
        await store.write(key: 'prefs.show_message_timestamps', value: 'false');
        final p = Preferences(store);
        await p.load();
        expect(p.showMessageTimestamps, isFalse);
      });

      test('load() defaults to true when key is absent', () async {
        final p = Preferences(_FakeSecureStorage());
        await p.load();
        expect(p.showMessageTimestamps, isTrue);
      });

      test(
        'setShowMessageTimestamps writes, notifies, survives a new load',
        () async {
          final store = _FakeSecureStorage();
          final p = Preferences(store);
          var notifs = 0;
          p.addListener(() => notifs++);

          await p.setShowMessageTimestamps(false);
          expect(p.showMessageTimestamps, isFalse);
          expect(
            await store.read(key: 'prefs.show_message_timestamps'),
            'false',
          );
          expect(notifs, 1);

          // Setting the same value again does nothing.
          await p.setShowMessageTimestamps(false);
          expect(notifs, 1);

          // Cold start with the persisted value.
          final again = Preferences(store);
          await again.load();
          expect(again.showMessageTimestamps, isFalse);
        },
      );
    });
    // ── Plan 131 (upstream #114) — font-size preset ───────────────
    group('uiFontScale (plan 131)', () {
      test('defaults to normal before load()', () {
        final p = Preferences(_FakeSecureStorage());
        expect(p.uiFontScale, UiFontScale.normal);
        expect(p.uiFontScale.factor, 1.0);
      });

      test('load() hydrates from storage', () async {
        final store = _FakeSecureStorage();
        await store.write(key: 'prefs.ui_font_scale', value: 'large');
        final p = Preferences(store);
        await p.load();
        expect(p.uiFontScale, UiFontScale.large);
        expect(p.uiFontScale.factor, 1.15);
      });

      test('load() falls back to normal on absent/garbage value', () async {
        final store = _FakeSecureStorage();
        await store.write(key: 'prefs.ui_font_scale', value: 'gigantic');
        final p = Preferences(store);
        await p.load();
        expect(p.uiFontScale, UiFontScale.normal);
      });

      test('setUiFontScale writes to storage and notifies', () async {
        final store = _FakeSecureStorage();
        final p = Preferences(store);
        var notifs = 0;
        p.addListener(() => notifs++);

        await p.setUiFontScale(UiFontScale.extraLarge);
        expect(p.uiFontScale, UiFontScale.extraLarge);
        expect(await store.read(key: 'prefs.ui_font_scale'), 'extraLarge');
        expect(notifs, 1);

        // No-op if value unchanged.
        await p.setUiFontScale(UiFontScale.extraLarge);
        expect(notifs, 1);

        await p.setUiFontScale(UiFontScale.small);
        expect(p.uiFontScale, UiFontScale.small);
        expect(notifs, 2);
      });

      test('preset survives a cold start', () async {
        final store = _FakeSecureStorage();
        await Preferences(store).setUiFontScale(UiFontScale.small);
        final p2 = Preferences(store);
        await p2.load();
        expect(p2.uiFontScale, UiFontScale.small);
      });

      test('every preset factor matches the plan-131 spec', () {
        expect(UiFontScale.small.factor, 0.9);
        expect(UiFontScale.normal.factor, 1.0);
        expect(UiFontScale.large.factor, 1.15);
        expect(UiFontScale.extraLarge.factor, 1.3);
      });
    });

    group('homeGroupBy', () {
      test('defaults to provider and survives a cold start', () async {
        final store = _FakeSecureStorage();
        final prefs = Preferences(store);
        await prefs.load();
        expect(prefs.homeGroupBy, HomeGroupBy.provider);

        await prefs.setHomeGroupBy(HomeGroupBy.repository);
        expect(
          await store.read(key: 'prefs.home_group_by'),
          'repository',
        );

        final reloaded = Preferences(store);
        await reloaded.load();
        expect(reloaded.homeGroupBy, HomeGroupBy.repository);
      });

      test('unknown persisted values fall back to provider', () async {
        final store = _FakeSecureStorage();
        await store.write(key: 'prefs.home_group_by', value: 'colour');
        final prefs = Preferences(store);
        await prefs.load();
        expect(prefs.homeGroupBy, HomeGroupBy.provider);
      });

      test("plan/161: a stored 'model' preference migrates to provider", () async {
        // The enum's `model` value became `provider` (the model view nests
        // provider ▸ model). A user who chose model grouping must land in
        // the new view, not silently flip to a default.
        final store = _FakeSecureStorage();
        await store.write(key: 'prefs.home_group_by', value: 'model');
        final prefs = Preferences(store);
        await prefs.load();
        expect(prefs.homeGroupBy, HomeGroupBy.provider);
      });
    });

    group('home status filter and sort (plan/188)', () {
      test('fresh store defaults match pre-188 Home', () async {
        final prefs = Preferences(_FakeSecureStorage());
        await prefs.load();
        expect(prefs.homeStatusFilter, kDefaultHomeStatusFilter);
        expect(prefs.homeSortBy, HomeSortBy.name);
        expect(prefs.homeSortDirection, HomeSortDirection.newestFirst);
      });

      test('round-trips all three values including empty filter set', () async {
        final store = _FakeSecureStorage();
        final prefs = Preferences(store);
        await prefs.load();

        await prefs.setHomeStatusFilter({HomeStatusBucket.working});
        await prefs.setHomeSortBy(HomeSortBy.lastUse);
        await prefs.setHomeSortDirection(HomeSortDirection.oldestFirst);

        final reloaded = Preferences(store);
        await reloaded.load();
        expect(reloaded.homeStatusFilter, {HomeStatusBucket.working});
        expect(reloaded.homeSortBy, HomeSortBy.lastUse);
        expect(reloaded.homeSortDirection, HomeSortDirection.oldestFirst);

        // Explicit empty set (all chips off) survives restart.
        await reloaded.setHomeStatusFilter({});
        final reloadedEmpty = Preferences(store);
        await reloadedEmpty.load();
        expect(reloadedEmpty.homeStatusFilter, isEmpty);
      });

      test('unknown or corrupt stored values fall back to defaults', () async {
        final store = _FakeSecureStorage();
        await store.write(key: 'prefs.home_status_filter', value: '["bogus"]');
        await store.write(key: 'prefs.home_sort_by', value: 'random');
        await store.write(key: 'prefs.home_sort_direction', value: 'sideways');

        final prefs = Preferences(store);
        await prefs.load();
        expect(prefs.homeStatusFilter, kDefaultHomeStatusFilter);
        expect(prefs.homeSortBy, HomeSortBy.name);
        expect(prefs.homeSortDirection, HomeSortDirection.newestFirst);

        await store.write(key: 'prefs.home_status_filter', value: 'not-json');
        final prefsCorrupt = Preferences(store);
        await prefsCorrupt.load();
        expect(prefsCorrupt.homeStatusFilter, kDefaultHomeStatusFilter);
      });

      test('setters notify listeners only on a real change', () async {
        final prefs = Preferences(_FakeSecureStorage());
        await prefs.load();
        var calls = 0;
        prefs.addListener(() => calls++);

        await prefs.setHomeStatusFilter(kDefaultHomeStatusFilter);
        await prefs.setHomeSortBy(HomeSortBy.name);
        await prefs.setHomeSortDirection(HomeSortDirection.newestFirst);
        expect(calls, 0);

        await prefs.setHomeStatusFilter({HomeStatusBucket.offline});
        await prefs.setHomeSortBy(HomeSortBy.lastUse);
        await prefs.setHomeSortDirection(HomeSortDirection.oldestFirst);
        expect(calls, 3);
      });
    });
  });
}
