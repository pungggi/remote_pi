/**
 * Plan/124 — device-daemon handler for `start_session_request`.
 *
 * Brings an OFFLINE session back to life in its OWN cwd (no new worktree, no
 * pin). Plan/152 prefers an exact interactive resume: when the room registry
 * has the Pi session ID, open a NEW VISIBLE terminal window running
 * `pi --session-id <id>` (a background MRU tab is not sufficient). The id is
 * opened or created: a session that was only opened has no file yet, and a
 * deleted one has none either, so `pi --session <id>` would exit at once and
 * take the terminal with it (issue #142).
 *
 * Rooms with no stored ID open the SAME kind of visible terminal with
 * `pi --continue`, preserving the cwd's most-recent conversation without
 * a hidden RPC process.
 *
 * Issue #149 — the room is the one a Pi started in `cwd` announces
 * (`roomForFolder`): the tmux session is named after it and the reply carries
 * it, so the started Pi re-announces that room and the tile flips live. The
 * request's name is the name the app keeps for the tile, which need not be
 * the Pi's (a worktree tile keeps the folder name, 2026-12-01). It only
 * decides which stored session is preferred: the tile's own when the room it
 * names has one, else the folder room's; with none the folder's latest
 * session is continued.
 *
 * Issue #142 — before anything opens, `guardStart` prunes stored ids that
 * point at nothing and refuses a second writer: a conversation that is
 * already open elsewhere on this device is not started again. The local mesh
 * says which Pi is live in which folder (see [StartSessionDeps]).
 *
 * Plan/173 — the request may name another agent and a one-session model.
 * `agent: "agy"` starts `remote-pi agy` in the folder instead: AGY has no
 * stored session to resume here, so it always starts fresh, and its chat is
 * not shown in the app (by decision). The reply's `room_id` stays the folder's
 * room id: on a Termux host it names the tmux session the user attaches to.
 *
 * Both agents use the platform launcher from open_terminal: Windows Terminal
 * on Windows (plan/124/152), a detached tmux session named after the room on
 * a Termux host (plan/173). Other platforms currently report unsupported.
 *
 * Always replies (never hangs the action channel).
 */
import type { AgentResume, AgentCommandInput } from "./launch.js";
import { buildAgentCommand, isSafeSessionId } from "./launch.js";
import type { ClientMessage } from "../protocol/types.js";
import type { ActionReplySender } from "./handlers.js";
import { remoteCwdAllowed } from "./cwd_policy.js";
import { roomIdFor, roomIdForCwd } from "../rooms.js";
import { clearSessionIds, readRoomsRegistry } from "../session/rooms_registry.js";
import { sessionFileExists } from "../session/file_index.js";
import { guardStart, type LivePeer } from "./start_guard.js";
import {
  AGY_TMUX_SIZE,
  openTerminalTab,
  readStartSelection,
  roomForFolder,
  startModelProblem,
} from "./open_terminal.js";

type StartSessionRequestMsg = Extract<
  ClientMessage,
  { type: "start_session_request" }
>;

/**
 * Issue #149 — one durable line per start, written to the log of the session
 * that handles the request (`~/.pi/piper/ext-<room>.log`; the device daemon's
 * on a phone): room, folder, command and the launcher's result, on failure
 * too. The 2026-12-01 start on the owner's phone left no trace at all.
 */
export type StartSessionLog = (event: string, detail?: string) => void;

/**
 * Issue #142 — what the handler needs from its host for the second-writer
 * check. Everything is optional so tests and older callers stay source
 * compatible; the defaults are the real ones.
 */
export interface StartSessionDeps {
  /** The local roster from the broker (`liveLocalPeers` in main). Returning
   *  `null` or throwing means the roster is unknown (mesh not joined / broker
   *  unreachable): skip pruning and refuse so we never strip live ids or open a
   *  second writer blindly. Omitting `livePeers` defaults to `[]` for callers
   *  and tests without a broker. */
  livePeers?: () => Promise<LivePeer[] | null>;
  fileExists?: (cwd: string, sessionId: string) => boolean;
  clearSessionIds?: (roomIds: string[]) => string[];
}

export async function handleStartSession(
  sender: ActionReplySender,
  msg: StartSessionRequestMsg,
  log: StartSessionLog = () => {},
  deps: StartSessionDeps = {},
): Promise<void> {
  // Plan/173 — a bad agent or model token is refused before the folder is
  // even looked at.
  const picked = readStartSelection(msg);
  if (!picked.ok) {
    sender.send({ type: "start_session_result", in_reply_to: msg.id, ok: false, message: picked.message });
    return;
  }
  const { selection } = picked;

  const cwd = msg.cwd?.trim();
  if (!cwd) {
    sender.send({
      type: "start_session_result",
      in_reply_to: msg.id,
      ok: false,
      message: "cwd is required",
    });
    return;
  }
  const name = msg.name?.trim() || undefined;
  // Security fix 2026-08 (M3) — the supervisor spawns `pi --mode rpc` at this
  // cwd; pi auto-loads .pi/ extensions from it. Restrict to project roots /
  // registered worktrees so a forged request can't spawn in attacker-chosen
  // directories.
  if (!remoteCwdAllowed(cwd)) {
    sender.send({
      type: "start_session_result",
      in_reply_to: msg.id,
      ok: false,
      message:
        `Remote session start is restricted to project roots — add '${cwd}' ` +
        "to projects.roots in ~/.pi/piper/config.json to allow it.",
    });
    return;
  }
  // Plan/173 — refuse a model the agent does not offer (AGY only; see
  // `startModelProblem`) before a terminal opens that would die on it.
  const problem = await startModelProblem(selection);
  if (problem) {
    sender.send({ type: "start_session_result", in_reply_to: msg.id, ok: false, message: problem });
    return;
  }

  // AGY announces no room: the reply's room id only names the tmux session.
  let roomId: string;
  let sessionId: string | undefined;
  // The room the request's name stood for, when it is not the folder's.
  let tileLabel = "";
  if (selection.agent === "agy") {
    roomId = roomIdFor(cwd, name);
  } else {
    // Issue #149 — a Pi started in `cwd` announces the folder's room (its
    // config name scopes it; worktree creation writes one). That room names
    // the tmux session and the reply. The request's name is the name the app
    // keeps for the tile, which need not be the Pi's: a worktree tile keeps
    // the folder name. So the name only decides which stored session is
    // preferred: the tile's own when the room it names has one, else the
    // folder room's.
    const tileRoom = name ? roomIdFor(cwd, name) : undefined;
    roomId = roomForFolder(cwd);
    if (tileRoom && tileRoom !== roomId) tileLabel = `tile_room=${tileRoom} `;

    // Issue #142 — never a second writer on one conversation, and no start
    // built on a stored id that points at nothing. When the roster is unknown
    // (mesh unavailable or broker lookup failed), skip pruning and refuse so
    // live rooms without a file yet are never stripped and no second writer starts.
    let live: LivePeer[] | null = [];
    if (deps.livePeers) {
      try {
        live = await deps.livePeers();
        if (live === null) log("live-peers", "mesh-unavailable");
      } catch (e) {
        live = null;
        log("live-peers", `lookup-failed error=${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (live === null) {
      log("start-session refused", `${tileLabel}cwd=${cwd} live=unknown pruned=0`);
      sender.send({
        type: "start_session_result",
        in_reply_to: msg.id,
        ok: false,
        room_id: roomId,
        message:
          "Could not verify whether this session is already open (local mesh unavailable). Try again.",
      });
      return;
    }
    const registry = readRoomsRegistry();
    const verdict = guardStart({
      cwd,
      idRooms: tileRoom && tileRoom !== roomId ? [tileRoom, roomId] : [roomId],
      registry,
      live,
      fileExists: deps.fileExists ?? sessionFileExists,
    });
    if (verdict.pruned.length > 0) {
      (deps.clearSessionIds ?? clearSessionIds)(verdict.pruned.map((p) => p.roomId));
      log(
        "registry-pruned",
        verdict.pruned
          .map((p) => `room=${p.roomId} reason=${p.reason}${p.keptBy ? ` kept_by=${p.keptBy}` : ""}`)
          .join(" "),
      );
    }
    if (!verdict.ok) {
      const folder = roomIdForCwd(cwd);
      const liveInFolder = live.filter((p) => roomIdForCwd(p.cwd) === folder).length;
      log(
        "start-session refused",
        `${tileLabel}cwd=${cwd} live_in_folder=${liveInFolder} peer=${verdict.peer} pruned=${verdict.pruned.length}`,
      );
      sender.send({
        type: "start_session_result",
        in_reply_to: msg.id,
        ok: false,
        room_id: roomId,
        message: verdict.message,
      });
      return;
    }
    if (verdict.storedId && !isSafeSessionId(verdict.storedId)) {
      log("unsafe-session-id", `room=${roomId} fallback=continue`);
      sessionId = undefined;
    } else {
      sessionId = verdict.storedId;
    }
  }
  let command: string;
  let successMessage: string;
  if (selection.agent === "agy") {
    command = buildAgentCommand({ agent: "agy", model: selection.model });
    successMessage =
      "Opened terminal — AGY is running in this folder. Its chat is not shown in the app; use the terminal.";
  } else {
    const resume: AgentResume = sessionId ? { kind: "session-id", id: sessionId } : { kind: "continue" };
    const input: AgentCommandInput = { agent: "pi", resume, model: selection.model };
    command = buildAgentCommand(input);
    successMessage = sessionId
      ? "Opened terminal — resuming the Pi session of this room."
      : "Opened terminal — continuing the latest Pi session in this folder.";
  }
  // `stored_id=no` is the start that found no session for the room (issue
  // #149): the line must show that without reading the command.
  const what = `room=${roomId} ${tileLabel}cwd=${cwd} stored_id=${sessionId ? "yes" : "no"} command=${command}`;
  void openTerminalTab(
    cwd,
    command,
    // Plan/173 — AGY draws into the detached tmux session before the first
    // attach, so it gets a canvas up front.
    selection.agent === "agy"
      ? { newWindow: true, sessionName: roomId, size: { ...AGY_TMUX_SIZE } }
      : { newWindow: true, sessionName: roomId },
  ).then(
    (outcome) => {
      log("start-session", `${what} via=${outcome.method} ${outcome.ok ? "ok" : `failed: ${outcome.message}`}`);
      sender.send({
        type: "start_session_result",
        in_reply_to: msg.id,
        ok: outcome.ok,
        room_id: roomId,
        message: outcome.ok ? successMessage : outcome.message,
      });
    },
    (e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      log("start-session failed", `${what} error=${message}`);
      sender.send({
        type: "start_session_result",
        in_reply_to: msg.id,
        ok: false,
        room_id: roomId,
        message,
      });
    },
  );
}
