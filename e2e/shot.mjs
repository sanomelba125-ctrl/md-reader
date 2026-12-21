/**
 * 截取真实 Tauri 窗口（用 Win32 API 抓窗口内容，不依赖 WebView 的 CDP）。
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const ps = `
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

$sig = @'
using System;
using System.Runtime.InteropServices;
public class Win32Cap {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
'@
Add-Type -TypeDefinition $sig

$p = Get-Process -Name "md-reader" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $p) { Write-Output "NO_PROCESS"; exit 1 }

$h = $p.MainWindowHandle
if ($h -eq [IntPtr]::Zero) { Write-Output "NO_HANDLE"; exit 1 }

[Win32Cap]::ShowWindow($h, 9) | Out-Null   # SW_RESTORE
[Win32Cap]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 900

$r = New-Object Win32Cap+RECT
[Win32Cap]::GetWindowRect($h, [ref]$r) | Out-Null
$w = $r.Right - $r.Left
$hh = $r.Bottom - $r.Top
if ($w -le 0 -or $hh -le 0) { Write-Output "BAD_RECT $w x $hh"; exit 1 }

$bmp = New-Object System.Drawing.Bitmap($w, $hh)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
$out = "${'$'}{args[0]}"
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output "OK $w x $hh -> $out"
`;

const outPath = 'D:/Projects/md-reader/e2e/shots/m1-window.png';
execFileSync('powershell', ['-NoProfile', '-Command', `New-Item -ItemType Directory -Force -Path 'D:/Projects/md-reader/e2e/shots' | Out-Null; ${ps}`], {
  encoding: 'utf8',
  stdio: 'inherit',
});
console.log('screenshot attempted');
