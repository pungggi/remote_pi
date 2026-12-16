/**
 * Plan/182 PR2 — what `agent_send` tells the model about the target's load.
 * Three text forms: busy (with the age and the queue), idle (with an empty
 * inbox said out loud), and unknown (a caveat appended). Every form that
 * carries fields ends with them in their raw form.
 */
import { describe, expect, test, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerAgentTools } from "./tools.js";
import type { AckResult, SessionPeer } from "./peer.js";

const BARE =
  'Delivered to "backend" — handed to the peer\'s inbox; a busy Pi peer reads it when its current turn ends.';

function agentSend(ack: AckResult) {
  const tools = new Map<string, ToolDefinition>();
  const pi = { registerTool: (tool: ToolDefinition) => { tools.set(tool.name, tool); } };
  const peer = {
    name: () => "orq",
    address: () => "orq",
    send: vi.fn().mockResolvedValue(undefined),
    sendWithAck: vi.fn().mockResolvedValue(ack),
  } as unknown as SessionPeer;
  registerAgentTools(pi as unknown as Parameters<typeof registerAgentTools>[0], () => peer);
  return async (re?: string) => {
    const result = await tools.get("agent_send")!.execute(
      "tc",
      { to: "backend", body: "ping", ...(re ? { re } : {}) },
      undefined, undefined, {} as never,
    );
    return { text: (result.content[0] as { text: string }).text, details: result.details as Record<string, unknown> };
  };
}

describe("agent_send ACK presence (plan/182 PR2)", () => {
  test("busy target: age, queue ahead, and the three fields in details", async () => {
    const since = Date.now() - 4 * 60_000 - 5_000;
    const send = agentSend({
      status: "received", id: "i", target: "backend",
      busy: true, busy_since: since, queue: 2,
    });
    const { text, details } = await send("re-1");
    expect(text).toBe(
      `Delivered to "backend" (re=re-1) — peer busy since 4 min, 2 queued ahead of yours. [busy=true busy_since=${since} queue=2]`,
    );
    expect(details).toMatchObject({
      status: "received", ok: true, busy: true, queue: 2, busy_since: expect.any(Number),
    });
  });

  test("idle target with an empty inbox is said out loud, in the text and in details", async () => {
    const send = agentSend({ status: "received", id: "i", target: "backend", busy: false, queue: 0 });
    const { text, details } = await send();
    expect(text).toBe('Delivered to "backend" — peer idle, nothing queued ahead of yours. [busy=false queue=0]');
    expect(details).toMatchObject({ busy: false, queue: 0 });
    expect(details).not.toHaveProperty("busy_since");
  });

  test("a target that reports nothing: the bare text plus a caveat, and no invented details", async () => {
    const send = agentSend({ status: "received", id: "i", target: "backend" });
    const { text, details } = await send();
    expect(text).toBe(`${BARE} (busy state unknown)`);
    for (const key of ["busy", "busy_since", "queue"]) expect(details).not.toHaveProperty(key);
  });

  test("partial presence keeps the caveat and still shows the queue", async () => {
    const { text, details } = await agentSend({ status: "received", id: "i", target: "backend", queue: 2 })();
    expect(text).toBe(`${BARE} (busy state unknown, 2 queued ahead of yours) [queue=2]`);
    expect(details).toMatchObject({ queue: 2 });
    expect(details).not.toHaveProperty("busy");
  });

  test("the re= suffix and the re round trip survive the idle and unknown forms", async () => {
    const idle = await agentSend({ status: "received", id: "i", target: "backend", busy: false, queue: 1 })("re-9");
    expect(idle.text).toBe(
      'Delivered to "backend" (re=re-9) — peer idle, 1 queued ahead of yours. [busy=false queue=1]',
    );
    expect(idle.details).toMatchObject({ status: "received", ok: true });
    const unknown = await agentSend({ status: "received", id: "i", target: "backend", queue: 0 })("re-9");
    expect(unknown.text).toBe(`${BARE.replace('"backend"', '"backend" (re=re-9)')} (busy state unknown) [queue=0]`);
  });

  test("received is never turned into a failure by the presence fields", async () => {
    const busy = await agentSend({ status: "received", id: "i", target: "backend", busy: true, queue: 9 })();
    expect(busy.details).toMatchObject({ status: "received", ok: true });
  });

  test("non-received statuses ignore presence entirely", async () => {
    const send = agentSend({ status: "timeout", id: "i" });
    const { text, details } = await send();
    expect(text).toContain("No ACK");
    expect(details).toMatchObject({ status: "timeout", ok: false });
    expect(details).not.toHaveProperty("busy");
  });
});
