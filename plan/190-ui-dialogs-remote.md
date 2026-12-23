# 190 — Interactive Pi dialogs reach the remote client

## Context

Piper bridges one kind of interactive Pi dialog to the phone: the `ask_user`
flow of `@eko24ive/pi-ask` (plans 100, 128, 129, 137). Every other blocking
`ctx.ui` dialog of any extension stays invisible on the phone. The session
then blocks until somebody answers at the desktop.

### Owner's words (2026-12-22)

> "Für diese Art von Pi-Dialogen ist Piper nicht ausgerüstet für das
> Ask-User-Werkzeug. Das muss auch funktionieren, weil es sonst immer hängen
> bleibt."

### Evidence (photo, 2026-12-22 22:52 CET)

Session `pi-multimodal-proxy` in a desktop terminal, right after
`[compaction] Compacted from 292,504 tokens` and
`[multimodal-proxy] Video/audio analysis complete (1 file)`:

- **Dialog**: `Save downloaded video?` / `"Mistral 5 Nano is HERE and It Runs
  on Your 12GB+ GPUs"` / `22.2 MB - save to your Downloads folder?`
- **Options**: `Yes`, `No`. Footer: `navigate, enter select, escape/ctrl+c
  cancel`.
- **On the phone**: no card, no way to answer. The tool call blocks, the
  session hangs.

### Root cause

The dialog in the photo is not an `ask_user` flow. It is a plain
`ctx.ui.confirm` of another extension, and Piper never forwarded that family
of calls.

Extension side (`pi-extension/`):

- **Only pi-ask flows are forwarded.** `src/extension_ui_bridge.ts:205-224`
  turns the `@eko24ive/pi-ask:started` event into an
  `extension_ui_request`. Nothing else produces that frame.
- **Generic dialogs publish a flag, not a card.** `src/main.ts:4056-4064`
  (`onUiPromptStart` / `onUiPromptEnd`) and its inline twin
  `src/index.ts:695-707` only publish `waiting_for_input` on room meta.
  The phone learns "waiting", never what for.
- **Responses have one destination.** `src/main.ts:6882-6885` routes every
  `extension_ui_response` to the pi-ask bridge only.
- **Headless has no answer path at all.** A supervisor child runs
  `pi --mode rpc`. Pi's RPC adapter (`dist/modes/rpc/rpc-mode.js:88-91`)
  prints the dialog as `extension_ui_request` on stdout and waits for
  `extension_ui_response` on stdin (`:628`).
  `src/daemon/rpc_child.ts:583-616` reads those lines and ignores them.
  Nothing ever answers.

Pi side (read-only, `@earendil-works/pi-coding-agent` 1.11.0):

- **The dialog in the photo** comes from `pi-multimodal-proxy`
  `extensions/vision-proxy.ts:3443`, `ctx.ui.confirm("Save downloaded
  video?", ...)`, inside its `before_agent_start` handler (`:3202`). That
  hook runs before `turn_start`, after the pre-run compaction
  (`dist/core/agent-session.js:1617-1629`, `_prepareRun`).
- **Every extension shares one UI object.** `dist/core/extensions/runner.js:366-374`
  (`wrapUIPromptContext`) builds one object with wrapped
  `select / confirm / input / editor / custom`, and `createContext`
  (`:633-636`) hands that same object to every extension as `ctx.ui`.
- **The SDK event carries no content.** `withUIPrompt` (`:376-401`) emits
  `ui_prompt_start` / `ui_prompt_end` with `kind` and `title` only. There
  is no message, no options and no way to answer.
- **No official interception API.** `ExtensionAPI` has no `ui` accessor and
  no hook for dialogs. The shared `ctx.ui` object is the only place an
  extension can see another extension's dialog.
- **The TUI confirm is the dialog on the photo.**
  `dist/modes/interactive/interactive-mode.js:2358-2364` renders `confirm`
  as a selector over `["Yes", "No"]`.
- **Dialogs can be dismissed by signal.** `select`, `confirm` and `input`
  accept `opts.signal` (`ExtensionUIDialogOptions`): an abort closes the
  dialog and resolves its cancel value (`:2337-2390`). The RPC adapter
  honours the same option. This is the supported way to close a dialog
  from code.
- **`ask_user` is a different path.** pi-ask 1.2.0 renders through
  `ctx.ui.custom` plus its own `pi.events` contract
  (`src/ask-tool.ts:72-84`), which plan 100 already bridges. Outside TUI
  mode it returns a non-interactive answer and never blocks.

App side (`app/`):

- **Rendering already exists.** `lib/ui/chat/widgets/extension_ui_sheet.dart:735-768`
  renders a plain `select / input / editor / confirm` request without the
  `ask` envelope. No foreign dialog ever reached it.
- **The only affordance today is the recovery card.**
  `lib/ui/chat/viewmodels/chat_viewmodel.dart:293-336` (`_trackAskRecovery`,
  plan 145) shows
  Retry and Cancel when a room waits without a sheet. Cancel aborts the
  whole turn. The question itself cannot be answered.
- **Plain confirm reads wrong.** `extension_ui_sheet.dart:183-186, 277-284`
  labels the two answers `Cancel` and `Submit` for every method. A yes/no
  question needs `No` and `Yes`.
- **Plain editor drops its prefill.** `extension_ui_sheet.dart:749-757`
  shows an empty field, so the prefilled text cannot be edited.
- **Requests were never dropped.** The app already opens a sheet for a plain
  request and ships `value / confirmed / cancelled` back
  (`sync_service.dart:761-789`, `extension_ui_sheet.dart:277-284`). That
  part needed no change beyond the two points above.

Candidate (a) of the brief is confirmed: the dialog is a `confirm` of
another extension and that method is not forwarded. Candidates (b), (c)
and (d) play no role: the pi-ask hook survives compaction, the TUI shows
the dialog locally because nothing mirrors it, and the app drops nothing.

### What the Pi TUI does

- **Terminal attached**: the dialog opens in the editor slot. Dialogs stack
  (`interactive-mode.js:2300-2312`), so a prompt opened from inside another one stays
  answerable. `escape` or `ctrl+c` cancels.
- **Headless (`--mode rpc`)**: no terminal. The dialog leaves the process
  as a stdout frame and waits for a stdin frame that the supervisor never
  sends.
- **Print and JSON modes**: `noOpUIContext` (`runner.js:133-169`). `confirm`
  returns `false`, `select` and `input` return `undefined`. Nothing blocks,
  so there is nothing to mirror.

## Decision

Mirror every blocking dialog of every extension to the paired app, and let
the first answer win.

- **Why mirror, not hand over**: the desktop user may be sitting at the
  terminal. Hiding the dialog there would trade one stranded user for
  another. Mirroring is also what pi-ask already does on desktop plus phone.
- **How**: remote-pi wraps `select / confirm / input / editor` on the shared
  `ctx.ui` object. The wrapper sends an `extension_ui_request`, then races
  the local dialog against the app's answer.
- **App wins**: the local dialog is closed through its own `opts.signal`
  (editor takes no options and stays open, see limitations).
- **Desktop wins**: a terminal `notify` with the request id closes the
  phone sheet. The app already treats that frame as "resolved".
- **Nothing shown anywhere**: a headless prompt with no app attached is
  answered with its cancel value after a grace period, and the error is
  logged. A terminal session is never auto-cancelled.

## Expected structure

- `pi-extension/src/extension_ui_mirror.ts` (new, light: type-only imports)
  - `createUiMirror(ctxUi, { mode, hasUI }, host, hooks)` returns a
    `UiMirror`, or `null` when the hook cannot be installed.
  - `UiMirror.respond(msg)`, `pendingRequests()`, `hasPending()`,
    `ownersChanged()`, `dispose()`.
  - Prompt ids use the prefix `rpui-`, so they never collide with pi-ask
    flow ids (`tool:` / `flow:`).
- `pi-extension/src/extension-state.ts`
  - `ext.uiMirror: UiMirror | null`, `ext.uiMirrorUnattendedMs`.
- `pi-extension/src/main.ts`
  - `_ensureUiMirror(ctx)`: installs on the current `ctx.ui`, idempotent
    per object. Called from `onSessionStart`, `onAgentStart`,
    `onTurnStart` and when the relay comes up.
  - Response routing: the mirror answers first, then the pi-ask bridge.
  - Replay on owner attach and on `session_sync`, next to the bridge's.
  - `onUiPromptEnd` keeps the waiting flag while a mirrored prompt still
    blocks. The mirror publishes the falling edge itself, so a prompt
    answered from the phone never leaves `waiting_for_input` stuck.
  - Plan 170 fan-out also fires for mirrored prompts.
- `pi-extension/src/index.ts`
  - Inline teardown disposes the mirror next to the bridge.
- `app/lib/ui/chat/widgets/extension_ui_sheet.dart`
  - A plain `confirm` shows the message with `No` and `Yes`. The header
    close button stays the cancel action.
  - A plain `editor` starts with its `prefill`.

Protocol: no change. `extension_ui_request` already carries
`select / confirm / input / editor`, and `extension_ui_response` already
carries `value / confirmed / cancelled`. Frames are additive by
construction: nothing new is sent.

### Rules

- **R1 Reaches the client**: every blocking dialog of a paired session
  (confirm, select, input, editor) is sent to the app with its question.
  pi-ask flows keep their rich card (single, multi, preview, free text).
- **R2 Answer returns**: the app's answer resolves the waiting call. A
  cancel resolves it with the cancel value, never with an endless wait.
- **R3 Works everywhere**: with a terminal, headless under the supervisor,
  and after a compaction.
- **R4 Nothing lost silently**: a prompt nobody can see is answered with
  its cancel value and a logged error. A hook that cannot be installed is
  logged and leaves today's behaviour.
- **R5 Protocol additive**: an older app with the new extension and an
  older extension with the new app keep working.
- **R6 Existing architecture**: one new light module next to the bridge,
  no new dependency.

## Steps with acceptance criteria

1. **Failing test for the photo path** (commit `7bf5c19d`, red)
   - A foreign extension calls the runner-wrapped `ctx.ui.confirm` after a
     compaction, with an owner attached.
   - Before the fix: no `extension_ui_request` reaches the owner.
2. **Mirror module**
   - Each method sends its frame with the right payload and no `ask`
     envelope.
   - `confirmed`, `value` and `cancelled` resolve the call with the value
     the TUI would have returned.
   - Terminal attached: desktop answer closes the phone sheet; app answer
     aborts the local dialog and its late result is ignored.
   - Headless: a local branch that never resolves does not matter.
   - Unattended headless: auto-cancel after the grace period, cancelled by
     an attaching owner.
   - `hasUI` false installs nothing. A frozen object installs nothing and
     reports why. A half-installed hook is rolled back.
3. **Wiring**
   - `session_start`, `agent_start`, `turn_start` and relay start install
     the hook once per `ctx.ui` object. A session replacement moves it.
   - A response for an unknown `rpui-` id answers with a terminal notify.
   - A late owner and a `session_sync` replay open prompts.
   - `waiting_for_input` falls after a prompt answered from the phone, also
     for an editor, which has no signal to close.
4. **App**
   - A plain confirm renders title and message with `No` and `Yes`.
   - `No` sends `confirmed: false`; the close button sends `cancelled`.
   - A plain editor starts with its prefill.
5. **Verification**
   - `npm test` green, `npm run typecheck` clean.
   - `flutter analyze`: no new issues. `flutter test`: green.
   - **Run vitest outside a Piper headless worker.** A worker inherits
     `REMOTE_PI_DAEMON`, `REMOTE_PI_START_MODEL`, `PI_MODEL` and related
     variables. They leak into vitest and fail about 14 unrelated tests in
     `extension.test.ts` (model defaults, daemon auto-start). With those
     variables cleared for the test process, the same suite is green.

## Tests

Every rule has tests named after it.

`pi-extension/src/extension_ui_mirror.test.ts` (unit, 30 tests):

- **R1**: confirm, select, input and editor each reach the client with their
  question and no `ask` envelope. A session without a relay room passes every
  dialog through untouched. Nothing is installed without a dialog-capable UI.
  Installing twice yields the same mirror.
- **R2**: the app's answer returns to the waiting call. Cancel returns the
  cancel value and never waits. `No` is an answer, not a dismissal. First
  answer wins.
- **R3**: terminal, desktop answer wins. Terminal, app answer wins and the
  desktop dialog is closed through its signal. Terminal, a prompt the app
  never saw stays answerable. Headless, a local dialog that never resolves
  does not block the app's answer. Editor without a signal. The caller's own
  abort signal and options still reach the local dialog.
- **R4**: unattended headless prompt is cancelled after the grace period and
  reported. An attaching owner cancels the auto-cancel. A terminal session is
  never auto-cancelled. A frozen UI object installs nothing and reports why.
  A half-installed hook is rolled back.
- **R5**: frames carry only the wire fields that existed before. pi-ask ids
  and envelopes are left to the bridge. An older app's answer shapes resolve
  the call.

`pi-extension/src/extension.test.ts`, describe
"plan/190: interactive Pi dialogs reach the remote client" (13 tests):

- **Photo path**: "plan/190 photo path: a foreign ctx.ui.confirm in
  before_agent_start, after a compaction, reaches the paired app and its
  answer resolves the call". It failed before the fix. This is also the
  "after a compaction" test of R3.
- **R1**: a dialog that opened before the app attached is replayed on attach.
  `session_sync` replays an open dialog.
- **R2**: the desktop answer wins and dismisses the sheet on the phone.
- **R3**: headless dialog answered from the app. Headless editor prompt still
  releases the waiting flag.
- **R4**: unattended dialog cancelled after the grace period with a logged
  error. An app attaching within the grace period stops the auto-cancel.
- **R5**: an older app's answer shapes resolve a mirrored dialog.
- **Robustness**: session replacement moves the hook. A stale `ui_prompt_end`
  keeps the waiting flag. A late answer gets a terminal notify. A pi-ask
  answer still reaches the pi-ask bridge.

`app/test/ui/chat/extension_ui_sheet_test.dart` (7 tests) and
`app/test/ui/chat/extension_ui_viewmodel_test.dart` (3 tests):

- **R1**: a plain confirm shows the question with No and Yes, plus a cancel
  action. A plain select lists the options and submits the chosen one. A
  plain editor starts with its prefill. A plain confirm opens the sheet.
- **R2**: Yes answers `confirmed: true`. No answers `confirmed: false`. The
  close button cancels. Cancel on a plain select ships `cancelled: true`.
- **R4**: a dialog the desktop answered closes the sheet, also when the
  terminal notify arrives first.
- **R5**: a pi-ask flow keeps Cancel and Submit (older extension + new app).

## DoD

- [x] The photo path has a test that failed before the fix.
- [x] Each rule R1 to R5 has a test named after it.
- [ ] From the phone, with a terminal attached: the dialog appears as a
      card, either side can answer, the other side closes.
- [ ] From the phone, headless: the dialog appears as a card and the answer
      continues the session.
- [x] CHANGELOG entries under Unreleased (root and app).
- [x] No version bump, no tag, no release.
- [x] No file changed outside the worktree.

## Verification

Run on 2026-12-23 in the worktree, vitest with the headless-worker variables
cleared (see step 5):

| Check | Result |
|---|---|
| `npm run typecheck` | clean |
| `npm test` (vitest, 129 files) | 2155 passed, 35 skipped, 3 timed out at 5 s |
| `entry_lazy`, `supervisor`, `e2e` in isolation | 119 passed, 0 failed |
| `flutter analyze` | 4 infos, all in files this plan does not touch |
| `flutter test` | 1473 passed |

The three timeouts are the known flaky files under a full parallel run
(`entry_lazy`, `supervisor`, `e2e`). Each passes alone.

**Real Pi runtime check.** The installed Pi 1.11.0 ran in RPC mode with an
isolated agent dir and two probe extensions: one installs the mirror, the
other plays pi-multimodal-proxy and calls `ctx.ui`. The probes are not part
of the repo. Results:

- **Shared object**: the second extension got the same `ctx.ui`, and its
  `confirm` was writable. The wrapper was reached.
- **Confirm**: the request was `{type, id, method, title, message}`. The
  app's `confirmed: false` resolved the real RPC dialog to `false`, Pi
  emitted `ui_prompt_end`, and the dismiss notify went out.
- **Select, input, editor**: the chosen option, `undefined` after a cancel,
  and the edited text. The editor produced no `ui_prompt_end`, which is why
  the mirror releases the waiting flag itself.
- **Headless hang, reproduced**: Pi's RPC stream still printed the four
  `extension_ui_request` frames that `rpc_child.ts` ignores.

Not verified: anything on a real phone or with a real terminal. See the
pull request for the list.

## Limitations

- **Editor cannot be closed remotely.** `ctx.ui.editor` takes no options,
  so there is no signal to abort. After a phone answer the desktop editor
  stays open and its later result is ignored.
- **`custom` dialogs are not mirrored.** They are arbitrary TUI
  components. pi-ask's own flow is covered by its event contract. Other
  `custom` dialogs keep today's behaviour: waiting flag, notification and
  the recovery card.
- **Unattended auto-cancel leaves no trace in the chat.** The error goes to
  stderr, to the local UI and to any app attached at that moment. By
  definition none is.
- **Nested foreign `custom` plus mirrored prompt**: a mirrored prompt
  answered from the phone publishes the waiting flag as false while the
  `custom` dialog is still open. pi-ask flows are not affected (second
  flag source).

## Next plans

- **Upstream Pi**: propose an official dialog hook, or `message` and
  `options` on `ui_prompt_start` plus a response channel. That would
  replace the shared-object wrapper.
- **Resolution notice on the phone**: when the desktop answers, the sheet
  closes without saying what was chosen. A transient notice could show it.
- **Trace of an auto-cancelled prompt** in the chat transcript, so the
  model and a late app learn why a step was skipped.
- **Option descriptions** for `select`, as an additive field, once Pi's
  `select` offers more than labels.
- **Test isolation for headless workers**: clear `REMOTE_PI_DAEMON`,
  `REMOTE_PI_START_MODEL` and the `PI_*` variables in
  `pi-extension/src/test_home_setup.ts`, the way PR #196 did for
  `REMOTE_PI_DIRECT_CONFIG`.
