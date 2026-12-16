import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  MAX_ENTRIES_PER_BOARD,
  MAX_KEY_LENGTH,
  MAX_TEXT_LENGTH,
  MAX_TOPIC_LENGTH,
  acquireBlackboardLock,
  blackboardDir,
  blackboardPut,
  blackboardRead,
  blackboardUpdate,
  boardPathForRoot,
  resolveBoardPath,
} from "./blackboard.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "rp-bb-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("blackboard library (plan/184 step 1)", () => {
  test("create, read one, list, filter, and change text with/without expectedVersion", async () => {
    const home = makeTempDir("rp-bb-home-");
    const projectDir = makeTempDir("rp-bb-proj-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    let clock = 1_000;
    const now = () => {
      clock += 100;
      return clock;
    };

    const empty = await blackboardRead({ cwd: projectDir, env, resolveGitRoot: async () => projectDir });
    expect(empty).toMatchObject({ ok: true, mode: "list", revision: 0, entries: [], total: 0, hidden: 0 });
    expect(existsSync(empty.boardPath)).toBe(false);

    const created = await blackboardPut({
      cwd: projectDir,
      key: "auth.jwt-shape",
      text: "Use sub + exp + roles",
      topic: "contracts",
      author: `${projectDir}@backend`,
      env,
      now,
      resolveGitRoot: async () => projectDir,
    });
    expect(created).toMatchObject({
      ok: true,
      revision: 1,
      created: true,
      entry: {
        key: "auth.jwt-shape",
        topic: "contracts",
        text: "Use sub + exp + roles",
        state: "open",
        assignee: null,
        author: `${projectDir}@backend`,
        version: 1,
        revision: 1,
      },
    });

    const second = await blackboardPut({
      cwd: projectDir,
      key: "ui_theme",
      text: "Light surface tokens",
      topic: "design",
      author: `${projectDir}@frontend`,
      env,
      now,
      resolveGitRoot: async () => projectDir,
    });
    expect(second).toMatchObject({ ok: true, revision: 2, created: true });

    const one = await blackboardRead({
      cwd: projectDir,
      key: "auth.jwt-shape",
      env,
      resolveGitRoot: async () => projectDir,
    });
    expect(one).toMatchObject({
      ok: true,
      mode: "entry",
      revision: 2,
      entry: { key: "auth.jwt-shape", version: 1, text: "Use sub + exp + roles" },
    });

    // Stale expectedVersion fails and names current version.
    const conflict = await blackboardPut({
      cwd: projectDir,
      key: "auth.jwt-shape",
      text: "Stale attempt",
      expectedVersion: 99,
      author: `${projectDir}@backend`,
      env,
      now,
      resolveGitRoot: async () => projectDir,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.conflict).toBe(true);
      expect(conflict.currentVersion).toBe(1);
      expect(conflict.error).toContain("current version is 1");
    }

    // Matching expectedVersion succeeds and increments version + revision.
    const casOk = await blackboardPut({
      cwd: projectDir,
      key: "auth.jwt-shape",
      text: "Use sub + exp + roles + scope",
      expectedVersion: 1,
      author: `${projectDir}@backend`,
      env,
      now,
      resolveGitRoot: async () => projectDir,
    });
    expect(casOk).toMatchObject({
      ok: true,
      revision: 3,
      created: false,
      entry: { version: 2, revision: 3, text: "Use sub + exp + roles + scope" },
    });

    // Without expectedVersion, last write wins.
    const lwwOk = await blackboardPut({
      cwd: projectDir,
      key: "auth.jwt-shape",
      text: "Final JWT shape",
      author: `${projectDir}@agy`,
      env,
      now,
      resolveGitRoot: async () => projectDir,
    });
    expect(lwwOk).toMatchObject({
      ok: true,
      revision: 4,
      created: false,
      entry: { version: 3, revision: 4, text: "Final JWT shape", author: `${projectDir}@backend` },
    });

    // sinceRevision and topic filters.
    const sinceRev2 = await blackboardRead({
      cwd: projectDir,
      sinceRevision: 2,
      env,
      resolveGitRoot: async () => projectDir,
    });
    expect(sinceRev2.ok && sinceRev2.mode === "list" ? sinceRev2.entries.map((e) => e.key) : []).toEqual([
      "auth.jwt-shape",
    ]);

    const byTopic = await blackboardRead({
      cwd: projectDir,
      topic: "design",
      env,
      resolveGitRoot: async () => projectDir,
    });
    expect(byTopic.ok && byTopic.mode === "list" ? byTopic.entries.map((e) => e.key) : []).toEqual([
      "ui_theme",
    ]);
  });

  test("claim, release, done, reopen, remove permissions, and revision growth", async () => {
    const home = makeTempDir("rp-bb-home-");
    const projectDir = makeTempDir("rp-bb-proj-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    const opts = { cwd: projectDir, env, resolveGitRoot: async () => projectDir };

    const alice = `${projectDir}@alice`;
    const bob = `${projectDir}@bob`;

    await blackboardPut({ ...opts, key: "task-1", text: "Wire endpoint", author: alice });

    // Alice claims it (rev 2).
    const claimAlice = await blackboardUpdate({ ...opts, key: "task-1", action: "claim", caller: alice });
    expect(claimAlice).toMatchObject({
      ok: true,
      revision: 2,
      entry: { state: "claimed", assignee: alice },
    });

    // Bob cannot claim while Alice holds it; error names Alice.
    const claimBob = await blackboardUpdate({ ...opts, key: "task-1", action: "claim", caller: bob });
    expect(claimBob.ok).toBe(false);
    if (!claimBob.ok) expect(claimBob.error).toContain(alice);

    // Bob cannot remove open/claimed entry authored by Alice.
    const removeClaimedByBob = await blackboardUpdate({ ...opts, key: "task-1", action: "remove", caller: bob });
    expect(removeClaimedByBob.ok).toBe(false);
    if (!removeClaimedByBob.ok) expect(removeClaimedByBob.error).toContain(alice);

    // Release returns it to open (rev 3).
    const released = await blackboardUpdate({ ...opts, key: "task-1", action: "release", caller: alice });
    expect(released).toMatchObject({
      ok: true,
      revision: 3,
      entry: { state: "open", assignee: null },
    });

    // Bob can still not remove an open entry authored by Alice.
    const removeOpenByBob = await blackboardUpdate({ ...opts, key: "task-1", action: "remove", caller: bob });
    expect(removeOpenByBob.ok).toBe(false);

    // Bob claims (rev 4), marks done (rev 5), reopens (rev 6), marks done (rev 7).
    expect(await blackboardUpdate({ ...opts, key: "task-1", action: "claim", caller: bob })).toMatchObject({
      ok: true,
      revision: 4,
      entry: { state: "claimed", assignee: bob },
    });
    expect(await blackboardUpdate({ ...opts, key: "task-1", action: "done", caller: bob })).toMatchObject({
      ok: true,
      revision: 5,
      entry: { state: "done", assignee: bob },
    });
    expect(await blackboardUpdate({ ...opts, key: "task-1", action: "reopen", caller: alice })).toMatchObject({
      ok: true,
      revision: 6,
      entry: { state: "open", assignee: null },
    });
    expect(await blackboardUpdate({ ...opts, key: "task-1", action: "done", caller: alice })).toMatchObject({
      ok: true,
      revision: 7,
      entry: { state: "done" },
    });

    // Anyone can remove a done entry (rev 8).
    const removeDoneByBob = await blackboardUpdate({ ...opts, key: "task-1", action: "remove", caller: bob });
    expect(removeDoneByBob).toMatchObject({ ok: true, revision: 8, action: "remove" });

    // Author can remove their own open entry (rev 9 -> 10).
    await blackboardPut({ ...opts, key: "task-2", text: "Note by Alice", author: alice });
    const removeOpenByAuthor = await blackboardUpdate({ ...opts, key: "task-2", action: "remove", caller: alice });
    expect(removeOpenByAuthor).toMatchObject({ ok: true, revision: 10, action: "remove" });
  });

  test("enforces entry count, text, topic, and key limits and names each limit", async () => {
    const home = makeTempDir("rp-bb-home-");
    const projectDir = makeTempDir("rp-bb-proj-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    const opts = { cwd: projectDir, env, resolveGitRoot: async () => projectDir, author: `${projectDir}@a` };

    const longKey = "a".repeat(MAX_KEY_LENGTH + 1);
    const badKeyLen = await blackboardPut({ ...opts, key: longKey, text: "x" });
    expect(badKeyLen.ok).toBe(false);
    if (!badKeyLen.ok) expect(badKeyLen.error).toContain(String(MAX_KEY_LENGTH));

    const badKeyChars = await blackboardPut({ ...opts, key: "Bad Key!", text: "x" });
    expect(badKeyChars.ok).toBe(false);
    if (!badKeyChars.ok) expect(badKeyChars.error).toContain("a-z, 0-9");

    const longText = "x".repeat(MAX_TEXT_LENGTH + 1);
    const badText = await blackboardPut({ ...opts, key: "k1", text: longText });
    expect(badText.ok).toBe(false);
    if (!badText.ok) expect(badText.error).toContain(String(MAX_TEXT_LENGTH));

    const longTopic = "t".repeat(MAX_TOPIC_LENGTH + 1);
    const badTopic = await blackboardPut({ ...opts, key: "k1", text: "ok", topic: longTopic });
    expect(badTopic.ok).toBe(false);
    if (!badTopic.ok) expect(badTopic.error).toContain(String(MAX_TOPIC_LENGTH));

    // Seed 200 entries directly to keep the test fast, then try adding #201.
    const boardPath = await resolveBoardPath(projectDir, opts);
    mkdirSync(dirname(boardPath), { recursive: true });
    const entries = Array.from({ length: MAX_ENTRIES_PER_BOARD }, (_, i) => ({
      key: `item-${i}`,
      topic: null,
      text: "body",
      state: "open" as const,
      assignee: null,
      author: opts.author,
      version: 1,
      revision: i + 1,
      createdAt: 1000,
      updatedAt: 1000,
    }));
    writeFileSync(
      boardPath,
      JSON.stringify({ format: 1, revision: MAX_ENTRIES_PER_BOARD, entries }, null, 2),
      "utf8",
    );

    const overflow = await blackboardPut({ ...opts, key: "item-overflow", text: "too many" });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.error).toContain(String(MAX_ENTRIES_PER_BOARD));

    // Updating an existing entry still works at 200 entries.
    const updateExisting = await blackboardPut({ ...opts, key: "item-0", text: "updated" });
    expect(updateExisting).toMatchObject({ ok: true, created: false, entry: { version: 2 } });
  });
});

describe("blackboard lock and file safety (plan/184 step 2)", () => {
  test("two callers that hold the lock in turn both land their write", async () => {
    const home = makeTempDir("rp-bb-home-");
    const projectDir = makeTempDir("rp-bb-proj-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    const opts = { cwd: projectDir, env, resolveGitRoot: async () => projectDir };
    const boardPath = await resolveBoardPath(projectDir, opts);

    // Caller 1 holds the lock manually, writes, and releases while Caller 2 is already waiting.
    const releaseFirst = await acquireBlackboardLock(boardPath);
    const secondWritePromise = blackboardPut({
      ...opts,
      key: "second",
      text: "from second",
      author: `${projectDir}@b`,
    });

    await new Promise((r) => setTimeout(r, 80));
    mkdirSync(dirname(boardPath), { recursive: true });
    writeFileSync(
      boardPath,
      JSON.stringify({
        format: 1,
        revision: 1,
        entries: [
          {
            key: "first",
            topic: null,
            text: "from first",
            state: "open",
            assignee: null,
            author: `${projectDir}@a`,
            version: 1,
            revision: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      }),
      "utf8",
    );
    releaseFirst();

    const secondRes = await secondWritePromise;
    expect(secondRes).toMatchObject({ ok: true, revision: 2 });

    const finalRead = await blackboardRead(opts);
    expect(finalRead.ok && finalRead.mode === "list" ? finalRead.entries.map((e) => e.key).sort() : []).toEqual([
      "first",
      "second",
    ]);

    // Also run concurrent puts back-to-back and verify none are lost.
    await Promise.all([
      blackboardPut({ ...opts, key: "c1", text: "1", author: `${projectDir}@a` }),
      blackboardPut({ ...opts, key: "c2", text: "2", author: `${projectDir}@b` }),
      blackboardPut({ ...opts, key: "c3", text: "3", author: `${projectDir}@c` }),
    ]);
    const afterConcurrent = await blackboardRead(opts);
    expect(afterConcurrent.ok && afterConcurrent.mode === "list" ? afterConcurrent.total : 0).toBe(5);
  });

  test("replaces a lock older than 10 seconds and refuses when a fresh lock does not clear", async () => {
    const home = makeTempDir("rp-bb-home-");
    const projectDir = makeTempDir("rp-bb-proj-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    const opts = { cwd: projectDir, env, resolveGitRoot: async () => projectDir };
    const boardPath = await resolveBoardPath(projectDir, opts);
    const lockPath = `${boardPath}.lock`;

    mkdirSync(dirname(boardPath), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 999999 }), "utf8");
    const staleDate = new Date(Date.now() - 15_000);
    utimesSync(lockPath, staleDate, staleDate);

    const res = await blackboardPut({
      ...opts,
      key: "after-stale",
      text: "landed",
      author: `${projectDir}@a`,
    });
    expect(res).toMatchObject({ ok: true, entry: { key: "after-stale" } });
    expect(existsSync(lockPath)).toBe(false);

    // Fresh lock held past lockTimeoutMs fails cleanly.
    const release = await acquireBlackboardLock(boardPath);
    try {
      const blocked = await blackboardPut({
        ...opts,
        key: "blocked",
        text: "wont land",
        author: `${projectDir}@a`,
        lockTimeoutMs: 120,
        retryMs: 20,
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error).toContain("lock");
    } finally {
      release();
    }
  });

  test("stale lock with two concurrent callers serializes critical sections without lost writes (HIGH-1)", async () => {
    const home = makeTempDir("rp-bb-home-");
    const projectDir = makeTempDir("rp-bb-proj-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    const opts = { cwd: projectDir, env, resolveGitRoot: async () => projectDir };
    const boardPath = await resolveBoardPath(projectDir, opts);
    const lockPath = `${boardPath}.lock`;

    mkdirSync(dirname(boardPath), { recursive: true });
    for (let round = 0; round < 3; round += 1) {
      writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: `dead-${round}` }), "utf8");
      const staleDate = new Date(Date.now() - 15_000);
      utimesSync(lockPath, staleDate, staleDate);

      let inCritical = 0;
      let maxConcurrent = 0;
      const trackNow = () => {
        inCritical += 1;
        maxConcurrent = Math.max(maxConcurrent, inCritical);
        const ts = Date.now();
        inCritical -= 1;
        return ts;
      };

      const [r1, r2] = await Promise.all([
        blackboardPut({ ...opts, key: `r${round}-a`, text: "a", author: `${projectDir}@a`, now: trackNow }),
        blackboardPut({ ...opts, key: `r${round}-b`, text: "b", author: `${projectDir}@b`, now: trackNow }),
      ]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(maxConcurrent).toBe(1);
    }

    const final = await blackboardRead(opts);
    expect(final.ok && final.mode === "list" ? final.total : 0).toBe(6);
    expect(final.ok ? final.revision : 0).toBe(6);
  });

  test("a holder whose lock was stolen does not remove the thief's lock or commit (HIGH-1)", async () => {
    const home = makeTempDir("rp-bb-home-");
    const projectDir = makeTempDir("rp-bb-proj-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    const opts = { cwd: projectDir, env, resolveGitRoot: async () => projectDir };
    const boardPath = await resolveBoardPath(projectDir, opts);
    const lockPath = `${boardPath}.lock`;

    const releaseHolder = await acquireBlackboardLock(boardPath);
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: "thief-token", createdAt: Date.now() }),
      "utf8",
    );
    releaseHolder();
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ token: "thief-token" });
    rmSync(lockPath, { force: true });

    // Lock stolen mid-put before rename: write must abort without touching the board or thief's lock.
    const stolenPut = await blackboardPut({
      ...opts,
      key: "stolen",
      text: "should not commit",
      author: `${projectDir}@a`,
      now: () => {
        writeFileSync(
          lockPath,
          JSON.stringify({ pid: process.pid, token: "thief-token-2", createdAt: Date.now() }),
          "utf8",
        );
        return 2000;
      },
    });
    expect(stolenPut.ok).toBe(false);
    if (!stolenPut.ok) expect(stolenPut.error).toContain("Lost blackboard lock");
    expect(existsSync(boardPath)).toBe(false);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ token: "thief-token-2" });
    rmSync(lockPath, { force: true });
  });

  test("a lock older than the limit whose pid is alive is NOT reaped (HIGH-1)", async () => {
    const home = makeTempDir("rp-bb-home-");
    const projectDir = makeTempDir("rp-bb-proj-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    const opts = { cwd: projectDir, env, resolveGitRoot: async () => projectDir };
    const boardPath = await resolveBoardPath(projectDir, opts);
    const lockPath = `${boardPath}.lock`;

    mkdirSync(dirname(boardPath), { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: "live-holder", createdAt: Date.now() - 20_000 }),
      "utf8",
    );
    const staleDate = new Date(Date.now() - 20_000);
    utimesSync(lockPath, staleDate, staleDate);

    const blocked = await blackboardPut({
      ...opts,
      key: "wont-reap-live",
      text: "blocked",
      author: `${projectDir}@a`,
      lockTimeoutMs: 120,
      retryMs: 20,
    });
    expect(blocked.ok).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ token: "live-holder" });
    rmSync(lockPath, { force: true });
  });

  test("a damaged board file makes writes fail (naming the file) and stays byte-for-byte untouched", async () => {
    const home = makeTempDir("rp-bb-home-");
    const projectDir = makeTempDir("rp-bb-proj-");
    const env = { ...process.env, REMOTE_PI_HOME: home };
    const opts = { cwd: projectDir, env, resolveGitRoot: async () => projectDir };
    const boardPath = await resolveBoardPath(projectDir, opts);

    mkdirSync(dirname(boardPath), { recursive: true });
    const corruptedBytes = Buffer.from("{ format: 1, broken json !!!\n", "utf8");
    writeFileSync(boardPath, corruptedBytes);

    const readRes = await blackboardRead(opts);
    expect(readRes.ok).toBe(false);
    if (!readRes.ok) {
      expect(readRes.damaged).toBe(true);
      expect(readRes.error).toContain(boardPath);
    }

    const putRes = await blackboardPut({
      ...opts,
      key: "new-key",
      text: "should not overwrite",
      author: `${projectDir}@a`,
    });
    expect(putRes.ok).toBe(false);
    if (!putRes.ok) {
      expect(putRes.damaged).toBe(true);
      expect(putRes.error).toContain(boardPath);
    }

    const updRes = await blackboardUpdate({
      ...opts,
      key: "new-key",
      action: "done",
      caller: `${projectDir}@a`,
    });
    expect(updRes.ok).toBe(false);
    if (!updRes.ok) {
      expect(updRes.damaged).toBe(true);
      expect(updRes.error).toContain(boardPath);
    }

    expect(readFileSync(boardPath).equals(corruptedBytes)).toBe(true);
  });
});

describe("blackboard path rule (plan/184 step 3)", () => {
  test("a git worktree and its main repository resolve to the exact same board path", async () => {
    const sandbox = makeTempDir("rp-bb-git-");
    const home = join(sandbox, "home");
    const mainRepo = join(sandbox, "my-repo");
    const worktree = join(sandbox, "my-repo-wt");
    const env = { ...process.env, REMOTE_PI_HOME: home };

    mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, ["init"]);
    git(mainRepo, ["config", "user.email", "test@example.com"]);
    git(mainRepo, ["config", "user.name", "Test"]);
    writeFileSync(join(mainRepo, "README.md"), "# test\n", "utf8");
    git(mainRepo, ["add", "README.md"]);
    git(mainRepo, ["commit", "-m", "init"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/wt", worktree]);

    const mainBoard = await resolveBoardPath(mainRepo, { env });
    const wtBoard = await resolveBoardPath(worktree, { env });
    const nestedDir = join(worktree, "nested");
    mkdirSync(nestedDir, { recursive: true });
    const nestedBoard = await resolveBoardPath(nestedDir, { env });

    expect(wtBoard).toBe(mainBoard);
    expect(nestedBoard).toBe(mainBoard);
    expect(mainBoard.startsWith(blackboardDir(env))).toBe(true);
    expect(mainBoard).toMatch(/my-repo-[0-9a-f]{8}\.json$/);
  });

  test("a directory outside git resolves to its own board and REMOTE_PI_HOME moves the dir", async () => {
    const dirA = makeTempDir("rp-bb-nogit-a-");
    const dirB = makeTempDir("rp-bb-nogit-b-");
    const home1 = makeTempDir("rp-bb-home1-");
    const home2 = makeTempDir("rp-bb-home2-");

    const pathA1 = await resolveBoardPath(dirA, { env: { ...process.env, REMOTE_PI_HOME: home1 } });
    const pathB1 = await resolveBoardPath(dirB, { env: { ...process.env, REMOTE_PI_HOME: home1 } });
    const pathA2 = await resolveBoardPath(dirA, { env: { ...process.env, REMOTE_PI_HOME: home2 } });

    expect(pathA1).not.toBe(pathB1);
    expect(pathA1.startsWith(join(home1, ".pi", "piper", "blackboard"))).toBe(true);
    expect(pathA2.startsWith(join(home2, ".pi", "piper", "blackboard"))).toBe(true);
  });

  test.skipIf(process.platform !== "win32")(
    "on win32, two casings and separator styles of one directory resolve to the same board path (MED-1)",
    async () => {
      const base = makeTempDir("rp-bb-win-");
      const home = makeTempDir("rp-bb-win-home-");
      const target = join(base, "MixedCaseRepo");
      mkdirSync(target, { recursive: true });
      const realTarget = realpathSync.native(target);

      const lowerSlash = realTarget.toLowerCase().replaceAll("\\", "/");
      const upperBack = realTarget.toUpperCase().replaceAll("/", "\\");
      const env = { ...process.env, REMOTE_PI_HOME: home };

      const p1 = await resolveBoardPath(lowerSlash, { env, resolveGitRoot: async () => null });
      const p2 = await resolveBoardPath(upperBack, { env, resolveGitRoot: async () => null });
      expect(p1).toBe(p2);

      // Non-existent paths also hash identically across casings on win32.
      const missing1 = boardPathForRoot(join(realTarget, "SubDir", "FutureRepo").toLowerCase(), env);
      const missing2 = boardPathForRoot(join(realTarget, "subdir", "futurerepo").toUpperCase(), env);
      expect(missing1.slice(-13)).toBe(missing2.slice(-13));
    },
  );
});
