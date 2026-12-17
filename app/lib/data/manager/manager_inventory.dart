/// Plan 177 — the live list of orchestrators the front desk can route to.
///
/// Routing needs every room it could send to, and whether a real agent
/// holds that room right now. Peers come and go, so the list is read fresh
/// on every use and never stored.
library;

import 'dart:async';

import 'package:app/data/manager/s1_router.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/domain/contracts/service.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart';

/// Where ManagerService gets its route targets.
abstract class InventorySource {
  /// Every routable room right now.
  Future<List<RouteTarget>> current();

  /// Fires when a room may have appeared, gone dark or come back.
  Stream<void> get changes;

  /// The device the app's one live connection is bound to, or null when
  /// offline. One socket reaches only that device's rooms, so the ledger
  /// and delivery both need to know it (plan 177).
  String? get connectedPeerEpk => null;
}

/// Pure core of the inventory, so the rules below are testable without a
/// relay.
///
/// * The device room (the PC's control channel, kDeviceRoom) is not a
///   session and is never a target.
/// * A room is live only when [isLive] says so. ConnectionManager's
///   isRoomRealLive is the intended source: a keeper mirror announces and
///   serves history, but nobody there would do the work.
/// * A dark room stays in the list. Delegating to it queues the row
///   instead of refusing.
List<RouteTarget> routeTargetsFor({
  required Iterable<String> epks,
  required List<RoomInfo> Function(String epk) roomsFor,
  required bool Function(String epk, String roomId) isLive,
  String? Function(String epk)? peerName,
}) {
  final out = <RouteTarget>[];
  final seen = <String>{};
  for (final epk in epks) {
    for (final room in roomsFor(epk)) {
      if (room.roomId == kDeviceRoom) continue;
      if (!seen.add('$epk:${room.roomId}')) continue;
      out.add(
        RouteTarget(
          epk: epk,
          roomId: room.roomId,
          label: _label(room),
          peer: peerName?.call(epk),
          repoPath: room.cwd,
          repository: room.git?.repository,
          branch: room.git?.branch,
          live: isLive(epk, room.roomId),
        ),
      );
    }
  }
  return out;
}

/// What a card calls this room: its own name, else its folder, else the id.
String _label(RoomInfo room) {
  final name = room.name?.trim();
  if (name != null && name.isNotEmpty) return name;
  final folder = _folder(room.cwd);
  if (folder != null) return folder;
  return room.roomId;
}

String? _folder(String? cwd) {
  if (cwd == null) return null;
  final parts = cwd
      .replaceAll('\\', '/')
      .split('/')
      .where((s) => s.isNotEmpty);
  return parts.isEmpty ? null : parts.last;
}

/// Reads the inventory from the app's own state: the paired peers' rooms
/// as ConnectionManager knows them (its canonical set: cached plus
/// currently announced) and its live-room set.
class PeerInventorySource extends Service implements InventorySource {
  PeerInventorySource(this._conn, this._storage) {
    _storage.addListener(_notify);
    _roomsSub = _conn.roomsStream.listen((_) => _notify());
    _presenceSub = _conn.presenceStream.listen((_) => _notify());
  }

  final ConnectionManager _conn;
  final PairingStorage _storage;
  final _changes = StreamController<void>.broadcast();
  late final StreamSubscription<Map<String, List<RoomInfo>>> _roomsSub;
  late final StreamSubscription<Map<String, PresenceState>> _presenceSub;

  @override
  Future<List<RouteTarget>> current() async {
    final peers = await _storage.listPeers();
    final names = <String, String>{
      for (final p in peers) p.remoteEpk: p.nickname ?? p.sessionName,
    };
    return routeTargetsFor(
      epks: peers.map((p) => p.remoteEpk),
      roomsFor: _conn.roomsFor,
      isLive: _conn.isRoomRealLive,
      peerName: (epk) => names[epk],
    );
  }

  @override
  Stream<void> get changes => _changes.stream;

  @override
  String? get connectedPeerEpk {
    if (_conn.status is! StatusOnline) return null;
    return _conn.activePeer?.remoteEpk;
  }

  void _notify() {
    if (_changes.hasListener) _changes.add(null);
  }

  @override
  void dispose() {
    _storage.removeListener(_notify);
    _roomsSub.cancel();
    _presenceSub.cancel();
    _changes.close();
    super.dispose();
  }
}
