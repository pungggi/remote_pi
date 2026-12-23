# Changelog

All notable changes to Remote Pi are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

For the canonical protocol specification, see [PROTOCOL.md](PROTOCOL.md).

---
## [1.6.9] - 2026-12-23

### Added

- **Attachments while a turn is running (plan/189)**: an image can be
  attached while the session is working or waiting for your answer. Before,
  the paperclip was grey for the whole turn.
  - **Pending**: the attachment waits in the composer with a `Pending` line
    that says how it will leave: steer or follow-up while a turn runs.
  - **Nothing is lost**: an attachment the Pi has not taken yet is listed
    above the composer until it leaves. It goes out by itself when the relay
    is back, or as the first message after the turn when the computer's
    extension cannot follow up with it. When the Pi does not confirm or
    refuses it, the row says why and offers "send again" and "discard".
    "Send again" runs the message once, also when the first confirmation
    was lost.
  - **Kept when the app is closed**: a pending attachment and its images
    are still in the composer when the app is killed and opened again.
  - **Stop**: a queued attachment stays in the composer when the turn is
    stopped, like the Pi terminal returns queued messages to its editor.
    An attachment or a text the computer had already taken comes back too,
    like a text you share into the chat. Nothing runs behind your back.
  - **Compatibility**: the extension sends one new message when you press
    Stop (`queued_returned`). An older app ignores it. A follow-up with an
    image needs remote-pi with plan/189. With an older one it is sent as the
    first message after the turn instead.

### Fixed

- **Answer the Pi's own questions from the phone (plan/190)**. A yes/no
  question that another Pi extension asks (for example "Save downloaded
  video?") could not be answered here. It opened only in the terminal, and
  the session waited.
  - **Now**: the question arrives as a card with `No` and `Yes`. The close
    button still cancels it. Either side can answer: an answer at the
    terminal closes the card.
  - **Lists and text prompts**: a choice list or a text prompt from another
    extension opens as a card too. A multi-line prompt starts with its
    existing text, so it can be edited instead of retyped.
  - **Needs remote-pi 0.10.20 or later on the computer.** With an
    older extension nothing changes, and `ask_user` cards work as before.

## [1.6.8] - 2026-12-22

### Added

- **Home status filter and sort by last use (plan/188)**: Home now has
  combinable `SHOW` chips (`Working`, `Online`, `Offline`) with counts over
  all sessions, plus a `SORT` toggle (`Name` / `Last use` with newest/oldest
  direction). Sorting by `Last use` shows a flat list with each session's
  last-use time (later of newest known message and last opened, or `unknown`
  sorted last) and keeps the grouping control visible but disabled. Filter
  and sort choices persist across restarts, and relay outages keep each
  session's last-known bucket.

- **Bass TAB sheets (plan/179)**: a transcription pushed as
  `bass-tab-v1` JSON used to open as raw text, which nobody can read on a
  phone. It now opens as a full-screen, interactive TAB sheet.
  - **How it arrives**: the Pi extension fills its TAB viewer template with
    the document and pushes the rendered page. The push stays
    `kind: "html"` with a new optional `viewer: "tab"` hint.
  - **Gestures**: one-finger drag pans, pinch zooms, and a zoom toolbar
    (＋ / − / fit) is always available. Zooming out never goes below
    fit-width.
  - **Offline**: the sheet renders fully offline in the sandboxed viewer,
    like HTML pages and Mermaid diagrams.
  - **Chat card**: TAB pushes show a "Bass TAB" label and a music-note icon.
  - **Save / Share**: exports `<name>.tab.html`.
  - **Compatibility**: older apps ignore the hint and open the same page as
    a plain HTML document, whose own zoom buttons still work.

### Fixed

- **A cleaned-up offline session no longer stays or comes back as a second
  tile** (plans 148 and 158 regression, app part).
  Cleaning up a session under "Unknown provider" often did nothing visible,
  and sometimes a second tile appeared next to the live session.
  - **Keeper flag**: `RoomInfo.copyWith`, `==` and `hashCode` ignored
    `keeper`. A room-meta update or a rename on a keeper mirror (the
    sessions listed under "Unknown provider") turned it into a plain cached
    room. `RoomEnded` then kept it as a duplicate next to the live session.
  - **No resurrection**: `RoomEnded` now persists the removal of a keeper
    mirror, so a cold start no longer restores it.
  - **No re-add**: deleting a cached room also drops it from the live set,
    so the next rooms snapshot cannot bring the tile straight back.
  - **Needs remote-pi 0.10.19 or later on the computer** for the other half
    of the fix: that release frees the keeper room before answering
    `forget_room_request`. With an older extension, the tile can stay until
    the keeper's next sweep.
- **"Start session" and "Open terminal" survive a reconnect and heal a
  silent device daemon** (issues #154 and #144, app part).
  - **Wait instead of "offline"** (issue #154). The action channel follows
    the app's WebSocket, and a reconnect that landed between the Home
    screen's checks and the send made the app throw "offline" before
    anything was sent. On 2026-11-30 and 12-01 that answered a "Start
    session" tap on a paired phone whose link was back seconds later. A
    dispatch with no channel now waits up to 5 s for the link and sends
    then. The request stays pinned to the peer and room it was made on: a
    link that comes back on another session does not receive it. Nothing
    is ever re-sent.
  - **Repair where the user is** (issue #144). Only the Projects screen
    restarted a device daemon that was registered, alive and not answering;
    Home answered a bare "timeout" after 15 s. Both Home actions now use
    the same repair. When only the supervisor's keeper mirror holds the
    device room, the daemon is restarted before the first send. When the
    daemon holds its room and does not answer, it is restarted and the
    request is retried once. A start or a terminal is not idempotent, so
    never more than once. Two actions share one restart.
  - **Say what happened.** "Not connected to the relay yet. Try again in a
    moment.", "No answer from <name>. It may be offline or busy; try
    again." and "The device daemon on <name> was restarted but did not come
    back." replace "offline", "timeout" and a silent wait. A toast says
    "Restarting it…" while a repair runs. A reconnecting app is no longer
    told to start the supervisor on its computer.
- **HTML viewer: vertical scrolling and panning now reach the page.** A
  swipe-down-to-close gesture sat above every HTML document and took the
  touch away from it, so a long page could not be scrolled and a pan/zoom
  sheet could not be dragged up or down. A fast downward drag even closed
  the viewer.
  - **What changes**: for HTML and Mermaid documents the close gesture now
    applies to the top bar only. The content area belongs to the page.
  - **Unchanged**: the Close button, and swipe-down for text, Markdown and
    PDF documents.

---
## [1.6.7] - 2026-12-08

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
  - Two new durable boxes, `delegation_queue` and `manager_audit`. Both are
    additive: nothing existing changes shape, and opening creates them.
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
    `~/.pi/piper/message-origins.jsonl`, keyed by the session id, and
    `session_history` carries it as `origin_id` on `user_input`. Ids are
    unchanged, so nothing built on `sync_<ts>` moves, and an old app
    ignores the field. Shipped in remote-pi 0.10.9.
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
  - Both halves need remote-pi 0.10.9 or later on the computer. With an
    older version the app behaves as 1.6.6 did: a message sent from the
    side that loses its echo stays in flight, and a message of yours that
    was echoed still shows twice once the room's history is re-synced, for
    example after leaving and reopening the room.

## [1.6.6] - 2026-11-26

### Added

- **Timestamps in the chat (plan/172)**: your messages and the assistant
  replies now show when they happened (`Tue 14:03:12`). An expanded tool call
  shows when the model issued it and, on the next line, when it actually ran
  and for how long (`reply Tue 14:03:05`, then
  `ran Tue 14:03:12 → 14:03:19 · 6.8s`). A running tool counts up live.
  Collapsed tool calls stay one line without a time.
  - The PC now stamps its live frames with its own clock. Before, live rows
    used the phone's clock and replayed history the PC's, so with clock
    drift a reply could show up before its question.
  - A tool call replayed from history used to show when the model started
    replying, not when the command ran. For parallel calls that run one
    after another, that could be minutes off. The start is now exact.
  - Tool calls logged by an older SDK keep their end time. The start shows
    as unknown instead of being guessed.
  - New switch in Settings: "Show message timestamps" (on by default).
  - Exact times need a pi-extension release with plan/172. With an older
    extension the app falls back to the time a frame reached the phone.

---
## [1.6.5] - 2026-11-24

### Added

- **Ask and waiting notifications are heads-up (plan/171)**: when a session
  is blocked on your answer (a clarification question or a waiting prompt),
  the notification now pops up as a banner with a sound instead of sitting
  silently in the notification shade. It uses a new "Action required"
  channel, which you can tune in the system settings. "Task finished"
  notifications stay quiet as before.

---
## [1.6.4] - 2026-11-23

### Added

- **Ask notifications for ANY session (plan/170)**: when an agent's
  clarification prompt (ask_user) opens in a session you are NOT currently
  viewing, the phone now finds out anyway: the PC broadcasts a hint on the
  always-on device channel, the app raises a notification and marks the
  session's Home tile in amber. Tapping opens that chat, where the question
  sheet appears as usual. Answering (or the session moving on) clears the
  badge; opening the chat self-heals a stale one. Requires the PC-side
  update (device daemon) for the hints.

---
## [1.6.3] - 2026-11-23

### Added

- **Projects self-repair (plan/168)**: when the device daemon is dark, the
  Projects screen diagnoses the failure (no relay connection vs "Device
  daemon offline on <peer>"), auto-fires ONE restart after a 10 s grace
  via the new `daemon_control` action, waits ≤10 s for the daemon to
  re-announce and retries the list once, then falls back to a Retry
  restart button. Relay-side errors show no repair affordance — there is
  no channel to send it on. Requires the PC-side update (keeper
  control-presence) for the dark-room path.

### Fixed

- **Fallback provider section no longer shows usage (plan/165)**: sessions
  from pre-161 extensions (no provider info) land in a mixed fallback
  section on Home — it previously displayed one account's plan quota in
  its header as if it applied to all of them; now it shows none.

---
## [1.6.2] - 2026-11-08

### Fixed

- **File cards could never appear (plan/162)**: the PC pushed file
  references under the wrong wire key (`fileId` instead of `file_id`), so
  the app silently dropped every reference — no card, no download, ever.
  The PC now speaks the correct key; the app also accepts the old one, so
  new app + not-yet-updated PC still works. Re-send a file after both
  ends updated (restart the Pi session on the PC).

### Added

- **Binary file cards (plan/162)**: agents can now send ANY file to your
  phone, not just viewable documents — `.jwlibrary` backups, zip archives,
  APKs, office docs up to 50 MiB. The chat shows a File card; opening it
  offers **Save** (Downloads) and **Share** (e.g. share a `.jwlibrary`
  backup directly into JW Library). No preview, by design.
- **Open after save (plan/163)**: after saving a file to Downloads the
  viewer now also offers **Open** — hands the file to the right Android app
  for its type (document viewer, ZIP manager, JW Library, …). If no app
  can open it, a toast says so and the file stays in Downloads.

### Changed

- **Provider-grouped Home (plan/161)**: sessions now group by provider
  first and model second — `GROUP BY` offers `Provider | Repo`. Your
  subscription usage (line, bar, reset chip) now shows ONCE on the
  provider header instead of repeating under every model. If a Pi runs
  an older extension that does not report providers, its sessions fall
  into an "Unknown provider" section at the end of the list. Your saved
  "group by model" choice carries over to the new provider view.

## [1.6.0] - 2026-11-07

### Added

- **File transfer PC→Phone (plan/158)**: documents the agent shows you
  (`show_file`) now arrive as lightweight reference cards — bytes are pulled
  from the Pi only when you open, save, or share the file. Big PDFs (up to
  20 MiB, chunked at 1 MiB) cross the relay reliably; no more silent drops
  of large files. File cards survive app restarts and re-syncs.
- **Save to Downloads** in the document viewer (system Downloads folder,
  duplicate names deduped automatically) alongside Share.

### Changed

- **Session-completion notifications default ON** (`notifydefault`): the
  per-session completion toggle now defaults to enabled — a missing
  `notify_prefs` key counts as ON; only an explicit opt-out disables a
  session. Previously the default was OFF and no toggle UI ever shipped,
  so completion banners never fired in practice.
- **Contextual permission ask**: on Android 13+, the first time a task
  finishes while the app is foregrounded, the app asks (once per install)
  for the notification permission — reusing the same durable flag as the
  waiting-for-input banners, so one ask or denial covers both features
  and neither ever re-nags. Denials are recoverable via the OS
  notification settings for the app.

## [1.5.6] - 2026-11-06

### Fixed

- Cleanup menu entry could vanish after the first cleanup until an app restart.


## [1.5.5] - 2026-11-06

### Added

- **Clean up session (plan/158)**: one long-press action on offline tiles
  now removes the worktree + branch (when tracked), makes the computer
  FORGET the session (it won't reappear in this list anymore), and deletes
  the phone copy — replacing "Delete session (local only)" and "Delete
  worktree & branch". Chat history on the computer is opt-in (checkbox,
  off by default). A Home app-bar action cleans up ALL finished sessions
  at once with per-session results.

## [1.5.3] - 2026-11-01

### Changed

- **Plan-usage header, round two**: windows at 0% are hidden (space —
  the monthly MCP marker is 0% almost always), the bar likewise skips
  0% lanes, and the countdown reads `⏳ 2h 14m` instead of `resets
  2h 14m`.

## [1.5.2] - 2026-11-01

### Changed

- **Plan-usage header tweaks (review feedback)**: the usage line is
  centered in the group header, each window (`5h 3% · wk 4%`) now gets
  its own color by how full that window is, and the hairline bar follows
  the shortest window available (5h, else weekly, else monthly) rather
  than the busiest one.

## [1.5.1] - 2026-11-01

### Changed

- **PR #89 review — the group-header "resets 2h" countdown now ticks**
  every minute (a header-local timer, active only while a live countdown
  is rendered) instead of freezing until the next 10-min usage push.

### Added

- **Subscription usage on Home's model groups (plan/156)**: model-group
  headers now show the provider's plan quota — every window the provider
  reports (5h prompts, weekly tokens, monthly MCP credits on z.ai) — with
  a subtle pressure bar and reset countdown. It appears only while at
  least one session in the group is online, so stale offline caches never
  read as live quota. z.ai GLM Coding Plan is supported first; more
  providers can follow.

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
