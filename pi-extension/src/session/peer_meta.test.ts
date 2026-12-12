import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionPeer } from "./peer.js";
import type { PeerInfo } from "./broker.js";
import type { Envelope } from "./envelope.js";
import { usesNamedPipe } from "./ipc.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* best-effort */ }
  }
});

function makeSockPath(tag: string): string {
  if (usesNamedPipe()) {
    return `\\\\.\\pipe\\remote-pi-test-meta-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  }
  const dir = mkdtempSync(join(tmpdir(), `pi-meta-${tag}-`));
  cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }); });
  return join(dir, "broker.sock");
}

describe("plan/180 peer metadata (kind / busy / model) + peer_updated", () => {
  test("register carries kind/busy/model into peers_detailed and peer_joined", async () => {
    const sockPath = makeSockPath("reg");
    const cwdA = process.platform === "win32" ? "C:\\test\\orch" : "/tmp/orch";
    const cwdB = process.platform === "win32" ? "C:\\test\\worker" : "/tmp/worker";

    const orch = new SessionPeer({
      sockPath,
      name: "orch",
      cwd: cwdA,
      kind: "interactive",
      busy: false,
      model: "zai/glm-5.4",
    });
    cleanups.push(() => orch.leave());
    await orch.start();

    const joinedEvents: Envelope[] = [];
    orch.onMessage((env) => {
      if (env.from === "broker") joinedEvents.push(env);
    });

    const worker = new SessionPeer({
      sockPath,
      name: "worker",
      cwd: cwdB,
      kind: "headless",
      busy: true,
      model: "anthropic/claude-opus-4-7",
    });
    cleanups.push(() => worker.leave());
    await worker.start();

    // Wait briefly for peer_joined broadcast to land on orch
    await new Promise((r) => setTimeout(r, 40));

    const joined = joinedEvents.find(
      (e) => (e.body as { type?: string } | null)?.type === "peer_joined",
    );
    expect(joined?.body).toMatchObject({
      type: "peer_joined",
      address: worker.address(),
      kind: "headless",
      busy: true,
      model: "anthropic/claude-opus-4-7",
    });

    const reply = await orch.request("broker", { type: "list_peers" }, 2000);
    const detailed = (reply.body as { peers_detailed?: PeerInfo[] }).peers_detailed ?? [];
    const byAddr = new Map(detailed.map((p) => [p.address, p]));

    expect(byAddr.get(orch.address())).toMatchObject({
      kind: "interactive",
      busy: false,
      model: "zai/glm-5.4",
    });
    expect(byAddr.get(worker.address())).toMatchObject({
      kind: "headless",
      busy: true,
      model: "anthropic/claude-opus-4-7",
    });
  });

  test("updateMeta emits peer_updated on change only and never gates reliable delivery", async () => {
    const sockPath = makeSockPath("upd");
    const cwdA = process.platform === "win32" ? "C:\\test\\a" : "/tmp/a";
    const cwdB = process.platform === "win32" ? "C:\\test\\b" : "/tmp/b";

    const orch = new SessionPeer({ sockPath, name: "orch", cwd: cwdA, kind: "interactive", busy: false });
    cleanups.push(() => orch.leave());
    await orch.start();

    const worker = new SessionPeer({ sockPath, name: "worker", cwd: cwdB, kind: "headless", busy: false });
    cleanups.push(() => worker.leave());
    await worker.start();

    const updates: Array<Record<string, unknown>> = [];
    orch.onMessage((env) => {
      const b = env.body as Record<string, unknown> | null;
      if (env.from === "broker" && b?.["type"] === "peer_updated") updates.push(b);
    });

    // Duplicate no-op should NOT emit peer_updated
    worker.updateMeta({ busy: false });
    // Real transition -> emits peer_updated
    worker.updateMeta({ busy: true, model: "zai/glm-5.4" });
    // Repeated identical values -> no second event
    worker.updateMeta({ busy: true, model: "zai/glm-5.4" });

    await new Promise((r) => setTimeout(r, 60));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      type: "peer_updated",
      address: worker.address(),
      kind: "headless",
      busy: true,
      model: "zai/glm-5.4",
    });

    // Reliable delivery (plan/34): busy worker STILL receives unicast messages!
    const receivedOnWorker: Envelope[] = [];
    worker.onMessage((env) => {
      if (env.from !== "broker") receivedOnWorker.push(env);
    });
    const ack = await orch.sendWithAck(worker.address(), { task: "still delivered" }, null, 2000);
    expect(ack.status).toBe("received");
    await new Promise((r) => setTimeout(r, 30));
    expect(receivedOnWorker).toHaveLength(1);

    // Clearing model + flipping busy back to false
    worker.updateMeta({ busy: false, model: null });
    await new Promise((r) => setTimeout(r, 60));
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({
      type: "peer_updated",
      address: worker.address(),
      busy: false,
    });
    expect(updates[1]?.["model"]).toBeUndefined();
  });

  test("legacy peers without metadata coexist cleanly with metadata-aware peers", async () => {
    const sockPath = makeSockPath("legacy");
    const cwdA = process.platform === "win32" ? "C:\\test\\new" : "/tmp/new";
    const cwdB = process.platform === "win32" ? "C:\\test\\old" : "/tmp/old";

    const modern = new SessionPeer({ sockPath, name: "modern", cwd: cwdA, kind: "interactive" });
    cleanups.push(() => modern.leave());
    await modern.start();

    const legacy = new SessionPeer({ sockPath, name: "legacy", cwd: cwdB });
    cleanups.push(() => legacy.leave());
    await legacy.start();

    const reply = await modern.request("broker", { type: "list_peers" }, 2000);
    const detailed = (reply.body as { peers_detailed?: PeerInfo[] }).peers_detailed ?? [];
    const legacyEntry = detailed.find((p) => p.address === legacy.address());
    expect(legacyEntry).toEqual({
      cwd: cwdB,
      name: "legacy",
      address: legacy.address(),
    });
  });
});
