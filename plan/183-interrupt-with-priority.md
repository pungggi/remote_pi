# Plan 183 — Interrupt with priority: an urgent message reaches a running Pi agent before its next model call

## Context

Plan/182 closed the information gap around busy peers: the busy model gets an
inbox notice, it can read early with `mesh_inbox_take`, and the sender sees
the target's `busy` and `queue` in the ACK. Two things are still missing when
a correction is urgent:

- **The busy model must decide to look.** The notice only says that messages
  wait. Reading one costs a `mesh_inbox_take` call, and a model that ignores
  the notice reads the correction at the end of its turn.
- **The sender has no way to say "this one now".** Every message enters the
  same FIFO, behind messages that arrived earlier.

What Pi offers (1.10.0): `pi.sendMessage(msg, { deliverAs: "steer" })` queues a
message for delivery after the current assistant turn has executed its tool
calls, before the next model request. An extension cannot abort an in-flight
tool call: upstream pi#11831 and PR #9259 were closed, and only the
interactive submit path interrupts. So "interrupt" here means priority, not
abort.

Plan/150:58 deferred steering until the delivery ownership was stable, and
plan/182's "Next plans" list it. Plan/150's delivery rules stay as built: no
busy-drop, no replay, one FIFO owner per session.

## Scope

| Part | Content | PR |
|---|---|---|
| A | Wire marker, steer path on the receiver, `steered` receipt, presence field, `/remote-pi interrupt` | PR1 |
| B | Pi `agent_send` gets an explicit `interrupt` flag; the ACK text says what became of it | PR1 |
| C | AGY: MCP `agent_send` gets the flag; the AGY inbox puts urgent messages first; the nudge marks them | PR2 |
| G | Docs: `SKILL.md`, `PROTOCOL.md`, `CHANGELOG.md` | both |

Not part of this plan: aborting a run or a tool call, a priority field on
the envelope, interrupts for the mobile app's own steering, interrupts
for AGY targets beyond the inbox order.

## Design decisions

1. **Priority, not abort (owner, 2026-12-16).** A steered message stands in
   the model's context before its next request. A single long tool call or a
   long generation still finishes first. Nothing half done is ever cut off.
2. **On by default (owner, 2026-12-16).** This changes plan/150:58, which
   asked for opt-in. Reason given: no setup should be needed. Three guards
   replace the opt-in: the flag is explicit, the rate is limited, and every
   session can switch it off.
3. **Off switch per session, and a default for headless sessions.**
   `/remote-pi interrupt off|on|status` toggles `ext.interruptEnabled` for the
   running session. `REMOTE_PI_INTERRUPT=off` in the environment of a
   supervised daemon starts it with interrupts off, so a restart keeps that
   choice.
4. **Rate limit: at most 3 steered messages per agent run.** The counter
   resets at `agent_start`. A fourth urgent message in the same run waits in
   the FIFO like an ordinary one and sends no receipt. The limit is per
   target, not per sender, so one looping agent cannot flood a turn.
5. **Wire marker: the reserved body key `$rp_interrupt: true`.** Same
   convention as `$rp_seen` (plan/182 amendment 1). The key is additive: a
   Pi peer on an older build delivers the message as an ordinary one at the
   end of the turn, and the key is visible in its text. A sender's tool sets
   the key only when the caller passed `interrupt: true`. A model must never
   infer urgency from the body.
6. **The steer path bypasses the FIFO.** A busy Pi peer with interrupts on
   and budget left calls `owner.steer(env)` instead of `owner.deliver(env)`:
   `pi.sendMessage(meshMessageForAgent(env), { deliverAs: "steer",
   triggerTurn: true })`. `triggerTurn: true` closes the race with a session
   that became idle a moment ago: while a run is active the option is
   ignored, and an idle session starts a turn instead of storing the
   message. The message never enters the FIFO, so it cannot be delivered
   twice and the published `queue` does not change.
7. **An idle target is unchanged.** The message wakes the session through the
   drain, as any other message. No receipt is sent for that case.
8. **Receipt `{ "$rp_steered": "<message id>" }`.** The target sends it to
   the message's `from` when the steer call returned without error. It is
   recorded next to the `seen` receipts (plan/182 amendment 1): a receipt
   never starts a turn, never settles a delegation, and can be forged, so
   nothing gates on it. `mesh_inbox_peek` lists it.
9. **Presence field `interrupt`.** A Pi peer publishes `interrupt: true`
   while enabled and `false` while switched off. The ACK copies it into
   `details.interrupt` and the raw tail of the text. If the send was an
   interrupt and the ACK says `false`, the text says that the target has
   interrupts off and the message waits as an ordinary one. An absent field
   means unknown, never off.
10. **The user sees it.** A steered message is broadcast to the paired app
    like any mesh message (the `tool_request` pair at `main.ts:5559`) and
    triggers one `ctx.ui.notify` in the terminal, because the custom message
    itself is `display: false`.
11. **AGY targets: order and a mark, no steering.** The MCP inbox returns
    `$rp_interrupt` messages before the others, and the `PreInvocation`
    nudge starts with `URGENT` when the first unread one is urgent. It takes
    effect at AGY's next hook, as every AGY message does.

## Expected structure

- `pi-extension/src/session/interrupt_policy.ts` (new, light): the reserved
  key, `isInterruptBody`, `steeredReceiptBody`, `steeredReceiptId`, the
  limit constant.
- `pi-extension/src/session/mesh_delivery.ts`: `steer(env): boolean`, the
  per-run counter, reset in `agentStart`.
- `pi-extension/src/session/receipts.ts`: the second receipt kind.
- `pi-extension/src/main.ts`: the `interrupt` branch of the `/remote-pi`
  dispatcher (line 4160), the receive path `_deliverMeshMessageToAgent`
  (line 5540), the register options of the join (line 5660), the `interrupt`
  publish site, the environment default.
- `pi-extension/src/extension-state.ts`: `interruptEnabled`.
- `session/peer.ts`, `peer_limits.ts`, `broker.ts`, `broker_remote.ts`,
  `session/ack_state.ts`: the optional `interrupt` field, end to end.
- `session/tools.ts`: the `interrupt` parameter of `agent_send` and the ACK
  text rule.
- PR2: `mcp/mesh_server.ts` (tool parameter, tool registration),
  `mcp/inbox_state.ts` (order), `agy-plugin/scripts/mesh_hook.mjs` (mark).
- Docs: `pi-extension/skills/agent-network/SKILL.md`, `PROTOCOL.md`, the
  root `CHANGELOG.md`.

## Steps

### PR1: A + B + G

1. **Policy module.** Reserved key, body and receipt helpers, the limit.
   Acceptance: unit tests for a string body, a JSON body with and without the
   key, a key with a value other than `true` (not an interrupt).
2. **Controller `steer`.** Acceptance (`mesh_delivery.test.ts` pattern): a
   busy owner calls `sendMessage` once with `deliverAs: "steer"` and
   `triggerTurn: true`; the FIFO and `depth()` are unchanged; after the third
   steer `steer` returns `false`; `agentStart` resets the counter; a thrown
   error from `sendMessage` falls back to `deliver`, so nothing is lost.
3. **Receive path.** Order in `_deliverMeshMessageToAgent`: `steered`
   receipt, then the interrupt branch, then today's code. Acceptance
   (extension-level test): interrupts off, an older-style body, a budget of
   zero, and an idle session each take the ordinary path; an enabled busy
   session steers and sends the receipt to `env.from`.
4. **Receipt.** Acceptance: a `steered` receipt never reaches the agent or
   the delegation tracker; `mesh_inbox_peek` and the notice line show it next
   to `seen` receipts.
5. **Presence `interrupt`.** Acceptance: the register handshake and
   `updateMeta` carry it; the broker drops a non-boolean; `list_peers`,
   `localPeerInfos`, and the cross-PC inventory push carry it; the ACK text
   shows `interrupt=true|false` in the raw tail; the rule of decision 9 has
   tests for `true`, `false`, and absent.
6. **`agent_send` parameter.** Acceptance (`tools.ack_presence.test.ts`
   pattern): `interrupt: true` sets `$rp_interrupt` on the body; without the
   parameter the body is untouched; `agent_request` and broadcast never set
   it.
7. **Command and default.** Acceptance: the dispatcher test covers
   `interrupt`, `interrupt on`, `interrupt off`; a joining session reads
   `REMOTE_PI_INTERRUPT=off`; toggling publishes the new presence at once.
8. **Docs.** The skill names the three guards and the limit of decision 1;
   `PROTOCOL.md` documents the key and the field.
9. **Live validation before the merge (plan/150:58).** Two headless Pi
   sessions on an isolated named pipe: A runs a loop of short tool calls with
   two ordinary messages already waiting; B sends an ordinary message and
   then an interrupt. Acceptance: the transcript excerpt in the PR shows the
   interrupt in A's context before the three ordinary messages and before
   A's `agent_end`; B's `mesh_inbox_peek` shows the `steered` receipt; a
   fourth interrupt in the same run waits in the FIFO.

### PR2: C + G

1. MCP `agent_send` gets `interrupt` and sets the key. Acceptance: the
   existing `mesh_server` tool tests extend by one case.
2. The AGY inbox returns urgent messages first. Acceptance: unit test on
   `MeshInbox` with three unread messages.
3. The nudge starts with `URGENT` when the first unread message carries the
   key. Acceptance: `mesh_hook` test.

## DoD

- `pnpm typecheck` and the full test suite are green. The plan/150 and
  plan/182 delivery tests are unedited.
- A session that never sends an interrupt and never receives one behaves as
  on `main` today, except for one more optional presence field.
- No new dependency. `index.ts` imports nothing heavy (plan/143).
- The live validation excerpt is in PR1.
- `SKILL.md`, `PROTOCOL.md`, and the root `CHANGELOG.md` are updated.

## Risks and limits

- **A long tool call still delays an interrupt.** A ten minute build finishes
  before the model sees the message. This is Pi's steer boundary; the
  alternative, abort, was decided against.
- **Default on means every peer can speak into every running turn**, on this
  machine and cross-PC, up to three times per run. Accepted by the owner.
  The explicit flag, the limit, the off switch, the receipt, and the
  transcript keep it visible and bounded.
- **Steer boundary and tool batches.** Upstream pi#8166 reported a broken
  tool call pairing for a message injected into a tool batch. Pi delivers a
  steer after the batch; step 9 of PR1 includes a multi-tool batch to check
  it on the installed Pi.
- **Older Pi peers** deliver the key as visible text and do not steer.
- **The counter is per run.** A session that continues with several runs gets
  three per run.

## Decisions on the open points (approved 2026-12-16)

1. Effect: priority, no abort.
2. Interrupts are on by default; `/remote-pi interrupt off` and
   `REMOTE_PI_INTERRUPT=off` switch them off.

## Next plans

- Cross-PC check of the `steered` receipt on a phone that runs this build.
- An abort level ("stop now") if a real case needs it, with its own plan.
- A visible interrupt line in the app's chat, beyond today's mesh message
  row.

## Amendments after implementation (2026-12-16)

1. **`display: true` kept on steered mesh messages (decision 10).** Decision 10
   described the custom message as `display: false`, which would trigger
   `_isPureDataContextMessage` (`index.ts`) and strip any `remote-pi:*`
   message with `display: false` from LLM context. `meshMessageForAgent(env)`
   keeps `display: true`, while `_safeNotify` still surfaces a terminal
   notification alongside the app tool pair.
2. **Nested `"remote-pi interrupt"` command registration.** Beyond the
   `interrupt` branch in `dispatchRootCommand` (`main.ts`), `index.ts` also
   registers `"remote-pi interrupt"` and its argument completions for slash
   autocomplete (matching plan/159 and plan/180), updating `extension.test.ts`'s
   command-count assertion from 26 to 27.
3. **Wrapping of non-object bodies.** When `agent_send` is called with
   `interrupt: true` and a non-object `body` (such as a string), `withInterruptKey`
   wraps it as `{ message: body, $rp_interrupt: true }` so the wire marker can
   travel as a JSON key without mutating caller inputs.
4. **Isolated live validation setup (step 9).** `run-live-183.mjs` ran two
   real headless `pi 1.10.0 --mode rpc` processes against a scratch copy of
   `dist/` with `LOCAL_SESSION_NAME` overridden to a temporary pipe name and a
   deterministic local OpenAI-completions SSE server, keeping the real host
   broker pipe untouched and timing deterministic across the multi-tool batch
   and fourth-interrupt check.
5. **Idle wake and `Stop` continuation parity (decision 11).** Decision 11 now
   also covers the idle `mesh-watcher` wake notification
   (`conversation_registry.ts` / `watcher.mjs`) and the `Stop` continuation
   (`mesh_hook.mjs`), starting both with `URGENT` when the lead preview item
   is urgent.
6. **Strip spoofed `$rp_interrupt` keys when `interrupt !== true`.** Both
   `agent_send` implementations (Pi `tools.ts` and MCP `mesh_send.ts`),
   broadcast sends, and `agent_request` remove any caller-supplied
   `$rp_interrupt` property from object bodies via `withoutInterruptKey` unless
   `interrupt: true` is explicitly passed on unicast `agent_send`, so the
   explicit flag is the sole trigger.
