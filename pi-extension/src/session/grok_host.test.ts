import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findGrokTuiPid,
  isGrokMcpHost,
  isRegisteredGrokSessionPid,
  readGrokActiveSessions,
  type ParentQuery,
} from "./grok_host.js";

/** A fake process tree: pid -> parent pid and executable name. */
function treeQuery(tree: Record<number, { ppid: number; name: string }>, visited: number[] = []): ParentQuery {
  return async (pid) => {
    visited.push(pid);
    const entry = tree[pid];
    if (!entry) return null;
    return { ppid: entry.ppid, name: entry.name };
  };
}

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
      { session_id: "s1", pid: 30584, cwd: "C:\\Users\\x\\source", opened_at: "2027-01-01T11:15:46Z" },
      { session_id: "s2", pid: "12", cwd: "C:\\nope" },
      { session_id: "s3" },
      "junk",
      null,
    ]);
    expect(readGrokActiveSessions()).toEqual([
      { sessionId: "s1", pid: 30584, cwd: "C:\\Users\\x\\source" },
    ]);
    expect(isRegisteredGrokSessionPid(30584)).toBe(true);
    expect(isRegisteredGrokSessionPid(12)).toBe(false);

    writeFileSync(join(tempHome, "active_sessions.json"), "{not json", "utf8");
    expect(readGrokActiveSessions()).toEqual([]);
    writeFileSync(join(tempHome, "active_sessions.json"), "{}", "utf8");
    expect(readGrokActiveSessions()).toEqual([]);
  });

  test("findGrokTuiPid walks from the runtime node up to the grok TUI (one hop, as on Windows)", async () => {
    registerSessions([{ session_id: "s1", pid: 30584, cwd: "C:\\Users\\x\\source" }]);
    // mesh_server (27932) -> runtime node (31032) -> grok.exe (30584) -> pwsh (13176)
    const visited: number[] = [];
    const query = treeQuery(
      {
        31032: { ppid: 30584, name: "node.exe" },
        30584: { ppid: 13176, name: "grok.exe" },
        13176: { ppid: 27404, name: "pwsh.exe" },
      },
      visited,
    );
    expect(await findGrokTuiPid(31032, { queryParent: query })).toBe(30584);
    // The TUI is found at the second query; the walk never reaches the shell above it.
    expect(visited).toEqual([31032, 30584]);
  });

  test("findGrokTuiPid skips wrapper shells between the TUI and the server", async () => {
    // mesh server (50) -> cmd.exe shim (40) -> gork.exe (30) -> pwsh (20)
    const query = treeQuery({
      50: { ppid: 40, name: "node" },
      40: { ppid: 30, name: "cmd.exe" },
      30: { ppid: 20, name: "gork.exe" },
    });
    // Unregistered (a headless run): refused by default, found with the check off.
    expect(await findGrokTuiPid(50, { queryParent: query })).toBe(null);
    expect(await findGrokTuiPid(50, { queryParent: query, requireRegistered: false })).toBe(30);
    // Registered TUI: found through the shim.
    registerSessions([{ session_id: "s1", pid: 30, cwd: "/w" }]);
    expect(await findGrokTuiPid(50, { queryParent: query })).toBe(30);
  });

  test("findGrokTuiPid returns null when the chain ends or no Grok process is in it", async () => {
    registerSessions([{ session_id: "s1", pid: 30584 }]);
    const visited: number[] = [];
    // A Claude-like host: node -> claude -> WindowsTerminal -> explorer
    const query = treeQuery(
      {
        10: { ppid: 20, name: "node.exe" },
        20: { ppid: 30, name: "claude.exe" },
        30: { ppid: 40, name: "WindowsTerminal.exe" },
        40: { ppid: 0, name: "explorer.exe" },
      },
      visited,
    );
    expect(await findGrokTuiPid(10, { queryParent: query })).toBe(null);
    expect(visited).toEqual([10, 20, 30, 40]);

    expect(await findGrokTuiPid(0, { queryParent: query })).toBe(null);
    expect(await findGrokTuiPid(-1, { queryParent: query })).toBe(null);

    // Hop limit: a chain longer than maxHops gives up.
    const longTree: Record<number, { ppid: number; name: string }> = {};
    for (let pid = 1; pid < 40; pid++) longTree[pid] = { ppid: pid + 1, name: "node" };
    expect(await findGrokTuiPid(1, { queryParent: treeQuery(longTree), maxHops: 3 })).toBe(null);
  });

  test("findGrokTuiPid refuses an unregistered grok process (headless run) unless told not to", async () => {
    const query = treeQuery({
      31032: { ppid: 30584, name: "node.exe" },
      30584: { ppid: 13176, name: "grok.exe" },
    });
    // No registry file: `grok -p` shares its caller's console, nobody may type there.
    expect(await findGrokTuiPid(31032, { queryParent: query })).toBe(null);
    // A different pid registered: still no.
    registerSessions([{ session_id: "s9", pid: 999, cwd: "/w" }]);
    expect(await findGrokTuiPid(31032, { queryParent: query })).toBe(null);
    // Registered TUI: found.
    registerSessions([{ session_id: "s1", pid: 30584, cwd: "/w" }]);
    expect(await findGrokTuiPid(31032, { queryParent: query })).toBe(30584);
  });

  test("findGrokTuiPid: an injected query is never served from the module cache", async () => {
    registerSessions([{ session_id: "s1", pid: 30584, cwd: "/w" }]);
    let calls = 0;
    const query: ParentQuery = async (pid) => {
      calls++;
      if (pid === 31032) return { ppid: 30584, name: "node.exe" };
      if (pid === 30584) return { ppid: 13176, name: "grok.exe" };
      return null;
    };
    // Injected queries bypass the module cache (tests must not share state).
    expect(await findGrokTuiPid(31032, { queryParent: query })).toBe(30584);
    expect(await findGrokTuiPid(31032, { queryParent: query })).toBe(30584);
    expect(calls).toBe(4); // two lookups x two hops (31032 -> 30584)
  });
});