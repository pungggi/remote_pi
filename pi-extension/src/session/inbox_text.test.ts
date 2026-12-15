import { describe, expect, test } from "vitest";
import {
  INBOX_NOTICE_CUSTOM_TYPE,
  NOTICE_PREVIEW_CHARS,
  bodyPreview,
  formatAge,
  formatInboxNotice,
  formatPeek,
  inboxNoticeMessage,
  type InboxItem,
  type InboxSnapshot,
} from "./inbox_text.js";

function item(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id: "0195a000-0000-7000-8000-000000000001",
    from: "/work/repo@worker",
    re: null,
    ageMs: 240_000,
    preview: "Can you check the build?",
    ...overrides,
  };
}

function snapshot(items: InboxItem[]): InboxSnapshot {
  return { count: items.length, oldestAgeMs: items[0]?.ageMs ?? 0, items };
}

describe("bodyPreview", () => {
  test("keeps a short string as is and collapses whitespace", () => {
    expect(bodyPreview("hello", 100)).toBe("hello");
    expect(bodyPreview("a  b\n\n c\t\td", 100)).toBe("a b c d");
  });

  test("serialises JSON bodies", () => {
    expect(bodyPreview({ task: "review", n: 3 }, 100)).toBe('{"task":"review","n":3}');
  });

  test("cuts with an ellipsis and never exceeds the bound", () => {
    const cut = bodyPreview("x".repeat(300), NOTICE_PREVIEW_CHARS);
    expect(cut).toHaveLength(NOTICE_PREVIEW_CHARS);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.startsWith("x".repeat(NOTICE_PREVIEW_CHARS - 1))).toBe(true);
  });

  test("answers an empty string for bodies that cannot be serialised", () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(bodyPreview(circular, 100)).toBe("");
    expect(bodyPreview(undefined, 100)).toBe("");
  });
});

describe("formatAge", () => {
  test.each([
    [0, "0 s"],
    [59_999, "59 s"],
    [60_000, "1 min"],
    [3_599_000, "59 min"],
    [3_600_000, "1 h"],
    [3_900_000, "1 h 5 min"],
    [-5_000, "0 s"],
  ])("%d ms reads as %s", (ms, expected) => {
    expect(formatAge(ms)).toBe(expected);
  });
});

describe("formatInboxNotice", () => {
  test("names one waiting message with its age", () => {
    const text = formatInboxNotice(snapshot([item()]), 0);
    expect(text).toBe(
      '[remote-pi inbox] 1 mesh message is waiting behind this turn (for 4 min), not delivered yet.\n' +
        '- /work/repo@worker: "Can you check the build?"\n' +
        "Read one now with mesh_inbox_take({ id }) (it sends the sender a seen receipt), " +
        "or list them with mesh_inbox_peek(). Leave them and they are delivered when this turn ends.",
    );
  });

  test("shows the oldest age for several messages and marks replies", () => {
    const text = formatInboxNotice(
      snapshot([item(), item({ id: "b", re: "a", ageMs: 1_000, preview: "done" })]),
      0,
    );
    expect(text.split("\n")[0]).toBe(
      "[remote-pi inbox] 2 mesh messages are waiting behind this turn (oldest for 4 min), not delivered yet.",
    );
    expect(text).toContain('- /work/repo@worker: "done" (reply)');
    expect(text).not.toContain("Seen by");
  });

  test("is bounded to three entries and counts the rest", () => {
    const items = Array.from({ length: 6 }, (_, index) =>
      item({ id: `id-${index}`, preview: `message ${index}` }),
    );
    const lines = formatInboxNotice(snapshot(items), 0).split("\n");
    expect(lines).toHaveLength(6); // head + 3 entries + "and 3 more" + tail
    expect(lines.slice(1, 4).map((line) => line.match(/"message (\d)"/)?.[1])).toEqual(["0", "1", "2"]);
    expect(lines[4]).toBe("- … and 3 more");
  });

  test("adds a one-line summary of unread receipts, singular and plural", () => {
    expect(formatInboxNotice(snapshot([item()]), 1).endsWith(
      ". Seen by its recipient: 1 of your messages (mesh_inbox_peek shows which).",
    )).toBe(true);
    expect(formatInboxNotice(snapshot([item()]), 3).endsWith(
      ". Seen by their recipients: 3 of your messages (mesh_inbox_peek shows which).",
    )).toBe(true);
    expect(formatInboxNotice(snapshot([item()]), 0)).not.toContain("Seen by");
  });
});

describe("inboxNoticeMessage", () => {
  test("has the shape pi turns into user-role text", () => {
    expect(inboxNoticeMessage("notice", 123)).toEqual({
      role: "custom",
      customType: INBOX_NOTICE_CUSTOM_TYPE,
      content: "notice",
      display: true,
      timestamp: 123,
    });
  });
});

describe("formatPeek", () => {
  test("says so when nothing waits and lists no receipts", () => {
    expect(formatPeek([], [])).toBe(
      "No mesh message is waiting behind this turn.\nSeen receipts for your sends: none.",
    );
  });

  test("lists waiting messages with the id needed to take or reply", () => {
    const text = formatPeek(
      [item(), item({ id: "id-b", from: "/work/repo@reviewer", re: "id-a", ageMs: 12_000, preview: "done" })],
      [],
    );
    expect(text.split("\n")).toEqual([
      "2 mesh messages waiting behind this turn:",
      `- id=0195a000-0000-7000-8000-000000000001 from=/work/repo@worker age=4 min`,
      '  "Can you check the build?"',
      "- id=id-b from=/work/repo@reviewer age=12 s (reply)",
      '  "done"',
      "Seen receipts for your sends: none.",
    ]);
  });

  test("lists receipts oldest first with sender and age", () => {
    const text = formatPeek([], [
      { id: "our-1", seenBy: "/work/repo@worker", seenAt: 1_000, ageMs: 120_000 },
      { id: "our-2", seenBy: "/work/repo@reviewer", seenAt: 2_000, ageMs: 5_000 },
    ]);
    expect(text).toBe(
      "No mesh message is waiting behind this turn.\n" +
        "Seen receipts for your sends (oldest first):\n" +
        "- our-1 read by /work/repo@worker 2 min ago\n" +
        "- our-2 read by /work/repo@reviewer 5 s ago",
    );
  });
});
