/**
 * Plan/108 — open a new terminal in a throwaway git worktree off the base
 * project (remote `/ps clone` + isolated working copy).
 *
 * The app sends `open_terminal_request`; this handler first creates a git
 * worktree off the resolved cwd (branch `work/<stamp>`, sibling
 * `worktrees/<stamp>` folder), then opens a new Windows Terminal tab (or a
 * console-window fallback) INSIDE the worktree, optionally running `pi`, and
 * replies with `open_terminal_result`. Terminal-spawn logic ported from
 * pi-ps `open-tab.ts` (MIT, same author):
 *
 *   - `wt.exe` on PATH → `wt.exe -w 0 new-tab` adds a tab to the MRU window.
 *     Works headless too (the plan/120 device daemon): `-w 0` reaches the
 *     session's running WT instance by IPC, not via the caller's own window.
 *   - otherwise (no Windows Terminal) → `Start-Process` opens a fresh console
 *     window (unreliable from a hidden/headless caller — last resort only).
 *
 * On-demand (not pushed): only fires when the user taps "Open terminal". The
 * handler replies on every path — including failure (ok:false) — so the app
 * never hits the 15s action timeout; a misconfigured path surfaces as a
 * snackbar, not a hang.
 *
 * Platform guard: Windows (plan/108) and Android/Termux (plan/173, a detached
 * tmux session per room — see `./termux.ts`). Mac/Linux launchers are
 * plan 108b; on those the handler replies ok:false "unsupported".
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ClientMessage, WireWorktree } from "../protocol/types.js";
import type { ActionReplySender } from "./handlers.js";
import { remoteCwdAllowed } from "./cwd_policy.js";
import { parseAgentSelection, type AgentSelection } from "../protocol/agent_selection.js";
import { agyModelIds } from "./agent_models.js";
import { buildAgentCommand, shellSingleQuote as psSingleQuote } from "./launch.js";
import { addWorktree, forgetWorktree, listWorktrees } from "./worktree_registry.js";
import { saveLocalConfig, loadLocalConfigFile } from "../session/local_config.js";
import { roomIdFor } from "../rooms.js";
import { isTermux } from "../termux.js";
import { startTermuxSession, envWithoutDaemonIdentity } from "./termux.js";

type OpenTerminalRequestMsg = Extract<
  ClientMessage,
  { type: "open_terminal_request" }
>;

type ListWorktreesRequestMsg = Extract<
  ClientMessage,
  { type: "list_worktrees_request" }
>;

type RemoveWorktreeRequestMsg = Extract<
  ClientMessage,
  { type: "remove_worktree_request" }
>;

export interface OpenTerminalOutcome {
  ok: boolean;
  message: string;
  method: "wt" | "window" | "tmux" | "none";
}

/** Plan/173 — the start request's agent triple, or the refusal to reply with. */
export type StartSelection =
  | { ok: true; selection: AgentSelection }
  | { ok: false; message: string };

/** Validate the `agent` / `provider` / `model_id` fields of a start request. */
export function readStartSelection(msg: {
  agent?: unknown;
  provider?: unknown;
  model_id?: unknown;
}): StartSelection {
  return parseAgentSelection(msg);
}

/**
 * Plan/173 — model validation at start. The token charset was already
 * checked; this asks whether the agent OFFERS the id, because a terminal that
 * dies on an unknown model is invisible to the app. Only when the device can
 * tell: while AGY's catalogue is unavailable (signed out, offline, too slow
 * before a start) the id is passed through and AGY decides. Pi's own
 * registry belongs to the session being started, so Pi decides there too.
 *
 * Returns the problem, or null when the start may proceed.
 */
export async function startModelProblem(selection: AgentSelection): Promise<string | null> {
  if (selection.agent !== "agy" || !selection.model) return null;
  // A start must not wait for a slow `agy models` as long as a picker can:
  // past the shorter deadline the catalogue counts as unavailable.
  const ids = await agyModelIds({ modelsTimeoutMs: AGY_START_CHECK_TIMEOUT_MS });
  if (ids === null) return null;
  if (!ids.includes(selection.model.model_id)) {
    return `model "${selection.model.model_id}" is not one of AGY's models on this device`;
  }
  return null;
}

/**
 * Plan/173 — how long the catalogue check before a start may take. Shorter
 *  than the deadline of a plain `list_models` (30 s, where the user waits for
 *  a picker): a start holds the action channel, and the app gives up on it
 *  after 15 s (`start_session`) or 30 s (`open_terminal`). Past this deadline
 *  the catalogue counts as unavailable and the id is passed through, the rule
 *  for an unavailable catalogue. A cached catalogue answers at once.
 */
export const AGY_START_CHECK_TIMEOUT_MS = 10_000;

/**
 * Plan/173 — why `runPi:false` cannot honour the request, or null when it
 * can. A plain shell has no agent, so it can start neither another agent nor
 * one with a model. The agent case has been refused since stage A2; the model
 * case was still opened as a plain shell with the model silently dropped
 * (found in the review of #132): the app would have read "opened" for a
 * request half of which never happened.
 */
export function plainShellProblem(runPi: boolean, selection: AgentSelection): string | null {
  if (runPi) return null;
  if (selection.agent !== "pi") {
    return `runPi=false opens a plain shell and cannot start ${selection.agent}.`;
  }
  if (selection.model) {
    return "runPi=false opens a plain shell and cannot start with a model; omit provider and model_id.";
  }
  return null;
}

/** Which launcher `openTerminalTab` uses: Termux gets tmux (plan/173), Windows
 *  its Windows Terminal / console code (plan/108), everything else is
 *  unsupported. Pure in the two inputs so the dispatch is testable anywhere. */
export function launcherKind(
  termux: boolean,
  platform: NodeJS.Platform,
): "termux" | "windows" | "none" {
  if (termux) return "termux";
  return platform === "win32" ? "windows" : "none";
}

/** Plan/173 — how a started terminal appears on THIS device, for
 *  `device_info_result.host.terminal`. Same dispatch as `openTerminalTab`. */
export function terminalKindHere(): OpenTerminalOutcome["method"] {
  const kind = launcherKind(isTermux(), process.platform);
  if (kind === "termux") return "tmux";
  if (kind === "windows") return resolveWt() ? "wt" : "window";
  return "none";
}

/**
 * The `agent_name` a Pi started in `cwd` announces, when the folder's FILE
 * config sets one (issue #149). File config only — this also runs inside the
 * device daemon, whose inline config (room `device`) is not the folder's.
 * Worktree creation writes such a name (see `saveLocalConfig` below), so a
 * new worktree's Pi does not use the folder's default room.
 */
export function folderConfigName(cwd: string): string | undefined {
  return loadLocalConfigFile(cwd).agent_name;
}

/**
 * The room a Pi started in `cwd` announces. "Start session" looks the
 * room's stored session id up under it and names the tmux session after it
 * (issue #149). A custom `agent_name` makes the room name-scoped, exactly as
 * `roomIdFor` does for the session itself; without one `roomIdFor` returns
 * the folder's legacy room.
 */
export function roomForFolder(cwd: string): string {
  return roomIdFor(cwd, folderConfigName(cwd));
}

/**
 * The tmux session name when a caller gives none: the room the Pi started in
 * `cwd` will announce. One fallback for every caller, so a session started
 * from "Start session" and one started from "Open terminal" in the same
 * folder end up in the same tmux session.
 */
export function defaultTermuxSessionName(cwd: string): string {
  return roomForFolder(cwd);
}

/** Quote a token for a cmd.exe double-quoted context (paths have no "). */
function cmdQuote(s: string): string {
  return `"${String(s)}"`;
}

/** Plan/152 — command that opens the room's stored Pi session in its folder.
 *  Pi creates the session when it was never saved or its file is gone, so a
 *  start cannot die on a missing file (issue #142). Built by the shared
 *  launcher so every surface spells it the same way. */
export function piSessionResumeCommand(sessionId: string): string {
  return buildAgentCommand({ agent: "pi", resume: { kind: "session-id", id: sessionId } });
}

/**
 * PowerShell `-EncodedCommand` payload (UTF-16LE base64). Safe to pass through
 * wt.exe / cmd.exe / Start-Process ArgumentList without any further quoting —
 * the alphabet is `[A-Za-z0-9+/=]` so shells never split it.
 */
function psEncodedCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** Compact local timestamp for branch + folder names: YYYYMMDD-HHMMSS. */
function worktreeStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

/** Best-effort human-readable message from an exec error (prefer stderr). */
function errMsg(e: unknown): string {
  const err = e as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string };
  for (const buf of [err.stderr, err.stdout]) {
    if (!buf) continue;
    const s = (typeof buf === "string" ? buf : buf.toString("utf8")).trim();
    if (s) return s;
  }
  return String(err.message ?? e).trim();
}

export interface WorktreeResult {
  ok: boolean;
  entry?: WireWorktree;
  message: string;
}

/** Sanitize a git branch name into a safe filesystem folder segment
 *  (Windows-invalid chars + whitespace → `_`). `feature/login` → `feature_login`. */
function sanitizeFolderName(s: string): string {
  const cleaned = s
    .replace(/[\\/:*?"<>|\s]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+/, "")
    .replace(/[._]+$/, "");
  return cleaned || "worktree";
}

/**
 * Plan/108 (worktree mode) — create a throwaway git worktree off `baseCwd`
 * (current HEAD) and return its tracked entry.
 *
 * - `branch` (plan 112b): the git branch to create. Validated with
 *   `git check-ref-format`. Falls back to `work/<stamp>` when omitted.
 * - Folder (plan 112b): `<basename(base)>_<sanitized branch>` as a SIBLING of
 *   the base repo — so `remote_pi` + `login` → `remote_pi_login`.
 * - Plan 112: the entry is recorded in the worktree registry.
 * - Plan 112 (#2): a `<worktree>/.pi/remote-pi/config.json` with
 *   `auto_start_relay:true` is written so the worktree's `pi` session skips
 *   the first-run wizard and auto-connects to the relay as a NEW room.
 *
 * Returns ok:false (never throws) on a bad branch name, a non-git path, a
 * missing `git`, or a failed `git worktree add`.
 */
export function createWorktree(
  baseCwd: string,
  branchInput?: string | null,
): WorktreeResult {
  const d = new Date();
  const stamp = worktreeStamp(d);
  const branch = branchInput && branchInput.trim() ? branchInput.trim() : `work/${stamp}`;
  const folderName = `${basename(baseCwd)}_${sanitizeFolderName(branch)}`;
  const worktreePath = join(dirname(baseCwd), folderName);

  // 0. Validate the branch name format.
  try {
    execFileSync("git", ["-C", baseCwd, "check-ref-format", "--branch", branch], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (e) {
    return { ok: false, message: `Invalid branch name "${branch}": ${errMsg(e)}` };
  }

  // 0.5 — Reuse: a prior create (or a manual `git worktree add`) may have
  // already made this folder+branch. Reopen it instead of failing on git's
  // "already exists" — the user just wants a terminal in that worktree, and
  // re-tapping a project+branch is the natural way to get back to it. Only
  // reuse when the folder is a git worktree; a stray folder surfaces a clear
  // error so the user can pick a different branch.
  if (existsSync(worktreePath)) {
    if (!existsSync(join(worktreePath, ".git"))) {
      return {
        ok: false,
        message: `Folder already exists and isn't a git worktree: ${worktreePath}`,
      };
    }
    // Ensure the worktree has its auto-connect config (idempotent merge —
    // safe even for a manual worktree that lacks it).
    try {
      saveLocalConfig(worktreePath, { agent_name: basename(baseCwd), auto_start_relay: true });
    } catch {
      /* best-effort — worktree works, just may not auto-connect */
    }
    const entry: WireWorktree = {
      id: stamp,
      base: baseCwd,
      path: worktreePath,
      branch,
      created_at: d.toISOString(),
    };
    addWorktree(entry); // dedupes by path — idempotent on re-tap
    return { ok: true, entry, message: `Reusing existing worktree ${branch}` };
  }

  // 1. Must be inside a git work tree.
  try {
    execFileSync("git", ["-C", baseCwd, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (e) {
    return { ok: false, message: `Not a git repository: ${baseCwd} — ${errMsg(e)}` };
  }

  // 2. Create or check out the worktree. Bulletproof against every collision
  //    shape we've hit: orphan branch (a prior failed `-b` made the ref then
  //    died), stale worktree metadata (a folder git still tracks after manual
  //    deletion — `prune` clears it so checkout stops failing "already used
  //    by worktree"), and any disagreement between `show-ref` and `worktree
  //    add -b`. Strategy: prune → try the natural mode (create if new /
  //    checkout if exists) → fall back to the opposite mode → reuse the
  //    folder if it appeared via a concurrent request.
  try {
    execFileSync("git", ["-C", baseCwd, "worktree", "prune"], {
      encoding: "utf8", timeout: 15000, stdio: ["ignore", "ignore", "ignore"], windowsHide: true,
    });
  } catch {
    /* best-effort — prune failures must not block creation */
  }
  const branchExists = (() => {
    try {
      execFileSync("git", ["-C", baseCwd, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
        { encoding: "utf8", stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
      return true;
    } catch { return false; }
  })();
  const add = (args: string[]) =>
    execFileSync("git", ["-C", baseCwd, ...args], {
      encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
  // Natural mode first; flip to the opposite on failure.
  const modes: string[][] = branchExists
    ? [["worktree", "add", worktreePath, branch], ["worktree", "add", "-b", branch, worktreePath]]
    : [["worktree", "add", "-b", branch, worktreePath], ["worktree", "add", worktreePath, branch]];
  let lastErr: unknown;
  let added = false;
  for (const args of modes) {
    try {
      add(args);
      added = true;
      break;
    } catch (e) {
      lastErr = e;
      // A concurrent request may have just created the worktree → reuse it.
      if (existsSync(join(worktreePath, ".git"))) {
        try {
          saveLocalConfig(worktreePath, { agent_name: basename(baseCwd), auto_start_relay: true });
        } catch { /* best-effort */ }
        const reused: WireWorktree = {
          id: stamp, base: baseCwd, path: worktreePath, branch, created_at: d.toISOString(),
        };
        addWorktree(reused);
        return { ok: true, entry: reused, message: `Reusing existing worktree ${branch}` };
      }
    }
  }
  if (!added) {
    // Diagnostic marker (branch + whether show-ref thought it existed) so any
    // residual failure is self-explanatory instead of a bare git message.
    return { ok: false, message: `git worktree add failed (branch=${branch}, exists=${branchExists}): ${errMsg(lastErr)}` };
  }

  // 3. Plan/112 #2 — write local config so the worktree's `pi` session skips
  //    the first-run wizard and auto-connects to the relay (new room derived
  //    from the worktree cwd). The agent_name is the ORIGINAL project folder
  //    name so the worktree shows up on the phone under the project it
  //    belongs to (the branch/folder still disambiguates it elsewhere).
  //    Non-fatal if unwritable.
  try {
    saveLocalConfig(worktreePath, { agent_name: basename(baseCwd), auto_start_relay: true });
  } catch {
    /* best-effort — worktree works, just won't auto-connect */
  }

  const entry: WireWorktree = {
    id: stamp,
    base: baseCwd,
    path: worktreePath,
    branch,
    created_at: d.toISOString(),
  };
  addWorktree(entry);
  return { ok: true, entry, message: `Created worktree ${branch}` };
}

let _shellCache: string | null = null;

/**
 * Resolve the PowerShell executable once per process: prefer `pwsh.exe`
 * (PowerShell 7) on PATH, fall back to Windows PowerShell (`powershell.exe`).
 * Cached because the path never changes during a session.
 */
function resolveShell(): string {
  if (_shellCache) return _shellCache;
  try {
    const out = execFileSync("where", ["pwsh"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    const first = out.split(/\r?\n/)[0];
    if (first) {
      _shellCache = first;
      return first;
    }
  } catch {
    // pwsh not installed → fall through to Windows PowerShell.
  }
  _shellCache = "powershell.exe";
  return _shellCache;
}

let _wtExe: string | null | undefined; // undefined = not yet resolved

/** Test seam — forget the cached shell and Windows Terminal lookups, so a
 *  test can observe a different `where` answer (plan/173). */
export function _resetLauncherCachesForTests(): void {
  _shellCache = null;
  _wtExe = undefined;
}

/**
 * Resolve the Windows Terminal CLI once per process: `where wt` → first hit
 * (the App Execution Alias under %LOCALAPPDATA%\Microsoft\WindowsApps).
 * Cached because the path never changes during a session. Returns null when
 * WT isn't installed → caller falls back to the `Start-Process` window.
 *
 * Plan/120 — the device daemon is headless (no `WT_SESSION`), but `wt.exe
 * -w 0 new-tab` still reaches the session's running WT instance, so we prefer
 * it whenever it's on PATH rather than gating on `WT_SESSION`.
 */
function resolveWt(): string | null {
  if (_wtExe !== undefined) return _wtExe;
  try {
    const out = execFileSync("where", ["wt"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    _wtExe = out.split(/\r?\n/)[0] || null;
  } catch {
    _wtExe = null; // `wt` not on PATH → Windows Terminal not installed.
  }
  return _wtExe;
}

interface ChildHandle {
  on(event: "error", cb: (err: Error) => void): unknown;
  on(event: "close", cb: (code: number | null) => void): unknown;
  unref(): unknown;
}

/**
 * Env for a terminal spawned FROM the device daemon: the daemon-only identity
 * (`REMOTE_PI_DIRECT_CONFIG`, `REMOTE_PI_DAEMON`) is stripped, or the worktree's
 * `pi` would join room `"device"` and never appear as a tile. The rule and its
 * rationale live with the Termux launcher, which needs the same scrub in its
 * command string (`./termux.ts`).
 */
function envForSpawnedTerminal(): NodeJS.ProcessEnv {
  return envWithoutDaemonIdentity(process.env);
}

/**
 * Opens a new terminal at `cwd`, optionally running `command` (e.g. "pi").
 * Windows mirrors pi-ps `openTab`: WT_SESSION → `wt.exe new-tab`; else
 * Start-Process window. A 2s safety net assumes success — the target runs
 * independently of the launcher (detached + unref'd).
 *
 * Termux (plan/173): a detached tmux session named after `options.sessionName`
 * (the relay room; default: the folder's own room). tmux answers with an exit
 * code, so the outcome is real, not assumed.
 */
export interface OpenTerminalOptions {
  newWindow?: boolean;
  sessionName?: string;
  /** Plan/173 — initial canvas of a detached tmux session. A TUI that draws
   *  before anyone attaches (AGY) needs a sensible size up front; Pi reads
   *  the size when the user attaches. */
  size?: { cols: number; rows: number };
}

/** Plan/173 — AGY draws its TUI into the detached session before the first
 *  attach, so it gets the size a phone screen offers. */
export const AGY_TMUX_SIZE = { cols: 210, rows: 50 } as const;

/** Opens a new terminal at `cwd`, optionally running `command` (e.g. "pi").
 * Windows mirrors pi-ps `openTab`: WT_SESSION → `wt.exe new-tab`; else
 * Start-Process window. A 2s safety net assumes success — the target runs
 * independently of the launcher (detached + unref'd).
 *
 * Termux (plan/173): a detached tmux session named after `options.sessionName`
 * (the relay room; default: the folder's own room). tmux answers with an exit
 * code, so the outcome is real, not assumed.
 */
export function openTerminalTab(
  cwd: string,
  command: string | undefined,
  options: OpenTerminalOptions = {},
): Promise<OpenTerminalOutcome> {
  if (launcherKind(isTermux(), process.platform) === "termux") {
    return startTermuxSession({
      session: options.sessionName ?? defaultTermuxSessionName(cwd),
      cwd,
      command,
      ...(options.size ? { cols: options.size.cols, rows: options.size.rows } : {}),
    }).catch((e: unknown): OpenTerminalOutcome => ({
      ok: false,
      message: `Failed to launch tmux: ${e instanceof Error ? e.message : String(e)}`,
      method: "none",
    }));
  }

  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      resolve({
        ok: false,
        message:
          `Opening a terminal is not supported on ${process.platform} yet ` +
          "(Windows and Android/Termux are).",
        method: "none",
      });
      return;
    }

    const shellExe = resolveShell();
    // Scrub daemon identity INSIDE the launched shell too. `wt.exe -w 0
    // new-tab` attaches to an already-running WT whose process env may still
    // carry a polluted `REMOTE_PI_DIRECT_CONFIG` from an earlier daemon spawn
    // — the outer `env:` scrub below only affects a freshly-started WT.
    // Use -EncodedCommand (UTF-16LE base64) so `$env:…` / `;` never hit the
    // wt.exe / cmd.exe quoting surface (raw -Command split on spaces and
    // produced "file not found" for each fragment).
    const cmdSuffix = command
      ? ` -NoExit -EncodedCommand ${psEncodedCommand(
          `$env:REMOTE_PI_DIRECT_CONFIG=$null; $env:REMOTE_PI_DAEMON=$null; ${command}`,
        )}`
      : "";
    const withCmd = command ? ` — running ${command}` : "";
    // Always scrub daemon identity — even when the caller isn't the device
    // daemon, deleting absent keys is a no-op and keeps the spawn path one.
    const childEnv = envForSpawnedTerminal();

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (r: OpenTerminalOutcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };

    // Plan/120 — prefer Windows Terminal whenever its CLI is on PATH, even when
    // the caller is headless (the device daemon, spawned hidden by the
    // supervisor, has no WT_SESSION). `wt.exe -w 0 new-tab` reaches the
    // session's running WT instance by IPC, so the tab lands on the interactive
    // desktop regardless of the caller's own window context. Only fall back to
    // Start-Process when WT isn't installed.
    if (resolveWt()) {
      const newWindow = options.newWindow === true;
      // ── Windows Terminal: new MRU tab by default; exact resume requests a
      // new visible window because -w 0 can leave the existing window hidden.
      // Use the BARE shell name (e.g. `pwsh.exe`), not the resolved full path:
      // a path like `C:\Program Files (x86)\PowerShell\7\pwsh.exe` (spaces +
      // parens) mangles through `wt.exe … <shell> …` + `shell:true` and wt
      // replies 0x80070057 (E_INVALIDARG). `pwsh.exe` is on PATH (resolveShell
      // confirmed it via `where`), so wt resolves it cleanly. (Matches the
      // hidden-wscript proof, which used bare `pwsh` and reached the desktop.)
      const shellName = basename(shellExe);
      const argsLine = `${newWindow ? "-w new" : "-w 0"} new-tab -d ${cmdQuote(cwd)} ${cmdQuote(shellName)}${cmdSuffix}`;
      const okMessage = `Opened terminal ${newWindow ? "window" : "tab"} at: ${cwd}${withCmd}`;
      try {
        // `env` is inherited by wt.exe AND by the new-tab shell it launches
        // (WT copies the launcher's environment into the pane process).
        const child = spawn(`wt.exe ${argsLine}`, [], {
          detached: true,
          stdio: "ignore",
          shell: true,
          // A requested resume window must be visible on the interactive
          // desktop. Keep the legacy background-tab spawn unchanged.
          windowsHide: !newWindow,
          env: childEnv,
        }) as unknown as ChildHandle;
        child.on("error", (err) =>
          done({ ok: false, message: `Failed to open: ${err.message}`, method: "wt" }),
        );
        // wt.exe exits quickly with a meaningful code once it has handed the
        // new-tab request to the running WT (or started one). Trust that over
        // the blind 2s safety net below — a non-zero exit (e.g. bad args)
        // surfaces as ok:false instead of a false "opened".
        child.on("close", (code) =>
          code === 0
            ? done({ ok: true, message: okMessage, method: "wt" })
            : done({ ok: false, message: `wt.exe exited with code ${code}`, method: "wt" }),
        );
        // Safety net: wt.exe should close in well under 1s. If it hasn't by
        // 2s (e.g. it had to boot a fresh WT instance and is still handing
        // off), assume the tab was created — the request is fire-and-forget.
        timer = setTimeout(() => done({ ok: true, message: okMessage, method: "wt" }), 2000);
        child.unref();
      } catch (e) {
        done({
          ok: false,
          message: `Failed to launch wt.exe: ${(e as Error).message}`,
          method: "wt",
        });
      }
    } else {
      // ── Fallback: open a new console window via Start-Process ──
      // Same EncodedCommand scrub as the wt path — Start-Process inherits the
      // intermediate powershell's env (already cleaned via childEnv), but
      // the in-command unset still covers any residual inheritance.
      const argList = command
        ? `-NoExit -EncodedCommand ${psEncodedCommand(
            `$env:REMOTE_PI_DIRECT_CONFIG=$null; $env:REMOTE_PI_DAEMON=$null; ${command}`,
          )}`
        : "";
      const psCommand =
        `Start-Process -FilePath ${psSingleQuote(shellExe)}` +
        (argList ? ` -ArgumentList ${psSingleQuote(argList)}` : "") +
        ` -WorkingDirectory ${psSingleQuote(cwd)}`;
      const okMessage = `Opened terminal window at: ${cwd}${withCmd}`;
      try {
        // Intermediate powershell inherits `childEnv`; Start-Process then
        // inherits THAT process's env into the new window (default behaviour).
        const child = spawn(shellExe, ["-NoProfile", "-Command", psCommand], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: childEnv,
        }) as unknown as ChildHandle;
        child.on("error", (err) =>
          done({ ok: false, message: `Failed to open: ${err.message}`, method: "window" }),
        );
        child.on("close", () => done({ ok: true, message: okMessage, method: "window" }));
        timer = setTimeout(() => done({ ok: true, message: okMessage, method: "window" }), 2000);
        child.unref();
      } catch (e) {
        done({
          ok: false,
          message: `Failed to launch ${shellExe}: ${(e as Error).message}`,
          method: "window",
        });
      }
    }
  });
}

/**
 * Replies with `open_terminal_result`. `ok` is false when: the platform has
 * no launcher, the agent or model is invalid, no cwd is resolvable, the path
 * doesn't exist, or the launcher failed. Never throws — every path sends a
 * reply so the app can't time out.
 *
 * `sessionCwd` is the Pi's own working directory (from room_meta); used when
 * the request omits `cwd` (pure `/ps clone` behavior — open at the current
 * folder).
 */
export async function handleOpenTerminal(
  sender: ActionReplySender,
  msg: OpenTerminalRequestMsg,
  sessionCwd: string | null,
): Promise<void> {
  // Plan/173 — the agent triple is plain JSON from the relay; a bad value is
  // refused before anything else is looked at or created.
  const picked = readStartSelection(msg);
  if (!picked.ok) {
    sender.send({
      type: "open_terminal_result",
      in_reply_to: msg.id,
      ok: false,
      message: picked.message,
      method: "none",
    });
    return;
  }
  const { selection } = picked;
  const requested = msg.cwd && msg.cwd.trim() ? msg.cwd.trim() : null;
  const cwd = requested ?? sessionCwd;

  if (!cwd) {
    sender.send({
      type: "open_terminal_result",
      in_reply_to: msg.id,
      ok: false,
      message: "No working directory to open — pin a path or open from a session with a folder.",
      method: "none",
    });
    return;
  }

  if (!existsSync(cwd)) {
    sender.send({
      type: "open_terminal_result",
      in_reply_to: msg.id,
      ok: false,
      message: `Path not found: ${cwd}`,
      method: "none",
    });
    return;
  }

  // Security fix 2026-08 (M3) — remote-supplied cwds must live inside a
  // configured project root (or be a registered worktree). Spawning `pi` at
  // an arbitrary path auto-loads that path's .pi/ extensions = RCE.
  if (!remoteCwdAllowed(cwd)) {
    sender.send({
      type: "open_terminal_result",
      in_reply_to: msg.id,
      ok: false,
      message:
        `Remote terminal is restricted to project roots — add '${cwd}' ` +
        "to projects.roots in ~/.pi/piper/config.json to allow it.",
      method: "none",
    });
    return;
  }

  // Plan/173 — `runPi:false` opens a plain shell. It has no agent, so neither
  // another agent nor a model can start in it: refused, never dropped.
  const runPi = msg.runPi !== false; // default true (matches /ps clone)
  const shellProblem = plainShellProblem(runPi, selection);
  if (shellProblem) {
    sender.send({
      type: "open_terminal_result",
      in_reply_to: msg.id,
      ok: false,
      message: shellProblem,
      method: "none",
    });
    return;
  }
  // Plan/173 — refuse a model the agent does not offer BEFORE a worktree is
  // created, so a refused start leaves nothing behind.
  if (runPi) {
    const problem = await startModelProblem(selection);
    if (problem) {
      sender.send({
        type: "open_terminal_result",
        in_reply_to: msg.id,
        ok: false,
        message: problem,
        method: "none",
      });
      return;
    }
  }

  // Plan/112 — reopen: when the request carries a `worktree_path`, skip
  // creation entirely and open a terminal at that existing worktree.
  const reopenPath = msg.worktree_path && msg.worktree_path.trim() ? msg.worktree_path.trim() : null;

  let worktreePath: string;
  let created: WireWorktree | undefined;
  if (reopenPath) {
    // Security fix 2026-08 (M3) — reopen must target a REGISTERED worktree,
    // not any existing path on disk.
    const registered = listWorktrees().some(
      (entry) => resolve(entry.path) === resolve(reopenPath),
    );
    if (!registered || !existsSync(reopenPath)) {
      sender.send({
        type: "open_terminal_result",
        in_reply_to: msg.id,
        ok: false,
        message: `Not a registered worktree: ${reopenPath}`,
        method: "none",
      });
      return;
    }
    worktreePath = reopenPath;
  } else {
    // Plan/108 — spawn a throwaway git worktree off the base project at `cwd`
    // and open the terminal INSIDE it (not the base repo). Each tap creates
    // an isolated working copy on its own branch `work/<stamp>`. ok:false
    // (e.g. not a git repo, or worktree add failed) surfaces as a snackbar.
    const wt = createWorktree(cwd, msg.branch);
    if (!wt.ok || !wt.entry) {
      sender.send({
        type: "open_terminal_result",
        in_reply_to: msg.id,
        ok: false,
        message: wt.message,
        method: "none",
      });
      return;
    }
    worktreePath = wt.entry.path;
    created = wt.entry;
  }

  const command = runPi
    ? buildAgentCommand({ agent: selection.agent, resume: { kind: "new" }, model: selection.model })
    : undefined;
  // Plan/173 — on Termux the tmux session is named after the room the
  // worktree's Pi will announce (see `defaultTermuxSessionName`). Other
  // platforms ignore the name. AGY gets a canvas sized before the first
  // attach because it draws on start.
  const outcome = await openTerminalTab(
    worktreePath,
    command,
    selection.agent === "agy" ? { size: { ...AGY_TMUX_SIZE } } : {},
  );

  sender.send({
    type: "open_terminal_result",
    in_reply_to: msg.id,
    ok: outcome.ok,
    message: outcome.ok && created
      ? `${outcome.message} (branch ${created.branch})`
      : outcome.message,
    method: outcome.method,
    ...(created ? { worktree: created } : {}),
  });
}

/**
 * Plan/112 — replies with `list_worktrees_result`. Returns the reconciled
 * registry, optionally filtered by base repo path. Always ok:true (an empty
 * list is a valid answer, not an error).
 */
export function handleListWorktrees(
  sender: ActionReplySender,
  msg: ListWorktreesRequestMsg,
): void {
  const worktrees = listWorktrees(msg.base ?? null);
  sender.send({
    type: "list_worktrees_result",
    in_reply_to: msg.id,
    ok: true,
    worktrees,
  });
}

/**
 * Plan/112 — replies with `remove_worktree_result`. Runs
 * `git worktree remove <path>` (then `git branch -D <branch>`) and prunes the
 * registry entry. ok:false when the id is unknown or git fails (dirty tree,
 * etc.) — the entry is left intact so the user can retry or force-remove.
 */
export function handleRemoveWorktree(
  sender: ActionReplySender,
  msg: RemoveWorktreeRequestMsg,
): void {
  const entry = listWorktrees(null).find((w) => w.id === msg.worktree_id);
  if (!entry) {
    sender.send({
      type: "remove_worktree_result",
      in_reply_to: msg.id,
      ok: false,
      message: "Worktree not found (it may already be removed).",
    });
    return;
  }

  // Remove the working tree if it still exists on disk.
  if (existsSync(join(entry.path, ".git"))) {
    try {
      execFileSync("git", ["-C", entry.base, "worktree", "remove", entry.path], {
        encoding: "utf8",
        timeout: 30000,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      sender.send({
        type: "remove_worktree_result",
        in_reply_to: msg.id,
        ok: false,
        message: `git worktree remove failed: ${errMsg(e)}`,
      });
      return;
    }
  }

  // Delete the branch (worktree remove does NOT delete the branch). Best-effort
  // — an unmerged branch or a race surfaces as a non-fatal failure.
  try {
    execFileSync("git", ["-C", entry.base, "branch", "-D", entry.branch], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch {
    /* branch may have unmerged commits or be gone — non-fatal */
  }

  forgetWorktree(entry.id);
  sender.send({
    type: "remove_worktree_result",
    in_reply_to: msg.id,
    ok: true,
    message: `Removed worktree ${entry.branch}`,
  });
}
