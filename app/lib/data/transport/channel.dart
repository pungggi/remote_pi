import 'dart:typed_data';

import 'package:app/protocol/protocol.dart';

/// Abstract channel — testable interface over [PlainPeerChannel].
abstract class IChannel {
  Stream<ServerMessage> get serverMessages;
  Future<void> send(ClientMessage msg);
  Future<void> close();
}

/// Optional capability mixed into a channel that also speaks raw relay
/// control frames (subscribe_presence, peer_online, etc — see plano 12).
/// ConnectionManager does an `is IControlLink` cast to drive presence;
/// channels that don't implement it simply skip the subsystem.
abstract class IControlLink {
  Stream<ControlInbound> get controlFrames;
  void sendControl(Map<String, dynamic> json);
}

/// Optional capability — the channel's transport knows whether the
/// connection is confidentiality-protected (`wss://`/`https://` or a
/// loopback host). Security fix 2026-08 (H2): drives the persistent
/// insecure-transport banner on Home. Non-WS transports (tests, in-memory
/// pipes) don't implement it and default to secure via the forwarding in
/// `PlainPeerChannel`.
abstract class ITransportSecurityInfo {
  bool get isTransportSecure;
}

/// Optional capability (plan 177, delivery): a transport that can reach a
/// room other than the active one WITHOUT moving the active session.
///
/// One socket is bound to one paired device (the handshake names the peer
/// and every envelope carries it), so "another room" means another room
/// of that same device. Production: WsTransport. In-memory test transports
/// do not implement it, and reaching another room is then impossible.
abstract class RoomWire {
  /// Send [data] to [roomId] on this connection's device. The active room
  /// is not touched.
  Future<void> sendToRoom(String roomId, Uint8List data);

  /// Resolves with the first VERIFIED frame the device sends for [roomId]
  /// whose payload contains [marker]; with null after [timeout] or when
  /// the connection closes.
  ///
  /// The transport otherwise drops such frames at the door. While a
  /// caller waits here it keeps the ones that mention [marker], and only
  /// those, and runs them through the same signature check as any other.
  /// The result is the raw payload: one JSON ServerMessage line.
  Future<Uint8List?> awaitRoomFrame(
    String roomId,
    String marker,
    Duration timeout,
  );

  /// Forget a wait that is no longer needed, for example because the send
  /// it belonged to never left. Resolves it with null.
  void cancelRoomFrame(String marker);
}

/// Optional capability: a channel over a [RoomWire]. See it for the
/// semantics and the one-device limit.
abstract class IRoomChannel {
  Future<void> sendToRoom(String roomId, ClientMessage msg);

  Future<Uint8List?> awaitRoomFrame(
    String roomId,
    String marker,
    Duration timeout,
  );

  void cancelRoomFrame(String marker);
}
