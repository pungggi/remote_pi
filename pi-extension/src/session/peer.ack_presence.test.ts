/**
 * Plan/182 PR2 — the ACK of a unicast send reports the target's busy state and
 * queue depth.
 *
 * Two layers. A real Broker with real SessionPeers pins the whole chain
 * (presence published by the target, held in the broker's peer record, copied
 * into the ACK, parsed by the sender). A scripted broker pins what only a
 * peer can be asked about: parsing the optional ACK fields and what
 * `updateMeta` puts on the wire.
 */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Broker, type PeerInfo } from "./broker.js";
import { SessionPeer, type AckResult } from "./peer.js";
import { envelope, serialize, uuidv7, type Envelope } from "./envelope.js";
import { ipcAddress } from "./ipc.js";

const BUSY_SINCE = 1_800_000_000_000;

async function listen(server: Server, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function waitFor(what: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(10);
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function sockPathFor(tag: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), `pi-ackp-${tag}-`));
  cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }); });
  return { dir, path: ipcAddress(`ackp-${tag}-${basename(dir)}`, join(dir, "broker.sock")) };
}

async function startBroker(tag: string): Promise<{ dir: string; path: string; broker: Broker }> {
  const { dir, path } = sockPathFor(tag);
  const server = createServer();
  const broker = new Broker({ server });
  await listen(server, path);
  cleanups.push(async () => { await broker.close(); });
  return { dir, path, broker };
}

async function join_(path: string, dir: string, name: string, opts: Partial<ConstructorParameters<typeof SessionPeer>[0]> = {}): Promise<SessionPeer> {
  const peer = new SessionPeer({ sockPath: path, name, cwd: dir, ...opts });
  cleanups.push(async () => { await peer.leave(); });
  await peer.start();
  return peer;
}

async function rosterOf(asker: SessionPeer): Promise<PeerInfo[]> {
  const reply = await asker.request("broker", { type: "list_peers" }, 2_000);
  return (reply.body as { peers_detailed?: PeerInfo[] }).peers_detailed ?? [];
}

async function presenceReaches(asker: SessionPeer, target: SessionPeer, match: (info: PeerInfo) => boolean): Promise<void> {
  await waitFor("the broker to hold the published presence", async () => {
    const info = (await rosterOf(asker)).find((entry) => entry.address === target.address());
    return info !== undefined && match(info);
  });
}

describe("agent_send ACK presence on a real broker (plan/182 PR2)", () => {
  test("busy target: ACK carries busy, busy_since and queue", async () => {
    const { dir, path } = await startBroker("busy");
    const sender = await join_(path, dir, "sender");
    const target = await join_(path, dir, "target", { kind: "headless", busy: false, queue: 0 });

    target.updateMeta({ busy: true, busy_since: BUSY_SINCE, queue: 2 });
    await presenceReaches(sender, target, (info) => info.queue === 2 && info.busy === true);

    const ack = await sender.sendWithAck(target.address(), { task: "x" }, null, 2_000);
    expect(ack).toEqual<AckResult>({
      status: "received",
      id: ack.id,
      target: target.address(),
      busy: true,
      busy_since: BUSY_SINCE,
      queue: 2,
    });
  });

  test("idle target: busy false, queue 0, and no busy_since", async () => {
    const { dir, path } = await startBroker("idle");
    const sender = await join_(path, dir, "sender");
    const target = await join_(path, dir, "target", { kind: "headless", busy: false, queue: 0 });

    const ack = await sender.sendWithAck(target.address(), { task: "x" }, null, 2_000);
    expect(ack.status).toBe("received");
    expect(ack.busy).toBe(false);
    expect(ack.queue).toBe(0);
    expect(ack).not.toHaveProperty("busy_since");
  });

  test("registering mid-turn publishes the presence in the handshake itself", async () => {
    const { dir, path } = await startBroker("handshake");
    const sender = await join_(path, dir, "sender");
    const target = await join_(path, dir, "target", { busy: true, busy_since: BUSY_SINCE, queue: 4 });

    const ack = await sender.sendWithAck(target.address(), "x", null, 2_000);
    expect(ack).toMatchObject({ busy: true, busy_since: BUSY_SINCE, queue: 4 });
  });

  test("when the turn ends busy_since is gone from the record, the roster and the ACK", async () => {
    const { dir, path } = await startBroker("ended");
    const sender = await join_(path, dir, "sender");
    const target = await join_(path, dir, "target", { busy: false, queue: 0 });

    target.updateMeta({ busy: true, busy_since: BUSY_SINCE });
    await presenceReaches(sender, target, (info) => info.busy_since === BUSY_SINCE);
    target.updateMeta({ busy: false });
    await presenceReaches(sender, target, (info) => info.busy === false);

    const info = (await rosterOf(sender)).find((entry) => entry.address === target.address());
    expect(info).not.toHaveProperty("busy_since");
    const ack = await sender.sendWithAck(target.address(), "x", null, 2_000);
    expect(ack).toMatchObject({ busy: false });
    expect(ack).not.toHaveProperty("busy_since");
  });

  test("a legacy target that published nothing: the three fields are absent, the ACK is still received", async () => {
    const { dir, path } = await startBroker("legacy");
    const sender = await join_(path, dir, "sender");
    const target = await join_(path, dir, "legacy-target");

    const ack = await sender.sendWithAck(target.address(), "x", null, 2_000);
    expect(ack).toEqual<AckResult>({ status: "received", id: ack.id, target: target.address() });
  });

  test("a target on the pre-queue build (busy only) reports busy without a queue", async () => {
    const { dir, path } = await startBroker("prequeue");
    const sender = await join_(path, dir, "sender");
    const target = await join_(path, dir, "target", { kind: "interactive", busy: true });

    const ack = await sender.sendWithAck(target.address(), "x", null, 2_000);
    expect(ack).toEqual<AckResult>({ status: "received", id: ack.id, target: target.address(), busy: true });
  });

  test("the queue moves with updateMeta and the ACK follows the latest value", async () => {
    const { dir, path } = await startBroker("queue");
    const sender = await join_(path, dir, "sender");
    const target = await join_(path, dir, "target", { busy: false, queue: 0 });

    target.updateMeta({ queue: 3 });
    await presenceReaches(sender, target, (info) => info.queue === 3);
    expect((await sender.sendWithAck(target.address(), "a", null, 2_000)).queue).toBe(3);

    target.updateMeta({ queue: 0 });
    await presenceReaches(sender, target, (info) => info.queue === 0);
    expect((await sender.sendWithAck(target.address(), "b", null, 2_000)).queue).toBe(0);
  });

  test("a queue change is not a roster event; a busy transition still is", async () => {
    const { dir, path } = await startBroker("events");
    const observer = await join_(path, dir, "observer");
    const target = await join_(path, dir, "target", { kind: "headless", busy: false, queue: 0 });
    const updates: Array<Record<string, unknown>> = [];
    observer.onMessage((env) => {
      const body = env.body as Record<string, unknown> | null;
      if (env.from === "broker" && body?.["type"] === "peer_updated") updates.push(body);
    });

    for (let depth = 1; depth <= 25; depth++) target.updateMeta({ queue: depth });
    await delay(80);
    expect(updates).toHaveLength(0);

    target.updateMeta({ busy: true, busy_since: BUSY_SINCE });
    await waitFor("the busy peer_updated", () => updates.length === 1);
    expect(updates[0]).toMatchObject({ address: target.address(), busy: true });
    // Presence for the ACK, not for the roster feed: the event keeps its plan/180 shape.
    expect(updates[0]).not.toHaveProperty("busy_since");
    expect(updates[0]).not.toHaveProperty("queue");
  });

  test("the broker ignores malformed busy_since and queue instead of storing them", async () => {
    const { dir, path } = await startBroker("bounds");
    const sender = await join_(path, dir, "sender");
    const target = await join_(path, dir, "target", { busy: true, busy_since: BUSY_SINCE, queue: 1 });

    // A raw peer standing in for a misbehaving build: SessionPeer would not send these.
    const raw = await rawPeer(path, dir, "raw");
    const rawAddress = raw.address;
    raw.write({ type: "peer_meta", busy: true, busy_since: -5, queue: 1.5 });
    raw.write({ type: "peer_meta", busy_since: "yesterday", queue: -1 });
    raw.write({ type: "peer_meta", busy_since: Number.MAX_SAFE_INTEGER + 2, queue: "many" });
    await delay(60);

    const info = (await rosterOf(sender)).find((entry) => entry.address === rawAddress);
    expect(info).toBeDefined();
    expect(info).not.toHaveProperty("busy_since");
    expect(info).not.toHaveProperty("queue");
    // And the well-formed target next to it is untouched.
    expect(await sender.sendWithAck(target.address(), "x", null, 2_000)).toMatchObject({ busy: true, queue: 1 });
  });
});

/** A peer written by hand on the wire: register, then whatever it wants to say. */
async function rawPeer(path: string, cwd: string, name: string): Promise<{ address: string; write(body: unknown): void }> {
  const socket: Socket = connect(path);
  cleanups.push(async () => { socket.destroy(); });
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  const assigned = await new Promise<string>((resolve) => {
    socket.once("data", (chunk) => {
      resolve((JSON.parse(String(chunk).split("\n")[0]!) as { address_assigned: string }).address_assigned);
    });
    socket.write(JSON.stringify({ type: "register", name, cwd }) + "\n");
  });
  return {
    address: assigned,
    write: (body) => { socket.write(serialize(envelope(assigned, "broker", body))); },
  };
}

// ── scripted broker ───────────────────────────────────────────────────────────

interface ScriptedBroker {
  path: string;
  /** Bodies of every `peer_meta` frame the peer sent, in order. */
  metaFrames: Array<Record<string, unknown>>;
  /** Registration payload of the peer. */
  registrations: Array<Record<string, unknown>>;
  /** Next ACK body (merged over `{type:"ack",status:"received",target}`). */
  ackFields: Record<string, unknown>;
}

async function startScriptedBroker(tag: string): Promise<ScriptedBroker> {
  const { path } = sockPathFor(`script-${tag}`);
  const state: ScriptedBroker = { path, metaFrames: [], registrations: [], ackFields: {} };
  const server = createServer((socket) => {
    let buffered = "";
    socket.on("data", (chunk) => {
      buffered += String(chunk);
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        handle(socket, JSON.parse(line) as Record<string, unknown>);
      }
    });
    socket.on("error", () => undefined);
  });
  function handle(socket: Socket, message: Record<string, unknown>): void {
    if (message["type"] === "register") {
      state.registrations.push(message);
      socket.write(JSON.stringify({
        type: "register_ack",
        address_assigned: `/scripted@${String(message["name"])}`,
        name_assigned: String(message["name"]),
      }) + "\n");
      return;
    }
    const body = message["body"] as Record<string, unknown> | undefined;
    if (message["to"] === "broker" && body?.["type"] === "peer_meta") {
      state.metaFrames.push(body);
      return;
    }
    const reply: Envelope = {
      from: "broker",
      to: String(message["from"]),
      id: uuidv7(),
      re: String(message["id"]),
      body: { type: "ack", status: "received", target: String(message["to"]), ...state.ackFields },
    };
    socket.write(serialize(reply));
  }
  await listen(server, path);
  cleanups.push(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  return state;
}

describe("SessionPeer against a scripted broker (plan/182 PR2)", () => {
  test("parses busy, busy_since and queue from the ACK body", async () => {
    const script = await startScriptedBroker("parse");
    const peer = new SessionPeer({ sockPath: script.path, name: "p", cwd: "/scripted" });
    cleanups.push(async () => { await peer.leave(); });
    await peer.start();

    script.ackFields = { busy: true, busy_since: BUSY_SINCE, queue: 7 };
    expect(await peer.sendWithAck("/t@x", "m", null, 1_000)).toMatchObject({
      status: "received", busy: true, busy_since: BUSY_SINCE, queue: 7,
    });

    script.ackFields = { busy: false, queue: 0 };
    const idle = await peer.sendWithAck("/t@x", "m", null, 1_000);
    expect(idle).toMatchObject({ status: "received", busy: false, queue: 0 });
    expect(idle).not.toHaveProperty("busy_since");

    script.ackFields = {};
    const legacy = await peer.sendWithAck("/t@x", "m", null, 1_000);
    expect(legacy.status).toBe("received");
    for (const key of ["busy", "busy_since", "queue"]) expect(legacy).not.toHaveProperty(key);
  });

  test("malformed presence is dropped without losing the ACK", async () => {
    const script = await startScriptedBroker("malformed");
    const peer = new SessionPeer({ sockPath: script.path, name: "p", cwd: "/scripted" });
    cleanups.push(async () => { await peer.leave(); });
    await peer.start();

    script.ackFields = { busy: "yes", busy_since: -1, queue: 1.5 };
    const ack = await peer.sendWithAck("/t@x", "m", null, 1_000);
    expect(ack.status).toBe("received");
    for (const key of ["busy", "busy_since", "queue"]) expect(ack).not.toHaveProperty(key);

    // busy_since only means something with busy: true.
    script.ackFields = { busy: false, busy_since: BUSY_SINCE, queue: 2 };
    const stale = await peer.sendWithAck("/t@x", "m", null, 1_000);
    expect(stale).toMatchObject({ busy: false, queue: 2 });
    expect(stale).not.toHaveProperty("busy_since");
  });

  test("updateMeta forwards busy_since with busy and queue on change only", async () => {
    const script = await startScriptedBroker("forward");
    const peer = new SessionPeer({ sockPath: script.path, name: "p", cwd: "/scripted", kind: "headless", busy: false, queue: 0 });
    cleanups.push(async () => { await peer.leave(); });
    await peer.start();

    peer.updateMeta({ busy: true, busy_since: BUSY_SINCE, queue: 2 });
    peer.updateMeta({ busy: true, busy_since: BUSY_SINCE, queue: 2 });   // identical: no frame
    peer.updateMeta({ queue: 3 });
    peer.updateMeta({ busy: true, busy_since: BUSY_SINCE + 5_000 });      // a new run while busy
    peer.updateMeta({ busy: false });
    peer.updateMeta({ busy_since: BUSY_SINCE + 9_000 });                  // meaningless while idle
    peer.updateMeta({ queue: 0 });
    await waitFor("every frame", () => script.metaFrames.length >= 5);
    await delay(30);

    expect(script.metaFrames).toEqual([
      { type: "peer_meta", busy: true, busy_since: BUSY_SINCE, queue: 2 },
      { type: "peer_meta", queue: 3 },
      { type: "peer_meta", busy_since: BUSY_SINCE + 5_000 },
      { type: "peer_meta", busy: false },
      { type: "peer_meta", queue: 0 },
    ]);
  });

  test("the register handshake carries busy_since only while busy, and the queue", async () => {
    const busyScript = await startScriptedBroker("reg-busy");
    const busyPeer = new SessionPeer({ sockPath: busyScript.path, name: "p", cwd: "/scripted", busy: true, busy_since: BUSY_SINCE, queue: 5 });
    cleanups.push(async () => { await busyPeer.leave(); });
    await busyPeer.start();
    expect(busyScript.registrations[0]).toMatchObject({ busy: true, busy_since: BUSY_SINCE, queue: 5 });

    const idleScript = await startScriptedBroker("reg-idle");
    const idlePeer = new SessionPeer({ sockPath: idleScript.path, name: "p", cwd: "/scripted", busy: false, busy_since: BUSY_SINCE, queue: 0 });
    cleanups.push(async () => { await idlePeer.leave(); });
    await idlePeer.start();
    expect(idleScript.registrations[0]).toMatchObject({ busy: false, queue: 0 });
    expect(idleScript.registrations[0]).not.toHaveProperty("busy_since");
  });
});
