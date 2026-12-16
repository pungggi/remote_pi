import { z } from "zod";
import { withInterruptKey, withoutInterruptKey } from "../session/interrupt_policy.js";
import type { AckResult } from "../session/peer.js";
import { formatMeshAckResult, type MeshAckResult } from "./mesh_result.js";

/**
 * Plan/183 PR2 — `agent_send` parameter schema shared between `mesh_server.ts`
 * and unit tests so tool registration cannot drift from tested validation.
 */
export const AGENT_SEND_INPUT_SCHEMA = {
  to: z
    .string()
    .describe('Peer address from list_peers (form "<cwd>@<name>", or "<pc>:<cwd>@<name>" cross-PC) echoed verbatim, or "broadcast"'),
  body: z.unknown().describe("Message body — any JSON value"),
  re: z.string().optional().describe("Optional: id of the message you are replying to"),
  interrupt: z
    .boolean()
    .optional()
    .describe(
      "Optional (unicast only): mark the message urgent so a Pi target stops its current turn to read it or an AGY target puts it first; ignored on broadcast",
    ),
};

export interface MeshSendTarget {
  address(): string;
  name(): string;
  send(to: string, body: unknown, re: string | null): Promise<void>;
  sendWithAck(to: string, body: unknown, re: string | null): Promise<AckResult>;
}

export interface AgentSendArgs {
  readonly to: string;
  readonly body: unknown;
  readonly re?: string;
  readonly interrupt?: boolean;
}

/**
 * Plan/183 PR2 — executes MCP `agent_send`. Unicast sends with `interrupt: true`
 * tag the outgoing body with `$rp_interrupt: true` via `withInterruptKey`;
 * broadcast and non-interrupt sends never add the interrupt key.
 */
export async function executeAgentSend(
  mesh: MeshSendTarget,
  { to, body, re, interrupt }: AgentSendArgs,
): Promise<MeshAckResult> {
  if (to === mesh.address() || to === mesh.name()) {
    return { content: [{ type: "text" as const, text: "Cannot send to yourself" }], isError: true };
  }
  try {
    if (to === "broadcast") {
      await mesh.send(to, withoutInterruptKey(body), re ?? null);
      return { content: [{ type: "text" as const, text: "Broadcast sent" }] };
    }
    const isInterrupt = interrupt === true;
    const outgoingBody = isInterrupt ? withInterruptKey(body) : withoutInterruptKey(body);
    const ack = await mesh.sendWithAck(to, outgoingBody, re ?? null);
    return formatMeshAckResult(to, ack, isInterrupt);
  } catch (e) {
    return { content: [{ type: "text" as const, text: `send failed: ${String(e)}` }], isError: true };
  }
}
