import { describe, expect, test, vi } from "vitest";
import { registerSessionControlTools, type SessionControlDeps } from "./control_tools.js";
import type { ServerMessage } from "../protocol/types.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Captures tools registered via pi.registerTool (same harness as tools.test.ts). */
function makeMockPi() {
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    registerTool(t: ToolDefinition) {
      tools.set(t.name, t);
    },
  };
  return { pi: pi as unknown as Parameters<typeof registerSessionControlTools>[0], tools };
}

function makeMockPeer() {
  return {
    name: () => "lead",
    address: () => "C:\\proj@lead",
    request: vi.fn().mockResolvedValue({
      from: "other", to: "lead", id: "uuid-reply", re: "uuid-orig",
      body: { rp_control_result: { ok: true, action: "session_compact" } },
    }),
  };
}

function makeDeps(overrides: Partial<SessionControlDeps> = {}): SessionControlDeps {
  return {
    getPeer: () => makeMockPeer(),
    dispatchLocal: vi.fn().mockResolvedValue({
      type: "action_ok", in_reply_to: "x", action: "session_compact",
    } as ServerMessage),
    spawnWorktreeLocal: vi.fn().mockResolvedValue({
      ok: true, message: "Opened terminal tab", path: "C:\\proj_work", branch: "work/x",
    }),
    ...overrides,
  };
}

const TOOL_CALL_ID = "tc_test";
const call = (tool: ToolDefinition, params: unknown) =>
  tool.execute(TOOL_CALL_ID, params, undefined, undefined, {} as never);

describe("plan/161 session-control tools — local path", () => {
  test("session_compact (no target) → dispatchLocal session_compact, ok", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps();
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("session_compact")!, {});
    expect(deps.dispatchLocal).toHaveBeenCalledWith(expect.objectContaining({ type: "session_compact" }));
    expect((r.content as { text: string }[])[0].text).toContain("OK");
    expect(r.details).toEqual({ ok: true });
  });

  test("session_reset (no target) → dispatches session_new (fresh context, same process)", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps();
    registerSessionControlTools(pi, deps);
    await call(tools.get("session_reset")!, {});
    expect(deps.dispatchLocal).toHaveBeenCalledWith(expect.objectContaining({ type: "session_new" }));
  });

  test("session_shutdown (no target) → dispatches session_shutdown with defer_if_busy (plan/166)", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps({
      dispatchLocal: vi.fn().mockResolvedValue({
        type: "action_ok", in_reply_to: "x", action: "session_shutdown",
      } as ServerMessage),
    });
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("session_shutdown")!, {});
    expect(deps.dispatchLocal).toHaveBeenCalledWith(
      expect.objectContaining({ type: "session_shutdown", defer_if_busy: true }),
    );
    expect((r.content as { text: string }[])[0].text).toContain("Finish your turn");
    expect(r.details).toEqual({ ok: true });
  });

  test("session_shutdown with target → $rp_control op session_shutdown, shutdown-specific reply (plan/166)", async () => {
    const { pi, tools } = makeMockPi();
    const peer = makeMockPeer();
    peer.request = vi.fn().mockResolvedValue({
      from: "other", to: "lead", id: "uuid-reply", re: "uuid-orig",
      body: { rp_control_result: { ok: true, action: "session_shutdown" } },
    });
    const deps = makeDeps({ getPeer: () => peer });
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("session_shutdown")!, { target: "pc2:C:\\proj@w1" });
    expect(peer.request).toHaveBeenCalledWith(
      "pc2:C:\\proj@w1",
      { $rp_control: { op: "session_shutdown" } },
      expect.any(Number),
    );
    expect((r.content as { text: string }[])[0].text).toContain("shutdown accepted");
    expect((r.content as { text: string }[])[0].text).toContain("list_peers");
    expect(r.details).toEqual({ ok: true });
  });

  test("local action_error surfaces as FAILED", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps({
      dispatchLocal: vi.fn().mockResolvedValue({
        type: "action_error", in_reply_to: "x", action: "model_set", error: "not in registry",
      } as ServerMessage),
    });
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("model_set")!, { provider: "anthropic", model_id: "nope" });
    expect((r.content as { text: string }[])[0].text).toContain("FAILED");
    expect((r.content as { text: string }[])[0].text).toContain("not in registry");
    expect(r.details).toEqual({ ok: false });
  });

  test("list_models local formats models + current marker", async () => {
    const { pi, tools } = makeMockPi();
    const m = (id: string) => ({
      id, name: `Model ${id}`, provider: "anthropic", reasoning: false, context_window: 1000,
    });
    const deps = makeDeps({
      dispatchLocal: vi.fn().mockResolvedValue({
        type: "models_list", in_reply_to: "x",
        models: [m("a"), m("b")], current: m("b"),
      } as unknown as ServerMessage),
    });
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("list_models")!, {});
    const text = (r.content as { text: string }[])[0].text;
    expect(text).toContain("anthropic/a");
    expect(text).toContain("anthropic/b — Model b  ← current");
  });

  test("list_models shows current even when outside the listed set", async () => {
    const { pi, tools } = makeMockPi();
    const m = (id: string, provider = "anthropic") => ({
      id, name: `Model ${id}`, provider, reasoning: false, context_window: 1000,
    });
    const deps = makeDeps({
      dispatchLocal: vi.fn().mockResolvedValue({
        type: "models_list", in_reply_to: "x",
        models: [m("a"), m("b")], current: m("ollama-default", "ollama"),
      } as unknown as ServerMessage),
    });
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("list_models")!, {});
    const text = (r.content as { text: string }[])[0].text;
    // In-list entries render WITHOUT the marker …
    expect(text).toContain("anthropic/b — Model b");
    expect(text).not.toContain("anthropic/b — Model b  ← current");
    // … and the out-of-set current gets its own explicit line instead of
    // silently disappearing (plan/161 e2e gap).
    expect(text).toContain("ollama/ollama-default — Model ollama-default  ← current (outside the listed set)");
  });

  test("model_set local passes provider + model_id", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps();
    registerSessionControlTools(pi, deps);
    await call(tools.get("model_set")!, { provider: "openai", model_id: "gpt-x" });
    expect(deps.dispatchLocal).toHaveBeenCalledWith(
      expect.objectContaining({ type: "model_set", provider: "openai", model_id: "gpt-x" }),
    );
  });

  test("model_set with invalid tokens is refused before dispatch (ai-review #107 r11)", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps();
    registerSessionControlTools(pi, deps);
    // Path-like id: passes the charset but trips the `..` lookahead (r6);
    // the r7 guard must refuse client-side without touching dispatchLocal.
    const r = await call(tools.get("model_set")!, { provider: "a/../../x", model_id: "m" });
    const text = (r.content as { text: string }[])[0].text;
    expect(text).toContain("invalid model identifier");
    expect(deps.dispatchLocal).not.toHaveBeenCalled();
  });

  test("spawn_worktree local returns path/branch + mesh hint", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps();
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("spawn_worktree")!, { branch: "feat/x" });
    expect(deps.spawnWorktreeLocal).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "feat/x" }),
    );
    const text = (r.content as { text: string }[])[0].text;
    expect(text).toContain("C:\\proj_work");
    expect(text).toContain("work/x");
    expect(text).toContain("list_peers");
    expect(r.details).toEqual({ ok: true, path: "C:\\proj_work", branch: "work/x" });
  });

  test("spawn_worktree provider without model_id is refused before spawning", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps();
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("spawn_worktree")!, { provider: "anthropic" });
    expect(deps.spawnWorktreeLocal).not.toHaveBeenCalled();
    expect((r.content as { text: string }[])[0].text).toContain("both provider and model_id");
  });

  // Plan/167 — headless flag flows to the local spawn (visible default untouched).
  test("spawn_worktree headless:true flows headless to the local spawn (plan/167)", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps();
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("spawn_worktree")!, { headless: true });
    expect(deps.spawnWorktreeLocal).toHaveBeenCalledWith(
      expect.objectContaining({ headless: true }),
    );
    expect(r.details).toEqual({ ok: true, path: "C:\\proj_work", branch: "work/x" });
  });

  test("spawn_worktree without headless keeps the visible default (plan/167)", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps();
    registerSessionControlTools(pi, deps);
    await call(tools.get("spawn_worktree")!, {});
    expect(deps.spawnWorktreeLocal).toHaveBeenCalledWith(
      expect.objectContaining({ headless: false }),
    );
  });

  test("spawn_worktree headless + target → $rp_control envelope carries headless (plan/167)", async () => {
    const { pi, tools } = makeMockPi();
    const peer = makeMockPeer();
    const deps = makeDeps({ getPeer: () => peer });
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("spawn_worktree")!, { target: "C:\other@p", headless: true });
    expect(peer.request).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        $rp_control: expect.objectContaining({ op: "spawn_worktree", headless: true }),
      }),
      expect.any(Number),
    );
    expect((r.content as { text: string }[])[0].text).toContain("OK");
  });
});

describe("plan/161 session-control tools — remote path", () => {
  test("session_compact with target → $rp_control envelope via peer.request", async () => {
    const { pi, tools } = makeMockPi();
    const peer = makeMockPeer();
    const deps = makeDeps({ getPeer: () => peer });
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("session_compact")!, { target: "other-pc:C:\\p@worker" });
    expect(peer.request).toHaveBeenCalledWith(
      "other-pc:C:\\p@worker",
      { $rp_control: { op: "session_compact" } },
      30_000,
    );
    expect((r.content as { text: string }[])[0].text).toContain("OK");
    expect(deps.dispatchLocal).not.toHaveBeenCalled();
  });

  test("remote failure reply formats as FAILED on target", async () => {
    const { pi, tools } = makeMockPi();
    const peer = makeMockPeer();
    peer.request.mockResolvedValue({
      body: { rp_control_result: { ok: false, action: "model_set", error: "not in registry" } },
    });
    registerSessionControlTools(pi, makeDeps({ getPeer: () => peer }));
    const r = await call(tools.get("model_set")!, {
      provider: "p", model_id: "m", target: "t@w",
    });
    expect((r.content as { text: string }[])[0].text).toContain("FAILED");
    expect((r.content as { text: string }[])[0].text).toContain("t@w");
    expect((r.content as { text: string }[])[0].text).toContain("not in registry");
  });

  test("remote spawn result includes path/branch + mesh hint", async () => {
    const { pi, tools } = makeMockPi();
    const peer = makeMockPeer();
    peer.request.mockResolvedValue({
      body: {
        rp_control_result: {
          ok: true, action: "spawn_worktree",
          message: "Opened terminal tab", path: "/home/u/proj_x", branch: "work/y",
        },
      },
    });
    registerSessionControlTools(pi, makeDeps({ getPeer: () => peer }));
    const r = await call(tools.get("spawn_worktree")!, { branch: "work/y", target: "pc2:/p@w" });
    const text = (r.content as { text: string }[])[0].text;
    expect(text).toContain("/home/u/proj_x");
    expect(text).toContain("list_peers");
  });

  test("self-address target is refused (omit target instead)", async () => {
    const { pi, tools } = makeMockPi();
    const peer = makeMockPeer(); // address "C:\proj@lead"
    const deps = makeDeps({ getPeer: () => peer });
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("session_reset")!, { target: "C:\\proj@lead" });
    expect((r.content as { text: string }[])[0].text).toContain("your own address");
    expect(peer.request).not.toHaveBeenCalled();
    expect(deps.dispatchLocal).not.toHaveBeenCalled();
  });

  test("target without a mesh peer → NOT_IN_SESSION", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps({ getPeer: () => null });
    registerSessionControlTools(pi, deps);
    const r = await call(tools.get("session_compact")!, { target: "t@w" });
    expect((r.content as { text: string }[])[0].text).toContain("Not in a session");
  });

  test("transport failure (timeout) formats without throwing", async () => {
    const { pi, tools } = makeMockPi();
    const peer = makeMockPeer();
    peer.request.mockRejectedValue(new Error("request to t@w timed out after 30000ms"));
    registerSessionControlTools(pi, makeDeps({ getPeer: () => peer }));
    const r = await call(tools.get("list_models")!, { target: "t@w" });
    expect((r.content as { text: string }[])[0].text).toContain("Remote control failed");
    expect(r.details).toEqual({ ok: false });
  });
});

describe("plan/173 agent parameter on the control tools", () => {
  test("spawn_worktree agent:'agy' flows to the local spawn", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps();
    registerSessionControlTools(pi, deps);
    await call(tools.get("spawn_worktree")!, { agent: "agy" });
    expect(deps.spawnWorktreeLocal).toHaveBeenCalledWith(expect.objectContaining({ agent: "agy" }));
  });

  test("spawn_worktree with agent:'pi', null or none keeps the pre-173 request shape", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps();
    registerSessionControlTools(pi, deps);
    await call(tools.get("spawn_worktree")!, { agent: "pi" });
    await call(tools.get("spawn_worktree")!, { agent: null });
    await call(tools.get("spawn_worktree")!, {});
    for (const c of vi.mocked(deps.spawnWorktreeLocal).mock.calls) {
      expect(c[0]).not.toHaveProperty("agent");
    }
  });

  test("list_models agent:'agy' dispatches list_models with the agent locally", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps({
      dispatchLocal: vi.fn().mockResolvedValue({
        type: "models_list", in_reply_to: "x", models: [], agent: "agy",
      } as ServerMessage),
    });
    registerSessionControlTools(pi, deps);
    await call(tools.get("list_models")!, { agent: "agy" });
    expect(deps.dispatchLocal).toHaveBeenCalledWith(
      expect.objectContaining({ type: "list_models", agent: "agy" }),
    );
  });

  test("an unknown agent is refused before anything is dispatched or sent (review of #132)", async () => {
    const { pi, tools } = makeMockPi();
    const peer = makeMockPeer();
    const deps = makeDeps({ getPeer: () => peer });
    registerSessionControlTools(pi, deps);
    const cases = [
      ["list_models", { agent: "copilot" }],
      ["list_models", { agent: "copilot", target: "pc2:C:\\proj@w1" }],
      ["spawn_worktree", { agent: "copilot" }],
      ["spawn_worktree", { agent: "copilot", target: "pc2:C:\\proj@w1" }],
    ] as const;
    for (const [name, params] of cases) {
      const r = await call(tools.get(name)!, params);
      expect((r.content as { text: string }[])[0].text, name).toMatch(/unknown agent "copilot" \(expected "pi" or "agy"\)/);
      expect(r.details, name).toEqual({ ok: false });
    }
    // Nothing left the caller: not to the local session, not to the spawn, not to the peer.
    expect(deps.dispatchLocal).not.toHaveBeenCalled();
    expect(deps.spawnWorktreeLocal).not.toHaveBeenCalled();
    expect(peer.request).not.toHaveBeenCalled();
  });

  test("list_models with a target carries the agent in the control envelope", async () => {
    const { pi, tools } = makeMockPi();
    const peer = makeMockPeer();
    registerSessionControlTools(pi, makeDeps({ getPeer: () => peer }));
    await call(tools.get("list_models")!, { target: "pc2:C:\\proj@w1", agent: "agy" });
    await call(tools.get("list_models")!, { target: "pc2:C:\\proj@w1" });
    expect(peer.request).toHaveBeenNthCalledWith(
      1,
      "pc2:C:\\proj@w1",
      { $rp_control: { op: "list_models", agent: "agy" } },
      expect.any(Number),
    );
    // No agent requested: the envelope is exactly the pre-173 one.
    expect(peer.request).toHaveBeenNthCalledWith(2, "pc2:C:\\proj@w1", { $rp_control: { op: "list_models" } }, expect.any(Number));
  });
});

describe("plan/181 list_models tiers, UTC windows, and filtered AGY inclusion", () => {
  test("renders combined Pi + configured AGY sections with tiers, UTC window status, tags/notes, and hidden count", async () => {
    const { pi, tools } = makeMockPi();
    const deps = makeDeps({
      dispatchLocal: vi.fn().mockResolvedValue({
        type: "models_list",
        in_reply_to: "x",
        models: [
          {
            provider: "zai",
            id: "glm-5.4",
            name: "GLM-5.4",
            reasoning: true,
            context_window: 1_000_000,
            vision: true,
            tier: "strong",
            tags: ["coding", "review"],
          },
          {
            provider: "cheapestinference",
            id: "deepseek-v4.1-flash",
            name: "DeepSeek V4.1 Flash",
            reasoning: true,
            context_window: 128_000,
            vision: false,
            tier: "mid",
            window_utc: "17-01",
            in_window: false,
            note: "Flat-rate evening slot",
          },
          {
            provider: "zai",
            id: "glm-4.6-air",
            name: "GLM 4.6 Air",
            reasoning: false,
            context_window: 128_000,
            vision: false,
            tier: "fast",
            window_utc: "17-01",
            in_window: true,
          },
          {
            provider: "strata",
            id: "strata-flash",
            name: "Strata Flash",
            reasoning: false,
            context_window: 200_000,
            vision: false,
            tier: "fast",
            window_utc: "08-16",
          },
        ],
        current: {
          provider: "zai",
          id: "glm-5.4",
          name: "GLM-5.4",
          reasoning: true,
          context_window: 1_000_000,
          vision: true,
          tier: "strong",
          tags: ["coding", "review"],
        },
        agy_available: true,
        agy_models: [
          {
            provider: "anthropic",
            id: "claude-opus-5-5-high",
            name: "Claude Opus 5.5 (High)",
            reasoning: false,
            context_window: 0,
            vision: false,
            tier: "frontier",
            tags: ["architecture"],
          },
        ],
        agy_hidden_count: 19,
      } as ServerMessage),
    });
    registerSessionControlTools(pi, deps);

    const r = await call(tools.get("list_models")!, {});
    const text = (r.content as { text: string }[])[0].text;
    expect(text).toContain("## Pi (headless:true supported)");
    expect(text).toContain("- zai/glm-5.4 — GLM-5.4  [strong]  (coding, review)  ← current");
    expect(text).toContain("- cheapestinference/deepseek-v4.1-flash — DeepSeek V4.1 Flash  [mid]  [outside window 17-01 UTC]  (Flat-rate evening slot)");
    expect(text).toContain('## AGY (agent:"agy", visible terminal only)');
    expect(text).toContain("- anthropic/claude-opus-5-5-high — Claude Opus 5.5 (High)  [frontier]  (architecture)");
    expect(text).toContain("19 unconfigured/hidden AGY models omitted");

    // ai-review #175: the window label is three-way. An OPEN window says so,
    // a closed one says "outside", and no status stays the plain "window".
    expect(text).toContain("- zai/glm-4.6-air — GLM 4.6 Air  [fast]  [in window 17-01 UTC]");
    expect(text).toContain("- strata/strata-flash — Strata Flash  [fast]  [window 08-16 UTC]");
    expect(text).not.toContain("in window 08-16");
  });

  test("forwards explicit agent:'pi' and include_all:true on local and remote calls", async () => {
    const { pi, tools } = makeMockPi();
    const peer = makeMockPeer();
    const dispatchLocal = vi.fn().mockResolvedValue({
      type: "models_list",
      in_reply_to: "x",
      models: [],
    } as ServerMessage);
    registerSessionControlTools(pi, makeDeps({ getPeer: () => peer, dispatchLocal }));

    await call(tools.get("list_models")!, { agent: "pi", include_all: true });
    expect(dispatchLocal).toHaveBeenCalledWith(
      expect.objectContaining({ type: "list_models", agent: "pi", include_all: true }),
    );

    await call(tools.get("list_models")!, { target: "pc2:C:\\proj@w1", agent: "agy", include_all: true });
    expect(peer.request).toHaveBeenCalledWith(
      "pc2:C:\\proj@w1",
      { $rp_control: { op: "list_models", agent: "agy", include_all: true } },
      expect.any(Number),
    );
  });
});
