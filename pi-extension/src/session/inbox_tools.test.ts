import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { SessionPeer } from "./peer.js";
import { MeshDeliveryRegistry, type MeshDeliveryController } from "./mesh_delivery.js";
import { SeenReceipts } from "./receipts.js";
import { PEEK_MAX_ITEMS } from "./inbox_text.js";
import { MESH_INBOX_ALIASES, registerInboxTools } from "./inbox_tools.js";
import { NOT_IN_SESSION } from "./tools.js";

const TOOL_CALL_ID = "tc_inbox";
const ORIG_ID = "0195a000-0000-7000-8000-0000000000a1";
const SECOND_ID = "0195a000-0000-7000-8000-0000000000a2";

function harness(options: { joined?: boolean; send?: unknown } = {}) {
  const tools = new Map<string, ToolDefinition>();
  const pi = { registerTool: (tool: ToolDefinition) => { tools.set(tool.name, tool); } };
  const sendMessage = vi.fn();
  const registry = new MeshDeliveryRegistry();
  const inboxPi = { sendMessage, sendUserMessage: () => undefined } as unknown as ExtensionAPI;
  // As in production, the session start binds a controller even before a
  // join (index.ts: `ext.meshDelivery.for(pi).captureContext(ctx)`).
  const controller: MeshDeliveryController = registry.for(inboxPi);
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
    getController: () => controller,
    getPeer: () => (options.joined === false ? null : peer),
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
    tool(name: "mesh_inbox" | "mesh_inbox_peek" | "mesh_inbox_take") {
      const tool = tools.get(name);
      if (!tool) throw new Error(`tool ${name} not registered`);
      return tool as ToolDefinition<Record<string, never>, unknown>;
    },
  };
}

type Harness = ReturnType<typeof harness>;

async function run(h: Harness, name: "mesh_inbox" | "mesh_inbox_peek" | "mesh_inbox_take", params: Record<string, unknown> = {}) {
  const result = await h.tool(name).execute(
    TOOL_CALL_ID,
    params as never,
    undefined,
    undefined,
    {} as never,
  ) as { content: Array<{ type: string; text?: string }>; details: Record<string, unknown> };
  return { text: result.content.map((part) => part.text ?? "").join("\n"), details: result.details };
}

function waiting(h: Harness, id: string, body: unknown = `body of ${id}`, from = "/work/repo@worker", re: string | null = null) {
  h.controller.deliver({ id, from, re, body });
}

/**
 * The two surfaces of the same code: the one declared tool (`mesh_inbox`
 * with an `action`) and the two script-only aliases it kept.
 */
const SURFACES = {
  tool: {
    peek: (h: Harness, params: Record<string, unknown> = {}) => run(h, "mesh_inbox", { action: "peek", ...params }),
    take: (h: Harness, params: Record<string, unknown> = {}) => run(h, "mesh_inbox", { action: "take", ...params }),
  },
  alias: {
    peek: (h: Harness, params: Record<string, unknown> = {}) => run(h, "mesh_inbox_peek", params),
    take: (h: Harness, params: Record<string, unknown> = {}) => run(h, "mesh_inbox_take", params),
  },
} as const;
type Surface = keyof typeof SURFACES;

afterEach(() => {
  vi.useRealTimers();
});

describe.each(Object.keys(SURFACES) as Surface[])("mesh_inbox %s: peek", (surface) => {
  const peek = (h: Harness) => SURFACES[surface].peek(h);
  test("answers an empty inbox and changes nothing", async () => {
    const h = harness();
    const { text, details } = await peek(h);
    expect(text).toBe("No mesh message is waiting behind this turn.\nSeen receipts for your sends: none.");
    expect(details).toEqual({ waiting: [], hidden: 0, seen: [] });
    expect(h.controller.waiting()).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
  });

  test("lists waiting messages with id, sender, age and preview, and does not consume them", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const h = harness();
    waiting(h, ORIG_ID, "Can you check the build?");
    vi.setSystemTime(250_000);
    waiting(h, SECOND_ID, { answer: 42 }, "/work/repo@reviewer", ORIG_ID);

    const { text, details } = await peek(h);
    expect(text.split("\n")).toEqual([
      "2 mesh messages waiting behind this turn:",
      `- id=${ORIG_ID} from=/work/repo@worker age=4 min`,
      '  "Can you check the build?"',
      `- id=${SECOND_ID} from=/work/repo@reviewer age=0 s (reply)`,
      '  "{"answer":42}"',
      "Seen receipts for your sends: none.",
    ]);
    expect((details.waiting as unknown[]).length).toBe(2);
    // A peek is not a read: both still wait and nothing was sent.
    expect(h.controller.waiting()?.count).toBe(2);
    expect(h.send).not.toHaveBeenCalled();
  });

  test("prints at most the cap and counts the rest", async () => {
    const h = harness();
    for (let index = 0; index < PEEK_MAX_ITEMS + 5; index += 1) waiting(h, `m-${index}`);
    const { text, details } = await peek(h);
    expect((details.waiting as unknown[]).length).toBe(PEEK_MAX_ITEMS);
    expect(details.hidden).toBe(5);
    expect(text.split("\n")[0]).toBe(`${PEEK_MAX_ITEMS + 5} mesh messages waiting behind this turn:`);
    expect(text).toContain("- … and 5 more (take or answer some, then peek again)");
  });

  test("lists seen receipts and marks them read", async () => {
    const h = harness();
    h.receipts.record("our-1", "/work/repo/worker", 1_000);
    h.receipts.record("our-1", "/work/repo/reviewer", 2_000);
    expect(h.receipts.unreadCount()).toBe(2);

    const { text, details } = await peek(h);
    expect(text).toContain("- our-1 read by /work/repo/worker");
    expect(text).toContain("- our-1 read by /work/repo/reviewer");
    expect((details.seen as unknown[]).length).toBe(2);
    expect(h.receipts.unreadCount()).toBe(0);
  });

  test("refuses with the shared not-in-a-session text before a join", async () => {
    // The controller exists (bound at session start); the missing mesh peer is what matters.
    const h = harness({ joined: false });
    const { text, details } = await peek(h);
    expect(text).toBe(NOT_IN_SESSION);
    expect(details).toEqual({ waiting: [], hidden: 0, seen: [] });
  });
});

describe.each(Object.keys(SURFACES) as Surface[])("mesh_inbox %s: take", (surface) => {
  const take = (h: Harness, params: Record<string, unknown> = {}) => SURFACES[surface].take(h, params);
  test("takes the oldest message, returns it in the delivered-message format, and sends one seen receipt", async () => {
    const h = harness();
    waiting(h, ORIG_ID, "Can you check the build?");
    waiting(h, SECOND_ID, "second");

    const { text, details } = await take(h, {});
    expect(text).toBe(`[agent-network] message from "/work/repo@worker" (id=${ORIG_ID}):
Can you check the build?

(If a reply is expected, call agent_send with to="/work/repo@worker" and re="${ORIG_ID}".)`);
    expect(details).toEqual({ taken: true, id: ORIG_ID, from: "/work/repo@worker", re: null, seenReceiptSent: true });

    // The receipt names the taken message in its body and leaves `re` unused,
    // so a peer on an older build cannot mistake it for a reply.
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledWith("/work/repo@worker", { $rp_seen: ORIG_ID }, null);
    expect(h.controller.waiting()?.items.map((item) => item.id)).toEqual([SECOND_ID]);
  });

  test("takes the named message and leaves the order of the rest for the idle drain", async () => {
    vi.useFakeTimers();
    const h = harness();
    waiting(h, "m-1", "first");
    waiting(h, "m-2", "middle");
    waiting(h, "m-3", "last");

    const { details } = await take(h, { id: "m-2" });
    expect(details).toMatchObject({ taken: true, id: "m-2", seenReceiptSent: true });
    expect(h.send).toHaveBeenCalledWith("/work/repo@worker", { $rp_seen: "m-2" }, null);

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
    expect((await take(h, { id: "m-1" })).details.taken).toBe(true);
    const again = await take(h, { id: "m-1" });
    expect(again.details).toEqual({ taken: false, error: "Inbox is empty: no mesh message is waiting." });
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  test("tells an empty inbox from an unknown id", async () => {
    const h = harness();
    expect((await take(h)).text).toBe("Inbox is empty: no mesh message is waiting.");
    waiting(h, "m-1", "only");
    expect((await take(h, { id: "nope" })).text).toBe(
      'No waiting message has id "nope". Call mesh_inbox({ action: "peek" }) for the current ids.',
    );
    expect(h.controller.waiting()?.count).toBe(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  test("rejects foreign fields before touching the inbox", async () => {
    const h = harness();
    waiting(h, "m-1", "only");
    const { text, details } = await take(h, { all: true, to: "x" } as never);
    expect(text).toContain('Rejected: invalid mesh_inbox arguments for action "take"');
    expect(text).toContain("Foreign fields detected: all, to");
    expect(details).toEqual({ taken: false });
    expect(h.controller.waiting()?.count).toBe(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  test("refuses before a join and leaves the message queued", async () => {
    const h = harness({ joined: false });
    waiting(h, "m-1", "only");
    const { text, details } = await take(h);
    expect(text).toBe(NOT_IN_SESSION);
    expect(details).toEqual({ taken: false, error: NOT_IN_SESSION });
    // Nothing was taken behind the refusal: a later join still finds it.
    expect(h.controller.waiting()?.count).toBe(1);
  });

  test("the take counts when the receipt cannot be sent, and the agent is told", async () => {
    const h = harness({ send: () => Promise.reject(new Error("socket gone")) });
    waiting(h, "m-1", "only");
    const { text, details } = await take(h, { id: "m-1" });
    expect(text).toContain("only");
    expect(text).toContain("(The sender was NOT notified: the seen receipt could not be sent: socket gone.)");
    expect(details).toMatchObject({ taken: true, id: "m-1", seenReceiptSent: false, error: "socket gone" });
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining('seen receipt for "m-1" could not be sent: socket gone'));
    expect(h.controller.waiting()).toBeNull();
  });
});

describe("mesh_inbox: the one declared tool", () => {
  test("its schema asks for exactly one of peek | take, plus an optional id", () => {
    const h = harness();
    const tool = h.tool("mesh_inbox").parameters as {
      properties: { action: { type: string; enum: string[] }; id: { type: string } };
      required: string[];
    };
    expect(tool.properties.action).toEqual({
      type: "string",
      enum: ["peek", "take"],
      description: expect.any(String),
    });
    expect(tool.properties.id.type).toBe("string");
    expect(tool.required).toEqual(["action"]);
    expect(h.tool("mesh_inbox").description).toContain("without reading it");
    expect(h.tool("mesh_inbox").description).toContain("removes it from");
  });

  test("a missing or unknown action is refused before the inbox is touched", async () => {
    const h = harness();
    waiting(h, "m-1", "only");
    for (const [params, got] of [
      [{}, "(missing)"],
      [{ action: "read" }, '"read"'],
      [{ action: "PEEK" }, '"PEEK"'],
      [{ id: "m-1" }, "(missing)"],
    ] as const) {
      const { text, details } = await run(h, "mesh_inbox", { ...params });
      expect(text).toContain('"action" is required and must be "peek" or "take"');
      expect(text).toContain(`; got ${got}.`);
      expect(details).toEqual({ taken: false });
    }
    expect(h.controller.waiting()?.count).toBe(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  test("peek takes no other field", async () => {
    const h = harness();
    const { text, details } = await run(h, "mesh_inbox", { action: "peek", id: "m-1" });
    expect(text).toContain('Rejected: invalid mesh_inbox arguments for action "peek"');
    expect(text).toContain("Foreign fields detected: id");
    expect(details).toEqual({ waiting: [], hidden: 0, seen: [] });
  });

  test("the old names are script-only aliases", () => {
    const h = harness();
    expect(h.tool("mesh_inbox").exposure ?? "direct").toBe("direct");
    const peek = h.tool("mesh_inbox_peek");
    expect(peek.exposure).toBe("codemode");
    expect(peek.parameters).toEqual({ type: "object", properties: {} });
    expect(peek.description).toContain("without reading them");
    expect(peek.description).toContain(`Deprecated alias of ${MESH_INBOX_ALIASES[0].call}`);
    const take = h.tool("mesh_inbox_take");
    expect(take.exposure).toBe("codemode");
    expect(take.parameters).toMatchObject({ type: "object", properties: { id: { type: "string" } } });
    expect(take.description).toContain(`Deprecated alias of ${MESH_INBOX_ALIASES[1].call}`);
  });
});
