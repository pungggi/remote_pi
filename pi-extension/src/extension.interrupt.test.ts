import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { ext, resetExtensionState } from "./extension-state.js";
import * as indexModule from "./index.js";
import { MAX_STEERS_PER_RUN } from "./session/interrupt_policy.js";

const {
  default: extension,
  _connectForTest,
  _hasMeshNodeForTest,
  _preloadRuntimeForTest,
  _resetCwdLockForTest,
  _setDisposedForTest,
  _setPiForTest,
} = indexModule;

const main = await _preloadRuntimeForTest();

const N1 = "0195c000-0000-7000-8000-000000000001";
const N2 = "0195c000-0000-7000-8000-000000000002";
const N3 = "0195c000-0000-7000-8000-000000000003";
const N4 = "0195c000-0000-7000-8000-000000000004";
const N5 = "0195c000-0000-7000-8000-000000000005";

type AnyEvent = { type: string; [k: string]: unknown };
type EventHandler = (event: AnyEvent, ctx?: unknown) => unknown;

function captureEventHarness() {
  const handlers = new Map<string, EventHandler>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
  const pi = {
    on(event: string, handler: EventHandler) { handlers.set(event, handler); },
    registerCommand(name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      commands.set(name, spec);
    },
    registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
      tools.set(tool.name, tool);
    },
    registerShortcut: () => undefined,
    registerFlag: () => undefined,
    getFlag: () => undefined,
    registerMessageRenderer: () => undefined,
    events: { on: () => undefined, off: () => undefined },
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
  } as unknown as ExtensionAPI;
  (extension as ExtensionFactory)(pi);
  return {
    pi,
    sendMessage: pi.sendMessage as unknown as ReturnType<typeof vi.fn>,
    handler(name: string): EventHandler {
      const h = handlers.get(name);
      if (!h) throw new Error(`missing handler ${name}`);
      return h;
    },
    command(name: string) {
      const c = commands.get(name);
      if (!c) throw new Error(`missing command ${name}`);
      return c.handler;
    },
    tool(name: string) {
      const t = tools.get(name);
      if (!t) throw new Error(`missing tool ${name}`);
      return t;
    },
  };
}

const prevHome = process.env["REMOTE_PI_HOME"];
const prevInterrupt = process.env["REMOTE_PI_INTERRUPT"];
let testHome: string;
const shutdowns: Array<() => Promise<void>> = [];

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "remote-pi-int-ext-"));
  process.env["REMOTE_PI_HOME"] = testHome;
  delete process.env["REMOTE_PI_INTERRUPT"];
  resetExtensionState();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of shutdowns.splice(0).reverse()) await fn().catch(() => undefined);
  _resetCwdLockForTest();
  _setPiForTest(null);
  _setDisposedForTest(false);
  resetExtensionState();
  if (prevHome === undefined) delete process.env["REMOTE_PI_HOME"];
  else process.env["REMOTE_PI_HOME"] = prevHome;
  if (prevInterrupt === undefined) delete process.env["REMOTE_PI_INTERRUPT"];
  else process.env["REMOTE_PI_INTERRUPT"] = prevInterrupt;
  rmSync(testHome, { recursive: true, force: true });
});

describe("interrupt with priority — extension integration (plan/183)", () => {
  test("busy enabled session steers urgent message, notifies UI, and sends $rp_steered receipt", async () => {
    const h = captureEventHarness();
    const notify = vi.fn();
    const ctx = { isIdle: () => false, ui: { notify }, cwd: testHome };
    shutdowns.push(async () => { await h.handler("session_shutdown")({ type: "session_shutdown" }); });

    h.handler("session_start")({ type: "session_start" }, ctx);
    h.handler("agent_start")({ type: "agent_start" }, ctx);
    main._activateMeshDeliveryOwnerForTest(h.pi, ctx);

    const meshSend = vi.fn().mockResolvedValue(undefined);
    ext.meshNode = { send: meshSend, updateMeta: vi.fn() } as never;
    ext.lastEventCtx = ctx as never;

    main._deliverMeshMessageToAgentForTest({
      id: N1,
      from: "/work/repo@orchestrator",
      re: null,
      body: { task: "stop and fix tests", $rp_interrupt: true },
    });

    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "remote-pi:mesh-message",
        content: expect.stringContaining("(id=" + N1 + ")"),
        display: true,
      }),
      { deliverAs: "steer", triggerTurn: true },
    );
    expect(ext.meshDelivery.find(h.pi)?.depth()).toBe(0);
    expect(notify).toHaveBeenCalledWith(
      '[remote-pi] Priority message from "/work/repo@orchestrator"',
      "info",
    );
    expect(meshSend).toHaveBeenCalledWith(
      "/work/repo@orchestrator",
      { $rp_steered: N1 },
      null,
    );
  });

  test("a context whose ui getter throws still sends the $rp_steered receipt", async () => {
    const h = captureEventHarness();
    const ctx = { isIdle: () => false, ui: { notify: vi.fn() }, cwd: testHome };
    shutdowns.push(async () => { await h.handler("session_shutdown")({ type: "session_shutdown" }); });

    h.handler("session_start")({ type: "session_start" }, ctx);
    h.handler("agent_start")({ type: "agent_start" }, ctx);
    main._activateMeshDeliveryOwnerForTest(h.pi, ctx);

    const staleCtx = {
      get ui() {
        throw new Error("stale session ui");
      },
    };
    ext.lastEventCtx = staleCtx as never;
    ext.lastCtx = staleCtx as never;

    const meshSend = vi.fn().mockResolvedValue(undefined);
    ext.meshNode = { send: meshSend, updateMeta: vi.fn() } as never;

    main._deliverMeshMessageToAgentForTest({
      id: N1,
      from: "/work/repo@orchestrator",
      re: null,
      body: { task: "urgent", $rp_interrupt: true },
    });

    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(meshSend).toHaveBeenCalledWith("/work/repo@orchestrator", { $rp_steered: N1 }, null);
  });

  test("interrupts off, non-interrupt body, zero budget, and idle session take the ordinary FIFO path", async () => {
    vi.useFakeTimers();
    const h = captureEventHarness();
    let idle = false;
    const notify = vi.fn();
    const ctx = { isIdle: () => idle, ui: { notify }, cwd: testHome };
    shutdowns.push(async () => { await h.handler("session_shutdown")({ type: "session_shutdown" }); });

    h.handler("session_start")({ type: "session_start" }, ctx);
    h.handler("agent_start")({ type: "agent_start" }, ctx);
    main._activateMeshDeliveryOwnerForTest(h.pi, ctx);

    const meshSend = vi.fn().mockResolvedValue(undefined);
    ext.meshNode = { send: meshSend, updateMeta: vi.fn() } as never;

    // 1. Interrupts switched off via command.
    await main.dispatchRootCommand("interrupt off", ctx as never);
    main._deliverMeshMessageToAgentForTest({
      id: N1,
      from: "/work/repo@b",
      re: null,
      body: { msg: "off", $rp_interrupt: true },
    });
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(meshSend).not.toHaveBeenCalled();
    expect(ext.meshDelivery.find(h.pi)?.depth()).toBe(1);

    // 2. Older-style body (no $rp_interrupt: true) with interrupts back on.
    await main.dispatchRootCommand("interrupt on", ctx as never);
    main._deliverMeshMessageToAgentForTest({
      id: N2,
      from: "/work/repo@b",
      re: null,
      body: { msg: "ordinary" },
    });
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(ext.meshDelivery.find(h.pi)?.depth()).toBe(2);

    // 3. Budget of zero (after 3 steered messages in this run) -> 4th goes to FIFO.
    for (const id of [N3, N4, N5]) {
      main._deliverMeshMessageToAgentForTest({
        id,
        from: "/work/repo@b",
        re: null,
        body: { msg: id, $rp_interrupt: true },
      });
    }
    expect(h.sendMessage).toHaveBeenCalledTimes(MAX_STEERS_PER_RUN);
    expect(meshSend).toHaveBeenCalledTimes(MAX_STEERS_PER_RUN);

    const N6 = "0195c000-0000-7000-8000-000000000006";
    main._deliverMeshMessageToAgentForTest({
      id: N6,
      from: "/work/repo@b",
      re: null,
      body: { msg: "fourth", $rp_interrupt: true },
    });
    expect(h.sendMessage).toHaveBeenCalledTimes(MAX_STEERS_PER_RUN);
    expect(meshSend).toHaveBeenCalledTimes(MAX_STEERS_PER_RUN);
    expect(ext.meshDelivery.find(h.pi)?.depth()).toBe(3);

    // 4. Idle session -> ordinary drain path, no steered receipt.
    h.handler("agent_end")({ type: "agent_end" }, ctx);
    idle = true;
    await vi.advanceTimersByTimeAsync(10);
    // Confirm the wake (or let the wake window settle) so the next idle arrival drains right away.
    await vi.advanceTimersByTimeAsync(1_000);
    h.sendMessage.mockClear();
    meshSend.mockClear();

    const N7 = "0195c000-0000-7000-8000-000000000007";
    main._deliverMeshMessageToAgentForTest({
      id: N7,
      from: "/work/repo@b",
      re: null,
      body: { msg: "idle-urgent", $rp_interrupt: true },
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    // Ordinary drain appends with triggerTurn: false + followUp wake; never steer, never receipt.
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ customType: "remote-pi:mesh-message", content: expect.stringContaining(N7) }),
      { triggerTurn: false },
    );
    expect(h.sendMessage).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ deliverAs: "steer" }),
    );
    expect(meshSend).not.toHaveBeenCalled();
  });

  test("inbound $rp_steered receipt never reaches agent or delegation tracker and surfaces in notice + peek", async () => {
    vi.useFakeTimers();
    const h = captureEventHarness();
    const ctx = { isIdle: () => true, ui: { notify: vi.fn() }, cwd: testHome };
    shutdowns.push(async () => { await h.handler("session_shutdown")({ type: "session_shutdown" }); });

    h.handler("session_start")({ type: "session_start" }, ctx);
    main._activateMeshDeliveryOwnerForTest(h.pi, ctx);

    const token = ext.delegations.beginSend({
      to: "/work/repo@worker",
      body: { task: "urgent", $rp_interrupt: true },
      source: "agent_send",
    });
    ext.delegations.settleSend(token, { ok: true, id: N1, status: "received" });

    vi.setSystemTime(500_000);
    main._deliverMeshMessageToAgentForTest({
      id: N2,
      from: "/work/repo@worker",
      re: N1, // even if a non-conforming peer sets `re`, it is still only a receipt
      body: { $rp_steered: N1 },
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(ext.delegations.list()[0]).toMatchObject({ id: N1, status: "delivered", replyCount: 0 });
    expect(ext.seenReceipts.listSteered(500_000)).toEqual([
      { id: N1, steeredBy: "/work/repo@worker", steeredAt: 500_000, ageMs: 0 },
    ]);

    const ctxResult = h.handler("context")({ type: "context", messages: [{ role: "user", content: "hi" }] }) as {
      messages: Array<{ content?: string }>;
    };
    expect(ctxResult.messages.at(-1)?.content).toBe(
      "[remote-pi inbox] No mesh message is waiting. " +
        "Steered into its recipient: 1 of your urgent messages (mesh_inbox({ action: \"peek\" }) shows which).",
    );

    ext.meshNode = { send: vi.fn(), peer: () => ({ send: vi.fn() }) } as never;
    const peekRes = await h.tool("mesh_inbox").execute("tc", { action: "peek" }, undefined, undefined, {} as never) as {
      content: Array<{ text: string }>;
    };
    expect(peekRes.content[0]?.text).toContain("Steered receipts for your sends (oldest first):");
    expect(peekRes.content[0]?.text).toContain(`- ${N1} steered into /work/repo@worker`);
    expect(ext.seenReceipts.unreadCount()).toBe(0);
  });

  test("dispatcher handles interrupt, interrupt on, interrupt off, reads REMOTE_PI_INTERRUPT=off on join, and publishes toggle at once", async () => {
    const h = captureEventHarness();
    const notify = vi.fn();
    const ctx = { ui: { notify }, cwd: join(testHome, "proj") };

    // Dispatcher covers status, off, on, and invalid usage.
    await main.dispatchRootCommand("interrupt", ctx as never);
    expect(notify).toHaveBeenLastCalledWith("[remote-pi] Priority interrupts: on", "info");

    await main.dispatchRootCommand("interrupt off", ctx as never);
    expect(ext.interruptEnabled).toBe(false);
    expect(notify).toHaveBeenLastCalledWith("[remote-pi] Priority interrupts: off", "info");

    await main.dispatchRootCommand("interrupt on", ctx as never);
    expect(ext.interruptEnabled).toBe(true);
    expect(notify).toHaveBeenLastCalledWith("[remote-pi] Priority interrupts: on", "info");

    // Nested command route works too.
    await h.command("remote-pi interrupt")("status", ctx);
    expect(notify).toHaveBeenLastCalledWith("[remote-pi] Priority interrupts: on", "info");

    // Joining session reads REMOTE_PI_INTERRUPT=off and publishes interrupt: false without touching real broker pipe.
    const meshNodeModule = await import("./session/mesh_node.js");
    const connectSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "connect").mockResolvedValue("proj");
    const updateMetaSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "updateMeta").mockImplementation(() => undefined);
    const closeSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "close").mockResolvedValue(undefined);
    const requestSpy = vi.spyOn(meshNodeModule.MeshNode.prototype, "request").mockResolvedValue({
      from: "broker",
      to: "proj",
      id: N1,
      re: null,
      body: { peers: [] },
    });

    resetExtensionState();
    process.env["REMOTE_PI_INTERRUPT"] = "off";
    _setPiForTest(h.pi);
    try {
      await _connectForTest(ctx);
      shutdowns.push(async () => {
        await main.dispatchRootCommand("stop", ctx as never);
      });
      expect(_hasMeshNodeForTest()).toBe(true);
      expect(ext.interruptEnabled).toBe(false);
      // Initial join registers and re-syncs with interrupt: false.
      const peerOpts = (ext.meshNode!.peer() as unknown as { opts: { interrupt?: boolean } }).opts;
      expect(peerOpts.interrupt).toBe(false);
      expect(updateMetaSpy).toHaveBeenCalledWith(expect.objectContaining({ interrupt: false }));

      // Toggling while joined publishes the new presence immediately.
      updateMetaSpy.mockClear();
      await main.dispatchRootCommand("interrupt on", ctx as never);
      expect(ext.interruptEnabled).toBe(true);
      expect(updateMetaSpy).toHaveBeenCalledWith({ interrupt: true });
      expect(notify).toHaveBeenLastCalledWith(
        "[remote-pi] Priority interrupts: on (published to mesh)",
        "info",
      );
    } finally {
      connectSpy.mockRestore();
      updateMetaSpy.mockRestore();
      closeSpy.mockRestore();
      requestSpy.mockRestore();
    }
  });
});
