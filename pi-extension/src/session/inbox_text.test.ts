import { describe, expect, test } from "vitest";
import {
  INBOX_NOTICE_CUSTOM_TYPE,
  NOTICE_PREVIEW_CHARS,
  PEEK_MAX_ITEMS,
  bodyPreview,
  formatAge,
  formatInboxNotice,
  formatPeek,
  formatReceiptNotice,
  inboxNoticeMessage,
  type InboxItem,
  type InboxSnapshot,
} from "./inbox_text.js";

const ID = "0195a000-0000-7000-8000-000000000001";

function item(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id: ID,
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
  test("names one waiting message with its id, its age, and singular wording", () => {
    const text = formatInboxNotice(snapshot([item()]), 0);
    expect(text).toBe(
      `[remote-pi inbox] 1 mesh message is waiting behind this turn (for 4 min), not delivered yet.\n` +
        `- /work/repo@worker (id=${ID}): "Can you check the build?"\n` +
        "Read it now with mesh_inbox({ action: \"take\", id }) (it sends the sender a seen receipt), " +
        "or list it with mesh_inbox({ action: \"peek\" }). Leave it and it is delivered when this turn ends.",
    );
  });

  test("shows the oldest age for several messages and marks replies", () => {
    const text = formatInboxNotice(
      snapshot([item(), item({ id: "id-b", re: "id-a", ageMs: 1_000, preview: "done" })]),
      0,
    );
    expect(text.split("\n")[0]).toBe(
      "[remote-pi inbox] 2 mesh messages are waiting behind this turn (oldest for 4 min), not delivered yet.",
    );
    expect(text.split("\n")[1]).toBe(`- /work/repo@worker (id=${ID}): "Can you check the build?"`);
    expect(text.split("\n")[2]).toBe('- /work/repo@worker (id=id-b): "done" (reply)');
    expect(text).toContain("or list them with mesh_inbox({ action: \"peek\" }). Leave them and they are delivered when this turn ends.");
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
    const one = formatInboxNotice(snapshot([item()]), 1);
    expect(one.endsWith(
      ". Seen by its recipient: 1 of your messages (mesh_inbox({ action: \"peek\" }) shows which).",
    )).toBe(true);
    const three = formatInboxNotice(snapshot([item()]), 3);
    expect(three.endsWith(
      ". Seen by their recipients: 3 of your messages (mesh_inbox({ action: \"peek\" }) shows which).",
    )).toBe(true);
    expect(formatInboxNotice(snapshot([item()]), 0)).not.toContain("Seen by");
  });
});

describe("formatReceiptNotice", () => {
  test("is one line for a sender whose inbox is empty", () => {
    expect(formatReceiptNotice(1)).toBe(
      "[remote-pi inbox] No mesh message is waiting. Seen by its recipient: 1 of your messages (mesh_inbox({ action: \"peek\" }) shows which).",
    );
    expect(formatReceiptNotice(2)).toBe(
      "[remote-pi inbox] No mesh message is waiting. Seen by their recipients: 2 of your messages (mesh_inbox({ action: \"peek\" }) shows which).",
    );
  });

  test("without an unread receipt it is the bare statement, which the hook never renders", () => {
    expect(formatReceiptNotice(0)).toBe("[remote-pi inbox] No mesh message is waiting.");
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
    expect(formatPeek([], 0, [])).toBe(
      "No mesh message is waiting behind this turn.\nSeen receipts for your sends: none.",
    );
  });

  test("lists waiting messages with the id needed to take or reply", () => {
    const text = formatPeek(
      [item(), item({ id: "id-b", from: "/work/repo@reviewer", re: "id-a", ageMs: 12_000, preview: "done" })],
      0,
      [],
    );
    expect(text.split("\n")).toEqual([
      "2 mesh messages waiting behind this turn:",
      `- id=${ID} from=/work/repo@worker age=4 min`,
      '  "Can you check the build?"',
      "- id=id-b from=/work/repo@reviewer age=12 s (reply)",
      '  "done"',
      "Seen receipts for your sends: none.",
    ]);
  });

  test("counts the messages beyond the cap instead of printing them", () => {
    const shown = Array.from({ length: PEEK_MAX_ITEMS }, (_, index) =>
      item({ id: `id-${index}`, preview: `message ${index}` }),
    );
    const text = formatPeek(shown, 7, []);
    expect(text.split("\n")[0]).toBe(`${PEEK_MAX_ITEMS + 7} mesh messages waiting behind this turn:`);
    expect(text.split("\n").filter((line) => line.startsWith("- id="))).toHaveLength(PEEK_MAX_ITEMS);
    expect(text).toContain("- … and 7 more (take or answer some, then peek again)");
  });

  test("lists receipts oldest first with sender and age", () => {
    const text = formatPeek([], 0, [
      { id: "our-1", seenBy: "/work/repo@worker", seenAt: 1_000, ageMs: 120_000 },
      { id: "our-1", seenBy: "/work/repo/reviewer", seenAt: 2_000, ageMs: 5_000 },
    ]);
    expect(text).toBe(
      "No mesh message is waiting behind this turn.\n" +
        "Seen receipts for your sends (oldest first):\n" +
        "- our-1 read by /work/repo@worker 2 min ago\n" +
        "- our-1 read by /work/repo/reviewer 5 s ago",
    );
  });
});
