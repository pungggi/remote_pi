import { isUuid } from "./envelope.js";

/**
 * Plan/183 — interrupt with priority.
 *
 * Pure constants and body helpers, with no pi or mesh runtime imports so both
 * the thin entry / tools and the lazy runtime can share them cheaply.
 */

/** Reserved body key marking an urgent message (`$rp_interrupt: true`). */
export const INTERRUPT_BODY_KEY = "$rp_interrupt";

/** Reserved body key of a `steered` receipt (`{ $rp_steered: "<id>" }`). */
export const STEERED_RECEIPT_KEY = "$rp_steered";

/** At most three steered messages per agent run; the fourth waits in the FIFO. */
export const MAX_STEERS_PER_RUN = 3;

/**
 * True only when `body` is a non-array JSON object whose `$rp_interrupt` key is
 * strictly `true`. Strings, arrays, and non-boolean or false values are not
 * interrupts (a model must never infer urgency from prose).
 */
export function isInterruptBody(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
  return (body as Record<string, unknown>)[INTERRUPT_BODY_KEY] === true;
}

/**
 * Attaches `$rp_interrupt: true` to an outgoing body without mutating it.
 * Non-object payloads (e.g. a plain string) are wrapped under `{ message, $rp_interrupt: true }`.
 */
export function withInterruptKey(body: unknown): Record<string, unknown> {
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    return { ...(body as Record<string, unknown>), [INTERRUPT_BODY_KEY]: true };
  }
  return { message: body, [INTERRUPT_BODY_KEY]: true };
}

/**
 * Removes `$rp_interrupt` from a plain object body without mutating it, so a
 * caller-supplied key cannot trigger a steer when `interrupt` is omitted/false
 * or on `broadcast` / `agent_request`. Non-object bodies are returned untouched.
 */
export function withoutInterruptKey<T>(body: T): T {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, INTERRUPT_BODY_KEY)) return body;
  const { [INTERRUPT_BODY_KEY]: _removed, ...rest } = record;
  return rest as T;
}

/** Builds the body of a `steered` receipt for `messageId`. */
export function steeredReceiptBody(messageId: string): { [STEERED_RECEIPT_KEY]: string } {
  return { [STEERED_RECEIPT_KEY]: messageId };
}

/**
 * The message id a `steered` receipt answers, or null when `body` is not a
 * valid receipt. Same convention as `seenReceiptId` (plan/182): `re` stays
 * `null` so older peers neither resolve `agent_request` nor settle delegations.
 */
export function steeredReceiptId(body: unknown): string | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const id = (body as Record<string, unknown>)[STEERED_RECEIPT_KEY];
  return isUuid(id) ? id : null;
}

/**
 * Default interrupt setting from `REMOTE_PI_INTERRUPT`.
 * Enabled by default; `"off"`, `"false"`, or `"0"` (case-insensitive) starts disabled.
 */
export function interruptDefaultEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env["REMOTE_PI_INTERRUPT"]?.trim().toLowerCase();
  return raw !== "off" && raw !== "false" && raw !== "0";
}
