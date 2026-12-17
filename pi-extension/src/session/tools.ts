import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Tool schemas are hand-written JSON Schema literals, NOT typebox builders
// (plan/143 / issue #61): typebox costs ~0.5 s in the thin entry's static
// graph, and pi validates non-TypeBox parameter schemas natively
// (`coerceWithJsonSchema` in validateToolArguments). `as unknown as never`
// slots the literal into ToolDefinition<TParams extends TSchema> without a
// runtime typebox import.
const jsonSchema = (s: object) => s as unknown as never;
import type { TransportErrorReason } from "./envelope.js";
import { describeUnconfirmedDenial } from "./ack_policy.js";
import { describeReceived } from "./ack_state.js";
import { withInterruptKey, withoutInterruptKey } from "./interrupt_policy.js";
import type { AckAnswer, AckResult, SessionPeer } from "./peer.js";
import type { DelegationTracker } from "./delegations.js";

export const NOT_IN_SESSION = "Not in a session. Run /remote-pi join first";
const ACK_TIMEOUT_MS = 5_000;
const LEGACY_REQUEST_TIMEOUT_MS = 30_000;
const LIST_PEERS_TIMEOUT_MS = 2_000;

interface SendInput {
  to: string;
  body: unknown;
  re?: string;
  interrupt?: boolean;
}

interface RequestInput {
  to: string;
  body: unknown;
  timeout_ms?: number;
}

type SendStatus = "received" | "busy" | "denied" | "timeout" | "sent" | "refused";

interface SendDetails {
  status: SendStatus;
  ok: boolean;
  error?: string;
  target?: string;
  reason?: TransportErrorReason;
  /** Cross-PC only (issue #140): every broker that denied, with its pid. */
  answers?: ReadonlyArray<AckAnswer>;
  /** Plan/182 — the target's presence at ACK time; absent = unknown. */
  busy?: boolean;
  busy_since?: number;
  queue?: number;
  /** Plan/183 — target's interrupt setting at ACK time; absent = unknown. */
  interrupt?: boolean;
}

/**
 * Registers the native tools the Pi LLM uses to talk to other agents in the
 * same UDS session (plano 19 transport + plan/25 Wave 0 ACK protocol):
 *
 *   - `agent_send`     — unified delivery with broker-level ACK. Returns
 *                        a status so the LLM can decide whether to retry.
 *                        For unicast targets the broker auto-replies with
 *                        `received | busy | denied`. For broadcast/multicast
 *                        the tool is fire-and-forget (status `sent`).
 *   - `agent_request`  — **deprecated**. Still works (send + block on reply
 *                        via `re` correlation) but the LLM should migrate
 *                        to the event-driven send+inbox pattern. Each call
 *                        emits a one-shot warning to stderr.
 *
 * Reply pattern (new world): when you receive a message you want to answer,
 * send back another envelope with `re=<original-id>`. The original sender
 * sees that reply in its inbox during a future turn.
 *
 * `getSessionPeer` is a getter (not a captured value) so changes to the
 * underlying `_sessionPeer` module variable are observed live.
 */
export function registerAgentTools(
  pi: ExtensionAPI,
  getSessionPeer: () => SessionPeer | null,
  delegations?: DelegationTracker,
): void {
  const SendParams = jsonSchema({
    type: "object",
    properties: {
      to: {
        type: "string",
        description:
          "Recipient agent name (e.g. 'backend'), 'broadcast', or array of names. " +
          "Broadcast/multicast are fire-and-forget; unicast returns an ACK status.",
      },
      body: {
        description: "Free-form JSON payload. String or object — your choice.",
      },
      re: {
        type: "string",
        description:
          "Set this to the `id` of an incoming message when you are REPLYING to it. " +
          "The peer correlates your answer with their original send via this field.",
      },
      interrupt: {
        type: "boolean",
        description:
          "Plan/183 — set to true ONLY for an urgent message that must steer into a busy Pi peer " +
          "before its next model call (priority, not abort; at most 3 per run; ignored by idle peers and broadcasts).",
      },
    },
    required: ["to", "body"],
  });

  const RequestParams = jsonSchema({
    type: "object",
    properties: {
      to: {
        type: "string",
        description: "Recipient agent name. Must be a single peer (not broadcast).",
      },
      body: {
        description: "Free-form JSON payload to send.",
      },
      timeout_ms: {
        type: "number",
        description: "Optional override of the default 30s reply timeout. Per-request.",
      },
    },
    required: ["to", "body"],
  });

  pi.registerTool<never, SendDetails>({
    name: "agent_send",
    label: "Agent Send",
    description:
      "Send a message to another Pi agent in the current local session and " +
      "wait for the broker's delivery ACK. Delivery is reliable: a peer that " +
      "is mid-turn still receives the message, so you never need to retry. It " +
      "is handed to the peer's inbox; a busy Pi peer reads it when its current " +
      "turn ends (plan/182 and later: it is told that messages wait and may " +
      "read one early with `mesh_inbox_take`). Returns one of: `received` " +
      "(handed to the peer's inbox; this does not mean it was read), `denied` (no " +
      "broker confirmed the address; cross-PC this is final only after a " +
      "short grace, and `details.answers` names who denied), `timeout` (no ACK in 5s — peer offline / transport error), " +
      "`sent` (broadcast/multicast — no ACK semantics). On `received` the text " +
      "says whether the target is idle or busy and how many messages wait ahead " +
      "of yours, and ends with the raw fields, for example " +
      "`[busy=true busy_since=1734000000000 queue=2 interrupt=true]`; absent fields mean the " +
      "target does not report them (also in `details.busy`, `details.busy_since`, " +
      "`details.queue`, `details.interrupt`). Pass `interrupt: true` only for an urgent correction " +
      "to a busy peer (priority before its next model call, never abort; at most 3 per run). Use `re` to mark this " +
      "message as a reply to an incoming envelope's `id` (correlation only).",
    promptSnippet:
      "agent_send({to, body, re?, interrupt?}): unicast → returns {status: received|denied|timeout} (received = handed to the peer's inbox, not read; the text and details.busy/busy_since/queue/interrupt say if the peer is busy, how many wait ahead, and whether interrupts are on; interrupt=true steers into a busy Pi peer before its next model call, max 3/run; no retry-on-busy). Broadcast/multicast → fire-and-forget ({status:'sent'}).",
    parameters: SendParams,
    execute: async (_toolCallId, params) => {
      const rawParams = params as unknown as Record<string, unknown>;
      const foreignKeys = Object.keys(rawParams)
        .filter((key) => key !== "to" && key !== "body" && key !== "re" && key !== "interrupt")
        .sort();
      const bodyMissing = !Object.prototype.hasOwnProperty.call(rawParams, "body") ||
        rawParams["body"] === undefined;
      if (bodyMissing || foreignKeys.length > 0) {
        const foreign = foreignKeys.length > 0 ? foreignKeys.join(", ") : "(none)";
        const msg =
          `Rejected: invalid agent_send arguments. Required fields: "to" and "body" (re, interrupt optional). ` +
          `Foreign fields detected: ${foreign}. body ${bodyMissing ? "MISSING" : "present"}. ` +
          `Fix: agent_send({ to: "<full-address>", body: "<message>" })`;
        const details: SendDetails = { status: "refused", ok: false, error: msg };
        return {
          content: [{ type: "text", text: msg }],
          details,
        };
      }

      const peer = getSessionPeer();
      if (!peer) {
        const details: SendDetails = { status: "refused", ok: false, error: NOT_IN_SESSION };
        return {
          content: [{ type: "text", text: NOT_IN_SESSION }],
          details,
        };
      }
      const { to, body, re, interrupt } = params as SendInput;
      if (to === peer.address() || to === peer.name()) {
        const msg = `Refused: cannot agent_send to yourself ("${to}"). Just do the work directly.`;
        const details: SendDetails = { status: "refused", ok: false, error: msg };
        return {
          content: [{ type: "text", text: msg }],
          details,
        };
      }

      const isUnicast = to !== "broadcast";

      // Broadcast: fire-and-forget. Broker doesn't ACK multi-target sends.
      if (!isUnicast) {
        try {
          await peer.send(to, withoutInterruptKey(body), re ?? null);
          const details: SendDetails = { status: "sent", ok: true };
          return {
            content: [{ type: "text", text: `Broadcast sent.` }],
            details,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const details: SendDetails = { status: "timeout", ok: false, error: msg };
          return {
            content: [{ type: "text", text: `Broadcast failed: ${msg}` }],
            details,
          };
        }
      }

      // Unicast: wait for broker ACK.
      // Plan/180 — track new outgoing delegations (no `re`); replies (`re` set)
      // answer someone else's message and do not open a new pending delegation.
      const isInterrupt = interrupt === true;
      const outgoingBody = isInterrupt ? withInterruptKey(body) : withoutInterruptKey(body);
      const trackToken = !re && delegations
        ? delegations.beginSend({ to, body, source: "agent_send" })
        : null;
      try {
        const ack = await peer.sendWithAck(to, outgoingBody, re ?? null, ACK_TIMEOUT_MS);
        const ok = ack.status === "received";
        const details: SendDetails = {
          status: ack.status,
          ok,
          ...(ack.target !== undefined ? { target: ack.target } : {}),
          ...(ack.error !== undefined ? { error: ack.error } : {}),
          ...(ack.reason !== undefined ? { reason: ack.reason } : {}),
          ...(ack.answers !== undefined ? { answers: ack.answers } : {}),
          ...(ack.busy !== undefined ? { busy: ack.busy } : {}),
          ...(ack.busy_since !== undefined ? { busy_since: ack.busy_since } : {}),
          ...(ack.queue !== undefined ? { queue: ack.queue } : {}),
          ...(ack.interrupt !== undefined ? { interrupt: ack.interrupt } : {}),
        };
        const text = _formatAck(to, ack, re, isInterrupt);
        if (trackToken && delegations) {
          delegations.settleSend(trackToken, {
            ok,
            id: ack.id,
            status: ack.status,
            ...(!ok ? { error: ack.error ?? ack.reason ?? ack.status } : {}),
          });
        }
        return { content: [{ type: "text", text }], details };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (trackToken && delegations) {
          delegations.settleSend(trackToken, { ok: false, status: "timeout", error: msg });
        }
        const details: SendDetails = { status: "timeout", ok: false, error: msg };
        return {
          content: [{ type: "text", text: `Failed to send: ${msg}` }],
          details,
        };
      }
    },
  });

  const ListPeersParams = jsonSchema({ type: "object", properties: {} });

  pi.registerTool<never, { peers: string[] }>({
    name: "list_peers",
    label: "List Peers",
    description:
      "Returns the current peer inventory in this session as ADDRESSES of the " +
      "form `<cwd>@<name>` (cross-PC peers prefixed `<pc>:`). An address is an " +
      "opaque routing key — pass it to `agent_send`/`agent_request` VERBATIM, " +
      "never build one by hand. Use BEFORE sending whenever you're unsure who's " +
      "available, or after a `peer_joined` / `peer_left` notification to refresh " +
      "your mental model. Resolves in milliseconds — a metadata query to the " +
      "broker, not a turn of another agent.",
    promptSnippet:
      "list_peers(): returns {peers: string[]} of addresses `<cwd>@<name>` (`<pc>:` prefix cross-PC). Echo an address verbatim to agent_send; never compose one. Cheap; call freely.",
    parameters: ListPeersParams,
    execute: async (_toolCallId) => {
      const peer = getSessionPeer();
      if (!peer) {
        return {
          content: [{ type: "text", text: NOT_IN_SESSION }],
          details: { peers: [] },
        };
      }
      try {
        // Internal use of the request/reply primitive is fine — broker
        // replies are synthesised in-process (`_handleBrokerMessage`)
        // without going through `_route`, so they bypass the ACK path.
        const reply = await peer.request(
          "broker",
          { type: "list_peers" },
          LIST_PEERS_TIMEOUT_MS,
        );
        const body = reply.body as { peers?: unknown } | null;
        const peers = Array.isArray(body?.peers)
          ? (body!.peers as unknown[]).filter((p): p is string => typeof p === "string")
          : [];
        // Drop self from the list — the caller is the only one who can't
        // address itself anyway, so listing it is noise. Peers are ADDRESSES
        // (plan/38), so filter by address.
        const selfAddress = peer.address();
        const filtered = peers.filter((p) => p !== selfAddress);
        const text = filtered.length === 0 ? "(no peers)" : filtered.join("\n");
        return {
          content: [{ type: "text", text }],
          details: { peers: filtered },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `list_peers failed: ${msg}` }],
          details: { peers: [] },
        };
      }
    },
  });

  pi.registerTool<never, unknown>({
    name: "agent_request",
    label: "Agent Request (deprecated)",
    description:
      "DEPRECATED — prefer `agent_send` + observing your inbox for the " +
      "reply (correlated by `re=<your-send-id>`). This tool still works: " +
      "it sends a message and synchronously blocks until the peer replies " +
      "or the timeout fires. Default 30s. Will be removed in a future " +
      "release; migrate to the event-driven pattern in the agent-network skill.",
    promptSnippet:
      "agent_request({to, body, timeout_ms?}): DEPRECATED synchronous request/reply (blocks current turn). Prefer agent_send + inbox observation.",
    parameters: RequestParams,
    execute: async (_toolCallId, params) => {
      const peer = getSessionPeer();
      if (!peer) {
        return {
          content: [{ type: "text", text: NOT_IN_SESSION }],
          details: { error: NOT_IN_SESSION },
        };
      }
      const { to, body, timeout_ms } = params as RequestInput;
      if (to === peer.address() || to === peer.name()) {
        const msg = `Refused: cannot agent_request to yourself ("${to}"). Just do the work directly.`;
        return {
          content: [{ type: "text", text: msg }],
          details: { error: msg },
        };
      }
      const timeout = typeof timeout_ms === "number" && timeout_ms > 0
        ? timeout_ms
        : LEGACY_REQUEST_TIMEOUT_MS;
      const trackToken = delegations
        ? delegations.beginSend({ to, body, source: "agent_request" })
        : null;
      try {
        const reply = await peer.request(to, withoutInterruptKey(body), timeout);
        if (trackToken && delegations) {
          delegations.settleSend(trackToken, {
            ok: true,
            id: reply.re ?? reply.id,
            status: "completed",
            replyBody: reply.body,
          });
        }
        const text = typeof reply.body === "string"
          ? reply.body
          : JSON.stringify(reply.body);
        return {
          content: [{ type: "text", text }],
          details: reply.body,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (trackToken && delegations) {
          delegations.settleSend(trackToken, { ok: false, status: "error", error: msg });
        }
        return {
          content: [{ type: "text", text: `Request failed: ${msg}` }],
          details: { error: msg },
        };
      }
    },
  });
}

/**
 * Plan/182 — `received` plus what the ACK says about the target. Idle with an
 * empty inbox is said out loud, a target that published nothing gets a
 * caveat, and the raw fields follow for a model that wants the numbers.
 */
function _formatReceived(
  to: string,
  ack: AckResult,
  reSuffix: string,
  wasInterrupt: boolean,
): string {
  const bare = `Delivered to "${to}"${reSuffix} — handed to the peer's inbox; a busy Pi peer reads it when its current turn ends.`;
  return describeReceived(ack, `Delivered to "${to}"${reSuffix}`, bare, undefined, wasInterrupt);
}

function _formatAck(
  to: string,
  ack: AckResult,
  re: string | null | undefined,
  wasInterrupt: boolean,
): string {
  const reSuffix = re ? ` (re=${re})` : "";
  const errorSuffix = ack.error ? ` (${ack.error})` : "";

  switch (ack.status) {
    case "received":
      return _formatReceived(to, ack, reSuffix, wasInterrupt);
    case "busy":
      // plan/34 removed busy-drop: the current broker never returns `busy`. If
      // we still see it, an OUT-OF-DATE broker leader dropped the message — so
      // be honest that it was NOT delivered, and point at the fix.
      return `NOT delivered — "${to}"${reSuffix} came back BUSY, which only ` +
        `happens when an out-of-date broker leader dropped the message. ` +
        `Restart the agent leading the local broker (oldest Pi/remote-pi process) ` +
        `to pick up the new build, then resend.`;
    case "denied":
      if (ack.reason === "not_authorized") {
        return `Relay did not authorize delivery to "${to}"${reSuffix}${errorSuffix}. ` +
          `Do not blindly retry; verify authorization first.`;
      }
      if (ack.reason === "bad_envelope") {
        return `Relay rejected the envelope for "${to}"${reSuffix}${errorSuffix}. ` +
          `Do not blindly retry; correct the envelope first.`;
      }
      // Cross-PC: these brokers denied the address and none confirmed it in
      // time (issue #140). Local brokers deny nothing today; that text stays.
      if (ack.answers && ack.answers.length > 0) return describeUnconfirmedDenial(to, ack);
      return `"${to}" denied the message${reSuffix}. Do not retry; report to user.`;
    case "timeout":
      if (ack.reason === "offline") {
        return `Immediate Relay offline transport error for "${to}"${reSuffix}${errorSuffix}; ` +
          `reported as timeout without waiting for the ACK deadline.`;
      }
      return `No ACK from "${to}" within ${ACK_TIMEOUT_MS}ms${reSuffix} — transport error. Investigate or retry later.`;
  }
}
