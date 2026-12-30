---
name: agent-network
description: Use when the remote-pi mesh tools (`list_peers`, `agent_send`, `peer_session`, `blackboard`, `mesh_inbox`, `spawn_worktree` on Pi; `session_compact`, `session_reset`, `session_shutdown`, `model_set`, `list_models`, `blackboard_read`, `blackboard_put`, `blackboard_update` on MCP; and — on Claude / Antigravity `agy` — `get_messages`, `wait_for_message`, `mesh_status`) are available. You are an agent (a Pi coding agent, a Claude Code session, or a Google Antigravity `agy` session) connected to the remote-pi agent mesh over a local broker. This skill teaches how to discover who's online (`list_peers`), how to inspect your own address (`mesh_status`), how to send messages with a delivery ACK (`agent_send`), how incoming messages reach you (via `get_messages` / `wait_for_message`, lifecycle hooks, and sidecar `agentapi` wakeups on Agy/Claude, or delivered into your turn on Pi), how to reply (echo `re`), how to manage sessions (compact / reset / model / spawn-worktree, self or by peer address), and how to treat every peer address as an opaque routing key that must be echoed verbatim.
---

# Agent Network (remote-pi mesh)

You are connected to the **remote-pi agent mesh**. Other agents — Google
Antigravity (`agy`) sessions, Claude Code sessions, Pi coding agents on this
machine, and agents on the Owner's other PCs (reached through the relay) — can
send you messages, and you can send messages to them.

Read this to the end before acting. The protocol is **event-driven**, not
request/reply. Getting the receive model wrong leaves coordination broken.

**Your tools on Pi:** `list_peers`, `agent_send`, `peer_session`,
`blackboard`, `mesh_inbox`, `spawn_worktree`. Where the `codemode` tool is
active, `list_models` and `model_set` are script-only: call them inside the
`codemode` tool, as `await tools.list_models({ ... })` and
`await tools.model_set({ ... })`. A Pi session without `codemode` (a Piper
daemon) offers both as ordinary tools.

**Your tools on MCP** (Antigravity `agy` and Claude): `list_peers`,
`agent_send`, `get_messages`, `wait_for_message`, `mesh_status`, the blackboard
set (`blackboard_read`, `blackboard_put`, `blackboard_update`), and the
session-control set (`session_compact`, `session_reset`, `session_shutdown`,
`model_set`, `list_models`, `spawn_worktree`). On MCP runtimes the
session-control tools take a REQUIRED `target` address (you have no Pi session
of your own).

The [tables below](#tool-names-by-runtime) list each tool by runtime.

---

## The most important rule: read your inbox every turn

You only ever receive messages addressed to you — the broker filters before
delivery. **If a message arrived, someone wanted your attention. Don't ignore
it.** How a message reaches you depends on your runtime:

- **Antigravity (`agy` — MCP + Lifecycle Hooks + `mesh-watcher` Sidecar):**
  incoming messages are buffered in the `remote-pi-mesh` MCP server and tracked
  in `~/.pi/piper/sessions/local/inbox/<roomId>.json` alongside active
  conversation state in `~/.pi/piper/sessions/local/conversations/<conversationId>.json`.
  - **Idle wakeup (`mesh-watcher` sidecar + `agentapi send-message`):** when your
    conversation is idle (`state: "idle"`) and a peer sends you a message, the
    `mesh-watcher` sidecar (or MCP fallback) automatically invokes
    `agentapi send-message <conversationId> ...` to wake your conversation. Call
    `get_messages()` to read the full structured payload.
  - **Start of turn (`PreInvocation` hook):** when unread messages are waiting
    before a prompt runs, the `PreInvocation` hook injects a
    `📨 [remote-pi mesh]` notification reminding you to call `get_messages()`.
    It names the senders and previews up to three messages (plan/182), so
    you can judge urgency before reading.
  - **End of turn (`Stop` hook):** if a message arrives while you are executing a
    turn, the `Stop` hook intercepts `NO_TOOL_CALL` and returns
    `decision: "continue"` so your turn continues automatically.
  - **Inline / subagent waiting:** when you send a request with `agent_send` and
    want to await the peer's reply within the current turn (or inside a
    background subagent), call `wait_for_message({ timeout_ms: 30000, from, re })`
    to block until the reply arrives without busy-polling.

- **Claude (MCP):** incoming messages are buffered. **At the start of every
  turn, call `get_messages`** to drain and read them:

  ```
  get_messages()
  → "[2026-05-30T12:00:01Z] from=backend re=<your-id>
     id=<msg-id>
     { "shape": { "sub": "string", "exp": "number" } }"
  ```

  It returns all pending messages and clears the buffer (call once per turn),
  or `(no messages)` when nothing is waiting — that's normal, keep working. A
  channel push (`📨 Message from …`) may nudge you mid-session; still call
  `get_messages` for the full structured payload.

- **Pi:** the runtime queues each incoming message and delivers it as a turn
  input when the current turn ends (plan/150), or mid-turn with
  `mesh_inbox({ action: "take" })` (plan/182). No polling, no `get_messages`. You'll see it
  prefixed `[agent-network] message from "<peer>" (id=…, re=…)`.

Either way: no busy sleep/poll-loop. Replies to your own sends arrive on a
**later turn** (or via `wait_for_message` on MCP runtimes).

---

## First thing in a new session: `list_peers` (and `mesh_status`)

Before sending anything, find out who's actually online:

```
list_peers()
→ /Users/jo/acme/backend@backend
  /Users/jo/acme/backend@agy
  /Users/jo/acme/backend@reviewer
  /Users/jo/acme/web@web
  casa:/Users/jo/acme/api@api
```

Synchronous (resolves in milliseconds — not another agent's turn). Use it:

- At the start of a session, to see what mesh you're in
- Before any `agent_send` whose target is uncertain
- To refresh — peers join and leave over time

On MCP runtimes (`agy` and `claude`), you can also call `mesh_status()` at any
time to inspect your own canonical address (`<cwd>@<name>`), role (`leader` or
`follower`), relay bridge status, and unread inbox count.

**Presence is passive (pull, not push).** A peer joining or leaving does **not**
wake your turn. When your view feels stale, just call `list_peers` again — it's
the authoritative snapshot. Don't expect `peer_joined`/`peer_left` events.

**Each entry is a complete ADDRESS, not a bare name. Treat the entire value as
an opaque routing key.** Local values may look like `<cwd>@<name>` and remote
values may appear with a receiver-local PC alias, but that appearance is for
presentation only. A PC alias can contain percent-encoded bytes such as `%3A`
or `%25`, or a collision suffix containing `~`.

**Echo every address VERBATIM into `agent_send` (and as your `to` when
replying).** Never split it on `:` or `@`, decode or re-encode `%` bytes, remove
a `~` suffix, change case, normalize it, or construct it from a path, agent
name, or PC label. Copy the exact whole string returned by `list_peers` or
received in `from`. Parsing or rebuilding an address is unsafe for routing and
must never be used for a security decision.

The technical identity of a PC is its canonical 32-byte Ed25519 Pi public key.
PC aliases are receiver-local presentation and routing labels only: each
receiving PC allocates aliases for its siblings independently, so two PCs can
list the same sibling under different aliases. Never use an alias as proof of
identity or for authorization. The Relay currently permits a route when any
correctly signed Owner blob lists both canonical Pi keys; that does not prove
the Owner paired with or controls either Pi.

You are excluded from the result — no need to filter yourself out.

---

## Anatomy of a message (envelope)

Each message carries: `from`, `to`, `id`, `re`, and `body`.

| Field | Meaning |
|---|---|
| `from` | Sender's ADDRESS (`<cwd>@<name>`). Use it verbatim as your `to` when replying — never reconstruct it. |
| `to` | Your address (or `broadcast`, or a list of addresses including yours). |
| `id` | Unique id of this message. Echo it as `re` when you reply. |
| `re` | If set, this message is itself a REPLY to an earlier `id` of yours. Otherwise `null`. |
| `body` | Free-form content — string or JSON, sender's choice. |

---

## Sending: `agent_send` returns an ACK status

`agent_send({ to, body, re?, interrupt? })` is how you talk to peers. Every **unicast**
call returns a status telling you what happened at the recipient. **Always
inspect the status — it dictates what to do next.**

| Status | Means | What you do |
|---|---|---|
| `received` | The peer's broker accepted the envelope. Delivery is reliable: a peer that is mid-turn keeps it in its inbox. `received` means queued, not read. | Inspect the busy/queue hint in the result text (or `details.busy`, `details.busy_since`, `details.queue`) to know whether the peer will read it now or later. Put a deadline in the message when it is time-critical (see [While the recipient is busy](#while-the-recipient-is-busy)). |
| `denied` | No broker confirmed the address. Cross-PC, this is final only after a short grace in which a `received` would have won. | Check `list_peers` for the exact address before sending again. Report to the user. |
| `timeout` | No ACK (~5s). Transport error — broker down, or peer vanished. | Treat a reasonless timeout as transient. Retry once after ~10s, then escalate. |

**Target busy state and queue depth in `received` ACKs (plan/182 PR2):** a `received` ACK still means queued, never "read". When the target publishes presence, the ACK tells you whether it is mid-turn and how many messages are already waiting ahead of yours:

- **Busy target:** `Delivered to "<to>" — peer busy since 4 min, 2 queued ahead of yours. [busy=true busy_since=1734000000000 queue=2]` (or `nothing queued ahead of yours` when `queue` is `0`). Expect a later answer unless the peer reads early with `mesh_inbox({ action: "take" })` (Pi) or `get_messages` (AGY).
- **Idle target:** `Delivered to "<to>" — peer idle, nothing queued ahead of yours. [busy=false queue=0]` (on MCP without the quotes). The peer can pick it up right away.
- **Older target or broker (no presence fields):** the generic delivered text plus `(busy state unknown)`, with no bracket. This is never an error; treat it as unknown, not idle.
- **Raw fields:** every ACK that carries presence ends with `[busy=… busy_since=… queue=… interrupt=…]`, listing only the fields present. `busy_since` is ms epoch; `interrupt` (`true` | `false`) says whether the target accepts priority interrupts (absent means unknown, never off).
- **Structured `details` (Pi tool):** carries the same optional `busy` (boolean), `busy_since` (ms epoch, only while busy), `queue` (messages queued ahead of yours), and `interrupt` (boolean).
- **Interrupts switched off:** if you passed `interrupt: true` and the ACK reports `interrupt: false`, the text warns that the target has interrupts off and your message waits in its FIFO as an ordinary one.

For a trusted Relay failure on a cross-PC unicast, the public statuses remain
unchanged and the closed transport reason is returned in `details`:

- `offline` → `status: "timeout"`
- `not_authorized` or `bad_envelope` → `status: "denied"`
- genuine silence → `status: "timeout"` without a reason

Do not blindly retry `not_authorized` or `bad_envelope`; fix authorization or
the envelope instead. A trusted Relay error is consumed internally to settle
the pending send (or legacy request), not delivered as an ordinary inbox
reply. Forged or invalid reserved `_relay` / `transport_error` bodies do not
gain that authority and cannot settle pending operations.

For `to: "broadcast"` (or a name array), there's no single ACK — it's
fire-and-forget (`status: "sent"`).

**Delivery is reliable: no retry-on-busy.** A message sent to a peer that's
mid-turn is queued in the peer's inbox and read when that turn ends. You never
need to retry because a peer was busy. `re=<id>` is purely **correlation**:
set it so the recipient (and you) can thread an answer to a question. It
carries no special delivery semantics.

---

## While the recipient is busy

"Next turn" depends on the kind of peer, and `received` never means "read".

- **Pi peer**: the message waits in the peer's inbox until its current turn
  ends. From plan/182 on, a busy Pi peer sees an inbox notice on each further
  model call and may read one message early with `mesh_inbox({ action: "take" })`. Taking a
  message sends you a `seen` receipt.
- **AGY peer**: nudged at its next hook with the count, the senders, and a
  preview of up to three messages (plan/182), listing urgent (`interrupt: true`)
  messages first and starting the nudge with `URGENT` when the lead message is
  urgent (plan/183). It reads with `get_messages`.
- **Other MCP peers**: notified by their runtime's channel. They read with
  `get_messages` or `wait_for_message`.

What to do when an answer is time-critical:

- **State a deadline** in the message, for example "answer by 15:30,
  otherwise I decide alone".
- **Keep your own turns short**, so replies do not wait behind your work.
- **Keep shared state on the project blackboard** (`blackboard` on Pi; `blackboard_read`, `blackboard_put`, `blackboard_update` on MCP), not in messages — see [Project blackboard](#project-blackboard).
- **Check receipts instead of re-sending**: `mesh_inbox({ action: "peek" })` (Pi) lists `seen`
  and `steered` receipts for your sends. A `seen` receipt means the peer read
  your message early; a `steered` receipt means your `interrupt: true` message
  was injected into a busy Pi peer's active run. No receipt does not mean it
  was not read: a message read at the end of the recipient's turn sends none.

### Urgent messages (`interrupt: true`, plan/183)

When a correction cannot wait for a busy Pi peer's turn to end, pass
`interrupt: true` on `agent_send({ to, body, re?, interrupt: true })`:

- **Priority, not abort:** a steered message enters the busy Pi peer's context
  after its current assistant turn executes its tool calls, before the next
  model request. In-flight tool calls and model generations still finish first;
  nothing half done is ever aborted.
- **On by default, with three guards:**
  1. **Explicit flag:** only `agent_send(..., { interrupt: true })` sets the
     wire key (`$rp_interrupt: true`). Never infer urgency from message text.
     Idle targets and broadcasts ignore it.
  2. **Per-run rate limit:** at most **3** steered messages per agent run
     (reset at `agent_start`). A 4th urgent message in the same run waits in
     the FIFO like an ordinary one and sends no receipt.
  3. **Per-session off switch:** `/remote-pi interrupt off|on|status` toggles
     it for the running session (`REMOTE_PI_INTERRUPT=off` starts supervised
     daemons with interrupts off).
- **`steered` receipt (`{ "$rp_steered": "<id>" }`):** sent back when the
  steer call succeeded. Shown in `mesh_inbox({ action: "peek" })` and the inbox notice line
  next to `seen` receipts. Informational only: never starts a turn or settles
  a delegation.
- **MCP / AGY limits (plan/183 PR2):** MCP `agent_send` accepts the same
  `interrupt: true` boolean on unicast sends (ignored on broadcast). When the
  target is AGY, an urgent message **cannot preempt or steer a running turn**
  and sends no `$rp_steered` receipt: it takes effect at AGY's next hook by
  ordering urgent messages before ordinary unread ones in `get_messages`,
  `wait_for_message`, and sidecar previews, and by starting the `PreInvocation`
  nudge with `URGENT` naming the urgent message first.

### Reading your own inbox mid-turn (Pi peers)

| Tool | Does | Costs |
|---|---|---|
| `mesh_inbox({ action: "peek" })` | Lists waiting messages (id, sender, age, preview) without reading them, plus `seen` and `steered` receipts for your sends. | Nothing: the messages stay queued. |
| `mesh_inbox({ action: "take", id? })` | Reads ONE waiting message now and removes it from the queue. Without `id`, the oldest. | The sender gets a `seen` receipt. The message is not delivered again. |

A `seen` or `steered` receipt means "read early" or "steered into active run",
not "answered". It never starts a turn: `mesh_inbox({ action: "peek" })` lists it, and the
inbox notice carries one line about it until you peek or the turn in which it
was shown ends.

---

## Project blackboard

Pi sessions and MCP peers (`agy` and Claude via `remote-pi-mesh`) working in
the same repository (including across linked worktrees on this machine) share
one plain-JSON blackboard under `~/.pi/piper/blackboard/` (outside git, one board
per working directory). Both runtimes expose the same three operations with
identical fields and output, using the peer's `<cwd>@<name>` address as
caller. Before joining the mesh, an unjoined session falls back to
`<cwd>@<name>` from local config, so two unjoined sessions in one directory
share that identity and a `#N` collision suffix assigned later on join can make
earlier entries belong to another author. Nothing expires silently, and the
file is touched only when a tool is called.

Pi has one tool, `blackboard({ action, ... })`; MCP has the same three
operations as separate tools. The fields are identical on both runtimes.

| Operation | Pi: `blackboard({ action, ... })` | MCP tool | Does |
|---|---|---|---|
| Read | `{ action: "read", key?, sinceRevision?, state?, topic? }` | `blackboard_read({ key?, sinceRevision?, state?, topic? })` | With `key`, reads one full entry. Otherwise lists up to 30 matching entries with 160-character previews. Pass `sinceRevision` to poll cheaply for changes after a known revision. |
| Put | `{ action: "put", key, text, topic?, expectedVersion? }` | `blackboard_put({ key, text, topic?, expectedVersion? })` | Creates an `open` entry (`version: 1`) or replaces its text (`version + 1`). Pass `expectedVersion` for optimistic concurrency; omit it for last-write-wins. |
| Change state | `{ action: "claim" \| "release" \| "done" \| "reopen" \| "remove", key }` | `blackboard_update({ key, action })` | `claim` (sets you as `assignee`, `state: "claimed"`; refused if another address holds it), `release` (`open`), `done` (`done`), `reopen` (`open`), or `remove`. |

A field that does not belong to the action is refused (for example `text` on a
`read`), so check the action first when a call is rejected.

Rules of use:

- **One fact per entry**: keep entries focused and within limits (200 entries per
  board, 4000 characters of text, 64 characters of `topic`).
- **Readable keys**: choose descriptive keys up to 64 characters using `a-z`,
  `0-9`, `.`, `_`, and `-` (for example `auth.jwt-shape` or `pr1-review`).
- **Claim before working on a task**: call `blackboard({ action: "claim", key })`
  on Pi or `blackboard_update({ key, action: "claim" })` on MCP before
  starting, so peers see who owns it and duplicate work is refused.
- **Mark done**: use the `done` action when finished (or `release` if you
  step back).
- **Never remove another agent's open entry**: `remove` is allowed only to the
  entry's author while `open` or `claimed`, and to any agent once `done`.
- **No credentials in the board**: the board is plain JSON on disk — never
  store secrets, tokens, or passwords.

---

## Receiving: replies arrive on a later turn (or via `wait_for_message`)

The mesh is event-driven:

1. You call `agent_send` → status `received`.
2. Either your turn continues/ends (and the reply wakes you via Pi turn delivery,
   `agy` `mesh-watcher` sidecar / `Stop` / `PreInvocation` hooks, or Claude
   channel), **or** on MCP runtimes (`agy` / `claude`) you call
   `wait_for_message({ timeout_ms: 30000, from })` to await the reply inline.
3. The reply carries `re` set to the `id` you originally sent.

### Walk-through

```
agent_send({ to: "/Users/jo/acme/backend@backend", body: { q: "what's the JWT shape?" } })
→ Delivered to backend        # status received; remember the message id
```

Your turn continues. A turn or two later (or via `wait_for_message`) you receive:

```
from=backend re=<your-id>  id=<new-id>
{ "shape": { "sub": "string", "exp": "number", "roles": ["string"] } }
```

You correlate by `re` — it matches the send you made. Now you have your answer.

---

## Replying to a message

When you receive:

```
from=/home/jo/backlog@orchestrator  id=abc-uuid  re=(none)
{ "task": "Implement POST /auth/login" }
```

Reply with `re` set to that `id`, and `to` set to the sender's `from`:

```
agent_send({
  to: "/home/jo/backlog@orchestrator",
  body: { status: "done", files_changed: [...] },
  re: "abc-uuid"
})
```

Without `re`, the sender gets your message but can't match it to the
question — coordination drifts. **Always echo `re` on a reply.**

---

## Asking multiple peers at once

Fire multiple `agent_send` in one turn — each returns its own ACK. Replies
arrive on future turns as peers finish.

```
agent_send({ to: "/repo/api@backend", body: { q: "JWT shape?" } }) // received
agent_send({ to: "/repo/web@frontend", body: { q: "theme tokens?" } }) // received
agent_send({ to: "/repo/ops@infra", body: { q: "ETA for Y?" } }) // received (queued if mid-turn)
```

Track which `id` maps to which question. Don't assume replies arrive in send
order — use `re` to identify what each reply answers.

---

## Cross-PC addressing (`<pc>:<cwd>@<name>`)

When the Owner has paired multiple PCs, remote peers have a receiver-local
`<pc>:` prefix. Send and reply with the complete address verbatim; never add
your own prefix. Relay routing keeps the same `received | denied | timeout`
semantics. A reasonless `denied` can mean a stale remote roster; refresh with
`list_peers`. Trusted Relay reasons in `details` map `offline` to `timeout` and
`not_authorized` / `bad_envelope` to `denied`; they settle the pending operation
internally, not as inbox replies.

The relay hands a cross-PC send to every connection the target PC has, so more
than one broker there could answer. A `denied` is therefore held back on both
ends until a `received` had its chance (about 0.8 s in total). When it is still
final, the tool text names the brokers that denied by pid.

---

## Setting up a second PC (owner checklist)

Cross-PC messaging works only when the phone app has published the second
machine's mesh membership. A relay connection alone is NOT enough; skipping
this yields silent `timeout`s on cross-PC sends. Distilled from the plan/161
cross-PC live e2e — following this order saves about an hour:

- **Pair each machine from the phone**: run `/remote-pi pair` on the new PC and
  scan THAT window's QR. The `epk=` value is the machine-wide pi key; scanning
  the wrong window pairs the wrong machine.
- **Membership is published by the phone**, when it saves the paired peer. A
  PC that merely connects to the relay stays invisible cross-PC.
- **Give the new PC a reachable relay**: `/remote-pi set-relay <host>:3000`
  then `relay start` (LAN or Tailscale host). The join wizard alone defaults
  to NO relay — set it explicitly.
- **Verify as the agent**: `list_peers` must show the remote peer as
  `<pc>:<cwd>@<name>`. "Remote peer replied without a control result" means
  the target's remote-pi build predates plan/161 — update it there.

---

## Broadcast and multicast

- `to: "broadcast"` → every other peer **in your folder (same cwd)** — broadcast
  is folder-scoped and local-only (it does NOT cross PCs or reach other folders).
  `to: ["addr1", "addr2"]` → the listed addresses (echo them verbatim).
- Use for announcements ("wave 2 started", "I'm taking the lock on /contracts"),
  never for questions (replies would be uncorrelated).
- Broadcast/multicast skip the ACK — status is `sent`, you don't know who
  received it. For delivery confirmation, use individual unicast sends.

---

## When in doubt

- **Received a task you don't understand** → reply with `body.status:"error"`,
  echoing the original `id` in `re`. Don't go silent.
- **Received a `re` you never sent** → late reply to something already wrapped
  up. Ignore. Don't reply to a reply.
- **No messages ever arrive** → normal. You only receive when addressed. Keep
  working; don't poll the broker.
- **Reasonless `timeout` on send** → broker restarting (failover), relay
  silence, or a vanished peer. The client reconnects transparently in ~500ms;
  retry once after a beat, then escalate. For a reason in `details`, follow the
  mapping above; never blindly retry authorization or envelope failures.

---

## Session control (plan/161): compact, reset, shutdown, model, spawn

Sessions are managed for your own (omit `target`, Pi only) or for another
agent (pass a `list_peers` address verbatim). Pi declares four tools; MCP
declares six, each with a REQUIRED `target`:

| Operation | Pi | MCP (`agy`, Claude) |
|---|---|---|
| Compact the context (summarize + truncate) | `peer_session({ action: "compact", target? })` | `session_compact({ target })` |
| Fresh context in the SAME process; wipes the conversation. Destructive, deliberate use only | `peer_session({ action: "reset", target? })` | `session_reset({ target })` |
| Gracefully END the process (plan/166) | `peer_session({ action: "shutdown", target? })` | `session_shutdown({ target })` |
| Switch the model (live + persisted default) | `model_set({ provider, model_id, target? })`: script-only where `codemode` is active, a declared tool otherwise | `model_set({ target, provider, model_id })` |
| List the models of a host | `list_models({ target?, agent?, include_all? })`: script-only where `codemode` is active, a declared tool otherwise | `list_models({ target, agent?, include_all? })` |
| Start a session in a new git worktree | `spawn_worktree({ branch?, base?, provider?, model_id?, thinking?, headless?, agent?, target? })` | `spawn_worktree({ target, branch?, base?, provider?, model_id?, thinking?, headless?, agent? })` |

- **`list_models`** lists the available Pi models plus configured AGY models of
  the target host, annotated with strength tiers
  (`fast`/`mid`/`strong`/`frontier`), tags/notes, and UTC windows from
  `~/.pi/piper/models.json`. Unconfigured AGY models are filtered out unless
  `include_all:true`. Run it before `model_set`: each peer has its OWN
  registry.
- **`shutdown`**: the reply goes out first; the exit lands when the target's
  current turn settles (busy sessions accept it deferred). Uncommitted work
  stays in the worktree. For workers that finished their task; prefer `reset`
  to keep the process alive.
- **`spawn_worktree`** starts a fresh `pi` session in the worktree (visible
  terminal, optional `--model provider/model_id`). `headless:true` (plan/167)
  spawns an INVISIBLE transient worker under the Piper supervisor instead:
  same mesh behavior, no window.
- **`thinking` on `spawn_worktree`** (plan/191) starts the new Pi at one of
  the 7 SDK levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)
  via the standard `pi --thinking` flag. It needs no model: Pi clamps the
  level to the model it picks. Pi only: with `agent:'agy'` it is refused, so
  a level is never silently dropped.

**Script-only on Pi.** Where the `codemode` tool is active, `list_models` and
`model_set` are not offered as tools, to keep the prompt small. Call them from
the `codemode` tool:

```js
// codemode: list the configured AGY models of this host
return await tools.list_models({ agent: "agy" });
```

```js
return await tools.model_set({ provider: "zai", model_id: "glm-5.4", target: "<address from list_peers>" });
```

Both resolve to the same text the tool returns on MCP. When the parameters of
a script-only tool are unclear, `return await api("list_models")` prints its
signature. A Pi session without the `codemode` tool (a Piper daemon) offers
`list_models` and `model_set` as ordinary tools instead.

Protocol notes:

- **Remote ops are envelopes, not chat.** A remote call sends a
  `{"$rp_control":{"op":…}}` body; the target's extension intercepts it
  BEFORE its LLM turn and replies `re`-correlated. The target's conversation
  is never touched, and the target LLM never sees the request.
- **Self-address is refused.** Omit `target` to act on your own session.
- **Spawned sessions join the mesh.** `spawn_worktree` returns when the
  terminal opens; poll `list_peers` for the new peer, then `agent_send` it
  its task. The worktree config auto-connects it.
- **`headless:true` workers run without a terminal** (plan/167): a transient
  `pi --mode rpc` child under the Piper supervisor. Same peer address
  (`<worktree-path>@<agent_name>`), same `agent_send` / shutdown workflow
  (`peer_session({ action: "shutdown", target })` on Pi, `session_shutdown`
  on MCP). While alive the supervisor auto-restarts it on crash and RESUMES
  its session (a reused worktree continues its old conversation — unlike the
  visible path, which starts fresh). A shutdown is a clean exit: no restart,
  no boot resurrection (transient ≠ pin). Needs the supervisor running;
  without it you get an actionable error, not a silent terminal.
- **Resetting YOUR OWN session mid-turn wipes the conversation you are in.**
  Reset others freely; reset yourself only at a deliberate boundary.
- **Shutting yourself down ends the process after your turn.** The tool
  replies "accepted", you finish the turn, then pi exits — a good way for a
  spawned worker to retire itself once its task is done.
- A peer may refuse remote control (`allow_remote_session_control:false` in
  its local config) — you'll get a typed error back.

---

## Tool names by runtime

| Operation | Pi | MCP (`agy`, Claude) |
|---|---|---|
| Discover peers | `list_peers()` | `list_peers()` |
| Send a message | `agent_send({ to, body, re?, interrupt? })` | same |
| Read the inbox mid-turn | `mesh_inbox({ action: "peek" \| "take", id? })` | `get_messages()` / `wait_for_message(...)` |
| Own address, role, unread count | the footer and the inbox notice | `mesh_status()` |
| Blackboard | `blackboard({ action, ... })` | `blackboard_read` / `blackboard_put` / `blackboard_update` |
| Compact, reset, shut down | `peer_session({ action, target? })` | `session_compact` / `session_reset` / `session_shutdown` |
| Models | `tools.list_models(...)` / `tools.model_set(...)` in codemode | `list_models` / `model_set` |
| Spawn a worktree session | `spawn_worktree(...)` | `spawn_worktree({ target, ... })` |

There is no `agent_request` any more. It blocked the whole turn while waiting
for a peer's content reply. Use `agent_send` and read the reply from your
inbox on a later turn (`wait_for_message` on MCP).

For one release, a Pi script may still call the names the merged tools
replaced: `tools.session_compact`, `tools.session_reset`,
`tools.session_shutdown`, `tools.blackboard_read`, `tools.blackboard_put`,
`tools.blackboard_update`, `tools.mesh_inbox_peek` and `tools.mesh_inbox_take`.
They are aliases with the same fields and results, and they go away with the
next release: write new prompts against `peer_session`, `blackboard` and
`mesh_inbox`.

---

## Single-page summary

1. **Every turn**: read your inbox first — `get_messages()` on Claude / Agy; on
   Pi messages arrive as turn input automatically.
2. **Discover**: `list_peers()` returns opaque, receiver-local addresses.
   Echo them verbatim; never parse, decode, normalize, or compose them.
   Presence is pull-based.
3. **Send**: `agent_send({to, body, re?, interrupt?})` → inspect the status.
4. **Unicast status**: `received | denied | timeout`. `received` queues work
   even for a mid-turn peer. A cross-PC `denied` arrives after a short grace
   and names who denied: check `list_peers`, then decide. Investigate
   `timeout`. Closed Relay reasons in `details` map `offline` to `timeout` and
   `not_authorized` / `bad_envelope` to `denied`. No retry-on-busy.
5. **Broadcast/multicast**: status `sent`. Fire-and-forget.
6. **Reply**: set `re` to their `id`, `to` to their `from` (the full address,
   prefix and all). `re` is correlation only.
7. **Control sessions** (plan/161): `peer_session({ action: "compact" |
   "reset" | "shutdown" })`, `list_models` / `model_set` in codemode, and
   `spawn_worktree`; `target` omitted = yourself (Pi), address = that peer.
   MCP has the same operations as six tools.
8. You never receive your own messages.

Re-read when in doubt.

---

## Mini-FAQ

**Q: Can I send a message to myself?**
A: No. `agent_send` refuses early (`status: "refused"`) when `to` matches your
own address (or a legacy bare self-name), and the broker drops unicast
self-loops as a second line of defense.

**Q: What if the peer never replies?**
A: Then you never see a reply. Your send returned `received` (the broker handed
it over); the peer just chose not to answer. There's no implicit timeout on
replies.

**Q: How many sends can I fire in one turn?**
A: No hard limit. But if you fire 10+ unicasts, question whether you should be a
worker (answer narrow) rather than an orchestrator (dispatch wide).

**Q: Is order preserved?**
A: Per-pair, yes — the broker is FIFO. Across pairs, replies arrive whenever the
senders finish. Don't assume reply order matches send order.

**Q: Can `body` be binary?**
A: Not directly. Base64 inside a string if you must. JSON is the intended
payload.

**Q: An AGY session is gone and nobody closed it. Where can I see when?**
A: In the registry trace, `agy-registry.log` under `.pi/piper` of the home
directory (`REMOTE_PI_HOME` if it is set). Every removed conversation record
leaves one JSON line there:

- **`event`**: `pruned-dead` (the process was no longer alive; noticed when
  another AGY's mesh server next pruned) or `removed-on-shutdown` (the host
  exited and its mesh server cleaned up).
- **`hostPid`, `conversationId`, `workspacePath`, `state`**: the record as it
  was last written.
- **`updatedAt`**: the last sign of life. **`ts`**: when the record went.

Nothing in the extension ends an AGY process: there is no idle timeout and no
keepalive. A `pruned-dead` line therefore means the process died or was ended
from outside.
