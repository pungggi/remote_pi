# Plan 185 — Watchdog keeps the local model server up

## Context

The `device` daemon of this PC answers chat prompts with a local model
(`strata/qwen4-35b-a3b-ud-q4_k_xl` on `127.0.0.1:8080`, set on 2026-12-16;
until then it sat on an Ollama model that was not running, and 40 requests
failed without anyone noticing). A dead server therefore means a silent
daemon again.

The host-local watchdog (`pi-extension/scripts/piper-watchdog.ps1`, live copy
at `~/.pi/piper/piper-watchdog.ps1`, plan/159 and plan/168) already keeps the
relay, the supervisor and the device child alive. It gets a third watch. The
owner asked for it on 2026-12-16: the daemon should simply restart the server
when it is not running.

## Scope

| Part | Content |
|---|---|
| A | The Strata watch in the watchdog: health check, start through the owner's shortcut, kill and start after a long silence |
| B | Heartbeat line and log lines for the new watch |

Not part of this plan: waiting for the model inside the daemon, a start
hook in the extension, autostart of Strata at login.

## Design decisions

1. **Health first.** While `GET /v1/models` answers with a model list,
   nothing is started, whatever the process list says.
2. **No process: start once, then keep hands off.** The start goes through
   the owner's shortcut `Strata Qwen4-35B 180K - Start.lnk` (it opens the
   same console as a double click). For `$StrataCooldownSec` (180 s) the
   watchdog does not start again, so a slow load never becomes a start loop.
   Five starts in a row without a healthy answer end the trying until
   health returns, so a missing shortcut cannot open a window every three
   minutes forever. This cap covers starts without a process only: a
   present but silent server is replaced again and again (decision 3),
   its console closed each time.
3. **Process but silent: the port tells loading from busy.** Both parts of
   a launch count as present: the server (`serve.server --port 8080`) and
   its runtime host (`strata_control.runtime --host launch-…` of this
   preset). Without a listener the model is loading: the watchdog waits
   `$StrataMaxFail` cycles (20, about ten minutes after the cooldown). With
   a listener that does not answer it is busy with a long request, or
   wedged: `$StrataMaxFailBusy` cycles (60, about thirty minutes), because a
   running request must not be cut short. Then the whole tree goes (host
   with server) together with the console the shortcut opened (matched on
   `cmd /k …start-180k.cmd` at the end of the command line), and it starts
   again.
   Live check of 2026-12-16: the server opens its port only once the model
   is loaded (port closed with both processes up, open and loaded 40 s
   later), so a loading server is always under the shorter limit.
4. **The test runs copies.** A copy of the script runs under another mutex
   name, with its own log and cycle limit, and cut off from this host:
   relay and supervisor paths point to nothing, the supervisor pipe and
   process pattern match nothing, the relay health is a stub, the start is
   a counting shortcut, and the only process a copy can kill is a dummy.
   No copy starts before the stub answers.
5. **Always alive (owner, 2026-12-16).** There is no pause file. Strata is
   started at every login, and a stop through the Stop shortcut is undone
   within one cycle. The owner chose this over a pause file.

## Expected structure

- `pi-extension/scripts/piper-watchdog.ps1`: the config block, `Test-Strata`,
  `Get-StrataProcess`, `Start-Strata`, the block in the loop, the heartbeat.
- The live copy is replaced with the repo copy and the watchdog is restarted
  through its Startup shortcut.

## Steps

1. **Watch.** Acceptance: the isolated test
   (`pi-extension/scripts/test-piper-watchdog-strata.ps1`, run under Windows
   PowerShell 5.1 with `-Script .\piper-watchdog.ps1`) passes its checks in
   seven cases: one start and no second one during the cooldown; a second
   start only after the cooldown; the cap on starts and its lift when
   health returns; a loading process is not killed when health returns
   mid-way and the counters start over; a silent process without a listener
   is killed after the limit and restarted once, and not before; a busy port
   is not killed; a healthy server is left alone.
2. **Live.** Acceptance: the server is stopped with the official stop
   command; the watchdog starts it through the shortcut within one cycle;
   the server answers `loaded` again; the device daemon answers a prompt.

## DoD

- The live copy equals the repo copy, and the running watchdog reports
  `strata=OK` in every heartbeat.
- The parse of the script has no error under Windows PowerShell 5.1.
- The root `CHANGELOG.md` has an entry.

## Risks and limits

- **A console window opens on the desktop** when the watchdog starts the
  server, as with a double click. That is the owner's shortcut.
- **The first prompt after a crash still fails** if it arrives before the
  server is back (about two and a half minutes). The daemon does not wait.
- **A stop on purpose is not possible** while the watchdog runs (decision
  5).
- **The pattern is host specific.** Another machine needs its own shortcut
  and process pattern, like the other paths in the script.
- **An elevated server can hide.** A process started with higher rights may
  not show its command line to the watchdog and then reads as absent, which
  can lead to a second start after the cooldown. The shortcut is not
  started elevated, so this does not happen today.
