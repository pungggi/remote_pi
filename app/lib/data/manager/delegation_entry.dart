/// Plan 177 — one delegation held by the front desk's durable queue.
///
/// The queue exists because a delegation aimed at an orchestrator that is
/// offline must not be lost, and because the user's words must reach that
/// orchestrator **unchanged**. Both rules live in this type:
///
/// * [DelegationEntry.text] is set once, in the constructor. There is no
///   setter and no copyWith for it. Nothing on the phone may rewrite what
///   the user said.
/// * [DelegationEntry.state] only moves forward
///   (queued → sent → delivered, or removed). See [DelegationState].
///
/// This is NOT the Pi-side follow-up queue (QueuedMsg in SyncService),
/// which is a live session's own list while it is busy. That queue is
/// online-only and owned by the Pi. This one is owned by the phone and
/// survives restarts and dead networks.
library;

/// Forward-only lifecycle of a DelegationEntry.
///
/// removed is terminal and reachable from any other state. There is no way
/// back to queued: a delegation that was sent is never re-queued silently,
/// because a duplicate would start the work twice.
enum DelegationState { queued, sent, delivered, removed }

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
    this.confidence = 0,
    this.decidedByBrain = false,
  });

  bool get hasTarget => targetEpk != null && targetRoomId != null;

  /// Forward-only transition. Returns the same instance for a transition
  /// the state machine does not allow (including any move out of
  /// removed), so a late or duplicated event can never regress a row.
  DelegationEntry transition(DelegationState next) {
    if (!_canTransition(state, next)) return this;
    return DelegationEntry(
      id: id,
      text: text,
      targetEpk: targetEpk,
      targetRoomId: targetRoomId,
      queuedAt: queuedAt,
      context: context,
      state: next,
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
        return to == DelegationState.delivered;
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
    confidence,
    decidedByBrain,
  );
}
