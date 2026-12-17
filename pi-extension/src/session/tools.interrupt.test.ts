import { describe, expect, test, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AckResult, SessionPeer } from "./peer.js";
import { registerAgentTools } from "./tools.js";

function setup(ack: AckResult = { status: "received", id: "i", target: "backend" }) {
  const tools = new Map<string, ToolDefinition>();
  const pi = { registerTool: (tool: ToolDefinition) => { tools.set(tool.name, tool); } };
  const send = vi.fn().mockResolvedValue(undefined);
  const sendWithAck = vi.fn().mockResolvedValue(ack);
  const request = vi.fn().mockResolvedValue({
    from: "backend",
    to: "orq",
    id: "r1",
    re: "q1",
    body: { ok: true },
  });
  const peer = {
    name: () => "orq",
    address: () => "orq",
    send,
    sendWithAck,
    request,
  } as unknown as SessionPeer;
  registerAgentTools(pi as unknown as Parameters<typeof registerAgentTools>[0], () => peer);
  return { tools, peer, send, sendWithAck, request };
}

describe("agent_send interrupt parameter (plan/183)", () => {
  test("interrupt: true sets $rp_interrupt on object body without mutating caller object", async () => {
    const { tools, sendWithAck } = setup({
      status: "received",
      id: "i",
      target: "backend",
      busy: true,
      queue: 2,
      interrupt: true,
    });
    const callerBody = { task: "stop-now" };
    const result = await tools.get("agent_send")!.execute(
      "tc",
      { to: "backend", body: callerBody, interrupt: true },
      undefined,
      undefined,
      {} as never,
    );

    expect(callerBody).toEqual({ task: "stop-now" });
    expect(sendWithAck).toHaveBeenCalledWith(
      "backend",
      { task: "stop-now", $rp_interrupt: true },
      null,
      5_000,
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toBe(
      'Delivered to "backend" — peer busy, 2 queued ahead of yours. [busy=true queue=2 interrupt=true]',
    );
    expect(result.details).toMatchObject({ status: "received", ok: true, interrupt: true });
  });

  test("interrupt: true wraps a string body with $rp_interrupt", async () => {
    const { tools, sendWithAck } = setup();
    await tools.get("agent_send")!.execute(
      "tc",
      { to: "backend", body: "check tests first", interrupt: true },
      undefined,
      undefined,
      {} as never,
    );
    expect(sendWithAck).toHaveBeenCalledWith(
      "backend",
      { message: "check tests first", $rp_interrupt: true },
      null,
      5_000,
    );
  });

  test("without interrupt (or interrupt: false) the body is untouched", async () => {
    const { tools, sendWithAck } = setup();
    await tools.get("agent_send")!.execute(
      "tc",
      { to: "backend", body: "plain" },
      undefined,
      undefined,
      {} as never,
    );
    await tools.get("agent_send")!.execute(
      "tc2",
      { to: "backend", body: { task: "x" }, interrupt: false },
      undefined,
      undefined,
      {} as never,
    );
    expect(sendWithAck).toHaveBeenNthCalledWith(1, "backend", "plain", null, 5_000);
    expect(sendWithAck).toHaveBeenNthCalledWith(2, "backend", { task: "x" }, null, 5_000);
  });

  test("broadcast and agent_request never set $rp_interrupt", async () => {
    const { tools, send, request } = setup();
    await tools.get("agent_send")!.execute(
      "tc",
      { to: "broadcast", body: { announce: "hi" }, interrupt: true },
      undefined,
      undefined,
      {} as never,
    );
    expect(send).toHaveBeenCalledWith("broadcast", { announce: "hi" }, null);

    const requestSchema = tools.get("agent_request")!.parameters as { properties: Record<string, unknown> };
    expect(requestSchema.properties).not.toHaveProperty("interrupt");
    await tools.get("agent_request")!.execute(
      "tc2",
      { to: "backend", body: { q: "status" } },
      undefined,
      undefined,
      {} as never,
    );
    expect(request).toHaveBeenCalledWith("backend", { q: "status" }, 30_000);
  });

  test("strips caller-supplied $rp_interrupt unless interrupt: true on unicast agent_send", async () => {
    const { tools, sendWithAck, send, request } = setup();

    // Unicast without flag strips $rp_interrupt from object bodies and leaves strings intact.
    await tools.get("agent_send")!.execute(
      "u1",
      { to: "backend", body: { task: "spoof", $rp_interrupt: true } },
      undefined,
      undefined,
      {} as never,
    );
    await tools.get("agent_send")!.execute(
      "u2",
      { to: "backend", body: { task: "real", $rp_interrupt: true }, interrupt: true },
      undefined,
      undefined,
      {} as never,
    );
    await tools.get("agent_send")!.execute(
      "u3",
      { to: "backend", body: "$rp_interrupt string" },
      undefined,
      undefined,
      {} as never,
    );
    expect(sendWithAck).toHaveBeenNthCalledWith(1, "backend", { task: "spoof" }, null, 5_000);
    expect(sendWithAck).toHaveBeenNthCalledWith(2, "backend", { task: "real", $rp_interrupt: true }, null, 5_000);
    expect(sendWithAck).toHaveBeenNthCalledWith(3, "backend", "$rp_interrupt string", null, 5_000);

    // Broadcast and agent_request strip $rp_interrupt even if present on body (or interrupt: true on broadcast).
    await tools.get("agent_send")!.execute(
      "b1",
      { to: "broadcast", body: { announce: "spoof", $rp_interrupt: true }, interrupt: true },
      undefined,
      undefined,
      {} as never,
    );
    expect(send).toHaveBeenCalledWith("broadcast", { announce: "spoof" }, null);

    await tools.get("agent_request")!.execute(
      "r1",
      { to: "backend", body: { q: "spoof", $rp_interrupt: true } },
      undefined,
      undefined,
      {} as never,
    );
    expect(request).toHaveBeenCalledWith("backend", { q: "spoof" }, 30_000);
  });

  test("interrupt: true against a target with interrupt=false says interrupts are off and queues ordinarily", async () => {
    const { tools } = setup({
      status: "received",
      id: "i",
      target: "backend",
      busy: true,
      queue: 1,
      interrupt: false,
    });
    const result = await tools.get("agent_send")!.execute(
      "tc",
      { to: "backend", body: "urgent", interrupt: true },
      undefined,
      undefined,
      {} as never,
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toBe(
      'Delivered to "backend" — peer busy, 1 queued ahead of yours. ' +
        "Target has interrupts off; message waits as an ordinary one. [busy=true queue=1 interrupt=false]",
    );
    expect(result.details).toMatchObject({ status: "received", ok: true, interrupt: false });
  });

  test("interrupt: true against a target without interrupt field treats it as unknown, never off", async () => {
    const { tools } = setup({
      status: "received",
      id: "i",
      target: "backend",
      busy: true,
      queue: 1,
    });
    const result = await tools.get("agent_send")!.execute(
      "tc",
      { to: "backend", body: "urgent", interrupt: true },
      undefined,
      undefined,
      {} as never,
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toBe('Delivered to "backend" — peer busy, 1 queued ahead of yours. [busy=true queue=1]');
    expect(result.details).not.toHaveProperty("interrupt");
  });
});
