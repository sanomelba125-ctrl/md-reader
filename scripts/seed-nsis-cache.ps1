# NSIS toolchain cache pre-seeding.
#
# Requirement (audit P0-7 + Phase 4 gate 3): packaging must NEVER hit
# github.com directly. Tauri's bundler downloads two assets on first bundle:
#
#   * nsis-3.13.zip                (owner=tauri-apps repo=binary-releases)
#   * nsis_tauri_utils.dll         (owner=tauri-apps repo=nsis-tauri-utils)
#
# Both land under %LOCALAPPDATA%\tauri. Once present, tauri reuses them and the
# packaging step is fully offline.
#
# WHY THERE IS NO DIRECT-GITHUB FALLBACK ANYMORE (removed on purpose):
# the previous version caught the mirror failure and retried against
# github.com. That silently turned "sealed build" into "usually sealed", and
# the only way anyone noticed was by watching a packet trace. The audit called
# this out by name. Now a mirror failure is a hard failure: the script exits 3
# and tells you to set MD_GH_MIRROR. A build that cannot reach the mirror is a
# build you must not ship.
#
# MIRROR CHOICE:
#   Default is https://gh-proxy.com/ which prefixes the whole github URL.
#   Override with the MD_GH_MIRROR env var (must end with a slash). Any mirror
#   that accepts "<mirror>https://github.com/..." works, including a self-hosted
#   one. We do not hardcode a second provider: a fallback chain would put back
#   exactly the unpredictability we just removed.
#
# Keep this file pure ASCII: PowerShell 5.1 mis-parses UTF-8 comments and
# silently drops assignments (this bit us on bench-runtime.ps1).

param(
    [string]$Mirror = $(if ($env:MD_GH_MIRROR) { $env:MD_GH_MIRROR } else { 'https://gh-proxy.com/' })
)

$ErrorActionPreference = 'Stop'

# Clean proxy env: the whole build pipeline must run without a proxy.
$env:HTTP_PROXY  = ''
$env:HTTPS_PROXY = ''
$env:ALL_PROXY   = ''
$env:NO_PROXY    = '*'

if (-not $Mirror.EndsWith('/')) { $Mirror = $Mirror + '/' }

$cacheRoot = Join-Path $env:LOCALAPPDATA 'tauri'
$nsisDir   = Join-Path $cacheRoot 'NSIS'
$dllDir    = Join-Path $nsisDir 'Plugins\x86-unicode\additional'
$dllPath   = Join-Path $dllDir 'nsis_tauri_utils.dll'
$makensis  = Join-Path $nsisDir 'makensis.exe'

# SHA1 values are what tauri-bundler verifies against, so we check the same
# digest ourselves before declaring the cache valid. If these ever drift, the
# numbers come from the string constants inside
# node_modules\@tauri-apps\cli-win32-x64-msvc\cli.win32-x64-msvc.node.
$nsisUrl  = 'https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip'
$utilsUrl = 'https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.5.3/nsis_tauri_utils.dll'
$utilsSha1 = '75197FEE3C6A814FE035788D1C34EAD39349B860'

Write-Output "cache root : $cacheRoot"
Write-Output "mirror     : $Mirror"

# ---------------------------------------------------------------------------
# Fast path: both pieces already there and the dll still has the right digest.
# ---------------------------------------------------------------------------
$haveNsis = Test-Path $makensis
$haveDll  = (Test-Path $dllPath) -and ((Get-FileHash -LiteralPath $dllPath -Algorithm SHA1).Hash -eq $utilsSha1)

if ($haveNsis -and $haveDll) {
    Write-Output 'NSIS + nsis_tauri_utils.dll already cached with correct hash.'
    Write-Output 'Packaging will not contact github.com.'
    exit 0
}

New-Item -ItemType Directory -Force -Path $cacheRoot | Out-Null

$tmp = Join-Path $env:TEMP ('nsis-seed-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

function Get-Mirrored {
    param([string]$GitHubUrl, [string]$OutFile, [string]$What)
    $mirrored = $Mirror + $GitHubUrl
    Write-Output "fetching $What"
    Write-Output "  via $mirrored"
    try {
        Invoke-WebRequest -Uri $mirrored -OutFile $OutFile -UseBasicParsing -TimeoutSec 300
    } catch {
        # NO fallback to github.com. See the header comment.
        Write-Output ''
        Write-Output "[FATAL] mirror unreachable for $What"
        Write-Output "        $($_.Exception.Message)"
        Write-Output ''
        Write-Output 'Refusing to fall back to github.com: the packaging gate requires'
        Write-Output 'zero direct github traffic. Set MD_GH_MIRROR to a reachable mirror'
        Write-Output 'and re-run, or place the files in the cache by hand:'
        Write-Output "  $OutFile  <- $GitHubUrl"
        exit 3
    }
    if (-not (Test-Path $OutFile)) {
        Write-Output "[FATAL] $What downloaded but file is missing: $OutFile"
        exit 3
    }
}

try {
    # -----------------------------------------------------------------
    # 1. NSIS itself
    # -----------------------------------------------------------------
    if ($haveNsis) {
        Write-Output "NSIS already present at $nsisDir - skipping"
    } else {
        $zip = Join-Path $tmp 'nsis-3.13.zip'
        Get-Mirrored -GitHubUrl $nsisUrl -OutFile $zip -What 'nsis-3.13.zip'
        Write-Output "  got $([math]::Round((Get-Item $zip).Length/1MB,2)) MB"

        Write-Output "extracting to $nsisDir"
        if (Test-Path $nsisDir) { Remove-Item $nsisDir -Recurse -Force }
        Expand-Archive -Path $zip -DestinationPath $cacheRoot -Force

        # The zip contains a top-level folder; tauri expects it at NSIS\.
        $extracted = Get-ChildItem $cacheRoot -Directory |
            Where-Object { $_.Name -like 'nsis-*' -and $_.Name -ne 'NSIS' } |
            Select-Object -First 1
        if ($extracted -and -not (Test-Path $nsisDir)) {
            Move-Item $extracted.FullName $nsisDir
        }
        if (-not (Test-Path $makensis)) {
            Write-Output "[FATAL] makensis.exe missing after extraction to $nsisDir"
            exit 3
        }
        Write-Output 'NSIS cached.'
    }

    # -----------------------------------------------------------------
    # 2. nsis_tauri_utils.dll
    #
    # The old script just left a comment saying tauri would fetch this on
    # demand. That was the actual hole: the first `tauri build` on a clean
    # machine went straight to github.com for it. The audit caught it ("misses
    # nsis_tauri_utils.dll"). Seed it here so packaging never has to.
    # -----------------------------------------------------------------
    if ($haveDll) {
        Write-Output 'nsis_tauri_utils.dll already present - skipping'
    } else {
        # Create the plugin dir only NOW: the NSIS extraction above wipes
        # $nsisDir, so creating it earlier would be thrown away. That exact
        # ordering bug made Copy-Item fail with DirectoryNotFoundException.
        New-Item -ItemType Directory -Force -Path $dllDir | Out-Null

        $dllTmp = Join-Path $tmp 'nsis_tauri_utils.dll'
        Get-Mirrored -GitHubUrl $utilsUrl -OutFile $dllTmp -What 'nsis_tauri_utils.dll'

        $got = (Get-FileHash -LiteralPath $dllTmp -Algorithm SHA1).Hash
        if ($got -ne $utilsSha1) {
            Write-Output "[FATAL] nsis_tauri_utils.dll hash mismatch"
            Write-Output "        expected $utilsSha1"
            Write-Output "        actual   $got"
            Write-Output '        A mirror that rewrites bytes is worse than no mirror.'
            exit 3
        }
        Copy-Item -LiteralPath $dllTmp -Destination $dllPath -Force
        Write-Output "nsis_tauri_utils.dll cached (sha1 verified): $dllPath"
    }

    Write-Output ''
    Write-Output 'Done. Subsequent `tauri build` runs are fully offline for NSIS.'
    exit 0
}
finally {
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
