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
    promptSnippet:
      "blackboard_read({key?, sinceRevision?, state?, topic?}): reads one full entry (with key) or lists up to 30 shared project entries (160-char previews).",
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
    promptSnippet:
      "blackboard_put({key, text, topic?, expectedVersion?}): creates or updates a shared project blackboard entry (one fact per entry; no credentials).",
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
    promptSnippet:
      "blackboard_update({key, action}): claim | release | done | reopen | remove a shared project blackboard entry.",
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

/**
 * Plan/184 — Shared project blackboard tools for Pi sessions:
 *   - `blackboard_read`
 *   - `blackboard_put`
 *   - `blackboard_update`
 */
export function registerBlackboardTools(pi: ExtensionAPI, deps: BlackboardToolDeps): void {
  const meta = BLACKBOARD_TOOL_METADATA;
  const handlers = createBlackboardToolHandlers(deps);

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

  pi.registerTool<never, ReadDetails>({
    name: meta.read.name,
    label: meta.read.label,
    description: meta.read.description,
    promptSnippet: meta.read.promptSnippet,
    parameters: ReadParams,
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => handlers.read(params, ctx),
  });

  pi.registerTool<never, PutDetails>({
    name: meta.put.name,
    label: meta.put.label,
    description: meta.put.description,
    promptSnippet: meta.put.promptSnippet,
    parameters: PutParams,
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => handlers.put(params, ctx),
  });

  pi.registerTool<never, UpdateDetails>({
    name: meta.update.name,
    label: meta.update.label,
    description: meta.update.description,
    promptSnippet: meta.update.promptSnippet,
    parameters: UpdateParams,
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => handlers.update(params, ctx),
  });
}
