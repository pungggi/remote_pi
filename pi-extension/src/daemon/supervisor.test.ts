import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { writePairStub } from "../test-helpers.js";
import { Supervisor, decideFireAction, _idForCwdForTest } from "./supervisor.js";
import { daemonLogPath, readDeadMarker, writeDeadMarker } from "./diagnostics.js";
import { ipcAddress, usesNamedPipe } from "../session/ipc.js";
import { addDaemon } from "./registry.js";
import { readCronLog } from "./cron_log.js";
import { upsertRoom } from "../session/rooms_registry.js";
import {
  encodeRequest,
  parseReply,
  type ControlReply,
  type ControlRequest,
  type DaemonInfo,
} from "./control_protocol.js";
import { roomIdForCwd } from "../rooms.js";

/**
 * Supervisor integration tests. We spin up a real `Supervisor` against a
 * scratch `REMOTE_PI_HOME`, connect to its UDS, send requests, and
 * inspect replies.
 *
 * `extensionPath` points at a non-existent path so the children's spawn
 * fails fast — sufficient to exercise the supervisor's request/reply
 * surface without actually booting Pi. We test child lifecycle proper
 * in `rpc_child.test.ts` separately (where applicable).
 */

let testHome: string;
let testSock: string;
let supervisor: Supervisor | null = null;

async function ask<R = ControlReply<unknown>>(req: ControlRequest): Promise<R> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ path: testSock });
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        sock.destroy();
        try { resolve(parseReply(buf.slice(0, nl)) as R); }
        catch (e) { reject(e); }
      }
    });
    sock.on("error", reject);
    sock.write(encodeRequest(req));
  });
}

/** Per-test isolated supervisor socket, unique per call. On win32 a unique
 *  named pipe (the real daemon's per-user pipe would otherwise collide — see
 *  supervisor.ts); on POSIX a socket file under the temp home. */
function isolatedSupervisorSock(): string {
  // Unique address per call: a test that boots a SECOND supervisor next to
  // the default one needs its own socket on POSIX too — the default's path
  // is held, and the second instance would refuse to start (plan/173).
  const id = randomUUID().slice(0, 8);
  return usesNamedPipe()
    ? ipcAddress(`supervisor-test-${id}`, "(pipe)")
    : join(testHome, `supervisor-${id}.sock`);
}

beforeEach(async () => {
  testHome = mkdtempSync(join(tmpdir(), "pi-sv-"));
  process.env["REMOTE_PI_HOME"] = testHome;
  // Inject a unique supervisor socket so tests never collide with a live
  // production daemon (win32 named pipes are per-user — see supervisor.ts).
  testSock = isolatedSupervisorSock();
  supervisor = new Supervisor({
    sockPath: testSock,
    // Point at a non-existent extension. The supervisor will try to
    // spawn `<piBin> --mode rpc -e <path>` and the child exits immediately —
    // fine for testing the control surface (we assert on op replies, not on
    // the child's exit code).
    extensionPath: "/no/such/extension.js",
    // Cross-platform stub: `process.execPath` (node) exists on every OS, so
    // spawn never ENOENTs (a POSIX-only path like `/usr/bin/true` failed on
    // Windows CI). Node rejects the `--mode` arg and exits non-zero right away,
    // which is harmless here — the spawning tests only check `started/restarted`
    // booleans, returned synchronously at spawn time.
    piBin: process.execPath,
  });
  await supervisor.start();
});

afterEach(async () => {
  if (supervisor) {
    await supervisor.stop();
    supervisor = null;
  }
  delete process.env["REMOTE_PI_HOME"];
  try { rmSync(testHome, { recursive: true, force: true }); } catch { /* best-effort */ }
});

describe("Supervisor — control UDS surface", () => {
  test("list returns only the device daemon when registry is empty", async () => {
    const r = await ask({ op: "list" });
    // Plan/120 — the supervisor always spawns a device daemon; with an empty
    // registry it's the only entry.
    expect(r).toMatchObject({ ok: true });
    if (r.ok) {
      const daemons = (r.data as { daemons: DaemonInfo[] }).daemons;
      expect(daemons.length).toBe(1);
      expect(daemons[0].id).toBe("device");
    }
  });

  test("register adds an entry and returns the derived id", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-cwd-"));
    const r = await ask({ op: "register", cwd: tmp }) as ControlReply<{ id: string; cwd: string }>;
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data!.id).toMatch(/^[0-9a-f]{8}$/);
      expect(r.data!.cwd.length).toBeGreaterThan(0);
    }
  });

  test("register twice rejects with `already registered`", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-dup-"));
    await ask({ op: "register", cwd: tmp });
    const r = await ask({ op: "register", cwd: tmp });
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.error).toMatch(/already registered/i);
  });

  test("start spawns a single registered daemon by id", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-start-"));
    const reg = await ask({ op: "register", cwd: tmp }) as ControlReply<{ id: string }>;
    expect(reg.ok).toBe(true);
    const id = reg.ok ? reg.data!.id : "";
    const r = await ask({ op: "start", id }) as ControlReply<{ id: string; started: boolean }>;
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data!.id).toBe(id);
      expect(r.data!.started).toBe(true);
    }
  });

  test("start of unknown id returns ok:false", async () => {
    const r = await ask({ op: "start", id: "ffffffff" });
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.error).toMatch(/no daemon/i);
  });

  test("stop of unknown id returns ok:false", async () => {
    const r = await ask({ op: "stop", id: "ffffffff" });
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.error).toMatch(/no daemon/i);
  });

  test("restart of unknown id returns ok:false", async () => {
    const r = await ask({ op: "restart", id: "ffffffff" });
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.error).toMatch(/no daemon/i);
  });

  test("stop of a registered-but-not-running daemon → ok:true, stopped:false", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-stop-"));
    const reg = await ask({ op: "register", cwd: tmp }) as ControlReply<{ id: string }>;
    const id = reg.ok ? reg.data!.id : "";
    const r = await ask({ op: "stop", id }) as ControlReply<{ id: string; stopped: boolean }>;
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data!.id).toBe(id);
      expect(r.data!.stopped).toBe(false);
    }
  });

  test("restart spawns a single registered daemon by id", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-restart-"));
    const reg = await ask({ op: "register", cwd: tmp }) as ControlReply<{ id: string }>;
    const id = reg.ok ? reg.data!.id : "";
    const r = await ask({ op: "restart", id }) as ControlReply<{ id: string; restarted: boolean }>;
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data!.id).toBe(id);
      expect(r.data!.restarted).toBe(true);
    }
  });

  test("send to unknown daemon returns ok:false with clear error", async () => {
    const r = await ask({ op: "send", id: "ffffffff", text: "hi" });
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.error).toMatch(/not running/i);
  });

  test("unregister of unknown id returns removed:false (not an error)", async () => {
    const r = await ask({ op: "unregister", id: "ffffffff" });
    // Unregister is idempotent at the supervisor — it always returns ok:true
    // with `removed: false` when nothing matched, so a CLI script can
    // call it repeatedly without failing.
    expect(r).toMatchObject({ ok: true, data: { removed: false } });
  });

  test("malformed request returns ok:false with parser error", async () => {
    const reply = await new Promise<ControlReply<unknown>>((resolve, reject) => {
      const sock = createConnection({ path: testSock });
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (c: string) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl >= 0) { sock.destroy(); try { resolve(parseReply(buf.slice(0, nl))); } catch (e) { reject(e); } }
      });
      sock.on("error", reject);
      sock.write("{not-json}\n");
    });
    expect(reply).toMatchObject({ ok: false });
    if (!reply.ok) expect(reply.error).toMatch(/malformed/i);
  });

  test("unknown op returns ok:false", async () => {
    // Bypass the typed encoder so we can send an op the type system
    // doesn't know about.
    const reply = await new Promise<ControlReply<unknown>>((resolve, reject) => {
      const sock = createConnection({ path: testSock });
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (c: string) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl >= 0) { sock.destroy(); try { resolve(parseReply(buf.slice(0, nl))); } catch (e) { reject(e); } }
      });
      sock.on("error", reject);
      sock.write('{"op":"frobnicate"}\n');
    });
    expect(reply).toMatchObject({ ok: false });
    if (!reply.ok) expect(reply.error).toMatch(/unknown op/i);
  });

  test("list reflects a daemon added directly via registry (not just register op)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-direct-"));
    addDaemon(tmp);
    const r = await ask({ op: "list" }) as ControlReply<{ daemons: Array<{ cwd: string; state: string }> }>;
    expect(r.ok).toBe(true);
    if (r.ok) {
      const found = r.data!.daemons.find((d) => d.cwd.endsWith(tmp.split("/").pop()!));
      expect(found).toBeDefined();
      // State is "stopped" — the children were spawned at supervisor.start()
      // before our addDaemon call, so this entry isn't in the children map.
      expect(found?.state).toBe("stopped");
    }
  });
});

describe("decideFireAction (cron — 4 ramos)", () => {
  test("running + idle → send", () => {
    expect(decideFireAction({ running: true, busy: false, wake: false, skipIfBusy: true })).toBe("send");
  });
  test("running + busy + skip_if_busy → skip_busy", () => {
    expect(decideFireAction({ running: true, busy: true, wake: false, skipIfBusy: true })).toBe("skip_busy");
  });
  test("running + busy + no skip_if_busy → send", () => {
    expect(decideFireAction({ running: true, busy: true, wake: false, skipIfBusy: false })).toBe("send");
  });
  test("down + no wake → skip_down", () => {
    expect(decideFireAction({ running: false, busy: false, wake: false, skipIfBusy: true })).toBe("skip_down");
  });
  test("down + wake → wake_and_send", () => {
    expect(decideFireAction({ running: false, busy: false, wake: true, skipIfBusy: true })).toBe("wake_and_send");
  });
});

describe("Supervisor — cron ops", () => {
  async function registerDaemon(): Promise<string> {
    const tmp = mkdtempSync(join(tmpdir(), "pi-cron-d-"));
    const r = await ask({ op: "register", cwd: tmp }) as ControlReply<{ id: string }>;
    return r.ok ? r.data!.id : "";
  }

  test("cron_add validates: invalid expr + <60s rejected, valid accepted", async () => {
    const daemon_id = await registerDaemon();
    const bad = await ask({ op: "cron_add", daemon_id, schedule: "nope", prompt: "p" });
    expect(bad.ok).toBe(false);
    const tooFreq = await ask({ op: "cron_add", daemon_id, schedule: "* * * * * *", prompt: "p" });
    expect(tooFreq).toMatchObject({ ok: false });
    if (!tooFreq.ok) expect(tooFreq.error).toMatch(/60s|too frequent/i);
    const good = await ask({ op: "cron_add", daemon_id, schedule: "0 9 * * *", prompt: "p" }) as ControlReply<{ job: { id: string } }>;
    expect(good.ok).toBe(true);
    expect(good.ok && good.data!.job.id).toMatch(/^j_/);
  });

  test("cron list/enable/remove round-trip", async () => {
    const daemon_id = await registerDaemon();
    const add = await ask({ op: "cron_add", daemon_id, schedule: "0 9 * * *", prompt: "p" }) as ControlReply<{ job: { id: string } }>;
    const jobId = add.ok ? add.data!.job.id : "";

    const list = await ask({ op: "cron_list" }) as ControlReply<{ jobs: Array<{ id: string; next_run?: string | null }> }>;
    expect(list.ok && list.data!.jobs.some((j) => j.id === jobId && !!j.next_run)).toBe(true);

    const dis = await ask({ op: "cron_enable", job_id: jobId, enabled: false }) as ControlReply<{ updated: boolean }>;
    expect(dis.ok && dis.data!.updated).toBe(true);

    const rm = await ask({ op: "cron_remove", job_id: jobId }) as ControlReply<{ removed: boolean }>;
    expect(rm.ok && rm.data!.removed).toBe(true);
    const list2 = await ask({ op: "cron_list" }) as ControlReply<{ jobs: unknown[] }>;
    expect(list2.ok && list2.data!.jobs.length).toBe(0);
  });

  test("cron_run on a down daemon → skipped_down, recorded + logged", async () => {
    const daemon_id = await registerDaemon(); // registered, not started → not running
    const add = await ask({ op: "cron_add", daemon_id, schedule: "0 9 * * *", prompt: "ping" }) as ControlReply<{ job: { id: string } }>;
    const jobId = add.ok ? add.data!.job.id : "";

    const run = await ask({ op: "cron_run", job_id: jobId }) as ControlReply<{ result: string }>;
    expect(run.ok && run.data!.result).toBe("skipped_down");

    // logged to cron.jsonl
    const log = readCronLog({ jobId });
    expect(log.at(-1)).toMatchObject({ result: "skipped_down", fired: false });

    // last_status reflected in cron list
    const list = await ask({ op: "cron_list" }) as ControlReply<{ jobs: Array<{ id: string; last_status?: string }> }>;
    const job = list.ok ? list.data!.jobs.find((j) => j.id === jobId) : undefined;
    expect(job?.last_status).toBe("skipped_down");
  });

  test("cron_run on an unknown job → ok:false", async () => {
    const r = await ask({ op: "cron_run", job_id: "j_unknown" });
    expect(r).toMatchObject({ ok: false });
  });
});

describe("Supervisor — start_transient (plan/124 — bring session to life)", () => {
  test("returns a derived id + room_id and does NOT persist (register still works)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-tr-"));
    const r = await ask({
      op: "start_transient", cwd: tmp,
    }) as ControlReply<{ id: string; cwd: string; room_id: string; started: boolean }>;
    expect(r.ok).toBe(true);
    if (r.ok) {
      // id is the daemonIdForCwd hex; room_id is the 12-char base64url room
      // the spawned pi will re-announce (= roomIdForCwd for an unnamed agent).
      expect(r.data!.id).toMatch(/^[0-9a-f]{8}$/);
      expect(r.data!.room_id).toMatch(/^[A-Za-z0-9_-]{12}$/);
      expect(r.data!.room_id).toBe(roomIdForCwd(r.data!.cwd));
      expect(r.data!.started).toBe(true);
    }

    // Plan/124 key invariant: a transient spawn is NOT a pin — it never
    // writes daemons.json, so registering the same cwd afterward succeeds
    // (a `register` of an already-pinned cwd would reject with
    // "already registered").
    const reg = await ask({ op: "register", cwd: tmp }) as ControlReply<{ id: string }>;
    expect(reg.ok).toBe(true);
  });

  test("forwards a custom name in the op payload", async () => {
    // The supervisor handler is exercised over the UDS; we assert the op is
    // accepted and returns a name-scoped room (≠ the cwd-only room), proving
    // the name reached the room derivation rather than being dropped.
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-trn-"));
    const plain = await ask({ op: "start_transient", cwd: tmp }) as ControlReply<{ room_id: string }>;
    const named = await ask({
      op: "start_transient", cwd: tmp, name: "worker-2",
    }) as ControlReply<{ room_id: string }>;
    expect(plain.ok && named.ok).toBe(true);
    if (plain.ok && named.ok) {
      expect(named.data!.room_id).not.toBe(plain.data!.room_id);
    }
  });

  // Plan/167 — headless spawn: `model` is accepted end-to-end over the UDS
  // (typed into ControlRequest, read by the handler, threaded to
  // RpcChildOptions; the arg composition itself is covered by the
  // rpcSpawnArgs unit tests).
  test("plan/167: accepts start_transient with a model", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-trm-"));
    const r = await ask({
      op: "start_transient", cwd: tmp, name: "worker-opus", model: "anthropic/claude-opus-4-7",
    }) as ControlReply<{ id: string; started: boolean }>;
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data!.started).toBe(true);
      // Plan/180 — `list` surfaces agent_name + model while preserving name="transient".
      const list = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
      const entry = list.ok ? list.data!.daemons.find((d) => d.id === r.data!.id) : undefined;
      expect(entry?.name).toBe("transient");
      expect(entry?.transient).toBe(true);
      expect(entry?.agent_name).toBe("worker-opus");
      expect(entry?.model).toBe("anthropic/claude-opus-4-7");
    }
    await ask({ op: "stop", id: r.ok ? r.data!.id : "" });
  });

  // Plan/191 — the thinking level rides the same end-to-end path as the
  // model: typed on the request, threaded to RpcChildOptions, and surfaced
  // by `list` so the footer and Mesh Inspector can show it.
  test("plan/191: accepts start_transient with a thinking level, also without a model", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-trt-"));
    const r = await ask({
      op: "start_transient", cwd: tmp, name: "worker-high", thinking: "high",
    }) as ControlReply<{ id: string; started: boolean }>;
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data!.started).toBe(true);
      const list = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
      const entry = list.ok ? list.data!.daemons.find((d) => d.id === r.data!.id) : undefined;
      expect(entry?.transient).toBe(true);
      expect(entry?.thinking).toBe("high");
      expect(entry?.model).toBeUndefined();
    }
    await ask({ op: "stop", id: r.ok ? r.data!.id : "" });
  });

  // The level is a closed set, so the supervisor checks it itself: whoever
  // writes the control pipe cannot put an arbitrary string behind
  // `--thinking`. The caller validates too; this guard stays alive for
  // future callers and for restarts.
  test("plan/191: start_transient with an unknown thinking level is refused and spawns nothing", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-trb-"));
    for (const bad of ["high;rm -rf", "ultra", ""]) {
      const r = await ask({
        op: "start_transient", cwd: tmp, name: "worker-bad", thinking: bad,
      }) as ControlReply<unknown>;
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("unknown thinking level");
    }
    const list = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
    expect(list.ok && list.data!.daemons.some((d) => d.agent_name === "worker-bad")).toBe(false);
  });

  test("surfaces in `list` as a transient entry, then is removed by `stop`", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-trl-"));
    const r = await ask({
      op: "start_transient", cwd: tmp,
    }) as ControlReply<{ id: string; cwd: string }>;
    expect(r.ok).toBe(true);
    const id = r.ok ? r.data!.id : "";
    const cwd = r.ok ? r.data!.cwd : "";

    // The transient spawn is visible (name "transient") and stoppable by id.
    const list = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
    const entry = list.ok ? list.data!.daemons.find((d) => d.id === id) : undefined;
    expect(entry).toBeDefined();
    expect(entry?.name).toBe("transient");
    // Plan/159 — the flag, not just the display name (doctor filters on it).
    expect(entry?.transient).toBe(true);
    expect(entry?.cwd).toBe(cwd);

    // `stop <id>` works for a transient (non-registry) id — it must NOT
    // return the "no daemon with id" error a registry-only lookup would.
    const stop = await ask({ op: "stop", id }) as ControlReply<{ stopped: boolean }>;
    expect(stop.ok).toBe(true);

    // A stopped transient slot is deleted (no boot-resurrect, no lingering
    // dead entry), so it drops out of `list`.
    const list2 = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
    const gone = list2.ok ? list2.data!.daemons.find((d) => d.id === id) : undefined;
    expect(gone).toBeUndefined();
  });
});

describe("Supervisor — plan/159 resilience", () => {
  /** Polls fleet state until `id` reaches `state`, or times out. */
  async function waitState(id: string, state: string, ms = 4000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const list = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
      const row = list.ok ? list.data!.daemons.find((d) => d.id === id) : undefined;
      if (row?.state === state) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  test("register rejects the home cwd (duplicate with the device daemon)", async () => {
    const r = await ask({ op: "register", cwd: testHome });
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.error).toMatch(/device daemon/i);
  });

  test("boot skips the device daemon when a registry entry covers home", async () => {
    // Stop the shared instance; boot a fresh supervisor over a registry that
    // (hand-edited style) contains the home cwd. Exactly one child may run in
    // home: the registry entry, never a second built-in device daemon.
    await supervisor!.stop();
    const { addDaemon } = await import("./registry.js");
    addDaemon(testHome, "device");
    // The `ask` helper talks to `testSock` — repoint it at the fresh
    // instance's socket before booting it.
    testSock = isolatedSupervisorSock();
    const fresh = new Supervisor({
      sockPath: testSock,
      extensionPath: "/no/such/extension.js",
      piBin: process.execPath,
      reconcileIntervalMs: 0,
    });
    supervisor = fresh;
    await fresh.start();
    const list = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
    const ids = list.ok ? list.data!.daemons.map((d) => d.id) : [];
    expect(ids).not.toContain("device");
    expect(ids).toEqual([_idForCwdForTest(testHome)]);
  });

  test("start on a crashed device daemon respawns it", async () => {
    // piBin=node exits immediately → the device daemon crashes at boot.
    const crashed = await waitState("device", "crashed");
    expect(crashed).toBe(true);
    const r = await ask({ op: "start", id: "device" }) as ControlReply<{ started: boolean; state: string }>;
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data!.started).toBe(true);
      expect(["starting", "running", "crashed"]).toContain(r.data!.state);
    }
  });

  test("start_all includes the crashed device daemon", async () => {
    const crashed = await waitState("device", "crashed");
    expect(crashed).toBe(true);
    const r = await ask({ op: "start_all" }) as ControlReply<{ started: string[] }>;
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data!.started).toContain("device");
  });

  test("start_all does not count a transient spawn the guard refused (f2, PR #103)", async () => {
    // The transient branch of _opStartAll used to push the id into
    // `started` WITHOUT checking _spawnEntry's return — a refused spawn
    // (collision guard: another daemon owns the cwd) would still report
    // "Started 1". That's the inverse of the original incident. Arrange it
    // without a real second daemon: a crashed transient slot + a stubbed
    // refusal.
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-f2-"));
    const tr = await ask({ op: "start_transient", cwd: tmp }) as ControlReply<{ id: string }>;
    expect(tr.ok).toBe(true);
    const id = tr.ok ? tr.data!.id : "";
    const sv = supervisor as unknown as {
      children: Map<string, { cwd: string; name: string; transient: boolean; child: { state: string } }>;
      _spawnEntry: (id: string, cwd: string, name: string, transient?: boolean) => boolean;
    };
    // Force the branch conditions: not running/starting (RpcChild.state is
    // a getter, so swap in a fake crashed slot), not registry, not device.
    const realSlot = sv.children.get(id)!;
    sv.children.set(id, { cwd: tmp, name: "transient", transient: true, child: { state: "crashed" } });
    const realSpawn = sv._spawnEntry.bind(sv);
    sv._spawnEntry = (sid, cwd, name, transient) =>
      sid === id ? false : realSpawn(sid, cwd, name, transient);
    try {
      const r = await ask({ op: "start_all" }) as ControlReply<{ started: string[] }>;
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.data!.started).not.toContain(id);
    } finally {
      sv._spawnEntry = realSpawn;
      sv.children.set(id, realSlot);
      await ask({ op: "stop", id });
    }
  });

  test("device daemon stderr lands in the per-daemon log", async () => {
    // The crashing device child (node + bad args) writes stderr; plan/159
    // persists it under REMOTE_PI_HOME/.pi/piper/daemons/device.log.
    await waitState("device", "crashed");
    const path = daemonLogPath("device");
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !existsSync(path)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(existsSync(path)).toBe(true);
  });

  test("crash-loop marker surfaces in status and lifts on respawn", async () => {
    writeDeadMarker("device", { at: "2026-11-07T00:00:00Z", exit_code: 1, attempt: 4 });
    const st = await ask({ op: "status" }) as ControlReply<{ daemons: DaemonInfo[] }>;
    const row = st.ok ? st.data!.daemons.find((d) => d.id === "device") : undefined;
    expect(row?.dead_since).toBe("2026-11-07T00:00:00Z");
    // A respawn clears the marker (the spawn says "trying again") — whether
    // it came from this `start` op or the crash-backoff timer racing us.
    const r = await ask({ op: "start", id: "device" }) as ControlReply<{ started: boolean }>;
    expect(r.ok).toBe(true);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && readDeadMarker("device") !== null) {
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(readDeadMarker("device")).toBeNull();
  });

  test("reconcile adopts hand-added registry entries and drops removed ones", async () => {
    const { addDaemon, removeDaemon } = await import("./registry.js");
    const proj = mkdtempSync(join(tmpdir(), "pi-sv-rec-"));
    const added = addDaemon(proj, "proj");
    // No `start` op fired — only the reconcile pass discovers the entry.
    supervisor!._reconcileOnce();
    let list = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
    let ids = list.ok ? list.data!.daemons.map((d) => d.id) : [];
    expect(ids).toContain(added.id);

    removeDaemon(added.id);
    supervisor!._reconcileOnce();
    list = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
    ids = list.ok ? list.data!.daemons.map((d) => d.id) : [];
    expect(ids).not.toContain(added.id);
  });

  test("reconcile leaves the device daemon and transients alone", async () => {
    const before = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
    const beforeIds = before.ok ? before.data!.daemons.map((d) => d.id) : [];
    supervisor!._reconcileOnce();
    const after = await ask({ op: "list" }) as ControlReply<{ daemons: DaemonInfo[] }>;
    const afterIds = after.ok ? after.data!.daemons.map((d) => d.id) : [];
    expect(afterIds).toContain("device");
    expect(afterIds.length).toBeGreaterThanOrEqual(beforeIds.length);
  });

  test("two ids never share a cwd: the second spawn is refused and reported", async () => {
    // Daemon ids derive from the cwd (`daemonIdForCwd`), so a registry entry
    // for a folder a transient covers has the SAME id: `start` on it takes
    // the "already running" path (next test), never the collision guard. The
    // guard needs two ids on one cwd: put the second one there by hand, alive
    // for as long as this test runs.
    //
    // Until 2026-11-26 this test started a transient and raced its own
    // fixture: piBin is node here and the child exits at once, and on a CI
    // runner it had already crashed when `start` arrived, so the entry was
    // spawned and the run on main went red.
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-col-"));
    const { addDaemon } = await import("./registry.js");
    const entry = addDaemon(tmp, "twin");
    const sv = supervisor as unknown as { children: Map<string, object> };
    expect(sv.children.has(entry.id)).toBe(false);
    // The slot goes in inside the try: whatever fails from here on, the
    // finally removes it before afterEach stops the supervisor.
    try {
      sv.children.set("occupant", {
        id: "occupant",
        cwd: entry.cwd,
        name: "occupant",
        transient: true,
        restartTimer: null,
        restartAttempt: 0,
        spawnedAt: Date.now(),
        child: { state: "running" },
      });
      const start = await ask({ op: "start", id: entry.id }) as ControlReply<{ started: boolean }>;
      // The same answer the device and transient paths give for a refused spawn.
      expect(start).toEqual({ ok: false, error: `daemon ${entry.id} was not spawned (another daemon owns its cwd)` });
      // No second child in the cwd: the entry got no slot.
      expect(sv.children.has(entry.id)).toBe(false);
    } finally {
      // The supervisor's stop() in afterEach must not meet a fake child.
      sv.children.delete("occupant");
    }
  });

  test("a registry entry for a folder a transient covers has the transient's id: `start` is the no-op \"already running\"", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-sv-same-"));
    const { addDaemon } = await import("./registry.js");
    const entry = addDaemon(tmp, "twin");
    const trId = (await import("./id.js")).daemonIdForCwd(entry.cwd);
    expect(entry.id).toBe(trId);
    const sv = supervisor as unknown as { children: Map<string, object> };
    // The transient's slot, held in "running": the real child would crash
    // at once here (piBin is node), which is the race the test above had.
    try {
      sv.children.set(entry.id, {
        id: entry.id,
        cwd: entry.cwd,
        name: "transient",
        transient: true,
        restartTimer: null,
        restartAttempt: 0,
        spawnedAt: Date.now(),
        child: { state: "running" },
      });
      const r = await ask({ op: "start", id: entry.id }) as ControlReply<{ started: boolean; state: string }>;
      expect(r).toEqual({ ok: true, data: { id: entry.id, state: "running", started: false } });
    } finally {
      sv.children.delete(entry.id);
    }
  });
});

describe("Supervisor — daemon_control + ping loop (plan/168)", () => {
  // _daemonControl is wired through the keeper (relay-side tests live in
  // room_keeper.test.ts); here we drive the supervisor's own callback and
  // the ping loop directly.
  type DaemonControlFn = (r: { op: "restart" | "status"; daemon?: string }) => Promise<Record<string, unknown>>;
  const control = (r: { op: "restart" | "status"; daemon?: string }) =>
    (supervisor as unknown as { _daemonControl: DaemonControlFn })._daemonControl(r);

  test("status returns the device row with registry freshness", async () => {
    upsertRoom({ cwd: testHome, roomId: "device", lastSeenAt: Date.now() });
    const r = await control({ op: "status" });
    const rows = (r["daemons"] as Array<Record<string, unknown>>);
    expect(rows.length).toBe(1);
    expect(rows[0]!["id"]).toBe("device");
    expect(typeof rows[0]!["last_seen_age_s"]).toBe("number");
    expect((rows[0]!["last_seen_age_s"] as number)).toBeLessThan(60);
  });

  test("restart respawns the device daemon and reports the new incarnation", async () => {
    const r1 = await control({ op: "restart" });
    expect(r1).toMatchObject({ op: "restart", daemon: "device", restarted: true });
    // Idempotent back-to-back: a second restart still lands ok (stop+respawn
    // of the fresh incarnation).
    const r2 = await control({ op: "restart", daemon: "device" });
    expect(r2).toMatchObject({ op: "restart", daemon: "device", restarted: true });
  });

  test("restart/status refuse non-device daemons (fleet scope is a follow-up)", async () => {
    await expect(control({ op: "restart", daemon: "abc12345" })).rejects.toThrow(/supports "device" for now/);
  });

  test("kill-switch allow_remote_session_control:false refuses daemon_control", async () => {
    mkdirSync(join(testHome, ".pi", "remote-pi"), { recursive: true });
    writeFileSync(join(testHome, ".pi", "remote-pi", "config.json"), JSON.stringify({ allow_remote_session_control: false }), "utf8");
    await expect(control({ op: "restart" })).rejects.toThrow(/allow_remote_session_control:false/);
    await expect(control({ op: "status" })).rejects.toThrow(/allow_remote_session_control:false/);
  });

  test("ping loop: 2 consecutive misses bounce the child, recovery stops bouncing", async () => {
    const sv = supervisor as unknown as {
      children: Map<string, { id: string; cwd: string; child: Record<string, unknown>; restartTimer: null; restartAttempt: number; spawnedAt: number; transient: boolean }>;
      _pingOnce: () => Promise<void>;
      _spawnDeviceDaemon: () => boolean;
    };
    const fakeChild = {
      state: "running",
      pid: 4242,
      ping: vi.fn(async () => false),
      stop: vi.fn(async () => { (fakeChild as { state?: string }).state = "stopped"; }),
    };
    sv.children.set("device", { id: "device", cwd: testHome, child: fakeChild, restartTimer: null, restartAttempt: 0, spawnedAt: Date.now(), transient: false });
    const spawnSpy = vi.spyOn(sv, "_spawnDeviceDaemon").mockReturnValue(true);
    try {
      await sv._pingOnce(); // miss 1/2 — logged, no action
      expect(fakeChild.stop).not.toHaveBeenCalled();
      await sv._pingOnce(); // miss 2/2 — bounce
      expect(fakeChild.stop).toHaveBeenCalledTimes(1);
      expect(spawnSpy).toHaveBeenCalledTimes(1);

      // Loop alive again (misses reset): no further bounces.
      fakeChild.state = "running";
      fakeChild.ping = vi.fn(async () => true);
      await sv._pingOnce();
      await sv._pingOnce();
      expect(fakeChild.stop).toHaveBeenCalledTimes(1);
      expect(spawnSpy).toHaveBeenCalledTimes(1);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  test("ping loop: a healthy child is never touched", async () => {
    const sv = supervisor as unknown as {
      children: Map<string, { id: string; cwd: string; child: Record<string, unknown>; restartTimer: null; restartAttempt: number; spawnedAt: number; transient: boolean }>;
      _pingOnce: () => Promise<void>;
      _spawnDeviceDaemon: () => boolean;
    };
    const fakeChild = { state: "running", pid: 1, ping: vi.fn(async () => true), stop: vi.fn(async () => {}) };
    sv.children.set("device", { id: "device", cwd: testHome, child: fakeChild, restartTimer: null, restartAttempt: 0, spawnedAt: Date.now(), transient: false });
    const spawnSpy = vi.spyOn(sv, "_spawnDeviceDaemon").mockReturnValue(true);
    try {
      for (let i = 0; i < 3; i++) await sv._pingOnce();
      expect(fakeChild.stop).not.toHaveBeenCalled();
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
    }
  });
});

// ── Plan/173 — pairing link minted inside the device daemon ─────────────────

describe("Supervisor — pair op (plan/173)", () => {
  const pairDetails = {
    uri: "remotepi://pair?t=abc&epk=k&n=device&rm=device",
    token: "abc",
    expiresAt: 1900000000000,
    roomId: "device",
    name: "device",
  };

  /** Swaps the (immediately crashing) device child for a fake running one. */
  function fakeDevice(
    sv: Supervisor,
    requestCustomMessage: (type: string, text: string) => Promise<Record<string, unknown> | null>,
    state: "running" | "crashed" = "running",
  ) {
    const internals = sv as unknown as {
      children: Map<string, {
        id: string; cwd: string; child: unknown; restartTimer: null;
        restartAttempt: number; spawnedAt: number; transient: boolean;
      }>;
    };
    const slot = internals.children.get("device")!;
    // Same shape as the ping-loop fake above, plus the lifecycle no-ops the
    // supervisor may call on a slot when the REAL child's exit event lands
    // after the swap (`noteRestart`, `spawn`, the EventEmitter surface):
    // afterEach calls stop() on it too.
    slot.child = {
      state, pid: 4242, restartCount: 0, isBusy: false, uptimeMs: undefined,
      ping: async () => true,
      stop: async () => undefined,
      requestCustomMessage,
      noteRestart: () => undefined,
      spawn: () => undefined,
      on: () => undefined, once: () => undefined, off: () => undefined, emit: () => false,
    };
  }

  test("forwards the URI the daemon minted, with a 10 minute TTL on request", async () => {
    const request = vi.fn(async () => pairDetails);
    fakeDevice(supervisor!, request);
    const r = await ask({ op: "pair", ttl_ms: 600_000 }) as ControlReply<{
      id: string; uri: string; expiresAt: number; roomId: string; name: string;
    }>;
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toEqual({
        id: "device", uri: pairDetails.uri, expiresAt: pairDetails.expiresAt, roomId: "device", name: "device",
      });
    }
    expect(request).toHaveBeenCalledWith("remote-pi:pair-code", "/remote-pi pair --ttl 600");
  });

  test("the TTL is clamped to the interactive pairing window", async () => {
    const request = vi.fn(async () => pairDetails);
    fakeDevice(supervisor!, request);
    await ask({ op: "pair" });                    // unset → 60 s
    await ask({ op: "pair", ttl_ms: 1 });          // below the floor → 10 s
    await ask({ op: "pair", ttl_ms: 99_999_999 }); // above the ceiling → 600 s
    const texts = request.mock.calls.map((c) => c[1]);
    expect(texts).toEqual([
      "/remote-pi pair --ttl 60",
      "/remote-pi pair --ttl 10",
      "/remote-pi pair --ttl 600",
    ]);
  });

  test("no code from the daemon (relay still down) is a clear refusal", async () => {
    fakeDevice(supervisor!, async () => null);
    const r = await ask({ op: "pair" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/produced no pairing code.*relay/u);
  });

  test("a malformed code is refused rather than printed", async () => {
    fakeDevice(supervisor!, async () => ({ uri: "https://evil.example/", expiresAt: 1, roomId: "device", name: "device" }));
    const r = await ask({ op: "pair" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/malformed pairing code/u);
  });

  test("unknown daemon and non-running daemon are named refusals", async () => {
    const request = vi.fn(async () => pairDetails);
    fakeDevice(supervisor!, request, "crashed");
    const crashed = await ask({ op: "pair" });
    expect(crashed.ok).toBe(false);
    if (!crashed.ok) expect(crashed.error).toMatch(/device is crashed, not running/u);
    const unknown = await ask({ op: "pair", id: "nope" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toMatch(/no daemon with id nope/u);
    expect(request).not.toHaveBeenCalled();
  });

  test("end to end through a real pipe: the daemon's stdin gets the command, its stdout becomes the reply", async () => {
    // Same harness as rpc_child.test.ts: a stand-in for `pi --mode rpc` that
    // answers the first prompt with a pair-code custom message.
    const dir = mkdtempSync(join(tmpdir(), "pi-sv-pair-"));
    const log = join(dir, "prompts.log");
    process.env["STUB_LOG"] = log;
    const sv = new Supervisor({
      sockPath: isolatedSupervisorSock(),
      extensionPath: "/no/such/extension.js",
      piBin: writePairStub(dir),
      reconcileIntervalMs: 0,
      pingIntervalMs: 0,
    });
    await sv.start();
    try {
      const target = (sv as unknown as { sockPath: string }).sockPath;
      const r = await new Promise<ControlReply<{ uri: string; roomId: string }>>((resolve, reject) => {
        const conn = createConnection({ path: target });
        let buf = "";
        conn.setEncoding("utf8");
        conn.on("data", (chunk: string) => {
          buf += chunk;
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            conn.destroy();
            try { resolve(parseReply(buf.slice(0, nl)) as typeof r); } catch (e) { reject(e); }
          }
        });
        conn.on("error", reject);
        conn.write(encodeRequest({ op: "pair", ttl_ms: 600_000 }));
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data!.uri).toBe("remotepi://pair?t=abc&epk=k&n=device&rm=device");
        expect(r.data!.roomId).toBe("device");
      }
      expect(existsSync(log)).toBe(true);
      expect(readFileSync(log, "utf8")).toBe("/remote-pi pair --ttl 600\n");
    } finally {
      await sv.stop();
      delete process.env["STUB_LOG"];
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
