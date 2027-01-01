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
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { roomIdFor } from "../rooms.js";
import { isInterruptBody } from "../session/interrupt_policy.js";

const MAX_PREVIEW_ITEMS = 5;
const MAX_BODY_PREVIEW_CHARS = 120;

/**
 * Restart handover limits (docs/grok-trigger.md §7). `pending` keeps full
 * bodies on disk for every MCP host, so it is bounded: at most
 * MAX_PENDING_HANDOVER messages (arrival order, the rest are not kept) and a
 * body serializing to more than MAX_PENDING_BODY_BYTES is replaced by a note
 * asking the sender to resend. A dead writer's record with pending messages
 * is spared by the dead-PID pruners while it is younger than HANDOVER_TTL_MS:
 * that is the window in which the same host may restart its mesh server and
 * hand the messages over. The same numbers are hard-coded in
 * `agy-plugin/scripts/mesh_hook.mjs` and `sidecars/mesh-watcher/watcher.mjs`
 * (standalone scripts without imports): keep them in step by hand.
 */
export const MAX_PENDING_HANDOVER = 20;
export const MAX_PENDING_BODY_BYTES = 2048;
export const HANDOVER_TTL_MS = 10 * 60_000;

const HANDOVER_TRUNCATED_NOTE =
  "Body larger than 2 KB was not kept across the mesh server restart. Ask the sender to resend.";

export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MIN_WAIT_TIMEOUT_MS = 50;
export const MAX_WAIT_TIMEOUT_MS = 3_600_000;

export interface InboxMessageLike {
  readonly id: string;
  readonly from: string;
  readonly body: unknown;
  readonly re: string | null;
  readonly at: string;
}

export interface InboxPreviewItem {
  readonly id: string;
  readonly from: string;
  readonly re: string | null;
  readonly at: string;
  readonly bodyPreview: string;
  readonly urgent?: boolean;
}

export interface InboxStateRecord {
  readonly pid: number;
  /**
   * Parent PID of the process that wrote this record (the session host, e.g.
   * the `agy` process that spawned both the mesh server and the lifecycle
   * hook). Lifecycle hooks use it to tell "my session's inbox" apart from
   * sibling sessions in the same workspace. Optional only for legacy records.
   */
  readonly ppid?: number;
  readonly cwd: string;
  readonly name: string;
  readonly address: string;
  readonly unreadCount: number;
  /**
   * ID of the most recently queued message (`messages[messages.length - 1].id`),
   * or `null` when the inbox is empty. Tracked separately from `preview` (which
   * is capped at 5 items) so sidecars and hooks can detect the 6th+ arriving
   * message without missing wakeups.
   */
  readonly lastMessageId: string | null;
  readonly updatedAt: number;
  readonly preview: readonly InboxPreviewItem[];
  /**
   * Full copies of the unread messages (bounded, see MAX_PENDING_HANDOVER).
   * Lets the successor of a restarted mesh server hand them over
   * (`readInboxHandoff`); hooks and sidecars read `preview` only.
   */
  readonly pending?: readonly InboxMessageLike[];
  /**
   * Cold-start wake the writer already performed for this unread state
   * (`cold:<lastMessageId>:<count>`), or null. The successor of a restarted
   * server takes it over, so a wake that happened is not repeated; a wake that
   * failed or never ran leaves it null and the successor wakes.
   */
  readonly wokenKey?: string | null;
}

export interface WriteInboxStateParams {
  readonly cwd: string;
  readonly name: string;
  readonly address: string;
  readonly messages: readonly InboxMessageLike[];
  readonly pid?: number;
  /** Override the recorded parent PID (defaults to `process.ppid`). */
  readonly ppid?: number;
  /** Cold-start wake key the caller already woke for (see `InboxStateRecord.wokenKey`). */
  readonly wokenKey?: string | null;
}

/**
 * Directory holding per-node MCP inbox state files.
 * Resolved at call time so tests can isolate via `REMOTE_PI_HOME`.
 */
export function inboxStateDir(): string {
  const root = process.env["REMOTE_PI_HOME"] || homedir();
  return join(root, ".pi", "piper", "sessions", "local", "inbox");
}

/**
 * Deterministic state file path for a `(cwd, name)` mesh node.
 */
export function inboxStatePathFor(cwd: string, name: string): string {
  const id = roomIdFor(cwd, name);
  return join(inboxStateDir(), `${id}.json`);
}

/**
 * Formats a concise single-line preview of a message body.
 */
export function formatBodyPreview(body: unknown): string {
  const raw = typeof body === "string" ? body : JSON.stringify(body) ?? String(body);
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (singleLine.length <= MAX_BODY_PREVIEW_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_BODY_PREVIEW_CHARS - 1)}…`;
}

/**
 * Checks whether a process PID is currently alive on this OS.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/**
 * Canonicalizes a filesystem path for workspace comparison.
 */
export function normalizeWorkspacePath(p: string): string {
  let resolved = resolve(p);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // Path may not exist on disk in synthetic tests; use resolved path.
  }
  const normalized = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Plan/183 PR2 — stable partition: urgent messages (`$rp_interrupt: true`)
 * come before ordinary unread messages, preserving arrival order inside each
 * group so nothing is dropped, duplicated, or starved.
 */
export function prioritizeUrgentMessages(
  messages: readonly InboxMessageLike[],
): InboxMessageLike[] {
  const urgent: InboxMessageLike[] = [];
  const normal: InboxMessageLike[] = [];
  for (const msg of messages) {
    if (isInterruptBody(msg.body)) urgent.push(msg);
    else normal.push(msg);
  }
  return urgent.length === 0 ? [...normal] : [...urgent, ...normal];
}

/**
 * The handover copy of a message: the message itself while its serialized
 * body fits MAX_PENDING_BODY_BYTES, else the envelope with a note in place of
 * the body. `bytes` is the UTF-8 size of the body that was not kept.
 */
export function handoverCopyOf(msg: InboxMessageLike): InboxMessageLike {
  let text: string;
  try {
    text = typeof msg.body === "string" ? msg.body : JSON.stringify(msg.body);
  } catch {
    text = String(msg.body);
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= MAX_PENDING_BODY_BYTES) return msg;
  return {
    id: msg.id,
    from: msg.from,
    re: msg.re,
    at: msg.at,
    body: { $rp_handover_truncated: true, bytes, note: HANDOVER_TRUNCATED_NOTE },
  };
}

function buildInboxRecord(params: WriteInboxStateParams): InboxStateRecord {
  const lastMsg = params.messages[params.messages.length - 1];
  return {
    pid: params.pid ?? process.pid,
    ppid: params.ppid ?? process.ppid,
    cwd: params.cwd,
    name: params.name,
    address: params.address,
    unreadCount: params.messages.length,
    lastMessageId: lastMsg?.id ?? null,
    updatedAt: Date.now(),
    ...(params.messages.length > 0
      ? { pending: params.messages.slice(0, MAX_PENDING_HANDOVER).map(handoverCopyOf) }
      : {}),
    ...(params.messages.length > 0 ? { wokenKey: params.wokenKey ?? null } : {}),
    preview: prioritizeUrgentMessages(params.messages)
      .slice(0, MAX_PREVIEW_ITEMS)
      .map((m) => ({
        id: m.id,
        from: m.from,
        re: m.re,
        at: m.at,
        bodyPreview: formatBodyPreview(m.body),
        ...(isInterruptBody(m.body) ? { urgent: true } : {}),
      })),
  };
}

export interface AtomicWriteOptions {
  /** Optional file mode passed to `writeFileSync` (e.g. `0o600`). */
  mode?: number;
  /** When true, fall back to direct `writeFileSync` if temp+rename fails. */
  fallbackDirect?: boolean;
  /** Override temp file path (defaults to `${filePath}.${process.pid}.tmp`). */
  tmpPath?: string;
}

/**
 * Writes `payload` via a sibling temp file + `renameSync`. Callers pick either
 * direct-write fallback (sidecars) or strict cleanup-and-rethrow.
 */
export function writeFileAtomic(
  filePath: string,
  payload: string,
  opts: AtomicWriteOptions = {},
): void {
  const tmpPath = opts.tmpPath ?? `${filePath}.${process.pid}.tmp`;
  const writeOpts =
    opts.mode !== undefined ? { encoding: "utf8" as const, mode: opts.mode } : ("utf8" as const);
  try {
    writeFileSync(tmpPath, payload, writeOpts);
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (opts.fallbackDirect) {
      writeFileSync(filePath, payload, writeOpts);
      removeInboxState(tmpPath);
      return;
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

/**
 * Persists the current unread inbox state for an MCP mesh node so Antigravity
 * lifecycle hooks (`PreInvocation`, `Stop`) can inspect pending messages in <15ms.
 */
export function writeInboxState(params: WriteInboxStateParams): string {
  mkdirSync(inboxStateDir(), { recursive: true });
  const filePath = inboxStatePathFor(params.cwd, params.name);
  const payload = JSON.stringify(buildInboxRecord(params), null, 2);
  writeFileAtomic(filePath, payload, { fallbackDirect: true });
  return filePath;
}

/**
 * Non-throwing variant of {@link writeInboxState} for callers whose mesh
 * usability must not depend on disk state (e.g. the MCP mesh server's join
 * path). Returns `null` when the sidecar could not be written.
 */
export function writeInboxStateSafe(params: WriteInboxStateParams): string | null {
  try {
    return writeInboxState(params);
  } catch {
    return null;
  }
}

/**
 * Removes the inbox state file on clean shutdown.
 */
export function removeInboxState(filePath: string | null | undefined): void {
  if (!filePath) return;
  try {
    unlinkSync(filePath);
  } catch {
    // Already removed or never written.
  }
}

export interface InboxHandoff {
  /** PID of the mesh server that wrote the record. */
  readonly pid: number;
  /** Session host pid it recorded (`ppid`), or null when it recorded none. */
  readonly ppid: number | null;
  /** The unread messages it left behind, validated (already bounded and truncated). */
  readonly messages: InboxMessageLike[];
  /** When it last wrote the record (ms epoch), 0 when unknown. */
  readonly updatedAt: number;
  /** Cold-start wake it already performed for them, or null. */
  readonly wokenKey: string | null;
}

function parseHandoffMessage(raw: unknown): InboxMessageLike | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (typeof m["id"] !== "string" || !m["id"] || typeof m["from"] !== "string" || typeof m["at"] !== "string") {
    return null;
  }
  if (m["re"] !== null && m["re"] !== undefined && typeof m["re"] !== "string") return null;
  if (!("body" in m)) return null;
  return {
    id: m["id"],
    from: m["from"],
    at: m["at"],
    re: typeof m["re"] === "string" ? m["re"] : null,
    body: m["body"],
  };
}

/**
 * Reads the state file of `(cwd, name)` for a restart handover, without the
 * dead-PID pruning of {@link readUnreadInboxStates}: a dead writer is exactly
 * the case the caller wants to see. Returns null when there is no file or it
 * names no valid writer pid; `messages` is empty when nothing was pending.
 */
export function readInboxHandoff(cwd: string, name: string): InboxHandoff | null {
  const filePath = inboxStatePathFor(cwd, name);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<InboxStateRecord>;
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    const messages = Array.isArray(parsed.pending)
      ? parsed.pending.map(parseHandoffMessage).filter((m): m is InboxMessageLike => m !== null)
      : [];
    return {
      pid: parsed.pid,
      ppid: typeof parsed.ppid === "number" && parsed.ppid > 0 ? parsed.ppid : null,
      messages,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      wokenKey: typeof parsed.wokenKey === "string" && parsed.wokenKey ? parsed.wokenKey : null,
    };
  } catch {
    return null;
  }
}

function matchesWorkspace(recordCwd: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return true;
  const normRecord = normalizeWorkspacePath(recordCwd);
  for (const root of roots) {
    if (!root) continue;
    // Exact canonical equality only: parent and child folders are DISTINCT
    // agents (roomIdFor(cwd, name) hashes the exact cwd), so prefix matching
    // here would let a child workspace's hook fire on a parent workspace's
    // inbox and vice versa.
    if (normRecord === normalizeWorkspacePath(root)) return true;
  }
  return false;
}

/**
 * Plan/fix R1-1: a record whose writer is gone is normally pruned on sight.
 * One that still holds pending messages and is younger than HANDOVER_TTL_MS is
 * a restart handover in progress (Grok restarts a session's MCP servers at
 * its first turn; node start, lock and broker connect take seconds) and is
 * left alone: the same host's successor reads it with `readInboxHandoff`.
 * After the TTL it is stale like any other dead record.
 */
export function shouldSpareDeadInboxRecord(
  record: Pick<Partial<InboxStateRecord>, "pending" | "updatedAt">,
  now: number = Date.now(),
): boolean {
  return (
    Array.isArray(record.pending) &&
    record.pending.length > 0 &&
    typeof record.updatedAt === "number" &&
    Number.isFinite(record.updatedAt) &&
    now - record.updatedAt < HANDOVER_TTL_MS
  );
}

function parseUnreadInboxFile(
  fullPath: string,
  workspaceRoots: readonly string[],
): InboxStateRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as Partial<InboxStateRecord>;
    if (typeof parsed.pid !== "number" || !isProcessAlive(parsed.pid)) {
      if (!shouldSpareDeadInboxRecord(parsed)) removeInboxState(fullPath);
      return null;
    }
    if (
      typeof parsed.cwd !== "string" ||
      typeof parsed.name !== "string" ||
      typeof parsed.address !== "string" ||
      typeof parsed.unreadCount !== "number" ||
      parsed.unreadCount <= 0 ||
      !matchesWorkspace(parsed.cwd, workspaceRoots)
    ) {
      return null;
    }
    const preview = Array.isArray(parsed.preview) ? parsed.preview : [];
    const fallbackLastId = preview.length > 0 ? (preview[preview.length - 1]?.id ?? null) : null;
    return {
      pid: parsed.pid,
      ...(typeof parsed.ppid === "number" ? { ppid: parsed.ppid } : {}),
      cwd: parsed.cwd,
      name: parsed.name,
      address: parsed.address,
      unreadCount: parsed.unreadCount,
      lastMessageId:
        typeof parsed.lastMessageId === "string" ? parsed.lastMessageId : fallbackLastId,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      preview,
    };
  } catch {
    return null;
  }
}

/**
 * Reads all live inbox state records with `unreadCount > 0` matching the given
 * workspace roots. Automatically unlinks stale state files from dead PIDs.
 */
export function readUnreadInboxStates(workspaceRoots: readonly string[] = []): InboxStateRecord[] {
  const dir = inboxStateDir();
  if (!existsSync(dir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const results: InboxStateRecord[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const record = parseUnreadInboxFile(join(dir, entry), workspaceRoots);
    if (record) results.push(record);
  }
  return results;
}

export interface WaitForMessageOptions {
  readonly timeoutMs?: number;
  readonly from?: string;
  readonly re?: string;
  /**
   * MCP request abort signal. On cancellation a pending waiter is removed, and
   * a message already handed to the waiter is requeued — the SDK discards the
   * response of an aborted request, so without requeue the message would vanish
   * from `get_messages` and every later wait.
   */
  readonly signal?: AbortSignal;
}

export interface WaitForMessageResult {
  readonly status: "received" | "timeout" | "aborted";
  readonly messages: InboxMessageLike[];
}

interface PendingWaiter {
  matches(msg: InboxMessageLike): boolean;
  resolve(res: WaitForMessageResult): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Formats a list of incoming mesh messages for MCP tool text output.
 */
export function formatIncomingMessages(msgs: readonly InboxMessageLike[]): string {
  if (msgs.length === 0) return "(no messages)";
  return msgs
    .map(
      (m) =>
        `[${m.at}] from=${m.from}${m.re ? ` re=${m.re}` : ""}\nid=${m.id}\n${JSON.stringify(m.body, null, 2)}`,
    )
    .join("\n\n");
}

function matchesFilter(
  msg: InboxMessageLike,
  filter?: { readonly from?: string; readonly re?: string },
): boolean {
  if (!filter) return true;
  if (filter.from && msg.from !== filter.from) return false;
  if (filter.re && msg.re !== filter.re) return false;
  return true;
}

/**
 * In-memory message queue with event-driven `waitForMessage` support and
 * automatic state-file synchronization callback.
 */
export class MeshInbox {
  private readonly messages: InboxMessageLike[] = [];
  private readonly waiters = new Set<PendingWaiter>();
  private readonly onStateChange?: (messages: readonly InboxMessageLike[]) => void;
  private closed = false;

  constructor(onStateChange?: (messages: readonly InboxMessageLike[]) => void) {
    this.onStateChange = onStateChange;
  }

  count(): number {
    return this.messages.length;
  }

  peekAll(): readonly InboxMessageLike[] {
    return prioritizeUrgentMessages(this.messages);
  }

  /** The unread messages in arrival order (what `lastMessageId` and the
   *  restart handover record are built from; `peekAll` reorders urgent ones). */
  pending(): readonly InboxMessageLike[] {
    return [...this.messages];
  }

  push(msg: InboxMessageLike): void {
    for (const waiter of this.waiters) {
      if (waiter.matches(msg)) {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        // No notifyStateChange here: the message went straight to the waiter,
        // so `this.messages` (the sidecar's source) is unchanged — rewriting
        // the identical sidecar would be a redundant synchronous disk write.
        waiter.resolve({ status: "received", messages: [msg] });
        return;
      }
    }
    this.messages.push(msg);
    this.notifyStateChange();
  }

  drainAll(): InboxMessageLike[] {
    if (this.messages.length === 0) return [];
    const drained = prioritizeUrgentMessages(this.messages);
    this.messages.length = 0;
    this.notifyStateChange();
    return drained;
  }

  private drainMatching(options: WaitForMessageOptions): InboxMessageLike[] {
    const matched: InboxMessageLike[] = [];
    for (let i = 0; i < this.messages.length; ) {
      const candidate = this.messages[i]!;
      if (matchesFilter(candidate, options)) {
        matched.push(candidate);
        this.messages.splice(i, 1);
      } else {
        i++;
      }
    }
    return prioritizeUrgentMessages(matched);
  }

  waitForMessage(options: WaitForMessageOptions = {}): Promise<WaitForMessageResult> {
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.resolve({ status: "aborted", messages: [] });
    }

    const matched = this.drainMatching(options);
    if (matched.length > 0) {
      this.notifyStateChange();
      return Promise.resolve({ status: "received", messages: matched });
    }

    const rawTimeout = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const timeoutMs = Math.max(MIN_WAIT_TIMEOUT_MS, Math.min(MAX_WAIT_TIMEOUT_MS, rawTimeout));

    return new Promise<WaitForMessageResult>((resolve) => {
      let consumed: InboxMessageLike[] | null = null;

      const onAbort = () => {
        if (this.closed) return;
        if (consumed) {
          // The waiter already took a message but the client cancelled: the
          // SDK will suppress our response, so put the message back where
          // get_messages / later waits can still see it.
          this.messages.unshift(...consumed);
          this.notifyStateChange();
          return;
        }
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        resolve({ status: "aborted", messages: [] });
      };

      const waiter: PendingWaiter = {
        matches: (msg) => matchesFilter(msg, options),
        resolve: (res) => {
          consumed = res.messages;
          // Deliberately keep the abort listener: if the client cancels in the
          // window between our resolution and the SDK sending the response,
          // onAbort must still requeue `consumed`.
          resolve(res);
        },
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          signal?.removeEventListener("abort", onAbort);
          resolve({ status: "timeout", messages: [] });
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      signal?.addEventListener("abort", onAbort);
      this.waiters.add(waiter);
      // Cover the race where the signal aborted between the pre-check above
      // and addEventListener — an already-aborted signal never fires listeners.
      if (signal?.aborted) onAbort();
    });
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ status: "timeout", messages: [] });
    }
    this.waiters.clear();
    this.messages.length = 0;
  }

  private notifyStateChange(): void {
    try {
      this.onStateChange?.(this.messages);
    } catch {
      // Never fail message delivery on disk state sync errors.
    }
  }
}
