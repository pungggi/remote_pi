/**
 * Unified wake coordinator for Antigravity (`agy`) CLI and Hub/Desktop sessions.
 *
 * Background:
 * - Antigravity Hub/Desktop runs `SidecarManager` (spawning `watcher.mjs` with
 *   `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_AGENTAPI_EXE` / `ANTIGRAVITY_CSRF_TOKEN`).
 * - Antigravity CLI (`agy` 1.5.x) disables sidecars (`enable-sidecars: null`)
 *   and does NOT pass `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, or
 *   `ANTIGRAVITY_AGENTAPI_EXE` to MCP servers or lifecycle hooks.
 * - Additionally, a freshly spawned interactive `agy` (`spawn_worktree(agent:"agy")`
 *   / `remote-pi agy`) creates no conversation record until the first prompt is
 *   submitted, so `SessionStart` never fires and `findConversationForInbox()` is null.
 *
 * This module bridges both gaps without polling bloat or native addons:
 * 1. If `conv.state === "busy"`: skip — `PreInvocation` / `Stop` hooks handle mid-turn bursts.
 * 2. If `ANTIGRAVITY_LS_ADDRESS` or `ANTIGRAVITY_AGENTAPI_EXE` is set: use `agentapi send-message`.
 * 3. Otherwise in `agy` CLI mode: inject a short, safe single-line wake prompt
 *    directly into the owning `agy` terminal (`CONIN$` via `WriteConsoleInputW` on
 *    Windows; `tmux send-keys` on POSIX/Termux). Works identically for both
 *    cold-start (no conversation yet) and idle (`state === "idle"`) sessions.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildWakeDedupKey,
  findConversationForInbox,
  isPendingWakeActive,
  markConversationWoken,
  maybeWakeIdleConversationForInbox,
  readConversationRecord,
  writeConversationRecordSafe,
  type ConversationRecord,
} from "./conversation_registry.js";
import { resolveAgyConfigDir, AGY_MESH_PLUGIN_NAME } from "./agy_plugin.js";
import type { InboxStateRecord } from "../mcp/inbox_state.js";

export const DEFAULT_COLD_START_GRACE_MS = 1_500;
export const DEFAULT_TERMINAL_WAKE_COOLDOWN_MS = 4_000;
const CONSOLE_WAKE_TIMEOUT_MS = 10_000;
const MAX_STDERR_CAPTURE_BYTES = 256;

export type TerminalWakeResult =
  | { readonly status: "woken" }
  | { readonly status: "busy_input" }
  | { readonly status: "no_console" }
  | { readonly status: "unsupported" }
  | { readonly status: "error"; readonly detail: string };

export type WakeAttemptOutcome =
  | { readonly action: "woken"; readonly via: "agentapi" | "terminal_idle" | "terminal_cold" }
  | { readonly action: "already_woken" }
  | { readonly action: "busy_retry" }
  | { readonly action: "wait_cold_start"; readonly delayMs: number }
  | { readonly action: "no_wake_channel" }
  | { readonly action: "error_retry"; readonly detail: string };

export interface AgyWakeState {
  readonly startedAt: number;
  lastColdStartWokenKey: string | null;
  lastTerminalWakeAt: number | null;
}

export interface AgyWakeDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly hostPid?: number;
  readonly isAgyHost: boolean;
  /**
   * The host's TUI reads its console with the console API, so a keystroke
   * wake can start a turn in it. Defaults to `isAgyHost`; Grok Build sets it
   * (its TUI wakes the same way, see `grok_host.ts`).
   */
  readonly canTerminalWake?: boolean;
  readonly coldStartGraceMs?: number;
  readonly terminalWakeCooldownMs?: number;
  readonly now?: () => number;
  readonly findConversation?: (
    inbox: Pick<InboxStateRecord, "cwd" | "ppid" | "name">,
  ) => ConversationRecord | null;
  readonly wakeViaAgentApi?: (inbox: InboxStateRecord, env: NodeJS.ProcessEnv) => boolean;
  readonly wakeViaTerminal?: (opts: {
    targetPid: number;
    text: string;
    env: NodeJS.ProcessEnv;
    platform: NodeJS.Platform;
  }) => Promise<TerminalWakeResult>;
}

export function createAgyWakeState(now = Date.now()): AgyWakeState {
  return {
    startedAt: now,
    lastColdStartWokenKey: null,
    lastTerminalWakeAt: null,
  };
}

/**
 * Returns true when this MCP server process is running under Antigravity (`agy`).
 * An explicit `REMOTE_PI_MCP_HOST` value always wins so e.g. a `claude` session
 * launched inside an `agy`-named folder or shell is never misclassified.
 */
export function isAgyMcpHost(
  baseAgentName: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const explicit = env["REMOTE_PI_MCP_HOST"]?.trim().toLowerCase();
  if (explicit) return explicit === "agy";
  if (env["ANTIGRAVITY_LS_ADDRESS"] || env["ANTIGRAVITY_AGENTAPI_EXE"] || env["ANTIGRAVITY_CONVERSATION_ID"]) {
    return true;
  }
  return baseAgentName.toLowerCase() === "agy";
}

/**
 * Strips C0 (0x00-0x1F), DEL (0x7F), and C1 (0x80-0x9F) control characters
 * so terminal wake payloads are always a single safe line.
 */
export function sanitizeTerminalWakeText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Builds a concise, safe, single-line ASCII wake prompt for terminal injection.
 * Deliberately excludes untrusted message body content from keystrokes — the
 * `PreInvocation` hook and `get_messages` MCP tool deliver the actual payload.
 */
export function buildTerminalWakeLine(unreadCount: number): string {
  const n = Math.max(1, Math.floor(unreadCount));
  return (
    `[remote-pi mesh] ${n} unread mesh message${n === 1 ? "" : "s"} arrived. ` +
    `Call get_messages on remote-pi-mesh now and handle ${n === 1 ? "it" : "them"}.`
  );
}

/**
 * Resolves `agy-plugin/scripts/console_wake.ps1` from either the package root
 * or the installed Antigravity plugin directory.
 */
export function resolveConsoleWakeScriptPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const here = fileURLToPath(import.meta.url);
  const pkgCandidate = resolve(dirname(here), "..", "..", "agy-plugin", "scripts", "console_wake.ps1");
  if (existsSync(pkgCandidate)) return pkgCandidate;

  const pluginCandidate = join(
    resolveAgyConfigDir(env["AGY_CONFIG_DIR"]),
    "plugins",
    AGY_MESH_PLUGIN_NAME,
    "scripts",
    "console_wake.ps1",
  );
  if (existsSync(pluginCandidate)) return pluginCandidate;
  return null;
}

function runSubprocessStatus(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  spawnFn: typeof spawn = spawn,
): Promise<{ code: number | null; stderr: string; error?: Error; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stderr = "";
    const finish = (r: { code: number | null; stderr: string; error?: Error; timedOut: boolean }): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise(r);
    };
    let child;
    try {
      child = spawnFn(command, [...args], {
        env,
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      finish({ code: null, stderr: "", error: err instanceof Error ? err : new Error(String(err)), timedOut: false });
      return;
    }
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_STDERR_CAPTURE_BYTES) {
        stderr += chunk.toString().slice(0, MAX_STDERR_CAPTURE_BYTES - stderr.length);
      }
    });
    child.on("error", (err) => finish({ code: null, stderr: stderr.trim(), error: err, timedOut: false }));
    child.on("close", (code) => finish({ code, stderr: stderr.trim(), timedOut: false }));
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish({ code: null, stderr: stderr.trim(), timedOut: true });
    }, timeoutMs);
    timer.unref?.();
  });
}

export interface WakeAgyTerminalDeps {
  readonly spawn?: typeof spawn;
  readonly scriptPath?: string | null;
}

/**
 * Injects a wake prompt directly into the owning `agy` terminal without
 * requiring window focus:
 * - Windows: attaches to `targetPid`'s console via `console_wake.ps1` and
 *   writes UTF-16 `KEY_EVENT_RECORD`s to `CONIN$` (base64-encoded transport).
 * - POSIX/Termux: when running inside a tmux pane (`TMUX` and `TMUX_PANE` both
 *   set), uses `tmux send-keys -t <pane> -l -- <cleanText>` + `Enter`.
 */
export async function wakeAgyTerminal(
  opts: {
    targetPid: number;
    text: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  },
  deps: WakeAgyTerminalDeps = {},
): Promise<TerminalWakeResult> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const spawnFn = deps.spawn ?? spawn;
  const cleanText = sanitizeTerminalWakeText(opts.text);
  if (!cleanText) {
    return { status: "error", detail: "wake text is empty after sanitization" };
  }

  if (platform === "win32") {
    if (!Number.isInteger(opts.targetPid) || opts.targetPid <= 0) {
      return { status: "no_console" };
    }
    const scriptPath = deps.scriptPath !== undefined ? deps.scriptPath : resolveConsoleWakeScriptPath(env);
    if (!scriptPath) {
      return { status: "error", detail: "console_wake.ps1 not found" };
    }
    const textBase64 = Buffer.from(cleanText, "utf8").toString("base64");
    const res = await runSubprocessStatus(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        "-TargetPid",
        String(opts.targetPid),
        "-TextBase64",
        textBase64,
      ],
      CONSOLE_WAKE_TIMEOUT_MS,
      env,
      spawnFn,
    );
    if (res.timedOut) return { status: "error", detail: "console wake timed out" };
    if (res.error) return { status: "error", detail: res.error.message };
    if (res.code === 0) return { status: "woken" };
    if (res.code === 20) return { status: "busy_input" };
    if (res.code === 10 || res.code === 11) return { status: "no_console" };
    const suffix = res.stderr ? `: ${res.stderr}` : "";
    return { status: "error", detail: `console_wake exited with code ${String(res.code)}${suffix}` };
  }

  // POSIX / Termux: tmux pane injection requires explicit TMUX_PANE so we
  // never inject into an unrelated active pane.
  const tmux = env["TMUX"]?.trim();
  if (tmux) {
    const pane = env["TMUX_PANE"]?.trim();
    if (!pane) return { status: "no_console" };
    const textRes = await runSubprocessStatus(
      "tmux",
      ["send-keys", "-t", pane, "-l", "--", cleanText],
      CONSOLE_WAKE_TIMEOUT_MS,
      env,
      spawnFn,
    );
    if (textRes.timedOut || textRes.error || textRes.code !== 0) {
      const detail = textRes.error?.message ?? (textRes.stderr || `tmux send-keys failed (code ${String(textRes.code)})`);
      return { status: "error", detail };
    }
    const enterRes = await runSubprocessStatus(
      "tmux",
      ["send-keys", "-t", pane, "Enter"],
      CONSOLE_WAKE_TIMEOUT_MS,
      env,
      spawnFn,
    );
    if (enterRes.timedOut || enterRes.error || enterRes.code !== 0) {
      const detail = enterRes.error?.message ?? (enterRes.stderr || `tmux Enter failed (code ${String(enterRes.code)})`);
      return { status: "error", detail };
    }
    return { status: "woken" };
  }

  return { status: "unsupported" };
}

function releasePendingWake(conversationId: string): void {
  const current = readConversationRecord(conversationId);
  if (current && current.pendingWake?.pid === process.pid) {
    writeConversationRecordSafe({
      conversationId: current.conversationId,
      workspacePath: current.workspacePath,
      hostPid: current.hostPid,
      state: current.state,
      pendingWake: null,
    });
  }
}

/**
 * Evaluates an unread inbox snapshot and performs the appropriate wake action
 * (agentapi when Hub env is present, or terminal wake for cold-start / idle
 * `agy` CLI sessions).
 */
export async function attemptWakeForInbox(
  inbox: InboxStateRecord,
  state: AgyWakeState,
  deps: AgyWakeDeps,
): Promise<WakeAttemptOutcome> {
  if (inbox.unreadCount <= 0) return { action: "already_woken" };

  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const nowFn = deps.now ?? Date.now;
  const now = nowFn();
  const cooldownMs = deps.terminalWakeCooldownMs ?? DEFAULT_TERMINAL_WAKE_COOLDOWN_MS;
  const hasAgentApiEnv = Boolean(env["ANTIGRAVITY_LS_ADDRESS"] || env["ANTIGRAVITY_AGENTAPI_EXE"]);
  // `agentapi` belongs to Antigravity: a Grok TUI started from a shell that
  // carries those variables (e.g. from Antigravity Hub) must still take the
  // terminal wake, not be switched off or sent to an API it has no part in.
  const useAgentApi = deps.isAgyHost && hasAgentApiEnv;
  const canTerminalWake = deps.canTerminalWake ?? deps.isAgyHost;
  const findConv = deps.findConversation ?? findConversationForInbox;
  const conv = findConv(inbox);

  const lastMsgId =
    inbox.lastMessageId ??
    (inbox.preview.length > 0 ? (inbox.preview[inbox.preview.length - 1]?.id ?? null) : null);

  // 1. Active conversation is mid-turn: let PreInvocation / Stop hooks handle it.
  if (conv && conv.state === "busy") {
    return { action: "busy_retry" };
  }

  // 2. Idle conversation exists: prefer native agentapi (Hub/Desktop), else terminal wake (CLI).
  if (conv && conv.state === "idle") {
    const dedupKey = buildWakeDedupKey(conv.conversationId, lastMsgId, inbox.unreadCount);
    if (conv.lastWokenKey === dedupKey) {
      return { action: "already_woken" };
    }
    // Another watcher (e.g. Hub sidecar) holds an in-flight wake claim: retry
    // later so a crashed/failed sidecar wake is still recovered.
    if (isPendingWakeActive(conv.pendingWake, dedupKey, now)) {
      return { action: "busy_retry" };
    }

    if (useAgentApi) {
      try {
        const wakeFn = deps.wakeViaAgentApi ?? maybeWakeIdleConversationForInbox;
        const woke = wakeFn(inbox, env);
        if (woke) return { action: "woken", via: "agentapi" };
        // Re-read disk state: only stop retrying if another watcher already
        // committed `lastWokenKey`; otherwise keep retrying (busy / in-flight).
        const latest = readConversationRecord(conv.conversationId);
        if (latest?.lastWokenKey === dedupKey) return { action: "already_woken" };
        return { action: "busy_retry" };
      } catch (err) {
        return { action: "error_retry", detail: err instanceof Error ? err.message : String(err) };
      }
    }

    if (!canTerminalWake) return { action: "no_wake_channel" };

    // Post-terminal-wake cooldown: prevents burst messages arriving while
    // `console_wake.ps1` / `SessionStart` / `PreInvocation` are still settling
    // from double-injecting into CONIN$.
    if (state.lastTerminalWakeAt !== null && now - state.lastTerminalWakeAt < cooldownMs) {
      return { action: "busy_retry" };
    }

    const targetPid = deps.hostPid ?? (conv.hostPid > 0 ? conv.hostPid : (inbox.ppid ?? 0));
    // Claim pendingWake while injecting so concurrent watchers never double-wake.
    writeConversationRecordSafe({
      conversationId: conv.conversationId,
      workspacePath: conv.workspacePath,
      hostPid: conv.hostPid,
      state: conv.state,
      pendingWake: { key: dedupKey, pid: process.pid, claimedAt: now },
    });

    const termWake = deps.wakeViaTerminal ?? wakeAgyTerminal;
    let res: TerminalWakeResult | undefined;
    try {
      res = await termWake({
        targetPid,
        text: buildTerminalWakeLine(inbox.unreadCount),
        env,
        platform,
      });
    } finally {
      if (res?.status !== "woken") {
        releasePendingWake(conv.conversationId);
      }
    }

    if (res.status === "woken") {
      state.lastTerminalWakeAt = nowFn();
      markConversationWoken(conv.conversationId, lastMsgId, inbox.unreadCount);
      return { action: "woken", via: "terminal_idle" };
    }
    if (res.status === "busy_input") return { action: "busy_retry" };
    if (res.status === "no_console" || res.status === "unsupported") {
      return { action: "no_wake_channel" };
    }
    return { action: "error_retry", detail: res.detail };
  }

  // 3. No conversation record yet (cold-start interactive `agy` CLI sitting at empty prompt).
  if (!canTerminalWake || useAgentApi) {
    return { action: "no_wake_channel" };
  }

  const graceMs = deps.coldStartGraceMs ?? DEFAULT_COLD_START_GRACE_MS;
  const elapsed = now - state.startedAt;
  if (elapsed < graceMs) {
    return { action: "wait_cold_start", delayMs: Math.max(50, graceMs - elapsed) };
  }

  if (state.lastTerminalWakeAt !== null && now - state.lastTerminalWakeAt < cooldownMs) {
    return { action: "busy_retry" };
  }

  const coldKey = `cold:${lastMsgId ?? ""}:${inbox.unreadCount}`;
  if (state.lastColdStartWokenKey === coldKey) {
    return { action: "already_woken" };
  }

  const targetPid = deps.hostPid ?? inbox.ppid ?? 0;
  const termWake = deps.wakeViaTerminal ?? wakeAgyTerminal;
  const res = await termWake({
    targetPid,
    text: buildTerminalWakeLine(inbox.unreadCount),
    env,
    platform,
  });
  if (res.status === "woken") {
    state.lastColdStartWokenKey = coldKey;
    state.lastTerminalWakeAt = nowFn();
    return { action: "woken", via: "terminal_cold" };
  }
  if (res.status === "busy_input") return { action: "busy_retry" };
  if (res.status === "no_console" || res.status === "unsupported") {
    return { action: "no_wake_channel" };
  }
  return { action: "error_retry", detail: res.detail };
}
