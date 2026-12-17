# Plan 182 — Busy peers: inbox notice, early read with seen receipts, ACK queue state, AGY nudge preview

## Context

`agent_send` returns `received` as soon as a broker wrote the envelope to the
target's socket (`broker.ts` `_route` and `_sendAckToSender`). For a busy Pi
peer the message then waits in `MeshDeliveryController.pending` until
`agent_end` plus a live `ctx.isIdle()` (plan/150). That is a closed decision:
no busy-drop, no replay, one FIFO owner per session.

Three gaps remain on top of it:

- **The busy model is not told.** A Pi agent has no tool for its own inbox
  (`get_messages` exists only on the MCP server that AGY peers use). It reads
  the message when its turn ends, even if the turn runs for twenty minutes.
- **The sender cannot tell "queued" from "read".** `received` carries no busy
  state and no queue depth. The broker knows `busy` from plan/180 presence but
  drops it at the ACK (`AckBody = { type, status, target }`).
- **AGY peers are nudged without content.** The `PreInvocation` nudge
  (`agy-plugin/scripts/mesh_hook.mjs:425`) names a count and the senders, so
  every interrupt costs a `get_messages` round trip.

The ChronoChess manager session reported this on 2026-12-15 after control
messages to busy peers went unanswered for the length of a turn.

## Scope

| Part | Content | PR |
|---|---|---|
| A | Inbox notice in the model context of a busy peer | PR1 |
| B | `mesh_inbox_peek` / `mesh_inbox_take` plus a `seen` receipt | PR1 |
| G | Docs: what "next turn" means per peer kind, and the countermeasures | PR1 |
| D short | `agent_send` ACK reports the target's `busy`, `busy_since`, `queue` | PR2 |
| E | AGY `PreInvocation` nudge with sender and content preview | PR3 |

Not commissioned and not part of this plan: steer on interrupt (C), a
blackboard file (F), the full receipt chain (`handled`, `message_status`,
`agent_status`).

## Design decisions

1. **Default delivery stays as plan/150 built it.** A busy peer still gets
   everything at idle through the drain. Early read is an extra, explicit
   path. Nothing steers a running turn (C is not commissioned; plan/150:58
   defers it).
2. **The inbox notice exists only in the context hook.** `pi.on("context")`
   in `index.ts` (it already strips internal messages) appends one synthetic
   message when the FIFO is non-empty. The hook only changes what is sent to
   the model, so the notice never reaches the transcript or the session
   file. With an empty FIFO the hook returns today's result unchanged and an
   idle session pays nothing (plan/180's zero-bloat rule stays true).
3. **Two tools, hand-written JSON Schema** (plan/143: no typebox). `peek`
   lists, `take` reads and removes. A taken envelope cannot be delivered a
   second time, because the drain only ever sees what is left in the FIFO.
4. **`seen` means "read early and taken over".** `take` sends one receipt per
   envelope: an ordinary envelope with `body: { type: "seen" }` and
   `re = <message id>`, addressed to the exact `from` the message carried
   (the same rule ACKs use for cross-PC aliases). It is neither a reply nor a
   "handled". Normal idle delivery sends no receipt, so traffic stays at one
   envelope per message.
5. **A receipt never starts a turn.** A receiving Pi intercepts `seen` before
   delegation tracking (plan/180 `recordReply`) and before `owner.deliver`,
   stores it in a bounded in-memory ring buffer, and shows it through
   `mesh_inbox_peek` and the next inbox notice. Receipts are informational
   only: any peer can send one, so nothing may gate on it.
6. **Wire changes are additive.** The `seen` body, the presence fields
   `busy_since` and `queue`, and the ACK fields are optional. A pre-182 Pi
   peer delivers a `seen` body as a small ordinary message at its next turn
   and never sends one itself.
7. **D stays short.** The ACK reports the target's published presence at ACK
   time. Who ACKs and when does not change (plan/25 and plan/34 untouched).
8. **E reuses the wake preview format.** The `PreInvocation` nudge gains a
   bounded content block. No priority field is introduced.

## Expected structure

- `pi-extension/src/session/mesh_delivery.ts`: FIFO entries carry an arrival
  time; new `peek()`, `take(id?)`, `notice(now)`, and an `onDepthChange`
  listener (used by PR2).
- `pi-extension/src/session/inbox_tools.ts` (new, light): the two tool
  definitions and their text output.
- `pi-extension/src/session/receipts.ts` (new, light): the `seen` ring buffer.
- `pi-extension/src/extension-state.ts`: `seenReceipts` on `ext`.
- `pi-extension/src/index.ts`: the context hook appends the notice; registers
  the two tools next to `registerAgentTools` (about line 439).
- `pi-extension/src/main.ts`: intercepts `seen` in `peer.onMessage` (line
  5646), before `_deliverMeshMessageToAgent` (line 5528).
- `pi-extension/src/mcp/mesh_server.ts`: drops `seen` from the AGY inbox.
- PR2: `peer_limits.ts`, `peer.ts`, `mesh_node.ts`, `broker.ts`, `main.ts`
  (publish sites 3664 and 3877), `mesh_server.ts`, `session/tools.ts`.
- PR3: `pi-extension/agy-plugin/scripts/mesh_hook.mjs` and its tests.
- Docs: `pi-extension/skills/agent-network/SKILL.md`, `PROTOCOL.md`, root
  `CHANGELOG.md`.

## Steps

### PR1: A + B + G

1. **FIFO with arrival time and a read API** (`mesh_delivery.ts`)
   - `pending` becomes `{ env, at }[]`. `deliver()` stamps `at`.
   - `peek()` returns `{ id, from, re, ageMs, preview }` per entry and does
     not mutate anything.
   - `take(id?)` removes and returns one entry (the oldest when `id` is
     omitted) and leaves the order of the rest untouched. Empty FIFO or
     unknown id: `null`, nothing changes.
   - AC: unit tests in `mesh_delivery.test.ts` for take-one, order of the
     rest, a later drain delivering only the rest, take on empty, and
     "take everything, then no wake is requested". The existing plan/150
     tests stay green without edits.

2. **Inbox notice** (`mesh_delivery.ts`, `index.ts`)
   - `notice(now)` returns `null` for an empty FIFO.
   - The hook asks the controller bound to its own `pi` (a non-creating
     lookup on `MeshDeliveryRegistry`). On `null` it returns today's
     result. Otherwise it returns a new array with one appended custom
     message `remote-pi:inbox-notice`, `display: true`, so it reaches the
     model like a delivered mesh message does.
   - Text, bounded to three entry lines of 100 characters each:

     ```text
     [remote-pi inbox] 2 mesh messages are waiting behind this turn (oldest for 4 min), not delivered yet.
     - C:\work@orchestrator: "Can you check the build and …"
     - C:\work@reviewer: "Review of PR 12 is done, result …"
     Read one now with mesh_inbox_take({ id }) (it sends the sender a seen receipt), or list them with mesh_inbox_peek(). Leave them and they are delivered when this turn ends.
     ```

     With unread receipts it adds one line: `Seen by its recipient: 1 of
     your messages (mesh_inbox_peek shows which).`
   - AC: `notice()` unit tests (empty, ages, truncation, `+N more`). An
     extension test captures the `context` handler and asserts: empty FIFO
     returns the same array; non-empty appends exactly one entry; the session
     file contains no `inbox-notice` after the turn; the receipt line appears
     when a receipt exists.

3. **Tools and `seen` receipt** (`inbox_tools.ts`, `receipts.ts`, `main.ts`,
   `mesh_server.ts`)
   - `mesh_inbox_peek` takes no parameters and returns
     `{ waiting, seen }` as details plus a readable text.
   - `mesh_inbox_take({ id? })` returns the message in the drained-message
     format (`meshMessageForAgent`), so the reply instructions are
     identical. It then sends the receipt with `peer.send(env.from,
     { type: "seen" }, env.id)`: fire and forget, no ACK wait. A failed
     receipt send logs a warning and does not fail the take.
   - Not joined: the same refusal text `agent_send` uses.
   - `main.ts` handles `body.type === "seen"` with a UUID `re` right after
     the broker-event block, records it, and returns.
   - `mesh_server.ts` does the same before its conversational inbox, so an
     AGY sender is not shown `{"type":"seen"}` as a message.
   - AC: `tools.test.ts` covers empty, one, many, unknown id, not joined,
     and "take sends exactly one receipt with `re` = the taken id". An
     extension test asserts an incoming `seen` envelope never reaches
     `owner.deliver`, never calls `recordReply`, and shows up in `peek`. A
     `mesh_server` test asserts `seen` is not added to the AGY inbox.

4. **Docs (G)**
   - `SKILL.md` (lines about 150 and 170) and a new section "While the
     recipient is busy":
     - **Pi recipient**: `received` means queued in the peer's inbox. It is
       read when the peer's current turn ends. While busy, the peer sees an
       inbox notice on every further model call and may read early with
       `mesh_inbox_take`, which sends you a `seen` receipt.
     - **AGY recipient**: nudged at its next tool boundary with count,
       senders, and a preview. It reads with `get_messages`.
     - **`received` is not "read"**. Countermeasures: put a deadline in the
       message, keep turns short, keep non-urgent state in a blackboard
       file, and check `mesh_inbox_peek` for receipts instead of re-sending.
   - `agent_send` description and `promptSnippet` in `session/tools.ts`:
     "queued behind the peer's current turn" instead of "an upcoming turn".
   - `PROTOCOL.md`: a section "Inbox access while busy and seen receipts
     (plan/182)" with the `seen` body, the exact-`from` rule, and the
     old-peer behaviour.
   - AC: no sentence in `SKILL.md` claims a busy Pi reads mid-turn without
     `take`. Quoted tool outputs match the real output.

5. **Validation in both modes** (live, scripted, evidence in the PR)
   - Receivers: a throwaway headless worker from
     `spawn_worktree({ headless: true })`, and a TUI `pi` in a PTY. Each runs
     one long tool call (`Start-Sleep 45`) and then reports.
   - The sender (this session) sends a question during the sleep, then asks
     the receiver to `take` and answer with `re`.
   - Checks per mode: the notice text is in the model call after the tool
     result; `take` returns the message; the answer carries `re`; the
     sender's `peek` lists the receipt; the idle drain delivers nothing a
     second time; the receiver's session file has no `inbox-notice`.
   - Never used as a target: `chronochess-ai_work_assistant` and
     `chronochess-ai_work_orchestrator`.

### PR2: D short

1. **Presence**: peers publish `busy_since` (ms epoch, with `busy: true`,
   cleared with `busy: false`) and `queue` (own inbox depth, on every depth
   change including `0` after a drain). Touch points are the plan/180 path:
   `peer_limits.ts` bounds, `peer.ts` `PeerMetaPatch` / `updateMeta`,
   `mesh_node.ts`, `broker.ts` peer record and `peer_meta` handler, and the
   publish sites in `main.ts`.
2. **ACK**: `_sendAckToSender` adds `busy`, `busy_since`, `queue` from the
   target's record. `asAckBody` parses them optionally. `_formatAck` prints
   `received (peer busy since 4 min, 2 queued ahead of yours)` for a busy
   target, bare `received` for `busy: false, queue: 0`, and `received (busy
   state unknown)` when the fields are absent.
3. **MCP peers**: `mesh_server.ts` publishes `busy` from the conversation
   state (`busy` or `idle`, written by the AGY hook) and `queue` from
   `unreadCount`.
   - AC: broker test for the ACK fields and for their absence on a legacy
     peer; tools test for the three text forms; `mesh_server` test for
     publishing on state and count change; live check against a sleeping
     headless worker (busy) and an idle one (bare `received`).
   - Not done: roster propagation of the two new fields, `handled`, new ops.

### PR3: E

1. **Nudge preview** (`mesh_hook.mjs`)
   - `PreInvocation` appends up to three previews, in the line format
     `buildWakeNotificationMessage` uses. The inbox store already cuts a
     preview at 120 characters; the hook's bound is 300. The preview block
     yields when it would push the nudge past 1.2 KB. The senders in the
     first line are not bounded, as before. The `Stop` path is unchanged.
   - The hook script is standalone (it runs under AGY's node without the
     bundle), so the formatting is ported and a comment in both places
     keeps them in sync.
   - AC: `agy_plugin.test.ts`: unread messages give sender plus preview, a
     block past the cap loses its last lines, none give `{}`; `Stop` output
     is unchanged.

## DoD

- `pnpm typecheck` and the full test suite are green. The plan/150 delivery
  tests are unedited.
- Both modes are validated with transcript excerpts in the PR.
- An agent that never calls the new tools behaves as on `main` today, except
  for the notice text while messages wait.
- No new dependency. `index.ts` imports nothing heavy (plan/143).
- `SKILL.md`, `PROTOCOL.md`, and the root `CHANGELOG.md` are updated.

## Risks and limits

- **Cost of the notice**: up to three lines with id and preview, about 300
  tokens in the worst case with long addresses (about 130 for one message),
  and only while messages wait. While a receipt is unread, one short sentence
  is added, also when nothing waits.
- **Long generations are not interrupted.** The notice shows at the next
  model call, the same limit steer has.
- **Receipts can be forged.** They are informational only.
- **Take, then session reset**: the message survives only in that session's
  transcript, like any delivered message (plan/34 is non-durable).
- **Old Pi peers** get a `seen` body as a small JSON message.
- **AGY targets** show `busy state unknown` in the ACK until PR2 lands.

## Decisions on the open points (approved 2026-12-16)

1. Receipts only on `take`. Normal idle delivery stays silent.
2. `mesh_inbox_take` without `id` takes the oldest message only.
3. Order: PR1 and PR3 in parallel on separate branches off `main`. PR2
   follows PR1, because it uses the inbox depth.
4. E applies to the existing `PreInvocation` nudge. No priority field.

## Amendments after the review of PR1 (2026-12-16)

An independent reviewer found four MEDIUM issues in PR1. Three of them
change decisions above. They are recorded here instead of being edited in
silently.

1. **Receipt shape (decision 4)**: the receipt body is
   `{ "$rp_seen": "<taken message id>" }` with `re: null`, not
   `{ type: "seen" }` with `re = <id>`. Reason: a peer on an older build
   correlates any envelope by `re`, so the first shape let a receipt resolve
   a pending `agent_request` and settle a delegation. The reserved `$rp_` key
   also keeps an ordinary reply with `type: "seen"` from being dropped.
2. **Receipt line of the notice (decisions 2 and 5)**: the line repeats on
   every model call until the agent peeks or the turn ends, and it is a
   notice of its own while the inbox is empty. Reason: shown once, it was
   gone before a stateless model could act on it, and a sender's inbox is
   usually empty. Only a receipt that a model call showed is retired at the
   end of the turn. One that arrived after the last model call is shown in
   the next turn.
3. **Bounds**: `mesh_inbox_peek` prints at most 20 messages with a preview.
   The notice and the FIFO compute previews only for what they show.

Not changed, by decision: the tools are registered for every session like
`agent_send`, and the receipt store is per process like `ext.delegations`.

## Next plans

- `seen` on idle delivery, together with a durability decision.
- Opt-in steer on interrupt, after validation on a headless worker
  (plan/150:58, upstream pi#11831, pi#10317, pi#9886).
- Blackboard file (F) and the full receipt chain (D full).
