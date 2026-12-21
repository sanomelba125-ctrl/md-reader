@echo off
REM Dev launcher. Every set uses the quoted form: `set K=V && ...` would
REM fold the trailing space into the value and break rustup toolchain lookup.
REM Workspace path is passed in via %MD_WS% so this file stays ASCII-only.
set "HTTP_PROXY="
set "HTTPS_PROXY="
set "ALL_PROXY="
set "NO_PROXY=*"
set "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333"
cd /d "%~dp0.."
if "%MD_WS%"=="" (
  npx tauri dev
) else (
  npx tauri dev -- "%MD_WS%"
)
