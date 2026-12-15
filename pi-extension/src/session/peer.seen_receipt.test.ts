/**
 * Plan/182 — `seen` receipts on a real broker.
 *
 * A receipt carries `re` = the id of a message of ours. If that message was
 * sent with `request()` (the legacy `agent_request` tool), the id still has a
 * pending request. The receipt acknowledges early reading and is not the
 * reply, so it must reach the message handlers without resolving the request.
 */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Broker } from "./broker.js";
import { SessionPeer } from "./peer.js";
import type { Envelope } from "./envelope.js";
import { ipcAddress } from "./ipc.js";

async function listen(server: Server, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(10);
  }
}

describe("SessionPeer: seen receipts (plan/182)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  test("a seen receipt reaches the handlers and never resolves the pending request()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-peer-seen-"));
    const path = ipcAddress(`peer-seen-${basename(dir)}`, join(dir, "broker.sock"));
    const server = createServer();
    const broker = new Broker({ server });
    await listen(server, path);
    const sender = new SessionPeer({ sockPath: path, name: "sender", cwd: dir });
    const reader = new SessionPeer({ sockPath: path, name: "reader", cwd: dir });
    cleanups.push(async () => {
      await sender.leave().catch(() => undefined);
      await reader.leave().catch(() => undefined);
      await broker.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const atSender: Envelope[] = [];
    sender.onMessage((env) => { atSender.push(env); });
    // The reader answers every request with a receipt instead of a reply.
    reader.onMessage((env) => { void reader.send(sender.address(), { type: "seen" }, env.id); });

    await sender.start();
    await reader.start();

    const outcome = await sender.request(reader.address(), { q: "status?" }, 400).then(
      () => "resolved",
      (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
    );
    expect(outcome).toContain("rejected");

    // The extension's own handler drops broker system frames the same way.
    const fromPeers = () => atSender.filter((env) => env.from !== "broker" && !env.from.endsWith(":broker"));
    await waitFor("the receipt at the sender", () => fromPeers().length > 0, 2_000);
    expect(fromPeers()).toHaveLength(1);
    expect(fromPeers()[0]!.body).toEqual({ type: "seen" });
    expect(fromPeers()[0]!.from).toBe(reader.address());
    expect(fromPeers()[0]!.re).toMatch(/^[0-9a-f-]{36}$/);
  });
});
