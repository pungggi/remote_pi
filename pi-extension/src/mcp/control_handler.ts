/**
 * Intercepts `$rp_control` envelopes arriving at an MCP mesh peer (`agy` / `claude`)
 * before conversational inbox delivery.
 *
 * Without this handler, control frames like `list_models(target="...@agy")` or
 * `session_compact(target="...@agy")` leaked verbatim into the agent's user
 * inbox and forced callers to hang for the full 30 s request timeout.
 *
 * Wire contract matches `src/protocol/types.ts` (`RpControlRequest` / `RpControlResult`)
 * and `src/session/control_tools.ts`: replies `re`-correlated with
 * `{ rp_control_result: { ok, action, ... } }`.
 */

import type { RpControlOp, RpControlRequest, RpControlResult } from "../protocol/types.js";
import { parseAgentKind } from "../protocol/agent_selection.js";
import { listAgyModels, type AgyModelsResult } from "../actions/agent_models.js";

export interface McpControlPeer {
  address(): string;
  name(): string;
  send(to: string | string[], body: unknown, re?: string | null): Promise<void> | void;
}

export interface McpControlEnvelopeLike {
  id: string;
  from: string;
  body?: unknown;
}

export interface McpControlDeps {
  /** True when this MCP server is hosted by Antigravity (`agy`). */
  readonly isAgyHost: boolean;
  /** Opt-out kill-switch mirroring `main.ts` (`allow_remote_session_control:false`). Defaults to true. */
  readonly allowRemoteSessionControl?: boolean;
  /** Injectable for tests; defaults to `listAgyModels` from `actions/agent_models.ts`. */
  readonly listAgyModels?: () => Promise<AgyModelsResult>;
}

/**
 * Returns the `$rp_control` payload when `body` is a remote control frame,
 * or `null` for ordinary conversational messages.
 */
export function extractRpControl(body: unknown): RpControlRequest["$rp_control"] | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const ctrl = (body as { $rp_control?: unknown }).$rp_control;
  if (!ctrl || typeof ctrl !== "object" || Array.isArray(ctrl)) return null;
  const op = (ctrl as { op?: unknown }).op;
  if (typeof op !== "string" || op.trim() === "") return null;
  return ctrl as RpControlRequest["$rp_control"];
}

/**
 * Handles one `$rp_control` envelope for an MCP peer, replying exactly once
 * with `{ rp_control_result: ... }` (`re = env.id`). Never throws.
 */
export async function handleMcpControlEnvelope(
  peer: McpControlPeer,
  env: McpControlEnvelopeLike,
  ctrl: RpControlRequest["$rp_control"],
  deps: McpControlDeps,
): Promise<void> {
  let replied = false;
  const reply = (body: RpControlResult["rp_control_result"]): void => {
    if (replied) return;
    replied = true;
    try {
      const p = peer.send(env.from, { rp_control_result: body } satisfies RpControlResult, env.id);
      if (p && typeof p.catch === "function") p.catch(() => { /* peer gone */ });
    } catch {
      /* peer already disconnected */
    }
  };

  try {
    if (deps.allowRemoteSessionControl === false) {
      reply({
        ok: false,
        action: ctrl.op,
        error: "remote session control disabled on this peer (allow_remote_session_control:false)",
      });
      return;
    }

    const selfAddr = peer.address();
    const selfName = peer.name();
    if (env.from === selfAddr || env.from === selfName) {
      reply({
        ok: false,
        action: ctrl.op,
        error: "refused: a peer cannot send $rp_control to itself",
      });
      return;
    }

    if (ctrl.op === "list_models") {
      const picked = parseAgentKind(ctrl.agent);
      if (!picked.ok) {
        reply({ ok: false, action: "list_models", error: picked.message });
        return;
      }
      const wantAgy = ctrl.agent === "agy" || (ctrl.agent === undefined && deps.isAgyHost);
      if (wantAgy) {
        const fetchModels = deps.listAgyModels ?? listAgyModels;
        const result = await fetchModels();
        if (result.ok) {
          reply({ ok: true, action: "list_models", models: result.models });
        } else {
          reply({ ok: false, action: "list_models", error: result.message });
        }
        return;
      }
      const hint = deps.isAgyHost
        ? ' — pass agent: "agy" or target a Pi peer'
        : "";
      reply({
        ok: false,
        action: "list_models",
        error: `remote control op "list_models" for Pi is not supported by MCP peer "${selfName}" (no Pi session)${hint}`,
      });
      return;
    }

    reply({
      ok: false,
      action: ctrl.op as RpControlOp,
      error: `remote control op "${ctrl.op}" is not supported by MCP peer "${selfName}" (no Pi session)`,
    });
  } catch (err) {
    reply({
      ok: false,
      action: ctrl.op,
      error: `internal error: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}
