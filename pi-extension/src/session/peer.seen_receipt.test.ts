/**
 * Plan/182 — `seen` receipts on a real broker.
 *
 * A receipt acknowledges early reading and is not the reply. A message sent
 * with `request()` (the legacy `agent_request` tool) still has a pending
 * request when the receipt arrives, so the receipt must reach the message
 * handlers without resolving that request. Conforming receipts carry
 * `re: null`; one that sets `re` anyway must not be taken for the reply either.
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

  test("seen receipts reach the handlers and never resolve the pending request()", async () => {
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
    let setsRe = false;
    reader.onMessage((env) => {
      void reader.send(sender.address(), { $rp_seen: env.id }, setsRe ? env.id : null);
    });

    await sender.start();
    await reader.start();

    // Conforming shape (`re: null`), then one that carries `re` anyway.
    for (const variant of [false, true]) {
      setsRe = variant;
      const outcome = await sender.request(reader.address(), { q: `status? (${variant})` }, 400).then(
        () => "resolved",
        (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
      );
      expect(outcome).toContain("rejected");
    }

    // The extension's own handler drops broker system frames the same way.
    const fromPeers = () => atSender.filter((env) => env.from !== "broker" && !env.from.endsWith(":broker"));
    await waitFor("both receipts at the sender", () => fromPeers().length >= 2, 2_000);
    expect(fromPeers()).toHaveLength(2);
    for (const receipt of fromPeers()) {
      const id = (receipt.body as { $rp_seen?: unknown }).$rp_seen;
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(receipt.from).toBe(reader.address());
    }
    expect(fromPeers().map((receipt) => receipt.re)).toEqual([
      null,
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    ]);
  });
});
