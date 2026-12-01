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
 * (`roomForFolder`). The stored ID is looked up there and the tmux session is
 * named after it, so the started Pi re-announces that room and the tile
 * flips live. A tile that names a room the folder's Pi will not use is
 * served only through its stored session, resumed as before; with none it is
 * refused instead of a blind `pi --continue` that shows up on another tile.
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
import { buildAgentCommand } from "./launch.js";
import type { ClientMessage } from "../protocol/types.js";
import type { ActionReplySender } from "./handlers.js";
import { remoteCwdAllowed } from "./cwd_policy.js";
import { roomIdFor } from "../rooms.js";
import { readRoomsRegistry } from "../session/rooms_registry.js";
import {
  AGY_TMUX_SIZE,
  folderConfigName,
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

export async function handleStartSession(
  sender: ActionReplySender,
  msg: StartSessionRequestMsg,
  log: StartSessionLog = () => {},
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
  if (selection.agent === "agy") {
    roomId = roomIdFor(cwd, name);
  } else {
    // Issue #149 — a Pi in `cwd` uses the folder's config name (worktree
    // creation writes one), so a tile that sends no name must not fall back
    // to the folder's default room.
    const folderRoom = roomForFolder(cwd);
    roomId = name ? roomIdFor(cwd, name) : folderRoom;
    sessionId = readRoomsRegistry().get(roomId)?.sessionId?.trim();
    // A tile that names a room the folder's Pi will not use can only come
    // back through its stored session, which is resumed as before. Without
    // one the old path was a blind `pi --continue` that shows up elsewhere:
    // refuse it with a message instead of starting a second session.
    if (roomId !== folderRoom && !sessionId) {
      log("start-session refused", `room=${roomId} folder_room=${folderRoom} cwd=${cwd}`);
      // The name the folder's Pi really uses: its config name, else the
      // folder's default one.
      const configName = folderConfigName(cwd);
      sender.send({
        type: "start_session_result",
        in_reply_to: msg.id,
        ok: false,
        room_id: roomId,
        message:
          "Not started: the Pi in this folder runs as " +
          (configName ? `"${configName}"` : "the folder's default name") +
          " and would come online on that session's tile, not on this one.",
      });
      return;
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
  const what = `room=${roomId} cwd=${cwd} stored_id=${sessionId ? "yes" : "no"} command=${command}`;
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
