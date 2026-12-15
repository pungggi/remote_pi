import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { SessionPeer } from "./peer.js";
import { MeshDeliveryRegistry, type MeshDeliveryController } from "./mesh_delivery.js";
import { SeenReceipts } from "./receipts.js";
import { registerInboxTools } from "./inbox_tools.js";
import { NOT_IN_SESSION } from "./tools.js";

const TOOL_CALL_ID = "tc_inbox";

function harness(options: { joined?: boolean; send?: unknown } = {}) {
  const tools = new Map<string, ToolDefinition>();
  const pi = { registerTool: (tool: ToolDefinition) => { tools.set(tool.name, tool); } };
  const sendMessage = vi.fn();
  const registry = new MeshDeliveryRegistry();
  const inboxPi = { sendMessage, sendUserMessage: () => undefined } as unknown as ExtensionAPI;
  const controller: MeshDeliveryController | null = registry.for(inboxPi);
  // Busy: the owner's turn is running, so nothing drains until the test says so.
  let idle = false;
  const ctx = { isIdle: () => idle };
  controller.captureContext(ctx);
  controller.agentStart(ctx);
  const send = vi.fn().mockImplementation(() => Promise.resolve());
  if (options.send !== undefined) send.mockImplementation(options.send);
  const peer = { send, name: () => "me", address: () => "/work/repo@me" } as unknown as SessionPeer;
  const receipts = new SeenReceipts();
  const log = vi.fn();
  registerInboxTools(pi as unknown as ExtensionAPI, {
    getController: () => (options.joined === false ? null : controller),
    getPeer: () => peer,
    receipts,
    log,
  });
  return {
    tools,
    controller,
    sendMessage,
    send,
    receipts,
    log,
    setIdle(value: boolean) { idle = value; },
    tool(name: "mesh_inbox_peek" | "mesh_inbox_take") {
      const tool = tools.get(name);
      if (!tool) throw new Error(`tool ${name} not registered`);
      return tool as ToolDefinition<Record<string, never>, unknown>;
    },
  };
}

type Harness = ReturnType<typeof harness>;

async function run(h: Harness, name: "mesh_inbox_peek" | "mesh_inbox_take", params: Record<string, unknown> = {}) {
  const result = await h.tool(name).execute(
    TOOL_CALL_ID,
    params as never,
    undefined,
    undefined,
    {} as never,
  ) as { content: Array<{ type: string; text?: string }>; details: Record<string, unknown> };
  return { text: result.content.map((part) => part.text ?? "").join("\n"), details: result.details };
}

const ORIG_ID = "0195a000-0000-7000-8000-0000000000a1";

function waiting(h: Harness, id: string, body: unknown = `body of ${id}`, from = "/work/repo@worker", re: string | null = null) {
  h.controller.deliver({ id, from, re, body });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("mesh_inbox_peek", () => {
  test("is registered with a parameterless schema", () => {
    const h = harness();
    const peek = h.tool("mesh_inbox_peek");
    expect(peek.parameters).toEqual({ type: "object", properties: {} });
    expect(peek.description).toContain("without reading them");
  });

  test("answers an empty inbox and changes nothing", async () => {
    const h = harness();
    const { text, details } = await run(h, "mesh_inbox_peek");
    expect(text).toBe("No mesh message is waiting behind this turn.\nSeen receipts for your sends: none.");
    expect(details).toEqual({ waiting: [], seen: [] });
    expect(h.controller.waiting()).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
  });

  test("lists waiting messages with id, sender, age and preview, and does not consume them", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const h = harness();
    waiting(h, ORIG_ID, "Can you check the build?");
    vi.setSystemTime(250_000);
    waiting(h, "0195a000-0000-7000-8000-0000000000a2", { answer: 42 }, "/work/repo@reviewer", ORIG_ID);

    const { text, details } = await run(h, "mesh_inbox_peek");
    expect(text.split("\n")).toEqual([
      "2 mesh messages waiting behind this turn:",
      `- id=${ORIG_ID} from=/work/repo@worker age=4 min`,
      '  "Can you check the build?"',
      "- id=0195a000-0000-7000-8000-0000000000a2 from=/work/repo@reviewer age=0 s (reply)",
      '  "{"answer":42}"',
      "Seen receipts for your sends: none.",
    ]);
    expect((details.waiting as unknown[]).length).toBe(2);
    // a peek is not a read: both still wait and nothing was sent
    expect(h.controller.waiting()?.count).toBe(2);
    expect(h.send).not.toHaveBeenCalled();
  });

  test("lists seen receipts and marks them read", async () => {
    const h = harness();
    h.receipts.record("our-1", "/work/repo@worker", 1_000);
    expect(h.receipts.unreadCount()).toBe(1);

    const { text, details } = await run(h, "mesh_inbox_peek");
    expect(text).toContain("- our-1 read by /work/repo@worker");
    expect(details.seen).toEqual([
      { id: "our-1", seenBy: "/work/repo@worker", seenAt: 1_000, ageMs: expect.any(Number) },
    ]);
    expect(h.receipts.unreadCount()).toBe(0);
  });

  test("refuses with the shared not-in-a-session text before a join", async () => {
    const h = harness({ joined: false });
    const { text, details } = await run(h, "mesh_inbox_peek");
    expect(text).toBe(NOT_IN_SESSION);
    expect(details).toEqual({ waiting: [], seen: [] });
  });
});

describe("mesh_inbox_take", () => {
  test("takes the oldest message, returns it in the delivered-message format, and sends one seen receipt", async () => {
    const h = harness();
    waiting(h, ORIG_ID, "Can you check the build?");
    waiting(h, "0195a000-0000-7000-8000-0000000000a2", "second");

    const { text, details } = await run(h, "mesh_inbox_take", {});
    expect(text).toContain(`[agent-network] message from "/work/repo@worker" (id=${ORIG_ID}):`);
    expect(text).toContain("Can you check the build?");
    expect(text).toContain('call agent_send with to="/work/repo@worker" and re="' + ORIG_ID + '"');
    expect(details).toEqual({ taken: true, id: ORIG_ID, from: "/work/repo@worker", re: null, seenReceiptSent: true });

    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledWith("/work/repo@worker", { type: "seen" }, ORIG_ID);
    expect(h.controller.waiting()?.items.map((item) => item.id)).toEqual(["0195a000-0000-7000-8000-0000000000a2"]);
  });

  test("takes the named message and leaves the order of the rest for the idle drain", async () => {
    vi.useFakeTimers();
    const h = harness();
    waiting(h, "m-1", "first");
    waiting(h, "m-2", "middle");
    waiting(h, "m-3", "last");

    const { details } = await run(h, "mesh_inbox_take", { id: "m-2" });
    expect(details).toMatchObject({ taken: true, id: "m-2", seenReceiptSent: true });
    expect(h.send).toHaveBeenCalledWith("/work/repo@worker", { type: "seen" }, "m-2");

    h.setIdle(true);
    h.controller.agentEnd();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10);

    const delivered = h.sendMessage.mock.calls
      .map(([message]) => (message as { content?: string }).content ?? "")
      .filter((content) => content.includes("[agent-network] message"));
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toContain("(id=m-1)");
    expect(delivered[1]).toContain("(id=m-3)");
    expect(delivered.join("\n")).not.toContain("m-2");
  });

  test("a taken message cannot be taken twice", async () => {
    const h = harness();
    waiting(h, "m-1", "only");
    expect((await run(h, "mesh_inbox_take", { id: "m-1" })).details.taken).toBe(true);
    const again = await run(h, "mesh_inbox_take", { id: "m-1" });
    expect(again.details).toEqual({ taken: false, error: "Inbox is empty: no mesh message is waiting." });
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  test("tells an empty inbox from an unknown id", async () => {
    const h = harness();
    expect((await run(h, "mesh_inbox_take")).text).toBe("Inbox is empty: no mesh message is waiting.");
    waiting(h, "m-1", "only");
    expect((await run(h, "mesh_inbox_take", { id: "nope" })).text).toBe(
      'No waiting message has id "nope". Call mesh_inbox_peek for the current ids.',
    );
    expect(h.controller.waiting()?.count).toBe(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  test("rejects foreign fields before touching the inbox", async () => {
    const h = harness();
    waiting(h, "m-1", "only");
    const { text, details } = await run(h, "mesh_inbox_take", { all: true, to: "x" } as never);
    expect(text).toContain("Rejected: invalid mesh_inbox_take arguments");
    expect(text).toContain("Foreign fields detected: all, to");
    expect(details).toEqual({ taken: false });
    expect(h.controller.waiting()?.count).toBe(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  test("refuses before a join", async () => {
    const h = harness({ joined: false });
    const { text, details } = await run(h, "mesh_inbox_take");
    expect(text).toBe(NOT_IN_SESSION);
    expect(details).toEqual({ taken: false, error: NOT_IN_SESSION });
  });

  test("the take counts even when the receipt cannot be sent", async () => {
    const h = harness({ send: () => Promise.reject(new Error("socket gone")) });
    waiting(h, "m-1", "only");
    const { text, details } = await run(h, "mesh_inbox_take", { id: "m-1" });
    expect(text).toContain("only");
    expect(details).toMatchObject({ taken: true, id: "m-1", seenReceiptSent: false, error: "socket gone" });
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining('seen receipt for "m-1" could not be sent: socket gone'));
    expect(h.controller.waiting()).toBeNull();
  });
});
