import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess, spawn } from "node:child_process";
import {
  attemptWakeForInbox,
  buildTerminalWakeLine,
  createAgyWakeState,
  isAgyMcpHost,
  sanitizeTerminalWakeText,
  wakeAgyTerminal,
} from "./agy_wake.js";
import {
  buildWakeDedupKey,
  markConversationWoken,
  readConversationRecord,
  writeConversationRecord,
} from "./conversation_registry.js";
import type { InboxStateRecord } from "../mcp/inbox_state.js";

function makeFakeSpawn(outcomes: Array<{ code?: number | null; stderr?: string; error?: Error }>) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  let idx = 0;
  const fakeSpawn = ((cmd: string, args: string[] = []) => {
    calls.push({ cmd, args: [...args] });
    const spec = outcomes[Math.min(idx++, outcomes.length - 1)] ?? { code: 0 };
    const child = new EventEmitter() as unknown as ChildProcess & { stderr: EventEmitter };
    child.stderr = new EventEmitter() as unknown as ChildProcess["stderr"] & EventEmitter;
    child.kill = vi.fn().mockReturnValue(true);
    queueMicrotask(() => {
      if (spec.stderr) child.stderr.emit("data", Buffer.from(spec.stderr));
      if (spec.error) child.emit("error", spec.error);
      else child.emit("close", spec.code ?? 0);
    });
    return child;
  }) as unknown as typeof spawn;
  return { fakeSpawn, calls };
}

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

  test("isAgyMcpHost distinguishes agy from claude and honors explicit non-agy REMOTE_PI_MCP_HOST", () => {
    expect(isAgyMcpHost("custom", { REMOTE_PI_MCP_HOST: "agy" })).toBe(true);
    expect(isAgyMcpHost("agy", {})).toBe(true);
    expect(isAgyMcpHost("frontend", { ANTIGRAVITY_CONVERSATION_ID: "abc" })).toBe(true);
    expect(isAgyMcpHost("claude", {})).toBe(false);
    // Explicit non-agy host wins even inside an `agy`-named folder or shell carrying ANTIGRAVITY_* env
    expect(isAgyMcpHost("agy", { REMOTE_PI_MCP_HOST: "claude", ANTIGRAVITY_LS_ADDRESS: "localhost:9" })).toBe(false);
  });

  test("sanitizeTerminalWakeText strips C0, DEL (0x7F), and C1 (0x80-0x9F) controls", () => {
    expect(sanitizeTerminalWakeText("hello\r\n\t\x1b[31m\x7f\x9bworld")).toBe("hello [31m world");
    expect(sanitizeTerminalWakeText("\x00\x1f\x7f\x85")).toBe("");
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

    // Fresh message while still idle after cooldown -> wakes again!
    const second = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "m-2" }), state, {
      isAgyHost: true,
      env: {},
      now: () => 20_000,
      wakeViaTerminal,
    });
    expect(second).toEqual({ action: "woken", via: "terminal_idle" });
    expect(wakeViaTerminal).toHaveBeenCalledTimes(2);
    expect(readConversationRecord("conv-idle")?.lastWokenMessageId).toBe("m-2");
  });

  test("enforces post-terminal-wake cooldown to avoid double-injection on rapid bursts", async () => {
    const ws = join(tempHome, "ws-burst");
    writeConversationRecord({ conversationId: "conv-b", workspacePath: ws, hostPid: process.pid, state: "idle" });
    const wakeViaTerminal = vi.fn().mockResolvedValue({ status: "woken" });
    const state = createAgyWakeState(0);

    const first = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "m-1", unreadCount: 1 }), state, {
      isAgyHost: true,
      env: {},
      terminalWakeCooldownMs: 4_000,
      now: () => 10_000,
      wakeViaTerminal,
    });
    expect(first).toEqual({ action: "woken", via: "terminal_idle" });

    // Second message 1s later while hooks haven't flipped state to busy yet -> busy_retry (no double wake)
    const burst = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "m-2", unreadCount: 2 }), state, {
      isAgyHost: true,
      env: {},
      terminalWakeCooldownMs: 4_000,
      now: () => 11_000,
      wakeViaTerminal,
    });
    expect(burst).toEqual({ action: "busy_retry" });
    expect(wakeViaTerminal).toHaveBeenCalledTimes(1);
  });

  test("returns busy_retry when another watcher holds an active pendingWake, and releases pendingWake on rejection", async () => {
    const ws = join(tempHome, "ws-claim");
    const dedupKey = buildWakeDedupKey("conv-p", "m-1", 1);
    writeConversationRecord({
      conversationId: "conv-p",
      workspacePath: ws,
      hostPid: process.pid,
      state: "idle",
      pendingWake: { key: dedupKey, pid: process.pid, claimedAt: 9_500 },
    });
    const wakeViaTerminal = vi.fn();

    const contended = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "m-1" }), createAgyWakeState(0), {
      isAgyHost: true,
      env: {},
      now: () => 10_000,
      wakeViaTerminal,
    });
    expect(contended).toEqual({ action: "busy_retry" });
    expect(wakeViaTerminal).not.toHaveBeenCalled();

    // Clear pendingWake and simulate wakeViaTerminal rejecting -> pendingWake must NOT leak on disk
    writeConversationRecord({
      conversationId: "conv-p",
      workspacePath: ws,
      hostPid: process.pid,
      state: "idle",
      pendingWake: null,
    });
    const failingWake = vi.fn().mockRejectedValue(new Error("spawn exploded"));
    await expect(
      attemptWakeForInbox(makeInbox(ws, { lastMessageId: "m-1" }), createAgyWakeState(0), {
        isAgyHost: true,
        env: {},
        now: () => 10_000,
        wakeViaTerminal: failingWake,
      }),
    ).rejects.toThrow("spawn exploded");
    expect(readConversationRecord("conv-p")?.pendingWake).toBeNull();
  });

  test("Hub agentapi returning false returns busy_retry unless lastWokenKey was committed", async () => {
    const ws = join(tempHome, "ws-hub-race");
    writeConversationRecord({ conversationId: "conv-r", workspacePath: ws, hostPid: process.pid, state: "idle" });

    // Sidecar raced / busy -> not committed -> busy_retry
    const retry = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "m-1" }), createAgyWakeState(0), {
      isAgyHost: true,
      env: { ANTIGRAVITY_LS_ADDRESS: "localhost:12345" },
      now: () => 10_000,
      wakeViaAgentApi: () => false,
    });
    expect(retry).toEqual({ action: "busy_retry" });

    // Sidecar committed lastWokenKey before wakeViaAgentApi returned false -> already_woken
    const committed = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "m-1" }), createAgyWakeState(0), {
      isAgyHost: true,
      env: { ANTIGRAVITY_LS_ADDRESS: "localhost:12345" },
      now: () => 10_000,
      wakeViaAgentApi: () => {
        markConversationWoken("conv-r", "m-1", 1);
        return false;
      },
    });
    expect(committed).toEqual({ action: "already_woken" });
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

    // Same unread state after cooldown -> deduplicated by lastColdStartWokenKey
    const dup = await attemptWakeForInbox(makeInbox(ws, { lastMessageId: "cold-1" }), state, {
      isAgyHost: true,
      env: {},
      coldStartGraceMs: 1_500,
      now: () => 10_000,
      wakeViaTerminal,
    });
    expect(dup).toEqual({ action: "already_woken" });
    expect(wakeViaTerminal).toHaveBeenCalledTimes(1);
  });

  test("wakeAgyTerminal maps Windows exit codes, stderr diagnostics, and guards POSIX tmux", async () => {
    // targetPid <= 0 -> no_console without spawning
    const emptySpawn = makeFakeSpawn([{ code: 0 }]);
    expect(
      await wakeAgyTerminal({ targetPid: 0, text: "hi", platform: "win32", env: {} }, { spawn: emptySpawn.fakeSpawn, scriptPath: "C:\\wake.ps1" }),
    ).toEqual({ status: "no_console" });
    expect(emptySpawn.calls).toHaveLength(0);

    // Windows exit codes 0 / 20 / 10 / 1+stderr
    for (const [code, expected] of [
      [0, { status: "woken" }],
      [20, { status: "busy_input" }],
      [10, { status: "no_console" }],
      [11, { status: "no_console" }],
    ] as const) {
      const s = makeFakeSpawn([{ code }]);
      expect(
        await wakeAgyTerminal({ targetPid: 1234, text: "hello", platform: "win32", env: {} }, { spawn: s.fakeSpawn, scriptPath: "C:\\wake.ps1" }),
      ).toEqual(expected);
    }

    const errSpawn = makeFakeSpawn([{ code: 1, stderr: "csc blocked" }]);
    expect(
      await wakeAgyTerminal({ targetPid: 1234, text: "hello", platform: "win32", env: {} }, { spawn: errSpawn.fakeSpawn, scriptPath: "C:\\wake.ps1" }),
    ).toEqual({ status: "error", detail: "console_wake exited with code 1: csc blocked" });

    // POSIX tmux without TMUX_PANE -> refuses (no_console) instead of typing into active pane
    const noPaneSpawn = makeFakeSpawn([{ code: 0 }]);
    expect(
      await wakeAgyTerminal({ targetPid: 1234, text: "hello", platform: "linux", env: { TMUX: "/tmp/tmux,1,0" } }, { spawn: noPaneSpawn.fakeSpawn }),
    ).toEqual({ status: "no_console" });
    expect(noPaneSpawn.calls).toHaveLength(0);

    // POSIX tmux with TMUX_PANE passes `-t <pane> -l -- <sanitized>` and Enter
    const tmuxSpawn = makeFakeSpawn([{ code: 0 }, { code: 0 }]);
    expect(
      await wakeAgyTerminal(
        { targetPid: 1234, text: "-leading\nline\x9b", platform: "linux", env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%7" } },
        { spawn: tmuxSpawn.fakeSpawn },
      ),
    ).toEqual({ status: "woken" });
    expect(tmuxSpawn.calls).toEqual([
      { cmd: "tmux", args: ["send-keys", "-t", "%7", "-l", "--", "-leading line"] },
      { cmd: "tmux", args: ["send-keys", "-t", "%7", "Enter"] },
    ]);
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

  test("Grok Build host (canTerminalWake, not agy) wakes cold-start and idle sessions at the resolved TUI pid", async () => {
    const ws = join(tempHome, "ws-grok");
    const wakeViaTerminal = vi.fn().mockResolvedValue({ status: "woken" });
    // mesh_server runs under grok's runtime node; the resolved TUI pid is
    // 30584 (`hostPid`, the wake target). The server records the TUI pid as
    // the inbox `ppid`; the hook record's hostPid must be a LIVE pid (the
    // registry prunes records of dead hosts), so it is this test process,
    // as in the agy tests above. `deps.hostPid` decides where the keys go.
    const grokInbox = (overrides: Partial<InboxStateRecord> = {}) =>
      makeInbox(ws, { name: "grok", ppid: process.pid, ...overrides });

    // Cold start: no conversation record (Grok has no lifecycle hooks installed).
    const cold = await attemptWakeForInbox(grokInbox({ lastMessageId: "g-1" }), createAgyWakeState(0), {
      isAgyHost: false,
      canTerminalWake: true,
      hostPid: 30584,
      env: {},
      now: () => 10_000,
      wakeViaTerminal,
    });
    expect(cold).toEqual({ action: "woken", via: "terminal_cold" });
    expect(wakeViaTerminal).toHaveBeenCalledWith(expect.objectContaining({ targetPid: 30584 }));

    // Without the flag the same host has no wake channel (as before this change).
    wakeViaTerminal.mockClear();
    const none = await attemptWakeForInbox(grokInbox({ lastMessageId: "g-0" }), createAgyWakeState(0), {
      isAgyHost: false,
      env: {},
      now: () => 10_000,
      wakeViaTerminal,
    });
    expect(none).toEqual({ action: "no_wake_channel" });
    expect(wakeViaTerminal).not.toHaveBeenCalled();
    wakeViaTerminal.mockClear();

    // Idle record (hook-written, hostPid = the TUI): woken once, at the TUI pid.
    writeConversationRecord({ conversationId: "grok-conv", workspacePath: ws, hostPid: process.pid, state: "idle" });
    wakeViaTerminal.mockClear();
    const idle = await attemptWakeForInbox(grokInbox({ lastMessageId: "g-2" }), createAgyWakeState(0), {
      isAgyHost: false,
      canTerminalWake: true,
      hostPid: 30584,
      env: {},
      now: () => 10_000,
      wakeViaTerminal,
    });
    expect(idle).toEqual({ action: "woken", via: "terminal_idle" });
    expect(wakeViaTerminal).toHaveBeenCalledTimes(1);
    expect(wakeViaTerminal).toHaveBeenCalledWith(expect.objectContaining({ targetPid: 30584 }));

    // Busy record: left alone, like agy.
    writeConversationRecord({ conversationId: "grok-conv", workspacePath: ws, hostPid: process.pid, state: "busy" });
    const busy = await attemptWakeForInbox(grokInbox({ lastMessageId: "g-3" }), createAgyWakeState(0), {
      isAgyHost: false,
      canTerminalWake: true,
      hostPid: 30584,
      env: {},
      now: () => 10_000,
      wakeViaTerminal,
    });
    expect(busy).toEqual({ action: "busy_retry" });
    expect(wakeViaTerminal).toHaveBeenCalledTimes(1);
  });

  test("R1-6: ANTIGRAVITY_* in the environment does not switch off a Grok host's terminal wake", async () => {
    const ws = join(tempHome, "ws-grok-hub-shell");
    const wakeViaTerminal = vi.fn().mockResolvedValue({ status: "woken" });
    const wakeViaAgentApi = vi.fn().mockReturnValue(true);
    const hubEnv = { ANTIGRAVITY_LS_ADDRESS: "localhost:12345", ANTIGRAVITY_AGENTAPI_EXE: "agy.exe" };

    // Cold start (no hooks installed): terminal wake, not "no channel".
    const cold = await attemptWakeForInbox(makeInbox(ws, { name: "grok", ppid: process.pid }), createAgyWakeState(0), {
      isAgyHost: false,
      canTerminalWake: true,
      hostPid: 30584,
      env: hubEnv,
      now: () => 10_000,
      wakeViaTerminal,
      wakeViaAgentApi,
    });
    expect(cold).toEqual({ action: "woken", via: "terminal_cold" });
    expect(wakeViaAgentApi).not.toHaveBeenCalled();

    // Idle record (hooks installed): still the terminal, never agentapi.
    writeConversationRecord({ conversationId: "grok-conv", workspacePath: ws, hostPid: process.pid, state: "idle" });
    wakeViaTerminal.mockClear();
    const idle = await attemptWakeForInbox(makeInbox(ws, { name: "grok", ppid: process.pid, lastMessageId: "g-9" }), createAgyWakeState(0), {
      isAgyHost: false,
      canTerminalWake: true,
      hostPid: 30584,
      env: hubEnv,
      now: () => 10_000,
      wakeViaTerminal,
      wakeViaAgentApi,
    });
    expect(idle).toEqual({ action: "woken", via: "terminal_idle" });
    expect(wakeViaAgentApi).not.toHaveBeenCalled();
    expect(wakeViaTerminal).toHaveBeenCalledTimes(1);
  });
});
