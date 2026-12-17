import { describe, expect, test, vi } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createMeshInspectorComponent, openMeshInspectorDialog, type MeshDialogDeps } from "./mesh_dialog.js";
import { buildMeshSnapshot, type MeshSnapshot } from "./mesh_snapshot.js";

function makeMockTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
  } as unknown as Theme;
}

function makeMockKeybindings() {
  return {
    matches(data: string, action: string): boolean {
      if (action === "tui.select.cancel") return data === "\x1b";
      if (action === "tui.select.confirm") return data === "\r" || data === "\n";
      if (action === "tui.select.up") return data === "\x1b[A";
      if (action === "tui.select.down") return data === "\x1b[B";
      if (action === "tui.select.pageUp") return data === "\x1b[5~";
      if (action === "tui.select.pageDown") return data === "\x1b[6~";
      return false;
    },
  };
}

function sampleSnapshot(): MeshSnapshot {
  return buildMeshSnapshot({
    now: 50_000,
    platform: "linux",
    session: {
      address: "/repo@orch",
      name: "orch",
      cwd: "/repo",
      role: "leader",
      model: "glm-5.4",
      provider: "zai",
      busy: false,
      relayState: "paired",
      relayUrl: "http://127.0.0.1:3000",
      attachedOwners: 1,
      sessionName: "local",
      isDaemon: false,
    },
    peers: [
      { cwd: "/repo", name: "orch", address: "/repo@orch", kind: "interactive", busy: false, model: "zai/glm-5.4" },
      { cwd: "/repo_wt1", name: "worker-1", address: "/repo_wt1@worker-1", kind: "headless", busy: true, model: "anthropic/claude-opus-4-7" },
      { cwd: "/home/me", name: "device", address: "/home/me@device", kind: "device", busy: false },
      { pc: "Laptop", cwd: "/proj", name: "remote-a", address: "Laptop:/proj@remote-a", kind: "interactive", busy: false },
    ],
    daemons: [
      {
        id: "w1",
        cwd: "/repo_wt1",
        name: "transient",
        agent_name: "worker-1",
        transient: true,
        state: "running",
        pid: 8888,
        uptime_s: 90,
        restart_count: 0,
        busy: true,
      },
    ],
    supervisorOnline: true,
    delegations: [
      {
        id: "del-11112222",
        to: "/repo_wt1@worker-1",
        summary: "Write tests for headless dialog",
        status: "delivered",
        startedAt: 20_000,
        updatedAt: 20_100,
        replyCount: 0,
        source: "agent_send",
      },
      {
        id: "del-33334444",
        to: "Laptop:/proj@remote-a",
        summary: "Check lint",
        status: "completed",
        startedAt: 10_000,
        updatedAt: 15_000,
        completedAt: 15_000,
        replyCount: 1,
        replySummary: "Zero warnings",
        source: "agent_send",
      },
    ],
  });
}

describe("createMeshInspectorComponent", () => {
  test("renders every line within width across narrow, standard, and wide viewports", () => {
    const snap = sampleSnapshot();
    const deps: MeshDialogDeps = {
      getSnapshot: () => snap,
      refresh: vi.fn().mockResolvedValue(snap),
      shutdownNode: vi.fn().mockResolvedValue({ ok: true, message: "ok" }),
      clearFinishedDelegations: vi.fn().mockReturnValue(1),
      subscribe: () => () => undefined,
      now: () => 50_000,
    };
    const tui = { requestRender: vi.fn(), terminal: { rows: 36, columns: 100 } };
    const comp = createMeshInspectorComponent(deps, tui as never, makeMockTheme(), makeMockKeybindings(), vi.fn());

    for (const width of [44, 84, 120]) {
      const lines = comp.render(width);
      expect(lines.length).toBeGreaterThan(8);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
      const plain = lines.map(stripTerminalSequences).join("\n");
      expect(plain).toContain("Remote Pi");
      expect(plain).toContain("worker-1");
      if (width >= 60) expect(plain).toContain("Write tests");
    }
    comp.dispose();
  });

  test("requires two-step confirmation (x -> y) to shut down a headless worker, cancels on other keys", async () => {
    const snap = sampleSnapshot();
    const shutdownNode = vi.fn().mockResolvedValue({ ok: true, message: "Shutdown accepted" });
    const deps: MeshDialogDeps = {
      getSnapshot: () => snap,
      refresh: vi.fn().mockResolvedValue(snap),
      shutdownNode,
      clearFinishedDelegations: vi.fn().mockReturnValue(0),
      subscribe: () => () => undefined,
      now: () => 50_000,
    };
    const tui = { requestRender: vi.fn(), terminal: { rows: 36, columns: 100 } };
    const comp = createMeshInspectorComponent(deps, tui as never, makeMockTheme(), makeMockKeybindings(), vi.fn());
    // Let the initial silent refresh settle
    await new Promise((r) => setTimeout(r, 10));

    // First selectable row is worker-1 (headless sorted first)
    comp.handleInput("x");
    expect(shutdownNode).not.toHaveBeenCalled();
    expect(comp.render(90).join("\n")).toContain("Confirm shutdown");

    // Cancel with 'n'
    comp.handleInput("n");
    expect(shutdownNode).not.toHaveBeenCalled();
    expect(comp.render(90).join("\n")).toContain("Shutdown canceled");

    // Confirm with 'x' then 'y'
    comp.handleInput("x");
    comp.handleInput("y");
    await new Promise((r) => setTimeout(r, 10));
    expect(shutdownNode).toHaveBeenCalledTimes(1);
    expect(shutdownNode.mock.calls[0]?.[0]?.name).toBe("worker-1");

    comp.dispose();
  });

  test("supports filters (1-4), Tab section jump, clear finished (c), live updates, and Esc close", async () => {
    let snap = sampleSnapshot();
    let listener: (() => void) | null = null;
    const clearFinished = vi.fn().mockReturnValue(1);
    const done = vi.fn();
    const deps: MeshDialogDeps = {
      getSnapshot: () => snap,
      refresh: vi.fn().mockResolvedValue(snap),
      shutdownNode: vi.fn().mockResolvedValue({ ok: true, message: "ok" }),
      clearFinishedDelegations: clearFinished,
      subscribe: (fn) => {
        listener = fn;
        return () => { listener = null; };
      },
      now: () => 50_000,
    };
    const tui = { requestRender: vi.fn(), terminal: { rows: 36, columns: 100 } };
    const comp = createMeshInspectorComponent(deps, tui as never, makeMockTheme(), makeMockKeybindings(), done);
    await new Promise((r) => setTimeout(r, 10));

    // Filter 4: Delegations only
    comp.handleInput("4");
    const delegOnly = comp.render(90).join("\n");
    expect(delegOnly).toContain("Delegations");
    expect(delegOnly).not.toContain("Active Nodes");

    // Filter 3: Headless & Daemons
    comp.handleInput("3");
    const headlessOnly = comp.render(90).join("\n");
    expect(headlessOnly).toContain("worker-1");
    expect(headlessOnly).not.toContain("remote-a");

    // Back to All and clear finished delegations
    comp.handleInput("1");
    comp.handleInput("c");
    expect(clearFinished).toHaveBeenCalledTimes(1);

    // Live push triggers redraw
    const rendersBefore = tui.requestRender.mock.calls.length;
    snap = sampleSnapshot();
    listener?.();
    expect(tui.requestRender.mock.calls.length).toBeGreaterThan(rendersBefore);

    // Esc closes and cleans up subscription
    comp.handleInput("\x1b");
    expect(done).toHaveBeenCalledWith(undefined);
    expect(listener).toBeNull();
  });
});

describe("openMeshInspectorDialog", () => {
  test("uses ctx.ui.custom overlay in TUI mode and falls back to notify outside TUI", async () => {
    const snap = sampleSnapshot();
    const deps: MeshDialogDeps = {
      getSnapshot: () => snap,
      refresh: vi.fn().mockResolvedValue(snap),
      shutdownNode: vi.fn().mockResolvedValue({ ok: true, message: "ok" }),
      clearFinishedDelegations: vi.fn().mockReturnValue(0),
      subscribe: () => () => undefined,
    };

    const custom = vi.fn().mockResolvedValue(undefined);
    const notify = vi.fn();
    await openMeshInspectorDialog(
      { mode: "tui", ui: { custom, notify } as never },
      deps,
    );
    expect(custom).toHaveBeenCalledTimes(1);
    expect(custom.mock.calls[0]?.[1]).toMatchObject({ overlay: true });
    expect(notify).not.toHaveBeenCalled();

    // Non-TUI fallback (e.g. RPC / print)
    await openMeshInspectorDialog(
      { mode: "rpc", ui: { custom, notify } as never },
      deps,
    );
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0]).toContain("Mesh & Headless Inspector");
  });
});
