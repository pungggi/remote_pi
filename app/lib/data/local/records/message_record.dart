import 'package:app/domain/session_state.dart';

/// Plan/31 - one persisted chat message (row-granular SSOT). Stored in the
/// per-session `msgs:<epk>:<roomId>` box, keyed by [seq]. Maps to the domain
/// [ChatMessage] the UI widgets already render.
enum MsgRole { user, assistant, tool, compaction }

/// Plan/126 - an agent-pushed document (show_file tool: markdown/text/pdf/html,
/// plus mermaid since plan/144).
/// The base64 [data] is the raw file bytes (valid UTF-8 for the text-y kinds);
/// [kind] selects the viewer. Mirrors [MessageImage] (plan/30) for the image
/// path. Persisted on the assistant row alongside `imagePath` (the repo path).
class MessageFile {
  final String kind; // markdown | text | pdf | html | mermaid

  /// plan/179 — presentation hint, only ever "tab" (a kind "html" push whose
  /// bytes are a filled bass TAB sheet). Null on everything else.
  final String? viewer;

  /// Plan/158 — base64 raw file bytes. Null on metadata-only refs (plan/158):
  /// the bubble fetches the bytes from the Pi on demand.
  final String? data;
  final String? mime;
  final bool allowNetwork; // HTML only

  /// Plan/158 — present on refs: the `agent_file_fetch` key.
  final String? fileId;

  /// Plan/158 — present on refs: the basename announced by the Pi.
  final String? name;

  /// Plan/158 — present on refs: the declared size.
  final int? bytes;

  const MessageFile({
    required this.kind,
    this.viewer,
    this.data,
    this.mime,
    this.allowNetwork = false,
    this.fileId,
    this.name,
    this.bytes,
  });

  Map<String, dynamic> toJson() => {
    'kind': kind,
    if (viewer != null) 'viewer': viewer,
    if (data != null) 'data': data,
    if (mime != null) 'mime': mime,
    if (allowNetwork) 'allow_network': true,
    if (fileId != null) 'file_id': fileId,
    if (name != null) 'name': name,
    if (bytes != null) 'bytes': bytes,
  };

  factory MessageFile.fromJson(Map<String, dynamic> j) => MessageFile(
    kind: j['kind'] as String,
    viewer: j['viewer'] as String?,
    data: j['data'] as String?,
    mime: j['mime'] as String?,
    allowNetwork: (j['allow_network'] as bool?) ?? false,
    fileId: j['file_id'] as String?,
    name: j['name'] as String?,
    bytes: (j['bytes'] as num?)?.toInt(),
  );

  @override
  bool operator ==(Object other) =>
      other is MessageFile &&
      other.kind == kind &&
      other.viewer == viewer &&
      other.data == data &&
      other.mime == mime &&
      other.allowNetwork == allowNetwork &&
      other.fileId == fileId &&
      other.name == name &&
      other.bytes == bytes;

  @override
  int get hashCode => Object.hash(kind, viewer, data, mime, allowNetwork, fileId,
      name, bytes);
}

class MessageRecord {
  /// Protocol id - the dedupe key (optimistic send <-> Pi echo share it).
  final String id;

  /// Monotonic order within the session (the box key).
  final int seq;
  final MsgRole role;
  final String text;

  /// Plan/30 - attached image (user messages only).
  final MessageImage? image;

  /// Tool request+result collapsed into one row (tool messages only).
  final ToolEventData? tool;

  /// Plan/114 - original repo path of an agent-pushed image (viewer title).
  /// Null for every other row.
  final String? imagePath;

  /// Plan/126 - agent-pushed document (show_file tool: markdown/text/pdf/html).
  /// Null for every other row. Mutually exclusive with [image].
  final MessageFile? file;

  final DateTime ts;

  /// Optimistic: sent locally, not yet echoed by the Pi.
  final bool pending;

  /// Local-only hint: this pending user row was sent while the Pi was busy.
  final bool steering;

  /// Plan/127 — local-only hint: this user row was sent as a follow-up
  /// (queued behind the running turn). Persistent marker for display; it is
  /// not cleared by the steer-consumed lifecycle (unlike [steering]).
  final bool followUp;

  /// Plan/178 — for a user row that came from history: the id the app sent
  /// the message under, when the Pi remembers it. Null for every other
  /// row, and from every Pi before plan/178.
  final String? originId;

  /// Plan/32 - tokens reclaimed by a compaction (compaction rows only).
  final int? tokensBefore;

  const MessageRecord({
    required this.id,
    required this.seq,
    required this.role,
    this.text = '',
    this.image,
    this.tool,
    this.imagePath,
    this.file,
    required this.ts,
    this.pending = false,
    this.steering = false,
    this.followUp = false,
    this.originId,
    this.tokensBefore,
  });

  /// Copies with new content / lifecycle flags. Plan/172 — [ts] is the row
  /// time: only the Pi's echo passes it (replacing the optimistic send time),
  /// so it follows the usual `?? this` rule.
  MessageRecord copyWith({
    String? id,
    int? seq,
    String? text,
    MessageImage? image,
    ToolEventData? tool,
    String? imagePath,
    MessageFile? file,
    DateTime? ts,
    bool? pending,
    bool? steering,
    bool? followUp,
    String? originId,
  }) => MessageRecord(
    id: id ?? this.id,
    seq: seq ?? this.seq,
    role: role,
    text: text ?? this.text,
    image: image ?? this.image,
    tool: tool ?? this.tool,
    imagePath: imagePath ?? this.imagePath,
    file: file ?? this.file,
    ts: ts ?? this.ts,
    pending: pending ?? this.pending,
    steering: steering ?? this.steering,
    followUp: followUp ?? this.followUp,
    originId: originId ?? this.originId,
    tokensBefore: tokensBefore,
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'seq': seq,
    'role': role.name,
    'text': text,
    if (image != null) 'image': {'data': image!.data, 'mime': image!.mime},
    if (tool != null) 'tool': tool!.toJson(),
    if (imagePath != null) 'image_path': imagePath,
    if (file != null) 'file': file!.toJson(),
    'ts': ts.millisecondsSinceEpoch,
    'pending': pending,
    if (steering) 'steering': true,
    if (followUp) 'followUp': true,
    if (originId != null) 'origin_id': originId,
    if (tokensBefore != null) 'tokens_before': tokensBefore,
  };

  factory MessageRecord.fromJson(Map<String, dynamic> j) {
    final imageRaw = j['image'];
    final toolRaw = j['tool'];
    final fileRaw = j['file'];
    return MessageRecord(
      id: j['id'] as String,
      seq: (j['seq'] as num).toInt(),
      role: MsgRole.values.firstWhere(
        (r) => r.name == j['role'],
        orElse: () => MsgRole.assistant,
      ),
      text: (j['text'] as String?) ?? '',
      image: imageRaw is Map
          ? MessageImage(
              data: imageRaw['data'] as String,
              mime: imageRaw['mime'] as String,
            )
          : null,
      tool: toolRaw is Map
          ? ToolEventData.fromJson(toolRaw.cast<String, dynamic>())
          : null,
      imagePath: (j['image_path'] as String?) ?? (j['path'] as String?),
      file: fileRaw is Map
          ? MessageFile.fromJson(fileRaw.cast<String, dynamic>())
          : null,
      ts: DateTime.fromMillisecondsSinceEpoch((j['ts'] as num).toInt()),
      originId: j['origin_id'] as String?,
      pending: (j['pending'] as bool?) ?? false,
      steering: (j['steering'] as bool?) ?? false,
      followUp: (j['followUp'] as bool?) ?? false,
      tokensBefore: (j['tokens_before'] as num?)?.toInt(),
    );
  }

  /// Project to the domain [ChatMessage] the chat widgets render.
  /// Plan/172 — every variant now carries the row time ([ts]); tool rows
  /// additionally project their execution window from [ToolEventData].
  ChatMessage toChatMessage() {
    switch (role) {
      case MsgRole.user:
        return UserMsg(
          id: id,
          text: text,
          status: pending ? UserMsgStatus.pending : UserMsgStatus.confirmed,
          steering: steering,
          followUp: followUp,
          image: image,
          ts: ts,
        );
      case MsgRole.assistant:
        // Plan/126 - an assistant row carrying a file is an agent-pushed
        // document (show_file tool), rendered as a tappable viewer card.
        final agentFile = file;
        if (agentFile != null) {
          return AgentFileMsg(
            id: id,
            kind: agentFile.kind,
            viewer: agentFile.viewer,
            data: agentFile.data,
            mime: agentFile.mime,
            path: imagePath,
            fileId: agentFile.fileId,
            name: agentFile.name,
            bytes: agentFile.bytes,
            caption: text,
            allowNetwork: agentFile.allowNetwork,
            ts: ts,
          );
        }
        // Plan/114 - an assistant row carrying an image is an agent-pushed
        // image (show_image tool), rendered as a tappable viewer bubble.
        // Local-promote `image`: Dart can't promote a nullable instance field.
        final agentImage = image;
        if (agentImage != null) {
          return AgentImageMsg(
            id: id,
            image: agentImage,
            path: imagePath,
            caption: text,
            ts: ts,
          );
        }
        return AssistantMsg(id: id, text: text, ts: ts);
      case MsgRole.tool:
        final t = tool;
        return ToolEvent(
          id: id,
          toolCallId: t?.toolCallId ?? id,
          tool: t?.tool ?? 'unknown',
          args: t?.args,
          status: t?.status ?? ToolEventStatus.pending,
          result: t?.result,
          error: t?.error,
          ts: ts,
          replyAt: _msToDateTime(t?.replyAtMs),
          startedAt: _msToDateTime(t?.startedAtMs),
          endedAt: _msToDateTime(t?.endedAtMs),
          durationMs: t?.durationMs,
        );
      case MsgRole.compaction:
        return CompactionMsg(
          id: id,
          summary: text,
          tokensBefore: tokensBefore,
          ts: ts,
        );
    }
  }

  static DateTime? _msToDateTime(int? ms) =>
      ms == null ? null : DateTime.fromMillisecondsSinceEpoch(ms);
}

/// Tool request + result collapsed into a single persisted shape.
///
/// Plan/172 — the execution window, all in epoch ms so it survives the JSON
/// roundtrip without timezone surprises. Absent (null) on rows written before
/// plan/172 and whenever the producer could not know the value:
/// - `replyAtMs`:  when the LLM reply that issued the call started;
/// - `startedAtMs`: when the tool started executing;
/// - `endedAtMs`:   when it finished;
/// - `durationMs`:  wall time of `execute()`.
/// The sync layer is the only writer (live frames and replayed history derive
/// them; see `SyncService`).
class ToolEventData {
  final String toolCallId;
  final String tool;
  final dynamic args;
  final ToolEventStatus status;
  final dynamic result;
  final String? error;

  /// Plan/172 — execution window, epoch ms (see the class doc).
  final int? replyAtMs;
  final int? startedAtMs;
  final int? endedAtMs;
  final int? durationMs;

  const ToolEventData({
    required this.toolCallId,
    required this.tool,
    this.args,
    this.status = ToolEventStatus.pending,
    this.result,
    this.error,
    this.replyAtMs,
    this.startedAtMs,
    this.endedAtMs,
    this.durationMs,
  });

  /// Copies with a new lifecycle ([status], [result], [error]); the timing
  /// window is carried over. Use [withTiming] to change it.
  ToolEventData copyWith({
    ToolEventStatus? status,
    dynamic result,
    String? error,
  }) => withTiming(
    status: status ?? this.status,
    result: result ?? this.result,
    error: error ?? this.error,
    replyAtMs: replyAtMs,
    startedAtMs: startedAtMs,
    endedAtMs: endedAtMs,
    durationMs: durationMs,
  );

  /// Plan/172 — replaces the execution window (and optionally the lifecycle)
  /// in one step. Every timing argument is take-it-or-leave-it: passing `null`
  /// STORES null, unlike [copyWith], so a writer must pass the values it wants
  /// to keep explicitly. Callers in `SyncService` compute the full set first.
  ToolEventData withTiming({
    ToolEventStatus? status,
    dynamic result,
    String? error,
    int? replyAtMs,
    int? startedAtMs,
    int? endedAtMs,
    int? durationMs,
  }) => ToolEventData(
    toolCallId: toolCallId,
    tool: tool,
    args: args,
    status: status ?? this.status,
    result: result ?? this.result,
    error: error ?? this.error,
    replyAtMs: replyAtMs,
    startedAtMs: startedAtMs,
    endedAtMs: endedAtMs,
    durationMs: durationMs,
  );

  /// Plan/172 — how many of the four timing fields this row knows.
  int get timingFieldCount => [
    replyAtMs,
    startedAtMs,
    endedAtMs,
    durationMs,
  ].where((v) => v != null).length;

  Map<String, dynamic> toJson() => {
    'tool_call_id': toolCallId,
    'tool': tool,
    'args': args,
    'status': status.name,
    'result': result,
    'error': error,
    // Plan/172 — omitted (not null) when unknown: a pre-172 row and a row
    // with no known timing stay byte-identical on disk.
    if (replyAtMs != null) 'reply_at': replyAtMs,
    if (startedAtMs != null) 'started_at': startedAtMs,
    if (endedAtMs != null) 'ended_at': endedAtMs,
    if (durationMs != null) 'duration_ms': durationMs,
  };

  factory ToolEventData.fromJson(Map<String, dynamic> j) => ToolEventData(
    toolCallId: j['tool_call_id'] as String,
    tool: (j['tool'] as String?) ?? 'unknown',
    args: j['args'],
    status: ToolEventStatus.values.firstWhere(
      (s) => s.name == j['status'],
      orElse: () => ToolEventStatus.completed,
    ),
    result: j['result'],
    error: j['error'] as String?,
    replyAtMs: (j['reply_at'] as num?)?.toInt(),
    startedAtMs: (j['started_at'] as num?)?.toInt(),
    endedAtMs: (j['ended_at'] as num?)?.toInt(),
    durationMs: (j['duration_ms'] as num?)?.toInt(),
  );
}
