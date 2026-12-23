import 'package:app/domain/session_state.dart';
import 'package:app/protocol/protocol.dart';

/// Plan/189 — one attachment send the Pi has not accepted, as it lies in the
/// durable `parked_attachments` box (key: the message id).
///
/// The composer shows parked attachments from the SyncService's memory. A
/// park also writes this record, and a session switch or an app start reads
/// the records back, so an OS kill does not lose what the user picked.
///
/// Images are stored the way a transcript row stores them (plan/30): the
/// base64 bytes inline, every image of the message, where a row keeps only
/// the first. A phone image is a JPEG of at most 1568 px and about 150 to
/// 400 KB (hard ceiling 1.5 MB, see `ImagePickerService`), so a record is
/// about 0.2 to 2 MB per image.
///
/// A row that does not parse is dropped by the reader: the box is new in
/// plan/189, so no older row exists and no migration is needed.
class ParkedAttachmentRecord {
  final String epk;
  final String room;
  final String id;
  final String text;

  /// Every attachment of the message, oldest first.
  final List<MessageImage> images;

  /// The delivery mode the user chose when they pressed send.
  final UserMessageStreamingBehavior? behavior;

  /// Why the send is parked.
  final PendingAttachmentStatus status;

  /// For [PendingAttachmentStatus.notDelivered]: what happened.
  final String? detail;

  /// Rises with every park, so records read back keep the order the composer
  /// showed: the batch of one Stop stays in the order the Pi returned it.
  final int order;

  const ParkedAttachmentRecord({
    required this.epk,
    required this.room,
    required this.id,
    required this.text,
    required this.images,
    required this.behavior,
    required this.status,
    required this.order,
    this.detail,
  });

  Map<String, dynamic> toJson() => {
    'epk': epk,
    'room': room,
    'id': id,
    'text': text,
    'images': [
      for (final image in images) {'data': image.data, 'mime': image.mime},
    ],
    if (behavior != null) 'behavior': behavior!.name,
    'status': status.name,
    if (detail != null) 'detail': detail,
    'order': order,
  };

  /// Null for a value that is not a parked attachment: a row of another
  /// shape, or one written with a status or a mode this build does not know.
  static ParkedAttachmentRecord? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.cast<String, dynamic>();
    final status = _enumNamed(PendingAttachmentStatus.values, j['status']);
    final imagesRaw = j['images'];
    if (status == null || imagesRaw is! List) return null;
    final images = <MessageImage>[];
    for (final imageRaw in imagesRaw) {
      if (imageRaw is! Map) return null;
      final data = imageRaw['data'];
      final mime = imageRaw['mime'];
      if (data is! String || mime is! String) return null;
      images.add(MessageImage(data: data, mime: mime));
    }
    final id = j['id'];
    final epk = j['epk'];
    final room = j['room'];
    if (id is! String || epk is! String || room is! String) return null;
    return ParkedAttachmentRecord(
      epk: epk,
      room: room,
      id: id,
      text: (j['text'] as String?) ?? '',
      images: List<MessageImage>.unmodifiable(images),
      behavior: _enumNamed(UserMessageStreamingBehavior.values, j['behavior']),
      status: status,
      detail: j['detail'] as String?,
      order: (j['order'] as num?)?.toInt() ?? 0,
    );
  }

  static T? _enumNamed<T extends Enum>(List<T> values, Object? name) {
    if (name is! String) return null;
    for (final value in values) {
      if (value.name == name) return value;
    }
    return null;
  }

  @override
  bool operator ==(Object other) =>
      other is ParkedAttachmentRecord &&
      other.epk == epk &&
      other.room == room &&
      other.id == id &&
      other.text == text &&
      _sameImages(other.images, images) &&
      other.behavior == behavior &&
      other.status == status &&
      other.detail == detail &&
      other.order == order;

  static bool _sameImages(List<MessageImage> a, List<MessageImage> b) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  @override
  int get hashCode => Object.hash(
    epk,
    room,
    id,
    text,
    Object.hashAll(images),
    behavior,
    status,
    detail,
    order,
  );
}
