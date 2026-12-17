/**
 * Issue #142 — what "Start session" checks before it opens a terminal.
 *
 * The handler used to trust the stored session id in both directions. It
 * resumed an id whose conversation was gone (fixed in 0.10.5: `--session-id`
 * opens or creates), and it resumed a conversation that was already open
 * elsewhere. The second case put two Pi processes on one conversation file
 * and rewrote a second room's registry entry to the live id.
 *
 * This module is the decision, kept pure so it is unit-tested without a
 * broker, a relay or a terminal. Two steps, in this order:
 *
 * 1. **Prune** stored ids that point at nothing (hygiene, so the next start
 *    does not build on them). A room that is not live and whose folder holds
 *    no transcript for its id loses the id. Of two rooms sharing one id, only
 *    the live owner's entry keeps it; when neither is live nothing is
 *    changed, because which one is real cannot be told.
 * 2. **Refuse a second writer.** A live local Pi in the same folder is the
 *    same conversation when its room's stored id equals ours, and it may be
 *    when either id is unknown. In both cases the start is refused with a
 *    message. Only a live Pi with a known, different id is left alone.
 *
 * The local mesh reports each live Pi's folder and assigned name, not its
 * session id; the id comes from the rooms registry of that Pi's room.
 */
import { roomIdFor, roomIdForCwd } from "../rooms.js";
import type { PeerInfo } from "../session/broker.js";
import type { RoomsRegistryEntry } from "../session/rooms_registry.js";

/** Issue #142 / Plan/180 — keep local Pi peers only (`pc === undefined` and
 *  `kind !== "mcp"`). Cross-PC peers cannot hold a local conversation file, and
 *  MCP bridges (AGY / Claude) hold no Pi conversation. */
export function filterLocalPiPeers(infos: readonly PeerInfo[]): LivePeer[] {
  return infos
    .filter((p) => p.pc === undefined && p.kind !== "mcp")
    .map(({ address, cwd, name }) => ({ address, cwd, name }));
}

/** One live local Pi, as the broker reports it (plan/38). */
export interface LivePeer {
  /** Canonical mesh address, `<cwd>@<name>`: what the user sees in `list_peers`. */
  address: string;
  /** Working directory (realpath). */
  cwd: string;
  /** Assigned leaf name; carries `#N` on a same-folder collision. */
  name: string;
}

export interface StartGuardInput {
  /** Folder the session would start in (the request's cwd). */
  cwd: string;
  /** Rooms consulted for the stored id, most specific first (the tile's own,
   *  then the folder's). The first that still carries an id after pruning
   *  decides between `pi --session-id <id>` and `pi --continue`. */
  idRooms: string[];
  registry: Map<string, RoomsRegistryEntry>;
  /** Live local Pis. Cross-PC peers must not be passed: they cannot hold a
   *  conversation file on this device. */
  live: LivePeer[];
  /** Whether a transcript for `sessionId` exists under `cwd`. */
  fileExists: (cwd: string, sessionId: string) => boolean;
}

/** A stored id that was dropped, and why. For the log and the registry write. */
export interface PrunedId {
  roomId: string;
  sessionId: string;
  /** `no-file`: no transcript under the entry's folder and the room is not
   *  live. `duplicate`: another room is the live owner of this id. */
  reason: "no-file" | "duplicate";
  /** The room that keeps the id (duplicates only). */
  keptBy?: string;
}

export type StartGuardVerdict =
  | { ok: true; pruned: PrunedId[]; storedId: string | undefined }
  | { ok: false; pruned: PrunedId[]; message: string; peer: string };

/** The relay room a live Pi announces: `roomIdFor(realpath(cwd), assigned name)`. */
export function roomOfPeer(peer: LivePeer): string {
  return roomIdFor(peer.cwd, peer.name);
}

export function guardStart(input: StartGuardInput): StartGuardVerdict {
  const { cwd, registry, live, fileExists } = input;
  const liveRooms = new Set(live.map(roomOfPeer));

  // 1a. Dead ids, anywhere. A live room is spared: Pi writes the transcript
  // with the first message, so a session that was only opened has an id and
  // no file yet, and it must keep its id.
  const pruned: PrunedId[] = [];
  const cleared = new Set<string>();
  for (const [roomId, entry] of registry) {
    if (!entry.sessionId || liveRooms.has(roomId)) continue;
    if (!fileExists(entry.cwd, entry.sessionId)) {
      cleared.add(roomId);
      pruned.push({ roomId, sessionId: entry.sessionId, reason: "no-file" });
    }
  }

  // 1b. Duplicates among what is left.
  const roomsById = new Map<string, string[]>();
  for (const [roomId, entry] of registry) {
    if (!entry.sessionId || cleared.has(roomId)) continue;
    roomsById.set(entry.sessionId, [...(roomsById.get(entry.sessionId) ?? []), roomId]);
  }
  for (const [sessionId, roomIds] of roomsById) {
    if (roomIds.length < 2) continue;
    const owner = roomIds.find((r) => liveRooms.has(r));
    if (!owner) continue; // nothing live: cannot tell which entry is real
    for (const roomId of roomIds) {
      if (roomId === owner) continue;
      cleared.add(roomId);
      pruned.push({ roomId, sessionId, reason: "duplicate", keptBy: owner });
    }
  }

  // The registry as the start will see it.
  const idOf = (roomId: string): string | undefined =>
    cleared.has(roomId) ? undefined : registry.get(roomId)?.sessionId;
  // The first room that still carries an id decides; an empty one does not
  // count, exactly as before.
  const storedId = input.idRooms.map(idOf).find((id) => !!id);
  // What the request came for, before pruning. When the tile's room held a
  // duplicate of a live session's id (the 2026-11-27 incident), that id is
  // pruned from the tile's room first; the start is still an attempt to reopen
  // the live conversation, and must be refused as such.
  const requestedId = input.idRooms
    .map((roomId) => registry.get(roomId)?.sessionId)
    .find((id) => !!id);

  // 2. Second writer: live Pis in this folder.
  const folder = roomIdForCwd(cwd);
  const here = live.filter((p) => roomIdForCwd(p.cwd) === folder);
  if (here.length === 0) return { ok: true, pruned, storedId };

  // The same conversation, certainly: refused first, whatever pruning did to
  // the tile's own id.
  const open = here.find((p) => {
    const known = idOf(roomOfPeer(p));
    return !!known && (known === storedId || known === requestedId);
  });
  if (open) {
    return {
      ok: false,
      pruned,
      peer: open.address,
      message:
        `This conversation is already open on the device (${open.name}). ` +
        "Open that session instead of starting it again.",
    };
  }

  // No id to resume (`pi --continue`): the folder's latest conversation may
  // be the one that is live.
  const first = here[0]!;
  if (!storedId) {
    return {
      ok: false,
      pruned,
      peer: first.address,
      message:
        `A Pi is already running in this folder (${first.name}). Continuing here could ` +
        "reopen the same conversation, so it was not started. Open that session instead.",
    };
  }

  // An id to resume, but a live Pi whose own id is unknown: it may be this
  // one (it registered no id, or has not reached the relay yet).
  const unknown = here.find((p) => !idOf(roomOfPeer(p)));
  if (unknown) {
    return {
      ok: false,
      pruned,
      peer: unknown.address,
      message:
        `A Pi is already running in this folder (${unknown.name}), and this start cannot ` +
        "be told apart from it, so it was not started. Open that session instead.",
    };
  }

  // Every live Pi here holds a known, different conversation.
  return { ok: true, pruned, storedId };
}
