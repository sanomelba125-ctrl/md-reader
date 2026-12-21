# MD Reader - Android APK offline structural verification (v3.2 Phase 1, spec section 3.6 step 4)
#
# Why this script exists: `tauri android build` returning 0 does NOT mean the APK is usable.
# This project has been burned twice by "build succeeded, artifact is actually broken":
#   1. On Windows, `cargo build --release` alone produces a dev-mode shell (no custom-protocol).
#      That is caught by scripts/assert-production.cjs.
#   2. On Android, the debug build keeps an unstripped 175 MB .so - far outside the size budget.
# So here we ignore exit codes and trust only bytes: open the APK as a zip and check its structure.
#
# Usage:
#   powershell -NoProfile -File scripts\verify-apk.ps1 -Apk <path-to.apk>
#   powershell -NoProfile -File scripts\verify-apk.ps1     # auto-pick arm64 release, then any
#   powershell -NoProfile -File scripts\verify-apk.ps1 -DistDir dist-e2e   # verify another flavor
#
# Exit code: 0 = all checks passed, non-zero = at least one FAIL (each is printed).
#
# FLAVOURS: the build produces several flavours and they are NOT interchangeable.
#   - debug           : huge (175 MB .so, unstripped). Only for logcat work. Rejected by the
#                       size budget unless -AllowDebug is passed.
#   - release-unsigned: what `tauri android build --apk --split-per-abi` emits. Structurally
#                       complete, but Android REFUSES TO INSTALL IT ("app not installed").
#                       Verify it here, then sign it with scripts\sign-apk.ps1.
#   - release-signed  : the only artefact you can install on a real phone. Pass -RequireSignature
#                       to make this script insist on it; without that switch an unsigned APK
#                       still passes but the signature section prints a NOTE instead of a PASS.
#   - dist flavour    : -DistDir dist-e2e verifies a mock build. Expect the mock check to FAIL
#                       by design (that is the negative test for the mock detector).
#
# WHY dist-android IS PREFERRED OVER dist
#
# tauri.conf.json pins build.frontendDist = "../dist" and that file is off limits, so BOTH targets
# write their frontend into the same directory. Building the Windows desktop app after the Android
# APK therefore overwrites dist/ with a desktop bundle, and re-running this script would then
# report "entry chunk ... is NOT in the .so" - a scary failure that has nothing to do with the APK.
#
# scripts/build-android-apk.ps1 closes that hole: right after the APK is produced it mirrors the
# Android frontend into dist-android/. So when -DistDir is not given explicitly and dist-android/
# looks like a real build, we use it. Pass -DistDir dist (or dist-e2e) to override.
#
# NOTE: this file is intentionally pure ASCII. Windows PowerShell 5.1 decodes .ps1 files as ANSI
# (GBK on this machine) unless they carry a UTF-8 BOM, so non-ASCII comments break parsing.
#
# ---------------------------------------------------------------------------------------------
# MEASURED LIMIT: plaintext scanning of the .so cannot prove the absence of a string.
#
# The whole point of this script is to flag a mock backend leaking into a shipping build. The
# first version of this check scanned lib/arm64-v8a/libmd_reader_lib.so for the literal bytes
# "__MD_MOCK__" / "mock-root" and reported PASS. That PASS was a false green: Tauri embeds the
# frontend assets *compressed*, so their payload is not present as plaintext at all.
#
# Measured on the 2026-11-29 arm64 release build (10,655,664 B .so, 116 chunks in dist/assets):
#   - all 116 chunk *filenames* are present in the .so as plaintext ("assets/chunk-XXXX.js")
#   - 0 of 116 chunk *content* probes (160-char window from the middle of each file) appear in
#     the .so   ->  PLAINTEXT=0  REFERENCED_BUT_NOT_PLAINTEXT=116  ABSENT=0
# So a plaintext negative result is meaningless for payload strings. The authoritative check is
# therefore done on the frontend build output that the APK was packaged from (section 2e below):
# we prove the .so was built from THIS dist (by matching the hashed entry chunk name) and then
# inspect that dist for the mock switch. Two checks together, both real.
# ---------------------------------------------------------------------------------------------

[CmdletBinding()]
param(
    [string]$Apk = '',
    [string]$SdkRoot = $env:ANDROID_SDK_ROOT,
    # The frontend build output the APK is expected to embed (Tauri: build.frontendDist = "../dist").
    [string]$DistDir = '',
    # Debug APKs keep unstripped debug symbols, so the size budget is meaningless for them.
    [switch]$AllowDebug,
    # Require a valid signature: set this when the artefact is meant for a real phone.
    [switch]$RequireSignature
)

$ErrorActionPreference = 'Stop'
$script:failures = New-Object System.Collections.ArrayList
$script:notes = New-Object System.Collections.ArrayList
$script:checks = 0

function Check {
    param(
        [string]$Name,
        [bool]$Ok,
        [string]$Detail = ''
    )
    $script:checks++
    if ($Ok) {
        Write-Host ("  [PASS] {0}" -f $Name) -ForegroundColor Green
        if ($Detail) { Write-Host ("         {0}" -f $Detail) -ForegroundColor DarkGray }
    } else {
        Write-Host ("  [FAIL] {0}" -f $Name) -ForegroundColor Red
        if ($Detail) { Write-Host ("         {0}" -f $Detail) -ForegroundColor Yellow }
        [void]$script:failures.Add($Name)
    }
}

# A NOTE is not a failure: it is something the operator must know but that cannot be
# decided from bytes alone (or that only applies to a different flavour).
function Note {
    param([string]$Text)
    [void]$script:notes.Add($Text)
    Write-Host ("  [NOTE] {0}" -f $Text) -ForegroundColor Cyan
}

# Run a native tool and return its combined output, without letting stderr abort us.
function Invoke-Native {
    param(
        [string]$Exe,
        [string[]]$Arguments
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & $Exe @Arguments 2>&1 | Out-String
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    return @{ Out = $out; Code = $code }
}

# ---------------------------------------------------------------- locate the APK
if (-not $Apk) {
    $outRoot = Join-Path $PSScriptRoot '..\src-tauri\gen\android\app\build\outputs\apk'
    $candidates = @()
    if (Test-Path $outRoot) {
        $candidates = Get-ChildItem -Path $outRoot -Recurse -Filter '*.apk' -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending
    }
    # Prefer arm64 (the real device target), fall back to anything (universal debug).
    # With -RequireSignature, prefer an already-signed artefact so that
    # "auto-pick + require signature" lands on the installable one.
    if ($RequireSignature) {
        $signed = $candidates | Where-Object { $_.Name -match '-signed\.apk$' } | Select-Object -First 1
    }
    $pick = $signed
    if (-not $pick) { $pick = $candidates | Where-Object { $_.FullName -match '\\arm64\\' } | Select-Object -First 1 }
    if (-not $pick) { $pick = $candidates | Select-Object -First 1 }
    if ($pick) { $Apk = $pick.FullName }
}

# Pick the frontend snapshot the APK is expected to embed.
#
# Explicit -DistDir always wins. Otherwise prefer dist-android/ (the snapshot taken by
# scripts\build-android-apk.ps1 right after the APK was produced), because dist/ may have been
# overwritten by a Windows desktop build in the meantime - that is exactly the cross-target
# collision described in the header. Fall back to dist/ for older workflows that never ran the
# snapshot step.
if (-not $DistDir) {
    $androidSnap = Join-Path $PSScriptRoot '..\dist-android'
    if (Test-Path (Join-Path $androidSnap 'index.html')) {
        $DistDir = $androidSnap
    } else {
        $DistDir = Join-Path $PSScriptRoot '..\dist'
    }
}

Write-Host ''
Write-Host '=== MD Reader APK offline verification ===' -ForegroundColor Cyan

if (-not $Apk -or -not (Test-Path $Apk)) {
    Write-Host '  [FAIL] no APK file found' -ForegroundColor Red
    Write-Host '         run: node node_modules\@tauri-apps\cli\tauri.js android build --apk --target aarch64 --split-per-abi' -ForegroundColor Yellow
    exit 2
}

$apkItem = Get-Item $Apk
$sizeMb = [math]::Round($apkItem.Length / 1MB, 2)
Write-Host ("  APK : {0}" -f $apkItem.FullName) -ForegroundColor DarkGray
Write-Host ("  time: {0}" -f $apkItem.LastWriteTime) -ForegroundColor DarkGray
Write-Host ("  dist: {0}" -f $DistDir) -ForegroundColor DarkGray
Write-Host ''

# ------------------------------------------------- 1. size budget (5 MB < size < 45 MB)
# Lower bound 5 MB: a real Tauri app (frontend + Rust static lib + AndroidX) cannot be this small;
# below it the frontend assets did not get packaged.
# Upper bound also rejects debug builds: the unstripped .so alone is 175 MB and carries debug symbols.
$withinBudget = ($apkItem.Length -gt 5MB) -and ($apkItem.Length -lt 45MB)
Check -Name 'size is within the 5 MB .. 45 MB budget' -Ok $withinBudget `
    -Detail ("{0} MB ({1} bytes)" -f $sizeMb, $apkItem.Length)

if (-not $AllowDebug) {
    $isReleaseDir = $Apk -match '\\release\\'
    Check -Name 'artifact is a release variant (.so stripped)' -Ok $isReleaseDir `
        -Detail ('path {0}' -f $(if ($isReleaseDir) { 'contains \release\' } else { 'does NOT contain \release\ - this is a debug build' }))
}

# ---------------------------------------- 2e (pre-computed) what the embedded entry chunk must be
# Read the dist entry point BEFORE opening the APK: its hashed filename is the needle that ties
# the packaged .so to this exact frontend build.
$indexRef = ''
$distProblems = New-Object System.Collections.ArrayList
$mockForced = New-Object System.Collections.ArrayList
$androidFlavor = $false
$distOk = Test-Path $DistDir
if ($distOk) {
    $indexHtml = Join-Path $DistDir 'index.html'
    if (Test-Path $indexHtml) {
        $html = [System.IO.File]::ReadAllText($indexHtml)
        $m = [regex]::Match($html, 'assets/(index-[A-Za-z0-9_-]+\.js)')
        if ($m.Success) { $indexRef = 'assets/' + $m.Groups[1].Value }
        if ($html.Contains('@vite/client')) { [void]$distProblems.Add('index.html pulls in @vite/client (dev server)') }
        if ($html.Contains('/src/main.tsx')) { [void]$distProblems.Add('index.html references /src/main.tsx (not built)') }
    } else {
        [void]$distProblems.Add('index.html missing')
    }
    $assetsDir = Join-Path $DistDir 'assets'
    if (Test-Path $assetsDir) {
        foreach ($f in Get-ChildItem -Path $assetsDir -Filter '*.js' -File) {
            $t = [System.IO.File]::ReadAllText($f.FullName)
            # Vite inlines import.meta.env.* as a literal object; a mock-forced build bakes
            # VITE_BACKEND:`mock` into the bundle (measured: dist-e2e has it, dist does not).
            if ($t.Contains('VITE_BACKEND:`mock`')) { [void]$mockForced.Add($f.Name) }
            if ($t.Contains('VITE_PLATFORM:`android`')) { $androidFlavor = $true }
        }
    } else {
        [void]$distProblems.Add('assets/ missing')
    }
} else {
    [void]$distProblems.Add('dist directory not found - cannot prove which frontend is packaged')
}

# ------------------------------------------------- 2. package structure (zip level)
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($apkItem.FullName)
try {
    $entries = $zip.Entries
    $names = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($e in $entries) { [void]$names.Add($e.FullName) }

    # 2a. the Rust cdylib for arm64-v8a must be present
    $soName = 'lib/arm64-v8a/libmd_reader_lib.so'
    $soEntry = $entries | Where-Object { $_.FullName -eq $soName } | Select-Object -First 1
    Check -Name ('package contains {0}' -f $soName) -Ok ($null -ne $soEntry) `
        -Detail $(if ($soEntry) { ('{0} MB' -f [math]::Round($soEntry.Length / 1MB, 2)) } else { 'missing - the Rust side was not compiled into the APK' })

    # 2b. no other ABIs: shipping x86/armeabi in an arm64-only build just wastes space
    $otherAbis = $entries |
        Where-Object { $_.FullName -match '^lib/(x86|x86_64|armeabi-v7a|armeabi)/' } |
        ForEach-Object { $_.FullName.Split('/')[1] } |
        Sort-Object -Unique
    Check -Name 'no .so from other ABIs' -Ok (@($otherAbis).Count -eq 0) `
        -Detail $(if (@($otherAbis).Count -eq 0) { 'arm64-v8a only' } else { ($otherAbis -join ', ') })

    # 2c. permissions: MANAGE_EXTERNAL_STORAGE is the whole point of Route A
    $aapt2 = Get-ChildItem -Path (Join-Path $SdkRoot 'build-tools') -Recurse -Filter 'aapt2.exe' -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | Select-Object -First 1
    if ($aapt2) {
        $permOut = (Invoke-Native -Exe $aapt2.FullName -Arguments @('dump', 'permissions', $apkItem.FullName)).Out
        $hasManage = $permOut -match 'MANAGE_EXTERNAL_STORAGE'
        Check -Name 'permission android.permission.MANAGE_EXTERNAL_STORAGE is declared' -Ok $hasManage `
            -Detail $(if ($hasManage) { 'Route A (raw filesystem access) is viable' } else { 'missing - the app cannot read any notes folder on device' })

        $hasRead = $permOut -match 'READ_EXTERNAL_STORAGE'
        Check -Name 'permission android.permission.READ_EXTERNAL_STORAGE is declared (Android 12 and below)' -Ok $hasRead

        $hasInternet = $permOut -match 'android.permission.INTERNET'
        Check -Name 'permission android.permission.INTERNET is declared' -Ok $hasInternet
    } else {
        Check -Name 'aapt2.exe found (needed for dump permissions)' -Ok $false `
            -Detail ('not found under {0}\build-tools' -f $SdkRoot)
    }

    # 2d. the frontend bundle must actually be embedded (Tauri 2 puts it inside the .so assets segment)
    #
    # Performance note: even a release .so is ~10-40 MB, and debug is 175 MB. Calling
    # CopyTo(MemoryStream) then GetString() keeps two full copies of managed memory alive
    # (this OOMed during bring-up), so scan the stream chunk by chunk, keeping only
    # needle-length-minus-one bytes of overlap so matches across chunk boundaries still hit.
    #
    # Only plaintext-stable needles belong here: the Tauri runtime glue is real Rust-side string
    # data, and asset *filenames* live in the uncompressed asset manifest. Asset *payloads* are
    # compressed, so no payload string can be used as evidence either way (see header note).
    $needles = @('__TAURI_INTERNALS__', 'assets/index-')
    if ($indexRef) { $needles += $indexRef }
    $found = @{}
    foreach ($n in $needles) { $found[$n] = $false }

    $overlap = ($needles | Measure-Object -Property Length -Minimum).Minimum
    $bufSize = 1MB
    $carry = New-Object byte[] 0

    # These markers are plain ASCII, so Latin1 (single byte per char) cannot corrupt them.
    # Historical trap on this machine: PS 5.1 Latin1 once returned $null, so fall back to UTF8
    # (a strict superset of ASCII, safe for these needles).
    $decode = {
        param([byte[]]$bytes)
        $s = $null
        try { $s = [System.Text.Encoding]::Latin1.GetString($bytes) } catch { $s = $null }
        if ($null -eq $s) { $s = [System.Text.Encoding]::UTF8.GetString($bytes) }
        return $s
    }

    $soStream = $soEntry.Open()
    try {
        $buf = New-Object byte[] $bufSize
        while ($true) {
            $read = $soStream.Read($buf, 0, $bufSize)
            if ($read -le 0) { break }

            $chunk = New-Object byte[] ($carry.Length + $read)
            if ($carry.Length -gt 0) { [Array]::Copy($carry, 0, $chunk, 0, $carry.Length) }
            [Array]::Copy($buf, 0, $chunk, $carry.Length, $read)

            $text = & $decode $chunk
            foreach ($n in $needles) {
                if (-not $found[$n] -and $text.Contains($n)) { $found[$n] = $true }
            }

            $keep = [Math]::Min($overlap - 1, $chunk.Length)
            $carry = New-Object byte[] $keep
            if ($keep -gt 0) { [Array]::Copy($chunk, $chunk.Length - $keep, $carry, 0, $keep) }
        }
    } finally {
        $soStream.Close()
    }

    Check -Name '.so embeds the built frontend JS (asset manifest present)' -Ok $found['assets/index-'] `
        -Detail $(if ($found['assets/index-']) { 'found assets/index- in the asset manifest' } else { 'not found - the app would boot to a white screen' })

    Check -Name '.so embeds the Tauri runtime glue (__TAURI_INTERNALS__)' -Ok $found['__TAURI_INTERNALS__']

    # 2e. this APK was built from THIS dist, and that dist is a production build with no mock
    $sameBuild = ($indexRef -ne '') -and $found[$indexRef]
    Check -Name 'packaged .so was built from the given dist (hashed entry chunk matches)' -Ok $sameBuild `
        -Detail $(if ($sameBuild) { ('entry chunk {0} found in .so' -f $indexRef) } elseif (-not $indexRef) { 'could not read assets/index-*.js from dist/index.html' } else { ('entry chunk {0} is NOT in the .so - the APK is from a different build' -f $indexRef) })

    Check -Name 'frontend build output is production (no dev server markers)' -Ok ($distProblems.Count -eq 0) `
        -Detail $(if ($distProblems.Count -eq 0) { 'no @vite/client, no /src/main.tsx, index.html + assets present' } else { ($distProblems -join '; ') })

    # 2f. safety: a shipping build must never carry a mock-forced frontend.
    # Authoritative because the two checks above prove this dist is the one inside the APK.
    Check -Name 'no mock backend forced in the packaged frontend (VITE_BACKEND != mock)' -Ok ($mockForced.Count -eq 0) `
        -Detail $(if ($mockForced.Count -eq 0) { 'no VITE_BACKEND:`mock` literal in the packaged JS' } else { ('mock-forced chunks: {0} - rebuild with VITE_BACKEND unset' -f ($mockForced -join ', ')) })

    Check -Name 'frontend was compiled with VITE_PLATFORM=android' -Ok $androidFlavor `
        -Detail $(if ($androidFlavor) { 'platform flavor baked in' } else { 'VITE_PLATFORM:`android` not found - mobile UI would not activate on device' })

    # 2g. no debug leftovers
    $debugLeftovers = @($names | Where-Object { $_ -match '\.(pdb|ilk|exp)$' })
    Check -Name 'no PDB/ILK debug leftovers' -Ok ($debugLeftovers.Count -eq 0) `
        -Detail $(if ($debugLeftovers.Count -eq 0) { 'clean' } else { ($debugLeftovers -join ', ') })
} finally {
    $zip.Dispose()
}

# ------------------------------------- 3. signature (the difference between "verifiable" and
# "installable"). An unsigned release APK passes every structural check above and still
# fails on the phone with a generic "app not installed". Measured on this machine:
# `apksigner verify` on the -unsigned artefact exits 1 with "DOES NOT VERIFY".
$apksigner = Get-ChildItem -Path (Join-Path $SdkRoot 'build-tools') -Recurse -Filter 'apksigner.bat' -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1
if ($apksigner) {
    $signRes = Invoke-Native -Exe $apksigner.FullName -Arguments @('verify', '--verbose', '--print-certs', $apkItem.FullName)
    $verified = $signRes.Code -eq 0
    $isV2 = $signRes.Out -match 'v2 scheme \(APK Signature Scheme v2\):\s*true'
    $dnLine = ([regex]::Match($signRes.Out, 'certificate DN:\s*(.+)')).Groups[1].Value.Trim()

    if ($RequireSignature) {
        Check -Name 'APK is signed and verifies (required for a real device install)' -Ok $verified `
            -Detail $(if ($verified) { ('v2={0} cert={1}' -f $isV2, $dnLine) } else { 'apksigner verify failed - run scripts\sign-apk.ps1 first' })
    } elseif ($verified) {
        Check -Name 'APK is signed and verifies' -Ok $true -Detail $(('v2={0} cert={1}') -f $isV2, $dnLine)
    } else {
        Note 'APK is UNSIGNED. Structurally fine, but Android will refuse to install it. Run scripts\sign-apk.ps1 (or pass -RequireSignature to make this fatal).'
    }
} else {
    Note 'apksigner.bat not found under build-tools - signature was not checked'
}

# ------------------------------------------------------------------ summary
Write-Host ''
if ($script:failures.Count -eq 0) {
    Write-Host ("=== RESULT: PASS ({0} checks) ===" -f $script:checks) -ForegroundColor Green
    exit 0
} else {
    Write-Host ("=== RESULT: FAIL ({0} checks, {1} failed) ===" -f $script:checks, $script:failures.Count) -ForegroundColor Red
    foreach ($f in $script:failures) { Write-Host ("  - {0}" -f $f) -ForegroundColor Red }
    exit 1
}
