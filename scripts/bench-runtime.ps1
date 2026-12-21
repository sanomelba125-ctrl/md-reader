# P1-8 (4) two process-level performance benchmarks required by the audit:
#   1. release cold start < 1s
#   2. idle memory < 150MB
#
# Why not Playwright: these measure the PROCESS (md-reader.exe + its WebView2
# children), while Playwright can only see JS inside the page. No devtools
# port is needed here either -- we only look at process start time and
# working set.
#
# IMPORTANT - THIS FILE MUST STAY PURE ASCII.
# Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI. A UTF-8 Chinese
# comment then decodes into stray bytes that eat into the following line and
# silently drop assignments (this actually happened: $deadline became $null,
# the poll loop never ran, and every run reported "FAILED to become ready").
# Keep comments in English; do not add non-ASCII text here.
#
# MEMORY METRIC - why private working set is the one that is gated:
# A WebView2 app is a browser. Idle, it is md-reader.exe plus six
# msedgewebview2.exe processes (browser / gpu / network / storage / renderer /
# crashpad). Summing WorkingSet64 across them gives ~350MB, but that number is
# wrong as an "app footprint": each of those processes maps the same Chromium
# DLLs and the same shared-memory regions, and plain WorkingSet64 counts
# resident pages, shared ones included, once per process. Task Manager's
# Processes tab reports the fix for exactly this - "Memory" there is the
# PRIVATE working set: resident bytes not shared with any other process.
# So this script prints all three numbers (private working set, total working
# set, private commit) and gates on the private working set, which is both the
# number a user reads off Task Manager and the only one that does not
# multiply the runtime's shared pages by the process count.
#
# SECOND-ROUND AUDIT FIX (MAJOR-8 (2)) - three things were wrong before:
#   1. Readiness used a GLOBAL `Get-Process msedgewebview2`, so the WebView of
#      any other app (VS Code, Edge, Teams...) made "ready" fire before this
#      process had drawn anything.  Now readiness requires that the msedge
#      child belongs to THIS run's process tree.
#   2. Teardown ran `Get-Process msedgewebview2 | Stop-Process`, which killed
#      every WebView2 host on the machine.  Now it kills only the tree rooted
#      at the PID we started.
#   3. The measured exe could be a plain `cargo build --release` artifact,
#      which lacks the `custom-protocol` feature and therefore runs in DEV
#      mode (loads http://localhost:1420 and shows a blank window if no Vite
#      server is up).  Now the script verifies the binary actually serves the
#      embedded frontend and refuses to measure otherwise.
#
# SECOND-ROUND AUDIT FIX (b) - "idle" is measured in a clean sandbox:
#   The bench used to launch the exe in place.  That exe has no portable.flag
#   next to it, so it opened %APPDATA%\MDReader - the reviewing machine's real
#   database, with that user's recents, tabs session and history.  Restoring
#   a real session is not "idle": it reopens the last tabs and renders a
#   document, so the number drifted with the reviewer's own data (168MB on
#   this machine).  The script now copies the exe into a temp folder, drops an
#   empty portable.flag next to it and starts every round with a fresh data\
#   directory, so the reading is reproducible and means what "idle" says:
#   window is up, nothing opened.  The user's real database is never touched.
#
#   For reference the script also reports one non-gated number - the same
#   build with a 333KB document open - so readers can see the cost of an
#   actual document.  It is printed as INFO and does not affect the exit code:
#   the budget in the architecture doc is for an idle window.
#
# COLD START shape: round 1 pays for the OS reading the 8.6 MB exe (LTO +
# strip) off disk for the first time; later rounds hit the standby list.
# Flushing the standby list needs admin rights (SetSystemFileCacheSize), so
# the script reports every round and gates on the MAX across rounds - the
# worst case is what a user meets when double-clicking a .md right after boot.
# Do NOT raise the budgets to turn this green; fix the app.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\bench-runtime.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\bench-runtime.ps1 -Runs 5
#
# Exit codes: 0 = both budgets met; 1 = a budget exceeded; 2 = binary missing
# or not a production bundle.

param(
    [int]$Runs = 3,
    [int]$IdleSeconds = 6
)

$ErrorActionPreference = 'Stop'

$exe = 'D:\Projects\md-reader\src-tauri\target\release\md-reader.exe'
if (-not (Test-Path $exe)) {
    Write-Output "missing release binary: $exe"
    Write-Output "run scripts/build-nsis.ps1 first (it produces the release exe)."
    exit 2
}

$BUDGET_MS = 1000
$BUDGET_MEM_MB = 150
$DOC_KB = 333

function Get-TreePids([int]$rootPid) {
    # md-reader.exe itself plus its WebView2 children (msedgewebview2.exe).
    # WebView2's browser process reparents to svchost, so "started later than
    # the main process" is not a reliable filter; walk the child closure
    # instead and take whatever is still alive.
    #
    # The returned set MUST be scoped to this run. Callers use it both to
    # decide "ready" and to kill the leftovers, so a leak here (e.g. falling
    # back to a global process-name query) would kill the user's other
    # WebView2 apps.
    $all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue

    $keep = New-Object 'System.Collections.Generic.HashSet[int]'
    [void]$keep.Add($rootPid)
    $changed = $true
    $guard = 0
    while ($changed -and $guard -lt 20) {
        $guard++
        $changed = $false
        foreach ($p in $all) {
            if ($null -eq $p.ParentProcessId) { continue }
            if ($keep.Contains([int]$p.ParentProcessId) -and -not $keep.Contains([int]$p.ProcessId)) {
                [void]$keep.Add([int]$p.ProcessId)
                $changed = $true
            }
        }
    }
    return $keep
}

function Get-TreeWebviewCount([int]$rootPid) {
    $n = 0
    foreach ($id in (Get-TreePids $rootPid)) {
        $q = Get-Process -Id $id -ErrorAction SilentlyContinue
        if ($q -and $q.ProcessName -eq 'msedgewebview2') { $n++ }
    }
    return $n
}

function Stop-Tree([int]$rootPid) {
    # Children first, so the browser process cannot respawn a renderer after
    # we have already walked the tree.
    $pids = @(Get-TreePids $rootPid) | Sort-Object -Descending
    foreach ($id in $pids) {
        Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
    }
}

# ---- Teardown scope: only ever kill what THIS script started ----------------
#
# Round 4 audit P2-3: `Invoke-Round` opened with a blanket
#     Get-Process -Name 'md-reader' | Stop-Process -Force
# so running the benchmark silently killed the user's own reader window (and
# the dev instance behind `scripts\dev.cmd`).  The benchmark is supposed to be
# a passive measurement, not a process reaper.
#
# We now record every process this script launches (pid + start time, so a
# recycled pid cannot be mistaken for ours) and tear down exactly that set.
# Leftovers from a previous interrupted run are NOT killed any more - if one is
# still alive it will simply be measured alongside, which is visible in the
# "N procs" column.
$script:Launched = New-Object 'System.Collections.Generic.List[object]'

function Register-Launched($proc) {
    $script:Launched.Add([pscustomobject]@{
            Pid       = [int]$proc.Id
            StartTick = $proc.StartTime.Ticks
        })
}

function Stop-Launched {
    foreach ($rec in $script:Launched) {
        $q = Get-Process -Id $rec.Pid -ErrorAction SilentlyContinue
        # A dead pid, or a live pid whose start time differs (= the number was
        # recycled by an unrelated process), is not ours to kill.
        if (-not $q) { continue }
        try {
            if ($q.StartTime.Ticks -ne $rec.StartTick) { continue }
        } catch {
            continue
        }
        Stop-Tree $rec.Pid
    }
    $script:Launched.Clear()
}

function Get-PrivateWsTable {
    $map = @{}
    foreach ($r in (Get-CimInstance Win32_PerfRawData_PerfProc_Process -ErrorAction SilentlyContinue)) {
        if ($null -eq $r.IDProcess) { continue }
        $map[[int]$r.IDProcess] = [double]$r.WorkingSetPrivate
    }
    return $map
}

function Get-TreeMemory([int]$rootPid) {
    # The perf counter provider lags a freshly created process: right after
    # startup its WorkingSetPrivate can read as 0.1MB and would make the gate
    # pass for a bogus reason. Re-poll until every live PID reports a
    # plausible figure (>= 256KB), then sum.
    $pids = Get-TreePids $rootPid
    $map = $null
    for ($try = 0; $try -lt 12; $try++) {
        $map = Get-PrivateWsTable
        $missing = 0
        foreach ($id in $pids) {
            $q = Get-Process -Id $id -ErrorAction SilentlyContinue
            if (-not $q) { continue }
            if (-not $map.ContainsKey($id) -or $map[$id] -lt 262144) { $missing++ }
        }
        if ($missing -eq 0) { break }
        Start-Sleep -Milliseconds 700
    }
    $privateMB = 0.0
    foreach ($id in $pids) {
        if ($map.ContainsKey($id)) { $privateMB += $map[$id] }
    }
    $wsMB = 0.0
    foreach ($id in $pids) {
        $q = Get-Process -Id $id -ErrorAction SilentlyContinue
        if ($q) { $wsMB += $q.WorkingSet64 }
    }
    return [pscustomobject]@{
        PrivateMB = [math]::Round($privateMB / 1MB, 1)
        TotalMB   = [math]::Round($wsMB / 1MB, 1)
        Procs     = $pids.Count
    }
}

function Test-CustomProtocol([string]$path) {
    # A production bundle has the whole frontend inside the binary (the
    # /assets/*.js chunks are embedded) and injects __TAURI_INTERNALS__.
    # NOTE: do NOT test for 'http://localhost:1420' -- tauri.conf.json's devUrl
    # is compiled into every binary, dev and production alike, so that test
    # rejects perfectly good release builds.
    # Latin-1 (codepage 28591) maps every byte to one char, so a plain
    # substring search over the decoded string is a byte-level search. Note:
    # [Text.Encoding]::Latin1 does NOT exist on .NET Framework, which is what
    # Windows PowerShell 5.1 runs on -- using it throws ArgumentNullException.
    $bytes = [System.IO.File]::ReadAllBytes($path)
    $text = [System.Text.Encoding]::GetEncoding(28591).GetString($bytes)
    $hasEmbeddedFrontend = $text.Contains('/assets/') -and $text.Contains('.js')
    $hasTauriInternals = $text.Contains('__TAURI_INTERNALS__')
    return ($hasEmbeddedFrontend -and $hasTauriInternals)
}

if (-not (Test-CustomProtocol $exe)) {
    Write-Output "refusing to measure: no embedded frontend found in $exe"
    Write-Output "this looks like a dev-mode artifact; use scripts/build-nsis.ps1"
    exit 2
}

# Sandbox: portable.flag next to the exe makes state.rs resolve data\ beside
# it, so the numbers do not depend on (and never touch) %APPDATA%\MDReader.
$sandbox = Join-Path $env:TEMP 'md-reader-bench'
if (Test-Path $sandbox) { Remove-Item $sandbox -Recurse -Force -ErrorAction SilentlyContinue }
New-Item -ItemType Directory -Force -Path $sandbox | Out-Null
$sandboxExe = Join-Path $sandbox 'md-reader.exe'
Copy-Item $exe $sandboxExe
New-Item -ItemType File -Force -Path (Join-Path $sandbox 'portable.flag') | Out-Null
$dataDir = Join-Path $sandbox 'data'
$sampleDoc = 'D:\sample\_qa4\14-large.md'

Write-Output "binary : $exe"
Write-Output ("size   : {0:N2} MB" -f ((Get-Item $exe).Length / 1MB))
Write-Output "mode   : production (custom-protocol, embedded frontend)"
Write-Output "sandbox: $sandbox  (portable mode, fresh data dir each round)"

function Invoke-Round([string]$label, [string]$doc) {
    # The result goes through a script-scoped variable rather than the
    # pipeline on purpose: any object returned from this function would be
    # picked up by the caller's assignment along with everything else on the
    # pipeline, and then the per-round progress lines printed below would be
    # swallowed into that array and never shown.
    $script:RoundResult = $null
    Stop-Launched
    Start-Sleep -Milliseconds 900
    if (Test-Path $dataDir) { Remove-Item $dataDir -Recurse -Force -ErrorAction SilentlyContinue }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    if ($doc) {
        $p = Start-Process -FilePath $sandboxExe -ArgumentList @($doc) -WorkingDirectory $sandbox -PassThru
    } else {
        $p = Start-Process -FilePath $sandboxExe -WorkingDirectory $sandbox -PassThru
    }
    Register-Launched $p

    $deadline = (Get-Date).AddSeconds(30)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 100
        $p.Refresh()
        if ($p.HasExited) { break }
        # "window is up" = a real HWND exists AND this process already spawned
        # its own WebView2 child. MainWindowHandle alone can go non-zero before
        # any webview process exists, which under-reports the start time.
        if ($p.MainWindowHandle -ne 0 -and (Get-TreeWebviewCount $p.Id) -gt 0) {
            $ready = $true
            break
        }
    }
    $ms = [int]$sw.ElapsedMilliseconds
    if (-not $ready) {
        Stop-Tree $p.Id
        $script:RoundResult = [pscustomobject]@{ Label = $label; Ms = 99999; Mem = $null }
        return
    }
    Start-Sleep -Seconds $IdleSeconds
    $mem = Get-TreeMemory $p.Id
    Write-Output ("{0,-32} start {1,5} ms   idle {2,6} MB private ws / {3,6} MB total ws ({4} procs)" -f $label, $ms, $mem.PrivateMB, $mem.TotalMB, $mem.Procs)
    Stop-Tree $p.Id
    Start-Sleep -Milliseconds 700
    $script:RoundResult = [pscustomobject]@{ Label = $label; Ms = $ms; Mem = $mem }
}

$coldStarts = @()
$idleMem = @()
for ($i = 1; $i -le $Runs; $i++) {
    Invoke-Round "idle run $i" $null
    $r = $script:RoundResult
    if ($r.Ms -ge 99999) {
        Write-Output "FAILED to become ready within 30s (run $i)"
        Remove-Item $sandbox -Recurse -Force -ErrorAction SilentlyContinue
        exit 1
    }
    $coldStarts += $r.Ms
    $idleMem += $r.Mem.PrivateMB
}

# Not gated: what an actual working session costs. Printed so nobody has to
# guess why a heavy document reports more than the idle budget.
if ($sampleDoc -and (Test-Path $sampleDoc)) {
    Invoke-Round "with $DOC_KB KB doc (INFO)" $sampleDoc
}

Stop-Launched
Remove-Item $sandbox -Recurse -Force -ErrorAction SilentlyContinue

$maxMs = ($coldStarts | Measure-Object -Maximum).Maximum
$avgMs = [int](($coldStarts | Measure-Object -Average).Average)
$maxMem = ($idleMem | Measure-Object -Maximum).Maximum
$avgMem = [math]::Round(($idleMem | Measure-Object -Average).Average, 1)

Write-Output ''
Write-Output ("cold start: avg {0} ms / max {1} ms (budget {2} ms)" -f $avgMs, $maxMs, $BUDGET_MS)
Write-Output ("idle private ws: avg {0} MB / max {1} MB (budget {2} MB)" -f $avgMem, $maxMem, $BUDGET_MEM_MB)

$ok = $true
if ($maxMs -gt $BUDGET_MS) {
    Write-Output "FAIL cold start: $maxMs ms > $BUDGET_MS ms"
    $ok = $false
}
if ($maxMem -gt $BUDGET_MEM_MB) {
    Write-Output "FAIL idle memory: $maxMem MB > $BUDGET_MEM_MB MB"
    $ok = $false
}

if ($ok) {
    Write-Output 'RESULT: PASS'
    exit 0
}
Write-Output 'RESULT: FAIL'
exit 1
