import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { acquireNamedCwdLock, type NamedAcquiredLock } from "../session/cwd_lock.js";
import { composeAddress, sanitizeMeshName } from "../session/broker.js";
import { registerBlackboardTools } from "../session/blackboard_tools.js";
import { MeshInbox, formatIncomingMessages, type InboxMessageLike } from "./inbox_state.js";
import { canonicalizeCwd, mcp as moduleMcp, registerBlackboardMcpTools } from "./mesh_server.js";
import { z } from "zod";
import { AGENT_SEND_INPUT_SCHEMA, executeAgentSend, type MeshSendTarget } from "./mesh_send.js";

function sampleMsg(overrides: Partial<InboxMessageLike> = {}): InboxMessageLike {
  return {
    id: overrides.id ?? "msg-1",
    from: overrides.from ?? "/repo@pi",
    body: overrides.body ?? "hello from pi",
    re: overrides.re ?? null,
    at: overrides.at ?? "2026-10-31T18:00:00.000Z",
  };
}

describe("acquireNamedCwdLock", () => {
  let tempHome = "";
  const prevHome = process.env["REMOTE_PI_HOME"];
  const heldLocks: NamedAcquiredLock[] = [];

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "remote-pi-lock-test-"));
    process.env["REMOTE_PI_HOME"] = tempHome;
  });

  afterEach(() => {
    while (heldLocks.length > 0) {
      heldLocks.pop()?.release();
    }
    if (prevHome === undefined) delete process.env["REMOTE_PI_HOME"];
    else process.env["REMOTE_PI_HOME"] = prevHome;
    try {
      rmSync(tempHome, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on Windows.
    }
  });

  test("coexists in same folder across pi, agy, and multiple agy instances via #N suffixing", async () => {
    const cwd = join(tempHome, "project");

    const piLock = await acquireNamedCwdLock(cwd, "project");
    expect(piLock.ok).toBe(true);
    if (piLock.ok) {
      heldLocks.push(piLock);
      expect(piLock.lockedName).toBe("project");
    }

    // Agy in the same folder with base name "agy" does not collide with "project"
    const agyLock1 = await acquireNamedCwdLock(cwd, "agy");
    expect(agyLock1.ok).toBe(true);
    if (agyLock1.ok) {
      heldLocks.push(agyLock1);
      expect(agyLock1.lockedName).toBe("agy");
    }

    // Second Agy in the same folder auto-suffixes to "agy#2"
    const agyLock2 = await acquireNamedCwdLock(cwd, "agy");
    expect(agyLock2.ok).toBe(true);
    if (agyLock2.ok) {
      heldLocks.push(agyLock2);
      expect(agyLock2.lockedName).toBe("agy#2");
    }

    // Claude in the same folder requesting default "project" auto-suffixes to "project#2"
    const claudeLock = await acquireNamedCwdLock(cwd, "project");
    expect(claudeLock.ok).toBe(true);
    if (claudeLock.ok) {
      heldLocks.push(claudeLock);
      expect(claudeLock.lockedName).toBe("project#2");
    }
  });
});

describe("MeshInbox", () => {
  test("waitForMessage resolves immediately if matching message is already buffered", async () => {
    const counts: number[] = [];
    const inbox = new MeshInbox((msgs) => counts.push(msgs.length));

    inbox.push(sampleMsg({ id: "m1", from: "/repo@pi", re: "req-1" }));
    inbox.push(sampleMsg({ id: "m2", from: "/repo@claude", re: "req-2" }));
    expect(inbox.count()).toBe(2);

    const res = await inbox.waitForMessage({ from: "/repo@claude", re: "req-2", timeoutMs: 500 });
    expect(res.status).toBe("received");
    expect(res.messages).toHaveLength(1);
    expect(res.messages[0]?.id).toBe("m2");

    // Non-matching message remains in inbox
    expect(inbox.count()).toBe(1);
    const remaining = inbox.drainAll();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.id).toBe("m1");
    expect(counts.at(-1)).toBe(0);
  });

  test("waitForMessage wakes up as soon as matching message arrives", async () => {
    const inbox = new MeshInbox();
    const waitPromise = inbox.waitForMessage({ re: "req-99", timeoutMs: 5_000 });

    setTimeout(() => {
      inbox.push(sampleMsg({ id: "reply-99", from: "/repo@pi", re: "req-99", body: { ok: true } }));
    }, 20);

    const res = await waitPromise;
    expect(res.status).toBe("received");
    expect(res.messages).toHaveLength(1);
    expect(res.messages[0]?.id).toBe("reply-99");
    expect(inbox.count()).toBe(0);
  });

  test("waitForMessage times out cleanly when no matching message arrives", async () => {
    const inbox = new MeshInbox();
    const res = await inbox.waitForMessage({ timeoutMs: 60 });
    expect(res.status).toBe("timeout");
    expect(res.messages).toHaveLength(0);
  });

  test("formatIncomingMessages renders empty and populated lists", () => {
    expect(formatIncomingMessages([])).toBe("(no messages)");
    const text = formatIncomingMessages([
      sampleMsg({ id: "m1", from: "/repo@pi", re: "r0", body: { hello: "agy" } }),
    ]);
    expect(text).toContain("from=/repo@pi re=r0");
    expect(text).toContain("id=m1");
    expect(text).toContain('"hello": "agy"');
  });
});

describe("mesh_server blackboard tools (plan/184 PR2)", () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  function makeDir(prefix = "rp-mcp-bb-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  async function startMcpBlackboardClient(opts: {
    cwd: string;
    address: string;
    env: NodeJS.ProcessEnv;
    resolveGitRoot?: (cwd: string) => Promise<string | null>;
  }) {
    const server = new McpServer({ name: "remote-pi-mesh-test", version: "0.0.0" });
    registerBlackboardMcpTools(server, {
      getCwd: () => opts.cwd,
      getAddress: () => opts.address,
      env: opts.env,
      resolveGitRoot: opts.resolveGitRoot,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    return {
      client,
      async call(name: "blackboard_read" | "blackboard_put" | "blackboard_update", args: Record<string, unknown> = {}) {
        const res = await client.callTool({ name, arguments: args });
        const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
        return {
          text: content.map((c) => c.text ?? "").join("\n"),
          isError: res.isError === true,
        };
      },
    };
  }

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  test("registers blackboard_read, blackboard_put, blackboard_update and executes every operation and refusal", async () => {
    const home = makeDir("rp-mcp-bb-home-");
    const repo = makeDir("rp-mcp-bb-repo-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    const agyAddress = `${repo}@agy`;
    const otherAddress = `${repo}@worker`;

    const mcpAgy = await startMcpBlackboardClient({
      cwd: repo,
      address: agyAddress,
      env,
      resolveGitRoot: async () => repo,
    });
    const mcpOther = await startMcpBlackboardClient({
      cwd: repo,
      address: otherAddress,
      env,
      resolveGitRoot: async () => repo,
    });

    const { tools } = await mcpAgy.client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(["blackboard_put", "blackboard_read", "blackboard_update"]);

    // Empty read
    const empty = await mcpAgy.call("blackboard_read");
    expect(empty.isError).toBe(false);
    expect(empty.text).toBe("Blackboard is empty (revision 0).");

    // Put (create + update + stale expectedVersion refusal)
    const created = await mcpAgy.call("blackboard_put", {
      key: "api-contract",
      text: "POST /login returns JWT",
      topic: "auth",
    });
    expect(created.isError).toBe(false);
    expect(created.text).toContain('Created "api-contract" (v1, rev 1, state=open, topic=auth)');

    const stalePut = await mcpAgy.call("blackboard_put", {
      key: "api-contract",
      text: "stale",
      expectedVersion: 99,
    });
    expect(stalePut.isError).toBe(true);
    expect(stalePut.text).toContain("current version is 1");

    const updatedPut = await mcpAgy.call("blackboard_put", {
      key: "api-contract",
      text: "POST /login returns JWT + refresh",
      expectedVersion: 1,
    });
    expect(updatedPut.isError).toBe(false);
    expect(updatedPut.text).toContain('Updated "api-contract" (v2, rev 2, state=open, topic=auth)');

    // Read single & list
    const single = await mcpAgy.call("blackboard_read", { key: "api-contract" });
    expect(single.isError).toBe(false);
    expect(single.text).toContain("POST /login returns JWT + refresh");

    const list = await mcpAgy.call("blackboard_read", { topic: "auth", sinceRevision: 1 });
    expect(list.isError).toBe(false);
    expect(list.text).toContain("api-contract");

    // Claim + refusal when held by another address + release + done + reopen
    const claimAgy = await mcpAgy.call("blackboard_update", { key: "api-contract", action: "claim" });
    expect(claimAgy.isError).toBe(false);
    expect(claimAgy.text).toContain(`Claimed "api-contract" by ${agyAddress}`);

    const claimOther = await mcpOther.call("blackboard_update", { key: "api-contract", action: "claim" });
    expect(claimOther.isError).toBe(true);
    expect(claimOther.text).toContain(agyAddress);

    // Non-author cannot remove open/claimed entry
    const removeByOther = await mcpOther.call("blackboard_update", { key: "api-contract", action: "remove" });
    expect(removeByOther.isError).toBe(true);
    expect(removeByOther.text).toContain(agyAddress);

    const released = await mcpAgy.call("blackboard_update", { key: "api-contract", action: "release" });
    expect(released.isError).toBe(false);
    expect(released.text).toContain('Released "api-contract" (state=open');

    const done = await mcpOther.call("blackboard_update", { key: "api-contract", action: "done" });
    expect(done.isError).toBe(false);
    expect(done.text).toContain('Marked "api-contract" done');

    const reopened = await mcpOther.call("blackboard_update", { key: "api-contract", action: "reopen" });
    expect(reopened.isError).toBe(false);
    expect(reopened.text).toContain('Reopened "api-contract" (state=open');

    // Mark done, then anyone (non-author) can remove it
    await mcpOther.call("blackboard_update", { key: "api-contract", action: "done" });
    const removedByOther = await mcpOther.call("blackboard_update", { key: "api-contract", action: "remove" });
    expect(removedByOther.isError).toBe(false);
    expect(removedByOther.text).toContain('Removed "api-contract"');
  });

  test("Pi and AGY agents in worktrees of one repository share the same board and produce identical text output", async () => {
    const sandbox = makeDir("rp-mcp-pi-shared-");
    const home = join(sandbox, "home");
    const mainRepo = join(sandbox, "repo");
    const piWorktree = join(sandbox, "repo-wt-pi");
    const env = { ...process.env, REMOTE_PI_HOME: home };

    mkdirSync(mainRepo, { recursive: true });
    const runGit = (args: string[]) =>
      execFileSync("git", args, { cwd: mainRepo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    runGit(["init"]);
    runGit(["config", "user.email", "test@example.com"]);
    runGit(["config", "user.name", "Test"]);
    writeFileSync(join(mainRepo, "README.md"), "# shared\n", "utf8");
    runGit(["add", "README.md"]);
    runGit(["commit", "-m", "init"]);
    runGit(["worktree", "add", "-b", "feat/pi-wt", piWorktree]);

    // Pi side (in linked worktree)
    const piTools = new Map<string, ToolDefinition>();
    const pi = {
      registerTool: (tool: ToolDefinition) => {
        piTools.set(tool.name, tool);
      },
    } as unknown as ExtensionAPI;
    const piAddress = `${piWorktree}@pi-worker`;
    registerBlackboardTools(pi, {
      getCwd: () => piWorktree,
      getAddress: () => piAddress,
      env,
    });
    const callPi = async (
      name: "blackboard_read" | "blackboard_put" | "blackboard_update",
      params: Record<string, unknown> = {},
    ) => {
      const tool = piTools.get(name)! as ToolDefinition<Record<string, never>, unknown>;
      const res = (await tool.execute("tc_shared", params as never, undefined, undefined, { cwd: piWorktree } as never)) as {
        content: Array<{ type: string; text?: string }>;
      };
      return res.content.map((c) => c.text ?? "").join("\n");
    };

    // AGY MCP side (in main repo)
    const agyAddress = `${mainRepo}@agy`;
    const mcpAgy = await startMcpBlackboardClient({ cwd: mainRepo, address: agyAddress, env });

    // 1. Pi creates a task; AGY reads it with identical formatting.
    const piPutText = await callPi("blackboard_put", {
      key: "review-pr2",
      text: "Check shared formatter output",
      topic: "pr2",
    });
    expect(piPutText).toContain('Created "review-pr2"');

    const agyList = await mcpAgy.call("blackboard_read", { sinceRevision: 0 });
    const piList = await callPi("blackboard_read", { sinceRevision: 0 });
    expect(agyList.text).toBe(piList);
    expect(agyList.text).toContain("review-pr2");
    expect(agyList.text).toContain(`author=${piAddress}`);

    // 2. AGY claims and marks it done; Pi sees the state and claims/reads identically.
    const agyClaim = await mcpAgy.call("blackboard_update", { key: "review-pr2", action: "claim" });
    expect(agyClaim.text).toBe(`Claimed "review-pr2" by ${agyAddress} (v1, rev 2).`);

    // Pi cannot steal AGY's claim.
    const piClaimRefused = await callPi("blackboard_update", { key: "review-pr2", action: "claim" });
    expect(piClaimRefused).toContain(agyAddress);

    await mcpAgy.call("blackboard_update", { key: "review-pr2", action: "done" });
    const piSingle = await callPi("blackboard_read", { key: "review-pr2" });
    const agySingle = await mcpAgy.call("blackboard_read", { key: "review-pr2" });
    expect(piSingle).toBe(agySingle.text);
    expect(piSingle).toContain("state: done");
    expect(piSingle).toContain(`assignee: ${agyAddress}`);
  });

  test("refuses foreign keys on all three MCP tools including expected_version typo (MED-1)", async () => {
    const home = makeDir("rp-mcp-bb-home-");
    const repo = makeDir("rp-mcp-bb-repo-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    const mcpAgy = await startMcpBlackboardClient({
      cwd: repo,
      address: `${repo}@agy`,
      env,
      resolveGitRoot: async () => repo,
    });

    await mcpAgy.call("blackboard_put", { key: "item-1", text: "v1 text" });

    const badRead = await mcpAgy.call("blackboard_read", { Key: "item-1" });
    expect(badRead.isError).toBe(true);
    expect(badRead.text).toContain("Key");

    const badPut = await mcpAgy.call("blackboard_put", {
      key: "item-1",
      text: "should not overwrite",
      expected_version: 1,
    });
    expect(badPut.isError).toBe(true);
    expect(badPut.text).toContain("expected_version");

    // Confirm the entry text was NOT overwritten by the typo'd expected_version write.
    const check = await mcpAgy.call("blackboard_read", { key: "item-1" });
    expect(check.text).toContain("v1 text");
    expect(check.text).toContain("version: 1");

    const badUpdate = await mcpAgy.call("blackboard_update", {
      key: "item-1",
      action: "done",
      force: true,
    });
    expect(badUpdate.isError).toBe(true);
    expect(badUpdate.text).toContain("force");
  });

  test.skipIf(process.platform !== "win32")(
    "on win32, two casings of one directory give the same canonical MCP address (LOW-2)",
    () => {
      const base = makeDir("rp-mcp-win-");
      const dir = join(base, "MixedCaseProject");
      mkdirSync(dir, { recursive: true });
      const realDir = realpathSync.native(dir);
      const lower = canonicalizeCwd(realDir.toLowerCase().replaceAll("\\", "/"));
      const upper = canonicalizeCwd(realDir.toUpperCase().replaceAll("/", "\\"));
      expect(lower).toBe(upper);
      expect(composeAddress({ cwd: lower, name: sanitizeMeshName("agy") })).toBe(
        composeAddress({ cwd: upper, name: sanitizeMeshName("agy") }),
      );
    },
  );

  test("module-level MCP server wiring uses the fallback <cwd>@<name> address and reads cleanly (LOW-3)", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "module-test-client", version: "0.0.0" });
    await Promise.all([moduleMcp.connect(serverTransport), client.connect(clientTransport)]);
    cleanups.push(async () => {
      await client.close();
      await moduleMcp.close();
    });

    const statusRes = await client.callTool({ name: "mesh_status", arguments: {} });
    const statusJson = JSON.parse(
      ((statusRes.content ?? []) as Array<{ text?: string }>)[0]?.text ?? "{}",
    ) as { address?: string };
    expect(statusJson.address).toMatch(/^.+@.+$/);

    const readRes = await client.callTool({ name: "blackboard_read", arguments: {} });
    const readText = ((readRes.content ?? []) as Array<{ text?: string }>)[0]?.text ?? "";
    expect(readRes.isError).not.toBe(true);
    expect(readText).toContain("Blackboard");

    const putKey = "mcp-module-wiring-check";
    const putRes = await client.callTool({
      name: "blackboard_put",
      arguments: { key: putKey, text: "module fallback check" },
    });
    expect(putRes.isError).not.toBe(true);

    const getRes = await client.callTool({
      name: "blackboard_read",
      arguments: { key: putKey },
    });
    const getText = ((getRes.content ?? []) as Array<{ text?: string }>)[0]?.text ?? "";
    expect(getText).toContain(`author: ${statusJson.address}`);

    // Clean up our entry from the test-home board.
    await client.callTool({
      name: "blackboard_update",
      arguments: { key: putKey, action: "remove" },
    });
  });

  // Plan/191 — through the real SDK, so this is evidence and not a mock:
  // the `z.enum` on `thinking` is enforced before the handler runs (an
  // unknown level never reaches it), and the host itself refuses AGY plus a
  // level, so a new MCP peer never sends that to an old Pi peer.
  test("module-level spawn_worktree: the SDK enforces the thinking enum, and AGY + thinking is refused by the host (plan/191)", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "spawn-test-client", version: "0.0.0" });
    await Promise.all([moduleMcp.connect(serverTransport), client.connect(clientTransport)]);
    cleanups.push(async () => {
      await client.close();
      await moduleMcp.close();
    });

    const call = async (args: Record<string, unknown>) => {
      try {
        const res = await client.callTool({ name: "spawn_worktree", arguments: args });
        const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
        return { text: content.map((c) => c.text ?? "").join("\n"), isError: res.isError === true };
      } catch (e) {
        return { text: e instanceof Error ? e.message : String(e), isError: true };
      }
    };

    const bad = await call({ target: "C:\\other@pi", thinking: "ultra" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/Invalid arguments for tool spawn_worktree/);

    const agy = await call({ target: "C:\\other@pi", agent: "agy", thinking: "high" });
    expect(agy.isError).toBe(true);
    expect(agy.text).toContain("cannot start AGY with a thinking level");
  });

  const distServerPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../dist/mcp/mesh_server.js",
  );
  test.skipIf(!existsSync(distServerPath))(
    "spawning built dist/mcp/mesh_server.js exposes blackboard tools via listTools (LOW-4)",
    async () => {
      const sandbox = makeDir("rp-mcp-dist-");
      const home = join(sandbox, "home");
      const cwd = join(sandbox, "project");
      mkdirSync(home, { recursive: true });
      mkdirSync(cwd, { recursive: true });

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [distServerPath, "--cwd", cwd],
        env: { ...process.env, REMOTE_PI_HOME: home },
        stderr: "pipe",
      });
      const client = new Client({ name: "dist-smoke-client", version: "0.0.0" });
      await client.connect(transport);
      cleanups.push(async () => {
        await client.close();
        await transport.close();
      });

      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain("blackboard_read");
      expect(names).toContain("blackboard_put");
      expect(names).toContain("blackboard_update");
    },
    15_000,
  );
});

describe("agent_send interrupt parameter (plan/183 PR2)", () => {
  function mockMesh(): {
    target: MeshSendTarget;
    sent: Array<{ kind: "broadcast" | "unicast"; to: string; body: unknown; re: string | null }>;
    nextInterrupt?: boolean;
  } {
    const sent: Array<{ kind: "broadcast" | "unicast"; to: string; body: unknown; re: string | null }> = [];
    const state = { nextInterrupt: true as boolean | undefined };
    const target: MeshSendTarget = {
      address: () => "/repo@agy",
      name: () => "agy",
      send: async (to, body, re) => {
        sent.push({ kind: "broadcast", to, body, re });
      },
      sendWithAck: async (to, body, re) => {
        sent.push({ kind: "unicast", to, body, re });
        return {
          status: "received",
          id: "ack-1",
          target: to,
          busy: false,
          ...(state.nextInterrupt !== undefined ? { interrupt: state.nextInterrupt } : {}),
        };
      },
    };
    return { target, sent, get nextInterrupt() { return state.nextInterrupt; }, set nextInterrupt(v) { state.nextInterrupt = v; } };
  }

  test("schema accepts optional boolean interrupt", () => {
    const schema = z.object(AGENT_SEND_INPUT_SCHEMA);
    expect(schema.parse({ to: "/repo@pi", body: "hi" }).interrupt).toBeUndefined();
    expect(schema.parse({ to: "/repo@pi", body: "hi", interrupt: true }).interrupt).toBe(true);
    expect(schema.parse({ to: "/repo@pi", body: "hi", interrupt: false }).interrupt).toBe(false);
    expect(() => schema.parse({ to: "/repo@pi", body: "hi", interrupt: "yes" })).toThrow();
  });

  test("sets $rp_interrupt on unicast only when interrupt=true, wraps non-object bodies, and ignores broadcast", async () => {
    const mock = mockMesh();

    // Unicast object body + interrupt: true -> sets $rp_interrupt: true
    await executeAgentSend(mock.target, {
      to: "/repo@pi",
      body: { task: "stop" },
      interrupt: true,
    });
    expect(mock.sent.at(-1)).toEqual({
      kind: "unicast",
      to: "/repo@pi",
      body: { task: "stop", $rp_interrupt: true },
      re: null,
    });

    // Unicast non-object body + interrupt: true -> wraps as { message, $rp_interrupt: true }
    await executeAgentSend(mock.target, {
      to: "/repo@pi",
      body: "abort now",
      re: "r-1",
      interrupt: true,
    });
    expect(mock.sent.at(-1)).toEqual({
      kind: "unicast",
      to: "/repo@pi",
      body: { message: "abort now", $rp_interrupt: true },
      re: "r-1",
    });

    // Unicast omitted / false -> never sets $rp_interrupt and strips spoofed key
    await executeAgentSend(mock.target, {
      to: "/repo@pi",
      body: { task: "normal", $rp_interrupt: true },
    });
    expect(mock.sent.at(-1)?.body).toEqual({ task: "normal" });
    await executeAgentSend(mock.target, {
      to: "/repo@pi",
      body: { task: "normal2", $rp_interrupt: true },
      interrupt: false,
    });
    expect(mock.sent.at(-1)?.body).toEqual({ task: "normal2" });
    await executeAgentSend(mock.target, {
      to: "/repo@pi",
      body: "$rp_interrupt plain",
    });
    expect(mock.sent.at(-1)?.body).toBe("$rp_interrupt plain");

    // Broadcast even with interrupt: true or spoofed key -> never sets $rp_interrupt
    const bcast = await executeAgentSend(mock.target, {
      to: "broadcast",
      body: { task: "everyone", $rp_interrupt: true },
      interrupt: true,
    });
    expect(bcast.content[0].text).toBe("Broadcast sent");
    expect(mock.sent.at(-1)).toEqual({
      kind: "broadcast",
      to: "broadcast",
      body: { task: "everyone" },
      re: null,
    });
  });

  test("executeAgentSend reports interrupts-off caveat when target ACK carries interrupt=false", async () => {
    const mock = mockMesh();
    mock.nextInterrupt = false;
    const ackRes = await executeAgentSend(mock.target, {
      to: "/repo@pi",
      body: { task: "ping" },
      interrupt: true,
    });
    expect(ackRes.content[0].text).toContain("Target has interrupts off; message waits as an ordinary one.");
    expect(ackRes.content[0].text).toContain("[busy=false interrupt=false]");
  });
});
