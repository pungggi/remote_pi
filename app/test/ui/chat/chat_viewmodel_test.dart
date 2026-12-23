// Plan/31 â€” ChatViewModel is a thin composer over the SSOT. A message written
// to the DB (via the channel â†’ SyncService) must surface in ChatState.

import 'dart:async';
import 'dart:io';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/preferences/preferences.dart';
import 'package:app/data/repositories/session_read_repository.dart';
import 'package:app/data/sync/sync_service.dart';
import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/domain/session_state.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/ui/chat/states/chat_state.dart';
import 'package:app/ui/chat/viewmodels/chat_viewmodel.dart';
import 'package:flutter/widgets.dart' show AppLifecycleState;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive/hive.dart';

class _FakeChannel implements IChannel, IControlLink {
  final _ctrl = StreamController<ServerMessage>.broadcast();
  final _control = StreamController<ControlInbound>.broadcast();
  final List<ClientMessage> sent = [];
  @override
  Stream<ServerMessage> get serverMessages => _ctrl.stream;
  @override
  Stream<ControlInbound> get controlFrames => _control.stream;
  @override
  void sendControl(Map<String, dynamic> json) {}
  @override
  Future<void> send(ClientMessage msg) async => sent.add(msg);
  @override
  Future<void> close() async {
    await _ctrl.close();
    await _control.close();
  }

  void push(ServerMessage m) => _ctrl.add(m);
  void pushControl(ControlInbound m) => _control.add(m);
}

class _FakeSecureStorage implements FlutterSecureStorage {
  final Map<String, String> _s = {};
  @override
  Future<String?> read({
    required String key,
    IOSOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    MacOsOptions? mOptions,
    WindowsOptions? wOptions,
  }) async => _s[key];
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
      _s.remove(key);
    } else {
      _s[key] = value;
    }
  }

  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

const _peer = PeerRecord(
  remoteEpk: 'epk_chat',
  sessionName: 'Pi',
  relayUrl: 'ws://localhost',
  pairedAt: '2026-01-01T00:00:00Z',
);

class _FakeStorage extends PairingStorage {
  @override
  Future<List<PeerRecord>> listPeers() async => const [_peer];
  @override
  Future<PeerRecord?> loadPeer(String epk) async =>
      epk == _peer.remoteEpk ? _peer : null;
  @override
  Future<void> savePeer(PeerRecord r) async {}

  // In-memory rooms so a RoomAnnounced landing on the real ConnectionManager
  // (_persistRoomsForPeer) never touches flutter_secure_storage.
  final Map<String, List<PersistedRoom>> _rooms = {};
  @override
  Future<void> saveRooms(String epk, List<PersistedRoom> rooms) async =>
      _rooms[epk] = rooms;
  @override
  Future<List<PersistedRoom>> loadRooms(String epk) async =>
      _rooms[epk] ?? const [];
  @override
  Future<void> deleteRooms(String epk) async => _rooms.remove(epk);
}

/// A slow machine. Every `await` of the chat's bootstrap is I/O on a device,
/// and a loaded CI runner makes it slower still (plan/189 review, item 12).
class _SlowStorage extends _FakeStorage {
  @override
  Future<PeerRecord?> loadPeer(String epk) async {
    await Future<void>.delayed(const Duration(milliseconds: 300));
    return super.loadPeer(epk);
  }
}

/// Waits until [condition] holds (5 ms steps, 5 s limit). A fixed sleep
/// cannot know when the writer's serial chain, which is Hive I/O, has caught
/// up: on a slow runner it looked too early.
Future<void> _until(
  bool Function() condition, {
  String? reason,
}) async {
  final deadline = DateTime.now().add(const Duration(seconds: 5));
  while (!condition()) {
    if (DateTime.now().isAfter(deadline)) {
      fail('not met within 5s: ${reason ?? 'condition'}');
    }
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
}

late Directory _dir;

void main() {
  setUpAll(() async {
    _dir = Directory.systemTemp.createTempSync('rp_v2_chatvm_');
    await LocalBoxes.initForTest(_dir.path);
  });
  tearDownAll(() async {
    await Hive.close();
    await _dir.delete(recursive: true);
  });

  test('a message written to the DB surfaces in ChatState', () async {
    final ch = _FakeChannel();
    final storage = _FakeStorage();
    final conn = ConnectionManager(
      factory: (_, _) async => ch,
      storage: storage,
    );
    final boxes = LocalBoxes();
    final sync = SyncService(conn, boxes);
    final read = SessionReadRepository(boxes);
    final prefs = Preferences(_FakeSecureStorage());
    await prefs.setSelectedPeerEpk(_peer.remoteEpk);
    await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

    conn.adopt(ch, _peer);
    await Future<void>.delayed(const Duration(milliseconds: 30));

    final vm = ChatViewModel(read, sync, conn, prefs, storage);
    await Future<void>.delayed(const Duration(milliseconds: 50));

    // The Pi rebroadcasts a user message â†’ SyncService writes a row â†’
    // SessionReadRepository emits â†’ ChatViewModel recomposes.
    ch.push(UserInput(id: 'u1', text: 'hello from db'));
    await Future<void>.delayed(const Duration(milliseconds: 50));

    final state = vm.state;
    expect(state, isA<ChatReady>());
    final messages = (state as ChatReady).messages;
    expect(
      messages.whereType<UserMsg>().map((m) => m.text),
      contains('hello from db'),
    );

    // BUG fix (smoke): the chat "working" pill must be on for the whole turn,
    // not just the token-streaming window â€” and the composer locks + the send
    // button becomes "stop" (cancelTargetId points at the in-flight turn).
    expect(vm.isWorking, isTrue, reason: 'turn started â†’ working');
    expect(vm.cancelTargetId, 'u1', reason: 'stop button cancels this turn');
    ch.push(AgentDone(inReplyTo: 'u1'));
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(vm.isWorking, isFalse, reason: 'agent_done â†’ idle');
    expect(vm.cancelTargetId, isNull, reason: 'no turn to cancel when idle');

    vm.dispose();
    sync.dispose();
    conn.dispose();
  });

  test(
    'cancelled clears the stop state without deleting the user row',
    () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
      );
      final boxes = LocalBoxes();
      final msgBox = await boxes.msgsBox(_peer.remoteEpk, 'main');
      await msgBox.clear();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      ch.push(UserInput(id: 'cancel-u1', text: 'please stop'));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      ch.push(AgentChunk(inReplyTo: 'cancel-u1', delta: 'partial'));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(vm.isWorking, isTrue);
      expect(vm.cancelTargetId, 'cancel-u1');
      expect((vm.state as ChatReady).streaming, isNotNull);

      ch.push(Cancelled(inReplyTo: 'cancel-1', targetId: 'cancel-u1'));
      await Future<void>.delayed(const Duration(milliseconds: 50));

      final state = vm.state as ChatReady;
      expect(vm.isWorking, isFalse);
      expect(vm.cancelTargetId, isNull);
      expect(state.streaming, isNull);
      expect(
        state.messages.whereType<UserMsg>().map((m) => m.text),
        contains('please stop'),
      );
      expect(
        state.messages.whereType<UserMsg>().single.status,
        UserMsgStatus.confirmed,
      );

      vm.dispose();
      sync.dispose();
      conn.dispose();
    },
  );

  test(
    'plan/134: a waiting_for_input flip recomposes ChatReady (pill repaint) without touching working',
    () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
        emitDebounce: Duration.zero,
      );
      final boxes = LocalBoxes();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

      conn.adopt(ch, _peer);
      // Cache the room so the meta patch has a place to land (mirrors the
      // relay announcing the room before any meta flows).
      ch.pushControl(const RoomAnnounced(
        peer: 'epk_chat',
        roomId: 'main',
        startedAt: 1,
      ));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      expect(vm.isWaitingForInput, isFalse, reason: 'idle before the prompt');
      final before = vm.state;

      // Blocking prompt opens â€” relay broadcasts waiting_for_input=true.
      ch.pushControl(const RoomMetaUpdated(
        peer: 'epk_chat',
        roomId: 'main',
        waitingForInput: true,
        hasModel: false,
        hasThinking: false,
      ));
      await Future<void>.delayed(const Duration(milliseconds: 50));

      expect(vm.isWaitingForInput, isTrue);
      expect(vm.isWorking, isFalse,
          reason: 'waiting is independent of working (no turn in flight)');
      // THE regression guard: the pill/composer read the VM getter, so a
      // pure waiting flip MUST produce a different ChatReady or
      // ViewModel.emit skips notifyListeners and the UI never repaints.
      final during = vm.state;
      expect(during, isNot(before),
          reason: 'ChatReady identity must include isWaitingForInput');
      expect((during as ChatReady).isWaitingForInput, isTrue);

      // Prompt answered â€” flag clears and the state recomposes again.
      ch.pushControl(const RoomMetaUpdated(
        peer: 'epk_chat',
        roomId: 'main',
        waitingForInput: false,
        hasModel: false,
        hasThinking: false,
      ));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(vm.isWaitingForInput, isFalse);
      expect(vm.state, isNot(during));

      vm.dispose();
      sync.dispose();
      conn.dispose();
    },
  );

  test(
    'working send uses steer behavior and preserves current target',
    () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
      );
      final boxes = LocalBoxes();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      ch.push(UserInput(id: 'u1', text: 'primary'));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(vm.isWorking, isTrue, reason: 'set up an active turn');
      final originalTarget = vm.cancelTargetId;
      expect(originalTarget, 'u1');

      await vm.sendMessage('steer follow-up');
      await Future<void>.delayed(const Duration(milliseconds: 20));

      final sent = ch.sent.whereType<UserMessage>().lastWhere(
        (m) => m.text == 'steer follow-up',
      );
      expect(sent.streamingBehavior, UserMessageStreamingBehavior.steer);
      expect(vm.cancelTargetId, equals(originalTarget));

      vm.dispose();
      sync.dispose();
      conn.dispose();
    },
  );

  test(
    'plan/127: explicit followUp behavior is passed through and preserves target',
    () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
      );
      final boxes = LocalBoxes();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      ch.push(UserInput(id: 'u1', text: 'primary'));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(vm.isWorking, isTrue);
      final originalTarget = vm.cancelTargetId;

      await vm.sendMessage(
        'then run tests',
        streamingBehavior: UserMessageStreamingBehavior.followUp,
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));

      final sent = ch.sent.whereType<UserMessage>().lastWhere(
        (m) => m.text == 'then run tests',
      );
      expect(sent.streamingBehavior, UserMessageStreamingBehavior.followUp);
      expect(vm.cancelTargetId, equals(originalTarget));

      vm.dispose();
      sync.dispose();
      conn.dispose();
    },
  );

  test('queued state and commands roundtrip through ChatViewModel', () async {
    final ch = _FakeChannel();
    final storage = _FakeStorage();
    final conn = ConnectionManager(
      factory: (_, _) async => ch,
      storage: storage,
    );
    final boxes = LocalBoxes();
    final sync = SyncService(conn, boxes);
    final read = SessionReadRepository(boxes);
    final prefs = Preferences(_FakeSecureStorage());
    await prefs.setSelectedPeerEpk(_peer.remoteEpk);
    await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

    conn.adopt(ch, _peer);
    await Future<void>.delayed(const Duration(milliseconds: 30));
    final vm = ChatViewModel(read, sync, conn, prefs, storage);
    await Future<void>.delayed(const Duration(milliseconds: 50));

    ch.push(
      QueuedMessageState(
        items: [
          QueuedMessageItem(
            id: 'q1',
            text: 'queued from pi',
            editable: true,
            createdAt: DateTime.fromMillisecondsSinceEpoch(123),
          ),
        ],
      ),
    );
    await Future<void>.delayed(const Duration(milliseconds: 50));

    final state = vm.state as ChatReady;
    expect(state.queuedMessages, hasLength(1));
    expect(state.queuedMessages.single.id, 'q1');
    expect(state.queuedMessages.single.text, 'queued from pi');
    expect(state.queuedText, 'queued from pi');

    vm.queueMessage(' next queued ');
    await Future<void>.delayed(const Duration(milliseconds: 20));
    final set = ch.sent.whereType<QueuedMessageSet>().last;
    expect(set.text, 'next queued');
    expect((vm.state as ChatReady).queuedMessages.map((q) => q.text), contains('next queued'));

    vm.clearQueuedMessage('q1');
    await Future<void>.delayed(const Duration(milliseconds: 20));
    final clear = ch.sent.whereType<QueuedMessageClear>().last;
    expect(clear.targetId, 'q1');
    expect(
      (vm.state as ChatReady).queuedMessages.map((q) => q.id),
      isNot(contains('q1')),
    );

    ch.push(QueuedMessageState());
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect((vm.state as ChatReady).queuedMessages, isEmpty);

    vm.dispose();
    sync.dispose();
    conn.dispose();
  });

  test(
    'an empty session reaches ChatReady with no messages â†’ the chat shows the '
    'default "Nothing here" placeholder (plan/32)',
    () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
      );
      final boxes = LocalBoxes();
      // The msgs box is shared across tests in this file (setUpAll) â€” start
      // this one from a clean slate so "empty session" really is empty.
      (await boxes.msgsBox(_peer.remoteEpk, 'main')).clear();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      final state = vm.state;
      expect(state, isA<ChatReady>());
      state as ChatReady;
      // Empty + nothing streaming â†’ _buildBody renders the default Pi-icon +
      // "Nothing here" placeholder (shown whenever the body is empty).
      expect(state.messages, isEmpty);
      expect(state.streaming, isNull);

      vm.dispose();
      sync.dispose();
      conn.dispose();
    },
  );

  test('working pill follows the relay per-room broadcast (same mechanism as '
      'Home) and the flip rebuilds the state (plan/32)', () async {
    final ch = _FakeChannel();
    final storage = _FakeStorage();
    final conn = ConnectionManager(
      factory: (_, _) async => ch,
      storage: storage,
      emitDebounce: Duration.zero,
    );
    final boxes = LocalBoxes();
    final sync = SyncService(conn, boxes);
    final read = SessionReadRepository(boxes);
    final prefs = Preferences(_FakeSecureStorage());
    await prefs.setSelectedPeerEpk(_peer.remoteEpk);
    await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

    conn.adopt(ch, _peer);
    await Future<void>.delayed(const Duration(milliseconds: 30));
    final vm = ChatViewModel(read, sync, conn, prefs, storage);
    await Future<void>.delayed(const Duration(milliseconds: 50));

    // Room comes online idle (no local turn started in THIS chat).
    ch.pushControl(
      const RoomAnnounced(peer: 'epk_chat', roomId: 'main', startedAt: 1),
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(vm.isWorking, isFalse);

    // The relay broadcasts meta.working=true for this room (turn_start) â€”
    // no local send/echo, purely the per-room signal that also drives Home.
    ch.pushControl(
      const RoomMetaUpdated(
        peer: 'epk_chat',
        roomId: 'main',
        working: true,
        hasModel: false,
        hasThinking: false,
      ),
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(
      vm.isWorking,
      isTrue,
      reason: 'relay per-room working drives the pill',
    );
    expect(
      (vm.state as ChatReady).isWorking,
      isTrue,
      reason: 'state carries isWorking so the flip rebuilds the UI',
    );
    expect(
      vm.cancelTargetId,
      'working',
      reason: 'compaction/room-meta working has no turn id but still cancels',
    );

    await vm.sendMessage('meta-only steer');
    await Future<void>.delayed(const Duration(milliseconds: 20));
    final sentSteer = ch.sent.whereType<UserMessage>().lastWhere(
      (m) => m.text == 'meta-only steer',
    );
    expect(sentSteer.streamingBehavior, UserMessageStreamingBehavior.steer);

    await vm.cancel(vm.cancelTargetId!);
    await Future<void>.delayed(const Duration(milliseconds: 20));
    final sentCancel = ch.sent.whereType<Cancel>().last;
    expect(sentCancel.targetId, 'working');

    // If the app sees agent_done but the relay's meta.working=false
    // broadcast is delayed/missed, the active chat must not stay stuck on
    // the stop button. The local channel observation clears the room flag.
    ch.push(AgentDone(inReplyTo: 'u1'));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(vm.isWorking, isFalse);
    expect((vm.state as ChatReady).isWorking, isFalse);

    // A later turn_end broadcast remains idempotent.
    ch.pushControl(
      const RoomMetaUpdated(
        peer: 'epk_chat',
        roomId: 'main',
        working: false,
        hasModel: false,
        hasThinking: false,
      ),
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(vm.isWorking, isFalse);
    expect((vm.state as ChatReady).isWorking, isFalse);

    vm.dispose();
    sync.dispose();
    conn.dispose();
  });

  test(
    'model_set â†’ room_meta_updated rebuilds ChatReady with the new model '
    '(UI bug: model was a side-channel, ChatReady.== skipped notifyListeners)',
    () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
        emitDebounce: Duration.zero,
      );
      final boxes = LocalBoxes();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      // Seed room with the OLD model (what the PC was running).
      ch.pushControl(
        const RoomAnnounced(
          peer: 'epk_chat',
          roomId: 'main',
          startedAt: 1,
          model: 'old-model',
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(
        (vm.state as ChatReady).model,
        'old-model',
        reason: 'state identity carries the seed model',
      );
      expect(vm.activeRoom?.model, 'old-model');

      // Pure model flip â€” nothing else in ChatReady changes. Pre-fix this
      // produced an equal ChatReady and ViewModel.emit skipped notifyListeners,
      // so the AppBar / composer kept showing old-model while the PC switched.
      ch.pushControl(
        const RoomMetaUpdated(
          peer: 'epk_chat',
          roomId: 'main',
          model: 'new-model',
          hasThinking: false,
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(
        vm.activeRoom?.model,
        'new-model',
        reason: 'ConnectionManager applied the room_meta patch',
      );
      expect(
        (vm.state as ChatReady).model,
        'new-model',
        reason: 'ChatReady.model is part of state identity â†’ rebuild fires',
      );

      // Same for a pure context-usage tick (plan/115 header gauge).
      ch.pushControl(
        const RoomMetaUpdated(
          peer: 'epk_chat',
          roomId: 'main',
          hasModel: false,
          hasThinking: false,
          contextUsage: ContextUsage(
            tokens: 12000,
            contextWindow: 200000,
            percent: 6,
          ),
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(
        (vm.state as ChatReady).contextUsage?.tokens,
        12000,
        reason: 'usage ticks must also rebuild the header',
      );
      // Model preserved across a usage-only patch.
      expect((vm.state as ChatReady).model, 'new-model');

      vm.dispose();
      sync.dispose();
      conn.dispose();
    },
  );

  group('Plan/137 â€” ask recovery card + route_error', () {
    test('waiting meta without a sheet shows the recovery card (after '
        'the anti-flash delay), and the arriving sheet hides it', () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
        emitDebounce: Duration.zero,
      );
      final boxes = LocalBoxes();
      final msgBox = await boxes.msgsBox(_peer.remoteEpk, 'main');
      await msgBox.clear();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      // Seed the room â€” meta updates for an unannounced room are ignored.
      ch.pushControl(
        const RoomAnnounced(peer: 'epk_chat', roomId: 'main', startedAt: 1),
      );
      await Future<void>.delayed(const Duration(milliseconds: 30));

      // Plan/145 â€” the 2026-10-21 incident: the ask_user turn starts and
      // BOTH the tool-start frame and the sheet frame die in one flap.
      // Only the durable waiting_for_input room meta survives â€” the card
      // must key off THAT, not off a ToolEvent row in the local DB.
      ch.push(UserInput(id: 'ask-u1', text: 'plan m6'));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      ch.pushControl(const RoomMetaUpdated(
        peer: 'epk_chat',
        roomId: 'main',
        hasModel: false,
        hasThinking: false,
        waitingForInput: true,
      ));
      await Future<void>.delayed(const Duration(milliseconds: 50));

      // Anti-flash window: not yet.
      expect((vm.state as ChatReady).askRecovery, isFalse,
          reason: 'the sheet frame may still be in flight');

      // After the delay the card appears â€” nothing else fires while the
      // agent is blocked in the tool.
      await Future<void>.delayed(const Duration(milliseconds: 3500));
      expect((vm.state as ChatReady).askRecovery, isTrue);

      // Retry path works: the sheet arriving (journal/bridge replay) hides it.
      ch.push(ExtensionUiRequest(
        id: 'tool:tc_ask1',
        method: ExtensionUiMethod.select,
        title: 'Direction',
        options: const ['Alpha', 'Beta'],
      ));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect((vm.state as ChatReady).askRecovery, isFalse,
          reason: 'open sheet is the answer path, no card needed');
      expect((vm.state as ChatReady).pendingUiRequest?.id, 'tool:tc_ask1');

      // The flow resolves AND the meta clears â†’ no card without a sheet.
      ch.push(ExtensionUiRequest(
        id: 'tool:tc_ask1',
        method: ExtensionUiMethod.notify,
      ));
      ch.pushControl(const RoomMetaUpdated(
        peer: 'epk_chat',
        roomId: 'main',
        hasModel: false,
        hasThinking: false,
        waitingForInput: false,
      ));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect((vm.state as ChatReady).askRecovery, isFalse);

      vm.dispose();
      sync.dispose();
      conn.dispose();
    }, timeout: const Timeout(Duration(seconds: 30)));

    test('no ToolEvent at all: a foreign ctx.ui prompt still surfaces the '
        'card (the screenshot deadlock)', () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
        emitDebounce: Duration.zero,
      );
      final boxes = LocalBoxes();
      final msgBox = await boxes.msgsBox(_peer.remoteEpk, 'main');
      await msgBox.clear();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      // Seed the room â€” meta updates for an unannounced room are ignored.
      ch.pushControl(
        const RoomAnnounced(peer: 'epk_chat', roomId: 'main', startedAt: 1),
      );
      await Future<void>.delayed(const Duration(milliseconds: 30));

      // NO ask_user ToolRequest ever arrives (both frames lost). Only the
      // durable meta says "waiting" â€” the old event-derived condition could
      // never fire here.
      ch.pushControl(const RoomMetaUpdated(
        peer: 'epk_chat',
        roomId: 'main',
        hasModel: false,
        hasThinking: false,
        waitingForInput: true,
      ));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect((vm.state as ChatReady).askRecovery, isFalse);
      await Future<void>.delayed(const Duration(milliseconds: 3500));
      expect((vm.state as ChatReady).askRecovery, isTrue,
          reason: 'waiting + no sheet + online is enough â€” no DB row needed');

      vm.dispose();
      sync.dispose();
      conn.dispose();
    }, timeout: const Timeout(Duration(seconds: 30)));

    test('a SECOND waiting window re-arms the recovery timer '
        '(PR #59 review #1)', () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
        emitDebounce: Duration.zero,
      );
      final boxes = LocalBoxes();
      final msgBox = await boxes.msgsBox(_peer.remoteEpk, 'main');
      await msgBox.clear();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      // Seed the room â€” meta updates for an unannounced room are ignored.
      ch.pushControl(
        const RoomAnnounced(peer: 'epk_chat', roomId: 'main', startedAt: 1),
      );
      await Future<void>.delayed(const Duration(milliseconds: 30));

      const metaWaiting = RoomMetaUpdated(
        peer: 'epk_chat',
        roomId: 'main',
        hasModel: false,
        hasThinking: false,
        waitingForInput: true,
      );
      const metaIdle = RoomMetaUpdated(
        peer: 'epk_chat',
        roomId: 'main',
        hasModel: false,
        hasThinking: false,
        waitingForInput: false,
      );

      // Window 1: waiting, no sheet â†’ card after the delay; then resolved.
      ch.pushControl(metaWaiting);
      await Future<void>.delayed(const Duration(milliseconds: 3500));
      expect((vm.state as ChatReady).askRecovery, isTrue,
          reason: 'first window armed and fired its timer');
      ch.pushControl(metaIdle);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect((vm.state as ChatReady).askRecovery, isFalse);

      // Window 2 with NO other state change in between: the one-shot timer
      // must re-arm. Pre-fix the slot stayed non-null after the first fire,
      // so nothing recomputed and the second card never appeared.
      ch.pushControl(metaWaiting);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect((vm.state as ChatReady).askRecovery, isFalse,
          reason: 'a fresh window re-arms the anti-flash debounce');
      await Future<void>.delayed(const Duration(milliseconds: 3500));
      expect((vm.state as ChatReady).askRecovery, isTrue,
          reason: 'second window must arm its own delayed recompute');

      vm.dispose();
      sync.dispose();
      conn.dispose();
    }, timeout: const Timeout(Duration(seconds: 40)));

    test('route_error for the active room clears the steering label and '
        'surfaces a warning row', () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
        emitDebounce: Duration.zero,
      );
      final boxes = LocalBoxes();
      final msgBox = await boxes.msgsBox(_peer.remoteEpk, 'main');
      await msgBox.clear();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: 'main');

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      // A confirmed steer whose consumption never comes (dead destination).
      ch.push(UserInput(
        id: 'steer-1',
        text: 'Re-propose the Ask User tool please',
        streamingBehavior: UserMessageStreamingBehavior.steer,
      ));
      await Future<void>.delayed(const Duration(milliseconds: 100));
      final steerRow = (vm.state as ChatReady)
          .messages
          .whereType<UserMsg>()
          .singleWhere((m) => m.id == 'steer-1');
      expect(steerRow.steering, isTrue,
          reason: 'precondition: label spins while unconsumed');

      // The relay NACKs the destination (peer, room).
      ch.pushControl(const RouteError(peer: 'epk_chat', room: 'main'));
      await Future<void>.delayed(const Duration(milliseconds: 200));

      final after = (vm.state as ChatReady).messages;
      final cleared = after.whereType<UserMsg>().singleWhere((m) => m.id == 'steer-1');
      expect(cleared.steering, isFalse,
          reason: 'route_error must end the unbounded steeringâ€¦ spinner');
      expect(
        after.whereType<AssistantMsg>().map((m) => m.text).any(
          (t) => t.contains('Not delivered'),
        ),
        isTrue,
        reason: 'the âš  row explains why the message went nowhere',
      );

      vm.dispose();
      sync.dispose();
      conn.dispose();
    });
  });
  test(
    'backgrounded app does not burn unread: marker frozen until resume (PR #71 review)',
    () async {
      // Plan/189 review, item 12 (CI run 51284326383): this test slept a
      // fixed 30 + 50 + 50 ms and then expected the delivery in the
      // transcript. The ViewModel subscribes to the session's rows only at
      // the end of its bootstrap, after awaits that are I/O on a device. On a
      // loaded runner they took longer than the sleeps: the row was in the
      // box, the test looked too early. It waits for what it asserts now,
      // and runs twice: at full speed, and with one bootstrap step that
      // takes as long as on a slow machine.
      for (final slow in [false, true]) {
        final ch = _FakeChannel();
        final storage = slow ? _SlowStorage() : _FakeStorage();
        final conn = ConnectionManager(
          factory: (_, _) async => ch,
          storage: storage,
        );
        final boxes = LocalBoxes();
        final sync = SyncService(conn, boxes);
        final read = SessionReadRepository(boxes);
        final prefs = Preferences(_FakeSecureStorage());
        // A dedicated room: markers are DURABLE and this suite shares one
        // Hive dir, so 'main' may already carry a marker from earlier tests.
        final room = slow ? 'bg149slow' : 'bg149';
        await prefs.setSelectedPeerEpk(_peer.remoteEpk);
        await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: room);
        boxes.clearReadMarker(_peer.remoteEpk, room);

        conn.adopt(ch, _peer);
        final vm = ChatViewModel(read, sync, conn, prefs, storage);
        // The chat is open: the bootstrap bound the writer to this room and
        // subscribed to its rows (the stamp is written right before).
        await _until(
          () => boxes.lastOpenedAt(_peer.remoteEpk, room) != null,
          reason: 'the chat finished loading',
        );

        // Phone locked / app backgrounded: the VM + message subscription
        // stay alive, so keep-alive deliveries still land in the DB...
        vm.onAppLifecycleStateChanged(AppLifecycleState.paused);
        ch.push(UserInput(id: 'bg-1', text: 'delivered while locked'));
        await _until(
          () => (vm.state as ChatReady).messages.whereType<UserMsg>().isNotEmpty,
          reason: 'delivery landed in the transcript',
        );
        // ...but the durable read marker must NOT advance for them.
        expect(boxes.unreadCount(_peer.remoteEpk, room), 1);

        // Returning to the chat marks everything delivered while invisible.
        vm.onAppLifecycleStateChanged(AppLifecycleState.resumed);
        await _until(
          () => boxes.unreadCount(_peer.remoteEpk, room) == 0,
          reason: 'the marker caught up on resume',
        );

        vm.dispose();
        sync.dispose();
        conn.dispose();
      }
    },
  );

  test(
    'plan/189 R2: parked attachments reach the chat state',
    () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
      );
      final boxes = LocalBoxes();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      const room = 'p189';
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: room);

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      expect((vm.state as ChatReady).pendingAttachments, isEmpty);

      // The Pi refuses the attachment: the composer lists it as pending.
      const image = MessageImage(data: 'aW1n', mime: 'image/png');
      await vm.sendMessage('look', images: const [image]);
      final id = ch.sent.whereType<UserMessage>().last.id;
      ch.push(
        ErrorMessage(
          inReplyTo: id,
          code: 'internal_error',
          message: 'Agent rejected incoming message: no model',
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 50));

      final parked = (vm.state as ChatReady).pendingAttachments;
      expect(parked, hasLength(1));
      expect(parked.single.id, id);
      expect(parked.single.images, const [image]);
      expect(parked.single.status, PendingAttachmentStatus.notDelivered);

      // The composer's discard reaches the queue.
      vm.discardPendingAttachment(id);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect((vm.state as ChatReady).pendingAttachments, isEmpty);

      vm.dispose();
      sync.dispose();
      conn.dispose();
    },
  );

  test(
    'plan/189 R3: an attachment sent through the ViewModel while working keeps the turn running and rides the wire',
    () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
      );
      final boxes = LocalBoxes();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      const room = 'p189b';
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: room);

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      ch.push(UserInput(id: 'run-1', text: 'primary'));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(vm.isWorking, isTrue);

      const image = MessageImage(data: 'aW1n', mime: 'image/png');
      await vm.sendMessage(
        'steer pic',
        images: const [image],
        streamingBehavior: UserMessageStreamingBehavior.steer,
      );
      await Future<void>.delayed(const Duration(milliseconds: 50));

      final sent = ch.sent.whereType<UserMessage>().last;
      expect(sent.streamingBehavior, UserMessageStreamingBehavior.steer);
      expect(sent.images?.single.data, image.data);
      // A steer does not start a turn of its own.
      expect(vm.cancelTargetId, 'run-1');
      expect((vm.state as ChatReady).pendingAttachments, isEmpty);

      vm.dispose();
      sync.dispose();
      conn.dispose();
    },
  );

  test(
    'plan/189 R4: an attachment queued for after the turn still leaves when the turn ends while the app is in the background',
    () async {
      final ch = _FakeChannel();
      final storage = _FakeStorage();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: storage,
      );
      final boxes = LocalBoxes();
      final sync = SyncService(conn, boxes);
      final read = SessionReadRepository(boxes);
      final prefs = Preferences(_FakeSecureStorage());
      const room = 'p189c';
      await prefs.setSelectedPeerEpk(_peer.remoteEpk);
      await prefs.setSelectedRoom(epk: _peer.remoteEpk, roomId: room);

      conn.adopt(ch, _peer);
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final vm = ChatViewModel(read, sync, conn, prefs, storage);
      await Future<void>.delayed(const Duration(milliseconds: 50));

      // A running turn, and a follow-up attachment an older extension refuses.
      ch.push(UserInput(id: 'run-1', text: 'primary'));
      await Future<void>.delayed(const Duration(milliseconds: 50));
      const image = MessageImage(data: 'aW1n', mime: 'image/png');
      await vm.sendMessage(
        'for later',
        images: const [image],
        streamingBehavior: UserMessageStreamingBehavior.followUp,
      );
      final id = ch.sent.whereType<UserMessage>().last.id;
      ch.push(
        ErrorMessage(
          inReplyTo: id,
          code: 'unsupported_followup_image',
          message: 'Follow-up messages with image attachments are not supported',
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 50));
      final parked = (vm.state as ChatReady).pendingAttachments;
      expect(parked.single.status, PendingAttachmentStatus.queuedUntilTurnEnd);

      // The user locks the phone, and the turn ends while nobody looks.
      vm.onAppLifecycleStateChanged(AppLifecycleState.paused);
      ch.push(AgentDone(inReplyTo: 'run-1'));
      await Future<void>.delayed(const Duration(milliseconds: 700));

      // It left by itself, as the first message after the turn.
      final sent = ch.sent.whereType<UserMessage>().toList();
      expect(sent, hasLength(2));
      expect(sent.last.id, id);
      expect(sent.last.streamingBehavior, isNull);
      expect((vm.state as ChatReady).pendingAttachments, isEmpty);

      vm.dispose();
      sync.dispose();
      conn.dispose();
    },
  );
}