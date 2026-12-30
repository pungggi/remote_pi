import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { supervisorSockPath } from "./sock_path.js";
import { addDaemon, listDaemons, migrateRegistryNames, normalizeCwd, removeDaemon } from "./registry.js";
import { daemonIdForCwd } from "./id.js";
import { defaultAgentName, loadLocalConfig, type LocalConfig } from "../session/local_config.js";
import { DEVICE_ROOM, roomIdFor } from "../rooms.js";
import { usesNamedPipe } from "../session/ipc.js";
import { RoomKeeper } from "../session/room_keeper.js";
import { getOrCreateEd25519Keypair } from "../pairing/storage.js";
import { resolveRelayUrl } from "../config.js";
import { readRoomsRegistry } from "../session/rooms_registry.js";
import type { DaemonControlResult, DaemonControlStatusRow } from "../protocol/types.js";
import { SPAWN_THINKING_LEVELS } from "../protocol/types.js";
import { clampPairTtlMs } from "../pairing/qr.js";
import { EXIT_DAEMON_FRESH_SESSION, RpcChild, parsePairCodeDetails, type RpcChildExitEvent, type RpcChildOptions } from "./rpc_child.js";
import {
  type ControlReply,
  type ControlRequest,
  type CronJobView,
  type DaemonInfo,
  encodeReply,
  parseRequest,
} from "./control_protocol.js";
import { Cron } from "croner";
import {
  addJob as addCronJob,
  getJob as getCronJob,
  listJobs as listCronJobs,
  nextRunFor,
  recordRun,
  removeJob as removeCronJob,
  setJobEnabled,
  validateSchedule,
  type CronJob,
  type NewJobInput,
} from "./cron_registry.js";
import { appendCronLog, readCronLog, type CronResult } from "./cron_log.js";
import { appendDaemonLog, clearDeadMarker, readDeadMarker, writeDeadMarker } from "./diagnostics.js";

/**
 * Plan/120 — the supervisor always spawns this system daemon alongside the
 * user's per-project daemons. It connects to the relay in [DEVICE_ROOM] so the
 * phone can route offline terminal-open requests to it even when no project
 * session is live. Its cwd is the user home (it doesn't own a project folder).
 */
const DEVICE_DAEMON_ID = DEVICE_ROOM; // "device"

/**
 * Central process that owns the daemon fleet (plan/26).
 *
 * Responsibilities:
 *   - Spawn one `pi --mode rpc` child per registry entry. Track them in
 *     `_children: Map<id, RpcChild>`.
 *   - Auto-restart crashed children with exponential backoff
 *     (1s, 5s, 30s, 5min). Give up after 4 attempts to avoid log spam
 *     when the agent is misconfigured.
 *   - Listen on `~/.pi/piper/supervisor.sock` for `ControlRequest`s from
 *     the `remote-pi` CLI. Each connection: 1 request → 1 reply → close.
 *   - Graceful shutdown on SIGTERM/SIGINT: stop all children + unlink
 *     the UDS file so a next supervisor can bind cleanly.
 *
 * The supervisor itself is the only long-running process the user
 * installs as a system service (plan/26 W3 will generate the unit/plist).
 * If it crashes, systemd/launchd restarts it; on restart it re-reads
 * the registry and re-spawns everything.
 */

/** Backoff schedule for auto-restart after a crash. After exhausting the
 *  schedule the child keeps retrying at the LAST (max) delay — it never
 *  gives up permanently (bug 2026-08-20: one bad pi/npm update made the
 *  device daemon crash 4× in a row, the supervisor "gave up", and the
 *  phone's Projects page showed "Device unreachable" until a manual
 *  restart hours later; a permanently-given-up daemon silently bricks
 *  remote features nobody is watching). The backoff resets after a child
 *  stays healthy for STABLE_UPTIME_MS, so a crashing-at-boot child still
 *  settles at a 5-min retry cadence instead of hot-looping. */
const RESTART_BACKOFFS_MS = [1_000, 5_000, 30_000, 5 * 60_000];

/** Uptime after which a child's crash backoff resets to attempt 0. */
const STABLE_UPTIME_MS = 10 * 60_000;

/** Plan/159 — the home the device daemon would run in. Honors
 *  `REMOTE_PI_HOME` so tests and production agree on "home". */
function supervisorHome(): string {
  return process.env["REMOTE_PI_HOME"] || homedir();
}

/** Thrown by `start()` when another live supervisor already holds the UDS.
 *  Prevents a second supervisor from orphaning the first's children. */
export class SupervisorAlreadyRunningError extends Error {
  constructor(public readonly sockPath: string) {
    super(
      `Another pi-supervisord is already running (UDS held at ${sockPath}). ` +
      "Refusing to start a second instance. Use `remote-pi daemon …` to control it, " +
      "or stop the running one first.",
    );
    this.name = "SupervisorAlreadyRunningError";
  }
}

/** Probes whether a live supervisor is accepting connections on `path`.
 *  Resolves true if the connect succeeds (a listener is there), false on
 *  ECONNREFUSED / ENOENT (stale socket file from a crashed supervisor). */
function _probeSupervisor(path: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const sock = createConnection({ path });
    const done = (alive: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => done(false), 1_000);
    sock.once("connect", () => { clearTimeout(timer); done(true); });
    sock.once("error", () => { clearTimeout(timer); done(false); });
  });
}

export interface SupervisorOptions {
  /** Absolute path to remote-pi's dist/index.js — passed as -e to each
   *  spawned `pi`. Defaults to the location relative to where this file
   *  is bundled (so the supervisor finds itself). */
  extensionPath: string;
  /** Override the `pi` binary path. Defaults to "pi" on PATH. */
  piBin?: string;
  /** Override the control-socket address (tests inject a unique path/pipe to
   *  isolate from any live production supervisor; production leaves unset). */
  sockPath?: string;
  /** Plan/159 — how often the supervisor reconciles its in-memory fleet
   *  against `daemons.json` (adopts externally-added entries, stops removed
   *  ones). Default 60 s; tests inject a short interval. `0` disables. */
  reconcileIntervalMs?: number;
  /** Plan/168 — how often each running child's event loop is pinged via
   *  `get_state` over stdin (answered even mid-turn; only a wedged loop
   *  stays silent). 2 consecutive misses → kill + respawn. Default 30 s;
   *  tests inject a short interval. `0` disables. */
  pingIntervalMs?: number;
}

/** Pure decision for `fireJob` (plan/39) — picks the action from the daemon's
 *  liveness/busy state + the job's flags. Tested in isolation for all 4 ramos. */
export type FireAction = "send" | "wake_and_send" | "skip_down" | "skip_busy";
export function decideFireAction(o: {
  running: boolean;
  busy: boolean;
  wake: boolean;
  skipIfBusy: boolean;
}): FireAction {
  if (!o.running) return o.wake ? "wake_and_send" : "skip_down";
  if (o.skipIfBusy && o.busy) return "skip_busy";
  return "send";
}

interface ChildSlot {
  id: string;
  cwd: string;
  child: RpcChild;
  restartTimer: ReturnType<typeof setTimeout> | null;
  restartAttempt: number;
  /** When the current incarnation was spawned (Date.now()) — drives the
   *  crash-backoff reset after STABLE_UPTIME_MS of healthy running. */
  spawnedAt: number;
  /** Plan/124 — `true` for `start_transient` spawns: alive now + auto-
   *  restarted on crash, but NOT registry-backed, so NOT resurrected at
   *  boot and deleted from `children` once deliberately stopped. */
  transient: boolean;
  /** Plan/159 — the spawn name (agent_name) this slot was started with, so
   *  `start_all` / reconcile can respawn crashed non-registry slots (device
   * daemon, transients) with the same identity instead of a folder-derived
   * default. */
  name?: string;
}

export class Supervisor {
  private server: Server | null = null;
  private readonly children = new Map<string, ChildSlot>();
  /** Live croner schedules, keyed by cron job id (plan/39). */
  private readonly cronJobs = new Map<string, Cron>();
  /** Plan/140 — in-process room keeper (durable-history presence for dark
   *  rooms). Null when it failed to start (never fatal to the supervisor). */
  private keeper: RoomKeeper | null = null;
  private shuttingDown = false;
  /** Plan/159 — periodic fleet ↔ registry reconciliation handle. */
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  /** Plan/168 — periodic child event-loop ping loop handle. */
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  /** Plan/168 — consecutive missed pings per child id (wedge detector). */
  private readonly pingMisses = new Map<string, number>();

  constructor(private readonly opts: SupervisorOptions) {}

  /** Effective control-socket address. Injected by tests for isolation;
   *  otherwise derived per-user/per-home (plan/40). */
  private get sockPath(): string {
    return this.opts.sockPath ?? supervisorSockPath();
  }

  /** Bind the control UDS + spawn all registered daemons. */
  async start(): Promise<void> {
    this._mkdirParent();
    // Backfill folder-derived names into legacy registry entries (pre-name
    // field) so every daemon has a stable name to inject via env.
    migrateRegistryNames();
    await this._bindUds();
    this._spawnAllFromRegistry();
    // Plan/120 — always-on device daemon (handles offline terminal-open).
    this._spawnDeviceDaemon();
    // Plan/159 — keep the in-memory fleet honest against a hand-edited or
    // externally-written daemons.json without requiring a supervisor bounce.
    this._startReconcileLoop();
    // Plan/168 — wedge detector: exit-based restart can't see a child whose
    // process is alive but whose loop is dead (2026-11-22 zombie daemon).
    this._startPingLoop();
    // Plan/140 — durable-history keeper for dark rooms. Started AFTER the
    // children so a registry daemon wins the race for its own room (the
    // keeper backs off on RoomAlreadyOpen and the real daemon has the
    // first-mover advantage here).
    await this._startKeeper();
    // Cron (plan/39): schedule all enabled jobs, then run any missed catchup.
    this._reconcileCron();
    this._runCatchup();
  }

  /** Graceful shutdown: stop all children, close UDS. */
  async stop(): Promise<void> {
    this.shuttingDown = true;
    // Plan/159 — stop reconciling first; a late pass would fight teardown.
    if (this.reconcileTimer !== null) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    // Plan/168 — stop the ping loop for the same reason.
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.pingMisses.clear();
    // Plan/140 — release keeper rooms first so a concurrently starting
    // sibling supervisor doesn't fight RoomAlreadyOpen ghosts during the
    // handover.
    try { await this.keeper?.stop(); } catch { /* best-effort */ }
    this.keeper = null;
    // Stop all cron schedules (plan/39) so no fire races with teardown.
    for (const c of this.cronJobs.values()) c.stop();
    this.cronJobs.clear();
    // Cancel pending restart timers first so they don't race with stop().
    for (const slot of this.children.values()) {
      if (slot.restartTimer !== null) {
        clearTimeout(slot.restartTimer);
        slot.restartTimer = null;
      }
    }
    await Promise.all([...this.children.values()].map((s) => s.child.stop()));
    this.children.clear();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
    this.server = null;
    // Best-effort: clear the socket file so a next supervisor bind succeeds.
    // Windows named pipes have no file (auto-removed on exit) → nothing to do.
    if (!usesNamedPipe()) {
      try { unlinkSync(this.sockPath); } catch { /* ignored */ }
    }
  }

  // ── UDS binding ──────────────────────────────────────────────────────────

  private _mkdirParent(): void {
    // A named pipe has no parent directory to create (the addr is `\\.\pipe\…`).
    if (usesNamedPipe()) return;
    // Security fix 2026-08 — 0700 + best-effort chmod: the supervisor socket
    // accepts privileged control ops (start_transient spawns `pi` in a cwd);
    // any local user able to traverse must not reach it.
    try {
      mkdirSync(dirname(this.sockPath), { recursive: true, mode: 0o700 });
      try { chmodSync(dirname(this.sockPath), 0o700); } catch { /* best-effort */ }
    } catch { /* let listen surface the real error */ }
  }

  private async _bindUds(): Promise<void> {
    const path = this.sockPath;
    const pipe = usesNamedPipe();
    // Single-instance guard. PROBE first: a live supervisor answering the
    // connect means we must NOT start a second one. Stealing the socket
    // (unlink + bind) would orphan the running supervisor's children — they'd
    // keep running, unreachable by the CLI. Only on POSIX, when the probe
    // fails (stale socket from a crash), do we unlink + bind. On Windows there
    // is no file: always probe, never unlink (the pipe self-cleans on exit).
    if (pipe || existsSync(path)) {
      const alive = await _probeSupervisor(path);
      if (alive) {
        throw new SupervisorAlreadyRunningError(path);
      }
      if (!pipe) {
        try { unlinkSync(path); } catch { /* will throw on bind if still held */ }
      }
    }
    const server = createServer((socket) => this._onConnection(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        // Security fix 2026-08 — owner-only socket file (default is umask-
        // dependent). Named pipes: libuv DACL already restricts to the user.
        if (!pipe) {
          try { chmodSync(path, 0o600); } catch { /* best-effort */ }
        }
        resolve();
      });
    });
    this.server = server;
  }

  private _onConnection(socket: Socket): void {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      // Single request per connection; ignore anything past the newline.
      void this._handleRequest(line)
        .then((reply) => socket.end(encodeReply(reply)))
        .catch((err) => socket.end(encodeReply<unknown>({ ok: false, error: String(err) })));
    });
    socket.on("error", () => { /* client hung up; nothing to do */ });
  }

  // ── Request dispatch ─────────────────────────────────────────────────────

  private async _handleRequest(line: string): Promise<ControlReply<unknown>> {
    let req: ControlRequest;
    try { req = parseRequest(line); }
    catch (e) { return { ok: false, error: (e as Error).message }; }

    switch (req.op) {
      case "list":         return { ok: true, data: { daemons: this._listInfo() } };
      case "status":       return { ok: true, data: { daemons: this._listInfo() } };
      case "start_all":    return this._opStartAll();
      case "start":        return this._opStart(req.id);
      case "stop_all":     return this._opStopAll();
      case "stop":         return this._opStop(req.id);
      case "restart_all":  return this._opRestartAll();
      case "restart":      return this._opRestart(req.id);
      case "send":         return this._opSend(req.id, req.text);
      case "register":     return this._opRegister(req.cwd);
      case "unregister":   return this._opUnregister(req.id);
      case "start_transient": return this._opStartTransient(req.cwd, req.name, req.model, req.thinking);
      // Plan/140 — real session claims its room from the keeper.
      case "claim_room":
        return { ok: true, data: { room_id: req.room_id, dropped: this.keeper?.dropRoom(req.room_id) ?? false } };
      case "cron_add":     return this._opCronAdd(req);
      case "cron_list":    return this._opCronList();
      case "cron_remove":  return this._opCronRemove(req.job_id);
      case "cron_enable":  return this._opCronEnable(req.job_id, req.enabled);
      case "cron_run":     return this._opCronRun(req.job_id);
      case "cron_log":     return this._opCronLog(req.job_id, req.tail);
      // Plan/173 — pairing link minted inside a running daemon.
      case "pair":          return this._opPair(req.id, req.ttl_ms);
      default: {
        const unknown = (req as { op: string }).op;
        return { ok: false, error: `unknown op: ${unknown}` };
      }
    }
  }

  // ── Op handlers ──────────────────────────────────────────────────────────

  private _listInfo(): DaemonInfo[] {
    const registry = listDaemons();
    const out: DaemonInfo[] = registry.map((entry) => {
      const slot = this.children.get(entry.id);
      const name = entry.name ?? defaultAgentName(entry.cwd);
      const info: DaemonInfo = {
        id: entry.id,
        cwd: entry.cwd,
        name,
        state: slot?.child.state ?? "stopped",
      };
      if (slot) {
        if (slot.child.pid !== undefined) info.pid = slot.child.pid;
        if (slot.child.uptimeMs !== undefined) info.uptime_s = Math.floor(slot.child.uptimeMs / 1000);
        info.restart_count = slot.child.restartCount;
        if (slot.child.state === "running") info.busy = slot.child.isBusy;
        if (slot.child.model) info.model = slot.child.model;
      }
      // Plan/159 — surface the crash-loop marker when present.
      const dead = readDeadMarker(entry.id);
      if (dead) info.dead_since = dead.at;
      return info;
    });
    // Plan/120 — append the always-on device daemon (not in the registry).
    const devSlot = this.children.get(DEVICE_DAEMON_ID);
    if (devSlot) {
      const devDead = readDeadMarker(DEVICE_DAEMON_ID);
      out.push({
        id: DEVICE_DAEMON_ID,
        cwd: devSlot.cwd,
        name: "device",
        state: devSlot.child.state,
        ...(devSlot.child.pid !== undefined ? { pid: devSlot.child.pid } : {}),
        ...(devSlot.child.uptimeMs !== undefined
          ? { uptime_s: Math.floor(devSlot.child.uptimeMs / 1000) }
          : {}),
        restart_count: devSlot.child.restartCount,
        ...(devSlot.child.state === "running" ? { busy: devSlot.child.isBusy } : {}),
        ...(devDead ? { dead_since: devDead.at } : {}),
      });
    }
    // Plan/124 — append transient (revived) spawns: they live in `children`
    // but not in the registry, so the loop above skips them. Surfacing them
    // here makes `stop <id>` / Cockpit visibility work and lets the operator
    // see what a phone-side "Start session" brought up.
    const registryIds = new Set(registry.map((e) => e.id));
    for (const [id, slot] of this.children) {
      if (slot.transient && id !== DEVICE_DAEMON_ID && !registryIds.has(id)) {
        const transientDead = readDeadMarker(id);
        out.push({
          id,
          cwd: slot.cwd,
          name: "transient",
          // Plan/159 — an explicit flag, not just the display name: doctor
          // filters transients out of the "fleet rows without registry
          // entries" check and must not false-positive on a registry daemon
          // that happens to be NAMED "transient" (review f9, PR #103).
          transient: true,
          state: slot.child.state,
          ...(slot.child.pid !== undefined ? { pid: slot.child.pid } : {}),
          ...(slot.child.uptimeMs !== undefined
            ? { uptime_s: Math.floor(slot.child.uptimeMs / 1000) }
            : {}),
          restart_count: slot.child.restartCount,
          ...(slot.child.state === "running" ? { busy: slot.child.isBusy } : {}),
          ...(slot.name ? { agent_name: slot.name } : {}),
          ...(slot.child.model ? { model: slot.child.model } : {}),
          ...(slot.child.thinking ? { thinking: slot.child.thinking } : {}),
          ...(transientDead ? { dead_since: transientDead.at } : {}),
        });
      }
    }
    return out;
  }

  private _opStartAll(): ControlReply<unknown> {
    const started: string[] = [];
    const already: string[] = [];
    const registry = listDaemons();
    for (const entry of registry) {
      const slot = this.children.get(entry.id);
      if (slot && slot.child.state === "running") {
        already.push(entry.id);
        continue;
      }
      if (this._spawnEntry(entry.id, entry.cwd, entry.name)) started.push(entry.id);
    }
    // Plan/159 — `start_all` used to cover ONLY registry entries, so a
    // crashed device daemon or a crashed transient sat forever in backoff
    // while the CLI reported "Started 0" (2026-11-07 incident). Non-registry
    // slots that exist but aren't running are startable too.
    const registryIds = new Set(registry.map((e) => e.id));
    for (const [id, slot] of this.children) {
      if (registryIds.has(id)) continue; // handled above
      if (slot.child.state === "running" || slot.child.state === "starting") {
        already.push(id);
        continue;
      }
      if (id === DEVICE_DAEMON_ID) {
        if (this._spawnDeviceDaemon()) started.push(id);
      } else {
        // Plan/159 — check the spawn result: the collision guard can refuse
        // (another daemon owns the cwd). Pushing the id anyway would report
        // a false-positive "Started N" — the exact inverse of the original
        // incident (review f2, PR #103).
        if (this._spawnEntry(id, slot.cwd, slot.name, slot.transient)) started.push(id);
      }
    }
    return { ok: true, data: { started, already_running: already } };
  }

  /** Spawn a single daemon by id (registry-backed, the device daemon, or a
   *  transient). Idempotent: a daemon already running returns
   *  `started: false`. Unknown id → ok:false. This is what `/remote-pi create`
 *  calls so a freshly-registered folder boots its Pi immediately instead of
   *  waiting for the next supervisor restart. Plan/159: also accepts the
   *  built-in device daemon and transient ids, which live in `children` but
   *  not in the registry (previously "no daemon with id device" — the
   *  2026-11-07 wedge: a crashed device daemon could never be restarted). */
  private _opStart(id: string): ControlReply<unknown> {
    const entry = listDaemons().find((d) => d.id === id);
    const slot = this.children.get(id);
    if (!entry && !slot) return { ok: false, error: `no daemon with id ${id}` };
    if (slot && slot.child.state === "running") {
      return { ok: true, data: { id, state: slot.child.state, started: false } };
    }
    if (id === DEVICE_DAEMON_ID || !entry) {
      // Device daemon needs its fixed room/name config; transients keep
      // their captured name. Both rebuild via their own spawn paths.
      const spawned = id === DEVICE_DAEMON_ID
        ? this._spawnDeviceDaemon()
        : this._spawnEntry(id, slot!.cwd, slot!.name, slot!.transient);
      if (!spawned) {
        return { ok: false, error: `daemon ${id} was not spawned (another daemon owns its cwd)` };
      }
      const state = this.children.get(id)?.child.state ?? "starting";
      return { ok: true, data: { id, state, started: true } };
    }
    // The collision guard inside _spawnEntry may refuse this spawn (another
    // id owns the cwd). Report it like the two paths above: `started: true`
    // with no slot behind it sent the caller after a state that never
    // existed.
    if (!this._spawnEntry(entry.id, entry.cwd, entry.name)) {
      return { ok: false, error: `daemon ${entry.id} was not spawned (another daemon owns its cwd)` };
    }
    const state = this.children.get(id)?.child.state ?? "starting";
    return { ok: true, data: { id, state, started: true } };
  }

  private async _opStopAll(): Promise<ControlReply<unknown>> {
    const stopped: string[] = [];
    const already: string[] = [];
    for (const [id, slot] of this.children) {
      if (slot.child.state !== "running") {
        already.push(id);
        // Plan/124 — a non-running transient slot is dead weight; RETIRE it
        // (clear any pending restart timer / stop a starting child) before
        // dropping it from `children` — a bare delete could orphan a pending
        // timer's respawn (review #1).
        if (slot.transient) await this._retireTransient(slot);
        continue;
      }
      if (slot.restartTimer !== null) {
        clearTimeout(slot.restartTimer);
        slot.restartTimer = null;
      }
      await slot.child.stop();
      stopped.push(id);
      // Plan/124 — transient slots are not registry-backed: retire them
      // (timer clear + stop + delete) so nothing respawns untracked (review #1).
      if (slot.transient) await this._retireTransient(slot);
    }
    return { ok: true, data: { stopped, already_stopped: already } };
  }

  /** Stop a single daemon by id. Idempotent: a daemon that isn't running
   *  returns `stopped: false`. Unknown id → ok:false. Works for BOTH
   *  registry-backed daemons AND Plan/124 transient spawns (which live in
   *  `children` but not `daemons.json`). Cancels any pending restart backoff
   *  so a deliberate stop stays stopped. A transient slot is deleted once
   *  stopped (no boot-resurrect, no manual restart without a fresh
   *  start_transient). */
  private async _opStop(id: string): Promise<ControlReply<unknown>> {
    const slot = this.children.get(id);
    // Transient slots aren't in the registry — resolve them from `children`
    // directly. Only treat an id as truly unknown when it's neither running
    // nor registered.
    if (!slot) {
      const entry = listDaemons().find((d) => d.id === id);
      if (!entry) return { ok: false, error: `no daemon with id ${id}` };
      return { ok: true, data: { id, state: "stopped", stopped: false } };
    }
    if (slot.child.state !== "running") {
      const state = slot.child.state;
      // Retire (don't bare-delete): a `crashed` slot may hold a pending
      // restart timer, a `starting` one a live child — both orphan without
      // clearing/stopping (review #1).
      if (slot.transient) await this._retireTransient(slot);
      return { ok: true, data: { id, state, stopped: false } };
    }
    if (slot.restartTimer !== null) {
      clearTimeout(slot.restartTimer);
      slot.restartTimer = null;
    }
    await slot.child.stop();
    const stoppedState = slot.child.state;
    // Timer already cleared + child stopped above; `_retireTransient`
    // centralizes the (now no-op) clear/stop + delete — single safe path
    // (review #1).
    if (slot.transient) await this._retireTransient(slot);
    return { ok: true, data: { id, state: stoppedState, stopped: true } };
  }

  /**
   * Plan/124 — fully retire a transient slot before removing it from
   * `children`: clear any pending crash-backoff `restartTimer` AND stop the
   * child if it is still alive (running/starting). A bare `children.delete`
   * on a slot with a pending timer lets `_onChildExit`'s closure fire
   * `slot.child.spawn()` AFTER the slot left the map — respawning an
   * UNTRACKED process that `list` / `stop` / `stop_all` can no longer see or
   * reach (orphan). Review #1.
   */
  private async _retireTransient(slot: ChildSlot): Promise<void> {
    if (slot.restartTimer !== null) {
      clearTimeout(slot.restartTimer);
      slot.restartTimer = null;
    }
    const s = slot.child.state;
    if (s === "running" || s === "starting") {
      await slot.child.stop();
    }
    this.children.delete(slot.id);
  }

  /** Restart a single registered daemon by id (stop-if-running, then spawn).
   *  Unknown id → ok:false. Resets the crash backoff. */
  private async _opRestart(id: string): Promise<ControlReply<unknown>> {
    const entry = listDaemons().find((d) => d.id === id);
    if (!entry) return { ok: false, error: `no daemon with id ${id}` };
    const slot = this.children.get(id);
    if (slot && slot.child.state === "running") {
      if (slot.restartTimer !== null) {
        clearTimeout(slot.restartTimer);
        slot.restartTimer = null;
      }
      await slot.child.stop();
    }
    this._spawnEntry(entry.id, entry.cwd, entry.name);
    const state = this.children.get(id)?.child.state ?? "starting";
    return { ok: true, data: { id, state, restarted: true } };
  }

  private async _opRestartAll(): Promise<ControlReply<unknown>> {
    const stopReply = await this._opStopAll();
    if (!stopReply.ok) return stopReply;
    const startReply = this._opStartAll();
    if (!startReply.ok) return startReply;
    const restarted = (startReply.data as { started: string[] }).started;
    return { ok: true, data: { restarted } };
  }

  private _opSend(id: string, text: string): ControlReply<unknown> {
    const slot = this.children.get(id);
    if (!slot) return { ok: false, error: `daemon ${id} not running` };
    if (slot.child.state !== "running") {
      return { ok: false, error: `daemon ${id} state is ${slot.child.state}` };
    }
    const ok = slot.child.sendPrompt(text);
    return { ok: true, data: { id, delivered: ok } };
  }

  private _opRegister(rawCwd: string): ControlReply<unknown> {
    try {
      // Plan/159 — the home cwd belongs to the always-on device daemon
      // (plan/120). A registry entry there spawns a SECOND child in the same
      // cwd; one loses the room lock and lingers as a plain agent (the
      // 2026-11-07 duplicate). Register a project folder instead.
      const cwd = normalizeCwd(rawCwd);
      if (cwd === supervisorHome()) {
        return {
          ok: false,
          error:
            `${cwd} is the user home — it is already served by the always-on ` +
            "device daemon (plan/120). Register a project folder instead.",
        };
      }
      const { id, cwd: normalized } = addDaemon(cwd);
      return { ok: true, data: { id, cwd: normalized } };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /**
   * Plan/124 — bring an offline session to life with a TRANSIENT spawn:
   * run `pi --mode rpc --continue` at the session's cwd so its room
   * re-announces and `--continue` resumes the existing conversation — but
   * do NOT persist to `daemons.json` (unlike `_opRegister`). The child is
   * auto-restarted on crash (same backoff as registered daemons) yet is NOT
   * resurrected at boot, and a deliberate `stop` retires it for good.
   *
   * Idempotent: a child already running/starting for that cwd (whether
   * transient or registry-backed, e.g. a pin) is a no-op success — the room
   * is already (becoming) live, no need to double-spawn.
   */
  private _opStartTransient(rawCwd: string, name?: string, model?: string, thinking?: string): ControlReply<unknown> {
    // The thinking level is a closed set, so the supervisor checks it itself
    // instead of trusting whoever writes the pipe. This is the guard that
    // stays alive for every future caller and for restarts (the level sits
    // in the child's options). It must live HERE and not in `rpcSpawnArgs`:
    // a throw during a restart would land in the exit handler.
    if (thinking !== undefined && !(SPAWN_THINKING_LEVELS as readonly string[]).includes(thinking)) {
      return {
        ok: false,
        error: `unknown thinking level ${JSON.stringify(thinking)} (expected one of ${SPAWN_THINKING_LEVELS.join(", ")})`,
      };
    }
    let cwd: string;
    try {
      cwd = normalizeCwd(rawCwd);
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    const id = daemonIdForCwd(cwd);
    const effectiveName = name?.trim() || undefined;
    const room_id = roomIdFor(cwd, effectiveName);
    const existing = this.children.get(id);
    if (existing && (existing.child.state === "running" || existing.child.state === "starting")) {
      return { ok: true, data: { id, cwd, room_id, started: false } };
    }
    // Reuse the registry-daemon spawn machinery (config injection, exit →
    // crash-backoff wiring) but tag the slot transient so stop/boot treat
    // it as ephemeral. `--continue` (inside rpcSpawnArgs) resumes the cwd's
    // most-recent session JSONL → the existing conversation carries over.
    const spawned = this._spawnEntry(id, cwd, effectiveName, true, model, thinking);
    // ai-review #113 L1 — `started:false` means "already running" to callers
    // (idempotent re-tap). When _spawnEntry failed for another reason (e.g.
    // the plan/159 one-child-per-cwd collision guard) report an ERROR instead
    // of masquerading as success.
    if (!spawned) {
      return { ok: false, error: `could not spawn transient daemon for ${cwd} (see supervisor log; e.g. another daemon owns that cwd)` };
    }
    return { ok: true, data: { id, cwd, room_id, started: true } };
  }

  private async _opUnregister(id: string): Promise<ControlReply<unknown>> {
    // Stop the child first so we don't leave an orphan when the registry
    // entry is gone.
    const slot = this.children.get(id);
    if (slot) {
      if (slot.restartTimer !== null) {
        clearTimeout(slot.restartTimer);
        slot.restartTimer = null;
      }
      await slot.child.stop();
      this.children.delete(id);
    }
    try {
      const result = removeDaemon(id);
      return { ok: true, data: result };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  // ── Cron ops + engine (plan/39) ────────────────────────────────────────────

  private _opCronAdd(req: Extract<ControlRequest, { op: "cron_add" }>): ControlReply<unknown> {
    const v = validateSchedule(req.schedule, req.tz);
    if (!v.ok) return { ok: false, error: v.error ?? "invalid schedule" };
    const input: NewJobInput = { daemon_id: req.daemon_id, schedule: req.schedule, prompt: req.prompt };
    if (req.tz !== undefined) input.tz = req.tz;
    if (req.skip_if_busy !== undefined) input.skip_if_busy = req.skip_if_busy;
    if (req.wake !== undefined) input.wake = req.wake;
    if (req.catchup !== undefined) input.catchup = req.catchup;
    const job = addCronJob(input);
    this._scheduleCron(job);
    return { ok: true, data: { job: this._jobView(job) } };
  }

  private _opCronList(): ControlReply<unknown> {
    const jobs = listCronJobs().map((j) => this._jobView(j));
    return { ok: true, data: { jobs } };
  }

  private _opCronRemove(jobId: string): ControlReply<unknown> {
    const removed = removeCronJob(jobId);
    this._stopCron(jobId);
    return { ok: true, data: { removed } };
  }

  private _opCronEnable(jobId: string, enabled: boolean): ControlReply<unknown> {
    const updated = setJobEnabled(jobId, enabled);
    if (updated) {
      this._stopCron(jobId);
      const job = getCronJob(jobId);
      if (enabled && job) this._scheduleCron(job);
    }
    return { ok: true, data: { job_id: jobId, enabled, updated } };
  }

  private async _opCronRun(jobId: string): Promise<ControlReply<unknown>> {
    if (!getCronJob(jobId)) return { ok: false, error: `no cron job with id ${jobId}` };
    const result = await this.fireJob(jobId, { manual: true });
    return { ok: true, data: { job_id: jobId, result } };
  }

  private _opCronLog(jobId: string | undefined, tail: number | undefined): ControlReply<unknown> {
    const opts: { jobId?: string; tail?: number } = {};
    if (jobId !== undefined) opts.jobId = jobId;
    if (tail !== undefined) opts.tail = tail;
    return { ok: true, data: { entries: readCronLog(opts) } };
  }

  private _jobView(job: CronJob): CronJobView {
    const next = nextRunFor(job);
    return { ...job, next_run: next ? next.toISOString() : null };
  }

  /** Rebuild all live `Cron` schedules from the registry (enabled jobs only).
   *  Called on start; mutations reconcile incrementally via _scheduleCron/_stopCron. */
  private _reconcileCron(): void {
    for (const c of this.cronJobs.values()) c.stop();
    this.cronJobs.clear();
    for (const job of listCronJobs()) {
      if (job.enabled) this._scheduleCron(job);
    }
  }

  private _scheduleCron(job: CronJob): void {
    this._stopCron(job.id);
    try {
      const opts = job.tz ? { timezone: job.tz, name: job.id } : { name: job.id };
      const cron = new Cron(job.schedule, opts, () => { void this.fireJob(job.id); });
      this.cronJobs.set(job.id, cron);
    } catch (e) {
      process.stderr.write(`[remote-pi-supervisord] cron schedule failed for ${job.id}: ${String(e)}\n`);
    }
  }

  private _stopCron(jobId: string): void {
    const c = this.cronJobs.get(jobId);
    if (c) { c.stop(); this.cronJobs.delete(jobId); }
  }

  /** Detail 2: on start, run a catchup job once if its previous scheduled run
   *  was missed while the supervisor was down. Opt-in (`catchup`), at most 1×. */
  private _runCatchup(): void {
    for (const job of listCronJobs()) {
      if (!job.enabled || !job.catchup) continue;
      try {
        const cron = new Cron(job.schedule, job.tz ? { timezone: job.tz } : {});
        const prev = cron.previousRun();
        cron.stop();
        if (!prev) continue;
        const lastRunMs = job.last_run ? Date.parse(job.last_run) : 0;
        if (prev.getTime() > lastRunMs) void this.fireJob(job.id, { manual: true });
      } catch { /* skip a malformed schedule */ }
    }
  }

  /**
   * Fires a cron job: resolves the daemon, decides the action (decideFireAction),
   * acts, and records the outcome — ALWAYS one `last_status` update + one JSONL
   * line, for both fires and skips. Returns the result. `manual` bypasses the
   * disabled-skip (used by `cron run` + catchup).
   */
  async fireJob(jobId: string, opts: { manual?: boolean } = {}): Promise<CronResult | "missing"> {
    const job = getCronJob(jobId);
    if (!job) return "missing";

    let result: CronResult;
    if (!job.enabled && !opts.manual) {
      result = "skipped_disabled";
    } else {
      const slot = this.children.get(job.daemon_id);
      const running = !!slot && slot.child.state === "running";
      let busy = false;
      if (running && job.skip_if_busy) busy = await slot!.child.refreshBusy();
      const action = decideFireAction({ running, busy, wake: job.wake, skipIfBusy: job.skip_if_busy });
      if (action === "skip_down") {
        result = "skipped_down";
      } else if (action === "skip_busy") {
        result = "skipped_busy";
      } else if (action === "wake_and_send") {
        const entry = listDaemons().find((d) => d.id === job.daemon_id);
        if (!entry) {
          result = "skipped_down";
        } else {
          this._spawnEntry(entry.id, entry.cwd, entry.name);
          const woke = this.children.get(job.daemon_id);
          result = woke && woke.child.sendPrompt(job.prompt) ? "woke_and_delivered" : "deliver_failed";
        }
      } else {
        result = slot!.child.sendPrompt(job.prompt) ? "delivered" : "deliver_failed";
      }
    }

    const at = new Date().toISOString();
    recordRun(job.id, at, result);
    appendCronLog({ job_id: job.id, daemon_id: job.daemon_id, schedule: job.schedule, result, prompt: job.prompt });
    return result;
  }

  // ── Child lifecycle ──────────────────────────────────────────────────────

  private _spawnAllFromRegistry(): void {
    for (const entry of listDaemons()) {
      this._spawnEntry(entry.id, entry.cwd, entry.name);
    }
  }

  /**
   * Plan/120 — spawn (or re-spawn) the always-on device daemon. Unlike
   * per-project daemons this one is NOT registry-backed: it always runs while
   * the supervisor is up, connects to [DEVICE_ROOM], and its cwd is the user
   * home. It handles `open_terminal_request` from the phone for offline
   * sessions (the extension handler creates the worktree at the *requested*
   * cwd, so the daemon's own cwd is irrelevant).
   */
  private _spawnDeviceDaemon(): boolean {
    const id = DEVICE_DAEMON_ID;
    const cwd = supervisorHome();
    if (listDaemons().some((e) => e.cwd === cwd)) {
      process.stderr.write(
        `[remote-pi-supervisord] device daemon skipped — a registry entry already covers ${cwd} ` +
        "(remove it to restore the built-in device daemon)\n",
      );
      return false;
    }
    // Plan/140 — same proactive keeper yield as per-project daemons.
    this.keeper?.dropRoom(DEVICE_ROOM);
    // Clean up any prior slot (crashed + waiting for backoff).
    const existing = this.children.get(id);
    if (existing) {
      if (existing.restartTimer !== null) clearTimeout(existing.restartTimer);
      if (existing.child.state === "running") void existing.child.stop();
    }
    const config: LocalConfig = {
      agent_name: "device",
      auto_start_relay: true,
      room_id: DEVICE_ROOM,
    };
    const childOpts: RpcChildOptions = {
      extensionPath: this.opts.extensionPath,
      cwd,
      config,
      env: { REMOTE_PI_DAEMON_KIND: "device" },
    };
    if (this.opts.piBin !== undefined) childOpts.piBin = this.opts.piBin;
    const child = new RpcChild(childOpts);
    const slot: ChildSlot = { id, cwd, child, restartTimer: null, restartAttempt: 0, spawnedAt: Date.now(), transient: false };
    this.children.set(id, slot);
    this._wireChildDiagnostics(id, child);
    child.on("exit", (evt: RpcChildExitEvent) => this._onChildExit(id, evt));
    child.spawn();
    return true;
  }

  /** Plan/140 — start the in-process room keeper. Never throws: a keeper
   *  failure (missing keyring, unreadable config) must not take the
   *  supervisor down — the fleet keeps running without keeper coverage.
   *  Plan/168 — the keeper also receives the `daemon_control` callback: it
   *  holds the control-only DEVICE_ROOM whenever the daemon is dark, which
   *  is the phone's only repair path that does not depend on the (possibly
   *  wedged) daemon process. */
  private async _startKeeper(): Promise<void> {
    try {
      const keypair = await getOrCreateEd25519Keypair();
      const keeper = new RoomKeeper({
        relayUrl: resolveRelayUrl().url,
        keypair,
        log: (line) => process.stderr.write(`[room-keeper] ${line}\n`),
        onDaemonControl: (req) => this._daemonControl(req),
      });
      await keeper.warmRatchets();
      await keeper.start();
      this.keeper = keeper;
      process.stderr.write("[room-keeper] up — serving durable history for dark rooms\n");
    } catch (err) {
      process.stderr.write(`[room-keeper] failed to start (keeper disabled): ${String(err)}\n`);
    }
  }

  /**
   * Plan/173 — mint a pairing link through a running daemon. `/remote-pi pair`
   * issues its token in the LISTENING process (the `qrSession` is per Pi
   * process and `pair_request` is consumed there), so the link cannot be
   * built by the CLI or here: the daemon runs the command and we forward the
   * URI its extension posts as a `remote-pi:pair-code` message. Default
   * target is the device daemon — the one session that is always up on a
   * phone host, in room `device`, which is also the room the app's Projects
   * screen talks to.
   */
  private async _opPair(id: string | undefined, ttlMs: number | undefined): Promise<ControlReply<unknown>> {
    const target = id || DEVICE_DAEMON_ID;
    const slot = this.children.get(target);
    if (!slot) return { ok: false, error: `no daemon with id ${target}` };
    if (slot.child.state !== "running") {
      return { ok: false, error: `daemon ${target} is ${slot.child.state}, not running` };
    }
    // Same window as the interactive command: 10 s … 10 min, default 60 s.
    const seconds = Math.max(1, Math.round(clampPairTtlMs(ttlMs ?? Number.NaN) / 1000));
    const details = await slot.child.requestCustomMessage(
      "remote-pi:pair-code",
      `/remote-pi pair --ttl ${seconds}`,
    );
    if (!details) {
      return {
        ok: false,
        error:
          `daemon ${target} produced no pairing code — its relay connection ` +
          "may still be coming up; retry once the room is live",
      };
    }
    const pair = parsePairCodeDetails(details);
    if (!pair) return { ok: false, error: `daemon ${target} sent a malformed pairing code` };
    return { ok: true, data: { id: target, ...pair } };
  }

  /** Plan/168 — serve a `daemon_control` request relayed by the keeper from
   *  the paired phone. The kill-switch mirrors session control: an operator
   * who opted out of remote control on this PC is opted out here too. */
  private async _daemonControl(req: { op: "restart" | "status"; daemon?: string }): Promise<DaemonControlResult> {
    if (loadLocalConfig(supervisorHome()).allow_remote_session_control === false) {
      throw new Error("remote session control disabled on this peer (allow_remote_session_control:false)");
    }
    const daemon = req.daemon ?? DEVICE_DAEMON_ID;
    if (daemon !== DEVICE_DAEMON_ID) {
      // Fleet-wide control is a plan/168 follow-up; the callback surface
      // already carries the id, but only the device room is keeper-held.
      throw new Error(`daemon_control supports "${DEVICE_DAEMON_ID}" for now (got "${daemon}")`);
    }
    if (req.op === "status") {
      const registry = readRoomsRegistry();
      const lastSeen = registry.get(DEVICE_ROOM)?.lastSeenAt;
      const rows: DaemonControlStatusRow[] = this._listInfo()
        .filter((d) => d.id === DEVICE_DAEMON_ID)
        .map((d) => ({
          id: d.id,
          cwd: d.cwd,
          state: d.state,
          ...(d.pid !== undefined ? { pid: d.pid } : {}),
          ...(d.uptime_s !== undefined ? { uptime_s: d.uptime_s } : {}),
          ...(d.restart_count !== undefined ? { restart_count: d.restart_count } : {}),
          ...(lastSeen !== undefined ? { last_seen_age_s: Math.max(0, Math.floor((Date.now() - lastSeen) / 1000)) } : {}),
        }));
      return { op: "status", daemons: rows };
    }
    // restart: sequential kill→respawn (never two children racing the room).
    // stop() escalates SIGTERM→SIGKILL, so a wedged (even SIGSTOPped) child
    // dies within its 5 s window; the ack lands only after the new child is
    // spawned — the caller retries list_projects and tolerates one timeout
    // while the fresh daemon's relay hello lands.
    const slot = this.children.get(DEVICE_DAEMON_ID);
    const beforePid = slot?.child.pid;
    if (slot && (slot.child.state === "running" || slot.child.state === "starting")) {
      await slot.child.stop();
    }
    const spawned = this._spawnDeviceDaemon();
    const afterPid = this.children.get(DEVICE_DAEMON_ID)?.child.pid;
    process.stderr.write(
      `[remote-pi-supervisord] daemon_control restart (via relay): pid ${beforePid ?? "-"} → ${afterPid ?? "-"}\n`,
    );
    if (!spawned) {
      return {
        op: "restart",
        daemon: DEVICE_DAEMON_ID,
        restarted: false,
        note: "device daemon not spawned — a registry entry covers the home cwd (remove it to restore the built-in device daemon)",
      };
    }
    return { op: "restart", daemon: DEVICE_DAEMON_ID, restarted: true, ...(afterPid !== undefined ? { pid: afterPid } : {}) };
  }

  /** Plan/159 — wire a freshly created child's diagnostics: persist stderr
   *  to the per-daemon log (`~/.pi/piper/daemons/<id>.log`) so crash
   *  forensics survive ANY launcher, and clear any crash-loop marker from a
   *  previous incarnation (a spawn means we're trying again — dead lifts). */
  private _wireChildDiagnostics(id: string, child: RpcChild): void {
    clearDeadMarker(id);
    child.on("stderr", (text: string) => appendDaemonLog(id, text));
  }

  private _spawnEntry(id: string, cwd: string, name?: string, transient = false, model?: string, thinking?: string): boolean {
    // Plan/159 — one child per cwd, ever. Two ids covering the same folder
    // (e.g. a registry entry for home + the built-in device daemon) means one
    // child loses the room lock and lingers as an unmanaged plain agent
    // (2026-11-07 incident). The register-op guard prevents the known case;
    // this is the belt-and-suspenders for every other spawn path.
    const collision = [...this.children.values()].find(
      (s) => s.cwd === cwd && s.id !== id && (s.child.state === "running" || s.child.state === "starting"),
    );
    if (collision) {
      process.stderr.write(
        `[remote-pi-supervisord] not spawning ${id} (${cwd}) — daemon ${collision.id} ` +
        `already owns that cwd\n`,
      );
      return false;
    }
    // Plan/140 — a real daemon for this room is starting: proactively yield
    // the keeper's connection so the child's relay connect doesn't hit
    // RoomAlreadyOpen (claim_room is the reactive fallback for interactive
    // sessions the supervisor doesn't spawn).
    this.keeper?.dropRoom(roomIdFor(cwd, name));
    // Clean up any prior slot (e.g. crashed + waiting for backoff).
    const existing = this.children.get(id);
    if (existing) {
      if (existing.restartTimer !== null) clearTimeout(existing.restartTimer);
      // If somehow the child is still alive, stop it first so we don't
      // leak. Fire-and-forget — caller doesn't await.
      if (existing.child.state === "running") void existing.child.stop();
    }

    // Build the daemon's config and inject it via REMOTE_PI_DIRECT_CONFIG —
    // no per-cwd config file needed. The daemon scopes by (cwd, name) like any
    // agent (plan/38); relay on.
    const config: LocalConfig = {
      agent_name: name ?? defaultAgentName(cwd),
      auto_start_relay: true,
    };
    const childOpts: RpcChildOptions = {
      extensionPath: this.opts.extensionPath,
      cwd,
      config,
      env: { REMOTE_PI_DAEMON_KIND: transient ? "transient" : "daemon" },
    };
    if (model) childOpts.model = model;
    if (thinking) childOpts.thinking = thinking;
    if (this.opts.piBin !== undefined) childOpts.piBin = this.opts.piBin;
    const child = new RpcChild(childOpts);
    const slot: ChildSlot = { id, cwd, child, restartTimer: null, restartAttempt: 0, spawnedAt: Date.now(), transient, name };
    this.children.set(id, slot);
    this._wireChildDiagnostics(id, child);

    child.on("exit", (evt: RpcChildExitEvent) => this._onChildExit(id, evt));
    child.spawn();
    return true;
  }

  private _onChildExit(id: string, evt: RpcChildExitEvent): void {
    if (this.shuttingDown) return;
    const slot = this.children.get(id);
    if (!slot) return;

    if (!evt.isCrash) {
      // Clean shutdown (e.g. via `stop_all`). Don't auto-restart.
      return;
    }

    if (evt.code === EXIT_DAEMON_FRESH_SESSION) {
      // App-triggered daemon `/new`: this is an intentional recycle, not a
      // crash. Restart immediately and don't burn the crash backoff budget.
      // PR #30 review fix (augment finding 2): refresh spawnedAt too — the
      // uptime-based backoff reset in the crash path below compares against
      // the PREVIOUS incarnation's spawn time; leaving it stale meant a
      // recycled daemon that crash-looped immediately kept "inheriting" the
      // old incarnation's healthy uptime, resetting the backoff on every
      // exit → a 1-second crash loop instead of escalating retries.
      slot.restartAttempt = 0;
      slot.spawnedAt = Date.now();
      slot.child.noteRestart();
      slot.child.spawn();
      return;
    }

    // A child that stayed up past STABLE_UPTIME_MS before crashing earns a
    // backoff reset — a healthy daemon killed by (e.g.) a reboot or a
    // transient relay outage restarts fast instead of inheriting old crash
    // debt (bug 2026-08-20 follow-through on the no-give-up fix).
    if (Date.now() - slot.spawnedAt >= STABLE_UPTIME_MS) {
      slot.restartAttempt = 0;
    }

    // Crash: schedule restart with backoff. The backoff resets once the
    // child has stayed up for STABLE_UPTIME_MS (a long-lived healthy child
    // that dies gets fast restarts again), and it NEVER gives up — see
    // RESTART_BACKOFFS_MS above.
    const index = Math.min(slot.restartAttempt, RESTART_BACKOFFS_MS.length - 1);
    const delay = RESTART_BACKOFFS_MS[index]!;
    if (slot.restartAttempt >= RESTART_BACKOFFS_MS.length) {
      process.stderr.write(
        `[remote-pi-supervisord] ${id}: crash loop — continuing at ${delay}ms cadence (no give-up)\n`,
      );
      // Plan/159 — persist the crash-loop state so `daemon status`,
      // `remote-pi doctor`, and a watchdog can see "this daemon is dead"
      // instead of silence. Cleared on the next successful spawn.
      writeDeadMarker(id, { at: new Date().toISOString(), exit_code: evt.code, attempt: slot.restartAttempt });
    }
    process.stderr.write(
      `[remote-pi-supervisord] scheduling restart of ${id} in ${delay}ms (attempt ${slot.restartAttempt + 1})\n`,
    );
    slot.restartTimer = setTimeout(() => {
      slot.restartTimer = null;
      slot.restartAttempt += 1;
      slot.spawnedAt = Date.now();
      // Plan/159 — a retry clears the crash-loop marker: we're trying again,
      // so the daemon is no longer "dead" even if it still reports crashed.
      clearDeadMarker(id);
      slot.child.noteRestart();
      slot.child.spawn();
    }, delay);
  }

  // ── Plan/159 — fleet ↔ registry reconciliation ─────────────────────

  /** Starts the periodic reconciliation loop (see `_reconcileOnce`).
   *  `unref`ed so a test or tooling process isn't kept alive by it. */
  private _startReconcileLoop(): void {
    const interval = this.opts.reconcileIntervalMs ?? 60_000;
    if (interval <= 0 || this.reconcileTimer !== null) return;
    this.reconcileTimer = setInterval(() => {
      try { this._reconcileOnce(); }
      catch (e) {
        process.stderr.write(`[remote-pi-supervisord] reconcile pass failed: ${String(e)}\n`);
      }
    }, interval);
    this.reconcileTimer.unref?.();
  }

  /** One reconciliation pass: make the in-memory fleet match `daemons.json`.
   *
   *  - A registry entry with NO live slot is adopted (spawned) — covers a
   *    hand-edited or externally-written registry without a supervisor bounce
   *    (2026-11-07: memory had a zombie row while disk was empty, and vice
   *    versa; nothing reconciled the two).
   *  - A slot whose registry entry vanished is stopped and dropped. The
   *    device daemon and transient slots are NOT registry-backed and are
   *    never touched here.
   *
   *  Deliberately does NOT revive crashed/stopped registry slots: the crash
   *  backoff owns crashed children (a 60 s force-respawn would defeat the
   *  5-min backoff cadence), and a deliberate `stop <id>` must stay stopped.
   *  Use `daemon start`/`start_all` for that (plan/159 made those cover
   *  crashed rows). */
  _reconcileOnce(): void {
    const entries = listDaemons();
    const byId = new Map(entries.map((e) => [e.id, e] as const));
    for (const [id, slot] of [...this.children]) {
      if (id === DEVICE_DAEMON_ID || slot.transient) continue;
      if (!byId.has(id)) {
        process.stderr.write(
          `[remote-pi-supervisord] reconcile: registry entry for ${id} vanished — stopping child\n`,
        );
        if (slot.restartTimer !== null) {
          clearTimeout(slot.restartTimer);
          slot.restartTimer = null;
        }
        void slot.child.stop();
        this.children.delete(id);
      }
    }
    for (const entry of entries) {
      if (this.children.has(entry.id)) continue;
      process.stderr.write(
        `[remote-pi-supervisord] reconcile: adopting registry entry ${entry.id} (${entry.cwd})\n`,
      );
      this._spawnEntry(entry.id, entry.cwd, entry.name);
    }
  }

  // ── Plan/168 — child wedge detection (event-loop ping) ──────────────

  /** Starts the periodic ping loop (see `_pingOnce`). `unref`ed so tests
   *  and tooling processes aren't kept alive by it. */
  private _startPingLoop(): void {
    const interval = this.opts.pingIntervalMs ?? 30_000;
    if (interval <= 0 || this.pingTimer !== null) return;
    this.pingTimer = setInterval(() => {
      void this._pingOnce().catch((e) => {
        process.stderr.write(`[remote-pi-supervisord] ping pass failed: ${String(e)}\n`);
      });
    }, interval);
    this.pingTimer.unref?.();
  }

  /** One ping pass: every RUNNING child gets a `get_state` ping (answered
   *  even mid-turn — the RPC dispatcher handles stdin lines concurrently, so
   *  only a wedged event loop stays silent). Two consecutive misses → kill +
   *  respawn through the slot's own spawn path, which also drops the keeper
   *  claim so the fresh child wins its room. The 2026-11-22 incident class
   *  (process alive, socket half-open, nothing processed for hours) is
   *  invisible to exit-based restart and to relay-side liveness — this loop
   *  is the only detector that needs neither the relay nor the child's
   *  cooperation. */
  private async _pingOnce(): Promise<void> {
    if (this.shuttingDown) return;
    const running: Array<[string, ChildSlot]> = [];
    for (const [id, slot] of [...this.children]) {
      if (slot.child.state !== "running") {
        this.pingMisses.delete(id);
        continue;
      }
      running.push([id, slot]);
    }
    if (running.length === 0) return;
    // Ping all running children CONCURRENTLY: a wedged child stays silent
    // for the full 5 s timeout, so a serial pass with N wedged children
    // could stretch to N x 5 s and outrun the interval. Result processing
    // below stays sequential — kill + respawn is cheap and log-line order
    // doesn't matter.
    const alive = await Promise.all(running.map(([, slot]) => slot.child.ping(5_000)));
    if (this.shuttingDown) return;
    for (let i = 0; i < running.length; i++) {
      const [id, slot] = running[i];
      if (alive[i]) {
        this.pingMisses.set(id, 0);
        continue;
      }
      const misses = (this.pingMisses.get(id) ?? 0) + 1;
      this.pingMisses.set(id, misses);
      process.stderr.write(
        `[remote-pi-supervisord] ${id}: ping miss ${misses}/2 (pid ${slot.child.pid ?? "-"})\n`,
      );
      if (misses < 2) continue;
      this.pingMisses.set(id, 0);
      process.stderr.write(
        `[remote-pi-supervisord] ${id}: wedged (2 missed pings) — kill + respawn\n`,
      );
      await slot.child.stop();
      if (this.shuttingDown) return;
      if (id === DEVICE_DAEMON_ID) this._spawnDeviceDaemon();
      else this._spawnEntry(id, slot.cwd, slot.name, slot.transient);
    }
  }
}

/** Test helper: derive id from cwd without going through the registry. */
export function _idForCwdForTest(cwd: string): string { return daemonIdForCwd(cwd); }

/** Exported for the bin/supervisord entry + tests to know where the
 *  supervisor will bind. */
export function getSupervisorSockPath(): string { return supervisorSockPath(); }
