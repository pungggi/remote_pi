// Plan/31 — local SSOT box layer (Hive v2).
//
// Three families of box in a NEW namespace (`rp_v2`); v1 (`session_history`,
// the blob snapshot) is abandoned without migration (#6 — re-sync from the Pi
// on first boot). The `runtime` box is VOLATILE: wiped on every boot (#3) so
// connection/presence never report stale online across restarts.
//
//   DURABLE  msgs_<epk>__<roomId>   key = seq (int)        → MessageRecord
//   DURABLE  sessions_index         key = <epk>:<roomId>   → SessionIndexRecord
//   DURABLE  notify_prefs           key = <epk>:<roomId>   → bool (Plan 132,
//                                 default ON — explicit false opts out)
//                                 key = permission_asked  → bool (Plan 141,
//                                 once-per-install ask flag, SHARED by both
//                                 notification facades)
//   DURABLE  read_markers           key = <epk>:<roomId>   → int (Plan/149:
//                                 last-read seq; unread = msgs box rows
//                                 past it — NEVER a counter, plan/111=30 ev)
//   DURABLE  last_opened            key = <epk>:<roomId>   → int (Plan/188:
//                                 epoch-ms when the app last attached to the
//                                 session for reading)
//   DURABLE  delegation_queue       key = <entry id>         → Map (Plan/177:
//                                 front desk's outbox toward offline
//                                 orchestrators; text is IMMUTABLE, state
//                                 forward-only; removed rows are hidden,
//                                 not deleted)
//   DURABLE  manager_audit          key = <counter>          → Map (Plan/177:
//                                 one line per localhost-API request; keys
//                                 only grow, trimmed to a cap)
//   DURABLE  parked_attachments     key = <message id>         → Map (Plan/189:
//                                 an attachment send the Pi has not taken,
//                                 whole, with every image; removed when it
//                                 leaves, is delivered or is discarded)
//   VOLATILE runtime  (wiped@boot)  key = <epk>:<roomId>   → RuntimeRecord

import 'package:app/data/local/records/parked_attachment_record.dart';
import 'package:app/data/transport/epk_encoding.dart';
import 'package:hive_flutter/hive_flutter.dart';

const String _kNamespace = 'rp_v2';
const String _kSessionsIndex = 'sessions_index';
const String _kRuntime = 'runtime';
const String _kNotifyPrefs = 'notify_prefs';
const String _kReadMarkers = 'read_markers';
const String _kLastOpened = 'last_opened';
const String _kDelegationQueue = 'delegation_queue';
const String _kManagerAudit = 'manager_audit';
const String _kParkedAttachments = 'parked_attachments';

/// Plan/189 — a record in `parked_attachments` holds image bytes (about 0.2
/// to 2 MB per image), a thousand times a row of the other boxes. Rewrite the
/// file as soon as a handful of superseded or removed records has piled up,
/// not after the default 60.
bool _compactParkedAttachments(int entries, int deletedEntries) =>
    deletedEntries > 4;

/// Facade over the v2 Hive boxes. A single instance is shared by the
/// [SyncService] (writer) and the read repositories (readers) so they observe
/// the same open box objects (`Hive.openBox` is idempotent).
class LocalBoxes {
  static bool _initialized = false;

  /// `true` once [init]/[initForTest] has opened the common boxes. Lets
  /// UI-layer callers skip OPTIONAL box work in environments without
  /// storage (plain ViewModel tests never init Hive).
  static bool get isInitialized => _initialized;

  /// Open the v2 namespace and the always-on boxes; **wipe `runtime`** before
  /// anything subscribes (#3 / Risk 2). Call once during bootstrap, before
  /// `runApp` and before any read-repo is constructed.
  static Future<void> init() async {
    if (_initialized) return;
    await Hive.initFlutter(_kNamespace);
    await _openCommon();
    _initialized = true;
  }

  /// For tests: open against a custom directory. Unlike [init] this always
  /// re-opens + wipes the volatile box, so a second call simulates a restart
  /// (and lets tests assert the wipe).
  static Future<void> initForTest(String path) async {
    if (!_initialized) Hive.init(path);
    await _openCommon();
    _initialized = true;
  }

  static Future<void> _openCommon() async {
    await Hive.openBox<dynamic>(_kSessionsIndex);
    // Plan/132 — per-session completion-notification toggles (durable).
    await Hive.openBox<dynamic>(_kNotifyPrefs);
    // Plan/149 — per-session last-read seq markers (durable; unread
    // survives restarts).
    await Hive.openBox<dynamic>(_kReadMarkers);
    // Plan/188 — per-session last-opened epoch-ms stamps (durable).
    await Hive.openBox<dynamic>(_kLastOpened);
    // Plan/177 — the front desk's durable delegation queue. Opened with the
    // always-on boxes so a queued delegation is readable before any UI.
    await Hive.openBox<dynamic>(_kDelegationQueue);
    // Plan/177 — the localhost API's audit trail. Durable: the trail must
    // outlive the process that wrote it.
    await Hive.openBox<dynamic>(_kManagerAudit);
    // Plan/189 — attachments the Pi has not taken wait here, so an OS kill
    // does not lose what the user picked.
    await Hive.openBox<dynamic>(
      _kParkedAttachments,
      compactionStrategy: _compactParkedAttachments,
    );
    final runtime = await Hive.openBox<dynamic>(_kRuntime);
    await runtime.clear(); // VOLATILE — zero on boot (#3)
  }

  Box<dynamic> sessionsIndexBox() => Hive.box<dynamic>(_kSessionsIndex);

  Box<dynamic> runtimeBox() => Hive.box<dynamic>(_kRuntime);

  /// Plan/132 — per-session completion-notification toggles. Key is
  /// `<epk>:<roomId>` (same shape as [sessionKey]); value is a `bool`.
  Box<dynamic> notifyPrefsBox() => Hive.box<dynamic>(_kNotifyPrefs);

  /// Plan/149 — per-session last-read seq markers. Key is
  /// `<epk>:<roomId>`; value is the highest seq the user actually saw
  /// (written on chat open). Unread = msgs box rows with seq > marker,
  /// counted on demand — never stored (plan/111 verdict: derived state
  /// drifts; the box rows are the SSOT).
  Box<dynamic> readMarkersBox() => Hive.box<dynamic>(_kReadMarkers);

  /// Plan/188 — box name for per-session last-opened stamps.
  static const String kLastOpened = _kLastOpened;

  /// Plan/188 — whether [lastOpenedBox] is currently open. Guards callers in
  /// Hive-less tests or after `Hive.close()` in teardown.
  bool get isLastOpenedBoxOpen => Hive.isBoxOpen(_kLastOpened);

  /// Plan/188 — per-session last-opened epoch-ms stamps. Key is
  /// `<epk>:<roomId>` (same shape as [readMarkersBox]); value is `int` ms.
  Box<dynamic> lastOpenedBox() => Hive.box<dynamic>(_kLastOpened);

  /// Plan/188 — epoch-ms when `(epk, roomId)` was last opened for reading,
  /// or `null` when unknown (never opened or box closed).
  int? lastOpenedAt(String epk, String roomId) {
    if (!isLastOpenedBoxOpen) return null;
    final raw = lastOpenedBox().get(sessionKey(epk, roomId));
    return raw is num ? raw.toInt() : null;
  }

  /// Plan/188 — record that `(epk, roomId)` was opened for reading. Never
  /// moves an existing stamp backwards (mirrors [markRead]).
  void markOpened(String epk, String roomId, [int? atMs]) {
    if (!isLastOpenedBoxOpen) return;
    final ts = atMs ?? DateTime.now().millisecondsSinceEpoch;
    final key = sessionKey(epk, roomId);
    final box = lastOpenedBox();
    final current = box.get(key);
    if (current is! num || ts > current.toInt()) {
      box.put(key, ts);
    }
  }

  /// Plan/188 — remove the open stamp for a deleted session so it leaves no
  /// orphan entry.
  void deleteLastOpened(String epk, String roomId) {
    if (!isLastOpenedBoxOpen) return;
    lastOpenedBox().delete(sessionKey(epk, roomId));
  }

  /// Plan/177 — name of the durable delegation-queue box (the queue
  /// checks `Hive.isBoxOpen` against it before reading).
  static const String kDelegationQueue = _kDelegationQueue;

  /// Plan/177 — the front desk's outbox toward orchestrators. Key is the
  /// entry id; value is a `DelegationEntry` map. Durable.
  Box<dynamic> delegationQueueBox() => Hive.box<dynamic>(_kDelegationQueue);

  /// Plan/177 — the localhost API's audit trail. Key is a number that only
  /// grows; value is an `ApiAuditEntry` map. Durable.
  Box<dynamic> managerAuditBox() => Hive.box<dynamic>(_kManagerAudit);

  /// Plan/189 — whether [parkedAttachmentsBox] is open. Guards callers in
  /// Hive-less tests (plain ViewModel tests never init storage).
  bool get isParkedAttachmentsBoxOpen => Hive.isBoxOpen(_kParkedAttachments);

  /// Plan/189 — parked attachment sends, one [ParkedAttachmentRecord] per
  /// message id. Durable, so an OS kill does not lose a picked attachment.
  Box<dynamic> parkedAttachmentsBox() => Hive.box<dynamic>(_kParkedAttachments);

  /// Plan/189 — keep [record] (a new park, or a new reason for a parked one).
  void putParkedAttachment(ParkedAttachmentRecord record) {
    if (!isParkedAttachmentsBoxOpen) return;
    parkedAttachmentsBox().put(record.id, record.toJson());
  }

  /// Plan/189 — the parked attachments of `(epk, roomId)`, in the order they
  /// were parked. A row that is not a parked attachment is dropped.
  List<ParkedAttachmentRecord> parkedAttachments(String epk, String roomId) {
    if (!isParkedAttachmentsBoxOpen) return const [];
    final box = parkedAttachmentsBox();
    final key = sessionKey(epk, roomId);
    final out = <ParkedAttachmentRecord>[];
    for (final entry in box.toMap().entries) {
      final record = ParkedAttachmentRecord.fromJson(entry.value);
      if (record == null) {
        box.delete(entry.key);
        continue;
      }
      if (LocalBoxes.sessionKey(record.epk, record.room) == key) {
        out.add(record);
      }
    }
    out.sort((a, b) => a.order.compareTo(b.order));
    return out;
  }

  /// Plan/189 — the attachment left, was delivered, or was discarded.
  void forgetParkedAttachment(String id) {
    if (!isParkedAttachmentsBoxOpen) return;
    parkedAttachmentsBox().delete(id);
  }

  /// Plan/189 — the session is gone, and with it what it still held.
  void forgetParkedAttachments(String epk, String roomId) {
    if (!isParkedAttachmentsBoxOpen) return;
    final box = parkedAttachmentsBox();
    final key = sessionKey(epk, roomId);
    for (final entry in box.toMap().entries) {
      final record = ParkedAttachmentRecord.fromJson(entry.value);
      final same =
          record != null &&
          LocalBoxes.sessionKey(record.epk, record.room) == key;
      // A row that is not a parked attachment goes with the others.
      if (record == null || same) box.delete(entry.key);
    }
  }

  /// Plan/141 — durable key in [notifyPrefsBox]: `true` once the proactive
  /// POST_NOTIFICATIONS ask has been made on this install. SHARED by both
  /// notification facades (waiting-for-input AND session-completion): one
  /// denial covers both — neither ever re-asks unbidden; the recovery path
  /// is the OS notification settings for the app.
  static const String kPermissionAskedKey = 'permission_asked';

  /// Plan/149 — number of unread messages for a session: msgs box rows
  /// with `seq > lastReadSeq`. Returns 0 for unknown sessions / empty
  /// boxes. Sync-ish: only touches the already-open boxes; callers that
  /// might hit a cold session should await [msgsBox] first.
  ///
  /// A MISSING marker means "nothing has been read" — modeled as -1, not
  /// 0: seqs are allocated from zero (SyncService), so a default of 0
  /// would permanently hide the first unread row and report 0 unread for
  /// a one-message session (PR #71 review).
  int unreadCount(String epk, String roomId) {
    if (!isMsgsBoxOpen(epk, roomId)) return 0;
    final box = openMsgsBox(epk, roomId);
    final lastRead =
        (readMarkersBox().get(sessionKey(epk, roomId)) as int?) ?? -1;
    var n = 0;
    for (final k in box.keys) {
      if (k is int && k > lastRead) n++;
    }
    return n;
  }

  /// Plan/149 — mark a session read up to [upToSeq] (chat open). Never
  /// moves the marker backwards (a racing delivery for an older replayed
  /// seq must not clear newer unread).
  void markRead(String epk, String roomId, int upToSeq) {
    final markers = readMarkersBox();
    final current = (markers.get(sessionKey(epk, roomId)) as int?) ?? -1;
    if (upToSeq > current) markers.put(sessionKey(epk, roomId), upToSeq);
  }

  /// Plan/149 (PR #71 review) — wipe the read marker when a room's local
  /// message history resets (session_new / new-conversation detection):
  /// seqs restart at 0, so a stale marker (e.g. 100) would suppress every
  /// unread row until the new conversation's seq passes it.
  void clearReadMarker(String epk, String roomId) {
    readMarkersBox().delete(sessionKey(epk, roomId));
  }

  /// Per-session message box. Lazily opened; idempotent (returns the already
  /// open box on subsequent calls).
  Future<Box<dynamic>> msgsBox(String epk, String roomId) =>
      Hive.openBox<dynamic>(msgsBoxName(epk, roomId));

  /// Synchronous accessor for a msgs box known to be open already.
  Box<dynamic> openMsgsBox(String epk, String roomId) =>
      Hive.box<dynamic>(msgsBoxName(epk, roomId));

  bool isMsgsBoxOpen(String epk, String roomId) =>
      Hive.isBoxOpen(msgsBoxName(epk, roomId));

  /// Grouped-Home (by-model) preview — the text of the session's most
  /// recent user prompt, or `null` when unknown (box not open yet, no
  /// user row, or only image-only sends). Picks the user row with the
  /// highest `ts` (seq is storage order, not chronology, once backward
  /// history paging appends older pages with fresh seqs). Whitespace is
  /// collapsed by the caller for a single-line subtitle.
  String? lastUserPrompt(String epk, String roomId) {
    if (!isMsgsBoxOpen(epk, roomId)) return null;
    final box = openMsgsBox(epk, roomId);
    String? bestText;
    var bestTs = -1;
    var bestSeq = -1;
    for (final entry in box.toMap().entries) {
      final value = entry.value;
      if (value is! Map) continue;
      if (value['role'] != 'user') continue;
      final text = (value['text'] as String?)?.trim();
      if (text == null || text.isEmpty) continue; // image-only send
      final ts = (value['ts'] as num?)?.toInt() ?? 0;
      final seq = entry.key is int ? entry.key as int : -1;
      if (ts > bestTs || (ts == bestTs && seq > bestSeq)) {
        bestTs = ts;
        bestSeq = seq;
        bestText = text;
      }
    }
    return bestText;
  }

  /// Plan/160 — epoch-ms of the session's most recent assistant row
  /// (the last completed response), or `null` when unknown (box not open
  /// yet or no response yet). Same `ts`/`seq` tie-break as
  /// [lastUserPrompt]: `ts` is chronology, `seq` breaks ties for replayed
  /// history pages.
  int? lastAssistantTs(String epk, String roomId) =>
      _lastMessageTsFor(epk, roomId, role: 'assistant');

  /// Plan/188 — epoch-ms of the session's most recent message row of any
  /// role, or `null` when unknown (box not open yet or no rows). Same
  /// `ts`/`seq` tie-break as [lastAssistantTs]; reads map fields directly
  /// without JSON parsing.
  int? lastMessageTs(String epk, String roomId) =>
      _lastMessageTsFor(epk, roomId);

  int? _lastMessageTsFor(String epk, String roomId, {String? role}) {
    if (!isMsgsBoxOpen(epk, roomId)) return null;
    final box = openMsgsBox(epk, roomId);
    var bestTs = -1;
    var bestSeq = -1;
    var found = false;
    for (final entry in box.toMap().entries) {
      final value = entry.value;
      if (value is! Map) continue;
      if (role != null && value['role'] != role) continue;
      final ts = (value['ts'] as num?)?.toInt() ?? 0;
      final seq = entry.key is int ? entry.key as int : -1;
      if (ts > bestTs || (ts == bestTs && seq > bestSeq)) {
        bestTs = ts;
        bestSeq = seq;
        found = true;
      }
    }
    return found ? bestTs : null;
  }

  /// `:` and the epk's `/`+`=` would break the on-disk filename — sanitise to
  /// the url-safe, unpadded epk form (same approach as the v1 store).
  static String msgsBoxName(String epk, String roomId) =>
      'msgs_${toAppEpk(epk)}__$roomId';

  static String sessionKey(String epk, String roomId) => '$epk:$roomId';
}
