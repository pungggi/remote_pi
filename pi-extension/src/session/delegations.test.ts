import { describe, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DelegationTracker, extractDelegationSummary } from "./delegations.js";
import { registerAgentTools } from "./tools.js";
import type { SessionPeer } from "./peer.js";

describe("extractDelegationSummary", () => {
  test("extracts and normalizes plain strings", () => {
    expect(extractDelegationSummary("  hello\n\t world  ")).toBe("hello world");
    expect(extractDelegationSummary("   ")).toBe("(empty)");
  });

  test("prefers priority object fields (task, summary, prompt, from_user_verbatim)", () => {
    expect(extractDelegationSummary({ type: "job", task: "Build statusline" })).toBe("Build statusline");
    expect(extractDelegationSummary({ from_user_verbatim: "Costruisci dialog" })).toBe("Costruisci dialog");
    expect(extractDelegationSummary({ foo: 1, bar: 2 })).toBe('{"foo":1,"bar":2}');
  });

  test("truncates long summaries with ellipsis", () => {
    const out = extractDelegationSummary("a".repeat(200), 20);
    expect(out.length).toBeLessThanOrEqual(20);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("DelegationTracker", () => {
  test("tracks sending -> delivered -> completed lifecycle via env.re", () => {
    const tracker = new DelegationTracker();
    const onChange = vi.fn();
    tracker.onChange(onChange);

    const token = tracker.beginSend({
      to: "C:\\proj@worker",
      body: { task: "Run tests" },
      source: "agent_send",
      now: 1000,
    });
    expect(tracker.counts()).toEqual({ active: 1, completed: 0, error: 0, total: 1 });
    expect(tracker.list()[0]?.status).toBe("sending");

    tracker.settleSend(token, { ok: true, id: "env-123", status: "received", now: 1050 });
    expect(tracker.list()[0]).toMatchObject({
      id: "env-123",
      status: "delivered",
      summary: "Run tests",
      startedAt: 1000,
      updatedAt: 1050,
    });

    const matched = tracker.recordReply(
      { from: "C:\\proj@worker", id: "rep-1", re: "env-123", body: { summary: "All 42 passed" } },
      4500,
    );
    expect(matched).toBe(true);
    expect(tracker.list()[0]).toMatchObject({
      id: "env-123",
      status: "completed",
      completedAt: 4500,
      replyCount: 1,
      replySummary: "All 42 passed",
    });
    expect(tracker.counts()).toEqual({ active: 0, completed: 1, error: 0, total: 1 });
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  test("handles reply arriving before settleSend completes (early reply buffer)", () => {
    const tracker = new DelegationTracker();
    const token = tracker.beginSend({
      to: "peer-a",
      body: "ping",
      source: "agent_send",
      now: 1000,
    });
    // Reply arrives while settleSend hasn't replaced temp token with wire id yet
    expect(tracker.recordReply({ from: "peer-a", id: "r1", re: "wire-99", body: "pong" }, 1010)).toBe(false);
    tracker.settleSend(token, { ok: true, id: "wire-99", status: "received", now: 1020 });
    expect(tracker.list()[0]).toMatchObject({
      id: "wire-99",
      status: "completed",
      completedAt: 1010,
      replySummary: "pong",
      replyCount: 1,
    });
  });

  test("consumes an early reply even if ACK settled as timeout", () => {
    const tracker = new DelegationTracker();
    const token = tracker.beginSend({
      to: "peer-a",
      body: "slow ack",
      source: "agent_send",
      now: 1000,
    });
    tracker.recordReply({ from: "peer-a", id: "r2", re: "wire-100", body: "done anyway" }, 1050);
    tracker.settleSend(token, { ok: false, id: "wire-100", status: "timeout", error: "timeout", now: 6000 });
    expect(tracker.list()[0]).toMatchObject({
      id: "wire-100",
      status: "completed",
      completedAt: 1050,
      replySummary: "done anyway",
      replyCount: 1,
    });
  });

  test("markPeerLeft errors only in-flight delegations targeting that peer", () => {
    const tracker = new DelegationTracker();
    const t1 = tracker.beginSend({ to: "peer-a", body: "active task", source: "agent_send", now: 100 });
    tracker.settleSend(t1, { ok: true, id: "id-1", status: "received", now: 110 });

    const t2 = tracker.beginSend({ to: "peer-a", body: "done task", source: "agent_send", now: 120 });
    tracker.settleSend(t2, { ok: true, id: "id-2", status: "received", now: 130 });
    tracker.recordReply({ from: "peer-a", id: "r2", re: "id-2", body: "finished" }, 140);

    const t3 = tracker.beginSend({ to: "peer-b", body: "other peer", source: "agent_send", now: 150 });
    tracker.settleSend(t3, { ok: true, id: "id-3", status: "received", now: 160 });

    expect(tracker.markPeerLeft("peer-a", 500)).toBe(1);
    const byId = new Map(tracker.list().map((d) => [d.id, d]));
    expect(byId.get("id-1")?.status).toBe("error");
    expect(byId.get("id-1")?.error).toContain("disconnected");
    expect(byId.get("id-2")?.status).toBe("completed");
    expect(byId.get("id-3")?.status).toBe("delivered");
  });

  test("clearFinished drops completed/error entries and retains active ones", () => {
    const tracker = new DelegationTracker();
    const a = tracker.beginSend({ to: "p1", body: "active", source: "agent_send", now: 10 });
    tracker.settleSend(a, { ok: true, id: "a", status: "received", now: 11 });
    const b = tracker.beginSend({ to: "p2", body: "failed", source: "agent_send", now: 12 });
    tracker.settleSend(b, { ok: false, id: "b", status: "denied", error: "denied", now: 13 });

    expect(tracker.clearFinished()).toBe(1);
    expect(tracker.list().map((d) => d.id)).toEqual(["a"]);
  });

  test("bounded ring evicts oldest finished entries before active ones", () => {
    const tracker = new DelegationTracker(3);
    const a = tracker.beginSend({ to: "p1", body: "active-1", source: "agent_send", now: 1 });
    tracker.settleSend(a, { ok: true, id: "a", status: "received", now: 2 });

    const b = tracker.beginSend({ to: "p2", body: "done-1", source: "agent_send", now: 3 });
    tracker.settleSend(b, { ok: false, id: "b", status: "timeout", now: 4 });

    const c = tracker.beginSend({ to: "p3", body: "active-2", source: "agent_send", now: 5 });
    tracker.settleSend(c, { ok: true, id: "c", status: "received", now: 6 });

    const d = tracker.beginSend({ to: "p4", body: "active-3", source: "agent_send", now: 7 });
    tracker.settleSend(d, { ok: true, id: "d", status: "received", now: 8 });

    expect(tracker.list().map((e) => e.id).sort()).toEqual(["a", "c", "d"]);
  });
});

describe("registerAgentTools delegation hook", () => {
  type RegisteredTool = { name: string; execute: (id: string, params: unknown) => Promise<unknown> };

  function setupTools(peer: Partial<SessionPeer>, tracker: DelegationTracker) {
    const tools = new Map<string, RegisteredTool>();
    const pi = {
      registerTool(def: RegisteredTool) { tools.set(def.name, def); },
    } as unknown as ExtensionAPI;
    registerAgentTools(pi, () => peer as SessionPeer, tracker);
    return tools;
  }

  test("tracks unicast agent_send without re, skips replies (with re) and broadcast", async () => {
    const tracker = new DelegationTracker();
    const peer: Partial<SessionPeer> = {
      name: () => "orch",
      address: () => "/repo@orch",
      send: vi.fn().mockResolvedValue(undefined),
      sendWithAck: vi.fn().mockResolvedValue({ status: "received", id: "env-42", target: "/w@worker" }),
    };
    const tools = setupTools(peer, tracker);
    const send = tools.get("agent_send")!;

    // Outgoing delegation (no `re`) -> tracked
    await send.execute("tc1", { to: "/w@worker", body: { task: "Refactor UI" } });
    expect(tracker.list()).toHaveLength(1);
    expect(tracker.list()[0]).toMatchObject({ id: "env-42", status: "delivered", summary: "Refactor UI" });

    // Reply (`re` set) -> NOT tracked as a new outgoing delegation
    await send.execute("tc2", { to: "/w@worker", body: "thanks", re: "incoming-1" });
    expect(tracker.list()).toHaveLength(1);

    // Broadcast -> NOT tracked
    await send.execute("tc3", { to: "broadcast", body: "hello all" });
    expect(tracker.list()).toHaveLength(1);
  });

  test("records denied/timeout agent_send failures as error delegations", async () => {
    const tracker = new DelegationTracker();
    const peer: Partial<SessionPeer> = {
      name: () => "orch",
      address: () => "/repo@orch",
      sendWithAck: vi.fn().mockResolvedValue({ status: "denied", id: "env-99", reason: "not_authorized" }),
    };
    const tools = setupTools(peer, tracker);
    await tools.get("agent_send")!.execute("tc1", { to: "pc2:/w@worker", body: "do x" });

    expect(tracker.list()[0]).toMatchObject({
      id: "env-99",
      status: "error",
      error: "not_authorized",
    });
  });
});
