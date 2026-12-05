/// Plan 177 — the audit trail of the localhost API.
///
/// Every request leaves one durable line, whether it ran, was refused for
/// a missing token or an unknown route, was denied by the user, or timed
/// out waiting for them. The server writes the line BEFORE it answers, so
/// a caller that got a result can rely on the trail having it (plan 171:
/// "a missing badge is a two-file lookup").
///
/// The trail lives in a Hive box, like everything else the app keeps. Keys
/// are numbers that only grow, so "newest last" is the box order.
library;

import 'package:app/data/local/boxes.dart';
import 'package:app/domain/contracts/service.dart';
import 'package:hive_flutter/hive_flutter.dart';

/// What became of a request. Kept as plain strings because the line is
/// read by people and by the brain, in the API and in the box.
abstract final class ApiDecision {
  static const ran = 'ran';
  static const refused = 'refused';
  static const confirmed = 'confirmed';
  static const denied = 'denied';
  static const timeout = 'timeout';
}

class ApiAuditEntry {
  final DateTime at;
  final String method;
  final String path;

  /// One of [ApiDecision].
  final String decision;

  /// HTTP status the caller received.
  final int status;

  /// Handling time, audit write excluded.
  final int ms;

  /// Why a request was refused: 'unauthorized', 'unknown_route', …
  final String? reason;

  const ApiAuditEntry({
    required this.at,
    required this.method,
    required this.path,
    required this.decision,
    required this.status,
    required this.ms,
    this.reason,
  });

  /// One line, plan 171 room-log style:
  /// `2026-12-04T19:30:00.123Z api method=POST path=/queue decision=ran
  /// status=201 ms=3`
  String toLine() {
    final reason = this.reason;
    return '${at.toUtc().toIso8601String()} api method=$method path=$path '
        'decision=$decision status=$status ms=$ms'
        '${reason == null ? '' : ' reason="$reason"'}';
  }

  Map<String, dynamic> toJson() => {
    'at': at.millisecondsSinceEpoch,
    'method': method,
    'path': path,
    'decision': decision,
    'status': status,
    'ms': ms,
    'reason': reason,
  };

  factory ApiAuditEntry.fromJson(Map<String, dynamic> j) {
    final at = j['at'];
    return ApiAuditEntry(
      at: at is num
          ? DateTime.fromMillisecondsSinceEpoch(at.toInt())
          : DateTime.fromMillisecondsSinceEpoch(0),
      method: (j['method'] as String?) ?? '',
      path: (j['path'] as String?) ?? '',
      decision: (j['decision'] as String?) ?? '',
      status: (j['status'] as num?)?.toInt() ?? 0,
      ms: (j['ms'] as num?)?.toInt() ?? 0,
      reason: j['reason'] as String?,
    );
  }

  @override
  bool operator ==(Object other) =>
      other is ApiAuditEntry &&
      other.at == at &&
      other.method == method &&
      other.path == path &&
      other.decision == decision &&
      other.status == status &&
      other.ms == ms &&
      other.reason == reason;

  @override
  int get hashCode =>
      Object.hash(at, method, path, decision, status, ms, reason);
}

class ApiAuditLog extends Service {
  ApiAuditLog(this._boxes, {this.maxEntries = 2000})
    : assert(maxEntries > 0);

  final LocalBoxes _boxes;

  /// Rough cap. The trail is trimmed after a write, so it can exceed the
  /// cap by one entry at most.
  final int maxEntries;

  late final Box<dynamic> _box = _boxes.managerAuditBox();

  /// -1 until the first write reads the highest key on disk.
  int _nextKey = -1;

  /// Appends take turns, although the server answers requests side by
  /// side.
  Future<void> _writes = Future<void>.value();

  /// Add one entry. Durable when the returned future completes.
  ///
  /// Appends take turns. The key is allocated inside the turn, so two
  /// appends never share one and the order of the lines is the order the
  /// requests arrived in. What the turn really protects is the trim: each
  /// one sees the final length, so the cap holds exactly.
  Future<void> append(ApiAuditEntry entry) {
    final result = _writes.then((_) async {
      await _box.put(_useNextKey(), entry.toJson());
      final excess = _box.length - maxEntries;
      if (excess <= 0) return;
      final oldest = _box.keys.whereType<int>().toList()..sort();
      await _box.deleteAll(oldest.take(excess));
    });
    // A failed append is reported to its caller and still frees the turn.
    _writes = result.then<void>((_) {}, onError: (Object _) {});
    return result;
  }

  /// The newest [limit] entries, oldest first.
  Future<List<ApiAuditEntry>> recent({int limit = 100}) async {
    final rows = _box.values.whereType<Map>().toList();
    final start = rows.length > limit ? rows.length - limit : 0;
    return [
      for (final v in rows.skip(start))
        if (v['method'] is String)
          ApiAuditEntry.fromJson(Map<String, dynamic>.from(v)),
    ];
  }

  /// One more than the highest key ever used. The counter only grows,
  /// so keys are never reused, not even after a restart.
  int _useNextKey() {
    if (_nextKey < 0) {
      for (final k in _box.keys) {
        if (k is int && k >= _nextKey) _nextKey = k;
      }
    }
    _nextKey += 1;
    return _nextKey;
  }
}
