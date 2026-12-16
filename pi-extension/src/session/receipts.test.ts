import { describe, expect, test } from "vitest";
import { SeenReceipts } from "./receipts.js";

describe("SeenReceipts (plan/182)", () => {
  test("records, lists oldest first with ages, and tracks what is unread", () => {
    const receipts = new SeenReceipts();
    expect(receipts.record("m-1", "/w@reader", 1_000)).toBe(true);
    expect(receipts.record("m-2", "/w@other", 4_000)).toBe(true);
    expect(receipts.unreadCount()).toBe(2);

    expect(receipts.list(10_000)).toEqual([
      { id: "m-1", seenBy: "/w@reader", seenAt: 1_000, ageMs: 9_000 },
      { id: "m-2", seenBy: "/w@other", seenAt: 4_000, ageMs: 6_000 },
    ]);

    expect(receipts.markAllRead()).toBe(2);
    expect(receipts.markAllRead()).toBe(0);
    expect(receipts.unreadCount()).toBe(0);
    // Read receipts stay listed; only the "new" state is gone.
    expect(receipts.list(10_000)).toHaveLength(2);
  });

  test("keeps one entry per message and reader: the first receipt per pair wins", () => {
    const receipts = new SeenReceipts();
    expect(receipts.record("m-1", "/w@reader", 1_000)).toBe(true);
    // The same reader again is a duplicate.
    expect(receipts.record("m-1", "/w@reader", 2_000)).toBe(false);
    // Another reader of the same message is news: a multicast read by two peers.
    expect(receipts.record("m-1", "/w@other", 3_000)).toBe(true);
    expect(receipts.unreadCount()).toBe(2);
    expect(receipts.list(4_000)).toEqual([
      { id: "m-1", seenBy: "/w@reader", seenAt: 1_000, ageMs: 3_000 },
      { id: "m-1", seenBy: "/w@other", seenAt: 3_000, ageMs: 1_000 },
    ]);
  });

  test("evicts the oldest receipt beyond the bound and keeps the unread count exact", () => {
    const receipts = new SeenReceipts(2);
    receipts.record("m-1", "/w@a", 1);
    receipts.record("m-2", "/w@b", 2);
    receipts.markAllRead();
    receipts.record("m-3", "/w@c", 3);
    expect(receipts.unreadCount()).toBe(1);

    receipts.record("m-4", "/w@d", 4);
    expect(receipts.list(10).map((receipt) => receipt.id)).toEqual(["m-3", "m-4"]);
    expect(receipts.unreadCount()).toBe(2);
  });

  test("an unread receipt that is evicted does not count as unread any more", () => {
    const receipts = new SeenReceipts(1);
    receipts.record("m-1", "/w@a", 1);
    receipts.record("m-2", "/w@b", 2);
    expect(receipts.unreadCount()).toBe(1);
    expect(receipts.list(10).map((receipt) => receipt.id)).toEqual(["m-2"]);
  });

  test("ages never go negative and clear empties everything", () => {
    const receipts = new SeenReceipts();
    receipts.record("m-1", "/w@a", 5_000);
    expect(receipts.list(1_000)[0]?.ageMs).toBe(0);
    receipts.clear();
    expect(receipts.list()).toEqual([]);
    expect(receipts.unreadCount()).toBe(0);
    expect(receipts.record("m-1", "/w@a", 1)).toBe(true);
  });

  test("a bound below one still keeps one receipt", () => {
    const receipts = new SeenReceipts(0);
    receipts.record("m-1", "/w@a", 1);
    receipts.record("m-2", "/w@b", 2);
    expect(receipts.list(10).map((receipt) => receipt.id)).toEqual(["m-2"]);
  });
});
