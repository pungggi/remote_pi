/**
 * Plan/173 stage A2 — from an agent choice to the command a terminal runs.
 *
 * The app can start one of two agents in a folder. Both are a command line a
 * terminal (Windows Terminal tab, console window, detached tmux session) runs
 * in the project folder:
 *
 *   agent  fresh              continue           resume a stored session
 *   pi     `pi`               `pi --continue`    `pi --session-id <id>`
 *   agy    `remote-pi agy`    —                  —
 *
 * plus the optional start model: `--model <provider>/<id>` for Pi and
 * `--model <id>` for AGY (it has no provider half; the display provider the
 * app sends never reaches the command line).
 *
 * Why the `remote-pi agy` wrapper rather than `agy`: the wrapper installs the
 * mesh plugin and sets the environment, so the AGY session is a mesh peer
 * from its first turn.
 *
 * **The start model applies to that one session.** It is a command-line flag,
 * not a settings write: Pi's saved default model stays what it was, so a
 * choice made for one session does not move every other session.
 *
 * Pure: string building and checks only. Platform dispatch stays in
 * `./open_terminal.ts`, the AGY catalogue in `./agent_models.ts`.
 */

import type { AgentKind, SpawnThinkingLevel } from "../protocol/types.js";
import { AGY_THINKING_PROBLEM, SAFE_MODEL_TOKEN, SPAWN_THINKING_LEVELS } from "../protocol/types.js";

/** What the started agent should do about existing conversations. */
export type AgentResume =
  | { kind: "new" }
  | { kind: "continue" }
  /** Open the session with that id in the folder. Pi creates it when no such
   *  session was saved. Why: a session gets its file with its first message,
   *  so the id of a session that was only opened, or whose file was deleted,
   *  must not fail the start. `pi --session <id>` exits on a missing file
   *  (issue #142); `--session-id` opens or creates. */
  | { kind: "session-id"; id: string };

/** The command run for `agent: "agy"`. */
export const AGY_LAUNCH_COMMAND = "remote-pi agy";

export interface AgentCommandInput {
  agent: AgentKind;
  /** Pi only. AGY has no session resume on this path; it always starts
   *  fresh in the folder. */
  resume?: AgentResume;
  /** Both halves validated by the caller (`parseAgentSelection`); checked
   *  again here because this string reaches a shell. */
  model?: { provider: string; model_id: string } | null;
  /** Pi only: the thinking level the session starts with. Valid without a
   *  model. AGY has no thinking flag, so `buildAgentCommand` refuses it. */
  thinking?: SpawnThinkingLevel | null;
}

/** Safe charset for a stored Pi `sessionId` before shell interpolation
 *  (Issue #142 review L4 — prevents single-quote breakout on POSIX `sh -c`). */
export const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/;

export function isSafeSessionId(id: string): boolean {
  return SAFE_SESSION_ID.test(id);
}

/** Escape a string for single-quoted interpolation in PowerShell and POSIX
 *  shells (`'` becomes `''`). Session ids are plain tokens, so this is a
 *  guard for a value nothing composes today. */
export function shellSingleQuote(s: string): string {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function assertToken(kind: string, value: string): void {
  if (!SAFE_MODEL_TOKEN.test(value)) {
    throw new RangeError(`invalid model ${kind}: ${JSON.stringify(value)}`);
  }
}

/** ` --model <provider>/<id>`, or an empty string without a model. */
export function piModelFlag(model: AgentCommandInput["model"]): string {
  if (!model) return "";
  assertToken("provider", model.provider);
  assertToken("id", model.model_id);
  return ` --model ${model.provider}/${model.model_id}`;
}

/** ` --thinking <level>`, or an empty string without a level.
 *
 *  The level is checked against the CLI's set again here because the result
 *  reaches a command line. On the spawn path this check cannot fire: the
 *  level was narrowed by `parseSpawnThinking` first. It serves the direct
 *  callers of this exported builder, today and after a refactor. */
export function piThinkingFlag(thinking: AgentCommandInput["thinking"]): string {
  if (thinking === undefined || thinking === null) return "";
  if (!(SPAWN_THINKING_LEVELS as readonly string[]).includes(thinking)) {
    throw new RangeError(`invalid thinking level: ${JSON.stringify(thinking)}`);
  }
  return ` --thinking ${thinking}`;
}

/**
 * The command a terminal runs for this agent. Throws a RangeError on a model
 * token that must not reach a command line; callers turn that into an
 * `ok:false` reply.
 */
export function buildAgentCommand(input: AgentCommandInput): string {
  if (input.agent === "agy") {
    if (input.thinking) {
      throw new RangeError(AGY_THINKING_PROBLEM);
    }
    let modelFlag = "";
    if (input.model) {
      assertToken("id", input.model.model_id);
      modelFlag = ` --model ${input.model.model_id}`;
    }
    return `${AGY_LAUNCH_COMMAND}${modelFlag}`;
  }
  const resume = input.resume ?? { kind: "new" as const };
  let base = "pi";
  if (resume.kind === "continue") base = "pi --continue";
  if (resume.kind === "session-id") base = `pi --session-id ${shellSingleQuote(resume.id)}`;
  return `${base}${piModelFlag(input.model)}${piThinkingFlag(input.thinking)}`;
}
