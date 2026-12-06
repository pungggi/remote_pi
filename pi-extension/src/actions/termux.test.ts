/**
 * Plan/173 A3 — the Termux tmux launcher. tmux itself is never started here:
 * `spawn` is injected, so the argument building, the exit-code mapping and
 * the two failure shapes the phone user will actually meet (no tmux,
 * duplicate session) are plain unit tests.
 */
import { EventEmitter } from "node:events";
import { describe, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  envWithoutDaemonIdentity,
  FAILED_PANE_HOLD_SECONDS,
  startTermuxSession,
  termuxShellCommand,
  tmuxFailureMessage,
  tmuxNewSessionArgs,
  tmuxSessionNameOk,
} from "./termux.js";
import {
  defaultTermuxSessionName,
  folderConfigName,
  launcherKind,
  roomForFolder,
} from "./open_terminal.js";
import { roomIdFor } from "../rooms.js";

/** Minimal child double: stderr pipe + error/close events, like spawn's. */
function fakeChild() {
  const child = new EventEmitter() as unknown as ChildProcess & {
    stderr: EventEmitter;
    unref: () => void;
    kill: (signal: string) => boolean;
  };
  child.stderr = new EventEmitter();
  child.unref = () => undefined;
  child.kill = () => true;
  return child;
}

type SpawnCall = { cmd: string; args: string[]; options: Record<string, unknown> };

const SCRUB = "unset REMOTE_PI_DIRECT_CONFIG REMOTE_PI_DAEMON";

/** The tail every command has carried since issue #142: a failing program
 *  keeps its pane open instead of taking the error away with it. */
const HOLD =
  '; rc=$?; if [ "$rc" -ne 0 ]; then echo "Exit code $rc. This pane closes in 10 minutes."; sleep 600; fi';

/** A POSIX `sh` to run the tmux command string in, where one exists. */
function findPosixSh(): string | null {
  const candidates = [
    process.env.SHELL,
    "sh",
    "C:\\Program Files\\Git\\bin\\sh.exe",
    "C:\\Program Files (x86)\\Git\\bin\\sh.exe",
  ].filter((c): c is string => !!c);
  for (const c of candidates) {
    if (c.includes("\\") && !existsSync(c)) continue;
    try {
      execFileSync(c, ["-c", "true"], { stdio: "ignore", timeout: 5000 });
      return c;
    } catch {
      /* not usable: try the next */
    }
  }
  return null;
}
const SH = findPosixSh();

function runSh(script: string): Promise<{ stdout: string; code: number; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    execFile(SH!, ["-c", script], { timeout: 10_000 }, (err, stdout) => {
      const code =
        err && typeof (err as { code?: unknown }).code === "number"
          ? (err as { code: number }).code
          : err
            ? -1
            : 0;
      resolve({ stdout: String(stdout).trim(), code, ms: Date.now() - t0 });
    });
  });
}

describe("tmux session name + arguments", () => {
  test("room ids (12 base64url chars) are valid tmux names; tmux-hostile ones are not", () => {
    expect(tmuxSessionNameOk("AbC_012-xYZ9ab")).toBe(true);
    expect(tmuxSessionNameOk("device")).toBe(true);
    expect(tmuxSessionNameOk("a.b")).toBe(false);
    expect(tmuxSessionNameOk("a:b")).toBe(false);
    expect(tmuxSessionNameOk("two words")).toBe(false);
    expect(tmuxSessionNameOk("")).toBe(false);
    expect(tmuxSessionNameOk("x".repeat(65))).toBe(false);
  });

  test("new-session: detached, named after the room, in the folder, command last", () => {
    expect(tmuxNewSessionArgs({ session: "AbC_012-xYZ9ab", cwd: "/data/home/source/demo", command: "pi --continue" })).toEqual([
      "new-session", "-d", "-s", "AbC_012-xYZ9ab", "-c", "/data/home/source/demo",
      `${SCRUB}; pi --continue${HOLD}`,
    ]);
  });

  test("optional -x/-y set the detached window size (TUIs that draw before attach)", () => {
    expect(tmuxNewSessionArgs({ session: "s", cwd: "/x", command: "agy", cols: 210.7, rows: 50 })).toEqual([
      "new-session", "-d", "-s", "s", "-c", "/x", "-x", "210", "-y", "50",
      `${SCRUB}; agy${HOLD}`,
    ]);
    // Zero / negative sizes are dropped rather than passed to tmux.
    expect(tmuxNewSessionArgs({ session: "s", cwd: "/x", cols: 0, rows: -3 })).not.toContain("-x");
  });

  test("a bad session name is refused before anything is spawned", () => {
    expect(() => tmuxNewSessionArgs({ session: "a.b", cwd: "/x" })).toThrow(/tmux session name/);
  });

  test("the daemon identity is unset in front of the command; no command opens a login shell", () => {
    expect(termuxShellCommand("pi --session 'id'")).toBe(`${SCRUB}; pi --session 'id'${HOLD}`);
    expect(termuxShellCommand(undefined)).toBe(
      "unset REMOTE_PI_DIRECT_CONFIG REMOTE_PI_DAEMON; exec \"${SHELL:-/data/data/com.termux/files/usr/bin/bash}\" -l",
    );
  });

  test("envWithoutDaemonIdentity drops exactly the two daemon variables", () => {
    const out = envWithoutDaemonIdentity({
      PATH: "/x", REMOTE_PI_DIRECT_CONFIG: "{\"room_id\":\"device\"}", REMOTE_PI_DAEMON: "1", REMOTE_PI_RELAY: "http://pc:3000",
    });
    expect(out).toEqual({ PATH: "/x", REMOTE_PI_RELAY: "http://pc:3000" });
  });

  // Issue #142 — `pi --session <id>` used to print "No session found" and
  // exit; the pane closed with it and nobody could read why.
  test("issue #142: a failing program keeps its pane and says why; a bare login shell holds nothing", () => {
    expect(termuxShellCommand("pi --session-id 'x'", 300)).toBe(
      `${SCRUB}; pi --session-id 'x'; rc=$?; if [ "$rc" -ne 0 ]; then echo "Exit code $rc. This pane closes in 5 minutes."; sleep 300; fi`,
    );
    // `exec` replaces the shell: there is no `$?` to look at afterwards.
    expect(termuxShellCommand(undefined)).not.toContain("sleep");
    expect(FAILED_PANE_HOLD_SECONDS).toBe(600);
  });

  // The command string is POSIX sh that tmux runs. Where a POSIX sh exists
  // (Linux CI, Git for Windows) it is run for real, so the quoting is proven
  // rather than assumed. `(exit 3)` stands in for a program that exits 3.
  describe.skipIf(!SH)("the command string under a real sh", () => {
    test("a failing program prints its exit code, holds, then lets the pane close", async () => {
      const r = await runSh(termuxShellCommand("(exit 3)", 1));
      expect(r.stdout).toBe("Exit code 3. This pane closes in 1 second.");
      expect(r.code).toBe(0);
      expect(r.ms).toBeGreaterThanOrEqual(900);
    });

    test("a program that exits 0 prints nothing and returns at once", async () => {
      const r = await runSh(termuxShellCommand("true", 600));
      expect(r.stdout).toBe("");
      expect(r.code).toBe(0);
      expect(r.ms).toBeLessThan(800);
    });
  });
});

describe("tmuxFailureMessage", () => {
  test("duplicate session tells the user how to attach instead of failing blind", () => {
    const m = tmuxFailureMessage("room", "duplicate session: room\n");
    expect(m).toContain("already open");
    expect(m).toContain("tmux attach -t room");
  });

  test("any other stderr is passed through, trimmed and bounded", () => {
    expect(tmuxFailureMessage("room", "  no space left on device \n ")).toBe("tmux failed: no space left on device");
    expect(tmuxFailureMessage("room", "")).toBe("tmux failed");
    expect(tmuxFailureMessage("room", "x".repeat(1000))).toHaveLength("tmux failed: ".length + 300);
  });
});

describe("startTermuxSession", () => {
  test("spawns tmux with a scrubbed env and reports success on exit 0", async () => {
    const calls: SpawnCall[] = [];
    const child = fakeChild();
    const pending = startTermuxSession(
      { session: "room", cwd: "/x", command: "pi --continue" },
      {
        spawn: ((cmd: string, args: string[], options: Record<string, unknown>) => {
          calls.push({ cmd, args, options });
          return child;
        }) as never,
      },
    );
    child.stderr.emit("data", "");
    child.emit("close", 0);
    const outcome = await pending;

    expect(outcome.ok).toBe(true);
    expect(outcome.method).toBe("tmux");
    expect(outcome.session).toBe("room");
    expect(outcome.message).toContain("tmux attach -t room");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe("tmux");
    expect(calls[0]!.args[0]).toBe("new-session");
    expect(calls[0]!.options).toMatchObject({ cwd: "/x", detached: true });
    const env = calls[0]!.options["env"] as Record<string, string>;
    expect(env["REMOTE_PI_DIRECT_CONFIG"]).toBeUndefined();
    expect(env["REMOTE_PI_DAEMON"]).toBeUndefined();
  });

  test("missing tmux (ENOENT) names the package to install", async () => {
    const child = fakeChild();
    const pending = startTermuxSession({ session: "room", cwd: "/x" }, { spawn: (() => child) as never });
    child.emit("error", Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" }));
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(outcome.method).toBe("none");
    expect(outcome.message).toContain("pkg install tmux");
  });

  test("a non-zero exit with 'duplicate session' is reported as already open", async () => {
    const child = fakeChild();
    const pending = startTermuxSession({ session: "room", cwd: "/x", command: "pi" }, { spawn: (() => child) as never });
    child.stderr.emit("data", Buffer.from("duplicate session: room\n"));
    child.emit("close", 1);
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain("already open");
  });

  test("a hang is cut off after the timeout and reported", async () => {
    const child = fakeChild();
    const pending = startTermuxSession({ session: "room", cwd: "/x" }, { spawn: (() => child) as never, timeoutMs: 20 });
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain("did not answer");
  });

  test("a bad session name never reaches spawn", async () => {
    let spawned = 0;
    const outcome = await startTermuxSession(
      { session: "not.ok", cwd: "/x" },
      { spawn: (() => { spawned += 1; return fakeChild(); }) as never },
    );
    expect(outcome.ok).toBe(false);
    expect(spawned).toBe(0);
  });
});

describe("launcherKind (openTerminalTab dispatch)", () => {
  test("Termux wins over the linux platform it reports", () => {
    expect(launcherKind(true, "linux")).toBe("termux");
  });

  test("Windows keeps its launcher and is never mistaken for Termux", () => {
    expect(launcherKind(false, "win32")).toBe("windows");
    expect(launcherKind(false, "linux")).toBe("none");
    expect(launcherKind(false, "darwin")).toBe("none");
  });
});

describe("defaultTermuxSessionName (plan/173 review: one fallback for every caller)", () => {
  let dir: string;

  const withInlineDaemonConfig = (run: () => void): void => {
    const previous = process.env["REMOTE_PI_DIRECT_CONFIG"];
    process.env["REMOTE_PI_DIRECT_CONFIG"] = JSON.stringify({ agent_name: "device", room_id: "device" });
    try {
      run();
    } finally {
      if (previous === undefined) delete process.env["REMOTE_PI_DIRECT_CONFIG"];
      else process.env["REMOTE_PI_DIRECT_CONFIG"] = previous;
    }
  };

  test("no config → the folder's legacy room; a custom agent_name → the name-scoped room", () => {
    dir = mkdtempSync(join(tmpdir(), "pi-termux-name-"));
    try {
      expect(defaultTermuxSessionName(dir)).toBe(roomIdFor(dir));
      // Issue #149 — the room a Pi in this folder announces, and its name.
      expect(roomForFolder(dir)).toBe(roomIdFor(dir));
      expect(folderConfigName(dir)).toBeUndefined();
      mkdirSync(join(dir, ".pi", "remote-pi"), { recursive: true });
      writeFileSync(join(dir, ".pi", "remote-pi", "config.json"), JSON.stringify({ agent_name: "worker", auto_start_relay: true }));
      expect(defaultTermuxSessionName(dir)).toBe(roomIdFor(dir, "worker"));
      expect(roomForFolder(dir)).toBe(roomIdFor(dir, "worker"));
      expect(folderConfigName(dir)).toBe("worker");
      expect(defaultTermuxSessionName(dir)).not.toBe(roomIdFor(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the device daemon's inline config never leaks into the name (file config only)", () => {
    dir = mkdtempSync(join(tmpdir(), "pi-termux-name-daemon-"));
    try {
      mkdirSync(join(dir, ".pi", "remote-pi"), { recursive: true });
      writeFileSync(join(dir, ".pi", "remote-pi", "config.json"), JSON.stringify({ agent_name: "worker" }));
      withInlineDaemonConfig(() => {
        expect(defaultTermuxSessionName(dir)).toBe(roomIdFor(dir, "worker"));
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
