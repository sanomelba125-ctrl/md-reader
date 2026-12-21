# MD Reader - Android APK signing for local device install (v3.2 NO-GO P0-1)
#
# Why this script exists: `tauri android build --apk` produces
# `app-arm64-release-unsigned.apk`. Android refuses to install unsigned packages,
# so on a real Xiaomi 14 the whole thing fails with a generic "app not installed".
# This script produces a *signed* sibling APK that installs and runs.
#
# Key material policy:
#   - The keystore is local-only and lives under src-tauri/gen/android/keystore/,
#     which is covered by the *.jks / *.keystore / keystore/ rules in
#     src-tauri/gen/android/.gitignore.
#   - It is generated on first use with a throwaway password kept in the same
#     ignored directory. This is NOT a store/distribution key: it exists so that
#     one developer can install one debug-flavoured release build on one phone.
#     A published build must use a real key that never touches this repo.
#   - Reusing the same keystore across rebuilds matters: Android refuses to
#     *upgrade* an installed app whose signature changed, so regenerating the key
#     forces an uninstall first.
#
# Usage:
#   powershell -NoProfile -File scripts\sign-apk.ps1
#   powershell -NoProfile -File scripts\sign-apk.ps1 -Apk <path-to-unsigned.apk>
#
# Output: <same dir>\app-arm64-release-signed.apk  (prints path + sha256 + cert)
# Exit code: 0 = signed and verified, non-zero = failed (reason printed).
#
# NOTE: this file is intentionally pure ASCII. Windows PowerShell 5.1 decodes .ps1
# files as ANSI (GBK on this machine) unless they carry a UTF-8 BOM, so non-ASCII
# characters break parsing. The same rule is why verify-apk.ps1 is ASCII-only.
#
# NOTE 2: native tools (keytool / zipalign / apksigner) write progress to stderr.
# With $ErrorActionPreference = 'Stop' every one of those lines becomes a
# terminating NativeCommandError, so all native calls go through Run-Native,
# which flips the preference to 'Continue' for the duration of the call.

[CmdletBinding()]
param(
    [string]$Apk = '',
    [string]$SdkRoot = $env:ANDROID_SDK_ROOT,
    [string]$JavaHome = $env:JAVA_HOME,
    [string]$KeystoreDir = ''
)

$ErrorActionPreference = 'Stop'

function Info {
    param([string]$Text)
    if ($Text) { Write-Host ("  {0}" -f $Text) -ForegroundColor DarkGray }
}

function Fail {
    param([string]$Text)
    Write-Host ("  [FAIL] {0}" -f $Text) -ForegroundColor Red
    exit 1
}

# Run a native executable, echo its output as Info lines, return its exit code.
function Run-Native {
    param(
        [string]$Exe,
        [string[]]$Arguments
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $raw = & $Exe @Arguments 2>&1 | Out-String
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    foreach ($line in ($raw -split "`r?`n")) {
        if ($line.Trim()) { Info $line.Trim() }
    }
    return $code
}

# ---------------------------------------------------------------- locate the APK
if (-not $Apk) {
    $outRoot = Join-Path $PSScriptRoot '..\src-tauri\gen\android\app\build\outputs\apk\arm64\release'
    if (-not (Test-Path $outRoot)) {
        Fail ("no APK output directory at {0} - run 'tauri android build --apk --target aarch64 --split-per-abi' first" -f $outRoot)
    }
    $pick = Get-ChildItem -Path $outRoot -Filter '*-unsigned.apk' -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $pick) {
        $pick = Get-ChildItem -Path $outRoot -Filter '*.apk' -File -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
    }
    if (-not $pick) { Fail ("no .apk under {0}" -f $outRoot) }
    $Apk = $pick.FullName
}

if (-not (Test-Path $Apk)) { Fail ("APK not found: {0}" -f $Apk) }

# ---------------------------------------------------------------- locate the tools
$buildTools = ''
if (Test-Path (Join-Path $SdkRoot 'build-tools')) {
    $bt = Get-ChildItem -Path (Join-Path $SdkRoot 'build-tools') -Directory |
        Sort-Object Name -Descending | Select-Object -First 1
    if ($bt) { $buildTools = $bt.FullName }
}
if (-not $buildTools) { Fail ("build-tools not found under {0}" -f $SdkRoot) }

$apksigner = Join-Path $buildTools 'apksigner.bat'
$zipalign = Join-Path $buildTools 'zipalign.exe'
if (-not (Test-Path $apksigner)) { Fail ("apksigner.bat not found in {0}" -f $buildTools) }
if (-not (Test-Path $zipalign)) { Fail ("zipalign.exe not found in {0}" -f $buildTools) }

$keytool = Join-Path $JavaHome 'bin\keytool.exe'
if (-not (Test-Path $keytool)) { Fail ("keytool.exe not found under {0} - pass -JavaHome" -f $JavaHome) }

# apksigner.bat is a wrapper around lib\apksigner.jar and needs a JVM on PATH.
$env:JAVA_HOME = $JavaHome
$env:PATH = (Join-Path $JavaHome 'bin') + ';' + $buildTools + ';' + $env:PATH

Write-Host ''
Write-Host '=== MD Reader APK signing (local device install) ===' -ForegroundColor Cyan

$apkItem = Get-Item $Apk
Info ("in   : {0}" -f $apkItem.FullName)
Info ("size : {0} MB ({1} bytes)" -f ([math]::Round($apkItem.Length / 1MB, 2)), $apkItem.Length)

# ---------------------------------------------------------------- keystore
if (-not $KeystoreDir) {
    $KeystoreDir = Join-Path $PSScriptRoot '..\src-tauri\gen\android\keystore'
}
if (-not (Test-Path $KeystoreDir)) { [void](New-Item -ItemType Directory -Path $KeystoreDir -Force) }
$KeystoreDir = (Resolve-Path $KeystoreDir).Path

$store = Join-Path $KeystoreDir 'local-release.jks'
$props = Join-Path $KeystoreDir 'local-release.properties'

# Throwaway credentials, stored next to the key in an ignored directory.
# Fixed values (not random) so that rebuilding does not silently rotate the key:
# a rotated key cannot upgrade an already-installed app.
$storePass = 'mdreader-local'
$keyPass = 'mdreader-local'
$alias = 'mdreader'

if (-not (Test-Path $props)) {
    $lines = @(
        '# Local-only signing material for debug-flavoured release builds.',
        '# Ignored by git (see src-tauri/gen/android/.gitignore). Not a distribution key.',
        ('storeFile=' + $store),
        ('storePassword=' + $storePass),
        ('keyAlias=' + $alias),
        ('keyPassword=' + $keyPass)
    )
    [System.IO.File]::WriteAllLines($props, $lines, (New-Object System.Text.UTF8Encoding($false)))
    Info ("creds: {0}" -f $props)
}

if (-not (Test-Path $store)) {
    Info 'generating a local keystore (first run only)'
    $dn = 'CN=MD Reader Local, OU=dev, O=md-reader, L=local, ST=local, C=CN'
    $keytoolArgs = @(
        '-genkeypair',
        '-keystore', $store,
        '-storetype', 'PKCS12',
        '-storepass', $storePass,
        '-keypass', $keyPass,
        '-alias', $alias,
        '-keyalg', 'RSA',
        '-keysize', '2048',
        '-validity', '10000',
        '-dname', $dn
    )
    $code = Run-Native -Exe $keytool -Arguments $keytoolArgs
    if ($code -ne 0) { Fail ("keytool exited {0}" -f $code) }
    if (-not (Test-Path $store)) { Fail 'keystore was not created' }
} else {
    Info ("key  : {0} (reused)" -f $store)
}

# ---------------------------------------------------------------- zipalign + sign
$dir = Split-Path -Parent $apkItem.FullName
$base = [System.IO.Path]::GetFileNameWithoutExtension($apkItem.FullName)
$base = $base -replace '-unsigned$', ''
$base = $base -replace '-signed$', ''
$signed = Join-Path $dir ($base + '-signed.apk')
$aligned = Join-Path $dir ($base + '-aligned.tmp')

if (Test-Path $signed) { Remove-Item $signed -Force }
if (Test-Path $aligned) { Remove-Item $aligned -Force }

# A 4-byte aligned APK lets the loader mmap uncompressed entries directly.
# `-p` pads page-aligned (.so), required since Android 6 for extractNativeLibs=false.
Info 'zipalign -p -f 4'
$code = Run-Native -Exe $zipalign -Arguments @('-p', '-f', '4', $apkItem.FullName, $aligned)
if ($code -ne 0) { Fail ("zipalign exited {0}" -f $code) }
if (-not (Test-Path $aligned)) { Fail 'zipalign produced no output file' }

# Only v2/v3 signatures are needed on Android 7+ (minSdk here is 24).
# Keeping v1 off makes the signed APK stay within the size budget.
Info 'apksigner sign (v2+v3, minSdk 24)'
$code = Run-Native -Exe $apksigner -Arguments @(
    'sign',
    '--ks', $store,
    '--ks-key-alias', $alias,
    '--ks-pass', ('pass:' + $storePass),
    '--key-pass', ('pass:' + $keyPass),
    '--min-sdk-version', '24',
    '--v2-signing-enabled', 'true',
    '--v3-signing-enabled', 'true',
    '--out', $signed,
    $aligned
)
if (Test-Path $aligned) { Remove-Item $aligned -Force -ErrorAction SilentlyContinue }
if ($code -ne 0) { Fail ("apksigner exited {0}" -f $code) }
if (-not (Test-Path $signed)) { Fail 'apksigner produced no output file' }

# ---------------------------------------------------------------- verify + report
Info 'apksigner verify --verbose --print-certs'
$prev = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
    $verifyRaw = & $apksigner verify --verbose --print-certs $signed 2>&1 | Out-String
    $verifyCode = $LASTEXITCODE
} finally {
    $ErrorActionPreference = $prev
}
foreach ($line in ($verifyRaw -split "`r?`n")) {
    if ($line.Trim()) { Info $line.Trim() }
}
if ($verifyCode -ne 0) { Fail 'apksigner verify failed on the freshly signed APK' }

$signedItem = Get-Item $signed
$sha = (Get-FileHash -Path $signed -Algorithm SHA256).Hash

Write-Host ''
Write-Host '=== RESULT: SIGNED ===' -ForegroundColor Green
Write-Host ("  out   : {0}" -f $signedItem.FullName)
Write-Host ("  size  : {0} MB ({1} bytes)" -f ([math]::Round($signedItem.Length / 1MB, 2)), $signedItem.Length)
Write-Host ("  sha256: {0}" -f $sha)
Write-Host ("  key   : {0}" -f $store)
Write-Host ''
Write-Host '  install: adb install -r "<the signed apk>"'
Write-Host ''
exit 0
