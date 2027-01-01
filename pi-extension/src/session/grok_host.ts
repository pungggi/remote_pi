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
 * That process must also be the interactive session Grok registered in
 * `~/.grok/active_sessions.json`: a headless `grok -p` shares its caller's
 * console, and keys typed there would outlive the run and land in that shell.
 * A bare PID match is not enough, because Windows recycles PIDs (a stale
 * registry entry with the PID of a long-gone TUI was observed); the entry's
 * `opened_at` must not predate the process, and its `cwd` must be ours.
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
import { normalizeWorkspacePath } from "../mcp/inbox_state.js";

/** Process names (lower-cased base name) of the Grok TUI executable. */
export const GROK_TUI_PROCESS_NAMES: ReadonlySet<string> = new Set([
  "grok",
  "grok.exe",
  "gork",
  "gork.exe",
]);

const MAX_ANCESTOR_HOPS = 8;
const QUERY_TIMEOUT_MS = 10_000;
const MAX_STDOUT_BYTES = 4_096;
/** `opened_at` may trail the process start by any amount (a `/new` session
 *  re-registers); it never leads it. Clock granularity gets this slack. */
const OPENED_AT_SLACK_MS = 1_000;

/** One process of the ancestor chain, as the OS reported it. */
export interface ProcessInfo {
  readonly pid: number;
  readonly ppid: number | null;
  readonly name: string;
  /** Process creation time (ms epoch), or null when the OS did not tell. */
  readonly startedAt: number | null;
}

/** `chain[0]` describes `startPid`, `chain[1]` its parent, and so on. */
export type AncestorQuery = (startPid: number, maxHops: number) => Promise<ProcessInfo[]>;

export interface FindGrokTuiPidDeps {
  readonly queryAncestors?: AncestorQuery;
  readonly maxHops?: number;
  /** Default true: the TUI must be a registered interactive session. */
  readonly requireRegistered?: boolean;
  /** Working directory the registry entry must match (the mesh server's). */
  readonly cwd?: string;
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
  /** `opened_at` of the registry entry (ms epoch), or null when unreadable. */
  readonly openedAt: number | null;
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
      const openedRaw = typeof e["opened_at"] === "string" ? Date.parse(e["opened_at"]) : NaN;
      sessions.push({
        sessionId: typeof e["session_id"] === "string" ? e["session_id"] : "",
        pid: e["pid"],
        cwd: typeof e["cwd"] === "string" ? e["cwd"] : "",
        openedAt: Number.isFinite(openedRaw) ? openedRaw : null,
      });
    }
    return sessions;
  } catch {
    return [];
  }
}

function sameFolder(a: string, b: string): boolean {
  return normalizeWorkspacePath(a) === normalizeWorkspacePath(b);
}

export type GrokSessionMatch =
  | { readonly ok: true; readonly session: GrokActiveSession }
  | { readonly ok: false; readonly reason: string };

/**
 * Decides whether `pid` is a registered interactive Grok session that is
 * really the process we found. Three checks, each with a reason:
 *
 * - **PID**: an entry with that pid exists.
 * - **Start time** (when the OS told us): the entry's `opened_at` is not
 *   before the process started. A recycled PID's process started after the
 *   dead TUI registered, so it fails here.
 * - **Folder** (when both sides have one): the entry's `cwd` is the mesh
 *   server's cwd.
 *
 * When neither the start time nor the folder can be checked, the match is
 * refused: the wake types into a console, so doubt means no wake.
 */
export function matchRegisteredGrokSession(
  pid: number,
  deps: { readonly startedAt?: number | null; readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): GrokSessionMatch {
  const session = readGrokActiveSessions(deps.env).find((s) => s.pid === pid);
  if (!session) return { ok: false, reason: `pid ${pid} is not in active_sessions.json` };

  const startedAt = deps.startedAt ?? null;
  const cwd = deps.cwd?.trim() ?? "";
  const hasFolder = cwd !== "" && session.cwd !== "";
  if (startedAt === null && !hasFolder) {
    return { ok: false, reason: `pid ${pid} is registered, but neither its start time nor its folder is known to check` };
  }
  if (startedAt !== null) {
    if (session.openedAt === null) {
      return { ok: false, reason: `pid ${pid} is registered without a readable opened_at` };
    }
    if (startedAt > session.openedAt + OPENED_AT_SLACK_MS) {
      return {
        ok: false,
        reason: `pid ${pid} started ${new Date(startedAt).toISOString()}, after the session opened at ${new Date(session.openedAt).toISOString()} (recycled pid)`,
      };
    }
  }
  if (hasFolder && !sameFolder(session.cwd, cwd)) {
    return { ok: false, reason: `pid ${pid} is registered for ${session.cwd}, not for ${cwd}` };
  }
  return { ok: true, session };
}

/** True when `pid` is a registered interactive Grok session (a TUI). */
export function isRegisteredGrokSessionPid(
  pid: number,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return readGrokActiveSessions(env).some((s) => s.pid === pid);
}

/** Runs one command, collects stdout (bounded), resolves "" on any failure. */
function spawnCollect(
  spawnFn: typeof spawn,
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    let out = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      child = spawnFn(command, [...args], {
        env: process.env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      finish("");
      return;
    }
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (out.length < MAX_STDOUT_BYTES) out += chunk.toString().slice(0, MAX_STDOUT_BYTES - out.length);
    });
    child.on("error", () => finish(""));
    child.on("close", (code) => finish(code === 0 ? out : ""));
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish("");
    }, timeoutMs);
    timer.unref?.();
  });
}

/** `ps` etime, `[[dd-]hh:]mm:ss`, in seconds; null when it does not parse. */
function parseEtimeSeconds(raw: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(raw.trim());
  if (!m) return null;
  const days = Number(m[1] ?? 0);
  const hours = Number(m[2] ?? 0);
  return ((days * 24 + hours) * 60 + Number(m[3])) * 60 + Number(m[4]);
}

/** One line of `ps -o pid=,ppid=,etime=,args= -p <pid>`: `PID PPID ELAPSED ARGS…`.
 *  The name is the basename of the first word of `args`, the executable as
 *  it was started. `comm` would be the thread name, and Node calls its main
 *  thread `mainthread` on Linux (seen on CI), so it does not name the
 *  program. */
function parsePosixPsLine(raw: string, at: number): ProcessInfo | null {
  const m = /^\s*(\d+)\s+(\d+)\s+((?:\d+-)?(?:\d+:)?\d+:\d+)\s+(.+)$/.exec(raw.trim());
  if (!m) return null;
  const secs = parseEtimeSeconds(m[3]!);
  return {
    pid: Number(m[1]),
    ppid: Number(m[2]),
    name: basename(m[4]!.trim().split(/\s+/)[0] ?? ""),
    startedAt: secs === null ? null : at - secs * 1_000,
  };
}

/**
 * Asks the OS for the ancestor chain of `startPid`, nearest first. Windows:
 * one PowerShell invocation walks the whole chain (a CIM query per hop is
 * slow when cold, a process spawn per hop would be worse). POSIX: one fast
 * `ps` per hop. Resolves to `[]` when nothing could be read.
 */
export function createAncestorQuery(deps: {
  readonly platform?: NodeJS.Platform;
  readonly spawnFn?: typeof spawn;
  readonly now?: () => number;
} = {}): AncestorQuery {
  const platform = deps.platform ?? process.platform;
  const spawnFn = deps.spawnFn ?? spawn;
  const now = deps.now ?? Date.now;

  if (platform !== "win32") {
    return async (startPid, maxHops) => {
      const chain: ProcessInfo[] = [];
      let pid = startPid;
      for (let hop = 0; hop < maxHops; hop++) {
        const out = await spawnCollect(spawnFn, "ps", ["-o", "pid=,ppid=,etime=,args=", "-p", String(pid)], QUERY_TIMEOUT_MS);
        const info = parsePosixPsLine(out, now());
        if (!info) break;
        chain.push(info);
        if (info.ppid === null || info.ppid <= 0 || info.ppid === info.pid) break;
        pid = info.ppid;
      }
      return chain;
    };
  }

  return async (startPid, maxHops) => {
    // `$pid` is read-only in PowerShell, hence `$cur`. Rows: pid|ppid|name|startedAt.
    const script = [
      `$cur = [uint32]${startPid}; $rows = @()`,
      `for ($i = 0; $i -lt ${maxHops}; $i++) {`,
      `  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$cur"`,
      `  if (-not $p) { break }`,
      `  $started = ""`,
      `  if ($p.CreationDate) { $started = $p.CreationDate.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ") }`,
      `  $rows += ("{0}|{1}|{2}|{3}" -f $p.ProcessId, $p.ParentProcessId, $p.Name, $started)`,
      `  if ($p.ParentProcessId -le 0 -or $p.ParentProcessId -eq $p.ProcessId) { break }`,
      `  $cur = [uint32]$p.ParentProcessId`,
      `}`,
      // PowerShell newline escape: the rows arrive one per line.
      `$rows -join "\`n"`,
    ].join("\n");
    const out = await spawnCollect(
      spawnFn,
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      QUERY_TIMEOUT_MS,
    );
    const chain: ProcessInfo[] = [];
    for (const line of out.split(/\r?\n/)) {
      const [pidStr, ppidStr, nameStr, startedStr] = line.split("|");
      const pid = Number.parseInt((pidStr ?? "").trim(), 10);
      const ppid = Number.parseInt((ppidStr ?? "").trim(), 10);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const startedMs = startedStr ? Date.parse(startedStr.trim()) : NaN;
      chain.push({
        pid,
        ppid: Number.isInteger(ppid) && ppid > 0 ? ppid : null,
        name: (nameStr ?? "").trim(),
        startedAt: Number.isFinite(startedMs) ? startedMs : null,
      });
    }
    return chain;
  };
}

// A found TUI pid is final; a miss (not found, not registered, query failed)
// is retried after this long, since a TUI registers a moment after launch.
const NULL_RESULT_TTL_MS = 30_000;
const tuiPidCache = new Map<number, { pid: number | null; at: number }>();
let defaultQuery: AncestorQuery | null = null;

/**
 * Walks up from `startPid` (normally `process.ppid`) and returns the PID of
 * the nearest ancestor whose executable is the Grok TUI, or null when the
 * chain ends without one (then the host is headless, `grok agent …`, or the
 * lookup failed). Results are cached per `startPid`: the ancestry of a live
 * process does not change, and an OS query costs a second or more.
 *
 * `requireRegistered` (default true) additionally demands that the process is
 * the interactive session registered in `active_sessions.json`, checked with
 * `matchRegisteredGrokSession` (pid, start time, folder). `deps.cwd` is the
 * folder the registry entry must match; pass the mesh server's cwd.
 */
export async function findGrokTuiPid(
  startPid: number,
  deps: FindGrokTuiPidDeps = {},
): Promise<number | null> {
  if (!Number.isInteger(startPid) || startPid <= 0) return null;
  const query = deps.queryAncestors ?? defaultQuery ?? (defaultQuery = createAncestorQuery());
  const nowFn = deps.now ?? Date.now;
  const now = nowFn();
  if (!deps.queryAncestors) {
    const cached = tuiPidCache.get(startPid);
    if (cached && (cached.pid !== null || now - cached.at < NULL_RESULT_TTL_MS)) return cached.pid;
  }

  const maxHops = deps.maxHops ?? MAX_ANCESTOR_HOPS;
  const chain = await query(startPid, maxHops);
  let tui: ProcessInfo | null = null;
  for (const info of chain.slice(0, maxHops)) {
    if (GROK_TUI_PROCESS_NAMES.has(basename(info.name).toLowerCase())) {
      tui = info;
      break;
    }
  }

  let result: number | null = null;
  if (tui) {
    result = tui.pid;
    if (deps.requireRegistered ?? true) {
      const match = matchRegisteredGrokSession(tui.pid, {
        startedAt: tui.startedAt,
        cwd: deps.cwd,
        env: deps.env,
      });
      if (!match.ok) result = null;
    }
  }
  if (!deps.queryAncestors) tuiPidCache.set(startPid, { pid: result, at: now });
  return result;
}
