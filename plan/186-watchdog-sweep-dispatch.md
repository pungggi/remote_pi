# Plan 186 — The watchdog dispatches the review sweep inside the slot

## Context

The central review sweep of `pungggi/ai-review` (`sweep_run.yml`) was moved
to the real model slot on 2026-12-16 (cron `*/15 16-23`, slot 16:00 to
00:00 UTC). The first scheduled tick never came: by 17:51 UTC there was no
scheduled run at all. The history shows that this is not new. GitHub
delivers the schedule of that repo about once a day at a random hour
(14.12. 06:58, 15.12. 13:14, 16.12. 07:55 UTC), and the notes in the
workflow file list every remedy that was tried in November without
lasting effect: a rename, touching commits, disable and enable, one cron
line instead of two.

A manual dispatch works every time (validated on 2026-12-16 at 08:15 and
again at 18:07 UTC, the second one from this watchdog: slot check true, 53
repositories swept, one first review posted, no HTTP 429).

The owner chose on 2026-12-16 that the always-on watchdog of this PC
dispatches the sweep itself (plan/185 runs there since the same day).

## Scope

| Part | Content |
|---|---|
| A | A fourth block in `piper-watchdog.ps1`: dispatch the sweep inside the slot |
| B | Heartbeat and log lines for it |

Not part of this plan: the per-repo sweeps (they keep their GitHub
schedule), a trigger from the phone, any change in `pungggi/ai-review`.

## Design decisions

1. **Inside the slot only.** `$SweepSlotStartUtc` to `$SweepSlotEndUtc`
   (UTC hours, end exclusive) mirror the slot variables of the sweep. The
   sweep's own slot check stays as it is, so a wrong clock here cannot
   spend model calls outside the slot.
2. **One dispatch per slice.** `$SweepEveryMin` (15) slices the day; the
   first cycle of a slice dispatches, the others report `done`. So at most
   four dispatches an hour, never two in the same slice.
3. **Never stack runs.** The workflow queues overlapping runs
   (`cancel-in-progress: false`). While the newest run has not completed,
   the watchdog skips the dispatch and retries in the next cycle.
4. **A failing call is retried, not repeated.** When `gh` does not answer
   or the dispatch fails, the next cycle tries again. The heartbeat shows
   `gh?*n` or `FAIL*n` with the number of attempts in the slice; the log
   has the first and every tenth attempt. The count starts again with
   every slice and after every dispatch. An empty answer from `gh` counts
   as unknown, because `gh` prints `[]` when there are no runs.
5. **This PC is now part of the review pipeline.** Without it no sweep
   runs. That is the owner's choice against a schedule that fires once a
   day.
6. **The test never dispatches.** Every copy of the script sets
   `$SweepEnabled` to `$false`; the sweep cases point `$SweepGhExe` at a
   fake that only records its arguments or reports a run in progress.

## Expected structure

- `pi-extension/scripts/piper-watchdog.ps1`: the config block,
  `Test-SweepSlot`, `Test-SweepRunning`, `Start-Sweep`, the block in the
  loop, the `sweep=` field of the heartbeat.
- `pi-extension/scripts/test-piper-watchdog-strata.ps1`: three cases for
  the dispatch.
- The live copy is replaced with the repo copy and the watchdog is
  restarted through its Startup shortcut.

## Steps

1. **Dispatch.** Acceptance: the isolated test passes its five cases: one
   dispatch per minute slice and never two in the same minute; no dispatch
   while a run is in progress, across slice boundaries too; no `gh` call
   outside the slot; a missing `gh` and a failing dispatch are counted in
   the heartbeat, logged once and retried in the next cycle.
2. **Live.** Acceptance: the restarted watchdog dispatches in its first
   cycle inside the slot; the run appears in `pungggi/ai-review` as
   `workflow_dispatch`; its slot check says `in_slot=true`.

## DoD

- The live copy equals the repo copy; the heartbeat ends with `sweep=` and
  one of `off | idle | sent | done | running`, or `FAIL*n` / `gh?*n` with
  the number of attempts in the slice.
- The parse of the script has no error under Windows PowerShell 5.1.
- The root `CHANGELOG.md` has the entry. `app/assets/CHANGELOG.md` gets
  none: the watchdog is not app code (same as plan/185).

## Risks and limits

- **Four dispatches an hour at most.** A long sweep is not stacked
  (decision 3), so reviews may come later than 15 minutes after a push
  when the queue is busy.
- **`gh` must be logged in** in the session of the watchdog (keyring of
  the owner). A lost login shows as `gh?` in every heartbeat.
- **The GitHub schedule stays registered** and may still fire once a day
  at a random hour; outside the slot its slot check skips it without a
  model call.
