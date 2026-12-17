/// Plan 177 — the bearer token for the front desk's localhost API.
///
/// Any app on the phone can reach 127.0.0.1, so the token is the gate. It
/// is generated once, stored with the pairing keys (Keystore-backed secure
/// storage) and handed to the brain during setup (slice 3).
library;

import 'dart:convert';
import 'dart:math';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Storage key, named like the pairing services.
const String kApiTokenKey = 'ch.pungitore.piper.manager_api_token';

/// A stored value shorter than this is treated as missing and replaced.
const int kMinTokenLength = 32;

/// 32 bytes from a cryptographically secure generator, base64url without
/// padding. Long enough that guessing is hopeless, URL-safe so it travels
/// in a header.
String generateApiToken() {
  final random = Random.secure();
  final bytes = List<int>.generate(32, (_) => random.nextInt(256));
  return base64UrlEncode(bytes).replaceAll('=', '');
}

/// Compares two tokens in time independent of where they differ.
///
/// The length is not secret (it is fixed and public), so only the byte
/// comparison has to be constant-time. XOR never branches on the data.
bool apiTokensMatch(String presented, String expected) {
  if (presented.length != expected.length) return false;
  var diff = 0;
  for (var i = 0; i < expected.length; i++) {
    diff |= presented.codeUnitAt(i) ^ expected.codeUnitAt(i);
  }
  return diff == 0;
}

/// Holds the one token the server accepts.
///
/// Storage is two closures, so production uses the secure storage plugin
/// and tests use a map. Nothing else in the app needs to know how the
/// token is kept.
class ApiTokenStore {
  ApiTokenStore({required this.read, required this.write});

  /// The production store: Keystore-backed, next to the pairing keys.
  factory ApiTokenStore.secure([FlutterSecureStorage? store]) {
    final secure = store ?? const FlutterSecureStorage();
    return ApiTokenStore(
      read: (key) => secure.read(key: key),
      write: (key, value) => secure.write(key: key, value: value),
    );
  }

  final Future<String?> Function(String key) read;
  final Future<void> Function(String key, String value) write;

  Future<String>? _pending;

  /// The token: read from storage, generated and persisted on first use.
  /// Concurrent callers share one load. A failed load is not cached, so
  /// the next call tries again.
  Future<String> token() {
    final inFlight = _pending;
    if (inFlight != null) return inFlight;
    final tracked = _loadOrCreate().then<String>(
      (value) => value,
      onError: (Object error, StackTrace stackTrace) {
        _pending = null;
        Error.throwWithStackTrace(error, stackTrace);
      },
    );
    _pending = tracked;
    return tracked;
  }

  /// Replace the token. A caller still holding the old one is locked out
  /// from its next request on.
  Future<String> rotate() async {
    final next = generateApiToken();
    await write(kApiTokenKey, next);
    _pending = Future<String>.value(next);
    return next;
  }

  Future<String> _loadOrCreate() async {
    final existing = await read(kApiTokenKey);
    if (existing != null && existing.length >= kMinTokenLength) {
      return existing;
    }
    final created = generateApiToken();
    await write(kApiTokenKey, created);
    return created;
  }
}
