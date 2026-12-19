import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// One sandbox per test-file worker: no per-test timing overhead, and delayed
// reconnect work can never write into the developer's real ~/.pi tree after
// an individual test restores its own environment overrides.
const originalHome = process.env["REMOTE_PI_HOME"];
const testHome = mkdtempSync(join(tmpdir(), "remote-pi-test-file-home-"));
process.env["REMOTE_PI_HOME"] = testHome;
// Incident 2026-12-19 (PR #196): the suite ran inside a Piper daemon session.
// REMOTE_PI_DIRECT_CONFIG wins over the on-disk config in loadLocalConfig(),
// so the kill-switch tests failed and session_control.test.ts then performed
// a REAL spawn_worktree: a git worktree plus a terminal running pi. The suite
// sees the on-disk config only. Not restored: no test may run as a daemon
// unless it sets the variable itself.
delete process.env["REMOTE_PI_DIRECT_CONFIG"];

afterAll(() => {
  if (originalHome === undefined) delete process.env["REMOTE_PI_HOME"];
  else process.env["REMOTE_PI_HOME"] = originalHome;
  rmSync(testHome, { recursive: true, force: true });
});
