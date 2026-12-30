/**
 * CLI ↔ supervisor IPC contract for `~/.pi/piper/supervisor.sock`.
 *
 * Framing: one JSON object per line, newline-terminated. The CLI sends a
 * single `ControlRequest`, the supervisor sends a single `ControlReply`,
 * both close the connection. No multiplexing, no streaming — each command
 * is a short round-trip.
 *
 * Plan/26 W2. The Pi RPC protocol (`pi --mode rpc`) used by the daemon
 * children themselves is a separate contract — see
 * `node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-types.d.ts`.
 * This file is strictly the supervisor's own control plane.
 */

import type { CronJob } from "./cron_registry.js";
import type { CronLogEntry } from "./cron_log.js";

/** Per-daemon runtime state observable through the supervisor. */
export type DaemonState = "running" | "stopped" | "starting" | "crashed";

export interface DaemonInfo {
  id: string;            // sha256(cwd)[0..8] — see daemon/id.ts
  cwd: string;           // absolute realpath
  name: string;          // from <cwd>/.pi/remote-pi/config.json agent_name
  state: DaemonState;
  pid?: number;          // current process pid, when running
  uptime_s?: number;     // since last successful spawn, when running
  restart_count?: number;
  /** Plan/159 — ISO timestamp of the crash-loop marker (`<id>.dead`) when
   *  this daemon exhausted the restart backoff and is retrying at the max
   *  cadence. Absent = healthy / not in a crash loop. */
  dead_since?: string;
  /** Plan/159 — true for transient (phone-requested, non-registry) spawns.
   *  Distinct from the display name `"transient"`: consumers like doctor
   *  filter on this flag so a registry daemon merely NAMED "transient"
   *  cannot false-positive (review f9, PR #103). */
  transient?: boolean;
  /** Plan/180 — passive busy flag from the child's RPC stream / get_state
   *  when `state === "running"` (observability only). */
  busy?: boolean;
  /** Plan/180 — actual agent name for transient slots (whose `name` field
   *  remains `"transient"` for backward compatibility). */
  agent_name?: string;
  /** Plan/180 — explicit `--model` (`provider/id`) passed at spawn, if any. */
  model?: string;
  /** Explicit `--thinking <level>` passed at spawn, if any. */
  thinking?: string;
}

/** Requests sent CLI → supervisor. */
export type ControlRequest =
  | { op: "list" }
  | { op: "status" }
  | { op: "start_all" }
  | { op: "start"; id: string }
  | { op: "stop_all" }
  | { op: "stop"; id: string }
  | { op: "restart_all" }
  | { op: "restart"; id: string }
  | { op: "send"; id: string; text: string }
  | { op: "register"; cwd: string }
  | { op: "unregister"; id: string }
  // ── Plan/124 — bring an offline session to life (transient spawn) ──
  // Like `register` but does NOT persist to daemons.json: the child runs
  // until it crashes (auto-restarted w/ backoff) or the supervisor stops,
  // and is NOT resurrected at boot. `name` scopes the room for custom-
  // named sessions (omitted/default → legacy cwd-only room).
  // Plan/167 — `model` (pre-joined `provider/id`) appends `--model` to the
  // child's args. Validated by the CALLER (SAFE_MODEL_TOKEN at the tool /
  // envelope surface); the pipe is user-local, so the supervisor trusts it.
  // `thinking` rides along as `--thinking <level>`. Its set is closed, so the
  // supervisor checks that one itself and refuses the op on an unknown level.
  | { op: "start_transient"; cwd: string; name?: string; model?: string; thinking?: string }
  // ── Plan/140 — a real session claims its room from the keeper ──
  // Called by ANY extension instance (interactive or daemon) whose relay
  // connect failed with RoomAlreadyOpenError: the supervisor asks the
  // in-process room-keeper to drop its connection for that room so the
  // real session can take it. Reply says whether a keeper held it.
  | { op: "claim_room"; room_id: string }
  // ── cron (plan/39) ──
  | { op: "cron_add"; daemon_id: string; schedule: string; prompt: string; tz?: string; skip_if_busy?: boolean; wake?: boolean; catchup?: boolean }
  | { op: "cron_list" }
  | { op: "cron_remove"; job_id: string }
  | { op: "cron_enable"; job_id: string; enabled: boolean }
  | { op: "cron_run"; job_id: string }
  | { op: "cron_log"; job_id?: string; tail?: number }
  // ── Plan/173 — mint a pairing link through a RUNNING daemon. The pairing
  // token lives in the process that will consume the app's `pair_request`, so
  // the daemon itself runs `/remote-pi pair` and this op forwards the URI
  // its extension prints. `id` defaults to the always-on device daemon (the
  // one session that exists on a fresh phone); `ttl_ms` is clamped to the
  // pairing window (10 s … 10 min, default 60 s). Local UDS only: the same
  // trust as `start_transient` (an owner-only socket), no kill-switch.
  | { op: "pair"; id?: string; ttl_ms?: number };

/** Replies sent supervisor → CLI. Tagged by `ok` boolean. */
export type ControlReply<T = unknown> =
  | { ok: true; data?: T }
  | { ok: false; error: string };

/**
 * Response shapes per op. Keep in sync with the supervisor handlers in
 * `daemon/supervisor.ts`. Used for typed client calls.
 */
export interface ControlReplyShapes {
  list: { daemons: DaemonInfo[] };
  status: { daemons: DaemonInfo[] };
  start_all: { started: string[]; already_running: string[] };
  start: { id: string; state: DaemonState; started: boolean };
  stop_all: { stopped: string[]; already_stopped: string[] };
  stop: { id: string; state: DaemonState; stopped: boolean };
  restart_all: { restarted: string[] };
  restart: { id: string; state: DaemonState; restarted: boolean };
  send: { id: string; delivered: boolean };
  register: { id: string; cwd: string };
  unregister: { removed: boolean; cwd?: string };
  // ── Plan/124 — transient spawn reply. `room_id` = roomIdFor(cwd, name)
  // so the caller knows which room will (re)announce. `started` is false
  // when a child for that cwd was already running/starting (idempotent).
  start_transient: { id: string; cwd: string; room_id: string; started: boolean };
  // ── Plan/140 — claim_room reply. `dropped` is true when a keeper
  // connection held the room and was released for the claimer.
  claim_room: { room_id: string; dropped: boolean };
  // ── cron (plan/39) ──
  cron_add: { job: CronJobView };
  cron_list: { jobs: CronJobView[] };
  cron_remove: { removed: boolean };
  cron_enable: { job_id: string; enabled: boolean; updated: boolean };
  cron_run: { job_id: string; result: string };
  cron_log: { entries: CronLogEntry[] };
  // ── Plan/173 — pairing link minted by the daemon in `id`.
  pair: { id: string; uri: string; expiresAt: number; roomId: string; name: string };
}

/** A cron job plus its computed `next_run` (ISO), for `cron list`. */
export type CronJobView = CronJob & { next_run?: string | null };

/** Convenience for typed `Client.request<...>("op")` calls. */
export type ControlReplyFor<Op extends ControlRequest["op"]> =
  Op extends keyof ControlReplyShapes ? ControlReplyShapes[Op] : never;

// ── Serialization helpers ────────────────────────────────────────────────────

const TRAILING_NEWLINE = "\n";

export function encodeRequest(req: ControlRequest): string {
  return JSON.stringify(req) + TRAILING_NEWLINE;
}

export function encodeReply<T>(reply: ControlReply<T>): string {
  return JSON.stringify(reply) + TRAILING_NEWLINE;
}

/**
 * Parses a single JSON line into a request. Throws on malformed input —
 * the supervisor catches and replies `{ok:false, error}` so the client
 * gets a clean error rather than an unframed disconnect.
 */
export function parseRequest(line: string): ControlRequest {
  let obj: unknown;
  try { obj = JSON.parse(line); }
  catch (e) { throw new Error(`malformed control request: ${(e as Error).message}`); }
  if (!obj || typeof obj !== "object") {
    throw new Error("control request must be a JSON object");
  }
  const op = (obj as { op?: unknown }).op;
  if (typeof op !== "string") {
    throw new Error("control request missing string `op` field");
  }
  // We don't validate every field shape here — supervisor handlers do it
  // per-op since the error messages are more specific that way.
  return obj as ControlRequest;
}

export function parseReply(line: string): ControlReply<unknown> {
  let obj: unknown;
  try { obj = JSON.parse(line); }
  catch (e) { throw new Error(`malformed control reply: ${(e as Error).message}`); }
  if (!obj || typeof obj !== "object") {
    throw new Error("control reply must be a JSON object");
  }
  const ok = (obj as { ok?: unknown }).ok;
  if (typeof ok !== "boolean") {
    throw new Error("control reply missing boolean `ok` field");
  }
  return obj as ControlReply<unknown>;
}
