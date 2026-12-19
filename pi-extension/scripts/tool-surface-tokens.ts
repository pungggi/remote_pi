#!/usr/bin/env tsx
// Prompt cost of the tools this extension registers, measured the way Pi
// sends them: JSON.stringify(toolDefinition).length / 3.5 per declared tool,
// where the definition is { name, description, parameters }.
//
// Usage (from pi-extension/):
//   pnpm exec tsx scripts/tool-surface-tokens.ts [path to another pi-extension/]
//
// Two sessions are measured, because the surface depends on whether the
// session can run codemode scripts:
//
//   scripts    a session with the `codemode` tool active (the default
//              interactive setup): `list_models` and `model_set` and the old
//              tool names are reachable from scripts only. With Pi's default
//              `codemode.inlineBudget: 0` the codemode section lists bare
//              names, nothing else.
//   no scripts a daemon child (`pi -ne`) or a host where codemode is not
//              active: the two model tools are declared as before.
//
// Columns:
//   exposure   direct | model-only: declared to the model. codemode: callable
//              from scripts only, NOT declared. hidden: unreachable.
//   schema     tokens of the declared definition (0 when not declared)
//   snippet    tokens of the `Available tools` line in the system prompt
//              (declared tools only; codemode/hidden tools have none)
//
// Registers through the real register* functions with stub deps, i.e. the
// same wiring index.ts uses, so the table tracks the shipped surface.
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

const root = resolve(process.argv[2] ?? ".");
const load = (rel: string) => import(pathToFileURL(resolve(root, rel)).href);

const [
  { registerAgentTools },
  { registerInboxTools },
  { registerBlackboardTools },
  { registerSessionControlTools },
  { registerShowImageTool, registerShowFileTool },
  { SeenReceipts },
] = await Promise.all([
  load("src/session/tools.ts"),
  load("src/session/inbox_tools.ts"),
  load("src/session/blackboard_tools.ts"),
  load("src/session/control_tools.ts"),
  load("src/images/pipeline.ts"),
  load("src/session/receipts.ts"),
]);

/** The same wiring index.ts uses; `modelToolsScriptOnly` is what `session_start` decides. */
function registerAll(modelToolsScriptOnly: boolean): Map<string, ToolDefinition> {
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    registerTool(t: ToolDefinition) {
      tools.set(t.name, t);
    },
  } as unknown as ExtensionAPI;
  registerAgentTools(pi, () => null);
  registerInboxTools(pi, { getController: () => null, getPeer: () => null, receipts: new SeenReceipts() });
  registerBlackboardTools(pi, { getCwd: () => process.cwd(), getAddress: () => null });
  registerSessionControlTools(pi, {
    getPeer: () => null,
    dispatchLocal: async () => {
      throw new Error("not called");
    },
    spawnWorktreeLocal: async () => {
      throw new Error("not called");
    },
  }, { modelToolsScriptOnly });
  const imageDeps = { broadcast: () => undefined, anyPeerActive: () => false };
  registerShowImageTool(pi, imageDeps);
  registerShowFileTool(pi, imageDeps);
  return tools;
}

const CHARS_PER_TOKEN = 3.5;
const tokens = (text: string) => Math.round((text.length / CHARS_PER_TOKEN) * 10) / 10;

function report(title: string, tools: Map<string, ToolDefinition>) {
  const rows = [...tools.values()].map((tool) => {
    const exposure = tool.exposure ?? "direct";
    const declared = exposure === "direct" || exposure === "model-only";
    const definition = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });
    const snippet = declared && tool.promptSnippet ? `- ${tool.name}: ${tool.promptSnippet}` : "";
    return {
      name: tool.name,
      exposure,
      schema: declared ? tokens(definition) : 0,
      snippet: tokens(snippet),
      chars: definition.length,
    };
  });

  console.log(`\n== ${title}`);
  console.log(pad("tool", 22), pad("exposure", 11), pad("schema", 8), pad("snippet", 8), "chars");
  for (const r of rows) {
    console.log(pad(r.name, 22), pad(r.exposure, 11), pad(r.schema, 8), pad(r.snippet, 8), r.chars);
  }
  const sum = (k: "schema" | "snippet") => Math.round(rows.reduce((total, r) => total + r[k], 0) * 10) / 10;
  const codemodeNames = rows.filter((r) => r.exposure === "codemode").map((r) => r.name);
  const codemodeList = codemodeNames.length > 0 ? `Tools scripts can call: ${codemodeNames.join(", ")}` : "";
  console.log(`tools registered: ${rows.length} (direct ${rows.filter((r) => r.exposure === "direct").length}, codemode ${codemodeNames.length}, hidden ${rows.filter((r) => r.exposure === "hidden").length})`);
  console.log(`declared schema tokens: ${sum("schema")}   snippet tokens: ${sum("snippet")}   total: ${Math.round((sum("schema") + sum("snippet")) * 10) / 10}`);
  console.log(`codemode name list (inlineBudget 0): ${tokens(codemodeList)} tokens`);
}
const pad = (s: string | number, n: number) => String(s).padEnd(n);

report("session with scripts (codemode active)", registerAll(true));
report("session without scripts (daemon on pi -ne, or codemode not active)", registerAll(false));
