/**
 * Plan/184 — Project blackboard: shared notes and tasks for the agents of one
 * project, on one machine.
 *
 * Pure Node + git-root logic (no Pi SDK imports) so both the Pi extension tools
 * and the MCP server can share the exact same path rule, format, lock, limits,
 * and operations.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveMainRepositoryRoot } from "../actions/git_status.js";

export const BLACKBOARD_FORMAT_VERSION = 1;
export const MAX_ENTRIES_PER_BOARD = 200;
export const MAX_TEXT_LENGTH = 4_000;
export const MAX_TOPIC_LENGTH = 64;
export const MAX_KEY_LENGTH = 64;
export const KEY_PATTERN = /^[a-z0-9._-]{1,64}$/;

export const READ_MAX_ENTRIES = 30;
export const READ_PREVIEW_CHARS = 160;

export const LOCK_TIMEOUT_MS = 2_000;
export const STALE_LOCK_MS = 10_000;
const LOCK_RETRY_MS = 25;

export type BlackboardState = "open" | "claimed" | "done";
export type BlackboardAction = "claim" | "release" | "done" | "reopen" | "remove";

const VALID_STATES: ReadonlySet<string> = new Set<BlackboardState>(["open", "claimed", "done"]);
const VALID_ACTIONS: ReadonlySet<string> = new Set<BlackboardAction>([
  "claim",
  "release",
  "done",
  "reopen",
  "remove",
]);

export interface BlackboardEntry {
  key: string;
  topic: string | null;
  text: string;
  state: BlackboardState;
  assignee: string | null;
  author: string;
  version: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface BlackboardDocument {
  format: 1;
  revision: number;
  entries: BlackboardEntry[];
}

export interface BlackboardOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  lockTimeoutMs?: number;
  staleLockMs?: number;
  retryMs?: number;
  resolveGitRoot?: (cwd: string) => Promise<string | null>;
}

export interface ReadBlackboardInput extends BlackboardOptions {
  cwd: string;
  key?: unknown;
  sinceRevision?: unknown;
  state?: unknown;
  topic?: unknown;
}

export interface PutBlackboardInput extends BlackboardOptions {
  cwd: string;
  key: unknown;
  text: unknown;
  topic?: unknown;
  expectedVersion?: unknown;
  author: string;
}

export interface UpdateBlackboardInput extends BlackboardOptions {
  cwd: string;
  key: unknown;
  action: unknown;
  caller: string;
}

export type ReadBlackboardResult =
  | {
      ok: true;
      mode: "entry";
      boardPath: string;
      revision: number;
      entry: BlackboardEntry | null;
    }
  | {
      ok: true;
      mode: "list";
      boardPath: string;
      revision: number;
      entries: BlackboardEntry[];
      total: number;
      hidden: number;
    }
  | {
      ok: false;
      boardPath: string;
      damaged?: boolean;
      error: string;
    };

export type PutBlackboardResult =
  | {
      ok: true;
      boardPath: string;
      revision: number;
      created: boolean;
      entry: BlackboardEntry;
    }
  | {
      ok: false;
      boardPath: string;
      damaged?: boolean;
      conflict?: boolean;
      currentVersion?: number;
      error: string;
    };

export type UpdateBlackboardResult =
  | {
      ok: true;
      boardPath: string;
      revision: number;
      action: BlackboardAction;
      entry: BlackboardEntry;
    }
  | {
      ok: false;
      boardPath: string;
      damaged?: boolean;
      error: string;
    };

export class BlackboardLockError extends Error {
  constructor(
    readonly lockPath: string,
    readonly timeoutMs: number,
    message?: string,
  ) {
    super(message ?? `Could not acquire blackboard lock within ${timeoutMs}ms (${lockPath}).`);
    this.name = "BlackboardLockError";
  }
}

function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync.native(resolved);
  } catch {
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
}

function sanitizeRepoName(rootPath: string): string {
  const base = basename(rootPath).trim();
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "project").slice(0, 64);
}

/**
 * Resolves `<REMOTE_PI_HOME || homedir()>/.pi/piper/blackboard` at call time
 * so tests and callers can redirect `REMOTE_PI_HOME` dynamically.
 */
export function blackboardDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env["REMOTE_PI_HOME"] || homedir();
  return join(home, ".pi", "piper", "blackboard");
}

/**
 * Resolves the canonical project root for `cwd`: the main repository root when
 * inside a git repo (including linked worktrees), or `cwd` itself outside git.
 */
export async function resolveProjectRoot(
  cwd: string,
  resolveGitRoot: (cwd: string) => Promise<string | null> = resolveMainRepositoryRoot,
): Promise<string> {
  const gitRoot = await resolveGitRoot(cwd);
  return canonicalizePath(gitRoot ?? cwd);
}

/**
 * Deterministic board file path for an already-resolved project root:
 * `<blackboardDir>/<repo name>-<8 hex of sha256(canonicalRoot)>.json`.
 */
export function boardPathForRoot(
  rootPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const canonicalRoot = canonicalizePath(rootPath);
  const name = sanitizeRepoName(canonicalRoot);
  const hashInput = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
  const hash = createHash("sha256").update(hashInput).digest("hex").slice(0, 8);
  return join(blackboardDir(env), `${name}-${hash}.json`);
}

/**
 * Resolves the project board file path for a caller's working directory.
 * Does not create directories or touch disk.
 */
export async function resolveBoardPath(
  cwd: string,
  options: Pick<BlackboardOptions, "env" | "resolveGitRoot"> = {},
): Promise<string> {
  const root = await resolveProjectRoot(cwd, options.resolveGitRoot);
  return boardPathForRoot(root, options.env);
}

export function previewText(text: string, maxChars: number = READ_PREVIEW_CHARS): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows / exotic FS — ignore
  }
}

function lockPathFor(boardPath: string): string {
  return `${boardPath}.lock`;
}

interface LockInfo {
  pid?: number;
  token?: string;
}

interface LockGuard {
  release: () => void;
  assertOwned: () => void;
}

function readLockInfo(lockPath: string): LockInfo | null {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    return {
      pid: typeof obj["pid"] === "number" ? obj["pid"] : undefined,
      token: typeof obj["token"] === "string" ? obj["token"] : undefined,
    };
  } catch {
    return null;
  }
}

function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

function tryReapStaleLock(lockPath: string, staleMs: number): boolean {
  const reapPath = `${lockPath}.reap`;
  let reapFd: number;
  try {
    reapFd = openSync(reapPath, "wx", 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST") {
      try {
        const reapSt = statSync(reapPath);
        const reapOwner = readLockInfo(reapPath);
        if (Date.now() - reapSt.mtimeMs > staleMs && !isPidAlive(reapOwner?.pid)) {
          try {
            unlinkSync(reapPath);
          } catch {
            // another waiter handled it
          }
        }
      } catch {
        // already removed
      }
      return false;
    }
    throw err;
  }

  try {
    try {
      writeFileSync(
        reapFd,
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + "\n",
        "utf8",
      );
    } finally {
      closeSync(reapFd);
    }

    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(lockPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return code === "ENOENT";
    }

    if (Date.now() - st.mtimeMs <= staleMs) return false;
    const info = readLockInfo(lockPath);
    if (isPidAlive(info?.pid)) return false;

    try {
      unlinkSync(lockPath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return code === "ENOENT";
    }
  } finally {
    try {
      unlinkSync(reapPath);
    } catch {
      // ignore
    }
  }
}

async function acquireLockGuard(
  boardPath: string,
  options: Pick<BlackboardOptions, "lockTimeoutMs" | "staleLockMs" | "retryMs"> = {},
): Promise<LockGuard> {
  ensurePrivateDir(dirname(boardPath));
  const lockPath = lockPathFor(boardPath);
  const timeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = options.staleLockMs ?? STALE_LOCK_MS;
  const retryMs = options.retryMs ?? LOCK_RETRY_MS;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const token = randomUUID();
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + "\n",
          "utf8",
        );
      } finally {
        closeSync(fd);
      }
      const ownsLock = (): boolean => {
        const info = readLockInfo(lockPath);
        return info !== null && info.token === token;
      };
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          if (!ownsLock()) return;
          try {
            unlinkSync(lockPath);
          } catch {
            // Best-effort cleanup; ignore ENOENT.
          }
        },
        assertOwned: () => {
          if (!ownsLock()) {
            throw new BlackboardLockError(
              lockPath,
              timeoutMs,
              `Lost blackboard lock before commit (${lockPath}).`,
            );
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") throw err;

      let reaped = false;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          const info = readLockInfo(lockPath);
          if (!isPidAlive(info?.pid)) {
            reaped = tryReapStaleLock(lockPath, staleMs);
          }
        }
      } catch (statErr) {
        const sCode = (statErr as NodeJS.ErrnoException | null)?.code;
        if (sCode === "ENOENT") reaped = true;
      }
      if (reaped) continue;

      if (Date.now() >= deadline) {
        throw new BlackboardLockError(lockPath, timeoutMs);
      }
      await delay(retryMs);
    }
  }
}

export async function acquireBlackboardLock(
  boardPath: string,
  options: Pick<BlackboardOptions, "lockTimeoutMs" | "staleLockMs" | "retryMs"> = {},
): Promise<() => void> {
  const guard = await acquireLockGuard(boardPath, options);
  return guard.release;
}

async function readBoardFileIfExists(boardPath: string): Promise<string | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return readFileSync(boardPath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return null;
      if ((code === "EPERM" || code === "EBUSY") && attempt < 4) {
        await delay(10);
        continue;
      }
      throw err;
    }
  }
  return null;
}

async function writeBoardAtomic(
  boardPath: string,
  board: BlackboardDocument,
  assertOwned?: () => void,
): Promise<void> {
  const dir = dirname(boardPath);
  ensurePrivateDir(dir);
  const tmpPath = join(dir, `.${basename(boardPath)}.tmp.${process.pid}.${randomUUID()}`);
  const payload = JSON.stringify(board, null, 2) + "\n";
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    assertOwned?.();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(tmpPath, boardPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if ((code === "EPERM" || code === "EBUSY") && attempt < 4) {
          await delay(10);
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignored
      }
    }
  }
}

function emptyBoard(): BlackboardDocument {
  return {
    format: BLACKBOARD_FORMAT_VERSION,
    revision: 0,
    entries: [],
  };
}

function parseEntry(raw: unknown, index: number): BlackboardEntry | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return `entry[${index}] is not an object`;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj["key"] !== "string" || !KEY_PATTERN.test(obj["key"])) {
    return `entry[${index}].key is invalid`;
  }
  if (obj["topic"] !== undefined && obj["topic"] !== null && typeof obj["topic"] !== "string") {
    return `entry[${index}].topic must be a string or null`;
  }
  if (typeof obj["text"] !== "string") {
    return `entry[${index}].text must be a string`;
  }
  if (typeof obj["state"] !== "string" || !VALID_STATES.has(obj["state"])) {
    return `entry[${index}].state is invalid`;
  }
  if (obj["assignee"] !== undefined && obj["assignee"] !== null && typeof obj["assignee"] !== "string") {
    return `entry[${index}].assignee must be a string or null`;
  }
  if (typeof obj["author"] !== "string") {
    return `entry[${index}].author must be a string`;
  }
  if (
    typeof obj["version"] !== "number" ||
    !Number.isInteger(obj["version"]) ||
    obj["version"] < 1
  ) {
    return `entry[${index}].version must be a positive integer`;
  }
  if (
    obj["revision"] !== undefined &&
    (typeof obj["revision"] !== "number" || !Number.isInteger(obj["revision"]) || obj["revision"] < 0)
  ) {
    return `entry[${index}].revision must be a non-negative integer`;
  }
  if (typeof obj["createdAt"] !== "number" || !Number.isFinite(obj["createdAt"])) {
    return `entry[${index}].createdAt must be a finite number`;
  }
  if (typeof obj["updatedAt"] !== "number" || !Number.isFinite(obj["updatedAt"])) {
    return `entry[${index}].updatedAt must be a finite number`;
  }

  return {
    key: obj["key"],
    topic: typeof obj["topic"] === "string" && obj["topic"].length > 0 ? obj["topic"] : null,
    text: obj["text"],
    state: obj["state"] as BlackboardState,
    assignee: typeof obj["assignee"] === "string" && obj["assignee"].length > 0 ? obj["assignee"] : null,
    author: obj["author"],
    version: obj["version"],
    revision: typeof obj["revision"] === "number" ? obj["revision"] : 0,
    createdAt: obj["createdAt"],
    updatedAt: obj["updatedAt"],
  };
}

function parseBoardDocument(
  raw: string,
  boardPath: string,
): { ok: true; board: BlackboardDocument } | { ok: false; error: string } {
  const cleaned = raw.replace(/^\uFEFF/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned) as unknown;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Damaged blackboard file "${boardPath}": invalid JSON (${msg}). Refusing to overwrite.`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `Damaged blackboard file "${boardPath}": root must be a JSON object. Refusing to overwrite.`,
    };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj["format"] !== BLACKBOARD_FORMAT_VERSION) {
    return {
      ok: false,
      error: `Damaged blackboard file "${boardPath}": unsupported format ${String(obj["format"])}. Refusing to overwrite.`,
    };
  }
  if (
    typeof obj["revision"] !== "number" ||
    !Number.isInteger(obj["revision"]) ||
    obj["revision"] < 0
  ) {
    return {
      ok: false,
      error: `Damaged blackboard file "${boardPath}": invalid revision. Refusing to overwrite.`,
    };
  }
  if (!Array.isArray(obj["entries"])) {
    return {
      ok: false,
      error: `Damaged blackboard file "${boardPath}": entries must be an array. Refusing to overwrite.`,
    };
  }
  const entries: BlackboardEntry[] = [];
  for (let i = 0; i < obj["entries"].length; i += 1) {
    const parsedEntry = parseEntry(obj["entries"][i], i);
    if (typeof parsedEntry === "string") {
      return {
        ok: false,
        error: `Damaged blackboard file "${boardPath}": ${parsedEntry}. Refusing to overwrite.`,
      };
    }
    entries.push(parsedEntry);
  }
  return {
    ok: true,
    board: {
      format: BLACKBOARD_FORMAT_VERSION,
      revision: obj["revision"],
      entries,
    },
  };
}

function validateKey(key: unknown): string | null {
  if (typeof key !== "string" || key.length === 0) {
    return "Invalid key: must be a non-empty string (at most 64 characters: a-z, 0-9, ., _, -).";
  }
  if (key.length > MAX_KEY_LENGTH) {
    return `Invalid key: exceeds the ${MAX_KEY_LENGTH}-character key limit (got ${key.length}).`;
  }
  if (!KEY_PATTERN.test(key)) {
    return `Invalid key "${key}": use only a-z, 0-9, ., _, - (at most ${MAX_KEY_LENGTH} characters).`;
  }
  return null;
}

function validateText(text: unknown): string | null {
  if (typeof text !== "string" || text.length === 0) {
    return "Invalid text: must be a non-empty string.";
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return `Entry text exceeds the ${MAX_TEXT_LENGTH}-character limit (got ${text.length}).`;
  }
  return null;
}

function validateTopic(topic: unknown): string | null {
  if (topic === undefined) return null;
  if (typeof topic !== "string") {
    return "Invalid topic: must be a string.";
  }
  if (topic.length > MAX_TOPIC_LENGTH) {
    return `Entry topic exceeds the ${MAX_TOPIC_LENGTH}-character limit (got ${topic.length}).`;
  }
  return null;
}

/**
 * Reads one entry by `key` or lists entries matching optional filters.
 * Never creates the board directory or file when none exists yet.
 */
export async function blackboardRead(input: ReadBlackboardInput): Promise<ReadBlackboardResult> {
  const boardPath = await resolveBoardPath(input.cwd, input);

  if (input.key !== undefined) {
    const keyError = validateKey(input.key);
    if (keyError) return { ok: false, boardPath, error: keyError };
  }
  if (input.sinceRevision !== undefined) {
    if (
      typeof input.sinceRevision !== "number" ||
      !Number.isInteger(input.sinceRevision) ||
      input.sinceRevision < 0
    ) {
      return {
        ok: false,
        boardPath,
        error: "Invalid sinceRevision: must be a non-negative integer.",
      };
    }
  }
  if (input.state !== undefined) {
    if (typeof input.state !== "string" || !VALID_STATES.has(input.state)) {
      return {
        ok: false,
        boardPath,
        error: `Invalid state "${String(input.state)}": expected open, claimed, or done.`,
      };
    }
  }
  if (input.topic !== undefined && typeof input.topic !== "string") {
    return {
      ok: false,
      boardPath,
      error: "Invalid topic filter: must be a string.",
    };
  }

  let raw: string | null;
  try {
    raw = await readBoardFileIfExists(boardPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      boardPath,
      error: `Failed to read blackboard file "${boardPath}": ${msg}`,
    };
  }

  let board: BlackboardDocument;
  if (raw === null) {
    board = emptyBoard();
  } else {
    const parsed = parseBoardDocument(raw, boardPath);
    if (!parsed.ok) {
      return { ok: false, boardPath, damaged: true, error: parsed.error };
    }
    board = parsed.board;
  }

  if (typeof input.key === "string") {
    const entry = board.entries.find((e) => e.key === input.key) ?? null;
    return {
      ok: true,
      mode: "entry",
      boardPath,
      revision: board.revision,
      entry,
    };
  }

  const sinceRevision =
    typeof input.sinceRevision === "number" ? input.sinceRevision : undefined;
  const stateFilter =
    typeof input.state === "string" ? (input.state as BlackboardState) : undefined;
  const topicFilter = typeof input.topic === "string" ? input.topic : undefined;

  const matching = board.entries
    .filter((entry) => {
      if (sinceRevision !== undefined && entry.revision <= sinceRevision) return false;
      if (stateFilter !== undefined && entry.state !== stateFilter) return false;
      if (topicFilter !== undefined && entry.topic !== topicFilter) return false;
      return true;
    })
    .sort((a, b) => {
      if (b.revision !== a.revision) return b.revision - a.revision;
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });

  const shown = matching.slice(0, READ_MAX_ENTRIES);
  return {
    ok: true,
    mode: "list",
    boardPath,
    revision: board.revision,
    entries: shown,
    total: matching.length,
    hidden: Math.max(0, matching.length - shown.length),
  };
}

/**
 * Creates a new `open` entry (version 1) or replaces an existing entry's text
 * (version + 1). Refuses past limits, on `expectedVersion` mismatch, or when
 * the existing board file is damaged.
 */
export async function blackboardPut(input: PutBlackboardInput): Promise<PutBlackboardResult> {
  const boardPath = await resolveBoardPath(input.cwd, input);

  const keyError = validateKey(input.key);
  if (keyError) return { ok: false, boardPath, error: keyError };
  const textError = validateText(input.text);
  if (textError) return { ok: false, boardPath, error: textError };
  const topicError = validateTopic(input.topic);
  if (topicError) return { ok: false, boardPath, error: topicError };

  if (input.expectedVersion !== undefined) {
    if (
      typeof input.expectedVersion !== "number" ||
      !Number.isInteger(input.expectedVersion) ||
      input.expectedVersion < 1
    ) {
      return {
        ok: false,
        boardPath,
        error: "Invalid expectedVersion: must be a positive integer.",
      };
    }
  }

  const key = input.key as string;
  const text = input.text as string;
  const hasTopic = input.topic !== undefined;
  const normalizedTopic =
    typeof input.topic === "string" && input.topic.length > 0 ? input.topic : null;
  const expectedVersion =
    typeof input.expectedVersion === "number" ? input.expectedVersion : undefined;
  const author = input.author.trim() || "unknown";
  const nowFn = input.now ?? Date.now;

  let guard: LockGuard | null = null;
  try {
    guard = await acquireLockGuard(boardPath, input);
    const raw = await readBoardFileIfExists(boardPath);
    let board: BlackboardDocument;
    if (raw === null) {
      board = emptyBoard();
    } else {
      const parsed = parseBoardDocument(raw, boardPath);
      if (!parsed.ok) {
        return { ok: false, boardPath, damaged: true, error: parsed.error };
      }
      board = parsed.board;
    }

    const existing = board.entries.find((e) => e.key === key);
    const now = nowFn();

    if (!existing) {
      if (expectedVersion !== undefined) {
        return {
          ok: false,
          boardPath,
          conflict: true,
          error: `Entry "${key}" does not exist (expected version ${expectedVersion}).`,
        };
      }
      if (board.entries.length >= MAX_ENTRIES_PER_BOARD) {
        return {
          ok: false,
          boardPath,
          error: `Board is full: maximum ${MAX_ENTRIES_PER_BOARD} entries per board reached.`,
        };
      }

      board.revision += 1;
      const entry: BlackboardEntry = {
        key,
        topic: normalizedTopic,
        text,
        state: "open",
        assignee: null,
        author,
        version: 1,
        revision: board.revision,
        createdAt: now,
        updatedAt: now,
      };
      board.entries.push(entry);
      await writeBoardAtomic(boardPath, board, guard.assertOwned);
      return {
        ok: true,
        boardPath,
        revision: board.revision,
        created: true,
        entry,
      };
    }

    if (expectedVersion !== undefined && existing.version !== expectedVersion) {
      return {
        ok: false,
        boardPath,
        conflict: true,
        currentVersion: existing.version,
        error: `Version conflict for "${key}": expected version ${expectedVersion}, current version is ${existing.version}.`,
      };
    }

    board.revision += 1;
    existing.text = text;
    if (hasTopic) existing.topic = normalizedTopic;
    existing.version += 1;
    existing.revision = board.revision;
    existing.updatedAt = now;

    await writeBoardAtomic(boardPath, board, guard.assertOwned);
    return {
      ok: true,
      boardPath,
      revision: board.revision,
      created: false,
      entry: existing,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, boardPath, error: msg };
  } finally {
    guard?.release();
  }
}

/**
 * Transitions an entry's state (`claim`, `release`, `done`, `reopen`) or removes
 * it (`remove`). Refuses if the board is damaged, entry is missing, another
 * address holds the claim, or a non-author tries to remove a non-done entry.
 */
export async function blackboardUpdate(input: UpdateBlackboardInput): Promise<UpdateBlackboardResult> {
  const boardPath = await resolveBoardPath(input.cwd, input);

  const keyError = validateKey(input.key);
  if (keyError) return { ok: false, boardPath, error: keyError };

  if (typeof input.action !== "string" || !VALID_ACTIONS.has(input.action)) {
    return {
      ok: false,
      boardPath,
      error: `Invalid action "${String(input.action)}": expected claim, release, done, reopen, or remove.`,
    };
  }

  const key = input.key as string;
  const action = input.action as BlackboardAction;
  const caller = input.caller.trim() || "unknown";
  const nowFn = input.now ?? Date.now;

  let guard: LockGuard | null = null;
  try {
    guard = await acquireLockGuard(boardPath, input);
    const raw = await readBoardFileIfExists(boardPath);
    if (raw === null) {
      return {
        ok: false,
        boardPath,
        error: `Entry "${key}" not found (board has no entries yet).`,
      };
    }

    const parsed = parseBoardDocument(raw, boardPath);
    if (!parsed.ok) {
      return { ok: false, boardPath, damaged: true, error: parsed.error };
    }
    const board = parsed.board;
    const index = board.entries.findIndex((e) => e.key === key);
    if (index === -1) {
      return {
        ok: false,
        boardPath,
        error: `Entry "${key}" not found.`,
      };
    }

    const entry = board.entries[index]!;
    const now = nowFn();

    switch (action) {
      case "claim": {
        if (entry.state === "claimed" && entry.assignee && entry.assignee !== caller) {
          return {
            ok: false,
            boardPath,
            error: `Cannot claim "${key}": already claimed by ${entry.assignee}.`,
          };
        }
        if (entry.state === "done") {
          return {
            ok: false,
            boardPath,
            error: `Cannot claim "${key}": entry is done (reopen it first).`,
          };
        }
        entry.state = "claimed";
        entry.assignee = caller;
        board.revision += 1;
        entry.revision = board.revision;
        entry.updatedAt = now;
        break;
      }
      case "release": {
        if (entry.state === "done") {
          return {
            ok: false,
            boardPath,
            error: `Cannot release "${key}": entry is done (use reopen instead).`,
          };
        }
        entry.state = "open";
        entry.assignee = null;
        board.revision += 1;
        entry.revision = board.revision;
        entry.updatedAt = now;
        break;
      }
      case "done": {
        entry.state = "done";
        board.revision += 1;
        entry.revision = board.revision;
        entry.updatedAt = now;
        break;
      }
      case "reopen": {
        entry.state = "open";
        entry.assignee = null;
        board.revision += 1;
        entry.revision = board.revision;
        entry.updatedAt = now;
        break;
      }
      case "remove": {
        if (entry.state !== "done" && entry.author !== caller) {
          return {
            ok: false,
            boardPath,
            error:
              `Cannot remove "${key}": entry is ${entry.state} and authored by ${entry.author}. ` +
              `Only the author can remove an open or claimed entry; anyone can remove a done entry.`,
          };
        }
        board.entries.splice(index, 1);
        board.revision += 1;
        break;
      }
    }

    await writeBoardAtomic(boardPath, board, guard.assertOwned);
    return {
      ok: true,
      boardPath,
      revision: board.revision,
      action,
      entry,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, boardPath, error: msg };
  } finally {
    guard?.release();
  }
}
