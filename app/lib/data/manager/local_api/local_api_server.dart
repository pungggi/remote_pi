/// Plan 177 — the front desk's localhost API: the brain's hands.
///
/// The brain (a Pi session in Termux) drives the app through this server.
/// It is bound to 127.0.0.1 only and gated by a bearer token, because any
/// other app on the phone can reach the loopback address.
///
/// Three rules, each enforced here rather than hoped for:
///
/// * **The whitelist is code.** A request that matches no route is 404 and
///   audited. There is no catch-all handler.
/// * **Nothing irreversible runs unasked.** A route marked
///   [ApiRisk.requiresConfirmation] has to call `confirm()`, which raises a
///   card and waits. A route that skips the call gets no result through.
/// * **Audited before answered.** The trail line is durable before the
///   caller sees a status code.
///
/// Nothing starts this server on its own. Until the brain exists (slice 3)
/// there is nobody to call it, so the app opens no socket.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:app/data/manager/delegation_entry.dart';
import 'package:app/data/manager/local_api/api_audit.dart';
import 'package:app/data/manager/local_api/api_token.dart';
import 'package:app/data/manager/manager_service.dart';
import 'package:app/data/manager/task_ledger.dart';
import 'package:app/domain/contracts/service.dart';
import 'package:flutter/foundation.dart';

/// What a route may do without asking the user.
enum ApiRisk {
  /// Reads state. Runs directly.
  readOnly,

  /// Changes state in a way a later call can undo. Runs directly.
  reversible,

  /// Cannot be undone. Runs only after the user approves the card.
  requiresConfirmation,
}

/// How a confirmation gate ended.
enum ConfirmationOutcome {
  /// The route does not need one.
  notRequired,

  /// The user approved.
  approved,

  /// The user refused.
  denied,

  /// Nobody answered in time.
  timedOut,
}

/// One parsed request, as a handler sees it.
class ApiRequest {
  final String method;

  /// Normalized: leading slash, no trailing slash, e.g. `/queue/q3`.
  final String path;

  /// Path placeholders, e.g. `{id}` → `q3`.
  final Map<String, String> params;

  /// Query string, decoded.
  final Map<String, String> query;

  /// The JSON object in the body. Empty when there was none.
  final Map<String, dynamic> body;

  const ApiRequest({
    required this.method,
    required this.path,
    required this.params,
    required this.query,
    required this.body,
  });
}

/// What a handler receives besides the request.
class ApiContext {
  const ApiContext._(this.request, this._confirm);

  final ApiRequest request;
  final Future<ConfirmationOutcome> Function() _confirm;

  /// Ask the user, through the app's confirmation card.
  ///
  /// A handler on an [ApiRisk.requiresConfirmation] route MUST call this
  /// before it changes anything. On any other route it returns
  /// [ConfirmationOutcome.notRequired] at once.
  Future<ConfirmationOutcome> confirm() => _confirm();
}

class ApiResponse {
  final int status;
  final Object? body;

  const ApiResponse(this.status, this.body);

  ApiResponse.ok(Map<String, Object?> body) : this(200, {'ok': true, ...body});

  ApiResponse.created(Map<String, Object?> body)
    : this(201, {'ok': true, ...body});

  ApiResponse.error(int status, String code, {String? detail})
    : this(status, {
        'ok': false,
        'error': code,
        'detail': ?detail,
      });
}

class ApiRoute {
  /// HTTP verb, upper case.
  final String method;

  /// Path with `{name}` placeholders, one path segment each.
  final String path;
  final ApiRisk risk;

  /// Card text. `{name}` placeholders are filled from the path.
  final String confirmSummary;
  final Future<ApiResponse> Function(ApiContext context) handler;

  const ApiRoute({
    required this.method,
    required this.path,
    required this.risk,
    required this.handler,
    this.confirmSummary = '',
  });
}

/// A card waiting for the user. The UI (slice 2.5) listens for these and
/// answers with [LocalApiServer.approve] or [LocalApiServer.deny].
class ApiConfirmation {
  final String id;
  final String method;
  final String path;
  final String summary;

  /// The request body, so the card can show exactly what would be done.
  final Map<String, dynamic> body;
  final DateTime raisedAt;

  const ApiConfirmation({
    required this.id,
    required this.method,
    required this.path,
    required this.summary,
    required this.body,
    required this.raisedAt,
  });
}

final RegExp _delegationId = RegExp(r'^q\d+$');
final RegExp _placeholder = RegExp(r'\{(\w+)\}');

/// The day-one routes. Adding one means adding its risk class here, in
/// the same change: the whitelist is this list.
///
/// Session lifecycle and navigation are deliberately absent. Every app
/// action today goes through the active session; until plan 177 settles
/// how the brain acts on a session the user is not looking at, those
/// routes would be a promise the app cannot keep.
List<ApiRoute> managerRoutes(ManagerService manager, ApiAuditLog audit) => [
  ApiRoute(
    method: 'GET',
    path: '/status',
    risk: ApiRisk.readOnly,
    handler: (context) async => ApiResponse.ok(await _status(manager)),
  ),
  ApiRoute(
    method: 'GET',
    path: '/ledger',
    risk: ApiRisk.readOnly,
    handler: (context) async => ApiResponse.ok({
      'rows': [for (final r in await manager.ledger()) r.toJson()],
    }),
  ),
  ApiRoute(
    method: 'GET',
    path: '/queue',
    risk: ApiRisk.readOnly,
    handler: (context) async => ApiResponse.ok({
      'entries': [for (final e in manager.queue.entries) e.toJson()],
    }),
  ),
  ApiRoute(
    method: 'POST',
    path: '/queue',
    risk: ApiRisk.reversible,
    confirmSummary: 'Queue a delegation',
    handler: (context) => _createDelegation(manager, context.request),
  ),
  ApiRoute(
    method: 'DELETE',
    path: '/queue/{id}',
    risk: ApiRisk.requiresConfirmation,
    confirmSummary: 'Drop queued delegation {id}',
    handler: (context) => _dropDelegation(manager, context),
  ),
  ApiRoute(
    method: 'GET',
    path: '/audit',
    risk: ApiRisk.readOnly,
    handler: (context) async => ApiResponse.ok({
      'entries': [
        for (final e in await audit.recent(limit: _limit(context.request.query)))
          e.toJson(),
      ],
    }),
  ),
];

class LocalApiServer extends Service {
  LocalApiServer({
    required ManagerService manager,
    required ApiAuditLog audit,
    required ApiTokenStore tokens,
    this.confirmationTimeout = const Duration(minutes: 2),
    this.bodyTimeout = kDefaultBodyTimeout,
    @visibleForTesting List<ApiRoute> additionalRoutes = const [],
  }) : _auditLog = audit,
       _tokens = tokens,
       _routes = List.unmodifiable([
         ...managerRoutes(manager, audit),
         ...additionalRoutes,
       ]);

  /// Largest request body accepted. A delegation is text; a quarter of a
  /// megabyte is far past any instruction and stops a runaway caller from
  /// filling the phone's memory.
  static const int maxBodyBytes = 256 * 1024;

  /// Default for [bodyTimeout].
  static const kDefaultBodyTimeout = Duration(seconds: 10);

  /// How long a body may take to arrive, counted from the moment the
  /// server starts reading it.
  ///
  /// One rule for a caller that sends too much. Past [maxBodyBytes] the
  /// rest is read to its end and thrown away, so a caller that made a
  /// mistake finishes writing and reads its 413 on a connection it can
  /// still use. A caller still streaming when this runs out is cut off
  /// instead: a local app must not be able to stream at it forever.
  final Duration bodyTimeout;

  final ApiAuditLog _auditLog;
  final ApiTokenStore _tokens;
  final List<ApiRoute> _routes;

  /// How long a card waits for the user before the request is refused.
  final Duration confirmationTimeout;

  HttpServer? _server;
  int _nextConfirmation = 0;
  final Map<String, Completer<ConfirmationOutcome>> _awaiting = {};
  final _confirmations = StreamController<ApiConfirmation>.broadcast();

  bool get isRunning => _server != null;

  /// Loopback address the server is bound to. Empty when not running.
  String get address => _server?.address.address ?? '';

  /// Port in use. 0 when not running.
  int get port => _server?.port ?? 0;

  /// One event per card raised. Nothing is buffered: a listener has to be
  /// attached before the request arrives.
  Stream<ApiConfirmation> get confirmations => _confirmations.stream;

  /// Bind to 127.0.0.1. [port] 0 lets the system pick a free one, which is
  /// what tests use. Returns the port in use.
  Future<int> start({required int port}) async {
    if (_server != null) throw StateError('the manager API is already running');
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, port);
    server.serverHeader = 'piper';
    _server = server;
    unawaited(_serve(server));
    return server.port;
  }

  /// Stop accepting requests. Open connections are dropped and pending
  /// cards resolve as denied.
  Future<void> stop() async {
    final server = _server;
    _server = null;
    for (final id in _awaiting.keys.toList()) {
      _resolve(id, ConfirmationOutcome.denied);
    }
    if (server == null) return;
    await server.close(force: true);
  }

  /// The user approved the card. False when it no longer exists.
  bool approve(String id) => _resolve(id, ConfirmationOutcome.approved);

  /// The user refused the card. False when it no longer exists.
  bool deny(String id) => _resolve(id, ConfirmationOutcome.denied);

  bool _resolve(String id, ConfirmationOutcome outcome) {
    final completer = _awaiting.remove(id);
    if (completer == null || completer.isCompleted) return false;
    completer.complete(outcome);
    return true;
  }

  Future<void> _serve(HttpServer server) async {
    try {
      // Handle concurrently: one slow request must not hold up the rest.
      await for (final request in server) {
        unawaited(_handle(request));
      }
    } catch (e) {
      // stop() closes the server under this loop. That is the normal end;
      // anything else is worth a line in the console, never a crash.
      debugPrint('[manager-api] serve loop ended: $e');
    }
  }

  Future<void> _handle(HttpRequest request) async {
    final watch = Stopwatch()..start();
    final method = request.method.toUpperCase();
    final segments = request.uri.pathSegments;
    final path = '/${segments.join('/')}';
    var status = 500;
    var decision = ApiDecision.ran;
    String? reason;
    String? allow;
    Object? body = _errorBody('internal');
    try {
      final outcome = await _process(request, method, path, segments);
      status = outcome.status;
      decision = outcome.decision;
      reason = outcome.reason;
      allow = outcome.allow;
      body = outcome.body;
    } catch (e, stackTrace) {
      debugPrint('[manager-api] $method $path failed: $e\n$stackTrace');
    }
    // Durable first: a caller that heard an outcome can trust the trail.
    await _audit(
      method,
      path,
      decision,
      status,
      reason,
      watch.elapsedMilliseconds,
    );
    try {
      final response = request.response;
      final allowed = allow;
      if (allowed != null) {
        response.headers.set(HttpHeaders.allowHeader, allowed);
      }
      response.statusCode = status;
      response.headers.contentType = ContentType.json;
      response.write(jsonEncode(body));
      await response.close();
    } catch (e) {
      // The caller hung up. The decision is already on record.
      debugPrint('[manager-api] $method $path: reply not delivered ($e)');
    }
  }

  Future<void> _audit(
    String method,
    String path,
    String decision,
    int status,
    String? reason,
    int ms,
  ) async {
    try {
      await _auditLog.append(
        ApiAuditEntry(
          at: DateTime.now(),
          method: method,
          path: path,
          decision: decision,
          status: status,
          ms: ms,
          reason: reason,
        ),
      );
    } catch (e) {
      // The request still gets its answer; the gap is visible here.
      debugPrint('[manager-api] could not write the audit line: $e');
    }
  }

  Future<_Outcome> _process(
    HttpRequest request,
    String method,
    String path,
    List<String> segments,
  ) async {
    final header = request.headers.value(HttpHeaders.authorizationHeader);
    final presented = _bearer(header);
    final token = await _tokens.token();
    if (presented == null || !apiTokensMatch(presented, token)) {
      // Refuse before looking at anything the caller sent. The body is
      // still read to its end, within [bodyTimeout], so a caller that
      // made a mistake can finish and read its refusal.
      await _discard(request);
      return _Outcome.refused(401, 'unauthorized');
    }

    var body = const <String, dynamic>{};
    if (_hasBody(method)) {
      final Map<String, dynamic>? decoded;
      switch (await _readBody(request)) {
        case _BodyStopped():
          // A caller that finished writing reads this. One that was cut
          // off cannot: its connection is already gone, and the audit
          // line is what says it was refused.
          return _Outcome.refused(413, 'body_too_large');
        case _BodyRead(:final bytes):
          decoded = _decodeObject(bytes);
      }
      if (decoded == null) return _Outcome.refused(400, 'invalid_json');
      body = decoded;
    }

    final match = _match(method, segments);
    if (match == null) {
      // Same path, another verb: say which ones are allowed.
      final allowed = [
        for (final r in _routes)
          if (_params(r.path, segments) != null) r.method,
      ];
      if (allowed.isEmpty) return _Outcome.refused(404, 'unknown_route');
      return _Outcome.refused(
        405,
        'method_not_allowed',
        allow: allowed.join(', '),
      );
    }

    final route = match.route;
    final apiRequest = ApiRequest(
      method: method,
      path: path,
      params: match.params,
      query: request.uri.queryParameters,
      body: body,
    );
    var gate = ConfirmationOutcome.notRequired;
    final response = await route.handler(
      ApiContext._(apiRequest, () async {
        if (route.risk != ApiRisk.requiresConfirmation) {
          return ConfirmationOutcome.notRequired;
        }
        gate = await _confirm(route, apiRequest);
        return gate;
      }),
    );
    final decision = switch (gate) {
      ConfirmationOutcome.approved => ApiDecision.confirmed,
      ConfirmationOutcome.denied => ApiDecision.denied,
      ConfirmationOutcome.timedOut => ApiDecision.timeout,
      // A handler that refused the request names why in its body.
      ConfirmationOutcome.notRequired => response.status < 400
          ? ApiDecision.ran
          : ApiDecision.refused,
    };
    // A needs-confirmation route may only SUCCEED after an approval. A
    // refusal before the gate is fine: nothing was changed, so there was
    // nothing to ask about.
    final needsCard = route.risk == ApiRisk.requiresConfirmation;
    if (needsCard &&
        response.status < 300 &&
        gate != ConfirmationOutcome.approved) {
      // The handler broke its contract: it never asked, or it went ahead
      // after a no. The caller must not be told "ok".
      final code = gate == ConfirmationOutcome.notRequired
          ? 'confirmation_skipped'
          : 'confirmation_ignored';
      return _Outcome(500, _errorBody(code), decision);
    }
    // A handler that refused the request names why in its body. A denied
    // or timed-out card already says so in its decision.
    final error = decision == ApiDecision.refused &&
            response.body is Map<String, Object?>
        ? (response.body as Map<String, Object?>)['error']
        : null;
    return _Outcome(
      response.status,
      response.body,
      decision,
      reason: error is String ? error : null,
    );
  }

  Future<ConfirmationOutcome> _confirm(
    ApiRoute route,
    ApiRequest request,
  ) async {
    _nextConfirmation += 1;
    final id = 'cfm$_nextConfirmation';
    final completer = Completer<ConfirmationOutcome>();
    _awaiting[id] = completer;
    _confirmations.add(
      ApiConfirmation(
        id: id,
        method: request.method,
        path: request.path,
        summary: _fill(route.confirmSummary, request.params),
        body: request.body,
        raisedAt: DateTime.now(),
      ),
    );
    try {
      return await completer.future.timeout(
        confirmationTimeout,
        onTimeout: () => ConfirmationOutcome.timedOut,
      );
    } finally {
      _awaiting.remove(id);
    }
  }

  /// The token behind "Bearer ", or null when the header is absent or
  /// uses another scheme.
  static String? _bearer(String? header) {
    if (header == null) return null;
    const scheme = 'bearer ';
    final value = header.trim();
    if (value.length <= scheme.length) return null;
    if (value.substring(0, scheme.length).toLowerCase() != scheme) {
      return null;
    }
    return value.substring(scheme.length).trim();
  }

  static bool _hasBody(String method) =>
      method == 'POST' ||
      method == 'PUT' ||
      method == 'PATCH' ||
      method == 'DELETE';

  /// The request body, or the limit that stopped the reading.
  ///
  /// Past [maxBodyBytes] the rest is read to its end and thrown away,
  /// not abandoned. Cancelling the body instead would make dart:io drop
  /// the connection on the spot (cancelling marks the body "closing" in
  /// `http_parser.dart`, and the connection is then destroyed), so the
  /// caller would get no 413 at all. Read to the end, it gets one, on a
  /// connection it can still use.
  ///
  /// [bodyTimeout] is the bound on that. A caller still streaming when
  /// it runs out is cut off: the reading stops, dart:io drops the
  /// connection, and no reply can follow. The audit line is the record.
  Future<_BodyOutcome> _readBody(HttpRequest request) async {
    final builder = BytesBuilder(copy: false);
    var total = 0;
    final arrived = await _readToEnd(request, (chunk) {
      total += chunk.length;
      if (total <= maxBodyBytes) builder.add(chunk);
    });
    if (!arrived) return const _BodyStopped(_BodyLimit.stalled);
    if (total > maxBodyBytes) return const _BodyStopped(_BodyLimit.tooLarge);
    return _BodyRead(builder.takeBytes());
  }

  /// Throws a body away without looking at it: for a caller refused
  /// before it sent anything worth reading.
  Future<void> _discard(HttpRequest request) async {
    await _readToEnd(request, (_) {});
  }

  /// Hands every chunk of the body to [take] until the body ends or
  /// [bodyTimeout] runs out. False when it ran out: the reading has been
  /// stopped by then, and with it the connection.
  ///
  /// A subscription rather than `await for`, so that a timeout can stop
  /// the reading from outside the loop, by cancelling it.
  Future<bool> _readToEnd(
    HttpRequest request,
    void Function(Uint8List chunk) take,
  ) async {
    final ended = Completer<void>();
    final subscription = request.listen(
      take,
      onError: (Object error, StackTrace stackTrace) {
        if (!ended.isCompleted) ended.completeError(error, stackTrace);
      },
      onDone: () {
        if (!ended.isCompleted) ended.complete();
      },
      cancelOnError: true,
    );
    try {
      await ended.future.timeout(bodyTimeout);
      return true;
    } on TimeoutException {
      await subscription.cancel();
      return false;
    }
  }

  /// An empty body is an empty object. Anything that is not a JSON object
  /// is refused: every route takes named fields.
  static Map<String, dynamic>? _decodeObject(Uint8List bytes) {
    if (bytes.isEmpty) return const <String, dynamic>{};
    try {
      final decoded = jsonDecode(utf8.decode(bytes));
      return decoded is Map<String, dynamic> ? decoded : null;
    } on FormatException {
      return null;
    }
  }

  _Matched? _match(String method, List<String> segments) {
    for (final route in _routes) {
      if (route.method != method) continue;
      final params = _params(route.path, segments);
      if (params != null) return _Matched(route, params);
    }
    return null;
  }

  /// The path placeholders when [actual] fits [pattern], else null.
  static Map<String, String>? _params(String pattern, List<String> actual) {
    final want = pattern.split('/').where((s) => s.isNotEmpty).toList();
    if (want.length != actual.length) return null;
    final params = <String, String>{};
    for (var i = 0; i < want.length; i++) {
      final w = want[i];
      if (w.startsWith('{') && w.endsWith('}')) {
        params[w.substring(1, w.length - 1)] = actual[i];
      } else if (w != actual[i]) {
        return null;
      }
    }
    return params;
  }

  @override
  void dispose() {
    for (final id in _awaiting.keys.toList()) {
      _resolve(id, ConfirmationOutcome.denied);
    }
    _confirmations.close();
    final server = _server;
    _server = null;
    if (server != null) unawaited(server.close(force: true));
    super.dispose();
  }
}

class _Matched {
  final ApiRoute route;
  final Map<String, String> params;
  const _Matched(this.route, this.params);
}

/// What reading a request body ended with.
sealed class _BodyOutcome {
  const _BodyOutcome();
}

/// The whole body, within [LocalApiServer.maxBodyBytes].
final class _BodyRead extends _BodyOutcome {
  const _BodyRead(this.bytes);

  final Uint8List bytes;
}

/// Reading stopped before the end, and why.
final class _BodyStopped extends _BodyOutcome {
  const _BodyStopped(this.limit);

  final _BodyLimit limit;
}

enum _BodyLimit {
  /// Read to the end, past [LocalApiServer.maxBodyBytes].
  tooLarge,

  /// Not read to the end: the caller was still streaming when
  /// [LocalApiServer.bodyTimeout] ran out.
  stalled,
}

class _Outcome {
  final int status;
  final Object? body;
  final String decision;
  final String? reason;

  /// The Allow header, on a 405. Carried here so the response and the
  /// audit line come from the same place.
  final String? allow;

  const _Outcome(
    this.status,
    this.body,
    this.decision, {
    this.reason,
    this.allow,
  });

  /// A refusal with the standard error body. Not const: the body is
  /// built here.
  _Outcome.refused(int status, String reason, {String? allow})
    : this(
        status,
        _errorBody(reason),
        ApiDecision.refused,
        reason: reason,
        allow: allow,
      );
}

Map<String, Object?> _errorBody(String code) => {'ok': false, 'error': code};

String _fill(String template, Map<String, String> params) => template
    .replaceAllMapped(
      _placeholder,
      (m) => params[m.group(1) ?? ''] ?? (m.group(0) ?? template),
    );

int _limit(Map<String, String> query) {
  final n = int.tryParse(query['limit'] ?? '') ?? 100;
  return n < 1 ? 1 : (n > 1000 ? 1000 : n);
}

Future<Map<String, Object?>> _status(ManagerService manager) async {
  final targets = await manager.inventory();
  final rows = await manager.ledger();
  final counts = <String, int>{
    for (final p in LedgerPhase.values) p.wireName: 0,
  };
  var stale = 0;
  for (final row in rows) {
    counts[row.phase.wireName] = (counts[row.phase.wireName] ?? 0) + 1;
    if (row.stale) stale++;
  }
  return {
    // The one device the app's socket can send to; null when offline.
    'connected_peer': manager.connectedPeerEpk,
    'targets': [for (final t in targets) t.toJson()],
    'counts': {...counts, 'stale': stale},
  };
}

Future<ApiResponse> _createDelegation(
  ManagerService manager,
  ApiRequest request,
) async {
  final body = request.body;
  const known = {'text', 'target_epk', 'target_room_id', 'context'};
  for (final key in body.keys) {
    if (!known.contains(key)) {
      return ApiResponse.error(400, 'unexpected_field', detail: key);
    }
  }
  final text = body['text'];
  if (text is! String || text.trim().isEmpty) {
    return ApiResponse.error(400, 'text_required');
  }
  final epk = body['target_epk'];
  final room = body['target_room_id'];
  if (epk != null || room != null) {
    if (epk is! String || room is! String || epk.isEmpty || room.isEmpty) {
      return ApiResponse.error(400, 'target_incomplete');
    }
  }
  final rawContext = body['context'];
  var context = const DelegationContext();
  if (rawContext != null) {
    if (rawContext is! Map<String, dynamic>) {
      return ApiResponse.error(400, 'invalid_context');
    }
    context = DelegationContext.fromJson(rawContext);
  }
  // With a target the caller did the routing, so this is the brain's
  // decision on record. Without one the row waits for a pick.
  final entry = await manager.enqueue(
    text: text,
    targetEpk: epk as String?,
    targetRoomId: room as String?,
    context: context,
    confidence: 1,
    decidedByBrain: epk != null,
  );
  return ApiResponse.created({'entry': entry.toJson()});
}

Future<ApiResponse> _dropDelegation(
  ManagerService manager,
  ApiContext context,
) async {
  final id = context.request.params['id'] ?? '';
  if (!_delegationId.hasMatch(id)) {
    return ApiResponse.error(400, 'bad_id');
  }
  final entry = manager.queue.byId(id);
  if (entry == null) return ApiResponse.error(404, 'unknown_entry');
  // Check first, ask second: a no-op never raises a card.
  switch (await context.confirm()) {
    case ConfirmationOutcome.denied:
      return ApiResponse.error(403, 'denied');
    case ConfirmationOutcome.timedOut:
      return ApiResponse.error(403, 'confirmation_timeout');
    case ConfirmationOutcome.approved:
    case ConfirmationOutcome.notRequired:
      await manager.queue.remove(id);
      return ApiResponse.ok({'entry': entry.toJson()});
  }
}
