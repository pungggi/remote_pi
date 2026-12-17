// Plan 177 — the token is the only gate on the localhost API, so its
// shape, its comparison and its storage are pinned down here.
import 'package:app/data/manager/local_api/api_token.dart';
import 'package:flutter_test/flutter_test.dart';

ApiTokenStore _store(Map<String, String> backing) => ApiTokenStore(
  read: (key) async => backing[key],
  write: (key, value) async => backing[key] = value,
);

void main() {
  group('generateApiToken', () {
    test('is long, URL-safe and different every time', () {
      final a = generateApiToken();
      final b = generateApiToken();
      expect(a.length, greaterThanOrEqualTo(kMinTokenLength));
      expect(a, matches(RegExp(r'^[A-Za-z0-9_-]+$')));
      expect(a, isNot(b));
    });
  });

  group('apiTokensMatch', () {
    const token = 'SJ7Ld4Qm0Zx8Vb2rTq9wYe3Nc6Fh1Kp5Aa0Gg-UuIoE';

    test('the same token matches', () {
      expect(apiTokensMatch(token, token), isTrue);
    });

    test('another token, another length, another case all fail', () {
      final flipped = token.replaceRange(0, 1, token[0] == 'S' ? 's' : 'S');
      expect(apiTokensMatch(flipped, token), isFalse);
      expect(apiTokensMatch('${token}x', token), isFalse);
      expect(apiTokensMatch('', token), isFalse);
    });
  });

  group('ApiTokenStore', () {
    test('generates once, persists, and hands the same token to everyone', () async {
      final backing = <String, String>{};
      final store = _store(backing);
      final first = await store.token();
      final again = await store.token();

      expect(again, first);
      expect(backing[kApiTokenKey], first);

      // A second store over the same storage (the app restarted).
      expect(await _store(backing).token(), first);
    });

    test('concurrent first calls share one load', () async {
      var writes = 0;
      final store = ApiTokenStore(
        read: (_) async => null,
        write: (_, _) async => writes++,
      );
      final results = await Future.wait([store.token(), store.token()]);
      expect(results[0], results[1]);
      expect(writes, 1);
    });

    test('a stored value that is too short is replaced', () async {
      final backing = {kApiTokenKey: 'short'};
      final token = await _store(backing).token();
      expect(token, isNot('short'));
      expect(backing[kApiTokenKey], token);
    });

    test('a failed load is not cached: the next call tries again', () async {
      var attempts = 0;
      final store = ApiTokenStore(
        read: (_) async {
          attempts++;
          if (attempts == 1) throw StateError('storage unavailable');
          return 'stored-token-that-is-long-enough-1234567890';
        },
        write: (_, _) async {},
      );
      await expectLater(store.token(), throwsStateError);
      expect(await store.token(), 'stored-token-that-is-long-enough-1234567890');
    });

    test('rotate replaces the token and persists the new one', () async {
      final backing = <String, String>{};
      final store = _store(backing);
      final old = await store.token();
      final next = await store.rotate();
      expect(next, isNot(old));
      expect(await store.token(), next);
      expect(backing[kApiTokenKey], next);
    });
  });
}
