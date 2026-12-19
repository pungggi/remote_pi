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
  /** Receipts for our own sends, shown by a peek. */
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

type InboxDetails = PeekDetails | TakeDetails;

/** What `mesh_inbox` does: list what waits, or read one waiting message. */
export const MESH_INBOX_ACTIONS = ["peek", "take"] as const;
export type MeshInboxAction = (typeof MESH_INBOX_ACTIONS)[number];

/** The names `mesh_inbox({ action })` replaced. Script-only aliases for one release. */
export const MESH_INBOX_ALIASES = [
  {
    name: "mesh_inbox_peek",
    label: "Mesh Inbox Peek",
    action: "peek",
    call: 'mesh_inbox({ action: "peek" })',
    summary: "lists the mesh messages waiting behind your turn without reading them, plus seen receipts",
  },
  {
    name: "mesh_inbox_take",
    label: "Mesh Inbox Take",
    action: "take",
    call: 'mesh_inbox({ action: "take", id })',
    summary: "reads ONE waiting mesh message now and removes it from the queue",
  },
] as const satisfies ReadonlyArray<{
  name: string;
  label: string;
  action: MeshInboxAction;
  call: string;
  summary: string;
}>;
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

/** A peek: what waits behind the turn and the receipts for our own sends. Nothing is consumed. */
function peek(deps: InboxToolDeps) {
  if (!deps.getPeer()) {
    return textResult(NOT_IN_SESSION, { waiting: [], hidden: 0, seen: [] } satisfies PeekDetails);
  }
  const details = peekDetails(deps);
  return textResult(formatPeek(details.waiting, details.hidden, details.seen, details.steered ?? []), details);
}

/** A take: read ONE waiting message now and remove it from the queue, so the idle drain cannot deliver it twice. */
async function take(
  deps: InboxToolDeps,
  log: (message: string) => void,
  raw: Record<string, unknown>,
) {
  const foreignKeys = Object.keys(raw).filter((key) => key !== "id").sort();
  if (foreignKeys.length > 0) {
    return textResult(
      `Rejected: invalid mesh_inbox arguments for action "take". Accepted field: "id" (optional). ` +
        `Foreign fields detected: ${foreignKeys.join(", ")}. ` +
        `Fix: mesh_inbox({ action: "take", id: "<id from a peek>" }) or mesh_inbox({ action: "take" }).`,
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
      : `No waiting message has id "${id}". Call mesh_inbox({ action: "peek" }) for the current ids.`;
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
}

/**
 * Plan/182 — early read for an agent whose turn is still running.
 *
 * Pi delivers agent-network messages when the turn ends (plan/150). The
 * `mesh_inbox` tool does not change that default. It lets a busy agent act
 * sooner, and is the one tool of the pair that is declared to the model:
 *
 *   - `mesh_inbox({ action: "peek" })` lists what waits (id, sender, age,
 *                        preview) without reading it, plus `seen` receipts for
 *                        its own sends.
 *   - `mesh_inbox({ action: "take", id? })` reads ONE waiting message now and
 *                        removes it from the FIFO, so the idle drain cannot
 *                        deliver it twice. It tells the sender with a `seen`
 *                        receipt, which means "read early", not "answered".
 *
 * The two names this tool replaced, `mesh_inbox_peek` and `mesh_inbox_take`,
 * stay registered for one release as script-only aliases
 * (`exposure: "codemode"`, called as `tools.mesh_inbox_take(...)`), so
 * existing prompts keep working at no prompt cost.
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
          "Optional `id` from a peek. Without it the oldest waiting message is taken.",
      },
    },
  });

  pi.registerTool<never, InboxDetails>({
    name: "mesh_inbox",
    label: "Mesh Inbox",
    description:
      "Your inbox of agent-network messages. Pi delivers them only when your turn ends, so call " +
      "this mid-turn to act sooner. `peek` lists what waits without reading it (id, sender, age, " +
      "preview, reply or not) plus `seen` receipts for your sends that the recipient read early, " +
      "and marks those receipts read. `take` reads ONE waiting message now and removes it from " +
      "the queue, so the turn end will not deliver it again. The text is that of a delivered mesh " +
      "message: answer it with agent_send({ to: <from>, re: <id> }). The sender gets a `seen` " +
      "receipt, which means read, not answered.",
    promptSnippet:
      "mesh_inbox({action: \"peek\" | \"take\", id?}): peek lists the mesh messages waiting behind your current turn (id, from, age, preview) without reading them, plus seen receipts for your sends. take reads ONE now (the one with id, else the oldest) and removes it from the queue; answer with agent_send(to, body, re=id).",
    parameters: jsonSchema({
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...MESH_INBOX_ACTIONS],
          description:
            "peek: list what waits without reading it. take: read ONE waiting message now and remove it from the queue.",
        },
        id: {
          type: "string",
          description:
            "take only: the `id` a peek listed. Without it the oldest waiting message is taken.",
        },
      },
      required: ["action"],
    }),
    execute: async (_toolCallId, params) => {
      const { action, ...rest } = (params ?? {}) as { action?: unknown } & Record<string, unknown>;
      if (action === "peek") {
        const foreign = Object.keys(rest).sort();
        if (foreign.length > 0) {
          return textResult(
            `Rejected: invalid mesh_inbox arguments for action "peek". It takes no other field. ` +
              `Foreign fields detected: ${foreign.join(", ")}.`,
            { waiting: [], hidden: 0, seen: [] } satisfies PeekDetails,
          );
        }
        return peek(deps);
      }
      if (action === "take") return take(deps, log, rest);
      return textResult(
        `Rejected: invalid mesh_inbox arguments. "action" is required and must be "peek" or "take"; ` +
          `got ${action === undefined ? "(missing)" : JSON.stringify(action)}.`,
        { taken: false } satisfies TakeDetails,
      );
    },
  });

  // Old names: script-only aliases of mesh_inbox (one release).
  for (const alias of MESH_INBOX_ALIASES) {
    pi.registerTool<never, InboxDetails>({
      name: alias.name,
      label: alias.label,
      // Said in its own words, not only as an alias: a session whose transcript
      // still declares this name sees no other text for it.
      description:
        `Deprecated alias of ${alias.call}. It ${alias.summary}; same fields, same result. ` +
        "Kept for one release so existing prompts keep working.",
      parameters: alias.action === "peek" ? PeekParams : TakeParams,
      exposure: "codemode",
      execute: async (_toolCallId, params) =>
        alias.action === "peek"
          ? peek(deps)
          : take(deps, log, (params ?? {}) as Record<string, unknown>),
    });
  }
}
