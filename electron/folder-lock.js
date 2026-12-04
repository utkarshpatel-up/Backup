'use strict';
/**
 * Who has a folder open, and letting go of it (Windows).
 *
 * A session folder is renamed last, after the copy. Windows refuses ("Access is
 * denied") while any program holds the folder or a file in it — most often an
 * Explorer window showing it, or a player. This asks Windows' Restart Manager
 * which programs hold its files (as installers do), and finds the Explorer
 * windows showing it.
 *
 * Letting go never force-kills anything:
 *   - Explorer windows showing the folder (or a folder inside it) are moved to
 *     the folder above. Explorer itself — the taskbar and desktop — is never closed.
 *   - Other programs are asked to close as their own close button would, so one
 *     with unsaved work asks to save. One that stays open is reported, not killed.
 *   - Services and Windows itself (the virus scanner) are left alone.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = String.raw`
param([string]$Folder, [string]$Mode)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class AvbRm {
  [StructLayout(LayoutKind.Sequential)] public struct UP { public int Pid; public System.Runtime.InteropServices.ComTypes.FILETIME Start; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct PI {
    public UP Process; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string App;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string Service; public int Type; public uint Status; public uint Session;
    [MarshalAs(UnmanagedType.Bool)] public bool Restartable; }
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] static extern int RmStartSession(out uint h, int f, StringBuilder k);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nf, string[] f, uint na, UP[] a, uint ns, string[] s);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint need, ref uint n, [In, Out] PI[] info, ref uint why);
  public static List<string> Holders(string[] files) {
    var o = new List<string>(); uint h; if (RmStartSession(out h, 0, new StringBuilder(64)) != 0) return o;
    try {
      if (RmRegisterResources(h, (uint)files.Length, files, 0, null, 0, null) != 0) return o;
      uint need = 0, n = 0, why = 0;
      if (RmGetList(h, out need, ref n, null, ref why) == 234 && need > 0) {
        var info = new PI[need]; n = need;
        if (RmGetList(h, out need, ref n, info, ref why) == 0)
          for (int i = 0; i < n; i++) o.Add(info[i].Process.Pid + "|" + info[i].Type + "|" + info[i].App);
      }
    } finally { RmEndSession(h); }
    return o;
  }
}
"@
$root = (Resolve-Path -LiteralPath $Folder).Path.TrimEnd('\')
$inside = { param($p) $p -and (($p.TrimEnd('\') -ieq $root) -or $p.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) }
# Explorer windows (and tabs) showing the folder or a folder inside it.
$wins = @(); foreach ($w in (New-Object -ComObject Shell.Application).Windows()) {
  try { $p = [string]$w.Document.Folder.Self.Path; if (& $inside $p) { $wins += $w } } catch {}
}
if ($Mode -eq 'release') {
  $up = Split-Path -Parent $root
  foreach ($w in $wins) { try { $w.Navigate2($up) } catch {} }
}
# Programs holding its files (the first 400 files are enough to name them).
$files = @(Get-ChildItem -LiteralPath $root -Recurse -File -Force | Select-Object -First 400 | ForEach-Object { $_.FullName })
$holders = @(); $closed = @()
if ($files.Count) {
  foreach ($line in [AvbRm]::Holders($files)) {
    $pid0, $type, $app = $line.Split('|', 3)
    $proc = Get-Process -Id ([int]$pid0)
    $exe = if ($proc) { $proc.ProcessName + '.exe' } else { '' }
    # Type 2 = Explorer, 3 = a service, 1000 = Windows itself: never closed.
    $kind = switch ([int]$type) { 2 { 'explorer' } 3 { 'service' } 1000 { 'system' } default { 'app' } }
    if ($Mode -eq 'release' -and $kind -eq 'app' -and [int]$pid0 -ne $PID -and $proc -and $proc.MainWindowHandle -ne 0) {
      if ($proc.CloseMainWindow()) { $closed += [int]$pid0 }
    }
    $holders += [pscustomobject]@{ pid = [int]$pid0; app = $app; exe = $exe; kind = $kind }
  }
}
if ($closed.Count) { Start-Sleep -Seconds 3 }
$still = @($holders | Where-Object { $_.kind -eq 'app' -and (Get-Process -Id $_.pid) })
ConvertTo-Json -Depth 3 -Compress -InputObject @{
  holders = @($holders); explorerWindows = $wins.Count; closed = @($closed); stillOpen = @($still) }
`;

function run(folder, mode) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ holders: [], explorerWindows: 0, closed: [], stillOpen: [], unsupported: true });
    const file = path.join(os.tmpdir(), `avb-lock-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
    try { fs.writeFileSync(file, SCRIPT, 'utf8'); } catch (_) { return resolve({ error: 'Could not prepare the check.' }); }
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, '-Folder', folder, '-Mode', mode],
      { windowsHide: true, timeout: 60000 }, (err, stdout) => {
        try { fs.unlinkSync(file); } catch (_) { /* temp */ }
        try { resolve(JSON.parse(String(stdout || '').trim() || '{}')); } catch (_) { resolve({ error: err ? err.message : 'No answer from Windows.' }); }
      });
  });
}

/** Only an existing folder given as an absolute path is looked at. */
function checkFolder(folder) {
  const f = String(folder || '');
  return path.isAbsolute(f) && fs.existsSync(f) && fs.statSync(f).isDirectory() ? f : null;
}

module.exports = {
  /** Who holds the folder: {holders:[{pid, app, exe, kind}], explorerWindows}. */
  holders: (folder) => (checkFolder(folder) ? run(folder, 'list') : Promise.resolve({ error: 'Folder not found.' })),
  /** Move Explorer out of it and ask programs holding it to close: also {closed, stillOpen}. */
  release: (folder) => (checkFolder(folder) ? run(folder, 'release') : Promise.resolve({ error: 'Folder not found.' })),
  SCRIPT,
};
