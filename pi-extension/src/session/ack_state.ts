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

/**
 * What to tell the sender about a delivered message, or `null` when there is
 * nothing to add: the target is idle and nothing waits, the case the bare
 * text has always covered.
 */
export function describePeerLoad(
  ack: AckPresence,
  now: number = Date.now(),
): PeerLoadNote | null {
  const waiting = ack.queue !== undefined && ack.queue > 0 ? queuedAhead(ack.queue) : null;

  if (ack.busy === true) {
    const since = ack.busy_since !== undefined
      ? `peer busy since ${formatAge(Math.max(0, now - ack.busy_since))}`
      : "peer busy";
    // A busy peer with an empty inbox still reads this one only after its
    // turn, so the empty queue is part of the answer rather than silence.
    const ahead = waiting ?? (ack.queue === 0 ? "nothing queued ahead of yours" : null);
    return { known: true, text: ahead ? `${since}, ${ahead}` : since };
  }
  if (ack.busy === false) {
    return waiting ? { known: true, text: `peer idle, ${waiting}` } : null;
  }
  return {
    known: false,
    text: waiting ? `${BUSY_STATE_UNKNOWN}, ${waiting}` : BUSY_STATE_UNKNOWN,
  };
}
