# Changelog

All notable changes to Remote Pi are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

For the canonical protocol specification, see [PROTOCOL.md](PROTOCOL.md).

---
## [Unreleased]

Entries that describe app, relay or extension work together stay here until
the app cuts a section of its own. The extension-only entries of the 0.10.0
and 0.10.1 releases moved to their sections on 2026-11-27.

### Added

- **Grok Build reads mesh messages while idle (pi-extension, MCP server)**.
  A `remote-pi-mesh` server started with `REMOTE_PI_MCP_HOST=grok` now wakes
  an idle Grok TUI the way the `agy` CLI is woken: 300 ms after a message
  lands, the wake line is typed into the TUI's console and the turn reads
  the inbox. Details and measurements: `docs/grok-trigger.md`.
  - **The TUI is not `process.ppid`.** Grok runs the server under a runtime
    node with a hidden console; the wake targets the `grok` process found by
    walking the ancestor chain (`grok_host.ts`).
  - **Headless runs stay untouched.** A `grok` process is woken only when it
    is the interactive session registered in
    `~/.grok/active_sessions.json`, and the entry's `opened_at` is not
    before the process start and its folder is the server's (Windows
    recycles PIDs, a bare PID match is not enough). Otherwise (`grok -p`,
    `grok agent …`) there is no wake channel, so keys never land in the
    caller's shell.
  - **`ANTIGRAVITY_*` in the environment no longer switches the wake off.**
    `agentapi` is used for AGY hosts only.
  - **Measured:** wake prompt in the TUI 4 to 6 s after `agent_send`; the
    reply arrives 18 to 19 s after the send (model time).
- **Start a spawned session at a thinking level (plan/191, pi-extension)**.
  `spawn_worktree` takes `thinking`: one of the 7 SDK levels (`off`, `minimal`,
  `low`, `medium`, `high`, `xhigh`, `max`), passed to the new Pi as the
  standard `--thinking` flag.
  - **Both spawn paths.** The visible terminal command and the headless
    worker under the supervisor get the same flag; a supervisor restart
    keeps it like the model.
  - **Valid without a model.** Pi clamps the level to the model it picks.
  - **Refused early.** An unknown level, or a level with `agent:'agy'` (AGY
    has no thinking flag), is refused before a worktree is created, so a
    level is never silently dropped. The supervisor checks the level again
    at its own entry, and both tools refuse AGY plus a level on the
    caller's side.
  - **On every surface.** The Pi tool, the MCP tool and the `$rp_control`
    envelope carry the field; a spawn without it is byte for byte the old
    request.
- **Attachments while a turn is running (plan/189, app part)**. Before, the
  paperclip was grey for the whole turn.
  - **The paperclip works while Working and Waiting.** The attachment waits
    in the composer as `Pending` and says how it will leave (steer or
    follow-up). The mode is decided when the user presses send, so a turn
    that ends while the picker is open makes it a normal message.
  - **Nothing is dropped.** An attachment the Pi has not accepted stays
    listed above the composer until it leaves. It goes out by itself when the
    relay is back, or as the first message after the turn when an older
    extension cannot follow up with it. When the Pi does not confirm or
    refuses it, the row says why and offers "send again" and "discard".
  - **A parked attachment survives an app kill.** It is kept in a new durable
    box, `parked_attachments`, with every image, and read back when its
    session opens. A send that was on the wire when the app died is still
    parked from its transcript row, which keeps the first image only.
  - **Stop gives an attachment back.** When the Pi takes back a follow-up on
    Stop, its attachment returns to the composer with the reason. Text that
    did not run goes back to the composer as well (`SharedTextInbox`,
    plan/104): never lost.
- **Start Pi or AGY with a model, and ask a device what it can start**
  (plan/173 A1+A2, pi-extension + app protocol). `open_terminal_request` and
  `start_session_request` take `agent` (`pi` | `agy`, default `pi`) and an
  optional `provider`/`model_id` for that one session; `list_models` takes
  `agent`; `device_info_request` reports host, startable agents and version.
  An unknown agent is refused, never read as Pi. The app carries the same
  validation (`safeModelToken`, `startModelProblem`) but does not call the
  new fields until stage A4.
- **Timestamps in the chat (plan/172)**: the transcript had no sense of
  time and mixed two clocks. Live frames carried no time, so the app
  stamped arrival on the phone's clock while replayed history used the
  Pi's; with drift, a reply could precede its question. A replayed
  `tool_request` carried the LLM reply's timestamp, not the execution
  start, so a queued parallel call showed minutes too early.
  - pi-extension: live `user_input`/`user_message`, `agent_chunk`,
    `tool_request` and `tool_result` frames carry `ts` (Pi clock).
    `tool_request` adds `reply_ts` (when the issuing LLM reply started),
    `tool_result` adds `duration_ms` (the SDK's wall time), which the
    history mapper replays too. Every field is optional, so an older app
    ignores them.
  - app: `ChatMessage.ts` reaches the widgets, and tool rows persist
    `reply_at` / `started_at` / `ended_at` / `duration_ms`. The echo's `ts`
    replaces the optimistic send time, so a transcript runs on one clock.
    Live and replayed rows derive the same window, and a live/replay
    merge never mixes clocks. User and assistant bubbles show
    `Tue 14:03:12` (Settings switch "Show message timestamps", on by
    default). The expanded tool card shows the invocation and then the
    run window + duration, one per line, with a live counter while running;
    the collapsed row is unchanged.
- **Ask notifications are heads-up (plan/171)**: pending-ask (plan/170)
  and waiting-for-input (plan/134) notifications now post on a new
  `action-required` channel with high importance, so Android shows a
  heads-up banner with sound. Before, every app notification was a silent
  shade entry on the `session-completion` channel (default importance),
  which is too quiet for "a session is blocked on you". Completion
  notifications stay informational on the old channel. The channel is new
  on purpose: Android freezes a channel's importance at creation.
- **Ask notifications for any session (plan/170)**: an `ask_user` in a
  session the phone was not viewing had no delivery path. The app keeps
  one connection and switches rooms, and only the `device` room (the
  Home/Projects home base) is always-on; the resume replay covered the
  open chat alone. Result: no sheet, no notification, and a chat that
  blocked until someone answered at the PC (evidence: a 6-hour wedge on
  2026-11-22/23).
  The asking session now emits a tiny hint instead of relying on the phone
  being attached:
  - `$rp_control {op:"ask_notice"}` travels over the machine-local mesh
    (plan/161) to the `device` daemon: best-effort, 5 s timeout, log-only
    failures. The ask itself never depends on the fanout.
  - The daemon broadcasts `pending_ask {room_id, flow_id, open, title?,
    question_count?}` in the device room, journal-stamped (plan/145), so
    a re-attaching phone catches up via `report_seq`.
  - The app raises a notification and an amber Home tile for the asking
    session. Tapping it opens the chat, where the real sheet still comes
    from that session's own `session_sync` replay (plan/100/129).
  Idempotent per `(room_id, flow_id)`; `open:false` clears the badge. The
  hint is never the source of truth.
- **Device daemon self-healing (plan/168)**: a wedged always-on daemon
  (alive process, stuck event loop) now recovers without human action,
  on three layers. The supervisor pipe-pings every RPC child every 30 s —
  2 missed pings → kill + respawn with `--continue` (conversation kept).
  New `daemon_control` action verb (`restart`/`status`) reaches the daemon
  when it is alive (acks, then crash-exits for the supervisor respawn) or,
  when room `device` is dark, the supervisor's keeper — which now holds
  that room control-only (never publishes meta, never shows as a session,
  yields to the real daemon; kill-switch `allow_remote_session_control:false`
  refuses both paths). The daemon refreshes its registry `lastSeenAt` every
  60 s tick (heartbeat), and the watchdog probes the supervisor with a real
  `{"op":"status"}` round-trip (3 fails → kill + restart) plus bounces the
  device child on stale `lastSeenAt` (>5 min, 10 min cooldown, child-only).
  App Projects screen: diagnosed errors (no relay vs daemon offline on
  <peer>), auto-repair ONCE after a 10 s grace → `restart` → wait ≤10 s for
  the re-announce → single `list_projects` retry, then a Retry restart
  button. Outage window for the incident class: hours → minutes (replays:
  ≈41 s ping bounce, ≈105 s wedged-supervisor restart).

- **Relay: a cross-PC unicast goes to the connection that owns the target**
  (issue #140, relay part). `pi_forward.rs` forwarded every cross-PC frame
  to every connection of the target key. The relay now remembers which local
  addresses a connection advertised in the `peers_update` frames it sent,
  and delivers `to = "<pc>:<address>"` only to the connections that advertise
  the address. When none does, every connection gets the frame, as before.
  Control envelopes between brokers are never narrowed. Rosters live in
  memory only: never logged, never persisted.
  - **Rollout**: relay first is safe. An old relay keeps the fan-out, and the
    extension has sent these rosters since plan/25 (`peers`) and plan/38
    (`peers_detailed`), so nothing changes there.
  - **With both halves in place** a unicast normally gets one answer, and
    the extension's 0.8 s wait only applies to a send that really ends as
    `denied`.
- **Relay: deterministic `rooms` snapshot ordering** (plan/164). `rooms_of` returned `HashMap::into_values()`, so the snapshot serialized in a different order on every call: the per-conn byte-identical dedup could never suppress `rooms_check` replies, the phone app saw every reply as "changed", and the resulting re-poll loop pushed ~60 full snapshots/s onto the same WebSocket that carries `agent_chunk` — starving response streaming. Snapshots are now sorted by `room_id`; regression test covers multi-room suppression (single-room tests could never catch the ordering bug). The firehose 10s window log now also attributes rooms traffic (`rooms_poll_top`, `rooms_sent_conn_top`, `rooms_sent_target_top`). Measured: 623 replies/10s → 3.

### Fixed

- **Unread mesh messages survive a restart of the MCP server (pi-extension)**.
  Grok restarts a session's MCP servers when the session's first turn
  starts, and the inbox is in memory: the message that triggered the wake
  was gone when the model read the inbox. The state file now carries the
  pending messages (bounded: 20, bodies over 2 KB become a resend note) and
  the wake key, `shutdown` keeps it while messages are unread, and the
  successor of the **same** host PID re-queues them (and takes over a wake
  that happened, so the running turn is not woken twice). A leftover file
  of another session of that name is removed as before.
  - **Taken over before the broker connect**, right after the folder lock:
    the file carries a dead PID, and dead-PID pruners (another host's wake
    path, an AGY hook or sidecar, also of an older build) delete such files
    on sight; node start, lock and connect take seconds.
  - **Pruners spare a handover in flight**: `readUnreadInboxStates`, the
    AGY hook and the sidecar leave a dead-PID record alone while it holds
    pending messages and is younger than 10 minutes.
- **Dialogs of other Pi extensions reach the phone (plan/190, app part)**. A
  plain confirm shows the question with `No` and `Yes`; the close button
  still cancels it. A multi-line prompt starts with its existing text.
  - **Needs remote-pi 0.10.20 or later on the computer.** With an older
    extension nothing changes, and `ask_user` cards work as before.
- **A cleaned-up offline session no longer stays or comes back as a second
  tile** (plans 148 and 158 regression, app part). `RoomInfo.copyWith`, `==`
  and `hashCode` ignored `keeper`. A room-meta update or a local rename on a
  keeper mirror (the sessions listed under "Unknown provider") turned it into
  a plain cached room, which `RoomEnded` then kept as a duplicate next to the
  live session.
  - **No resurrection**: `RoomEnded` now persists the removal of a keeper
    mirror, so a cold start no longer restores it.
  - **No re-add**: `deleteCachedRoom` also drops the room from the live set,
    so the next rooms snapshot cannot add it straight back.
  - **Needs remote-pi 0.10.19 or later on the computer** for the other half
    of the fix: the keeper releases the room before answering
    `forget_room_request`. With an older extension the tile can stay until
    the keeper's next sweep.

## [0.10.20] - 2026-12-23

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Added

- **Attachments while a turn is running (plan/189, pi-extension part)**. The
  phone could not attach an image while the session showed `working`: a
  follow-up with an image was refused with `unsupported_followup_image`, and
  the app then dropped it after its no-echo timeout.
  - **A follow-up keeps its image.** It is queued behind the running turn
    with the attachment and handed over when the turn ends. Steer and normal
    sends already carried images and are unchanged.
  - **A captionless steer is acknowledged.** An image sent without text gets
    its `steer_consumed` when the SDK starts its row, so the `steering` label
    clears when the image is taken, not at the end of the run.
  - **Stop returns what it had queued.** Echoed follow-ups and messages held
    for a compaction do not run behind the user's back. The new server
    message is `queued_returned`. A relay drop keeps them.
  - **Nothing is handed to an SDK that refuses it.** A manual compaction
    makes the SDK drop a prompt without telling the extension. The message is
    echoed, held, and handed over when the SDK takes prompts again: in order,
    and behind a turn that started meanwhile. A failed compaction publishes
    `working=false`. A one-shot model override waits the same way and keeps
    its images.
  - **"Send again" is confirmed.** The app repeats an attachment under the
    same id. The extension echoes that id again and does not hand it to the
    SDK a second time.
  - **Compatibility**: additive. An older extension with the new app degrades
    to queue-until-turn-end. An older app with the new extension ignores
    `queued_returned` and leaves the returned bubbles in the transcript, as
    before.

### Fixed

- **Messages are no longer lost between the phone and the agent (plan/189,
  pi-extension)**. `pi.sendUserMessage()` reports a refused prompt to its
  host only, never to the extension. The extension echoed messages as
  accepted that the SDK then dropped. Found and verified against SDK 1.10.0
  and 1.11.0.
  - **Follow-ups drained at the end of a turn** (plan/127) were handed over
    without a delivery mode from `agent_end` and `turn_end`. The SDK's run
    is still active there and rejects a plain prompt. The drain now names
    `followUp`, so the SDK queues it and runs it before the run settles.
    This affected text follow-ups as well as attachments.
  - **Messages submitted during a manual compaction** were refused by the
    SDK. They are now echoed as accepted, held, and handed over as soon as
    the SDK takes prompts again. The queue drains use the same gate.
  - **A failed manual compaction** left the room `working` for good on an
    idle Pi. `session_compact_failed` now closes the bracket.
- **Dialogs of other Pi extensions reach the phone (plan/190, pi-extension
  part)**. A `confirm`, `select`, `input` or `editor` that any extension opens
  (for example pi-multimodal-proxy's "Save downloaded video?") showed only in
  the desktop terminal. From the phone the session looked stuck.
  - **Before**: only pi-ask's `ask_user` was forwarded. Every other dialog
    published a "waiting" flag without a card, so the phone could not answer.
  - **Now**: the Pi extension mirrors every such dialog to the paired app.
    The first answer wins. The app's answer closes the terminal dialog, and
    an answer at the terminal closes the card on the phone.
  - **Headless**: a session without a terminal gets the dialog as a card too.
    A dialog nobody can see is cancelled after 10 minutes, and the reason goes
    to the log.
  - **Late app**: a dialog that is still open is shown when the app connects
    or syncs.
  - **Compatibility**: no wire change. An older app answers with the buttons
    it already has, and `ask_user` keeps its rich card.

## [0.10.19] - 2026-12-22

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Changed

- **Smaller tool surface for Pi sessions (pi-extension)**. The sixteen tools
  the extension declared cost about 4,640 schema tokens on every request.
  Eight declared tools now do the same work for about 3,070 (measured on Pi
  1.10.0 with `pnpm exec tsx scripts/tool-surface-tokens.ts`).
  - **Merged**: `peer_session({ action: "compact" | "reset" | "shutdown" })`
    replaces `session_compact`, `session_reset` and `session_shutdown`;
    `blackboard({ action: "read" | "put" | "claim" | "release" | "done" |
    "reopen" | "remove" })` replaces `blackboard_read`, `blackboard_put` and
    `blackboard_update`; `mesh_inbox({ action: "peek" | "take" })` replaces
    `mesh_inbox_peek` and `mesh_inbox_take`. The five state changes became
    top-level `action` values because `blackboard_update` already used a
    field named `action`.
  - **Script-only**: where the `codemode` tool is active, `list_models` and
    `model_set` are reachable from the `codemode` tool only
    (`await tools.list_models(...)`). A session without an active `codemode`
    tool (daemon children start `pi -ne`) keeps declaring both, so no session
    loses them; the extension re-registers them at `session_start`.
  - **Old names stay for one release** as script-only aliases, for example
    `tools.session_shutdown({ target })`, so existing prompts keep working.
    The inbox notice and the `agent-network` skill name the new tools.
  - **Removed**: `agent_request`, deprecated since plan/25 and called once in
    30 days. `agent_send` plus the inbox of a later turn replaces it.
  - **Shorter**: the descriptions of `show_file` and `show_image`. Their size
    caps and kinds are unchanged.
  - **Unchanged**: the wire protocol, the `$rp_control` ops, the MCP tool
    names (Claude, AGY), `agent_send`, `spawn_worktree` and `list_peers`.
  - **Pi version**: the saving needs Pi 0.99 or newer, where `exposure` was
    introduced. An older Pi ignores the field and declares all eighteen
    tools, old and new names.
  - **Guard**: `src/tool_surface.test.ts` fails when the declared schema
    passes 3,200 tokens.

### Fixed

- **Cleaning up an offline session releases the room before the phone hears
  back (plans 148 and 158 regression, pi-extension part)**. On the phone,
  "Clean up" often left the tile in place.
  - **Before**: `forget_room_request` pruned `rooms.json` and replied within
    milliseconds, while the room-keeper released its socket only on its next
    sweep (up to 60 s). Until then the relay kept announcing the mirror, and
    the phone re-added the tile it had just deleted.
  - **Now**: `handleForgetRoom` takes a `releaseRoom` step, and `main.ts`
    passes the keeper claim, so the keeper releases the room before the
    reply is sent.
  - **Still answers on a failed release**: if releasing throws or rejects,
    the reply goes out unchanged and the next keeper sweep finishes the job.
    Both paths log with `console.warn`.
  - **Compatibility**: no wire change. The app half of the fix ships with the
    app. An older app keeps the old behaviour until its next release.

## [0.10.18] - 2026-12-17

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Added

- **Every client frame leaves a line on the Pi side (issue #144)**. The
  device daemon could sit "dark": registered at the relay, alive and idle,
  while "Start session" and "Open terminal" ran into their timeout. The
  supervisor's keeper logged the requests it saw. The daemon that had to
  answer them logged nothing, so nobody could tell a request that never
  arrived from one that was dropped before a handler or left unanswered.
  - pi-extension: the room's `ext-<room>.log` (`ext-device.log` on a phone)
    records four events per client frame. `frame-in`: it reached the
    handlers. `frame-drop`: discarded before any handler, with the reason
    (signature policy, stripped signature, unsigned, undecodable, replay,
    or no Pi bound). `frame-reply`: the answer left for the relay, or could
    not because the relay socket was down. `frame-no-reply`: an awaited
    request got no answer within a minute. A request id joins the lines.
    Lines carry type, id, peer prefix and size, never content.
  - relay: `REMOTEPI_TRACE_FORWARD=1` logs one line per forwarded frame with
    the connections that received it. A `/meta` suffix marks a connection
    that announced room meta, which tells the daemon from the keeper's
    mirror. Off by default, because it logs every frame.

### Fixed

- **"Start session" never opens a conversation twice, and keeps a failed
  start readable** (issue #142, the three items left open after 0.10.7).
  - **Refuses a second writer.** Before a terminal opens, the device daemon
    asks the local mesh which Pi is live in that folder. The start is refused
    when a live Pi's room carries the same stored session id as the tile.
    It is refused as well when either id is unknown: with no stored id
    (`pi --continue`), or a live Pi that registered none, the start could
    reopen the conversation that is running. A live Pi with a known,
    different id is left alone. The reply names the session that is open.
    On 2026-11-27 the owner's `demo` tile put two Pi processes on one
    conversation file this way.
  - **Prunes dead and duplicate ids.** A stored id with no transcript under
    its folder is dropped from rooms that are not live, so the next start
    continues the folder's latest conversation instead of resuming an id
    that points at nothing. Of two rooms sharing one id, only the live
    session's room keeps it. A live room keeps an id without a file, because
    Pi writes the transcript with the first message. The sweep runs on every
    start and covers the whole registry.
  - **Keeps a failed pane readable.** On a phone, a program that exits
    non-zero prints its exit code and its pane stays for ten minutes, so the
    reason can be read after `tmux attach -t <room>`. Before, the error left
    with the pane. A normal quit still ends the tmux session at once.
  - **Logged**: `registry-pruned` and `start-session refused` lines next to
    the `start-session` line in `ext-<room>.log`.
  - **Fail-closed**: when the broker does not answer or the Pi is not
    joined to the mesh, the start is refused and nothing is pruned, so the
    id of a live session is never stripped on a guess. The log says why.

## [0.10.17] - 2026-12-17

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Added

- **Exit trace for AGY sessions** (plan/187, pi-extension). Every removed
  conversation registry record writes one JSON line to `agy-registry.log`
  under `.pi/piper` of the home directory: `pruned-dead` when the process
  was no longer alive, `removed-on-shutdown` when the host exited. A line
  carries the process, the conversation, its last sign of life and the
  moment the record went. Before, a session that ended left no trace.
- **Watchdog dispatches the review sweep inside the slot** (plan/186,
  pi-extension script). GitHub delivers the schedule of `pungggi/ai-review`
  about once a day at a random hour, so `piper-watchdog.ps1` now dispatches
  the central sweep itself: inside 16:00 to 00:00 UTC, once per quarter
  hour, never while the previous run is still going. The heartbeat line
  ends with `sweep=off|idle|sent|done|running`, or `FAIL*n`/`gh?*n` with the
  number of failed attempts in that quarter hour.
- **Watchdog keeps the local model server up** (plan/185, pi-extension
  script). `piper-watchdog.ps1` checks the Strata server on `127.0.0.1:8080`
  every cycle and starts it through the owner's shortcut when no process is
  running, also at every login. A process without a listener is replaced
  after about ten minutes, a port that stops answering after about thirty;
  five starts without a process in a row without an answer end the trying
  until health returns. The heartbeat line ends with `strata=OK|FAIL|start|busy`.

## [0.10.16] - 2026-12-16

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Added

- **Project blackboard for Pi and MCP peers (plan/184 PR1 + PR2, pi-extension)**:
  adds a machine-local, per-project shared board (`~/.pi/piper/blackboard/<repo>-<hash>.json`,
  shared across all worktrees of the main git repository, or per working
  directory outside git) with locked read-modify-write + atomic rename, 200
  entries / 4000-char text / 64-char key & topic limits, and three shared tools
  (`blackboard_read`, `blackboard_put`, `blackboard_update` for
  `claim`/`release`/`done`/`reopen`/`remove`) registered for both Pi sessions
  and MCP peers (`agy` / Claude via `mesh_server`) with identical parameters
  and output. The `agent-network` skill documents the tools and usage rules for
  both runtimes.
- **Priority interrupts for busy Pi and MCP mesh peers (plan/183, PR1+PR2, pi-extension)**:
  urgent `agent_send({ ..., interrupt: true })` messages reach a busy Pi peer
  after its current tool batch and before its next model call, without aborting
  running work, and prioritize urgent messages for MCP/AGY hosts.
  - **Wire marker & steer path**: `$rp_interrupt: true` steers directly via
    `pi.sendMessage(..., { deliverAs: "steer", triggerTurn: true })` while busy,
    bypassing the FIFO and triggering a terminal `ui.notify` alongside the app
    tool pair. Idle peers, non-interrupt bodies, and failed steers use the
    ordinary FIFO.
  - **Three guards**: explicit `interrupt: true` flag on Pi and MCP
    `agent_send` (never broadcast or `agent_request`), a per-run cap of 3
    steered messages reset at `agent_start` (excess messages queue in the
    FIFO), and `/remote-pi interrupt on|off|status` plus `REMOTE_PI_INTERRUPT=off`
    for supervised daemons.
  - **`steered` receipts & `interrupt` presence**: a steered message sends
    `{ "$rp_steered": "<id>" }` (`re: null`, informational only) surfaced in
    `mesh_inbox_peek` and the inbox notice next to `seen` receipts. Brokers,
    cross-PC `BrokerRemote`, and `received` ACKs carry optional `interrupt`
    presence (`details.interrupt`, raw ACK tail, and an explicit warning when
    `interrupt: false`).
  - **AGY / MCP inbox order & `PreInvocation` nudge (PR2)**: MCP `agent_send`
    accepts optional `interrupt?: boolean` (unicast only, sharing
    `withInterruptKey`). On AGY, urgent messages cannot steer a running turn;
    instead `get_messages`, `wait_for_message`, and inbox sidecar previews order
    `$rp_interrupt: true` messages ahead of ordinary unread ones (stable FIFO
    order within each group), and the `PreInvocation` hook nudge starts with
    `URGENT` naming the urgent message first.

## [0.10.15] - 2026-12-16

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Changed

- **`agent_send` ACK text names the idle case and ends with the raw fields**
  (plan/182 follow-up, pi-extension). An idle target with an empty inbox now
  reads `peer idle, nothing queued ahead of yours` instead of the bare
  delivered text, which a model could not tell from a target that reports
  nothing. Every ACK that carries presence ends with the raw fields, for
  example `[busy=true busy_since=1734000000000 queue=2]`, listing only the
  fields present. The Pi tool and the MCP tool give the same words.

## [0.10.14] - 2026-12-16

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Added

- **`agent_send` ACK reports target busy state and queue depth (plan/182, PR2, pi-extension)**:
  senders can distinguish an idle peer that will read right away from a busy
  peer with messages already queued ahead, without adding new ops or changing
  delivery semantics.
  - **Additive ACK fields**: local (`Broker`) and cross-PC (`BrokerRemote`)
    `received` ACKs copy optional `busy`, `busy_since` (ms epoch, only while
    busy), and `queue` (messages waiting ahead of the new one) from the
    target's broker peer record. Legacy targets or brokers omit them; absence
    means "busy state unknown", never "idle".
  - **Presence publishing**: Pi peers publish `busy_since` alongside `busy` at
    run start/end and subscribe to `MeshDeliveryController` depth changes,
    coalescing `queue` updates to at most one `peer_meta` frame per 100 ms
    window (without broadcasting `peer_updated` floods). MCP peers
    (`mesh_server`) publish `busy` from the host's AGY conversation state and
    `queue` from their unread count.
  - **Tool output**: Pi `agent_send` (plus `details.busy`, `details.busy_since`,
    `details.queue`) and MCP `agent_send` report `peer busy since <age>, <N>
    queued ahead of yours` for busy targets, keep the bare received text for
    idle targets with an empty inbox, and append `(busy state unknown)` when
    the fields are absent.

## [0.10.13] - 2026-12-16

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Added

- **Early read for busy Pi peers: inbox notice, `mesh_inbox_peek` / `mesh_inbox_take`, `seen` receipts (plan/182, pi-extension)**:
  a busy agent can answer mesh messages before its turn ends, and senders
  learn when their message was read early.
  - **Inbox notice**: while messages wait behind the running turn, the next
    model call gets one bounded notice (up to three entries with their ids).
    It lives only in the model context, never in the transcript, and a
    session with nothing to report gets nothing.
  - **`mesh_inbox_peek` / `mesh_inbox_take`**: list what waits (the first 20
    with a preview), or read ONE message now and remove it from the queue,
    so the idle delivery cannot bring it twice. Delivery at turn end is
    unchanged.
  - **`seen` receipts**: taking a message tells its sender, with a reserved
    `$rp_seen` body that an older build cannot mistake for a reply. A receipt
    never starts a turn, settles neither a delegation nor a pending
    `agent_request`, and shows up in `mesh_inbox_peek` and as one line of the
    inbox notice until the sender peeks or the turn in which it was shown
    ends. MCP hosts drop receipts before the conversational inbox.
  - **Docs**: the agent-network skill states what "next turn" means per peer
    kind and lists the countermeasures for time-critical messages.
- **Model strength tiers, profiles, and filtered AGY inclusion in `list_models` (plan/181, pi-extension)**:
  gives mesh orchestrators clear signal on model strength, availability windows, and
  curated AGY options before spawning workers or switching models.
  - **User-configurable profiles (`~/.pi/piper/models.json`)**: assign strength
    tiers (`fast`, `mid`, `strong`, `frontier`), tags, notes, UTC windows
    (`windowUtc`, e.g. `"17-01"`), and `hidden: true` using exact keys or `*`
    globs (`pi:` / `agy:` scoped or unprefixed).
  - **Filtered AGY inclusion**: `list_models()` now includes configured AGY models
    alongside Pi in separate `## Pi` and `## AGY` sections when AGY is installed,
    filtering out unconfigured AGY models by default (with a hidden-count hint and
    `include_all: true` opt-in). Mobile app pickers keep their single-agent lists.
  - **Resilient profiles and AGY probe**: a `models.json` that cannot be
    parsed keeps the AGY allowlist active (instead of silently listing every
    AGY model again) and logs what is wrong with the file. A failing AGY CLI
    no longer degrades without a log line when `list_models()` builds its
    AGY section.
  - **Window labels**: `list_models` output says `[in window 17-01 UTC]` for a
    window that is open right now and `[outside window …]` for a closed one.
- **AGY `PreInvocation` nudge with sender and preview (plan/182, PR3, pi-extension)**:
  a busy AGY agent sees at its next tool boundary who wrote what, so it can
  judge urgency without a `get_messages` round trip. The nudge previews up to
  three messages, 120 characters each (the inbox store cuts them there). The
  `Stop` continuation, the idle wake, and the empty-inbox output are unchanged.
- **Headless statusline indicator and Mesh Inspector dialog (plan/180, pi-extension)**:
  gives interactive Pi users immediate TUI visibility when headless supervisor
  workers or mesh delegations are active, without manually calling `list_peers`
  or `/remote-pi daemons`.
  - **Statusline slot (`remote-pi:headless`)**: shows active headless workers,
    daemon errors, and in-flight or failed delegations (for example
    `🤖 2 headless (1 busy, 1 idle) · 1 deleg`), tinted with the active Pi theme
    and hidden when idle.
  - **Interactive dialog (`/remote-pi mesh`, shortcut `Alt+M`)**: opens a
    floating overlay showing the current session, active local/remote mesh nodes
    (distinguishing visible terminals, headless workers, daemons, device
    daemons, and MCP bridges), active/recent delegations, and safe quick actions
    (live refresh, two-step confirmed shutdown, clear finished delegations).
  - **Backward-compatible metadata**: adds optional `kind`, `busy`, and `model`
    fields on broker `PeerInfo`/`RegisterMsg` (plus `peer_meta` -> `peer_updated`
    observability events) and optional `busy`, `agent_name`, and `model` fields
    on supervisor `DaemonInfo`, while preserving Plan 34 reliable delivery and
    Plan 143's thin-entry lazy boundary.

### Fixed

- **Antigravity (`agy`) mesh wake, cold-start, and `$rp_control` handling (pi-extension)**:
  resolved three gaps found during live Windows orchestration with `agy` CLI 1.5.x.
  - **Cold-start and idle wake (`src/session/agy_wake.ts`, `agy-plugin/scripts/console_wake.ps1`)**:
    `agy` CLI disables native sidecars (`enable-sidecars: null`) and does not pass
    `ANTIGRAVITY_LS_ADDRESS` or `ANTIGRAVITY_AGENTAPI_EXE` to MCP servers or hooks,
    leaving freshly spawned or idle `agy` CLI sessions unable to wake on `agent_send`.
    `mesh_server.ts` now wakes idle and cold-start `agy` CLI terminals via `CONIN$`
    (`WriteConsoleInputW` on Windows, `tmux send-keys` on POSIX/Termux) while keeping
    `agentapi` wake for Antigravity Hub/Desktop and leaving mid-turn bursts to hooks.
    `ensureAgyWorkspaceTrusted` also pre-registers newly spawned worktrees in
    `~/.gemini/antigravity-cli/settings.json` so unattended `spawn_worktree(agent: "agy")`
    sessions do not stall on the interactive folder-trust prompt.
  - **`$rp_control` interception in MCP peers (`src/mcp/control_handler.ts`)**:
    `mesh_server.ts` now intercepts `$rp_control` envelopes before `MeshInbox` delivery.
    `list_models` resolves the AGY catalogue via `listAgyModels()` on `agy` peers, and
    unsupported session-control ops immediately reply `{ rp_control_result: { ok: false, ... } }`
    instead of leaking into the user inbox and stalling callers for 30 s.
  - **Stale conversation cleanup (`src/session/conversation_registry.ts`)**:
    `mesh_server.ts` now prunes dead-PID and host-owned conversation records on join
    and shutdown so ephemeral `agy -p` runs do not accumulate stale files.

## [0.10.12] - 2026-12-08

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Fixed

- **A follow-up sent to an idle session runs at once.** Found on a phone on
  2026-12-08: "nice", sent as a follow-up, never ran. The turn before it
  was typed in the terminal and ended while the app was closed, so its
  turn id was never cleared. The room looked busy for good, and the
  follow-up was parked for a turn end that had already happened.
  - **Now**: the end of a run clears its turn id, whatever it was called,
    and only that id. Queued messages drain under the same rule.
  - **Now**: the end of a run also clears `working`, for a run that ends
    with no turn in between. Before, the room stayed "working" until its
    next turn, and the app offers follow-ups only for a room it believes
    is working.
  - **Compat**: nothing on the wire changes. A follow-up that was already
    parked by an old version is not recovered; that Pi has to be restarted.

## [0.10.11] - 2026-12-08

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Fixed

- **A room shows its model from the first moment when the session was
  started with one.** 0.10.10 corrects the model at the first turn; until
  then a room showed the configured default, because a headless Pi only
  learns its model from the SDK when a turn starts. The supervisor knows
  the exact model before the process exists, and now hands it to the child
  (`REMOTE_PI_START_MODEL`), which the extension announces at connect.
  - **Now**: a session the app starts with a model (plans 124 and 173) is
    announced with that model at connect, not at its first turn.
  - **Compat**: the turn-start correction of 0.10.10 stays, for a session
    resumed on another model. Nothing on the wire changes.
  - **Rollout**: the supervisor hands the model over, so it has to run this
    version too. A supervisor that still runs an older version starts
    children without the model, and they behave as 0.10.10.

## [0.10.10] - 2026-12-08

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Fixed

- **A room reports the model it runs, not the configured default.** Found
  on a phone with app 1.6.7: the room said `ornith-coder:latest`, the
  global default, while pi itself answered `strata/qwen4-35b` to every
  command it ran.
  - **Before**: a headless Pi does not know its model at connect, so the
    extension guessed the configured default. The correction at the first
    turn ran only when nothing had been announced, and the guess made that
    false for the life of the room.
  - **Now**: a session that was resumed, or started on another model
    (`--model`, `PI_MODEL`), is corrected from the SDK's live model at its
    first turn, provider included, on the normal path and on the
    pre-runtime path.
  - **Compat**: nothing on the wire changes. No change for a daemon on its
    default, a model picked in the app, or a one-turn override.

## [0.10.9] - 2026-12-06

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Fixed

- **The first message of a new session keeps its `origin_id` across a
  restart (plan/178)**. 0.10.8 linked the Pi's stored row to the app's
  message id by the session *file*. The SDK tells extensions about a row
  before it writes that file, so for the first row of a brand-new session
  there was no file yet: the link stayed in memory, and the first read of
  the file dropped it. Found on a device on 2026-12-05, where of two app
  messages to a new session only the second got a line in
  `message-origins.jsonl`.
  - **Now**: the record is keyed by the session *id*, known since
    `session_start` and the part the session file is named after. Verified
    on the same device: the first message of a new session gets its line,
    and its timestamp equals the row the Pi persisted.
  - **Compat**: lines written by 0.10.8, keyed by file path, still count.

## [0.10.8] - 2026-12-05

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Added

- **History keeps the app's message id: `origin_id` on `user_input`**
  (plan/178, extension half; the app half is under [Unreleased]). The Pi
  echoes a message when it accepts it, with the app's id. The row the SDK
  persisted a moment later carried only its own timestamp, and history
  named it by that time (`sync_<ts>`). A phone that missed the echo could
  never learn from history whether its message had arrived, and a
  delegation sent from the side stayed in flight forever.
  - **Now**: every accepted app message is linked to the row the SDK
    persists for it, by its text and never by a fallback that could hand a
    row to the wrong message. The link outlives a restart in
    `~/.pi/piper/message-origins.jsonl` (ids and times, no text), keyed by
    the session file, and `session_history` carries it as `origin_id`.
  - **Compat**: ids are unchanged, so nothing built on `sync_<ts>` moves,
    and an app that predates plan/178 ignores the field.
  - **A dropped relay keeps the links** that still wait for their row.
    Only a new session clears them.
## [0.10.7] - 2026-12-01

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Fixed

- **"Start session" also starts a tile that carries the folder's name**
  (issue #149). 0.10.6 refused a tile whose name is not the name of the
  folder's Pi when that name had no stored session. The app keeps the folder
  name for a worktree tile, so the owner's `demo2_test` tile was refused on
  2026-12-01 although its Pi announces exactly that room.
  - **Now**: the request's name only decides which stored session is
    preferred: the tile's own, else the folder room's. The Pi always starts
    in the room the folder's Pi announces, and the reply names that room.

## [0.10.6] - 2026-12-01

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Fixed

- **"Start session" finds the stored session of the room the folder's Pi
  really uses** (issue #149). The device daemon derived the room from the
  request alone. A tile that has no name sent none, so the daemon looked in
  the folder's default room. A worktree the app created carries the project's
  name in its config, and its Pi announces another room. On 2026-12-01 the
  stored session id was not found there, the daemon ran `pi --continue`, and
  a new session replaced the room's. The tile stayed offline and the app
  reported success.
  - **Now**: the room is the one a Pi started in that folder announces. The
    stored id is looked up there and the tmux session is named after it, so
    the fix for #142 is reached.
  - **Refused**: a tile that names a room the folder's Pi will not use and
    has no stored session. The reply says under which name that Pi runs, and
    nothing is started. A stored session is resumed as before.
  - **Logged**: one line per start in the handling session's `ext-<room>.log`
    (the device daemon's on a phone): room, folder, whether a stored session
    was found, the command and the launcher's result, on failure too.

## [0.10.5] - 2026-11-30

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Fixed

- **"Start session" brings back a session that has no file yet** (issue
  #142). The room registry can hold a Pi session id whose file does not
  exist: the conversation was deleted, or the session was left before its
  first message, because Pi writes the file with the first message.
  `pi --session <id>` then answered `No session found matching`, exited at
  once, the tmux session closed with it, and the app had already reported
  "resuming the saved Pi session".
  - **Fix**: the handler now runs `pi --session-id <id>`. Pi opens that
    session or creates it, so the tile comes back either way.
  - **Still open in #142**: a session that already runs elsewhere is started a
    second time instead of refused.

## [0.10.4] - 2026-11-28

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Fixed

- **One broker per host, and a cross-PC `denied` you can trust** (issue
  #140). `agent_send` from one PC to a session on another could come back
  `denied` although the message was delivered and answered (five of twelve
  sends in the rollout of 2026-11-27).
  - **Cause**: the leader election removed the socket file after any failed
    probe. Two followers re-electing at the same moment could each remove
    the other's fresh socket, so the first leader stayed behind with its
    clients and its relay bridge, unreachable at the path. Two brokers then
    answered for one PC, and the sender kept whichever answer came first.
  - **Election**: only an `ECONNREFUSED` probe counts as "nobody listens",
    and only the very socket that probe condemned is removed. The same rule
    guards the per-folder lock.
  - **Safety nets**: a leader that hears another broker at its own path
    follows it. A leader whose path is later taken away stands down, and its
    clients re-elect onto the new owner.
  - **Only the owner of the path closes a broker.** Closing a listening
    server makes libuv unlink whatever lies at its path, so a leader that
    gives up its broker without owning the path abandons the listener
    instead of closing it.
  - **ACKs**: a bridge that does not own the target holds its `denied` back
    (500 ms), and a sender keeps a cross-PC `denied` waiting for a
    `received` for another 300 ms. A refusal that is still final names the
    brokers (by pid) that denied, in the tool text and in `details.answers`.
    A send that really ends as `denied` now takes about 0.8 s.
  - **Tool text**: a cross-PC refusal reads "Delivery to … was NOT confirmed"
    and points at `list_peers` instead of "do not retry; report to user".
- **The guard says when it is waiting.** When the start backoff holds the
  next supervisor start, `guard.log` gets one line per wait, `supervisor:
  start postponed by the start backoff until HH:MM`, as the rate limit
  always had. Such a wait used to be silent: on 2026-11-27 the owner's
  phone logged "supervisor: down" and then nothing for 27 minutes
  (`START_BACKOFF_S=1800`), which read as a dead guard.
- **`remote-pi doctor` no longer calls the installed package a worktree.**
  The `pi settings` check flags every path-based remote-pi entry in the
  global settings as a second copy that would double-load tools. On the
  owner's phone the only entry is the npm global install the daemon itself
  runs from (2026-11-27), so the warning was a false positive on every
  run. The package the running code belongs to is exempt now, symlinks
  included; any other copy is still flagged.

## [0.10.3] - 2026-11-27

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Fixed

- **Termux: the dated copy of a replaced boot script no longer sits in
  `~/.termux/boot`** (pi-extension, Android). Termux:Boot runs every file of
  that directory at each boot, in an uncontrolled order, and sets the
  executable bit itself when it is missing (termux-boot 0.8.1). The copies
  `remote-pi install` left next to the script (`start-piper.sh.bak-<ts>`)
  therefore ran at every boot too: the reboot test of 2026-11-27 saw one
  look for a wrapper that no longer existed and one start a second
  supervisor that had to refuse. `install` keeps the copy under
  `~/.pi/piper/boot-backups/` now, `phone-setup` says so, and `doctor`
  warns while old copies are still in the boot directory, with the command
  that moves them.

## [0.10.2] - 2026-11-27

Release of the extension only (`pi-extension`). The app keeps its own
version line.

### Fixed

- **The phone's device daemon comes back after a reboot** (pi-extension,
  Android). On 2026-11-26 and again on 2026-11-27 Termux:Boot started the
  supervisor and the guard, and the device daemon crashed within ten
  seconds both times: `spawn pi ENOENT`. The phone was off the mesh until
  the fleet was restarted by hand. Two causes, both fixed:
  - **The boot script did not preload termux-exec.** npm links `pi` to a
    script whose shebang is `#!/usr/bin/env node`. Android has no
    `/usr/bin/env`. A Termux shell starts such scripts only because the app
    preloads `libtermux-exec.so`, which rewrites the shebang, and
    Termux:Boot runs without that preload. The script now exports
    `LD_PRELOAD` itself when it is unset and the library exists in the
    prefix. A test runs the rendered script under `sh` with a simulated
    prefix and checks what the supervisor and the guard inherit.
  - **The supervisor spawned `pi` through that shebang.** Inside Termux it
    now starts `node <pi's cli.js>` directly, the same way it starts
    `node <cli.js>` behind the Windows `.cmd` shim. The device daemon then
    needs no preload, even where the script's line cannot help.
- **`remote-pi phone-setup --relay` is saved only once it answered.** The
  value was written to the config before anything was checked, so a run that
  stopped on a mistyped, loopback or unreachable address left the phone
  with a relay it could not reach. The address is probed first now; a
  `--relay` that fails changes nothing.

## [0.10.1] - 2026-11-26

Release of the extension only (`pi-extension`). The app keeps its own
version line. Only entries that describe extension work alone are here;
entries that mix app, relay or extension work stay under [Unreleased].

### Added

- **CI for `pi-extension/**`** (found with 0.10.0):
  `.github/workflows/pi-extension-ci.yml` runs install, typecheck, test,
  build and an LF gate (release artefacts must not contain CR) on every
  pull request and push to `main` that touches the extension: ubuntu with
  Node 22 and 24, windows with Node 22. Before, nothing ran when only the
  extension changed, which is how a line-ending-dependent test and CRLF
  service units reached the tarball. pnpm 12.8.1 is pinned in the workflow.
  The first runs also settled two facts the local runs could not: Node 20
  cannot load the extension at all (the Pi SDK needs >= 22.19), so
  `engines` now says so; and a handful of tests only passed on the owner's
  machine (see Fixed).

### Changed

- **pi-extension needs Node 22.19 or newer** (`engines` declared
  `>=20.0.0` before). The Pi SDK it loads requires it; on Node 20 the
  extension could not even be imported (`fs.globSync` is missing), so
  nothing that worked stops working — `engines` and the README now say
  what was already true. Found by the first Linux CI run.

### Fixed

- **`remote-pi restart-supervisor` exits 0 only when the supervisor was
  really restarted**. It printed "Supervisor restarted." whatever happened.
  With a supervisor started outside the service (as on the PC on 2026-11-26),
  `schtasks /End` ended nothing and `/Run` launched a second instance that
  refused to start next to the first: same pids before and after, exit 0. The
  command now reads the pid serving the control socket before and after the
  service commands, waits for it to change, falls back to stopping a foreign
  instance by pid and starting the service again, and reports and exits by
  what it saw. The restart is also recognised when the fleet kept its pids or
  has not spawned yet (the old pid is gone while the socket still answers).
  A service command that fails with a code of its own hands that code on, as
  the bare command always did. The fallback stops only the instance that was
  identified before the attempt; an owner learned afterwards may be a new
  instance and is left alone.

- **`show_file` / `show_image` no longer echo the resolved absolute path in
  a failure message.** Node's fs error text embeds it (`stat '/…/doc.md'`),
  so the model-visible result carried the absolute path although both tools
  echo only the agent-supplied path in `details.path`. The error code is
  reported instead (found by the first Linux CI run; the test compared
  JSON, where backslash escaping had hidden the leak on Windows).

- **The Android host runs on the real phone** (pi-extension). Three defects
  of 0.10.0, each found on the owner's device on 2026-11-26:
  - **Termux was not detected.** Termux's node reports `process.platform` as
    `android`, and the check required `linux`. So `phone-setup`, `install`
    and `guard run` / `start` all refused on the phone ("not Termux",
    "unsupported platform"), and the fleet had nothing that restarts it.
    Both platforms count now; a Termux marker is still required, so a plain
    Linux box is not taken for Termux.
  - **A `guard.conf` with comments behind values was rejected.** The phone's
    file carries `KEY=30   # comment`; every such line was reported as a bad
    value and the default was used. An inline `# comment` is now cut off
    the way a shell reads it.
  - **`guard status` said "not running" for a running guard** that a wrapper
    had started (`node --require <shim> … index.js guard run`): only the
    first argument after `node` was read as the script. `guard start` then
    tried to spawn a second loop instead of reporting the live one. The pid
    file is the anchor now and the command line only has to agree; a guard
    whose pid file was removed is still found by its command line.

  `remote-pi phone-setup` now stops with exit 1 when the guard is not
  running after the start and shows the last `guard.log` lines. It was a
  warning, which is how the fleet of that day ran without a guard.

- **`remote-pi --version` and `-v` print the package version.** They printed
  the usage. The thin CLI entry answers without loading the runtime.

- **pi-extension: service units are always LF, templates and shell scripts
  stay LF in every checkout** (found while packing 0.10.0). A tarball packed
  on a Windows checkout shipped CRLF service templates, and `remote-pi
  install` wrote the rendered systemd unit and launchd plist without
  normalising them: on Linux `ExecStart` ended in `\r` and the service
  failed. systemd, launchd and Termux units are now written LF whatever the
  template's line endings; `.gitattributes` pins the POSIX templates and
  every `*.sh` to LF in the working tree, and the template test no longer
  depends on `core.autocrlf`.

- **Test: `two ids never share a cwd` raced its own fixture** (found by the
  extension CI on node 24, the first run on `main`). Daemon ids derive from
  the cwd, so the registry entry the test added had the SAME id as the
  transient it had started: the test never reached the collision guard and
  passed only while that transient child was still `running`. With node as
  the stand-in for `pi` it exits at once, and on that runner it had crashed
  before `start` arrived. A second id now sits on the cwd by hand, and the
  reply of a refused spawn is asserted. Behind it a small gap is closed: for
  a registry entry, `daemon start <id>` reported a spawn the guard refused
  as `started: true`. It answers the same error as the device and transient
  paths.

## [0.10.0] - 2026-11-26

Release of the extension only (`pi-extension`). The app keeps its own
version line. Only entries that describe extension work alone are here;
entries that mix app, relay or extension work stay under [Unreleased].

### Added

- **Local LLM manager, front desk core (plan/177)**: a request for an
  orchestrator that was offline had nowhere to go. The app could only send
  to the session it was attached to, so the words were lost or had to be
  repeated. This lays the front desk: the part of the manager that runs
  with no model loaded and without Termux. Nothing here is reachable from
  the UI yet, and nothing changes for anyone until the manager room ships.
  - A durable delegation queue (Hive box `delegation_queue`). The user's
    words are stored word for word, with a target and a snapshot of the
    repo. State only moves forward (`queued`, `sent`, `delivered`, or
    `removed`). Ids are short (`q1`, `q2`, …) and never reused.
  - A rules-only router. It names a target only when exactly one room fits
    and otherwise hands the sentence back un-routed, so nothing the user
    says is guessed at. An ambiguous sentence is not stored as work.
  - A task ledger derived on every read, so "what is in flight" is answered
    without a model.
  - A localhost API for the brain: `127.0.0.1` only, a bearer token from
    secure storage, `401` without it, `404` for anything not on the
    whitelist. It reads status, ledger, queue and audit, queues a
    delegation, and drops one only after an in-app confirmation. Every
    request is audited before it is answered. A body over 256 KiB is
    refused with a `413` the caller can still read; one that never stops
    sending is cut off after ten seconds. It is registered but not
    started: nothing can call it before the brain exists.
  - Delivery to a room the user is not looking at (option C). A queued
    row is sent to its room over the existing connection, without moving
    the active session, as a follow-up so it queues behind a running turn
    instead of steering into it. It reaches the connected device's rooms
    only, and each row at most once. The Pi's echo confirms it; a wait
    that runs out is opened again, so an echo is not lost to a socket
    that drops at that moment.
  - Not in this change: reaching a device other than the connected one,
    running app actions from the side, the manager room, embeddings, and
    the brain itself.
- **History keeps the app's message id (plan/178)**: a message sent from
  the side is confirmed by the Pi's echo, and the echo goes out the moment
  the Pi accepts it. If the app was closed, or on another device, at that
  moment, the echo was lost for good and the row stayed "in flight"
  forever: the Pi names a stored message by time (`sync_<ts>`) and forgot
  the app's id once the message left its queue.
  - pi-extension: every accepted app message is linked to the row the SDK
    persists for it, by text and never by a fallback that could hand a row
    to the wrong message. The link outlives a restart in
    `~/.pi/piper/message-origins.jsonl`, keyed by the session file, and
    `session_history` carries it as `origin_id` on `user_input`. Ids are
    unchanged, so nothing built on `sync_<ts>` moves, and an old app
    ignores the field. Inert until an extension release ships it.
  - app: a sent row is delivered when a history row names it, through the
    room's transcript or through one ask sent to the room from the side
    once the echo has had thirty seconds. The open room is not asked: the
    app syncs it itself. A page that does not name the row is not an
    answer; the row stays in flight and is never resent.
  - One message is one row. A history row that names an echoed message
    (`origin_id`) is merged into it: the local copy is kept, under the Pi's
    id, with the app's id as an alias. Before, a re-sync showed your own
    message twice, and never confirmed a pending send. Twins that were
    already stored are left alone.
- **Android (Termux) as a session host, stage A3 (plan/173)**: a phone can
  now be set up as an always-on host with one command. Before, the Termux
  setup was nine manual steps and nothing restarted the supervisor when it
  died, so the phone left the mesh at the next reboot or kill (2026-11-25:
  dark from 21:10 until 11:18).
  - pi-extension: `remote-pi install` detects Termux and writes the
    Termux:Boot script `~/.termux/boot/start-piper.sh` (wake lock,
    supervisor, guard). A script remote-pi did not write is left alone by
    install; `remote-pi phone-setup` shows its diff and replaces it only
    after the user agreed, keeping a dated copy. `uninstall` stops both
    again. `remote-pi phone-setup` checks the environment, installs, starts,
    waits for the device daemon's relay room and prints a pairing link that
    the device daemon mints (new supervisor op `pair`). Flags: `--relay`,
    `--yes`, `--ttl`.
  - pi-extension: `remote-pi guard` is the Android stand-in for a service
    manager. Every 30 s it makes a real `status` round trip on the control
    socket; a missing supervisor is started, a silent one is killed and
    restarted after two failed checks, a supervisor older than 24 h gets
    one graceful restart, with a restart-rate limit and one log line per
    transition. Every number is a setting (`guard.conf`, environment
    wins). Crashed and wedged children stay with the supervisor's own
    backoff and the plan/168 ping loop. It retires the interim shell guard
    the phone ran before (`piper-guard.sh`).
  - pi-extension: sessions started from the app run in a detached tmux
    session named after the relay room (`open_terminal_result.method`
    gains the diagnostic value `tmux`; the app maps unknown values to
    null). `remote-pi doctor` starts with six Android rows inside Termux.
  - Not in this change: the app side (device picker, phone icon, "Open in
    Termux") and a watchdog for the Termux app itself (plan/173 A7, spike
    pending). Nothing was run on a device yet; the six checks are listed
    under A3 in the plan.

- **Ask fanout audit trail (plan/171)**: the device daemon now logs every
  `ask_notice` outcome in `ext-device.log` (`pending_ask out … seq=N
  recipients=K`, `ask_notice refused … reason="…"`), and the asking session
  logs `ask_notice sent / refused / failed` in its own room log. The reply
  carries the broadcast receipt (`seq`, `epoch`, `recipients`). A badge
  that did not show is now a two-file lookup instead of a guess.

- **Headless spawn (plan/167)**: `spawn_worktree {headless:true}` spawns an
  INVISIBLE worker instead of a terminal window — a transient `pi --mode rpc`
  child under the Piper supervisor (plan/124 machinery): same worktree, same
  mesh peer (`<worktree>@<agent_name>`), same `agent_send`/`session_shutdown`
  workflow, no window. The optional `provider`/`model_id` now also ride the
  headless path (`start_transient` gained `model`, validated by
  `SAFE_MODEL_TOKEN` at the surface). While alive the supervisor auto-restarts
  the worker on crash and RESUMES its session (documented divergence: a reused
  worktree continues its old conversation, unlike the visible path's fresh
  session). `session_shutdown` on the worker is a clean exit — no restart, no
  boot resurrection. Requires the supervisor running; without it the spawn
  fails with an actionable error (no silent fallback to a terminal). Available
  on all three surfaces: Pi tool, `$rp_control` envelope, MCP.

- **Mesh `session_shutdown` (plan/166)**: sixth session-control verb — gracefully END a session's process, locally (omit `target`) or on a remote peer. The mesh path passes `defer_if_busy`, so a busy session ACCEPTS the shutdown and exits when its current turn settles — without it, local self-shutdown would always fail (the tool call itself makes the session busy) and busy peers would refuse at the exact moment you want them gone. Reply-before-death is preserved: the ack flushes before the room goes idle and the relay closes. The app's Quit keeps the strict busy-refusal (flag unset) — semantics unchanged. Kill-switch `allow_remote_session_control:false` refuses the op like every other. MCP (`remote-pi-mesh`) gained the remote-only tool.

- **Agent mesh session control (plan/161)**: mesh agents can now manage
  sessions with five tools — `session_compact`, `session_reset` (fresh
  context, same process), `model_set`, `list_models`, and `spawn_worktree`
  (git worktree + fresh `pi` terminal that auto-joins the mesh). Omit
  `target` to act on your own session (Pi); pass a `list_peers` address to
  control a remote peer via `$rp_control` envelopes intercepted before the
  target's LLM turn. Claude/Agy get the same verbs as MCP tools (remote
  only). Execution reuses the plan/28 typed-action handlers and the
  plan/108 worktree machinery unchanged. Kill-switch:
  `allow_remote_session_control: false` in the target's
  `.pi/remote-pi/config.json` (default on, per the 2026-11-08 ungated
  decision).

- **Docs: second-PC setup checklist** in the agent-network skill, distilled
  from the plan/161 cross-PC live e2e: phone-published membership (a relay
  connection alone is not enough), pairing each machine from the phone,
  explicit `set-relay`, and agent-side verification steps.

### Fixed

- **`remote-pi daemon status` exits 1 when the supervisor does not answer**
  (plan/173). It printed `[remote-pi] status failed: Error: supervisor
  reply timeout` and still exited 0, so an exit-code-based health probe read
  a wedged supervisor as healthy (found by the phone's interim guard).
  Offline and reply timeout both answer non-zero now; the slash command
  still only shows the warning.

- **`list_models` always shows the current model**: the `← current` marker
  only ever matched when the current model was part of the listed
  (scoped/enabled) set; a default or router-resolved current rendered as
  nothing at all. Renderers (Pi tool + MCP) now append a
  `← current (outside the listed set)` line when the current model is set
  but absent from the list (gap observed live in the plan/161 e2e).

- **MCP mesh tools wait for the join instead of hard-failing**: in the first
  seconds after server spawn, `list_peers`/`agent_send`/`wait_for_message`/
  session-control answered "Mesh not available yet" (live rig measured
  2-3 s until ready). They now wait up to 10 s for the async join;
  `mesh_status` deliberately stays a truthful no-wait snapshot.

- **Test: room_keeper `session_sync` flake**: the test slept a fixed 1 s for
  the async serve (dynamic import + disk) and failed 3/3 under full-suite
  load during PR #107's live e2e (green when idle). It now polls with a
  deadline instead of sleeping.

## [1.6.2] - 2026-11-08

### Changed

- **Provider-grouped Home (plan/161)**: the Home session list now groups
  by provider first and model second — `GROUP BY` offers
  `Provider | Repo` (the old flat model mode is gone). Subscription
  usage (line, bar, reset chip) renders ONCE on the provider header
  instead of repeating under every model. Users who stored the old
  `model` preference land in the new provider view on first launch.
  Rooms that report no provider fall into an "Unknown provider"
  fallback section at the end.

### Fixed

- **File cards never rendered: wire key mismatch (plan/162 investigation)**:
  the extension broadcast `agent_file_ref` / `agent_file_payload` /
  `agent_file_error` with camelCase `fileId` while PROTOCOL.md (and every
  app build) uses `file_id`. The app's strict parse threw at decode for
  EVERY ref → silent drop → ledger hole → 5 s escape skipped it → journal
  replays became dup-drops: no card ever appeared, in any room, and a
  fetch would also have returned `not_found`. Both sides now speak
  `file_id` (extension emits it; the app additionally accepts the legacy
  camel key against un-updated PCs). Unit tests pinned the wrong shape on
  the extension side, which is why both suites stayed green.

### Added

- **Binary file cards, `kind=file` (plan/162)**: `show_file` now accepts
  arbitrary binaries (`.jwlibrary` backups, zip/apk/office documents,
  50 MiB cap). Auto-detected for known binary extensions, or forced with
  `kind=file`. No in-app preview: the card opens a save/share page so the
  raw bytes reach the phone (Save to Downloads / Share, e.g. straight
  into JW Library for `.jwlibrary`). Built for the jwl skill workflow,
  which previously had no way to deliver its filled backups.
- **Open saved file (plan/163)**: `saveToDownloads` now returns the
  MediaStore content URI and the doc viewer offers an **Open** action
  (ACTION_VIEW) after saving — opens the right viewer for the MIME type,
  returns false (toast) when nothing handles it. Native
  `openSavedFile` channel in MainActivity.

- **`room_meta.provider` (plan/161)**: new wire field carrying the
  active provider slug (`zai`, `anthropic`, …) end-to-end — extension →
  relay → app (`RoomInfo.provider`). Model-like semantics: absent
  preserves the previous value, so older extensions and relays stay
  compatible. The relay broadcasts it on announce, patch, and
  snapshots; pretty names render in the app (raw slug fallback).

## [1.6.1] - 2026-11-07

### Added

- **Session tile swipe cycling (plan/160)**: long session names/timestamps
  on Home tiles now cycle through phases on swipe instead of a scrolling
  marquee. Phase state lives in `HomeViewModel` (keyed per row), so it
  survives tile reorders and lazy scroll-outs instead of resetting mid-cycle.
- **`remote-pi doctor` (plan/159)**: pre-flight that checks registry health,
  home conflicts, supervisor state, relay reachability, pi binary, and
  settings consistency. Available from the CLI and via `/remote-pi doctor`;
  exits non-zero on failure so scripts can gate on it.
- **Per-daemon logs + crash-loop marker (plan/159)**: each daemon's stderr
  lands in `~/.pi/piper/daemons/<id>.log` (5 MB cap). A crash-looping
  daemon gets a `.dead` marker surfaced as `DEAD(ts)` in daemon status.

### Fixed

- **Duplicate-spawn crash (2026-11-07)**: the supervisor now guarantees one
  child per cwd — `start`/`start_all` cover crashed rows (including the
  device daemon and transients), register rejects home conflicts, and a
  spawn collision guard refuses overlapping spawns instead of crashing.
  `start_all` no longer reports false-positive `Started N` when the guard
  refused a spawn.
- **Fleet ↔ daemons.json drift**: a 60 s reconciliation loop adopts or stops
  daemons so `daemons.json` cannot go stale behind the actual fleet
  (backoff behavior untouched).
- **Shipped watchdog**: `scripts/piper-watchdog.ps1` — health-first relay
  check, logged supervisor start via `cmd /c >>`, and connect-probe
  liveness (pipe listing alone serves stale names).

## [1.6.0] - 2026-11-07

### Added

- **Mesh file transfer PC→Phone (plan/158)**: `show_file` no longer ships
  bytes. The Pi extension registers the file in a per-session ledger
  (transcript-sibling `<session>.files.jsonl` sidecar) and broadcasts an
  `agent_file_ref` — metadata only. The app shows a reference card and pulls
  the content on demand (open / save / share) via chunked
  `agent_file_fetch` → `agent_file_payload` unicasts (1 MiB raw chunks,
  window = 1, resumable offset).
- **Save to Downloads**: the document viewer gained a Save action
  (MediaStore Downloads via platform channel, no permissions needed on
  minSdk 34; system dedupes duplicate names) alongside the existing Share.
- **Typed fetch failures** in the app: `gone` → inert card,
  `changed` → "fetch current version" retry, `busy` → one automatic
  1.5 s retry then a manual retry, silent chunk loss → watchdog re-requests
  the same offset (3 attempts).
- **History merge**: `agent_file_ref` events are merged into the right
  `session_history` page by `ts`, so file cards survive app restarts and
  re-syncs without any base64 ever entering a history payload.

### Changed

- **PDF cap raised 10 MiB → 20 MiB** (user decision #6): chunked transfer
  makes the old relay frame cap irrelevant; the DoD test uses a 12 MiB PDF
  to prove the old inline cap is gone.
- **`agent_file` is now legacy**: pre-158 extensions still send inline
  base64 and new apps still parse it, but plan/158 extensions only emit
  `agent_file_ref`. See PROTOCOL.md for the mixed-version matrix.
- **Session-completion notifications default ON** (`notifydefault`): the
  per-session completion toggle now defaults to enabled — a missing
  `notify_prefs` key counts as ON; only an explicit opt-out disables a
  session. Previously the default was OFF and no toggle UI ever shipped,
  so completion banners never fired in practice.
- **Contextual permission ask**: on Android 13+, the first time a task
  finishes while the app is foregrounded, the app asks (once per install)
  for the notification permission — reusing the same durable flag as the
  waiting-for-input banners, so one ask or denial covers both features
  and neither ever re-nags.

## [1.5.6] - 2026-11-06

### Fixed

- **Cleanup menu vanished after the first cleanup (1.5.5 device review)**:
  the long-press entry "Clean up session…" was gated on a fetched worktree
  registry matching the session's folder. With an empty registry on the PC,
  the first cleanup cached that empty list and every following offline tile
  lost the entry until an app restart. The gate is now offline-only —
  untracked folders clean up fine (forget + phone copy removed), tap-time
  resolution unchanged.

## [1.5.5] - 2026-11-06

### Added

- **Consolidated session cleanup (plan/158)**: past sessions can now be
  cleaned up FOR GOOD from the Home list. The old flows were partial —
  "Delete session (local only)" (plan/17) never touched the PC and the
  keeper re-announced the room (tile resurrection), while "Delete worktree
  & branch" (plan/148) removed the folder + branch but left the
  `~/.pi/piper/rooms.json` registry entry alive, so the keeper kept serving
  the room as an archive tile. Now one action does all of it:
  - **New `forget_room` PC action**: prunes the registry entry (the
    keeper releases the room on its next sweep — no more resurrection)
    and, opt-in, deletes the session's chat-history transcripts under
    `~/.pi/agent/sessions/` (exact per-session files when the Pi session
    ID is known).
  - **"Clean up session…"** replaces both old menu entries on offline
    tiles: one itemized dialog (worktree + branch checkbox, history
    checkbox default OFF, fixed "computer forgets session + phone copy
    removed") with the plan/148 guards intact (offline-only, live-owner
    race guard, git-refusal safety).
  - **Batch cleanup**: a Home app-bar action resolves every finished
    session (one registry fetch per PC), shows a checkbox sheet with a
    shared history toggle, and reports per-session ✓/✗ — one failure
    never aborts the batch.

## [1.5.4] - 2026-11-02

### Added

- **z.ai quota reset cards (plan/157)**: the model-group header now shows
  a 🔄×N chip — but ONLY when a quota lane is fully exhausted (100%) and
  cards of a matching kind are available (weekly first; a weekly reset
  also restores the 5h lane). Tapping opens an explicit confirmation
  dialog (`Redeem` / `Cancel`); only `Redeem` sends the typed
  `plan_reset_card_request` to the paired Pi, which re-checks the live
  inventory, picks the earliest-expiring available card, and redeems it
  with a one-shot idempotency key (no auto-retry). The header refreshes
  from the forced re-probe right after.

### Changed

- **Reset deadline as exact datetime (user request)**: the ⏳ label now
  prints the exact reset moment in German short form instead of remaining
  time — `Fr. 15:14` for the 5h lane, `Fr. 6.11 15:14` for the weekly
  lane, `Fr. 6. Nov` for the monthly MCP lane.

## [1.5.3] - 2026-11-01

### Changed

- **Plan-usage header, round two (plan/156.2)**: windows at 0% are no
  longer shown — they're no constraint and the header needs the space
  (the z.ai monthly MCP marker sits at 0% almost always). The pressure
  bar skips 0% lanes the same way (a freshly rolled-over 5h at 0% makes
  the weekly lane carry the bar). The countdown's `resets` word became a
  ⏳ glyph.

## [1.5.2] - 2026-11-01

### Changed

- **Plan-usage header tweaks (plan/156.1, on-device review feedback)**:
  the usage line is now centered in the group header (label left, session
  count right), each window is tinted by its own pressure (a 90% weekly
  lane reads red next to a calm 3% 5h lane instead of sharing one tint),
  and the hairline bar tracks the **shortest window present** — 5h when
  reported, weekly otherwise — instead of the max across windows (the
  shortest lane is the tightest active constraint; z.ai omits the 5h lane
  once it rolls over).

## [1.5.1] - 2026-11-01

### Changed

- **PR #89 review — relay now relays `plan_usage`** (the header data was
  previously built but dropped by the relay: `RoomMeta`/`RoomMetaPatch`
  whitelist fields, so `plan/156` needed explicit passthrough there —
  hello seed, `room_meta_update` apply, `room_announced`/
  `room_meta_updated` broadcast, and an explicit `null` broadcast on the
  provider-tombstone so subscribers drop stale quota instead of keeping
  it).
- **PR #89 review — plan-usage races**: a probe that resolves after a
  provider switch is discarded (it would resurrect the cleared account's
  quota), and the provider change now also clears the dedupe cache so
  switching back republishes immediately.
- **PR #89 review — the Home "resets 2h" countdown now ticks** every
  minute (header-local 1-min timer, only while a live countdown is on
  screen) instead of waiting for the next 10-min usage push.

### Added

- **Model subscription usage on the grouped Home (plan/156)**: when Home
  is grouped by model and any session in a group is online, the group
  header shows the provider's subscription quota (`5h 3% · wk 4% · mo 0%`)
  with a hairline pressure bar. v1 probes the z.ai GLM Coding Plan
  (`/api/monitor/usage/quota/limit`, key from `~/.pi/agent/auth.json`,
  env `ZAI_API_KEY` fallback); more providers can slot into the probe
  registry. The usage rides opaque `room_meta.plan_usage`:

  - **Account-scoped**: a model switch within the same provider keeps it;
    a provider change sends an explicit `plan_usage: null` clear.
  - **Freshness**: refreshed on relay connect, model/provider select,
    agent turn end, and a 10-min timer; deduped so idle ticks stay silent.
  - **Safe by default**: probe failures never surface as errors, and the
    API key never leaves the PC (only the normalized usage blob is
    published).

## [1.5.0] - 2026-10-30

### Added

- **Balanced Active Sessions + UnifiedPush wake (plan/153)** — the new opt-in
  keep-alive mode keeps active runs connected, then enters real idle sleep
  after five minutes. Sleeping stops the foreground service, socket, pings,
  rechecks, and retries while preserving pairing and cached rooms.
- **Validated Web Push registrations** — Android uses the official UnifiedPush
  connector and the relay stores VAPID/configuration plus validated endpoint
  registrations. New runs and waiting events can wake the app without
  Firebase; completion opt-ins, notification dedupe, and session tap routing
  are preserved.
- **Android `dataSync` timeout handling** — quota exhaustion and background
  start refusal stop cleanly without a socket/retry leak or restart loop.

- **Exact offline session resume (plan/152)** — Start session now opens a
  terminal in the original folder and runs `pi --session <id>` when the
  room registry has a stored Pi session ID. Session replacement refreshes
  the ID immediately. Older rooms open the same visible terminal with
  `pi --continue`, and the app/relay request shape is unchanged.

- **Home session slot: GitHub ref + activity stats (plan/149)** — the 40px
  letter avatar becomes a 44px rounded-square info slot with three mono
  lines. With a linked ref: `PR #70` / `#12` (PR slot wins the display,
  both slots kept), tap opens the URL. Without: turns / user-msgs / unread.
  Unknown values render `·`; a session with neither ref nor stats nor
  unread keeps the legacy initial avatar. New opaque `room_meta` keys
  `gh_ref` {pr, issue, source}, `gh_suggestion` (source `chat`, ephemeral,
  never persisted PC-side) and `stats` {turns, user_msgs}; relay passes
  them through with `git`-style absent-preserve / null-clear patch
  semantics, and the room keeper re-announces the registry's durable copy
  for offline tiles. **Ingest precedence manual > gh > chat**: manual via
  the new `set_session_ref_request`/`_result` pair (live room applies +
  pushes, any other room writes the plan/140 rooms registry directly —
  works offline, optional `cwd` creates the entry for pre-140 sessions);
  `gh pr view --json number,url,state` runs on the git-refresh cadence
  (missing binary/auth/repo changes nothing, errors nothing); the chat
  scan (user+assistant rows) only ever *suggests* from full GitHub URLs
  and `owner/repo#123` — a bare `#123` is rejected as ambiguous.
  Counters: turns on `agent_end`, user messages on `message_end`
  (role=user), pushed **only at turn boundaries**, seeded from the
  registry on reconnect (`max(registry, current)`). Unread is
  phone-local: a durable `read_markers` Hive box stores the last-read seq
  per `(epk, roomId)` (written on chat open, forward-only); unread = msgs
  box rows past the marker — never a stored counter (plan/111's 30-event
  sync would make phone-side totals systematically low). The plan/148
  cleanup dialog names the linked ref and warns when the PR's state is
  open/unknown. New public widgets: `_SessionSlot` (in `session_tile.dart`),
  `showLinkRefSheet` (in `link_ref_sheet.dart`).

### Performance

- **Streaming Markdown rendering** — upgraded `gpt_markdown` to 1.4.0 for
  incremental rendering, kept its theme stable across token updates, and
  adopted its built-in GFM link handling. Long responses now coalesce at
  50–100 ms instead of 16 ms while short replies remain responsive and final
  completion flushes immediately. This reduces CPU and allocation churn during
  long streams without removing live formatting.

### Fixed

- **Exact-resume terminal visibility** — Start session now opens a NEW visible
  Windows Terminal window (`-w new`, not a background MRU tab), so the resumed
  Pi process is visible on the PC as well as online in the app.

- **Home provider-error status**: failed LLM API turns now publish
  `room_meta.provider_error`, turning the live session slot/avatar red even
  when no chat is attached. A new turn or session clears the failure;
  reconnect and offline status colors retain their existing behavior.

- **PR #71 review fixes (plan/149 hardening)**:
  - **Relay**: a `gh_ref`/`gh_suggestion`/`stats` key explicitly cleared
    by a patch is now broadcast as an explicit `null` instead of being
    omitted — downstream treats absent as preserve, so a removed link or
    consumed suggestion never reached the phones before.
  - **Extension**: `gh pr view` refreshes a manual PR only when the
    repository identity (URL `owner/repo` prefix) matches — an unrelated
    cwd PR with the same number no longer overwrites a manually linked
    foreign-repo PR. Manual links and accepted suggestions now MERGE with
    the stored ref (linking a PR after an issue keeps both slots).
    Reconnects re-seed `gh_ref`/`stats` from the rooms registry before
    replaying the cached hello, so a ref applied through the device
    daemon while the session was offline survives the re-announce; and
    the keeper registration now persists the announced slot, so
    pre-connect turns are not lost when the process stops before the
    next `agent_end`.
  - **App**: linking an offline (keeper-held) session routes to the
    device daemon instead of the keeper (which only serves session_sync —
    the link used to time out). Unread fixes: a missing read marker no
    longer hides seq-0 rows; the marker is cleared when a room's history
    resets (new conversation); a ref-linked legacy tile still shows its
    unread; Home opens all rooms' msgs boxes before the first list so
    offline tiles show cached unread immediately; and the chat only
    advances the read marker while the app is foregrounded — keep-alive
    deliveries while the phone is locked stay unread.

- **Home: "Offline" filter tab reset to "Online" on every rooms persist** —
  `HomeViewModel._load()` (triggered via `PairingStorage.notifyListeners` from
  each non-identical `room_announced` persist in `ConnectionManager`) rebuilt
  the `HomeList` without the current `filter`, so any working-flag flip or
  keeper re-announce snapped the tab back to its default while the user read
  the offline list. `_load()` now carries the selected tab across reloads;
  only the first load (still `HomeLoading`) uses the `online` default.
  Regression test: `storage reloads preserve the selected tab`.

### Added

- **Offline session cleanup from the Home list (plan/148)**: long-press an
  offline tile, pick "Delete worktree & branch", confirm: the PC's device
  daemon runs `git worktree remove` + `git branch -D` + registry prune for
  that session's worktree, and the phone drops its cached room record in the
  same frame. Gating: the room's cwd must match a tracked worktree, the
  session must not be running, and no other LIVE session may own the folder;
  keeper-held (archive) rooms are eligible because transcripts live in
  `~/.pi/agent/sessions/<cwd>`, not in the worktree. Dirty worktrees are
  refused by git (nothing removed, message surfaced), and a session that
  comes back online between opening the menu and confirming aborts the
  action. Path matching normalizes separators (Windows `\` vs Pi `/`) and
  compares drive-letter paths case-insensitively. New public widget
  `CleanupWorktreeDialog` in `app/lib/ui/home/widgets/`.
- **Home tiles: context-window gauge (plan/147)** — a subtle full-height
  background wedge per tile (width = used fraction of the model's context
  window; user-tuned 17/24/35/50 pressure ladder, accent → warning →
  error with rising prominence at each step) plus the max context window
  behind the model name in the subtitle (`claude-sonnet-4-5 · 200k`).
  View-layer change on the existing `room_meta.context_usage` feed; the
  fraction falls back to `tokens/contextWindow` when `percent` is null
  right after compaction, and rooms without usage keep the old look.
  Review fix: usage never survives a model switch anymore — the
  extension tombstones `context_usage: null` alongside the new model, and
  both app merge paths (live update + rooms snapshot) drop cached usage
  that belongs to a different model, so a fresh model is never labeled
  with the previous model's window.
- **Home session tiles alternate git branch and model (shipped in app 1.4.1)**
  — the tile subtitle flips every 3 s between the posh-git summary
  (branch / ahead / behind / dirty / stash) and the selected model when a
  session publishes both, driven by a single ref-counted `_SubtitleClock`
  so every tile switches in lock-step (one coordinated alternation, not
  per-tile flicker). 300 ms crossfade; static precedence
  (git → model → "Last paired") when only one signal exists. The git
  snapshot used to fully replace the model subtitle, so the selected LLM
  was never visible in the session list while a git status was known.
- **Mermaid diagram previews via `show_file` (plan/144)** — the agent can now
  push a Mermaid source file (`.mmd`/`.mermaid`, or any file with
  `kind: "mermaid"`) to the phone, where it renders as an actual diagram
  instead of raw text. Rendering happens in a sandboxed WebView from a
  **bundled** mermaid.js copy: fully offline, `connect-src 'none'`, no CDN
  round-trip, `securityLevel: "strict"` labels. The diagram theme follows the
  app (dark/light), supports drag-pan / pinch-zoom / double-tap-reset, and
  parse errors surface as a readable in-page message instead of a spinner.
  Why bundled instead of CDN: the preview must work without network and must
  not break the HTML viewer's sandbox discipline.
- **Mermaid viewer gesture rework (plan/144 fix)** — on-device testing
  (Android/TLHC) showed the in-page touch handlers never see motion events:
  an ancestor gesture detector wins the arena and finger 2 never reaches the
  WebView at all. All motion gestures now run on the Flutter side via a raw
  `Listener` around the WebView and drive the page through `runJavaScript`
  (`mmdPan`, `mmdZoom` with a focal point); the page keeps only double-tap
  (zoom-in around the tap / back to fit) and desktop wheel zoom. ＋/－/fit
  buttons cover the no-gesture path, the initial view is centered (not
  top-left), and the swipe-down-to-dismiss detector is disabled for the
  Mermaid viewer (it starved the WebView's gesture arena).

### Changed

- **Waiting-for-you banners now also fire while the app is open** —
  on-device testing showed the orange tile dot alone is too easy to miss
  when the phone sits unlocked on the desk. Every rising edge notifies now
  (foreground and background); the only suppression left is the room whose
  answer sheet you already have open. The permission ask stays
  foreground-only (the OS dialog can't appear from the background), and the
  background snapshot still covers prompts that were already pending when
  the app connected.

### Added

- **Waiting-for-you notifications that actually fire (plan/141)** — the
  "Pi is waiting for input" banner now covers the flow where the orange dot
  appeared *before* you pocketed the phone: backgrounding the app snapshots
  every live waiting session and posts a banner for each (except the one
  whose answer sheet you already have open). Answering the prompt anywhere
  now also **clears** that banner from the tray. Because nothing ever asked
  for notification permission outside the keep-alive path, Android 13+
  installs could silently drop every banner — the app now asks once at the
  first waiting edge, and Settings gained a **Session alerts** row (state +
  re-request) as the recovery path after a denial.
- **Adjustable font size (plan 131, upstream #114)** — Settings → Display
  now has a **Font size** row with four presets (Small / Default / Large /
  XL). The preset composes onto the system text scale — it multiplies the
  OS accessibility setting instead of replacing it — and applies live to
  every piece of app text (chat, settings, dialogs), no restart needed.
  The 12.5 pt monospace chat text was hard to read on phones, and iOS
  offers no per-app text size for Flutter apps.
- **Blocker diagnosis for `register_ack` timeouts** — when the local
  broker has a listener that cannot answer (a suspended or
  event-loop-blocked leader), the join failure now names the process
  holding it instead of leaving you to hunt for it. On Linux it walks
  `/proc` within a 250 ms budget and reads the cmdline (Node reports
  "MainThread" in `comm`, which identifies nothing in `ps`); on Windows —
  this fork's named-pipe addition — it asks the kernel for the server pid
  of the pipe (`GetNamedPipeServerProcessId`, via a short-lived
  PowerShell probe, ~0.5 s) and classifies suspended / exited / running
  from the thread states. The advice is evidence-based: `kill -CONT`
  (Process Explorer Resume / `pssuspend -r` on Windows) only for a
  provably suspended owner; a busy one is described and left alone.
- **Adaptive keep-alive (battery & heat, plan 125)** — the phone ran hot
  and drained fast because five overlapping keep-alive mechanisms kept the
  cellular radio permanently awake. The relay heartbeat dropped 25 s → 60 s
  (`REMOTEPI_HEARTBEAT_SECS`, floor 30), the foreground service now runs
  only while the app is backgrounded, and "Keep connected in background"
  became a three-way toggle — Always / When charging (default) / Off — with
  a native charging probe + 60 s poll. Roughly halves inbound radio wakeups
  with no change to message delivery.
- **Steer vs Follow-up choice while working (plan 127)** — while the agent
  is working, a segmented **[Steer | Follow-up]** toggle above the composer
  lets you queue a message as the **next** turn (clock icon, "queued · next
  turn") instead of injecting into the running one (route icon; steer stays
  the default). Follow-ups drain in FIFO order when the current turn ends,
  attributed to their own bubble, and render consistently across paired
  devices. Image attachments on follow-ups are deferred to a later slice.
- **Notes on `ask_user` answers (plan 128)** — the clarification sheet now
  lets you attach a note to a question (pi-ask `Shift+N`) and to a selected
  option (pi-ask `n`), as an inline expandable "Add note" field with a chip
  when filled. A question note alone is a valid answer; an option note rides
  only its selected option (custom text on a single-select question still
  overrides the selection and drops it, matching pi-ask). The wire already
  carried `note` / `optionNotes` end-to-end — this fills the missing UI.

### Fixed

- **Failed mesh joins no longer leak or strand the broker (upstream PR
  #124 port)** — an unanswered registration leaked the client socket
  forever; a leader whose self-registration failed kept the broker path
  bound, so an idle session went on brokering the machine's mesh while
  reporting "join failed" to the user; and `/remote-pi`'s join closed
  its candidate only when superseded by a newer join. Every failure path
  now closes and releases — election only ever proved the endpoint was
  connectable, never that its owner was servicing anything (a suspended
  leader's listening instance completes the kernel-level handshake on
  POSIX and Windows alike).
- **`ask_user` sheet not appearing when backgrounded / on relaunch (plan 129)**
  — a clarification fired while the app was backgrounded or just relaunched was
  silently dropped (and never recovered): the request was delivered to a
  broadcast stream whose only listener was the per-route `ChatViewModel`, so
  with no chat open there was nothing to receive it — and even the plan/100
  reconnect replay landed on Home, with no listener. The current request is now
  a durable value in `SyncService` (mirroring `streaming`/`working`), so a
  missed request surfaces when the chat next opens; a flow that already resolved
  is correctly not re-surfaced.

### Fixed

- **app/assets/CHANGELOG.md was double-encoded** — the 1.4.1 backfill
  (e4ae5690) wrote the asset through a PS redirect, turning every non-ASCII
  char into mojibake (`â€”` for `—`, etc.); the in-app changelog viewer
  displayed the garbage. A one-shot cp1252→UTF-8 round-trip repaired all
  58 runs; shipped 1.4.1 APKs were unaffected (the release tag predates
  the backfill).

---

## [0.2.0] — 2026-07-30

### Added

- **PC mesh foundation** — the app is no longer tied to one PC. Pair
  multiple machines into a mesh of coding agents. The Owner-key syncs
  across your devices via platform credential stores (iCloud / Google),
  so reinstalling the app restores your peers automatically.
- **Cross-PC messaging** — send messages between coding agents on
  different PCs through the relay. Prefix addressing (`<pc>:<agent>`)
  routes envelopes across machines, with delivery ACKs so you know when
  a message arrived.
- **Daemon mode** — Pi can run as a background daemon so your mesh stays
  alive even when no terminal is open.
- **Multi-device chat** — pair multiple phones to the same Pi. Messages
  echo to every paired device so all views stay in sync.
- **Copy agent replies** — one tap on any assistant bubble copies the
  full reply to clipboard.
- **Jump to your messages** — ▲/▼ pill in the chat transcript jumps
  between your own questions instead of scrolling.
- **Pin projects to top** — tap the pin icon on any project to keep it
  at the top of the Projects list.
- **About & What's new** — Settings now shows the app version and an
  in-app changelog so you know what changed after an update.
- **Start session** — long-press an offline session to bring it back to
  life in its original working directory, with the full conversation
  history intact. Not a permanent pin — the session goes offline again
  after a PC restart.

### Changed

- Pi-extension upgraded to Pi SDK 0.83.
- Site messaging reframed: "mesh of coding agents," not "phone controls Pi."

### Fixed

- Chat transcript no longer duplicates or drops messages when paginating
  history.
- Pending message bubbles no longer get stuck after a network hiccup.
- Chat title no longer flashes the default on open.
- App no longer silently drops session history sync on cold start.
- Relay control frames deduplicated — fixes Android CPU spikes with
  multiple connected devices.
- Pairing no longer rejects a second phone pairing to the same Pi.

### Security

- Honest trust model: all user-facing copy now correctly describes TLS
  transport (not end-to-end encryption). The relay sees plaintext;
  self-hosting is the recommended path for sensitive deployments.

---

## [0.1.3] — 2026-05-22

### Added

- Privacy Policy and Terms of Service pages (`/privacy`, `/terms`).
- Site documentation layout improvements: sidebar + table of contents.
- Multi-platform Docker build for the relay (`linux/amd64`, `linux/arm64`).
- Relay published at `wss://relay-rp1.jacobmoura.work` (default community endpoint).
- Visual identity and launch icons for Android, iOS, and macOS.

### Changed

- Native display name "Remote Pi" applied across platforms.
- Pi-extension prepared for npm publishing.

### Fixed

- App: empty custom relay URL allowed in onboarding (previously rejected).

### Removed

- macOS desktop platform from the Flutter build (focus on mobile only).

[Unreleased]: https://github.com/jacobaraujo7/remote_pi/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/jacobaraujo7/remote_pi/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/jacobaraujo7/remote_pi/releases/tag/v0.1.3
