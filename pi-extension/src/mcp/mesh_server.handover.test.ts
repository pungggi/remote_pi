/**
 * Restart handover of the MCP mesh server, exercised on the built
 * `dist/mcp/mesh_server.js` over stdio the way Grok or Claude Code runs it
 * (review R1-3). The servers get an isolated `REMOTE_PI_HOME`, so the broker
 * socket, the locks, the inbox state files and the conversation registry all
 * live in a temp folder and never touch the user's mesh.
 *
 * The host is `claude` (or none) for the handover cases: `hostTuiPid()` is
 * `process.ppid` for every non-Grok host, and that is this test process, so
 * a handover file can name the "same host" without any OS query. The wake
 * itself is never attempted: `claude` is not a terminal-wake host, so no
 * test types into a console. The one Grok case has no TUI above the server
 * and therefore no wake target either.
 */
import { afterEach, describe, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioClientTransport as StdioTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { inboxStatePathFor, isProcessAlive, readInboxHandoff, writeInboxState, type InboxMessageLike } from "./inbox_state.js";
import { canonicalizeCwd } from "./mesh_server.js";

const distServerPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/mcp/mesh_server.js");

/** A pid that was alive a moment ago and is gone now: dead on every OS. */
function deadPid(): number {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  const pid = child.pid ?? 0;
  child.kill();
  return pid;
}

function msg(id: string, body: string, overrides: Partial<InboxMessageLike> = {}): InboxMessageLike {
  return { id, from: `${tmpdir()}@pi`, body: { task: body }, re: null, at: "2027-01-01T12:00:00.000Z", ...overrides };
}

interface Server {
  readonly client: Client;
  readonly transport: StdioClientTransport;
  readonly pid: number;
  stderrLines(): string[];
}

interface Harness {
  readonly home: string;
  readonly cwd: string;
  start(opts: { name: string; host?: string }): Promise<Server>;
  waitJoined(server: Server): Promise<{ address: string; unreadCount: number }>;
  call(server: Server, name: string, args?: Record<string, unknown>): Promise<string>;
  close(server: Server): Promise<void>;
  closeAll(): Promise<void>;
  statePath(name: string): string;
  sessionsDir(): string;
}

async function makeHarness(): Promise<Harness> {
  const sandbox = mkdtempSync(join(tmpdir(), "remote-pi-handover-"));
  const home = join(sandbox, "home");
  // The folder as the server receives it (--cwd) and the form it derives.
  // Resolve after creating it: the server canonicalizes an existing folder.
  const rawCwd = join(sandbox, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(rawCwd, { recursive: true });
  const cwd = canonicalizeCwd(rawCwd);
  // The test process writes and reads state files itself (the handover file,
  // the checks): same home as the server, never the user's ~/.pi.
  process.env["REMOTE_PI_HOME"] = home;
  const open = new Set<Server>();

  const start = async (opts: { name: string; host?: string }): Promise<Server> => {
    const transport = new StdioTransport({
      command: process.execPath,
      args: [distServerPath, "--cwd", rawCwd, "--auto-join", "--no-bridge"],
      env: {
        ...process.env,
        REMOTE_PI_HOME: home,
        REMOTE_PI_MCP_AUTO_JOIN: "1",
        REMOTE_PI_MCP_NAME: opts.name,
        ...(opts.host ? { REMOTE_PI_MCP_HOST: opts.host } : {}),
      },
      stderr: "pipe",
    });
    const lines: string[] = [];
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) lines.push(line);
    });
    const client = new Client({ name: "handover-test", version: "0.0.0" });
    await client.connect(transport);
    const server: Server = { client, transport, pid: transport.pid ?? -1, stderrLines: () => lines };
    open.add(server);
    return server;
  };

  const call = async (server: Server, name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const res = (await server.client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text?: string }> };
    return res.content.map((c) => c.text ?? "").join("\n");
  };

  const waitJoined = async (server: Server) => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      let status: { joined?: boolean; address?: string; unreadCount?: number } = {};
      try {
        status = JSON.parse(await call(server, "mesh_status"));
      } catch {
        status = {};
      }
      if (status.joined) {
        return { address: status.address ?? "", unreadCount: status.unreadCount ?? 0 };
      }
      if (Date.now() > deadline) throw new Error(`server did not join: ${server.stderrLines().join(" | ")}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  const close = async (server: Server): Promise<void> => {
    if (!open.has(server)) return;
    open.delete(server);
    try {
      await server.client.close();
    } catch {
      /* already gone */
    }
    try {
      await server.transport.close();
    } catch {
      /* already gone */
    }
  };

  const closeAll = async (): Promise<void> => {
    for (const server of [...open]) await close(server);
  };

  return {
    home,
    cwd,
    start,
    waitJoined,
    call,
    close,
    closeAll,
    statePath: (name: string) => inboxStatePathFor(cwd, name),
    sessionsDir: () => join(home, ".pi", "piper", "sessions", "local"),
  };
}

/** The pruner of an older build or another host: every dead-pid record goes. */
function pruneDeadInboxFiles(h: Harness): { pruned: string[]; seen: Array<{ file: string; pid: number }> } {
  const dir = join(h.sessionsDir(), "inbox");
  const out = { pruned: [] as string[], seen: [] as Array<{ file: string; pid: number }> };
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    const file = join(dir, entry);
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { pid?: number };
      if (typeof parsed.pid !== "number") continue;
      out.seen.push({ file, pid: parsed.pid });
      if (!isProcessAlive(parsed.pid)) {
        unlinkSync(file);
        out.pruned.push(entry);
      }
    } catch {
      /* vanished meanwhile */
    }
  }
  return out;
}

/** Waits until `probe` returns true, polling every `ms`. */
async function until(probe: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, ms));
  }
}

describe.skipIf(!existsSync(distServerPath))("restart handover of the built mesh server", { timeout: 90_000 }, () => {
  let h: Harness;
  let sandbox = "";
  const prevHome = process.env["REMOTE_PI_HOME"];

  afterEach(async () => {
    if (h) await h.closeAll();
    // The test process writes and reads state files itself: keep it in the
    // sandbox's home too, never in the user's ~/.pi.
    if (prevHome === undefined) delete process.env["REMOTE_PI_HOME"];
    else process.env["REMOTE_PI_HOME"] = prevHome;
    for (let i = 0; i < 10 && existsSync(sandbox); i++) {
      try {
        rmSync(sandbox, { recursive: true, force: true });
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  });

  test("(a) the successor of the same host re-queues a dead predecessor's pending messages", async () => {
    h = await makeHarness();
    sandbox = dirname(h.home);
    const gone = deadPid();
    writeInboxState({
      cwd: h.cwd,
      name: "claude",
      address: `${h.cwd}@claude`,
      pid: gone,
      ppid: process.pid, // the predecessor ran under this test process, as the successor will
      messages: [msg("m-1", "first task"), msg("m-2", "second task")],
      wokenKey: "cold:m-2:2",
    });

    const server = await h.start({ name: "claude", host: "claude" });
    const status = await h.waitJoined(server);
    // Re-queued before the join completed: the roster sees the right queue depth.
    expect(status.unreadCount).toBe(2);

    const text = await h.call(server, "get_messages");
    expect(text).toContain("id=m-1");
    expect(text).toContain("first task");
    expect(text).toContain("id=m-2");
    expect(text).toContain("second task");
    expect(await h.call(server, "get_messages")).toBe("(no messages)");

    // The file is the successor's now, empty, and names the same host.
    const after = readInboxHandoff(h.cwd, "claude");
    expect(after).toEqual({ pid: server.pid, ppid: process.pid, messages: [], updatedAt: expect.any(Number), wokenKey: null });
    expect(server.stderrLines().join("\n")).toContain(`recovered 2 unread message(s) from the previous mesh server (pid ${gone})`);
  });

  test("(b) a predecessor of another host is dropped, not re-queued", async () => {
    h = await makeHarness();
    sandbox = dirname(h.home);
    const gone = deadPid();
    writeInboxState({
      cwd: h.cwd,
      name: "claude",
      address: `${h.cwd}@claude`,
      pid: gone,
      ppid: gone + 1, // some other session's TUI
      messages: [msg("m-1", "not ours"), msg("m-2", "not ours either")],
    });

    const server = await h.start({ name: "claude", host: "claude" });
    const status = await h.waitJoined(server);
    expect(status.unreadCount).toBe(0);
    expect(await h.call(server, "get_messages")).toBe("(no messages)");
    const log = server.stderrLines().join("\n");
    expect(log).toContain(`dropping 2 unread message(s) left by mesh server ${gone}: another session of this host name`);
    expect(readInboxHandoff(h.cwd, "claude")).toEqual({ pid: server.pid, ppid: process.pid, messages: [], updatedAt: expect.any(Number), wokenKey: null });
  });

  test("(c) the handover is taken before the broker connect, where dead-pid pruners run", async () => {
    h = await makeHarness();
    sandbox = dirname(h.home);
    const gone = deadPid();
    // Registry housekeeping after the connect (`pruneDeadConversations`) is
    // what gives a pruner of an older build its window between "joined" and
    // "recovered" when the handover runs too late. Plant enough dead records
    // to make that window measurably long, and use its log line as the trigger.
    const conversations = join(h.sessionsDir(), "conversations");
    mkdirSync(conversations, { recursive: true });
    for (let i = 0; i < 1_500; i++) {
      writeFileSync(join(conversations, `dead-${i}.json`), JSON.stringify({ conversationId: `dead-${i}`, hostPid: gone }), "utf8");
    }
    writeInboxState({
      cwd: h.cwd,
      name: "claude",
      address: `${h.cwd}@claude`,
      pid: gone,
      ppid: process.pid,
      messages: [msg("m-1", "taken over in time")],
    });

    const server = await h.start({ name: "claude", host: "claude" });
    const registryLog = join(h.home, ".pi", "piper", "agy-registry.log");
    await until(() => existsSync(registryLog), 2, "the registry log of the post-connect prune");
    const pruner = pruneDeadInboxFiles(h);

    await h.waitJoined(server);
    // The pruner ran while the server was already past the handover: it found
    // the file in the successor's name and had nothing to delete.
    expect(pruner.seen.map((s) => s.file)).toContain(h.statePath("claude"));
    expect(pruner.seen.find((s) => s.file === h.statePath("claude"))?.pid).toBe(server.pid);
    expect(pruner.pruned).toEqual([]);

    const text = await h.call(server, "get_messages");
    expect(text).toContain("taken over in time");
  });

  test("(d) shutdown keeps unread messages for the successor and removes an empty record", async () => {
    h = await makeHarness();
    sandbox = dirname(h.home);
    const first = await h.start({ name: "claude", host: "claude" });
    const peer = await h.start({ name: "peer" });
    const firstStatus = await h.waitJoined(first);
    await h.waitJoined(peer);

    const ack = await h.call(peer, "agent_send", { to: firstStatus.address, body: { task: "survive the restart" } });
    expect(ack).toContain("Delivered");
    await until(() => readInboxHandoff(h.cwd, "claude")?.messages.length === 1, 20, "the delivered message in the state file");

    await h.close(first);
    await until(() => !isProcessAlive(first.pid), 50, "the first server to exit");
    // Unread at shutdown: the file stays, with the dead writer and the host pid.
    expect(existsSync(h.statePath("claude"))).toBe(true);
    expect(readInboxHandoff(h.cwd, "claude")).toEqual({
      pid: first.pid,
      ppid: process.pid,
      messages: [expect.objectContaining({ id: expect.any(String), body: { task: "survive the restart" } })],
      updatedAt: expect.any(Number),
      wokenKey: null,
    });

    const second = await h.start({ name: "claude", host: "claude" });
    const secondStatus = await h.waitJoined(second);
    expect(secondStatus.unreadCount).toBe(1);
    expect(await h.call(second, "get_messages")).toContain("survive the restart");

    // Nothing unread at shutdown: the record goes, as it always did.
    await h.close(second);
    await until(() => !isProcessAlive(second.pid), 50, "the second server to exit");
    expect(existsSync(h.statePath("claude"))).toBe(false);
  });

  test("(e) a Grok host with no TUI above the server takes no handover and has no wake target", async () => {
    h = await makeHarness();
    sandbox = dirname(h.home);
    const gone = deadPid();
    // Same host pid a successful TUI lookup would have compared against.
    writeInboxState({
      cwd: h.cwd,
      name: "grok-test",
      address: `${h.cwd}@grok-test`,
      pid: gone,
      ppid: process.pid,
      messages: [msg("m-1", "nobody to hand to")],
    });

    const server = await h.start({ name: "grok-test", host: "grok" });
    await h.waitJoined(server);
    expect(await h.call(server, "get_messages")).toBe("(no messages)");
    // The TUI lookup runs once for the handover and logs its miss.
    await until(
      () => server.stderrLines().some((l) => l.includes("grok TUI process not found")),
      50,
      "the TUI lookup miss",
    );
    const log = server.stderrLines().join("\n");
    expect(log).toContain("grok TUI process not found above the mesh server");
    expect(log).toContain(`dropping 1 unread message(s) left by mesh server ${gone}: session host unknown`);
    // No TUI pid resolved, so the record keeps the plain parent pid.
    expect(readInboxHandoff(h.cwd, "grok-test")).toEqual({ pid: server.pid, ppid: process.pid, messages: [], updatedAt: expect.any(Number), wokenKey: null });
  });
});
