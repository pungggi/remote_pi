# 189 — Attachments while a turn is running

## Context

While a session shows `working…`, the phone's composer refuses attachments.
The paperclip is grey for the whole turn. Paste and share still reach the
composer, so the block is partial, which makes it harder to understand.

Two more problems sat behind it. Both were found while checking the path
against the real Pi SDK (1.10.0 and 1.11.0).

- **A follow-up with an image was refused.** The extension answered
  `unsupported_followup_image`. The app does not know that error, so the
  bubble waited for its echo and was reaped after 20 seconds. The attachment
  was gone and nothing said why.
- **The extension could lose a message without noticing.** `pi.sendUserMessage()`
  returns `void`. When the SDK refuses the prompt, the rejection goes to the
  host only (the TUI or the RPC client), never to the extension that called.
  The extension had already echoed the message as accepted, so the phone
  showed it as delivered. Two ways to hit this:
  - the follow-up drain handed the message over without a delivery mode from
    `agent_end` and `turn_end`. The SDK's run is still active there and
    rejects a plain prompt. This lost text follow-ups too, not only
    attachments.
  - any message submitted while a manual compaction runs. The SDK refuses
    every prompt until the compaction is over. The queue drains ran inside
    the `session_compact` handler, where the SDK still refuses.

Owner request (2026-12-22): attachments must be possible at any time. They
are accepted at once and shown as pending in the composer. Delivery is
reliable, and nothing is lost.

## Owner decisions

- **Any time.** Attachments can be added while the session is Working or
  Waiting, and while it is idle.
- **Pending in the composer.** The attachment is accepted immediately and
  shown as pending until it is delivered.
- **Reliable delivery.** Into the running turn as steer or follow-up with
  the attachment, when the SDK carries it. Otherwise automatically as the
  first message after the turn ends. The user never resends.
- **Nothing is lost.** Not when the turn ends between selecting and sending,
  not when the app goes to the background, not when the relay reconnects.
  A failed delivery keeps the attachment pending and says so.
- **Protocol stays additive.** An older extension with the new app, and an
  older app with the new extension, keep working. They degrade to
  queue-until-turn-end and never drop the attachment.

Out of scope: video and generic files (no consumer in the agent, plan/30),
a binary relay channel, and the Stop semantics of plan/135.

## What the Pi TUI does

Read in the installed 1.11.0 (`dist/modes/interactive/interactive-mode.js`).

- **An attachment is part of the prompt.** A pasted image becomes a
  temporary file whose path is inserted into the editor text (L2665 to
  L2710). The editor never locks because the agent runs.
- **Enter steers, Alt+Enter follows up.** While the agent works, `Enter`
  sends `prompt(text, { streamingBehavior: "steer" })` (L2913) and
  `Alt+Enter` sends `followUp` (L3940). The image path rides along in both.
- **Queued input stays visible as pending.** Above the editor the TUI lists
  `Steering: …` and `Follow-up: …` lines until the SDK takes each one
  (L4153, L4157).
- **Escape gives queued input back.** Aborting returns queued messages to
  the editor instead of sending them (L2606).
- **Compaction is a hold, not a loss.** While a compaction runs the TUI
  keeps what the user submits in `compactionQueuedMessages` (L2904, L3931)
  and sends it after the compaction.

The app follows each point:

| TUI | App |
|---|---|
| The editor takes an attachment at any time | The paperclip works while Working and Waiting |
| Queued input is listed as pending | The attachment preview says `Pending` and how it will leave. An attachment the Pi has not taken is listed above the composer |
| Escape returns queued input | Stop keeps a queued attachment in the composer. It is not sent behind the user's back |
| Compaction keeps submitted input | The extension holds the message and hands it over when the SDK is ready |

## What the SDK does

Probed with an in-memory session and a fake provider, on 1.10.0 (the CI
lockfile) and 1.11.0 (the install). The event traces are identical. Line
numbers are `dist/core/agent-session.js` of 1.11.0.

Reproduce with `node scripts/sdk-prompt-gate-probe.mjs` in `pi-extension/`
(after `pnpm build`, for the part that runs the extension itself). Pass the
path of another install to compare versions. The probe is a manual tool: it
is not part of the build or the test run, and it writes nothing under the
real `~/.pi`.

- **Steer and follow-up carry images.** `_queueSteer` (L1973) and
  `_queueFollowUp` (L1988) push the images next to the text. The run loop
  delivers them, and the user row keeps its image.
- **`agent_end` is still inside the run.** `_isAgentRunActive` drops in
  `_emitAgentSettled` (L787), and `ctx.isIdle()` is false at `agent_end`.
  A plain prompt there is rejected by `_queuePrompt` (L1861) with
  `Agent is already processing. Specify streamingBehavior`. With a mode the
  SDK queues it and runs it before the run settles.
- **A manual compaction refuses prompts.** `prompt()` throws `Cannot submit
  a prompt while compaction is in progress` (L1791). The handler
  `session_compact` is emitted before the SDK clears that state (L2495
  against L2511). `ctx.isIdle()` is false there and `ctx.signal` is unset.
- **A live probe exists.** `ctx.isIdle()` and `ctx.signal` read the session
  at call time. Streaming has a signal, compaction has none.
- **Rejections are invisible to extensions.** The runtime catches the
  promise and reports `event: "send_user_message"` to the host only (L2965).
- **The built extension was run against the real SDK too.** With one owner
  attached, a follow-up with an image sent while a run was active was parked,
  handed over at `agent_end` and run with its image (`ack(then this;img=1)`).
  A message submitted during a manual compaction was held by the gate, which
  read `isIdle=false signal=none` on the real ctx, and delivered after it.
  Zero refusals reached the host in both cases.

## Rules

Each rule has tests named after it, on the side that owns it.

- **R1**: attachments can be added at any time, also while Working or Waiting.
- **R2**: the attachment is accepted immediately and shown as pending in the
  composer until it is delivered.
- **R3**: delivery is reliable. Steer or follow-up with the attachment when
  the SDK carries it, otherwise automatically as the first message after the
  turn ends. The user never resends.
- **R4**: nothing is lost when the turn ends between selecting and sending,
  when the app goes to the background, or when the relay reconnects. A
  failed delivery keeps the attachment pending and says so.
- **R5**: the protocol stays additive. An older extension with the new app
  and an older app with the new extension keep working. They degrade to
  queue-until-turn-end and never drop the attachment.

## Design

### App: the composer

- **The paperclip ignores the session status.** `attachEnabled` in
  `input_bar.dart` drops `!widget.streaming`. A closed channel and an
  attachment already waiting still grey it out.
- **The preview says what will happen.** A status line reads `Pending`,
  `Pending · steers the running turn` or `Pending · follows the running
  turn`, following the Steer / Follow-up toggle. This is R2 before the
  send.
- **The mode is decided at send time, not at pick time.** `InputBar._submit`
  reads `widget.streaming` when the user presses send. A turn that ended
  while the picker was open makes the message a normal one.

### App: parked attachments

An attachment the Pi has not accepted belongs to the composer, not to the
transcript. The SyncService queue owns it, like the queued follow-ups. The
UI only shows it.

- **Domain.** `PendingAttachmentStatus` and `PendingAttachment` in
  `lib/domain/session_state.dart`: id, text, every image, a status and a
  detail.
- **Queue.** `SyncService` keeps one record per attachment send. While the
  phone waits for the echo the record is in flight. When the Pi has not
  taken the message the record is parked, per session, and published on
  `pendingAttachmentsStream`.
- **One id for every attempt.** A send is repeated under its own id, so the
  echo of any attempt confirms the one message and nothing is duplicated.
- **In memory, like the composer draft.** Parked attachments survive a
  session switch and backgrounding. After an app restart the ones whose
  optimistic row is still pending are parked again from that row.

| Status | When | What the row says | Leaves |
|---|---|---|---|
| `waitingForConnection` | No channel, or the channel died under the send | Waiting for the relay. Sent as soon as Pi is reachable. | By itself, on the next connection |
| `queuedUntilTurnEnd` | An extension before plan/189 refused the follow-up | Queued for after the turn. Sent when the turn ends. | By itself, when the turn ends |
| `notDelivered` | No echo in time, the Pi refused it, or the turn was stopped | Not delivered: and the reason | Only when the user sends it again |

Where each rule lives in the data layer:

- **R3, send.** `sendMessage` gives an attachment its own path,
  `_sendAttachment`. Steer and follow-up put the images on the wire
  unchanged.
- **R4, relay.** No channel, or `send` throws: the attachment is parked as
  `waitingForConnection`. `_onlineActivated` sends it when the relay is back.
- **R5, older extension.** `unsupported_followup_image` for a send the Pi
  has not echoed parks it as `queuedUntilTurnEnd`. The warning row is not
  written, because the parked row says it. When the turn ends
  (`agent_done`, or the relay's `working=false`) the attachment leaves as a
  normal message after `parkedSendDelay` (500 ms).
- **R4, no echo.** `_onSendTimeout` still removes the optimistic bubble. An
  attachment is parked as `notDelivered` instead of vanishing with it.
- **R4, refusal.** `internal_error` for a send the Pi has not echoed parks
  it with the Pi's reason. Two codes only. A provider error names the turn's
  id too, but that turn exists because the message was accepted.
- **R4, Stop.** `Cancelled` parks the stopped turn's own unconfirmed
  attachment. One queued for after the turn becomes `notDelivered`, like the
  TUI's Escape.
- **R4, delivered after all.** The echo, or a history row with that
  `origin_id`, drops the parked record.

### Extension

- **A follow-up keeps its image.** `PendingFollowUp` carries `images`. The
  `unsupported_followup_image` refusal is gone.
- **The drain names its mode.** `_maybeDrainFollowUp` hands over with
  `deliverAs: "followUp"`. Idle, the SDK ignores the mode and starts a turn.
  Streaming, it queues the message and runs it before the run settles.
- **Nothing is handed to an SDK that refuses it.** `_sdkAcceptsPrompts()`
  reads `ctx.isIdle()` and `ctx.signal`. While a compaction runs the message
  is echoed as accepted and held in `ext.heldUserMessages`. A poll of 250 ms
  hands it over when the SDK takes prompts. The queue drains use the same
  gate, which also fixes the drain inside `session_compact`.
- **Unknown is accepted.** No probe, a stale ctx or an older SDK means the
  handoff goes through exactly as before.
- **A failed manual compaction closes the `working` bracket.**
  `session_compact_failed` with `reason: "manual"` publishes
  `working=false`. Before, an idle Pi could look working for good, and the
  app parked follow-ups for a turn end that never came.
- **An image-only steer gets its `steer_consumed`.** The pending label used
  to stay until the whole run ended, because an empty caption could not be
  matched. The row is now matched by its image block.

## Compatibility

| Pi extension | App | Behaviour |
|---|---|---|
| older | new | Steer with an image and a normal send work as before. A follow-up with an image is refused, the app queues it until the turn ends and sends it as a normal message |
| new | older | Unchanged. The older app keeps its paperclip grey while Working. What it sends through paste or share is now accepted as a follow-up too |
| new | new | Attachments ride steer, follow-up and normal sends. Nothing is handed to a compacting SDK |

No wire field was added or changed. The message shape
(`user_message` with `images` and `streaming_behavior`), the echo and the
`unsupported_followup_image` error code all exist since plans 30 and 127.

## Expected structure

```text
app/lib/
├── domain/session_state.dart              ← PendingAttachmentStatus, PendingAttachment
├── data/sync/sync_service.dart           ← attachment send path, parked queue, triggers
├── ui/chat/states/chat_state.dart        ← ChatReady.pendingAttachments
├── ui/chat/viewmodels/chat_viewmodel.dart← stream + retry / discard commands
├── ui/chat/chat_page.dart                ← forwards list + commands to InputBar
└── ui/chat/widgets/input_bar.dart        ← gate, status line, parked rows
pi-extension/src/
├── extension-state.ts                    ← PendingFollowUp.images, held messages + poll
├── main.ts                               ← hand-off entry, SDK gate, drain mode, compact_failed
└── index.ts                              ← session_compact_failed forwarder
```

No new dependency on either side.

## Steps with acceptance criteria

1. **Extension: attachments on every path**
   - A follow-up with an image while working is queued with its image. No
     error reaches an owner.
   - The queued follow-up is handed over with its image when the turn ends,
     under `deliverAs: "followUp"`, and is not echoed twice.
   - A follow-up with an image while idle starts a normal turn.
   - A steer with an image is handed over as steer and leaves the running
     turn's id alone.
   - A text follow-up drained at `agent_end` names `followUp` too.
2. **Extension: nothing goes to an SDK that refuses it**
   - While the SDK compacts, a message is echoed, held, and handed over
     once the SDK takes prompts.
   - Held messages keep their order. A held message found while the SDK
     streams again is queued as steer.
   - A queued follow-up whose turn ends inside a compaction is delivered
     after it.
   - A failed manual compaction publishes `working=false`.
   - A stop forgets held messages.
3. **App: composer**
   - The paperclip is enabled while Working and while Waiting. A closed
     channel still greys it.
   - An attachment picked while working shows `Pending` and its delivery
     mode, and follows the toggle.
   - An attachment picked while working and sent after the turn ended goes
     out as a normal message.
   - Sending while working carries the attachment in the chosen mode.
4. **App: parked attachments**
   - An older extension's refusal parks the attachment. When the turn ends
     it leaves by itself, as a normal message, under the same id.
   - No channel, or a channel that dies: parked, then sent on the next
     connection.
   - No echo: kept as `notDelivered` with a reason. A retry reuses the id.
   - A pending row with an image found at session load is parked, not reaped.
   - A refusal keeps the Pi's reason. A provider error is not mistaken for
     one.
   - An echo for a parked id drops the parked record.
   - Stop does not send a queued attachment.
   - Parked attachments stay with their session across a switch.
   - A text-only send keeps the behaviour of plan/32.
5. **Verification**
   - `flutter analyze` with no new issue.
   - `flutter test` green.
   - `npm test` and `npm run typecheck` green.

   Run on 2026-12-23, on the owner's Windows machine (Flutter 3.44.6,
   Node 24.16.0):

   - **flutter analyze**: 4 infos, all present on `main` before this
     plan (`protocol.dart`, `chat_page.dart`, `font_scale.dart`,
     `home_viewmodel.dart`). 0 new.
   - **flutter test**: 1490 passed, 0 failed. 27 of them are new (composer
     10, data 14, ViewModel 3).
   - **npm run typecheck**: clean.
   - **npm test**: 2111 passed, 15 failed, 35 skipped. The 15 also fail on
     the untouched base on this machine (run twice before any change).
     `entry_lazy`, `supervisor`, `supervisor_backoff` and `e2e` pass alone.
     The rest are in `extension.test.ts`: 5 s timeouts under load, four
     `model meta` tests that point `PI_CODING_AGENT_DIR` at a POSIX path,
     and tests that depend on the local mesh state of this PC.

## Known limits

- **A parked attachment lives in memory.** It survives a session switch and
  backgrounding like the composer draft. An app kill is covered only through
  the optimistic row, which keeps the first image.
- **`notDelivered` is not retried by itself.** The phone cannot tell a lost
  frame from a lost echo. Sending again on its own could double the message,
  so the user decides with one tap.
- **A send that reaches the Pi is out of the phone's hands.** An extension
  before plan/189 can still lose it during a compaction. The new one cannot.
- **Steer while Waiting arrives after the prompt.** The SDK takes a steer
  after the current assistant turn and its tool calls. A prompt that blocks
  the turn is one of those calls.
- **UI strings are English literals**, like the rest of `InputBar`.

## DoD

- [x] Each rule R1 to R5 has a failing test first, then passes.
- [x] `flutter analyze`: no new issue.
- [x] `flutter test`: green.
- [x] `npm run typecheck`: clean. `npm test`: green except the failures the
      untouched base shows on this machine (see step 5).
- [x] `CHANGELOG.md` and `app/assets/CHANGELOG.md` have an entry under
      Unreleased.
- [ ] Manual check on the phone (see the PR).

## Next plans

- **Persist parked attachments** with every image, if an app kill with a
  multi-page attachment in the composer ever bites.
- **A binary relay channel** (plan/30, track 2) once attachments grow past
  one compressed image.
- **General files as attachments**, once the agent can read a file the
  phone sends.
