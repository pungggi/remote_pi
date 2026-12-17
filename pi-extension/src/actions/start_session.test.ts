/**
 * Plan/124 + plan/152 — Start session always opens a visible terminal.
 * Stored IDs use `pi --session-id` (opened or created, issue #142); legacy
 * rooms use `pi --continue`.
 *
 * Issue #149 — the room is the one a Pi started in the folder announces, so
 * a tile without a name still finds the stored ID, and a tile that carries
 * another name (the folder name of a worktree) is started all the same.
 */
import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("./cwd_policy.js", () => ({
  remoteCwdAllowed: vi.fn(() => true),
}));

// `roomIdFor` is pinned; `roomIdForCwd` stays real, the second-writer check
// compares folders with it (issue #142).
vi.mock("../rooms.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../rooms.js")>()),
  roomIdFor: vi.fn(() => "room-1"),
}));

vi.mock("../session/rooms_registry.js", () => ({
  readRoomsRegistry: vi.fn(() => new Map()),
  clearSessionIds: vi.fn(() => []),
}));

// Issue #142 — the guard asks whether a stored id still has a transcript. The
// tests' ids are invented, so by default every file "exists"; a pruning test
// says otherwise. Never the real session folder of the machine running them.
vi.mock("../session/file_index.js", () => ({
  sessionFileExists: vi.fn(() => true),
}));

vi.mock("./open_terminal.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./open_terminal.js")>(),
  openTerminalTab: vi.fn(),
  roomForFolder: vi.fn(() => "room-1"),
}));

import { handleStartSession } from "./start_session.js";
import { roomIdFor } from "../rooms.js";
import { readRoomsRegistry, clearSessionIds } from "../session/rooms_registry.js";
import { sessionFileExists } from "../session/file_index.js";
import { openTerminalTab, roomForFolder } from "./open_terminal.js";
import type { ClientMessage, ServerMessage } from "../protocol/types.js";

type StartMsg = Extract<ClientMessage, { type: "start_session_request" }>;

function fakeSender() {
  const sent: ServerMessage[] = [];
  return { send: (m: ServerMessage) => sent.push(m), sent };
}

function flush() {
  return new Promise((r) => setImmediate(r));
}

const OK = { ok: true, message: "opened", method: "tmux" as const };
const STORED = "01a231da-4473-7158-979c-b4e730373b23";

function registryWith(...pairs: [string, string][]) {
  return new Map(pairs.map(([roomId, sessionId]) => [
    roomId,
    { cwd: "/x", roomId, lastSeenAt: 1, sessionId },
  ]));
}

describe("handleStartSession visible terminal resume", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(roomIdFor).mockReset();
    vi.mocked(roomIdFor).mockReturnValue("room-1");
    vi.mocked(roomForFolder).mockReset();
    vi.mocked(roomForFolder).mockReturnValue("room-1");
    vi.mocked(readRoomsRegistry).mockReturnValue(new Map());
    vi.mocked(sessionFileExists).mockReturnValue(true);
    vi.mocked(openTerminalTab).mockReset();
  });

  test("stored ID opens a new visible terminal with pi --session-id", async () => {
    const sessionId = "123e4567-e89b-42d3-a456-426614174000";
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["room-1", sessionId]));
    vi.mocked(openTerminalTab).mockResolvedValue({ ...OK, method: "wt" });
    const s = fakeSender();

    handleStartSession(s as any, {
      type: "start_session_request", id: "exact-1", cwd: "/x", name: "worker",
    } as StartMsg);
    await flush();

    expect(roomIdFor).toHaveBeenCalledWith("/x", "worker");
    // Plan/173 — the relay room travels as the tmux session name on Termux.
    expect(openTerminalTab).toHaveBeenCalledWith(
      "/x",
      `pi --session-id '${sessionId}'`,
      { newWindow: true, sessionName: "room-1" },
    );
    expect(s.sent).toEqual([{
      type: "start_session_result",
      in_reply_to: "exact-1",
      ok: true,
      room_id: "room-1",
      message: "Opened terminal — resuming the Pi session of this room.",
    }]);
  });

  // Issue #142 — the session behind a stored id may have no file: it was
  // only opened (Pi writes the file with the first message) or it was
  // deleted. The start must not use `pi --session`, which exits then.
  test("a stored ID whose session has no file is started, not refused", async () => {
    const sessionId = "01a22212-e81e-70d3-ad8d-f657d0ed74c5";
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["room-1", sessionId]));
    vi.mocked(openTerminalTab).mockResolvedValue(OK);

    handleStartSession(fakeSender() as any, {
      type: "start_session_request", id: "never-written", cwd: "/x",
    } as StartMsg);
    await flush();

    const command = String(vi.mocked(openTerminalTab).mock.calls[0]?.[1]);
    expect(command).toBe(`pi --session-id '${sessionId}'`);
    expect(command).not.toMatch(/--session /);
  });

  test("exact terminal failure does not fall back to a different session", async () => {
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["room-1", "saved-id"]));
    vi.mocked(openTerminalTab).mockResolvedValue({ ok: false, message: "wt failed", method: "wt" });
    const s = fakeSender();
    const log = vi.fn();

    handleStartSession(s as any, {
      type: "start_session_request", id: "exact-2", cwd: "/x",
    } as StartMsg, log);
    await flush();

    expect(openTerminalTab).toHaveBeenCalledTimes(1);
    expect(s.sent[0]).toMatchObject({ ok: false, room_id: "room-1", message: "wt failed" });
    // Issue #149 — a failed start leaves a line too.
    expect(log).toHaveBeenCalledWith(
      "start-session",
      "room=room-1 cwd=/x stored_id=yes command=pi --session-id 'saved-id' via=wt failed: wt failed",
    );
  });

  test("no ID opens a new visible terminal with pi --continue", async () => {
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();

    handleStartSession(s as any, {
      type: "start_session_request", id: "legacy-1", cwd: "/x",
    } as StartMsg);
    await flush();

    expect(openTerminalTab).toHaveBeenCalledWith("/x", "pi --continue", { newWindow: true, sessionName: "room-1" });
    expect(s.sent).toEqual([{
      type: "start_session_result",
      in_reply_to: "legacy-1",
      ok: true,
      room_id: "room-1",
      message: "Opened terminal — continuing the latest Pi session in this folder.",
    }]);
  });

  test("a custom name and a blank name both look in the room the folder's Pi announces", async () => {
    vi.mocked(openTerminalTab).mockResolvedValue(OK);

    handleStartSession(fakeSender() as any, {
      type: "start_session_request", id: "named", cwd: "/x", name: "worker",
    } as StartMsg);
    handleStartSession(fakeSender() as any, {
      type: "start_session_request", id: "blank", cwd: "/x", name: "   ",
    } as StartMsg);
    await flush();

    expect(roomIdFor).toHaveBeenCalledTimes(1);
    expect(roomIdFor).toHaveBeenCalledWith("/x", "worker");
    expect(roomForFolder).toHaveBeenCalledTimes(2);
    expect(openTerminalTab).toHaveBeenCalledTimes(2);
  });

  test("legacy terminal failure is returned to the app", async () => {
    vi.mocked(openTerminalTab).mockResolvedValue({ ok: false, message: "wt failed", method: "wt" });
    const s = fakeSender();

    handleStartSession(s as any, {
      type: "start_session_request", id: "legacy-error", cwd: "/x",
    } as StartMsg);
    await flush();

    expect(s.sent[0]).toMatchObject({ ok: false, room_id: "room-1", message: "wt failed" });
  });

  test("missing cwd replies synchronously without opening a terminal", () => {
    const s = fakeSender();
    handleStartSession(s as any, {
      type: "start_session_request", id: "missing", cwd: "",
    } as StartMsg);

    expect(s.sent).toEqual([{
      type: "start_session_result", in_reply_to: "missing", ok: false, message: "cwd is required",
    }]);
    expect(openTerminalTab).not.toHaveBeenCalled();
  });

  // Issue #149, first face (2026-12-01 14:45, 0.10.5): the tile of an
  // app-created worktree has no name, and the worktree's Pi announces the
  // room of its config name, not the folder's default room. The daemon looked
  // in the default room, found no stored ID and ran `pi --continue`.
  test("a tile without a name finds the stored ID under the room the folder's Pi announces", async () => {
    vi.mocked(roomForFolder).mockReturnValue("folder-room");
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["folder-room", STORED]));
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();
    const log = vi.fn();

    handleStartSession(s as any, {
      type: "start_session_request", id: "nameless", cwd: "/x",
    } as StartMsg, log);
    await flush();

    expect(roomForFolder).toHaveBeenCalledWith("/x");
    expect(roomIdFor).not.toHaveBeenCalled();
    expect(openTerminalTab).toHaveBeenCalledWith(
      "/x",
      `pi --session-id '${STORED}'`,
      { newWindow: true, sessionName: "folder-room" },
    );
    expect(s.sent).toEqual([{
      type: "start_session_result",
      in_reply_to: "nameless",
      ok: true,
      room_id: "folder-room",
      message: "Opened terminal — resuming the Pi session of this room.",
    }]);
    expect(log).toHaveBeenCalledWith(
      "start-session",
      `room=folder-room cwd=/x stored_id=yes command=pi --session-id '${STORED}' via=tmux ok`,
    );
  });

  test("a name the folder's Pi also uses starts as before", async () => {
    vi.mocked(roomForFolder).mockReturnValue("folder-room");
    vi.mocked(roomIdFor).mockReturnValue("folder-room");
    vi.mocked(openTerminalTab).mockResolvedValue(OK);

    handleStartSession(fakeSender() as any, {
      type: "start_session_request", id: "same-room", cwd: "/x", name: "worker",
    } as StartMsg);
    await flush();

    expect(openTerminalTab).toHaveBeenCalledWith("/x", "pi --continue", { newWindow: true, sessionName: "folder-room" });
  });

  // Issue #149, second face (2026-12-01 22:54, 0.10.6): the app keeps the
  // folder name for a worktree tile, so the request named "demo2_test" while
  // the Pi in the folder runs as "demo2". 0.10.6 refused that tile; the
  // tapped tile IS the room the Pi announces, so it must be started.
  test("a tile that carries the folder's name is started with the folder's stored session", async () => {
    vi.mocked(roomForFolder).mockReturnValue("folder-room");
    vi.mocked(roomIdFor).mockReturnValue("tile-room");
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["folder-room", STORED]));
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();
    const log = vi.fn();

    handleStartSession(s as any, {
      type: "start_session_request", id: "folder-name", cwd: "/x", name: "demo2_test",
    } as StartMsg, log);
    await flush();

    expect(openTerminalTab).toHaveBeenCalledWith(
      "/x",
      `pi --session-id '${STORED}'`,
      { newWindow: true, sessionName: "folder-room" },
    );
    expect(s.sent).toEqual([{
      type: "start_session_result",
      in_reply_to: "folder-name",
      ok: true,
      room_id: "folder-room",
      message: "Opened terminal — resuming the Pi session of this room.",
    }]);
    expect(log).toHaveBeenCalledWith(
      "start-session",
      `room=folder-room tile_room=tile-room cwd=/x stored_id=yes command=pi --session-id '${STORED}' via=tmux ok`,
    );
  });

  test("with no stored session anywhere the folder's latest session is continued", async () => {
    vi.mocked(roomForFolder).mockReturnValue("folder-room");
    vi.mocked(roomIdFor).mockReturnValue("tile-room");
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();
    const log = vi.fn();

    handleStartSession(s as any, {
      type: "start_session_request", id: "folder-name-2", cwd: "/x", name: "demo2_test",
    } as StartMsg, log);
    await flush();

    expect(openTerminalTab).toHaveBeenCalledWith("/x", "pi --continue", { newWindow: true, sessionName: "folder-room" });
    expect(s.sent[0]).toMatchObject({
      ok: true,
      room_id: "folder-room",
      message: "Opened terminal — continuing the latest Pi session in this folder.",
    });
    expect(log).toHaveBeenCalledWith(
      "start-session",
      "room=folder-room tile_room=tile-room cwd=/x stored_id=no command=pi --continue via=tmux ok",
    );
  });

  // Review of PR #150: a tile whose Pi ran under another name keeps its
  // stored session. That conversation is resumed; the Pi shows up in the
  // room the folder's Pi announces.
  test("a stored session of the room the tile names is preferred over the folder's", async () => {
    const tileSession = "01a20ff1-88bf-7598-94f4-7b4cd7de6638";
    vi.mocked(roomForFolder).mockReturnValue("folder-room");
    vi.mocked(roomIdFor).mockReturnValue("tile-room");
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["folder-room", STORED], ["tile-room", tileSession]));
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();

    handleStartSession(s as any, {
      type: "start_session_request", id: "stale-tile", cwd: "/x", name: "worker",
    } as StartMsg);
    await flush();

    expect(openTerminalTab).toHaveBeenCalledWith(
      "/x",
      `pi --session-id '${tileSession}'`,
      { newWindow: true, sessionName: "folder-room" },
    );
    expect(s.sent[0]).toMatchObject({ ok: true, room_id: "folder-room" });
  });

  test("AGY keeps the requested room: it announces none, the id only names the tmux session", async () => {
    vi.mocked(roomForFolder).mockReturnValue("folder-room");
    vi.mocked(roomIdFor).mockReturnValue("tile-room");
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();

    handleStartSession(s as any, {
      type: "start_session_request", id: "agy", cwd: "/x", name: "worker", agent: "agy",
    } as StartMsg);
    await flush();

    expect(roomForFolder).not.toHaveBeenCalled();
    expect(openTerminalTab).toHaveBeenCalledWith("/x", "remote-pi agy", expect.objectContaining({ sessionName: "tile-room" }));
    expect(s.sent[0]).toMatchObject({ ok: true, room_id: "tile-room" });
  });

  test("a launcher exception is logged and returned to the app", async () => {
    vi.mocked(openTerminalTab).mockRejectedValue(new Error("boom"));
    const s = fakeSender();
    const log = vi.fn();

    handleStartSession(s as any, {
      type: "start_session_request", id: "throws", cwd: "/x",
    } as StartMsg, log);
    await flush();

    expect(s.sent[0]).toMatchObject({ ok: false, room_id: "room-1", message: "boom" });
    expect(log).toHaveBeenCalledWith(
      "start-session failed",
      "room=room-1 cwd=/x stored_id=no command=pi --continue error=boom",
    );
  });

  // Issue #142, second face (2026-11-27 22:51): the `demo` tile's room held
  // the id of a conversation that was already running in Termux. The handler
  // started a second Pi on the same conversation file.
  test("a conversation that is already open elsewhere is refused; nothing is started", async () => {
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["room-1", STORED]));
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();
    const log = vi.fn();
    const livePeers = vi.fn(async () => [{ address: "/x@worker", cwd: "/x", name: "worker" }]);

    await handleStartSession(s as any, {
      type: "start_session_request", id: "already-open", cwd: "/x",
    } as StartMsg, log, { livePeers });
    await flush();

    expect(livePeers).toHaveBeenCalledTimes(1);
    expect(openTerminalTab).not.toHaveBeenCalled();
    expect(s.sent).toEqual([{
      type: "start_session_result",
      in_reply_to: "already-open",
      ok: false,
      room_id: "room-1",
      message: expect.stringContaining("already open"),
    }]);
    expect(log).toHaveBeenCalledWith(
      "start-session refused",
      "cwd=/x live_in_folder=1 peer=/x@worker pruned=0",
    );
  });

  // Issue #142, first face (2026-11-27 22:42): the stored id's conversation
  // file had been deleted. The registry kept the dead id forever.
  test("a stored id with no transcript is pruned, and the folder's latest session is continued", async () => {
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["room-1", STORED]));
    vi.mocked(sessionFileExists).mockReturnValue(false);
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();
    const log = vi.fn();

    await handleStartSession(s as any, {
      type: "start_session_request", id: "dead-id", cwd: "/x",
    } as StartMsg, log);
    await flush();

    expect(clearSessionIds).toHaveBeenCalledWith(["room-1"]);
    expect(openTerminalTab).toHaveBeenCalledWith("/x", "pi --continue", { newWindow: true, sessionName: "room-1" });
    expect(s.sent[0]).toMatchObject({
      ok: true,
      message: "Opened terminal — continuing the latest Pi session in this folder.",
    });
    expect(log).toHaveBeenCalledWith("registry-pruned", "room=room-1 reason=no-file");
  });

  test("a live session keeps an id that has no transcript yet", async () => {
    // Opened but never messaged, then still running: no file, but not dead.
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["room-1", STORED]));
    vi.mocked(sessionFileExists).mockReturnValue(false);
    const log = vi.fn();
    // roomIdFor is mocked to one value for every room, so the live Pi shares
    // "room-1": this start is the live conversation itself.
    const livePeers = async () => [{ address: "/x@worker", cwd: "/x", name: "worker" }];

    await handleStartSession(fakeSender() as any, {
      type: "start_session_request", id: "fresh-live", cwd: "/x",
    } as StartMsg, log, { livePeers });
    await flush();

    expect(clearSessionIds).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalledWith("registry-pruned", expect.anything());
  });

  test("a roster lookup that fails skips pruning and refuses the start (M1)", async () => {
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["room-1", STORED]));
    vi.mocked(sessionFileExists).mockReturnValue(false);
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();
    const log = vi.fn();
    const livePeers = vi.fn(async () => {
      throw new Error("broker down");
    });

    await handleStartSession(s as any, {
      type: "start_session_request", id: "broker-down", cwd: "/x",
    } as StartMsg, log, { livePeers });
    await flush();

    expect(clearSessionIds).not.toHaveBeenCalled();
    expect(openTerminalTab).not.toHaveBeenCalled();
    expect(s.sent[0]).toMatchObject({
      type: "start_session_result",
      in_reply_to: "broker-down",
      ok: false,
      message: expect.stringContaining("local mesh unavailable"),
    });
    expect(log).toHaveBeenCalledWith("live-peers", "lookup-failed error=broker down");
  });

  test("an unavailable mesh node (livePeers returns null) skips pruning and refuses the start (M1)", async () => {
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["room-1", STORED]));
    vi.mocked(sessionFileExists).mockReturnValue(false);
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();
    const log = vi.fn();
    const livePeers = vi.fn(async () => null);

    await handleStartSession(s as any, {
      type: "start_session_request", id: "no-mesh", cwd: "/x",
    } as StartMsg, log, { livePeers });
    await flush();

    expect(clearSessionIds).not.toHaveBeenCalled();
    expect(openTerminalTab).not.toHaveBeenCalled();
    expect(s.sent[0]).toMatchObject({
      ok: false,
      message: expect.stringContaining("local mesh unavailable"),
    });
    expect(log).toHaveBeenCalledWith("live-peers", "mesh-unavailable");
  });

  test("a refusal logs live_in_folder scoped to cwd rather than host-wide (L3)", async () => {
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["room-1", STORED]));
    const s = fakeSender();
    const log = vi.fn();
    const livePeers = vi.fn(async () => [
      { address: "/x@worker", cwd: "/x", name: "worker" },
      { address: "/other@a", cwd: "/other", name: "a" },
      { address: "/other@b", cwd: "/other", name: "b" },
    ]);

    await handleStartSession(s as any, {
      type: "start_session_request", id: "scoped-count", cwd: "/x",
    } as StartMsg, log, { livePeers });
    await flush();

    expect(log).toHaveBeenCalledWith(
      "start-session refused",
      "cwd=/x live_in_folder=1 peer=/x@worker pruned=0",
    );
  });

  test("a stored sessionId containing a quote falls back to --continue safely (L4)", async () => {
    vi.mocked(readRoomsRegistry).mockReturnValue(registryWith(["room-1", "bad'id;rm -rf"]));
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();
    const log = vi.fn();

    await handleStartSession(s as any, {
      type: "start_session_request", id: "unsafe-id", cwd: "/x",
    } as StartMsg, log);
    await flush();

    expect(openTerminalTab).toHaveBeenCalledWith("/x", "pi --continue", { newWindow: true, sessionName: "room-1" });
    expect(s.sent[0]).toMatchObject({
      ok: true,
      message: "Opened terminal — continuing the latest Pi session in this folder.",
    });
    expect(log).toHaveBeenCalledWith("unsafe-session-id", "room=room-1 fallback=continue");
  });

  test("AGY holds no Pi conversation, so it is not guarded", async () => {
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const livePeers = vi.fn(async () => [{ address: "/x@worker", cwd: "/x", name: "worker" }]);

    await handleStartSession(fakeSender() as any, {
      type: "start_session_request", id: "agy", cwd: "/x", agent: "agy",
    } as StartMsg, () => {}, { livePeers });
    await flush();

    expect(livePeers).not.toHaveBeenCalled();
    expect(openTerminalTab).toHaveBeenCalledTimes(1);
  });
});
