# Plan 187 — Exit trace for AGY sessions

## Context

On 2026-12-16 the ChronoChess manager session reported six AGY sessions
that had ended without anyone closing them, among them an orchestrator and
the owner's own session. It found no trace: not in the watchdog log, not in
the supervisor log, not under the AGY directories.

The cause of the disappearance is not in the extension. Nothing in the
AGY plugin or in `remote-pi agy` ends a process: there is no idle timeout,
no keepalive, no kill. `pruneDeadConversations` only deletes the registry
file of a process that is already dead. So the only thing the machine kept
was a record that vanished, and with it the time.

The owner agreed to the manager's proposal on 2026-12-16: leave one line
whenever a record is removed, so the next case can be dated.

## Scope

| Part | Content |
|---|---|
| A | One log line per removed registry record, in the prune and in the shutdown cleanup |
| B | A note in the agent-network skill: where the trace is and how to read it |

Not part of this plan: any change to how AGY sessions run (no idle timeout,
no keepalive), a trace when a dead process is merely noticed but its record
is kept, a view in the app.

## Design decisions

1. **Exactly one line per removed file.** The line is written after the
   unlink succeeded. Two mesh servers that race for one record produce one
   line, and a second prune of the same record produces none.
2. **Two events.** `pruned-dead`: the process was no longer alive and the
   record went with the next prune. `removed-on-shutdown`: the host exited
   and its mesh server cleaned up. A normal exit and a crash are told apart
   by the event.
3. **The line carries the record and the time.** JSON: `ts` (when the
   record went), `event`, `hostPid`, `conversationId`, `workspacePath`,
   `state`, `updatedAt` (the last sign of life). `ts` is an upper bound for
   the end; a dead session is noticed only when another mesh server prunes.
4. **The file is `agy-registry.log` under `.pi/piper`** of the same root
   as the registry (`REMOTE_PI_HOME` or the home directory), next to the
   supervisor and watchdog logs. JSON lines. Above 1 MB the file is moved
   aside once (`agy-registry.log.<time>.<pid>.old`) and the log starts
   empty; only the newest archive stays, so the trace takes about 2 MB at
   most. Rotation renames and never rewrites: two mesh servers that rotate
   at once cannot overwrite each other's lines.
5. **The trace never gets in the way.** Writing it cannot throw into the
   prune or the shutdown.

## Expected structure

- `pi-extension/src/session/conversation_registry.ts`:
  `registryLogPath()`, `appendRegistryLog()`, `tryRemoveFile()`, used in
  `pruneDeadConversations()` and `removeConversationsForHost()`.
- Tests next to the existing registry tests.
- `pi-extension/skills/agent-network/SKILL.md`: one question in the
  Mini-FAQ.

## Steps

1. **Trace.** Acceptance: a pruned dead-host record leaves exactly one line
   with all fields; a live record, a malformed file and a foreign file leave
   none; a second prune leaves none. The shutdown cleanup leaves one line
   per removed record with its own event. The log lies under
   `REMOTE_PI_HOME` in the test.
2. **Docs.** Acceptance: the skill names the file and both events, without
   a personal path.

## DoD

- `pnpm typecheck`, the full test suite and `pnpm build` are green.
- No session behaves differently: only a log line is added.
- The root `CHANGELOG.md` has the entry. `app/assets/CHANGELOG.md` gets
  none: the watchdog and this extension are not app code (same as plan/185
  and plan/186).
- The manager session is told when the change is merged, because the trace
  starts with the next build and restart of the sessions.

## Risks and limits

- **The time of death is not the time of the line.** A session that dies
  while no other mesh server runs is traced when the next one starts.
- **The file grows with every session end.** The cut above 1 MB bounds it.
- **An AGY that never joined the mesh has no record** and therefore no
  line.
- **A crash between the unlink and the log line loses that one line.** The
  order is deliberate: a line only for a file that is really gone. The
  window is one statement.
- **The logged content is what was read just before the unlink.** A record
  rewritten in that instant is logged with its older content.
- **A line that cannot be written** (full disk, no right) is reported once
  on the mesh server's stderr, nowhere else.
- **A line another mesh server appends between the size check and the
  rename** lands in the archive, not in the live log. It is not lost.
- **The size is checked before every line** (two file calls per removed
  record). Removals are rare, so that costs nothing worth caching.
