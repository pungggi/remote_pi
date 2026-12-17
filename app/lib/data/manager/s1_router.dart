/// Plan 177 — the front desk's router (System 1).
///
/// A **pure function**: text plus the live inventory in, a decision out.
/// No I/O, no clock, no state. Everything that makes routing testable lives
/// here; everything that needs the app lives in ManagerService.
///
/// Two rules from the grill are enforced by types, not by convention:
///
/// * **Quote, don't think.** The router returns the user's text
///   unchanged. There is no field for a rewritten instruction.
/// * **Never guess.** A target is returned only on an unambiguous match.
///   Anything else is [ManagerIntent.escalate].
library;

/// What the front desk should do with the user's words.
enum ManagerIntent {
  /// Send the text to an orchestrator.
  delegate,

  /// The user is asking what is in flight. Answer from the ledger; no
  /// model is involved.
  status,

  /// List the queue, or drop one entry by id.
  queueManage,

  /// Start, stop or restart a session.
  sessionControl,

  /// Open a session or project in the UI.
  navigate,

  /// The rules could not decide. The row waits for the brain or the user.
  escalate,
}

/// How soon the work is wanted. Metadata only; it never reorders the
/// user's words.
enum DelegationUrgency { normal, high }

/// One addressable orchestrator, as the front desk sees it right now.
///
/// The inventory is rebuilt on every classification because peers come and
/// go. Nothing here is stored.
class RouteTarget {
  final String epk;
  final String roomId;

  /// Shown to the user on a card: the room's name, else its repo folder.
  final String label;

  /// Nickname or session name of the paired PC, for display only. Two PCs
  /// can hold the same repo; this tells their cards apart.
  final String? peer;

  /// Working directory of the room, when it reported one.
  final String? repoPath;

  /// 'owner/repository' slug or local folder name, when the room reported
  /// git state.
  final String? repository;

  /// Current branch, when the room reported git state.
  final String? branch;

  /// A real agent holds the room right now. False for a dark room and for
  /// a keeper mirror (history only, nobody home to do the work). A room
  /// that is not live is still routable: the delegation waits in the queue
  /// instead of being refused.
  final bool live;

  const RouteTarget({
    required this.epk,
    required this.roomId,
    required this.label,
    this.peer,
    this.repoPath,
    this.repository,
    this.branch,
    this.live = false,
  });

  /// Lower-cased whole words a user may plausibly type to name this target:
  /// the label, the repository folder and the repository slug.
  ///
  /// The room id is NOT a token. Ids such as 'main' are ordinary words, and
  /// matching them would make most sentences look ambiguous.
  Set<String> get nameTokens => {
    for (final token in [label, _lastSegment(repoPath), _lastSegment(repository)])
      if (token != null && token.length > 1) token.toLowerCase(),
  };

  static String? _lastSegment(String? path) {
    if (path == null) return null;
    final parts = path
        .replaceAll('\\', '/')
        .split('/')
        .where((s) => s.isNotEmpty);
    return parts.isEmpty ? null : parts.last;
  }

  Map<String, dynamic> toJson() => {
    'epk': epk,
    'room_id': roomId,
    'label': label,
    'peer': peer,
    'repo_path': repoPath,
    'repository': repository,
    'branch': branch,
    'live': live,
  };

  @override
  bool operator ==(Object other) =>
      other is RouteTarget &&
      other.epk == epk &&
      other.roomId == roomId &&
      other.label == label &&
      other.peer == peer &&
      other.repoPath == repoPath &&
      other.repository == repository &&
      other.branch == branch &&
      other.live == live;

  @override
  int get hashCode => Object.hash(
    epk,
    roomId,
    label,
    peer,
    repoPath,
    repository,
    branch,
    live,
  );
}

/// The router's answer.
class RouteDecision {
  final ManagerIntent intent;
  final RouteTarget? target;
  final DelegationUrgency urgency;

  /// 0..1. How sure the deciding step was. Logged for tuning.
  final double confidence;

  /// Which step decided: 'rule', 'embedding', 'brain' or 'user'.
  final String decidedBy;

  /// A queue or session argument resolved by the rules, for example the
  /// words after "queue".
  final String? argument;

  const RouteDecision({
    required this.intent,
    required this.confidence,
    required this.decidedBy,
    this.target,
    this.urgency = DelegationUrgency.normal,
    this.argument,
  });

  static RouteDecision escalate(double confidence) => RouteDecision(
    intent: ManagerIntent.escalate,
    confidence: confidence,
    decidedBy: 'rule',
  );

  @override
  bool operator ==(Object other) =>
      other is RouteDecision &&
      other.intent == intent &&
      other.target == target &&
      other.urgency == urgency &&
      other.confidence == confidence &&
      other.decidedBy == decidedBy &&
      other.argument == argument;

  @override
  int get hashCode =>
      Object.hash(intent, target, urgency, confidence, decidedBy, argument);
}

/// What the user asked of the queue: the words after "queue".
class QueueCommand {
  /// True for "drop q3": remove that entry.
  final bool drop;

  /// The id named by a drop command.
  final String? id;

  /// False when the words are neither a list request nor a well-formed drop
  /// command. Nothing is changed then; the caller shows the list.
  final bool understood;

  const QueueCommand._(this.drop, this.id, this.understood);

  factory QueueCommand.parse(String? raw) {
    final t = (raw ?? '').trim().toLowerCase();
    if (t.isEmpty || t == 'list' || t == 'show') {
      return const QueueCommand._(false, null, true);
    }
    final m = _dropPattern.firstMatch(t);
    if (m != null) return QueueCommand._(true, m.group(1), true);
    return const QueueCommand._(false, null, false);
  }

  @override
  bool operator ==(Object other) =>
      other is QueueCommand &&
      other.drop == drop &&
      other.id == id &&
      other.understood == understood;

  @override
  int get hashCode => Object.hash(drop, id, understood);
}

/// Thresholds in one place. Each is derived from the labelled routing set
/// in s1_router_test.dart, not chosen by feel. Changing one means
/// re-measuring there.
abstract final class S1Thresholds {
  /// Below this, an embedding match is not a target. Slice 2.6 sets it
  /// from measurement; the rules-only router does not score below 1.
  static const double targetMatch = 0.8;

  /// An entry is shown as stale after this long without delivery. A
  /// visual flag only: nothing is ever dropped for being old.
  static const Duration staleAfter = Duration(hours: 24);
}

/// Classify [text] against the [inventory] the front desk sees right now.
///
/// Order of decision:
///
/// 1. Empty input escalates.
/// 2. Explicit control verbs (status, queue, session) win over any target
///    name in the sentence, because "status of relay" is a status request
///    and not a delegation to relay.
/// 3. A single unambiguous target name is a delegation to that target.
/// 4. Everything else escalates. The router never picks the "closest"
///    target: closest is a guess.
RouteDecision route(String text, List<RouteTarget> inventory) {
  final t = text.trim();
  if (t.isEmpty) return RouteDecision.escalate(0);

  final lower = t.toLowerCase();

  // --- status -------------------------------------------------------------
  if (_statusPattern.hasMatch(lower)) {
    return const RouteDecision(
      intent: ManagerIntent.status,
      confidence: 1,
      decidedBy: 'rule',
    );
  }

  // --- queue --------------------------------------------------------------
  final q = _queuePattern.firstMatch(lower);
  if (q != null) {
    return RouteDecision(
      intent: ManagerIntent.queueManage,
      confidence: 1,
      decidedBy: 'rule',
      argument: q.namedGroup('n'),
    );
  }

  // --- session control ----------------------------------------------------
  final s = _sessionPattern.firstMatch(lower);
  if (s != null) {
    final target = _singleMatch(inventory, s.namedGroup('name') ?? '');
    // "stop relay" with two relay rooms must not become "stop something".
    // Stopping the wrong session is worse than asking, same as navigating.
    if (target == null) return RouteDecision.escalate(0.5);
    return RouteDecision(
      intent: ManagerIntent.sessionControl,
      confidence: 1,
      decidedBy: 'rule',
      argument: s.namedGroup('verb'),
      target: target,
    );
  }

  // --- navigation ---------------------------------------------------------
  final n = _navigatePattern.firstMatch(lower);
  if (n != null) {
    final target = _singleMatch(inventory, n.namedGroup('name') ?? '');
    // "open relay" with no such room is not navigable: escalate rather
    // than open something else.
    if (target != null) {
      return RouteDecision(
        intent: ManagerIntent.navigate,
        confidence: 1,
        decidedBy: 'rule',
        target: target,
      );
    }
    return RouteDecision.escalate(0.5);
  }

  // --- delegation ---------------------------------------------------------
  final targets = _matches(inventory, lower);
  final urgency = _urgentPattern.hasMatch(lower)
      ? DelegationUrgency.high
      : DelegationUrgency.normal;
  if (targets.length == 1) {
    return RouteDecision(
      intent: ManagerIntent.delegate,
      confidence: 1,
      decidedBy: 'rule',
      target: targets.single,
      urgency: urgency,
    );
  }
  if (targets.length > 1) {
    // Two rooms both named in the sentence: the user has to say which.
    return RouteDecision.escalate(0.4);
  }
  if (_delegationShape.hasMatch(lower) && inventory.length == 1) {
    // "tell it to …" with exactly one possible recipient is unambiguous.
    return RouteDecision(
      intent: ManagerIntent.delegate,
      confidence: 0.9,
      decidedBy: 'rule',
      target: inventory.single,
      urgency: urgency,
    );
  }

  return RouteDecision.escalate(targets.isEmpty ? 0.2 : 0.4);
}

/// Every inventory entry with a name token in the text, as a whole word.
/// A room called app must not match "apply", and relay must not match
/// "relay-app": '-', '_' and digits belong to a word.
List<RouteTarget> _matches(List<RouteTarget> inventory, String lower) {
  final out = <RouteTarget>[];
  for (final target in inventory) {
    for (final token in target.nameTokens) {
      // Raw string: `$` is the regex end-of-input anchor, not an
      // interpolation.
      final pattern = r'(^|[^a-z0-9_-])TOKEN($|[^a-z0-9_-])'.replaceFirst(
        'TOKEN',
        RegExp.escape(token),
      );
      if (RegExp(pattern).hasMatch(lower)) {
        out.add(target);
        break;
      }
    }
  }
  return out;
}

RouteTarget? _singleMatch(List<RouteTarget> inventory, String name) {
  final n = name.trim();
  if (n.isEmpty) return null;
  final hits = _matches(inventory, n.toLowerCase());
  return hits.length == 1 ? hits.single : null;
}

final RegExp _statusPattern = RegExp(
  r'^(what\s+)?(status\b|where\s+do\s+(things|we|they)\s+stand|what\s+do\s+(things|we|they)\s+stand|what\s+is\s+(running|in\s+flight|my\s+status|the\s+status|going\s+on)|in\s+flight\b)',
);
final RegExp _queuePattern = RegExp(
  r'^(show\s+|list\s+)?queue\b(?:\s+(?<n>.*))?$',
);
final RegExp _dropPattern = RegExp(r'^(?:drop|remove|rm)\s+(q\d+)$');
final RegExp _sessionPattern = RegExp(
  r'^(?<verb>stop|start|restart|kill)\s+(?:the\s+|session\s+)?(?<name>[a-z0-9_./-]+)',
);
final RegExp _navigatePattern = RegExp(
  r'^(?:open|show|go\s+to)\s+(?<name>[a-z0-9_./-]+)',
);
final RegExp _delegationShape = RegExp(
  r'^(tell|ask|send\s+to|delegate\s+to)\b',
);
final RegExp _urgentPattern = RegExp(r'\b(urgent|asap|now|immediately)\b');
