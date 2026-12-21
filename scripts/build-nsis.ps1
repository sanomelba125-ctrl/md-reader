# Tauri release build: NSIS installer + portable zip.
#
# Keep this file pure ASCII. The PowerShell host is 5.1, which decodes a
# BOM-less .ps1 as ANSI: UTF-8 Chinese comments swallow the following line and
# silently drop assignments (this already cost one debugging session).
#
# What it does:
#   1. seed the NSIS tool cache through gh-proxy (never github.com)
#   2. tauri build --bundles nsis   with the bundler mirror env vars set
#   3. assemble dist-portable\ : exe + portable.flag + PORTABLE.md + webview note
#   4. zip that folder to dist-portable\md-reader-<version>-portable-x64.zip
#
# Usage:
#   powershell -NoProfile -File scripts\build-nsis.ps1
#   powershell -NoProfile -File scripts\build-nsis.ps1 -SkipBuild     # repackage only

param(
    [switch]$SkipBuild,
    [string]$Mirror = $(if ($env:MD_GH_MIRROR) { $env:MD_GH_MIRROR } else { 'https://gh-proxy.com/' })
)

$ErrorActionPreference = 'Stop'

if (-not $env:RUSTUP_HOME) { $env:RUSTUP_HOME = Join-Path $env:USERPROFILE '.rustup' }
if (-not $env:CARGO_HOME)  { $env:CARGO_HOME  = Join-Path $env:USERPROFILE '.cargo' }
$env:HTTP_PROXY   = ''
$env:HTTPS_PROXY  = ''
$env:ALL_PROXY    = ''
$env:NO_PROXY     = '*'

# Point the bundler at the mirror. Both vars are read by tauri-bundler
# (crates/tauri-bundler/src/utils/http_utils.rs):
#   _GITHUB_MIRROR          -> mirror + full github url as path  (gh-proxy style)
#   _GITHUB_MIRROR_TEMPLATE -> full replacement, no fallback
# Setting only the first one is enough here, and it keeps a readable url in logs.
# With neither set the bundler downloads straight from github.com, which is
# exactly what we must not do.
$env:TAURI_BUNDLER_TOOLS_GITHUB_MIRROR = $Mirror

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

Write-Output "mirror = $Mirror"
Write-Output "build start $(Get-Date -Format 'HH:mm:ss')"

# ---- 1. seed NSIS cache -------------------------------------------------
# Separate script so it can be run/tested on its own. It exits non-zero when
# the mirror is unreachable and refuses to fall back to github.com.
$seed = "$RepoRoot\scripts\seed-nsis-cache.ps1"
if (-not (Test-Path $seed)) { Write-Output "missing seed script: $seed"; exit 1 }
& $seed -Mirror $Mirror
$seedCode = $LASTEXITCODE
if ($seedCode -ne 0) {
    Write-Output "seed-nsis-cache failed with exit=$seedCode"
    exit $seedCode
}

# ---- 2. tauri build -----------------------------------------------------
$exe = "$RepoRoot\src-tauri\target\release\md-reader.exe"

if ($SkipBuild) {
    Write-Output 'skip build (repackage only)'
} else {
    $logPath = "$RepoRoot\build.log"
    if (Test-Path $logPath) { Remove-Item $logPath -Force }

    $tauriCmd = "$RepoRoot\node_modules\.bin\tauri.cmd"
    if (-not (Test-Path $tauriCmd)) { Write-Output "missing tauri cli: $tauriCmd"; exit 1 }

    # NOTE: tauri.cmd writes progress lines to stderr. Under
    # $ErrorActionPreference = 'Stop', PowerShell 5.1 turns a native command's
    # stderr output into a *terminating* error, which aborts this script right
    # after the installer is produced (observed: NSIS built at 19:31:30, then
    # the script died before packaging the portable zip). Drop to 'Continue'
    # for the duration of the call and judge success by the exit code alone.
    $ErrorActionPreference = 'Continue'
    & $tauriCmd build --bundles nsis *> $logPath
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    Write-Output "build end $(Get-Date -Format 'HH:mm:ss') exit=$code"

    Write-Output '===== last 30 lines of build.log ====='
    Get-Content $logPath -ErrorAction SilentlyContinue | Select-Object -Last 30

    if ($code -ne 0) { Write-Output "tauri build failed: exit=$code"; exit $code }
}

if (-not (Test-Path $exe)) { Write-Output "missing release exe: $exe"; exit 1 }

# ---- 2b. refuse to package a dev-mode exe --------------------------------
# `tauri build` compiles with the `custom-protocol` feature, which embeds the
# frontend into the binary. A plain `cargo build --release` (or any later
# `cargo test --release`) writes the *same* path WITHOUT that feature: the exe
# still starts, but its WebView loads http://localhost:1420 and shows a blank
# window unless a Vite dev server happens to be running. That is exactly what
# happened once -- target\release\md-reader.exe was left as a 6.28 MB dev
# artifact while the previously built installer (8.64 MB binary) was fine, so
# every later `-SkipBuild` repackage would have shipped a broken portable zip.
#
# Detection is byte-level: a production binary embeds the built assets, so the
# literal `/assets/` and `__TAURI_INTERNALS__` both appear in it. Measured on
# this machine: dev-mode 6.28 MB -> no `/assets/`; production 8.64 MB -> yes.
# Do NOT test for 'http://localhost:1420': tauri.conf.json's devUrl is compiled
# into dev and production binaries alike.
#
# Latin-1 (codepage 28591) maps every byte to one char, so a substring search
# over the decoded string is a byte search. [Text.Encoding]::Latin1 does not
# exist on .NET Framework (what PowerShell 5.1 runs on), hence GetEncoding.
function Test-EmbeddedFrontend([string]$path) {
    $bytes = [System.IO.File]::ReadAllBytes($path)
    $text = [System.Text.Encoding]::GetEncoding(28591).GetString($bytes)
    $hasAssets = $text.Contains('/assets/') -and $text.Contains('.js')
    $hasInternals = $text.Contains('__TAURI_INTERNALS__')
    return ($hasAssets -and $hasInternals)
}

if (-not (Test-EmbeddedFrontend $exe)) {
    $mb = [math]::Round((Get-Item $exe).Length / 1MB, 2)
    Write-Output "refusing to package: $exe ($mb MB) has no embedded frontend."
    Write-Output 'this is a dev-mode artifact (plain cargo build --release overwrote it).'
    Write-Output 're-run without -SkipBuild so tauri build compiles with custom-protocol.'
    exit 2
}
Write-Output 'release exe check: embedded frontend present (production build)'

# ---- 2c. refuse to package a build whose CSP blocks WebAssembly -----------
# The CSP is compiled into the binary, so this is still a pure byte check.
#
# `script-src` must include 'wasm-unsafe-eval'. WebAssembly compilation counts as
# an eval-like operation under CSP3, and Shiki's oniguruma grammar engine is WASM.
# Without this token `new WebAssembly.Module()` throws CompileError, shiki-lite.ts
# swallows it and every code block falls back to plain text -- which is exactly
# what shipped once (D-069): all tests were green because Playwright runs against
# the CSP-less Vite dev server.
function Test-CspAllowsWasm([string]$path) {
    $bytes = [System.IO.File]::ReadAllBytes($path)
    $text = [System.Text.Encoding]::GetEncoding(28591).GetString($bytes)
    return $text.Contains("script-src 'self' 'wasm-unsafe-eval'")
}

if (-not (Test-CspAllowsWasm $exe)) {
    Write-Output "refusing to package: $exe has a CSP that blocks WebAssembly."
    Write-Output "  script-src needs 'wasm-unsafe-eval', otherwise code highlighting"
    Write-Output '  (Shiki) silently degrades to plain text in this build.'
    Write-Output '  fix: src-tauri/tauri.conf.json -> app.security.csp -> script-src'
    exit 3
}
Write-Output 'release exe check: CSP allows WebAssembly (code highlighting works)'

# ---- 3. portable folder -------------------------------------------------
$outDir = "$RepoRoot\dist-portable"
$stage  = Join-Path $outDir 'md-reader'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

Copy-Item -LiteralPath $exe -Destination (Join-Path $stage 'md-reader.exe') -Force

# portable.flag is what state.rs::resolve_data_dir() looks for. Empty file.
# Without it the exe would write to %APPDATA%\MDReader like the installed build.
New-Item -ItemType File -Path (Join-Path $stage 'portable.flag') -Force | Out-Null

$portableDoc = "$RepoRoot\docs\PORTABLE.md"
if (Test-Path $portableDoc) {
    Copy-Item -LiteralPath $portableDoc -Destination (Join-Path $stage 'README.md') -Force
}

# ---- 4. zip -------------------------------------------------------------
# Read the version as UTF-8 text and pull it out with a regex.
#
# Do NOT use Get-Content -Raw | ConvertFrom-Json here: PowerShell 5.1 decodes a
# BOM-less file as ANSI, so a non-ASCII productName arrives as mojibake and
# ConvertFrom-Json throws "invalid JSON" (observed: the whole script died at
# this line right after staging the portable folder, so no zip was produced).
# [System.IO.File]::ReadAllText with an explicit encoding is the only reliable
# reader for this file in 5.1.
$version = '3.0.0'
$confPath = "$RepoRoot\src-tauri\tauri.conf.json"
if (Test-Path $confPath) {
    try {
        $confText = [System.IO.File]::ReadAllText($confPath, [System.Text.Encoding]::UTF8)
        $m = [regex]::Match($confText, '"version"\s*:\s*"([^"]+)"')
        if ($m.Success) { $version = $m.Groups[1].Value }
    } catch {
        Write-Output "could not read version from tauri.conf.json, assuming $version"
    }
}

$zipPath = Join-Path $outDir "md-reader-$version-portable-x64.zip"
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }

Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
    $stage,
    $zipPath,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $true      # include the base directory, so unzipping yields md-reader\
)

$exeMb  = [math]::Round((Get-Item $exe).Length / 1MB, 2)
$zipMb  = [math]::Round((Get-Item $zipPath).Length / 1MB, 2)
$setup  = Get-ChildItem "$RepoRoot\src-tauri\target\release\bundle\nsis" -Filter '*.exe' -ErrorAction SilentlyContinue |
          Sort-Object LastWriteTime -Descending | Select-Object -First 1

Write-Output ''
Write-Output '===== artifacts ====='
Write-Output ("exe         : {0} ({1} MB)" -f $exe, $exeMb)
Write-Output ("portable zip: {0} ({1} MB)" -f $zipPath, $zipMb)
if ($setup) {
    $setupMb = [math]::Round($setup.Length / 1MB, 2)
    Write-Output ("nsis setup  : {0} ({1} MB)" -f $setup.FullName, $setupMb)
    if ($setupMb -ge 20) { Write-Output "WARNING: installer is >= 20 MB budget" }
} else {
    Write-Output 'nsis setup  : (not found)'
}
Write-Output 'done'
