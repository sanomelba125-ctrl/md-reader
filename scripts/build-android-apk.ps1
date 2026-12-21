# MD Reader - one-shot Android APK build (v3.2 P2-4: keep the two targets' dist/ apart)
#
# WHY THIS SCRIPT EXISTS
#
# tauri.conf.json pins build.frontendDist = "../dist" and it must not be changed (red-line file),
# so the Android and Windows builds share one frontend output directory. Build order therefore
# matters: producing the Windows desktop bundle AFTER the APK overwrites dist/, and the next
# `verify-apk.ps1` run then fails with "entry chunk ... is NOT in the .so" - a false alarm that
# looks like a packaging bug but is really just a stale dist/.
#
# Fix: after the APK is produced we immediately snapshot dist/ into dist-android/ (gitignored).
# verify-apk.ps1 prefers dist-android/ when present. That makes the verification immune to any
# later desktop build, so "build APK -> build desktop -> verify APK" stays 15/15 PASS.
#
# WHAT IT DOES, IN ORDER
#   1. set the Android toolchain environment (JDK / SDK / NDK / Gradle cache / NDK clang wrappers)
#   2. node node_modules\@tauri-apps\cli\tauri.js android build --apk --target aarch64 --split-per-abi
#   3. mirror dist\ -> dist-android\ (wipe then copy; dist-android\ is gitignored)
#   4. scripts\sign-apk.ps1  (reuses src-tauri\gen\android\keystore\local-release.jks, never recreates it)
#   5. scripts\verify-apk.ps1 -RequireSignature -DistDir dist-android
#
# Usage:
#   powershell -NoProfile -File scripts\build-android-apk.ps1
#   powershell -NoProfile -File scripts\build-android-apk.ps1 -SkipSign      # structural check only
#   powershell -NoProfile -File scripts\build-android-apk.ps1 -SkipBuild     # re-verify an existing APK
#
# Exit code: 0 = built, mirrored, signed and verified. Non-zero = the failing step's exit code.
#
# NOTE: this file is intentionally pure ASCII. Windows PowerShell 5.1 decodes .ps1 files as ANSI
# (GBK on this machine) unless they carry a UTF-8 BOM, so non-ASCII comments break parsing.
#
# NEVER delete or regenerate src-tauri\gen\android\keystore\local-release.jks: reinstalling with a
# different signing key makes Android refuse `adb install -r` and the user loses all local data.

[CmdletBinding()]
param(
    # Android SDK root. The NDK is looked up under it.
    [string]$SdkRoot = $env:ANDROID_SDK_ROOT,
    [string]$JavaHome = $env:JAVA_HOME,
    [string]$GradleHome = $env:GRADLE_HOME,
    # NDK version; must match the one installed under $SdkRoot\ndk.
    [string]$NdkVersion = '26.3.11579264',
    [string]$KeystoreDir = '',
    # Skip the Rust/Android build (useful for a pure re-verify pass).
    [switch]$SkipBuild,
    # Stop after the snapshot: do not sign, do not verify.
    [switch]$SkipSign,
    # Skip steps 4-5 entirely.
    [switch]$SkipVerify
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$apkOut = Join-Path $repo 'src-tauri\gen\android\app\build\outputs\apk\arm64\release'
$dist = Join-Path $repo 'dist'
$distAndroid = Join-Path $repo 'dist-android'

function Step {
    param([string]$Text)
    Write-Host ''
    Write-Host ('=== ' + $Text) -ForegroundColor Cyan
}

function Fail {
    param([string]$Text)
    Write-Host ('  [FAIL] ' + $Text) -ForegroundColor Red
    exit 1
}

function Info {
    param([string]$Text)
    Write-Host ('  ' + $Text) -ForegroundColor DarkGray
}

# Run a native tool and return its exit code without letting stderr abort the script.
# ($ErrorActionPreference = 'Stop' turns native stderr progress output into a terminating
#  NativeCommandError, which is why every external call goes through here.)
#
# The `| Out-Host` is load-bearing: a PowerShell function returns EVERY uncaptured pipeline
# object, so a bare `& node ...` would make this function "return" the tool's whole stdout as
# well as the exit code. The caller then compared an array against 0, took the failure branch,
# and printed the build log as the "exit code" - a false FAIL on a build that actually succeeded.
function Invoke-Native {
    param(
        [string]$Exe,
        [string[]]$Arguments
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $Exe @Arguments 2>&1 | Out-Host
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    return $code
}

# ---------------------------------------------------------------- 0. sanity
Step '0. environment'

if (-not (Test-Path $JavaHome)) { Fail ("JAVA_HOME target not found: " + $JavaHome) }
if (-not (Test-Path $SdkRoot)) { Fail ("Android SDK not found: " + $SdkRoot) }

$ndk = Join-Path $SdkRoot ('ndk\' + $NdkVersion)
if (-not (Test-Path $ndk)) { Fail ("Android NDK not found: " + $ndk) }

$ndkBin = Join-Path $ndk 'toolchains\llvm\prebuilt\windows-x86_64\bin'
# The NDK ships clang as a .cmd shim on Windows (there is no aarch64-linux-android26-clang.exe).
$clangCmd = Join-Path $ndkBin 'aarch64-linux-android26-clang.cmd'
$llvmAr = Join-Path $ndkBin 'llvm-ar.exe'
if (-not (Test-Path $clangCmd)) { Fail ("NDK clang wrapper not found: " + $clangCmd) }
if (-not (Test-Path $llvmAr)) { Fail ("NDK llvm-ar not found: " + $llvmAr) }

# Toolchain environment for cc-rs (libsqlite3-sys compiles C and needs CC/AR/LINKER).
$env:JAVA_HOME = $JavaHome
$env:ANDROID_HOME = $SdkRoot
$env:ANDROID_SDK_ROOT = $SdkRoot
$env:NDK_HOME = $ndk
$env:GRADLE_USER_HOME = $GradleHome
$env:PATH = $ndkBin + ';' + (Join-Path $JavaHome 'bin') + ';' + $env:PATH
$env:CC_aarch64_linux_android = $clangCmd
$env:AR_aarch64_linux_android = $llvmAr
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $clangCmd

# Android builds get their own frontend flavor (platform detection is compile-time first).
$env:VITE_PLATFORM = 'android'

# This project never proxies: every download comes from a domestic mirror. Keeping the proxy
# variables cleared is both a correctness and a cost requirement (see D-064).
$env:NO_PROXY = '*'
Remove-Item Env:HTTP_PROXY -ErrorAction SilentlyContinue
Remove-Item Env:HTTPS_PROXY -ErrorAction SilentlyContinue
Remove-Item Env:ALL_PROXY -ErrorAction SilentlyContinue

Info ('repo        : ' + $repo)
Info ('JAVA_HOME   : ' + $JavaHome)
Info ('ANDROID_HOME: ' + $SdkRoot)
Info ('NDK_HOME    : ' + $ndk)
Info ('VITE_PLATFORM=android, NO_PROXY=*')

# ---------------------------------------------------------------- 1. build
if (-not $SkipBuild) {
    Step '1. tauri android build (arm64 release)'
    $cli = Join-Path $repo 'node_modules\@tauri-apps\cli\tauri.js'
    if (-not (Test-Path $cli)) { Fail ("tauri CLI not found: " + $cli) }

    # The local CLI (2.12.4) has no --release flag; --split-per-abi is what selects the release
    # variant here. Do not "fix" this into --release: it fails with "unexpected argument".
    $code = Invoke-Native -Exe 'node' -Arguments @(
        $cli, 'android', 'build', '--apk', '--target', 'aarch64', '--split-per-abi'
    )
    if ($code -ne 0) { Fail ('tauri android build failed with exit code ' + $code) }
} else {
    Step '1. build skipped (-SkipBuild)'
}

$unsigned = Join-Path $apkOut 'app-arm64-release-unsigned.apk'
if (-not (Test-Path $unsigned)) { Fail ("unsigned APK not found: " + $unsigned) }
$unsignedItem = Get-Item $unsigned
Info ('unsigned APK: ' + $unsignedItem.FullName)
Info ('              ' + [math]::Round($unsignedItem.Length / 1MB, 2) + ' MB (' + $unsignedItem.Length + ' bytes)')

# ------------------------------------------- 2. snapshot dist/ -> dist-android/
Step '2. snapshot dist -> dist-android'
if (-not (Test-Path (Join-Path $dist 'index.html'))) {
    Fail ('frontend build output missing: ' + (Join-Path $dist 'index.html'))
}
if (Test-Path $distAndroid) {
    Remove-Item -Recurse -Force $distAndroid
}
New-Item -ItemType Directory -Path $distAndroid | Out-Null
Copy-Item -Path (Join-Path $dist '*') -Destination $distAndroid -Recurse -Force

$srcCount = (Get-ChildItem -Path $dist -Recurse -File).Count
$dstCount = (Get-ChildItem -Path $distAndroid -Recurse -File).Count
if ($dstCount -ne $srcCount) {
    Fail ('snapshot file count mismatch: dist=' + $srcCount + ' dist-android=' + $dstCount)
}
Info ('dist          : ' + $srcCount + ' files')
Info ('dist-android  : ' + $dstCount + ' files (gitignored, survives later desktop builds)')

# ---------------------------------------------------------------- 3. sign
$signed = Join-Path $apkOut 'app-arm64-release-signed.apk'
if ($SkipSign -or $SkipVerify) {
    Step '3. sign skipped'
} else {
    Step '3. sign (reusing the existing keystore)'
    $signArgs = @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', (Join-Path $PSScriptRoot 'sign-apk.ps1'),
        '-Apk', $unsigned,
        '-SdkRoot', $SdkRoot,
        '-JavaHome', $JavaHome
    )
    if ($KeystoreDir) { $signArgs += @('-KeystoreDir', $KeystoreDir) }
    $code = Invoke-Native -Exe 'powershell.exe' -Arguments $signArgs
    if ($code -ne 0) { Fail ('sign-apk.ps1 failed with exit code ' + $code) }
    if (-not (Test-Path $signed)) { Fail ("signed APK not found after signing: " + $signed) }
}

# ---------------------------------------------------------------- 4. verify
if ($SkipVerify) {
    Step '4. verify skipped'
} else {
    Step '4. verify (offline structural + signature, against dist-android)'
    $verifyArgs = @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', (Join-Path $PSScriptRoot 'verify-apk.ps1'),
        '-Apk', $signed,
        '-SdkRoot', $SdkRoot,
        '-RequireSignature',
        '-DistDir', $distAndroid
    )
    $code = Invoke-Native -Exe 'powershell.exe' -Arguments $verifyArgs
    if ($code -ne 0) { Fail ('verify-apk.ps1 failed with exit code ' + $code) }
}

Write-Host ''
Write-Host '=== build-android-apk: done ===' -ForegroundColor Green
if (-not $SkipVerify) {
    Write-Host ('  installable artefact: ' + $signed) -ForegroundColor Green
    Write-Host '  reminder: never delete src-tauri\gen\android\keystore\local-release.jks' -ForegroundColor Yellow
}
exit 0
