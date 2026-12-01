/**
 * Plan/124 + plan/152 — Start session always opens a visible terminal.
 * Stored IDs use `pi --session-id` (opened or created, issue #142); legacy
 * rooms use `pi --continue`.
 *
 * Issue #149 — the room is the one a Pi started in the folder announces, so
 * a tile without a name still finds the stored ID.
 */
import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("./cwd_policy.js", () => ({
  remoteCwdAllowed: vi.fn(() => true),
}));

vi.mock("../rooms.js", () => ({
  roomIdFor: vi.fn(() => "room-1"),
}));

vi.mock("../session/rooms_registry.js", () => ({
  readRoomsRegistry: vi.fn(() => new Map()),
}));

vi.mock("./open_terminal.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./open_terminal.js")>(),
  openTerminalTab: vi.fn(),
  roomForFolder: vi.fn(() => "room-1"),
  folderConfigName: vi.fn(() => undefined),
}));

import { handleStartSession } from "./start_session.js";
import { roomIdFor } from "../rooms.js";
import { readRoomsRegistry } from "../session/rooms_registry.js";
import { folderConfigName, openTerminalTab, roomForFolder } from "./open_terminal.js";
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

describe("handleStartSession visible terminal resume", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(roomIdFor).mockReset();
    vi.mocked(roomIdFor).mockReturnValue("room-1");
    vi.mocked(roomForFolder).mockReset();
    vi.mocked(roomForFolder).mockReturnValue("room-1");
    vi.mocked(folderConfigName).mockReset();
    vi.mocked(folderConfigName).mockReturnValue(undefined);
    vi.mocked(readRoomsRegistry).mockReturnValue(new Map());
    vi.mocked(openTerminalTab).mockReset();
  });

  test("stored ID opens a new visible terminal with pi --session-id", async () => {
    const sessionId = "123e4567-e89b-42d3-a456-426614174000";
    vi.mocked(readRoomsRegistry).mockReturnValue(new Map([
      ["room-1", { cwd: "/x", roomId: "room-1", lastSeenAt: 1, sessionId }],
    ]));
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
    vi.mocked(readRoomsRegistry).mockReturnValue(new Map([
      ["room-1", { cwd: "/x", roomId: "room-1", lastSeenAt: 1, sessionId }],
    ]));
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
    vi.mocked(readRoomsRegistry).mockReturnValue(new Map([
      ["room-1", { cwd: "/x", roomId: "room-1", lastSeenAt: 1, sessionId: "saved-id" }],
    ]));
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

  test("a custom name scopes the registry room and a blank name uses the folder's room", async () => {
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

  // Issue #149 — the 2026-12-01 start on the owner's phone. The tile of an
  // app-created worktree has no name, and the worktree's Pi announces the
  // room of its config name, not the folder's default room. The daemon looked
  // in the default room, found no stored ID and ran `pi --continue`.
  test("a tile without a name finds the stored ID under the room the folder's Pi announces", async () => {
    const sessionId = "01a22212-e81e-70d3-ad8d-f657d0ed74c5";
    vi.mocked(roomForFolder).mockReturnValue("folder-room");
    vi.mocked(readRoomsRegistry).mockReturnValue(new Map([
      ["folder-room", { cwd: "/x", roomId: "folder-room", lastSeenAt: 1, sessionId }],
    ]));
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
      `pi --session-id '${sessionId}'`,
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
      `room=folder-room cwd=/x stored_id=yes command=pi --session-id '${sessionId}' via=tmux ok`,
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

  test("a name the folder's Pi will not use is refused and nothing is started", async () => {
    vi.mocked(roomForFolder).mockReturnValue("folder-room");
    vi.mocked(roomIdFor).mockReturnValue("tile-room");
    vi.mocked(folderConfigName).mockReturnValue("folder");
    const s = fakeSender();
    const log = vi.fn();

    handleStartSession(s as any, {
      type: "start_session_request", id: "other-room", cwd: "/x", name: "worker",
    } as StartMsg, log);
    await flush();

    expect(openTerminalTab).not.toHaveBeenCalled();
    expect(s.sent).toEqual([{
      type: "start_session_result",
      in_reply_to: "other-room",
      ok: false,
      room_id: "tile-room",
      message:
        "Not started: the Pi in this folder runs as \"folder\" " +
        "and would come online on that session's tile, not on this one.",
    }]);
    expect(log).toHaveBeenCalledWith(
      "start-session refused",
      "room=tile-room folder_room=folder-room cwd=/x",
    );
  });

  // Review of PR #150: a tile whose Pi ran under another name keeps its
  // stored session. That conversation is resumed as before; the Pi shows up
  // under the folder's current name.
  test("a tile that names another room is still resumed through its stored session", async () => {
    const sessionId = "01a20ff1-88bf-7598-94f4-7b4cd7de6638";
    vi.mocked(roomForFolder).mockReturnValue("folder-room");
    vi.mocked(roomIdFor).mockReturnValue("tile-room");
    vi.mocked(readRoomsRegistry).mockReturnValue(new Map([
      ["tile-room", { cwd: "/x", roomId: "tile-room", lastSeenAt: 1, sessionId }],
    ]));
    vi.mocked(openTerminalTab).mockResolvedValue(OK);
    const s = fakeSender();
    const log = vi.fn();

    handleStartSession(s as any, {
      type: "start_session_request", id: "stale-tile", cwd: "/x", name: "worker",
    } as StartMsg, log);
    await flush();

    expect(openTerminalTab).toHaveBeenCalledWith(
      "/x",
      `pi --session-id '${sessionId}'`,
      { newWindow: true, sessionName: "tile-room" },
    );
    expect(s.sent).toEqual([{
      type: "start_session_result",
      in_reply_to: "stale-tile",
      ok: true,
      room_id: "tile-room",
      message: "Opened terminal — resuming the Pi session of this room.",
    }]);
    expect(log).toHaveBeenCalledWith(
      "start-session",
      `room=tile-room cwd=/x stored_id=yes command=pi --session-id '${sessionId}' via=tmux ok`,
    );
  });

  test("a refused start without a config name names the folder's default name", async () => {
    vi.mocked(roomForFolder).mockReturnValue("folder-room");
    vi.mocked(roomIdFor).mockReturnValue("tile-room");
    const s = fakeSender();

    handleStartSession(s as any, {
      type: "start_session_request", id: "other-room-2", cwd: "/x", name: "worker#2",
    } as StartMsg);
    await flush();

    expect(openTerminalTab).not.toHaveBeenCalled();
    expect(s.sent[0]).toMatchObject({
      ok: false,
      room_id: "tile-room",
      message:
        "Not started: the Pi in this folder runs as the folder's default name " +
        "and would come online on that session's tile, not on this one.",
    });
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
});
