/**
 * Issue #142 — the "Start session" guard, pure: prune stored ids that point
 * at nothing, then refuse a second writer on a live conversation.
 *
 * The 2026-11-27 incident on the owner's phone, replayed here: a `demo` tile
 * whose room carried the id of a conversation that was already running in
 * Termux. "Start session" opened a second Pi on the same conversation file.
 */
import { describe, expect, test } from "vitest";
import { roomIdFor } from "../rooms.js";
import { filterLocalPiPeers, guardStart, roomOfPeer, type LivePeer } from "./start_guard.js";
import type { RoomsRegistryEntry } from "../session/rooms_registry.js";

const FOLDER = "/home/user/source/demo";
const ELSEWHERE = "/home/user/source/other";
/** The live conversation (2026-11-27). */
const LIVE_ID = "01a20fd7-6d0c-732a-aec4-e2b8ce340b78";
const OLDER_ID = "01a22212-e81e-70d3-ad8d-f657d0ed74c5";
const GONE_ID = "01a20ff1-88bf-7598-94f4-7b4cd7de6638";

/** The rooms a Pi in FOLDER announces under these names. Not "demo": that
 *  is the folder's default agent name, which gives the legacy room instead. */
const workerRoom = roomIdFor(FOLDER, "worker");
const worker2Room = roomIdFor(FOLDER, "worker#2");
const folderRoom = roomIdFor(FOLDER);
const otherFolderRoom = roomIdFor(ELSEWHERE);

function entry(
  cwd: string,
  roomId: string,
  sessionId?: string,
  lastSeenAt = 1,
): [string, RoomsRegistryEntry] {
  return [roomId, { cwd, roomId, lastSeenAt, ...(sessionId ? { sessionId } : {}) }];
}

function peer(cwd: string, name: string): LivePeer {
  return { address: `${cwd}@${name}`, cwd, name };
}

/** The Pi already running in the folder (demo would be the default name). */
const worker = peer(FOLDER, "worker");

const allExist = (): boolean => true;
const files = (...ids: string[]) => (_cwd: string, id: string): boolean => ids.includes(id);

describe("guardStart: pruning", () => {
  test("nothing live and every id backed by a file: nothing is pruned", () => {
    const registry = new Map([entry(FOLDER, workerRoom, LIVE_ID), entry(FOLDER, folderRoom, OLDER_ID)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [workerRoom, folderRoom], registry, live: [], fileExists: allExist });
    expect(v).toEqual({ ok: true, pruned: [], storedId: LIVE_ID });
  });

  test("the tile's own id wins; an empty or missing room falls through to the folder's", () => {
    const registry = new Map([entry(FOLDER, folderRoom, OLDER_ID), entry(FOLDER, workerRoom, "")]);
    expect(guardStart({ cwd: FOLDER, idRooms: ["no-such-room", workerRoom, folderRoom], registry, live: [], fileExists: allExist }).storedId)
      .toBe(OLDER_ID);
  });

  test("a dead id is pruned from a room that is not live, and the start falls back", () => {
    // The room's conversation file was deleted: `pi --session <id>` died on it.
    const registry = new Map([entry(FOLDER, workerRoom, GONE_ID)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [workerRoom], registry, live: [], fileExists: files() });
    expect(v).toEqual({
      ok: true,
      pruned: [{ roomId: workerRoom, sessionId: GONE_ID, reason: "no-file" }],
      storedId: undefined,
    });
  });

  test("a LIVE room keeps an id that has no file yet (opened, never messaged)", () => {
    const registry = new Map([entry(FOLDER, workerRoom, LIVE_ID), entry(FOLDER, folderRoom, OLDER_ID)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [folderRoom], registry, live: [worker], fileExists: files(OLDER_ID) });
    expect(v.ok).toBe(true);
    expect(v.pruned).toEqual([]);
    expect(v.storedId).toBe(OLDER_ID);
  });

  test("the sweep is global: a dead id in another folder goes too", () => {
    const registry = new Map([entry(ELSEWHERE, otherFolderRoom, GONE_ID), entry(FOLDER, folderRoom, OLDER_ID)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [folderRoom], registry, live: [], fileExists: files(OLDER_ID) });
    expect(v.pruned).toEqual([{ roomId: otherFolderRoom, sessionId: GONE_ID, reason: "no-file" }]);
  });

  test("two rooms, one id, one of them live: the live owner keeps it", () => {
    // Second face of the incident: `demo#2` rewrote its entry to the live id.
    const registry = new Map([
      entry(FOLDER, workerRoom, LIVE_ID, 10),
      entry(FOLDER, worker2Room, LIVE_ID, 20), // newer, but the impostor
    ]);
    const v = guardStart({ cwd: FOLDER, idRooms: [folderRoom], registry, live: [worker], fileExists: allExist });
    expect(v.pruned).toEqual([{ roomId: worker2Room, sessionId: LIVE_ID, reason: "duplicate", keptBy: workerRoom }]);
  });

  test("two rooms, one id, nothing live: left alone, because either could be real", () => {
    const registry = new Map([entry(FOLDER, workerRoom, LIVE_ID), entry(FOLDER, worker2Room, LIVE_ID)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [folderRoom], registry, live: [], fileExists: allExist });
    expect(v.pruned).toEqual([]);
  });
});

describe("guardStart: second writer", () => {
  test("the conversation is already open in the folder: refused, the peer is named", () => {
    // First face, as it happens today: the tile's room IS the live session's room.
    const registry = new Map([entry(FOLDER, workerRoom, LIVE_ID)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [workerRoom], registry, live: [worker], fileExists: allExist });
    expect(v.ok).toBe(false);
    expect(v.pruned).toEqual([]);
    expect(v.peer).toBe(worker.address);
    expect(v.message).toContain("already open");
    // The message names the session the way the user knows it; the log keeps the address.
    expect(v.message).toContain("worker");
  });

  test("the incident: a tile whose room carries a duplicate of the live id is refused as 'already open'", () => {
    const tileRoom = roomIdFor(FOLDER, "old-tile");
    const registry = new Map([entry(FOLDER, tileRoom, LIVE_ID), entry(FOLDER, workerRoom, LIVE_ID, 50)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [tileRoom], registry, live: [worker], fileExists: allExist });
    expect(v.ok).toBe(false);
    if (v.ok) return;
    // The duplicate is pruned from the tile's room, and the refusal still
    // names the real cause rather than "cannot be told apart".
    expect(v.pruned).toEqual([{ roomId: tileRoom, sessionId: LIVE_ID, reason: "duplicate", keptBy: workerRoom }]);
    expect(v.message).toContain("already open");
  });

  test("`--continue` with a Pi live in the folder: refused, it could reopen that conversation", () => {
    const registry = new Map([entry(FOLDER, folderRoom)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [folderRoom], registry, live: [worker], fileExists: allExist });
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.peer).toBe(worker.address);
    expect(v.message).toContain("already running");
    expect(v.message).toContain("Continuing");
  });

  test("a live Pi whose room has no stored id: refused, the two cannot be told apart", () => {
    const registry = new Map([entry(FOLDER, folderRoom, OLDER_ID), entry(FOLDER, workerRoom)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [folderRoom], registry, live: [worker], fileExists: allExist });
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.message).toContain("cannot be told apart");
  });

  test("a live Pi with a different, known id is left alone", () => {
    const registry = new Map([entry(FOLDER, folderRoom, OLDER_ID), entry(FOLDER, workerRoom, LIVE_ID)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [folderRoom], registry, live: [worker], fileExists: allExist });
    expect(v).toEqual({ ok: true, pruned: [], storedId: OLDER_ID });
  });

  test("a Pi live in ANOTHER folder does not block the start", () => {
    const registry = new Map([entry(FOLDER, folderRoom, OLDER_ID)]);
    const v = guardStart({
      cwd: FOLDER,
      idRooms: [folderRoom],
      registry,
      live: [peer(ELSEWHERE, "other")],
      fileExists: allExist,
    });
    expect(v).toEqual({ ok: true, pruned: [], storedId: OLDER_ID });
  });

  test("a dead id is pruned even when the start is then refused: the next start is clean", () => {
    const registry = new Map([entry(FOLDER, folderRoom, GONE_ID)]);
    const v = guardStart({ cwd: FOLDER, idRooms: [folderRoom], registry, live: [worker], fileExists: files() });
    expect(v.ok).toBe(false);
    expect(v.pruned).toEqual([{ roomId: folderRoom, sessionId: GONE_ID, reason: "no-file" }]);
  });
});

describe("roomOfPeer", () => {
  test("is the room that Pi announces: roomIdFor of its folder and assigned name", () => {
    expect(roomOfPeer(worker)).toBe(workerRoom);
    // The folder's default agent name gives its legacy room.
    expect(roomOfPeer({ address: "x", cwd: FOLDER, name: "demo" })).toBe(folderRoom);
  });
});

describe("filterLocalPiPeers (review L2)", () => {
  test("keeps local non-mcp peers and excludes cross-pc and mcp peers", () => {
    expect(
      filterLocalPiPeers([
        { address: "/a@pi", cwd: "/a", name: "pi", kind: "interactive" },
        { address: "/a@w1", cwd: "/a", name: "w1", kind: "headless" },
        { address: "/a@legacy", cwd: "/a", name: "legacy" },
        { address: "/a@agy", cwd: "/a", name: "agy", kind: "mcp" },
        { pc: "laptop", address: "laptop:/a@pi", cwd: "/a", name: "pi", kind: "interactive" },
      ]),
    ).toEqual([
      { address: "/a@pi", cwd: "/a", name: "pi" },
      { address: "/a@w1", cwd: "/a", name: "w1" },
      { address: "/a@legacy", cwd: "/a", name: "legacy" },
    ]);
  });
});
