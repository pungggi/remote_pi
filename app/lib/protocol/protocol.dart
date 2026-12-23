// ignore_for_file: lines_longer_than_80_chars

import 'package:flutter/foundation.dart' show listEquals;

// ---------------------------------------------------------------------------
// Control frames (plano 12 — presence)
//
// These travel raw over the WS (no outer envelope) and are routed by the
// relay itself, not the Pi. They never enter the inner-message switch.
// ---------------------------------------------------------------------------

/// Inbound control frame (relay → app).
sealed class ControlInbound {
  const ControlInbound();

  /// Parses a top-level JSON map into a control inbound. Returns null when
  /// the `type` is unknown (forward-compat).
  static ControlInbound? tryFromJson(Map<String, dynamic> j) {
    return switch (j['type']) {
      'peer_online' => PeerOnline(peer: j['peer'] as String),
      'peer_offline' => PeerOffline(
        peer: j['peer'] as String,
        sinceTs: (j['since_ts'] as num).toInt(),
      ),
      'presence' => PresenceSnapshot(
        states: (j['states'] as List<dynamic>)
            .map((e) => PeerPresence.fromJson(e as Map<String, dynamic>))
            .toList(),
      ),
      'room_announced' => () {
        // Plan/28 Wave D — thinking arrives either as a top-level
        // field (post-relay-flatten) or nested under `meta.thinking`
        // (pre-flatten relay forwarding the Pi's room_meta verbatim).
        // Read both so the app stays forward-compat with either side.
        final metaJson = j['meta'] as Map<String, dynamic>?;
        final rawThinking =
            (j['thinking'] as String?) ?? (metaJson?['thinking'] as String?);
        // Plan/32 — `working` arrives top-level (RoomMeta serializes flat)
        // or nested under `meta.working`; read both for forward-compat.
        final rawWorking =
            (j['working'] as bool?) ?? (metaJson?['working'] as bool?);
        // Plan/134 — same both-places read for the blocking-prompt flag.
        final rawWaitingForInput =
            (j['waiting_for_input'] as bool?) ??
            (metaJson?['waiting_for_input'] as bool?);
        final rawProviderError =
            (j['provider_error'] as bool?) ??
            (metaJson?['provider_error'] as bool?);
        final rawGit = j['git'] ?? metaJson?['git'];
        final rawContextUsage =
            j['context_usage'] ?? metaJson?['context_usage'];
        final rawPlanUsage = j['plan_usage'] ?? metaJson?['plan_usage'];
        // Plan/149 — session slot (gh_ref / gh_suggestion / stats), same
        // both-places read as git/context_usage.
        final rawGhRef = j['gh_ref'] ?? metaJson?['gh_ref'];
        final rawGhSuggestion =
            j['gh_suggestion'] ?? metaJson?['gh_suggestion'];
        final rawStats = j['stats'] ?? metaJson?['stats'];
        // Plan/140 C — keeper marker (durable-history mirror, no live agent).
        final rawKeeper =
            (j['keeper'] as bool?) ?? (metaJson?['keeper'] as bool?) ?? false;
        return RoomAnnounced(
          peer: j['peer'] as String,
          roomId: j['room_id'] as String,
          name: j['name'] as String?,
          cwd: j['cwd'] as String?,
          startedAt: (j['started_at'] as num).toInt(),
          model: j['model'] as String?,
          provider: (j['provider'] as String?) ?? (metaJson?['provider'] as String?),
          thinking: rawThinking != null
              ? ThinkingLevel.fromWire(rawThinking)
              : null,
          working: rawWorking,
          waitingForInput: rawWaitingForInput,
          providerError: rawProviderError,
          git: rawGit is Map<String, dynamic>
              ? GitStatus.fromJson(rawGit)
              : null,
          contextUsage: rawContextUsage is Map<String, dynamic>
              ? ContextUsage.fromJson(rawContextUsage)
              : null,
          planUsage: rawPlanUsage is Map<String, dynamic>
              ? PlanUsage.fromJson(rawPlanUsage)
              : null,
          keeper: rawKeeper,
          ghRef: rawGhRef is Map<String, dynamic>
              ? GhRef.fromJson(rawGhRef)
              : null,
          ghSuggestion: rawGhSuggestion is Map<String, dynamic>
              ? GhRef.fromJson(rawGhSuggestion)
              : null,
          stats: rawStats is Map<String, dynamic>
              ? SessionStats.fromJson(rawStats)
              : null,
        );
      }(),
      'room_ended' => RoomEnded(
        peer: j['peer'] as String,
        roomId: j['room_id'] as String,
        sinceTs: (j['since_ts'] as num).toInt(),
      ),
      // Plan/137 — relay NACK for an envelope it could not route: the
      // destination (peer, room) had no live connection. Identifies the
      // DESTINATION, not the message (the body is encrypted ct); the app
      // correlates by recency. Rate-limited server-side (one per 5 s per
      // destination per connection).
      'route_error' => RouteError(
        peer: j['peer'] as String,
        room: (j['room'] as String?) ?? 'main',
      ),
      'push_config' => PushConfig(
        enabled: j['enabled'] as bool? ?? false,
        vapidPublicKey: j['vapid_public_key'] as String?,
        errorCode: j['error_code'] as String?,
      ),
      'push_register_ok' => PushRegisterOk(
        registrationId: j['registration_id'] as String,
        state: j['state'] as String,
      ),
      'push_validate_ok' => PushValidateOk(
        registrationId: j['registration_id'] as String,
        state: j['state'] as String,
      ),
      'push_unregister_ok' => PushUnregisterOk(
        registrationId: j['registration_id'] as String,
      ),
      'push_error' => PushError(
        registrationId: j['registration_id'] as String?,
        code: j['code'] as String,
        message: j['message'] as String? ?? 'Push registration failed.',
      ),
      'rooms' => RoomsSnapshot(
        peer: j['peer'] as String,
        rooms: (j['rooms'] as List<dynamic>)
            .map((e) => RoomInfo.fromJson(e as Map<String, dynamic>))
            .toList(),
      ),
      'room_meta_updated' => () {
        final meta = j['meta'] as Map<String, dynamic>?;
        final hasModel = meta?.containsKey('model') ?? false;
        final hasProvider = meta?.containsKey('provider') ?? false;
        final hasThinking = meta?.containsKey('thinking') ?? false;
        final hasGit = meta?.containsKey('git') ?? false;
        final hasContextUsage = meta?.containsKey('context_usage') ?? false;
        final hasPlanUsage = meta?.containsKey('plan_usage') ?? false;
        // Plan/149 — has-flags for the session-slot keys (gh_ref and stats
        // can be explicitly null = cleared, so presence-of-key matters).
        final hasGhRef = meta?.containsKey('gh_ref') ?? false;
        final hasGhSuggestion = meta?.containsKey('gh_suggestion') ?? false;
        final hasStats = meta?.containsKey('stats') ?? false;
        final rawThinking = meta?['thinking'] as String?;
        final rawGit = meta?['git'];
        final rawContextUsage = meta?['context_usage'];
        final rawPlanUsage = meta?['plan_usage'];
        final rawGhRef = meta?['gh_ref'];
        final rawGhSuggestion = meta?['gh_suggestion'];
        final rawStats = meta?['stats'];
        final rawRunDone = meta?['run_done'];
        return RoomMetaUpdated(
          peer: j['peer'] as String,
          roomId: j['room_id'] as String,
          model: meta?['model'] as String?,
          provider: meta?['provider'] as String?,
          thinking: rawThinking != null
              ? ThinkingLevel.fromWire(rawThinking)
              : null,
          // Plan/32 — `working` has no "clear to null" state (false IS the
          // cleared state), so a plain nullable bool models the patch:
          // null = absent (preserve current), true/false = set.
          working: meta?['working'] as bool?,
          // Plan/134 — blocking-prompt flag: nullable-as-absent like
          // `working` (the flag only ever toggles).
          waitingForInput: meta?['waiting_for_input'] as bool?,
          // Latest provider failure; nullable-as-absent like `working`.
          providerError: meta?['provider_error'] as bool?,
          // Plan/132 — run-completion marker: nullable-as-absent like
          // `working` (an object key is either absent or present — there is
          // no "explicitly null" form on the wire).
          runDone:
              rawRunDone is Map<String, dynamic> &&
                  rawRunDone['ended_at'] is num
              ? RunDoneMarker(
                  turnId: rawRunDone['turn_id'] as String?,
                  endedAtMs: (rawRunDone['ended_at'] as num).toInt(),
                )
              : null,
          git: rawGit is Map<String, dynamic>
              ? GitStatus.fromJson(rawGit)
              : null,
          contextUsage: rawContextUsage is Map<String, dynamic>
              ? ContextUsage.fromJson(rawContextUsage)
              : null,
          planUsage: rawPlanUsage is Map<String, dynamic>
              ? PlanUsage.fromJson(rawPlanUsage)
              : null,
          hasModel: hasModel,
          hasProvider: hasProvider,
          hasThinking: hasThinking,
          hasGit: hasGit,
          hasContextUsage: hasContextUsage,
          hasPlanUsage: hasPlanUsage,
          ghRef: hasGhRef && rawGhRef is Map<String, dynamic>
              ? GhRef.fromJson(rawGhRef)
              : null,
          ghSuggestion:
              hasGhSuggestion && rawGhSuggestion is Map<String, dynamic>
              ? GhRef.fromJson(rawGhSuggestion)
              : null,
          stats: hasStats && rawStats is Map<String, dynamic>
              ? SessionStats.fromJson(rawStats)
              : null,
          hasGhRef: hasGhRef,
          hasGhSuggestion: hasGhSuggestion,
          hasStats: hasStats,
        );
      }(),
      _ => null,
    };
  }
}

class PeerOnline extends ControlInbound {
  final String peer;
  const PeerOnline({required this.peer});
}

class PeerOffline extends ControlInbound {
  final String peer;
  final int sinceTs;
  const PeerOffline({required this.peer, required this.sinceTs});
}

class PresenceSnapshot extends ControlInbound {
  final List<PeerPresence> states;
  const PresenceSnapshot({required this.states});
}

class PeerPresence {
  final String peer;
  final bool online;
  final int? sinceTs;
  const PeerPresence({
    required this.peer,
    required this.online,
    required this.sinceTs,
  });

  factory PeerPresence.fromJson(Map<String, dynamic> j) => PeerPresence(
    peer: j['peer'] as String,
    online: j['online'] as bool,
    sinceTs: (j['since_ts'] as num?)?.toInt(),
  );
}

// --- Outbound control frames (helpers; the wire shape is just a Map) ---

Map<String, dynamic> subscribePresenceFrame(List<String> peers) => {
  'type': 'subscribe_presence',
  'peers': peers,
};

Map<String, dynamic> unsubscribePresenceFrame(List<String> peers) => {
  'type': 'unsubscribe_presence',
  'peers': peers,
};

Map<String, dynamic> presenceCheckFrame(List<String> peers) => {
  'type': 'presence_check',
  'peers': peers,
};

Map<String, dynamic> subscribeRoomsFrame(List<String> peers) => {
  'type': 'subscribe_rooms',
  'peers': peers,
};

Map<String, dynamic> unsubscribeRoomsFrame(List<String> peers) => {
  'type': 'unsubscribe_rooms',
  'peers': peers,
};

Map<String, dynamic> roomsCheckFrame(List<String> peers) => {
  'type': 'rooms_check',
  'peers': peers,
};

// --- Plan 153 — authenticated UnifiedPush registration control frames ---

class PushConfig extends ControlInbound {
  final bool enabled;
  final String? vapidPublicKey;
  final String? errorCode;
  const PushConfig({
    required this.enabled,
    this.vapidPublicKey,
    this.errorCode,
  });
}

class PushRegisterOk extends ControlInbound {
  final String registrationId;
  final String state;
  const PushRegisterOk({required this.registrationId, required this.state});
}

class PushValidateOk extends ControlInbound {
  final String registrationId;
  final String state;
  const PushValidateOk({required this.registrationId, required this.state});
}

class PushUnregisterOk extends ControlInbound {
  final String registrationId;
  const PushUnregisterOk({required this.registrationId});
}

class PushError extends ControlInbound {
  final String? registrationId;
  final String code;
  final String message;
  const PushError({
    this.registrationId,
    required this.code,
    required this.message,
  });
}

Map<String, dynamic> pushConfigRequestFrame() => {
  'type': 'push_config_request',
};

Map<String, dynamic> pushRegisterFrame({
  required String registrationId,
  required String deviceId,
  required String endpoint,
  required String p256dh,
  required String auth,
  required bool temporary,
  required List<String> peers,
  required List<({String peer, String room})> completionRooms,
}) => {
  'type': 'push_register',
  'registration_id': registrationId,
  'device_id': deviceId,
  'endpoint': endpoint,
  'p256dh': p256dh,
  'auth': auth,
  'temporary': temporary,
  'peers': peers,
  'completion_rooms': [
    for (final target in completionRooms)
      {'peer': target.peer, 'room': target.room},
  ],
};

Map<String, dynamic> pushValidateFrame({
  required String registrationId,
  required String token,
}) => {
  'type': 'push_validate',
  'registration_id': registrationId,
  'token': token,
};

Map<String, dynamic> pushUnregisterFrame(String registrationId) => {
  'type': 'push_unregister',
  'registration_id': registrationId,
};

// ---------------------------------------------------------------------------
// Rooms (plan 17 — multi-cwd per Mac)
//
// Each Pi-extension instance opens one room per active session (cwd).
// The relay tracks room metadata per peer and pushes:
//   - room_announced: a new room came online for a peer
//   - room_ended: a room closed (Pi exited or stopped that cwd)
//   - rooms (snapshot): full list for a peer (sent after subscribe_rooms
//     or rooms_check).
// The app subscribes via `subscribe_rooms(peers)` and renders them as
// tiles grouped by model or repository.
// ---------------------------------------------------------------------------

/// Plan/120 — the fixed relay room id for the supervisor's **device daemon**.
/// This room is always present when pi-supervisord is running and must be
/// filtered from the Home list (it's not a user session). The phone also uses
/// it as the fallback routing target for offline terminal-open requests.
/// Must match `DEVICE_ROOM` in `pi-extension/src/rooms.ts`.
const kDeviceRoom = 'device';

// Sentinel for nullable copyWith parameters that need to distinguish
// "keep current" (omit) from "set to null" (pass `null` explicitly).
const Object _kRoomInfoUnset = Object();

/// Snapshot of a single Pi room (one cwd / session).
class RoomInfo {
  final String roomId;
  final String? name;
  final String? cwd;
  final int startedAt;

  /// Plan 18 — display model the Pi-extension is running with (e.g.
  /// `claude-sonnet-4.5`, `gpt-4o`). Optional; Pi-ext may omit and
  /// the app falls back to `last paired` in the subtitle.
  final String? model;

  /// Plan/161 — provider id slug of [model] ("zai", "anthropic", …).
  /// Optional like `model`; drives the provider ▸ model grouping on Home.
  /// `null` = not reported (older extension / unresolved yet).
  final String? provider;

  /// Plan/28 Wave D — current thinking level the Pi-extension session
  /// is running with. Optional; Pi-ext may omit when it cannot resolve
  /// it from the SDK, and legacy Pis don't publish this field at all.
  /// Drives the initial highlight of the Quick Actions thinking
  /// segmented control.
  final ThinkingLevel? thinking;

  /// Plan/32 — `true` when the room currently has an in-flight agent
  /// turn. The relay broadcasts `meta.working` for EVERY subscribed room
  /// (like presence), so Home can light the blue "working" dot on any
  /// session — not just the single connected one. Defaults to `false`
  /// (idle / not reported yet).
  final bool working;

  /// Plan/134 — `true` while the room's Pi is blocked on a user-facing
  /// `ctx.ui` prompt (pi 0.84.4 `ui_prompt_start`/`end`; any extension,
  /// not just pi-ask). Independent of [working] (the turn stays open
  /// while the prompt blocks); the UI derives the tri-state
  /// `waitingForInput ? waiting : (working ? working : idle)`.
  /// Defaults to `false` (idle / legacy relay).
  final bool waitingForInput;

  /// `true` when the latest LLM turn failed at the provider (for example a
  /// rate-limit or API error). Cleared when a new turn/session starts. Home
  /// shows this only for live rooms so an offline cache never stays red.
  final bool providerError;

  /// Plan/107b — git status snapshot the Pi-extension pushes via
  /// `room_meta.git` (computed from the session cwd). `null` = not a repo /
  /// not reported yet → the tile falls back to the model subtitle.
  final GitStatus? git;

  /// Plan/115 — context-window fill the Pi reports via
  /// `room_meta.context_usage` (`tokens`/`contextWindow`/`percent`). Null
  /// until the first response reports usage (e.g. right after compaction).
  final ContextUsage? contextUsage;

  /// Plan/156 — subscription usage of the current model's provider via
  /// `room_meta.plan_usage` (account-scoped; survives same-provider model
  /// switches). Null when the provider has no usage probe or none published.
  final PlanUsage? planUsage;

  /// Plan/140 C — `true` when this room is held by the PC's room-keeper
  /// (durable-history mirror, no live agent). Home badges such sessions
  /// "Pi offline" and sorts them last; opening one still shows the full
  /// chat history (served from the transcript) with an offline banner.
  final bool keeper;

  /// Plan/149 — GitHub ref linked to this session (PR wins the display,
  /// both slots kept). `null` = none linked (yet).
  final GhRef? ghRef;

  /// Plan/149 — ephemeral chat-scan suggestion (source 'chat'): shown as a
  /// one-tap entry in the Link sheet, NEVER auto-applied. Not persisted
  /// PC-side; disappears on the next announce that doesn't carry it.
  final GhRef? ghSuggestion;

  /// Plan/149 — activity counters (turns / user_msgs) pushed at turn
  /// boundaries. `null` on pre-149 extensions.
  final SessionStats? stats;

  const RoomInfo({
    required this.roomId,
    required this.startedAt,
    this.name,
    this.cwd,
    this.model,
    this.provider,
    this.thinking,
    this.working = false,
    this.waitingForInput = false,
    this.providerError = false,
    this.git,
    this.contextUsage,
    this.planUsage,
    this.keeper = false,
    this.ghRef,
    this.ghSuggestion,
    this.stats,
  });

  factory RoomInfo.fromJson(Map<String, dynamic> j) {
    final rawThinking = j['thinking'] as String?;
    return RoomInfo(
      roomId: j['room_id'] as String,
      name: j['name'] as String?,
      cwd: j['cwd'] as String?,
      startedAt: (j['started_at'] as num).toInt(),
      model: j['model'] as String?,
      provider: j['provider'] as String?,
      thinking: rawThinking != null
          ? ThinkingLevel.fromWire(rawThinking)
          : null,
      working: (j['working'] as bool?) ?? false,
      waitingForInput: (j['waiting_for_input'] as bool?) ?? false,
      providerError: (j['provider_error'] as bool?) ?? false,
      keeper: (j['keeper'] as bool?) ?? false,
      git: j['git'] is Map<String, dynamic>
          ? GitStatus.fromJson(j['git'] as Map<String, dynamic>)
          : null,
      contextUsage: j['context_usage'] is Map<String, dynamic>
          ? ContextUsage.fromJson(j['context_usage'] as Map<String, dynamic>)
          : null,
      planUsage: j['plan_usage'] is Map<String, dynamic>
          ? PlanUsage.fromJson(j['plan_usage'] as Map<String, dynamic>)
          : null,
      ghRef: j['gh_ref'] is Map<String, dynamic>
          ? GhRef.fromJson(j['gh_ref'] as Map<String, dynamic>)
          : null,
      ghSuggestion: j['gh_suggestion'] is Map<String, dynamic>
          ? GhRef.fromJson(j['gh_suggestion'] as Map<String, dynamic>)
          : null,
      stats: j['stats'] is Map<String, dynamic>
          ? SessionStats.fromJson(j['stats'] as Map<String, dynamic>)
          : null,
    );
  }

  Map<String, dynamic> toJson() => {
    'room_id': roomId,
    'name': name,
    'cwd': cwd,
    'started_at': startedAt,
    'model': model,
    if (provider != null) 'provider': provider,
    if (thinking != null) 'thinking': thinking!.wire,
    'working': working,
    'waiting_for_input': waitingForInput,
    'provider_error': providerError,
    if (git != null) 'git': git!.toJson(),
    if (contextUsage != null) 'context_usage': contextUsage!.toJson(),
    if (planUsage != null) 'plan_usage': planUsage!.toJson(),
    if (ghRef != null) 'gh_ref': ghRef!.toJson(),
    if (ghSuggestion != null) 'gh_suggestion': ghSuggestion!.toJson(),
    if (stats != null) 'stats': stats!.toJson(),
  };

  RoomInfo copyWith({
    String? name,
    String? cwd,
    int? startedAt,
    Object? model = _kRoomInfoUnset,
    Object? provider = _kRoomInfoUnset,
    Object? thinking = _kRoomInfoUnset,
    bool? working,
    bool? waitingForInput,
    bool? providerError,
    Object? git = _kRoomInfoUnset,
    Object? contextUsage = _kRoomInfoUnset,
    Object? planUsage = _kRoomInfoUnset,
    bool? keeper,
    Object? ghRef = _kRoomInfoUnset,
    Object? ghSuggestion = _kRoomInfoUnset,
    Object? stats = _kRoomInfoUnset,
  }) => RoomInfo(
    roomId: roomId,
    name: name ?? this.name,
    cwd: cwd ?? this.cwd,
    startedAt: startedAt ?? this.startedAt,
    model: identical(model, _kRoomInfoUnset) ? this.model : model as String?,
    provider: identical(provider, _kRoomInfoUnset)
        ? this.provider
        : provider as String?,
    thinking: identical(thinking, _kRoomInfoUnset)
        ? this.thinking
        : thinking as ThinkingLevel?,
    working: working ?? this.working,
    waitingForInput: waitingForInput ?? this.waitingForInput,
    providerError: providerError ?? this.providerError,
    git: identical(git, _kRoomInfoUnset) ? this.git : git as GitStatus?,
    contextUsage: identical(contextUsage, _kRoomInfoUnset)
        ? this.contextUsage
        : contextUsage as ContextUsage?,
    planUsage: identical(planUsage, _kRoomInfoUnset)
        ? this.planUsage
        : planUsage as PlanUsage?,
    keeper: keeper ?? this.keeper,
    ghRef: identical(ghRef, _kRoomInfoUnset) ? this.ghRef : ghRef as GhRef?,
    ghSuggestion: identical(ghSuggestion, _kRoomInfoUnset)
        ? this.ghSuggestion
        : ghSuggestion as GhRef?,
    stats: identical(stats, _kRoomInfoUnset)
        ? this.stats
        : stats as SessionStats?,
  );

  @override
  bool operator ==(Object other) =>
      other is RoomInfo &&
      other.roomId == roomId &&
      other.name == name &&
      other.cwd == cwd &&
      other.startedAt == startedAt &&
      other.model == model &&
      other.provider == provider &&
      other.thinking == thinking &&
      other.working == working &&
      other.waitingForInput == waitingForInput &&
      other.providerError == providerError &&
      other.git == git &&
      other.contextUsage == contextUsage &&
      other.planUsage == planUsage &&
      other.keeper == keeper &&
      other.ghRef == ghRef &&
      other.ghSuggestion == ghSuggestion &&
      other.stats == stats;

  @override
  int get hashCode => Object.hash(
    roomId,
    name,
    cwd,
    startedAt,
    model,
    provider,
    thinking,
    working,
    waitingForInput,
    providerError,
    git,
    contextUsage,
    planUsage,
    keeper,
    ghRef,
    ghSuggestion,
    stats,
  );
}

class RoomAnnounced extends ControlInbound {
  final String peer;
  final String roomId;
  final String? name;
  final String? cwd;
  final int startedAt;

  /// Plan 18 — display model the Pi-extension is running with.
  final String? model;

  /// Plan/161 — provider id slug of [model], same both-places read as
  /// the other announce fields. Nullable preserve convention as `model`.
  final String? provider;

  /// Plan/28 Wave D — current thinking level the Pi seeds at
  /// session start. Parsed from `meta.thinking` or top-level
  /// `thinking` depending on whether the relay flattens metadata.
  final ThinkingLevel? thinking;

  /// Plan/32 — in-flight agent turn at announce time. `null` when the
  /// frame omitted it (legacy relay); the ConnectionManager then keeps
  /// any previously-known value instead of forcing `false`.
  final bool? working;

  /// Plan/134 — blocking-prompt flag at announce time. Same nullable
  /// preserve convention as [working].
  final bool? waitingForInput;

  /// Provider-failure flag at announce time. Same nullable preserve
  /// convention as [working].
  final bool? providerError;

  /// Plan/107b — git snapshot from `room_meta.git` (flat in room_announced).
  final GitStatus? git;

  /// Plan/115 — context-window fill (flat in room_announced).
  final ContextUsage? contextUsage;

  /// Plan/156 — provider subscription usage (flat in room_announced,
  /// same both-places read as context_usage).
  final PlanUsage? planUsage;

  /// Plan/140 C — `true` when the announcing connection is the PC's
  /// room-keeper (durable-history mirror, no live agent). Never patched
  /// after announce; `false` on old relays that don't forward the flag.
  final bool keeper;

  /// Plan/149 — GitHub ref linked to the session at announce time (keeper
  /// re-announces carry the registry's durable copy for offline tiles).
  final GhRef? ghRef;

  /// Plan/149 — ephemeral chat-scan suggestion at announce time.
  final GhRef? ghSuggestion;

  /// Plan/149 — activity counters at announce time.
  final SessionStats? stats;
  const RoomAnnounced({
    required this.peer,
    required this.roomId,
    required this.startedAt,
    this.name,
    this.cwd,
    this.model,
    this.provider,
    this.thinking,
    this.working,
    this.waitingForInput,
    this.providerError,
    this.git,
    this.contextUsage,
    this.planUsage,
    this.keeper = false,
    this.ghRef,
    this.ghSuggestion,
    this.stats,
  });
}

class RoomEnded extends ControlInbound {
  final String peer;
  final String roomId;
  final int sinceTs;
  const RoomEnded({
    required this.peer,
    required this.roomId,
    required this.sinceTs,
  });
}

/// Plan/137 — the relay could not route an outbound envelope: the
/// destination `(peer, room)` has no live connection right now. The app
/// uses it to fail pending steers/sends immediately ("Not delivered — Pi
/// unreachable") instead of an unbounded `steering…` spinner, and to mark
/// the room's presence offline.
class RouteError extends ControlInbound {
  /// Destination peer id (base64 pubkey) — NOT the sender.
  final String peer;

  /// Destination room id (the Pi's per-cwd room).
  final String room;

  const RouteError({required this.peer, required this.room});
}

class RoomsSnapshot extends ControlInbound {
  final String peer;
  final List<RoomInfo> rooms;
  const RoomsSnapshot({required this.peer, required this.rooms});
}

/// Plan 18 — incremental update to a room's metadata (model is the
/// only field for now, but the `meta` envelope is open-ended). The
/// relay pushes this when the Pi-extension swaps its model
/// mid-session.
class RoomMetaUpdated extends ControlInbound {
  final String peer;
  final String roomId;
  final String? model;

  /// Plan/161 — provider id slug patch from `meta.provider`
  /// (nullable-as-absent like `model`; [hasProvider] distinguishes "key
  /// absent" from "explicitly cleared").
  final String? provider;
  final bool hasProvider;

  /// Plan/28 Wave D — current thinking level, parsed from
  /// `meta.thinking`. Null when the Pi only published a model change.
  /// The app treats both fields as independently optional so an update
  /// for only one of them doesn't clobber the other on the cache side.
  final ThinkingLevel? thinking;

  /// Plan/28 Wave D — `true` when the `meta` envelope carried a `model`
  /// key (even if value is null). Lets the ConnectionManager handler
  /// distinguish "model was not part of this update" from "model was
  /// explicitly cleared", which matters now that updates can be
  /// thinking-only.
  ///
  /// Defaults to `true` for ergonomic programmatic construction
  /// (callers / tests can pass `model: x` without also remembering
  /// the boolean). [RoomMetaUpdated.fromJson] passes the precise
  /// presence-of-key boolean instead.
  final bool hasModel;

  /// Plan/28 Wave D — same convention for `thinking`.
  final bool hasThinking;

  /// Plan/32 — in-flight agent turn for this room. `null` = the update
  /// did not carry `working` (preserve the cached value); non-null =
  /// set. No separate `hasWorking` flag is needed because `working` can
  /// never be "explicitly null" on the wire — `false` is the off state.
  final bool? working;

  /// Plan/134 — blocking-prompt flag ("the agent is waiting for the
  /// human, not computing"). Nullable-as-absent like [working]: `null`
  /// preserves the cached value, `true`/`false` set it. Independent of
  /// `working` — a prompt opens MID-turn and the turn stays open.
  final bool? waitingForInput;

  /// Latest provider failure. Nullable-as-absent like [working]: null
  /// preserves the cached value, while false clears it on a new turn.
  final bool? providerError;

  /// Plan/107b — git snapshot patch from `meta.git`. `null` = the update
  /// either cleared git or the cwd isn't a repo; [hasGit] distinguishes
  /// "git key absent" (preserve) from "git present" (apply, even if null).
  final GitStatus? git;

  /// Plan/107b — `true` when the `meta` envelope carried a `git` key.
  final bool hasGit;

  /// Plan/115 — context-window fill patch from `meta.context_usage`.
  /// [hasContextUsage] distinguishes "key absent" (preserve) from "key
  /// present" (apply, even if null).
  final ContextUsage? contextUsage;
  final bool hasContextUsage;

  /// Plan/156 — provider subscription usage patch from `meta.plan_usage`
  /// (nullable-as-cleared, same convention as [contextUsage]). The clear
  /// rides a PROVIDER change only — usage is account-scoped, so a model-only
  /// update never invalidates it (deliberate difference from the PR #67
  /// context_usage rule).
  final PlanUsage? planUsage;
  final bool hasPlanUsage;

  /// Plan/132 — run-completion marker from `meta.run_done` (broadcast-only
  /// on the relay; fires once per agent run). Like `working`, it is
  /// nullable-as-absent: an object key is either absent or present, so no
  /// `hasRunDone` flag is needed.
  final RunDoneMarker? runDone;

  /// Plan/149 — GitHub ref patch from `meta.gh_ref`. `gh_ref` CAN be
  /// explicitly null (= cleared), so [hasGhRef] distinguishes "key absent"
  /// (preserve) from "key present" (apply, even if null).
  final GhRef? ghRef;
  final bool hasGhRef;

  /// Plan/149 — chat-scan suggestion patch from `meta.gh_suggestion`
  /// (nullable-as-cleared, same convention as [ghRef]).
  final GhRef? ghSuggestion;
  final bool hasGhSuggestion;

  /// Plan/149 — stats patch from `meta.stats` (nullable-as-cleared).
  final SessionStats? stats;
  final bool hasStats;
  const RoomMetaUpdated({
    required this.peer,
    required this.roomId,
    this.model,
    this.provider,
    this.thinking,
    this.working,
    this.waitingForInput,
    this.providerError,
    this.git,
    this.contextUsage,
    this.planUsage,
    this.runDone,
    this.ghRef,
    this.ghSuggestion,
    this.stats,
    this.hasModel = true,
    this.hasProvider = true,
    this.hasThinking = true,
    this.hasGit = true,
    this.hasContextUsage = true,
    this.hasPlanUsage = true,
    this.hasGhRef = true,
    this.hasGhSuggestion = true,
    this.hasStats = true,
  });
}

/// Plan/132 — run-completion marker parsed from `meta.run_done`.
///
/// Emitted by the Pi-extension on `agent_end` (once per agent RUN — never
/// per LLM call) and forwarded by the relay as a **broadcast-only** field:
/// it is never persisted room state and never rides `room_announced`, so a
/// reconnecting app can never observe a stale marker. Drives the app's local
/// completion notification for sessions the user toggled on.
///
/// `turnId` is null when the run wasn't app-seeded (started from the Pi
/// terminal / RPC) — those runs still notify.
class RunDoneMarker {
  final String? turnId;
  final int endedAtMs;

  const RunDoneMarker({required this.turnId, required this.endedAtMs});

  @override
  bool operator ==(Object other) =>
      other is RunDoneMarker &&
      other.turnId == turnId &&
      other.endedAtMs == endedAtMs;

  @override
  int get hashCode => Object.hash(turnId, endedAtMs);
}

/// Plan/132 — a run-completion marker observed for a `(peer, room)` pair,
/// with the epk already normalized to the app's canonical standard-base64
/// form by [ConnectionManager]. Emitted on [ConnectionManager.runDoneStream]
/// BEFORE any room-cache bookkeeping: a marker is an event, not state, and
/// must not be lost to the identical-frame room dedup (nor depend on the
/// room being cached yet).
class RunDoneEvent {
  final String epk;
  final String roomId;
  final RunDoneMarker marker;

  const RunDoneEvent({
    required this.epk,
    required this.roomId,
    required this.marker,
  });
}

// ---------------------------------------------------------------------------
// Plan/134 — waiting-for-input transition event.
// ---------------------------------------------------------------------------

/// Plan/134 — a `waiting_for_input` transition observed for a `(peer, room)`
/// pair, emitted on [ConnectionManager.waitingForInputStream] BEFORE the
/// room-cache bookkeeping (like [RunDoneEvent]): only genuine live
/// transitions are emitted — app-open replays (`room_announced` / `rooms`
/// snapshots) never fire one, so the notification layer can't double-fire
/// on reconnect. Drives the "Pi is waiting for input at the terminal"
/// local notification for backgrounded rooms.
class WaitingForInputEvent {
  final String epk;
  final String roomId;

  /// `true` = the room started waiting (a blocking prompt opened);
  /// `false` = it stopped (answered / cleared).
  final bool waiting;

  const WaitingForInputEvent({
    required this.epk,
    required this.roomId,
    required this.waiting,
  });

  @override
  bool operator ==(Object other) =>
      other is WaitingForInputEvent &&
      other.epk == epk &&
      other.roomId == roomId &&
      other.waiting == waiting;

  @override
  int get hashCode => Object.hash(epk, roomId, waiting);
}

/// Plan/170 — pending-ask fanout hint, attributed to the PC whose channel
/// delivered it (the `device` room of that PC). Emitted from
/// [ConnectionManager.pendingAskStream] for every `pending_ask`
/// ServerMessage; dedupe/reply semantics live in the consumer
/// (PendingAskService), keyed by `(epk, roomId, flowId)`.
class PendingAskEvent {
  /// PC public key, already normalized to standard base64.
  final String epk;

  /// The ASKING session's room id (NOT the device room it arrived on).
  final String roomId;

  /// pi-ask flow id — dedupe key together with (epk, roomId).
  final String flowId;

  /// `true` = flow opened; `false` = cleared (answered/cancelled/expired).
  final bool open;

  final String? title;
  final int? questionCount;

  const PendingAskEvent({
    required this.epk,
    required this.roomId,
    required this.flowId,
    required this.open,
    this.title,
    this.questionCount,
  });
}

/// Plan/137 — the relay reported a destination `(peer, room)` unreachable
/// for an envelope this app sent (rate-limited server-side). Emitted on
/// [ConnectionManager.routeErrorStream]. Consumers fail pending
/// steering/sends for that room instead of spinning forever.
class RouteErrorEvent {
  /// Destination peer epk, already normalized to standard base64.
  final String epk;

  /// Destination room id.
  final String roomId;

  const RouteErrorEvent({required this.epk, required this.roomId});

  @override
  bool operator ==(Object other) =>
      other is RouteErrorEvent && other.epk == epk && other.roomId == roomId;

  @override
  int get hashCode => Object.hash(epk, roomId);
}

// ---------------------------------------------------------------------------
// PresenceState — per-peer summary kept by ConnectionManager.
// ---------------------------------------------------------------------------

sealed class PresenceState {
  const PresenceState();
}

class PresenceUnknown extends PresenceState {
  const PresenceUnknown();
}

class PresenceOnline extends PresenceState {
  final int? sinceTs;
  const PresenceOnline({this.sinceTs});
}

class PresenceOffline extends PresenceState {
  final int? sinceTs;
  const PresenceOffline({this.sinceTs});
}

// --- Supporting types ---

class Usage {
  final int inputTokens;
  final int outputTokens;

  const Usage({required this.inputTokens, required this.outputTokens});

  factory Usage.fromJson(Map<String, dynamic> j) => Usage(
    inputTokens: j['input_tokens'] as int,
    outputTokens: j['output_tokens'] as int,
  );
}

/// Context-window fill the Pi reports via `room_meta.context_usage`
/// (Plan/115). `tokens`/`percent` are null right after compaction, before
/// the next LLM response reports usage.
class ContextUsage {
  final int? tokens;
  final int contextWindow;
  final int? percent;

  const ContextUsage({this.tokens, required this.contextWindow, this.percent});

  /// Parses context usage; returns null when `contextWindow` is absent or
  /// non-positive — a partial/malformed payload is treated as "unknown"
  /// rather than synthesizing a misleading gauge like "—/0k".
  static ContextUsage? fromJson(Map<String, dynamic> j) {
    final contextWindow = (j['contextWindow'] as num?)?.toInt();
    if (contextWindow == null || contextWindow <= 0) return null;
    return ContextUsage(
      tokens: (j['tokens'] as num?)?.toInt(),
      contextWindow: contextWindow,
      percent: (j['percent'] as num?)?.toInt(),
    );
  }

  Map<String, dynamic> toJson() => {
    'tokens': tokens,
    'contextWindow': contextWindow,
    'percent': percent,
  };

  @override
  bool operator ==(Object other) =>
      other is ContextUsage &&
      other.tokens == tokens &&
      other.contextWindow == contextWindow &&
      other.percent == percent;

  @override
  int get hashCode => Object.hash(tokens, contextWindow, percent);
}

enum ApproveDecision { allow, deny }

/// Plan/156 — one quota window of the provider's subscription usage
/// (z.ai GLM Coding Plan first). Decoded extension-side into a stable
/// label ("5h", "wk", "mo", …) so the app never knows provider units.
class PlanUsageWindow {
  /// "tokens" (prompts/token lanes) or "time" (MCP-credits lanes).
  final String kind;
  final String label;
  final int percent;

  /// Window length in minutes when the provider reported it.
  final int? minutes;

  /// Next reset, epoch ms. Null when absent or implausible (dropped by
  /// the extension's plausibility guard).
  final int? resetAt;
  const PlanUsageWindow({
    required this.kind,
    required this.label,
    required this.percent,
    this.minutes,
    this.resetAt,
  });

  factory PlanUsageWindow.fromJson(Map<String, dynamic> j) => PlanUsageWindow(
    kind: (j['kind'] as String?) ?? 'tokens',
    label: (j['label'] as String?) ?? '',
    percent: ((j['percent'] as num?) ?? 0).clamp(0, 100).toInt(),
    minutes: (j['minutes'] as num?)?.toInt(),
    resetAt: (j['resetAt'] as num?)?.toInt(),
  );

  Map<String, dynamic> toJson() => {
    'kind': kind,
    'label': label,
    'percent': percent,
    'minutes': minutes,
    'resetAt': resetAt,
  };

  @override
  bool operator ==(Object other) =>
      other is PlanUsageWindow &&
      other.kind == kind &&
      other.label == label &&
      other.percent == percent &&
      other.minutes == minutes &&
      other.resetAt == resetAt;

  @override
  int get hashCode => Object.hash(kind, label, percent, minutes, resetAt);
}

/// Plan/157 — available reset cards per kind (z.ai campaign benefit).
/// Counts only + earliest expiry for the confirm dialog; the recordId
/// never leaves the extension (redemption picks a fresh card there).
class ResetCardKindInventory {
  final int count;
  final String? earliestExpire;
  const ResetCardKindInventory({required this.count, this.earliestExpire});

  factory ResetCardKindInventory.fromJson(Map<String, dynamic> j) =>
      ResetCardKindInventory(
        count: ((j['count'] as num?) ?? 0).clamp(0, 999).toInt(),
        earliestExpire: j['earliestExpire'] as String?,
      );

  Map<String, dynamic> toJson() =>
      {'count': count, if (earliestExpire != null) 'earliestExpire': earliestExpire};

  @override
  bool operator ==(Object other) =>
      other is ResetCardKindInventory &&
      other.count == count &&
      other.earliestExpire == earliestExpire;

  @override
  int get hashCode => Object.hash(count, earliestExpire);
}

class ResetCardInventory {
  final ResetCardKindInventory fiveHour;
  final ResetCardKindInventory week;
  const ResetCardInventory({required this.fiveHour, required this.week});

  factory ResetCardInventory.fromJson(Map<String, dynamic> j) =>
      ResetCardInventory(
        fiveHour: ResetCardKindInventory.fromJson(
            (j['fiveHour'] as Map<String, dynamic>?) ?? {}),
        week: ResetCardKindInventory.fromJson(
            (j['week'] as Map<String, dynamic>?) ?? {}),
      );

  Map<String, dynamic> toJson() =>
      {'fiveHour': fiveHour.toJson(), 'week': week.toJson()};

  @override
  bool operator ==(Object other) =>
      other is ResetCardInventory &&
      other.fiveHour == fiveHour &&
      other.week == week;

  @override
  int get hashCode => Object.hash(fiveHour, week);
}

/// Plan/156 — subscription usage of the current model's provider, as
/// `room_meta.plan_usage` (opaque blob, decoded by the extension from the
/// provider's quota API). Account-scoped: a model switch within the same
/// provider keeps it valid; only a provider change clears it.
class PlanUsage {
  final String provider;

  /// Plan label when the provider reports one (e.g. z.ai `max`).
  final String? plan;
  final int fetchedAt;
  final List<PlanUsageWindow> windows;

  /// Plan/157 — reset-card inventory; null when the provider has none or
  /// the inventory call failed (quota still publishes).
  final ResetCardInventory? resetCards;
  const PlanUsage({
    required this.provider,
    this.plan,
    required this.fetchedAt,
    required this.windows,
    this.resetCards,
  });

  /// Highest used percent across windows — the tint escalation fallback
  /// when no window lengths were reported.
  int get maxPercent =>
      windows.fold(0, (m, w) => w.percent > m ? w.percent : m);

  /// Plan/156.1 — the window the pressure BAR tracks: the shortest
  /// window present that actually has usage (5h before wk before mo; a
  /// 0% lane is no constraint, so it's skipped — when 5h is absent or
  /// freshly rolled over, the weekly lane is what throttles first).
  /// Falls back to the highest-percent window when the provider reported
  /// no lengths at all; null when nothing is consuming anything.
  PlanUsageWindow? get primaryWindow {
    final candidates = windows.where((w) => w.percent > 0).toList();
    if (candidates.isEmpty) return null;
    final known = candidates
      ..sort((a, b) {
        final am = a.minutes;
        final bm = b.minutes;
        if (am == null && bm == null) return 0;
        if (am == null) return 1;
        if (bm == null) return -1;
        return am.compareTo(bm);
      });
    if (known.first.minutes != null) return known.first;
    return candidates.fold<PlanUsageWindow?>(
      null, (a, w) => a == null || w.percent > a.percent ? w : a);
  }

  /// Windows ordered shortest-first for display (5h before wk before mo).
  List<PlanUsageWindow> get displayWindows {
    final sorted = [...windows]..sort((a, b) {
      final am = a.minutes;
      final bm = b.minutes;
      if (am == null && bm == null) return 0;
      if (am == null) return 1;
      if (bm == null) return -1;
      return am.compareTo(bm);
    });
    return sorted;
  }

  /// Nearest future reset across windows (countdown text), null when none.
  PlanUsageWindow? nearestResetWindow([DateTime? now]) {
    final nowMs = now?.millisecondsSinceEpoch ?? DateTime.now().millisecondsSinceEpoch;
    PlanUsageWindow? nearest;
    for (final w in windows) {
      final r = w.resetAt;
      if (r == null || r <= nowMs) continue;
      if (nearest == null || r < nearest.resetAt!) nearest = w;
    }
    return nearest;
  }

  /// Plan/157 — the reset-card button offers a redemption when a lane is
  /// EXHAUSTED and cards of a matching kind are available. Weekly wins
  /// priority (a weekly reset also restores the 5h lane per z.ai FAQ);
  /// 5h cards only surface when ONLY the 5h lane is dead.
  /// Returns the kind ('week' | 'five_hour') or null when no offer applies.
  String? redeemableCardKind() {
    final cards = resetCards;
    if (cards == null) return null;
    bool exhausted(int minutes) => displayWindows.any(
        (w) => w.minutes == minutes && w.percent >= 100);
    if (exhausted(10080) && cards.week.count > 0) return 'week';
    if (exhausted(300) && cards.fiveHour.count > 0) return 'five_hour';
    return null;
  }

  static PlanUsage? fromJson(Map<String, dynamic> j) {
    final provider = j['provider'] as String?;
    if (provider == null || provider.isEmpty) return null;
    final rawWindows = j['windows'];
    if (rawWindows is! List || rawWindows.isEmpty) return null;
    final windows = rawWindows
        .whereType<Map<String, dynamic>>()
        .map(PlanUsageWindow.fromJson)
        .toList();
    if (windows.isEmpty) return null;
    return PlanUsage(
      provider: provider,
      plan: j['plan'] as String?,
      fetchedAt: ((j['fetchedAt'] as num?) ?? 0).toInt(),
      windows: windows,
      resetCards: j['resetCards'] is Map<String, dynamic>
          ? ResetCardInventory.fromJson(j['resetCards'] as Map<String, dynamic>)
          : null,
    );
  }

  Map<String, dynamic> toJson() => {
    'provider': provider,
    'plan': plan,
    'fetchedAt': fetchedAt,
    'windows': windows.map((w) => w.toJson()).toList(),
    if (resetCards != null) 'resetCards': resetCards!.toJson(),
  };

  @override
  bool operator ==(Object other) =>
      other is PlanUsage &&
      other.provider == provider &&
      other.plan == plan &&
      other.fetchedAt == fetchedAt &&
      listEquals(other.windows, windows) &&
      other.resetCards == resetCards;

  @override
  int get hashCode => Object.hash(
      provider, plan, fetchedAt, Object.hashAll(windows), resetCards);
}

class UnsupportedTypeException implements Exception {
  final String type;
  const UnsupportedTypeException(this.type);

  @override
  String toString() => 'UnsupportedTypeException: unknown type "$type"';
}

// --- ClientMessage (app → extension) ---
// MVP: 1 pairing = 1 Pi session — no session management messages.

sealed class ClientMessage {
  Map<String, dynamic> toJson();
}

/// Plan/30 — one image carried inline on a `user_message` (base64 + mime).
/// Mirrors `WireImage` in `pi-extension/src/protocol/types.ts` and the SDK's
/// `ImageContent`. The relay forwards it opaquely inside the existing `ct`.
class WireImage {
  final String data; // base64, no data-URI prefix
  final String mime; // e.g. image/jpeg
  const WireImage({required this.data, required this.mime});

  factory WireImage.fromJson(Map<String, dynamic> j) =>
      WireImage(data: j['data'] as String, mime: j['mime'] as String);

  Map<String, dynamic> toJson() => {'data': data, 'mime': mime};

  @override
  bool operator ==(Object other) =>
      other is WireImage && other.data == data && other.mime == mime;

  @override
  int get hashCode => Object.hash(data, mime);
}

enum UserMessageStreamingBehavior {
  steer,
  followUp;

  /// Mirrors the Pi wire shape. Keep permissive parsing for forward-compat.
  static UserMessageStreamingBehavior? fromWire(String? raw) {
    return switch (raw) {
      'steer' => UserMessageStreamingBehavior.steer,
      'followUp' => UserMessageStreamingBehavior.followUp,
      _ => null,
    };
  }

  String get wireValue {
    return switch (this) {
      UserMessageStreamingBehavior.steer => 'steer',
      UserMessageStreamingBehavior.followUp => 'followUp',
    };
  }
}

class UserMessage extends ClientMessage {
  final String id;
  final String text;

  /// Optional steering behavior for this message. Omitted when null for
  /// compatibility with older Pi extensions.
  final UserMessageStreamingBehavior? streamingBehavior;

  /// Plan/30 — optional attached images. The feature sends at most one, but
  /// the wire shape is a list to mirror the SDK's `(TextContent|ImageContent)[]`
  /// and stay forward-compatible. Omitted entirely when empty (retro-compat).
  final List<WireImage>? images;

  /// Plan/109 — one-shot model override. When set, the Pi extension switches
  /// the live model for THIS message only (then reverts on turn_end); the
  /// session default is never changed. Null on the normal send path.
  final ({String provider, String id})? model;

  UserMessage({
    required this.id,
    required this.text,
    this.streamingBehavior,
    this.images,
    this.model,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'user_message',
    'id': id,
    'text': text,
    if (streamingBehavior != null)
      'streaming_behavior': streamingBehavior!.wireValue,
    if (images != null && images!.isNotEmpty)
      'images': images!.map((i) => i.toJson()).toList(),
    if (model != null) 'model': {'provider': model!.provider, 'id': model!.id},
  };
}

class QueuedMessageSet extends ClientMessage {
  final String id;
  final String text;
  QueuedMessageSet({required this.id, required this.text});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'queued_message_set',
    'id': id,
    'text': text,
  };
}

class QueuedMessageClear extends ClientMessage {
  final String id;
  final String? targetId;
  QueuedMessageClear({required this.id, this.targetId});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'queued_message_clear',
    'id': id,
    if (targetId != null) 'target_id': targetId,
  };
}

class ApproveTool extends ClientMessage {
  final String id;
  final String toolCallId;
  final ApproveDecision decision;
  ApproveTool({
    required this.id,
    required this.toolCallId,
    required this.decision,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'approve_tool',
    'id': id,
    'tool_call_id': toolCallId,
    'decision': decision.name,
  };
}

class Cancel extends ClientMessage {
  final String id;
  final String targetId;
  Cancel({required this.id, required this.targetId});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'cancel',
    'id': id,
    'target_id': targetId,
  };
}

class Ping extends ClientMessage {
  final String id;
  Ping({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'ping', 'id': id};
}

/// Plan/158 — ask the Pi for [offset] bytes of a registered file (window = 1:
/// the next request goes out only after the previous chunk was appended).
class AgentFileFetch extends ClientMessage {
  final String id;
  final String fileId;
  final int offset;
  AgentFileFetch({required this.id, required this.fileId, required this.offset});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'agent_file_fetch',
    'id': id,
    'file_id': fileId,
    'offset': offset,
  };
}

class PairRequest extends ClientMessage {
  final String id;
  final String token;
  final String deviceName;
  PairRequest({
    required this.id,
    required this.token,
    required this.deviceName,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'pair_request',
    'id': id,
    'token': token,
    'device_name': deviceName,
  };
}

/// Sent on reconnect / re-entry to request the current view of Pi's
/// session. With the mirror-cache strategy (plan/16) the app no longer
/// negotiates incremental since_ts; it just asks for the latest N
/// events and replaces local state with whatever Pi returns.
class SessionSync extends ClientMessage {
  final String id;
  final int? limit;

  /// Plan/128 — opaque backward-paging cursor. Thread the `next_before` the
  /// server returned; omit for the newest page (legacy shape).
  final String? before;
  SessionSync({required this.id, this.limit, this.before});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'session_sync',
    'id': id,
    if (limit != null) 'limit': limit,
    if (before != null) 'before': before,
  };
}

/// Plan/145 — delivery-ledger report: tells the Pi the last contiguously
/// applied broadcast `seq` (under `epoch`). The Pi replays the missing
/// journal range unicast, or answers `sync_needed` when the ring no longer
/// covers the gap (or the epoch moved). Sent on gap detection and as a
/// periodic tail check while a chat is open — the latter is the healer for
/// the blocked-turn case, where no further frame would ever reveal the loss.
class ReportSeq extends ClientMessage {
  final String id;
  final int seq;
  final int epoch;
  ReportSeq({required this.id, required this.seq, required this.epoch});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'report_seq',
    'id': id,
    'seq': seq,
    'epoch': epoch,
  };
}

// ---------------------------------------------------------------------------
// Plan/28 — Typed app actions
// ---------------------------------------------------------------------------

/// Plan/28 — Curated catalogue of actions the app can dispatch on the
/// Pi-side session. Each value matches an `action_ok`/`action_error`
/// reply emitted by the pi-extension handlers in
/// `pi-extension/src/actions/handlers.ts`.
enum ActionName {
  sessionNew('session_new'),
  sessionShutdown('session_shutdown'),
  sessionCompact('session_compact'),
  modelSet('model_set'),
  thinkingSet('thinking_set'),
  // Plan/168 — device-daemon repair verbs (restart/status). Served by the
  // live daemon in room `device`, or by the keeper's control-only presence
  // when that room is dark (daemon wedged/dead).
  daemonControl('daemon_control'),
  // Plan/108 — local-only discriminator for the terminal-launch busy
  // spinner. Never appears on the wire (open_terminal_result carries no
  // action name); reuses the enum so QuickActionsBusy keeps one field.
  terminal('terminal');

  final String wire;
  const ActionName(this.wire);

  static ActionName? fromWire(String s) {
    for (final a in values) {
      if (a.wire == s) return a;
    }
    return null;
  }
}

/// Plan/28 — Mirror of the SDK's `ThinkingLevel`. Six fixed values; the
/// wire format is the lower-case string. `xhigh` is honored only by
/// select models — the app surfaces every level and the SDK falls back
/// when the active model doesn't support the requested one.
enum ThinkingLevel {
  off('off'),
  minimal('minimal'),
  low('low'),
  medium('medium'),
  high('high'),
  xhigh('xhigh');

  final String wire;
  const ThinkingLevel(this.wire);

  static ThinkingLevel? fromWire(String s) {
    for (final l in values) {
      if (l.wire == s) return l;
    }
    return null;
  }
}

/// Plan/28 — Wire shape for one entry in the model picker. Subset of
/// the SDK's `Model` interface; matches the `WireModel` declared in
/// `pi-extension/src/protocol/types.ts`.
class WireModel {
  /// Stable id inside the provider's catalog (e.g. `claude-opus-4-7`).
  final String id;

  /// Display name shown in the picker (e.g. `Claude Opus 4.7`).
  final String name;

  /// Provider slug (e.g. `anthropic`, `openai`).
  final String provider;

  /// Whether this model exposes the thinking surface. Drives the
  /// thinking segmented control's enabled state on the picker side.
  final bool reasoning;

  /// Context window in tokens — surfaced as picker subtitle.
  final int contextWindow;

  /// Plan/30 — whether the model accepts image input (multimodal). Derived
  /// pi-side from `model.input.includes("image")`. Drives the attach
  /// button's enabled state (#9): a text-only model greys it out.
  final bool vision;

  const WireModel({
    required this.id,
    required this.name,
    required this.provider,
    required this.reasoning,
    required this.contextWindow,
    this.vision = false,
  });

  factory WireModel.fromJson(Map<String, dynamic> j) => WireModel(
    id: j['id'] as String,
    name: j['name'] as String,
    provider: j['provider'] as String,
    reasoning: (j['reasoning'] as bool?) ?? false,
    contextWindow: (j['context_window'] as num?)?.toInt() ?? 0,
    vision: (j['vision'] as bool?) ?? false,
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'provider': provider,
    'reasoning': reasoning,
    'context_window': contextWindow,
    'vision': vision,
  };

  @override
  bool operator ==(Object other) =>
      other is WireModel &&
      other.id == id &&
      other.provider == provider &&
      other.name == name &&
      other.reasoning == reasoning &&
      other.contextWindow == contextWindow &&
      other.vision == vision;

  @override
  int get hashCode =>
      Object.hash(id, provider, name, reasoning, contextWindow, vision);
}

class SessionCompact extends ClientMessage {
  final String id;
  SessionCompact({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'session_compact', 'id': id};
}

class SessionNew extends ClientMessage {
  final String id;
  SessionNew({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'session_new', 'id': id};
}

class SessionShutdown extends ClientMessage {
  final String id;
  SessionShutdown({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'session_shutdown', 'id': id};
}

class ModelSet extends ClientMessage {
  final String id;
  final String provider;
  final String modelId;
  ModelSet({required this.id, required this.provider, required this.modelId});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'model_set',
    'id': id,
    'provider': provider,
    'model_id': modelId,
  };
}

class ThinkingSet extends ClientMessage {
  final String id;
  final ThinkingLevel level;
  ThinkingSet({required this.id, required this.level});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'thinking_set',
    'id': id,
    'level': level.wire,
  };
}

/// Plan/173 — the agent a started terminal runs. Mirrors `AgentKind` in
/// `pi-extension/src/protocol/types.ts`. `pi` is the default on every
/// device; `agy` (the Antigravity CLI) only where the device's
/// [DeviceInfoResult] lists it.
enum AgentKind {
  pi('pi'),
  agy('agy');

  final String wire;
  const AgentKind(this.wire);

  /// `null` for an unknown wire value (forward-compat: the app never sends
  /// one, and reading an old extension's reply must not crash).
  static AgentKind? fromWire(String? raw) {
    for (final a in values) {
      if (a.wire == raw) return a;
    }
    return null;
  }
}

/// Plan/173 — the token rule of the extension's `SAFE_MODEL_TOKEN`
/// (`pi-extension/src/protocol/types.ts`): a letter or digit first, then
/// letters, digits, `.`, `_`, `/`, `-`, and never `..`. Both halves of a
/// start model end up on a command line there, so the extension refuses
/// anything else.
final RegExp safeModelToken = RegExp(r'^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]*$');

/// Plan/173 — why a start model cannot be sent, or null when it can. Mirrors
/// the model half of the extension's `parseAgentSelection`: both halves or
/// neither, and each half a [safeModelToken]. A sender calls it before it
/// builds an [OpenTerminalRequest] or a [StartSessionRequest] (stage A4), so
/// a bad token is reported before the round trip instead of after it. The
/// extension checks the same rule again on the wire.
String? startModelProblem({String? provider, String? modelId}) {
  if (provider == null && modelId == null) return null;
  if (provider == null || modelId == null) {
    return 'a start model needs both provider and model_id (or neither)';
  }
  if (!safeModelToken.hasMatch(provider)) return 'invalid model provider: "$provider"';
  if (!safeModelToken.hasMatch(modelId)) return 'invalid model id: "$modelId"';
  return null;
}

class ListModels extends ClientMessage {
  final String id;

  /// Plan/173 — which catalogue to list. Omitted/`pi` is Pi's registry (the
  /// original behaviour); `agy` lists the Antigravity CLI's models of that
  /// device.
  final AgentKind? agent;
  ListModels({required this.id, this.agent});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'list_models',
    'id': id,
    if (agent != null) 'agent': agent!.wire,
  };
}

/// Plan/107 — on-demand git status snapshot request. The pi-extension runs
/// `git status --porcelain=2 --branch` in the session cwd and replies with a
/// [GitStatusResult] (`status` null when not a git repo).
class GitStatusRequest extends ClientMessage {
  final String id;
  GitStatusRequest({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'git_status_request', 'id': id};
}

/// Plan/157 — redeem ONE z.ai quota reset card. Only ever sent after the
/// explicit confirm dialog; [kind] 'week' | 'five_hour'. Reply:
/// [PlanResetResult].
class PlanResetCard extends ClientMessage {
  final String id;
  final String kind;
  PlanResetCard({required this.id, required this.kind});

  @override
  Map<String, dynamic> toJson() =>
      {'type': 'plan_reset_card_request', 'id': id, 'kind': kind};
}

/// Plan/108 — open a new terminal tab at a project folder on the PC
/// (remote `/ps clone`). `cwd` null/omitted → the Pi uses its own session
/// cwd; `runPi` default true launches `pi` in the new tab (plain shell when
/// false). [worktreePath], when set, reopens an existing tracked worktree
/// (plan 112) instead of creating a new one.
class OpenTerminalRequest extends ClientMessage {
  final String id;
  final String? cwd;
  final bool runPi;
  final String? worktreePath;
  final String? branch;

  /// Plan/173 — the agent the new terminal runs. Omitted = Pi. `agy` starts
  /// `remote-pi agy` instead, only together with [runPi] (a bare shell has
  /// no agent).
  final AgentKind? agent;

  /// Plan/173 — optional start model for THIS session only (both or
  /// neither). Pi gets `--model <provider>/<id>`; AGY uses [modelId] alone.
  /// The session's saved default model is never changed. Senders check the
  /// pair with [startModelProblem] first (stage A4); the extension checks
  /// again on the wire.
  final String? provider;
  final String? modelId;
  OpenTerminalRequest({
    required this.id,
    this.cwd,
    this.runPi = true,
    this.worktreePath,
    this.branch,
    this.agent,
    this.provider,
    this.modelId,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'open_terminal_request',
    'id': id,
    if (cwd != null) 'cwd': cwd,
    'runPi': runPi,
    if (worktreePath != null) 'worktree_path': worktreePath,
    if (branch != null) 'branch': branch,
    if (agent != null) 'agent': agent!.wire,
    if (provider != null) 'provider': provider,
    if (modelId != null) 'model_id': modelId,
  };
}

/// Plan/112 — request the list of tracked worktrees, optionally filtered by
/// base repo path (the session cwd). The Pi reconciles the registry against
/// the filesystem before replying (stale entries auto-drop).
class ListWorktreesRequest extends ClientMessage {
  final String id;
  final String? base;
  ListWorktreesRequest({required this.id, this.base});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'list_worktrees_request',
    'id': id,
    if (base != null) 'base': base,
  };
}

/// Plan/112 — request removal of a tracked worktree by id. The Pi runs
/// `git worktree remove` + `git branch -D` then prunes the registry.
class RemoveWorktreeRequest extends ClientMessage {
  final String id;
  final String worktreeId;
  RemoveWorktreeRequest({required this.id, required this.worktreeId});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'remove_worktree_request',
    'id': id,
    'worktree_id': worktreeId,
  };
}

/// Plan/158 — make the PC forget a past session: prune the rooms.json
/// registry entry (the keeper then releases the room on its next sweep, so
/// it stops re-announcing and the phone tile never resurrects) and
/// optionally delete the session's chat-history transcripts on the PC.
class ForgetRoomRequest extends ClientMessage {
  final String id;
  final String roomId;
  final bool deleteHistory;
  ForgetRoomRequest({
    required this.id,
    required this.roomId,
    this.deleteHistory = false,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'forget_room_request',
    'id': id,
    'room_id': roomId,
    if (deleteHistory) 'delete_history': true,
  };
}

/// Plan/121 — request the list of git projects discovered under the PC's
/// configured roots. Served by the always-on device daemon (room
/// [kDeviceRoom]) so the phone can show a Projects list even when no
/// project pi is running. The chosen project is then spawned as a worktree
/// via [OpenTerminalRequest] (cwd = project path, routed to the device room).
class ListProjectsRequest extends ClientMessage {
  final String id;
  ListProjectsRequest({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'list_projects_request', 'id': id};
}

/// api.changeLayout — apply a NAMED `.ckp` layout on the PC (Cockpit
/// orchestration). Routed to the device daemon (room [kDeviceRoom]) like
/// [ListProjectsRequest]; [layout] is a plain name (basename without the
/// `.ckp` extension) which the daemon resolves under the projects roots and
/// applies via the Cockpit CLI's `orchestrate` verb.
class ChangeLayoutRequest extends ClientMessage {
  final String id;
  final String layout;
  ChangeLayoutRequest({required this.id, required this.layout});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'change_layout_request',
    'id': id,
    'layout': layout,
  };
}

/// Plan/124 + plan/152 — bring an OFFLINE session back to life in its own
/// cwd (no new worktree, no pin). Routed to the device daemon like
/// [OpenTerminalRequest]. A stored Pi session ID resumes exactly in a visible
/// terminal; older rooms use visible `pi --continue` instead of hidden RPC.
/// Both re-announce the same room. [name] scopes custom-named sessions
/// (omit/null → legacy cwd-only room). The request shape is unchanged.
class StartSessionRequest extends ClientMessage {
  final String id;
  final String cwd;
  final String? name;

  /// Plan/173 — the agent to start and its optional one-session model, with
  /// the same meaning as on [OpenTerminalRequest].
  final AgentKind? agent;
  final String? provider;
  final String? modelId;
  StartSessionRequest({
    required this.id,
    required this.cwd,
    this.name,
    this.agent,
    this.provider,
    this.modelId,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'start_session_request',
    'id': id,
    'cwd': cwd,
    if (name != null && name!.isNotEmpty) 'name': name,
    if (agent != null) 'agent': agent!.wire,
    if (provider != null) 'provider': provider,
    if (modelId != null) 'model_id': modelId,
  };
}

/// Plan/173 — ask a paired device what it is and which agents it can start
/// (host class, terminal kind, agents, extension version). Routed to the
/// device daemon (room [kDeviceRoom]) like [ListProjectsRequest], so it works
/// with no live Pi. The reply is [DeviceInfoResult]. Nothing is stored at
/// pairing time: the app re-reads it whenever it needs the device picker.
class DeviceInfoRequest extends ClientMessage {
  final String id;
  DeviceInfoRequest({required this.id});

  @override
  Map<String, dynamic> toJson() => {'type': 'device_info_request', 'id': id};
}

/// Plan/149 — store (or clear, [ghRef] null) the GitHub ref linked to a
/// session. Routes to the room's live Pi when it holds the room, else to
/// the PC's rooms registry (offline / keeper-held sessions). [cwd] is the
/// fallback for rooms never registered on the PC (pre-plan/140 sessions):
/// it lets the device daemon CREATE the registry entry.
class SetSessionRefRequest extends ClientMessage {
  final String id;
  final String roomId;
  final GhRef? ghRef;
  final String? cwd;
  SetSessionRefRequest({
    required this.id,
    required this.roomId,
    required this.ghRef,
    this.cwd,
  });

  @override
  Map<String, dynamic> toJson() => {
    'type': 'set_session_ref_request',
    'id': id,
    'room_id': roomId,
    'gh_ref': ghRef?.toJson(),
    if (cwd != null && cwd!.isNotEmpty) 'cwd': cwd,
  };
}

/// Plan/168 — device-daemon control (repair verbs for the always-on
/// daemon). Routed to room [kDeviceRoom]: answered by the live daemon
/// itself, or — when the room is dark (daemon wedged/dead) — by the
/// supervisor's keeper, which holds `device` control-only exactly for
/// this. [op] `'restart'` acks first, then the daemon crash-exits for the
/// supervisor's crash-respawn (`--continue` keeps its conversation);
/// `'status'` reports live rows. Guarded by the same kill-switch as
/// session control (`allow_remote_session_control:false` refuses with
/// an `action_error`).
class DaemonControlRequest extends ClientMessage {
  final String id;

  /// `'restart'` or `'status'` — mirrors the pi-side `RpDaemonControlOp`.
  final String op;

  /// Daemon selector; `null`/omitted targets the default `device` daemon.
  final String? daemon;
  DaemonControlRequest({required this.id, required this.op, this.daemon});

  @override
  Map<String, dynamic> toJson() => {
    'type': 'daemon_control',
    'id': id,
    'op': op,
    if (daemon != null && daemon!.isNotEmpty) 'daemon': daemon,
  };
}

// --- ServerMessage (extension → app) ---
// 1 pairing = 1 session: no session_id on any message.
// Sealed: all subtypes in this file — switch exhaustiveness enforced by compiler.

sealed class ServerMessage {
  // Plan/145 — non-const: the delivery-ledger stamp below is mutable state
  // attached post-construction in [ServerMessage.fromJson]. No subclass ever
  // had a const constructor, so dropping `const` here is source-compatible.
  ServerMessage();

  /// Plan/145 — delivery-ledger stamp carried by owner-bound broadcast
  /// frames (pi-extension `_broadcastToActive`). `ledgerSeq` is a per-room
  /// monotone int; `ledgerEpoch` is the Pi's `session_started_at`. Both null
  /// on unicast query answers (session_history, pending-requests replays, …)
  /// and on pre-145 extensions — the SyncService gate only engages when BOTH
  /// are present, so a mixed old/new deployment degrades to the heuristic
  /// healers instead of false gap alarms.
  int? ledgerSeq;
  int? ledgerEpoch;

  factory ServerMessage.fromJson(Map<String, dynamic> json) {
    final type = json['type'] as String?;
    final ServerMessage msg = switch (type) {
      'agent_chunk' => AgentChunk.fromJson(json),
      'agent_done' => AgentDone.fromJson(json),
      'tool_request' => ToolRequest.fromJson(json),
      'tool_result' => ToolResult.fromJson(json),
      'error' => ErrorMessage.fromJson(json),
      'cancelled' => Cancelled.fromJson(json),
      'pong' => Pong.fromJson(json),
      'pair_ok' => PairOk.fromJson(json),
      'pair_error' => PairError.fromJson(json),
      // Plan/24-fix-app-source-of-truth + follow-up: Pi rebroadcasts
      // every accepted user_message via this stream. Some Pi-extension
      // versions emit `type: "user_input"` (mirror of a terminal-side
      // input), others reuse the original `user_message` type when
      // echoing back. Treat both as the same payload — `UserInput`
      // here is the "user-text-arrived" event regardless of origin.
      'user_input' || 'user_message' => UserInput.fromJson(json),
      'queued_message_state' => QueuedMessageState.fromJson(json),
      'steer_consumed' => SteerConsumed.fromJson(json),
      // Plan/189 — a Stop returned the follow-ups / held messages that were
      // echoed as queued but never started.
      'queued_returned' => QueuedReturned.fromJson(json),
      'agent_message' => AgentMessage.fromJson(json),
      // Plan/114 — image the agent pushes to the user from a file in the repo
      // (show_image tool). Inline base64; rendered as a tappable assistant-side
      // bubble that opens the full-screen viewer.
      'agent_image' => AgentImage.fromJson(json),
      // Plan/126 — document the agent pushes to the user (show_file tool:
      // markdown / text / pdf / html). Inline base64 + kind discriminator.
      // Plan/158 — legacy shape: only pre-158 extensions send bytes inline;
      // new ones push `agent_file_ref` (metadata) instead.
      'agent_file' => AgentFile.fromJson(json),
      // Plan/158 — metadata-only file push (live). Bytes travel lazily via
      // `agent_file_fetch` requests answered by chunked `agent_file_payload`
      // unicasts; `agent_file_error` reports not_found / gone / changed / busy.
      'agent_file_ref' => AgentFileRef.fromJson(json),
      'agent_file_payload' => AgentFilePayload.fromJson(json),
      'agent_file_error' => AgentFileError.fromJson(json),
      // Plan/32 — Pi-extension emits this when a context compaction finishes.
      'compaction' => Compaction.fromJson(json),
      'session_history' => SessionHistory.fromJson(json),
      'bye' => Bye.fromJson(json),
      // Plan/168 — daemon_control acks carry a typed result payload;
      // every other action_ok stays a bare ack ([ActionOk]).
      'action_ok' => json['action'] == 'daemon_control'
          ? DaemonControlOk.fromJson(json)
          : ActionOk.fromJson(json),
      'action_error' => ActionError.fromJson(json),
      'models_list' => ModelsList.fromJson(json),
      // Plan/107 — git status snapshot reply (session-info dialog).
      'git_status_result' => GitStatusResult.fromJson(json),
      // Plan/108 — terminal-launch reply (quick action / session menu).
      'open_terminal_result' => OpenTerminalResult.fromJson(json),
      // Plan/112 — worktree tracking replies (list / remove).
      'list_worktrees_result' => ListWorktreesResult.fromJson(json),
      'remove_worktree_result' => RemoveWorktreeResult.fromJson(json),
      // Plan/158 — the PC forgot a past session (registry prune + optional
      // transcript deletion).
      'forget_room_result' => ForgetRoomResult.fromJson(json),
      // Plan/121 — discovered projects list (Projects screen).
      'list_projects_result' => ListProjectsResult.fromJson(json),
      // api.changeLayout — Cockpit orchestration reply.
      'change_layout_result' => ChangeLayoutResult.fromJson(json),
      // Plan/124 — reply to StartSessionRequest (revive offline session).
      'start_session_result' => StartSessionResult.fromJson(json),
      // Plan/173 — the paired device describes itself (host, agents, version).
      'device_info_result' => DeviceInfoResult.fromJson(json),
      // Plan/149 — reply to SetSessionRefRequest.
      'set_session_ref_result' => SetSessionRefResult.fromJson(json),
      // Plan/100 — interactive extension prompt (ask_user via pi-ask). Mirrors
      // the SDK's extension_ui_request RPC contract; optional `ask` envelope
      // carries pi-ask's full question so the app renders multi/preview/notes.
      'extension_ui_request' => ExtensionUiRequest.fromJson(json),
      // Plan/145 — the journal can't cover our reported gap (frames fell out
      // of the ring) or the epoch moved on: fall back to a full session_sync.
      'sync_needed' => SyncNeeded.fromJson(json),
      // Plan/170 — pending-ask fanout hint. Broadcast ONLY in the `device`
      // room by the device daemon (on a $rp_control ask_notice envelope from
      // the asking session over the UDS mesh): session `room_id` has an open
      // (or just cleared) ask flow the app is not attached to.
      'pending_ask' => PendingAsk.fromJson(json),
      // Plan/157 — reply to PlanResetCard (reset-card redemption button).
      'plan_reset_card_result' => PlanResetResult.fromJson(json),
      // forward-compat: unknown types are not fatal — callers catch and log
      _ => throw UnsupportedTypeException(type ?? ''),
    };
    // Plan/145 — attach the delivery-ledger stamp (absent on unicasts and on
    // pre-145 extensions). Never parsed per-subclass: it is envelope metadata.
    msg.ledgerSeq = (json['seq'] as num?)?.toInt();
    msg.ledgerEpoch = (json['epoch'] as num?)?.toInt();
    return msg;
  }
}

class AgentChunk extends ServerMessage {
  final String inReplyTo;
  final String delta;

  /// Plan/172 — epoch ms on the PI clock: when the LLM reply that produces
  /// this delta started (the SDK's assistant-message timestamp; identical for
  /// every chunk of one message and equal to the `ts` the same text block
  /// carries when replayed in `session_history`). Null on pre-172 extensions
  /// → the sync layer stamps the row with the chunk's arrival time instead.
  final int? ts;
  AgentChunk({required this.inReplyTo, required this.delta, this.ts});

  factory AgentChunk.fromJson(Map<String, dynamic> j) => AgentChunk(
    inReplyTo: j['in_reply_to'] as String,
    delta: j['delta'] as String,
    ts: (j['ts'] as num?)?.toInt(),
  );
}

class AgentDone extends ServerMessage {
  final String inReplyTo;
  final Usage? usage;

  /// Reconciliation fallback (2026-08-22): the turn's cumulative streamed
  /// text as counted by the Pi extension. Absent on tool-only turns and on
  /// older Pi builds. The sync layer uses it ONLY to heal a lost tail of a
  /// turn it streamed live — never as a substitute for session history.
  final String? text;
  AgentDone({required this.inReplyTo, this.usage, this.text});

  factory AgentDone.fromJson(Map<String, dynamic> j) => AgentDone(
    inReplyTo: j['in_reply_to'] as String,
    usage: j['usage'] != null
        ? Usage.fromJson(j['usage'] as Map<String, dynamic>)
        : null,
    text: j['text'] as String?,
  );
}

class ToolRequest extends ServerMessage {
  final String toolCallId;
  final String tool;
  final dynamic args;

  /// Plan/172 — epoch ms on the PI clock, when the tool STARTED executing.
  /// Null on pre-172 extensions (the app then uses the frame's arrival time).
  final int? ts;

  /// Plan/172 — epoch ms on the PI clock: when the LLM reply that issued this
  /// call started. Same value the call's replayed `tool_request` history event
  /// carries as its `ts`, so live and replayed rows agree. Null when no
  /// assistant message was in flight (synthetic pairs) or on old extensions.
  final int? replyTs;
  ToolRequest({
    required this.toolCallId,
    required this.tool,
    required this.args,
    this.ts,
    this.replyTs,
  });

  factory ToolRequest.fromJson(Map<String, dynamic> j) => ToolRequest(
    toolCallId: j['tool_call_id'] as String,
    tool: j['tool'] as String,
    args: j['args'],
    ts: (j['ts'] as num?)?.toInt(),
    replyTs: (j['reply_ts'] as num?)?.toInt(),
  );
}

class ToolResult extends ServerMessage {
  final String toolCallId;
  final dynamic result;
  final String? error;

  /// Plan/172 — epoch ms on the PI clock, when the tool FINISHED. Null on
  /// pre-172 extensions.
  final int? ts;

  /// Plan/172 — wall time of the tool's `execute()` in ms (monotonic clock on
  /// the Pi). Absent when the tool did not run or the extension is older.
  final int? durationMs;
  ToolResult({
    required this.toolCallId,
    this.result,
    this.error,
    this.ts,
    this.durationMs,
  });

  factory ToolResult.fromJson(Map<String, dynamic> j) => ToolResult(
    toolCallId: j['tool_call_id'] as String,
    result: j['result'],
    error: j['error'] as String?,
    ts: (j['ts'] as num?)?.toInt(),
    durationMs: (j['duration_ms'] as num?)?.toInt(),
  );
}

class ErrorMessage extends ServerMessage {
  final String? inReplyTo;
  final String code;
  final String message;
  ErrorMessage({this.inReplyTo, required this.code, required this.message});

  factory ErrorMessage.fromJson(Map<String, dynamic> j) => ErrorMessage(
    inReplyTo: j['in_reply_to'] as String?,
    code: j['code'] as String,
    message: j['message'] as String,
  );
}

class Cancelled extends ServerMessage {
  final String inReplyTo;
  final String targetId;
  Cancelled({required this.inReplyTo, required this.targetId});

  factory Cancelled.fromJson(Map<String, dynamic> j) => Cancelled(
    inReplyTo: j['in_reply_to'] as String,
    targetId: j['target_id'] as String,
  );
}

class Pong extends ServerMessage {
  final String inReplyTo;
  Pong({required this.inReplyTo});

  factory Pong.fromJson(Map<String, dynamic> j) =>
      Pong(inReplyTo: j['in_reply_to'] as String);
}

/// Plan/27 Wave A — identifies the agent harness the paired PC is
/// running. Surfaced as a subtitle on the PiCard ("via Pi coding
/// agent"). Pi-extension is expected to publish this in `pair_ok`
/// (contract for the next pi-extension dispatch); the app falls back
/// to a sensible default when the field is absent so legacy Pis keep
/// working.
class PiHarness {
  final String name;
  final String version;
  const PiHarness({required this.name, required this.version});

  /// Default used when `pair_ok` omits `harness` (current
  /// pi-extension behaviour) and when migrating legacy PeerRecords.
  static const PiHarness piCodingAgentUnknown = PiHarness(
    name: 'Pi coding agent',
    version: '—',
  );

  Map<String, dynamic> toJson() => {'name': name, 'version': version};

  static PiHarness fromJson(Map<String, dynamic> j) => PiHarness(
    name: (j['name'] as String?) ?? piCodingAgentUnknown.name,
    version: (j['version'] as String?) ?? piCodingAgentUnknown.version,
  );

  @override
  bool operator ==(Object other) =>
      other is PiHarness && other.name == name && other.version == version;

  @override
  int get hashCode => Object.hash(name, version);
}

class PairOk extends ServerMessage {
  final String inReplyTo;
  final String sessionName;

  /// Epoch-ms timestamp when the Pi started this session. The app caches
  /// it locally so a future `session_sync` can detect a Pi restart (value
  /// changed) and replace the cache instead of appending stale events.
  final int sessionStartedAt;

  /// Plan 17 fix — Pi-side room id (cwd-session) that confirmed this
  /// pair. The app persists this on the PeerRecord so subsequent
  /// reconnects can address the right (peer, room) directly without
  /// having to wait for subscribe_rooms / discovery. Legacy Pis that
  /// don't emit `room_id` fall back to `'main'`.
  final String roomId;

  /// Plan/27 Wave A — agent harness identification. `null` when the
  /// pi-extension hasn't been upgraded to publish it; consumers fall
  /// back to [PiHarness.piCodingAgentUnknown] so the UI never renders
  /// an empty subtitle.
  final PiHarness? harness;

  /// Plan/27 Wave A — hostname hint for the post-pair nickname modal.
  /// The pi-extension reports its OS hostname so the modal can
  /// pre-fill a sensible placeholder ("Mac do Jacob") instead of a
  /// generic "Pi". `null` on legacy Pis.
  final String? hostname;
  PairOk({
    required this.inReplyTo,
    required this.sessionName,
    required this.sessionStartedAt,
    required this.roomId,
    this.harness,
    this.hostname,
  });

  factory PairOk.fromJson(Map<String, dynamic> j) {
    final harnessJson = j['harness'];
    final hostname = j['hostname'];
    final startedAt = j['session_started_at'];
    return PairOk(
      inReplyTo: j['in_reply_to'] as String,
      sessionName: j['session_name'] as String,
      // Legacy Pis (pre-session_sync) don't emit session_started_at.
      // The downstream caller treats `0` as "unknown" and skips the
      // restart-detection branch.
      sessionStartedAt: startedAt is num ? startedAt.toInt() : 0,
      // Backward-compat: pre-fix Pis don't emit room_id → use 'main'.
      // Callers that need to distinguish "Pi said main" from "Pi
      // omitted room" should peek at the raw JSON instead.
      roomId: (j['room_id'] as String?) ?? 'main',
      harness: harnessJson is Map<String, dynamic>
          ? PiHarness.fromJson(harnessJson)
          : null,
      hostname: hostname is String && hostname.isNotEmpty ? hostname : null,
    );
  }
}

/// Mirror of user input typed directly in the Pi's terminal (or injected via
/// RPC). The Pi emits this so the app can show what was sent even though it
/// did not originate from the app's own [UserMessage] flow.
/// Parse an optional `images` array (the Pi echoes back whatever the app
/// sent on `user_message`). Returns the first image — the feature is one
/// image per message — or null when absent/empty.
WireImage? _firstImage(dynamic raw) {
  if (raw is! List || raw.isEmpty) return null;
  final first = raw.first;
  if (first is! Map) return null;
  return WireImage.fromJson(first.cast<String, dynamic>());
}

class QueuedMessageItem {
  final String id;
  final String text;
  final bool editable;
  final DateTime createdAt;

  const QueuedMessageItem({
    required this.id,
    required this.text,
    required this.editable,
    required this.createdAt,
  });

  factory QueuedMessageItem.fromJson(Map<String, dynamic> j) =>
      QueuedMessageItem(
        id: j['id'] as String,
        text: (j['text'] as String?) ?? '',
        editable: (j['editable'] as bool?) ?? true,
        createdAt: DateTime.fromMillisecondsSinceEpoch(
          (j['created_at'] as num?)?.toInt() ?? 0,
        ),
      );
}

class QueuedMessageState extends ServerMessage {
  final List<QueuedMessageItem> items;
  QueuedMessageState({this.items = const []});

  String? get id => items.isEmpty ? null : items.first.id;
  String? get text => items.isEmpty ? null : items.first.text;

  factory QueuedMessageState.fromJson(Map<String, dynamic> j) {
    final rawItems = j['items'];
    if (rawItems is List) {
      return QueuedMessageState(
        items: rawItems
            .whereType<Map>()
            .map((m) => QueuedMessageItem.fromJson(m.cast<String, dynamic>()))
            .where((item) => item.text.isNotEmpty)
            .toList(growable: false),
      );
    }
    final id = j['id'] as String?;
    final text = j['text'] as String?;
    if (id == null || text == null || text.isEmpty) {
      return QueuedMessageState();
    }
    return QueuedMessageState(
      items: [
        QueuedMessageItem(
          id: id,
          text: text,
          editable: true,
          createdAt: DateTime.fromMillisecondsSinceEpoch(0),
        ),
      ],
    );
  }
}

class SteerConsumed extends ServerMessage {
  final String id;
  SteerConsumed({required this.id});

  factory SteerConsumed.fromJson(Map<String, dynamic> j) =>
      SteerConsumed(id: j['id'] as String);
}

/// Plan/189 — one message a Stop took back: it was echoed as queued and did
/// not run. [images] is what the phone sent, so an attachment can return to
/// the composer whole.
class QueuedReturnedItem {
  final String messageId;
  final String text;
  final List<WireImage> images;
  const QueuedReturnedItem({
    required this.messageId,
    required this.text,
    required this.images,
  });

  factory QueuedReturnedItem.fromJson(Map<String, dynamic> j) =>
      QueuedReturnedItem(
        messageId: j['id'] as String,
        text: (j['text'] as String?) ?? '',
        images: [
          for (final raw in (j['images'] as List?) ?? const [])
            if (raw is Map) WireImage.fromJson(raw.cast<String, dynamic>()),
        ],
      );
}

/// Plan/189 — a Stop returned the messages the Pi had accepted (echoed) but
/// not started: follow-ups behind the stopped turn, messages held for a
/// compaction. Additive: an app without this type ignores the frame. No `id`
/// getter on purpose: the channel's replay filter keys on one.
class QueuedReturned extends ServerMessage {
  final List<QueuedReturnedItem> items;
  QueuedReturned({required this.items});

  factory QueuedReturned.fromJson(Map<String, dynamic> j) => QueuedReturned(
    items: [
      for (final raw in (j['items'] as List?) ?? const [])
        if (raw is Map)
          QueuedReturnedItem.fromJson(raw.cast<String, dynamic>()),
    ],
  );
}

class UserInput extends ServerMessage {
  final String id;
  final String text;

  /// Present when the message was sent with `streaming_behavior` (currently used
  /// for steering).
  final UserMessageStreamingBehavior? streamingBehavior;

  /// Plan/30 — echoed-back attached image (the Pi rebroadcasts `images`).
  final WireImage? image;

  /// Plan/172 — epoch ms on the PI clock, when the Pi accepted this input.
  /// The echo confirms the sender's optimistic row and REPLACES its phone-clock
  /// send time with this value, so the whole transcript runs on one clock.
  /// Null on pre-172 extensions → the optimistic row keeps the phone's time.
  final int? ts;

  UserInput({
    required this.id,
    required this.text,
    this.streamingBehavior,
    this.image,
    this.ts,
  });

  factory UserInput.fromJson(Map<String, dynamic> j) => UserInput(
    id: j['id'] as String,
    text: j['text'] as String,
    streamingBehavior: UserMessageStreamingBehavior.fromWire(
      j['streaming_behavior'] as String?,
    ),
    image: _firstImage(j['images']),
    ts: (j['ts'] as num?)?.toInt(),
  );
}

/// Consolidated assistant reply, used only inside `session_history` events
/// (history dumps); real-time replies still flow as `agent_chunk` +
/// `agent_done`. May also arrive standalone for backfill — treated as a
/// final assistant message for the given `inReplyTo`.
class AgentMessage extends ServerMessage {
  final String inReplyTo;
  final String text;
  final Usage? usage;
  AgentMessage({required this.inReplyTo, required this.text, this.usage});

  factory AgentMessage.fromJson(Map<String, dynamic> j) => AgentMessage(
    inReplyTo: j['in_reply_to'] as String,
    text: j['text'] as String,
    usage: j['usage'] != null
        ? Usage.fromJson(j['usage'] as Map<String, dynamic>)
        : null,
  );
}

/// Plan/114 — image the agent shows to the user (via the `show_image` tool).
/// Carries inline base64 bytes that render as a tappable assistant-side
/// bubble; tapping opens `ImageViewerPage`. `inReplyTo` anchors the bubble to
/// the turn (empty when the tool ran outside any turn). Not replayed via
/// `session_history` — the bubble is persisted locally (plan/31 DB) so it
/// survives app restarts but not a local-DB wipe (plan/114 risk #2).
class AgentImage extends ServerMessage {
  final String id;
  final String inReplyTo;
  final WireImage image;
  final String? path;
  final String? caption;
  final int? width;
  final int? height;

  AgentImage({
    required this.id,
    required this.inReplyTo,
    required this.image,
    this.path,
    this.caption,
    this.width,
    this.height,
  });

  factory AgentImage.fromJson(Map<String, dynamic> j) => AgentImage(
    id: j['id'] as String,
    inReplyTo: (j['in_reply_to'] as String?) ?? '',
    image: WireImage.fromJson(j['image'] as Map<String, dynamic>),
    path: j['path'] as String?,
    caption: j['caption'] as String?,
    width: (j['width'] as num?)?.toInt(),
    height: (j['height'] as num?)?.toInt(),
  );
}

/// Plan/126 - a document the agent shows to the user (via the `show_file`
/// tool): Markdown / plain text or code / PDF / HTML / Mermaid (plan/144).
/// Carries inline base64
/// bytes in [data] plus a [kind] that selects the viewer. Mirrors [AgentImage]
/// (plan/114): live broadcast, persisted locally (plan/31 DB), not replayed
/// via `session_history`. For HTML, [allowNetwork] tells the WebView sandbox
/// whether remote resources are permitted (default false = JS runs, network
/// blocked).
/// Plan/158 — [data] is nullable: newer extensions never attach bytes to this
/// frame (they push `agent_file_ref` instead), so a non-null `data` on an
/// `agent_file` is treated as the legacy inline shape.
class AgentFile extends ServerMessage {
  final String id;
  final String inReplyTo;
  final String kind; // markdown | text | pdf | html | mermaid | file
  final String? data; // base64 (legacy inline bytes; null when absent)
  final String? mime;
  final String? path;
  final String? caption;
  final int? size;
  final bool allowNetwork;

  AgentFile({
    required this.id,
    required this.inReplyTo,
    required this.kind,
    this.data,
    this.mime,
    this.path,
    this.caption,
    this.size,
    this.allowNetwork = false,
  });

  factory AgentFile.fromJson(Map<String, dynamic> j) => AgentFile(
    id: j['id'] as String,
    inReplyTo: (j['in_reply_to'] as String?) ?? '',
    kind: j['kind'] as String,
    data: j['data'] as String?,
    mime: j['mime'] as String?,
    path: j['path'] as String?,
    caption: j['caption'] as String?,
    size: (j['size'] as num?)?.toInt(),
    allowNetwork: (j['allow_network'] as bool?) ?? false,
  );
}

/// Plan/158 — metadata-only file push. The Pi registered a repo file in its
/// transfer ledger and announced it WITHOUT bytes: the app shows a reference
/// card and pulls the content when the user opens / saves / shares it, via
/// `agent_file_fetch` → `agent_file_payload` chunks. [fileId] is the stable
/// fetch key ([id] mirrors it so dedupe works against legacy inline ids).
class AgentFileRef extends ServerMessage {
  final String id;
  final String inReplyTo;
  final String fileId;
  final int? ts; // epoch millis
  final String kind; // markdown | text | pdf | html | mermaid | file
  /// plan/179 — optional presentation hint; only ever "tab" (kind "html"
  /// whose bytes are a filled bass TAB sheet). Absent on every other push and
  /// on extensions older than plan/179; unknown values are ignored by design.
  final String? viewer;
  final String? mime;
  final String? name; // display basename
  final int? bytes; // declared size (for the progress bar)
  final String? caption;
  final bool allowNetwork; // HTML only

  AgentFileRef({
    required this.id,
    required this.inReplyTo,
    required this.fileId,
    this.ts,
    required this.kind,
    this.viewer,
    this.mime,
    this.name,
    this.bytes,
    this.caption,
    this.allowNetwork = false,
  });

  factory AgentFileRef.fromJson(Map<String, dynamic> j) => AgentFileRef(
    // Wire key is `file_id` (PROTOCOL.md). The camelCase `fileId` fallback
    // covers extensions built before 2026-11-07 that shipped the wrong key
    // (plan/162 investigation): still throws when NEITHER key exists.
    id: (j['id'] as String?) ?? (j['file_id'] as String?) ??
        (j['fileId'] as String?) ?? '',
    inReplyTo: (j['in_reply_to'] as String?) ?? '',
    fileId: (j['file_id'] ?? j['fileId']) as String,
    ts: (j['ts'] as num?)?.toInt(),
    kind: j['kind'] as String,
    viewer: j['viewer'] as String?,
    mime: j['mime'] as String?,
    name: j['name'] as String?,
    bytes: (j['bytes'] as num?)?.toInt(),
    caption: j['caption'] as String?,
    allowNetwork: (j['allow_network'] as bool?) ?? false,
  );
}

/// Plan/158 — one chunk of an `agent_file_fetch` answer (window = 1: the app
/// asks for the next offset only after appending this chunk). [data] is the
/// base64 slice [offset, offset + len); [more] false marks the last chunk.
class AgentFilePayload extends ServerMessage {
  final String inReplyTo;
  final String fileId;
  final int offset;
  final int total;
  final String data; // base64 slice
  final bool more;

  AgentFilePayload({
    required this.inReplyTo,
    required this.fileId,
    required this.offset,
    required this.total,
    required this.data,
    required this.more,
  });

  factory AgentFilePayload.fromJson(Map<String, dynamic> j) => AgentFilePayload(
    inReplyTo: (j['in_reply_to'] as String?) ?? '',
    fileId: (j['file_id'] ?? j['fileId']) as String,
    offset: ((j['offset'] as num?) ?? 0).toInt(),
    total: ((j['total'] as num?) ?? 0).toInt(),
    data: j['data'] as String,
    more: (j['more'] as bool?) ?? false,
  );
}

/// Plan/158 — the Pi refused or aborted a fetch. Codes: `not_found` (unknown
/// fileId), `gone` (file deleted from the repo), `changed` (mtime/size moved
/// since the ref was broadcast — the Pi re-registered it; refetch gets the
/// new version), `busy` (another fetch in flight; retry shortly).
class AgentFileError extends ServerMessage {
  final String inReplyTo;
  final String fileId;
  final String code;

  AgentFileError({
    required this.inReplyTo,
    required this.fileId,
    required this.code,
  });

  factory AgentFileError.fromJson(Map<String, dynamic> j) => AgentFileError(
    inReplyTo: (j['in_reply_to'] as String?) ?? '',
    fileId: (j['file_id'] ?? j['fileId']) as String,
    code: (j['code'] as String?) ?? 'unknown',
  );
}

/// Plan/158 — typed fetch failures the UI distinguishes: [changed] offers a
/// "fetch current version" retry, [gone] disables the card, anything else is
/// a transient failure a plain retry may heal.
sealed class AgentFileFetchException implements Exception {
  final String message;
  AgentFileFetchException(this.message);
}

class AgentFileGoneException extends AgentFileFetchException {
  AgentFileGoneException([super.message = 'the file is no longer on the Pi']);
}

class AgentFileChangedException extends AgentFileFetchException {
  AgentFileChangedException([
    super.message = 'the file changed on the Pi since it was sent',
  ]);
}

class AgentFileUnavailableException extends AgentFileFetchException {
  AgentFileUnavailableException([super.message = 'fetch failed']);
}

/// Plan/32 — emitted by the Pi-extension when a context compaction finishes.
/// Rendered as a system bubble in the chat (✓ Contexto compactado + summary +
/// the token count that was reclaimed). `ts` is optional (epoch millis).
class Compaction extends ServerMessage {
  final String summary;
  final int? tokensBefore;
  final int? ts;
  Compaction({required this.summary, this.tokensBefore, this.ts});

  factory Compaction.fromJson(Map<String, dynamic> j) => Compaction(
    summary: (j['summary'] as String?) ?? '',
    tokensBefore: (j['tokens_before'] as num?)?.toInt(),
    ts: (j['ts'] as num?)?.toInt(),
  );
}

// ---------------------------------------------------------------------------
// SessionHistory + embedded event types
// ---------------------------------------------------------------------------

/// Reply to a `session_sync`. May arrive in batches; the final batch
/// sets `eos: true`. `truncated: true` indicates Pi had more events
/// than the requested `limit` and dropped the oldest — surfaced to
/// logs only (no UI affordance per plan/16 D1=B).
class SessionHistory extends ServerMessage {
  final String inReplyTo;
  final int sessionStartedAt;
  final List<SessionHistoryEvent> events;
  final bool eos;
  final bool truncated;

  /// Plan/128 — cursor to send back as `before` for the next OLDER page.
  /// Absent when nothing older remains. `truncated` mirrors `has_more`.
  final String? nextBefore;

  /// Plan/145 — the room's ledger seq at snapshot time. The SyncService
  /// re-baselines its contiguous-applied cursor to this after merging, which
  /// closes the sync race (a frame broadcast DURING the sync computation is
  /// either inside the snapshot — its live copy drops via the seq rule — or
  /// applies cleanly as `currentSeq + 1`). Null on pre-145 extensions.
  final int? currentSeq;

  /// Plan/140 C — `true` when the keeper (durable-history mirror) served
  /// this page: no live agent is behind the session. The chat shows an
  /// offline banner; any live frame (chunk/done) clears it. Old keepers
  /// omit the field → `false`.
  final bool offline;
  SessionHistory({
    required this.inReplyTo,
    required this.sessionStartedAt,
    required this.events,
    required this.eos,
    this.truncated = false,
    this.nextBefore,
    this.currentSeq,
    this.offline = false,
  });

  factory SessionHistory.fromJson(Map<String, dynamic> j) => SessionHistory(
    inReplyTo: j['in_reply_to'] as String,
    sessionStartedAt: (j['session_started_at'] as num).toInt(),
    events: (j['events'] as List<dynamic>)
        .map((e) => SessionHistoryEvent.fromJson(e as Map<String, dynamic>))
        .toList(),
    eos: j['eos'] as bool,
    // Tolerate absence during the protocol transition window.
    truncated: (j['truncated'] as bool?) ?? (j['has_more'] as bool?) ?? false,
    nextBefore: j['next_before'] as String?,
    currentSeq: (j['current_seq'] as num?)?.toInt(),
    offline: (j['offline'] as bool?) ?? false,
  );
}

/// Plan/145 — the Pi's journal cannot cover our reported gap (`overflow`:
/// frames fell out of the ring) or the epoch moved on (`epoch`: restart or
/// session reset). The SyncService falls back to a full `session_sync`.
class SyncNeeded extends ServerMessage {
  final String reason;
  SyncNeeded({required this.reason});

  factory SyncNeeded.fromJson(Map<String, dynamic> j) =>
      SyncNeeded(reason: (j['reason'] as String?) ?? 'overflow');
}

/// Plan/170 — pending-ask fanout hint (device room only).
///
/// A HINT, never the source of truth: the ask sheet itself still comes from
/// the session room's own `session_sync` → `pendingRequests` replay
/// (plan/100/129). This frame exists so the app can BADGE the session tile
/// and raise a notification while it is attached to the `device` room —
/// the always-on home-base channel — instead of sitting silent until the
/// user happens to open that exact chat (the 6-hour wedge of 2026-11-22).
/// Idempotent by (roomId, flowId); `open:false` clears one flow's hint.
class PendingAsk extends ServerMessage {
  final String roomId;
  final String flowId;
  final bool open;
  final String? title;
  final int? questionCount;
  final int ts;

  PendingAsk({
    required this.roomId,
    required this.flowId,
    required this.open,
    this.title,
    this.questionCount,
    required this.ts,
  });

  factory PendingAsk.fromJson(Map<String, dynamic> j) => PendingAsk(
    roomId: j['room_id'] as String,
    flowId: j['flow_id'] as String,
    open: j['open'] == true,
    title: j['title'] as String?,
    questionCount: (j['question_count'] as num?)?.toInt(),
    ts: (j['ts'] as num?)?.toInt() ?? 0,
  );
}

sealed class SessionHistoryEvent {
  final int ts;
  const SessionHistoryEvent({required this.ts});

  factory SessionHistoryEvent.fromJson(Map<String, dynamic> j) {
    final ts = (j['ts'] as num).toInt();
    return switch (j['type'] as String?) {
      'user_input' => UserInputEvt(
        ts: ts,
        id: j['id'] as String,
        text: j['text'] as String,
        image: _firstImage(j['images']),
        // Plan/178 — optional; an old Pi never sends it.
        originId: j['origin_id'] as String?,
      ),
      'tool_request' => ToolRequestEvt(
        ts: ts,
        toolCallId: j['tool_call_id'] as String,
        tool: j['tool'] as String,
        args: j['args'],
      ),
      'tool_result' => ToolResultEvt(
        ts: ts,
        toolCallId: j['tool_call_id'] as String,
        result: j['result'],
        error: j['error'] as String?,
        durationMs: (j['duration_ms'] as num?)?.toInt(),
      ),
      'agent_message' => AgentMessageEvt(
        ts: ts,
        inReplyTo: j['in_reply_to'] as String,
        id: j['id'] as String?,
        text: j['text'] as String,
      ),
      // Plan/32 — compaction replayed from history so the system bubble
      // survives a re-sync.
      'compaction' => CompactionEvt(
        ts: ts,
        summary: (j['summary'] as String?) ?? '',
        tokensBefore: (j['tokens_before'] as num?)?.toInt(),
      ),
      // Plan/158 — metadata-only file push replayed from history. The bubble
      // fetches bytes on demand; fields mirror the live `agent_file_ref`.
      'agent_file_ref' => AgentFileRefEvt(
        ts: ts,
        fileId: (j['file_id'] ?? j['fileId']) as String,
        kind: j['kind'] as String,
        viewer: j['viewer'] as String?,
        mime: j['mime'] as String?,
        name: j['name'] as String?,
        bytes: (j['bytes'] as num?)?.toInt(),
        caption: (j['caption'] as String?) ?? '',
        allowNetwork: (j['allow_network'] as bool?) ?? false,
      ),
      final t => throw UnsupportedTypeException(t ?? ''),
    };
  }
}

class UserInputEvt extends SessionHistoryEvent {
  final String id;
  final String text;

  /// Plan/30 — image replayed from history (decision #8 — bytes always
  /// travel, so the bubble reconstructs on cold start / reconnect).
  final WireImage? image;

  /// Plan/178 — the id the app sent this message under, when the Pi
  /// remembers it. The same id the echo carries. Absent for a row typed in
  /// the Pi's terminal, and from every Pi before plan/178.
  final String? originId;

  const UserInputEvt({
    required super.ts,
    required this.id,
    required this.text,
    this.image,
    this.originId,
  });
}

class ToolRequestEvt extends SessionHistoryEvent {
  final String toolCallId;
  final String tool;
  final dynamic args;
  const ToolRequestEvt({
    required super.ts,
    required this.toolCallId,
    required this.tool,
    required this.args,
  });
}

class ToolResultEvt extends SessionHistoryEvent {
  final String toolCallId;
  final dynamic result;
  final String? error;

  /// Plan/172 — wall time of the tool's `execute()` in ms, replayed from the
  /// SDK's `ToolResultMessage.durationMs`. The event's [ts] is when the tool
  /// FINISHED, so the execution start is `ts - durationMs`. Absent on sessions
  /// recorded by an older SDK or when the tool did not run.
  final int? durationMs;
  const ToolResultEvt({
    required super.ts,
    required this.toolCallId,
    this.result,
    this.error,
    this.durationMs,
  });
}

class AgentMessageEvt extends SessionHistoryEvent {
  final String inReplyTo;

  /// Plan/145 (verification round) — unique stable row key for this text
  /// block (`amsg_<ts>` from the new ext). Null on events from pre-fix
  /// extensions: the row then keys by [inReplyTo] — which collapses
  /// multi-block turns (all blocks share the last user message id).
  final String? id;
  final String text;
  const AgentMessageEvt({
    required super.ts,
    required this.inReplyTo,
    this.id,
    required this.text,
  });
}

/// Plan/32 — a context compaction replayed from `session_history`.
class CompactionEvt extends SessionHistoryEvent {
  final String summary;
  final int? tokensBefore;
  const CompactionEvt({
    required super.ts,
    required this.summary,
    this.tokensBefore,
  });
}

/// Plan/158 — a file ref merged into a history page. No `id` on the wire
/// (the Pi's ledger entry keys on [fileId], which doubles as the row id).
class AgentFileRefEvt extends SessionHistoryEvent {
  final String fileId;
  final String kind; // markdown | text | pdf | html | mermaid | file
  /// plan/179 — optional presentation hint, only ever "tab". See live
  /// [AgentFileRef.viewer].
  final String? viewer;
  final String? mime;
  final String? name;
  final int? bytes;
  final String caption;
  final bool allowNetwork;
  const AgentFileRefEvt({
    required super.ts,
    required this.fileId,
    required this.kind,
    this.viewer,
    this.mime,
    this.name,
    this.bytes,
    this.caption = '',
    this.allowNetwork = false,
  });
}

class PairError extends ServerMessage {
  final String inReplyTo;
  final String code;
  final String message;
  PairError({
    required this.inReplyTo,
    required this.code,
    required this.message,
  });

  factory PairError.fromJson(Map<String, dynamic> j) => PairError(
    inReplyTo: j['in_reply_to'] as String,
    code: j['code'] as String,
    message: j['message'] as String,
  );
}

/// Graceful disconnect notice sent by the Pi right before it closes the
/// channel (e.g. `/remote-pi stop`, session replaced, shutdown). The app
/// treats this as a terminal "Pi went offline" signal, stops the retry
/// loop, and surfaces a banner. Reconnect is manual.
enum ByeReason { peerStop, sessionReplaced, shutdown, unknown }

// ---------------------------------------------------------------------------
// Plan/28 — Replies for typed app actions.
//
// `action_ok` / `action_error` use the original `ActionName` so the app
// can demultiplex by intended action (no need to remember every
// in-flight request id). `models_list` is the reply to `list_models`
// and optionally echoes the model the Pi is using right now so the
// picker highlights the right row immediately.
// ---------------------------------------------------------------------------

class ActionOk extends ServerMessage {
  final String inReplyTo;
  final ActionName action;

  /// Raw wire string for `action` kept verbatim so a future Pi adds
  /// a new action without us silently dropping the ack.
  final String rawAction;
  ActionOk({
    required this.inReplyTo,
    required this.action,
    required this.rawAction,
  });

  factory ActionOk.fromJson(Map<String, dynamic> j) {
    final raw = (j['action'] as String?) ?? '';
    final parsed = ActionName.fromWire(raw);
    return ActionOk(
      inReplyTo: j['in_reply_to'] as String,
      action: parsed ?? ActionName.sessionCompact,
      rawAction: raw,
    );
  }
}

class ActionError extends ServerMessage {
  final String inReplyTo;
  final ActionName action;
  final String rawAction;
  final String error;
  ActionError({
    required this.inReplyTo,
    required this.action,
    required this.rawAction,
    required this.error,
  });

  factory ActionError.fromJson(Map<String, dynamic> j) {
    final raw = (j['action'] as String?) ?? '';
    final parsed = ActionName.fromWire(raw);
    return ActionError(
      inReplyTo: j['in_reply_to'] as String,
      action: parsed ?? ActionName.sessionCompact,
      rawAction: raw,
      error: (j['error'] as String?) ?? '',
    );
  }
}

class ModelsList extends ServerMessage {
  final String inReplyTo;
  final List<WireModel> models;

  /// Echoes the model the Pi is using right now (if it can be
  /// resolved). `null` is honest absence — the UI should fall back to
  /// the cached `model_select` event from the rooms layer.
  final WireModel? current;

  /// Plan/173 — present when the request asked for a catalogue other than
  /// Pi's (`agy`). Null = Pi's registry, the original shape.
  final AgentKind? agent;
  ModelsList({
    required this.inReplyTo,
    required this.models,
    this.current,
    this.agent,
  });

  factory ModelsList.fromJson(Map<String, dynamic> j) {
    final list = (j['models'] as List<dynamic>? ?? const <dynamic>[])
        .map((e) => WireModel.fromJson(e as Map<String, dynamic>))
        .toList();
    final cur = j['current'];
    return ModelsList(
      inReplyTo: j['in_reply_to'] as String,
      models: list,
      current: cur is Map<String, dynamic> ? WireModel.fromJson(cur) : null,
      agent: AgentKind.fromWire(j['agent'] as String?),
    );
  }
}

/// Plan/168 — typed result payload of a `daemon_control` ack.
/// Discriminated by the payload's `op`; [DaemonRestartResult] for
/// `'restart'`, [DaemonStatusResult] for `'status'`, and
/// [DaemonControlUnknown] keeps future ops forward-compatible instead of
/// silently dropping the reply.
sealed class DaemonControlResult {
  const DaemonControlResult();
}

/// `op: 'restart'` — the ack arrives BEFORE the daemon crash-exits (or
/// before the supervisor starts the respawn, in the dark-room path).
/// [restarted] is the supervisor's verdict, not a promise the new process
/// is up yet — poll [DaemonStatusResult] or wait for the room to go live.
class DaemonRestartResult extends DaemonControlResult {
  final String daemon;
  final bool restarted;

  /// Human-readable context (e.g. "alive daemon self-restarting via
  /// supervisor crash-respawn").
  final String? note;

  /// New pid when the answering path knows it (keeper/supervisor path).
  final int? pid;
  const DaemonRestartResult({
    required this.daemon,
    required this.restarted,
    this.note,
    this.pid,
  });
}

/// One daemon row in a `op: 'status'` answer. [state] is `'running'` for
/// a live daemon; the keeper/supervisor path reports what it tracks.
class DaemonRow {
  final String id;
  final String cwd;
  final String state;
  final int? pid;
  final int? uptimeS;
  const DaemonRow({
    required this.id,
    required this.cwd,
    required this.state,
    this.pid,
    this.uptimeS,
  });

  factory DaemonRow.fromJson(Map<String, dynamic> j) => DaemonRow(
    id: (j['id'] as String?) ?? '',
    cwd: (j['cwd'] as String?) ?? '',
    state: (j['state'] as String?) ?? '',
    pid: (j['pid'] as num?)?.toInt(),
    uptimeS: (j['uptime_s'] as num?)?.toInt(),
  );
}

class DaemonStatusResult extends DaemonControlResult {
  final List<DaemonRow> daemons;
  const DaemonStatusResult({required this.daemons});
}

/// Forward-compat: a well-formed result whose `op` this build predates.
class DaemonControlUnknown extends DaemonControlResult {
  final String op;
  const DaemonControlUnknown(this.op);
}

/// Plan/168 — reply to [DaemonControlRequest]. This is the typed view of
/// an `action_ok` whose `action` is `'daemon_control'` (the result payload
/// rides inside the ack, like the other action-family replies) — see the
/// interception in [ServerMessage.fromJson]. Failures arrive as plain
/// [ActionError] (kill-switch refusal, unknown op, supervisor offline).
class DaemonControlOk extends ServerMessage {
  final String inReplyTo;
  final DaemonControlResult result;
  DaemonControlOk({required this.inReplyTo, required this.result});

  factory DaemonControlOk.fromJson(Map<String, dynamic> j) {
    final m = j['result'];
    final r = m is Map<String, dynamic> ? m : const <String, dynamic>{};
    final op = (r['op'] as String?) ?? '';
    final DaemonControlResult result = switch (op) {
      'restart' => DaemonRestartResult(
        daemon: (r['daemon'] as String?) ?? '',
        restarted: r['restarted'] as bool? ?? false,
        note: r['note'] as String?,
        pid: (r['pid'] as num?)?.toInt(),
      ),
      'status' => DaemonStatusResult(
        daemons: (r['daemons'] as List<dynamic>? ?? const <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .map(DaemonRow.fromJson)
            .toList(),
      ),
      _ => DaemonControlUnknown(op),
    };
    return DaemonControlOk(inReplyTo: j['in_reply_to'] as String, result: result);
  }
}

/// Plan/107 — parsed git status of the session cwd (mirrors pi-posh-git's
/// footer data). Surfaced via [GitStatusResult]; rendered as a posh-git-style
/// summary line in the session-info dialog.
/// Plan/149 — one slot of a GitHub ref (PR or issue) linked to a session.
class GhRefSlot {
  final int number;
  final String? url;

  /// `OPEN` / `MERGED` / `CLOSED` (PR) or `open` / `closed` (issue);
  /// `null` until gh reports it.
  final String? state;
  const GhRefSlot({required this.number, this.url, this.state});

  factory GhRefSlot.fromJson(Map<String, dynamic> j) => GhRefSlot(
    number: (j['number'] as num?)?.toInt() ?? 0,
    url: j['url'] as String?,
    state: j['state'] as String?,
  );

  Map<String, dynamic> toJson() => {
    'number': number,
    if (url != null) 'url': url,
    if (state != null) 'state': state,
  };

  @override
  bool operator ==(Object other) =>
      other is GhRefSlot &&
      other.number == number &&
      other.url == url &&
      other.state == state;

  @override
  int get hashCode => Object.hash(number, url, state);
}

/// Plan/149 — the GitHub ref linked to a session (`room_meta.gh_ref`).
/// Both slots are kept; the PR wins the display. `source` records how it
/// got here (`manual` / `gh` / `chat`) and drives the PC-side precedence.
class GhRef {
  final GhRefSlot? pr;
  final GhRefSlot? issue;
  final String? source;
  const GhRef({this.pr, this.issue, this.source});

  factory GhRef.fromJson(Map<String, dynamic> j) => GhRef(
    pr: j['pr'] is Map<String, dynamic>
        ? GhRefSlot.fromJson(j['pr'] as Map<String, dynamic>)
        : null,
    issue: j['issue'] is Map<String, dynamic>
        ? GhRefSlot.fromJson(j['issue'] as Map<String, dynamic>)
        : null,
    source: j['source'] as String?,
  );

  Map<String, dynamic> toJson() => {
    if (pr != null) 'pr': pr!.toJson(),
    if (issue != null) 'issue': issue!.toJson(),
    if (source != null) 'source': source,
  };

  /// The slot that wins the display (PR > issue; null when empty).
  GhRefSlot? get display => pr ?? issue;

  /// Human label for the tile / dialogs, e.g. `"PR #70"` / `"#12"`.
  String get label {
    final d = display;
    if (d == null) return '';
    return pr != null ? 'PR #${d.number}' : '#${d.number}';
  }

  @override
  bool operator ==(Object other) =>
      other is GhRef &&
      other.pr == pr &&
      other.issue == issue &&
      other.source == source;

  @override
  int get hashCode => Object.hash(pr, issue, source);
}

/// Plan/149 — session activity counters (`room_meta.stats`). Counted in the
/// extension (turns on agent_end, user_msgs on message_end role=user) and
/// pushed only at turn boundaries. The PC's rooms registry is the durable
/// source; this is the live view.
class SessionStats {
  final int turns;
  final int userMsgs;
  const SessionStats({required this.turns, required this.userMsgs});

  factory SessionStats.fromJson(Map<String, dynamic> j) => SessionStats(
    turns: (j['turns'] as num?)?.toInt() ?? 0,
    userMsgs: (j['user_msgs'] as num?)?.toInt() ?? 0,
  );

  Map<String, dynamic> toJson() => {'turns': turns, 'user_msgs': userMsgs};

  @override
  bool operator ==(Object other) =>
      other is SessionStats &&
      other.turns == turns &&
      other.userMsgs == userMsgs;

  @override
  int get hashCode => Object.hash(turns, userMsgs);
}

class GitStatus {
  final String branch;

  /// Remote owner/repository slug, or the local repository folder name.
  /// Used to group sessions and their worktrees by repository on Home.
  final String? repository;
  final String? upstream;
  final int aheadBy;
  final int behindBy;
  final bool upstreamGone;
  final int indexAdded;
  final int indexModified;
  final int indexDeleted;
  final int indexUnmerged;
  final int workingAdded;
  final int workingModified;
  final int workingDeleted;
  final int workingUnmerged;
  final int stashCount;

  const GitStatus({
    required this.branch,
    this.repository,
    this.upstream,
    this.aheadBy = 0,
    this.behindBy = 0,
    this.upstreamGone = false,
    this.indexAdded = 0,
    this.indexModified = 0,
    this.indexDeleted = 0,
    this.indexUnmerged = 0,
    this.workingAdded = 0,
    this.workingModified = 0,
    this.workingDeleted = 0,
    this.workingUnmerged = 0,
    this.stashCount = 0,
  });

  factory GitStatus.fromJson(Map<String, dynamic> j) {
    int n(Object? v) => v is num ? v.toInt() : 0;
    return GitStatus(
      branch: (j['branch'] as String?) ?? '',
      repository: j['repository'] as String?,
      upstream: j['upstream'] as String?,
      aheadBy: n(j['aheadBy']),
      behindBy: n(j['behindBy']),
      upstreamGone: (j['upstreamGone'] as bool?) ?? false,
      indexAdded: n(j['indexAdded']),
      indexModified: n(j['indexModified']),
      indexDeleted: n(j['indexDeleted']),
      indexUnmerged: n(j['indexUnmerged']),
      workingAdded: n(j['workingAdded']),
      workingModified: n(j['workingModified']),
      workingDeleted: n(j['workingDeleted']),
      workingUnmerged: n(j['workingUnmerged']),
      stashCount: n(j['stashCount']),
    );
  }

  /// Plan/107b — round-trip helper so [RoomInfo] can carry a git snapshot
  /// (mirrors the wire keys `fromJson` reads).
  Map<String, dynamic> toJson() => {
    'branch': branch,
    if (repository != null) 'repository': repository,
    if (upstream != null) 'upstream': upstream,
    'aheadBy': aheadBy,
    'behindBy': behindBy,
    'upstreamGone': upstreamGone,
    'indexAdded': indexAdded,
    'indexModified': indexModified,
    'indexDeleted': indexDeleted,
    'indexUnmerged': indexUnmerged,
    'workingAdded': workingAdded,
    'workingModified': workingModified,
    'workingDeleted': workingDeleted,
    'workingUnmerged': workingUnmerged,
    'stashCount': stashCount,
  };
}

/// Plan/107 — reply to [GitStatusRequest]. `status` is `null` when the cwd
/// isn't a git repo or git is unavailable (app shows "not a git repo").
class GitStatusResult extends ServerMessage {
  final String inReplyTo;
  final GitStatus? status;
  GitStatusResult({required this.inReplyTo, required this.status});

  factory GitStatusResult.fromJson(Map<String, dynamic> j) {
    final s = j['status'];
    return GitStatusResult(
      inReplyTo: j['in_reply_to'] as String,
      status: s is Map<String, dynamic> ? GitStatus.fromJson(s) : null,
    );
  }
}

/// Plan/157 — reply to [PlanResetCard]. [ok] true exactly when the
/// extension's use-POST succeeded; [remaining] = cards of that kind still
/// available after the attempt; [message] carries the provider error text
/// on failure (null on success).
class PlanResetResult extends ServerMessage {
  final String inReplyTo;
  final bool ok;

  /// 'week' | 'five_hour' (echoed request kind).
  final String kind;
  final int remaining;
  final String? message;
  PlanResetResult({
    required this.inReplyTo,
    required this.ok,
    required this.kind,
    required this.remaining,
    this.message,
  });

  factory PlanResetResult.fromJson(Map<String, dynamic> j) => PlanResetResult(
        inReplyTo: j['in_reply_to'] as String,
        ok: j['ok'] as bool? ?? false,
        kind: (j['kind'] as String?) ?? 'week',
        remaining: ((j['remaining'] as num?) ?? 0).toInt(),
        message: j['message'] as String?,
      );
}

/// How the terminal was launched, for diagnostics. `none` when the platform
/// is unsupported, the path was missing, or the launcher failed before spawn.
enum OpenTerminalMethod { wt, window, none }

/// Plan/108 — reply to [OpenTerminalRequest]. `ok` is false when the platform
/// is unsupported, the path is missing, or the launcher failed. [method] is
/// null only for unexpected wire values (a known `none` is still reported).
/// [worktree] (plan 112) is the newly-created worktree entry — present only
/// when a NEW worktree was created (absent on reopen / failure).
class OpenTerminalResult extends ServerMessage {
  final String inReplyTo;
  final bool ok;
  final String message;
  final OpenTerminalMethod? method;
  final WireWorktree? worktree;
  OpenTerminalResult({
    required this.inReplyTo,
    required this.ok,
    required this.message,
    this.method,
    this.worktree,
  });

  factory OpenTerminalResult.fromJson(Map<String, dynamic> j) {
    final m = j['method'] as String?;
    final w = j['worktree'];
    return OpenTerminalResult(
      inReplyTo: j['in_reply_to'] as String,
      ok: j['ok'] as bool? ?? false,
      message: (j['message'] as String?) ?? '',
      method: switch (m) {
        'wt' => OpenTerminalMethod.wt,
        'window' => OpenTerminalMethod.window,
        'none' => OpenTerminalMethod.none,
        _ => null,
      },
      worktree: w is Map<String, dynamic> ? WireWorktree.fromJson(w) : null,
    );
  }
}

/// Plan/112 — one tracked git worktree created by "Open terminal".
/// `id` == the stamp == folder name == `work/<id>` branch suffix.
class WireWorktree {
  final String id;
  final String base;
  final String path;
  final String branch;
  final String createdAt;

  const WireWorktree({
    required this.id,
    required this.base,
    required this.path,
    required this.branch,
    required this.createdAt,
  });

  factory WireWorktree.fromJson(Map<String, dynamic> j) => WireWorktree(
    id: j['id'] as String,
    base: j['base'] as String,
    path: j['path'] as String,
    branch: j['branch'] as String,
    createdAt: (j['created_at'] as String?) ?? '',
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'base': base,
    'path': path,
    'branch': branch,
    'created_at': createdAt,
  };

  @override
  bool operator ==(Object other) =>
      other is WireWorktree && other.id == id && other.path == path;

  @override
  int get hashCode => Object.hash(id, path);
}

/// Plan/112 — reply to [ListWorktreesRequest]. The reconciled, optionally
/// base-filtered list (newest-first). `ok` is always true; an empty list is
/// a valid answer.
class ListWorktreesResult extends ServerMessage {
  final String inReplyTo;
  final bool ok;
  final List<WireWorktree> worktrees;
  ListWorktreesResult({
    required this.inReplyTo,
    required this.ok,
    required this.worktrees,
  });

  factory ListWorktreesResult.fromJson(Map<String, dynamic> j) =>
      ListWorktreesResult(
        inReplyTo: j['in_reply_to'] as String,
        ok: j['ok'] as bool? ?? false,
        worktrees: (j['worktrees'] as List<dynamic>? ?? [])
            .whereType<Map<String, dynamic>>()
            .map(WireWorktree.fromJson)
            .toList(),
      );
}

/// Plan/112 — reply to [RemoveWorktreeRequest]. `ok` is false when the id is
/// unknown or `git worktree remove` failed (dirty tree); the entry is left
/// intact so the user can retry.
class RemoveWorktreeResult extends ServerMessage {
  final String inReplyTo;
  final bool ok;
  final String message;
  RemoveWorktreeResult({
    required this.inReplyTo,
    required this.ok,
    required this.message,
  });

  factory RemoveWorktreeResult.fromJson(Map<String, dynamic> j) =>
      RemoveWorktreeResult(
        inReplyTo: j['in_reply_to'] as String,
        ok: j['ok'] as bool? ?? false,
        message: (j['message'] as String?) ?? '',
      );
}

/// Plan/158 — reply to [ForgetRoomRequest]. `registryRemoved` is false when
/// the room was never registered (idempotent retry — still ok). The history
/// fields are present only when `delete_history` was requested; the note
/// spells out what actually happened so the UI can toast the truth.
class ForgetRoomResult extends ServerMessage {
  final String inReplyTo;
  final bool ok;
  final String message;
  final bool registryRemoved;
  final bool? historyRemoved;
  final String? historyNote;
  ForgetRoomResult({
    required this.inReplyTo,
    required this.ok,
    required this.message,
    required this.registryRemoved,
    this.historyRemoved,
    this.historyNote,
  });

  factory ForgetRoomResult.fromJson(Map<String, dynamic> j) => ForgetRoomResult(
    inReplyTo: j['in_reply_to'] as String,
    ok: j['ok'] as bool? ?? false,
    message: (j['message'] as String?) ?? '',
    registryRemoved: j['registry_removed'] as bool? ?? false,
    historyRemoved: j['history_removed'] as bool?,
    historyNote: j['history_note'] as String?,
  );
}

/// Plan/121 — one discovered git project (main repo) for the Projects list.
/// `path` is the repo root; `name` is its display name (basename of path).
class WireProject {
  final String path;
  final String name;

  const WireProject({required this.path, required this.name});

  factory WireProject.fromJson(Map<String, dynamic> j) => WireProject(
    path: j['path'] as String,
    name: (j['name'] as String?) ?? '',
  );
}

/// Plan/121 — reply to [ListProjectsRequest]. `ok` is false only if discovery
/// itself threw (best-effort; an empty list is a valid, ok:true answer).
class ListProjectsResult extends ServerMessage {
  final String inReplyTo;
  final bool ok;
  final List<WireProject> projects;
  final String message;
  ListProjectsResult({
    required this.inReplyTo,
    required this.ok,
    required this.projects,
    required this.message,
  });

  factory ListProjectsResult.fromJson(Map<String, dynamic> j) =>
      ListProjectsResult(
        inReplyTo: j['in_reply_to'] as String,
        ok: j['ok'] as bool? ?? false,
        projects: (j['projects'] as List<dynamic>? ?? [])
            .whereType<Map<String, dynamic>>()
            .map(WireProject.fromJson)
            .toList(),
        message: (j['message'] as String?) ?? '',
      );
}

/// api.changeLayout — reply to [ChangeLayoutRequest]. [created]/[skipped]
/// mirror the Cockpit orchestrate report: panes created vs. merged away
/// (a tab of the same name already existed — idempotent re-apply).
/// `ok:false` + [message] for an unknown layout name, Cockpit CLI missing,
/// or Cockpit not running. NOTE: like the other action replies it carries NO
/// `id` (correlates via `inReplyTo`) — safe since the replay-dedup fix.
class ChangeLayoutResult extends ServerMessage {
  final String inReplyTo;
  final bool ok;
  final List<String> created;
  final List<String> skipped;
  final String message;
  ChangeLayoutResult({
    required this.inReplyTo,
    required this.ok,
    required this.created,
    required this.skipped,
    required this.message,
  });

  factory ChangeLayoutResult.fromJson(Map<String, dynamic> j) =>
      ChangeLayoutResult(
        inReplyTo: j['in_reply_to'] as String,
        ok: j['ok'] as bool? ?? false,
        created: (j['created'] as List<dynamic>? ?? [])
            .whereType<String>()
            .toList(),
        skipped: (j['skipped'] as List<dynamic>? ?? [])
            .whereType<String>()
            .toList(),
        message: (j['message'] as String?) ?? '',
      );
}

/// Plan/124 — reply to [StartSessionRequest]. `roomId` is the room the
/// spawned pi will (re)announce = roomIdFor(cwd, name); the app can sanity-
/// check it against the tapped tile's room. `ok:false` (with [message]) when
/// the supervisor is offline or the cwd is invalid.
class StartSessionResult extends ServerMessage {
  final String inReplyTo;
  final bool ok;
  final String? roomId;
  final String message;
  StartSessionResult({
    required this.inReplyTo,
    required this.ok,
    this.roomId,
    required this.message,
  });

  factory StartSessionResult.fromJson(Map<String, dynamic> j) =>
      StartSessionResult(
        inReplyTo: j['in_reply_to'] as String,
        ok: j['ok'] as bool? ?? false,
        roomId: j['room_id'] as String?,
        message: (j['message'] as String?) ?? '',
      );
}

/// Plan/173 — coarse host class of a paired device. Mirrors `DevicePlatform`
/// in `pi-extension/src/protocol/types.ts`. The "Open in Termux" action is
/// offered for [android] only, for one.
enum DevicePlatform {
  windows('windows'),
  android('android'),
  macos('macos'),
  linux('linux'),
  other('other');

  final String wire;
  const DevicePlatform(this.wire);

  /// Unknown wire values read as [other]: a newer extension's platform must
  /// not crash an older app, and "nothing special" is the safe reading.
  static DevicePlatform fromWire(String? raw) {
    for (final p in values) {
      if (p.wire == raw) return p;
    }
    return DevicePlatform.other;
  }
}

/// Plan/173 — how a started terminal appears on the device. Mirrors the
/// `terminal` field of `WireDeviceHost`: `wt` (Windows Terminal tab),
/// `window` (console-window fallback), `tmux` (detached tmux session on a
/// Termux host), `none` (no launcher there).
enum DeviceTerminal {
  wt('wt'),
  window('window'),
  tmux('tmux'),
  none('none');

  final String wire;
  const DeviceTerminal(this.wire);

  static DeviceTerminal fromWire(String? raw) {
    for (final t in values) {
      if (t.wire == raw) return t;
    }
    return DeviceTerminal.none;
  }
}

/// Plan/173 — the device half of [DeviceInfoResult]: machine name, host
/// class and terminal kind.
class WireDeviceHost {
  final DevicePlatform platform;

  /// Machine name (OS hostname).
  final String label;

  /// How a started terminal appears on this device.
  final DeviceTerminal terminal;
  const WireDeviceHost({
    required this.platform,
    required this.label,
    required this.terminal,
  });

  factory WireDeviceHost.fromJson(Map<String, dynamic> j) => WireDeviceHost(
    platform: DevicePlatform.fromWire(j['platform'] as String?),
    label: (j['label'] as String?) ?? '',
    terminal: DeviceTerminal.fromWire(j['terminal'] as String?),
  );

  @override
  bool operator ==(Object other) =>
      other is WireDeviceHost &&
      other.platform == platform &&
      other.label == label &&
      other.terminal == terminal;

  @override
  int get hashCode => Object.hash(platform, label, terminal);
}

/// Plan/173 — reply to [DeviceInfoRequest]. [ok] is false only when the
/// device could not describe itself; then [agents] is empty, [host] is null
/// and [message] says why.
class DeviceInfoResult extends ServerMessage {
  final String inReplyTo;
  final bool ok;
  final WireDeviceHost? host;

  /// Agents this device can start. Always contains `pi` when [ok] is true.
  final List<AgentKind> agents;

  /// The pi-extension version running on the device.
  final String version;
  final String? message;
  DeviceInfoResult({
    required this.inReplyTo,
    required this.ok,
    this.host,
    required this.agents,
    required this.version,
    this.message,
  });

  factory DeviceInfoResult.fromJson(Map<String, dynamic> j) {
    final host = j['host'];
    return DeviceInfoResult(
      inReplyTo: j['in_reply_to'] as String,
      ok: j['ok'] as bool? ?? false,
      host: host is Map<String, dynamic> ? WireDeviceHost.fromJson(host) : null,
      agents: (j['agents'] as List<dynamic>? ?? const <dynamic>[])
          .map((e) => AgentKind.fromWire(e as String?))
          .whereType<AgentKind>()
          .toList(),
      version: (j['version'] as String?) ?? '',
      message: j['message'] as String?,
    );
  }
}

/// Plan/149 — reply to [SetSessionRefRequest]. `ok:false` carries a
/// user-presentable reason (e.g. "unknown room (never registered on this
/// PC)").
class SetSessionRefResult extends ServerMessage {
  final String inReplyTo;
  final bool ok;
  final String message;
  SetSessionRefResult({
    required this.inReplyTo,
    required this.ok,
    required this.message,
  });

  factory SetSessionRefResult.fromJson(Map<String, dynamic> j) =>
      SetSessionRefResult(
        inReplyTo: j['in_reply_to'] as String,
        ok: j['ok'] as bool? ?? false,
        message: (j['message'] as String?) ?? '',
      );
}

class Bye extends ServerMessage {
  final ByeReason reason;

  /// Raw wire value (kept for logging/debugging if the enum mapping turns
  /// it into [ByeReason.unknown]).
  final String rawReason;
  Bye({required this.reason, required this.rawReason});

  factory Bye.fromJson(Map<String, dynamic> j) {
    final raw = (j['reason'] as String?) ?? '';
    return Bye(reason: _parseReason(raw), rawReason: raw);
  }

  static ByeReason _parseReason(String s) => switch (s) {
    'peer_stop' => ByeReason.peerStop,
    'session_replaced' => ByeReason.sessionReplaced,
    'shutdown' => ByeReason.shutdown,
    _ => ByeReason.unknown,
  };
}

// ---------------------------------------------------------------------------
// Plan/100 — extension_ui_request bridge (mirror SDK RPC contract)
//
// Interactive extension prompts (ask_user today, via @eko24ive/pi-ask) are
// rendered natively instead of stranding the mobile user. The wire mirrors the
// SDK's `pi --mode rpc` extension_ui_request / extension_ui_response contract
// (RpcExtensionUIRequest/Response), so the app and the Cockpit share one
// interactive-UI vocabulary. pi-ask's richer schema (multi/preview/notes) rides
// in an optional `ask` envelope; strict handling ignores it. Inert when pi-ask
// is absent (the tool doesn't exist → no frames ever arrive).
// ---------------------------------------------------------------------------

/// `select` | `confirm` | `input` | `editor` | `notify` (SDK methods). `notify`
/// is fire-and-forget; the rest expect an `extension_ui_response`.
enum ExtensionUiMethod {
  select('select'),
  confirm('confirm'),
  input('input'),
  editor('editor'),
  notify('notify');

  final String wire;
  const ExtensionUiMethod(this.wire);

  static ExtensionUiMethod? fromWire(String? s) {
    for (final m in values) {
      if (m.wire == s) return m;
    }
    return null;
  }
}

/// pi-ask AskQuestionType — `single` (one answer) | `multi` (several) |
/// `preview` (options carry a preview pane).
enum AskQuestionWireType {
  single('single'),
  multi('multi'),
  preview('preview');

  final String wire;
  const AskQuestionWireType(this.wire);

  static AskQuestionWireType? fromWire(String? s) {
    for (final t in values) {
      if (t.wire == s) return t;
    }
    return null;
  }
}

class AskOptionWire {
  final String value;
  final String label;
  final String? description;
  final String? preview;
  final bool freeform;

  /// pi-ask 1.2.0 addition: presentation-only marker — never sent back on
  /// submit. Drives the accent tint in the option list.
  final bool recommended;

  const AskOptionWire({
    required this.value,
    required this.label,
    this.description,
    this.preview,
    this.freeform = false,
    this.recommended = false,
  });

  factory AskOptionWire.fromJson(Map<String, dynamic> j) {
    final value = (j['value'] as String?) ?? (j['label'] as String?) ?? '';
    final label = (j['label'] as String?) ?? value;
    return AskOptionWire(
      value: value,
      label: label,
      description: j['description'] as String?,
      preview: j['preview'] as String?,
      freeform: (j['freeform'] as bool?) ?? false,
      recommended: (j['recommended'] as bool?) ?? false,
    );
  }
}

class AskQuestionWire {
  final String id;
  final String label;
  final String prompt;
  final AskQuestionWireType type;
  final bool required;
  final AskQuestionWireType? presentedType;
  final AskQuestionWireType? requestedType;
  final List<AskOptionWire> options;

  const AskQuestionWire({
    required this.id,
    required this.label,
    required this.prompt,
    required this.type,
    required this.required,
    this.presentedType,
    this.requestedType,
    this.options = const <AskOptionWire>[],
  });

  factory AskQuestionWire.fromJson(Map<String, dynamic> j) => AskQuestionWire(
    id: j['id'] as String? ?? '',
    label: (j['label'] as String?) ?? (j['prompt'] as String?) ?? '',
    prompt: j['prompt'] as String? ?? '',
    type:
        AskQuestionWireType.fromWire(j['type'] as String?) ??
        AskQuestionWireType.single,
    required: (j['required'] as bool?) ?? false,
    presentedType: AskQuestionWireType.fromWire(j['presentedType'] as String?),
    requestedType: AskQuestionWireType.fromWire(j['requestedType'] as String?),
    options: (j['options'] as List<dynamic>? ?? const <dynamic>[])
        .whereType<Map>()
        .map((m) => AskOptionWire.fromJson(m.cast<String, dynamic>()))
        .toList(growable: false),
  );
}

/// Optional pi-ask enrichment on an `extension_ui_request`. When present, the
/// app renders the full flow (multi/preview/notes) from [questions] instead of
/// the degraded SDK method. One request carries the whole flow.
class AskEnrichmentWire {
  final String flowId;
  final String? toolCallId;
  final String source;
  final String? title;
  final List<AskQuestionWire> questions;

  const AskEnrichmentWire({
    required this.flowId,
    this.toolCallId,
    required this.source,
    this.title,
    this.questions = const <AskQuestionWire>[],
  });

  factory AskEnrichmentWire.fromJson(Map<String, dynamic> j) =>
      AskEnrichmentWire(
        flowId: j['flow_id'] as String? ?? '',
        toolCallId: j['tool_call_id'] as String?,
        source: (j['source'] as String?) ?? 'tool',
        title: j['title'] as String?,
        questions: (j['questions'] as List<dynamic>? ?? const <dynamic>[])
            .whereType<Map>()
            .map((m) => AskQuestionWire.fromJson(m.cast<String, dynamic>()))
            .toList(growable: false),
      );
}

/// ServerMessage: interactive extension prompt. Mirrors RpcExtensionUIRequest.
/// `notifyType` is kept raw (info/warning/error) for forward-compat.
class ExtensionUiRequest extends ServerMessage {
  final String id;
  final ExtensionUiMethod method;
  final String? title;
  final String? message; // confirm
  final String? placeholder; // input
  final String? prefill; // editor
  final List<String> options; // select
  final String? notifyType; // notify
  final AskEnrichmentWire? ask;

  // Non-const: ServerMessage carries the mutable plan/145 ledger stamp.
  // No call site ever constructed this const.
  ExtensionUiRequest({
    required this.id,
    required this.method,
    this.title,
    this.message,
    this.placeholder,
    this.prefill,
    this.options = const <String>[],
    this.notifyType,
    this.ask,
  });

  factory ExtensionUiRequest.fromJson(Map<String, dynamic> j) =>
      ExtensionUiRequest(
        id: j['id'] as String? ?? '',
        method:
            ExtensionUiMethod.fromWire(j['method'] as String?) ??
            ExtensionUiMethod.select,
        title: j['title'] as String?,
        message: j['message'] as String?,
        placeholder: j['placeholder'] as String?,
        prefill: j['prefill'] as String?,
        options: (j['options'] as List<dynamic>? ?? const <dynamic>[])
            .map((e) => e.toString())
            .toList(growable: false),
        notifyType: j['notify_type'] as String?,
        ask: j['ask'] is Map<String, dynamic>
            ? AskEnrichmentWire.fromJson(j['ask'] as Map<String, dynamic>)
            : null,
      );
}

/// pi-ask RemoteAskAnswer — one question's answered parts (outbound).
class AskAnswerWire {
  final List<String> values;
  final String? customText;
  final String? note;
  final Map<String, String> optionNotes;

  const AskAnswerWire({
    this.values = const <String>[],
    this.customText,
    this.note,
    this.optionNotes = const <String, String>{},
  });

  Map<String, dynamic> toJson() {
    final m = <String, dynamic>{};
    if (values.isNotEmpty) m['values'] = values;
    if (customText != null && customText!.isNotEmpty)
      m['customText'] = customText;
    if (note != null && note!.isNotEmpty) m['note'] = note;
    if (optionNotes.isNotEmpty) m['optionNotes'] = optionNotes;
    return m;
  }
}

/// Optional pi-ask enrichment on an `extension_ui_response` (outbound). Carries
/// the structured answer so multi/preview/notes survive the round-trip.
class AskResponseEnrichmentWire {
  final String flowId;
  final bool isCancel;

  /// 'submit' | 'elaborate' (null when cancel). Raw string for forward-compat.
  final String? mode;
  final Map<String, AskAnswerWire> answers;

  const AskResponseEnrichmentWire({
    required this.flowId,
    this.isCancel = false,
    this.mode,
    this.answers = const <String, AskAnswerWire>{},
  });

  Map<String, dynamic> toJson() {
    if (isCancel) return {'flow_id': flowId, 'kind': 'cancel'};
    return <String, dynamic>{
      'flow_id': flowId,
      'kind': 'answer',
      if (mode != null) 'mode': mode,
      'answers': answers.map((k, v) => MapEntry(k, v.toJson())),
    };
  }
}

/// ClientMessage: response to an `extension_ui_request`. Mirrors
/// RpcExtensionUIResponse (value / confirmed / cancelled) + optional `ask`
/// envelope carrying pi-ask's structured answer.
class ExtensionUiResponse extends ClientMessage {
  final String id;
  final String? value;
  final bool? confirmed;
  final bool cancelled;
  final AskResponseEnrichmentWire? ask;

  ExtensionUiResponse({
    required this.id,
    this.value,
    this.confirmed,
    this.cancelled = false,
    this.ask,
  });

  @override
  Map<String, dynamic> toJson() {
    final m = <String, dynamic>{'type': 'extension_ui_response', 'id': id};
    if (cancelled) m['cancelled'] = true;
    if (value != null) m['value'] = value;
    if (confirmed != null) m['confirmed'] = confirmed;
    if (ask != null) m['ask'] = ask!.toJson();
    return m;
  }
}
