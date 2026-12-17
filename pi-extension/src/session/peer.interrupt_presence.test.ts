import { afterEach, describe, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generateEd25519Keypair } from "../pairing/crypto.js";
import type { MeshTopologySnapshot } from "../mesh/siblings.js";
import { describeReceived, rawPresence } from "./ack_state.js";
import { Broker, type PeerInfo } from "./broker.js";
import { BrokerRemote } from "./broker_remote.js";
import { envelope, serialize, uuidv7, type Envelope } from "./envelope.js";
import { ipcAddress } from "./ipc.js";
import { SessionPeer, type AckResult } from "./peer.js";
import { isBoundedPeerInfo } from "./peer_limits.js";

async function listen(server: Server, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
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
  const dir = mkdtempSync(join(tmpdir(), `pi-intp-${tag}-`));
  cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }); });
  return { dir, path: ipcAddress(`intp-${tag}-${basename(dir)}`, join(dir, "broker.sock")) };
}

async function rosterOf(asker: SessionPeer): Promise<PeerInfo[]> {
  const reply = await asker.request("broker", { type: "list_peers" }, 2_000);
  return (reply.body as { peers_detailed?: PeerInfo[] }).peers_detailed ?? [];
}

describe("interrupt presence end-to-end (plan/183)", () => {
  test("register handshake, updateMeta, list_peers, localPeerInfos, and ACK carry interrupt; broker drops non-booleans", async () => {
    const { dir, path } = sockPathFor("broker");
    const server = createServer();
    const broker = new Broker({ server });
    await listen(server, path);
    cleanups.push(async () => { await broker.close(); });

    const sender = new SessionPeer({ sockPath: path, name: "sender", cwd: dir, interrupt: true });
    const target = new SessionPeer({ sockPath: path, name: "target", cwd: dir, busy: true, interrupt: false });
    cleanups.push(async () => { await sender.leave(); await target.leave(); });
    await sender.start();
    await target.start();

    expect(broker.localPeerInfos().find((p) => p.address === target.address())?.interrupt).toBe(false);
    expect((await rosterOf(sender)).find((p) => p.address === target.address())?.interrupt).toBe(false);

    const ackOff = await sender.sendWithAck(target.address(), { $rp_interrupt: true }, null, 2_000);
    expect(ackOff).toMatchObject<Partial<AckResult>>({ status: "received", busy: true, interrupt: false });

    target.updateMeta({ interrupt: true });
    await waitFor("interrupt=true in roster", async () => {
      const info = (await rosterOf(sender)).find((p) => p.address === target.address());
      return info?.interrupt === true;
    });
    expect(broker.localPeerInfos().find((p) => p.address === target.address())?.interrupt).toBe(true);

    const ackOn = await sender.sendWithAck(target.address(), { $rp_interrupt: true }, null, 2_000);
    expect(ackOn).toMatchObject<Partial<AckResult>>({ status: "received", busy: true, interrupt: true });

    // Non-boolean interrupt on register or peer_meta is ignored by the broker.
    const rawSocket: Socket = connect(path);
    cleanups.push(async () => { rawSocket.destroy(); });
    await new Promise<void>((resolve, reject) => { rawSocket.once("connect", resolve); rawSocket.once("error", reject); });
    const rawAddress = await new Promise<string>((resolve) => {
      rawSocket.once("data", (chunk) => {
        resolve((JSON.parse(String(chunk).split("\n")[0]!) as { address_assigned: string }).address_assigned);
      });
      rawSocket.write(JSON.stringify({ type: "register", name: "raw", cwd: dir, interrupt: "yes" }) + "\n");
    });
    rawSocket.write(serialize(envelope(rawAddress, "broker", { type: "peer_meta", interrupt: 1 })));
    await delay(50);

    const rawInfo = (await rosterOf(sender)).find((p) => p.address === rawAddress);
    expect(rawInfo).toBeDefined();
    expect(rawInfo).not.toHaveProperty("interrupt");
    const ackRaw = await sender.sendWithAck(rawAddress, "hi", null, 2_000);
    expect(ackRaw).not.toHaveProperty("interrupt");
  });

  test("isBoundedPeerInfo accepts boolean interrupt and rejects non-boolean", () => {
    const base = { cwd: "/w", name: "n", address: "/w@n" };
    expect(isBoundedPeerInfo({ ...base, interrupt: true })).toBe(true);
    expect(isBoundedPeerInfo({ ...base, interrupt: false })).toBe(true);
    expect(isBoundedPeerInfo({ ...base, interrupt: "true" })).toBe(false);
    expect(isBoundedPeerInfo({ ...base, interrupt: 1 })).toBe(false);
    expect(isBoundedPeerInfo({ ...base, interrupt: null })).toBe(false);
  });

  test("cross-PC inventory push (BrokerRemote) and ACK carry interrupt", () => {
    const keyA = generateEd25519Keypair().publicKey;
    const keyB = generateEd25519Keypair().publicKey;
    const pcA = Buffer.from(keyA).toString("base64");
    const pcB = Buffer.from(keyB).toString("base64");

    class FakePi extends EventEmitter {
      sent: Array<{ toPc: string; env: Envelope }> = [];
      sendEnvelopeToPi(toPc: string, env: Envelope) { this.sent.push({ toPc, env }); }
    }
    const fakePi = new FakePi();
    const localInfos: PeerInfo[] = [
      { cwd: "/repo", name: "a", address: "/repo@a", busy: true, interrupt: false },
    ];
    const broker = {
      setRemoteRouter: vi.fn(),
      clearRemoteRouter: vi.fn(),
      injectFromRemote: vi.fn(() => "received" as const),
      localPeerInfos: vi.fn(() => localInfos),
      localPeerPresence: vi.fn(() => ({ busy: true, interrupt: false })),
    };
    const topology: MeshTopologySnapshot = {
      self: { pcLabel: "casa", pcPubkey: pcA, legacyPcLabel: "casa" },
      siblings: [{ pcLabel: "trab", pcPubkey: pcB, legacyPcLabel: "trab" }],
    };

    const br = new BrokerRemote({ broker: broker as never, pi: fakePi as never, topology });
    const push = fakePi.sent.find((s) => (s.env.body as { type?: string }).type === "peers_update");
    expect((push?.env.body as { peers_detailed?: PeerInfo[] }).peers_detailed).toEqual([
      { cwd: "/repo", name: "a", address: "/repo@a", busy: true, interrupt: false },
    ]);

    fakePi.emit(
      "envelope",
      envelope("trab:_broker_remote", "casa:_broker_remote", {
        type: "peers_update",
        peers: ["/other@b"],
        peers_detailed: [{ cwd: "/other", name: "b", address: "/other@b", busy: false, interrupt: true }],
      }),
      pcB,
    );
    expect(br.listRemotePeerInfos()).toEqual([
      { pc: "trab", cwd: "/other", name: "b", address: "trab:/other@b", busy: false, interrupt: true },
    ]);

    // Cross-PC received ACK carries interrupt.
    fakePi.sent.length = 0;
    fakePi.emit("envelope", envelope("trab:/other@b", "casa:/repo@a", { $rp_interrupt: true }), pcB);
    const ack = fakePi.sent.find((s) => (s.env.body as { type?: string }).type === "ack");
    expect(ack?.env.body).toMatchObject({ type: "ack", status: "received", busy: true, interrupt: false });
  });

  test("ACK text and rawPresence implement decision 9 for true, false, and absent", () => {
    const BARE = 'Delivered to "backend" — handed to the peer\'s inbox; a busy Pi peer reads it when its current turn ends.';
    const DELIVERED = 'Delivered to "backend"';

    expect(rawPresence({ busy: true, queue: 2, interrupt: true })).toBe(" [busy=true queue=2 interrupt=true]");
    expect(rawPresence({ interrupt: false })).toBe(" [interrupt=false]");
    expect(rawPresence({ interrupt: "no" as unknown as boolean })).toBe("");

    // interrupt send + ACK interrupt=true: normal text + interrupt=true in tail.
    expect(describeReceived({ busy: true, queue: 1, interrupt: true }, DELIVERED, BARE, 0, true)).toBe(
      'Delivered to "backend" — peer busy, 1 queued ahead of yours. [busy=true queue=1 interrupt=true]',
    );

    // interrupt send + ACK interrupt=false: explains interrupts off + interrupt=false in tail.
    expect(describeReceived({ busy: true, queue: 1, interrupt: false }, DELIVERED, BARE, 0, true)).toBe(
      'Delivered to "backend" — peer busy, 1 queued ahead of yours. Target has interrupts off; message waits as an ordinary one. [busy=true queue=1 interrupt=false]',
    );
    expect(describeReceived({ interrupt: false }, DELIVERED, BARE, 0, true)).toBe(
      `${BARE} (busy state unknown) Target has interrupts off; message waits as an ordinary one. [interrupt=false]`,
    );

    // interrupt send + ACK interrupt absent: unknown, NEVER treated as off.
    expect(describeReceived({ busy: true, queue: 1 }, DELIVERED, BARE, 0, true)).toBe(
      'Delivered to "backend" — peer busy, 1 queued ahead of yours. [busy=true queue=1]',
    );

    // ordinary send + ACK interrupt=false: no interrupts-off warning, still keeps raw tail.
    expect(describeReceived({ busy: true, queue: 0, interrupt: false }, DELIVERED, BARE, 0, false)).toBe(
      'Delivered to "backend" — peer busy, nothing queued ahead of yours. [busy=true queue=0 interrupt=false]',
    );
  });

  test("SessionPeer against scripted broker parses interrupt from ACK and sends it in register/updateMeta", async () => {
    const { path } = sockPathFor("script");
    const metaFrames: Array<Record<string, unknown>> = [];
    const registrations: Array<Record<string, unknown>> = [];
    let ackFields: Record<string, unknown> = {};
    const server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += String(chunk);
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          buf = buf.slice(nl + 1);
          if (msg["type"] === "register") {
            registrations.push(msg);
            socket.write(JSON.stringify({
              type: "register_ack",
              address_assigned: `/s@${String(msg["name"])}`,
              name_assigned: String(msg["name"]),
            }) + "\n");
          } else if (msg["to"] === "broker" && (msg["body"] as Record<string, unknown>)?.["type"] === "peer_meta") {
            metaFrames.push(msg["body"] as Record<string, unknown>);
          } else {
            socket.write(serialize({
              from: "broker",
              to: String(msg["from"]),
              id: uuidv7(),
              re: String(msg["id"]),
              body: { type: "ack", status: "received", target: String(msg["to"]), ...ackFields },
            }));
          }
        }
      });
    });
    await listen(server, path);
    cleanups.push(async () => { await new Promise<void>((r) => server.close(() => r())); });

    const peer = new SessionPeer({ sockPath: path, name: "p", cwd: "/s", interrupt: true });
    cleanups.push(async () => { await peer.leave(); });
    await peer.start();

    expect(registrations[0]).toMatchObject({ interrupt: true });
    peer.updateMeta({ interrupt: true }); // no-op
    peer.updateMeta({ interrupt: false });
    await waitFor("meta frame", () => metaFrames.length === 1);
    expect(metaFrames).toEqual([{ type: "peer_meta", interrupt: false }]);

    ackFields = { interrupt: false };
    expect(await peer.sendWithAck("/t@x", "m", null, 1_000)).toMatchObject({ interrupt: false });
    ackFields = { interrupt: "bad" };
    expect(await peer.sendWithAck("/t@x", "m", null, 1_000)).not.toHaveProperty("interrupt");
  });
});
