# Grok Build: mesh messages reach an idle session

Grok Build (`grok`) is a mesh peer through the `remote-pi-mesh` MCP server,
like AGY and Claude Code. Until now a message to an **idle** Grok TUI stayed
unread until the user typed something. This page explains why, what was
built, how it was measured, and what is still open.

Applies to `grok 2.0.31` on Windows (measured 2027-01-01). Paths below are
relative to `pi-extension/`.

---

## 1. The problem

An MCP host reads its inbox only when the model calls `get_messages`, and the
model runs only in a turn. A message that arrives while the TUI sits idle
therefore waits forever:

- The mesh server hands the message to its in-memory inbox and writes the
  inbox state file (`src/mcp/inbox_state.ts`).
- Nothing tells Grok to start a turn. The MCP notification
  `notifications/claude/channel` that the server sends is a Claude Code
  feature; Grok ignores it.

The owner's TUI showed exactly this on 2027-01-01: one message from
`schach@schach` sat unread for 30 minutes in
`~/.pi/piper/sessions/local/inbox/`.

---

## 2. How the AGY nudge works (for comparison)

AGY has two mechanisms, both in this repo:

- **Lifecycle hooks** (`agy-plugin/scripts/mesh_hook.mjs`). AGY runs the hook
  on `SessionStart`, `PreInvocation` and `Stop`. The hook reads the inbox state
  file, records the turn state (`busy` / `idle`) in the conversation registry
  (`~/.pi/piper/sessions/local/conversations/`), injects an ephemeral nudge
  with sender and preview at each tool boundary (PR #177), and answers `Stop`
  with `decision: "continue"` while messages are unread (PR #176).
- **Idle wake** (`src/session/agy_wake.ts`, called from
  `scheduleAgyWake()` in `src/mcp/mesh_server.ts`). 300 ms after a message
  lands, `attemptWakeForInbox()` picks a channel:
  `agentapi send-message` when Antigravity Hub runs the session, otherwise
  **keystroke injection** into the TUI's console
  (`agy-plugin/scripts/console_wake.ps1`: `AttachConsole`, then
  `WriteConsoleInputW` on `CONIN$`). The typed line is
  `[remote-pi mesh] N unread mesh message(s) arrived. Call get_messages …`,
  followed by Enter. That starts a turn; the model reads and answers.

The keystroke path is what the `agy` CLI uses. It is the model for Grok.

---

## 3. Grok's interfaces, checked

| Interface | What it does | Usable as a trigger? |
|---|---|---|
| `grok --prompt-file`, `grok -p` | One-shot headless turn, then exit | No. Not a session that idles. |
| `grok agent stdio` / `serve` / `headless` | ACP agent for IDEs and SDKs; headless dials out to the Grok WebSocket relay | No. Starts its own sessions, cannot reach the TUI's session. |
| `grok agent leader`, `--leader` | Several clients share one backend; on the daemon route a second client can start a turn in a session (`remote-turn-<id>` in the pager) | In principle yes, but only in leader mode, which the TUI does not use by default (`grok leader list`: none). Not pursued. |
| `grok cloud send` | Sends a session or prompt to a **cloud** agent | No. Cloud only. |
| `grok persist` | Sessions that survive terminal disconnects | No. Linux/macOS tmux only, no message API. |
| `grok automations` | Declarative YAML for cloud automations | No. Cloud, event triggers there. |
| Hooks (`~/.grok/hooks/*.json`, `.grok/hooks/`) | `Stop` can block the stop and feed a reason to the model; `PreToolUse` / `PostToolUse` add `additionalContext`; `Notification` (`idle_prompt`) observes | Only **inside** a turn. No hook starts one. See section 7 for the busy case. |
| Scheduler (`scheduler_create`, `/loop`) | Fires a prompt every N seconds | No. Minimum interval 60 s, and every fire is a model turn (polling with cost). |
| Background tasks | Completion of a command, subagent or `monitor` wakes the agent | Only if the model started the task itself. Needs a prompt to set up. |
| MCP notifications | Server to client push | Grok acts on none that start a turn. |

What Grok lacks is an equivalent of `agentapi send-message`: a documented way
for another process to submit a prompt to a **running** TUI session on the
shell route. Section 9 holds the issue draft.

---

## 4. What was built

### 4.1 Terminal wake for Grok hosts

The wake already existed for AGY. It is now enabled for a mesh server that
runs with `REMOTE_PI_MCP_HOST=grok`:

- `src/session/agy_wake.ts`: new dep `canTerminalWake` (defaults to
  `isAgyHost`). The two gates that returned `no_wake_channel` for non-AGY
  hosts read it.
- `src/mcp/mesh_server.ts`: `terminalWakeHost()` is `isAgyMcpHost() ||
  isGrokMcpHost()`; `scheduleAgyWake()` and `readHostTurnState()` use it.

### 4.2 Finding the TUI process

`console_wake.ps1` types into the console of a PID. For AGY that is
`process.ppid`. **Not for Grok:** Grok runs the MCP server two processes below
the TUI, and the node in between has a hidden console of its own:

```
grok.exe (TUI, user's console)
└─ node.exe  (~/.grok/runtime/<hash>/node/bin/node.exe, hidden console)
   └─ node.exe mesh_server.js     ← process.ppid is the node above
```

Typing into that hidden console "succeeds" and reaches nobody.
`src/session/grok_host.ts` therefore walks the ancestor chain from
`process.ppid` (one PowerShell `Get-CimInstance` run on Windows, `ps`
elsewhere) until a process named `grok` / `grok.exe` / `gork` / `gork.exe`
appears. The result is cached per process; a miss is looked up again after
30 s, because a TUI registers a moment after it starts. Every miss is logged
to the server's stderr (so the line repeats at each retry while messages
wait).

**Headless runs are excluded.** `grok -p` shares its caller's console, and keys
typed there would outlive the run and land in that shell. The found process
must also be the interactive session Grok registered in
`~/.grok/active_sessions.json` (`cli.session_registry`; headless runs do not
register). A bare PID match is not enough, since Windows recycles PIDs (a
stale entry with the PID of a killed TUI was observed). The entry must also
pass two checks:

- **Start time:** the process must have started no later than the entry's
  `opened_at` (1 s slack). A recycled PID started after the dead TUI
  registered.
- **Folder:** the entry's `cwd` must be the mesh server's cwd.

If neither can be checked, the match is refused. Otherwise there is no wake
channel, and the server says so on stderr (once per lookup).

The TUI PID is also written as `ppid` into the inbox state file, so a
lifecycle hook's conversation record (`hostPid` = the TUI) matches it, as for
AGY.

### 4.3 Restart handover: unread messages survive Grok's MCP restart

Measured: **Grok restarts a session's MCP servers when the session's first
turn starts** (daemon route, `hosted_mcp_routing`). The mesh server's inbox is
in memory, so a message that arrived before that first turn was lost exactly
when the wake turn began (first test run: the model found an empty inbox).

- **The record.** `writeInboxState` stores the unread messages as `pending`
  next to the bounded `preview` (`src/mcp/inbox_state.ts`), capped: at most
  20 messages in arrival order, and a body over 2 KB is replaced by a note
  asking the sender to resend. It also stores `wokenKey`, the cold-start
  wake the server already performed for that unread state.
- **Shutdown.** `shutdown()` keeps the state file when messages are unread.
- **Recovery before the broker connect.** `recoverUnreadFromPreviousServer()`
  runs right after the folder lock, before the node is created or connected.
  The file carries a dead PID, and every dead-PID pruner deletes such files
  on sight: another host's wake path, an AGY hook or sidecar, including those
  of an older remote-pi build on the same machine. Node start, lock and
  broker connect take seconds; the handover must not wait for them.
- **Same host only.** The messages are re-queued only when the same host PID
  (same TUI) brings up the successor. `wokenKey` is taken over with them, so
  a wake that happened is not repeated. A wake that failed or never ran left
  it null, and the successor wakes as usual. Any other leftover file of that
  name is dropped and removed, as before.
- **Pruners spare a handover in flight.** `readUnreadInboxStates`, the AGY
  hook (`mesh_hook.mjs`) and the sidecar (`watcher.mjs`) leave a dead-PID
  record alone while it holds pending messages and is younger than 10
  minutes (`HANDOVER_TTL_MS`). After that it is stale like any other.
- **ANTIGRAVITY variables no longer matter.** `ANTIGRAVITY_LS_ADDRESS` or
  `ANTIGRAVITY_AGENTAPI_EXE` in the environment (a Grok TUI started from an
  Antigravity Hub shell) used to switch the wake off; `agentapi` is now used
  only for AGY hosts.

---

## 5. Measured results

Rig: a second Grok TUI in a hidden console in `%TEMP%\gt-live`, with a
project `.grok/config.toml` that points `remote-pi-mesh` at the worktree
`dist/`. The Pi peer (`remote_pi_work_grok-trigger@remote_pi`) sent with
`agent_send`; Grok had to answer with `agent_send` and `re`.

| Run | State of the TUI | Send (UTC) | Wake prompt enqueued | Reply received | Result |
|---|---|---|---|---|---|
| 1 | fresh session, no turn yet | 12:13:46.0 | 12:13:50.1 (+4.1 s) | none | Message lost in Grok's MCP restart. Fixed by 4.3. |
| 2 | session after one turn | 12:14:57.0 | 12:15:02.5 (+5.6 s) | 12:15:16 (+19 s) | `GROK-WAKE-OK-2` |
| 3 | fresh session, with 4.3 | 12:19:33.8 | 12:19:38.9 (+5.1 s) | 12:19:51 (+18 s) | `GROK-WAKE-OK-3`; server restarted at the turn, message recovered |
| 4 | busy (mid-turn, `sleep 20`) | 12:20:44 | 12:20:48.4 (+4.4 s) | 12:21:03 (+19 s) | `GROK-WAKE-OK-4`; typed mid-turn, Grok queued it as a follow-up |

Criteria from the brief:

- **Under 10 s to the model call:** yes, 4 to 6 s. Budget: 300 ms fallback
  delay, 1.5 s cold-start grace, about 1 s for the ancestor query (PowerShell),
  about 1 s for `console_wake.ps1`.
- **No user input:** yes. The TUI was idle and untouched.
- **No model polling:** yes. The model runs only when a message exists.
- **Idempotent:** one prompt per unread state. A second message within the
  4 s cooldown is read by the same turn; no double injection was observed.
- **Return channel:** yes. Grok called `agent_send` from the woken turn and the
  reply arrived correlated with `re`.

The owner's TUI (pid 30584) was not touched during the tests.

---

## 6. Test recipe

Requirements: Windows, Grok signed in, a local mesh broker (any Pi session).

1. **Test folder.** Create `%TEMP%\gt-live\.grok\config.toml` with the server
   from `~/.grok/config.toml`, but `args` pointing at the `dist/mcp/mesh_server.js`
   you want to test, and `REMOTE_PI_MCP_NAME = "grok-test"`.
2. **Check the config loads:** `GROK_FOLDER_TRUST=0 grok inspect` in that folder
   must list `remote-pi-mesh (stdio)  project config`.
3. **Start the TUI in a hidden console** (keeps the desktop free):
   `Start-Process grok.exe -WorkingDirectory <folder> -WindowStyle Hidden -PassThru`
   with `$env:GROK_FOLDER_TRUST = '0'` set first. Note the PID.
4. **Wait for the peer.** `list_peers` shows `<folder>@grok-test` after a few
   seconds; `~/.grok/active_sessions.json` lists the PID.
5. **Send** with `agent_send` to that address. Ask for an `agent_send` reply
   with `re`.
6. **Read the answer** with `mesh_inbox take`. Expect it 15 to 25 s after the
   send; the model call starts after 4 to 6 s.
7. **Optional, watch the screen:** attach to the hidden console and
   `ReadConsoleOutputCharacterW` on `CONOUT$` (no input is consumed).
8. **Clean up:** `taskkill /F /T /PID <pid>` for the test TUI only. Never the
   owner's. Remove the folder and any
   `~/.pi/piper/sessions/local/inbox/*.json` that names the test folder.

Grok does not pipe the mesh server's stderr into `~/.grok/logs/mcp/*.stderr.log`
(the file stays empty). To debug, read the inbox state file:
`pending`, `unreadCount` and `ppid` (= TUI PID) tell what the server saw.

The restart handover has an automated rig that needs no Grok at all:
`src/mcp/mesh_server.handover.test.ts` runs the built server over stdio in an
isolated `REMOTE_PI_HOME` and checks the re-queue, the drop, the take-over
before the broker connect under a dead-PID pruner, the shutdown keep and
remove, and the Grok host without a TUI.

---

## 7. What is not covered

- **Busy sessions cost one extra turn.** Without Grok hooks there is no
  conversation record, so a message in mid-turn takes the cold-start path: the
  wake line is typed, Grok queues it as a follow-up, and the follow-up turn
  reads the inbox. It works (run 4) but the model is called once more than
  with AGY's `Stop` continuation.
- **The busy case depends on `follow_up_behavior`.** The default
  `[ui].follow_up_behavior = "queue"` runs the typed line after the current
  turn. With `"interrupt"` the same keystrokes cancel the running turn and
  send the wake line at once (Grok's cancel-and-send), so a mid-turn message
  would cut the user's turn short. Keep the default while the wake is on.
- **Handover window and TTL.** The restart handover relies on the state file
  surviving from the old server's shutdown to the successor's lock, now a few
  milliseconds apart. A pruner that does not know the sparing rule and runs
  exactly in that window (an older build's AGY hook) can still delete it;
  the 10-minute TTL bounds how long a spared record with message bodies
  stays on disk after a host died without a successor.
- **PID recycling is checked, not proven.** The registry match uses the
  process start time and the folder. A TUI started within one second of a
  dead TUI's registration and handed its PID would pass; that is not a
  realistic sequence, but it is the slack the check allows.
- **Grok hooks for parity with AGY** are designed but not implemented:
  - `UserPromptSubmit`, `PreToolUse`, `PostToolUse` → record `busy` (as
    `SessionStart` / `PreInvocation` do for AGY).
  - `Stop` with `reason == "end_turn"` and unread messages →
    `{"decision": "block", "reason": "<nudge>"}`, else record `idle`.
  - `StopFailure`, `StopCancelled`, `Notification` matcher `idle_prompt`,
    `SessionEnd` → record `idle` / remove the record.
  - `PostToolUse` → `hookSpecificOutput.additionalContext` with the sender and
    preview lines (the PR #177 nudge).
  The AGY hook script `mesh_hook.mjs` already holds the logic; a thin adapter
  can map Grok's camelCase input and output onto it.
- **Windows console only in practice.** The POSIX branch of `wakeAgyTerminal`
  needs tmux (`TMUX_PANE`); untested with Grok.
- **Dialogs.** Keys are typed whatever the TUI shows. `console_wake.ps1`
  refuses when the input buffer is not empty (`busy_input`, exit 20), but an
  open picker or prompt could receive the line. With
  `[ui] permission_mode = "always-approve"` there are no permission prompts.
- **Presence.** Without hooks the peer reports no `busy` state; `agent_send`
  answers "busy state unknown" for a Grok TUI.
- **The daemon route.** With `--leader` a second ACP client could start a turn
  in the TUI's session without keystrokes. That changes how the owner starts
  Grok and how MCP servers load, so it was not tried.

---

## 8. Issue draft for Grok Build

> **Title:** Shell-route TUI: let another local process submit a prompt to a
> running session
>
> **Problem.** A local integration (an MCP server that receives messages from
> other agents) needs to start a turn in an already running interactive
> `grok` session without user input. Hooks fire only inside a turn, the
> scheduler's minimum interval is 60 s and costs a model turn per fire, and
> `grok agent stdio` / `serve` cannot reach the TUI's session.
>
> **Request.** One of:
> 1. A CLI command such as `grok session send --pid <tui-pid> "<prompt>"`
>    (or by `session_id` from `active_sessions.json`) that enqueues a prompt in
>    the named live session, as the daemon route already allows for a second
>    client.
> 2. A documented MCP notification (server → client) that starts a turn, or a
>    hook output that submits a prompt.
> 3. A `Stop`-side wait: a `Notification` hook that can return a prompt when a
>    file it watches changes.
>
> **Workaround in use.** `WriteConsoleInputW` into the TUI's console
> (`AttachConsole` + `CONIN$`). It works but types into whatever dialog is
> open, and the session's MCP servers restart on the first turn, which drops
> in-memory state.

---

## 9. Files

- `src/session/grok_host.ts` (new): `isGrokMcpHost`, `findGrokTuiPid`,
  `matchRegisteredGrokSession`, `readGrokActiveSessions`,
  `createAncestorQuery`.
- `src/session/agy_wake.ts`: `canTerminalWake`; `agentapi` only for AGY hosts.
- `src/mcp/mesh_server.ts`: `terminalWakeHost()`, `hostTuiPid()`,
  `persistInboxSidecar()`, `recoverUnreadFromPreviousServer()` (before the
  broker connect), shutdown keeps unread state.
- `src/mcp/inbox_state.ts`: bounded `pending` and `wokenKey` in the state
  record, `readInboxHandoff()`, `shouldSpareDeadInboxRecord()`,
  `MeshInbox.pending()`.
- `agy-plugin/scripts/mesh_hook.mjs`, `agy-plugin/sidecars/mesh-watcher/watcher.mjs`:
  spare a handover record younger than 10 minutes.
- Tests: `grok_host.test.ts`, `agy_wake.test.ts`, `inbox_state.test.ts`, and
  `mesh_server.handover.test.ts` (the built server over stdio: re-queue,
  drop, take-over-before-connect under a pruner, shutdown keep/remove, Grok
  without TUI).
