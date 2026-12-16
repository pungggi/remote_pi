import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionPeer } from "./peer.js";
import { SEEN_RECEIPT_KEY } from "./envelope.js";
import { meshMessageForAgent, type MeshDeliveryController } from "./mesh_delivery.js";
import type { SeenReceipt, SeenReceipts, SteeredReceipt } from "./receipts.js";
import { PEEK_MAX_ITEMS, PEEK_PREVIEW_CHARS, formatPeek, type InboxItem } from "./inbox_text.js";
import { NOT_IN_SESSION } from "./tools.js";

// Hand-written JSON Schema literals, like session/tools.ts (plan/143): pi
// validates plain JSON Schema natively, and typebox is too heavy for the
// thin entry's static graph.
const jsonSchema = (s: object) => s as unknown as never;

export interface InboxToolDeps {
  /** The delivery FIFO of the session that owns these tools. */
  getController: () => MeshDeliveryController | null;
  /** Null while the session has not joined the mesh. The tools refuse then, like `agent_send`. */
  getPeer: () => SessionPeer | null;
  /** Receipts for our own sends, shown by `mesh_inbox_peek`. */
  receipts: SeenReceipts;
  /** Diagnostic sink for a receipt that could not be handed to the mesh. Defaults to `console.warn`. */
  log?: (message: string) => void;
}

interface PeekDetails {
  waiting: InboxItem[];
  hidden: number;
  seen: SeenReceipt[];
  steered?: SteeredReceipt[];
}

interface TakeDetails {
  taken: boolean;
  id?: string;
  from?: string;
  re?: string | null;
  /** False when the receipt could not be handed to the mesh. The take itself still counts. */
  seenReceiptSent?: boolean;
  error?: string;
}

function textResult<T>(text: string, details: T) {
  return { content: [{ type: "text" as const, text }], details };
}

function peekDetails(deps: InboxToolDeps): PeekDetails {
  const snapshot = deps.getController()?.waiting(Date.now(), PEEK_PREVIEW_CHARS, PEEK_MAX_ITEMS);
  const waiting = snapshot?.items ?? [];
  const shown = waiting.slice(0, PEEK_MAX_ITEMS);
  const seen = deps.receipts.list();
  const steered = deps.receipts.listSteered();
  // Listing the receipts is reading them: the notice stops repeating them.
  deps.receipts.markAllRead();
  return {
    waiting: shown,
    hidden: waiting.length - shown.length,
    seen,
    ...(steered.length > 0 ? { steered } : {}),
  };
}

/**
 * Plan/182 — early read for an agent whose turn is still running.
 *
 * Pi delivers agent-network messages when the turn ends (plan/150). These
 * two tools do not change that default. They let a busy agent act sooner:
 *
 *   - `mesh_inbox_peek`  lists what waits (id, sender, age, preview) without
 *                        reading it, plus `seen` receipts for its own sends.
 *   - `mesh_inbox_take`  reads ONE waiting message now and removes it from
 *                        the FIFO, so the idle drain cannot deliver it twice.
 *                        It tells the sender with a `seen` receipt, which
 *                        means "read early", not "answered".
 */
export function registerInboxTools(pi: ExtensionAPI, deps: InboxToolDeps): void {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const PeekParams = jsonSchema({ type: "object", properties: {} });

  const TakeParams = jsonSchema({
    type: "object",
    properties: {
      id: {
        type: "string",
        description:
          "Optional `id` from mesh_inbox_peek. Without it the oldest waiting message is taken.",
      },
    },
  });

  pi.registerTool<never, PeekDetails>({
    name: "mesh_inbox_peek",
    label: "Mesh Inbox Peek",
    description:
      "Lists the agent-network messages that are waiting behind your current " +
      "turn, without reading them: id, sender, age, a short preview, and " +
      "whether it is a reply. Pi delivers mesh messages only when its turn " +
      "ends, so call this during a long turn to decide what to answer now. " +
      "Also lists `seen` receipts: messages of yours that their recipient " +
      "read early. Calling this marks those receipts as read.",
    promptSnippet:
      "mesh_inbox_peek(): lists agent-network messages waiting behind your current turn (id, from, age, preview) without reading them, plus seen receipts for your sends.",
    parameters: PeekParams,
    execute: async () => {
      if (!deps.getPeer()) {
        return textResult(NOT_IN_SESSION, { waiting: [], hidden: 0, seen: [] } satisfies PeekDetails);
      }
      const details = peekDetails(deps);
      return textResult(formatPeek(details.waiting, details.hidden, details.seen, details.steered ?? []), details);
    },
  });

  pi.registerTool<never, TakeDetails>({
    name: "mesh_inbox_take",
    label: "Mesh Inbox Take",
    description:
      "Reads ONE waiting agent-network message now, in the middle of your " +
      "turn, and removes it from the queue: it is not delivered again when " +
      "the turn ends. Give the `id` from `mesh_inbox_peek`; without it the " +
      "oldest message is taken. The text is the same as a delivered mesh " +
      "message, so answer it with agent_send({ to: <from>, re: <id> }). The " +
      "sender gets a `seen` receipt, which says the message was read, not " +
      "that it was answered.",
    promptSnippet:
      "mesh_inbox_take({id?}): reads ONE waiting mesh message now (oldest without id) and removes it from the queue. Answer with agent_send(to, body, re=id); the sender gets a seen receipt.",
    parameters: TakeParams,
    execute: async (_toolCallId, params) => {
      const raw = params as unknown as Record<string, unknown>;
      const foreignKeys = Object.keys(raw).filter((key) => key !== "id").sort();
      if (foreignKeys.length > 0) {
        return textResult(
          `Rejected: invalid mesh_inbox_take arguments. Accepted field: "id" (optional). ` +
            `Foreign fields detected: ${foreignKeys.join(", ")}. ` +
            `Fix: mesh_inbox_take({ id: "<id from mesh_inbox_peek>" }) or mesh_inbox_take({}).`,
          { taken: false } satisfies TakeDetails,
        );
      }
      const id = typeof raw["id"] === "string" && raw["id"].length > 0 ? raw["id"] : null;

      const peer = deps.getPeer();
      const controller = deps.getController();
      if (!peer || !controller) {
        return textResult(NOT_IN_SESSION, { taken: false, error: NOT_IN_SESSION } satisfies TakeDetails);
      }

      const env = controller.take(id);
      if (!env) {
        const error = controller.waiting(Date.now(), 0, 0) === null
          ? "Inbox is empty: no mesh message is waiting."
          : `No waiting message has id "${id}". Call mesh_inbox_peek for the current ids.`;
        return textResult(error, { taken: false, error } satisfies TakeDetails);
      }

      // The take counts even if the receipt fails: the agent has the message.
      // It is told, so it does not rely on a notification that never went out.
      const messageText = meshMessageForAgent(env).content;
      try {
        await peer.send(env.from, { [SEEN_RECEIPT_KEY]: env.id }, null);
        return textResult(messageText, {
          taken: true,
          id: env.id,
          from: env.from,
          re: env.re,
          seenReceiptSent: true,
        } satisfies TakeDetails);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        log(`[remote-pi] seen receipt for "${env.id}" could not be sent: ${error}`);
        return textResult(
          `${messageText}\n\n(The sender was NOT notified: the seen receipt could not be sent: ${error}.)`,
          {
            taken: true,
            id: env.id,
            from: env.from,
            re: env.re,
            seenReceiptSent: false,
            error,
          } satisfies TakeDetails,
        );
      }
    },
  });
}
