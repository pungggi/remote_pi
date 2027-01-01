/**
 * Grok Build (`grok`) host support for the remote-pi mesh MCP server.
 *
 * Background: Grok runs the MCP server two processes below its TUI:
 * `grok.exe` (the TUI, on the user's console) -> the runtime `node.exe` it
 * ships in `~/.grok/runtime/<hash>/` (MCP launcher) -> `mesh_server.js`.
 * The runtime node gets a hidden console of its own, so `process.ppid` does
 * NOT share the TUI's console (measured 2027-01-01, grok 2.0.31, Windows).
 * A terminal wake (`console_wake.ps1`) that targets `process.ppid` would type
 * into that hidden console and still report "woken".
 *
 * So for a Grok host the wake target is the `grok` process itself, found by
 * walking the ancestor chain from `process.ppid` until a process with a Grok
 * TUI name appears. Same idea as `mesh_hook.mjs`'s `resolveSessionHostPid`,
 * which skips the shell that wrapped a hook.
 *
 * Grok has no equivalent of `agentapi send-message` for a shell-route TUI
 * (only the daemon/leader route lets a second client start a turn in a
 * session), so the console wake is the idle trigger, exactly as for the `agy`
 * CLI.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** Process names (lower-cased base name) of the Grok TUI executable. */
export const GROK_TUI_PROCESS_NAMES: ReadonlySet<string> = new Set([
  "grok",
  "grok.exe",
  "gork",
  "gork.exe",
]);

const MAX_ANCESTOR_HOPS = 8;
const QUERY_TIMEOUT_MS = 10_000;
const MAX_STDOUT_BYTES = 256;

export interface ProcessParentInfo {
  readonly ppid: number | null;
  readonly name: string;
}

export type ParentQuery = (pid: number) => Promise<ProcessParentInfo | null>;

export interface FindGrokTuiPidDeps {
  readonly queryParent?: ParentQuery;
  readonly maxHops?: number;
  /** Default true: the TUI must be a registered interactive session. */
  readonly requireRegistered?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
}

/**
 * Returns true when this MCP server process runs under Grok Build. Only an
 * explicit `REMOTE_PI_MCP_HOST=grok` counts: nothing in the environment
 * distinguishes a Grok-launched server from any other node child reliably.
 */
export function isGrokMcpHost(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["REMOTE_PI_MCP_HOST"]?.trim().toLowerCase() === "grok";
}

export interface GrokActiveSession {
  readonly sessionId: string;
  readonly pid: number;
  readonly cwd: string;
}

/** `~/.grok/active_sessions.json`: Grok's cross-process registry of its
 *  interactive sessions (`cli.session_registry`). Headless runs (`grok -p`,
 *  `grok agent …`) do not register (measured 2027-01-01, grok 2.0.31). */
export function grokActiveSessionsPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env["GROK_HOME"]?.trim() || join(homedir(), ".grok");
  return join(home, "active_sessions.json");
}

export function readGrokActiveSessions(env: NodeJS.ProcessEnv = process.env): GrokActiveSession[] {
  const path = grokActiveSessionsPath(env);
  if (!existsSync(path)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(parsed)) return [];
    const sessions: GrokActiveSession[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (typeof e["pid"] !== "number" || !Number.isInteger(e["pid"]) || e["pid"] <= 0) continue;
      sessions.push({
        sessionId: typeof e["session_id"] === "string" ? e["session_id"] : "",
        pid: e["pid"],
        cwd: typeof e["cwd"] === "string" ? e["cwd"] : "",
      });
    }
    return sessions;
  } catch {
    return [];
  }
}

/** True when `pid` is a registered interactive Grok session (a TUI). */
export function isRegisteredGrokSessionPid(
  pid: number,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return readGrokActiveSessions(env).some((s) => s.pid === pid);
}

/**
 * Asks the OS for the parent PID and executable name of `pid`.
 * Windows: PowerShell CIM query (slow when cold, hence the 10 s cap).
 * POSIX: `ps -o ppid=,comm= -p <pid>`.
 */
export function createProcessParentQuery(deps: {
  readonly platform?: NodeJS.Platform;
  readonly spawnFn?: typeof spawn;
} = {}): ParentQuery {
  const platform = deps.platform ?? process.platform;
  const spawnFn = deps.spawnFn ?? spawn;
  return (pid) =>
    new Promise((resolve) => {
      const isWindows = platform === "win32";
      const command = isWindows ? "powershell.exe" : "ps";
      const args = isWindows
        ? [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { "$($p.ParentProcessId)|$($p.Name)" }`,
          ]
        : ["-o", "ppid=,comm=", "-p", String(pid)];
      let settled = false;
      let stdout = "";
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: ProcessParentInfo | null): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      let child;
      try {
        child = spawnFn(command, args, {
          env: process.env,
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        });
      } catch {
        finish(null);
        return;
      }
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.toString().slice(0, MAX_STDOUT_BYTES - stdout.length);
      });
      child.on("error", () => finish(null));
      child.on("close", (code) => {
        if (code !== 0) {
          finish(null);
          return;
        }
        const raw = stdout.trim();
        if (isWindows) {
          const [ppidStr, nameStr] = raw.split("|");
          const parsed = Number.parseInt((ppidStr ?? "").trim(), 10);
          finish(Number.isInteger(parsed) && parsed > 0 ? { ppid: parsed, name: (nameStr ?? "").trim() } : null);
          return;
        }
        const match = /^(\d+)\s+(.+)$/.exec(raw);
        const parsed = match ? Number.parseInt(match[1]!, 10) : NaN;
        finish(Number.isInteger(parsed) && parsed > 0 ? { ppid: parsed, name: (match?.[2] ?? "").trim() } : null);
      });
      timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        finish(null);
      }, QUERY_TIMEOUT_MS);
      timer.unref?.();
    });
}

// A found TUI pid is final; a miss (not found, not registered, query failed)
// is retried after this long, since a TUI registers a moment after launch.
const NULL_RESULT_TTL_MS = 30_000;
const tuiPidCache = new Map<number, { pid: number | null; at: number }>();
let defaultQuery: ParentQuery | null = null;

/**
 * Walks up from `startPid` (normally `process.ppid`) and returns the PID of
 * the nearest ancestor whose executable is the Grok TUI, or null when the
 * chain ends without one (then the host is headless, `grok agent …`, or the
 * lookup failed). Results are cached per `startPid`: the ancestry of a live
 * process does not change, and a Windows query costs a second or more.
 *
 * `requireRegistered` (default true) additionally demands that the process is
 * in `active_sessions.json`, i.e. an interactive session. A headless `grok -p`
 * shares its caller's console, and keys typed there would outlive the run and
 * land in that shell: without the registry check a wake would be attempted.
 */
export async function findGrokTuiPid(
  startPid: number,
  deps: FindGrokTuiPidDeps = {},
): Promise<number | null> {
  if (!Number.isInteger(startPid) || startPid <= 0) return null;
  const query = deps.queryParent ?? defaultQuery ?? (defaultQuery = createProcessParentQuery());
  const nowFn = deps.now ?? Date.now;
  const now = nowFn();
  if (!deps.queryParent) {
    const cached = tuiPidCache.get(startPid);
    if (cached && (cached.pid !== null || now - cached.at < NULL_RESULT_TTL_MS)) return cached.pid;
  }

  const maxHops = deps.maxHops ?? MAX_ANCESTOR_HOPS;
  let pid = startPid;
  let result: number | null = null;
  for (let hop = 0; hop < maxHops; hop++) {
    const info = await query(pid);
    if (!info) break;
    if (GROK_TUI_PROCESS_NAMES.has(basename(info.name).toLowerCase())) {
      result = pid;
      break;
    }
    if (info.ppid === null || info.ppid <= 0 || info.ppid === pid) break;
    pid = info.ppid;
  }
  if (result !== null && (deps.requireRegistered ?? true) && !isRegisteredGrokSessionPid(result, deps.env)) {
    result = null;
  }
  if (!deps.queryParent) tuiPidCache.set(startPid, { pid: result, at: now });
  return result;
}
