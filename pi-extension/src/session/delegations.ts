/**
 * Plan/180 — lightweight in-memory tracker for outgoing mesh delegations.
 *
 * Pure TypeScript with zero heavy imports so `extension-state.ts` and
 * `session/tools.ts` keep the thin-entry lazy boundary (plan/143) intact.
 *
 * Tracks outgoing `agent_send` calls (unicast, non-reply — i.e. without `re`)
 * and legacy `agent_request` calls, correlating replies via `env.re === id`.
 * Never writes into LLM context; caps summaries and retains a bounded ring.
 */

export type DelegationStatus = "sending" | "delivered" | "completed" | "error";

export type DelegationSource = "agent_send" | "agent_request";

export interface DelegationRecord {
  /** Wire envelope id once ACKed (or temporary local token while sending). */
  id: string;
  /** Target peer routing address. */
  to: string;
  /** Compact single-line task summary (capped). */
  summary: string;
  /** Lifecycle state. */
  status: DelegationStatus;
  /** Epoch ms when the delegation was initiated. */
  startedAt: number;
  /** Epoch ms of the most recent state transition. */
  updatedAt: number;
  /** Epoch ms when completed or failed. */
  completedAt?: number;
  /** Compact single-line summary of the latest correlated reply. */
  replySummary?: string;
  /** Number of correlated replies received. */
  replyCount: number;
  /** Error detail when `status === "error"`. */
  error?: string;
  /** Originating tool. */
  source: DelegationSource;
}

export interface DelegationCounts {
  active: number;
  completed: number;
  error: number;
  total: number;
}

const DEFAULT_MAX_ENTRIES = 50;
const MAX_EARLY_REPLIES = 16;
const EARLY_REPLY_TTL_MS = 30_000;

const PRIORITY_SUMMARY_KEYS = [
  "task",
  "summary",
  "title",
  "prompt",
  "message",
  "from_user_verbatim",
  "subject",
  "action",
  "type",
] as const;

function collapseAndTrim(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxLen) return collapsed;
  return collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…";
}

/**
 * Extracts a short, single-line human-readable summary from a free-form
 * `agent_send` / reply body without storing large payloads in memory.
 */
export function extractDelegationSummary(body: unknown, maxLen = 120): string {
  if (typeof body === "string") {
    return collapseAndTrim(body, maxLen) || "(empty)";
  }
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const obj = body as Record<string, unknown>;
    for (const key of PRIORITY_SUMMARY_KEYS) {
      const val = obj[key];
      if (typeof val === "string") {
        const cleaned = collapseAndTrim(val, maxLen);
        if (cleaned) return cleaned;
      }
    }
  }
  if (body === null || body === undefined) return "(empty)";
  try {
    const json = JSON.stringify(body);
    return collapseAndTrim(json ?? String(body), maxLen) || "(empty)";
  } catch {
    return collapseAndTrim(String(body), maxLen) || "(empty)";
  }
}

interface EarlyReply {
  summary: string;
  at: number;
}

export class DelegationTracker {
  private entries: DelegationRecord[] = [];
  private readonly earlyReplies = new Map<string, EarlyReply>();
  private readonly listeners = new Set<() => void>();
  private seq = 0;

  constructor(private readonly maxEntries = DEFAULT_MAX_ENTRIES) {}

  beginSend(opts: {
    to: string;
    body: unknown;
    source: DelegationSource;
    now?: number;
  }): string {
    const now = opts.now ?? Date.now();
    const token = `pending-${++this.seq}`;
    const record: DelegationRecord = {
      id: token,
      to: opts.to,
      summary: extractDelegationSummary(opts.body),
      status: "sending",
      startedAt: now,
      updatedAt: now,
      replyCount: 0,
      source: opts.source,
    };
    this.entries.push(record);
    this._trim();
    this._emit();
    return token;
  }

  settleSend(
    token: string,
    result: {
      ok: boolean;
      id?: string;
      status: string;
      error?: string;
      replyBody?: unknown;
      now?: number;
    },
  ): void {
    const record = this.entries.find((e) => e.id === token);
    if (!record) return;
    const now = result.now ?? Date.now();
    record.updatedAt = now;
    if (result.id) record.id = result.id;

    if (record.source === "agent_request") {
      if (result.ok) {
        record.status = "completed";
        record.completedAt = now;
        record.replyCount = 1;
        record.replySummary = extractDelegationSummary(result.replyBody);
        delete record.error;
      } else {
        record.status = "error";
        record.completedAt = now;
        record.error = collapseAndTrim(result.error ?? result.status, 140) || "request failed";
      }
      this._emit();
      return;
    }

    if (result.ok && result.status === "received") {
      const early = this._takeEarlyReply(record.id, now);
      if (early) {
        record.status = "completed";
        record.completedAt = early.at;
        record.replyCount = 1;
        record.replySummary = early.summary;
        delete record.error;
      } else {
        record.status = "delivered";
        delete record.error;
      }
    } else {
      record.status = "error";
      record.completedAt = now;
      record.error = collapseAndTrim(result.error ?? result.status, 140) || "send failed";
    }
    this._emit();
  }

  /**
   * Correlates an inbound mesh message whose `re` matches a tracked outgoing
   * delegation. Returns true when an existing delegation was updated.
   */
  recordReply(
    env: { from: string; id: string; re: string | null; body: unknown },
    now = Date.now(),
  ): boolean {
    if (!env.re) return false;
    const summary = extractDelegationSummary(env.body);
    const record = this.entries.find((e) => e.id === env.re);
    if (!record) {
      this._rememberEarlyReply(env.re, { summary, at: now }, now);
      return false;
    }
    record.status = "completed";
    record.updatedAt = now;
    if (record.completedAt === undefined) record.completedAt = now;
    record.replyCount += 1;
    record.replySummary = summary;
    delete record.error;
    this._emit();
    return true;
  }

  /**
   * Transitions in-flight delegations targeting a peer that just left the
   * mesh into an explicit error state so they do not stay stuck as active.
   */
  markPeerLeft(address: string, now = Date.now()): number {
    let changed = 0;
    for (const record of this.entries) {
      if (record.to === address && (record.status === "delivered" || record.status === "sending")) {
        record.status = "error";
        record.updatedAt = now;
        record.completedAt = now;
        record.error = "peer disconnected before replying";
        changed += 1;
      }
    }
    if (changed > 0) this._emit();
    return changed;
  }

  /** Removes completed and errored entries while keeping active delegations. */
  clearFinished(): number {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.status === "sending" || e.status === "delivered");
    const removed = before - this.entries.length;
    if (removed > 0) this._emit();
    return removed;
  }

  /** Snapshot ordered newest-first. */
  list(): DelegationRecord[] {
    return [...this.entries].reverse().map((e) => ({ ...e }));
  }

  counts(): DelegationCounts {
    let active = 0;
    let completed = 0;
    let error = 0;
    for (const e of this.entries) {
      if (e.status === "sending" || e.status === "delivered") active += 1;
      else if (e.status === "completed") completed += 1;
      else error += 1;
    }
    return { active, completed, error, total: this.entries.length };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  reset(): void {
    this.entries = [];
    this.earlyReplies.clear();
    this.listeners.clear();
    this.seq = 0;
  }

  private _rememberEarlyReply(re: string, entry: EarlyReply, now: number): void {
    for (const [key, val] of this.earlyReplies) {
      if (now - val.at > EARLY_REPLY_TTL_MS) this.earlyReplies.delete(key);
    }
    if (this.earlyReplies.size >= MAX_EARLY_REPLIES) {
      const oldest = this.earlyReplies.keys().next().value;
      if (oldest !== undefined) this.earlyReplies.delete(oldest);
    }
    this.earlyReplies.set(re, entry);
  }

  private _takeEarlyReply(id: string, now: number): EarlyReply | null {
    const found = this.earlyReplies.get(id);
    if (!found) return null;
    this.earlyReplies.delete(id);
    if (now - found.at > EARLY_REPLY_TTL_MS) return null;
    return found;
  }

  private _trim(): void {
    while (this.entries.length > this.maxEntries) {
      // Evict the oldest finished entry first so active delegations survive.
      const finishedIdx = this.entries.findIndex(
        (e) => e.status === "completed" || e.status === "error",
      );
      if (finishedIdx >= 0) this.entries.splice(finishedIdx, 1);
      else this.entries.shift();
    }
  }

  private _emit(): void {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* observer error never breaks callers */ }
    }
  }
}
