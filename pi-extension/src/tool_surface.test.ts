import { describe, expect, test } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SeenReceipts } from "./session/receipts.js";
import { registerAgentTools } from "./session/tools.js";
import { registerInboxTools } from "./session/inbox_tools.js";
import { registerBlackboardTools } from "./session/blackboard_tools.js";
import { registerSessionControlTools } from "./session/control_tools.js";
import { registerShowFileTool, registerShowImageTool } from "./images/pipeline.js";

/**
 * The prompt surface of the extension: which tools Pi declares to the model,
 * which ones only a codemode script can call, and what the declared ones
 * cost. Pi measures nothing here, so a description that grows one sentence
 * at a time is invisible until the prompt is twice the size. This file makes
 * the cost a failing test.
 *
 * The measure is the one the tool audit uses: the characters of the tool
 * definition Pi sends (`{ name, description, parameters }`), divided by 3.5
 * characters per token. `pnpm exec tsx scripts/tool-surface-tokens.ts` prints
 * the same table per tool.
 */

const CHARS_PER_TOKEN = 3.5;

/** The tools the model is offered. Everything else is reachable from scripts only. */
const DECLARED = [
  "agent_send",
  "list_peers",
  "spawn_worktree",
  "show_file",
  "show_image",
  "peer_session",
  "blackboard",
  "mesh_inbox",
];

/** The model tools: script-only where the session runs scripts, declared where it cannot. */
const MODEL_TOOLS = ["list_models", "model_set"];

/** Names a codemode script calls as `tools.<name>`; Pi lists the names and nothing else. */
const SCRIPT_ONLY = [
  ...MODEL_TOOLS,
  "session_compact",
  "session_reset",
  "session_shutdown",
  "blackboard_read",
  "blackboard_put",
  "blackboard_update",
  "mesh_inbox_peek",
  "mesh_inbox_take",
];

/**
 * Ceilings for the declared schema tokens. It was 4,639 for the sixteen tools
 * before `peer_session`, `blackboard` and `mesh_inbox` merged eight of them:
 * 3,072 in a session that runs scripts (the owner's default, `codemode` on)
 * and 3,602 in one that cannot (daemon children start `pi -ne`) and so still
 * declares the two model tools. Raise either only together with a capability
 * a model must see.
 */
const DECLARED_SCHEMA_TOKEN_BUDGET = { scripts: 3_200, noScripts: 3_700 };

/** Same wiring as index.ts, with stubs for the runtime the tools delegate to. */
function registerAll(
  pi: ExtensionAPI,
  options: Parameters<typeof registerSessionControlTools>[2] = {},
): Map<string, ToolDefinition> {
  registerAgentTools(pi, () => null);
  registerInboxTools(pi, { getController: () => null, getPeer: () => null, receipts: new SeenReceipts() });
  registerBlackboardTools(pi, { getCwd: () => process.cwd(), getAddress: () => null });
  registerSessionControlTools(pi, {
    getPeer: () => null,
    dispatchLocal: async () => {
      throw new Error("not called by this test");
    },
    spawnWorktreeLocal: async () => {
      throw new Error("not called by this test");
    },
  }, options);
  const imageDeps = { broadcast: () => undefined, anyPeerActive: () => false };
  registerShowImageTool(pi, imageDeps);
  registerShowFileTool(pi, imageDeps);
  return new Map(registered.map((tool) => [tool.name, tool]));
}

/** What a session that runs scripts is offered (`codemode` active). */
const registered: ToolDefinition[] = [];
registerAll({
  registerTool: (tool: ToolDefinition) => {
    registered.push(tool);
  },
} as unknown as ExtensionAPI);

/** What a session without scripts is offered: the same, with the model tools declared. */
const registeredWithoutScripts: ToolDefinition[] = [];
registerAll(
  {
    registerTool: (tool: ToolDefinition) => {
      registeredWithoutScripts.push(tool);
    },
  } as unknown as ExtensionAPI,
  { modelToolsScriptOnly: false },
);

const tokens = (text: string) => text.length / CHARS_PER_TOKEN;
const schemaTokens = (tool: ToolDefinition) =>
  tokens(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }));
const byExposure = (exposure: string) =>
  registered.filter((tool) => (tool.exposure ?? "direct") === exposure).map((tool) => tool.name).sort();

describe("tool surface", () => {
  test("declares exactly the direct tools, and nothing twice", () => {
    const names = registered.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect(byExposure("direct")).toEqual([...DECLARED].sort());
    expect(byExposure("codemode")).toEqual([...SCRIPT_ONLY].sort());
    expect(byExposure("hidden")).toEqual([]);
    expect(byExposure("model-only")).toEqual([]);
    expect(names).not.toContain("agent_request");
  });

  test("the declared schema stays under the prompt budget", () => {
    const declared = registered.filter((tool) => byExposure("direct").includes(tool.name));
    const total = declared.reduce((sum, tool) => sum + schemaTokens(tool), 0);
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual(DECLARED_SCHEMA_TOKEN_BUDGET.scripts);
  });

  test("without scripts (a daemon on `pi -ne`, codemode not enabled) the model tools are declared and nothing else changes", () => {
    const exposureOf = (tool: ToolDefinition) => tool.exposure ?? "direct";
    const names = registeredWithoutScripts.map((tool) => tool.name).sort();
    expect(names).toEqual(registered.map((tool) => tool.name).sort());
    const declared = registeredWithoutScripts
      .filter((tool) => exposureOf(tool) === "direct")
      .map((tool) => tool.name)
      .sort();
    expect(declared).toEqual([...DECLARED, ...MODEL_TOOLS].sort());
    for (const name of SCRIPT_ONLY.filter((name) => !MODEL_TOOLS.includes(name))) {
      expect(exposureOf(registeredWithoutScripts.find((tool) => tool.name === name)!)).toBe("codemode");
    }
    const total = registeredWithoutScripts
      .filter((tool) => exposureOf(tool) === "direct")
      .reduce((sum, tool) => sum + schemaTokens(tool), 0);
    expect(total).toBeLessThanOrEqual(DECLARED_SCHEMA_TOKEN_BUDGET.noScripts);
  });

  test("an old name costs its bare name in the codemode list, so it carries no snippet to list", () => {
    // `list_models` and `model_set` are real tools that a session resumed from an
    // older transcript still declares; they keep their snippet. The aliases exist
    // for old prompts only and must not add a line to any prompt.
    const aliases = SCRIPT_ONLY.filter((name) => name !== "list_models" && name !== "model_set");
    for (const name of aliases) {
      const tool = registered.find((candidate) => candidate.name === name);
      expect(tool, `${name} is registered`).toBeDefined();
      expect(tool!.promptSnippet, `${name} has a promptSnippet`).toBeUndefined();
    }
    const listed = tokens(`Tools scripts can call: ${SCRIPT_ONLY.join(", ")}`);
    expect(listed).toBeLessThan(80);
  });

  test("show_file and show_image keep their caps and kinds in the declared text", () => {
    const file = JSON.stringify(registered.find((tool) => tool.name === "show_file"));
    for (const kept of ["1 MiB", "20 MiB", "50 MiB", "markdown", "pdf", "html", "mermaid", "tab", "file", "allowNetwork", "network is blocked"]) {
      expect(file, `show_file lost "${kept}"`).toContain(kept);
    }
    const image = JSON.stringify(registered.find((tool) => tool.name === "show_image"));
    for (const kept of ["4 MiB", "JPEG", "PNG", "WebP", "GIF"]) {
      expect(image, `show_image lost "${kept}"`).toContain(kept);
    }
  });
});
