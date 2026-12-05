# Plan 177 — Local LLM manager: front desk, delegation queue, Termux brain

Status: planned 2026-12-04, decisions closed the same day in a grill session.
The session log stays out of the repo; every decision is in the table below
and in [`00-decisions.md`](00-decisions.md).

**Progress (2026-12-05): slice 2 steps 2.1 to 2.4 are built and tested,
including delivery (2.3, option C). Not yet reachable from the UI.**
**Slice 1 (spike) has not run.** Every number about model size and speed is
an estimate until it does.

## Context

**User goal.** An always-available assistant on the phone that runs the app
and, as its main job, delegates work to **orchestrators**: Pi-harness
sessions on PCs, one per repo, on strong cloud models. Orchestrators keep
their powers (worktrees, spawned agents). The weakest model sits closest to
the user and holds the most authority.

**What is actually being built.** Not a 24/7 resident model. Two separable
services with different availability:

- **Front desk**: always on, no LLM. Accepts every command, routes it by
  rules, runs app actions, and keeps a durable **delegation queue** toward
  orchestrators that are offline.
- **Brain**: a local LLM that loads with the app. Interprets what the rules
  could not, and delegates over the mesh.

The front desk works with the brain completely dead. The brain is an
upgrade layer, never a dependency.

**Decisions closed in the grill (2026-12-04)**

| Question | Decision |
|---|---|
| Why local | **Latency + offline.** Not privacy, not cost. |
| Availability | Brain loads with the app (5–15 s first load). No resident model. |
| Authority | **Thin router: quote, don't think.** Delegation forwards the user's words verbatim plus metadata. It never rephrases technical content. |
| Routing | **S1/S2 ladder.** Rules + tiny embeddings in the app; unsure goes to the 4B brain; both unsure asks the user. |
| Runtime | Pi session in Termux with a local llama.cpp provider. The app talks to a discoverable OpenAI-compatible localhost endpoint, not to `llama-server` by name. |
| Audience | Personal-first. Public onboarding is deferred. |
| Hands | Token-gated `127.0.0.1` HTTP API on the app. |
| Voice | The mesh. The brain is a peer and delegates directly. |
| Day-one powers | Queue management, status + task ledger, session lifecycle, navigation. No settings, nothing destructive. |
| Guardrails | Whitelist + confirmation card + audit trail. |
| UX | Pinned manager room plus an overlay that is an entry point to it. Conversations stay in the orchestrator's own room. |
| Queue | Accepts while the process lives. Stores verbatim. Orchestrator adapts on arrival. Keep until removed. |
| Degradation | Visible, with one-tap restart. |
| Order | Spike, then front desk, then brain. |

**State of the code (verified 2026-12-04, on `main`)**

- **No local-LLM code existed** in `app/` or `pi-extension/` before this plan.
- **Plan 173 has moved.** Spikes passed. Stage A3 is built and has run on the
  real phone (#130). Stages A1 and A2 are merged (#132). Stage B (the phone's
  own relay, plan 174) is still a detail plan. The brain waits for Stage B.
- **The app acts on one session at a time.** `SyncService.sendMessage` and
  every `ActionsRepository` call go to the active peer and room. Even Home
  switches the connection before it acts on another session
  (`HomeViewModel` calls `_conn.switchTo(peer)`, then dispatches). There is
  no path to a session the user is not looking at, except one: delivery of
  a queued message has its own narrow way in (below). Typed app actions
  still have none.
- **The app has no listening socket.** `dart:io` `HttpServer` had never been
  used here. Cleartext to every host is already permitted by
  [`network_security_config.xml`](../app/android/app/src/main/res/xml/network_security_config.xml),
  so loopback needs no config change.
- **The existing queue is Pi-side and online-only.**
  `SyncService.queueMessage` returns without doing anything when no channel
  is open, and `QueuedMsg` rows live in the Pi's session. An offline
  delegation had nowhere to go before this plan.
- **The mesh is real.** `agent_send`, `list_peers` and the session-control
  verbs (plan 161) are shipped. Orchestrators can `spawn_worktree` (plan
  167).
- **Confirmation UI exists.** The `ask_user` sheet (plans 100/101/137/171)
  is the pattern for approving a brain action.
- **The delivery ledger exists** (plan 145). Queue delivery rides on it.
- **A real agent is already told apart from a keeper mirror.**
  `ConnectionManager.isRoomRealLive` is what the front desk uses to decide
  that a room is live.

**Risks**

1. **The silicon may not be fast enough.** A 3–4B Q4 model on a Snapdragon
   8+ Gen 1 inside 12 GB, next to the app and Termux, is unproven. Slice 1
   exists to answer this before any app code depends on it.
2. **Two queues, two meanings.** The Pi-side `QueuedMsg` and the new
   delegation queue both hold "messages waiting". Confusing them in code or
   UI would recreate the dual-source-of-truth problem plans 11/13/140/145
   removed.
3. **A loopback server is a new attack surface.** Any app on the phone can
   reach `127.0.0.1`. The token gate is not optional.
4. **S1's label space changes live.** Orchestrators join and leave. A baked
   classifier would go stale; routing reads the live peer inventory.
5. **Battery.** Plan 125 was a hard-won fight. Inference is minutes of
   all-core work on a 4400 mAh battery. Short brain outputs are a design
   requirement, not a preference.
6. **The brain cannot act on the app from the side.** Session lifecycle and
   navigation hit the single-active-session limit above. Delivery solved
   it for messages only. They stay out of the API until typed actions
   have an answer of their own.

## Design

### The two systems

```text
 you ──► │ front desk (Flutter process, always on) │
         │  S1 rules + embeddings  ·  ledger        │
         │  delegation queue (durable Hive box)     │──► app actions (typed, existing)
         │  localhost API ────────────────┐         │
         └───────────────▲─────────────────┘         │
                         │ unsure                    │ hands (HTTP + token)
                  ┌──────┴───────┐                   │
                  │ brain (S2)   │───────────────────┘
                  │ pi in Termux │
                  │ llama.cpp    │──► voice: agent_send over the mesh ──► orchestrators
                  └──────────────┘
```

- **S1 lives in the app.** It is rules plus a tiny embedding model, a few
  MB. With Termux dead the front desk still classifies, runs app commands
  and enqueues verbatim.
- **The brain has two paths.** It calls the app's localhost API for app
  control, and `agent_send` for delegation. The app observes delegations as
  ordinary mesh messages.
- **Thin router is a hard rule.** The payload of a delegation is the user's
  text unchanged, plus a metadata block. No code path lets a model rewrite
  the text.

### Routing: the S1/S2 ladder

| Step | Who | Decides | Confidence |
|---|---|---|---|
| 1 | Rules | Exact verbs, explicit target names, "stop", "status", "queue" | Certain |
| 2 | Embeddings | Intent + target orchestrator + urgency against the live inventory | Calibrated |
| 3 | Brain (S2) | Anything below threshold | Its own |
| 4 | You | Brain is unsure too: one-tap choice | — |

- **The label space is dynamic.** Candidate targets are the live rooms and
  peers at the moment of classification, not a fixed list. Similarity to a
  room's repo name, path and last prompts picks the target.
- **A room is named by its label, its repo folder or its repo slug.** The
  room id is not a name. Ids such as `main` are ordinary words, and treating
  them as names made most sentences look ambiguous.
- **The device room is never a target.** It is the PC's control channel.
- **Thresholds are constants in one file** with a comment each, and are
  tuned from the spike's misroute log, never by feel.
- **Every escalation is recorded** (which step decided, score). This is the
  tuning signal.
- **A command that names no single room asks.** "stop relay" with two relay
  rooms escalates instead of coming back as "stop something". Stopping the
  wrong session is worse than asking.

### The delegation queue

A durable Hive box in the `rp_v2` namespace, one row per delegation.

| Field | Why |
|---|---|
| `id` | `q1`, `q2`, … Read on a card, typed in "queue drop q3". Never reused. |
| `text` | The user's words, verbatim. Immutable after construction. |
| `targetEpk`, `targetRoomId` | Resolved orchestrator. `null` only on a row the user saved for later, until a pick is made. |
| `queuedAt` | Drives the staleness flag and tells the orchestrator how old this is |
| `context` | Repo path and branch at enqueue time |
| `state` | `queued`, `sent`, `delivered`, `failed`, `removed` |
| `wireId` | The user message's id on the wire, once sent. Ties the row to the room's transcript. |
| `confidence`, `decidedByBrain` | Which step routed it, and how surely. For tuning. |

- **States follow a fixed lifecycle.** `queued → sent → delivered`,
  `sent → failed` when the Pi refuses, `failed → queued` only by an
  explicit retry, and any state to `removed`. Nothing goes back from
  `sent` to `queued`: a row is sent at most once.
- **An ambiguous sentence is not a delegation.** When the rules cannot name
  exactly one room, the words go back un-routed to the brain or the user.
  Only a sentence with a named destination, or one the user explicitly
  saves for later, becomes a row. Why: a question to the brain must not
  pile up as fake work.
- **A dark room is still a target.** Delegating to an offline orchestrator
  queues the row instead of refusing it.
- **The orchestrator adapts on arrival.** It receives the verbatim text and
  a short note: this waited N hours, the repo may have moved. It decides
  what still applies. The weak model never edits the text.
- **Keep until removed.** By you, or by an orchestrator dismissal. Rows
  older than the staleness threshold get a visual flag, never a timer.
  Removed rows stay on disk, hidden, so their ids are never handed out
  again.
- **Co-management.** An orchestrator can dismiss rows aimed at it. The
  wire shape (a new mesh message versus a control frame) is decided with
  delivery; it must ride the existing ledger.

**Not this queue.** The Pi-side `QueuedMsg` is a session's own follow-up
list while it is busy. It stays exactly as it is. The UI labels the two
differently ("waiting for relay" versus "queued in session").

### Delivery (owner's decision, 2026-12-05: option C)

A queued row is handed to its orchestrator over the app's existing socket,
addressed to the row's room, without moving the user's active session.

- **Only the connected device's rooms.** A socket is bound to one paired
  device. A row for another device waits until that device is the
  connected one, and the ledger says so (`waiting_for_device`).
- **Only to a room a real agent holds.** A keeper mirror serves history;
  nobody there would do the work.
- **As a follow-up.** A plain message to a busy session is steered into
  the running turn. Background work must queue behind it, never interrupt
  it.
- **At most once, from the phone.** The echo confirms a row. A missing
  echo never causes a second send, because a duplicate would start the
  work twice.
- **The wait stays open.** The Pi echoes a message the moment it accepts
  it, a follow-up behind a running turn too. A timed-out wait is opened
  again while the row is unconfirmed, so an echo is never lost to a socket
  that drops at that moment. Any reply the Pi streams for the message
  counts as acceptance as well.
- **What still gets lost.** An echo that arrives while the app is closed
  is gone for good. The Pi keeps the app's message id only in its queue
  of waiting turns (`queued_message_state`), not in its stored history,
  which is keyed by time (`sync_<ts>`). Such a row stays `in_flight` until
  the echo arrives while its room is the open one. Closing this needs the
  Pi's help: see "A lost echo" below.
- **How the room is reached.** The transport used to drop every inbound
  frame from a room other than the active one, before verifying it. It now
  keeps exactly one awaited frame per such room, filtered by the message
  id before the signature round trip, verified like any other, and handed
  to the waiter instead of the active session.

### The task ledger

- **Derived on every read, never stored.** "What is in flight" is computed
  from the queue rows and the live rooms. A stored copy would drift (the
  plan 149 lesson).
- **Seven phases, each true.** `waiting_untargeted`, `waiting_offline`,
  `waiting_for_device`, `ready_to_send`, `in_flight`, `failed`,
  `delivered`. A queued row whose target is online is "ready to send",
  not "in flight": nothing has been delivered.
- **No prose in the data layer.** The API returns phases; the UI renders
  them with its own localized strings (2.5).

### Localhost API (the hands)

- **Bind `127.0.0.1` only**, never `0.0.0.0`.
- **Bearer token**, 32 random bytes, generated once and stored next to the
  pairing keys. Compared in constant time. Rotating it locks the old one
  out at once. A request without it is `401` and is audited.
- **Whitelist is code.** Each route is marked read-only, reversible or
  needs-confirmation, in one list. There is no catch-all: an unknown route
  is `404`, a known path with another verb is `405`.
- **Nothing irreversible runs unasked.** A needs-confirmation route must
  call `confirm()`, which raises a card and waits. Denying, or not
  answering in time, refuses the request. A handler that returns success
  without asking is a bug, and the server answers `500` instead.
- **Audited before answered.** Every request writes one durable line
  (`method`, `path`, `decision`, `status`, `ms`, `reason`) before the
  caller sees a status code. Plan 171's room-log line is the precedent.
  A route that needs a card may only **succeed** after an approval. A
  handler that never asked, or that went ahead after a no, is answered
  `500` instead of `ok`.
- **Built so far**: `GET /status`, `GET /ledger`, `GET /queue`,
  `POST /queue`, `DELETE /queue/{id}` (asks first), `GET /audit`.
  `GET /status` names the connected device (`connected_peer`), so the
  brain can tell a room waiting for another device from an offline one.
- **Not routes yet**: session lifecycle and navigation. Every app action
  goes through the active session (see State of the code). They are added
  together with the answer to the open decision below.
- **Not started at boot.** Nothing can call the API before the brain
  exists, so the app opens no socket until setup starts it (slice 3).
- **Bounded input.** A body over 256 KiB is refused (`413`). Past the cap
  the server reads the rest and throws it away, so a mistaken caller
  finishes writing and reads its answer on a connection it can still use.
  Cancelling the read instead would make dart:io drop the connection on
  the spot, and the caller would get nothing at all. The bound is time,
  not bytes: a caller still streaming ten seconds after the server began
  reading is cut off, with the refusal on record in the audit log.

### UX

- **The manager room** is pinned at the top of Home. It holds history with
  the brain and the dispatch cards.
- **The overlay** is an entry point: a quick-ask bar plus a mini status
  line. It opens the room. It has no chat state of its own. This keeps one
  source of truth per conversation.
- **A dispatch card** shows target, confidence, state and a deep link into
  the orchestrator's room. The conversation happens there.
- **Follow-ups in the manager room** are classified like any other input. A
  match against an open delegation forwards the text verbatim to that room.
- **The degradation strip** sits at the top of the manager surface:
  "Brain offline: front desk only", with a Restart button.

## Expected structure

```text
app/
  lib/data/manager/
    delegation_entry.dart        # one row: immutable text, fixed lifecycle, wire id
    delegation_queue.dart        # durable box, short ids, retarget, retry
    s1_router.dart               # pure route(text, inventory); never guesses
    task_ledger.dart             # derived, seven phases, no prose
    manager_inventory.dart       # routable rooms, and the connected device
    manager_service.dart         # submit / enqueue / ledger: the front desk's promises
    delegation_delivery.dart     # option C: hands rows to their room, at most once
    local_api/api_token.dart     # bearer token: generate, compare, store, rotate
    local_api/api_audit.dart     # durable trail, one line per request
    local_api/local_api_server.dart  # loopback HttpServer, whitelist, card gate
  lib/data/transport/channel.dart            # RoomWire, IRoomChannel capabilities
  lib/data/transport/ws_transport.dart       # send with a room; one awaited frame per other room
  lib/data/transport/peer_channel.dart       # forwards the capability, or says it cannot
  lib/data/transport/connection_manager.dart # roomChannel
  lib/data/local/boxes.dart      # two durable boxes: delegation_queue, manager_audit
  lib/config/dependencies.dart   # registered, none resolved until 2.5
  test/data/manager/…            # one test file per module; the API over a real socket
  test/transport/ws_transport_room_test.dart  # the transport against a fake relay
  lib/ui/manager/                # 2.5, not started
pi-extension/
  src/protocol/types.ts, codec.ts  # queue dismissal message (with delivery)
  docs/manager-brain.md            # slice 1 results, slice 3 setup
```

## Slice 1 — Spike: is the phone fast enough (manual, 1–2 days)

No app code. Run by hand on the Z Fold 4. A no-go is a valid outcome and
stops slice 3.

**Setup**

1. Termux from GitHub or F-Droid, version 0.119.0-beta.3 or newer (plan
   173 finding).
2. `pkg install llama-cpp`, or build `llama.cpp` with the OpenCL/Adreno
   path if the package lacks it.
3. At least three candidates in the 3–4B Q4 class, one 3B as the safe
   option, one 4B as the stretch. 8k context first.

**Measure, for each candidate**

- Time to first token and tokens per second, prompt prefill and generation
  separately, at 8k context with a half-full window.
- Peak RSS of `llama-server` from `/proc/<pid>/status`, with Piper and
  Termux both running.
- Surface heat and whether throughput drops inside five minutes.
- Battery percentage before and after a ten-minute mixed load.
- Behavior when Piper is foregrounded and the model is loaded: any kill,
  any stall.

**Write the results into `pi-extension/docs/manager-brain.md`**

- A table: model, quant, TTFT, tok/s, peak RSS, heat verdict, battery.
- The chosen model and context budget, or the no-go.
- The S1 feasibility note: whether a tiny embedding model fits next to it.

**Acceptance**

- The table exists with real numbers for at least three candidates.
- A one-line verdict: go, go with a smaller model, or no-go.
- If go: the chosen model's peak RSS leaves at least 1 GB free with Piper
  open.

## Slice 2 — Front desk (no model anywhere)

Depends on nothing. Delivers: manager room, S1 rules, delegation queue,
ledger, localhost API, audit, verbatim delegation. Useful with Termux
uninstalled.

**Progress 2026-12-05.** 2.1 to 2.4 are built and tested, delivery
included. 2.5 and 2.6 are not started.

### 2.1 — The queue and its box

- `boxes.dart`: a durable `delegation_queue` box in `_openCommon`, listed
  in the file's box table.
- `DelegationEntry` with the fields above, JSON-serialisable.
- The front desk's contract is the public surface of `ManagerService`, a
  `Service` like `SyncService`. The app keeps no separate interface for
  services; a repository-style interface would be a new pattern here.

**Acceptance**: the entry survives `initForTest` twice (a simulated
restart); `text` has no setter path other than construction. **Met.**

### 2.2 — S1 rules

- Pure function: `(text, live inventory) → decision {intent, target?,
  urgency, confidence, decidedBy}`.
- Rules first: explicit verbs, an unambiguous room name, the status and
  queue words.
- No embeddings yet. Below threshold returns `escalate`.

**Acceptance**: table-driven tests over at least 30 phrasings; an ambiguous
target never resolves to a guess. **Met.** The measured-accuracy statement
belongs to 2.6.

### 2.3 — The state machine, the ledger, and delivery

- `DelegationQueue`: `enqueue`, `markSent` (keeps the wire id),
  `markDelivered`, `markFailed`, `retry`, `remove`, `retarget`, short ids
  that are never reused.
- `TaskLedger`: derived view over queue rows plus live rooms, so "what is
  in flight" never needs a model.
- `ManagerService`: `submit` stores a delegation verbatim, answers status
  and queue requests from the ledger, and returns session and navigation
  decisions to the caller.
- `DelegationDelivery`: hands waiting rows to their room over the active
  connection (option C). The rules are under Design, "Delivery".
- **Transport**: `RoomWire` and `IRoomChannel` (`sendToRoom`,
  `awaitRoomFrame`, `cancelRoomFrame`), and `ConnectionManager.roomChannel`.

**Acceptance**: offline enqueue and restart survival **met**. In order per
room, at most once from the phone, confirmed by the echo or by the room's
transcript **met** (the transport exercised over a real socket against a
fake relay). Reaching other devices, and a refusal answered by the relay,
**open**.

### 2.4 — Localhost API

- `LocalApiServer` on `HttpServer.bind(InternetAddress.loopbackIPv4)`.
- Token middleware, route table with the risk class per route, the
  confirmation gate, the audit log.

**Acceptance**: no token is `401`; every built route answers; an unknown
route is `404` and leaves an audit line; a needs-confirmation route does
nothing until approved, and a success that skipped the card is refused;
the server is bound to `127.0.0.1`; a body past the cap gets its `413` on
a connection that then answers the next request, and a caller that never
stops is cut off at the time limit. **Met** (exercised over a real socket).

### 2.5 — Manager UI

- Pinned manager room, dispatch cards with deep links, the degradation
  strip (shown as "front desk only" until slice 3), the overlay entry, and
  the card that answers `ApiConfirmation`.
- The screen waits for `ManagerService.ready` before it shows the queue.
  When `loadError` is set, the saved rows are missing and it says so.
  It never shows "nothing saved" to someone who has saved rows.

**Acceptance**: a delegation shows a card that opens the right room; the
strip is visible whenever the brain is offline; widget tests for both.

### 2.6 — Embeddings and calibration

- Add the tiny embedding model only after 2.2's rule table shows where
  rules stop being enough.
- Threshold constants in one file. Calibrate against the 2.2 misroute list.

**Acceptance**: a labelled set of at least 100 phrasings routes with a
measured accuracy stated in the test, and the threshold is derived from
that measurement, not chosen.

## Slice 3 — Brain (depends on plan 173 Stage B on the device)

- **Provider seam**: the app and pi discover the OpenAI-compatible
  localhost endpoint through one config key. Nothing names `llama-server`.
- **Brain session**: a Pi session in Termux, started by plan 173's boot
  script, paired like any phone session. Its system prompt states the thin
  router rule: forward verbatim, add metadata, never rewrite.
- **Escalation**: an un-routed sentence goes to the brain over the mesh;
  the brain answers it, or queues it with a target through `POST /queue`.
- **Status and restart**: `BrainStatus` probes the endpoint's health; the
  strip's Restart button re-sends plan 173's idempotent start command.
- **Arrival handling** in `pi-extension`: the orchestrator-side note for
  stale delegations, and the dismissal message.

**Acceptance**: with the brain killed, every slice 2 behaviour is
unchanged; a stale delegation arrives with its note and the orchestrator
states what it dropped; a brain-issued non-whitelisted action raises the
card and does not run on refusal.

## Decision: delivering to a session the user is not looking at

**Owner's decision, 2026-12-05: option C**, a send-only path to the room
itself. It is built (see "Delivery" under Design). The grill's "delivery on
reconnect" stands: when the orchestrator's room is live on the connected
device, the front desk sends its queued rows.

The options that were on the table, and why C won:

| Option | How | Why not |
|---|---|---|
| **A. Switch, send, switch back** | Reuse the active-session path twice, as Home already does once | The user's connection and view jump. Races with what the user is doing. Flicker on Home. |
| **B. Deliver when the room is opened** | The dispatch card's deep link flushes that room's rows through the normal path | Not automatic. The offline story becomes "kept until you open the room", which is weaker than what was decided. |
| **C. A send-only path to a non-active room** | Send to `(device, room)` without moving the active session | Chosen. It is the only option that keeps the decision as made. |

What C does not do, stated rather than hidden:

- **It reaches one device.** A socket is bound to one paired device. A row
  for another device waits until that device is the connected one. Reaching
  every paired device from the side would need a second, short-lived
  connection per send: handshake, battery, reconnect logic. That is a
  follow-up, to be planned only if more than one PC is real for the owner.
- **A send is at most once, not exactly once.** The phone never repeats a
  row it sent. If the echo arrives while the app is closed, the row stays
  `in_flight`: the Pi does not remember the app's message id beyond its
  queue of waiting turns. Only the Pi can say whether a message arrived,
  so closing this is a protocol change (see "A lost echo").
- **It carries the text and nothing else.** The wire's user message has no
  metadata field, so the "this waited N hours" note for the orchestrator
  needs a protocol addition on both sides (slice 3, arrival handling).
- **It does not answer typed app actions.** Session lifecycle and
  navigation still have no way to act on a session the user is not
  looking at. That needs its own decision.
## A lost echo: how to close the gap

The phone cannot settle this alone. Once a message has left its queue of
waiting turns, the Pi holds no trace of the app's message id: stored
history is keyed by time. So "did my message arrive?" has to be answered
by the Pi. Three ways, with what each one really gives. **None is built.**

| Way | How | Gives | Cost |
|---|---|---|---|
| **1. Ask with what exists** | Send `session_sync` to the room from the side; read the reply through the awaited-frame path | `queued_message_state` names the ids still waiting their turn: exact. History names user rows by time and text only, so "accepted" is a text match: probable, not certain | No protocol change. One history page per check. |
| **2. A delivery check** | New request `delivery_check {ids}`. The Pi records each id it accepts and answers `queued`, `accepted` or `unknown` per id | All three answers, exactly. `unknown` means nothing ran, so the row can be sent again safely: exactly-once end to end | A protocol addition on both sides, a small durable record on the Pi, and an extension release |
| **3. Remember the id in history** | The Pi stores the app's id when it accepts; history re-syncs carry it | Any later sync of the room confirms the row by itself. It would also let the app's transcript merge the echoed row and the re-synced row, which are two different keys today | The root fix. It needs a durable record on the Pi, an extension release, and a device check |

**Chosen: 3 (owner, 2026-12-05), built as plan 178.** Its ids turn out not
to change: the app's id rides on the history event as one optional field.

- **Why not 2:** it adds a request to answer a question the history can
  answer once it carries the id.
- **Why not 1 alone:** it cannot tell "lost" from "accepted long ago",
  which is exactly the case after a restart.

## Security notes

- **Loopback only.** `InternetAddress.loopbackIPv4`. A test asserts the
  bound address.
- **Token at least 32 random bytes**, compared in constant time, stored
  with the pairing keys, rotated on demand.
- **Whitelist is code, not config.** Adding a route means adding its risk
  class in the same diff.
- **The text is immutable.** The queue entry has one constructor and no
  `copyWith` on `text`. A test asserts it.
- **A refusal before the card is fine.** A handler may say no before
  asking (an unknown id never raises a card). Only a success that skipped
  the card is treated as a bug.
- **A frame from another room is verified like any other.** The transport
  keeps one awaited frame per room, and only after the usual signature
  check. A forged one is dropped, and a good one ratchets exactly as
  before (tested over a real socket).
- **Orchestrators keep their guards.** `allow_remote_session_control` and
  the pairing model apply to manager-delegated work exactly as to any other
  request. Nothing in this plan widens them.
- **No migration for the two new boxes.** `delegation_queue` and
  `manager_audit` are additive: no existing box changes shape, nothing
  reads them before they exist, and opening creates them.
- **Writes take turns.** Two enqueues in flight at once never share an id,
  and audit appends keep the trail's cap exact. A write that fails is
  reported to its caller and still frees the turn.

## DoD

- [ ] **Slice 1**: numbers and a verdict in `pi-extension/docs/manager-brain.md`.
- [ ] **Slice 2**: with Termux absent, a typed request routes by rules,
      enqueues verbatim, and delivers on reconnect. (Routing, enqueue and
      delivery are done; running app actions from the side is not.)
- [x] **Slice 2**: the localhost API refuses without the token, refuses
      unknown routes, cards non-whitelisted ops, and audits all four.
- [ ] **Slice 2**: the manager room shows cards and the strip; the overlay
      only opens the room.
- [ ] **Slice 3**: the brain escalates and delegates verbatim over the
      mesh; killing it changes nothing in slice 2's behaviour.
- [x] The Pi-side `QueuedMsg` behaviour and UI are unchanged.
- [ ] `flutter analyze` 0 errors (**met**: four pre-existing infos, none
      new); every new module has unit tests (**met**); the routing test
      states a measured accuracy (**2.6**).
- [ ] Battery: an hour of front-desk-only use shows no measurable drain
      over plan 125's baseline.

## Next plans

- **Delivery follow-ups**: settle a row whose echo was lost (plan 178,
  way 3), reach other paired
  devices from the side (a short-lived connection per send), and act on a
  refusal answered by the relay.
- **Typed app actions from the side**: session lifecycle and navigation
  still need their own answer to the single-active-session limit.
- **Slice 2 dismissal wire shape**: a new mesh message or a manager-room
  control frame, riding the plan 145 ledger.
- **Orchestrator-side arrival policy**: how a stale delegation's context
  snapshot is presented, and what "I dropped X because Y" looks like.
- **Public onboarding**: guided Termux bootstrap, or a dedicated inference
  service, if the manager becomes a public feature.
- **Overlay depth**: only if the entry-point framing is rejected.
- **Settings and destructive ops in the API**: only after the audit trail
  has shipped and the whitelist has held in practice.
