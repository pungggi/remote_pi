import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Broker } from "./broker.js";
import type { Envelope } from "./envelope.js";
import { formatInboxNotice, formatPeek, formatReceiptNotice } from "./inbox_text.js";
import { registerInboxTools } from "./inbox_tools.js";
import { ipcAddress } from "./ipc.js";
import { MeshDeliveryRegistry } from "./mesh_delivery.js";
import { SessionPeer } from "./peer.js";
import { SeenReceipts } from "./receipts.js";

const ID_1 = "0195a000-0000-7000-8000-0000000000b1";
const ID_2 = "0195a000-0000-7000-8000-0000000000b2";

describe("Steered receipts in SeenReceipts & formatting (plan/183)", () => {
  test("records, deduplicates, bounds, lists oldest first, and retires with turn/peek", () => {
    const receipts = new SeenReceipts(2);
    expect(receipts.recordSteered(ID_1, "/w@target-a", 1_000)).toBe(true);
    expect(receipts.recordSteered(ID_1, "/w@target-a", 2_000)).toBe(false);
    expect(receipts.recordSteered(ID_1, "/w@target-b", 3_000)).toBe(true);
    expect(receipts.unreadSteeredCount()).toBe(2);
    expect(receipts.unreadSteeredMessageCount()).toBe(1);

    expect(receipts.listSteered(10_000)).toEqual([
      { id: ID_1, steeredBy: "/w@target-a", steeredAt: 1_000, ageMs: 9_000 },
      { id: ID_1, steeredBy: "/w@target-b", steeredAt: 3_000, ageMs: 7_000 },
    ]);

    // Bound of 2 evicts oldest steered entry without touching seen entries.
    receipts.record(ID_2, "/w@reader", 4_000);
    expect(receipts.recordSteered(ID_2, "/w@target-a", 5_000)).toBe(true);
    expect(receipts.listSteered(10_000).map((r) => `${r.id}:${r.steeredBy}`)).toEqual([
      `${ID_1}:/w@target-b`,
      `${ID_2}:/w@target-a`,
    ]);
    expect(receipts.list(10_000)).toHaveLength(1);

    receipts.markShown();
    expect(receipts.settleTurn()).toBe(3);
    expect(receipts.unreadCount()).toBe(0);
    expect(receipts.unreadSteeredCount()).toBe(0);

    receipts.clear();
    expect(receipts.listSteered()).toEqual([]);
  });

  test("notice and a mesh_inbox peek show steered receipts next to seen receipts", async () => {
    const receipts = new SeenReceipts();
    receipts.record(ID_1, "/w@reader", 1_000);
    receipts.recordSteered(ID_2, "/w@worker", 2_000);

    expect(formatReceiptNotice(1, 1)).toBe(
      "[remote-pi inbox] No mesh message is waiting. " +
        "Seen by its recipient: 1 of your messages (mesh_inbox({ action: \"peek\" }) shows which). " +
        "Steered into its recipient: 1 of your urgent messages (mesh_inbox({ action: \"peek\" }) shows which).",
    );

    const notice = formatInboxNotice(
      {
        count: 1,
        oldestAgeMs: 5_000,
        items: [{ id: "m-1", from: "/w@a", re: null, ageMs: 5_000, preview: "hi" }],
      },
      0,
      2,
    );
    expect(notice).toContain("Steered into their recipients: 2 of your urgent messages (mesh_inbox({ action: \"peek\" }) shows which).");

    const peekText = formatPeek([], 0, receipts.list(62_000), receipts.listSteered(62_000));
    expect(peekText).toContain(`- ${ID_1} read by /w@reader`);
    expect(peekText).toContain("Steered receipts for your sends (oldest first):");
    expect(peekText).toContain(`- ${ID_2} steered into /w@worker 1 min ago`);

    const tools = new Map<string, ToolDefinition>();
    const pi = { registerTool: (t: ToolDefinition) => { tools.set(t.name, t); } } as unknown as ExtensionAPI;
    const registry = new MeshDeliveryRegistry();
    const controller = registry.for(pi);
    const peer = { send: vi.fn(), name: () => "me", address: () => "/w@me" } as unknown as SessionPeer;
    registerInboxTools(pi, { getController: () => controller, getPeer: () => peer, receipts });

    const res = await tools.get("mesh_inbox")!.execute("tc", { action: "peek" } as never, undefined, undefined, {} as never);
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain("Steered receipts for your sends (oldest first):");
    expect(text).toContain(`- ${ID_2} steered into /w@worker`);
    expect(res.details).toMatchObject({
      seen: [expect.objectContaining({ id: ID_1 })],
      steered: [expect.objectContaining({ id: ID_2, steeredBy: "/w@worker" })],
    });
    expect(receipts.unreadCount()).toBe(0);
    registry.disposeAll();
  });
});

describe("SessionPeer: steered receipts on a real broker (plan/183)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  test("steered receipts reach handlers and never resolve pending request()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-peer-steered-"));
    const path = ipcAddress(`peer-steered-${basename(dir)}`, join(dir, "broker.sock"));
    const server = createServer();
    const broker = new Broker({ server });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => { server.off("error", reject); resolve(); });
    });
    const sender = new SessionPeer({ sockPath: path, name: "sender", cwd: dir });
    const target = new SessionPeer({ sockPath: path, name: "target", cwd: dir });
    cleanups.push(async () => {
      await sender.leave().catch(() => undefined);
      await target.leave().catch(() => undefined);
      await broker.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const atSender: Envelope[] = [];
    sender.onMessage((env) => { atSender.push(env); });
    let setsRe = false;
    target.onMessage((env) => {
      void target.send(sender.address(), { $rp_steered: env.id }, setsRe ? env.id : null);
    });

    await sender.start();
    await target.start();

    for (const variant of [false, true]) {
      setsRe = variant;
      const outcome = await sender.request(target.address(), { q: "urgent", $rp_interrupt: true }, 300).then(
        () => "resolved",
        () => "rejected",
      );
      expect(outcome).toBe("rejected");
    }

    const fromPeers = () => atSender.filter((env) => env.from !== "broker" && !env.from.endsWith(":broker"));
    const deadline = Date.now() + 2_000;
    while (fromPeers().length < 2 && Date.now() < deadline) await delay(10);
    expect(fromPeers()).toHaveLength(2);
    for (const receipt of fromPeers()) {
      expect((receipt.body as { $rp_steered?: unknown }).$rp_steered).toMatch(/^[0-9a-f-]{36}$/);
      expect(receipt.from).toBe(target.address());
    }
  });
});
