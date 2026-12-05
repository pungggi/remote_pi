// WebSocket-based PeerTransport.
//
// Flow per connection:
//   1. Connect to relay WS
//   2. Ed25519 challenge-response (hello → challenge → auth)
//   3. After auth, two parallel streams of inbound frames:
//        - envelope frames `{peer, ct}` → decoded to the peer queue
//        - control frames (top-level `type`, no `peer`) → control stream
//      Outbound `subscribe_presence` / `presence_check` go raw too.
//
// `peer` is standard base64 of the destination's Ed25519 pubkey (matches
// the relay registry, populated from the peer's hello). `ct` is base64 of
// the inner-envelope bytes (plain JSON post-rollback, see plano 06).

import 'dart:async';
import 'dart:convert';

import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/relay_config.dart';
import 'package:app/data/transport/stream_probe.dart';
import 'package:app/protocol/protocol.dart';
import 'package:cryptography/cryptography.dart';
import 'package:flutter/foundation.dart';
import 'package:web_socket_channel/io.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import '../../pairing/pair_request_flow.dart';
import 'ed25519_worker.dart';
import 'inner_sig.dart';

export 'inner_sig.dart'
    show kInnerSigDomain, kInnerSigDomainV2, kInnerSigMaxAgeMs;

class WsTransportError implements Exception {
  final String message;
  const WsTransportError(this.message);

  @override
  String toString() => 'WsTransportError: $message';
}

class WsTransport
    implements PeerTransport, IControlLink, ITransportSecurityInfo, RoomWire {
  final WebSocketChannel _ws;
  final _queue = _MsgQueue();
  final _controlController =
      StreamController<ControlInbound>.broadcast();

  /// This device's Ed25519 key — signs the WS challenge AND every outbound
  /// inner envelope (security fix 2026-08).
  late final SimpleKeyPair _ed25519Key;

  /// Canonical http(s) relay URL we dialed — drives [isTransportSecure].
  late final String _relayUrl;

  /// Inbound-signature ratchet: flips true on the first VERIFIED Pi
  /// signature (or from the persisted [PeerRecord.signing] at connect).
  /// Once true, unsigned inbound frames are dropped — a malicious relay
  /// can no longer strip signatures to impersonate the Pi.
  bool _requireSignature = false;
  /// True once the ratchet flip has been PERSISTED via [_onPeerRatcheted]
  /// (fires on the first VALID signature; invalid present-sigs flip only
  /// the in-memory flag, matching the relay's strip-frame power exactly).
  bool _ratchetPersisted = false;
  void Function()? _onPeerRatcheted;

  /// Plan 177 — frames waited for in rooms other than the active one.
  /// Keyed by marker (a UUID, so keys never collide). A frame is kept only
  /// while it is awaited here, and only if it mentions the marker.
  final Map<String, String> _awaitedRooms = {};
  final Map<String, Completer<Uint8List?>> _awaitedFrames = {};

  WsTransport._(this._ws);

  // Connect, authenticate with relay, and return a ready transport.
  static Future<WsTransport> connect({
    required String relayUrl,
    required String peerPubkey, // base64 standard or url — destination peer
    required SimpleKeyPair ed25519Key, // this device's Ed25519 long-term key
    bool peerSigningRequired = false, // security fix 2026-08 — ratchet seed
    void Function()? onPeerRatcheted, // ...and persistence hook
  }) async {
    // Plan-18 follow-up — a WS-level pingInterval (RFC 6455 control
    // frames) keeps the TCP connection alive through NAT / corporate
    // proxies and surfaces a dead WS as `onDone` / `onError`. The
    // protocol-level Ping/Pong handled by ConnectionManager covers
    // app↔Pi liveness; this one covers app↔relay TCP liveness.
    //
    // Plan 125 — this is a BACKSTOP, not the primary keepalive. The
    // relay itself pings inbound every ~60 s (peer.rs heartbeat) and
    // `ws` auto-replies Pong, which already keeps NAT mappings alive
    // in both directions; the inbound-liveness watchdog in
    // ConnectionManager (_kInboundTimeout, checked every 30 s) is the
    // PRIMARY dead-socket detector. So the client-side ping can be
    // slow: 240 s beats every common NAT idle timeout (consumer routers
    // ≥ 60 s, Cloudflare WSS ~100 s, corporate LBs 2–5 min) as a
    // last-resort backstop, and removes a redundant outbound radio
    // wakeup every 20 s.
    // Accept http(s) URLs in the user-facing form but always speak
    // ws(s) on the wire — IOWebSocketChannel rejects http schemes.
    final WebSocketChannel ws = IOWebSocketChannel.connect(
      Uri.parse(toWsRelayUrl(relayUrl)),
      pingInterval: const Duration(seconds: 240), // plan 125 — was 20s (backstop only)
    );
    final transport = WsTransport._(ws);

    final challengeCompleter = Completer<Map<String, dynamic>>();
    bool authDone = false;
    // Arrival-order serialization for processFrame (Augment review
    // 2026-08-20) — see the listen() callback below.
    Future<void> frameChain = Future<void>.value();

    // Perf fix (2026-08-16): frames are processed in PARALLEL again — the
    // serialized chain made every inbound frame wait for the previous
    // frame's Ed25519 verify and froze the UI during agent-chunk bursts.
    // The review-#4 ratchet race stays closed because the flag is flipped
    // SYNCHRONOUSLY (before the awaited verify) inside processFrame, so any
    // later frame in the same microtask queue already sees it flipped.
    Future<void> processFrame(dynamic raw, DateTime arrivedAt) async {
        // Volume probe removed (perf 2026-08-16): per-frame debugPrint
        // flooded the debug console (~200 frames/10s) and caused jank.
        if (!authDone) {
          try {
            challengeCompleter.complete(
              jsonDecode(raw as String) as Map<String, dynamic>,
            );
          } catch (e) {
            if (!challengeCompleter.isCompleted) {
              challengeCompleter.completeError(e);
            }
          }
          return;
        }
        try {
          final frame = jsonDecode(raw as String) as Map<String, dynamic>;
          // Envelope: {peer, room?, ct, sig?} → enqueue payload bytes.
          if (frame.containsKey('peer') && frame.containsKey('ct')) {
            final ct = frame['ct'] as String;
            final bytes = _b64Decode(ct);
            final senderRoom = frame['room'] as String?;
            // Plan-18 follow-up — DEMUX inbound by sender room.
            // SessionRepository is singleton; without this guard,
            // AgentChunks for a chat the user just left bleed into
            // the chat they're now viewing. When senderRoom doesn't
            // match the currently-addressed Pi cwd, drop the payload.
            // Legacy Pis without `room` route unconditionally.
            //
            // Plan 177 — one exception: while a caller waits for one
            // particular frame in that room, the frames that mention its
            // marker are kept and verified below like any other. The test
            // is a substring search BEFORE the signature round trip, so a
            // busy background room costs nothing extra.
            if (senderRoom != null && senderRoom != transport._activeRoom) {
              if (!frameIsAwaited(senderRoom, bytes, transport._awaitedRooms)) {
                return; // room-mismatch — drop silently (perf)
              }
            }
            // Security fix 2026-08 + PR #25 follow-up — dual-sig verification.
            //   sig2 present → strict v2 (dest + ts window); invalid → drop,
            //                           NO v1 fallback (legit senders sign both).
            //   sig only    → v1 transition, unless the Pi is v2-ratcheted
            //                           (downgrade strip → drop).
            //   both absent → drop once ratcheted (relay strip).
            // The unsigned-drop ratchet flips SYNCHRONOUSLY on sig presence
            // (serialized chain closes the async-gap race, review #4/#24).
            final sigRaw = frame['sig'];
            final sig2Raw = frame['sig2'];
            final tsRaw = frame['ts'];
            final hasSig2 = sig2Raw is String && sig2Raw.isNotEmpty;
            final hasSig = sigRaw is String && sigRaw.isNotEmpty;
            if (hasSig2 || hasSig) {
              transport._requireSignature = true;
              // [probe 2026-08-21] worker round-trip incl. queue-wait behind
              // prior verifies — the serialized-chain cost we're measuring.
              final vStart = DateTime.now();
              final verdictOk = await transport._verifyInboundEnvelope(
                ct,
                hasSig ? sigRaw : '',
                hasSig2 ? sig2Raw : null,
                tsRaw,
              );
              StreamProbe.instance.verified(
                DateTime.now().difference(vStart).inMicroseconds / 1000.0,
              );
              if (!verdictOk) {
                debugPrint('[ws-in] sig=INVALID DROPPED');
                return;
              }
              if (!transport._ratchetPersisted) {
                transport._ratchetPersisted = true;
                try {
                  transport._onPeerRatcheted?.call();
                } catch (_) {/* persistence hook is best-effort */}
              }
            } else if (transport._requireSignature) {
              debugPrint('[ws-in] sig=ABSENT-after-ratchet DROPPED');
              return;
            }
            if (senderRoom != null && senderRoom != transport._activeRoom) {
              // Plan 177 — to whoever waits for it, never to the main
              // queue: the active session must not see another room's
              // traffic.
              transport._handToAwaiter(senderRoom, bytes);
              return;
            }
            transport._queue.add(bytes);
            StreamProbe.instance.enqueued(arrivedAt, bytes.length);
            return;
          }
          // Control: top-level `type` only → presence stream.
          final ctrl = ControlInbound.tryFromJson(frame);
          if (ctrl != null && !transport._controlController.isClosed) {
            transport._controlController.add(ctrl);
            return;
          }
          // Anything else: unknown shape — drop silently.
          // unknown shape — drop silently
        } catch (e) {
          debugPrint('[ws-in] malformed DROPPED err=$e');
        }
    } // processFrame

    final sub = ws.stream.listen((raw) {
      // [probe 2026-08-21] WS delivery time — the H1 baseline. Captured in
      // the listen callback (NOT inside processFrame, which runs only after
      // the previous frame finished) so arrival reflects the socket, not the
      // serialized chain.
      final arrivedAt = DateTime.now();
      StreamProbe.instance.arrived(arrivedAt);
      // Augment review 2026-08-20 (2 findings on the 2026-08-16 parallel
      // dispatch) — frames are processed STRICTLY IN ARRIVAL ORDER again,
      // via a future chain:
      //   1. (security) The v2 ratchet (_piV2) flips only after a sig2
      //      VERIFY completes. With parallel dispatch, a dual-signed frame
      //      and a following relay-stripped v1 frame could both pass the
      //      _piV2 check before the former's await returned — reopening
      //      downgrade stripping after every reconnect. Serialization
      //      closes the window: frame N's decisions observe every effect
      //      of frames 1..N-1.
      //   2. (correctness) Async verification made _queue.add run in
      //      completion order, not arrival order — AgentChunk deltas could
      //      overtake their AgentDone and scramble persisted output.
      // The 2026-08-16 parallelism existed because per-frame Ed25519 ran
      // ON the UI isolate; that load now lives in the Ed25519Worker
      // isolate, so the chain only ever awaits cheap worker round-trips
      // and the UI thread stays responsive.
      frameChain = frameChain.then((_) => processFrame(raw, arrivedAt)).catchError(
        (Object e) {
          // processFrame already handles its own errors; this guards the
          // chain itself so one bad frame can't wedge the queue.
          debugPrint('[ws-in] chain error $e');
        },
      );
    },
      onError: (e) {
        if (!challengeCompleter.isCompleted) challengeCompleter.completeError(e);
        transport._queue.error(e);
        transport._resolveAwaiting();
      },
      onDone: () {
        if (!challengeCompleter.isCompleted) {
          challengeCompleter.completeError(const WsTransportError('WS closed during auth'));
        }
        transport._queue.close();
        transport._resolveAwaiting();
        if (!transport._controlController.isClosed) {
          transport._controlController.close();
        }
      },
    );

    try {
      // 1. Hello (standard base64 — matches relay registry format).
      // Plan 17: app is a client (no cwd) and always announces itself
      // on the canonical 'main' room. Pi-side hellos include their own
      // room_id (one per cwd) AND room_meta; that's not our concern here.
      final pub = await ed25519Key.extractPublicKey();
      ws.sink.add(jsonEncode({
        'type': 'hello',
        'pubkey': base64.encode(pub.bytes),
        'room_id': 'main',
      }));

      // 2. Challenge
      final ch = await challengeCompleter.future;
      if (ch['type'] != 'challenge') {
        throw WsTransportError('Expected challenge, got ${ch['type']}');
      }
      final nonce = _b64Decode(ch['nonce'] as String);

      // Plan 115 — the relay may advertise its local LAN IPv4 candidates
      // (`lan: ["http://192.168.1.10:3000", ...]`) so the app can bypass
      // Tailscale on the home VLAN. Old relays omit the field → empty
      // list, which is a no-op for the caller. Captured here (the only
      // place the raw challenge frame is visible) and surfaced via
      // [advertisedLanUrls] for the connection factory to persist.
      final lanRaw = ch['lan'];
      if (lanRaw is List) {
        transport._advertisedLanUrls = lanRaw
            .whereType<String>()
            .where((s) => s.isNotEmpty)
            .toList(growable: false);
      }

      // 3. Auth
      final sig = await Ed25519().sign(nonce, keyPair: ed25519Key);
      ws.sink.add(jsonEncode({
        'type': 'auth',
        'sig': base64.encode(sig.bytes),
      }));
      authDone = true;

      transport._peerPubkey = _normalizeToStandard(peerPubkey);
      transport._ownPubkeyB64 = base64.encode(pub.bytes);
      transport._ed25519Key = ed25519Key;
      try {
        final kpData = await ed25519Key.extract();
        transport._seedBytes = Uint8List.fromList(kpData.bytes);
      } catch (_) {
        // No seed → send() falls back to inline signing (slower, still correct).
      }
      transport._relayUrl = relayUrl;
      transport._requireSignature = peerSigningRequired;
      transport._onPeerRatcheted = onPeerRatcheted;
      transport._sub = sub;
      return transport;
    } catch (e) {
      await sub.cancel();
      await ws.sink.close();
      rethrow;
    }
  }

  String _peerPubkey = '';

  /// This device's OWN pubkey (standard base64) — the v2 `dest` binding for
  /// INBOUND verification. The Pi signs Pi→app frames with dest = the APP's
  /// pubkey (the recipient), so that is what must go into the hashed bytes.
  /// (Bug 2026-08-20: verification hashed `_peerPubkey` — the PI's key — so
  /// every inbound v2 frame failed and `pair_ok` was dropped: the phone
  /// showed "Pairing timed out" while the Pi logged "Paired".)
  String _ownPubkeyB64 = '';

  /// Ed25519 seed bytes for the device key — lets the background worker
  /// (Ed25519Worker) sign without re-extracting per frame (perf 2026-08-20:
  /// pure-Dart sign/verify on the UI isolate caused 550ms+ jank frames).
  Uint8List? _seedBytes;
  StreamSubscription? _sub;

  /// Plan 115 — LAN candidate URLs the relay advertised in its challenge
  /// frame (empty when the relay is older than plan 115 or has no usable
  /// LAN address). Populated during [connect]; read by the connection
  /// factory to persist into `Preferences.lanEndpoints`.
  List<String> _advertisedLanUrls = const [];
  List<String> get advertisedLanUrls => _advertisedLanUrls;

  /// Active target room on the Pi side. Plan 17: set via
  /// `setActiveRoom`, defaults to 'main' when unset. The outer envelope
  /// embeds this so the Pi can route the inner message to the right
  /// per-cwd session.
  String _activeRoom = 'main';

  /// Override the destination room (Pi side). The app remains on the
  /// 'main' room itself (that's what we sent in `hello.room_id`).
  void setActiveRoom(String room) {
    if (room == _activeRoom) {
      return;
    }
    _activeRoom = room;
  }

  /// [room] overrides the destination room for this one frame (plan 177).
  /// Unset, the frame goes to the active room as before.
  @override
  Future<void> send(Uint8List data, {String? room}) async {
    final ct = base64.encode(data);
    // Security fix 2026-08 (dual-sign, PR #25 review #1) + perf 2026-08-20:
    // both signatures are produced by the BACKGROUND Ed25519 worker — the
    // pure-Dart implementation on the UI isolate cost 2× scalar-mults per
    // outbound frame and froze the UI during bursts. Falls back to inline
    // signing only if the worker is unavailable (spawn failure).
    final ts = DateTime.now().millisecondsSinceEpoch;
    final v1Bytes = utf8.encode('$kInnerSigDomain$ct');
    final v2Bytes = utf8.encode('$kInnerSigDomainV2$_peerPubkey\n$ts\n$ct');
    final sigV1 = await _sign(v1Bytes);
    final sigV2 = await _sign(v2Bytes);
    _ws.sink.add(jsonEncode({
      'peer': _peerPubkey,
      'room': room ?? _activeRoom,
      'ct': ct,
      'sig': base64.encode(sigV1),
      'sig2': base64.encode(sigV2),
      'ts': ts,
    }));
  }

  @override
  Future<void> sendToRoom(String roomId, Uint8List data) =>
      send(data, room: roomId);

  @override
  Future<Uint8List?> awaitRoomFrame(
    String roomId,
    String marker,
    Duration timeout,
  ) async {
    // Registered before the first await: a caller that sends right after
    // this returns cannot miss the reply.
    final completer = Completer<Uint8List?>();
    _awaitedRooms[marker] = roomId;
    _awaitedFrames[marker] = completer;
    try {
      return await completer.future.timeout(timeout, onTimeout: () => null);
    } finally {
      _awaitedRooms.remove(marker);
      _awaitedFrames.remove(marker);
    }
  }

  @override
  void cancelRoomFrame(String marker) {
    _awaitedRooms.remove(marker);
    final completer = _awaitedFrames.remove(marker);
    if (completer != null && !completer.isCompleted) completer.complete(null);
  }

  /// Gives a verified frame to the awaiter in [room] whose marker it
  /// carries. Markers are UUIDs, so at most one matches.
  void _handToAwaiter(String room, Uint8List bytes) {
    for (final marker in _awaitedRooms.keys.toList()) {
      if (_awaitedRooms[marker] != room) continue;
      if (!frameIsAwaited(room, bytes, {marker: room})) continue;
      _awaitedRooms.remove(marker);
      final completer = _awaitedFrames.remove(marker);
      if (completer != null && !completer.isCompleted) {
        completer.complete(bytes);
      }
      return;
    }
  }

  /// A closing transport answers nobody: waiters get null instead of
  /// hanging until their timeout.
  void _resolveAwaiting() {
    final waiters = _awaitedFrames.values.toList();
    _awaitedRooms.clear();
    _awaitedFrames.clear();
    for (final waiter in waiters) {
      if (!waiter.isCompleted) waiter.complete(null);
    }
  }

  /// Signs on the worker when the seed is available; inline otherwise.
  Future<Uint8List> _sign(List<int> data) async {
    final seed = _seedBytes;
    if (seed != null) {
      try {
        return await Ed25519Worker.instance.sign(seed, data);
      } catch (_) {
        // Worker unavailable — fall through to inline (UI-isolate) signing.
      }
    }
    final sig = await Ed25519().sign(data, keyPair: _ed25519Key);
    return Uint8List.fromList(sig.bytes);
  }

  /// Verify via the background worker, inline fallback.
  Future<bool> _workerVerify(Uint8List publicKey, Uint8List data, Uint8List signature) async {
    try {
      return await Ed25519Worker.instance.verify(publicKey, data, signature);
    } catch (_) {
      try {
        return await Ed25519().verify(
          data,
          signature: Signature(
            signature,
            publicKey: SimplePublicKey(publicKey, type: KeyPairType.ed25519),
          ),
        );
      } catch (_) {
        return false;
      }
    }
  }

  /// True once the paired Pi demonstrated v2 (a verified `sig2`). v1-only
  /// frames from such a peer are a relay downgrade strip → dropped.
  bool _piV2 = false;

  /// Dual-sig inbound verification — delegates to [verifyInboundInnerSig]
  /// (pure, unit-tested in `inner_sig_test.dart`). The v2 `dest` is OUR OWN
  /// pubkey: the Pi signs Pi→app frames with dest = the RECIPIENT's key.
  /// (Bug 2026-08-20: this hashed `_peerPubkey` — the PI's key — so every
  /// inbound v2 frame failed and `pair_ok` was dropped: the phone showed
  /// "Pairing timed out" while the Pi logged "Paired".)
  Future<bool> _verifyInboundEnvelope(
    String ct,
    String sigB64,
    String? sig2B64,
    Object? tsRaw,
  ) async {
    final verdict = await verifyInboundInnerSig(
      senderPubkeyB64: _peerPubkey,
      ownPubkeyB64: _ownPubkeyB64,
      ct: ct,
      sigB64: sigB64,
      sig2B64: sig2B64,
      tsRaw: tsRaw,
      senderV2Capable: _piV2,
      verifyFn: _workerVerify,
    );
    if (verdict.v2Verified) _piV2 = true;
    return verdict.ok;
  }

  /// Security fix 2026-08 (H2) — true when this transport is confidential:
  /// `wss://`/`https://` (TLS) or a loopback host (nothing to sniff off-path).
  /// Drives the persistent insecure-transport banner on Home.
  @override
  bool get isTransportSecure => relayTransportIsSecure(_relayUrl);

  @override
  Future<Uint8List> receive() => _queue.next();

  // ---- IControlLink --------------------------------------------------------

  @override
  Stream<ControlInbound> get controlFrames => _controlController.stream;

  @override
  void sendControl(Map<String, dynamic> json) {
    _ws.sink.add(jsonEncode(json));
  }

  // -------------------------------------------------------------------------

  @override
  Future<void> close() async {
    // Close the socket first: cancelling the subscription can wait for the
    // underlying stream teardown, which may itself depend on this close.
    try {
      await _ws.sink.close();
    } catch (_) {
      // Best effort: still release the local subscription and controllers.
    }
    await _sub?.cancel();
    _queue.close();
    _resolveAwaiting();
    if (!_controlController.isClosed) await _controlController.close();
  }
}

// ---------------------------------------------------------------------------

/// Plan 177 — whether an inbound frame for a room other than the active
/// one is wanted: only while a caller waits in that room for a marker the
/// payload contains.
///
/// Pure, so the rule is tested without a socket. [awaitedRooms] maps each
/// marker to the room it is waited in.
bool frameIsAwaited(
  String room,
  Uint8List payload,
  Map<String, String> awaitedRooms,
) {
  if (awaitedRooms.isEmpty) return false;
  String? text;
  for (final entry in awaitedRooms.entries) {
    if (entry.value != room) continue;
    // Decoded once per frame at most, and only for a room somebody waits in.
    text ??= utf8.decode(payload, allowMalformed: true);
    if (text.contains(entry.key)) return true;
  }
  return false;
}

class _MsgQueue {
  final _buf = <Uint8List>[];
  final _waiters = <Completer<Uint8List>>[];
  bool _closed = false;

  void add(Uint8List msg) {
    if (_waiters.isNotEmpty) {
      _waiters.removeAt(0).complete(msg);
    } else if (!_closed) {
      _buf.add(msg);
    }
  }

  void error(Object e) {
    for (final w in _waiters) {
      w.completeError(e);
    }
    _waiters.clear();
    _closed = true;
  }

  void close() {
    for (final w in _waiters) {
      w.completeError(const WsTransportError('transport closed'));
    }
    _waiters.clear();
    _closed = true;
  }

  Future<Uint8List> next() {
    if (_closed) return Future.error(const WsTransportError('transport closed'));
    if (_buf.isNotEmpty) return Future.value(_buf.removeAt(0));
    final c = Completer<Uint8List>();
    _waiters.add(c);
    return c.future;
  }
}

// Decodes standard or url-safe base64 (pads defensively).
Uint8List _b64Decode(String s) {
  final pad = (4 - s.length % 4) % 4;
  final padded = s + '=' * pad;
  try {
    return base64.decode(padded);
  } on FormatException {
    return base64Url.decode(padded);
  }
}

// Relay registry uses standard base64 (from each peer's hello). QR/storage
// may carry url-safe encoding — re-encode to standard so the relay matches.
String _normalizeToStandard(String pubkey) {
  try {
    final pad = (4 - pubkey.length % 4) % 4;
    final bytes = base64Url.decode(pubkey + '=' * pad);
    return base64.encode(bytes);
  } catch (_) {
    return pubkey;
  }
}
