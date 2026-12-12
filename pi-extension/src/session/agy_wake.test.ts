import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attemptWakeForInbox,
  buildTerminalWakeLine,
  createAgyWakeState,
  isAgyMcpHost,
} from "./agy_wake.js";
import { readConversationRecord, writeConversationRecord } from "./conversation_registry.js";
import type { InboxStateRecord } from "../mcp/inbox_state.js";

function makeInbox(cwd: string, overrides: Partial<InboxStateRecord> = {}): InboxStateRecord {
  return {
    pid: process.pid,
    ppid: process.pid,
    cwd,
    name: "agy",
    address: `${cwd}@agy`,
    unreadCount: 1,
    lastMessageId: "msg-1",
    updatedAt: Date.now(),
    preview: [{ id: "msg-1", from: `${cwd}@pi`, re: null, at: new Date().toISOString(), bodyPreview: "hi" }],
    ...overrides,
  };
}

describe("agy_wake", () => {
  let tempHome = "";
  const prevHome = process.env["REMOTE_PI_HOME"];

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "remote-pi-agy-wake-test-"));
    process.env["REMOTE_PI_HOME"] = tempHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env["REMOTE_PI_HOME"];
    else process.env["REMOTE_PI_HOME"] = prevHome;
    try { rmSync(tempHome, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test("isAgyMcpHost distinguishes agy from claude", () => {
    expect(isAgyMcpHost("custom", { REMOTE_PI_MCP_HOST: "agy" })).toBe(true);
    expect(isAgyMcpHost("agy", {})).toBe(true);
    expect(isAgyMcpHost("frontend", { ANTIGRAVITY_CONVERSATION_ID: "abc" })).toBe(true);
    expect(isAgyMcpHost("claude", {})).toBe(false);
  });

  test("buildTerminalWakeLine produces clean single-line ASCII prompt without untrusted payload", () => {
    const one = buildTerminalWakeLine(1);
    const three = buildTerminalWakeLine(3);
    expect(one).not.toMatch(/[\r\n]/);
    expect(one).toContain("1 unread mesh message arrived");
    expect(one).toContain("get_messages");
    expect(three).toContain("3 unread mesh messages arrived");
  });

  test("skips terminal wake while conversation is busy (leaves it to PreInvocation/Stop hooks)", async () => {
    const ws = join(tempHome, "ws-busy");
    writeConversationRecord({ conversationId: "conv-busy", workspacePath: ws, hostPid: process.pid, state: "busy" });
    const wakeViaTerminal = vi.fn();

    const outcome = await attemptWakeForInbox(makeInbox(ws), createAgyWakeState(0), {
      isAgyHost: true,
      env: {},
      now: () => 10_000,
      wakeViaTerminal,
    });

    expect(outcome).toEqual({ action: "busy_retry" });
    expect(wakeViaTerminal).not.toHaveBeenCalled();
  });

  test("wakes idle agy CLI conversation via terminal wake and deduplicates repeat checks", async () => {
    const ws = join(tempHome, "ws-idle");
    writeConversationRecord({ conversationId: "conv-idle", workspacePath: ws, hostPid: process.pid, state: "idle" });
    const wakeViaTerminal = vi.fn().mockResolvedValue({ status: "woken" });
    const state = createAgyWakeState(0);

    const first = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "m-1" }), state, {
      isAgyHost: true,
      env: {},
      now: () => 10_000,
      wakeViaTerminal,
    });
    expect(first).toEqual({ action: "woken", via: "terminal_idle" });
    expect(wakeViaTerminal).toHaveBeenCalledTimes(1);
    expect(readConversationRecord("conv-idle")?.lastWokenMessageId).toBe("m-1");

    // Same message again -> deduplicated, no second wake
    const dup = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "m-1" }), state, {
      isAgyHost: true,
      env: {},
      now: () => 11_000,
      wakeViaTerminal,
    });
    expect(dup).toEqual({ action: "already_woken" });
    expect(wakeViaTerminal).toHaveBeenCalledTimes(1);

    // Fresh message while still idle -> wakes again!
    const second = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "m-2" }), state, {
      isAgyHost: true,
      env: {},
      now: () => 12_000,
      wakeViaTerminal,
    });
    expect(second).toEqual({ action: "woken", via: "terminal_idle" });
    expect(wakeViaTerminal).toHaveBeenCalledTimes(2);
    expect(readConversationRecord("conv-idle")?.lastWokenMessageId).toBe("m-2");
  });

  test("releases pendingWake on busy_input and retries cleanly", async () => {
    const ws = join(tempHome, "ws-typing");
    writeConversationRecord({ conversationId: "conv-t", workspacePath: ws, hostPid: process.pid, state: "idle" });
    const wakeViaTerminal = vi.fn().mockResolvedValue({ status: "busy_input" });

    const outcome = await attemptWakeForInbox(makeInbox(ws), createAgyWakeState(0), {
      isAgyHost: true,
      env: {},
      now: () => 10_000,
      wakeViaTerminal,
    });

    expect(outcome).toEqual({ action: "busy_retry" });
    expect(readConversationRecord("conv-t")?.pendingWake).toBeNull();
    expect(readConversationRecord("conv-t")?.lastWokenKey).toBeNull();
  });

  test("prefers native agentapi when ANTIGRAVITY_LS_ADDRESS is present (Hub/Desktop)", async () => {
    const ws = join(tempHome, "ws-hub");
    writeConversationRecord({ conversationId: "conv-hub", workspacePath: ws, hostPid: process.pid, state: "idle" });
    const wakeViaAgentApi = vi.fn().mockReturnValue(true);
    const wakeViaTerminal = vi.fn();

    const outcome = await attemptWakeForInbox(makeInbox(ws), createAgyWakeState(0), {
      isAgyHost: true,
      env: { ANTIGRAVITY_LS_ADDRESS: "localhost:12345" },
      now: () => 10_000,
      wakeViaAgentApi,
      wakeViaTerminal,
    });

    expect(outcome).toEqual({ action: "woken", via: "agentapi" });
    expect(wakeViaAgentApi).toHaveBeenCalledTimes(1);
    expect(wakeViaTerminal).not.toHaveBeenCalled();
  });

  test("cold-start agy CLI (no conversation yet): waits grace period then wakes once per unread state", async () => {
    const ws = join(tempHome, "ws-cold");
    const wakeViaTerminal = vi.fn().mockResolvedValue({ status: "woken" });
    const state = createAgyWakeState(1_000);

    // Within 1500ms cold-start grace window -> waits remaining ms
    const early = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "cold-1" }), state, {
      isAgyHost: true,
      env: {},
      coldStartGraceMs: 1_500,
      now: () => 1_400,
      wakeViaTerminal,
    });
    expect(early).toEqual({ action: "wait_cold_start", delayMs: 1_100 });
    expect(wakeViaTerminal).not.toHaveBeenCalled();

    // Past grace window -> wakes via terminal_cold
    const woke = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "cold-1" }), state, {
      isAgyHost: true,
      env: {},
      coldStartGraceMs: 1_500,
      now: () => 3_000,
      wakeViaTerminal,
    });
    expect(woke).toEqual({ action: "woken", via: "terminal_cold" });
    expect(wakeViaTerminal).toHaveBeenCalledTimes(1);

    // Same unread state -> deduplicated
    const dup = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "cold-1" }), state, {
      isAgyHost: true,
      env: {},
      coldStartGraceMs: 1_500,
      now: () => 4_000,
      wakeViaTerminal,
    });
    expect(dup).toEqual({ action: "already_woken" });
    expect(wakeViaTerminal).toHaveBeenCalledTimes(1);
  });

  test("non-agy MCP host (e.g. Claude) never triggers terminal wake", async () => {
    const ws = join(tempHome, "ws-claude");
    const wakeViaTerminal = vi.fn();
    const outcome = await attemptWakeForInbox(makeInbox(ws, { name: "claude" }), createAgyWakeState(0), {
      isAgyHost: false,
      env: {},
      now: () => 10_000,
      wakeViaTerminal,
    });
    expect(outcome).toEqual({ action: "no_wake_channel" });
    expect(wakeViaTerminal).not.toHaveBeenCalled();
  });
});
