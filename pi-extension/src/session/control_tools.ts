/**
 * Plan/161 — agent session-control tools.
 *
 * Gives mesh agents (Pi) five capabilities that mirror the plan/28 app
 * action vocabulary, each with an optional `target`:
 *
 *   - `peer_session {action: compact|reset|shutdown, target?}`
 *                                  → plan/28 `session_compact`, `session_new`
 *                                    (fresh context, SAME process — "reset" per
 *                                    the 2026-11-08 decision) and
 *                                    `session_shutdown` (plan/166)
 *   - `model_set {provider, model_id, target?}` → plan/28 `model_set`
 *   - `list_models {target?}`       → plan/28 `list_models`
 *   - `spawn_worktree {branch?, base?, provider?, model_id?, target?}`
 *                                  → plan/108 `createWorktree` + `pi` in a
 *                                    visible terminal (auto-joins the mesh)
 *
 * Prompt surface: only `peer_session` and `spawn_worktree` are declared to
 * the model. `model_set` and `list_models` (rarely called) and the three old
 * names `session_compact` / `session_reset` / `session_shutdown` (kept for
 * one release so existing prompts keep working) have `exposure: "codemode"`:
 * a script calls them as `tools.<name>(...)`, and Pi does not spend prompt
 * tokens on them (see scripts/tool-surface-tokens.ts).
 *
 * A script exists only where the `codemode` tool is active. Daemon sessions
 * start Pi with `-ne` (no extensions, so no codemode) and a user may not
 * have enabled it, so `list_models` and `model_set` are declared there as
 * before: `scriptsCanCallTools()` is read at `session_start`, after Pi
 * restored the tool loadout, and `registerSessionControlTools` runs again
 * with `{ modelToolsScriptOnly: false }`. Declaring is the safe direction:
 * it costs prompt tokens and never a capability.
 *
 * `target` omitted → LOCAL execution against the calling agent's own
 * session, through the exact `_dispatchSessionAction` the mobile app path
 * drives (no envelope, no round-trip). `target` = a `list_peers` address →
 * a `$rp_control` envelope sent via `peer.request()`; the target's
 * extension intercepts it BEFORE conversational delivery, executes the
 * same handlers, and replies `re`-correlated (see main.ts
 * `_handleControlEnvelope`). Addresses are opaque routing keys — echoed
 * verbatim, never composed.
 *
 * Tool schemas are hand-written JSON Schema literals (plan/143): no
 * typebox in the thin entry's static graph.
 */

import type { ExtensionAPI, ToolExposure } from "@earendil-works/pi-coding-agent";
import type {
  AgentKind,
  ModelTier,
  RpControlOp,
  RpControlRequest,
  RpControlResult,
  ServerMessage,
  SessionActionMessage,
} from "../protocol/types.js";
import { AGY_THINKING_PROBLEM, SAFE_MODEL_TOKEN, SPAWN_THINKING_LEVELS, parseSpawnThinking } from "../protocol/types.js";
import { parseAgentKind } from "../protocol/agent_selection.js";

const jsonSchema = (s: object) => s as unknown as never;

const NOT_IN_SESSION = "Not in a session. Run /remote-pi join first";
const REMOTE_TIMEOUT_MS = 30_000;

/** Correlation id for local dispatches. UUID, not a timestamp — two tool
 *  calls inside the same millisecond must not share an id (ai-review #107:
 *  the id lands in session_history/logs and must stay unambiguous). */
const newControlId = (): string => `ctl-${crypto.randomUUID()}`;

/** Structural peer surface the remote path needs (matches SessionPeer). */
interface ControlPeer {
  address(): string;
  name(): string;
  request(to: string, body: unknown, timeoutMs: number): Promise<{ body: unknown }>;
}

export interface SpawnWorktreeOpts {
  base?: string | null;
  branch?: string | null;
  provider?: string | null;
  model_id?: string | null;
  /** Plan/167 — transient RPC child under the supervisor (no terminal). */
  headless?: boolean;
  /** Plan/173 — which agent the new terminal runs (default Pi). */
  agent?: string | null;
  /** The thinking level the new Pi starts with (`pi --thinking`), if any. */
  thinking?: string | null;
}

export interface SpawnWorktreeResult {
  ok: boolean;
  message: string;
  path?: string;
  branch?: string;
}

/** Dependencies injected by index.ts so this module stays light and
 *  unit-testable: `dispatchLocal`/`spawnWorktreeLocal` trampoline into the
 *  lazy runtime (main.ts); `getPeer` sees the live mesh node. */
export interface SessionControlDeps {
  getPeer: () => ControlPeer | null;
  dispatchLocal(msg: SessionActionMessage): Promise<ServerMessage>;
  spawnWorktreeLocal(opts: SpawnWorktreeOpts): Promise<SpawnWorktreeResult>;
}

const TARGET_DESC =
  "Optional peer address from list_peers (`<cwd>@<name>`, `<pc>:` prefix cross-PC) " +
  "echoed VERBATIM to control ANOTHER agent's session. Omit to act on your OWN session.";

interface LocalOutcome {
  text: string;
  ok: boolean;
}

export interface FormattableModel {
  provider: string;
  id: string;
  name?: string;
  tier?: ModelTier;
  tags?: readonly string[];
  note?: string;
  window_utc?: string;
  in_window?: boolean;
}

export interface ModelsCatalogPayload {
  models: ReadonlyArray<FormattableModel>;
  current?: FormattableModel | null;
  agent?: AgentKind;
  agy_models?: ReadonlyArray<FormattableModel>;
  agy_available?: boolean;
  agy_hidden_count?: number;
  pi_hidden_count?: number;
}

function formatModelAnnotations(m: FormattableModel): string {
  let suffix = "";
  if (m.tier) suffix += `  [${m.tier}]`;
  if (m.window_utc) {
    // `in_window` is a snapshot taken when the list is built. Agents pick
    // models on it, so an OPEN window is labeled as such instead of being
    // indistinguishable from "no status known".
    suffix += m.in_window === false
      ? `  [outside window ${m.window_utc} UTC]`
      : m.in_window === true
        ? `  [in window ${m.window_utc} UTC]`
        : `  [window ${m.window_utc} UTC]`;
  }
  const tagText = m.tags && m.tags.length > 0 ? m.tags.join(", ") : "";
  const noteText = m.note?.trim() ?? "";
  if (tagText && noteText) suffix += `  (${tagText} — ${noteText})`;
  else if (tagText) suffix += `  (${tagText})`;
  else if (noteText) suffix += `  (${noteText})`;
  return suffix;
}

/** Render a models list with optional strength tiers / window / notes (plan/181)
 *  and the `← current` marker. When the session's current model sits OUTSIDE
 *  the listed (scoped/enabled) set — e.g. the default model, or a
 *  router-resolved one — surface it as its own line instead of showing no
 *  marker at all (gap seen live in the plan/161 e2e: the current model never
 *  appeared in any list). Shared with the MCP renderer in mcp/mesh_server.ts. */
export function formatModelLines(
  models: ReadonlyArray<FormattableModel>,
  current?: FormattableModel | null,
): string[] {
  const lines = models.map((m) => {
    const cur = current && current.provider === m.provider && current.id === m.id ? "  ← current" : "";
    return `- ${m.provider}/${m.id} — ${m.name ?? m.id}${formatModelAnnotations(m)}${cur}`;
  });
  const inList =
    current !== undefined &&
    current !== null &&
    models.some((m) => m.provider === current.provider && m.id === current.id);
  if (current && !inList) {
    lines.push(
      `- ${current.provider}/${current.id} — ${current.name ?? current.id}${formatModelAnnotations(current)}  ← current (outside the listed set)`,
    );
  }
  return lines;
}

/**
 * Formats a `list_models` result (single-agent or combined Pi + curated AGY).
 * When no AGY section and no hidden counts are present, output matches
 * `formatModelLines()` directly.
 */
export function formatModelsCatalog(payload: ModelsCatalogPayload): string {
  const hasCombinedAgy =
    payload.agent !== "agy" &&
    (payload.agy_available === true ||
      (payload.agy_models !== undefined && payload.agy_models.length > 0) ||
      (payload.agy_hidden_count ?? 0) > 0);

  if (payload.agent === "agy") {
    const lines = formatModelLines(payload.models, payload.current);
    const hidden = payload.agy_hidden_count ?? 0;
    if (hidden > 0) {
      lines.push(
        `(${hidden} unconfigured/hidden AGY model${hidden === 1 ? "" : "s"} omitted — configure ~/.pi/piper/models.json or pass include_all:true)`,
      );
    }
    return lines.length > 0 ? lines.join("\n") : "(no models available)";
  }

  if (!hasCombinedAgy) {
    const lines = formatModelLines(payload.models, payload.current);
    const piHidden = payload.pi_hidden_count ?? 0;
    if (piHidden > 0) {
      lines.push(`(${piHidden} hidden Pi model${piHidden === 1 ? "" : "s"} omitted — pass include_all:true)`);
    }
    return lines.length > 0 ? lines.join("\n") : "(no models available)";
  }

  const out: string[] = [];
  out.push("## Pi (headless:true supported)");
  const piLines = formatModelLines(payload.models, payload.current);
  if (piLines.length > 0) out.push(...piLines);
  else out.push("(no Pi models available)");
  const piHidden = payload.pi_hidden_count ?? 0;
  if (piHidden > 0) {
    out.push(`(${piHidden} hidden Pi model${piHidden === 1 ? "" : "s"} omitted — pass include_all:true)`);
  }

  out.push("");
  out.push('## AGY (agent:"agy", visible terminal only)');
  const agyLines = formatModelLines(payload.agy_models ?? []);
  if (agyLines.length > 0) out.push(...agyLines);
  const agyHidden = payload.agy_hidden_count ?? 0;
  if (agyHidden > 0) {
    out.push(
      `(${agyHidden} unconfigured/hidden AGY model${agyHidden === 1 ? "" : "s"} omitted — configure ~/.pi/piper/models.json or pass include_all:true)`,
    );
  } else if (agyLines.length === 0) {
    out.push('(no configured AGY models — configure ~/.pi/piper/models.json or pass agent:"agy", include_all:true)');
  }
  return out.join("\n");
}

const AGENT_PARAM = {
  type: "string",
  enum: ["pi", "agy"],
  description:
    "Agent to use: 'pi' (default) or 'agy', the Antigravity CLI. AGY is only offered " +
    "where the target can start it (its `device_info` lists it).",
};

const LIST_MODELS_AGENT_PARAM = {
  type: "string",
  enum: ["pi", "agy"],
  description:
    "Optional filter: omit to list Pi models plus configured AGY models on the host; " +
    "'pi' for Pi only; 'agy' for AGY only.",
};

/** The `agent` tool parameter for spawn_worktree, checked. It travels only
 *  when it is AGY, so pre-173 peers see the old shape. */
function agentField(agent: unknown): { ok: true; field: { agent?: "agy" } } | { ok: false; message: string } {
  const picked = parseAgentKind(agent);
  if (!picked.ok) return picked;
  return { ok: true, field: picked.agent === "agy" ? { agent: "agy" as const } : {} };
}

/** The `agent` parameter for list_models: absent/null means "both Pi + curated AGY"
 *  (omitted on the wire for pre-181 compat), explicit `"pi"` or `"agy"` filters. */
function listModelsAgentField(agent: unknown): { ok: true; field: { agent?: AgentKind } } | { ok: false; message: string } {
  if (agent === undefined || agent === null) return { ok: true, field: {} };
  const picked = parseAgentKind(agent);
  if (!picked.ok) return picked;
  return { ok: true, field: { agent: picked.agent } };
}

/** Format the single plan/28 ServerMessage reply into tool text. */
function _formatLocalReply(sm: ServerMessage): LocalOutcome {
  if (sm.type === "action_ok") {
    if (sm.action === "session_shutdown") {
      return {
        text: "OK: shutdown accepted. Finish your turn — the process exits when it settles.",
        ok: true,
      };
    }
    return { text: `OK: "${sm.action}" dispatched. Effects arrive through the normal channels.`, ok: true };
  }
  if (sm.type === "action_error") {
    return { text: `FAILED: "${sm.action}": ${sm.error}`, ok: false };
  }
  if (sm.type === "models_list") {
    return {
      text: formatModelsCatalog(sm),
      ok: true,
    };
  }
  if (sm.type === "error") {
    return { text: `FAILED: ${sm.message}`, ok: false };
  }
  return { text: JSON.stringify(sm), ok: false };
}

/** Send a `$rp_control` envelope via peer.request and format the
 *  `rp_control_result` reply. Never throws — transport errors surface as
 *  a failed outcome string. */
async function _remoteControl(
  peer: ControlPeer,
  target: string,
  ctrl: RpControlRequest["$rp_control"],
): Promise<LocalOutcome & { details?: RpControlResult["rp_control_result"] }> {
  let replyEnv: { body: unknown };
  try {
    replyEnv = await peer.request(target, { $rp_control: ctrl }, REMOTE_TIMEOUT_MS);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { text: `Remote control failed: ${msg}`, ok: false };
  }
  const res = (replyEnv.body as RpControlResult | null)?.rp_control_result;
  if (!res) {
    return { text: "Remote peer replied without a control result — likely an out-of-date remote-pi build.", ok: false };
  }
  if (!res.ok) {
    return { text: `FAILED on "${target}": ${res.error ?? "unknown error"}`, ok: false, details: res };
  }
  if (res.action === "list_models") {
    return {
      text: formatModelsCatalog({
        models: res.models ?? [],
        current: res.current,
        agent: res.agent,
        agy_models: res.agy_models,
        agy_available: res.agy_available,
        agy_hidden_count: res.agy_hidden_count,
        pi_hidden_count: res.pi_hidden_count,
      }),
      ok: true,
      details: res,
    };
  }
  if (res.action === "session_shutdown") {
    return {
      text: `OK on "${target}": shutdown accepted. The peer exits when its current turn settles and disappears from list_peers.`,
      ok: true,
      details: res,
    };
  }
  if (res.action === "spawn_worktree") {
    const where = res.path ? `\npath: ${res.path}` : "";
    const branch = res.branch ? `\nbranch: ${res.branch}` : "";
    return {
      text: `${res.message ?? "spawned"}${where}${branch}\nThe new session auto-joins the mesh — watch list_peers, then agent_send it a task.`,
      ok: true,
      details: res,
    };
  }
  return { text: `OK on "${target}": "${res.action}" dispatched.`, ok: true, details: res };
}

/** Resolve the target: self-address is refused (omit target instead),
 *  remote requires the mesh. Returns null for local execution.
 *
 *  A PRESENT-but-blank target ("" or whitespace) is an ERROR, never
 *  silently local (ai-review #107 r7) — an accidental " " would otherwise
 *  self-compact/reset, and session_reset is destructive. Matches the MCP
 *  side: same input, same semantics everywhere.
 *
 *  Local execution does NOT require a mesh peer (ai-review #107 r4): these
 *  tools only exist inside a running Pi session, and a local spawn's
 *  terminal joins per its own local config (auto_join_local /
 *  auto_start_relay) — same as the app's spawn path. */
function _resolveTarget(
  peer: ControlPeer | null,
  target: string | undefined,
): { error: string } | { target: string } | null {
  if (target === undefined || target === null) return null; // local
  const t = target.trim();
  if (t === "") {
    return {
      error: "target must be a peer address from list_peers (omit it entirely to act on your own session).",
    };
  }
  if (!peer) return { error: NOT_IN_SESSION };
  if (t === peer.address() || t === peer.name()) {
    return {
      error: `Refused: "${t}" is your own address — omit \`target\` to act on your own session.`,
    };
  }
  return { target: t };
}

export type PeerSessionAction = "compact" | "reset" | "shutdown";

/** What each `peer_session` action maps to: the `$rp_control` op for a remote target and the plan/28 message for a local dispatch. */
export const PEER_SESSION_ACTIONS = {
  compact: {
    op: "session_compact",
    local: (id: string): SessionActionMessage => ({ type: "session_compact", id }),
  },
  reset: {
    op: "session_new",
    local: (id: string): SessionActionMessage => ({ type: "session_new", id }),
  },
  shutdown: {
    op: "session_shutdown",
    local: (id: string): SessionActionMessage => ({ type: "session_shutdown", id, defer_if_busy: true }),
  },
} as const satisfies Record<
  PeerSessionAction,
  { op: RpControlOp; local: (id: string) => SessionActionMessage }
>;

/** The names the three actions had before `peer_session` merged them
 *  (`session_compact`, `session_reset`, `session_shutdown`). Registered as
 *  script-only aliases for one release, so a prompt that still names one
 *  works where scripts can run, at no prompt cost. */
export const PEER_SESSION_ALIASES = [
  {
    name: "session_compact",
    label: "Session Compact",
    action: "compact",
    summary: "compacts (summarizes and truncates) the context",
  },
  {
    name: "session_reset",
    label: "Session Reset",
    action: "reset",
    summary: "gives a session a fresh context in the same process (wipes the conversation)",
  },
  {
    name: "session_shutdown",
    label: "Session Shutdown",
    action: "shutdown",
    summary: "ends a session's process once its current turn settles",
  },
] as const satisfies ReadonlyArray<{
  name: string;
  label: string;
  action: PeerSessionAction;
  summary: string;
}>;

/** Runs one `peer_session` action: a remote target gets a `$rp_control`
 *  envelope, no target runs the plan/28 message through the app's own
 *  dispatch. Never throws; a refused or failed call is a failed outcome. */
async function runPeerSession(
  deps: SessionControlDeps,
  action: PeerSessionAction,
  target: string | undefined,
): Promise<LocalOutcome> {
  const spec = PEER_SESSION_ACTIONS[action];
  if (!spec) {
    const got = action === undefined ? "(missing)" : JSON.stringify(action);
    return { text: `Unknown peer_session action ${got}. Use compact, reset or shutdown.`, ok: false };
  }
  const peer = deps.getPeer();
  const t = _resolveTarget(peer, target);
  if (t && "error" in t) return { text: t.error, ok: false };
  const out =
    t && "target" in t
      ? await _remoteControl(peer!, t.target, { op: spec.op })
      : _formatLocalReply(await deps.dispatchLocal(spec.local(newControlId())));
  return { text: out.text, ok: out.ok };
}

export interface SessionControlToolOptions {
  /**
   * Register `list_models` and `model_set` for codemode scripts only
   * (`exposure: "codemode"`), so the model is not offered them. Default
   * `true`. Pass `false` where no script can reach them (the session has no
   * active `codemode` tool): they are then declared to the model as before.
   */
  modelToolsScriptOnly?: boolean;
}

/**
 * Whether a codemode script can call tools in this session: the `codemode`
 * tool is active. Pi restores the tool loadout (transcript, `defaultTools`,
 * `--tools`) before it emits `session_start`, so the answer is final only
 * there. False when the host does not report its active tools.
 */
export function scriptsCanCallTools(pi: ExtensionAPI): boolean {
  try {
    return pi.getActiveTools().includes("codemode");
  } catch {
    return false;
  }
}

export function registerSessionControlTools(
  pi: ExtensionAPI,
  deps: SessionControlDeps,
  options: SessionControlToolOptions = {},
): void {
  const TargetParam = {
    type: "string",
    description: TARGET_DESC,
  } as const;
  const modelToolExposure: ToolExposure | undefined = options.modelToolsScriptOnly === false
    ? undefined
    : "codemode";

  // ── peer_session (compact / reset / shutdown) ──────────────────────────────
  pi.registerTool<never, { ok: boolean }>({
    name: "peer_session",
    label: "Peer Session",
    description:
      "Compact, reset or shut down a Pi session, your own or a peer's by `target`. `compact` " +
      "summarizes and truncates the context; use it when a session is nearly full or before a " +
      "large new task. `reset` gives a FRESH context in the SAME process (wipes the " +
      "conversation, keeps the terminal); prefer it over spawn_worktree when the agent should " +
      "continue in place. `shutdown` ends the process gracefully: the reply goes out first, the " +
      "exit waits for the current turn to settle; uncommitted work stays in the worktree and the " +
      "terminal remains. Use it on finished workers; prefer reset to keep the process alive. " +
      "Resetting or shutting down YOUR OWN session mid-turn discards the conversation you are " +
      "in: do it only at a deliberate boundary (a milestone, an idle worker).",
    promptSnippet:
      "peer_session({action, target?}): compact (summarize the context), reset (fresh context, same process; destructive) or shutdown (end the process once its turn settles) on your own session (no target) or a peer's (address verbatim).",
    parameters: jsonSchema({
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["compact", "reset", "shutdown"],
          description:
            "compact: summarize the context. reset: fresh context, same process. " +
            "shutdown: end the process once its current turn settles.",
        },
        target: TargetParam,
      },
      required: ["action"],
    }),
    execute: async (_id, params) => {
      const { action, target } = params as { action: PeerSessionAction; target?: string };
      const out = await runPeerSession(deps, action, target);
      return { content: [{ type: "text", text: out.text }], details: { ok: out.ok } };
    },
  });

  // ── old names: script-only aliases of peer_session (one release) ───────────
  const AliasParams = jsonSchema({
    type: "object",
    properties: { target: TargetParam },
  });
  for (const alias of PEER_SESSION_ALIASES) {
    pi.registerTool<never, { ok: boolean }>({
      name: alias.name,
      label: alias.label,
      // Said in its own words, not only as an alias: a session whose transcript
      // still declares this name sees no other text for it.
      description:
        `Deprecated alias of peer_session({ action: "${alias.action}", target }). It ${alias.summary} ` +
        "on your own session (no target) or a peer's; same fields, same result. " +
        "Kept for one release so existing prompts keep working.",
      parameters: AliasParams,
      exposure: "codemode",
      execute: async (_id, params) => {
        const { target } = params as { target?: string };
        const out = await runPeerSession(deps, alias.action, target);
        return { content: [{ type: "text", text: out.text }], details: { ok: out.ok } };
      },
    });
  }

  // ── model_set (script-only where scripts run: tools.model_set in codemode) ──
  pi.registerTool<never, { ok: boolean }>({
    name: "model_set",
    label: "Model Set",
    exposure: modelToolExposure,
    description:
      "Switch the model of a session — your own when `target` is omitted, or another " +
      "agent's by address. Use list_models first to see what is available (each peer " +
      "has its OWN registry — a remote peer may offer different models than you). " +
      "Sets the LIVE model and persists it as the peer's default.",
    promptSnippet:
      "model_set({provider, model_id, target?}): switch model of self or a peer. list_models first.",
    parameters: jsonSchema({
      type: "object",
      properties: {
        provider: { type: "string", description: "Model provider, e.g. 'anthropic'." },
        model_id: { type: "string", description: "Model id from list_models, e.g. 'claude-opus-4-7'." },
        target: TargetParam,
      },
      required: ["provider", "model_id"],
    }),
    execute: async (_id, params) => {
      const { provider, model_id, target } = params as {
        provider: string;
        model_id: string;
        target?: string;
      };
      const peer = deps.getPeer();
      const t = _resolveTarget(peer, target);
      if (t && "error" in t) return { content: [{ type: "text", text: t.error }], details: { ok: false } };
      // ai-review #107 r7: same pre-check as spawn_worktree — fail fast on
      // malformed ids (local AND remote) instead of a generic registry
      // error from dispatch or the target.
      if (!SAFE_MODEL_TOKEN.test(provider) || !SAFE_MODEL_TOKEN.test(model_id)) {
        const msg = `invalid model identifier: ${provider}/${model_id}`;
        return { content: [{ type: "text", text: msg }], details: { ok: false } };
      }
      const ctrl: RpControlRequest["$rp_control"] = { op: "model_set", provider, model_id };
      const out = t && "target" in t
        ? await _remoteControl(peer!, t.target, ctrl)
        : _formatLocalReply(await deps.dispatchLocal({ type: "model_set", id: newControlId(), provider, model_id }));
      return { content: [{ type: "text", text: out.text }], details: { ok: out.ok } };
    },
  });

  // ── list_models (script-only where scripts run: tools.list_models in codemode) ──
  pi.registerTool<never, { ok: boolean }>({
    name: "list_models",
    label: "List Models",
    exposure: modelToolExposure,
    description:
      "List the models available to a session — your own host when `target` is " +
      "omitted, or a REMOTE peer's host by address (peers on other machines may " +
      "have different providers/auth configured). Includes configured strength " +
      "tiers (fast/mid/strong/frontier), UTC windows, and curated AGY models from " +
      "`~/.pi/piper/models.json` when AGY is available (unconfigured AGY models " +
      "are filtered out unless `include_all: true`). Use before model_set or spawn_worktree.",
    promptSnippet:
      "list_models({target?, agent?, include_all?}): Pi + configured AGY models with strength tiers (fast/mid/strong/frontier) and current model. Unconfigured AGY models are hidden unless include_all:true. Cheap; call freely.",
    parameters: jsonSchema({
      type: "object",
      properties: {
        target: TargetParam,
        agent: LIST_MODELS_AGENT_PARAM,
        include_all: {
          type: "boolean",
          description:
            "When true, include explicitly hidden models and all unconfigured AGY models (default: false).",
        },
      },
    }),
    execute: async (_id, params) => {
      const { target, agent, include_all } = params as {
        target?: string;
        agent?: string;
        include_all?: boolean;
      };
      const peer = deps.getPeer();
      const t = _resolveTarget(peer, target);
      if (t && "error" in t) return { content: [{ type: "text", text: t.error }], details: { ok: false } };
      // Plan/173 — an unknown agent is refused here, before anything is
      // dispatched or sent, instead of being read as Pi further down.
      const pickedAgent = listModelsAgentField(agent);
      if (!pickedAgent.ok) {
        return { content: [{ type: "text", text: pickedAgent.message }], details: { ok: false } };
      }
      const includeField = include_all === true ? { include_all: true as const } : {};
      const out = t && "target" in t
        ? await _remoteControl(peer!, t.target, { op: "list_models", ...pickedAgent.field, ...includeField })
        : _formatLocalReply(await deps.dispatchLocal({
          type: "list_models",
          id: newControlId(),
          ...pickedAgent.field,
          ...includeField,
        }));
      return { content: [{ type: "text", text: out.text }], details: { ok: out.ok } };
    },
  });

  // ── spawn_worktree ─────────────────────────────────────────────────────────
  pi.registerTool<never, { ok: boolean; path?: string; branch?: string }>({
    name: "spawn_worktree",
    label: "Spawn Worktree Session",
    description:
      "Create a git worktree off a base repo and start a FRESH Pi session there in a " +
      "visible terminal (running `pi`, optionally with `--model provider/model_id`). " +
      "The new session auto-joins the mesh as its own peer — poll list_peers, then " +
      "agent_send it a task. Reuses existing worktrees when the branch/folder already " +
      "exists (re-tap semantics). `target` runs the spawn on ANOTHER machine; omit for " +
      "your own. Default base = the session cwd; branch defaults to `work/<timestamp>`. " +
      "`headless:true` (plan/167) spawns an invisible transient worker under the " +
      "Piper supervisor (`pi --mode rpc`) instead of a terminal window — same mesh " +
      "behavior, plus auto-restart with session resume while it lives; requires the " +
      "supervisor to be running. `agent:'agy'` starts the Antigravity CLI there instead " +
      "of Pi (`remote-pi agy`; visible terminal only; its chat is not in the app). " +
      "`thinking` starts the Pi at a thinking level (off…max), with or without a model.",
    promptSnippet:
      "spawn_worktree({branch?, base?, provider?, model_id?, thinking?, headless?, agent?, target?}): worktree + fresh pi session (auto-joins mesh; headless:true = invisible supervisor worker; agent:'agy' = AGY instead of Pi; thinking = start level). Watch list_peers, then agent_send the task.",
    parameters: jsonSchema({
      type: "object",
      properties: {
        branch: {
          type: "string",
          description: "Branch to create in the worktree (validated by git). Default `work/<timestamp>`.",
        },
        base: {
          type: "string",
          description: "Base repo path. Default: the (target) session's cwd.",
        },
        provider: { type: "string", description: "Optional model provider for the spawned session's `pi --model`." },
        model_id: { type: "string", description: "Optional model id — requires provider." },
        thinking: {
          type: "string",
          enum: [...SPAWN_THINKING_LEVELS],
          description:
            "Thinking level the new Pi starts with (pi --thinking). Valid without a model; Pi only.",
        },
        headless: {
          type: "boolean",
          description:
            "Spawn an invisible transient worker (`pi --mode rpc` under the Piper supervisor) " +
            "instead of a visible terminal. Requires the supervisor; end the worker with " +
            "peer_session({ action: \"shutdown\", target }).",
        },
        agent: AGENT_PARAM,
        target: TargetParam,
      },
    }),
    execute: async (_id, params) => {
      const { branch, base, provider, model_id, headless, agent, target, thinking } = params as {
        branch?: string;
        base?: string;
        provider?: string;
        model_id?: string;
        headless?: boolean;
        agent?: string;
        target?: string;
        thinking?: string;
      };
      const peer = deps.getPeer();
      const t = _resolveTarget(peer, target);
      if (t && "error" in t) return { content: [{ type: "text", text: t.error }], details: { ok: false } };
      // Plan/173 — same rule as list_models: an unknown agent is refused here,
      // before a worktree could be created for the wrong one.
      const pickedAgent = agentField(agent);
      if (!pickedAgent.ok) {
        return { content: [{ type: "text", text: pickedAgent.message }], details: { ok: false } };
      }
      if ((provider && !model_id) || (!provider && model_id)) {
        const msg = "spawn_worktree requires both provider and model_id (or neither).";
        return { content: [{ type: "text", text: msg }], details: { ok: false } };
      }
      if (provider && model_id && (!SAFE_MODEL_TOKEN.test(provider) || !SAFE_MODEL_TOKEN.test(model_id))) {
        const msg = `invalid model identifier: ${provider}/${model_id}`;
        return { content: [{ type: "text", text: msg }], details: { ok: false } };
      }
      // The JSON schema's enum is a hint to the model, not a guard: an
      // unknown level is refused here, before a worktree could be created
      // for a spawn that never starts.
      const pickedThinking = parseSpawnThinking(thinking);
      if (!pickedThinking.ok) {
        return { content: [{ type: "text", text: pickedThinking.message }], details: { ok: false } };
      }
      const thinkingField = pickedThinking.level ? { thinking: pickedThinking.level } : {};
      // Refused on the caller's side too: a NEW caller must never send the
      // combination to an OLD peer, which does not know `thinking` and would
      // start AGY without it. That half success is what the refusal prevents.
      if (pickedAgent.field.agent === "agy" && pickedThinking.level) {
        return { content: [{ type: "text", text: AGY_THINKING_PROBLEM }], details: { ok: false } };
      }
      if (t && "target" in t) {
        const out = await _remoteControl(peer!, t.target, {
          op: "spawn_worktree",
          ...(branch ? { branch } : {}),
          ...(base ? { base } : {}),
          ...(provider && model_id ? { provider, model_id } : {}),
          ...(headless ? { headless: true } : {}),
          ...pickedAgent.field,
          ...thinkingField,
        });
        return { content: [{ type: "text", text: out.text }], details: { ok: out.ok } };
      }
      const r = await deps.spawnWorktreeLocal({ base: base ?? null, branch: branch ?? null, provider: provider ?? null, model_id: model_id ?? null, headless: headless === true, ...pickedAgent.field, ...thinkingField });
      // ai-review #113 L2 — headless replies already carry their own mesh
      // hints (address + agent_send/session_shutdown); appending the generic
      // visible-path line would duplicate (and slightly contradict) them.
      const text = r.ok
        ? headless === true
          ? `${r.message}\npath: ${r.path ?? "?"}\nbranch: ${r.branch ?? "?"}`
          : `${r.message}\npath: ${r.path ?? "?"}\nbranch: ${r.branch ?? "?"}\nThe new session auto-joins the mesh — watch list_peers, then agent_send it a task.`
        : r.message;
      return {
        content: [{ type: "text", text }],
        details: { ok: r.ok, ...(r.ok && r.path ? { path: r.path } : {}), ...(r.ok && r.branch ? { branch: r.branch } : {}) },
      };
    },
  });
}

// Re-exports for index.ts wiring (single import site for the control surface).
export type { RpControlOp };
