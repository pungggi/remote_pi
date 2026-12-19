import { realpathSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { composeAddress, sanitizeMeshName } from "./broker.js";
import {
  MAX_ENTRIES_PER_BOARD,
  MAX_KEY_LENGTH,
  MAX_TEXT_LENGTH,
  MAX_TOPIC_LENGTH,
  READ_MAX_ENTRIES,
  READ_PREVIEW_CHARS,
  blackboardPut,
  blackboardRead,
  blackboardUpdate,
  previewText,
  type BlackboardAction,
  type BlackboardEntry,
  type PutBlackboardResult,
  type ReadBlackboardResult,
  type UpdateBlackboardResult,
} from "./blackboard.js";
import { defaultAgentName, loadLocalConfig } from "./local_config.js";

// Hand-written JSON Schema literals, like session/tools.ts and inbox_tools.ts
// (plan/143): pi validates plain JSON Schema natively, and typebox is too
// heavy for the thin entry's static graph.
const jsonSchema = (s: object) => s as unknown as never;

export interface BlackboardToolDeps {
  /** Session working directory (fallback when `ctx.cwd` is absent). */
  getCwd: () => string;
  /** Caller mesh address (`<cwd>@<name>`), or null when not joined to the mesh. */
  getAddress: () => string | null;
  /** Optional overrides for tests. */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  resolveGitRoot?: (cwd: string) => Promise<string | null>;
}

export interface ReadDetails {
  ok: boolean;
  mode?: "entry" | "list";
  boardPath?: string;
  revision?: number;
  entry?: BlackboardEntry | null;
  entries?: BlackboardEntry[];
  total?: number;
  hidden?: number;
  damaged?: boolean;
  error?: string;
}

export interface PutDetails {
  ok: boolean;
  boardPath?: string;
  revision?: number;
  created?: boolean;
  entry?: BlackboardEntry;
  conflict?: boolean;
  currentVersion?: number;
  damaged?: boolean;
  error?: string;
}

export interface UpdateDetails {
  ok: boolean;
  boardPath?: string;
  revision?: number;
  action?: BlackboardAction;
  entry?: BlackboardEntry;
  damaged?: boolean;
  error?: string;
}

function textResult<T>(text: string, details: T) {
  return { content: [{ type: "text" as const, text }], details };
}

function resolveCwd(ctx: unknown, getCwd: () => string): string {
  const raw = (ctx as { cwd?: unknown } | null | undefined)?.cwd;
  if (typeof raw === "string" && raw.length > 0) return raw;
  return getCwd();
}

export function canonicalizeCallerCwd(cwd: string): string {
  try {
    return realpathSync.native(cwd);
  } catch {
    try {
      return realpathSync(cwd);
    } catch {
      return cwd;
    }
  }
}

export function resolveCaller(cwd: string, getAddress: () => string | null): string {
  const addr = getAddress();
  if (addr && addr.length > 0) return addr;
  const canonCwd = canonicalizeCallerCwd(cwd);
  const cfg = loadLocalConfig(canonCwd);
  const name = sanitizeMeshName(cfg.agent_name || defaultAgentName(canonCwd));
  return composeAddress({ cwd: canonCwd, name });
}

function findForeignKeys(raw: Record<string, unknown>, allowed: readonly string[]): string[] {
  const allowedSet = new Set(allowed);
  return Object.keys(raw)
    .filter((key) => !allowedSet.has(key))
    .sort();
}

export function formatBlackboardRead(result: ReadBlackboardResult, requestedKey?: string): string {
  if (!result.ok) return result.error;
  if (result.mode === "entry") {
    if (!result.entry) {
      return `Entry "${requestedKey ?? ""}" not found (board revision ${result.revision}).`;
    }
    const e = result.entry;
    return [
      `key: ${e.key}`,
      `state: ${e.state}`,
      `version: ${e.version}`,
      `revision: ${e.revision}`,
      `author: ${e.author}`,
      `assignee: ${e.assignee ?? "(none)"}`,
      `topic: ${e.topic ?? "(none)"}`,
      `updatedAt: ${new Date(e.updatedAt).toISOString()}`,
      "",
      e.text,
    ].join("\n");
  }

  if (result.entries.length === 0) {
    return result.revision === 0
      ? "Blackboard is empty (revision 0)."
      : `No matching entries on the blackboard (revision ${result.revision}).`;
  }

  const header =
    result.hidden > 0
      ? `Blackboard (revision ${result.revision}, showing ${result.entries.length} of ${result.total} matching):`
      : `Blackboard (revision ${result.revision}, ${result.total} matching):`;
  const lines: string[] = [header];
  for (const e of result.entries) {
    const topicPart = e.topic ? `, topic=${e.topic}` : "";
    const assigneePart = e.assignee ? `, assignee=${e.assignee}` : "";
    lines.push(
      `- [${e.state}] ${e.key} (v${e.version}, rev ${e.revision}${topicPart}, author=${e.author}${assigneePart})`,
    );
    lines.push(`  "${previewText(e.text, READ_PREVIEW_CHARS)}"`);
  }
  if (result.hidden > 0) {
    lines.push(
      `- … and ${result.hidden} more (filter by state, topic, or sinceRevision=${result.revision})`,
    );
  }
  return lines.join("\n");
}

export function formatBlackboardPut(result: PutBlackboardResult): string {
  if (!result.ok) return result.error;
  const verb = result.created ? "Created" : "Updated";
  const topicPart = result.entry.topic ? `, topic=${result.entry.topic}` : "";
  return (
    `${verb} "${result.entry.key}" (v${result.entry.version}, rev ${result.revision}, ` +
    `state=${result.entry.state}${topicPart}).`
  );
}

export function formatBlackboardUpdate(result: UpdateBlackboardResult): string {
  if (!result.ok) return result.error;
  const e = result.entry;
  switch (result.action) {
    case "claim":
      return `Claimed "${e.key}" by ${e.assignee ?? e.author} (v${e.version}, rev ${result.revision}).`;
    case "release":
      return `Released "${e.key}" (state=${e.state}, v${e.version}, rev ${result.revision}).`;
    case "done":
      return `Marked "${e.key}" done (v${e.version}, rev ${result.revision}).`;
    case "reopen":
      return `Reopened "${e.key}" (state=${e.state}, v${e.version}, rev ${result.revision}).`;
    case "remove":
      return `Removed "${e.key}" (rev ${result.revision}).`;
  }
}

export const BLACKBOARD_TOOL_METADATA = {
  read: {
    name: "blackboard_read",
    label: "Blackboard Read",
    description:
      "Read shared project notes and tasks from this repository's local blackboard " +
      "(shared across worktrees of the same main repo on this machine). With `key`, " +
      `returns one full entry. Otherwise lists at most ${READ_MAX_ENTRIES} entries ` +
      `with ${READ_PREVIEW_CHARS}-character previews. Use \`sinceRevision\` to poll ` +
      "cheaply for changes after a known board revision.",
    fields: {
      key: "Optional entry key. When given, returns that one full entry instead of a list.",
      sinceRevision:
        "Optional board revision number. Returns only entries changed after that revision.",
      state: "Optional state filter when listing entries.",
      topic: "Optional exact topic filter when listing entries.",
    },
  },
  put: {
    name: "blackboard_put",
    label: "Blackboard Put",
    description:
      "Create an open entry (version 1) or replace an existing entry's text " +
      "(version + 1) on the project's shared blackboard. Pass `expectedVersion` " +
      "for optimistic concurrency; omit it for last-write-wins. Limits: " +
      `${MAX_ENTRIES_PER_BOARD} entries per board, ${MAX_TEXT_LENGTH} chars of text, ` +
      `${MAX_TOPIC_LENGTH} chars of topic. Never store credentials.`,
    fields: {
      key: `Readable entry key (1-${MAX_KEY_LENGTH} chars: a-z, 0-9, ., _, -).`,
      text: `Entry text (1-${MAX_TEXT_LENGTH} chars). One fact or task per entry.`,
      topic: `Optional free label (up to ${MAX_TOPIC_LENGTH} chars); empty string clears it.`,
      expectedVersion:
        "Optional optimistic-concurrency guard. Refuses the write if the entry's current version differs.",
    },
  },
  update: {
    name: "blackboard_update",
    label: "Blackboard Update",
    description:
      "Update task state on the project's shared blackboard: `claim` (sets you as " +
      "assignee and state=claimed; refused if another address holds it), `release` " +
      "(state=open), `done` (state=done), `reopen` (state=open), or `remove` " +
      "(allowed to the author of the entry, and to anyone once done).",
    fields: {
      key: "Key of the existing entry to update.",
      action:
        "claim (assigns caller, state=claimed), release (state=open), done (state=done), reopen (state=open), or remove (author only, or anyone when done).",
    },
  },
} as const;

export interface BlackboardToolHandlers {
  read: (params: unknown, ctx?: unknown) => Promise<{ content: Array<{ type: "text"; text: string }>; details: ReadDetails }>;
  put: (params: unknown, ctx?: unknown) => Promise<{ content: Array<{ type: "text"; text: string }>; details: PutDetails }>;
  update: (params: unknown, ctx?: unknown) => Promise<{ content: Array<{ type: "text"; text: string }>; details: UpdateDetails }>;
}

/**
 * Shared execution + formatting handlers used by both the Pi extension tools
 * and the MCP server (`mesh_server.ts`), so parameter validation, library
 * calls, and text output stay identical across runtimes.
 */
export function createBlackboardToolHandlers(deps: BlackboardToolDeps): BlackboardToolHandlers {
  return {
    read: async (params, ctx) => {
      const raw = (params ?? {}) as unknown as Record<string, unknown>;
      const foreign = findForeignKeys(raw, ["key", "sinceRevision", "state", "topic"]);
      if (foreign.length > 0) {
        const error =
          `Rejected: invalid blackboard_read arguments. Accepted fields: key, sinceRevision, state, topic. ` +
          `Foreign fields detected: ${foreign.join(", ")}.`;
        return textResult(error, { ok: false, error } satisfies ReadDetails);
      }

      const cwd = resolveCwd(ctx, deps.getCwd);
      const result = await blackboardRead({
        cwd,
        key: raw["key"],
        sinceRevision: raw["sinceRevision"],
        state: raw["state"],
        topic: raw["topic"],
        env: deps.env,
        now: deps.now,
        resolveGitRoot: deps.resolveGitRoot,
      });
      const requestedKey = typeof raw["key"] === "string" ? raw["key"] : undefined;
      return textResult(formatBlackboardRead(result, requestedKey), result satisfies ReadDetails);
    },

    put: async (params, ctx) => {
      const raw = (params ?? {}) as unknown as Record<string, unknown>;
      const foreign = findForeignKeys(raw, ["key", "text", "topic", "expectedVersion"]);
      if (foreign.length > 0) {
        const error =
          `Rejected: invalid blackboard_put arguments. Required fields: key, text (optional: topic, expectedVersion). ` +
          `Foreign fields detected: ${foreign.join(", ")}.`;
        return textResult(error, { ok: false, error } satisfies PutDetails);
      }

      const cwd = resolveCwd(ctx, deps.getCwd);
      const author = resolveCaller(cwd, deps.getAddress);
      const result = await blackboardPut({
        cwd,
        key: raw["key"],
        text: raw["text"],
        topic: raw["topic"],
        expectedVersion: raw["expectedVersion"],
        author,
        env: deps.env,
        now: deps.now,
        resolveGitRoot: deps.resolveGitRoot,
      });
      return textResult(formatBlackboardPut(result), result satisfies PutDetails);
    },

    update: async (params, ctx) => {
      const raw = (params ?? {}) as unknown as Record<string, unknown>;
      const foreign = findForeignKeys(raw, ["key", "action"]);
      if (foreign.length > 0) {
        const error =
          `Rejected: invalid blackboard_update arguments. Required fields: key, action. ` +
          `Foreign fields detected: ${foreign.join(", ")}.`;
        return textResult(error, { ok: false, error } satisfies UpdateDetails);
      }

      const cwd = resolveCwd(ctx, deps.getCwd);
      const caller = resolveCaller(cwd, deps.getAddress);
      const result = await blackboardUpdate({
        cwd,
        key: raw["key"],
        action: raw["action"],
        caller,
        env: deps.env,
        now: deps.now,
        resolveGitRoot: deps.resolveGitRoot,
      });
      return textResult(formatBlackboardUpdate(result), result satisfies UpdateDetails);
    },
  };
}

/** State changes of the `blackboard` tool: the five actions the former `blackboard_update` took. */
const STATE_ACTIONS = [
  "claim", "release", "done", "reopen", "remove",
] as const satisfies readonly BlackboardAction[];

/** Every `action` the `blackboard` tool takes: `read`, `put`, then a state change. */
export const BLACKBOARD_TOOL_ACTIONS = ["read", "put", ...STATE_ACTIONS] as const;
export type BlackboardToolAction = (typeof BLACKBOARD_TOOL_ACTIONS)[number];

type BlackboardActionGroup = "read" | "put" | "update";

/** The fields each group accepts next to `action` itself. */
const ACTION_FIELDS: Record<BlackboardActionGroup, readonly string[]> = {
  read: ["key", "sinceRevision", "state", "topic"],
  put: ["key", "text", "topic", "expectedVersion"],
  update: ["key"],
};

type BlackboardDetails = ReadDetails | PutDetails | UpdateDetails;

/** Which handler runs an `action`: `read`, `put`, or `update` for a state change. Null for any other value. */
function actionGroup(action: unknown): BlackboardActionGroup | null {
  if (action === "read" || action === "put") return action;
  return typeof action === "string" && (STATE_ACTIONS as readonly string[]).includes(action)
    ? "update"
    : null;
}

/**
 * Plan/184 — Shared project blackboard tools for Pi sessions.
 *
 * One tool is declared to the model: `blackboard({ action, ... })` with `action`
 * being `read`, `put`, or one of the five state changes. The three names it
 * replaced (`blackboard_read`, `blackboard_put`, `blackboard_update`) stay
 * registered as script-only aliases for one release (`exposure: "codemode"`,
 * called as `tools.blackboard_read(...)`), so existing prompts keep working
 * at no prompt cost. MCP peers keep the three separate tools
 * (`mesh_server.ts`); both surfaces share the handlers below.
 */
export function registerBlackboardTools(pi: ExtensionAPI, deps: BlackboardToolDeps): void {
  const meta = BLACKBOARD_TOOL_METADATA;
  const handlers = createBlackboardToolHandlers(deps);

  // ── blackboard (the declared tool) ─────────────────────────────────────────
  pi.registerTool<never, BlackboardDetails>({
    name: "blackboard",
    label: "Blackboard",
    description:
      "Shared project blackboard for notes and tasks: plain JSON, one board per repository, shared " +
      "across its worktrees. `read` returns one full entry by `key`, or up to 30 entries as " +
      "160-character previews. `put` creates an entry (version 1) or replaces its text " +
      "(version + 1). `claim`, `release`, `done`, `reopen` and `remove` change an entry's state: " +
      "`claim` makes you its assignee and is refused while another address holds it; `remove` is " +
      "allowed to the author, and to anyone once the entry is done. At most 200 entries per board. " +
      "Never store credentials.",
    promptSnippet:
      "blackboard({action: read|put|claim|release|done|reopen|remove, key?, text?, topic?, expectedVersion?, sinceRevision?, state?}): shared per-repo notes and tasks. put needs key + text; a state change needs key. One fact per entry; no credentials.",
    parameters: jsonSchema({
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...BLACKBOARD_TOOL_ACTIONS],
          description:
            "read: one entry by key, or a list. put: create or replace an entry (key + text). " +
            "claim (you become its assignee), release or reopen (back to open), done, remove: change " +
            "an entry's state (key).",
        },
        key: { type: "string", description: meta.put.fields.key },
        text: { type: "string", description: meta.put.fields.text },
        topic: {
          type: "string",
          description:
            "put: optional label up to 64 chars (an empty string clears it). read: only entries with " +
            "this exact topic.",
        },
        expectedVersion: {
          type: "integer",
          minimum: 1,
          description:
            "put only. Refuses the write unless the entry's current version is this one.",
        },
        sinceRevision: {
          type: "integer",
          minimum: 0,
          description:
            "read only. Only entries changed after this board revision (cheap polling).",
        },
        state: {
          type: "string",
          enum: ["open", "claimed", "done"],
          description: "read only. Lists only entries in this state.",
        },
      },
      required: ["action"],
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const { action, ...rest } = (params ?? {}) as { action?: unknown } & Record<string, unknown>;
      const fail = (error: string) =>
        textResult(error, { ok: false, error } satisfies ReadDetails & PutDetails & UpdateDetails);
      const group = actionGroup(action);
      if (!group) {
        return fail(
          `Rejected: invalid blackboard arguments. "action" is required and must be one of ` +
          `${BLACKBOARD_TOOL_ACTIONS.join(", ")}; got ${action === undefined ? "(missing)" : JSON.stringify(action)}.`,
        );
      }
      const accepted = ACTION_FIELDS[group];
      const foreign = findForeignKeys(rest, accepted);
      if (foreign.length > 0) {
        return fail(
          `Rejected: invalid blackboard arguments for action "${action}". Accepted fields: ${accepted.join(", ")}. ` +
          `Foreign fields detected: ${foreign.join(", ")}.`,
        );
      }
      if (group === "put" && (rest["key"] === undefined || rest["text"] === undefined)) {
        return fail(
          "Rejected: invalid blackboard arguments. action \"put\" requires the fields \"key\" and \"text\".",
        );
      }
      if (group === "update") return handlers.update({ key: rest["key"], action }, ctx);
      return handlers[group](rest, ctx);
    },
  });

  const ReadParams = jsonSchema({
    type: "object",
    properties: {
      key: {
        type: "string",
        description: meta.read.fields.key,
      },
      sinceRevision: {
        type: "integer",
        minimum: 0,
        description: meta.read.fields.sinceRevision,
      },
      state: {
        type: "string",
        enum: ["open", "claimed", "done"],
        description: meta.read.fields.state,
      },
      topic: {
        type: "string",
        description: meta.read.fields.topic,
      },
    },
  });

  const PutParams = jsonSchema({
    type: "object",
    properties: {
      key: {
        type: "string",
        description: meta.put.fields.key,
      },
      text: {
        type: "string",
        description: meta.put.fields.text,
      },
      topic: {
        type: "string",
        description: meta.put.fields.topic,
      },
      expectedVersion: {
        type: "integer",
        minimum: 1,
        description: meta.put.fields.expectedVersion,
      },
    },
    required: ["key", "text"],
  });

  const UpdateParams = jsonSchema({
    type: "object",
    properties: {
      key: {
        type: "string",
        description: meta.update.fields.key,
      },
      action: {
        type: "string",
        enum: ["claim", "release", "done", "reopen", "remove"],
        description: meta.update.fields.action,
      },
    },
    required: ["key", "action"],
  });

  // ── old names: script-only aliases of `blackboard` (one release) ───────────
  // No promptSnippet on purpose: a session that still declares one of these
  // (its transcript recorded the name before the merge) should not also
  // spend a line of the system prompt on it.
  pi.registerTool<never, ReadDetails>({
    name: meta.read.name,
    label: meta.read.label,
    description:
      "Deprecated alias of blackboard({ action: \"read\" }). It reads one full entry by key, or " +
      "lists up to 30 entries as 160-character previews; same fields, same result. " +
      "Kept for one release so existing prompts keep working.",
    parameters: ReadParams,
    exposure: "codemode",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => handlers.read(params, ctx),
  });

  pi.registerTool<never, PutDetails>({
    name: meta.put.name,
    label: meta.put.label,
    description:
      "Deprecated alias of blackboard({ action: \"put\" }). It creates an entry or replaces its " +
      "text; same fields, same result. Kept for one release so existing prompts keep working.",
    parameters: PutParams,
    exposure: "codemode",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => handlers.put(params, ctx),
  });

  pi.registerTool<never, UpdateDetails>({
    name: meta.update.name,
    label: meta.update.label,
    description:
      "Deprecated alias of blackboard({ action: <claim|release|done|reopen|remove>, key }). It " +
      "changes an entry's state; same fields, same result. Kept for one release so existing " +
      "prompts keep working.",
    parameters: UpdateParams,
    exposure: "codemode",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => handlers.update(params, ctx),
  });
}
