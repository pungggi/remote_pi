#!/usr/bin/env node
/**
 * MCP server that bridges Claude Code and Google Antigravity (agy) to the
 * remote-pi agent mesh.
 *
 * Spawned as an MCP server subprocess (stdio).
 * Joins the mesh through the shared `MeshNode` abstraction — the SAME
 * composition the Pi extension uses — so Claude and Agy are first-class mesh
 * participants: they can lead the local UDS/Named Pipe broker when no Pi/daemon
 * is up, and (as leader) bring up their own cross-PC relay bridge with their
 * own Pi-key. As a follower they ride the existing leader's bridge.
 *
 * Launched by `remote-pi claude`, `remote-pi agy`, or the `remote-pi-mesh`
 * Antigravity plugin.
 * Args: [--cwd <path>] [--name <agentName>] [--auto-join] [--no-bridge]
 * Env: REMOTE_PI_MCP_CWD, REMOTE_PI_MCP_NAME, REMOTE_PI_MCP_AUTO_JOIN
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MeshNode } from "../session/mesh_node.js";
import { loadLocalConfig, defaultAgentName, localConfigExists } from "../session/local_config.js";
import { AGENT_SEND_INPUT_SCHEMA, executeAgentSend } from "./mesh_send.js";
import { AGY_THINKING_PROBLEM, SAFE_MODEL_TOKEN, SPAWN_THINKING_LEVELS } from "../protocol/types.js";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  MIN_WAIT_TIMEOUT_MS,
  MeshInbox,
  formatIncomingMessages,
  inboxStatePathFor,
  isProcessAlive,
  readInboxHandoff,
  readUnreadInboxStates,
  removeInboxState,
  writeInboxStateSafe,
  type InboxMessageLike,
} from "./inbox_state.js";
import {
  findConversationForInbox,
  pruneDeadConversations,
  removeConversationsForHost,
} from "../session/conversation_registry.js";
import {
  createMcpPresence,
  syncMcpInboxChange,
  type McpPresence,
  type McpTurnState,
} from "./presence.js";
import {
  attemptWakeForInbox,
  createAgyWakeState,
  isAgyMcpHost,
} from "../session/agy_wake.js";
import { findGrokTuiPid, isGrokMcpHost } from "../session/grok_host.js";
import { extractRpControl, handleMcpControlEnvelope } from "./control_handler.js";
import { classifyInboundEnvelope, toConversationalMessage } from "./inbound.js";
import { sessionSockPath, sessionAuditPath, LOCAL_SESSION_NAME } from "../session/global_config.js";
import { resolveRelayUrl } from "../config.js";
import { acquireNamedCwdLock, type NamedAcquiredLock } from "../session/cwd_lock.js";
import { composeAddress, sanitizeMeshName } from "../session/broker.js";
import {
  BLACKBOARD_TOOL_METADATA,
  canonicalizeCallerCwd,
  createBlackboardToolHandlers,
  type BlackboardToolDeps,
} from "../session/blackboard_tools.js";
import { formatModelsCatalog, type FormattableModel } from "../session/control_tools.js";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MCP_ROOTS_TIMEOUT_MS = 1_000;
const MCP_INIT_TIMEOUT_MS = 2_000;
const JOIN_RETRY_MS = 2_000;
const MAX_JOIN_ATTEMPTS = 4;
const DIRECT_WAKE_FALLBACK_DELAY_MS = 300;
const DIRECT_WAKE_BUSY_RETRY_MS = 1_000;
const MAX_FALLBACK_WAKE_ERROR_RETRIES = 5;
const HOST_PID_RETRY_MS = 30_000;

// ── Args / config ─────────────────────────────────────────────────────────────

const _argv = process.argv.slice(2);
let _explicitCwd = Boolean(process.env["REMOTE_PI_MCP_CWD"]);
let _cwd = process.env["REMOTE_PI_MCP_CWD"] ?? process.cwd();
let _nameOverride = process.env["REMOTE_PI_MCP_NAME"];
let _autoJoin = process.env["REMOTE_PI_MCP_AUTO_JOIN"] === "1";
let _bridgeEnabled = true;

for (let i = 0; i < _argv.length; i++) {
  if (_argv[i] === "--cwd" && _argv[i + 1]) { _cwd = _argv[++i]!; _explicitCwd = true; }
  else if (_argv[i] === "--name" && _argv[i + 1]) { _nameOverride = _argv[++i]; }
  else if (_argv[i] === "--auto-join") { _autoJoin = true; }
  else if (_argv[i] === "--no-bridge") { _bridgeEnabled = false; }
}

export function canonicalizeCwd(rawCwd: string): string {
  return canonicalizeCallerCwd(rawCwd);
}

function resolveBaseAgentName(cwd: string, nameOverride?: string): string {
  const cfg = loadLocalConfig(cwd);
  return nameOverride ?? cfg.agent_name ?? defaultAgentName(cwd);
}

let _canonCwd = canonicalizeCwd(_cwd);
let _baseAgentName = resolveBaseAgentName(_cwd, _nameOverride);
let _lockedAgentName = _baseAgentName;

const BROKER_SOCK = sessionSockPath(LOCAL_SESSION_NAME);
const AUDIT_PATH = sessionAuditPath(LOCAL_SESSION_NAME);
const { url: relayUrl } = resolveRelayUrl();

function logErr(msg: string): void {
  process.stderr.write(`[remote-pi-mesh ${isoNow()}] ${msg}\n`);
}

// ── Incoming message buffer + state file sync ─────────────────────────────────

let _mesh: MeshNode | null = null;
let _presence: McpPresence | null = null;
let _inboxStatePath: string | null = null;
let _wakeTimer: ReturnType<typeof setTimeout> | null = null;
let _wakeInFlight = false;
let _wakeErrorCount = 0;
const _wakeState = createAgyWakeState();

/**
 * Grok Build hosts (`REMOTE_PI_MCP_HOST=grok`) wake through the same console
 * path as the `agy` CLI (docs/grok-trigger.md). Their TUI is NOT
 * `process.ppid`: Grok runs the mesh server under a runtime `node.exe` with a
 * hidden console of its own, so the wake target is the `grok` process above
 * it (`grok_host.ts`), resolved once on the first wake. Without a TUI pid a
 * Grok host has no wake channel at all: typing into the hidden console would
 * report success and reach nobody.
 */
const _grokHost = isGrokMcpHost();
let _hostTuiPid: number | null = null;
let _hostTuiPidTask: Promise<number | null> | null = null;

function terminalWakeHost(): boolean {
  return isAgyMcpHost(_baseAgentName) || _grokHost;
}

/** The pid whose console the TUI reads: `process.ppid` for agy, the `grok`
 *  process for Grok (null while unresolved or when there is none). */
function hostTuiPid(): Promise<number | null> {
  if (!_grokHost) return Promise.resolve(process.ppid);
  if (_hostTuiPid !== null) return Promise.resolve(_hostTuiPid);
  if (!_hostTuiPidTask) {
    _hostTuiPidTask = findGrokTuiPid(process.ppid, { cwd: _canonCwd })
      .catch(() => null)
      .then((pid) => {
        _hostTuiPid = pid;
        if (pid === null) {
          logErr("grok TUI process not found above the mesh server — idle wake is off for this session");
          // A TUI registers a moment after it starts: look again later
          // instead of caching the miss for the life of this server.
          const retry = setTimeout(() => { _hostTuiPidTask = null; }, HOST_PID_RETRY_MS);
          retry.unref?.();
        }
        return pid;
      });
  }
  return _hostTuiPidTask;
}

function clearWakeTimer(): void {
  if (_wakeTimer) {
    clearTimeout(_wakeTimer);
    _wakeTimer = null;
  }
}

function scheduleAgyWake(delayMs = DIRECT_WAKE_FALLBACK_DELAY_MS): void {
  if (_shuttingDown) return;
  if (!terminalWakeHost()) return;
  clearWakeTimer();
  _wakeTimer = setTimeout(() => {
    _wakeTimer = null;
    if (_shuttingDown || inbox.count() === 0) return;
    if (_wakeInFlight) {
      scheduleAgyWake(DIRECT_WAKE_BUSY_RETRY_MS);
      return;
    }
    _wakeInFlight = true;
    void (async () => {
      try {
        const states = readUnreadInboxStates([_canonCwd]);
        const mine = states.find((s) => s.pid === process.pid);
        if (!mine || mine.unreadCount <= 0) return;

        // No TUI process (headless `grok -p`, `grok agent …`, or the lookup
        // failed): nothing reads a console, so there is nobody to wake.
        const hostPid = await hostTuiPid();
        if (hostPid === null || _shuttingDown) return;

        const outcome = await attemptWakeForInbox(mine, _wakeState, {
          isAgyHost: isAgyMcpHost(_baseAgentName),
          canTerminalWake: true,
          hostPid,
        });
        if (outcome.action === "woken" || outcome.action === "already_woken") {
          _wakeErrorCount = 0;
          // The cold-start key is part of the restart handover record
          // (`wokenKey`): a successor must not wake again for a wake that
          // happened, so persist it now rather than at the next inbox change.
          if (outcome.action === "woken") persistInboxSidecar();
          return;
        }
        if (outcome.action === "wait_cold_start") {
          _wakeErrorCount = 0;
          if (inbox.count() > 0 && !_shuttingDown) scheduleAgyWake(outcome.delayMs);
          return;
        }
        if (outcome.action === "busy_retry") {
          _wakeErrorCount = 0;
          if (inbox.count() > 0 && !_shuttingDown) scheduleAgyWake(DIRECT_WAKE_BUSY_RETRY_MS);
          return;
        }
        if (outcome.action === "error_retry") {
          _wakeErrorCount += 1;
          logErr(`agy wake attempt ${_wakeErrorCount} failed: ${outcome.detail}`);
          if (_wakeErrorCount <= MAX_FALLBACK_WAKE_ERROR_RETRIES && inbox.count() > 0 && !_shuttingDown) {
            scheduleAgyWake(DIRECT_WAKE_BUSY_RETRY_MS);
          }
        }
      } catch (err) {
        _wakeErrorCount += 1;
        logErr(`agy wake error (${_wakeErrorCount}): ${err instanceof Error ? err.message : String(err)}`);
        if (_wakeErrorCount <= MAX_FALLBACK_WAKE_ERROR_RETRIES && inbox.count() > 0 && !_shuttingDown) {
          scheduleAgyWake(DIRECT_WAKE_BUSY_RETRY_MS);
        }
      } finally {
        _wakeInFlight = false;
      }
    })();
  }, delayMs);
  _wakeTimer.unref?.();
}

/**
 * Writes the inbox state file from the inbox as it is now: the hooks'
 * sidecar and the restart handover record. `messages` must be in arrival
 * order, which is what `lastMessageId` and the cold-start wake key are built
 * from (`MeshInbox.pending()`).
 */
function persistInboxSidecar(messages: readonly InboxMessageLike[] = inbox.pending()): string | null {
  const address = _mesh?.address() ?? `${_canonCwd}@${_lockedAgentName}`;
  const path = writeInboxStateSafe({
    cwd: _canonCwd,
    name: _lockedAgentName,
    address,
    messages,
    wokenKey: _wakeState.lastColdStartWokenKey,
    // A Grok host's session owner is the TUI, not the runtime node in
    // between, so a lifecycle hook's record (hostPid = grok pid) matches.
    ...(_grokHost && _hostTuiPid !== null ? { ppid: _hostTuiPid } : {}),
  });
  if (path !== null) _inboxStatePath = path;
  return path;
}

function syncInboxState(messages: readonly InboxMessageLike[]): void {
  syncMcpInboxChange(messages, {
    // Plan/182 — the unread count is the `queue` other peers see in their ACKs.
    // Refresh before writing the sidecar so a sidecar failure does not delay it.
    refreshPresence: () => _presence?.refresh(),
    writeSidecar: (items) => persistInboxSidecar(items),
    onSidecarError: () => {
      // The sidecar only feeds Antigravity lifecycle hooks — it must never take
      // the connected mesh down (a throw here previously landed in the join
      // catch AFTER _joined was set, permanently disabling every mesh tool).
      logErr("inbox sidecar write failed — hooks cannot see unread messages until it succeeds");
    },
    onSidecarSynced: (path) => {
      _inboxStatePath = path;
      if (messages.length > 0) {
        _wakeErrorCount = 0;
        scheduleAgyWake();
      } else {
        _wakeErrorCount = 0;
        _wakeState.lastColdStartWokenKey = null;
        _wakeState.lastTerminalWakeAt = null;
        clearWakeTimer();
      }
    },
  });
}

/**
 * Restart handover (docs/grok-trigger.md): Grok restarts a session's MCP
 * servers when the session's first turn starts, so a message that arrived
 * before that turn sat in a server that is now gone, and the wake turn that
 * the old server injected found an empty inbox. The old server keeps its state
 * file when it shuts down with unread messages (`shutdown`); this recovers
 * them when the SAME host (same TUI pid) brings up the successor. Any other
 * leftover file for this (cwd, name) is stale and removed.
 */
async function recoverUnreadFromPreviousServer(): Promise<void> {
  const statePath = inboxStatePathFor(_canonCwd, _lockedAgentName);
  const prev = readInboxHandoff(_canonCwd, _lockedAgentName);
  if (!prev || prev.pid === process.pid) return;
  const stale = async (why: string): Promise<void> => {
    if (prev.messages.length > 0) {
      logErr(`dropping ${prev.messages.length} unread message(s) left by mesh server ${prev.pid}: ${why}`);
    }
    removeInboxState(statePath);
  };
  if (prev.messages.length === 0) {
    removeInboxState(statePath);
    return;
  }
  if (isProcessAlive(prev.pid)) return; // not ours to touch
  const hostPid = await hostTuiPid();
  if (hostPid === null) return await stale("session host unknown");
  if (prev.ppid !== hostPid) return await stale("another session of this host name");

  const known = new Set(inbox.peekAll().map((m) => m.id));
  let recovered = 0;
  for (const msg of prev.messages) {
    if (known.has(msg.id)) continue;
    known.add(msg.id);
    inbox.push(msg);
    recovered++;
  }
  if (recovered > 0) {
    logErr(`recovered ${recovered} unread message(s) from the previous mesh server (pid ${prev.pid})`);
    // Take over the wake the old server performed, if it performed one (its
    // `wokenKey`): that is the turn running now, and waking again would queue
    // a second prompt. A wake that failed or never ran left it null, and then
    // the cold-start wake below fires as usual.
    if (prev.wokenKey) _wakeState.lastColdStartWokenKey = prev.wokenKey;
  }
}

const inbox = new MeshInbox((messages) => {
  syncInboxState(messages);
});

let meshReady = false;
let degradedReason = "connecting to the mesh…";

// ── MCP server setup ──────────────────────────────────────────────────────────

export const mcp = new McpServer(
  { name: "remote-pi-mesh", version: "0.10.20" },
  {
    capabilities: { experimental: { "claude/channel": {} } },
    instructions: [
      `You are connected to the remote-pi agent mesh in "${_canonCwd}" (base name "${_baseAgentName}").`,
      "At the start of each turn (or when notified by hook/channel) call get_messages to check for incoming messages from other agents.",
      "Use list_peers to discover available agents and mesh_status to inspect your own canonical mesh address.",
      "Use agent_send to send messages — pass the exact address returned by list_peers (form `<cwd>@<name>`, `<pc>:` prefix cross-PC) VERBATIM; never build one by hand.",
      "Use wait_for_message when you have sent a request to another agent and want to block until their reply arrives.",
      "Use the session-control tools (session_compact, session_reset, session_shutdown, model_set, list_models, spawn_worktree) to manage a Pi peer's session by address — every one takes a required `target`.",
      "Use blackboard_read, blackboard_put, and blackboard_update for shared project notes and tasks (claim before working, mark done when finished; never store credentials).",
      'Use "broadcast" as the target to send to all peers in your folder (cwd) at once.',
      "Follow the agent-network protocol for ACK statuses, replies via re, `<cwd>@<name>` addresses, and cross-PC `<pc>:` prefixes.",
    ].join("\n"),
  },
);

function notReady() {
  return {
    content: [{ type: "text" as const, text: `Mesh not available yet — ${degradedReason}` }],
    isError: true,
  };
}

/** Bounded wait for the async join (relay connect + room hold). A tool call
 *  in the first seconds of server life used to hard-fail with "Mesh not
 *  available yet" — the plan/161 live rig measured 2-3 s until ready at
 *  spawn. mesh_status deliberately does NOT wait: it reports a truthful
 *  snapshot. */
async function awaitMeshReady(ms = 10_000, stepMs = 100): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!meshReady && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return meshReady;
}

mcp.registerTool("list_peers", {
  description: "List all agents currently in the mesh (local + remote PCs).",
  inputSchema: {},
}, async () => {
  if (!(await awaitMeshReady()) || !_mesh) return notReady();
  try {
    const peers = await _mesh.listPeers();
    return { content: [{ type: "text" as const, text: peers.length > 0 ? peers.join("\n") : "(no peers)" }] };
  } catch (e) {
    return { content: [{ type: "text" as const, text: `list_peers failed: ${String(e)}` }], isError: true };
  }
});

mcp.registerTool("mesh_status", {
  description: "Return this agent's canonical mesh address, role, bridge status, and unread inbox count.",
  inputSchema: {},
}, async () => {
  const status = {
    joined: meshReady,
    name: _lockedAgentName,
    cwd: _canonCwd,
    address: _mesh?.address() ?? `${_canonCwd}@${_lockedAgentName}`,
    role: _mesh?.currentRole() ?? null,
    hasBridge: _mesh?.hasBridge() ?? false,
    unreadCount: inbox.count(),
    statusReason: meshReady ? "connected" : degradedReason,
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
  };
});

mcp.registerTool("agent_send", {
  description: 'Send a message to another agent. Use "broadcast" to send to all peers.',
  inputSchema: AGENT_SEND_INPUT_SCHEMA,
}, async ({ to, body, re, interrupt }) => {
  if (!(await awaitMeshReady()) || !_mesh) return notReady();
  return executeAgentSend(_mesh, { to, body, re, interrupt });
});

mcp.registerTool("get_messages", {
  description: "Return and clear all pending incoming messages from other agents. Call at the start of each turn or when notified.",
  inputSchema: {},
}, async () => {
  const msgs = inbox.drainAll();
  return { content: [{ type: "text" as const, text: formatIncomingMessages(msgs) }] };
});

mcp.registerTool("wait_for_message", {
  description: "Wait for an incoming message from another agent (or return immediately if one is already in the inbox).",
  inputSchema: {
    timeout_ms: z
      .number()
      .min(MIN_WAIT_TIMEOUT_MS)
      .max(MAX_WAIT_TIMEOUT_MS)
      .optional()
      .describe(`Max milliseconds to wait before returning timeout (default: ${DEFAULT_WAIT_TIMEOUT_MS}, max: ${MAX_WAIT_TIMEOUT_MS})`),
    from: z
      .string()
      .optional()
      .describe("Optional: only wake for messages from this exact peer address"),
    re: z
      .string()
      .optional()
      .describe("Optional: only wake for replies matching this message id"),
  },
}, async ({ timeout_ms, from, re }, extra) => {
  if (!(await awaitMeshReady()) || !_mesh) return notReady();
  const res = await inbox.waitForMessage({
    timeoutMs: timeout_ms,
    from,
    re,
    // Honour client cancellation: without it an abandoned waiter would eat the
    // next matching message and the SDK would discard it with our response.
    signal: extra.signal,
  });
  if (res.status === "aborted") {
    return {
      content: [{ type: "text" as const, text: "(wait cancelled — no message consumed)" }],
    };
  }
  if (res.status === "timeout") {
    return {
      content: [
        {
          type: "text" as const,
          text: `(timeout: no matching messages after ${timeout_ms ?? DEFAULT_WAIT_TIMEOUT_MS}ms)`,
        },
      ],
    };
  }
  return {
    content: [{ type: "text" as const, text: formatIncomingMessages(res.messages) }],
  };
});

// ── Plan/161 — session control over remote Pi peers ──────────────────────────

const CONTROL_TIMEOUT_MS = 30_000;

interface ControlResultBody {
  ok: boolean;
  action: string;
  error?: string;
  models?: FormattableModel[];
  current?: FormattableModel;
  agent?: "pi" | "agy";
  agy_models?: FormattableModel[];
  agy_available?: boolean;
  agy_hidden_count?: number;
  pi_hidden_count?: number;
  message?: string;
  path?: string;
  branch?: string;
}

/** Shared sender for `$rp_control` envelopes (plan/161). The TARGET's Pi
 *  extension intercepts the envelope before its LLM turn, executes the same
 *  plan/28 handlers the mobile app drives, and replies `re`-correlated. */
async function controlRequest(target: string, ctrl: Record<string, unknown>) {
  if (!(await awaitMeshReady()) || !_mesh) return notReady();
  // ai-review #107 r8: normalize once — a padded target (" pc2:x@y") must
  // hit the self-check and the empty-check, and the request must carry the
  // trimmed key (addresses are opaque; the broker matches exact strings).
  const t = target.trim();
  // Self-address check (fast client-side catch). Asymmetric BY DESIGN with
  // the receiver-side guard in _handleControlEnvelopeInner (ai-review #107
  // r6): here we compare the TARGET against our own identity (an MCP runtime
  // has no Pi session of its own to control); there, the actual sender
  // identity `env.from` is checked — the authoritative backstop.
  if (t === _mesh.address() || t === _mesh.name()) {
    return {
      content: [{
        type: "text" as const,
        text: "You have no Pi session of your own — target a Pi peer from list_peers.",
      }],
      isError: true,
    };
  }
  // ai-review #107 r6: whitespace-only targets fail fast instead of riding
  // the 30s request timeout on an unroutable address.
  if (t === "") {
    return {
      content: [{ type: "text" as const, text: "target must be a peer address from list_peers." }],
      isError: true,
    };
  }
  // ai-review #107 r4: same client-side token pre-check as the Pi tools —
  // a bad identifier fails fast here instead of as a generic ok:false from
  // the target (the target still validates authoritatively).
  const mp = typeof ctrl.provider === "string" ? ctrl.provider : "";
  const mi = typeof ctrl.model_id === "string" ? ctrl.model_id : "";
  if ((mp !== "" || mi !== "") && (!SAFE_MODEL_TOKEN.test(mp) || !SAFE_MODEL_TOKEN.test(mi))) {
    return {
      content: [{ type: "text" as const, text: `invalid model identifier: ${mp}/${mi}` }],
      isError: true,
    };
  }
  let replyBody: unknown;
  try {
    const reply = await _mesh.request(t, { $rp_control: ctrl }, CONTROL_TIMEOUT_MS);
    replyBody = reply.body;
  } catch (e) {
    return {
      content: [{ type: "text" as const, text: `Remote control failed: ${String(e)}` }],
      isError: true,
    };
  }
  const res = (replyBody as { rp_control_result?: ControlResultBody } | null)?.rp_control_result;
  if (!res) {
    return {
      content: [{
        type: "text" as const,
        text: "Peer replied without a control result — likely an out-of-date remote-pi build.",
      }],
      isError: true,
    };
  }
  if (!res.ok) {
    return {
      content: [{ type: "text" as const, text: `FAILED on "${t}": ${res.error ?? "unknown error"}` }],
      isError: true,
    };
  }
  if (res.action === "list_models") {
    return {
      content: [{
        type: "text" as const,
        text: formatModelsCatalog({
          models: res.models ?? [],
          current: res.current,
          agent: res.agent,
          agy_models: res.agy_models,
          agy_available: res.agy_available,
          agy_hidden_count: res.agy_hidden_count,
          pi_hidden_count: res.pi_hidden_count,
        }),
      }],
    };
  }
  if (res.action === "spawn_worktree") {
    return {
      content: [{
        type: "text" as const,
        text: `${res.message ?? "spawned"}\npath: ${res.path ?? "?"}\nbranch: ${res.branch ?? "?"}\nThe new session auto-joins the mesh — watch list_peers, then agent_send it a task.`,
      }],
    };
  }
  return { content: [{ type: "text" as const, text: `OK on "${target}": "${res.action}" dispatched.` }] };
}

mcp.registerTool("session_compact", {
  description: "Compact (summarize + truncate) a remote Pi peer's context. Takes the peer address from list_peers.",
  inputSchema: {
    target: z.string().describe("Peer address from list_peers, echoed verbatim"),
  },
}, async ({ target }) => controlRequest(target, { op: "session_compact" }));

mcp.registerTool("session_reset", {
  description: "Reset a remote Pi peer to a fresh context in the same process (the app's 'New session'). Destructive to that conversation.",
  inputSchema: {
    target: z.string().describe("Peer address from list_peers, echoed verbatim"),
  },
}, async ({ target }) => controlRequest(target, { op: "session_new" }));

mcp.registerTool("session_shutdown", {
  description: "Gracefully END a remote Pi peer's session process (plan/166). The peer replies first, then exits when its current turn settles. Uncommitted work stays in the worktree. Destructive — for workers that finished their task.",
  inputSchema: {
    target: z.string().describe("Peer address from list_peers, echoed verbatim"),
  },
}, async ({ target }) => controlRequest(target, { op: "session_shutdown" }));

mcp.registerTool("model_set", {
  description: "Switch a remote Pi peer's model (live + persisted default). Use list_models on that peer first.",
  inputSchema: {
    target: z.string().describe("Peer address from list_peers, echoed verbatim"),
    provider: z.string().describe("Model provider, e.g. 'anthropic'"),
    model_id: z.string().describe("Model id from that peer's list_models"),
  },
}, async ({ target, provider, model_id }) => controlRequest(target, { op: "model_set", provider, model_id }));

mcp.registerTool("list_models", {
  description:
    "List the models available to a remote peer plus its current model, strength tiers " +
    "(fast/mid/strong/frontier), UTC windows, and curated AGY models from ~/.pi/piper/models.json. " +
    "Omit agent for Pi + configured AGY; pass agent:'pi' or agent:'agy' to filter; pass include_all:true to include unconfigured/hidden models.",
  inputSchema: {
    target: z.string().describe("Peer address from list_peers, echoed verbatim"),
    agent: z.enum(["pi", "agy"]).optional().describe("Optional filter: 'pi' or 'agy' (omit for Pi + configured AGY)"),
    include_all: z.boolean().optional().describe("Include explicitly hidden and unconfigured AGY models (default: false)"),
  },
}, async ({ target, agent, include_all }) => controlRequest(target, {
  op: "list_models",
  ...(agent ? { agent } : {}),
  ...(include_all === true ? { include_all: true } : {}),
}));

mcp.registerTool("spawn_worktree", {
  description: "Create a git worktree on a remote peer's machine and start a fresh `pi` session there (visible terminal, auto-joins the mesh). Optional model via the standard --model flag, optional thinking level via --thinking (7 SDK levels; valid without a model). headless:true spawns an invisible transient worker under the Piper supervisor instead of a terminal window (requires the supervisor on the target machine).",
  inputSchema: {
    target: z.string().describe("Peer address from list_peers, echoed verbatim"),
    branch: z.string().optional().describe("Branch to create (default work/<timestamp>)"),
    base: z.string().optional().describe("Base repo path on the target (default: its session cwd)"),
    provider: z.string().optional().describe("Optional model provider for the spawned session"),
    model_id: z.string().optional().describe("Optional model id — requires provider"),
    thinking: z.enum(SPAWN_THINKING_LEVELS).optional().describe("Optional thinking level the new Pi STARTS with (pi --thinking): off|minimal|low|medium|high|xhigh|max. Valid without a model; Pi only (not with agent:'agy')"),
    headless: z.boolean().optional().describe("Spawn an invisible transient worker (pi --mode rpc under the Piper supervisor) instead of a visible terminal"),
    agent: z.enum(["pi", "agy"]).optional().describe("Agent to start in the worktree: 'agy' runs `remote-pi agy` (visible terminal only, not with headless)"),
  },
}, async ({ target, branch, base, provider, model_id, thinking, headless, agent }) => {
  // ai-review #107 r5: both-or-neither, same rule as the Pi tool. Without
  // this guard a provider-only call would silently DROP the model and
  // spawn with the default — worse than an error.
  if ((provider && !model_id) || (!provider && model_id)) {
    return {
      content: [{
        type: "text" as const,
        text: "spawn_worktree requires both provider and model_id (or neither).",
      }],
      isError: true,
    };
  }
  // AGY has no thinking flag. Refused here as well, so a new MCP host never
  // sends the combination to an old peer, which would silently drop the level.
  if (agent === "agy" && thinking) {
    return {
      content: [{ type: "text" as const, text: AGY_THINKING_PROBLEM }],
      isError: true,
    };
  }
  return controlRequest(target, {
    op: "spawn_worktree",
    ...(branch ? { branch } : {}),
    ...(base ? { base } : {}),
    ...(provider && model_id ? { provider, model_id } : {}),
    ...(thinking ? { thinking } : {}),
    ...(headless ? { headless: true } : {}),
    ...(agent === "agy" ? { agent } : {}),
  });
});

// ── Plan/184 PR2 — project blackboard tools ──────────────────────────────────

export function registerBlackboardMcpTools(server: McpServer, deps: BlackboardToolDeps): void {
  const meta = BLACKBOARD_TOOL_METADATA;
  const handlers = createBlackboardToolHandlers(deps);

  server.registerTool(
    meta.read.name,
    {
      description: meta.read.description,
      inputSchema: z.strictObject({
        key: z.string().optional().describe(meta.read.fields.key),
        sinceRevision: z.number().int().min(0).optional().describe(meta.read.fields.sinceRevision),
        state: z.enum(["open", "claimed", "done"]).optional().describe(meta.read.fields.state),
        topic: z.string().optional().describe(meta.read.fields.topic),
      }),
    },
    async (args) => {
      const res = await handlers.read(args);
      return { content: res.content, ...(res.details.ok ? {} : { isError: true }) };
    },
  );

  server.registerTool(
    meta.put.name,
    {
      description: meta.put.description,
      inputSchema: z.strictObject({
        key: z.string().describe(meta.put.fields.key),
        text: z.string().describe(meta.put.fields.text),
        topic: z.string().optional().describe(meta.put.fields.topic),
        expectedVersion: z.number().int().min(1).optional().describe(meta.put.fields.expectedVersion),
      }),
    },
    async (args) => {
      const res = await handlers.put(args);
      return { content: res.content, ...(res.details.ok ? {} : { isError: true }) };
    },
  );

  server.registerTool(
    meta.update.name,
    {
      description: meta.update.description,
      inputSchema: z.strictObject({
        key: z.string().describe(meta.update.fields.key),
        action: z
          .enum(["claim", "release", "done", "reopen", "remove"])
          .describe(meta.update.fields.action),
      }),
    },
    async (args) => {
      const res = await handlers.update(args);
      return { content: res.content, ...(res.details.ok ? {} : { isError: true }) };
    },
  );
}

registerBlackboardMcpTools(mcp, {
  getCwd: () => _canonCwd,
  getAddress: () =>
    _mesh?.address() ?? composeAddress({ cwd: _canonCwd, name: sanitizeMeshName(_lockedAgentName) }),
});

// ── Main ──────────────────────────────────────────────────────────────────────

function isoNow(): string {
  return new Date().toISOString();
}

let _lock: NamedAcquiredLock | null = null;
let _lockRetryTimer: ReturnType<typeof setTimeout> | null = null;
let _lockAttempt = 0;
let _joined = false;
let _shuttingDown = false;

/**
 * Plan/182 — the AGY conversation's turn state (`busy`/`idle`, written by the
 * lifecycle hooks), or null when this host has none: Claude, or AGY before
 * its first hook ran.
 */
function readHostTurnState(): McpTurnState | null {
  if (!terminalWakeHost()) return null;
  const conversation = findConversationForInbox({
    cwd: _canonCwd,
    ppid: _grokHost ? (_hostTuiPid ?? process.ppid) : process.ppid,
    name: _lockedAgentName,
  });
  return conversation?.state ?? null;
}

function createConfiguredMeshNode(agentName: string): MeshNode {
  const node = new MeshNode({
    sockPath: BROKER_SOCK,
    name: agentName,
    cwd: _canonCwd,
    auditPath: AUDIT_PATH,
    kind: "mcp",
    queue: inbox.count(),
    ...(_bridgeEnabled ? { bridge: { relayUrl, cwd: _cwd } } : {}),
    log: () => { /* no-op */ },
  });

  node.onMessage((env) => {
    const inbound = classifyInboundEnvelope(env);

    // Intercept `$rp_control` frames BEFORE conversational inbox delivery so
    // remote session-control requests (list_models, session_*, model_set, …)
    // never leak into the user inbox or stall callers on the 30 s timeout.
    if (inbound === "control") {
      const ctrl = extractRpControl(env.body)!;
      void handleMcpControlEnvelope(node, env, ctrl, {
        isAgyHost: isAgyMcpHost(_baseAgentName),
        allowRemoteSessionControl: loadLocalConfig(_cwd).allow_remote_session_control !== false,
      });
      return;
    }

    // Plan/182 — only a conversational envelope becomes an inbox entry:
    // `seen` receipts are dropped here (see classifyInboundEnvelope).
    const msg = toConversationalMessage(env, isoNow());
    if (!msg) return;
    inbox.push(msg);
    void mcp.server.notification({
      method: "notifications/claude/channel",
      params: { content: `📨 Message from ${msg.from}:\n${JSON.stringify(msg.body, null, 2)}` },
    }).catch(() => { /* channels not enabled — hooks / get_messages / wait_for_message cover it */ });
  });

  return node;
}

async function maybeResolveCwdFromMcpRoots(): Promise<void> {
  if (_explicitCwd) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), MCP_ROOTS_TIMEOUT_MS);
      timer.unref?.();
    });
    const rootsRes = await Promise.race([mcp.server.listRoots(), timeoutPromise]);
    const firstUri = rootsRes?.roots?.[0]?.uri;
    if (firstUri && firstUri.startsWith("file://")) {
      const rootPath = fileURLToPath(firstUri);
      if (rootPath) {
        _cwd = rootPath;
        _canonCwd = canonicalizeCwd(_cwd);
        _baseAgentName = resolveBaseAgentName(_cwd, _nameOverride);
        _lockedAgentName = _baseAgentName;
      }
    }
  } catch {
    // Host does not implement roots/list — keep process.cwd().
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForClientInitialized(timeoutMs: number): Promise<void> {
  // `mcp.connect()` only starts the transport; the client's initialize/
  // initialized handshake arrives afterwards. Sending roots/list before it
  // violates the MCP init sequence and makes strict hosts reject the request,
  // which permanently falls back to process.cwd() for bare `agy` sessions.
  if (
    mcp.server.getClientVersion() !== undefined ||
    mcp.server.getClientCapabilities() !== undefined
  ) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      mcp.server.oninitialized = undefined;
      resolve();
    }, timeoutMs);
    timer.unref?.();
    mcp.server.oninitialized = () => {
      clearTimeout(timer);
      mcp.server.oninitialized = undefined;
      resolve();
    };
  });
}

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  transport.onclose = shutdown;
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  await mcp.connect(transport);
  await waitForClientInitialized(MCP_INIT_TIMEOUT_MS);
  await maybeResolveCwdFromMcpRoots();

  if (localConfigExists(_cwd) || _nameOverride !== undefined || _autoJoin) {
    void tryJoinMesh();
  } else {
    degradedReason =
      `this folder is not a remote-pi agent (no config). Run "remote-pi agy" or "remote-pi claude" ` +
      `here to make it one. Mesh tools are idle.`;
  }
}

/**
 * Acquire a per-(cwd, name) lock with `#2..#1000` collision fallback so Pi,
 * Claude, and Agy can coexist in the same folder, then join the mesh.
 */
async function tryJoinMesh(): Promise<void> {
  if (_joined || _shuttingDown) return;

  const res = await acquireNamedCwdLock(_canonCwd, _baseAgentName);
  if (!res.ok) {
    _lockAttempt++;
    if (_lockAttempt >= MAX_JOIN_ATTEMPTS) {
      _failLoud(`folder lock exhausted for ${_baseAgentName} (lock: ${res.lockPath})`);
    }
    degradedReason = `folder busy (lock ${res.lockPath}); attempt ${_lockAttempt}/${MAX_JOIN_ATTEMPTS}`;
    _scheduleJoinRetry(JOIN_RETRY_MS);
    return;
  }
  _lock = res;
  _lockedAgentName = res.lockedName;

  // Restart handover first (review R1-1). The predecessor's state file carries
  // a dead pid, and dead-pid pruners delete such files on sight (another
  // host's wake path, an AGY hook of an older build). Node start, lock and
  // broker connect take seconds, so the file is taken over before the window
  // opens: this re-queues the messages and rewrites the file with our pid.
  try {
    await recoverUnreadFromPreviousServer();
  } catch (err) {
    logErr(`restart handover failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const node = createConfiguredMeshNode(_lockedAgentName);
  _mesh = node;

  try {
    await node.connect();
    // Prune dead-PID conversation records left over by previous ephemeral runs.
    pruneDeadConversations();
    // Sidecar sync is last-but-non-throwing; only flip the "up" flags once
    // everything that the join contract needs has succeeded — otherwise the
    // catch below would release the lock while _joined=true suppresses retries.
    syncInboxState(inbox.pending());
    _presence = createMcpPresence({
      publish: (patch) => node.updateMeta(patch),
      readTurnState: readHostTurnState,
      readQueue: () => inbox.count(),
    });
    _presence.start();
    meshReady = true;
    _joined = true;
    _lockAttempt = 0;
    // A Grok host learns its TUI pid in the background (one OS query) and
    // then rewrites the inbox record with the session owner's pid.
    if (_grokHost) {
      void hostTuiPid().then((pid) => {
        if (pid !== null && !_shuttingDown) persistInboxSidecar();
      });
    }
  } catch (e) {
    _lockAttempt++;
    meshReady = false;
    _presence?.stop();
    _presence = null;
    try { _lock.release(); } catch { /* best-effort */ }
    _lock = null;
    _mesh = null;
    void Promise.resolve(node.close()).catch(() => { /* best-effort */ });
    if (_lockAttempt >= MAX_JOIN_ATTEMPTS) {
      _failLoud(`mesh join failed: ${String(e)}`);
    }
    degradedReason = `mesh join failed (attempt ${_lockAttempt}/${MAX_JOIN_ATTEMPTS}): ${String(e)}`;
    _scheduleJoinRetry(JOIN_RETRY_MS);
  }
}

function _scheduleJoinRetry(delayMs: number): void {
  if (_lockRetryTimer || _joined || _shuttingDown) return;
  const t = setTimeout(() => {
    _lockRetryTimer = null;
    void tryJoinMesh();
  }, delayMs);
  t.unref?.();
  _lockRetryTimer = t;
}

function _failLoud(reason: string): never {
  logErr(
    `FATAL: ${reason}. Exiting so the failure is visible. cwd=${_cwd}. ` +
    `Launch via "remote-pi agy" or "remote-pi claude" from the project dir.`,
  );
  process.exit(1);
}

function shutdown(): void {
  if (_shuttingDown) return;
  _shuttingDown = true;
  if (_lockRetryTimer) { clearTimeout(_lockRetryTimer); _lockRetryTimer = null; }
  clearWakeTimer();
  _presence?.stop();
  // Unread messages survive in the state file for the successor this host may
  // start (see recoverUnreadFromPreviousServer); an empty one is removed.
  const hadUnread = inbox.count() > 0;
  inbox.close();
  if (!hadUnread) removeInboxState(_inboxStatePath);
  // Clean up ephemeral conversation records owned by this host (e.g. `agy -p`)
  // and sweep any stale dead-PID entries.
  removeConversationsForHost(process.ppid, _canonCwd);
  pruneDeadConversations();
  try { _lock?.release(); } catch { /* OS frees the UDS lock on exit anyway */ }
  const node = _mesh;
  _mesh = null;
  void Promise.resolve(node?.close())
    .catch(() => { /* best-effort */ })
    .finally(() => process.exit(0));
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(entry);
    if (selfPath === entryPath) return true;
    process.stderr.write(
      `[remote-pi-mesh] skipped direct startup: argv[1] (${entryPath}) does not match ${selfPath}\n`,
    );
    return false;
  } catch (err) {
    process.stderr.write(
      `[remote-pi-mesh] skipped direct startup: could not resolve argv[1] (${entry}): ${String(err)}\n`,
    );
    return false;
  }
}

if (isDirectRun()) {
  process.on("unhandledRejection", (reason) => {
    logErr(`unhandledRejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
  });
  process.on("uncaughtException", (err) => {
    logErr(`uncaughtException: ${err.stack ?? err.message}`);
  });
  main().catch((err: unknown) => {
    process.stderr.write(`[remote-pi-mesh] fatal: ${String(err)}\n`);
    process.exit(1);
  });
}
