import { formatAge } from "./inbox_text.js";

/**
 * Plan/182 — what the sender's tool text says about the target's load, from
 * the optional presence fields of an ACK. One place for the Pi `agent_send`
 * and the MCP `agent_send`, so both give the same words.
 */

/** The presence fields an ACK may carry. Absent means unknown, never idle. */
export interface AckPresence {
  busy?: boolean;
  /** Start of the target's current turn, ms epoch. */
  busy_since?: number;
  /** Messages waiting at the target, ahead of the one just sent. */
  queue?: number;
}

/** Phrase for an ACK from a target that published no presence at all. */
export const BUSY_STATE_UNKNOWN = "busy state unknown";

export interface PeerLoadNote {
  /** False when the target never published `busy`: the phrase is a caveat. */
  known: boolean;
  /** No leading dash, no trailing period. */
  text: string;
}

function queuedAhead(queue: number): string {
  return `${queue} queued ahead of yours`;
}

/** `nothing queued ahead of yours` when the target said `0`; null when it said nothing. */
function nothingOrUnknown(queue: number | undefined): string | null {
  return queue === 0 ? "nothing queued ahead of yours" : null;
}

/**
 * What to tell the sender about a delivered message. Never null: an idle
 * target with an empty inbox is said out loud, because the bare text cannot be
 * told apart from a target that published nothing.
 */
export function describePeerLoad(
  ack: AckPresence,
  now: number = Date.now(),
): PeerLoadNote {
  const waiting = ack.queue !== undefined && ack.queue > 0 ? queuedAhead(ack.queue) : null;

  if (ack.busy === true) {
    const since = ack.busy_since !== undefined
      ? `peer busy since ${formatAge(Math.max(0, now - ack.busy_since))}`
      : "peer busy";
    // A busy peer with an empty inbox still reads this one only after its
    // turn, so the empty queue is part of the answer rather than silence.
    const ahead = waiting ?? nothingOrUnknown(ack.queue);
    return { known: true, text: ahead ? `${since}, ${ahead}` : since };
  }
  if (ack.busy === false) {
    const ahead = waiting ?? nothingOrUnknown(ack.queue);
    return { known: true, text: ahead ? `peer idle, ${ahead}` : "peer idle" };
  }
  return {
    known: false,
    text: waiting ? `${BUSY_STATE_UNKNOWN}, ${waiting}` : BUSY_STATE_UNKNOWN,
  };
}

/**
 * The ACK's presence fields exactly as delivered, for a model that wants the
 * numbers and not the phrase: ` [busy=true busy_since=1734000000000 queue=2]`.
 * Only fields the ACK carried are listed; empty when it carried none.
 */
export function rawPresence(ack: AckPresence): string {
  const parts: string[] = [];
  if (typeof ack.busy === "boolean") parts.push(`busy=${ack.busy}`);
  if (typeof ack.busy_since === "number" && Number.isFinite(ack.busy_since)) {
    parts.push(`busy_since=${ack.busy_since}`);
  }
  if (typeof ack.queue === "number" && Number.isFinite(ack.queue)) {
    parts.push(`queue=${ack.queue}`);
  }
  return parts.length > 0 ? ` [${parts.join(" ")}]` : "";
}

/**
 * The complete `received` text of `agent_send`, the same for the Pi tool and
 * the MCP tool: the load sentence, or the tool's generic sentence plus a
 * caveat when the target published nothing, then the raw fields.
 *
 * @param delivered `Delivered to <target>` in the tool's own quoting, with any
 *   suffix such as ` (re=…)`.
 * @param bare the generic sentence the tool returns without presence.
 */
export function describeReceived(
  ack: AckPresence,
  delivered: string,
  bare: string,
  now: number = Date.now(),
): string {
  const load = describePeerLoad(ack, now);
  const head = load.known ? `${delivered} — ${load.text}.` : `${bare} (${load.text})`;
  return head + rawPresence(ack);
}
