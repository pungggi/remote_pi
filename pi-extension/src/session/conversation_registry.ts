import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  isProcessAlive,
  normalizeWorkspacePath,
  type InboxStateRecord,
} from "../mcp/inbox_state.js";

export type ConversationTurnState = "busy" | "idle";

const AGENTAPI_TIMEOUT_MS = 10_000;
const PENDING_WAKE_TTL_MS = AGENTAPI_TIMEOUT_MS + 5_000;

export interface PendingWakeClaim {
  readonly key: string;
  readonly pid: number;
  readonly claimedAt: number;
}

export interface ConversationRecord {
  readonly conversationId: string;
  readonly workspacePath: string;
  readonly hostPid: number;
  readonly state: ConversationTurnState;
  readonly lastWokenMessageId: string | null;
  readonly lastWokenKey: string | null;
  readonly pendingWake?: PendingWakeClaim | null;
  readonly updatedAt: number;
}

export interface WriteConversationRecordParams {
  readonly conversationId: string;
  readonly workspacePath: string;
  readonly hostPid: number;
  readonly state?: ConversationTurnState;
  readonly lastWokenMessageId?: string | null;
  readonly lastWokenKey?: string | null;
  readonly pendingWake?: PendingWakeClaim | null;
  readonly updatedAt?: number;
}

/**
 * Directory holding active Antigravity conversation registry files.
 * Resolved at call time so tests can isolate via `REMOTE_PI_HOME`.
 */
export function conversationsDir(): string {
  const root = process.env["REMOTE_PI_HOME"] || homedir();
  return join(root, ".pi", "piper", "sessions", "local", "conversations");
}

/**
 * Plan/187 — where the ends of AGY sessions are traced: one JSON line for
 * every registry file that is removed. Same root as the registry (so tests
 * isolate it with `REMOTE_PI_HOME` too), next to the supervisor and watchdog
 * logs.
 */
export function registryLogPath(): string {
  const root = process.env["REMOTE_PI_HOME"] || homedir();
  return join(root, ".pi", "piper", "agy-registry.log");
}

function sanitizeConversationId(conversationId: string): string {
  const trimmed = conversationId.trim();
  if (!trimmed) {
    throw new Error("conversationId must not be empty");
  }
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Deterministic registry file path for a `conversationId`.
 */
export function conversationFilePath(conversationId: string): string {
  const safeId = sanitizeConversationId(conversationId);
  return join(conversationsDir(), `${safeId}.json`);
}

/**
 * Builds the deterministic deduplication key for a wakeup event.
 */
export function buildWakeDedupKey(
  conversationId: string,
  lastMessageId: string | null,
  unreadCount: number,
): string {
  return `${conversationId}:${lastMessageId ?? ""}:${unreadCount}`;
}

export function removeConversationRecord(filePath: string | null | undefined): void {
  if (!filePath) return;
  try {
    unlinkSync(filePath);
  } catch {
    // Already removed or never written.
  }
}

function parsePendingWake(raw: unknown): PendingWakeClaim | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Partial<PendingWakeClaim>;
  if (
    typeof candidate.key !== "string" ||
    !candidate.key ||
    typeof candidate.pid !== "number" ||
    typeof candidate.claimedAt !== "number"
  ) {
    return null;
  }
  return {
    key: candidate.key,
    pid: candidate.pid,
    claimedAt: candidate.claimedAt,
  };
}

/**
 * Returns true when `claim` belongs to a live process and has not exceeded the
 * maximum `agentapi` execution window. If the claiming process crashed mid-call,
 * `isProcessAlive(claim.pid)` is false and the claim is immediately ignored.
 */
export function isPendingWakeActive(
  claim: PendingWakeClaim | null | undefined,
  dedupKey: string,
  now = Date.now(),
): boolean {
  if (!claim || claim.key !== dedupKey) return false;
  if (now - claim.claimedAt > PENDING_WAKE_TTL_MS) return false;
  return isProcessAlive(claim.pid);
}

function parseConversationFile(fullPath: string): ConversationRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as Partial<ConversationRecord>;
    if (
      typeof parsed.conversationId !== "string" ||
      !parsed.conversationId.trim() ||
      typeof parsed.workspacePath !== "string" ||
      !parsed.workspacePath.trim() ||
      typeof parsed.hostPid !== "number"
    ) {
      return null;
    }
    if (!isProcessAlive(parsed.hostPid)) {
      removeConversationRecord(fullPath);
      return null;
    }
    const state: ConversationTurnState = parsed.state === "busy" ? "busy" : "idle";
    return {
      conversationId: parsed.conversationId,
      workspacePath: normalizeWorkspacePath(parsed.workspacePath),
      hostPid: parsed.hostPid,
      state,
      lastWokenMessageId:
        typeof parsed.lastWokenMessageId === "string" ? parsed.lastWokenMessageId : null,
      lastWokenKey: typeof parsed.lastWokenKey === "string" ? parsed.lastWokenKey : null,
      pendingWake: parsePendingWake(parsed.pendingWake),
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Reads a single conversation record if it exists and its `hostPid` is still alive.
 */
export function readConversationRecord(conversationId: string): ConversationRecord | null {
  const filePath = conversationFilePath(conversationId);
  if (!existsSync(filePath)) return null;
  return parseConversationFile(filePath);
}

/**
 * Atomically writes or updates a conversation registry record.
 * Preserves existing `lastWokenMessageId`, `lastWokenKey`, and `pendingWake`
 * when omitted so lifecycle hook updates do not erase wakeup deduplication state.
 */
export function writeConversationRecord(params: WriteConversationRecordParams): string {
  mkdirSync(conversationsDir(), { recursive: true });
  const filePath = conversationFilePath(params.conversationId);
  const existing = existsSync(filePath) ? parseConversationFile(filePath) : null;

  const record: ConversationRecord = {
    conversationId: params.conversationId.trim(),
    workspacePath: normalizeWorkspacePath(params.workspacePath),
    hostPid: params.hostPid,
    state: params.state ?? existing?.state ?? "idle",
    lastWokenMessageId:
      params.lastWokenMessageId !== undefined
        ? params.lastWokenMessageId
        : (existing?.lastWokenMessageId ?? null),
    lastWokenKey:
      params.lastWokenKey !== undefined ? params.lastWokenKey : (existing?.lastWokenKey ?? null),
    pendingWake:
      params.pendingWake !== undefined ? params.pendingWake : (existing?.pendingWake ?? null),
    updatedAt: params.updatedAt ?? Date.now(),
  };

  const payload = JSON.stringify(record, null, 2);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, filePath);
  } catch {
    writeFileSync(filePath, payload, "utf8");
    removeConversationRecord(tmpPath);
  }
  return filePath;
}

export function writeConversationRecordSafe(
  params: WriteConversationRecordParams,
): string | null {
  try {
    return writeConversationRecord(params);
  } catch {
    return null;
  }
}

/**
 * Lists all live conversation records, automatically pruning records whose
 * `hostPid` is no longer alive. Sorted by `updatedAt` descending.
 */
export function listLiveConversations(): ConversationRecord[] {
  const dir = conversationsDir();
  if (!existsSync(dir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const records: ConversationRecord[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const record = parseConversationFile(join(dir, entry));
    if (record) records.push(record);
  }
  records.sort((a, b) => b.updatedAt - a.updatedAt);
  return records;
}

const REGISTRY_LOG_MAX_BYTES = 1024 * 1024;

type RegistryLogEvent = "pruned-dead" | "removed-on-shutdown";

/**
 * Plan/187 — one line per registry file that is actually removed. Before,
 * a session that ended only made its record disappear, and nothing on the
 * machine said when. The line carries the process, the conversation, its
 * last sign of life (`updatedAt`) and the moment the record went. JSON
 * lines; above 1 MB the file is moved aside once (only the newest archive
 * stays). Never throws: a trace must not stand in the way of the removal.
 */
function appendRegistryLog(
  event: RegistryLogEvent,
  record: Partial<ConversationRecord>,
): void {
  try {
    const path = registryLogPath();
    mkdirSync(dirname(path), { recursive: true });
    try {
      if (existsSync(path) && statSync(path).size > REGISTRY_LOG_MAX_BYTES) {
        // Rotate by renaming, never by rewriting: two mesh servers that rotate
        // at once cannot overwrite each other's lines. Whoever renames first
        // wins, the other one's rename fails and its line goes to the new
        // file. Only the newest archive stays next to the log.
        const archive = `${path}.${Date.now()}.${process.pid}.old`;
        renameSync(path, archive);
        const keep = basename(archive);
        for (const entry of readdirSync(dirname(path))) {
          if (!entry.startsWith(`${basename(path)}.`) || !entry.endsWith(".old") || entry === keep) continue;
          try {
            unlinkSync(join(dirname(path), entry));
          } catch {
            // Another mesh server removed it first.
          }
        }
      }
    } catch {
      // Rotation is best effort: another server may have rotated first.
    }
    const line = {
      ts: new Date().toISOString(),
      event,
      hostPid: typeof record.hostPid === "number" ? record.hostPid : null,
      conversationId: typeof record.conversationId === "string" ? record.conversationId : null,
      workspacePath: typeof record.workspacePath === "string" ? record.workspacePath : null,
      state: record.state ?? null,
      updatedAt: typeof record.updatedAt === "number"
        ? new Date(record.updatedAt).toISOString()
        : null,
    };
    appendFileSync(path, `${JSON.stringify(line)}\n`, "utf8");
  } catch (error) {
    // The trace never breaks the removal. But a trace that stays empty should
    // be visible where the mesh server's stderr goes (full disk, no right).
    console.error(
      `[remote-pi] registry log line not written: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Removes the file and says whether THIS call removed it, so that a trace
 * is written exactly once even when two mesh servers race for one record.
 */
function tryRemoveFile(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prunes any conversation registry files whose owning `hostPid` is no longer
 * alive (e.g. after `agy -p` exits or a session crashes). Returns the number
 * of files removed. Plan/187: each removal leaves one line in the registry
 * log (`registryLogPath()`).
 */
export function pruneDeadConversations(): number {
  const dir = conversationsDir();
  if (!existsSync(dir)) return 0;

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const fullPath = join(dir, entry);
    try {
      const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as Partial<ConversationRecord>;
      if (typeof parsed.hostPid === "number" && !isProcessAlive(parsed.hostPid)) {
        if (tryRemoveFile(fullPath)) {
          appendRegistryLog("pruned-dead", parsed);
          removed += 1;
        }
      }
    } catch {
      /* ignore malformed or racing temp file */
    }
  }
  return removed;
}

/**
 * Removes conversation registry files owned by `hostPid` (optionally scoped to
 * `workspacePath`). Called during `mesh_server` shutdown when the host `agy`
 * process exits (for example ephemeral `agy -p` runs), so stale records do not
 * linger until a future `listLiveConversations()` scan. Plan/187: each
 * removal leaves one line in the registry log, event `removed-on-shutdown`.
 */
export function removeConversationsForHost(
  hostPid: number,
  workspacePath?: string,
): number {
  if (!Number.isInteger(hostPid) || hostPid <= 0) return 0;
  const dir = conversationsDir();
  if (!existsSync(dir)) return 0;

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }

  const normWs = workspacePath ? normalizeWorkspacePath(workspacePath) : null;
  let removed = 0;
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const fullPath = join(dir, entry);
    try {
      const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as Partial<ConversationRecord>;
      if (parsed.hostPid !== hostPid) continue;
      if (
        normWs !== null &&
        typeof parsed.workspacePath === "string" &&
        normalizeWorkspacePath(parsed.workspacePath) !== normWs
      ) {
        continue;
      }
      if (tryRemoveFile(fullPath)) {
        appendRegistryLog("removed-on-shutdown", parsed);
        removed += 1;
      }
    } catch {
      /* ignore malformed or racing file */
    }
  }
  return removed;
}

/**
 * Finds the active Antigravity conversation corresponding to an inbox record.
 *
 * Matches by canonicalized `workspacePath` AND session host PID (`hostPid === inbox.ppid`)
 * so coexisting agents in the same folder (`pi`, `claude`, `agy`, `agy#2`) never
 * cross-trigger each other's conversation wakeup.
 */
export function findConversationForInbox(
  inbox: Pick<InboxStateRecord, "cwd" | "ppid" | "name">,
): ConversationRecord | null {
  const normCwd = normalizeWorkspacePath(inbox.cwd);
  const candidates = listLiveConversations().filter((c) => c.workspacePath === normCwd);
  if (candidates.length === 0) return null;

  if (typeof inbox.ppid === "number" && inbox.ppid > 0) {
    const exactHostMatch = candidates.find((c) => c.hostPid === inbox.ppid);
    return exactHostMatch ?? null;
  }

  if (!inbox.name.startsWith("agy")) {
    return null;
  }
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

/**
 * Records that `conversationId` has been woken for `(lastMessageId, unreadCount)`
 * and clears any in-flight `pendingWake` claim. Re-reads from disk so any
 * concurrent `state` transition is preserved.
 */
export function markConversationWoken(
  conversationId: string,
  lastMessageId: string | null,
  unreadCount: number,
): ConversationRecord | null {
  const existing = readConversationRecord(conversationId);
  if (!existing) return null;
  const dedupKey = buildWakeDedupKey(conversationId, lastMessageId, unreadCount);
  writeConversationRecordSafe({
    conversationId: existing.conversationId,
    workspacePath: existing.workspacePath,
    hostPid: existing.hostPid,
    state: existing.state,
    lastWokenMessageId: lastMessageId,
    lastWokenKey: dedupKey,
    pendingWake: null,
  });
  return readConversationRecord(conversationId);
}

/**
 * Formats the prompt injected via `agentapi send-message` when waking an idle
 * Antigravity conversation.
 *
 * Plan/182 — the `PreInvocation` nudge in
 * `agy-plugin/scripts/mesh_hook.mjs` mirrors the preview lines below (it is a
 * standalone script without imports): keep both in step by hand.
 */
export function buildWakeNotificationMessage(
  inbox: Pick<InboxStateRecord, "unreadCount" | "preview">,
): string {
  const senders = new Set<string>();
  const previews: string[] = [];
  for (const item of inbox.preview) {
    if (item.from) senders.add(item.from);
    if (item.bodyPreview) {
      previews.push(`[from ${item.from}]: ${item.bodyPreview}`);
    }
  }
  const fromPart = senders.size > 0 ? ` from ${Array.from(senders).join(", ")}` : "";
  const previewBlock = previews.length > 0 ? `\nPreview:\n${previews.join("\n")}\n` : " ";
  const leadUrgent = inbox.preview[0]?.urgent === true;
  const prefix = leadUrgent ? "URGENT — " : "📨 ";
  return (
    `${prefix}[remote-pi mesh] ${inbox.unreadCount} unread mesh message(s) arrived${fromPart}.${previewBlock}` +
    `Call \`get_messages\` on the \`remote-pi-mesh\` MCP server now to read and handle them.`
  );
}

/**
 * Resolves the executable and argument list for `agentapi send-message` without
 * using `shell: true` (preventing command injection on Windows when message
 * previews contain shell metacharacters).
 *
 * When `ANTIGRAVITY_AGENTAPI_EXE` is provided by Antigravity's `SidecarManager`,
 * it points to the language server / `agy` executable where `agentapi` is a
 * subcommand (`["agentapi", "send-message", ...]`), unless the binary itself is
 * a standalone `agentapi` shim.
 */
export function resolveAgentApiInvocation(
  conversationId: string,
  notification: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { readonly file: string; readonly args: readonly string[] } {
  const exe = env["ANTIGRAVITY_AGENTAPI_EXE"]?.trim();
  const file = exe || (platform === "win32" ? "agy.exe" : "agentapi");
  const base = basename(file).toLowerCase();
  const isStandaloneAgentApi =
    base === "agentapi" ||
    base === "agentapi.exe" ||
    base.startsWith("agentapi-") ||
    base.startsWith("agentapi_");
  const usesSubcommand =
    !isStandaloneAgentApi &&
    (Boolean(exe) || base === "agy.exe" || base === "agy" || base.startsWith("language_server"));
  const subArgs = usesSubcommand
    ? ["agentapi", "send-message", conversationId, notification]
    : ["send-message", conversationId, notification];
  if (base.endsWith(".mjs") || base.endsWith(".cjs") || base.endsWith(".js")) {
    return {
      file: process.execPath,
      args: [file, ...subArgs],
    };
  }
  return { file, args: subArgs };
}

/**
 * Invokes `agentapi send-message <conversationId> <notification>` via `execFileSync`.
 */
export function invokeAgentApiSendMessage(
  conversationId: string,
  notification: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const { file, args } = resolveAgentApiInvocation(conversationId, notification, env);
  execFileSync(file, args, {
    encoding: "utf8",
    env,
    timeout: AGENTAPI_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Checks whether `inbox` belongs to an `idle` Antigravity conversation that has
 * not yet been woken for its latest unread state.
 *
 * Uses a PID-scoped `pendingWake` claim while `agentapi` is in flight and only
 * commits `lastWokenKey` after `execFileSync` succeeds:
 *   - While `agentapi` is running, concurrent callers see `isPendingWakeActive`
 *     and skip duplicate sends.
 *   - If the caller crashes mid-call before queuing the prompt, `claim.pid` is
 *     no longer alive, so a restarted sidecar or fallback immediately recovers.
 */
export function maybeWakeIdleConversationForInbox(
  inbox: InboxStateRecord,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (inbox.unreadCount <= 0) return false;
  const conv = findConversationForInbox(inbox);
  if (!conv || conv.state !== "idle") return false;

  const lastMsgId =
    inbox.lastMessageId ??
    (inbox.preview.length > 0 ? (inbox.preview[inbox.preview.length - 1]?.id ?? null) : null);
  const dedupKey = buildWakeDedupKey(conv.conversationId, lastMsgId, inbox.unreadCount);
  if (conv.lastWokenKey === dedupKey) return false;
  if (isPendingWakeActive(conv.pendingWake, dedupKey)) return false;

  // Record a PID-scoped in-flight claim before invoking agentapi.
  writeConversationRecordSafe({
    conversationId: conv.conversationId,
    workspacePath: conv.workspacePath,
    hostPid: conv.hostPid,
    state: conv.state,
    pendingWake: {
      key: dedupKey,
      pid: process.pid,
      claimedAt: Date.now(),
    },
  });

  const notification = buildWakeNotificationMessage(inbox);
  try {
    invokeAgentApiSendMessage(conv.conversationId, notification, env);
    markConversationWoken(conv.conversationId, lastMsgId, inbox.unreadCount);
    return true;
  } catch (err) {
    // Clear our in-flight claim on failure while preserving any `state` update
    // (e.g. `PreInvocation` setting `state: "busy"`) that occurred in the meantime.
    const current = readConversationRecord(conv.conversationId);
    if (current && current.pendingWake?.pid === process.pid) {
      writeConversationRecordSafe({
        conversationId: current.conversationId,
        workspacePath: current.workspacePath,
        hostPid: current.hostPid,
        state: current.state,
        pendingWake: null,
      });
    }
    throw err;
  }
}
