import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { READ_MAX_ENTRIES, READ_PREVIEW_CHARS } from "./blackboard.js";
import { registerBlackboardTools, resolveCaller } from "./blackboard_tools.js";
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

function harness(options: { cwd?: string; address?: string | null } = {}) {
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
    setAddress(next: string | null) {
      currentAddress = next;
    },
    tool(name: "blackboard_read" | "blackboard_put" | "blackboard_update") {
      const t = tools.get(name);
      if (!t) throw new Error(`missing tool ${name}`);
      return t as ToolDefinition<Record<string, never>, unknown>;
    },
    async call(
      name: "blackboard_read" | "blackboard_put" | "blackboard_update",
      params: Record<string, unknown> = {},
      ctxCwd?: string,
    ) {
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
  };
}

describe("blackboard Pi tools (plan/184 step 4)", () => {
  test("registers all three tools with hand-written JSON schemas and creates no file until called", async () => {
    const h = harness();
    expect(h.tool("blackboard_read").parameters).toMatchObject({ type: "object" });
    expect(h.tool("blackboard_put").parameters).toMatchObject({
      type: "object",
      required: ["key", "text"],
    });
    expect(h.tool("blackboard_update").parameters).toMatchObject({
      type: "object",
      required: ["key", "action"],
    });

    const boardDir = join(h.home, ".pi", "piper", "blackboard");
    expect(existsSync(boardDir)).toBe(false);

    // Calling blackboard_read on an empty board creates nothing on disk either.
    const empty = await h.call("blackboard_read");
    expect(empty.text).toBe("Blackboard is empty (revision 0).");
    expect(existsSync(boardDir)).toBe(false);
  });

  test("forwards session cwd and mesh address (with local-config fallback when unjoined)", async () => {
    const h = harness();

    const put1 = await h.call("blackboard_put", {
      key: "decision-1",
      text: "Use plain JSON",
      topic: "storage",
    });
    expect(put1.text).toContain('Created "decision-1" (v1, rev 1, state=open, topic=storage)');
    expect(put1.details).toMatchObject({
      ok: true,
      entry: { author: `${h.projectDir}@worker` },
    });

    // Unjoined fallback uses <cwd>@<defaultAgentName>.
    h.setAddress(null);
    const claim = await h.call("blackboard_update", {
      key: "decision-1",
      action: "claim",
    });
    expect(claim.details).toMatchObject({
      ok: true,
      action: "claim",
      entry: { state: "claimed" },
    });
    expect(claim.text).toContain(`Claimed "decision-1" by ${realpathSync.native(h.projectDir)}@`);
  });

  test("caps list text output at 30 entries and 160 chars of preview per entry", async () => {
    const h = harness();
    const longBody = "A".repeat(300);
    for (let i = 0; i < READ_MAX_ENTRIES + 5; i += 1) {
      await h.call("blackboard_put", { key: `entry-${i}`, text: `${i}:${longBody}` });
    }

    const list = await h.call("blackboard_read");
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
    const single = await h.call("blackboard_read", { key: "entry-0" });
    expect(single.text).toContain(`0:${longBody}`);
  });

  test("rejects foreign arguments cleanly on all three tools", async () => {
    const h = harness();
    const badRead = await h.call("blackboard_read", { bogus: 1 });
    expect(badRead.details.ok).toBe(false);
    expect(badRead.text).toContain("Foreign fields detected: bogus");

    const badPut = await h.call("blackboard_put", { key: "k", text: "v", extra: true });
    expect(badPut.details.ok).toBe(false);
    expect(badPut.text).toContain("Foreign fields detected: extra");

    const badUpd = await h.call("blackboard_update", { key: "k", action: "done", who: "me" });
    expect(badUpd.details.ok).toBe(false);
    expect(badUpd.text).toContain("Foreign fields detected: who");
  });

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

    const h = harness({ cwd: aliasPath, address: null });
    const put = await h.call("blackboard_put", { key: "caller-check", text: "ok" }, aliasPath);
    expect(put.details).toMatchObject({
      ok: true,
      entry: { author: expectedJoined },
    });
  });
});
