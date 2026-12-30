# Plan 191 — Thinking level for `spawn_worktree`

## Context

`spawn_worktree` starts a fresh Pi session in a worktree, visibly or
headless under the Piper supervisor. It takes an optional model
(`provider` + `model_id`), but no thinking level. A manager that wants a
worker on `high` for a hard review, or on `low` for a cheap one, could not
say so. The worker started with whatever default the settings held.

Pi itself can do it: `pi --thinking <level>` is a standard CLI flag. It
overrides a `--model` suffix and is clamped to the model's capabilities.
The flag needs no model, so a spawn can set the level alone.

The owner chose on 2026-12-30 (decision #49):

- **Scope:** Pi, visible and headless. AGY gets nothing: `remote-pi agy`
  has only `--model`, and no thinking flag exists.
- **Without a model:** the level still applies. Pi clamps it to the model
  it picks.
- **Levels:** the 7 the CLI accepts, `off` to `max`. The wire
  `ThinkingLevel` for the app stays at its 6 buttons; this is a start flag,
  not an app control.

## Scope

| Part | Content |
|---|---|
| A | The level on both spawn paths: the terminal command and the supervisor's `start_transient` |
| B | Validation before any worktree is created |
| C | The parameter on the Pi tool, the MCP tool and the `$rp_control` envelope |
| D | Tests and docs |

Not part of this plan: the app's thinking control (plan/28), a thinking
level for AGY, a persisted default for new sessions, a suffix on
`--model` (the standalone flag is clearer and composes with both paths).

## Design decisions

1. **One checked set, living guards where values enter.**
   `SPAWN_THINKING_LEVELS` in `protocol/types.ts` is the single list.
   `parseSpawnThinking` turns an arbitrary value into a level or a refusal.
   The check runs where untrusted values arrive: on both tool surfaces (a
   bad call never leaves the caller's machine; on MCP the SDK enforces the
   `z.enum` before the handler runs), in `_spawnWorktreeSession` (before
   `createWorktree`), and in the supervisor's `start_transient` op (the
   pipe is trusted like `model`, but a closed set is cheap to check, and
   the guard then covers restarts and future callers). The check in
   `buildAgentCommand` is defensive for direct callers of the exported
   builder: on the spawn path it cannot fire, because the level was
   narrowed before it (review of #210).
2. **Refuse before create.** An unknown level, or a level with AGY, is
   refused before a worktree exists. A leftover worktree for a spawn that
   never started is the failure mode plan/167 already fought (ai-review
   #113 M2).
3. **AGY is refused, never silently dropped.** Starting AGY and ignoring
   the level would read as success for a request half of which never
   happened. The rule matches the unknown-agent rule of plan/173. Both
   tool surfaces refuse on the caller's side too: an old peer does not
   know `thinking` and would start AGY without it (review of #210, LOW 5).
4. **The level travels as its own field.** `thinking` on
   `RpControlRequest`, on `start_transient` and on `RpcChildOptions`. It
   lives in the child's options so auto-restarts keep it, exactly like
   the model. `--thinking` is appended after `--model`.
5. **Absent means absent.** No level: no flag, no field on the wire, the
   pre-191 command byte for byte. Older peers see the old shape.
6. **No environment handover.** The model is handed to the extension in
   `REMOTE_PI_START_MODEL` because a headless Pi learns its model only at
   the first turn. The thinking level has no such gap: the SDK's
   `thinking_level_select` fires at start, and the room meta mirrors it
   (plan/28). So no second variable.

## Expected structure

- `pi-extension/src/protocol/types.ts`: `SPAWN_THINKING_LEVELS`,
  `SpawnThinkingLevel`, `parseSpawnThinking`, `RpControlRequest.thinking`.
- `pi-extension/src/actions/launch.ts`: `piThinkingFlag`,
  `AgentCommandInput.thinking`, AGY refusal in `buildAgentCommand`.
- `pi-extension/src/daemon/rpc_child.ts`: `rpcSpawnArgs(..., thinking)`,
  `RpcChildOptions.thinking`, the getter.
- `pi-extension/src/daemon/control_protocol.ts`: `thinking` on
  `start_transient` and on `DaemonInfo`.
- `pi-extension/src/daemon/supervisor.ts`: threaded through
  `_opStartTransient` and `_spawnEntry`; shown by `list`.
- `pi-extension/src/main.ts`: `_spawnWorktreeSession` validates, passes to
  the supervisor or to `buildAgentCommand`; the `$rp_control` case reads
  `ctrl.thinking`.
- `pi-extension/src/session/control_tools.ts` and
  `pi-extension/src/mcp/mesh_server.ts`: the parameter, the local and the
  remote hand-off.
- Docs: `pi-extension/README.md`, `pi-extension/skills/agent-network/SKILL.md`,
  root `CHANGELOG.md`.

## Steps with acceptance criteria

1. **Pure helpers.** `piThinkingFlag` and the extended `rpcSpawnArgs`
   produce `--thinking <level>` after `--model`, nothing without a level,
   and throw or omit for a value outside the set.
   - Acceptance: unit tests in `launch.test.ts` and `rpc_child.test.ts`.
2. **`_spawnWorktreeSession`.** A level reaches `start_transient` and the
   terminal command; an unknown level or AGY plus a level returns
   `ok:false` with `createWorktree` never called.
   - Acceptance: `spawn_worktree_headless.test.ts`.
3. **Supervisor.** `start_transient` with `thinking` spawns, and `list`
   reports it next to `model`.
   - Acceptance: `supervisor.test.ts`, end to end over the control pipe.
4. **Tool surfaces.** The Pi tool passes the level locally and in the
   envelope, omits it when absent, refuses an unknown one before any
   spawn. The MCP tool declares the enum.
   - Acceptance: `control_tools.test.ts`; typecheck covers the MCP schema.
5. **Docs.** README line, SKILL table row and bullet, CHANGELOG entry under
   Unreleased, this plan.

## DoD

- `pnpm --dir pi-extension typecheck` is green.
- The focused suites pass; the full suite passes with `--maxWorkers=4`.
- A spawn without `thinking` produces the identical command and envelope as
  before (tests 3 and 4 of the steps).
- No worktree is created for a refused level.

## Next plans

- A release that ships this with the next extension version.
- If AGY ever grows a thinking or effort flag, extend `buildAgentCommand`
  and drop the refusal; the wire field is already agent-neutral.
