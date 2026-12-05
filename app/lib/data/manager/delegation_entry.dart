/// Plan 177 — one delegation held by the front desk's durable queue.
///
/// The queue exists because a delegation aimed at an orchestrator that is
/// offline must not be lost, and because the user's words must reach that
/// orchestrator **unchanged**. Both rules live in this type:
///
/// * [DelegationEntry.text] is set once, in the constructor. There is no
///   setter and no copyWith for it. Nothing on the phone may rewrite what
///   the user said.
/// * [DelegationEntry.state] follows a fixed lifecycle
///   (queued → sent → delivered, sent → failed → queued by an explicit
///   retry, any → removed). See [DelegationState].
///
/// This is NOT the Pi-side follow-up queue (QueuedMsg in SyncService),
/// which is a live session's own list while it is busy. That queue is
/// online-only and owned by the Pi. This one is owned by the phone and
/// survives restarts and dead networks.
library;

/// Lifecycle of a DelegationEntry.
///
/// * queued → sent → delivered: the happy path.
/// * sent → failed: the Pi said no. Nothing ran.
/// * failed → queued: an explicit retry, never an automatic one.
/// * any → removed: terminal.
///
/// There is no way back from sent to queued: a delegation that was sent is
/// never re-queued silently, because a duplicate would start the work twice.
enum DelegationState { queued, sent, delivered, removed, failed }

/// Snapshot of what the front desk knew when the user spoke. Sent with the
/// verbatim text so the orchestrator can judge what still applies after a
/// long wait. None of it is required; an entry queued with no resolved
/// target still waits rather than guessing.
class DelegationContext {
  /// Repository path of the target, when known.
  final String? repoPath;

  /// Last prompt seen in the target room before enqueue. Not captured yet
  /// (slice 3 decides what the orchestrator needs on arrival).
  final String? lastPrompt;

  /// Branch of the target repo at enqueue time, when known.
  final String? branch;

  const DelegationContext({this.repoPath, this.lastPrompt, this.branch});

  Map<String, dynamic> toJson() => {
    if (repoPath != null) 'repo_path': repoPath,
    if (lastPrompt != null) 'last_prompt': lastPrompt,
    if (branch != null) 'branch': branch,
  };

  factory DelegationContext.fromJson(Map<String, dynamic> j) =>
      DelegationContext(
        repoPath: j['repo_path'] as String?,
        lastPrompt: j['last_prompt'] as String?,
        branch: j['branch'] as String?,
      );

  @override
  bool operator ==(Object other) =>
      other is DelegationContext &&
      other.repoPath == repoPath &&
      other.lastPrompt == lastPrompt &&
      other.branch == branch;

  @override
  int get hashCode => Object.hash(repoPath, lastPrompt, branch);
}

class DelegationEntry {
  /// Stable, short id: q1, q2, … Read on a card, typed in "queue drop q3".
  final String id;

  /// The user's words, exactly as typed. Immutable by construction.
  final String text;

  /// Resolved orchestrator, or null when no step has picked one yet.
  final String? targetEpk;
  final String? targetRoomId;

  /// When the user said it. Drives the staleness flag and tells the
  /// orchestrator how old the request is.
  final DateTime queuedAt;

  final DelegationContext context;
  final DelegationState state;

  /// Id of the user message on the wire, once sent. It ties the queue row
  /// to the room's transcript: the echo and the stored history carry the
  /// same id, so delivery can be confirmed long after the fact.
  final String? wireId;

  /// Confidence at enqueue, kept for the card and for tuning.
  final double confidence;

  /// True when the brain, not the rules, produced the route. Recorded so
  /// the escalation rate is measurable.
  final bool decidedByBrain;

  const DelegationEntry({
    required this.id,
    required this.text,
    required this.queuedAt,
    this.targetEpk,
    this.targetRoomId,
    this.context = const DelegationContext(),
    this.state = DelegationState.queued,
    this.wireId,
    this.confidence = 0,
    this.decidedByBrain = false,
  });

  bool get hasTarget => targetEpk != null && targetRoomId != null;

  /// A transition the state machine does not allow (including any move
  /// out of removed) returns the same instance, so a late or duplicated
  /// event can never regress a row.
  DelegationEntry transition(DelegationState next, {String? wireId}) {
    if (!_canTransition(state, next)) return this;
    return DelegationEntry(
      id: id,
      text: text,
      targetEpk: targetEpk,
      targetRoomId: targetRoomId,
      queuedAt: queuedAt,
      context: context,
      state: next,
      wireId: wireId ?? this.wireId,
      confidence: confidence,
      decidedByBrain: decidedByBrain,
    );
  }

  static bool _canTransition(DelegationState from, DelegationState to) {
    if (from == to) return false;
    if (to == DelegationState.removed) return true;
    switch (from) {
      case DelegationState.queued:
        return to == DelegationState.sent;
      case DelegationState.sent:
        return to == DelegationState.delivered || to == DelegationState.failed;
      case DelegationState.failed:
        // Only by an explicit retry: a refusal is never retried on its own.
        return to == DelegationState.queued;
      case DelegationState.delivered:
      case DelegationState.removed:
        return false;
    }
  }

  /// Point a still-queued row at its orchestrator: the rules' match, the
  /// brain's answer, or the user's choice. While queued the target may be
  /// corrected as often as needed, because nothing has been sent. Once
  /// sent the destination is history and this returns the same instance.
  DelegationEntry withTarget({
    required String epk,
    required String roomId,
    double confidence = 1,
    bool decidedByBrain = false,
    DelegationContext? context,
  }) {
    if (state != DelegationState.queued) return this;
    if (targetEpk == epk &&
        targetRoomId == roomId &&
        this.confidence == confidence &&
        this.decidedByBrain == decidedByBrain &&
        context == null) {
      return this;
    }
    return DelegationEntry(
      id: id,
      text: text,
      targetEpk: epk,
      targetRoomId: roomId,
      queuedAt: queuedAt,
      context: context ?? this.context,
      state: state,
      wireId: wireId,
      confidence: confidence,
      decidedByBrain: decidedByBrain,
    );
  }

  Map<String, dynamic> toJson() => {
    'id': id,
    'text': text,
    'target_epk': targetEpk,
    'target_room_id': targetRoomId,
    'queued_at': queuedAt.millisecondsSinceEpoch,
    'context': context.toJson(),
    'state': state.name,
    if (wireId != null) 'wire_id': wireId,
    'confidence': confidence,
    'decided_by_brain': decidedByBrain,
  };

  factory DelegationEntry.fromJson(Map<String, dynamic> j) {
    final queuedAt = j['queued_at'];
    return DelegationEntry(
      id: j['id'] as String,
      text: j['text'] as String,
      targetEpk: j['target_epk'] as String?,
      targetRoomId: j['target_room_id'] as String?,
      queuedAt: queuedAt is num
          ? DateTime.fromMillisecondsSinceEpoch(queuedAt.toInt())
          : DateTime.fromMillisecondsSinceEpoch(0),
      context: j['context'] is Map<String, dynamic>
          ? DelegationContext.fromJson(j['context'] as Map<String, dynamic>)
          : const DelegationContext(),
      state: DelegationState.values.firstWhere(
        (s) => s.name == j['state'],
        orElse: () => DelegationState.queued,
      ),
      confidence: (j['confidence'] as num?)?.toDouble() ?? 0,
      decidedByBrain: j['decided_by_brain'] == true,
      wireId: j['wire_id'] as String?,
    );
  }

  @override
  bool operator ==(Object other) =>
      other is DelegationEntry &&
      other.id == id &&
      other.text == text &&
      other.targetEpk == targetEpk &&
      other.targetRoomId == targetRoomId &&
      other.queuedAt == queuedAt &&
      other.context == context &&
      other.state == state &&
      other.wireId == wireId &&
      other.confidence == confidence &&
      other.decidedByBrain == decidedByBrain;

  @override
  int get hashCode => Object.hash(
    id,
    text,
    targetEpk,
    targetRoomId,
    queuedAt,
    context,
    state,
    wireId,
    confidence,
    decidedByBrain,
  );
}
