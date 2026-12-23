// Plan/189 — attachments while a turn is running (composer).
//
// The attach button no longer depends on the session status, an attachment
// waits in the composer as "pending" with how it will be delivered, and an
// attachment the Pi has not accepted is listed right above the composer
// until it leaves. Each test is named after the plan rule it reproduces.

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:app/data/actions/actions_repository.dart';
import 'package:app/data/images/image_picker_service.dart';
import 'package:app/domain/session_state.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/ui/chat/attachment/viewmodels/attachment_viewmodel.dart';
import 'package:app/ui/chat/widgets/input_bar.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

// 1×1 transparent PNG so Image.memory decodes cleanly in the test env.
const _pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
final _pngBytes = base64Decode(_pngBase64);

class _FakePicker implements IImagePickerService {
  @override
  Future<PickedImage?> pickFromCamera() async =>
      PickedImage(bytes: _pngBytes, mime: 'image/png');
  @override
  Future<PickedImage?> pickFromGallery() async =>
      PickedImage(bytes: _pngBytes, mime: 'image/png');
  @override
  Future<PickedImage?> pickFromClipboard() async => null;
  @override
  Future<PickedImage?> consumeSharedImage() async => null;
  @override
  Future<String?> consumeSharedText() async => null;
  @override
  Future<List<PickedImage>?> consumeSharedPdf() async => null;
}

class _FakeActions implements IActionsRepository {
  final _ctrl = StreamController<ActiveRoomMeta>.broadcast();
  @override
  Future<ModelsCatalogue> listModels({bool forceRefresh = false}) async =>
      const ModelsCatalogue(models: [], current: null);
  @override
  ActiveRoomMeta get activeRoomMeta => const ActiveRoomMeta();
  @override
  Stream<ActiveRoomMeta> get activeRoomMetaStream => _ctrl.stream;
  @override
  void dispose() => _ctrl.close();
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

const _parkedImage = MessageImage(data: _pngBase64, mime: 'image/png');

PendingAttachment _parked(
  PendingAttachmentStatus status, {
  String text = 'screenshot',
  String? detail,
}) => PendingAttachment(
  id: 'p1',
  text: text,
  images: const [_parkedImage],
  status: status,
  detail: detail,
);

void main() {
  late AttachmentViewModel vm;

  setUp(() => vm = AttachmentViewModel(_FakePicker(), _FakeActions()));
  tearDown(() => vm.dispose());

  final attachButton = find.byKey(const Key('input-bar-attach'));
  final sendButton = find.byKey(const Key('input-bar-action'));
  final statusLine = find.byKey(const Key('attach-status'));

  /// What the chat page wires: the send handler takes the composer's
  /// attachment and hands text + images + delivery mode to the ViewModel.
  Future<List<List<MessageImage>?>> pumpBar(
    WidgetTester tester, {
    bool streaming = false,
    bool waitingForInput = false,
    bool channelOpen = true,
    List<PendingAttachment> pendingAttachments = const [],
    void Function(String id)? onRetry,
    void Function(String id)? onDiscard,
    List<List<MessageImage>?>? sends,
  }) async {
    final sentImages = sends ?? <List<MessageImage>>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Align(
            alignment: Alignment.bottomCenter,
            child: InputBar(
              disabled: !channelOpen,
              streaming: streaming,
              waitingForInput: waitingForInput,
              attachment: vm,
              onOpenAttach: channelOpen ? () {} : null,
              pendingAttachments: pendingAttachments,
              onRetryPendingAttachment: onRetry,
              onDiscardPendingAttachment: onDiscard,
              onSend: (text, _) => sentImages.add(vm.takeImagesForSend()),
            ),
          ),
        ),
      ),
    );
    return sentImages;
  }

  Future<void> pick(WidgetTester tester) async {
    await vm.pickFromGallery();
    await tester.pump();
  }

  testWidgets('R1: the attach button stays enabled while the turn is working', (
    tester,
  ) async {
    await pumpBar(tester, streaming: true);
    await tester.pump();

    expect(tester.widget<IconButton>(attachButton).onPressed, isNotNull);
  });

  testWidgets('R1: the attach button stays enabled while the agent waits for input', (
    tester,
  ) async {
    await pumpBar(tester, streaming: true, waitingForInput: true);
    await tester.pump();

    expect(tester.widget<IconButton>(attachButton).onPressed, isNotNull);
  });

  testWidgets('R1: only a closed channel greys the attach button out while working', (
    tester,
  ) async {
    await pumpBar(tester, streaming: true, channelOpen: false);
    await tester.pump();
    expect(tester.widget<IconButton>(attachButton).onPressed, isNull);
  });

  testWidgets(
    'R2: an attachment picked while working is shown as pending in the composer, with how it will be delivered',
    (tester) async {
      await pumpBar(tester, streaming: true);
      await tester.pump();
      await pick(tester);

      expect(find.byKey(const Key('attach-preview')), findsOneWidget);
      expect(statusLine, findsOneWidget);
      expect(
        tester.widget<Text>(statusLine).data,
        'Pending · steers the running turn',
      );

      // The delivery choice above the field decides how it reads.
      await tester.tap(find.text('Follow-up'));
      await tester.pump();
      expect(
        tester.widget<Text>(statusLine).data,
        'Pending · follows the running turn',
      );
    },
  );

  testWidgets('R2: an attachment picked while idle is shown as pending too', (
    tester,
  ) async {
    await pumpBar(tester);
    await tester.pump();
    await pick(tester);

    expect(tester.widget<Text>(statusLine).data, 'Pending');
  });

  testWidgets(
    'R4: an attachment selected while working is sent as a normal message when the turn ended before Send',
    (tester) async {
      final sends = await pumpBar(tester, streaming: true);
      await tester.pump();
      await pick(tester);

      // The turn ends while the user writes the caption.
      await pumpBar(tester, streaming: false, sends: sends);
      await tester.pump();

      // The attachment survived the turn end.
      expect(find.byKey(const Key('attach-preview')), findsOneWidget);
      await tester.tap(sendButton);
      await tester.pump();

      expect(sends, hasLength(1));
      expect(sends.single, hasLength(1));
      expect(find.byKey(const Key('attach-preview')), findsNothing);
    },
  );

  testWidgets(
    'R3: sending while working carries the attachment in the delivery mode chosen above the field',
    (tester) async {
      final behaviors = <UserMessageStreamingBehavior?>[];
      final images = <List<MessageImage>?>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Align(
              alignment: Alignment.bottomCenter,
              child: InputBar(
                streaming: true,
                attachment: vm,
                onOpenAttach: () {},
                onSend: (text, behavior) {
                  behaviors.add(behavior);
                  images.add(vm.takeImagesForSend());
                },
              ),
            ),
          ),
        ),
      );
      await tester.pump();

      // Steer is the default.
      await pick(tester);
      await tester.tap(sendButton);
      await tester.pump();

      // Follow-up is one tap away.
      await tester.tap(find.text('Follow-up'));
      await tester.pump();
      await pick(tester);
      await tester.tap(sendButton);
      await tester.pump();

      expect(behaviors, [
        UserMessageStreamingBehavior.steer,
        UserMessageStreamingBehavior.followUp,
      ]);
      expect(images, hasLength(2));
      expect(images.every((list) => list?.length == 1), isTrue);
    },
  );

  testWidgets(
    'R2: a parked attachment is listed above the composer as pending, with its reason',
    (tester) async {
      await pumpBar(
        tester,
        pendingAttachments: [
          _parked(PendingAttachmentStatus.queuedUntilTurnEnd, text: 'the log'),
        ],
      );
      await tester.pump();

      final row = find.byKey(const Key('pending-attachment'));
      expect(row, findsOneWidget);
      expect(find.text('the log'), findsOneWidget);
      expect(
        tester
            .widget<Text>(find.byKey(const Key('pending-attachment-status')))
            .data,
        'Queued for after the turn. Sent when the turn ends.',
      );
    },
  );

  testWidgets(
    'R4: a parked attachment that was not delivered can be sent again or discarded from the composer',
    (tester) async {
      String? retried;
      String? discarded;
      await pumpBar(
        tester,
        pendingAttachments: [
          _parked(
            PendingAttachmentStatus.notDelivered,
            detail: 'Pi did not confirm the send.',
          ),
        ],
        onRetry: (id) => retried = id,
        onDiscard: (id) => discarded = id,
      );
      await tester.pump();

      expect(
        tester
            .widget<Text>(find.byKey(const Key('pending-attachment-status')))
            .data,
        'Not delivered: Pi did not confirm the send.',
      );
      await tester.tap(find.byKey(const Key('pending-attachment-retry')));
      await tester.pump();
      expect(retried, 'p1');

      await tester.tap(find.byKey(const Key('pending-attachment-discard')));
      await tester.pump();
      expect(discarded, 'p1');
    },
  );

  testWidgets(
    'R2: an attachment that leaves by itself offers no retry, but can still be discarded',
    (tester) async {
      String? retried;
      String? discarded;
      await pumpBar(
        tester,
        pendingAttachments: [
          _parked(PendingAttachmentStatus.waitingForConnection),
        ],
        onRetry: (id) => retried = id,
        onDiscard: (id) => discarded = id,
      );
      await tester.pump();

      expect(
        tester
            .widget<Text>(find.byKey(const Key('pending-attachment-status')))
            .data,
        'Waiting for the relay. Sent as soon as Pi is reachable.',
      );
      expect(find.byKey(const Key('pending-attachment-retry')), findsNothing);

      await tester.tap(find.byKey(const Key('pending-attachment-discard')));
      await tester.pump();
      expect(retried, isNull);
      expect(discarded, 'p1');
    },
  );

  testWidgets(
    'L1: the thumbnail of a parked attachment decodes its image once and keeps the bytes across rebuilds',
    (tester) async {
      Uint8List thumbnailBytes() {
        final image = tester.widget<Image>(
          find.descendant(
            of: find.byKey(const Key('pending-attachment')),
            matching: find.byType(Image),
          ),
        );
        return (image.image as MemoryImage).bytes;
      }

      final parked = _parked(PendingAttachmentStatus.notDelivered);
      await pumpBar(tester, pendingAttachments: [parked]);
      await tester.pump();
      final first = thumbnailBytes();

      // The composer rebuilds on every keystroke and on every streamed
      // chunk. The image did not change, so nothing is decoded again.
      await pumpBar(tester, streaming: true, pendingAttachments: [parked]);
      await tester.pump();
      expect(identical(thumbnailBytes(), first), isTrue);

      // A new reason re-parks it as a new value with the same image.
      await pumpBar(
        tester,
        pendingAttachments: [
          _parked(PendingAttachmentStatus.queuedUntilTurnEnd, detail: 'x'),
        ],
      );
      await tester.pump();
      expect(identical(thumbnailBytes(), first), isTrue);

      // Another image is decoded.
      await pumpBar(
        tester,
        pendingAttachments: [
          PendingAttachment(
            id: 'p2',
            text: '',
            images: const [
              MessageImage(
                data: 'aVBob25lIGltYWdl', // not an image, but valid base64
                mime: 'image/jpeg',
              ),
            ],
            status: PendingAttachmentStatus.notDelivered,
          ),
        ],
      );
      await tester.pump();
      expect(identical(thumbnailBytes(), first), isFalse);
    },
  );
}
