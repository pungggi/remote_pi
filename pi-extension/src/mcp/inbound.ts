import { extractRpControl } from "./control_handler.js";
import { seenReceiptId } from "../session/envelope.js";
import type { InboxMessageLike } from "./inbox_state.js";

export type InboundKind = "broker" | "control" | "seen" | "message";

/**
 * Plan/182 — what an inbound envelope means for this MCP host, in the order
 * the receive handler applies it: broker frames, then `$rp_control`, then
 * `seen` receipts, then the conversational inbox. Extracted so that the
 * precedence has a unit test without a live broker.
 */
export function classifyInboundEnvelope(
  env: { from: string; body: unknown; re: string | null },
): InboundKind {
  if (env.from === "broker" || env.from.endsWith(":broker")) return "broker";
  if (extractRpControl(env.body)) return "control";
  // A `seen` receipt says a Pi peer read one of this host's sends early. It
  // is not a reply: left in the inbox it would reach the agent as a bare
  // {"$rp_seen": …} message.
  if (seenReceiptId(env.body) !== null) return "seen";
  return "message";
}

/**
 * Plan/182 — the inbox entry for a conversational envelope, or null for
 * everything that must stay out of the inbox. The receive handler pushes
 * only what this returns, so a receipt can never land in a conversation.
 */
export function toConversationalMessage(
  env: { from: string; body: unknown; id: string; re: string | null },
  at: string,
): InboxMessageLike | null {
  if (classifyInboundEnvelope(env) !== "message") return null;
  return { from: env.from, body: env.body, id: env.id, re: env.re, at };
}
