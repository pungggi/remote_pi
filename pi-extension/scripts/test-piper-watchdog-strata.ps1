# Isolated test of piper-watchdog.ps1: the Strata watch (plan/185) and the
# review sweep dispatch (plan/186).
# Lives next to the script. Run it with the engine of the live watchdog:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File test-piper-watchdog-strata.ps1 -Script .\piper-watchdog.ps1
#
# It runs modified COPIES of the script. Every copy is cut off from this
# host: its own mutex, log and cycle limit; the relay and supervisor paths
# point to nothing, the supervisor pipe and process pattern match nothing;
# the relay health is a local stub; the Strata health is a dead or stubbed
# port; the start "shortcut" is a counting command; and the only process a
# copy can kill is a dummy this test starts. No copy starts before the stub
# answers. The real relay, supervisor, device daemon and Strata server are
# never touched; the last lines show that they are still there.
param([Parameter(Mandatory)][string]$Script)
$ErrorActionPreference = 'Continue'

$py = $null
foreach ($candidate in @((Get-Command python.exe -ErrorAction SilentlyContinue).Source, 'C:\Python314\python.exe', (Join-Path $env:LOCALAPPDATA 'Strata\terminal\current\python\python.exe'))) {
  if ($candidate -and (Test-Path -LiteralPath $candidate)) { $py = $candidate; break }
}
if (-not $py) { 'no python for the stub servers and the dummy'; exit 2 }

$tmp = Join-Path $env:TEMP ('wd-test-' + [guid]::NewGuid().ToString('n').Substring(0, 6))
New-Item -ItemType Directory -Path $tmp | Out-Null
$src = [System.IO.File]::ReadAllText($Script)
$script:failed = 0
$warnings = 0
function Expect([string]$label, [bool]$cond) { if ($cond) { "  ok   $label" } else { $script:failed += 1; "  FAIL $label" } }
function Warn([string]$label, [bool]$cond) { if (-not $cond) { $script:warnings += 1; "  WARN $label" } }
function Count-Starts { if (Test-Path -LiteralPath $marker) { return @(Get-Content -LiteralPath $marker).Count } else { return 0 } }
function Gh-Calls([string]$pattern) { if (Test-Path -LiteralPath $ghCalls) { return @(Get-Content -LiteralPath $ghCalls | Where-Object { $_ -match $pattern }).Count } else { return 0 } }

# One config line = one replacement, done through a MatchEvaluator so a '$'
# in the replacement text is never read as a group reference.
function Set-Cfg([string]$text, [string]$name, [string]$value) {
  $pattern = '(?m)^\$' + [regex]::Escape($name) + '\s*=.*$'
  if (-not [regex]::IsMatch($text, $pattern)) { throw "config line `$$name not found" }
  $line = '$' + $name + ' = ' + $value
  # GetNewClosure() hands the callback the local $line.
  $cb = [scriptblock]::Create('param($m) $line').GetNewClosure()
  return [regex]::Replace($text, $pattern, ([System.Text.RegularExpressions.MatchEvaluator] $cb))
}
function Make-Copy([string]$name, [hashtable]$cfg, [int]$maxCycles) {
  $t = $src
  $t = Set-Cfg $t 'LogPath' ("'" + (Join-Path $tmp "$name.log") + "'")
  $t = Set-Cfg $t 'SupLogPath' ("'" + (Join-Path $tmp "$name-sup.log") + "'")
  $t = Set-Cfg $t 'MutexName' ("'Local\PiperWatchdogTest-$name'")
  $t = Set-Cfg $t 'MaxCycles' ([string]$maxCycles)
  # Cut off from this host: nothing to find, nothing to start, nothing to probe.
  $t = Set-Cfg $t 'RelayExe' ("'" + (Join-Path $tmp 'no-relay.exe') + "'")
  $t = Set-Cfg $t 'RelayCwd' ("'" + $tmp + "'")
  $t = Set-Cfg $t 'SupEntry' ("'" + (Join-Path $tmp 'no-supervisord.js') + "'")
  $t = Set-Cfg $t 'SupCwd' ("'" + $tmp + "'")
  $t = Set-Cfg $t 'SupPipeName' "'PiperWatchdogTest-NoSupervisor'"
  $t = Set-Cfg $t 'SupProcPattern' "'wd-test-nothing-matches-this'"
  $t = Set-Cfg $t 'HealthUrl' "'http://127.0.0.1:18099/health'"
  $t = Set-Cfg $t 'StaleSec' '999999'
  # No copy may dispatch the real review sweep; the sweep cases point the
  # gh path at a fake that only records its arguments.
  $t = Set-Cfg $t 'SweepEnabled' '$false'
  $t = Set-Cfg $t 'RoomsJson' ("'" + (Join-Path $tmp 'no-rooms.json') + "'")
  $t = Set-Cfg $t 'MaxFail' '1000'
  # The only Strata process a copy may see or kill is the dummy of this test.
  $t = Set-Cfg $t 'StrataProcPattern' $dummyPattern
  $t = Set-Cfg $t 'StrataConsolePattern' "'wd-test-no-console'"
  $t = Set-Cfg $t 'StrataStartLnk' ("'" + $lnk + "'")
  $t = Set-Cfg $t 'StrataHealthUrl' "'http://127.0.0.1:9/v1/models'"
  $t = Set-Cfg $t 'StrataHost' "'127.0.0.1'"
  $t = Set-Cfg $t 'StrataPort' '9'
  $t = Set-Cfg $t 'IntervalSec' '1'
  foreach ($k in $cfg.Keys) { $t = Set-Cfg $t $k $cfg[$k] }
  $p = Join-Path $tmp "$name.ps1"
  [System.IO.File]::WriteAllText($p, $t, (New-Object System.Text.UTF8Encoding($true)))
  return $p
}
function Run-Copy([string]$name, [string]$path, [int]$seconds) {
  # The path is quoted in the argument string; the copy is found again by its
  # full path and stopped. Its cycle limit ends it anyway if that ever fails.
  $argLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $path + '"'
  Start-Process -FilePath 'powershell.exe' -ArgumentList $argLine | Out-Null
  Start-Sleep -Seconds $seconds
  $mine = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like ('*' + $path + '*') })
  $endedByLimit = @(Log-Of $name | Where-Object { $_ -match 'Zyklen erreicht -> exit' }).Count -ge 1
  if ($mine.Count -lt 1 -and -not $endedByLimit) { $script:failed += 1; "  FAIL copy $name is neither running nor ended by its cycle limit (it must be found and stopped by its full path)" }
  foreach ($m in $mine) { Stop-Process -Id $m.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
}
function Log-Of([string]$name) { return @(Get-Content -LiteralPath (Join-Path $tmp "$name.log") -ErrorAction SilentlyContinue) }
function Start-Stub([int]$port) {
  $file = Join-Path $tmp ("stub-$port.py")
  [System.IO.File]::WriteAllText($file, ($stubCode -replace '__PORT__', [string]$port) + "`n")
  return (Start-Process -FilePath $py -ArgumentList @($file) -WindowStyle Hidden -PassThru)
}
function Wait-Url([string]$url) {
  for ($i = 0; $i -lt 25; $i++) { try { $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -eq 200) { return $true } } catch { }; Start-Sleep -Milliseconds 300 }
  return $false
}

$stubCode = @(
  'import http.server',
  'class H(http.server.BaseHTTPRequestHandler):',
  '    def do_GET(self):',
  '        b = b''{"data":[{"id":"OK"}]}''',
  '        self.send_response(200)',
  '        self.send_header("Content-Type", "application/json")',
  '        self.send_header("Content-Length", str(len(b)))',
  '        self.end_headers()',
  '        self.wfile.write(b)',
  '    def log_message(self, *a):',
  '        pass',
  'http.server.HTTPServer(("127.0.0.1", __PORT__), H).serve_forever()'
) -join "`n"
# Accepts every connection and never answers: a server busy with one request.
$busyCode = @(
  'import socket, time',
  's = socket.socket()',
  's.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)',
  "s.bind(('127.0.0.1', 18098))",
  's.listen(16)',
  'held = []',
  'while True:',
  '    con, _ = s.accept()',
  '    held.append(con)'
) -join "`n"

$started = @()
try {
  # The counting shortcut: cmd /c start.cmd appends one line to started.txt.
  $marker = Join-Path $tmp 'started.txt'
  $startCmd = Join-Path $tmp 'start.cmd'
  [System.IO.File]::WriteAllText($startCmd, "@echo started %time%>> `"$marker`"`r`n")
  $lnk = Join-Path $tmp 'start.lnk'
  $sh = New-Object -ComObject WScript.Shell
  $l = $sh.CreateShortcut($lnk); $l.TargetPath = 'C:\Windows\System32\cmd.exe'; $l.Arguments = '/c "' + $startCmd + '"'; $l.WindowStyle = 7; $l.Save()
  $dummyPattern = "'wd-dummy.*--port\s+8080'"

  # Fake gh for the sweep cases (plan/186): it records every call first, then
  # answers `run list` (completed, or in progress), or fails the dispatch;
  # nothing is dispatched anywhere.
  $ghCalls = Join-Path $tmp 'gh-calls.txt'
  $ghDone = Join-Path $tmp 'gh-done.cmd'
  [System.IO.File]::WriteAllText($ghDone, "@echo %*>> `"$ghCalls`"`r`n@if `"%1 %2`"==`"run list`" (echo [{`"status`":`"completed`"}]& exit /b 0)`r`n@exit /b 0`r`n")
  $ghRunning = Join-Path $tmp 'gh-running.cmd'
  [System.IO.File]::WriteAllText($ghRunning, "@echo %*>> `"$ghCalls`"`r`n@if `"%1 %2`"==`"run list`" (echo [{`"status`":`"in_progress`"}]& exit /b 0)`r`n@exit /b 0`r`n")
  $ghFail = Join-Path $tmp 'gh-fail.cmd'
  [System.IO.File]::WriteAllText($ghFail, "@echo %*>> `"$ghCalls`"`r`n@if `"%1 %2`"==`"run list`" (echo [{`"status`":`"completed`"}]& exit /b 0)`r`n@exit /b 1`r`n")

  # Nothing runs before the stub answers: without it a copy would judge the
  # real relay (its paths are cut off, but the rule stays).
  $stub = Start-Stub 18099
  $started += $stub
  $stubUp = Wait-Url 'http://127.0.0.1:18099/health'
  "stub relay-health server up: $stubUp"
  if (-not $stubUp) { 'ABORT: no copy was started'; $script:failed += 1; throw 'abort' }

  # --- The real console pattern, checked as text: the shortcut's console yes, a hand-typed or foreign command no ---
  'Console pattern (text check against the script default)'
  $consolePattern = [regex]::Match($src, '(?m)^\$StrataConsolePattern\s*=\s*''([^'']+)''').Groups[1].Value
  Expect 'the default pattern is found in the script' ($consolePattern.Length -gt 0)
  Expect 'it matches the console the shortcut opens (cmd /k "D:\Strata\start-180k.cmd")' ('C:\Windows\System32\cmd.exe /k "D:\Strata\start-180k.cmd"' -match $consolePattern)
  Expect 'it does not match a hand-typed cmd /c start-180k.cmd' (-not ('C:\Windows\System32\cmd.exe /c start-180k.cmd' -match $consolePattern))
  Expect 'it does not match another script of the same prefix' (-not ('C:\Windows\System32\cmd.exe /k "D:\Strata\start-180k.cmd.bak"' -match $consolePattern))

  # --- Case A: server down, no process -> one start, cooldown holds ---
  'Case A: health fails, no process -> one start, cooldown holds'
  # A cycle takes about 5 s here (the pipe probe of a missing supervisor
  # waits 1.5 s, the process queries take their time), so every case counts
  # cycles, not seconds.
  $a = Make-Copy 'a' @{ StrataCooldownSec = '30' } 5
  Run-Copy 'a' $a 22
  $aLog = Log-Of 'a'
  $aLog | Where-Object { $_ -match 'strata' } | ForEach-Object { '    ' + $_ }
  Expect 'exactly one start through the shortcut' ((Count-Starts) -eq 1)
  Expect 'the start is logged once, with its count' (@($aLog | Where-Object { $_ -match 'Prozess fehlt -> starte \(1/5\)' }).Count -eq 1)
  Expect 'heartbeat shows the cooldown phase' (@($aLog | Where-Object { $_ -match 'strata=start' }).Count -ge 2)
  Expect 'heartbeat reports FAIL at the start' (@($aLog | Where-Object { $_ -match 'strata=FAIL' }).Count -ge 1)
  Expect 'the relay is left alone (paths cut off, stub healthy)' (@($aLog | Where-Object { $_ -match 'relay=' } | Where-Object { $_ -notmatch 'relay=OK' }).Count -eq 0)

  # --- Case E: still down after the cooldown -> a second start, then cooldown again ---
  'Case E: still down after the cooldown -> a second start, then hands off again'
  Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue
  $e = Make-Copy 'e' @{ StrataCooldownSec = '8' } 4
  Run-Copy 'e' $e 30
  $eLog = Log-Of 'e'
  Expect 'two starts: one at once, one after the cooldown' ((Count-Starts) -eq 2)
  Expect 'the second start is counted (2/5)' (@($eLog | Where-Object { $_ -match 'starte \(2/5\)' }).Count -eq 1)
  Expect 'no third start within the second cooldown' (@($eLog | Where-Object { $_ -match 'starte \(3/5\)' }).Count -eq 0)
  Expect 'no start during either cooldown (start phases present)' (@($eLog | Where-Object { $_ -match 'strata=start' }).Count -ge 2)

  # --- Case G: the cap on starts without an answer ---
  'Case G: starts in a row are capped, and health returns lifts the cap'
  Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue
  $g = Make-Copy 'g' @{ StrataCooldownSec = '4'; StrataMaxStarts = '2'; StrataHealthUrl = "'http://127.0.0.1:18097/v1/models'" } 40
  Start-Process -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $g + '"') | Out-Null
  Start-Sleep -Seconds 26
  $gLog1 = @(Get-Content -LiteralPath (Join-Path $tmp 'g.log') -ErrorAction SilentlyContinue)
  Expect 'exactly two starts, then no more' ((Count-Starts) -eq 2)
  Expect 'giving up is logged once' (@($gLog1 | Where-Object { $_ -match '2 Starts ohne Antwort' }).Count -eq 1)
  $stub2 = Start-Stub 18097
  $started += $stub2
  Start-Sleep -Seconds 14
  $gMid = @(Get-Content -LiteralPath (Join-Path $tmp 'g.log') -ErrorAction SilentlyContinue)
  Expect 'health OK is reported once the stub answers' (@($gMid | Where-Object { $_ -match 'strata=OK' }).Count -ge 1)
  # Health gone again: the cap lifts with health, so two more starts and a
  # SECOND give-up line (the log promises "until health OK").
  Stop-Process -Id $stub2.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 34
  $gMine = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like ('*' + $g + '*') })
  foreach ($m in $gMine) { Stop-Process -Id $m.ProcessId -Force -ErrorAction SilentlyContinue }
  $gLog = Log-Of 'g'
  $gLog | Where-Object { $_ -match 'strata: ' } | ForEach-Object { '    ' + $_ }
  Expect 'after health returned the cap starts over: two more starts' ((Count-Starts) -eq 4)
  Expect 'the second give-up is announced again' (@($gLog | Where-Object { $_ -match '2 Starts ohne Antwort' }).Count -eq 2)
  Start-Sleep -Seconds 2

  # --- Case D: health comes back while the copy waits with a process present ---
  'Case D: a process is loading, health returns mid-way -> no kill, counters reset'
  $dummyD = Start-Process -FilePath $py -ArgumentList @('-c', '"import time; time.sleep(300)"', 'wd-dummy', '--port', '8080') -WindowStyle Hidden -PassThru
  $started += $dummyD
  $d = Make-Copy 'd' @{ StrataHealthUrl = "'http://127.0.0.1:18096/v1/models'"; StrataMaxFail = '8' } 14
  Start-Process -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $d + '"') | Out-Null
  Start-Sleep -Seconds 8
  $stub3 = Start-Stub 18096
  $started += $stub3
  Start-Sleep -Seconds 18
  Stop-Process -Id $stub3.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 18
  $dMine = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like ('*' + $d + '*') })
  foreach ($m in $dMine) { Stop-Process -Id $m.ProcessId -Force -ErrorAction SilentlyContinue }
  $dLog = Log-Of 'd'
  $dLog | Where-Object { $_ -match 'strata' } | ForEach-Object { '    ' + $_ }
  Expect 'the loading process is never killed' ([bool](Get-Process -Id $dummyD.Id -ErrorAction SilentlyContinue))
  Expect 'no kill line at all' (@($dLog | Where-Object { $_ -match 'kill' }).Count -eq 0)
  Expect 'health OK is seen in between' (@($dLog | Where-Object { $_ -match 'strata=OK' }).Count -ge 1)
  Expect 'after health is gone again the wait starts over (first-fail line twice)' (@($dLog | Where-Object { $_ -match 'kein Listener: Modell laedt\?' }).Count -eq 2)
  if (Get-Process -Id $dummyD.Id -ErrorAction SilentlyContinue) { Stop-Process -Id $dummyD.Id -Force -ErrorAction SilentlyContinue }

  # --- Case B: a silent process without a listener is killed after the limit and restarted ---
  'Case B: health fails, process without a listener -> kill after 3 cycles, then one start'
  Remove-Item -LiteralPath $marker -ErrorAction SilentlyContinue
  # PowerShell 5.1 joins ArgumentList with spaces and quotes nothing: the code
  # argument carries its own quotes, the marker goes after it.
  $dummy = Start-Process -FilePath $py -ArgumentList @('-c', '"import time; time.sleep(300)"', 'wd-dummy', '--port', '8080') -WindowStyle Hidden -PassThru
  Start-Sleep -Seconds 1
  $dummySeen = [bool](Get-CimInstance Win32_Process -Filter ("ProcessId=" + $dummy.Id) | Where-Object { $_.CommandLine -match 'wd-dummy.*--port\s+8080' })
  "dummy process stands in for a silent server: $dummySeen"
  $b = Make-Copy 'b' @{ StrataCooldownSec = '30'; StrataMaxFail = '3' } 8
  $before = Count-Starts
  Run-Copy 'b' $b 30
  $bLog = Log-Of 'b'
  $bLog | Where-Object { $_ -match 'strata' } | ForEach-Object { '    ' + $_ }
  $dummyAlive = [bool](Get-Process -Id $dummy.Id -ErrorAction SilentlyContinue)
  Expect 'the silent process is killed after 3 cycles' (-not $dummyAlive)
  Expect 'the kill is logged as a tree kill with the pid' (@($bLog | Where-Object { $_ -match ("kill tree pid=" + $dummy.Id) }).Count -eq 1)
  Expect 'exactly one restart follows' (((Count-Starts) - $before) -eq 1)
  Expect 'no kill before the limit: the first fail is logged as waiting' (@($bLog | Where-Object { $_ -match 'wartet bis 3 Zyklen' }).Count -eq 1)
  if ($dummyAlive) { Stop-Process -Id $dummy.Id -Force -ErrorAction SilentlyContinue }

  # --- Case F: a process whose port accepts but never answers is busy, not silent ---
  'Case F: port open, no answer (busy) -> not killed within the short limit'
  $busyFile = Join-Path $tmp 'busy.py'
  [System.IO.File]::WriteAllText($busyFile, $busyCode + "`n")
  $busy = Start-Process -FilePath $py -ArgumentList @($busyFile) -WindowStyle Hidden -PassThru
  $started += $busy
  $dummyF = Start-Process -FilePath $py -ArgumentList @('-c', '"import time; time.sleep(300)"', 'wd-dummy', '--port', '8080') -WindowStyle Hidden -PassThru
  $started += $dummyF
  Start-Sleep -Seconds 1
  $f = Make-Copy 'f' @{ StrataHealthUrl = "'http://127.0.0.1:18098/v1/models'"; StrataHost = "'127.0.0.1'"; StrataPort = '18098'; StrataMaxFail = '3'; StrataMaxFailBusy = '60' } 3
  Run-Copy 'f' $f 34
  $fLog = Log-Of 'f'
  $fLog | Where-Object { $_ -match 'strata' } | ForEach-Object { '    ' + $_ }
  Expect 'the busy process is NOT killed' ([bool](Get-Process -Id $dummyF.Id -ErrorAction SilentlyContinue))
  Expect 'no kill line at all' (@($fLog | Where-Object { $_ -match 'kill' }).Count -eq 0)
  Expect 'heartbeat reports the busy state' (@($fLog | Where-Object { $_ -match 'strata=busy' }).Count -ge 1)
  Expect 'the first fail names the open port and the long limit' (@($fLog | Where-Object { $_ -match 'Port offen' -and $_ -match '60 Zyklen' }).Count -eq 1)
  if (Get-Process -Id $dummyF.Id -ErrorAction SilentlyContinue) { Stop-Process -Id $dummyF.Id -Force -ErrorAction SilentlyContinue }

  # --- Case C: healthy server -> nothing is started ---
  'Case C: health OK -> left alone'
  $before = Count-Starts
  $c = Make-Copy 'c' @{ StrataHealthUrl = "'http://127.0.0.1:18099/v1/models'" } 3
  Run-Copy 'c' $c 18
  $cLog = Log-Of 'c'
  Expect 'heartbeat shows strata=OK' (@($cLog | Where-Object { $_ -match 'strata=OK' }).Count -ge 1)
  Expect 'nothing is started' ((Count-Starts) -eq $before)

  # --- Case S1: sweep inside the slot, one dispatch per one-minute slice ---
  'Case S1: sweep inside the slot (always), one dispatch per minute slice'
  $s1 = Make-Copy 's1' @{ SweepEnabled = '$true'; SweepGhExe = ("'" + $ghDone + "'"); SweepRepo = "'punggistest/none'"; SweepSlotStartUtc = '0'; SweepSlotEndUtc = '0'; SweepEveryMin = '1' } 9
  Run-Copy 's1' $s1 40
  $s1Log = Log-Of 's1'
  $dispatched = @($s1Log | Where-Object { $_ -match 'sweep: dispatched \d\d:\d\d UTC' } | ForEach-Object { [regex]::Match($_, 'dispatched (\d\d:\d\d) UTC').Groups[1].Value })
  'dispatched at (UTC): ' + ($dispatched -join ', ')
  Expect 'at least one dispatch went out' ($dispatched.Count -ge 1)
  Expect 'never two dispatches in the same minute' (@($dispatched | Select-Object -Unique).Count -eq $dispatched.Count)
  Expect 'each dispatch is one call of the fake gh with workflow run' ((Gh-Calls 'workflow run sweep_run.yml --repo punggistest/none') -eq $dispatched.Count)
  Expect 'the heartbeat reports sent' (@($s1Log | Where-Object { $_ -match 'sweep=sent' }).Count -ge 1)
  Warn 'the heartbeat reports done in the same slice' (@($s1Log | Where-Object { $_ -match 'sweep=done' }).Count -ge 1)

  # --- Case S2: a run that is still going blocks the dispatch, across slice boundaries ---
  'Case S2: previous run still in progress -> no dispatch, also across slice boundaries'
  $s2 = Make-Copy 's2' @{ SweepEnabled = '$true'; SweepGhExe = ("'" + $ghRunning + "'"); SweepRepo = "'punggistest/none'"; SweepSlotStartUtc = '0'; SweepSlotEndUtc = '0'; SweepEveryMin = '1' } 5
  $before = Gh-Calls 'workflow run'
  $asked = Gh-Calls 'run list'
  Run-Copy 's2' $s2 26
  $s2Log = Log-Of 's2'
  Expect 'no dispatch while a run is in progress' ((Gh-Calls 'workflow run') -eq $before)
  Expect 'the run status was asked in every cycle (at least four)' (((Gh-Calls 'run list') - $asked) -ge 4)
  Expect 'the heartbeat reports running' (@($s2Log | Where-Object { $_ -match 'sweep=running' }).Count -ge 3)

  # --- Case S3: outside the slot nothing is called ---
  'Case S3: outside the slot -> gh is not called at all'
  $hNow = [datetime]::UtcNow.Hour
  $s3 = Make-Copy 's3' @{ SweepEnabled = '$true'; SweepGhExe = ("'" + $ghDone + "'"); SweepRepo = "'punggistest/none'"; SweepSlotStartUtc = [string](($hNow + 2) % 24); SweepSlotEndUtc = [string](($hNow + 3) % 24); SweepEveryMin = '15' } 3
  $before = Gh-Calls '.'
  Run-Copy 's3' $s3 18
  $s3Log = Log-Of 's3'
  Expect 'no gh call outside the slot' ((Gh-Calls '.') -eq $before)
  Expect 'the heartbeat reports idle' (@($s3Log | Where-Object { $_ -match 'sweep=idle' }).Count -ge 1)

  # --- Case S4: gh missing -> no dispatch, attempts counted, logged once ---
  'Case S4: gh missing -> no dispatch, counted in the heartbeat, logged once'
  $s4 = Make-Copy 's4' @{ SweepEnabled = '$true'; SweepGhExe = ("'" + (Join-Path $tmp 'no-gh.exe') + "'"); SweepRepo = "'punggistest/none'"; SweepSlotStartUtc = '0'; SweepSlotEndUtc = '0'; SweepEveryMin = '15' } 3
  $before = Gh-Calls '.'
  Run-Copy 's4' $s4 18
  $s4Log = Log-Of 's4'
  Expect 'no gh call (the path does not exist)' ((Gh-Calls '.') -eq $before)
  Expect 'the heartbeat counts the attempts (gh?*1, later gh?*2)' ((@($s4Log | Where-Object { $_ -match 'sweep=gh\?\*1' }).Count -ge 1) -and (@($s4Log | Where-Object { $_ -match 'sweep=gh\?\*2' }).Count -ge 1))
  Expect 'the failure is logged once, for the first attempt' (@($s4Log | Where-Object { $_ -match 'gh run list failed \(1 x' }).Count -eq 1)

  # --- Case S5: a failing dispatch is counted, logged once and retried ---
  'Case S5: dispatch fails -> counted, logged once, retried in the next cycle'
  $s5 = Make-Copy 's5' @{ SweepEnabled = '$true'; SweepGhExe = ("'" + $ghFail + "'"); SweepRepo = "'punggistest/none'"; SweepSlotStartUtc = '0'; SweepSlotEndUtc = '0'; SweepEveryMin = '15' } 4
  $before = Gh-Calls 'workflow run'
  Run-Copy 's5' $s5 22
  $s5Log = Log-Of 's5'
  Expect 'the dispatch is attempted again in the next cycle (at least two calls)' (((Gh-Calls 'workflow run') - $before) -ge 2)
  Expect 'the heartbeat counts the attempts (FAIL*1, later FAIL*2)' ((@($s5Log | Where-Object { $_ -match 'sweep=FAIL\*1' }).Count -ge 1) -and (@($s5Log | Where-Object { $_ -match 'sweep=FAIL\*2' }).Count -ge 1))
  Expect 'the failure is logged once, for the first attempt' (@($s5Log | Where-Object { $_ -match 'dispatch FAILED \(1 x' }).Count -eq 1)
} catch {
  $script:failed += 1
  'TEST ABORTED: ' + $_.Exception.Message
} finally {
  foreach ($p in $started) { if ($p -and (Get-Process -Id $p.Id -ErrorAction SilentlyContinue)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like ('*' + $tmp + '*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -match 'wd-test-' -or $_.CommandLine -match ' wd-dummy --port' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 1
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
$relayNow = try { (Invoke-WebRequest -Uri 'http://127.0.0.1:3000/health' -UseBasicParsing -TimeoutSec 5).Content } catch { 'FAILED' }
'real relay still healthy after the test: ' + ($relayNow -match 'OK')
if ($relayNow -notmatch 'OK') { $script:failed += 1 }
$strataNow = try { (Invoke-WebRequest -Uri 'http://127.0.0.1:8080/v1/models' -UseBasicParsing -TimeoutSec 8).StatusCode } catch { 'down' }
$strataProcs = @(Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -match 'serve\.server.*--port\s+8080' }).Count
'real Strata after the test: http=' + $strataNow + ' server processes=' + $strataProcs + ' (a warning only: the owner may be using it)'
if ($strataNow -ne 200 -or $strataProcs -lt 1) { $script:warnings += 1 }
'leftover test processes: ' + @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'wd-test-' -and $_.ProcessId -ne $PID }).Count
if ($failed -eq 0) { "RESULT: all expectations met ($warnings warning(s))" } else { "RESULT: $failed expectation(s) failed ($warnings warning(s))" }
exit $(if ($failed -eq 0) { 0 } else { 1 })
