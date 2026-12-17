// Plan 177 — which rooms the front desk may route to. The pure core is
// tested with plain closures; PeerInventorySource only wires it to
// ConnectionManager and PairingStorage.
import 'package:app/data/manager/manager_inventory.dart';
import 'package:app/data/manager/s1_router.dart';
import 'package:app/protocol/protocol.dart';
import 'package:flutter_test/flutter_test.dart';

const _relay = RoomInfo(
  roomId: 'relay',
  startedAt: 1,
  name: 'relay work',
  cwd: '/srv/pi/relay',
  git: GitStatus(branch: 'main', repository: 'pungggi/remote_pi'),
);
const _app = RoomInfo(roomId: 'app', startedAt: 2, cwd: '/srv/pi/app');
const _bare = RoomInfo(roomId: 'main', startedAt: 3);
const _device = RoomInfo(roomId: kDeviceRoom, startedAt: 4, name: 'device');

List<RouteTarget> _build({
  List<RoomInfo> rooms = const [_relay, _app, _bare, _device],
  bool Function(String epk, String roomId)? isLive,
  String? Function(String epk)? peerName,
}) => routeTargetsFor(
  epks: const ['pc'],
  roomsFor: (_) => rooms,
  isLive: isLive ?? (_, _) => false,
  peerName: peerName,
);

void main() {
  test('the device room is a control channel, never a target', () {
    expect(_build().map((t) => t.roomId), ['relay', 'app', 'main']);
  });

  test('a card label is the room name, else its folder, else the id', () {
    final byId = {for (final t in _build()) t.roomId: t};
    expect(byId['relay']?.label, 'relay work');
    expect(byId['app']?.label, 'app');
    expect(byId['main']?.label, 'main');
  });

  test('live is the caller’s say-so; a dark room stays routable', () {
    final targets = _build(isLive: (epk, roomId) => roomId == 'relay');
    final byId = {for (final t in targets) t.roomId: t};
    expect(byId['relay']?.live, isTrue);
    expect(byId['app']?.live, isFalse);
    // Not live is not "gone": the row waits in the queue instead.
    expect(byId['app'], isNotNull);
  });

  test('git state rides along: repository, branch and cwd', () {
    final relay = _build().first;
    expect(relay.repoPath, '/srv/pi/relay');
    expect(relay.repository, 'pungggi/remote_pi');
    expect(relay.branch, 'main');
    expect(relay.toJson()['repository'], 'pungggi/remote_pi');
  });

  test('the peer’s name rides along for cards', () {
    final t = _build(peerName: (epk) => epk == 'pc' ? 'work-pc' : null).first;
    expect(t.peer, 'work-pc');
  });

  test('a room listed under two epks is two targets; twice under one is one', () {
    final targets = routeTargetsFor(
      epks: const ['pc', 'laptop', 'pc'],
      roomsFor: (_) => const [_relay, _relay],
      isLive: (_, _) => false,
    );
    expect(targets, hasLength(2));
    expect(targets.map((t) => t.epk), ['pc', 'laptop']);
  });

  group('what the router can call a room', () {
    test('the room name, the folder and the repository slug all name it', () {
      final targets = [_build().first];
      for (final text in [
        'tell relay work to ship it',
        'tell relay to ship it',
        'tell remote_pi to ship it',
      ]) {
        expect(route(text, targets).intent, ManagerIntent.delegate, reason: text);
        expect(route(text, targets).target, targets.single, reason: text);
      }
    });

    test('a room id is not a name: "main" does not make a sentence ambiguous',
        () {
      // Before this rule, "refactor the main window" matched every room
      // whose id is main and the sentence escalated as ambiguous.
      final targets = [
        const RouteTarget(epk: 'pc', roomId: 'main', label: 'auth'),
        const RouteTarget(epk: 'pc', roomId: 'relay', label: 'relay'),
      ];
      final d = route('tell relay to refactor the main window', targets);
      expect(d.intent, ManagerIntent.delegate);
      expect(d.target?.roomId, 'relay');
    });

    test('a one-character label is too short to be a name', () {
      const targets = [RouteTarget(epk: 'pc', roomId: 'a', label: 'a')];
      expect(route('tell a to stop', targets).intent, ManagerIntent.delegate);
      // "a" inside an ordinary sentence is not a mention.
      expect(
        route('have a look at the failing build', targets).intent,
        ManagerIntent.escalate,
      );
    });
  });
}
