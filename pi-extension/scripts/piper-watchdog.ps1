# piper-watchdog.ps1 — Autostart + Heartbeat + Auto-Restart fuer Piper
# Ueberwacht: relay.exe (HTTP /health) + pi-supervisord (named pipe).
# Startet fehlende Prozesse, startet bei $MaxFail gescheiterten Heartbeats neu,
# loggt jeden Zyklus nach watchdog.log (mit groben Cap).
#
# Plan/159 — this is the SHIPPED copy of the host-local watchdog. The live
# script lives at ~/.pi/piper/piper-watchdog.ps1 (started by the Startup
# shortcut "Piper Watchdog"). Copy it there after adjusting the paths below
# to this host. Design rules (learned the hard way, 2026-11-07 incident):
#
#   - RELAY: health-first. A relay we cannot inspect (started elevated, Path
#     unreadable) is still serving — never spawn a duplicate while /health
#     answers. Process visibility is only consulted when health FAILS.
#   - SUPERVISOR: start via `cmd /c node … >> supervisord.log 2>&1` (the
#     VBS quoting — single-quoted PS strings need NO "" escaping). Direct
#     Start-Process -RedirectStandard* silently produced no files here.
#   - ONE start path per machine: keep exactly ONE of {Task Scheduler
#     RemotePiSupervisor, this watchdog} launching the supervisor. The
#     supervisor's single-instance guard covers races, but duplicate
#     launchers double the log noise and the confusion.
#
# Plan/168 — two upgrades:
#   - SUPERVISOR PROBE: real request/response round-trip (`{"op":"status"}`),
#     not connect-only. Windows completes named-pipe connects at the OS
#     level even when the server's event loop is wedged (2026-11-22: the
#     daemon answered nothing for 5.5 h while "connect" kept succeeding).
#   - DEVICE lastSeenAt STALENESS BOUNCE: the device daemon heartbeats
#     rooms.json every 60 s (plan/168 daemon-side tick). If it freezes for
#     $StaleSec the supervisor's own self-heal missed it (this catches the
#     shape where the child's RPC loop still answers get_state while the
#     extension tick is dead). Kill ONLY the device child — the status probe
#     just proved the supervisor alive, and it crash-respawns the child with
#     --continue. Rate-limited so a longer relay outage cannot turn this
#     into a kill loop; a non-running child (plan/159 crash-loop backoff)
#     is never bounced from here.
#
# Plan/185 — third watch: the local model server (Strata on 127.0.0.1:8080).
# The device daemon answers with a local model, so a dead server means a
# silent daemon. Rules (owner, 2026-12-16: always keep it alive; there is
# no pause, the Stop shortcut is overruled within one cycle):
#   - HEALTH-FIRST, like the relay: while /v1/models answers, nothing is
#     started, whatever the process list says.
#   - NO PROCESS -> start once through the owner's shortcut (it opens the
#     same console as a double click), then keep hands off for
#     $StrataCooldownSec so a slow start never becomes a start loop.
#     $StrataMaxStarts starts in a row without an answer end the trying
#     until health returns. This cap covers starts WITHOUT a process (a
#     missing or failing start); a present but silent server is replaced
#     again and again, its console closed each time.
#   - PROCESS BUT SILENT -> a loading server has no listener yet and gets
#     $StrataMaxFail cycles (about 10 min after the cooldown); a server
#     whose port still accepts connections is busy or wedged and gets
#     $StrataMaxFailBusy (about 30 min), because a long request must not be
#     cut short. Then the whole tree goes (runtime host with its server)
#     and the console the shortcut opened, and it starts again.
#   - A watchdog test runs copies under other mutex names with its own
#     relay and supervisor paths, pipe and process pattern ($SupPipeName,
#     $SupProcPattern, $MaxCycles).
#
# Plan/186 — fourth block: the review sweep of pungggi/ai-review. GitHub
# delivers the schedule of that repo about once a day at a random hour (its
# own workflow file lists every earlier remedy that failed), so this watchdog
# dispatches the sweep itself. Rules:
#   - Only inside the review slot, $SweepSlotStartUtc to $SweepSlotEndUtc
#     (UTC hours, end exclusive; start = end means always).
#   - One dispatch per slice of $SweepEveryMin minutes, so at most four an
#     hour, never two in the same slice.
#   - The workflow queues overlapping runs, so a dispatch is skipped while
#     the previous run has not completed; it is retried in the next cycle.
#   - A failing gh call is logged and retried in the next cycle, never more
#     than once per cycle. The heartbeat shows FAIL*n or gh?*n with the
#     number of attempts in the slice; the log has the first and every
#     tenth attempt.
#   - A test copy sets $SweepEnabled = $false, or points $SweepGhExe at a
#     fake that only records its arguments.
$ErrorActionPreference = 'Continue'

# ── Config ────────────────────────────────────────────────────────────────
$RelayExe    = 'C:\Users\Alessandro\source\pi\packages\remote_pi\relay\target\release\relay.exe'
$RelayCwd    = 'C:\Users\Alessandro\source\pi\packages\remote_pi\relay'
$SupEntry    = 'C:\Users\Alessandro\source\pi\packages\remote_pi\pi-extension\dist\bin\supervisord.js'
$SupCwd      = 'C:\Users\Alessandro\source\pi\packages\remote_pi\pi-extension'
$HealthUrl   = 'http://127.0.0.1:3000/health'
$IntervalSec = 30      # Heartbeat alle 30 s
$MaxFail     = 3       # nach 3 aufeinanderfolgenden Fails -> Restart
$LogPath     = 'C:\Users\Alessandro\.pi\piper\watchdog.log'
$SupLogPath  = 'C:\Users\Alessandro\.pi\piper\supervisord.log'
$MaxLogBytes = 1MB
# Plan/168 — registry heartbeat + staleness bounce
$RoomsJson        = 'C:\Users\Alessandro\.pi\piper\rooms.json'
$StaleSec         = 300   # daemon heartbeats every 60 s; 5 min = 5 missed ticks
$BounceCooldownSec = 600   # min seconds between supervisor bounces
# Plan/185 — local model server (Strata) for the device daemon
$StrataHealthUrl   = 'http://127.0.0.1:8080/v1/models'
$StrataHost        = '127.0.0.1'
$StrataPort        = 8080
$StrataStartLnk    = 'C:\Users\Alessandro\Desktop\Strata Qwen4-35B 180K - Start.lnk'
$StrataConsolePattern = '/k\s+"?[^"]*\\start-180k\.cmd"?\s*$'   # the cmd /k console the shortcut opened, anchored to the end of the command line
# Both parts of THIS launch count as present: the server (serve.server
# --port 8080) and its runtime host (strata_control.runtime --host
# launch-rx-9070-…). A host whose server is still loading or restarting must
# not get a second launch; a launch on another port is not ours.
$StrataProcPattern = 'serve\.server.*--port\s+8080|strata_control\.runtime.*--host launch-rx-9070-ud-q4_k_xl-180k'
$StrataMaxFail     = 20    # cycles with a process and no listener: about 10 min after the cooldown, then kill + start
$StrataMaxFailBusy = 60    # cycles with a process whose port still accepts: about 30 min (a long request must finish)
$StrataCooldownSec = 180   # min seconds between two starts (the model loads for about two)
$StrataMaxStarts   = 5     # starts WITHOUT a process in a row without a healthy answer, then no more starts until health returns
# Test hooks: a test copy overrides these (bogus pipe, nothing-matching
# pattern, a cycle limit) next to the relay and supervisor paths above.
$SupPipeName       = ''    # '' = remote-pi-supervisor-<user>
$SupProcPattern    = 'supervisord\.js'
$MaxCycles         = 0     # 0 = run forever
$MutexName         = 'Local\PiperWatchdog'
# Plan/186 — dispatch the review sweep inside the slot (GitHub's own schedule
# of that repo fires about once a day at a random hour).
$SweepEnabled       = $true
$SweepGhExe         = 'C:\Program Files\GitHub CLI\gh.exe'
$SweepRepo          = 'pungggi/ai-review'
$SweepWorkflow      = 'sweep_run.yml'
$SweepSlotStartUtc  = 16    # UTC hour, inclusive
$SweepSlotEndUtc    = 0     # UTC hour, exclusive; equal to start means always
$SweepEveryMin      = 15    # one dispatch per slice of this many minutes

function Log([string]$msg) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Add-Content -Path $LogPath -Value $line
  try {
    if ((Get-Item $LogPath).Length -gt $MaxLogBytes) {
      $keep = Get-Content $LogPath -Tail 500
      Set-Content -Path $LogPath -Value $keep
    }
  } catch { }
}

# ── Single-Instance-Guard (Task feuert evtl. mehrfach) ────────────────────
$mutex = New-Object System.Threading.Mutex($false, $MutexName)
if (-not $mutex.WaitOne(0)) { exit 0 }

# ── Checks / Starters ─────────────────────────────────────────────────────
function Get-RelayProcess {
  Get-Process relay -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $RelayExe }
}
function Start-Relay {
  Start-Process -FilePath $RelayExe -WorkingDirectory $RelayCwd -WindowStyle Hidden
}
function Test-Relay {
  try {
    $r = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 5
    return ($r.StatusCode -eq 200 -and $r.Content -match 'OK')
  } catch { return $false }
}
function Invoke-SupervisorStatus {
  # Plan/168 — round-trip probe, not connect-only: the OS accepts
  # named-pipe connects even when the server's event loop is wedged
  # (2026-11-22 incident shape). Only a processed `status` reply proves
  # the loop is alive. Framing per control_protocol.ts: one JSON line in,
  # one JSON line out, then close. Returns the parsed reply object, or
  # $null when unreachable / wedged / malformed — callers use it BOTH as
  # the liveness proof AND as the source of the device child pid.
  $user = ($env:USERNAME -replace '[^A-Za-z0-9_.-]', '_')
  $pipeName = if ($SupPipeName) { $SupPipeName } else { "remote-pi-supervisor-$user" }
  $client = $null
  try {
    $client = New-Object System.IO.Pipes.NamedPipeClientStream('.', $pipeName, [System.IO.Pipes.PipeDirection]::InOut)
    $client.Connect(1500)
    $writer = New-Object System.IO.StreamWriter($client)
    $writer.NewLine = "`n"
    $writer.WriteLine('{"op":"status"}')
    $writer.Flush()
    $reader = New-Object System.IO.StreamReader($client)
    $t = $reader.ReadLineAsync()
    if (-not $t.Wait(3000)) { return $null }  # connected but wedged
    $reply = $t.Result
    if (-not $reply) { return $null }
    $obj = $reply | ConvertFrom-Json
    if ($obj.ok -ne $true) { return $null }
    return $obj
  } catch { return $null }
  finally { if ($client) { try { $client.Close() } catch { } } }
}
function Get-SupervisorProcess {
  # node running dist/bin/supervisord.js — matched by command line, the
  # process name alone (node.exe) is ambiguous on this host.
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match $SupProcPattern }
}
function Stop-Supervisor {
  Get-SupervisorProcess | ForEach-Object {
    Log "supervisor: kill node pid=$($_.ProcessId)"
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
}
function Get-DeviceAgeSec {
  # Plan/168 — age of the device room's registry heartbeat, $null when
  # unknown (no registry / no entry yet: nothing to judge, never bounce).
  try {
    if (-not (Test-Path $RoomsJson)) { return $null }
    $reg = Get-Content $RoomsJson -Raw -ErrorAction Stop | ConvertFrom-Json
    $dev = $reg.PSObject.Properties['device']
    if (-not $dev -or -not $dev.Value.lastSeenAt) { return $null }
    return (([DateTimeOffset]::Now.ToUnixTimeMilliseconds() - [long]$dev.Value.lastSeenAt) / 1000)
  } catch { return $null }
}
function Start-Supervisor {
  # Same proven pattern as RemotePiSupervisorLauncher.vbs: cmd /c with >>
  # redirection (append, works hidden). Start-Process -RedirectStandardError
  # silently produced no files here, so keep the VBS approach.
  $cmd = 'cmd /c ""C:\Program Files\nodejs\node.exe" "' + $SupEntry + '" >> "' + $SupLogPath + '" 2>&1"'
  Start-Process -FilePath 'cmd.exe' -ArgumentList $cmd -WorkingDirectory $SupCwd -WindowStyle Hidden
}

# ── Strata (plan/185) ─────────────────────────────────────────────────────
function Test-Strata {
  # /v1/models answers 200 with a model list as soon as the server is up.
  try {
    $r = Invoke-WebRequest -Uri $StrataHealthUrl -UseBasicParsing -TimeoutSec 5
    return ($r.StatusCode -eq 200 -and $r.Content -match '"data"')
  } catch { return $false }
}
function Get-StrataProcess {
  # The server is a python interpreter started with `-m serve.server`, under a
  # runtime host started with `-m strata_control.runtime`; the process name
  # alone (python.exe) is ambiguous on this host.
  Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match $StrataProcPattern }
}
function Test-StrataPortOpen {
  # A listener that accepts a connection means the server process is up (busy
  # or wedged); no listener means it is still loading or gone. Decides which
  # limit applies, so a long request is never cut short.
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $ar = $client.BeginConnect($StrataHost, $StrataPort, $null, $null)
    if (-not $ar.AsyncWaitHandle.WaitOne(1000)) { return $false }
    $client.EndConnect($ar)
    return $true
  } catch { return $false } finally { try { $client.Close() } catch { } }
}
function Stop-Strata {
  # The runtime host owns the server process: its tree goes first (taskkill
  # /T takes the children), then a server that survived on its own, then the
  # console the shortcut opened (cmd /k), so consoles do not pile up.
  $procs = @(Get-StrataProcess)
  $order = @($procs | Where-Object { $_.CommandLine -match 'strata_control\.runtime' }) +
           @($procs | Where-Object { $_.CommandLine -notmatch 'strata_control\.runtime' })
  foreach ($p in $order) {
    if (-not (Get-CimInstance Win32_Process -Filter ("ProcessId=" + $p.ProcessId) -ErrorAction SilentlyContinue)) { continue }
    Log "strata: kill tree pid=$($p.ProcessId)"
    $null = & taskkill.exe /PID $p.ProcessId /T /F 2>&1
  }
  Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match $StrataConsolePattern } | ForEach-Object {
      Log "strata: close console pid=$($_.ProcessId)"
      $null = & taskkill.exe /PID $_.ProcessId /T /F 2>&1
    }
}

# ── Review sweep (plan/186) ───────────────────────────────────────────────
function Test-SweepSlot([datetime]$utcNow) {
  $h = $utcNow.Hour
  if ($SweepSlotStartUtc -lt $SweepSlotEndUtc) {
    return ($h -ge $SweepSlotStartUtc -and $h -lt $SweepSlotEndUtc)
  }
  if ($SweepSlotStartUtc -eq $SweepSlotEndUtc) { return $true }
  return ($h -ge $SweepSlotStartUtc -or $h -lt $SweepSlotEndUtc)
}
function Test-SweepRunning {
  # $true while the newest run has not completed (the workflow queues
  # overlaps), $false when a dispatch may go out, $null when gh did not say.
  try {
    $json = (& $SweepGhExe run list --repo $SweepRepo --workflow $SweepWorkflow --limit 1 --json status 2>$null | Out-String)
    if ($LASTEXITCODE -ne 0) { return $null }
    # No output is not "no run": gh prints [] for an empty list. Anything
    # else counts as unknown, so a broken gh never passes as a free slot.
    if ([string]::IsNullOrWhiteSpace($json)) { return $null }
    $runs = @($json | ConvertFrom-Json)
    if ($runs.Count -eq 1 -and $runs[0] -and $runs[0].status -ne 'completed') { return $true }
    return $false
  } catch { return $null }
}
function Start-Sweep {
  try {
    & $SweepGhExe workflow run $SweepWorkflow --repo $SweepRepo 2>&1 | Out-Null
    return ($LASTEXITCODE -eq 0)
  } catch { return $false }
}
function Start-Strata {
  # The owner's shortcut: cmd /k D:\Strata\start-180k.cmd, a visible console
  # in the interactive session this watchdog runs in. Nothing to start when
  # the shortcut is missing; the log says so.
  if (Test-Path -LiteralPath $StrataStartLnk) {
    Start-Process -FilePath $StrataStartLnk
    return $true
  }
  Log "strata: shortcut not found: $StrataStartLnk"
  return $false
}

# ── Loop ──────────────────────────────────────────────────────────────────
$failRelay = 0
$failSup   = 0
$lastBounce = [datetime]::MinValue   # plan/168 — staleness-bounce rate limit
$failStrata = 0                     # plan/185 — health fails while the process exists
$lastStrataStart = [datetime]::MinValue
$strataStarts = 0                    # plan/185 — starts in a row without a healthy answer
$cycle = 0                           # plan/185 — a test copy stops after $MaxCycles
$lastSweepSlice = -1                 # plan/186 — the slice of the last dispatch
$sweepTries = 0                      # plan/186 — failed attempts in the current slice
$sweepTriesSlice = -1                # plan/186 — the slice those attempts belong to
Log "watchdog gestartet (pid=$PID; alle ${IntervalSec}s; restart nach $MaxFail fails)"

while ($true) {
  # ── Relay ──
  # Health-first: a relay we cannot inspect (e.g. started elevated) is still
  # serving; /health is the source of truth. Never spawn duplicates when
  # health is OK. $proc is only used when health has failed.
  $proc = Get-RelayProcess
  $relayOk = Test-Relay
  if ($relayOk) {
    $failRelay = 0
  }
  elseif (-not $proc) {
    Log 'relay: unhealthy + Prozess fehlt -> starte'
    Start-Relay
    Start-Sleep -Seconds 3
    $failRelay = 0
  }
  else {
    $failRelay++
    Log "relay: heartbeat FAIL ($failRelay/$MaxFail)"
    if ($failRelay -ge $MaxFail) {
      Log "relay: $MaxFail fails -> kill + restart"
      Get-RelayProcess | Stop-Process -Force
      Start-Sleep -Seconds 1
      Start-Relay
      Start-Sleep -Seconds 3
      if (Test-Relay) { Log 'relay: wieder OK'; $failRelay = 0 }
      else { Log 'relay: restart NICHT gesund (naechster Zyklus retry)' }
    }
  }

  # ── pi-supervisord ──
  $supStatus = Invoke-SupervisorStatus
  $supOk = ($null -ne $supStatus)
  $devicePid = $null
  if ($supOk -and $supStatus.data -and $supStatus.data.daemons) {
    $dev = @($supStatus.data.daemons) | Where-Object { $_.id -eq 'device' } | Select-Object -First 1
    if ($dev -and $dev.state -eq 'running' -and $dev.pid) { $devicePid = [int]$dev.pid }
  }
  if ($supOk) {
    $failSup = 0
  }
  else {
    $failSup++
    Log "supervisor: pipe/antwort FAIL ($failSup/$MaxFail)"
    if ($failSup -ge $MaxFail) {
      # Plan/168 — kill first when the process exists but is wedged: the
      # single-instance guard would make a plain Start-Supervisor exit
      # immediately and the wedge would never heal.
      if (Get-SupervisorProcess) {
        Log 'supervisor: Prozess da, aber wedged -> kill + restart (plan/168)'
        Stop-Supervisor
        Start-Sleep -Seconds 2
      } else {
        Log 'supervisor: Prozess fehlt -> starte'
      }
      Start-Supervisor
      Start-Sleep -Seconds 3
      $failSup = 0
      $lastBounce = Get-Date   # fresh daemon needs time to connect + heartbeat
    }
  }

  # ── Device-Heartbeat-Staleness (plan/168) ──
  # Outer belt for the shape the supervisor ping loop CANNOT see: the
  # child's RPC loop still answers get_state while the extension tick
  # (registry heartbeat) is frozen. Kill ONLY the device child — the
  # supervisor crash-respawns it with --continue. Never bounce a
  # non-running child (plan/159 crash-loop backoff owns that state),
  # never kill faster than $BounceCooldownSec. Silent while suppressed:
  # the heartbeat line below carries device_age every cycle.
  $devAge = Get-DeviceAgeSec
  if ($null -ne $devAge -and $devAge -ge $StaleSec -and $devicePid) {
    if (((Get-Date) - $lastBounce).TotalSeconds -ge $BounceCooldownSec) {
      Log ('device: lastSeenAt stale ({0:n0}s >= {1}s) -> kill child pid={2}, supervisor respawns (plan/168)' -f $devAge, $StaleSec, $devicePid)
      Stop-Process -Id $devicePid -Force -ErrorAction SilentlyContinue
      $lastBounce = Get-Date
    }
  }

  # ── Strata / local model (plan/185) ──
  # Health-first: an answering server is left alone. Without a process the
  # shortcut is used once and then hands stay off for the cooldown. With a
  # process, the port tells loading (no listener) from busy (listener, slow
  # answer); each has its own limit before the tree is replaced.
  $strataOk = Test-Strata
  $strataTxt = 'OK'
  if ($strataOk) {
    $failStrata = 0
    $strataStarts = 0
    # A later give-up must be announced again: the log promises "until health OK".
    $script:strataGaveUp = $false
  }
  elseif (((Get-Date) - $lastStrataStart).TotalSeconds -lt $StrataCooldownSec) {
    $strataTxt = 'start'   # just started: the model is loading, do not start again
  }
  elseif (-not (Get-StrataProcess)) {
    $strataTxt = 'FAIL'
    if ($strataStarts -ge $StrataMaxStarts) {
      if (-not $script:strataGaveUp) {
        Log "strata: $StrataMaxStarts Starts ohne Antwort -> keine weiteren Starts, bis health OK ist"
        $script:strataGaveUp = $true
      }
    } else {
      Log ('strata: health FAIL + Prozess fehlt -> starte ({0}/{1}) (plan/185)' -f ($strataStarts + 1), $StrataMaxStarts)
      $null = Start-Strata
      $lastStrataStart = Get-Date
      $failStrata = 0
      $strataStarts += 1
    }
  }
  else {
    $portOpen = Test-StrataPortOpen
    $limit = if ($portOpen) { $StrataMaxFailBusy } else { $StrataMaxFail }
    $strataTxt = if ($portOpen) { 'busy' } else { 'FAIL' }
    $failStrata++
    if ($failStrata -eq 1) {
      Log ('strata: health FAIL, Prozess da ({0}), wartet bis {1} Zyklen' -f `
        $(if ($portOpen) { 'Port offen, keine Antwort: beschaeftigt oder wedged' } else { 'kein Listener: Modell laedt?' }), $limit)
    }
    if ($failStrata -ge $limit) {
      Log "strata: $failStrata fails mit Prozess -> kill + restart (plan/185)"
      Stop-Strata
      Start-Sleep -Seconds 2
      $null = Start-Strata
      $lastStrataStart = Get-Date
      $failStrata = 0
      $strataStarts += 1
      $strataTxt = 'start'
    }
  }

  # ── Review sweep (plan/186) ──
  # Inside the slot one dispatch per slice. A run that is still going, or a
  # gh that did not answer, is retried in the next cycle, not stacked.
  $sweepTxt = 'off'
  if ($SweepEnabled) {
    $sweepTxt = 'idle'
    $utcNow = [datetime]::UtcNow
    if (Test-SweepSlot $utcNow) {
      $slice = [int][math]::Floor(($utcNow.Hour * 60 + $utcNow.Minute) / $SweepEveryMin)
      if ($slice -ne $lastSweepSlice) {
        if ($slice -ne $sweepTriesSlice) { $sweepTries = 0; $sweepTriesSlice = $slice }
        $running = Test-SweepRunning
        if ($running -eq $true) {
          $sweepTxt = 'running'
        } elseif ($null -eq $running) {
          $sweepTries++
          $sweepTxt = 'gh?*' + $sweepTries
          if ($sweepTries -eq 1 -or $sweepTries % 10 -eq 0) {
            Log "sweep: gh run list failed ($sweepTries x in diesem Slice) -> kein Dispatch (plan/186)"
          }
        } elseif (Start-Sweep) {
          Log ('sweep: dispatched {0} UTC (plan/186)' -f $utcNow.ToString('HH:mm'))
          $sweepTxt = 'sent'
          $lastSweepSlice = $slice
          $sweepTries = 0
        } else {
          $sweepTries++
          $sweepTxt = 'FAIL*' + $sweepTries
          if ($sweepTries -eq 1 -or $sweepTries % 10 -eq 0) {
            Log "sweep: dispatch FAILED ($sweepTries x in diesem Slice) -> naechster Zyklus (plan/186)"
          }
        }
      } else {
        $sweepTxt = 'done'
      }
    }
  }

  # ── Heartbeat-Statuszeile ──
  $relayPid = ($proc | Select-Object -First 1).Id
  $devAgeTxt = if ($null -ne $devAge) { '{0:n0}s' -f $devAge } else { 'n/a' }
  Log ("heartbeat relay={0} pid={1} supervisor={2} device_age={3} strata={4} sweep={5}" -f `
    $(if ($relayOk) { 'OK' } else { 'FAIL' }), $relayPid, `
    $(if ($supOk) { 'OK' } else { 'FAIL' }), $devAgeTxt, $strataTxt, $sweepTxt)

  Start-Sleep -Seconds $IntervalSec
  $cycle++
  if ($MaxCycles -gt 0 -and $cycle -ge $MaxCycles) {
    Log "watchdog: $MaxCycles Zyklen erreicht -> exit (Test)"
    break
  }
}
