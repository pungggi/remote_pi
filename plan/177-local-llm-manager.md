# Plan 177 — Local LLM manager: front desk, delegation queue, Termux brain

Status: planned 2026-12-04, decisions closed the same day in a grill session.
The session log stays out of the repo; every decision is in the table below
and in [`00-decisions.md`](00-decisions.md).

**Progress (2026-12-04): slice 2 steps 2.1 to 2.4 are built and tested, not
yet reachable from the UI. Delivery (2.3) waits on one open decision.**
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
  no path to a session the user is not looking at.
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
   navigation hit the single-active-session limit above. They stay out of
   the API until that is settled.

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
| `state` | `queued`, `sent`, `delivered`, `removed` |
| `confidence`, `decidedByBrain` | Which step routed it, and how surely. For tuning. |

- **States move forward only.** `queued → sent → delivered`, or any state
  to `removed`. Nothing returns to `queued` silently.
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

### The task ledger

- **Derived on every read, never stored.** "What is in flight" is computed
  from the queue rows and the live rooms. A stored copy would drift (the
  plan 149 lesson).
- **Five phases, each true.** `waiting_untargeted`, `waiting_offline`,
  `ready_to_send`, `in_flight`, `delivered`. A queued row whose target is
  online is "ready to send", not "in flight": nothing has been delivered.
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
- **Not routes yet**: session lifecycle and navigation. Every app action
  goes through the active session (see State of the code). They are added
  together with the answer to the open decision below.
- **Not started at boot.** Nothing can call the API before the brain
  exists, so the app opens no socket until setup starts it (slice 3).
- **Bounded input.** A body over 256 KiB is refused (`413`). Past the cap
  the server keeps reading and discarding up to 16 MiB, so a mistaken
  caller can finish writing and still read its answer. Beyond that it
  drops the connection.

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
    delegation_entry.dart        # one row: immutable text, forward-only state
    delegation_queue.dart        # durable box, short ids, retarget
    s1_router.dart               # pure route(text, inventory); never guesses
    task_ledger.dart             # derived, five phases, no prose
    manager_inventory.dart       # routable rooms from ConnectionManager + PairingStorage
    manager_service.dart         # submit / enqueue / ledger: the front desk's promises
    local_api/api_token.dart     # bearer token: generate, compare, store, rotate
    local_api/api_audit.dart     # durable trail, one line per request
    local_api/local_api_server.dart  # loopback HttpServer, whitelist, card gate
  lib/data/local/boxes.dart      # two durable boxes: delegation_queue, manager_audit
  lib/config/dependencies.dart   # registered, none resolved until 2.5
  test/data/manager/…            # one test file per module; the API over a real socket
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

**Progress 2026-12-04.** 2.1, 2.2 and 2.4 are built and tested. 2.3 is
built except delivery, which waits on the open decision below. 2.5 and 2.6
are not started.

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

- `DelegationQueue`: `enqueue`, `markSent`, `markDelivered`, `remove`,
  `retarget`, short ids that are never reused.
- `TaskLedger`: derived view over queue rows plus live rooms, so "what is
  in flight" never needs a model.
- `ManagerService`: `submit` stores a delegation verbatim, answers status
  and queue requests from the ledger, and returns session and navigation
  decisions to the caller.
- **Delivery: not built.** Sending a queued row to its room goes through
  the app's active session today. See the open decision below.

**Acceptance**: offline enqueue and restart survival **met**; exactly-once
in-order delivery on reconnect **pending** the decision.

### 2.4 — Localhost API

- `LocalApiServer` on `HttpServer.bind(InternetAddress.loopbackIPv4)`.
- Token middleware, route table with the risk class per route, the
  confirmation gate, the audit log.

**Acceptance**: no token is `401`; every built route answers; an unknown
route is `404` and leaves an audit line; a needs-confirmation route does
nothing until approved, and a success that skipped the card is refused;
the server is bound to `127.0.0.1`. **Met** (exercised over a real socket).

### 2.5 — Manager UI

- Pinned manager room, dispatch cards with deep links, the degradation
  strip (shown as "front desk only" until slice 3), the overlay entry, and
  the card that answers `ApiConfirmation`.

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

## Open decision: delivering to a session the user is not looking at

The grill decided "delivery on reconnect": when the orchestrator comes
online, the front desk sends its queued rows. The code cannot do that yet,
and the reason is structural, not a missing function. Every send goes
through the active session. These are the real options; **none is chosen**.

| Option | How | Cost |
|---|---|---|
| **A. Switch, send, switch back** | Reuse the active-session path twice, as Home already does once | The user's connection and view jump. Races with what the user is doing. Flicker on Home. |
| **B. Deliver when the room is opened** | The dispatch card's deep link flushes that room's rows through the normal path | Not automatic. The offline story becomes "kept until you open the room", which is weaker than what was decided. |
| **C. A send-only path to a non-active room** | The transport already multiplexes peers over one socket; add a way to send to `(peer, room)` without moving the active session | New transport and transcript work to design and test. The row must still land in that room's box. |

- **Recommendation to discuss: C.** It is the only option that keeps the
  decision as made. B is the cheap fallback if C proves too invasive.
- **The brain does not remove the need.** A mesh message from the brain
  arrives as another agent's message, not as the user's turn in the room's
  transcript.
- The same limit is why session lifecycle and navigation are not API
  routes yet. Whichever option wins should answer both.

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
      enqueues verbatim, and delivers on reconnect. (Routing and enqueue
      are done; app actions and delivery are not.)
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

- **Delivery**: choose A, B or C above. Then exactly-once in-order
  delivery on reconnect, and the session and navigation routes.
- **Slice 2 dismissal wire shape**: a new mesh message or a manager-room
  control frame, riding the plan 145 ledger.
- **Orchestrator-side arrival policy**: how a stale delegation's context
  snapshot is presented, and what "I dropped X because Y" looks like.
- **Public onboarding**: guided Termux bootstrap, or a dedicated inference
  service, if the manager becomes a public feature.
- **Overlay depth**: only if the entry-point framing is rejected.
- **Settings and destructive ops in the API**: only after the audit trail
  has shipped and the whitelist has held in practice.
