/**
 * Plan/182 PR2 — an MCP peer (AGY, Claude) publishes `busy` from its
 * conversation state and `queue` from its unread count, so a sender's ACK
 * can report both.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Broker, type PeerInfo } from "../session/broker.js";
import { SessionPeer, type PeerMetaPatch } from "../session/peer.js";
import { ipcAddress } from "../session/ipc.js";
import { PRESENCE_COALESCE_MS } from "../session/presence_throttle.js";
import {
  MCP_PRESENCE_POLL_MS,
  createMcpPresence,
  syncMcpInboxChange,
  type McpTurnState,
} from "./presence.js";

afterEach(() => {
  vi.useRealTimers();
});

function scripted(initial: McpTurnState | null = "idle", initialQueue = 0) {
  const state = { turn: initial as McpTurnState | null, queue: initialQueue, throws: false };
  const published: PeerMetaPatch[] = [];
  const presence = createMcpPresence({
    publish: (patch) => published.push(patch),
    readTurnState: () => {
      if (state.throws) throw new Error("registry unreadable");
      return state.turn;
    },
    readQueue: () => state.queue,
    now: () => Date.now(),
  });
  return { state, published, presence };
}

describe("createMcpPresence (plan/182 PR2)", () => {
  test("start publishes the first reading: unread count and idle", () => {
    vi.useFakeTimers();
    const { published, presence } = scripted("idle", 0);
    presence.start();
    expect(published).toEqual([{ queue: 0 }, { busy: false }]);
    presence.stop();
  });

  test("a turn that starts is noticed on the next poll, once, with the time it was seen", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const { state, published, presence } = scripted("idle");
    presence.start();
    published.length = 0;

    state.turn = "busy";
    await vi.advanceTimersByTimeAsync(MCP_PRESENCE_POLL_MS);
    expect(published).toEqual([{ busy: true, busy_since: 1_800_000_001_000 }]);

    // Still busy on the following polls: nothing is republished, busy_since stays.
    await vi.advanceTimersByTimeAsync(MCP_PRESENCE_POLL_MS * 3);
    expect(published).toHaveLength(1);

    state.turn = "idle";
    await vi.advanceTimersByTimeAsync(MCP_PRESENCE_POLL_MS);
    expect(published.at(-1)).toEqual({ busy: false });
    presence.stop();
  });

  test("a change of the unread count is published by refresh(), not waiting for a poll", async () => {
    vi.useFakeTimers();
    const { state, published, presence } = scripted("idle", 0);
    presence.start();
    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS); // the start-up frame's window ends
    published.length = 0;

    state.queue = 3;
    presence.refresh();
    expect(published).toEqual([{ queue: 3 }]);
    presence.refresh();               // unchanged: quiet
    expect(published).toHaveLength(1);
    presence.stop();
  });

  test("a burst of unread-count changes collapses to the first and the last", async () => {
    vi.useFakeTimers();
    const { state, published, presence } = scripted("idle", 0);
    presence.start();
    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS);
    published.length = 0;

    for (let count = 1; count <= 30; count++) {
      state.queue = count;
      presence.refresh();
    }
    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS);
    expect(published).toEqual([{ queue: 1 }, { queue: 30 }]);
    presence.stop();
  });

  test("a host with no turn state (Claude, AGY before its first hook) never publishes busy", async () => {
    vi.useFakeTimers();
    const { published, presence } = scripted(null, 2);
    presence.start();
    await vi.advanceTimersByTimeAsync(MCP_PRESENCE_POLL_MS * 3);
    expect(published).toEqual([{ queue: 2 }]);
    presence.stop();
  });

  test("an unreadable registry is unknown, not an error and not idle", async () => {
    vi.useFakeTimers();
    const { state, published, presence } = scripted("busy", 0);
    state.throws = true;
    presence.start();
    await vi.advanceTimersByTimeAsync(MCP_PRESENCE_POLL_MS * 2);
    expect(published).toEqual([{ queue: 0 }]);
    presence.stop();
  });

  test("stop ends the polling", async () => {
    vi.useFakeTimers();
    const { published, presence } = scripted("idle");
    presence.start();
    presence.stop();
    expect(vi.getTimerCount()).toBe(0);
    published.length = 0;
    await vi.advanceTimersByTimeAsync(MCP_PRESENCE_POLL_MS * 3);
    expect(published).toHaveLength(0);
  });

  test("a failed sidecar write still refreshes presence immediately without waiting for the poll", async () => {
    vi.useFakeTimers();
    const { state, published, presence } = scripted("idle", 0);
    presence.start();
    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS);
    published.length = 0;

    const onSidecarError = vi.fn();
    const onSidecarSynced = vi.fn();
    state.queue = 2;
    const synced = syncMcpInboxChange(["m1", "m2"], {
      refreshPresence: () => presence.refresh(),
      writeSidecar: () => null,
      onSidecarError,
      onSidecarSynced,
    });

    expect(synced).toBe(false);
    expect(onSidecarError).toHaveBeenCalledTimes(1);
    expect(onSidecarSynced).not.toHaveBeenCalled();
    // Published synchronously on the inbox change, not delayed to the 1 s poll.
    expect(published).toEqual([{ queue: 2 }]);
    presence.stop();
  });
});

describe("MCP presence on a real broker (plan/182 PR2)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  });

  async function listen(server: Server, path: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => { server.off("error", reject); resolve(); });
    });
  }

  test("the sender's ACK reports an AGY-style peer's busy state and unread count", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-mcp-presence-"));
    const path = ipcAddress(`mcp-presence-${basename(dir)}`, join(dir, "broker.sock"));
    const server = createServer();
    const broker = new Broker({ server });
    await listen(server, path);
    cleanups.push(async () => { await broker.close(); rmSync(dir, { recursive: true, force: true }); });

    const sender = new SessionPeer({ sockPath: path, name: "sender", cwd: dir });
    // Exactly what mesh_server registers: kind mcp, the unread count, no busy yet.
    const agy = new SessionPeer({ sockPath: path, name: "agy", cwd: dir, kind: "mcp", queue: 0 });
    cleanups.push(async () => { await sender.leave(); await agy.leave(); });
    await sender.start();
    await agy.start();

    // Before any hook has run: the ACK reports the count and no busy state.
    const before = await sender.sendWithAck(agy.address(), "hi", null, 2_000);
    expect(before).toMatchObject({ status: "received", queue: 0 });
    expect(before).not.toHaveProperty("busy");

    const turn = { state: "busy" as McpTurnState, unread: 2 };
    const presence = createMcpPresence({
      publish: (patch) => agy.updateMeta(patch),
      readTurnState: () => turn.state,
      readQueue: () => turn.unread,
    });
    presence.start();
    cleanups.push(async () => { presence.stop(); });

    const roster = async (): Promise<PeerInfo | undefined> => {
      const reply = await sender.request("broker", { type: "list_peers" }, 2_000);
      return ((reply.body as { peers_detailed?: PeerInfo[] }).peers_detailed ?? [])
        .find((info) => info.address === agy.address());
    };
    const deadline = Date.now() + 2_000;
    while (!((await roster())?.busy === true && (await roster())?.queue === 2)) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the MCP presence");
      await delay(10);
    }

    const busy = await sender.sendWithAck(agy.address(), "second", null, 2_000);
    expect(busy).toMatchObject({ status: "received", busy: true, queue: 2 });
    expect(typeof busy.busy_since).toBe("number");
  });
});
