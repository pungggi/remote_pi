import { describeUnconfirmedDenial } from "../session/ack_policy.js";
import { describeReceived } from "../session/ack_state.js";
import type { AckResult } from "../session/peer.js";

export type MeshAckResult = {
  content: [{ type: "text"; text: string }];
  isError?: true;
};

export function formatMeshAckResult(
  to: string,
  ack: AckResult,
  wasInterrupt: boolean = false,
): MeshAckResult {
  switch (ack.status) {
    case "received":
      return textResult(formatReceived(to, ack, wasInterrupt));
    case "busy":
      return errorResult(
        `NOT delivered — "${to}" came back BUSY, which only happens when an ` +
        `OUT-OF-DATE broker leader dropped the message (busy was removed in the ` +
        `current version). Restart the agent that leads the local broker (the ` +
        `oldest Pi/remote-pi process) so it picks up the new build, then resend.`,
      );
    case "denied":
      return errorResult(formatDenied(to, ack));
    case "timeout":
      return errorResult(formatTimeout(to, ack));
  }
}

/** Plan/182 — `Delivered to X`, plus the target's load and the raw fields. */
function formatReceived(to: string, ack: AckResult, wasInterrupt: boolean): string {
  const delivered = `Delivered to ${ack.target ?? to}`;
  return describeReceived(ack, delivered, delivered, undefined, wasInterrupt);
}

function formatDenied(to: string, ack: AckResult): string {
  const errorSuffix = ack.error ? ` (${ack.error})` : "";
  if (ack.reason === "not_authorized") {
    return `Relay did not authorize delivery to ${to}${errorSuffix}. ` +
      `Do not blindly retry; verify authorization first.`;
  }
  if (ack.reason === "bad_envelope") {
    return `Relay rejected the envelope for ${to}${errorSuffix}. ` +
      `Do not blindly retry; correct the envelope first.`;
  }
  // Cross-PC: these brokers denied the address and none confirmed it in time
  // (issue #140). Local brokers deny nothing today; that text stays.
  if (ack.answers && ack.answers.length > 0) return describeUnconfirmedDenial(to, ack);
  return `${to} denied the message`;
}

function formatTimeout(to: string, ack: AckResult): string {
  if (ack.reason === "offline") {
    const errorSuffix = ack.error ? ` (${ack.error})` : "";
    return `Immediate Relay offline transport error for ${to}${errorSuffix}; ` +
      `reported as timeout without waiting for an ACK.`;
  }
  return `No ACK from ${to} (timeout) — peer may be offline`;
}

function textResult(text: string): MeshAckResult {
  return { content: [{ type: "text", text }] };
}

function errorResult(text: string): MeshAckResult {
  return { content: [{ type: "text", text }], isError: true };
}
