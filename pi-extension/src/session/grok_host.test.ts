import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  createAncestorQuery,
  findGrokTuiPid,
  isGrokMcpHost,
  matchRegisteredGrokSession,
  readGrokActiveSessions,
  type AncestorQuery,
  type ProcessInfo,
} from "./grok_host.js";

const MINUTE = 60_000;
const T0 = Date.parse("2027-01-01T12:00:00.000Z");

function proc(pid: number, ppid: number | null, name: string, startedAt: number | null = null): ProcessInfo {
  return { pid, ppid, name, startedAt };
}

/** A fake ancestor chain: `chain[0]` is the queried pid, then its parents. */
function chainQuery(chain: ProcessInfo[], visited: number[] = []) {
  return async (startPid: number, maxHops: number) => {
    visited.push(startPid);
    return chain.slice(0, maxHops);
  };
}

// The measured Windows layout: mesh server -> runtime node -> grok.exe -> pwsh.
const TUI_STARTED = T0 - 5_000;
const windowsChain = (): ProcessInfo[] => [
  proc(31032, 30584, "node.exe", TUI_STARTED + 2_000),
  proc(30584, 13176, "grok.exe", TUI_STARTED),
  proc(13176, 27404, "pwsh.exe", TUI_STARTED - 100),
];

describe("grok_host", () => {
  let tempHome = "";
  const prevHome = process.env["GROK_HOME"];

  beforeEach(() => {
    tempHome = join(tmpdir(), `grok-host-test-${process.pid}-${Date.now()}`);
    mkdirSync(tempHome, { recursive: true });
    process.env["GROK_HOME"] = tempHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env["GROK_HOME"];
    else process.env["GROK_HOME"] = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
  });

  function registerSessions(entries: unknown[]) {
    writeFileSync(join(tempHome, "active_sessions.json"), JSON.stringify(entries), "utf8");
  }

  // The registry entry's folder: a real folder of this machine, so the folder
  // check holds on Linux CI as well as on Windows (a Windows-style path is
  // not a path there). Created per test, like the registry file.
  let ws = "";
  let other = "";
  beforeEach(() => {
    ws = join(tempHome, "source");
    other = join(tempHome, "other-project");
    mkdirSync(ws, { recursive: true });
    mkdirSync(other, { recursive: true });
  });

  const tuiEntry = (overrides: Record<string, unknown> = {}) => ({
    session_id: "s1",
    pid: 30584,
    cwd: ws,
    opened_at: new Date(TUI_STARTED + 4_000).toISOString(),
    ...overrides,
  });

  test("isGrokMcpHost only accepts an explicit REMOTE_PI_MCP_HOST=grok", () => {
    expect(isGrokMcpHost({ REMOTE_PI_MCP_HOST: "grok" })).toBe(true);
    expect(isGrokMcpHost({ REMOTE_PI_MCP_HOST: " Grok " })).toBe(true);
    expect(isGrokMcpHost({ REMOTE_PI_MCP_HOST: "GROK" })).toBe(true);
    expect(isGrokMcpHost({ REMOTE_PI_MCP_HOST: "agy" })).toBe(false);
    expect(isGrokMcpHost({ REMOTE_PI_MCP_HOST: "claude" })).toBe(false);
    expect(isGrokMcpHost({ REMOTE_PI_MCP_HOST: "" })).toBe(false);
    expect(isGrokMcpHost({})).toBe(false);
  });

  test("readGrokActiveSessions parses the registry and drops malformed entries", () => {
    expect(readGrokActiveSessions()).toEqual([]); // file missing
    registerSessions([
      {
        session_id: "s1",
        pid: 30584,
        cwd: ws,
        opened_at: "2027-01-01T11:15:46.904Z",
      },
      { session_id: "s2", pid: "12", cwd: "C:\\nope" },
      { session_id: "s3" },
      { session_id: "s4", pid: 7, cwd: "/w", opened_at: "not a date" },
      "junk",
      null,
    ]);
    expect(readGrokActiveSessions()).toEqual([
      { sessionId: "s1", pid: 30584, cwd: ws, openedAt: Date.parse("2027-01-01T11:15:46.904Z") },
      { sessionId: "s4", pid: 7, cwd: "/w", openedAt: null },
    ]);

    writeFileSync(join(tempHome, "active_sessions.json"), "{not json", "utf8");
    expect(readGrokActiveSessions()).toEqual([]);
    writeFileSync(join(tempHome, "active_sessions.json"), "{}", "utf8");
    expect(readGrokActiveSessions()).toEqual([]);
  });

  test("findGrokTuiPid walks from the runtime node up to the grok TUI (one hop, as on Windows)", async () => {
    registerSessions([tuiEntry()]);
    const visited: number[] = [];
    const query = chainQuery(windowsChain(), visited);
    expect(await findGrokTuiPid(31032, { queryAncestors: query, cwd: ws + sep })).toBe(30584);
    // One query for the whole chain (a PowerShell spawn per hop would be slow).
    expect(visited).toEqual([31032]);
  });

  test("findGrokTuiPid skips wrapper shells between the TUI and the server", async () => {
    // mesh server (50) -> cmd.exe shim (40) -> gork.exe (30) -> pwsh (20)
    const chain = [proc(50, 40, "node", T0), proc(40, 30, "cmd.exe", T0 - 10_000), proc(30, 20, "gork.exe", T0 - 20_000)];
    const query = chainQuery(chain);
    const entry = { session_id: "s1", pid: 30, cwd: "/w", opened_at: new Date(T0 - 15_000).toISOString() };
    registerSessions([entry]);
    expect(await findGrokTuiPid(50, { queryAncestors: query, cwd: "/w" })).toBe(30);
    // The registry check can be switched off (tests, diagnostics).
    registerSessions([]);
    expect(await findGrokTuiPid(50, { queryAncestors: query, requireRegistered: false })).toBe(30);
  });

  test("findGrokTuiPid returns null when the chain ends or no Grok process is in it", async () => {
    registerSessions([tuiEntry()]);
    // A Claude-like host: node -> claude -> WindowsTerminal -> explorer
    const claudeChain = [
      proc(10, 20, "node.exe", T0),
      proc(20, 30, "claude.exe", T0),
      proc(30, 40, "WindowsTerminal.exe", T0),
      proc(40, null, "explorer.exe", T0),
    ];
    expect(await findGrokTuiPid(10, { queryAncestors: chainQuery(claudeChain), cwd: ws })).toBeNull();
    expect(await findGrokTuiPid(0, { queryAncestors: chainQuery(claudeChain) })).toBeNull();
    expect(await findGrokTuiPid(-1, { queryAncestors: chainQuery(claudeChain) })).toBeNull();
    // Hop limit: the TUI sits beyond maxHops.
    expect(
      await findGrokTuiPid(31032, { queryAncestors: chainQuery(windowsChain()), maxHops: 1, cwd: ws }),
    ).toBeNull();
    // Nothing readable at all.
    expect(await findGrokTuiPid(31032, { queryAncestors: async () => [], cwd: ws })).toBeNull();
  });

  test("findGrokTuiPid refuses an unregistered grok process (headless run)", async () => {
    const query = chainQuery(windowsChain());
    // No registry file: `grok -p` shares its caller's console, nobody may type there.
    expect(await findGrokTuiPid(31032, { queryAncestors: query, cwd: ws })).toBeNull();
    // A different pid registered: still no.
    registerSessions([{ session_id: "s9", pid: 999, cwd: ws, opened_at: new Date(T0).toISOString() }]);
    expect(await findGrokTuiPid(31032, { queryAncestors: query, cwd: ws })).toBeNull();
    // Registered TUI: found.
    registerSessions([tuiEntry()]);
    expect(await findGrokTuiPid(31032, { queryAncestors: query, cwd: ws })).toBe(30584);
  });

  test("R1-2: a recycled pid whose process started after the session opened is refused", async () => {
    // The dead TUI registered at TUI_STARTED + 4 s. A new process that got the
    // same pid later (here: a `grok -p` started an hour later) must not pass.
    const recycled: ProcessInfo[] = [
      proc(31032, 30584, "node.exe", TUI_STARTED + 3_600_000 + 2_000),
      proc(30584, 13176, "grok.exe", TUI_STARTED + 3_600_000),
    ];
    registerSessions([tuiEntry()]);
    const query = chainQuery(recycled);
    expect(await findGrokTuiPid(31032, { queryAncestors: query, cwd: ws })).toBeNull();

    const verdict = matchRegisteredGrokSession(30584, { startedAt: TUI_STARTED + 3_600_000, cwd: ws });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain("recycled pid");

    // The same pid, process started before the session opened: accepted.
    expect(matchRegisteredGrokSession(30584, { startedAt: TUI_STARTED, cwd: ws })).toEqual({
      ok: true,
      session: expect.objectContaining({ pid: 30584 }),
    });
    // Slack of one second for clock granularity.
    expect(matchRegisteredGrokSession(30584, { startedAt: TUI_STARTED + 4_000 + 999, cwd: ws }).ok).toBe(true);
    expect(matchRegisteredGrokSession(30584, { startedAt: TUI_STARTED + 4_000 + 1_001, cwd: ws }).ok).toBe(false);
  });

  test("R1-2: a registered session of another folder is refused; the start time alone is not enough", async () => {
    registerSessions([tuiEntry({ cwd: other })]);
    expect(
      matchRegisteredGrokSession(30584, { startedAt: TUI_STARTED, cwd: ws }),
    ).toEqual({ ok: false, reason: expect.stringContaining(`not for ${ws}`) });
    // Same folder with a trailing separator: accepted.
    expect(matchRegisteredGrokSession(30584, { startedAt: TUI_STARTED, cwd: other + sep }).ok).toBe(true);
    // Same folder in another letter case: accepted on Windows only, where
    // the file system ignores it; on Linux it is another folder.
    expect(
      matchRegisteredGrokSession(30584, { startedAt: TUI_STARTED, cwd: other.toUpperCase() }).ok,
    ).toBe(process.platform === "win32");
    // Through findGrokTuiPid the folder comes from the mesh server's cwd.
    registerSessions([tuiEntry()]);
    expect(await findGrokTuiPid(31032, { queryAncestors: chainQuery(windowsChain()), cwd: join(tempHome, "elsewhere") })).toBeNull();
    expect(await findGrokTuiPid(31032, { queryAncestors: chainQuery(windowsChain()), cwd: ws })).toBe(30584);
  });

  test("R1-2: without a start time the folder decides; without either the match is refused", () => {
    registerSessions([tuiEntry()]);
    // Start time unknown (OS did not tell): folder match is required.
    expect(matchRegisteredGrokSession(30584, { startedAt: null, cwd: ws }).ok).toBe(true);
    expect(matchRegisteredGrokSession(30584, { startedAt: null, cwd: join(tempHome, "nope") }).ok).toBe(false);
    expect(matchRegisteredGrokSession(30584, { startedAt: null }).ok).toBe(false);
    // Entry without opened_at: the start time cannot be checked, folder must.
    registerSessions([tuiEntry({ opened_at: "garbage" })]);
    expect(matchRegisteredGrokSession(30584, { startedAt: TUI_STARTED, cwd: ws }).ok).toBe(false);
    expect(matchRegisteredGrokSession(30584, { startedAt: null, cwd: ws }).ok).toBe(true);
    // Entry without cwd: the start time must be checkable.
    registerSessions([tuiEntry({ cwd: "" })]);
    expect(matchRegisteredGrokSession(30584, { startedAt: TUI_STARTED, cwd: ws }).ok).toBe(true);
    expect(matchRegisteredGrokSession(30584, { startedAt: null, cwd: ws }).ok).toBe(false);
  });

  test("a session opened long after the process started is still that process (/new re-registers)", () => {
    registerSessions([tuiEntry({ opened_at: new Date(TUI_STARTED + 6 * 60 * MINUTE).toISOString() })]);
    expect(matchRegisteredGrokSession(30584, { startedAt: TUI_STARTED, cwd: ws }).ok).toBe(true);
  });

  test("findGrokTuiPid: an injected query is never served from the module cache", async () => {
    registerSessions([tuiEntry()]);
    let calls = 0;
    const query: AncestorQuery = async (startPid: number) => {
      calls++;
      return startPid === 31032 ? windowsChain() : [];
    };
    expect(await findGrokTuiPid(31032, { queryAncestors: query, cwd: ws })).toBe(30584);
    expect(await findGrokTuiPid(31032, { queryAncestors: query, cwd: ws })).toBe(30584);
    expect(calls).toBe(2);
  });

  test("createAncestorQuery (POSIX branch): one ps per hop, name from args, start time from etime", async () => {
    // `ps -o pid=,ppid=,etime=,args=` output as Linux writes it: padded
    // columns, then the command line. `comm` would say `mainthread` for a
    // Node process there, hence args.
    const lines: Record<number, string> = {
      50: '     50      40       00:03 /usr/local/bin/node dist/mcp/mesh_server.js',
      40: '     40      30    1:02:03 /home/u/.grok/runtime/abc/node/bin/node --use-system-ca x',
      30: '     30       1    2-00:00:01 /home/u/.grok/bin/grok',
    };
    const spawnFn = ((command: string, args: string[]) => {
      const child = new EventEmitter() as unknown as ChildProcess & { stdout: EventEmitter };
      child.stdout = new EventEmitter();
      child.kill = vi.fn().mockReturnValue(true);
      const pid = Number(args[args.length - 1]);
      expect(command).toBe("ps");
      queueMicrotask(() => {
        if (lines[pid]) child.stdout.emit("data", Buffer.from(lines[pid] + "\n"));
        child.emit("close", 0);
      });
      return child;
    }) as unknown as typeof spawn;
    const now = Date.parse("2027-01-01T12:00:00.000Z");
    const query = createAncestorQuery({ platform: "linux", spawnFn, now: () => now });
    const chain = await query(50, 8);
    expect(chain).toEqual([
      { pid: 50, ppid: 40, name: "node", startedAt: now - 3_000 },
      { pid: 40, ppid: 30, name: "node", startedAt: now - ((1 * 3600 + 2 * 60 + 3) * 1_000) },
      { pid: 30, ppid: 1, name: "grok", startedAt: now - ((2 * 86400 + 1) * 1_000) },
      // pid 1 is not in the table: the chain ends there, after the query.
    ]);
    // findGrokTuiPid on top of it, with the registry checks.
    registerSessions([tuiEntry({ pid: 30, opened_at: new Date(now - 1_000).toISOString() })]);
    expect(await findGrokTuiPid(50, { queryAncestors: query, cwd: ws })).toBe(30);
  });

  test("createAncestorQuery reads the real chain of this process (PowerShell on Windows, ps elsewhere)", async () => {
    const query = (await import("./grok_host.js")).createAncestorQuery();
    const chain = await query(process.pid, 3);
    expect(chain.length).toBeGreaterThanOrEqual(1);
    expect(chain[0]!.pid).toBe(process.pid);
    expect(chain[0]!.name.toLowerCase()).toMatch(/^(node|nodejs|node\.exe)$/);
    // The start time is what tells a recycled pid from the TUI (R1-2).
    expect(chain[0]!.startedAt).not.toBeNull();
    if (chain[0]!.startedAt !== null) {
      const age = Date.now() - chain[0]!.startedAt;
      expect(age).toBeGreaterThan(0);
      expect(age).toBeLessThan(10 * MINUTE);
    }
    if (chain[0]!.ppid !== null) {
      expect(chain[1]?.pid).toBe(chain[0]!.ppid);
    }
  }, 30_000);
});
