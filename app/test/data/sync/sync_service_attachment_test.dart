// Plan/189 — attachments while a turn is running (data layer).
//
// An attachment the Pi has not accepted stays with the phone, in the
// SyncService queue, and leaves by itself as soon as it can. Nothing is
// dropped silently: not on a relay flap, not when the turn ends under the
// user, not when an older extension cannot take it, not across a restart.
// Each test is named after the plan rule it reproduces.

import 'dart:async';
import 'dart:io';

import 'package:app/data/local/boxes.dart';
import 'package:app/data/local/records/message_record.dart';
import 'package:app/data/share/shared_text_inbox.dart';
import 'package:app/data/sync/sync_service.dart';
import 'package:app/data/transport/channel.dart';
import 'package:app/data/transport/connection_manager.dart';
import 'package:app/domain/session_state.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive/hive.dart';

class _FakeChannel implements IChannel, IControlLink {
  final _ctrl = StreamController<ServerMessage>.broadcast();
  final _control = StreamController<ControlInbound>.broadcast();
  final List<ClientMessage> sent = [];

  /// The next N `send` calls reject, like a channel that dies mid-teardown.
  int failNextSends = 0;

  /// While set, `send` waits for it: a frame that is on its way out.
  Completer<void>? holdSends;

  @override
  Stream<ServerMessage> get serverMessages => _ctrl.stream;
  @override
  Stream<ControlInbound> get controlFrames => _control.stream;
  @override
  Future<void> send(ClientMessage msg) async {
    final hold = holdSends;
    if (hold != null) await hold.future;
    if (failNextSends > 0) {
      failNextSends--;
      throw StateError('channel closing');
    }
    sent.add(msg);
  }

  @override
  void sendControl(Map<String, dynamic> json) {}
  @override
  Future<void> close() async {
    await _ctrl.close();
    await _control.close();
  }

  void push(ServerMessage m) => _ctrl.add(m);
}

class _FakeStorage extends PairingStorage {
  @override
  Future<List<PeerRecord>> listPeers() async => const [];
}

int _counter = 0;
late Directory _dir;

Future<void> _settle() => Future<void>.delayed(const Duration(milliseconds: 30));

/// Short enough for tests: the pause before a parked attachment leaves at
/// the end of a turn (the Pi is still finishing its run in that moment).
const _turnEndDelay = Duration(milliseconds: 40);
const _noEchoWindow = Duration(milliseconds: 60);

const _image = MessageImage(data: 'aW1n', mime: 'image/png');

void main() {
  setUpAll(() async {
    _dir = Directory.systemTemp.createTempSync('rp_plan189_sync_');
    await LocalBoxes.initForTest(_dir.path);
  });
  tearDownAll(() async {
    await Hive.close();
    await _dir.delete(recursive: true);
  });

  Future<
    ({ConnectionManager conn, _FakeChannel ch, SyncService sync, String epk})
  >
  setup({Duration? pendingSendTimeout, SharedTextInbox? composerText}) async {
    final ch = _FakeChannel();
    final conn = ConnectionManager(
      factory: (_, _) async => ch,
      storage: _FakeStorage(),
      emitDebounce: Duration.zero,
    );
    final sync = SyncService(
      conn,
      LocalBoxes(),
      pendingSendTimeout: pendingSendTimeout ?? const Duration(seconds: 20),
      parkedSendDelay: _turnEndDelay,
      composerText: composerText,
    );
    final epk = 'epk_189_${++_counter}';
    conn.adopt(
      ch,
      PeerRecord(
        remoteEpk: epk,
        sessionName: 'Pi',
        relayUrl: 'ws://localhost',
        pairedAt: '2026-01-01T00:00:00Z',
      ),
    );
    await _settle(); // _onlineActivated → activate(epk) settles
    return (conn: conn, ch: ch, sync: sync, epk: epk);
  }

  List<MessageRecord> messages(String epk) {
    final box = LocalBoxes().openMsgsBox(epk, 'main');
    final out = [
      for (final v in box.values)
        MessageRecord.fromJson((v as Map).cast<String, dynamic>()),
    ];
    out.sort((a, b) => a.seq.compareTo(b.seq));
    return out;
  }

  List<UserMessage> userMessages(_FakeChannel ch) =>
      ch.sent.whereType<UserMessage>().toList();

  /// A working turn, as the Pi announces it right after `UserInput`.
  Future<void> seedWorkingTurn(_FakeChannel ch) async {
    ch.push(UserInput(id: 'u1', text: 'primary'));
    await _settle();
  }

  /// A follow-up attachment that an older extension refuses, parked by the
  /// app until the turn ends. Returns the message id.
  Future<String> parkUntilTurnEnd(
    _FakeChannel ch,
    SyncService sync, {
    String text = 'then also look at this',
  }) async {
    final before = userMessages(ch).length;
    await sync.sendMessage(
      text,
      images: const [_image],
      streamingBehavior: UserMessageStreamingBehavior.followUp,
    );
    await _settle();
    final sent = userMessages(ch)[before];
    ch.push(
      ErrorMessage(
        inReplyTo: sent.id,
        code: 'unsupported_followup_image',
        message:
            'Follow-up messages with image attachments are not supported yet',
      ),
    );
    await _settle();
    expect(
      sync.pendingAttachments.singleWhere((a) => a.id == sent.id).status,
      PendingAttachmentStatus.queuedUntilTurnEnd,
    );
    return sent.id;
  }

  group('plan/189: attachments while a turn is running', () {
    test(
      'R5: an older extension that refuses a follow-up attachment gets it as the first message after the turn ends, and the user never resends',
      () async {
        final s = await setup();
        await seedWorkingTurn(s.ch);

        final id = await parkUntilTurnEnd(s.ch, s.sync);

        // The Pi never accepted it: nothing in the transcript, the attachment
        // waits in the composer with its caption.
        expect(messages(s.epk).where((r) => r.id == id), isEmpty);
        final parked = s.sync.pendingAttachments.single;
        expect(parked.text, 'then also look at this');
        expect(parked.images, const [_image]);
        // The refusal was about one message: the running turn is untouched,
        // and no warning row repeats what the parked attachment already says.
        expect(s.sync.workingReplyTo, 'u1');
        expect(s.sync.isWorking, isTrue);
        expect(
          messages(s.epk).where((r) => r.text.contains('unsupported_followup')),
          isEmpty,
        );

        // The turn ends. The attachment leaves by itself, as a normal message.
        s.ch.push(AgentDone(inReplyTo: 'u1'));
        await _settle();
        expect(userMessages(s.ch), hasLength(1), reason: 'not before the pause');
        await Future<void>.delayed(_turnEndDelay);
        await _settle();

        final sent = userMessages(s.ch);
        expect(sent, hasLength(2));
        expect(sent.last.streamingBehavior, isNull);
        expect(sent.last.images, hasLength(1));
        expect(s.sync.pendingAttachments, isEmpty);

        // The Pi's echo confirms it like any other send.
        s.ch.push(UserInput(id: sent.last.id, text: 'then also look at this'));
        await _settle();
        final row = messages(s.epk).where((r) => r.id == sent.last.id).single;
        expect(row.pending, isFalse);
        expect(row.image, isNotNull);
        s.conn.dispose();
        s.sync.dispose();
      },
    );

    test('R3: a parked attachment leaves under its own id', () async {
      // One id for every attempt: an echo for an earlier attempt, whenever
      // it arrives, confirms this message instead of duplicating it.
      final s = await setup();
      await seedWorkingTurn(s.ch);
      final id = await parkUntilTurnEnd(s.ch, s.sync);

      s.ch.push(AgentDone(inReplyTo: 'u1'));
      await Future<void>.delayed(_turnEndDelay);
      await _settle();

      expect(userMessages(s.ch).map((m) => m.id), [id, id]);
      s.conn.dispose();
      s.sync.dispose();
    });

    test(
      'R4: stopping the turn does not send a queued attachment: it stays in the composer, like the TUI returns queued text to its editor',
      () async {
        final s = await setup();
        await seedWorkingTurn(s.ch);
        await parkUntilTurnEnd(s.ch, s.sync);

        s.ch.push(Cancelled(inReplyTo: 'c1', targetId: 'u1'));
        await Future<void>.delayed(_turnEndDelay);
        await _settle();

        expect(userMessages(s.ch), hasLength(1), reason: 'nothing re-sent');
        final parked = s.sync.pendingAttachments.single;
        expect(parked.status, PendingAttachmentStatus.notDelivered);
        expect(parked.detail, isNotEmpty);
        s.conn.dispose();
        s.sync.dispose();
      },
    );

    test('R4: an attachment send with no channel is parked and sent when the relay is back', () async {
      final ch = _FakeChannel();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: _FakeStorage(),
      );
      final sync = SyncService(conn, LocalBoxes());
      final epk = 'epk_189_offline_${++_counter}';
      await sync.activate(epk, 'main');
      await _settle();

      await sync.sendMessage('typed in a dead spot', images: const [_image]);
      await _settle();
      // Nothing left the phone, so nothing is in the transcript yet.
      expect(ch.sent, isEmpty);
      expect(messages(epk), isEmpty);
      expect(
        sync.pendingAttachments.single.status,
        PendingAttachmentStatus.waitingForConnection,
      );

      // The relay comes back: the attachment leaves by itself.
      conn.adopt(
        ch,
        PeerRecord(
          remoteEpk: epk,
          sessionName: 'Pi',
          relayUrl: 'ws://localhost',
          pairedAt: '2026-01-01T00:00:00Z',
        ),
      );
      await _settle();

      final sent = userMessages(ch);
      expect(sent, hasLength(1));
      expect(sent.single.text, 'typed in a dead spot');
      expect(sent.single.images, hasLength(1));
      expect(sync.pendingAttachments, isEmpty);
      conn.dispose();
      sync.dispose();
    });

    test('R4: an attachment send whose channel dies is parked and sent when the relay reconnects', () async {
      final s = await setup();
      s.ch.failNextSends = 1;

      await s.sync.sendMessage('sent into a closing socket', images: const [_image]);
      await _settle();
      expect(
        s.sync.pendingAttachments.single.status,
        PendingAttachmentStatus.waitingForConnection,
      );
      expect(messages(s.epk), isEmpty, reason: 'never left: no pending row');

      // A fresh socket comes up on the same peer.
      final ch2 = _FakeChannel();
      s.conn.adopt(
        ch2,
        PeerRecord(
          remoteEpk: s.epk,
          sessionName: 'Pi',
          relayUrl: 'ws://localhost',
          pairedAt: '2026-01-01T00:00:00Z',
        ),
      );
      await _settle();

      expect(userMessages(ch2), hasLength(1));
      expect(s.sync.pendingAttachments, isEmpty);
      s.conn.dispose();
      s.sync.dispose();
    });

    test(
      'R4: an attachment send the Pi never confirms is kept as pending with a reason, instead of being dropped',
      () async {
        final s = await setup(pendingSendTimeout: _noEchoWindow);
        await s.sync.sendMessage('into the void', images: const [_image]);
        await _settle();
        final id = userMessages(s.ch).single.id;

        // No echo inside the window: the optimistic bubble goes (as for any
        // send), the attachment does not.
        await Future<void>.delayed(_noEchoWindow * 2 + _settleDuration);
        await _settle();
        expect(messages(s.epk), isEmpty);
        final parked = s.sync.pendingAttachments.single;
        expect(parked.id, id);
        expect(parked.status, PendingAttachmentStatus.notDelivered);
        expect(parked.detail, isNotEmpty);
        expect(parked.images, const [_image]);

        // One tap sends it again; nothing is re-picked.
        await s.sync.retryPendingAttachment(id);
        await _settle();
        expect(userMessages(s.ch).map((m) => m.id), [id, id]);
        expect(s.sync.pendingAttachments, isEmpty);
        s.conn.dispose();
        s.sync.dispose();
      },
    );

    test(
      'R4: a still-pending attachment row found at session load is parked, not reaped',
      () async {
        // The app dies between the send and its echo: timers are gone, the
        // optimistic row is still in the box. Coming back used to reap it.
        final s = await setup(pendingSendTimeout: _noEchoWindow);
        await s.sync.sendMessage('before the crash', images: const [_image]);
        await _settle();
        final id = userMessages(s.ch).single.id;
        s.sync.dispose();

        final sync2 = SyncService(
          s.conn,
          LocalBoxes(),
          pendingSendTimeout: _noEchoWindow,
        );
        await sync2.activate(s.epk, 'main');
        await Future<void>.delayed(_noEchoWindow * 2 + _settleDuration);
        await _settle();

        final parked = sync2.pendingAttachments.single;
        expect(parked.id, id);
        expect(parked.text, 'before the crash');
        expect(parked.images, const [_image]);
        expect(parked.status, PendingAttachmentStatus.notDelivered);
        expect(messages(s.epk), isEmpty);
        s.conn.dispose();
        sync2.dispose();
      },
    );

    test('R4: a rejection by the Pi keeps the attachment with the Pi\'s reason', () async {
      final s = await setup();
      await s.sync.sendMessage('no model', images: const [_image]);
      await _settle();
      final id = userMessages(s.ch).single.id;

      s.ch.push(
        ErrorMessage(
          inReplyTo: id,
          code: 'internal_error',
          message: 'Agent rejected incoming message: No API key found',
        ),
      );
      await _settle();

      expect(messages(s.epk), isEmpty);
      final parked = s.sync.pendingAttachments.single;
      expect(parked.status, PendingAttachmentStatus.notDelivered);
      expect(parked.detail, contains('No API key found'));
      expect(s.sync.isWorking, isFalse, reason: 'its own turn never started');
      s.conn.dispose();
      s.sync.dispose();
    });

    test(
      'R4: a provider error inside the turn an attachment started is not mistaken for a refusal',
      () async {
        // The Pi accepted the message (it echoed) and the model failed
        // later. The error names the same id, but the attachment was
        // delivered: today's warning row is the right answer, not a parked
        // attachment.
        final s = await setup();
        await s.sync.sendMessage('hi', images: const [_image]);
        await _settle();
        final id = userMessages(s.ch).single.id;
        s.ch.push(UserInput(id: id, text: 'hi'));
        await _settle();

        s.ch.push(
          ErrorMessage(inReplyTo: id, code: 'provider_error', message: 'boom'),
        );
        await _settle();

        expect(s.sync.pendingAttachments, isEmpty);
        expect(
          messages(s.epk).where((r) => r.id == id).single.pending,
          isFalse,
        );
        expect(
          messages(s.epk).where((r) => r.text.contains('provider_error')),
          hasLength(1),
        );
        s.conn.dispose();
        s.sync.dispose();
      },
    );

    test('R4: an echo for a parked attachment means it was delivered: the parked row goes away', () async {
      final s = await setup(pendingSendTimeout: _noEchoWindow);
      await s.sync.sendMessage('late echo', images: const [_image]);
      await _settle();
      final id = userMessages(s.ch).single.id;
      await Future<void>.delayed(_noEchoWindow * 2 + _settleDuration);
      await _settle();
      expect(s.sync.pendingAttachments, hasLength(1));

      // The Pi's journal replays the lost echo, with the image it carries.
      s.ch.push(
        UserInput(
          id: id,
          text: 'late echo',
          image: WireImage(data: _image.data, mime: _image.mime),
        ),
      );
      await _settle();

      expect(s.sync.pendingAttachments, isEmpty);
      final row = messages(s.epk).where((r) => r.id == id).single;
      expect(row.pending, isFalse);
      expect(row.image, isNotNull);
      s.conn.dispose();
      s.sync.dispose();
    });

    test('R4: parked attachments stay with their own session across a switch', () async {
      final s = await setup();
      await seedWorkingTurn(s.ch);
      await parkUntilTurnEnd(s.ch, s.sync);

      await s.sync.activate('epk_189_elsewhere_${++_counter}', 'main');
      await _settle();
      expect(s.sync.pendingAttachments, isEmpty);

      await s.sync.activate(s.epk, 'main');
      // No settle: the room is idle by now, so the attachment is about to
      // leave (M1); this test is about where it is kept, not when it leaves.
      expect(
        s.sync.pendingAttachments.single.status,
        PendingAttachmentStatus.queuedUntilTurnEnd,
      );
      s.conn.dispose();
      s.sync.dispose();
    });

    test(
      'M1: an attachment queued for a turn that ended while another chat was active leaves when the user comes back',
      () async {
        final s = await setup();
        await seedWorkingTurn(s.ch);
        final id = await parkUntilTurnEnd(s.ch, s.sync);

        // The user opens another chat. The turn ends there, unseen: the
        // AgentDone belongs to the chat that is no longer active.
        await s.sync.activate('epk_189_elsewhere_${++_counter}', 'main');
        await _settle();
        await Future<void>.delayed(_turnEndDelay * 2);
        expect(userMessages(s.ch), hasLength(1), reason: 'not sent from afar');

        await s.sync.activate(s.epk, 'main');
        await Future<void>.delayed(_turnEndDelay);
        await _settle();

        expect(userMessages(s.ch).map((m) => m.id), [id, id]);
        expect(userMessages(s.ch).last.streamingBehavior, isNull);
        expect(s.sync.pendingAttachments, isEmpty);
        s.conn.dispose();
        s.sync.dispose();
      },
    );

    test(
      'M5: an attachment the user discards while a batch is being sent does not leave',
      () async {
        final s = await setup();
        await seedWorkingTurn(s.ch);
        final first = await parkUntilTurnEnd(s.ch, s.sync, text: 'first');
        final second = await parkUntilTurnEnd(s.ch, s.sync, text: 'second');
        expect(s.sync.pendingAttachments.map((a) => a.id), [first, second]);

        // The turn ends; the first one is on its way out when the user
        // discards the second.
        s.ch.holdSends = Completer<void>();
        s.ch.push(AgentDone(inReplyTo: 'u1'));
        await Future<void>.delayed(_turnEndDelay);
        await _settle();
        await s.sync.discardPendingAttachment(second);
        final release = s.ch.holdSends!;
        s.ch.holdSends = null;
        release.complete();
        await _settle();

        final ids = userMessages(s.ch).map((m) => m.id).toList();
        expect(ids.where((i) => i == second), hasLength(1), reason: 'only the first attempt');
        expect(ids.where((i) => i == first), hasLength(2));
        expect(s.sync.pendingAttachments, isEmpty);
        s.conn.dispose();
        s.sync.dispose();
      },
    );

    test(
      'M2: a Stop that takes back an echoed follow-up puts its attachment and the text back in the composer and removes both rows',
      () async {
        final inbox = SharedTextInbox();
        final s = await setup(composerText: inbox);
        await seedWorkingTurn(s.ch);
        await s.sync.sendMessage(
          'look at this later',
          images: const [_image],
          streamingBehavior: UserMessageStreamingBehavior.followUp,
        );
        await s.sync.sendMessage(
          'and say hi',
          streamingBehavior: UserMessageStreamingBehavior.followUp,
        );
        await _settle();
        final sent = userMessages(s.ch);
        final withImage = sent[0].id;
        final textOnly = sent[1].id;
        // The Pi echoed both as queued: the bubbles are confirmed.
        s.ch.push(UserInput(id: withImage, text: 'look at this later'));
        s.ch.push(UserInput(id: textOnly, text: 'and say hi'));
        await _settle();
        expect(messages(s.epk).map((r) => r.id), containsAll([withImage, textOnly]));

        // The user stops. The Pi sends the frame as the extension builds it.
        s.ch.push(
          ServerMessage.fromJson({
            'type': 'queued_returned',
            'reason': 'stopped',
            'items': [
              {
                'id': withImage,
                'text': 'look at this later',
                'images': [
                  {'data': _image.data, 'mime': _image.mime},
                ],
              },
              {'id': textOnly, 'text': 'and say hi'},
            ],
          }),
        );
        await _settle();

        // Neither runs and neither stays in the transcript as if sent.
        expect(messages(s.epk).map((r) => r.id), isNot(contains(withImage)));
        expect(messages(s.epk).map((r) => r.id), isNot(contains(textOnly)));
        // The text is not lost either: it is back in the composer (F5).
        expect(inbox.consume(), 'and say hi');
        expect(inbox.hasPending, isFalse);
        // The attachment is back, whole, with the reason; the text is gone.
        final parked = s.sync.pendingAttachments.single;
        expect(parked.id, withImage);
        expect(parked.text, 'look at this later');
        expect(parked.images, const [_image]);
        expect(parked.status, PendingAttachmentStatus.notDelivered);
        expect(parked.detail, contains('Stopped'));
        expect(userMessages(s.ch), hasLength(2), reason: 'nothing was re-sent');

        // The user decides: one tap sends it again under its own id.
        await s.sync.retryPendingAttachment(withImage);
        await _settle();
        expect(userMessages(s.ch).last.id, withImage);
        s.conn.dispose();
        s.sync.dispose();
      },
    );

    /// What the durable box holds for a session right now (Plan/189, M7).
    /// The box is shared by every test of this file, so count per session.
    int parkedRows(String epk) =>
        LocalBoxes().parkedAttachments(epk, 'main').length;

    /// The OS kills the app: the process and its memory are gone, only the
    /// boxes on disk remain. `initForTest` re-opens them. The app starts
    /// with no relay: a new service is on the session, and offline.
    Future<({ConnectionManager conn, _FakeChannel ch, SyncService sync})>
    restart(String epk) async {
      await Hive.close();
      await LocalBoxes.initForTest(_dir.path);
      final ch = _FakeChannel();
      final conn = ConnectionManager(
        factory: (_, _) async => ch,
        storage: _FakeStorage(),
        emitDebounce: Duration.zero,
      );
      final sync = SyncService(
        conn,
        LocalBoxes(),
        pendingSendTimeout: _noEchoWindow,
        parkedSendDelay: _turnEndDelay,
      );
      await sync.activate(epk, 'main');
      return (conn: conn, ch: ch, sync: sync);
    }

    /// The relay comes back for a restarted service.
    Future<void> goOnline(
      ({ConnectionManager conn, _FakeChannel ch, SyncService sync}) after,
      String epk,
    ) async {
      after.conn.adopt(
        after.ch,
        PeerRecord(
          remoteEpk: epk,
          sessionName: 'Pi',
          relayUrl: 'ws://localhost',
          pairedAt: '2026-01-01T00:00:00Z',
        ),
      );
      await _settle();
    }

    test(
      'M7: a parked attachment survives an app kill: a new SyncService on the same storage lists it, whole and in order',
      () async {
        final s = await setup(pendingSendTimeout: _noEchoWindow);
        const second = MessageImage(data: 'aW1nMg==', mime: 'image/jpeg');
        await s.sync.sendMessage('two pages', images: const [_image, second]);
        await _settle();
        await s.sync.sendMessage('and one more', images: const [_image]);
        await Future<void>.delayed(_noEchoWindow * 2 + _settleDuration);
        await _settle();
        final ids = s.sync.pendingAttachments.map((a) => a.id).toList();
        expect(ids, hasLength(2));
        expect(parkedRows(s.epk), 2);
        s.conn.dispose();
        s.sync.dispose();

        final after = await restart(s.epk);

        final parked = after.sync.pendingAttachments;
        expect(parked.map((a) => a.id), ids);
        expect(parked.first.text, 'two pages');
        expect(parked.first.images, const [_image, second], reason: 'every image');
        expect(parked.map((a) => a.status), everyElement(PendingAttachmentStatus.notDelivered));
        expect(parked.first.detail, isNotEmpty);
        expect(parkedRows(s.epk), 2);

        // One tap sends it again, whole, under its own id.
        await goOnline(after, s.epk);
        expect(
          after.sync.pendingAttachments,
          hasLength(2),
          reason: 'not delivered: it stays until the user decides',
        );
        await after.sync.retryPendingAttachment(ids.first);
        final sent = userMessages(after.ch).single;
        expect(sent.id, ids.first);
        expect(sent.images, hasLength(2));
        // The Pi's echo confirms it. It comes at once: this file's short
        // no-echo window (60 ms) parked the send again when the 30 ms sleep
        // before this check ran long on a loaded runner (plan/189 review,
        // item 13).
        after.ch.push(UserInput(id: ids.first, text: 'two pages'));
        await _settle();
        expect(after.sync.pendingAttachments.map((a) => a.id), [ids[1]]);
        after.conn.dispose();
        after.sync.dispose();
      },
    );

    test(
      'M7: an attachment that waited for the relay still leaves by itself after an app kill',
      () async {
        // No channel when the user pressed send: nothing was written to the
        // transcript, so the durable row is the only memory of the send.
        final ch = _FakeChannel();
        final conn = ConnectionManager(
          factory: (_, _) async => ch,
          storage: _FakeStorage(),
        );
        final sync = SyncService(conn, LocalBoxes());
        final epk = 'epk_189_kill_${++_counter}';
        await sync.activate(epk, 'main');
        await sync.sendMessage('typed in a dead spot', images: const [_image]);
        await _settle();
        expect(parkedRows(epk), 1);
        conn.dispose();
        sync.dispose();

        final after = await restart(epk);
        final parked = after.sync.pendingAttachments.single;
        expect(parked.text, 'typed in a dead spot');
        expect(parked.images, const [_image]);
        expect(parked.status, PendingAttachmentStatus.waitingForConnection);
        expect(after.ch.sent, isEmpty, reason: 'no relay yet');

        // It leaves when the relay is back, like before the kill.
        await goOnline(after, epk);
        final sent = userMessages(after.ch).single;
        expect(sent.text, 'typed in a dead spot');
        expect(sent.images, hasLength(1));

        // The Pi's echo confirms it: nothing stays parked, in memory or on disk.
        after.ch.push(
          UserInput(
            id: sent.id,
            text: 'typed in a dead spot',
            image: WireImage(data: _image.data, mime: _image.mime),
          ),
        );
        await _settle();
        expect(after.sync.pendingAttachments, isEmpty);
        expect(parkedRows(epk), 0);
        after.conn.dispose();
        after.sync.dispose();
      },
    );

    test(
      'M7: a parked attachment leaves no durable row once it leaves, is discarded, or its session is cleared',
      () async {
        // It leaves: a retry puts it on the wire and its echo confirms it.
        final s = await setup(pendingSendTimeout: _noEchoWindow);
        await s.sync.sendMessage('no echo', images: const [_image]);
        await Future<void>.delayed(_noEchoWindow * 2 + _settleDuration);
        await _settle();
        final id = s.sync.pendingAttachments.single.id;
        expect(parkedRows(s.epk), 1);
        await s.sync.retryPendingAttachment(id);
        await _settle();
        expect(parkedRows(s.epk), 0);
        s.ch.push(UserInput(id: id, text: 'no echo'));
        await _settle();
        expect(parkedRows(s.epk), 0);

        // It is discarded.
        await s.sync.sendMessage('discarded', images: const [_image]);
        await Future<void>.delayed(_noEchoWindow * 2 + _settleDuration);
        await _settle();
        await s.sync.discardPendingAttachment(s.sync.pendingAttachments.single.id);
        await _settle();
        expect(s.sync.pendingAttachments, isEmpty);
        expect(parkedRows(s.epk), 0);

        // Its session is cleared.
        await s.sync.sendMessage('then a new chat', images: const [_image]);
        await Future<void>.delayed(_noEchoWindow * 2 + _settleDuration);
        await _settle();
        expect(parkedRows(s.epk), 1);
        await s.sync.clearActiveSession();
        await _settle();
        expect(parkedRows(s.epk), 0);
        s.conn.dispose();
        s.sync.dispose();
      },
    );

    test(
      'F5: text a Stop returns goes back to the composer, all of it in one piece',
      () async {
        final inbox = SharedTextInbox();
        final s = await setup(composerText: inbox);
        await seedWorkingTurn(s.ch);
        await s.sync.sendMessage('first thought', streamingBehavior: UserMessageStreamingBehavior.followUp);
        await s.sync.sendMessage('second thought', streamingBehavior: UserMessageStreamingBehavior.followUp);
        await _settle();
        s.ch.push(UserInput(id: userMessages(s.ch)[0].id, text: 'first thought'));
        s.ch.push(UserInput(id: userMessages(s.ch)[1].id, text: 'second thought'));
        await _settle();
        expect(inbox.hasPending, isFalse);

        s.ch.push(
          ServerMessage.fromJson({
            'type': 'queued_returned',
            'reason': 'stopped',
            'items': [
              {'id': userMessages(s.ch)[0].id, 'text': 'first thought'},
              {'id': userMessages(s.ch)[1].id, 'text': 'second thought'},
            ],
          }),
        );
        await _settle();

        // The rows go like in the M2 test above. The inbox holds one text:
        // both come back in it, one line each.
        expect(inbox.consume(), 'first thought\nsecond thought');
        s.conn.dispose();
        s.sync.dispose();
      },
    );

    test(
      'F6: the echo of a repeated id does not re-stamp a confirmed row',
      () async {
        final s = await setup();
        await s.sync.sendMessage('twice confirmed', images: const [_image]);
        final id = userMessages(s.ch).single.id;
        final first = DateTime.fromMillisecondsSinceEpoch(1_000_000);

        s.ch.push(UserInput(id: id, text: 'twice confirmed', ts: 1_000_000));
        await _settle();
        expect(messages(s.epk).single.ts, first, reason: 'the Pi accepts it once');

        // The phone did not see the echo and sent it again. The extension
        // echoes the id a second time, with a new time of its own.
        s.ch.push(UserInput(id: id, text: 'twice confirmed', ts: 2_000_000));
        await _settle();
        expect(messages(s.epk).single.ts, first, reason: 'a confirmed row keeps its time');
        s.conn.dispose();
        s.sync.dispose();
      },
    );

    test('R4: discarding a parked attachment is final', () async {
      final s = await setup();
      await s.sync.sendMessage('changed my mind', images: const [_image]);
      await _settle();
      final id = userMessages(s.ch).single.id;

      await s.sync.discardPendingAttachment(id);
      await _settle();
      expect(s.sync.pendingAttachments, isEmpty);

      // A late echo finds nothing to resurrect.
      s.ch.push(UserInput(id: id, text: 'changed my mind'));
      await _settle();
      expect(s.sync.pendingAttachments, isEmpty);
      s.conn.dispose();
      s.sync.dispose();
    });

    test('R3: while the room is working, a steer and a follow-up both carry the attachment on the wire', () async {
      final s = await setup();
      await seedWorkingTurn(s.ch);
      expect(s.sync.isWorking, isTrue);

      await s.sync.sendMessage(
        'steer pic',
        images: const [_image],
        streamingBehavior: UserMessageStreamingBehavior.steer,
      );
      await s.sync.sendMessage(
        'follow pic',
        images: const [_image],
        streamingBehavior: UserMessageStreamingBehavior.followUp,
      );
      await _settle();

      final sent = userMessages(s.ch);
      expect(sent, hasLength(2));
      expect(sent[0].streamingBehavior, UserMessageStreamingBehavior.steer);
      expect(sent[1].streamingBehavior, UserMessageStreamingBehavior.followUp);
      expect(sent.every((m) => m.images?.length == 1), isTrue);
      // Neither starts a turn of its own: the running one keeps its target.
      expect(s.sync.workingReplyTo, 'u1');
      expect(s.sync.pendingAttachments, isEmpty);
      s.conn.dispose();
      s.sync.dispose();
    });

    test('R5: a text-only send keeps today\'s behaviour (held pending, reaped, never parked)', () async {
      final s = await setup(pendingSendTimeout: _noEchoWindow);
      await s.sync.sendMessage('just text');
      await Future<void>.delayed(_noEchoWindow * 2 + _settleDuration);
      await _settle();

      expect(messages(s.epk), isEmpty);
      expect(s.sync.pendingAttachments, isEmpty);
      s.conn.dispose();
      s.sync.dispose();
    });
  });
}

const _settleDuration = Duration(milliseconds: 30);
