# Plan 178: History keeps the app's message id (`origin_id`)

## Context

A delegation sent from the side (plan 177, option C) is confirmed by the
Pi's echo. The echo goes out the moment the Pi accepts the message, for a
follow-up behind a running turn too (`main.ts`, the `user_message` handler).
So it is lost in one case only: the app was not connected to that device
at that moment, because it was closed or bound to another device.

The phone cannot settle such a row by itself. The Pi names a stored user
row by time (`id: "sync_<ts>"` in `_mapAgentMessagesToEvents`) and keeps
the app's id only while the message waits in its queue. A history re-sync
therefore never carries the id, and the row stays `in_flight` forever.

**A second, older problem has the same root.** The app stores the echoed
message under the app's id and the re-synced one under `sync_<ts>`. Two
keys for one message:

- **Twins in the transcript.** After a re-sync the same user message is in
  the box twice. `history_merge_regression_test.dart` asserts "no
  duplicate" for assistant rows only; its user row `u1` and its `sync_`
  twin both remain.
- **History never confirms a pending send.** `sync_service_test.dart`
  ("a history replay confirms a pending user send") passes only because it
  feeds an event whose id is the app's own, which no Pi sends.

## Decision

- **Owner, 2026-12-05: way 3** out of the three in plan 177 ("A lost
  echo"). The Pi remembers the app's id, and history carries it.
- **The ids do not change.** `origin_id` is one optional field on the
  existing `user_input` history event. `id` stays `sync_<ts>` and
  assistant `in_reply_to` stays as it is, so nothing that plans 128 and
  145 built on those ids moves. This is cheaper than plan 177 described
  way 3 ("changes history ids"), and it is what makes it safe to ship.

## Design

### Wire (backward-compatible addition)

```jsonc
{ "type": "session_history", "in_reply_to": "<uuid>", "events": [
  { "ts": 1712345678901, "type": "user_input",
    "id": "sync_1712345678901", "origin_id": "msg-1", "text": "…" } ] }
```

`origin_id` is the id the app sent in its `user_message`, the same one the
echo carries. It is absent for a row typed in the Pi's terminal or sent
over RPC, and for every Pi before this change. It is attached only when
known, so the text-only path stays byte-identical.

| Pi | App | Result |
|---|---|---|
| old | new | No `origin_id`. Exactly today's behaviour. |
| new | old | Unknown field, ignored. History rows unchanged. |
| new | new | A re-sync confirms the row, with or without the echo. |

### Pi: remember the id, then put it on the row

- **Track at acceptance.** Every accepted message is echoed exactly once
  through `_echoUserMessage`, with the app's id and text. That is the one
  hook: keep `{ id, text }` in a pending list there. It covers normal
  sends, steers, held follow-ups, images and the model override, with no
  branch of its own.
- **Match when the row appears.** The SDK persists the user row later
  (`onMessageEnd`, role `user`) with its own timestamp. Match it to a
  pending entry by text, oldest first. This is how steers are already
  matched (`_consumePendingSteerForStartedUser`), with one difference:
  **no fallback to the oldest entry**. A row typed in the terminal must
  never take a waiting follow-up's id.
- **Keep it beyond a restart.** The history buffer is rebuilt from the
  session file, so the link lives in a file of the extension's own:
  `~/.pi/piper/message-origins.jsonl`, one appended line per accepted
  message, `{ "session": "<session id>", "ts": <row ts>, "id": "<app id>" }`.
  It is loaded for the current session where `historyIndex` is reset, and
  forgotten with it (`_resetSessionForNew`). The SDK's session file is
  read, never written. A failed append is logged and costs only the id
  after the next restart.
- **Keyed by the session id, not the session file.** The SDK tells
  extensions about a row *before* it writes the session file, so for the
  first row of a new session there is no file to key by. The id is known
  since `session_start`, and the file is named after it. Found on the
  device on 2026-12-05; 0.10.8 lost that first link. Lines written by
  0.10.8 with the file path still count, since the path ends in the id.
- **Emit.** `_mapAgentMessagesToEvents` sets `origin_id` on a user event
  when the row's `ts` is in the map.

### App: read it, keep it, act on it

- **Protocol.** `UserInputEvt.originId`, parsed from `origin_id`.
- **Storage.** `MessageRecord.originId`, optional. Old rows have none.
- **Merge.** A history row whose `originId` equals a local row's `id` is
  that row: the local copy is kept (it is the richer one) and re-keyed to
  the history id, with the app id kept as an alias in the dedupe index.
  This removes the twins and lets a re-sync confirm a pending send for
  real. The alias is rebuilt from `originId` when the index is loaded.
- **Confirm a sent delegation.** `DelegationDelivery` treats a transcript
  row with `id == wireId` **or** `originId == wireId` as the echo.
- **Ask when nobody opens the room.** A row still `sent` one echo timeout
  after its send gets one `session_sync` for its room over the side path
  built for option C (`RoomWire.sendToRoom` + `awaitRoomFrame`). The
  newest page is scanned for a `user_input` with its `origin_id`. Without
  this step the row would wait until the user happens to open a room they
  are, by definition, not looking at. Not found is not failure: the row
  stays `in_flight` and is asked again on the next trigger.

## Steps with acceptance

### 1. Pi-extension

- `ext.pendingOrigins`, `ext.messageOrigins`, the track and match
  functions, the durable file, `origin_id` on the `user_input` variant of
  `SessionHistoryEvent`.
- **Acceptance** (vitest, driven through `_routeClientMessageFrom` and
  `onMessageEnd` with fake channels):
  - an accepted `user_message` followed by its user `message_end` puts
    `origin_id` on the history event;
  - a row typed in the terminal while a follow-up waits takes no id, and
    the follow-up's row gets its own;
  - after a simulated restart (map cleared, file kept) the history still
    carries the id;
  - the first row of a new session is written before any file on disk
    names it, and a link held only in memory is not dropped by the first
    read of the file;
  - a text-only session produces events without the key.
- `pnpm typecheck`, `pnpm test`, `pnpm build` green.

**Met.**

### 2. App, confirm from history

- `originId` on `UserInputEvt` and `MessageRecord`; the delivery
  predicate; the side `session_sync` check.
- **Acceptance**: a `sent` row is `delivered` when a history event for its
  room carries its id, through the open-room transcript and through the
  side check; a page without it leaves the row `sent`; the row is never
  sent again.

**Met.**

### 3. App, one row per message

**Its own PR.** It changes the transcript merge for every user, and the
lost echo was fixed without it.

- The re-key and the index alias.
- **Acceptance**: echo row plus re-sync leaves one user row, under the
  history id; `steer_consumed` and follow-up flags still find the row by
  the app id, also after a restart; the index survives a restart. The
  plan/128 test that fed an impossible event gets a real `sync_` id and
  asserts the truth.

**Met.** Each half has a test that fails without it: with the merge
disabled four tests fail, with the alias not rebuilt exactly the restart
test does.

Two limits, stated rather than hidden:

- **Twins already stored are left alone.** The merge never deletes on a
  same-session sync (plan 128), and un-deleting history is how earlier
  bugs were made. Collapsing them would be a separate, deliberate cleanup.
- **A message whose history row carries no `origin_id` still twins.** That
  is every message synced by a Pi before 0.10.9.

Each step lands as its own commit, and each new test is shown to fail
with its fix reverted. Step 3 touches the plan 128 merge and may be split
into its own PR if review wants it smaller.

### 4. Device check (manual, owner)

1. Send a message from the app, restart the Pi, reopen the room. The
   `session_history` reply carries `origin_id` on that row.
2. Queue a delegation to a room, close the app before the echo, reopen.
   The row turns `delivered` without opening that room.

**Run on 2026-12-05 (Fold3, extension 0.10.8), driven over adb.** The
install, a prompt that did not come from an app message adding no line,
and the file surviving a restart all held. One defect: of two app messages
to a brand-new session, the second had a line and the **first did not**.
The SDK writes the session file only after it tells extensions about the
row, so the first row of a new session had no file to key the link by. The
link stayed in memory, and the first read of the file dropped it. Fixed by
keying the record by the session id. Step 2 still needs an app build with
the app half.

## Security notes

- **`origin_id` grants nothing.** It says "the Pi accepted a message with
  this id". It rides in the same signed envelope as the rest of the page,
  so nobody can forge it who could not already forge the history.
- **The side check is a read.** `session_sync` changes nothing on the Pi,
  and its reply is unicast to the asker.
- **The origins file is not secret.** It holds ids and timestamps, no
  text, under the Piper home dir with the rest of the extension's state.

## DoD

- Steps 1 to 2 merged with their tests, and step 3 in a PR of its own;
  step 4 reported by the owner.
- `PROTOCOL.md` documents the field and the compatibility row.
- An extension release follows (owner's call), since the Pi half is inert
  until then.
- The statements corrected below are fixed wherever they were written.

## Corrections made alongside

Two things said during plan 177 were wrong, found while verifying this
plan:

- **"A follow-up is echoed when the running turn ends."** No. Every
  accepted message is echoed at acceptance. The wait that stays open is
  still right, for a socket that drops in that moment, but not because
  the echo is late.
- **"A row is confirmed when its wire id shows up in the room's
  history."** Already corrected in #158; this plan is the real fix.

## Next plans

- History pages older than the newest one in the side check, by paging
  backward from the send.
- Retention for `message-origins.jsonl`, if a line per message ever
  matters (about 70 bytes each; 10,000 messages is under 1 MB).
