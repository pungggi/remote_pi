#!/usr/bin/env node
/**
 * Antigravity (agy) lifecycle hook for the remote-pi agent mesh.
 *
 * Handles:
 *   - SessionStart: records the active conversationId, workspacePath, and
 *     session hostPid (`ppid`) in `~/.pi/piper/sessions/local/conversations/`
 *     with `state: "busy"`.
 *   - PreInvocation: records `state: "busy"`, and when unread mesh messages
 *     are waiting in this session's inbox, injects an `ephemeralMessage`
 *     with the senders and a short preview of each message (plan/182), so agy
 *     can judge urgency before it calls `get_messages`. When inbox is empty,
 *     outputs `{}` (zero token overhead).
 *   - Stop: when agy is about to finish a turn (`NO_TOOL_CALL`) and unread mesh
 *     messages arrived during the turn, keeps `state: "busy"` and outputs
 *     `{ decision: "continue", reason }` so agy automatically continues its
 *     turn. Otherwise records `state: "idle"` and outputs `{}` so the
 *     `mesh-watcher` sidecar knows the conversation is idle and can wake it via
 *     `agentapi send-message` when a future message arrives.
 *
 * Session ownership: inbox state files are per-`(cwd, name)` and one workspace
 * can hold several live sessions (pi, Claude, `agy`, `agy#2`, …). Only an
 * inbox whose writer shares this hook's session host (`ppid`) is ours.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

const SHELL_PROCESS_NAMES = new Set([
  "sh",
  "bash",
  "dash",
  "zsh",
  "ksh",
  "fish",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);

function inboxStateDir() {
  const root = process.env["REMOTE_PI_HOME"] || homedir();
  return join(root, ".pi", "piper", "sessions", "local", "inbox");
}

function conversationsDir() {
  const root = process.env["REMOTE_PI_HOME"] || homedir();
  return join(root, ".pi", "piper", "sessions", "local", "conversations");
}

function sanitizeConversationId(conversationId) {
  return String(conversationId).trim().replace(/[^a-zA-Z0-9_-]/g, "_");
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function normalizePath(p) {
  let resolved = resolve(String(p));
  try {
    resolved = realpathSync(resolved);
  } catch {
    // Ignore non-existent paths
  }
  const norm = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function matchesWorkspace(recordCwd, roots) {
  if (!Array.isArray(roots) || roots.length === 0) return true;
  const normRecord = normalizePath(recordCwd);
  for (const root of roots) {
    if (!root) continue;
    // Exact canonical equality only — parent and child folders are distinct
    // agents, so prefix matching would fire this hook across workspaces.
    if (normRecord === normalizePath(root)) return true;
  }
  return false;
}

/**
 * Inspects `process.ppid` (the hook's immediate parent) to obtain both its
 * parent PID (`ppid`, the hook's grandparent) and its executable name (`name`).
 * Resolved lazily and cached for the lifetime of this hook invocation.
 */
let _parentInfo;
function getParentProcessInfo() {
  if (_parentInfo !== undefined) return _parentInfo;
  _parentInfo = { ppid: null, name: "" };
  const pid = process.ppid;
  try {
    if (process.platform === "win32") {
      // Windows PowerShell 5.1 starts slowly when cold — well over 2 s on a
      // fresh CI runner or after a boot. A probe that gives up early does not
      // fail loudly: the shell-wrapped hook then records the transient shell
      // as the session host, and the conversation record dies with it the
      // moment the shell exits (seen as a dead record on the windows runner).
      // The probe runs only on the lazy path (no inbox record shares this
      // hook's parent), so a generous cap costs nothing in the common case.
      const res = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { "$($p.ParentProcessId)|$($p.Name)" }`,
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
      const raw = (res.stdout || "").trim();
      const [ppidStr, nameStr] = raw.split("|");
      const parsed = Number.parseInt((ppidStr || "").trim(), 10);
      if (res.error === undefined && Number.isInteger(parsed) && parsed > 0) {
        _parentInfo = {
          ppid: parsed,
          name: basename((nameStr || "").trim()).toLowerCase(),
        };
      }
    } else {
      const res = spawnSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 2_000,
      });
      const raw = (res.stdout || "").trim();
      const match = /^(\d+)\s+(.+)$/.exec(raw);
      if (res.error === undefined && match) {
        const parsed = Number.parseInt(match[1], 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          _parentInfo = {
            ppid: parsed,
            name: basename(match[2].trim()).toLowerCase(),
          };
        }
      }
    }
  } catch {
    _parentInfo = { ppid: null, name: "" };
  }
  return _parentInfo;
}

function hostParentPid() {
  return getParentProcessInfo().ppid;
}

function readExistingConversation(conversationId) {
  if (!conversationId) return null;
  const filePath = join(conversationsDir(), `${sanitizeConversationId(conversationId)}.json`);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof parsed.hostPid === "number" && isProcessAlive(parsed.hostPid)) {
      return parsed;
    }
  } catch {
    // Ignore malformed file
  }
  return null;
}

/**
 * Resolves the session host PID (`agy` process) that owns this conversation.
 *
 * Fast-paths when:
 *   1. an inbox record in this workspace already has `ppid === process.ppid`, or
 *   2. an existing live conversation record is on disk and matches the workspace.
 *
 * When creating a new conversation record (even before MCP has written its
 * inbox file), inspects `process.ppid` so that a shell-wrapped hook (`cmd.exe /c`
 * or `sh -c`) records the parent session host PID rather than the transient shell.
 */
function resolveSessionHostPid(existingConv, workspaceInboxes) {
  if (workspaceInboxes.some((r) => r.ppid === process.ppid)) {
    return process.ppid;
  }
  if (
    existingConv &&
    typeof existingConv.hostPid === "number" &&
    isProcessAlive(existingConv.hostPid) &&
    (workspaceInboxes.length === 0 ||
      workspaceInboxes.some((r) => r.ppid === existingConv.hostPid))
  ) {
    return existingConv.hostPid;
  }

  const info = getParentProcessInfo();
  if (info.ppid !== null) {
    if (workspaceInboxes.some((r) => r.ppid === info.ppid)) {
      return info.ppid;
    }
    if (SHELL_PROCESS_NAMES.has(info.name)) {
      return info.ppid;
    }
  }

  if (
    existingConv &&
    typeof existingConv.hostPid === "number" &&
    isProcessAlive(existingConv.hostPid)
  ) {
    return existingConv.hostPid;
  }
  return process.ppid;
}

function writeConversationState({
  conversationId,
  workspacePath,
  hostPid,
  state,
  existingConv,
  lastWokenMessageId,
  lastWokenKey,
}) {
  if (!conversationId || !workspacePath) return;
  try {
    const dir = conversationsDir();
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `${sanitizeConversationId(conversationId)}.json`);
    const record = {
      conversationId: String(conversationId).trim(),
      workspacePath: normalizePath(workspacePath),
      hostPid,
      state,
      lastWokenMessageId:
        lastWokenMessageId !== undefined
          ? lastWokenMessageId
          : (existingConv?.lastWokenMessageId ?? null),
      lastWokenKey:
        lastWokenKey !== undefined ? lastWokenKey : (existingConv?.lastWokenKey ?? null),
      pendingWake: state === "busy" ? null : (existingConv?.pendingWake ?? null),
      updatedAt: Date.now(),
    };
    const payload = JSON.stringify(record, null, 2);
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    try {
      writeFileSync(tmpPath, payload, "utf8");
      renameSync(tmpPath, filePath);
    } catch {
      writeFileSync(filePath, payload, "utf8");
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  } catch {
    // Never fail hook execution on registry write error
  }
}

/**
 * Keeps only inbox records written by THIS session's mesh server:
 *   1. fast path — same parent as this hook (or known `knownHostPid`);
 *   2. lazy path — same parent as the hook's grandparent (shell-wrapped hooks).
 * Records without a recorded `ppid` (legacy) are treated as not ours.
 */
function filterOwnedByThisSession(candidates, knownHostPid) {
  if (candidates.length === 0) return [];
  const host = process.ppid;
  const direct = candidates.filter(
    (r) => r.ppid === host || (typeof knownHostPid === "number" && r.ppid === knownHostPid),
  );
  if (direct.length > 0) return direct;
  const hostParent = hostParentPid();
  if (hostParent === null) return [];
  return candidates.filter((r) => r.ppid === hostParent);
}

function readWorkspaceInboxes(roots) {
  const dir = inboxStateDir();
  if (!existsSync(dir)) return [];
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const matches = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const fullPath = join(dir, entry);
    try {
      const parsed = JSON.parse(readFileSync(fullPath, "utf8"));
      if (typeof parsed.pid !== "number" || !isProcessAlive(parsed.pid)) {
        if (!isHandoverInFlight(parsed)) {
          try { unlinkSync(fullPath); } catch { /* ignore */ }
        }
        continue;
      }
      if (typeof parsed.cwd !== "string" || !matchesWorkspace(parsed.cwd, roots)) {
        continue;
      }
      matches.push(parsed);
    } catch {
      // Ignore malformed/transient files
    }
  }
  return matches;
}

function extractWorkspaceRoots(input) {
  const roots = [];
  if (typeof input?.cwd === "string" && input.cwd) roots.push(input.cwd);
  if (Array.isArray(input?.workspace_roots)) roots.push(...input.workspace_roots);
  if (Array.isArray(input?.workspacePaths)) roots.push(...input.workspacePaths);
  return roots;
}

/**
 * Resolves the lifecycle event name in priority order:
 *   1. `--event=<Name>` (or `--event <Name>`) CLI argument from `hooks.json`
 *   2. `input.hook_event_name || input.event` (backward compatibility)
 *   3. Antigravity protojson payload field inference (`terminationReason` -> Stop,
 *      `invocationNum` -> PreInvocation, `conversationId` -> SessionStart).
 */
function resolveEventName(argv, input) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] || "";
    if (arg.startsWith("--event=")) {
      const val = arg.slice("--event=".length).trim();
      if (val) return val;
    }
    if (arg === "--event" && argv[i + 1]) {
      return String(argv[i + 1]).trim();
    }
  }
  if (typeof input?.hook_event_name === "string" && input.hook_event_name) {
    return input.hook_event_name;
  }
  if (typeof input?.event === "string" && input.event) {
    return input.event;
  }
  if (typeof input?.terminationReason === "string") return "Stop";
  if (typeof input?.invocationNum === "number") return "PreInvocation";
  if (typeof input?.conversationId === "string") return "SessionStart";
  return "";
}

/**
 * Plan/183 PR2 — collects preview items across unread inbox records with
 * urgent items (`urgent === true`) ordered before ordinary ones, preserving
 * arrival order within each group.
 */
function collectOrderedPreviewItems(records) {
  const urgent = [];
  const normal = [];
  for (const r of records) {
    if (!Array.isArray(r.preview)) continue;
    for (const item of r.preview) {
      if (item?.urgent === true) urgent.push(item);
      else normal.push(item);
    }
  }
  return urgent.length === 0 ? normal : urgent.concat(normal);
}

function buildSendersSummary(records) {
  const ordered = collectOrderedPreviewItems(records);
  const senders = new Set();
  let total = 0;
  let lastMsgId = null;
  for (const r of records) {
    total += r.unreadCount || 0;
    if (typeof r.lastMessageId === "string" && r.lastMessageId) {
      lastMsgId = r.lastMessageId;
    }
  }
  for (const item of ordered) {
    if (item?.from) senders.add(item.from);
    if (!lastMsgId && item?.id) lastMsgId = item.id;
  }
  const fromPart = senders.size > 0 ? ` from ${Array.from(senders).join(", ")}` : "";
  return { total, fromPart, lastMsgId, ordered };
}

// Plan/182 — bounds of the content preview in the PreInvocation nudge. The
// inbox store already cuts a preview at 120 characters; PREVIEW_CHARS is the
// defensive bound for a hand-edited state file.
const PREVIEW_ITEMS = 3;
const PREVIEW_CHARS = 300;
const NUDGE_MAX_CHARS = 1_200;

// Restart handover (same number as HANDOVER_TTL_MS in src/mcp/inbox_state.ts;
// this script has no imports, so keep them in step by hand): a dead writer's
// record that still holds pending messages younger than 10 min is a handover
// the same host's next mesh server reads. Leave it alone.
const HANDOVER_TTL_MS = 10 * 60_000;

function isHandoverInFlight(record) {
  return (
    Array.isArray(record?.pending) &&
    record.pending.length > 0 &&
    typeof record.updatedAt === "number" &&
    Date.now() - record.updatedAt < HANDOVER_TTL_MS
  );
}

/**
 * Plan/182 — `[from X]: <preview>` lines for the PreInvocation nudge, so a
 * busy agent sees who wrote what at its next tool boundary without a
 * `get_messages` round trip. Same lines as the idle wake formats in
 * `buildWakeNotificationMessage` (src/session/conversation_registry.ts).
 * This script is standalone, so keep the two in step by hand.
 *
 * Previews are other agents' text. They stay bounded and on one line, and
 * they are nothing the agent would not read with `get_messages` anyway.
 */
function buildPreviewEntries(orderedItems) {
  const entries = [];
  for (const item of orderedItems) {
    if (entries.length >= PREVIEW_ITEMS) return entries;
    const from = typeof item?.from === "string" ? item.from : "";
    const body = typeof item?.bodyPreview === "string" ? item.bodyPreview : "";
    if (!from && !body) continue;
    const text = body.length > PREVIEW_CHARS ? `${body.slice(0, PREVIEW_CHARS - 1)}…` : body;
    entries.push({
      line: `[from ${from}]: ${text}`,
      urgent: item?.urgent === true,
    });
  }
  return entries;
}

function isLeadUrgent(entries, orderedItems) {
  return entries.length > 0 ? entries[0].urgent : orderedItems[0]?.urgent === true;
}

/**
 * The nudge with its preview block. A block that would push the nudge past
 * the size cap loses its last lines first; without any it is the plain text.
 * The senders in the first line are not bounded (as before), so the cap
 * covers the preview block only. When the first listed message is urgent,
 * starts the nudge with `URGENT` (plan/183 PR2).
 */
function buildPreInvocationNudge(prefixText, callToAction, orderedItems) {
  const entries = buildPreviewEntries(orderedItems);
  const baseText = `${isLeadUrgent(entries, orderedItems) ? "URGENT — " : "📨 "}${prefixText}`;
  let lines = entries.map((e) => e.line);
  while (lines.length > 0) {
    const text = `${baseText}\nPreview:\n${lines.join("\n")}\n${callToAction}`;
    if (text.length <= NUDGE_MAX_CHARS) return text;
    lines = lines.slice(0, -1);
  }
  return `${baseText} ${callToAction}`;
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function main() {
  const input = await readStdinJson();
  const eventName = resolveEventName(process.argv.slice(2), input);
  const roots = extractWorkspaceRoots(input);
  const primaryWorkspace = roots[0] || process.cwd();
  const conversationId =
    typeof input?.conversationId === "string" && input.conversationId.trim()
      ? input.conversationId.trim()
      : null;

  const existingConv = readExistingConversation(conversationId);
  const workspaceInboxes = readWorkspaceInboxes(roots);
  const unreadCandidates = workspaceInboxes.filter(
    (r) => typeof r.unreadCount === "number" && r.unreadCount > 0,
  );
  const hostPid =
    conversationId || unreadCandidates.length > 0
      ? resolveSessionHostPid(existingConv, workspaceInboxes)
      : process.ppid;
  const unreadRecords = filterOwnedByThisSession(unreadCandidates, hostPid);

  if (unreadRecords.length === 0) {
    if (conversationId) {
      const nextState = eventName === "Stop" ? "idle" : "busy";
      writeConversationState({
        conversationId,
        workspacePath: primaryWorkspace,
        hostPid,
        state: nextState,
        existingConv,
      });
    }
    process.stdout.write("{}\n");
    return;
  }

  const { total, fromPart, lastMsgId, ordered } = buildSendersSummary(unreadRecords);
  const coreText =
    `[remote-pi mesh] You have ${total} unread mesh message(s) waiting${fromPart}.`;
  const callToAction =
    "Call `get_messages` on the `remote-pi-mesh` MCP server now to read and handle them.";
  // The Stop path keeps the count and the senders, without content, while
  // sharing the URGENT lead marker when an urgent message leads the queue.
  const leadUrgent = isLeadUrgent(buildPreviewEntries(ordered), ordered);
  const msgText = `${leadUrgent ? "URGENT — " : "📨 "}${coreText} ${callToAction}`;
  const wokenKey = conversationId ? `${conversationId}:${lastMsgId ?? ""}:${total}` : null;

  if (eventName === "PreInvocation") {
    if (conversationId) {
      writeConversationState({
        conversationId,
        workspacePath: primaryWorkspace,
        hostPid,
        state: "busy",
        existingConv,
        lastWokenMessageId: lastMsgId,
        lastWokenKey: wokenKey,
      });
    }
    process.stdout.write(
      JSON.stringify({
        injectSteps: [{ ephemeralMessage: buildPreInvocationNudge(coreText, callToAction, ordered) }],
      }) + "\n",
    );
    return;
  }

  if (eventName === "Stop") {
    const reason = input.terminationReason || "NO_TOOL_CALL";
    if (reason === "NO_TOOL_CALL") {
      if (conversationId) {
        writeConversationState({
          conversationId,
          workspacePath: primaryWorkspace,
          hostPid,
          state: "busy",
          existingConv,
          lastWokenMessageId: lastMsgId,
          lastWokenKey: wokenKey,
        });
      }
      process.stdout.write(
        JSON.stringify({
          decision: "continue",
          reason: msgText,
        }) + "\n",
      );
      return;
    }

    if (conversationId) {
      writeConversationState({
        conversationId,
        workspacePath: primaryWorkspace,
        hostPid,
        state: "idle",
        existingConv,
      });
    }
    process.stdout.write("{}\n");
    return;
  }

  if (conversationId) {
    writeConversationState({
      conversationId,
      workspacePath: primaryWorkspace,
      hostPid,
      state: "busy",
      existingConv,
    });
  }
  process.stdout.write("{}\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
