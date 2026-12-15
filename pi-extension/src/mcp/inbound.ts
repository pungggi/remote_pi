import { extractRpControl } from "./control_handler.js";
import { isSeenReceipt } from "../session/envelope.js";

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
  // {"type":"seen"} message.
  if (isSeenReceipt(env.body, env.re)) return "seen";
  return "message";
}
