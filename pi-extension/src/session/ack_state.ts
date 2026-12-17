import { formatAge } from "./inbox_text.js";
import { isValidBusySince, isValidQueueDepth } from "./peer_limits.js";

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
  /** Plan/183 — whether the target accepts priority interrupts; absent = unknown. */
  interrupt?: boolean;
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
 * The ACK's presence fields reduced to the well-formed ones, with the rules
 * the wire parser applies (`asAckBody`): `busy` is a boolean, `busy_since` a
 * positive safe integer and only while busy, `queue` a safe integer of zero or
 * more. The sentence and the raw tail both read this, so they cannot disagree
 * on a malformed field.
 */
function validPresence(ack: AckPresence): AckPresence {
  return {
    ...(typeof ack.busy === "boolean" ? { busy: ack.busy } : {}),
    ...(ack.busy === true && isValidBusySince(ack.busy_since) ? { busy_since: ack.busy_since } : {}),
    ...(isValidQueueDepth(ack.queue) ? { queue: ack.queue } : {}),
    ...(typeof ack.interrupt === "boolean" ? { interrupt: ack.interrupt } : {}),
  };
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
  const { busy, busy_since: busySince, queue } = validPresence(ack);
  const waiting = queue !== undefined && queue > 0 ? queuedAhead(queue) : null;

  if (busy === true) {
    const since = busySince !== undefined
      ? `peer busy since ${formatAge(Math.max(0, now - busySince))}`
      : "peer busy";
    // A busy peer with an empty inbox still reads this one only after its
    // turn, so the empty queue is part of the answer rather than silence.
    const ahead = waiting ?? nothingOrUnknown(queue);
    return { known: true, text: ahead ? `${since}, ${ahead}` : since };
  }
  if (busy === false) {
    const ahead = waiting ?? nothingOrUnknown(queue);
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
 * Only well-formed fields are listed (see `validPresence`); empty when the
 * ACK carried none.
 */
export function rawPresence(ack: AckPresence): string {
  const { busy, busy_since: busySince, queue, interrupt } = validPresence(ack);
  const parts: string[] = [];
  if (busy !== undefined) parts.push(`busy=${busy}`);
  if (busySince !== undefined) parts.push(`busy_since=${busySince}`);
  if (queue !== undefined) parts.push(`queue=${queue}`);
  if (interrupt !== undefined) parts.push(`interrupt=${interrupt}`);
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
  wasInterrupt: boolean = false,
): string {
  const valid = validPresence(ack);
  const load = describePeerLoad(valid, now);
  const head = load.known ? `${delivered} — ${load.text}.` : `${bare} (${load.text})`;
  const interruptOffNote =
    wasInterrupt && valid.interrupt === false
      ? " Target has interrupts off; message waits as an ordinary one."
      : "";
  return head + interruptOffNote + rawPresence(valid);
}
