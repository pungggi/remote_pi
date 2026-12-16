/**
 * Plan/182 — bounded, in-memory log of `seen` receipts: messages of ours
 * that their recipient read early with `mesh_inbox_take`.
 *
 * Informational only. Any peer can send a receipt, so nothing may gate on
 * it. Not durable: a session reset clears it, like the non-durable ACK of
 * plan/34. One entry per message and reader, so a message read by several
 * peers names each of them.
 *
 * `unread` drives the one receipt line of the inbox notice. It is cleared by
 * `mesh_inbox_peek` and at the end of the turn, so the line repeats for the
 * rest of a turn and never outlives it.
 */
export interface SeenReceipt {
  /** Id of OUR message that was read. */
  id: string;
  /** Wire `from` the receipt came from (the reader's address). */
  seenBy: string;
  /** When the receipt arrived (ms epoch). */
  seenAt: number;
  /** Age of the receipt at list time (ms). */
  ageMs: number;
}

interface Entry {
  id: string;
  seenBy: string;
  seenAt: number;
  unread: boolean;
}

export const DEFAULT_MAX_SEEN_RECEIPTS = 50;

export class SeenReceipts {
  private readonly entries = new Map<string, Entry>();
  private readonly max: number;
  private unread = 0;

  constructor(max: number = DEFAULT_MAX_SEEN_RECEIPTS) {
    this.max = Math.max(1, Math.floor(max));
  }

  /** Records a receipt. The first receipt per message and reader wins. */
  record(id: string, seenBy: string, now: number = Date.now()): boolean {
    const key = `${id}\u0000${seenBy}`;
    if (this.entries.has(key)) return false;
    this.entries.set(key, { id, seenBy, seenAt: now, unread: true });
    this.unread += 1;
    while (this.entries.size > this.max) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (evicted?.unread) this.unread -= 1;
    }
    return true;
  }

  /** Oldest receipt first. */
  list(now: number = Date.now()): SeenReceipt[] {
    const receipts: SeenReceipt[] = [];
    for (const entry of this.entries.values()) {
      receipts.push({
        id: entry.id,
        seenBy: entry.seenBy,
        seenAt: entry.seenAt,
        ageMs: Math.max(0, now - entry.seenAt),
      });
    }
    return receipts;
  }

  unreadCount(): number {
    return this.unread;
  }

  /** Marks every receipt read and returns how many were unread. */
  markAllRead(): number {
    const count = this.unread;
    if (count === 0) return 0;
    for (const entry of this.entries.values()) entry.unread = false;
    this.unread = 0;
    return count;
  }

  clear(): void {
    this.entries.clear();
    this.unread = 0;
  }
}
