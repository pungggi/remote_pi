import type { SeenReceipt } from "./receipts.js";

/**
 * Plan/182 — text formatting for the inbox feature. Pure functions only, with
 * no pi or mesh imports: this module sits in the thin entry's static graph
 * (plan/143) because the `context` hook needs the notice synchronously.
 */

/** Custom-message type of the inbox notice. It exists only in the context hook. */
export const INBOX_NOTICE_CUSTOM_TYPE = "remote-pi:inbox-notice";

/** Preview length in the inbox notice: a hint, not the message. */
export const NOTICE_PREVIEW_CHARS = 100;
/** Preview length in `mesh_inbox_peek` output: enough to decide. */
export const PEEK_PREVIEW_CHARS = 160;
/** Entry lines the inbox notice shows before it says "and N more". */
export const NOTICE_MAX_LINES = 3;

/** Read-only view of one waiting envelope. */
export interface InboxItem {
  id: string;
  from: string;
  re: string | null;
  ageMs: number;
  preview: string;
}

/** What the delivery FIFO reports when it is not empty. */
export interface InboxSnapshot {
  count: number;
  oldestAgeMs: number;
  items: InboxItem[];
}

/** Shape pi turns into user-role text for the model (`convertToLlm`). */
export interface InboxNoticeMessage {
  role: "custom";
  customType: string;
  content: string;
  display: boolean;
  timestamp: number;
}

/** First line of a body, collapsed to one line and cut with an ellipsis. */
export function bodyPreview(body: unknown, maxChars: number): string {
  let raw: string;
  try {
    raw = typeof body === "string" ? body : JSON.stringify(body) ?? "";
  } catch {
    raw = "";
  }
  const text = raw.replace(/\s+/g, " ").trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** Short age for humans and models: `12 s`, `4 min`, `1 h 5 min`. */
export function formatAge(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
}

function formatItemLine(item: InboxItem): string {
  const replySuffix = item.re ? " (reply)" : "";
  return `- ${item.from}: "${item.preview}"${replySuffix}`;
}

/**
 * The notice a busy agent gets on its next model call. Bounded: at most
 * `NOTICE_MAX_LINES` entries, so a flood of messages costs the same as three.
 */
export function formatInboxNotice(snapshot: InboxSnapshot, unseenReceipts: number): string {
  const noun = snapshot.count === 1 ? "mesh message is" : "mesh messages are";
  const agePart = snapshot.count === 1 ? "for" : "oldest for";
  const head =
    `[remote-pi inbox] ${snapshot.count} ${noun} waiting behind this turn ` +
    `(${agePart} ${formatAge(snapshot.oldestAgeMs)}), not delivered yet.`;

  const lines: string[] = [];
  for (const item of snapshot.items.slice(0, NOTICE_MAX_LINES)) {
    lines.push(formatItemLine(item));
  }
  const hidden = snapshot.count - Math.min(snapshot.count, NOTICE_MAX_LINES);
  if (hidden > 0) lines.push(`- … and ${hidden} more`);

  let tail =
    "Read one now with mesh_inbox_take({ id }) (it sends the sender a seen receipt), " +
    "or list them with mesh_inbox_peek(). Leave them and they are delivered when this turn ends.";
  if (unseenReceipts === 1) {
    tail += " Seen by its recipient: 1 of your messages (mesh_inbox_peek shows which).";
  } else if (unseenReceipts > 1) {
    tail += ` Seen by their recipients: ${unseenReceipts} of your messages (mesh_inbox_peek shows which).`;
  }
  return [head, ...lines, tail].join("\n");
}

/** Wraps notice text the way pi turns a custom message into user-role text. */
export function inboxNoticeMessage(
  content: string,
  timestamp: number = Date.now(),
): InboxNoticeMessage {
  return {
    role: "custom",
    customType: INBOX_NOTICE_CUSTOM_TYPE,
    content,
    display: true,
    timestamp,
  };
}

/** Text of `mesh_inbox_peek`: waiting messages plus receipts for our sends. */
export function formatPeek(
  items: readonly InboxItem[],
  receipts: readonly SeenReceipt[],
): string {
  const lines: string[] = [];
  if (items.length === 0) {
    lines.push("No mesh message is waiting behind this turn.");
  } else {
    const noun = items.length === 1 ? "mesh message" : "mesh messages";
    lines.push(`${items.length} ${noun} waiting behind this turn:`);
    for (const item of items) {
      const replySuffix = item.re ? " (reply)" : "";
      lines.push(`- id=${item.id} from=${item.from} age=${formatAge(item.ageMs)}${replySuffix}`);
      lines.push(`  "${item.preview}"`);
    }
  }

  if (receipts.length === 0) {
    lines.push("Seen receipts for your sends: none.");
  } else {
    lines.push(`Seen receipts for your sends (oldest first):`);
    for (const receipt of receipts) {
      lines.push(
        `- ${receipt.id} read by ${receipt.seenBy} ${formatAge(receipt.ageMs)} ago`,
      );
    }
  }
  return lines.join("\n");
}
