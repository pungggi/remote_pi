import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { READ_MAX_ENTRIES, READ_PREVIEW_CHARS } from "./blackboard.js";
import { BLACKBOARD_TOOL_ACTIONS, registerBlackboardTools, resolveCaller } from "./blackboard_tools.js";
import { composeAddress, sanitizeMeshName } from "./broker.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "rp-bb-tools-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

type BoardName = "blackboard" | "blackboard_read" | "blackboard_put" | "blackboard_update";

/**
 * The two surfaces of the same handlers: the one declared tool (`blackboard`
 * with an `action`) and the three script-only aliases it kept.
 */
const SURFACES = {
  tool: {
    read: (params: Record<string, unknown>): [BoardName, Record<string, unknown>] => [
      "blackboard", { action: "read", ...params },
    ],
    put: (params: Record<string, unknown>): [BoardName, Record<string, unknown>] => [
      "blackboard", { action: "put", ...params },
    ],
    update: (params: Record<string, unknown>): [BoardName, Record<string, unknown>] => [
      "blackboard", { action: params["action"], key: params["key"] },
    ],
  },
  alias: {
    read: (params: Record<string, unknown>): [BoardName, Record<string, unknown>] => [
      "blackboard_read", params,
    ],
    put: (params: Record<string, unknown>): [BoardName, Record<string, unknown>] => [
      "blackboard_put", params,
    ],
    update: (params: Record<string, unknown>): [BoardName, Record<string, unknown>] => [
      "blackboard_update", params,
    ],
  },
} as const;
type Surface = keyof typeof SURFACES;

function harness(
  surface: Surface,
  options: { cwd?: string; address?: string | null } = {},
) {
  const home = makeTempDir("rp-bb-tools-home-");
  const projectDir = options.cwd ?? makeTempDir("rp-bb-tools-proj-");
  const env = { ...process.env, REMOTE_PI_HOME: home };
  let currentAddress: string | null =
    options.address === undefined ? `${projectDir}@worker` : options.address;
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    registerTool: (tool: ToolDefinition) => {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI;

  registerBlackboardTools(pi, {
    getCwd: () => projectDir,
    getAddress: () => currentAddress,
    env,
    resolveGitRoot: async () => projectDir,
  });

  return {
    home,
    projectDir,
    env,
    tools,
    setAddress(next: string | null) {
      currentAddress = next;
    },
    tool(name: BoardName) {
      const t = tools.get(name);
      if (!t) throw new Error(`missing tool ${name}`);
      return t as ToolDefinition<Record<string, never>, unknown>;
    },
    async call(name: BoardName, params: Record<string, unknown> = {}, ctxCwd?: string) {
      const ctx = ctxCwd ? { cwd: ctxCwd } : {};
      const res = (await this.tool(name).execute(
        "tc_bb",
        params as never,
        undefined,
        undefined,
        ctx as never,
      )) as { content: Array<{ type: string; text?: string }>; details: Record<string, unknown> };
      return {
        text: res.content.map((c) => c.text ?? "").join("\n"),
        details: res.details,
      };
    },
    /** Calls the surface's read with `action` already filled in. */
    read(params: Record<string, unknown> = {}, ctxCwd?: string) {
      const [name, full] = SURFACES[surface].read(params);
      return this.call(name, full, ctxCwd);
    },
    put(params: Record<string, unknown>, ctxCwd?: string) {
      const [name, full] = SURFACES[surface].put(params);
      return this.call(name, full, ctxCwd);
    },
    update(params: { key: string; action: string }, ctxCwd?: string) {
      const [name, full] = SURFACES[surface].update(params);
      return this.call(name, full, ctxCwd);
    },
  };
}

describe.each(Object.keys(SURFACES) as Surface[])("blackboard via %s", (surface) => {
  test("reads an empty board and creates no file until something is written", async () => {
    const h = harness(surface);
    const boardDir = join(h.home, ".pi", "piper", "blackboard");
    expect(existsSync(boardDir)).toBe(false);
    const empty = await h.read();
    expect(empty.text).toBe("Blackboard is empty (revision 0).");
    expect(existsSync(boardDir)).toBe(false);
  });

  test("put, read by key, list, claim, done and remove share one board", async () => {
    const h = harness(surface);
    const put = await h.put({ key: "decision-1", text: "Use plain JSON", topic: "storage" });
    expect(put.text).toContain('Created "decision-1" (v1, rev 1, state=open, topic=storage)');
    expect(put.details).toMatchObject({
      ok: true,
      entry: { author: `${h.projectDir}@worker` },
    });

    const one = await h.read({ key: "decision-1" });
    expect(one.details).toMatchObject({ ok: true, mode: "entry" });
    expect(one.text).toContain("Use plain JSON");

    const list = await h.read({ topic: "storage" });
    expect(list.details).toMatchObject({ ok: true, mode: "list", total: 1 });
    expect(await h.read({ topic: "other" })).toMatchObject({ details: { total: 0 } });

    const claimed = await h.update({ key: "decision-1", action: "claim" });
    expect(claimed.details).toMatchObject({ ok: true, action: "claim", entry: { state: "claimed" } });
    expect((await h.read({ state: "claimed" })).details.total).toBe(1);
    expect((await h.read({ state: "open" })).details.total).toBe(0);

    const done = await h.update({ key: "decision-1", action: "done" });
    expect(done.details).toMatchObject({ ok: true, action: "done", entry: { state: "done" } });
    const removed = await h.update({ key: "decision-1", action: "remove" });
    expect(removed.details).toMatchObject({ ok: true, action: "remove" });
    // Writes bump the revision (put, claim, done, remove); reads do not.
    expect((await h.read()).text).toBe("No matching entries on the blackboard (revision 4).");
  });

  test("releases and reopens a claimed entry, and reports the revision a read can poll from", async () => {
    const h = harness(surface);
    await h.put({ key: "task", text: "do it" });
    const claimed = await h.update({ key: "task", action: "claim" });
    const released = await h.update({ key: "task", action: "release" });
    expect(released.text).toContain('Released "task" (state=open');
    expect(released.details.revision).toBeGreaterThan(claimed.details.revision as number);
    await h.update({ key: "task", action: "claim" });
    const reopened = await h.update({ key: "task", action: "reopen" });
    expect(reopened.text).toContain('Reopened "task" (state=open');

    // Entries changed after the first claim: the one entry (released, claimed, reopened).
    const since = await h.read({ sinceRevision: claimed.details.revision });
    expect(since.details.total).toBe(1);
    expect((await h.read({ sinceRevision: reopened.details.revision as number })).details.total).toBe(0);
    expect((await h.read({ sinceRevision: 1_000 })).details.total).toBe(0);
  });

  test("put replaces the text (version + 1) and honours expectedVersion", async () => {
    const h = harness(surface);
    await h.put({ key: "note", text: "first" });
    const stale = await h.put({ key: "note", text: "second", expectedVersion: 7 });
    expect(stale.details).toMatchObject({ ok: false, conflict: true });
    const fresh = await h.put({ key: "note", text: "second", expectedVersion: 1 });
    expect(fresh.text).toContain('Updated "note" (v2, rev 2, state=open).');
    expect(fresh.details.created).toBe(false);
  });

  test("caps list text output at 30 entries and 160 chars of preview per entry", async () => {
    const h = harness(surface);
    const longBody = "A".repeat(300);
    for (let i = 0; i < READ_MAX_ENTRIES + 5; i += 1) {
      await h.put({ key: `entry-${i}`, text: `${i}:${longBody}` });
    }

    const list = await h.read();
    expect(list.details).toMatchObject({
      ok: true,
      mode: "list",
      total: READ_MAX_ENTRIES + 5,
      hidden: 5,
    });
    expect((list.details.entries as unknown[]).length).toBe(READ_MAX_ENTRIES);

    const previewLines = list.text
      .split("\n")
      .filter((line) => line.startsWith('  "'));
    expect(previewLines).toHaveLength(READ_MAX_ENTRIES);
    for (const line of previewLines) {
      const inner = line.slice(3, -1);
      expect(inner.length).toBeLessThanOrEqual(READ_PREVIEW_CHARS);
      expect(inner.endsWith("…")).toBe(true);
    }
    expect(list.text).toContain("… and 5 more");

    // Single-key read returns the full untruncated text.
    const single = await h.read({ key: "entry-0" });
    expect(single.text).toContain(`0:${longBody}`);
  });

  test("refuses an unknown entry, an invalid key and an over-long text without writing", async () => {
    const h = harness(surface);
    expect((await h.update({ key: "missing", action: "claim" })).details.ok).toBe(false);
    const badKey = await h.put({ key: "Not Valid", text: "x" });
    expect(badKey.details.ok).toBe(false);
    expect(badKey.text).toContain("a-z, 0-9");
    const longText = await h.put({ key: "ok-key", text: "x".repeat(4_001) });
    expect(longText.details.ok).toBe(false);
    expect(longText.text).toContain("4000");
    expect((await h.read()).text).toContain("revision 0");
  });

  test("rejects a field that does not belong to the action", async () => {
    const h = harness(surface);
    await h.put({ key: "k", text: "v" });

    const badRead = await h.read({ bogus: 1 });
    expect(badRead.details.ok).toBe(false);
    expect(badRead.text).toContain("Foreign fields detected: bogus");

    const badPut = await h.put({ key: "k2", text: "v", extra: true });
    expect(badPut.details.ok).toBe(false);
    expect(badPut.text).toContain("Foreign fields detected: extra");

    const badUpd = surface === "alias"
      ? await h.call("blackboard_update", { key: "k", action: "done", who: "me" })
      : await h.call("blackboard", { action: "done", key: "k", who: "me" });
    expect(badUpd.details.ok).toBe(false);
    expect(badUpd.text).toContain("Foreign fields detected: who");

    // A read field on a state change is foreign too.
    const mixed = surface === "alias"
      ? await h.call("blackboard_update", { key: "k", action: "done", state: "open" })
      : await h.call("blackboard", { action: "done", key: "k", state: "open" });
    expect(mixed.details.ok).toBe(false);
    expect(mixed.text).toContain("Foreign fields detected: state");
    expect((await h.read({ key: "k" })).details.entry).toMatchObject({ state: "open" });
  });
});

describe("blackboard: the one declared tool", () => {
  test("its action enum is read, put and every state change the board accepts", () => {
    const { tools } = harness("tool");
    const schema = tools.get("blackboard")!.parameters as {
      properties: { action: { type: string; enum: string[] } };
      required: string[];
    };
    expect(schema.properties.action.type).toBe("string");
    expect([...schema.properties.action.enum].sort()).toEqual([...BLACKBOARD_TOOL_ACTIONS].sort());
    expect(schema.properties.action.enum).toEqual(
      expect.arrayContaining(["claim", "release", "done", "reopen", "remove"]),
    );
    expect(schema.required).toEqual(["action"]);
  });

  test("a missing or unknown action is refused before the board is touched", async () => {
    const h = harness("tool");
    for (const [params, got] of [
      [{}, "(missing)"],
      [{ action: "delete" }, '"delete"'],
      [{ action: "READ" }, '"READ"'],
      [{ key: "k", text: "v" }, "(missing)"],
    ] as const) {
      const res = await h.call("blackboard", { ...params });
      expect(res.details).toEqual({ ok: false, error: expect.any(String) });
      expect(res.text).toContain('"action" is required and must be one of read, put, claim, release, done, reopen, remove');
      expect(res.text).toContain(`; got ${got}.`);
    }
    expect((await h.read()).text).toBe("Blackboard is empty (revision 0).");
  });

  test("put without key or text names the missing fields", async () => {
    const h = harness("tool");
    const noText = await h.call("blackboard", { action: "put", key: "k" });
    expect(noText.details.ok).toBe(false);
    expect(noText.text).toContain('action "put" requires the fields "key" and "text"');
    const noKey = await h.call("blackboard", { action: "put", text: "v" });
    expect(noKey.details.ok).toBe(false);
    expect(noKey.text).toContain('requires the fields "key" and "text"');
    expect((await h.read()).text).toContain("revision 0");
  });

  test("the old names are script-only aliases; the merged tool is the declared one", () => {
    const { tools } = harness("tool");
    expect(tools.get("blackboard")!.exposure ?? "direct").toBe("direct");
    for (const alias of ["blackboard_read", "blackboard_put", "blackboard_update"]) {
      expect(tools.get(alias)!.exposure).toBe("codemode");
      expect(tools.get(alias)!.description).toContain("Deprecated alias of blackboard(");
    }
    expect(tools.get("blackboard_update")!.parameters).toMatchObject({ required: ["key", "action"] });
  });
});

describe("blackboard caller identity", () => {
  test("unjoined caller matches joined mesh address across path aliasing and name sanitization (LOW-1)", async () => {
    const base = makeTempDir("rp-bb-caller-");
    const repoDir = join(base, "MyRepo");
    mkdirSync(join(repoDir, ".pi", "remote-pi"), { recursive: true });
    const rawAgentName = "My Agent@1";
    writeFileSync(
      join(repoDir, ".pi", "remote-pi", "config.json"),
      JSON.stringify({ agent_name: rawAgentName }),
      "utf8",
    );

    const realRepo = realpathSync.native(repoDir);
    const expectedJoined = composeAddress({
      cwd: realRepo,
      name: sanitizeMeshName(rawAgentName),
    });

    let aliasPath: string;
    if (process.platform === "win32") {
      aliasPath = realRepo.toLowerCase().replaceAll("\\", "/");
    } else {
      aliasPath = join(base, "repo-link");
      symlinkSync(realRepo, aliasPath);
    }

    expect(resolveCaller(aliasPath, () => null)).toBe(expectedJoined);

    const h = harness("tool", { cwd: aliasPath, address: null });
    const put = await h.put({ key: "caller-check", text: "ok" }, aliasPath);
    expect(put.details).toMatchObject({
      ok: true,
      entry: { author: expectedJoined },
    });
  });
});
