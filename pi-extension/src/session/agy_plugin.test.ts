import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  AGY_MESH_PLUGIN_NAME,
  AGY_MESH_SIDECAR_KEY,
  ensureAgyMeshPluginInstalled,
  ensureAgyWorkspaceTrusted,
  stripJsonComments,
} from "./agy_plugin.js";
import { conversationFilePath, readConversationRecord } from "./conversation_registry.js";
import { writeInboxState } from "../mcp/inbox_state.js";

// These tests spawn the real hook and watcher scripts. On Windows a
// shell-wrapped hook resolves its session host through a PowerShell probe
// whose cold start takes seconds on a fresh CI runner (pi-extension-ci,
// windows leg: the 5 s unit-test default timed out there), so the file gets
// an integration-test budget. A hung script still fails — at 30 s.
describe("ensureAgyMeshPluginInstalled + mesh_hook.mjs + watcher.mjs", { timeout: 30_000 }, () => {
  let tempDir = "";
  const prevHome = process.env["REMOTE_PI_HOME"];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "remote-pi-agy-plugin-test-"));
    process.env["REMOTE_PI_HOME"] = tempDir;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env["REMOTE_PI_HOME"];
    else process.env["REMOTE_PI_HOME"] = prevHome;
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on Windows.
    }
  });

  test("renders full Antigravity plugin bundle, flat hooks.json, sidecars, and preserves mcp_config.json + config.json", () => {
    const configDir = join(tempDir, ".gemini", "config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "mcp_config.json"),
      `{
  "mcpServers": {
    "ms-learn": {
      "serverUrl": "https://learn.microsoft.com/api/mcp"
    },
    // commented out server
    // "old": { "command": "python" }
  }
}`,
      "utf8",
    );
    writeFileSync(
      join(configDir, "config.json"),
      `{
  "plugins": {
    "other-plugin": { "enabled": true }
  },
  "sidecars": {
    "other-plugin/daemon": { "enabled": false }
  }
}`,
      "utf8",
    );

    const fakeServerPath = "/abs/path/to/dist/mcp/mesh_server.js";
    const paths = ensureAgyMeshPluginInstalled({
      configDir,
      meshServerPath: fakeServerPath,
    });

    expect(existsSync(paths.pluginManifestPath)).toBe(true);
    expect(existsSync(paths.mcpConfigPath)).toBe(true);
    expect(existsSync(paths.agyConfigPath)).toBe(true);
    expect(existsSync(paths.hooksConfigPath)).toBe(true);
    expect(existsSync(paths.hookScriptPath)).toBe(true);
    expect(existsSync(paths.sidecarManifestPath)).toBe(true);
    expect(existsSync(paths.sidecarScriptPath)).toBe(true);
    expect(existsSync(paths.rulesPath)).toBe(true);
    expect(existsSync(paths.skillPath)).toBe(true);

    // Verify plugin.json has no non-schema keys like "sidecars"
    const pluginManifest = JSON.parse(readFileSync(paths.pluginManifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(pluginManifest["name"]).toBe(AGY_MESH_PLUGIN_NAME);
    expect(pluginManifest["sidecars"]).toBeUndefined();

    // Verify sidecar.json
    const sidecarManifest = JSON.parse(readFileSync(paths.sidecarManifestPath, "utf8")) as {
      command: string;
      args: string[];
      restart_policy: string;
    };
    expect(sidecarManifest.command).toBe("node");
    expect(sidecarManifest.args).toEqual(["watcher.mjs"]);
    expect(sidecarManifest.restart_policy).toBe("always");

    const mcpJson = JSON.parse(readFileSync(paths.mcpConfigPath, "utf8")) as {
      mcpServers: {
        "ms-learn": { serverUrl: string };
        "remote-pi-mesh": { command: string; args: string[]; env: Record<string, string> };
      };
    };
    expect(mcpJson.mcpServers["ms-learn"]?.serverUrl).toBe("https://learn.microsoft.com/api/mcp");
    expect(mcpJson.mcpServers["remote-pi-mesh"].args).toEqual([fakeServerPath, "--auto-join"]);
    expect(mcpJson.mcpServers["remote-pi-mesh"].env["REMOTE_PI_MCP_HOST"]).toBe("agy");
    expect(mcpJson.mcpServers["remote-pi-mesh"].env["REMOTE_PI_MCP_NAME"]).toBe("agy");
    expect(mcpJson.mcpServers["remote-pi-mesh"].env["REMOTE_PI_MCP_AUTO_JOIN"]).toBe("1");
    expect(existsSync(paths.consoleWakeScriptPath)).toBe(true);

    // Verify config.json preserves existing entries and enables remote-pi-mesh + sidecar
    const agyConfig = JSON.parse(readFileSync(paths.agyConfigPath, "utf8")) as {
      plugins: Record<string, { enabled: boolean }>;
      sidecars: Record<string, { enabled: boolean }>;
    };
    expect(agyConfig.plugins["other-plugin"]?.enabled).toBe(true);
    expect(agyConfig.plugins[AGY_MESH_PLUGIN_NAME]?.enabled).toBe(true);
    expect(agyConfig.sidecars["other-plugin/daemon"]?.enabled).toBe(false);
    expect(agyConfig.sidecars[AGY_MESH_SIDECAR_KEY]?.enabled).toBe(true);

    // Verify Antigravity-compliant flat hooks.json format
    const hooksJson = JSON.parse(readFileSync(paths.hooksConfigPath, "utf8")) as {
      "remote-pi-mesh": {
        SessionStart: Array<{ type: string; command: string; timeout: number }>;
        PreInvocation: Array<{ type: string; command: string; timeout: number }>;
        Stop: Array<{ type: string; command: string; timeout: number }>;
      };
    };
    expect(hooksJson["remote-pi-mesh"].SessionStart).toHaveLength(1);
    if (process.platform === "win32") {
      expect(hooksJson["remote-pi-mesh"].SessionStart[0]?.command).toBe(
        "scripts\\mesh_hook.cmd --event=SessionStart",
      );
      expect(existsSync(paths.hookCmdPath)).toBe(true);
      const cmdBody = readFileSync(paths.hookCmdPath, "utf8");
      expect(cmdBody).toContain(process.execPath);
      expect(cmdBody).toContain("%~dp0mesh_hook.mjs");
    } else {
      expect(hooksJson["remote-pi-mesh"].SessionStart[0]?.command).toBe(
        `"${process.execPath}" scripts/mesh_hook.mjs --event=SessionStart`,
      );
    }
    expect(hooksJson["remote-pi-mesh"].PreInvocation).toHaveLength(1);
    expect(hooksJson["remote-pi-mesh"].PreInvocation[0]?.command).toContain(
      "--event=PreInvocation",
    );
    expect(hooksJson["remote-pi-mesh"].Stop).toHaveLength(1);
    expect(hooksJson["remote-pi-mesh"].Stop[0]?.command).toContain("--event=Stop");
  });


  test("writePluginHooksConfig honors custom nodeExecPath and creates mesh_hook.cmd on Windows", () => {
    const configDir = join(tempDir, ".gemini", "config");
    const customNode =
      process.platform === "win32"
        ? "C:\\Custom Path\\Node.exe"
        : "/custom/path/bin/node";
    const paths = ensureAgyMeshPluginInstalled({
      configDir,
      nodeExecPath: customNode,
    });

    const hooksJson = JSON.parse(readFileSync(paths.hooksConfigPath, "utf8")) as {
      "remote-pi-mesh": {
        SessionStart: Array<{ command: string }>;
      };
    };
    if (process.platform === "win32") {
      expect(hooksJson["remote-pi-mesh"].SessionStart[0]?.command).toBe(
        "scripts\\mesh_hook.cmd --event=SessionStart",
      );
      expect(existsSync(paths.hookCmdPath)).toBe(true);
      const cmdBody = readFileSync(paths.hookCmdPath, "utf8");
      expect(cmdBody).toContain(customNode);
    } else {
      expect(hooksJson["remote-pi-mesh"].SessionStart[0]?.command).toBe(
        `"${customNode}" scripts/mesh_hook.mjs --event=SessionStart`,
      );
    }
  });

  test("stripJsonComments preserves URLs inside strings while stripping //, /* */, and trailing commas", () => {
    const raw = `{
      "url": "https://example.com//path/*not-comment*/",
      /* block comment */
      "enabled": true, // line comment
    }`;
    expect(JSON.parse(stripJsonComments(raw))).toEqual({
      url: "https://example.com//path/*not-comment*/",
      enabled: true,
    });
  });

  test("stripJsonComments leaves commas inside string literals untouched", () => {
    const raw = `{
      "args": ["a,b", "x,}", "y,]"],
      "cmd": "echo a,b",
      "enabled": true,
    }`;
    expect(JSON.parse(stripJsonComments(raw))).toEqual({
      args: ["a,b", "x,}", "y,]"],
      cmd: "echo a,b",
      enabled: true,
    });
  });

  test("refuses to overwrite an unparseable mcp_config.json or config.json", () => {
    const configDir = join(tempDir, ".gemini", "config");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "mcp_config.json");
    const malformed = `{ "mcpServers": { "keep": { "command": "py"; } } }`;
    writeFileSync(configPath, malformed, "utf8");

    expect(() => ensureAgyMeshPluginInstalled({ configDir })).toThrow(/refusing to overwrite/);
    expect(readFileSync(configPath, "utf8")).toBe(malformed);
  });

  test("preserves existing servers from a BOM-prefixed mcp_config.json", () => {
    const configDir = join(tempDir, ".gemini", "config");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "mcp_config.json");
    writeFileSync(
      configPath,
      "\uFEFF" +
        JSON.stringify({ mcpServers: { keep: { command: "py", args: ["a,b"] } } }, null, 2),
      "utf8",
    );

    const paths = ensureAgyMeshPluginInstalled({ configDir });
    const json = JSON.parse(readFileSync(paths.mcpConfigPath, "utf8")) as {
      mcpServers: Record<string, { args?: string[] }>;
    };
    expect(json.mcpServers["keep"]?.args).toEqual(["a,b"]);
    expect(json.mcpServers["remote-pi-mesh"]).toBeDefined();
  });

  test("mesh_hook.mjs handles real Antigravity protojson payloads (no hook_event_name), records conversation state, and injects/continues", () => {
    const configDir = join(tempDir, ".gemini", "config");
    const paths = ensureAgyMeshPluginInstalled({ configDir });
    const workspace = join(tempDir, "my-repo");
    const convId = "4f4ebc2c-d269-47e7-aeab-c1e2cc0c6feb";

    const runHook = (
      payload: Record<string, unknown>,
      cliArgs: string[] = [],
    ): Record<string, unknown> => {
      const r = spawnSync(process.execPath, [paths.hookScriptPath, ...cliArgs], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: { ...process.env, REMOTE_PI_HOME: tempDir },
      });
      expect(r.status).toBe(0);
      return JSON.parse(r.stdout.trim()) as Record<string, unknown>;
    };

    // 1. Empty inbox + real Antigravity protojson (workspacePaths + conversationId, no hook_event_name)
    expect(
      runHook(
        { conversationId: convId, workspacePaths: [workspace], invocationNum: 1 },
        ["--event=PreInvocation"],
      ),
    ).toEqual({});
    expect(readConversationRecord(convId)?.state).toBe("busy");
    expect(readConversationRecord(convId)?.hostPid).toBe(process.pid);

    expect(
      runHook(
        {
          conversationId: convId,
          workspacePaths: [workspace],
          terminationReason: "NO_TOOL_CALL",
        },
        ["--event=Stop"],
      ),
    ).toEqual({});
    expect(readConversationRecord(convId)?.state).toBe("idle");

    // 2. Populate unread message in workspace. `ppid: process.pid` marks the
    // record as written by THIS test process, which also spawns the hook.
    writeInboxState({
      cwd: workspace,
      name: "agy",
      address: `${workspace}@agy`,
      ppid: process.pid,
      messages: [
        {
          id: "m-1",
          from: `${workspace}@pi`,
          body: "please review PR",
          re: null,
          at: "2026-10-31T18:00:00.000Z",
        },
      ],
    });

    // 3. PreInvocation injects ephemeralMessage (even without CLI flag via protojson inference!)
    const preOut = runHook({
      conversationId: convId,
      workspacePaths: [workspace],
      invocationNum: 2,
    }) as {
      injectSteps?: Array<{ ephemeralMessage: string }>;
    };
    expect(preOut.injectSteps).toHaveLength(1);
    expect(preOut.injectSteps?.[0]?.ephemeralMessage).toContain("1 unread mesh message(s)");
    expect(preOut.injectSteps?.[0]?.ephemeralMessage).toContain("get_messages");
    // Plan/182 — sender and content travel with the nudge: no round trip to judge urgency.
    expect(preOut.injectSteps?.[0]?.ephemeralMessage).toContain("Preview:");
    expect(preOut.injectSteps?.[0]?.ephemeralMessage).toContain(`[from ${workspace}@pi]: please review PR`);
    expect(readConversationRecord(convId)?.state).toBe("busy");

    // 4. Stop with NO_TOOL_CALL returns decision: "continue" and keeps state "busy"
    const stopOut = runHook({
      conversationId: convId,
      workspacePaths: [workspace],
      terminationReason: "NO_TOOL_CALL",
    }) as { decision?: string; reason?: string };
    expect(stopOut.decision).toBe("continue");
    expect(stopOut.reason).toContain("get_messages");
    expect(stopOut.reason).toContain("1 unread mesh message(s)");
    // Plan/182 — the Stop path is unchanged: count and senders, no content.
    expect(stopOut.reason).not.toContain("Preview:");
    expect(readConversationRecord(convId)?.state).toBe("busy");

    // 5. Stop with USER_CANCELLED does not force continue and transitions state to "idle"
    expect(
      runHook({
        conversationId: convId,
        workspacePaths: [workspace],
        terminationReason: "USER_CANCELLED",
      }),
    ).toEqual({});
    expect(readConversationRecord(convId)?.state).toBe("idle");
  });

  test("PreInvocation nudge carries at most three bounded previews and stays under its size cap (plan/182)", () => {
    const configDir = join(tempDir, ".gemini", "config");
    const paths = ensureAgyMeshPluginInstalled({ configDir });
    const workspace = join(tempDir, "my-repo");
    const convId = "9d1f0a44-5f6e-4a7b-8c3d-0e1f2a3b4c5d";

    // No CLI flag: the event is inferred from `invocationNum`, as Antigravity sends it.
    const payload = JSON.stringify({ conversationId: convId, workspacePaths: [workspace], invocationNum: 2 });
    const runRaw = (): Record<string, unknown> => {
      const r = spawnSync(process.execPath, [paths.hookScriptPath], {
        input: payload,
        encoding: "utf8",
        env: { ...process.env, REMOTE_PI_HOME: tempDir },
      });
      expect(r.status).toBe(0);
      return JSON.parse(r.stdout.trim()) as Record<string, unknown>;
    };
    const runPreInvocation = (): string => {
      const out = runRaw() as { injectSteps?: Array<{ ephemeralMessage: string }> };
      expect(out.injectSteps).toHaveLength(1);
      return out.injectSteps?.[0]?.ephemeralMessage ?? "";
    };
    const previewLines = (text: string): string[] =>
      text.split("\n").filter((line) => line.startsWith("[from "));

    // Empty inbox: `{}` and no injection, as before.
    expect(runRaw()).toEqual({});

    // Five unread messages: the nudge shows the first three and stays small.
    writeInboxState({
      cwd: workspace,
      name: "agy",
      address: `${workspace}@agy`,
      ppid: process.pid,
      messages: [1, 2, 3, 4, 5].map((n) => ({
        id: `m-${n}`,
        from: `${workspace}@worker${n}`,
        body: `task number ${n}`,
        re: null,
        at: "2026-10-31T18:00:00.000Z",
      })),
    });
    const five = runPreInvocation();
    expect(five.split("\n")[0]).toBe(
      `📨 [remote-pi mesh] You have 5 unread mesh message(s) waiting from ` +
        [1, 2, 3, 4, 5].map((n) => `${workspace}@worker${n}`).join(", ") + ".",
    );
    expect(five.split("\n")[1]).toBe("Preview:");
    expect(previewLines(five)).toEqual([
      `[from ${workspace}@worker1]: task number 1`,
      `[from ${workspace}@worker2]: task number 2`,
      `[from ${workspace}@worker3]: task number 3`,
    ]);
    expect(five.endsWith(
      "Call `get_messages` on the `remote-pi-mesh` MCP server now to read and handle them.",
    )).toBe(true);
    expect(five.length).toBeLessThanOrEqual(1_200);

    // A preview longer than the cap is cut with an ellipsis.
    const inboxDir = join(tempDir, ".pi", "piper", "sessions", "local", "inbox");
    const inboxFile = readdirSync(inboxDir).find((name) => name.endsWith(".json"))!;
    const recordPath = join(inboxDir, inboxFile);
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as {
      preview: Array<{ bodyPreview: string }>;
    };
    record.preview[0]!.bodyPreview = "x".repeat(500);
    writeFileSync(recordPath, JSON.stringify(record), "utf8");
    const cutLine = previewLines(runPreInvocation())[0]!;
    expect(cutLine.endsWith(`${"x".repeat(299)}…`)).toBe(true);
    expect(cutLine.length).toBe(`[from ${workspace}@worker1]: `.length + 300);

    // A record without previews gives the plain nudge.
    record.preview = [];
    writeFileSync(recordPath, JSON.stringify(record), "utf8");
    const plain = runPreInvocation();
    expect(plain).not.toContain("Preview:");
    expect(plain).toContain("5 unread mesh message(s)");
    expect(plain).toContain("get_messages");

    // Long senders: three preview lines would push the nudge past its cap, so
    // it drops the last line until the block fits.
    const longFrom = (n: number): string => `${"s".repeat(97)}${n}${n}`;
    const longBody = "p".repeat(120);
    const callToAction =
      "Call `get_messages` on the `remote-pi-mesh` MCP server now to read and handle them.";
    writeInboxState({
      cwd: workspace,
      name: "agy",
      address: `${workspace}@agy`,
      ppid: process.pid,
      messages: [1, 2, 3, 4, 5].map((n) => ({
        id: `m-${n}`,
        from: longFrom(n),
        body: longBody,
        re: null,
        at: "2026-10-31T18:00:00.000Z",
      })),
    });
    const trimmed = runPreInvocation();
    const head = trimmed.split("\n")[0];
    expect(head).toBe(
      `📨 [remote-pi mesh] You have 5 unread mesh message(s) waiting from ` +
        [1, 2, 3, 4, 5].map(longFrom).join(", ") + ".",
    );
    expect(previewLines(trimmed)).toEqual([
      `[from ${longFrom(1)}]: ${longBody}`,
      `[from ${longFrom(2)}]: ${longBody}`,
    ]);
    expect(trimmed.endsWith(`\n${callToAction}`)).toBe(true);
    expect(trimmed.length).toBeLessThanOrEqual(1_200);
    // The precondition of this case: the full three-line block would not fit.
    const full = `${head}\nPreview:\n${[1, 2, 3].map((n) => `[from ${longFrom(n)}]: ${longBody}`).join("\n")}\n${callToAction}`;
    expect(full.length).toBeGreaterThan(1_200);
  });

  // Plan/183 PR2 — urgent messages lead the senders list and preview block,
  // and the nudge starts with URGENT when the first listed message is urgent.
  test("PreInvocation nudge starts with URGENT and lists the urgent message first (plan/183)", () => {
    const configDir = join(tempDir, ".gemini", "config");
    const paths = ensureAgyMeshPluginInstalled({ configDir });
    const workspace = join(tempDir, "urgent-repo");
    const convId = "9d1f0a44-5f6e-4a7b-8c3d-0e1f2a3b4c5e";

    const runPreInvocation = (): string => {
      const r = spawnSync(process.execPath, [paths.hookScriptPath], {
        input: JSON.stringify({ conversationId: convId, workspacePaths: [workspace], invocationNum: 2 }),
        encoding: "utf8",
        env: { ...process.env, REMOTE_PI_HOME: tempDir },
      });
      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout.trim()) as { injectSteps?: Array<{ ephemeralMessage: string }> };
      expect(out.injectSteps).toHaveLength(1);
      return out.injectSteps?.[0]?.ephemeralMessage ?? "";
    };

    writeInboxState({
      cwd: workspace,
      name: "agy",
      address: `${workspace}@agy`,
      ppid: process.pid,
      messages: [
        {
          id: "m-ord-1",
          from: `${workspace}@normal1`,
          body: "first routine task",
          re: null,
          at: "2026-10-31T18:00:00.000Z",
        },
        {
          id: "m-urg-1",
          from: `${workspace}@boss`,
          body: { text: "abort deploy now", $rp_interrupt: true },
          re: null,
          at: "2026-10-31T18:00:01.000Z",
        },
        {
          id: "m-ord-2",
          from: `${workspace}@normal2`,
          body: "second routine task",
          re: null,
          at: "2026-10-31T18:00:02.000Z",
        },
      ],
    });

    const urgentNudge = runPreInvocation();
    const lines = urgentNudge.split("\n");
    expect(lines[0]!.startsWith("URGENT")).toBe(true);
    expect(lines[0]).toBe(
      `URGENT — [remote-pi mesh] You have 3 unread mesh message(s) waiting from ` +
        `${workspace}@boss, ${workspace}@normal1, ${workspace}@normal2.`,
    );
    expect(lines[1]).toBe("Preview:");
    expect(lines[2]).toBe(`[from ${workspace}@boss]: {"text":"abort deploy now","$rp_interrupt":true}`);
    expect(lines[3]).toBe(`[from ${workspace}@normal1]: first routine task`);
    expect(lines[4]).toBe(`[from ${workspace}@normal2]: second routine task`);
    expect(urgentNudge.length).toBeLessThanOrEqual(1_200);

    // Multi-record merge: urgent message in record B is listed before ordinary in record A.
    const multiWs = join(tempDir, "multi-record-repo");
    writeInboxState({
      cwd: multiWs,
      name: "agy",
      address: `${multiWs}@agy`,
      ppid: process.pid,
      messages: [
        {
          id: "rec-a-1",
          from: `${multiWs}@fromA`,
          body: "ordinary in record A",
          re: null,
          at: "2026-10-31T18:00:00.000Z",
        },
      ],
    });
    writeInboxState({
      cwd: multiWs,
      name: "agy#2",
      address: `${multiWs}@agy#2`,
      ppid: process.pid,
      messages: [
        {
          id: "rec-b-1",
          from: `${multiWs}@fromB`,
          body: { text: "urgent in record B", $rp_interrupt: true },
          re: null,
          at: "2026-10-31T18:00:01.000Z",
        },
      ],
    });
    const multiRun = spawnSync(process.execPath, [paths.hookScriptPath], {
      input: JSON.stringify({ conversationId: convId, workspacePaths: [multiWs], invocationNum: 2 }),
      encoding: "utf8",
      env: { ...process.env, REMOTE_PI_HOME: tempDir },
    });
    expect(multiRun.status).toBe(0);
    const multiMsg = (JSON.parse(multiRun.stdout.trim()) as { injectSteps: Array<{ ephemeralMessage: string }> })
      .injectSteps[0]!.ephemeralMessage;
    const multiLines = multiMsg.split("\n");
    expect(multiLines[0]!.startsWith("URGENT")).toBe(true);
    expect(multiLines[0]).toContain(`${multiWs}@fromB, ${multiWs}@fromA`);
    expect(multiLines[2]).toContain(`[from ${multiWs}@fromB]:`);
    expect(multiLines[3]).toContain(`[from ${multiWs}@fromA]:`);

    // Stop continuation starts with URGENT when urgent leads, and envelope mark when ordinary.
    const stopUrgent = spawnSync(process.execPath, [paths.hookScriptPath, "--event=Stop"], {
      input: JSON.stringify({ conversationId: convId, workspacePaths: [multiWs], terminationReason: "NO_TOOL_CALL" }),
      encoding: "utf8",
      env: { ...process.env, REMOTE_PI_HOME: tempDir },
    });
    expect(stopUrgent.status).toBe(0);
    const stopUrgentJson = JSON.parse(stopUrgent.stdout.trim()) as { decision?: string; reason?: string };
    expect(stopUrgentJson.decision).toBe("continue");
    expect(stopUrgentJson.reason?.startsWith("URGENT")).toBe(true);
    expect(stopUrgentJson.reason).toContain(`${multiWs}@fromB, ${multiWs}@fromA`);

    const ordWs = join(tempDir, "ordinary-stop-repo");
    writeInboxState({
      cwd: ordWs,
      name: "agy",
      address: `${ordWs}@agy`,
      ppid: process.pid,
      messages: [
        {
          id: "ord-only",
          from: `${ordWs}@worker`,
          body: "normal update",
          re: null,
          at: "2026-10-31T18:00:00.000Z",
        },
      ],
    });
    const stopNormal = spawnSync(process.execPath, [paths.hookScriptPath, "--event=Stop"], {
      input: JSON.stringify({ conversationId: convId, workspacePaths: [ordWs], terminationReason: "NO_TOOL_CALL" }),
      encoding: "utf8",
      env: { ...process.env, REMOTE_PI_HOME: tempDir },
    });
    expect(stopNormal.status).toBe(0);
    const stopNormalJson = JSON.parse(stopNormal.stdout.trim()) as { decision?: string; reason?: string };
    expect(stopNormalJson.decision).toBe("continue");
    expect(stopNormalJson.reason?.startsWith("📨 ")).toBe(true);
  });

  test("watcher.mjs idle wake starts with URGENT when the first preview item is urgent and normal otherwise", () => {
    const configDir = join(tempDir, ".gemini", "config");
    const paths = ensureAgyMeshPluginInstalled({ configDir });
    const workspace = join(tempDir, "watcher-urgent-repo");
    const convId = "conv-watcher-urgent";
    const callsLogPath = join(tempDir, "watcher-urgent-calls.jsonl");
    const mockExe = join(tempDir, "watcher_urgent_mock.mjs");
    writeFileSync(
      mockExe,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(callsLogPath)}, JSON.stringify(process.argv.slice(2)) + "\\n", "utf8");
`,
      "utf8",
    );

    const stopIdle = spawnSync(process.execPath, [paths.hookScriptPath, "--event=Stop"], {
      input: JSON.stringify({
        conversationId: convId,
        workspacePaths: [workspace],
        terminationReason: "USER_CANCELLED",
      }),
      encoding: "utf8",
      env: { ...process.env, REMOTE_PI_HOME: tempDir },
    });
    expect(stopIdle.status).toBe(0);

    writeInboxState({
      cwd: workspace,
      name: "agy",
      address: `${workspace}@agy`,
      ppid: process.pid,
      messages: [
        {
          id: "u-ord-1",
          from: `${workspace}@norm`,
          body: "normal first",
          re: null,
          at: "2026-10-31T18:00:00.000Z",
        },
        {
          id: "u-urg-1",
          from: `${workspace}@boss`,
          body: { text: "wake urgently", $rp_interrupt: true },
          re: null,
          at: "2026-10-31T18:00:01.000Z",
        },
      ],
    });
    const r = spawnSync(process.execPath, [paths.sidecarScriptPath, "--once"], {
      encoding: "utf8",
      env: { ...process.env, REMOTE_PI_HOME: tempDir, ANTIGRAVITY_AGENTAPI_EXE: mockExe },
    });
    expect(r.status).toBe(0);
    const calls = readFileSync(callsLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls).toHaveLength(1);
    expect(calls[0]![3]!.startsWith("URGENT")).toBe(true);
    expect(calls[0]![3]!).toContain(`${workspace}@boss, ${workspace}@norm`);
  });

  test("shell-wrapped mesh_hook.mjs records session host PID (not transient shell PID) even before MCP inbox exists", () => {
    const configDir = join(tempDir, ".gemini", "config");
    const paths = ensureAgyMeshPluginInstalled({ configDir });
    const workspace = join(tempDir, "shell-wrapped-repo");
    const convId = "conv-shell-wrapped";

    // Invoke mesh_hook.mjs through a shell (`cmd.exe /c` on Windows, `sh -c` on POSIX)
    // BEFORE any workspace inbox state file has been written.
    const cmd = `"${process.execPath}" "${paths.hookScriptPath}" --event=Stop`;
    const r = spawnSync(cmd, {
      shell: true,
      input: JSON.stringify({
        conversationId: convId,
        workspacePaths: [workspace],
        terminationReason: "NO_TOOL_CALL",
      }),
      encoding: "utf8",
      env: { ...process.env, REMOTE_PI_HOME: tempDir },
    });
    expect(r.status).toBe(0);

    // Even after the shell process has exited, the conversation record is alive
    // and its hostPid equals THIS test process (`process.pid`), not the dead shell!
    const rec = readConversationRecord(convId);
    expect(rec).not.toBeNull();
    expect(rec?.hostPid).toBe(process.pid);
    expect(rec?.state).toBe("idle");
  });

  test("watcher.mjs wakes idle conversations via ANTIGRAVITY_AGENTAPI_EXE, preserves concurrent PreInvocation busy state, skips busy ones, and deduplicates across >5 unread messages", () => {
    const configDir = join(tempDir, ".gemini", "config");
    const paths = ensureAgyMeshPluginInstalled({ configDir });
    const workspace = join(tempDir, "watcher-repo");
    const convId = "conv-watcher-1";
    const convPath = conversationFilePath(convId);

    const callsLogPath = join(tempDir, "agentapi-calls.jsonl");
    const mockAgentApiScript = join(tempDir, "language_server_mock.mjs");
    writeFileSync(
      mockAgentApiScript,
      `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync(${JSON.stringify(callsLogPath)}, JSON.stringify(process.argv.slice(2)) + "\\n", "utf8");
if (process.env.SIMULATE_PREINVOCATION_BUSY === "1") {
  const rec = JSON.parse(readFileSync(${JSON.stringify(convPath)}, "utf8"));
  rec.state = "busy";
  writeFileSync(${JSON.stringify(convPath)}, JSON.stringify(rec, null, 2), "utf8");
}
`,
      "utf8",
    );

    const runHook = (payload: Record<string, unknown>, event: string) => {
      const r = spawnSync(process.execPath, [paths.hookScriptPath, `--event=${event}`], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: { ...process.env, REMOTE_PI_HOME: tempDir },
      });
      expect(r.status).toBe(0);
    };

    const runWatcherOnce = (extraEnv: Record<string, string> = {}) => {
      const r = spawnSync(process.execPath, [paths.sidecarScriptPath, "--once"], {
        encoding: "utf8",
        env: {
          ...process.env,
          REMOTE_PI_HOME: tempDir,
          ANTIGRAVITY_AGENTAPI_EXE: mockAgentApiScript,
          ...extraEnv,
        },
      });
      expect(r.status).toBe(0);
    };

    // 1. Register conversation as BUSY (PreInvocation)
    runHook({ conversationId: convId, workspacePaths: [workspace] }, "PreInvocation");
    expect(readConversationRecord(convId)?.state).toBe("busy");

    // 2. Message arrives while conversation is BUSY -> watcher must NOT call agentapi
    writeInboxState({
      cwd: workspace,
      name: "agy",
      address: `${workspace}@agy`,
      ppid: process.pid,
      messages: [
        {
          id: "m-1",
          from: `${workspace}@pi`,
          body: { event: "pr-merged" },
          re: null,
          at: "2026-10-31T18:00:00.000Z",
        },
      ],
    });
    runWatcherOnce();
    expect(existsSync(callsLogPath)).toBe(false);

    // 3. Conversation becomes IDLE (e.g. Stop with USER_CANCELLED or after turn end)
    runHook(
      { conversationId: convId, workspacePaths: [workspace], terminationReason: "USER_CANCELLED" },
      "Stop",
    );
    expect(readConversationRecord(convId)?.state).toBe("idle");

    // 4. Watcher runs -> wakes conversation once using ["agentapi", "send-message", ...]!
    // Also simulate PreInvocation flipping state to "busy" while agentapi runs;
    // watcher must NOT overwrite "busy" back to "idle" after execFileSync returns.
    runWatcherOnce({ SIMULATE_PREINVOCATION_BUSY: "1" });
    expect(existsSync(callsLogPath)).toBe(true);
    expect(readConversationRecord(convId)?.state).toBe("busy");

    const readCalls = (): string[][] =>
      readFileSync(callsLogPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);

    expect(readCalls()).toHaveLength(1);
    expect(readCalls()[0]?.[0]).toBe("agentapi");
    expect(readCalls()[0]?.[1]).toBe("send-message");
    expect(readCalls()[0]?.[2]).toBe(convId);
    expect(readCalls()[0]?.[3]).toContain("1 unread mesh message(s) arrived");

    // Transition back to idle; running watcher again with unchanged inbox is deduplicated (still 1 call)
    runHook(
      { conversationId: convId, workspacePaths: [workspace], terminationReason: "USER_CANCELLED" },
      "Stop",
    );
    runWatcherOnce();
    expect(readCalls()).toHaveLength(1);

    // 6. 6 messages now queued (preview capped at 5, but lastMessageId is m-6) -> wakes again!
    writeInboxState({
      cwd: workspace,
      name: "agy",
      address: `${workspace}@agy`,
      ppid: process.pid,
      messages: [1, 2, 3, 4, 5, 6].map((n) => ({
        id: `m-${n}`,
        from: `${workspace}@pi`,
        body: `msg ${n}`,
        re: null,
        at: "2026-10-31T18:00:00.000Z",
      })),
    });
    runWatcherOnce();
    expect(readCalls()).toHaveLength(2);
    expect(readCalls()[1]?.[3]).toContain("6 unread mesh message(s) arrived");

    // 7. Re-reads inbox on each iteration: if a second workspace drains its inbox
    // and becomes idle while the first workspace's agentapi call is running,
    // watcher must NOT wake the second workspace for its drained inbox.
    const workspace2 = join(tempDir, "watcher-repo-2");
    const convId2 = "conv-watcher-2";
    const convPath2 = conversationFilePath(convId2);
    runHook({ conversationId: convId2, workspacePaths: [workspace2] }, "PreInvocation");
    const inboxPath2 = writeInboxState({
      cwd: workspace2,
      name: "agy",
      address: `${workspace2}@agy`,
      ppid: process.pid,
      messages: [
        {
          id: "m-transient",
          from: `${workspace2}@pi`,
          body: "drained mid-turn",
          re: null,
          at: "2026-10-31T18:00:00.000Z",
        },
      ],
    });
    // Queue a 7th message in workspace 1 so workspace 1 runs execFileSync, and
    // during that execFileSync drain workspace 2's inbox and transition conv-watcher-2 to idle!
    writeInboxState({
      cwd: workspace,
      name: "agy",
      address: `${workspace}@agy`,
      ppid: process.pid,
      messages: [1, 2, 3, 4, 5, 6, 7].map((n) => ({
        id: `m-${n}`,
        from: `${workspace}@pi`,
        body: `msg ${n}`,
        re: null,
        at: "2026-10-31T18:00:00.000Z",
      })),
    });
    writeFileSync(
      mockAgentApiScript,
      `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync(${JSON.stringify(callsLogPath)}, JSON.stringify(process.argv.slice(2)) + "\\n", "utf8");
const in2 = JSON.parse(readFileSync(${JSON.stringify(inboxPath2)}, "utf8"));
in2.unreadCount = 0;
in2.lastMessageId = null;
in2.preview = [];
writeFileSync(${JSON.stringify(inboxPath2)}, JSON.stringify(in2, null, 2), "utf8");
const c2 = JSON.parse(readFileSync(${JSON.stringify(convPath2)}, "utf8"));
c2.state = "idle";
writeFileSync(${JSON.stringify(convPath2)}, JSON.stringify(c2, null, 2), "utf8");
`,
      "utf8",
    );
    runWatcherOnce();
    // Only workspace 1 (convId) was woken; convId2 was skipped because its inbox was drained!
    expect(readCalls()).toHaveLength(3);
    expect(readCalls()[2]?.[2]).toBe(convId);
  });

  test("mesh_hook ignores other sessions' inboxes in the same workspace", () => {
    const configDir = join(tempDir, ".gemini", "config");
    const paths = ensureAgyMeshPluginInstalled({ configDir });
    const workspace = join(tempDir, "shared-repo");

    const sibling = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      stdio: "ignore",
    });
    sibling.unref();
    try {
      writeInboxState({
        cwd: workspace,
        name: "agy#2",
        address: `${workspace}@agy#2`,
        pid: sibling.pid!,
        ppid: 999_999,
        messages: [
          {
            id: "for-sibling",
            from: `${workspace}@pi`,
            body: "not for this session",
            re: null,
            at: "2026-10-31T18:00:00.000Z",
          },
        ],
      });

      const r = spawnSync(process.execPath, [paths.hookScriptPath], {
        input: JSON.stringify({
          hook_event_name: "Stop",
          cwd: workspace,
          terminationReason: "NO_TOOL_CALL",
        }),
        encoding: "utf8",
        env: { ...process.env, REMOTE_PI_HOME: tempDir },
      });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toEqual({});
    } finally {
      sibling.kill();
    }
  });

  test("mesh_hook does not fire for a parent workspace's inbox", () => {
    const configDir = join(tempDir, ".gemini", "config");
    const paths = ensureAgyMeshPluginInstalled({ configDir });
    const parent = join(tempDir, "parent-repo");
    const child = join(parent, "pkg");

    writeInboxState({
      cwd: parent,
      name: "pi",
      address: `${parent}@pi`,
      ppid: process.pid,
      messages: [
        {
          id: "parent-only",
          from: `${parent}@claude`,
          body: "for the parent agent",
          re: null,
          at: "2026-10-31T18:00:00.000Z",
        },
      ],
    });

    const r = spawnSync(process.execPath, [paths.hookScriptPath], {
      input: JSON.stringify({
        hook_event_name: "Stop",
        cwd: child,
        terminationReason: "NO_TOOL_CALL",
      }),
      encoding: "utf8",
      env: { ...process.env, REMOTE_PI_HOME: tempDir },
    });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toEqual({});
  });

  test("ensureAgyWorkspaceTrusted adds new worktree once and refuses malformed settings.json", () => {
    const settingsPath = join(tempDir, "antigravity-cli", "settings.json");
    const wt = join(tempDir, "remote_pi_work_test");

    expect(ensureAgyWorkspaceTrusted(wt, settingsPath, "win32")).toBe(true);
    const first = JSON.parse(readFileSync(settingsPath, "utf8")) as { trustedWorkspaces: string[] };
    expect(first.trustedWorkspaces).toHaveLength(1);

    // Case-insensitive dedupe on Windows
    expect(ensureAgyWorkspaceTrusted(wt.toUpperCase(), settingsPath, "win32")).toBe(true);
    const second = JSON.parse(readFileSync(settingsPath, "utf8")) as { trustedWorkspaces: string[] };
    expect(second.trustedWorkspaces).toHaveLength(1);

    // Malformed JSON is never overwritten
    writeFileSync(settingsPath, "{ broken", "utf8");
    expect(ensureAgyWorkspaceTrusted(join(tempDir, "other"), settingsPath, "win32")).toBe(false);
    expect(readFileSync(settingsPath, "utf8")).toBe("{ broken");

    // Non-array trustedWorkspaces is refused instead of silently replaced
    const nonArray = JSON.stringify({ model: "keep-me", trustedWorkspaces: "not-an-array" }, null, 2);
    writeFileSync(settingsPath, nonArray, "utf8");
    expect(ensureAgyWorkspaceTrusted(join(tempDir, "other"), settingsPath, "win32")).toBe(false);
    expect(readFileSync(settingsPath, "utf8")).toBe(nonArray);
  });
});
