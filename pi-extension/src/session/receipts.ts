/**
 * Plan/182 + Plan/183 — bounded, in-memory log of receipts for our own sends:
 *   - `seen` (`$rp_seen`): recipient read the message early with `mesh_inbox({ action: "take" })`.
 *   - `steered` (`$rp_steered`): busy recipient injected the urgent message
 *     into its active run via `deliverAs: "steer"`.
 *
 * Informational only. Any peer can send a receipt, so nothing may gate on
 * it. Not durable: a session reset clears it, like the non-durable ACK of
 * plan/34. One entry per message and peer, so a message read or steered by
 * several peers names each of them.
 *
 * `unread` drives the receipt line of the inbox notice. A receipt is retired
 * by a `mesh_inbox` peek, or at the end of a turn once a model call has shown
 * it. One that arrived after the last model call of a turn was never shown
 * and stays unread, so the next turn gets to show it.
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

export interface SteeredReceipt {
  /** Id of OUR urgent message that was steered. */
  id: string;
  /** Wire `from` the receipt came from (the steered peer's address). */
  steeredBy: string;
  /** When the receipt arrived (ms epoch). */
  steeredAt: number;
  /** Age of the receipt at list time (ms). */
  ageMs: number;
}

interface Entry {
  id: string;
  by: string;
  at: number;
  unread: boolean;
  /** A model call has rendered the receipt while it was unread. */
  shown: boolean;
}

export const DEFAULT_MAX_SEEN_RECEIPTS = 50;

class ReceiptBucket {
  private readonly entries = new Map<string, Entry>();
  private readonly max: number;
  private unread = 0;

  constructor(max: number) {
    this.max = Math.max(1, Math.floor(max));
  }

  record(id: string, by: string, now: number): boolean {
    const key = `${id}\u0000${by}`;
    if (this.entries.has(key)) return false;
    this.entries.set(key, { id, by, at: now, unread: true, shown: false });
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

  listRaw(): ReadonlyArray<Entry> {
    return [...this.entries.values()];
  }

  unreadCount(): number {
    return this.unread;
  }

  unreadMessageCount(): number {
    const ids = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.unread) ids.add(entry.id);
    }
    return ids.size;
  }

  markShown(): void {
    for (const entry of this.entries.values()) {
      if (entry.unread) entry.shown = true;
    }
  }

  settleTurn(): number {
    let retired = 0;
    for (const entry of this.entries.values()) {
      if (entry.unread && entry.shown) {
        entry.unread = false;
        entry.shown = false;
        retired += 1;
      }
    }
    this.unread -= retired;
    return retired;
  }

  markAllRead(): number {
    const count = this.unread;
    if (count === 0) return 0;
    for (const entry of this.entries.values()) {
      entry.unread = false;
      entry.shown = false;
    }
    this.unread = 0;
    return count;
  }

  clear(): void {
    this.entries.clear();
    this.unread = 0;
  }
}

export class SeenReceipts {
  private readonly seenBucket: ReceiptBucket;
  private readonly steeredBucket: ReceiptBucket;

  constructor(max: number = DEFAULT_MAX_SEEN_RECEIPTS) {
    this.seenBucket = new ReceiptBucket(max);
    this.steeredBucket = new ReceiptBucket(max);
  }

  /** Records a `seen` receipt. The first receipt per message and reader wins. */
  record(id: string, seenBy: string, now: number = Date.now()): boolean {
    return this.seenBucket.record(id, seenBy, now);
  }

  /** Records a `steered` receipt. The first receipt per message and target wins. */
  recordSteered(id: string, steeredBy: string, now: number = Date.now()): boolean {
    return this.steeredBucket.record(id, steeredBy, now);
  }

  /** Oldest `seen` receipt first. */
  list(now: number = Date.now()): SeenReceipt[] {
    return this.seenBucket.listRaw().map((entry) => ({
      id: entry.id,
      seenBy: entry.by,
      seenAt: entry.at,
      ageMs: Math.max(0, now - entry.at),
    }));
  }

  /** Oldest `steered` receipt first. */
  listSteered(now: number = Date.now()): SteeredReceipt[] {
    return this.steeredBucket.listRaw().map((entry) => ({
      id: entry.id,
      steeredBy: entry.by,
      steeredAt: entry.at,
      ageMs: Math.max(0, now - entry.at),
    }));
  }

  /** Unread receipts across both kinds. */
  unreadCount(): number {
    return this.seenBucket.unreadCount() + this.steeredBucket.unreadCount();
  }

  /** Unread `steered` receipts. */
  unreadSteeredCount(): number {
    return this.steeredBucket.unreadCount();
  }

  /** How many different messages have an unread `seen` receipt. The notice counts messages. */
  unreadMessageCount(): number {
    return this.seenBucket.unreadMessageCount();
  }

  /** How many different messages have an unread `steered` receipt. */
  unreadSteeredMessageCount(): number {
    return this.steeredBucket.unreadMessageCount();
  }

  /** The notice rendered every unread receipt: it may be retired when the turn ends. */
  markShown(): void {
    this.seenBucket.markShown();
    this.steeredBucket.markShown();
  }

  /**
   * End of the turn. Receipts that a model call showed are read and returns
   * how many were retired. One that no call rendered stays unread.
   */
  settleTurn(): number {
    return this.seenBucket.settleTurn() + this.steeredBucket.settleTurn();
  }

  /** Marks every receipt read (a `mesh_inbox` peek lists them) and returns how many were unread. */
  markAllRead(): number {
    return this.seenBucket.markAllRead() + this.steeredBucket.markAllRead();
  }

  clear(): void {
    this.seenBucket.clear();
    this.steeredBucket.clear();
  }
}
