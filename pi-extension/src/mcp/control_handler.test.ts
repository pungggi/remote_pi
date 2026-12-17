import { describe, expect, test, vi } from "vitest";
import {
  extractRpControl,
  handleMcpControlEnvelope,
  type McpControlPeer,
} from "./control_handler.js";
import type { RpControlResult } from "../protocol/types.js";

function makePeer(address = "C:\\repo@agy", name = "agy") {
  const sent: Array<{ to: string | string[]; body: unknown; re?: string | null }> = [];
  const peer: McpControlPeer = {
    address: () => address,
    name: () => name,
    send: vi.fn((to, body, re) => {
      sent.push({ to, body, re });
      return Promise.resolve();
    }),
  };
  return { peer, sent };
}

describe("extractRpControl", () => {
  test("recognizes valid $rp_control envelopes and ignores normal messages", () => {
    expect(extractRpControl({ $rp_control: { op: "list_models" } })).toEqual({ op: "list_models" });
    expect(extractRpControl({ $rp_control: { op: "session_compact" } })).toEqual({ op: "session_compact" });
    expect(extractRpControl("hello")).toBeNull();
    expect(extractRpControl({ task: "do work" })).toBeNull();
    expect(extractRpControl({ $rp_control: { op: "" } })).toBeNull();
    expect(extractRpControl({ $rp_control: null })).toBeNull();
  });
});

describe("handleMcpControlEnvelope", () => {
  test("answers list_models on agy host using listAgyModels() even when agent is omitted", async () => {
    const { peer, sent } = makePeer("C:\\repo@agy", "agy");
    const listAgyModels = vi.fn().mockResolvedValue({
      ok: true,
      models: [
        { provider: "google", id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)", reasoning: false, context_window: 0, vision: false },
      ],
    });

    await handleMcpControlEnvelope(
      peer,
      { id: "req-1", from: "C:\\other@pi" },
      { op: "list_models" },
      { isAgyHost: true, listAgyModels },
    );

    expect(listAgyModels).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: "C:\\other@pi",
      re: "req-1",
    });
    const res = (sent[0]!.body as RpControlResult).rp_control_result;
    expect(res.ok).toBe(true);
    expect(res.action).toBe("list_models");
    expect(res.models).toHaveLength(1);
    expect(res.models![0]!.id).toBe("gemini-4-neon-medium");
  });

  test("rejects list_models for Pi explicitly on agy host, and rejects non-agy MCP hosts without agent:'agy'", async () => {
    const { peer: agyPeer, sent: agySent } = makePeer("C:\\repo@agy", "agy");
    await handleMcpControlEnvelope(
      agyPeer,
      { id: "req-2", from: "C:\\other@pi" },
      { op: "list_models", agent: "pi" },
      { isAgyHost: true },
    );
    const agyRes = (agySent[0]!.body as RpControlResult).rp_control_result;
    expect(agyRes.ok).toBe(false);
    expect(agyRes.error).toContain("not supported by MCP peer");

    const { peer: claudePeer, sent: claudeSent } = makePeer("/repo@claude", "claude");
    await handleMcpControlEnvelope(
      claudePeer,
      { id: "req-3", from: "/other@pi" },
      { op: "list_models" },
      { isAgyHost: false },
    );
    const claudeRes = (claudeSent[0]!.body as RpControlResult).rp_control_result;
    expect(claudeRes.ok).toBe(false);
    expect(claudeRes.error).toContain("not supported by MCP peer");
  });

  test("immediately rejects unsupported control ops without hanging", async () => {
    for (const op of ["session_compact", "session_new", "session_shutdown", "model_set", "spawn_worktree"] as const) {
      const { peer, sent } = makePeer("C:\\repo@agy", "agy");
      await handleMcpControlEnvelope(
        peer,
        { id: `req-${op}`, from: "C:\\other@pi" },
        { op },
        { isAgyHost: true },
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]!.re).toBe(`req-${op}`);
      const res = (sent[0]!.body as RpControlResult).rp_control_result;
      expect(res.ok).toBe(false);
      expect(res.action).toBe(op);
      expect(res.error).toContain("not supported by MCP peer");
    }
  });

  test("refuses self-addressed $rp_control and handles provider throws cleanly", async () => {
    const { peer, sent } = makePeer("C:\\repo@agy", "agy");
    await handleMcpControlEnvelope(
      peer,
      { id: "req-self", from: "C:\\repo@agy" },
      { op: "list_models" },
      { isAgyHost: true },
    );
    expect((sent[0]!.body as RpControlResult).rp_control_result).toMatchObject({
      ok: false,
      action: "list_models",
    });

    const { peer: p2, sent: s2 } = makePeer("C:\\repo@agy", "agy");
    await handleMcpControlEnvelope(
      p2,
      { id: "req-err", from: "C:\\other@pi" },
      { op: "list_models" },
      { isAgyHost: true, listAgyModels: vi.fn().mockRejectedValue(new Error("boom")) },
    );
    expect(s2).toHaveLength(1);
    expect((s2[0]!.body as RpControlResult).rp_control_result).toMatchObject({
      ok: false,
      action: "list_models",
      error: "internal error: boom",
    });
  });

  test("honors allow_remote_session_control:false kill-switch and rejects invalid agent values", async () => {
    const listAgyModels = vi.fn();
    const { peer, sent } = makePeer("C:\\repo@agy", "agy");
    await handleMcpControlEnvelope(
      peer,
      { id: "req-kill", from: "C:\\other@pi" },
      { op: "list_models", agent: "agy" },
      { isAgyHost: true, allowRemoteSessionControl: false, listAgyModels },
    );
    expect(listAgyModels).not.toHaveBeenCalled();
    expect((sent[0]!.body as RpControlResult).rp_control_result).toEqual({
      ok: false,
      action: "list_models",
      error: "remote session control disabled on this peer (allow_remote_session_control:false)",
    });

    const { peer: p2, sent: s2 } = makePeer("C:\\repo@agy", "agy");
    await handleMcpControlEnvelope(
      p2,
      { id: "req-bad-agent", from: "C:\\other@pi" },
      { op: "list_models", agent: "bogus" as never },
      { isAgyHost: true, listAgyModels },
    );
    expect(listAgyModels).not.toHaveBeenCalled();
    expect((s2[0]!.body as RpControlResult).rp_control_result.ok).toBe(false);
    expect((s2[0]!.body as RpControlResult).rp_control_result.action).toBe("list_models");
  });
});
