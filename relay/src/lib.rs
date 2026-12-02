pub mod auth;
pub mod handlers;
mod identity;
pub mod lan;
pub mod mesh;
pub mod metrics;
pub mod peers;
pub mod presence;
pub mod protocol;
pub mod push;
pub mod rooms;

use std::sync::Arc;
use std::time::Duration;

use axum::{
    Router,
    extract::{DefaultBodyLimit, FromRef},
    routing::get,
};

pub use handlers::pi_forward::MeshAuthCache;
pub use mesh::MeshStore;
pub use metrics::FirehoseMetrics;
pub use peers::registry::PeerRegistry;
pub use presence::PresenceManager;
pub use push::PushService;
pub use rooms::{RoomManager, RoomMeta, RoomMetaPatch};

/// Shared state injected into every axum handler.
///
/// The relay serves WebSocket upgrades (`GET /`), health checks (`GET /health`),
/// and mesh membership endpoints (`GET/POST /mesh/:hash`) on a single port —
/// they all read from this struct.
#[derive(Clone)]
pub struct AppState {
    pub registry: Arc<PeerRegistry>,
    pub presence: Arc<PresenceManager>,
    pub rooms: Arc<RoomManager>,
    pub mesh: Arc<MeshStore>,
    /// Plan 25 — caches `Pi-pubkey → mesh siblings` to avoid hitting SQLite
    /// for every `pi_envelope` forward (60 s TTL).
    pub mesh_auth: Arc<MeshAuthCache>,
    /// In-process counters for emit/suppress accounting (firehose dedup).
    /// A background task drains and logs them every 10 s.
    pub metrics: Arc<FirehoseMetrics>,
    /// Plan 153 — optional UnifiedPush application-server integration. Older
    /// clients never reference it; tests and minimal embedders may disable it.
    pub push: Option<Arc<PushService>>,
    /// Plan 115 — the TCP port the relay is bound to, used to build the
    /// `http://ip:port` LAN candidates advertised in the `challenge` frame.
    /// (The bind address itself is `0.0.0.0`; the port is what the phone
    /// needs to dial.)
    pub port: u16,
    /// Plan 125 — interval between WS keepalive Pings sent to each peer
    /// (default 60 s, configurable at startup via `REMOTEPI_HEARTBEAT_SECS`,
    /// min 30). The relay is the heartbeat authority: this inbound cadence is
    /// what keeps NAT mappings alive on mobile clients, so it is the floor on
    /// how often a phone's radio must wake. 60 s beats every common NAT idle
    /// timeout with margin and halves inbound wakeups vs. the old 25 s.
    pub heartbeat_interval: Duration,
    /// Plan/140 D — a connection with NO inbound frame (message/ping/pong)
    /// for this long is reaped: the socket is half-open (NAT drop, sleep,
    /// crash without FIN) and lingers until TCP teardown — meanwhile its
    /// room/presence stays misleadingly "online" with a dead receiver, and
    /// the ghost keeps a broadcast slot forever. (On single-occupancy relays
    /// a ghost also blocks the owner's reconnect — the 2026-09-05
    /// "16-minute dark room" class.) Default 150 s (≥2 missed 60 s
    /// heartbeats, mirroring the client-side watchdog), configurable via
    /// `REMOTEPI_REAP_SILENCE_SECS` (min 10).
    pub reap_silence: Duration,
    /// PR #48 review #1 — TTL for identical-reply suppression on
    /// `presence_check` / `rooms_check`. See [DEFAULT_DEDUP_TTL_SECS].
    pub control_reply_dedup_ttl: Duration,
}

/// Plan 125 — default WS keepalive cadence (seconds). The relay pings each
/// peer at this interval; it is the floor on how often a mobile client's radio
/// must wake, so it directly drives phone battery. 60 s beats every common NAT
/// idle timeout (consumer routers ≥ 60 s, Cloudflare WSS ~100 s, corporate LBs
/// 2–5 min) with margin and halves inbound wakeups vs. the old 25 s.
pub const DEFAULT_HEARTBEAT_SECS: u64 = 60;

/// TTL for the identical-reply suppression on `presence_check` /
/// `rooms_check` (PR #48 review #1). Suppression exists to dam the
/// reconnect firehose (dozens of identical replies in tight bursts when
/// devices re-authenticate); it must NOT starve a client's PERIODIC
/// recheck — the app re-asks every 60 s to self-heal a false-offline
/// mark, and a purely-local mark never changes relay state, so the reply
/// would stay byte-identical forever. Bounding suppression to this TTL
/// (default 30 s < 60 s poll) guarantees every poll gets its reply while
/// still collapsing sub-second bursts.
pub const DEFAULT_DEDUP_TTL_SECS: u64 = 30;

/// Floor for the dedup TTL — 0 would disable the firehose dam entirely.
pub const MIN_DEDUP_TTL_SECS: u64 = 1;

/// Resolve the dedup TTL from an optional env-string value
/// (`REMOTEPI_DEDUP_TTL_SECS`). `None`/unparseable →
/// [DEFAULT_DEDUP_TTL_SECS]; values below [MIN_DEDUP_TTL_SECS] are clamped
/// up with a `warn` log. Pure so the clamp contract is pinned by a unit
/// test (mirrors [resolve_heartbeat_secs]).
pub fn resolve_dedup_ttl_secs(raw: Option<&str>) -> u64 {
    match raw.and_then(|s| s.trim().parse::<u64>().ok()) {
        Some(v) if v < MIN_DEDUP_TTL_SECS => {
            tracing::warn!(
                requested = v,
                min = MIN_DEDUP_TTL_SECS,
                "REMOTEPI_DEDUP_TTL_SECS below floor; clamping"
            );
            MIN_DEDUP_TTL_SECS
        }
        Some(v) => v,
        None => DEFAULT_DEDUP_TTL_SECS,
    }
}

/// Plan 125 — NAT-safe floor for the heartbeat. Anything tighter forfeits the
/// battery win and risks NAT drops on aggressive networks.
pub const MIN_HEARTBEAT_SECS: u64 = 30;

/// Plan 125 — resolve the heartbeat interval from an optional env-string value
/// (`REMOTEPI_HEARTBEAT_SECS`). `None`/unparseable → [DEFAULT_HEARTBEAT_SECS];
/// values below [MIN_HEARTBEAT_SECS] are clamped up with a `warn` log. Pure so
/// the clamp contract is pinned by a unit test (no flaky long-running WS test).
pub fn resolve_heartbeat_secs(raw: Option<&str>) -> u64 {
    match raw.and_then(|s| s.trim().parse::<u64>().ok()) {
        Some(v) if v < MIN_HEARTBEAT_SECS => {
            tracing::warn!(
                requested = v,
                min = MIN_HEARTBEAT_SECS,
                "REMOTEPI_HEARTBEAT_SECS below NAT-safe floor; clamping"
            );
            MIN_HEARTBEAT_SECS
        }
        Some(v) => v,
        None => DEFAULT_HEARTBEAT_SECS,
    }
}

/// Plan/140 D — default silence window before a connection is reaped
/// (seconds). ≥2 missed 60 s heartbeats: one lost ping (plus scheduling
/// drift) is never enough, two certainly are.
pub const DEFAULT_REAP_SILENCE_SECS: u64 = 150;

/// Plan/140 D — floor for the reap window. Below this a slow-but-healthy
/// client risks a false reap during a busy GC pause or a burst of large
/// frames.
pub const MIN_REAP_SILENCE_SECS: u64 = 10;

/// Plan/140 D — resolve the reap window from an optional env-string value
/// (`REMOTEPI_REAP_SILENCE_SECS`). Same contract as
/// [resolve_heartbeat_secs]: `None`/unparseable → default, below-floor
/// clamps up with a `warn`.
pub fn resolve_reap_silence_secs(raw: Option<&str>) -> u64 {
    match raw.and_then(|s| s.trim().parse::<u64>().ok()) {
        Some(v) if v < MIN_REAP_SILENCE_SECS => {
            tracing::warn!(
                requested = v,
                min = MIN_REAP_SILENCE_SECS,
                "REMOTEPI_REAP_SILENCE_SECS below floor; clamping"
            );
            MIN_REAP_SILENCE_SECS
        }
        Some(v) => v,
        None => DEFAULT_REAP_SILENCE_SECS,
    }
}

/// Plan/141 — default mailbox TTL (seconds). 72 h: the mailbox is RAM, but
/// bounded per room by the frame cap anyway (~50 KB/room), and the owner's
/// preferred offline window spans a whole weekend. Durable long-term
/// history remains the transcript's job (session_sync); the TTL only
/// decides how long the relay bridges frames for rooms with no live
/// session and no keeper.
pub const DEFAULT_MAILBOX_TTL_SECS: u64 = 259_200;

/// Plan/141 — default per-room mailbox frame cap.
pub const DEFAULT_MAILBOX_MAX_FRAMES: usize = 100;

/// Plan/141 — resolve the mailbox TTL from `REMOTEPI_MAILBOX_TTL_SECS`.
/// Same contract as [resolve_reap_silence_secs]: `None`/unparseable →
/// default. (No floor — even 0 is a legitimate "disable the mailbox"
/// setting for constrained hosts.)
pub fn resolve_mailbox_ttl_secs(raw: Option<&str>) -> u64 {
    raw.and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(DEFAULT_MAILBOX_TTL_SECS)
}

/// Plan/141 — resolve the per-room frame cap from
/// `REMOTEPI_MAILBOX_MAX_FRAMES`.
pub fn resolve_mailbox_max_frames(raw: Option<&str>) -> usize {
    raw.and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(DEFAULT_MAILBOX_MAX_FRAMES)
}

/// Issue #144 — resolve the forward trace switch from
/// `REMOTEPI_TRACE_FORWARD`. Only `1` / `true` (any case) turn it on: the
/// line is written for EVERY forwarded frame, so a typo must fail closed.
pub fn resolve_trace_forward(raw: Option<&str>) -> bool {
    raw.is_some_and(|s| {
        let v = s.trim();
        v == "1" || v.eq_ignore_ascii_case("true")
    })
}

// Allows mesh handlers to keep using `State<Arc<MeshStore>>` instead of
// reaching into the full `AppState`.
impl FromRef<AppState> for Arc<MeshStore> {
    fn from_ref(state: &AppState) -> Self {
        state.mesh.clone()
    }
}

/// PR #24 follow-up (#6) — re-validates every presence/rooms subscription
/// against current mesh membership and prunes the unauthorized ones.
///
/// Subscriptions are authorized once, at `subscribe_*` time — but mesh
/// membership can be revoked later, and unlike `pi_envelope` forwarding
/// (whose `MeshAuthCache` entries expire after 60 s), a stored subscription
/// would keep receiving target metadata indefinitely. This sweep closes that
/// gap; run it on a cadence ≤ the cache TTL. Worst-case revocation latency =
/// sweep interval + positive-cache TTL. A peer watching itself is always
/// allowed (mirrors the subscribe-time rule).
pub async fn prune_unauthorized_subscriptions(state: &AppState) -> usize {
    async fn collect_unauthorized(
        pairs: Vec<(String, String)>,
        state: &AppState,
    ) -> std::collections::HashMap<String, Vec<String>> {
        let mut out: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        for (target, subscriber) in pairs {
            if target == subscriber {
                continue; // self-watch is always allowed
            }
            let still_member = state
                .mesh_auth
                .is_authorized(&subscriber, &target, state.mesh.clone())
                .await;
            if !still_member {
                out.entry(subscriber).or_default().push(target);
            }
        }
        out
    }

    let mut pruned = 0usize;

    let presence_pruned =
        collect_unauthorized(state.presence.subscription_pairs().await, state).await;
    for (subscriber, targets) in presence_pruned {
        pruned += targets.len();
        tracing::info!(
            subscriber = %subscriber,
            count = targets.len(),
            "mesh membership revoked — pruning presence subscriptions"
        );
        state.presence.unsubscribe(&subscriber, targets).await;
    }

    let rooms_pruned = collect_unauthorized(state.rooms.subscription_pairs().await, state).await;
    for (subscriber, targets) in rooms_pruned {
        pruned += targets.len();
        tracing::info!(
            subscriber = %subscriber,
            count = targets.len(),
            "mesh membership revoked — pruning rooms subscriptions"
        );
        state.rooms.unsubscribe(&subscriber, targets).await;
    }

    pruned
}

/// Builds the unified axum router: WebSocket upgrade + HTTP API.
///
/// Mount it with `axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())`
/// — the WS handler extracts `ConnectInfo<SocketAddr>` for log spans.
pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/", get(handlers::peer::ws_handler))
        .route("/health", get(|| async { "OK" }))
        .route(
            "/mesh/:owner_pk_hash",
            get(mesh::handler::get_mesh).post(mesh::handler::post_mesh),
        )
        .layer(DefaultBodyLimit::max(mesh::handler::MAX_BODY_BYTES))
        .with_state(state)
}

#[cfg(test)]
mod heartbeat_tests {
    use super::*;

    #[test]
    fn unset_uses_default() {
        assert_eq!(resolve_heartbeat_secs(None), DEFAULT_HEARTBEAT_SECS);
    }

    #[test]
    fn unparseable_uses_default() {
        assert_eq!(resolve_heartbeat_secs(Some("nope")), DEFAULT_HEARTBEAT_SECS);
        assert_eq!(resolve_heartbeat_secs(Some("")), DEFAULT_HEARTBEAT_SECS);
        assert_eq!(resolve_heartbeat_secs(Some("   ")), DEFAULT_HEARTBEAT_SECS);
        assert_eq!(resolve_heartbeat_secs(Some("-5")), DEFAULT_HEARTBEAT_SECS);
    }

    #[test]
    fn explicit_value_passes_through() {
        assert_eq!(resolve_heartbeat_secs(Some("90")), 90);
        assert_eq!(resolve_heartbeat_secs(Some("  45 ")), 45);
        assert_eq!(resolve_heartbeat_secs(Some("120")), 120);
    }

    #[test]
    fn below_floor_is_clamped() {
        assert_eq!(resolve_heartbeat_secs(Some("1")), MIN_HEARTBEAT_SECS);
        assert_eq!(resolve_heartbeat_secs(Some("29")), MIN_HEARTBEAT_SECS);
    }

    #[test]
    fn at_floor_is_allowed() {
        assert_eq!(resolve_heartbeat_secs(Some("30")), MIN_HEARTBEAT_SECS);
    }
}

#[cfg(test)]
mod dedup_ttl_tests {
    use super::*;

    #[test]
    fn none_uses_default() {
        assert_eq!(resolve_dedup_ttl_secs(None), DEFAULT_DEDUP_TTL_SECS);
    }

    #[test]
    fn unparseable_uses_default() {
        assert_eq!(resolve_dedup_ttl_secs(Some("nope")), DEFAULT_DEDUP_TTL_SECS);
        assert_eq!(resolve_dedup_ttl_secs(Some("")), DEFAULT_DEDUP_TTL_SECS);
        assert_eq!(resolve_dedup_ttl_secs(Some("-5")), DEFAULT_DEDUP_TTL_SECS);
    }

    #[test]
    fn explicit_value_passes_through() {
        assert_eq!(resolve_dedup_ttl_secs(Some("45")), 45);
        assert_eq!(resolve_dedup_ttl_secs(Some(" 10 ")), 10);
    }

    #[test]
    fn below_floor_is_clamped() {
        assert_eq!(resolve_dedup_ttl_secs(Some("0")), MIN_DEDUP_TTL_SECS);
    }
}

#[cfg(test)]
mod trace_forward_tests {
    use super::*;

    #[test]
    fn off_unless_asked_for() {
        assert!(!resolve_trace_forward(None));
        assert!(!resolve_trace_forward(Some("")));
        assert!(!resolve_trace_forward(Some("0")));
        assert!(!resolve_trace_forward(Some("false")));
        assert!(!resolve_trace_forward(Some("yes")));
        assert!(!resolve_trace_forward(Some("2")));
    }

    #[test]
    fn on_for_one_or_true_in_any_case() {
        assert!(resolve_trace_forward(Some("1")));
        assert!(resolve_trace_forward(Some(" 1 ")));
        assert!(resolve_trace_forward(Some("true")));
        assert!(resolve_trace_forward(Some("TRUE")));
        assert!(resolve_trace_forward(Some("True ")));
    }
}
