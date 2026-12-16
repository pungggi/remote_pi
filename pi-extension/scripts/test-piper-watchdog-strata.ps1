# Isolated test of the Strata watch in piper-watchdog.ps1 (plan/185).
# Lives next to the script: powershell.exe -NoProfile -ExecutionPolicy Bypass
# -File test-piper-watchdog-strata.ps1 -Script .\piper-watchdog.ps1
# Runs modified COPIES of the script under Windows PowerShell 5.1, the engine
# of the live watchdog, each with its own mutex, log, relay health URL (a
# local stub that answers 200 OK) and a counting shortcut instead of the real
# Strata shortcut. The real relay, supervisor and Strata are never touched.
# The only processes stopped are the ones this test starts (a stub server and
# a dummy python that stands in for a silent Strata).
param([Parameter(Mandatory)][string]$Script)
$ErrorActionPreference = 'Continue'
$py = 'C:\Python314\python.exe'
if (-not (Test-Path -LiteralPath $py)) { $py = (Get-Command python.exe -ErrorAction SilentlyContinue).Source }
if (-not $py) { 'no python for the stub server and the dummy'; exit 2 }

$tmp = Join-Path $env:TEMP ('wd-test-' + [guid]::NewGuid().ToString('n').Substring(0, 6))
New-Item -ItemType Directory -Path $tmp | Out-Null
$src = [System.IO.File]::ReadAllText($Script)
$failed = 0
function Expect([string]$label, [bool]$cond) { if ($cond) { "  ok   $label" } else { $script:failed += 1; "  FAIL $label" } }
function Set-Cfg([string]$text, [string]$name, [string]$value) {
  $pattern = '(?m)^\$' + [regex]::Escape($name) + '\s*=.*$'
  if (-not [regex]::IsMatch($text, $pattern)) { throw "config line `$$name not found" }
  return [regex]::Replace($text, $pattern, ('$' + $name + ' = ' + $value))
}
# Every copy recognizes ONLY the dummy process of this test, never the real
# Strata server, whatever a case forgets to configure.
$dummyPattern = "'wd-dummy.*--port\s+8080'"
function Make-Copy([string]$name, [hashtable]$cfg) {
  $t = $src
  $t = Set-Cfg $t 'LogPath' ("'" + (Join-Path $tmp "$name.log") + "'")
  $t = Set-Cfg $t 'MutexName' ("'Local\PiperWatchdogTest-$name'")
  $t = Set-Cfg $t 'HealthUrl' "'http://127.0.0.1:18099/health'"
  $t = Set-Cfg $t 'StaleSec' '999999'
  $t = Set-Cfg $t 'SupLogPath' ("'" + (Join-Path $tmp "$name-sup.log") + "'")
  $t = Set-Cfg $t 'StrataProcPattern' $dummyPattern
  $t = Set-Cfg $t 'StrataStartLnk' ("'" + $lnk + "'")
  $t = Set-Cfg $t 'StrataHealthUrl' "'http://127.0.0.1:9/v1/models'"
  foreach ($k in $cfg.Keys) { $t = Set-Cfg $t $k $cfg[$k] }
  $p = Join-Path $tmp "$name.ps1"
  [System.IO.File]::WriteAllText($p, $t, (New-Object System.Text.UTF8Encoding($true)))
  return $p
}
function Run-Copy([string]$path, [int]$seconds) {
  $before = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | ForEach-Object { $_.ProcessId })
  Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $path) | Out-Null
  Start-Sleep -Seconds $seconds
  $mine = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $before -notcontains $_.ProcessId -and $_.CommandLine -match [regex]::Escape((Split-Path $path -Leaf)) })
  foreach ($m in $mine) { Stop-Process -Id $m.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
}

try {
  # A local stub that answers 200 OK to every GET: stands in for the relay's
  # /health so the copy never judges (or restarts) the real relay.
  $stubPy = Join-Path $tmp 'stub.py'
  $code = @('import http.server', 'class H(http.server.BaseHTTPRequestHandler):', '    def do_GET(self):', '        b = b''{"data":[{"id":"OK"}]}''', '        self.send_response(200)', '        self.send_header("Content-Type", "application/json")', '        self.send_header("Content-Length", str(len(b)))', '        self.end_headers()', '        self.wfile.write(b)', '    def log_message(self, *a):', '        pass', 'http.server.HTTPServer(("127.0.0.1", 18099), H).serve_forever()') -join "`n"
  [System.IO.File]::WriteAllText($stubPy, $code + "`n")
  $stub = Start-Process -FilePath $py -ArgumentList @($stubPy) -WindowStyle Hidden -PassThru -RedirectStandardError (Join-Path $tmp 'stub-err.txt')
  $up = $false
  for ($i = 0; $i -lt 20 -and -not $up; $i++) {
    try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:18099/health' -UseBasicParsing -TimeoutSec 2; $up = ($r.StatusCode -eq 200 -and $r.Content -match 'OK') } catch { }
    if (-not $up) { Start-Sleep -Milliseconds 300 }
  }
  "stub health server up: $up"
  if (-not $up) {
    'stub stderr: ' + ((Get-Content -LiteralPath (Join-Path $tmp 'stub-err.txt') -Raw -ErrorAction SilentlyContinue) -replace '\s+', ' ')
    'first answer: ' + $(try { (Invoke-WebRequest -Uri 'http://127.0.0.1:18099/health' -UseBasicParsing -TimeoutSec 3).Content } catch { 'FAILED: ' + $_.Exception.Message })
  }
  if (-not $up) { $failed += 1 }

  # The counting shortcut: cmd /c start.cmd appends one line to started.txt.
  $startCmd = Join-Path $tmp 'start.cmd'
  [System.IO.File]::WriteAllText($startCmd, "@echo started %time%>> `"$tmp\started.txt`"`r`n")
  $marker = Join-Path $tmp 'started.txt'
  $lnk = Join-Path $tmp 'start.lnk'
  $sh = New-Object -ComObject WScript.Shell
  $l = $sh.CreateShortcut($lnk); $l.TargetPath = 'C:\Windows\System32\cmd.exe'; $l.Arguments = '/c "' + $startCmd + '"'; $l.WindowStyle = 7; $l.Save()
  function Count-Starts { if (Test-Path -LiteralPath $marker) { return @(Get-Content -LiteralPath $marker).Count } else { return 0 } }

  # --- Case A: server down, no process -> exactly one start, then cooldown ---
  'Case A: health fails, no process -> one start, cooldown holds'
  $a = Make-Copy 'a' @{ IntervalSec = '2'; StrataCooldownSec = '9' }
  Run-Copy $a 14
  $aLog = @(Get-Content -LiteralPath (Join-Path $tmp 'a.log'))
  $aLog | Where-Object { $_ -match 'strata' } | ForEach-Object { '    ' + $_ }
  $starts = Count-Starts
  Expect 'exactly one start through the shortcut' ($starts -eq 1)
  Expect 'the start is logged once' (@($aLog | Where-Object { $_ -match 'Prozess fehlt -> starte' }).Count -eq 1)
  Expect 'heartbeat shows the cooldown phase' (@($aLog | Where-Object { $_ -match 'strata=start' }).Count -ge 2)
  Expect 'heartbeat reports FAIL at the start' (@($aLog | Where-Object { $_ -match 'strata=FAIL' }).Count -ge 1)

  # --- Case B: a silent process is killed after StrataMaxFail and restarted ---
  'Case B: health fails, silent process -> kill after 3 cycles, then one start'
  # PowerShell 5.1 joins ArgumentList with spaces and quotes nothing: the
  # code argument carries its own quotes, the marker goes after it so the
  # command line reads `… "import time; time.sleep(300)" wd-dummy --port 8080`.
  $dummy = Start-Process -FilePath $py -ArgumentList @('-c', '"import time; time.sleep(300)"', 'wd-dummy', '--port', '8080') -WindowStyle Hidden -PassThru
  Start-Sleep -Seconds 1
  $dummySeen = [bool](Get-CimInstance Win32_Process -Filter ("ProcessId=" + $dummy.Id) | Where-Object { $_.CommandLine -match 'wd-dummy.*--port\s+8080' })
  "dummy process stands in for a silent server: $dummySeen"
  $b = Make-Copy 'b' @{ IntervalSec = '2'; StrataCooldownSec = '9'; StrataMaxFail = '3' }
  $before = Count-Starts
  Run-Copy $b 14
  Start-Sleep -Seconds 2
  $bLog = @(Get-Content -LiteralPath (Join-Path $tmp 'b.log'))
  $bLog | Where-Object { $_ -match 'strata' } | ForEach-Object { '    ' + $_ }
  $dummyAlive = [bool](Get-Process -Id $dummy.Id -ErrorAction SilentlyContinue)
  'starts before=' + $before + ' after=' + (Count-Starts)
  Expect 'the silent process is killed after 3 cycles' (-not $dummyAlive)
  Expect 'the kill is logged with the pid' (@($bLog | Where-Object { $_ -match ("kill python pid=" + $dummy.Id) }).Count -eq 1)
  Expect 'exactly one restart follows' (((Count-Starts) - $before) -eq 1)
  Expect 'no kill before the limit: first fail is logged as waiting' (@($bLog | Where-Object { $_ -match 'wartet bis 3 Zyklen' }).Count -eq 1)
  if ($dummyAlive) { Stop-Process -Id $dummy.Id -Force -ErrorAction SilentlyContinue }

  # --- Case C: healthy server -> nothing is started ---
  'Case C: health OK -> left alone'
  $c = Make-Copy 'c' @{ IntervalSec = '2'; StrataHealthUrl = "'http://127.0.0.1:18099/v1/models'" }
  $before = Count-Starts
  Run-Copy $c 6
  $cLog = @(Get-Content -LiteralPath (Join-Path $tmp 'c.log'))
  $cLog | Where-Object { $_ -match 'heartbeat' } | Select-Object -First 2 | ForEach-Object { '    ' + $_ }
  Expect 'heartbeat shows strata=OK' (@($cLog | Where-Object { $_ -match 'strata=OK' }).Count -ge 1)
  Expect 'nothing is started' ((Count-Starts) -eq $before)
} finally {
  if ($stub -and (Get-Process -Id $stub.Id -ErrorAction SilentlyContinue)) { Stop-Process -Id $stub.Id -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -match 'wd-test-' -or $_.CommandLine -match ' wd-dummy --port' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
$realOk = try { $h = Invoke-WebRequest -Uri 'http://127.0.0.1:8080/v1/models' -UseBasicParsing -TimeoutSec 6; ($h.StatusCode -eq 200) } catch { $false }
'real Strata server still healthy after the test: ' + $realOk
if (-not $realOk) { $failed += 1 }
if ($failed -eq 0) { 'RESULT: all expectations met' } else { "RESULT: $failed expectation(s) failed" }
exit $(if ($failed -eq 0) { 0 } else { 1 })
