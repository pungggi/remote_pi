/**
 * Plan/28 Wave B — unit tests for action handlers.
 *
 * Each handler gets:
 *   - happy path → asserts `action_ok` (or `models_list`) shape
 *   - failure path → asserts `action_error` with structured `error` field
 *
 * No global state; everything passes through `ActionPi`/`ActionCtx`/
 * `ActionModelRegistry` interfaces — easy fakes, fast (synchronous where
 * possible).
 */

import { describe, expect, test } from "vitest";
import {
  handleSessionCompact,
  handleSessionNew,
  handleSessionShutdown,
  handleModelSet,
  handleThinkingSet,
  handleListModels,
  wireFromModel,
  type ActionCtx,
  type ActionPi,
  type ActionModelRegistry,
  type SdkModelLike,
} from "./handlers.js";
import type { ServerMessage } from "../protocol/types.js";

function makeSender() {
  const sent: ServerMessage[] = [];
  return {
    sent,
    send(msg: ServerMessage): void {
      sent.push(msg);
    },
  };
}

function fakePi(overrides: Partial<ActionPi> = {}): ActionPi {
  return {
    setModel: async () => true,
    setThinkingLevel: () => {},
    ...overrides,
  };
}

const sampleModel: SdkModelLike = {
  id: "claude-opus-4-7",
  name: "Claude Opus 4.7",
  provider: "anthropic",
  reasoning: true,
  contextWindow: 200_000,
};

function fakeRegistry(catalog: SdkModelLike[]): ActionModelRegistry {
  let refreshed = 0;
  return {
    refresh: () => { refreshed += 1; },
    getAvailable: () => catalog,
    find: (provider, modelId) =>
      catalog.find((m) => m.provider === provider && m.id === modelId),
    // expose refresh counter via a closure read for tests that care
    get _refreshes() { return refreshed; },
  } as ActionModelRegistry & { _refreshes: number };
}

// ── session_compact ────────────────────────────────────────────────────────

describe("handleSessionCompact", () => {
  test("calls ctx.compact() with an English-summary instruction and replies action_ok", () => {
    const compactArgs: unknown[] = [];
    const ctx: ActionCtx = { compact: (opts) => { compactArgs.push(opts); } };
    const sender = makeSender();
    handleSessionCompact(ctx, sender, { type: "session_compact", id: "r1" });
    expect(compactArgs).toHaveLength(1);
    // The summary must be forced to English (surfaced via the `compaction` msg).
    expect(JSON.stringify(compactArgs[0])).toMatch(/English/i);
    expect(sender.sent).toEqual([
      { type: "action_ok", in_reply_to: "r1", action: "session_compact" },
    ]);
  });

  test("returns action_error when ctx is null", () => {
    const sender = makeSender();
    handleSessionCompact(null, sender, { type: "session_compact", id: "r1" });
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]).toMatchObject({
      type: "action_error",
      in_reply_to: "r1",
      action: "session_compact",
      error: expect.stringContaining("compact unavailable"),
    });
  });

  test("returns action_error when ctx.compact throws", () => {
    const ctx: ActionCtx = { compact: () => { throw new Error("boom"); } };
    const sender = makeSender();
    handleSessionCompact(ctx, sender, { type: "session_compact", id: "r1" });
    expect(sender.sent[0]).toMatchObject({
      type: "action_error",
      error: "boom",
    });
  });
});

// ── session_new ────────────────────────────────────────────────────────────

describe("handleSessionNew", () => {
  test("happy path → action_ok + returns true (drives Pi-side reset)", async () => {
    const ctx: ActionCtx = { newSession: async () => ({ cancelled: false }) };
    const sender = makeSender();
    const created = await handleSessionNew(ctx, sender, { type: "session_new", id: "r2" });
    expect(created).toBe(true);
    expect(sender.sent).toEqual([
      { type: "action_ok", in_reply_to: "r2", action: "session_new" },
    ]);
  });

  test("cancelled by extension hook → action_error + returns false (no reset)", async () => {
    const ctx: ActionCtx = { newSession: async () => ({ cancelled: true }) };
    const sender = makeSender();
    const created = await handleSessionNew(ctx, sender, { type: "session_new", id: "r2" });
    expect(created).toBe(false);
    expect(sender.sent[0]).toMatchObject({
      type: "action_error",
      action: "session_new",
      error: expect.stringContaining("cancelled"),
    });
  });

  test("ctx without newSession → action_error + returns false (no reset)", async () => {
    const sender = makeSender();
    const created = await handleSessionNew({}, sender, { type: "session_new", id: "r2" });
    expect(created).toBe(false);
    expect(sender.sent[0]).toMatchObject({
      type: "action_error",
      error: expect.stringContaining("newSession unavailable"),
    });
  });

  test("re-captures the fresh withSession ctx via onReplaced (avoids stale ctx)", async () => {
    // Simulate the SDK invoking withSession with a fresh, command-capable ctx
    // bound to the replacement session — exactly what makes the captured ctx
    // stale. handleSessionNew must forward that fresh ctx to onReplaced.
    const freshCtx: ActionCtx = {
      compact: () => undefined,
      newSession: async () => ({ cancelled: false }),
    };
    const ctx: ActionCtx = {
      newSession: async (opts) => {
        await opts?.withSession?.(freshCtx);
        return { cancelled: false };
      },
    };
    const sender = makeSender();
    let recaptured: ActionCtx | null = null;
    const created = await handleSessionNew(
      ctx,
      sender,
      { type: "session_new", id: "r2" },
      (c) => { recaptured = c; },
    );
    expect(created).toBe(true);
    expect(recaptured).toBe(freshCtx);
  });
});

// ── session_shutdown ───────────────────────────────────────────────────────

describe("handleSessionShutdown", () => {
  test("requests shutdown before acknowledging success", () => {
    const calls: string[] = [];
    const ctx: ActionCtx = {
      isIdle: () => true,
      shutdown: () => { calls.push("shutdown"); },
    };
    const sender = makeSender();
    const accepted = handleSessionShutdown(ctx, sender, { type: "session_shutdown", id: "q1" });
    calls.push(sender.sent[0]?.type ?? "missing");
    expect(accepted).toBe(true);
    expect(calls).toEqual(["shutdown", "action_ok"]);
    expect(sender.sent).toEqual([
      { type: "action_ok", in_reply_to: "q1", action: "session_shutdown" },
    ]);
  });

  test("busy session returns action_error without requesting shutdown or acceptance", () => {
    let shutdownCalled = false;
    const ctx: ActionCtx = {
      isIdle: () => false,
      shutdown: () => { shutdownCalled = true; },
    };
    const sender = makeSender();
    const accepted = handleSessionShutdown(ctx, sender, { type: "session_shutdown", id: "busy" });

    expect(accepted).toBe(false);
    expect(shutdownCalled).toBe(false);
    expect(sender.sent).toEqual([{
      type: "action_error",
      in_reply_to: "busy",
      action: "session_shutdown",
      error: "Session is busy — wait for the current turn to finish before quitting",
    }]);
  });

  test("busy + defer_if_busy (plan/166 mesh path) accepts and defers instead of refusing", () => {
    let shutdownCalled = false;
    const ctx: ActionCtx = {
      isIdle: () => false,
      shutdown: () => { shutdownCalled = true; },
    };
    const sender = makeSender();
    const accepted = handleSessionShutdown(ctx, sender, { type: "session_shutdown", id: "q3", defer_if_busy: true });

    expect(accepted).toBe(true);
    expect(shutdownCalled).toBe(true);
    expect(sender.sent).toEqual([
      { type: "action_ok", in_reply_to: "q3", action: "session_shutdown" },
    ]);
  });

  test("missing or throwing shutdown returns action_error without acceptance", () => {
    for (const ctx of [null, { shutdown: () => { throw new Error("stale ctx"); } }] as (ActionCtx | null)[]) {
      const sender = makeSender();
      const accepted = handleSessionShutdown(ctx, sender, { type: "session_shutdown", id: "q2" });
      expect(accepted).toBe(false);
      expect(sender.sent).toHaveLength(1);
      expect(sender.sent[0]).toMatchObject({ type: "action_error", action: "session_shutdown" });
    }
  });
});

// ── thinking_set ───────────────────────────────────────────────────────────

describe("handleThinkingSet", () => {
  test("forwards level to pi.setThinkingLevel and replies action_ok", () => {
    const calls: string[] = [];
    const pi = fakePi({ setThinkingLevel: (lvl) => { calls.push(lvl); } });
    const sender = makeSender();
    handleThinkingSet(pi, sender, { type: "thinking_set", id: "r3", level: "high" });
    expect(calls).toEqual(["high"]);
    expect(sender.sent).toEqual([
      { type: "action_ok", in_reply_to: "r3", action: "thinking_set" },
    ]);
  });

  test("setThinkingLevel throwing surfaces as action_error", () => {
    const pi = fakePi({ setThinkingLevel: () => { throw new Error("nope"); } });
    const sender = makeSender();
    handleThinkingSet(pi, sender, { type: "thinking_set", id: "r3", level: "low" });
    expect(sender.sent[0]).toMatchObject({
      type: "action_error",
      action: "thinking_set",
      error: "nope",
    });
  });
});

// ── model_set ──────────────────────────────────────────────────────────────

describe("handleModelSet", () => {
  test("happy path → refreshes, looks up, sets, action_ok", async () => {
    const reg = fakeRegistry([sampleModel]);
    const setModelArgs: SdkModelLike[] = [];
    const pi = fakePi({
      setModel: async (m) => { setModelArgs.push(m as SdkModelLike); return true; },
    });
    const sender = makeSender();
    await handleModelSet(pi, null, reg, sender, {
      type: "model_set", id: "r4", provider: "anthropic", model_id: "claude-opus-4-7",
    });
    expect(setModelArgs).toHaveLength(1);
    expect(setModelArgs[0].id).toBe("claude-opus-4-7");
    expect(sender.sent[0]).toMatchObject({
      type: "action_ok", action: "model_set",
    });
  });

  test("unknown model → action_error", async () => {
    const reg = fakeRegistry([sampleModel]);
    const sender = makeSender();
    await handleModelSet(fakePi(), null, reg, sender, {
      type: "model_set", id: "r4", provider: "anthropic", model_id: "nope-3",
    });
    expect(sender.sent[0]).toMatchObject({
      type: "action_error",
      error: expect.stringContaining("not in registry"),
    });
  });

  test("setModel returning false (no auth) → action_error", async () => {
    const reg = fakeRegistry([sampleModel]);
    const pi = fakePi({ setModel: async () => false });
    const sender = makeSender();
    await handleModelSet(pi, null, reg, sender, {
      type: "model_set", id: "r4", provider: "anthropic", model_id: "claude-opus-4-7",
    });
    expect(sender.sent[0]).toMatchObject({
      type: "action_error",
      error: expect.stringContaining("no auth configured"),
    });
  });

  test("persists the change via onPersist after a successful live set", async () => {
    const reg = fakeRegistry([sampleModel]);
    const pi = fakePi({ setModel: async () => true });
    const sender = makeSender();
    const persisted: Array<{ provider: string; modelId: string }> = [];
    await handleModelSet(
      pi, null, reg, sender,
      { type: "model_set", id: "r4", provider: "anthropic", model_id: "claude-opus-4-7" },
      (provider, modelId) => persisted.push({ provider, modelId }),
    );
    // onPersist receives the resolved model's provider/id so it survives restart.
    expect(persisted).toEqual([{ provider: "anthropic", modelId: "claude-opus-4-7" }]);
  });

  test("does NOT persist when the live set fails (no auth)", async () => {
    const reg = fakeRegistry([sampleModel]);
    const pi = fakePi({ setModel: async () => false });
    const sender = makeSender();
    let persistCalls = 0;
    await handleModelSet(
      pi, null, reg, sender,
      { type: "model_set", id: "r4", provider: "anthropic", model_id: "claude-opus-4-7" },
      () => { persistCalls += 1; },
    );
    expect(persistCalls).toBe(0);
    expect(sender.sent[0]).toMatchObject({ type: "action_error" });
  });

  test("does NOT persist when the model is unknown", async () => {
    const reg = fakeRegistry([sampleModel]);
    const sender = makeSender();
    let persistCalls = 0;
    await handleModelSet(
      fakePi(), null, reg, sender,
      { type: "model_set", id: "r4", provider: "anthropic", model_id: "nope-3" },
      () => { persistCalls += 1; },
    );
    expect(persistCalls).toBe(0);
  });
});

// ── list_models ────────────────────────────────────────────────────────────

describe("handleListModels", () => {
  test("returns wire-shaped catalog with current echo when ctx.getModel is set", async () => {
    const reg = fakeRegistry([sampleModel]);
    const ctx: ActionCtx = { getModel: () => sampleModel };
    const sender = makeSender();
    await handleListModels(ctx, reg, sender, { type: "list_models", id: "r5" });
    const reply = sender.sent[0];
    expect(reply.type).toBe("models_list");
    if (reply.type !== "models_list") throw new Error("type guard");
    expect(reply.in_reply_to).toBe("r5");
    expect(reply.models).toEqual([
      {
        id: "claude-opus-4-7",
        name: "Claude Opus 4.7",
        provider: "anthropic",
        reasoning: true,
        context_window: 200_000,
        vision: false,
      },
    ]);
    expect(reply.current).toEqual(reply.models[0]);
  });

  test("omits `current` when ctx.getModel is undefined", async () => {
    const reg = fakeRegistry([sampleModel]);
    const sender = makeSender();
    await handleListModels(null, reg, sender, { type: "list_models", id: "r5" });
    const reply = sender.sent[0];
    expect(reply.type).toBe("models_list");
    if (reply.type !== "models_list") throw new Error("type guard");
    expect(reply.current).toBeUndefined();
  });

  test("prefers ctx.modelRegistry over the fallback registry", async () => {
    const fallback = fakeRegistry([sampleModel]);
    const liveModel: SdkModelLike = {
      id: "gpt-oss-20b",
      name: "GPT OSS 20B",
      provider: "lemonade",
      reasoning: false,
      contextWindow: 131_072,
    };
    const live = fakeRegistry([liveModel]);
    const ctx: ActionCtx = { modelRegistry: live };
    const sender = makeSender();
    await handleListModels(ctx, fallback, sender, { type: "list_models", id: "r5" });
    const reply = sender.sent[0];
    expect(reply.type).toBe("models_list");
    if (reply.type !== "models_list") throw new Error("type guard");
    expect(reply.models).toEqual([
      {
        id: "gpt-oss-20b",
        name: "GPT OSS 20B",
        provider: "lemonade",
        reasoning: false,
        context_window: 131_072,
        vision: false,
      },
    ]);
  });

  test("enriches Pi models with profiles, sorts by tier, hides hidden:true unless include_all", async () => {
    const fastModel: SdkModelLike = {
      id: "local-fast",
      name: "Local Fast",
      provider: "strata",
      reasoning: false,
      contextWindow: 65_536,
    };
    const hiddenModel: SdkModelLike = {
      id: "old-model",
      name: "Old",
      provider: "legacy",
      reasoning: false,
      contextWindow: 8_000,
    };
    const reg = fakeRegistry([fastModel, hiddenModel, sampleModel]);
    const ctx: ActionCtx = { getModel: () => sampleModel };
    const profiles = {
      models: {
        "strata/local-fast": { tier: "fast" as const, tags: ["local"] },
        "anthropic/claude-opus-4-7": { tier: "frontier" as const, note: "Best reasoning" },
        "legacy/old-model": { hidden: true },
      },
    };
    const sender = makeSender();
    await handleListModels(ctx, reg, sender, { type: "list_models", id: "r6" }, { profiles });
    const reply = sender.sent[0];
    expect(reply.type).toBe("models_list");
    if (reply.type !== "models_list") throw new Error("type guard");
    expect(reply.models.map((m) => m.id)).toEqual(["claude-opus-4-7", "local-fast"]);
    expect(reply.models[0]).toMatchObject({ tier: "frontier", note: "Best reasoning" });
    expect(reply.current).toMatchObject({ id: "claude-opus-4-7", tier: "frontier" });
    expect(reply.pi_hidden_count).toBe(1);

    const senderAll = makeSender();
    await handleListModels(ctx, reg, senderAll, { type: "list_models", id: "r7", include_all: true }, { profiles });
    const replyAll = senderAll.sent[0];
    if (replyAll.type !== "models_list") throw new Error("type guard");
    expect(replyAll.models).toHaveLength(3);
    expect(replyAll.pi_hidden_count).toBeUndefined();
  });

  test("registry refresh failure surfaces as error envelope", async () => {
    const reg: ActionModelRegistry = {
      refresh: () => { throw new Error("models.json malformed"); },
      getAvailable: () => [],
      find: () => undefined,
    };
    const sender = makeSender();
    await handleListModels(null, reg, sender, { type: "list_models", id: "r5" });
    expect(sender.sent[0]).toMatchObject({
      type: "error",
      in_reply_to: "r5",
      code: "internal_error",
      message: expect.stringContaining("models.json malformed"),
    });
  });

  test("Pi 0.83 — returns exactly ctx.scopedModels when scoping is configured", async () => {
    // ctx.scopedModels is the core's authoritative resolution (same set
    // `/scoped-models` shows); list_models must echo it verbatim, ignoring
    // the registry's wider catalogue.
    const a = { ...sampleModel, id: "glm-5.2", provider: "zai", name: "GLM 5.2" };
    const b = { ...sampleModel, id: "grok-4.5", provider: "xai", name: "Grok 4.5" };
    const c = { ...sampleModel, id: "other", provider: "foo", name: "Other" };
    const reg = fakeRegistry([a, b, c]);
    const ctx: ActionCtx = { scopedModels: [{ model: a }, { model: b }] };
    const sender = makeSender();
    await handleListModels(ctx, reg, sender, { type: "list_models", id: "r5" });
    const reply = sender.sent[0];
    if (reply.type !== "models_list") throw new Error("expected models_list");
    expect(reply.models.map((m) => m.id).sort()).toEqual(["glm-5.2", "grok-4.5"]);
  });

  test("Pi 0.83 — empty ctx.scopedModels means no scoping → whole catalogue", async () => {
    const a = { ...sampleModel, id: "glm-5.2", provider: "zai", name: "GLM 5.2" };
    const b = { ...sampleModel, id: "grok-4.5", provider: "xai", name: "Grok 4.5" };
    const reg = fakeRegistry([a, b]);
    const ctx: ActionCtx = { scopedModels: [] };
    const sender = makeSender();
    await handleListModels(ctx, reg, sender, { type: "list_models", id: "r5" });
    const reply = sender.sent[0];
    if (reply.type !== "models_list") throw new Error("expected models_list");
    expect(reply.models.map((m) => m.id).sort()).toEqual(["glm-5.2", "grok-4.5"]);
  });
});

// ── wireFromModel ──────────────────────────────────────────────────────────

describe("wireFromModel", () => {
  test("maps SDK Model fields to wire schema 1:1 (camelCase → snake_case)", () => {
    expect(wireFromModel(sampleModel)).toEqual({
      id: "claude-opus-4-7",
      name: "Claude Opus 4.7",
      provider: "anthropic",
      reasoning: true,
      context_window: 200_000,
      vision: false,  // sampleModel has no `input` → text-only
    });
  });

  // Plan/30: `vision` reflects whether the model's `input` includes "image".
  test("vision=true when model.input includes \"image\"", () => {
    const visionModel: SdkModelLike = { ...sampleModel, input: ["text", "image"] };
    expect(wireFromModel(visionModel).vision).toBe(true);
  });

  test("vision=false when model.input is text-only", () => {
    const textOnly: SdkModelLike = { ...sampleModel, input: ["text"] };
    expect(wireFromModel(textOnly).vision).toBe(false);
  });
});
