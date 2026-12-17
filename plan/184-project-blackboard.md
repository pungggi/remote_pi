# Plan 184 — Project blackboard: shared notes and tasks for the agents of one project, on one machine

## Context

The agent-network skill advises: "Keep non-urgent state in a shared file (a
blackboard), not in messages." Nothing provides that file. Each agent invents
its own place and format, and workers in other worktrees or in AGY never see
it. State that is not a message (a decision, a task someone has taken, the
result of a phase) today travels as messages or not at all.

Plan/177 routes delegations through messages, and plan/182 made messages
timely. Both leave the question open where the state between the messages
lives.

The ChronoChess work on 2026-12-16 showed the need: one orchestrator, several
workers and review phases in the same repository, coordinating by message.

## Scope

| Part | Content | PR |
|---|---|---|
| A | Board library: path rule, file format, locking, the operations | PR1 |
| B | Three Pi tools: `blackboard_read`, `blackboard_put`, `blackboard_update` | PR1 |
| C | The same three tools on the MCP server for AGY peers | PR2 |
| G | Docs, and a GitHub issue for the cross-device board | both |

Not part of this plan: replication to other machines or the phone, push
notifications on change, a view in the app, expiry of entries.

## Design decisions

1. **One board per project (owner, 2026-12-16).** The root is the main
   repository root of the caller's working directory, not the worktree root
   (`actions/git_status.ts:214` already resolves it). Outside a git
   repository the root is the working directory itself. Reason: the agents
   that work together sit in worktrees of one repository, and other projects
   should not see each other's board.
2. **Notes and tasks (owner, 2026-12-16).** An entry is
   `{ key, topic, text, state, assignee, author, version, createdAt, updatedAt }`
   with `state` in `open | claimed | done`. `key` is the identity: a readable
   id of at most 64 characters (`a-z`, `0-9`, `.`, `_`, `-`), chosen by the
   writer. `topic` is an optional free label of at most 64 characters.
3. **Three tools, identical for Pi and MCP.**
   - `blackboard_read({ key?, sinceRevision?, state?, topic? })`: with `key`
     one full entry, otherwise a list of at most 30 entries with a preview of
     160 characters. `sinceRevision` returns only entries changed after that
     revision, which makes polling cheap.
   - `blackboard_put({ key, text, topic?, expectedVersion? })`: creates an
     entry (`open`, version 1) or changes its text (version plus one). With
     `expectedVersion` a stale write is refused and names the current
     version. Without it the last write wins.
   - `blackboard_update({ key, action })` with `claim | release | done |
     reopen | remove`: `claim` sets the caller as `assignee` and the state to
     `claimed`; it is refused while another address holds the claim and names
     the holder. `remove` is allowed to the author of the entry and to
     everyone for a `done` entry.
4. **File:** `<REMOTE_PI_HOME || home directory>/.pi/piper/blackboard/<repo name>-<8 hex of the root path>.json`,
   plain JSON `{ format: 1, revision, entries }`. Reason: the owner can open
   it in an editor, and Pi and AGY reach it as two processes without the
   mesh.
5. **Nothing expires silently.** There is no time to live. The board is never
   pruned by the tooling. Retired work is marked `done` or removed on
   purpose.
6. **Limits refuse instead of growing.** 200 entries per board, 4000
   characters of text and 64 of topic per entry. A write past a limit fails
   with a message that says which limit.
7. **Every operation is a locked read-modify-write.** A lock file next to the
   board, opened with the `wx` flag, retried for up to two seconds; a lock
   older than ten seconds counts as stale. The write goes to a temporary
   file and is renamed into place. Reason: Pi and AGY processes write the
   same file.
8. **A damaged board is never overwritten.** If the file does not parse, a
   write is refused and names the file. A read reports the damage. Reason:
   the file may hold the only copy of a decision.
9. **No wire change and no relay traffic.** Cross-device access is a later
   plan; the owner asked for a GitHub issue first (2026-12-16).
10. **Nothing is read or written at idle.** The file is touched only by a
    tool call. The tools are registered for every session like `agent_send`
    (plan/182, unchanged by decision), with hand-written JSON schema
    (plan/143).

## Expected structure

- `pi-extension/src/session/blackboard.ts` (new, light, no Pi imports): root
  resolution, path, load and save with the lock, the operations, the limits.
- `pi-extension/src/session/blackboard_tools.ts` (new): the three tool
  definitions and their text output.
- `pi-extension/src/index.ts`: registers the tools next to the inbox tools
  (plan/182).
- `pi-extension/src/actions/git_status.ts`: exports the main-repository-root
  helper.
- `pi-extension/src/mcp/mesh_server.ts`: the three MCP tools (PR2).
- Docs: `pi-extension/skills/agent-network/SKILL.md`, the root
  `CHANGELOG.md`.

## Steps

### PR1: A + B + G

1. **Library.** Acceptance (tests on a temporary directory): create, read
   one, list, change text with and without `expectedVersion`; `claim`
   refused while another address holds it; `release`, `done`, `reopen`;
   `remove` by the author, by others on a `done` entry, refused otherwise;
   each limit refuses and names itself; the revision grows with every write.
2. **Lock and file safety.** Acceptance: two callers that hold the lock in
   turn both land their write; a lock older than ten seconds is replaced; a
   file that does not parse makes the next write fail and leaves the file
   byte for byte as it was.
3. **Path rule.** Acceptance: a worktree and its main repository resolve to
   the same board path; a directory outside git resolves to its own board;
   `REMOTE_PI_HOME` moves the board directory.
4. **Pi tools.** Acceptance: the three tools call the library with the
   session's working directory and address; the text output of `read` stays
   under 30 entries and 160 characters of preview per entry; the thin-entry
   test (`entry_lazy.test.ts` pattern) shows that a session that never calls
   the tools creates no board file.
5. **Docs.** The skill replaces its one-line advice with the three tools and
   rules of use: one fact per entry, readable keys, claim before working on
   a task, mark done, never remove another agent's open entry, no
   credentials in the board.

### PR2: C + G

1. **MCP tools.** Acceptance: the same operations through `mesh_server.ts`
   with the AGY host's working directory and address; a Pi agent and an AGY
   agent in one repository see each other's entries (one test that drives
   both paths against one temporary board).
2. **GitHub issue** for the cross-device board, with the sketch: replicate
   through the relay with a per-entry version and last-write-wins on
   conflict, or keep one authoritative board per project and route reads.

## DoD

- `pnpm typecheck` and the full test suite are green. The plan/182 tests are
  unedited.
- A session that never calls the tools behaves as on `main` today and writes
  no file.
- No new dependency. `index.ts` imports nothing heavy (plan/143).
- The skill and the changelog are updated, and the issue exists.

## Risks and limits

- **Trust is the machine.** Every local agent can write, as it could edit any
  file. The author is recorded, and `remove` is restricted (decision 3).
- **Plain text on disk.** A board must not hold credentials; the skill says
  so.
- **Same machine only.** A phone or a second PC has no board until the later
  plan.
- **No notification.** An agent learns of a change when it reads, or with
  `sinceRevision` when it polls.
- **PID reuse on stale locks.** A dead holder whose PID was reused by another
  live process makes waiters refuse after the lock timeout instead of reaping.

## Decisions on the open points (approved 2026-12-16)

1. Scope: one board per project.
2. Form: notes and tasks with `open | claimed | done`.
3. Reach: this machine now; cross-device as a GitHub issue, handled
   separately.

## Next plans

- Cross-device board (the issue of PR2).
- A line in the context notice when the board's revision changed since the
  session last read it.
- A board view in the app.

## Amendments after implementation and review (2026-12-16)

1. **Per-entry `revision` stored next to `version`.** Tracks the board revision of
   each entry's last change so `sinceRevision` reflects both `put` and `update`
   transitions (`claim`, `release`, `done`, `reopen`) without conflating them with
   per-entry `version`.
2. **Unjoined Pi caller fallback (`<cwd>@<agent_name>`).** Sessions not joined to
   the mesh derive their caller address instead of refusing, so Pi and AGY can
   use the board without the mesh as planned.
3. **`resolveMainRepositoryRoot` export and lazy-boundary assertion.**
   `actions/git_status.ts` exports `resolveMainRepositoryRoot` so the library
   reuses `mainRepositoryRoot`, and `entry_lazy.test.ts` asserts no blackboard
   directory or file is created when the tools are never called.
4. **Post-review lock, Windows hash, and caller-normalization hardening.** Locks
   carry a `token` and `pid`; a lock counts as stale only when older than the
   limit and its PID is not alive, with reaping serialized under a `.reap` lock;
   both `release()` and the pre-rename write check verify the `token`; the root
   path is lowercased before SHA-256 hashing on `win32`; and unjoined callers
   canonicalize `cwd` with `realpathSync.native` and format the address via
   `sanitizeMeshName` and `composeAddress` to match joined mesh peers.
5. **MCP strict schemas and pre-join caller identity (PR2 review).** Over MCP an
   unknown tool parameter is refused (`z.strictObject`), and the caller identity
   of an unjoined AGY session is `<cwd>@<name>` (canonicalized via
   `realpathSync.native`) with the documented pre-join limit (two unjoined
   sessions share that address and a later `#N` join suffix diverges from it).
