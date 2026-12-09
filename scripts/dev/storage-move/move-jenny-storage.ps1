<#
.SYNOPSIS
  Moves Jenny's profile (default %APPDATA%\jenny) to another drive, verifies it, and leaves a tombstone behind.

.DESCRIPTION
  Row 216 step 1.5. Windows PowerShell 5.1. Without -Execute this is a dry run: it runs the whole
  preflight, prints the inventory and the plan, and changes nothing in the profile (it writes only its
  own log files and a short-lived probe file in %APPDATA%).

  The original profile is never deleted. It is renamed to <Source>.pre-move-<yyyyMMdd> and stays there
  until the owner removes it. Run it from a process started OUTSIDE the Claude desktop app package
  (the preflight refuses inside it), with Jenny and its helpers closed.

  Steps (numbers match docs/plans/STORAGE_OFF_SYSTEM_DRIVE_2026-12-06.md, step 1.5):
    1 preflight  2 rename source  3 create destination + ACL  4 robocopy + hard links
    5 verify + manifest  6 tessdata, config remap, stale runtime file  7 tombstone  8 user variable
#>
[CmdletBinding()]
param(
  [string]$Source = (Join-Path $env:APPDATA 'jenny'),
  [string]$Destination = 'G:\Jenny\profile',
  [string]$LogDir = (Join-Path $env:TEMP 'jenny-storage-move'),
  [int]$MinFreeGB = 200,
  [switch]$Execute,
  [switch]$NoUserVariable
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

#region helpers
# The checkout this script runs from and its git worktrees: a Jenny started from any of them holds the profile.
function Get-CheckoutRoots {
  $repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
  $roots = @($repo)
  if (Get-Command git -ErrorAction SilentlyContinue) {
    foreach ($line in @(& git -C $repo worktree list --porcelain 2>$null)) {
      if ($line -like 'worktree *') { $roots += ($line.Substring(9) -replace '/', '\') }
    }
  }
  return @($roots | Select-Object -Unique)
}

$script:LongPathSource = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

namespace JennyMove
{
    public class FileRec
    {
        public string Rel;
        public long Length;
        public uint Links;
        public string Key;
    }

    public static class Fs
    {
        [StructLayout(LayoutKind.Sequential)]
        struct FILETIME { public uint Lo; public uint Hi; }

        [StructLayout(LayoutKind.Sequential)]
        struct BY_HANDLE_FILE_INFORMATION
        {
            public uint dwFileAttributes;
            public FILETIME ftCreationTime;
            public FILETIME ftLastAccessTime;
            public FILETIME ftLastWriteTime;
            public uint dwVolumeSerialNumber;
            public uint nFileSizeHigh;
            public uint nFileSizeLow;
            public uint nNumberOfLinks;
            public uint nFileIndexHigh;
            public uint nFileIndexLow;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern SafeFileHandle CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode,
            IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);

        // Link count and a volume-serial + file-index key, from a handle opened without following links.
        public static void LinkInfo(string fullLongPath, out uint links, out string key)
        {
            // access 0, share read|write|delete, OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT
            using (SafeFileHandle h = CreateFileW(fullLongPath, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero))
            {
                if (h.IsInvalid)
                {
                    throw new IOException("cannot open " + fullLongPath + " (win32 error " + Marshal.GetLastWin32Error() + ")");
                }
                BY_HANDLE_FILE_INFORMATION info;
                if (!GetFileInformationByHandle(h, out info))
                {
                    throw new IOException("cannot read file information of " + fullLongPath + " (win32 error " + Marshal.GetLastWin32Error() + ")");
                }
                links = info.nNumberOfLinks;
                key = info.dwVolumeSerialNumber.ToString("x8") + ":" + info.nFileIndexHigh.ToString("x8") + info.nFileIndexLow.ToString("x8");
            }
        }

        // Every file under rootLong (a \\?\ path). Reparse points (junctions, symlinks) are listed
        // in `reparse` and never entered.
        public static List<FileRec> Walk(string rootLong, List<string> reparse)
        {
            List<FileRec> files = new List<FileRec>();
            string root = rootLong.TrimEnd('\\');
            int cut = root.Length + 1;
            Stack<string> pending = new Stack<string>();
            pending.Push(root);
            while (pending.Count > 0)
            {
                string dir = pending.Pop();
                DirectoryInfo di = new DirectoryInfo(dir);
                foreach (FileSystemInfo entry in di.EnumerateFileSystemInfos())
                {
                    string full = dir + "\\" + entry.Name;
                    if ((entry.Attributes & FileAttributes.ReparsePoint) != 0)
                    {
                        reparse.Add(full);
                        continue;
                    }
                    FileInfo fi = entry as FileInfo;
                    if (fi == null)
                    {
                        pending.Push(full);
                        continue;
                    }
                    FileRec rec = new FileRec();
                    rec.Rel = full.Substring(cut);
                    rec.Length = fi.Length;
                    LinkInfo(full, out rec.Links, out rec.Key);
                    files.Add(rec);
                }
            }
            return files;
        }

        public static string Sha256(string fullLongPath)
        {
            using (FileStream s = new FileStream(fullLongPath, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20))
            using (SHA256 sha = SHA256.Create())
            {
                return BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
            }
        }
    }
}
'@

if (-not ('JennyMove.Fs' -as [type])) {
  Add-Type -TypeDefinition $script:LongPathSource -Language CSharp
}

$script:LogFile = $null

function Write-Step([string]$Message) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Host $line
  if ($script:LogFile) {
    [System.IO.File]::AppendAllText($script:LogFile, $line + "`r`n")
  }
}

function ConvertTo-LongPath([string]$Path) {
  if ($Path.StartsWith('\\?\')) { return $Path }
  return '\\?\' + $Path
}

function ConvertFrom-LongPath([string]$Path) {
  if ($Path.StartsWith('\\?\')) { return $Path.Substring(4) }
  return $Path
}

function ConvertTo-QuotedArg([string]$Arg) {
  if ($Arg -eq '') { return '""' }
  if ($Arg -notmatch '[\s"]') { return $Arg }
  $quoted = $Arg -replace '(\\*)"', '$1$1\"'
  $quoted = $quoted -replace '(\\+)$', '$1$1'
  return '"' + $quoted + '"'
}

# Runs a native program without PowerShell's stderr-to-error-record conversion. Returns ExitCode, Output, Error.
function Invoke-Native([string]$File, [string[]]$Arguments) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $File
  $psi.Arguments = (@($Arguments | ForEach-Object { ConvertTo-QuotedArg $_ }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  $outTask = $proc.StandardOutput.ReadToEndAsync()
  $errTask = $proc.StandardError.ReadToEndAsync()
  $proc.WaitForExit()
  return [pscustomobject]@{ ExitCode = $proc.ExitCode; Output = $outTask.Result; Error = $errTask.Result }
}

function Write-NativeOutput($Result) {
  foreach ($text in @($Result.Output, $Result.Error)) {
    if ($text) {
      foreach ($line in ($text -split "\r?\n")) {
        if ($line.Trim()) { Write-Step ('    ' + $line) }
      }
    }
  }
}

function Test-UnderPath([string]$Path, [string]$Root) {
  $r = $Root.TrimEnd('\')
  return $Path.Equals($r, [System.StringComparison]::OrdinalIgnoreCase) -or
    $Path.StartsWith($r + '\', [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-DirectoryHasEntries([string]$Path) {
  $enumerator = ([System.IO.Directory]::EnumerateFileSystemEntries((ConvertTo-LongPath $Path))).GetEnumerator()
  try { return $enumerator.MoveNext() } finally { $enumerator.Dispose() }
}

function Get-FileEntries([string]$Root) {
  $reparse = New-Object 'System.Collections.Generic.List[string]'
  $files = [JennyMove.Fs]::Walk((ConvertTo-LongPath $Root), $reparse)
  return [pscustomobject]@{ Files = $files; Reparse = $reparse }
}

# Hard-link groups: volume+index key -> relative names found in this tree (only files with more than one link).
function Get-LinkGroups($Files) {
  $map = New-Object 'System.Collections.Generic.Dictionary[string,System.Collections.Generic.List[string]]'
  foreach ($f in $Files) {
    if ($f.Links -gt 1) {
      if (-not $map.ContainsKey($f.Key)) {
        $map[$f.Key] = New-Object 'System.Collections.Generic.List[string]'
      }
      $map[$f.Key].Add($f.Rel)
    }
  }
  return , $map
}

# Model weights (plan D5): checked by size and count only.
function Test-WeightFile([string]$Rel, [long]$Length) {
  if ($Length -le 104857600) { return $false }
  $top = $Rel.Split('\')[0]
  if (($top -ine 'models') -and ($top -ine 'engines')) { return $false }
  $ext = [System.IO.Path]::GetExtension($Rel).ToLowerInvariant()
  return (@('.gguf', '.ninfer', '.safetensors', '.bin') -contains $ext)
}

function Get-NodeExe {
  $cmd = Get-Command node -CommandType Application
  return @($cmd)[0].Source
}
#endregion helpers

# ---------------------------------------------------------------------------
# Arguments and log
# ---------------------------------------------------------------------------
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$datePart = Get-Date -Format 'yyyyMMdd'
$Source = $Source.TrimEnd('\')
$Destination = $Destination.TrimEnd('\')
$LogDir = $LogDir.TrimEnd('\')
$remapScript = Join-Path $PSScriptRoot 'remap-config.js'

[System.IO.Directory]::CreateDirectory($LogDir) | Out-Null
$script:LogFile = Join-Path $LogDir ('move-{0}.log' -f $stamp)
$robocopyLog = Join-Path $LogDir ('robocopy-{0}.log' -f $stamp)
$manifestFile = Join-Path $LogDir ('manifest-{0}.txt' -f $stamp)

$modeText = if ($Execute) { 'EXECUTE' } else { 'DRY RUN' }
Write-Step ('Jenny storage move, mode {0}' -f $modeText)
Write-Step ('  Source      {0}' -f $Source)
Write-Step ('  Destination {0}' -f $Destination)
Write-Step ('  Log         {0}' -f $script:LogFile)

$sourceLeaf = Split-Path $Source -Leaf
$sourceParent = Split-Path $Source -Parent
$renamedSource = Join-Path $sourceParent ('{0}.pre-move-{1}' -f $sourceLeaf, $datePart)
$tombstoneFile = Join-Path $Source 'profile-moved.json'
$restorePointer = Join-Path $sourceParent ('.{0}.jenny-restore-pending.json' -f $sourceLeaf)

$inventory = $null
$linkGroups = $null

# ---------------------------------------------------------------------------
# Step 1: preflight (both modes). Any failure: exit non-zero, nothing changed.
# ---------------------------------------------------------------------------
try {
  Write-Step '[1] Preflight'

  # Arguments.
  foreach ($pair in @(@('Source', $Source), @('Destination', $Destination), @('LogDir', $LogDir))) {
    if ($pair[1] -notmatch '^[A-Za-z]:\\[^\\].*$') {
      throw ('-{0} must be an absolute folder on a drive letter, not a drive root: {1}' -f $pair[0], $pair[1])
    }
  }
  if ((Test-UnderPath $Destination $Source) -or (Test-UnderPath $Source $Destination)) {
    throw '-Source and -Destination must not contain one another.'
  }
  if ((Test-UnderPath $LogDir $Source) -or (Test-UnderPath $LogDir $Destination)) {
    throw '-LogDir must be outside both -Source and -Destination.'
  }
  if (-not (Test-Path -LiteralPath $remapScript -PathType Leaf)) {
    throw ('remap-config.js not found next to this script: {0}' -f $remapScript)
  }
  $nodeExe = Get-NodeExe
  Write-Step ('  node: {0}' -f $nodeExe)

  # Source present, not already renamed.
  if (-not [System.IO.Directory]::Exists((ConvertTo-LongPath $Source))) {
    throw ('-Source does not exist: {0}' -f $Source)
  }
  if (([System.IO.File]::GetAttributes((ConvertTo-LongPath $Source)) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw ('-Source is itself a link: {0}' -f $Source)
  }
  $already = @([System.IO.Directory]::GetFileSystemEntries($sourceParent, ($sourceLeaf + '.pre-move-*')))
  if ($already.Count -gt 0) {
    throw ('A renamed source already exists, a move was started before: {0}' -f ($already -join ', '))
  }
  if (Test-Path -LiteralPath $tombstoneFile) {
    throw ('The source already holds a tombstone ({0}): the profile has moved.' -f $tombstoneFile)
  }

  # MSIX refusal: a write to %APPDATA% from inside the package lands in the package's LocalCache.
  $probeName = 'jenny-msix-probe-{0}.txt' -f ([guid]::NewGuid().ToString('N'))
  $probeInAppData = Join-Path $env:APPDATA $probeName
  $packageRoot = Join-Path $env:LOCALAPPDATA 'Packages'
  $probeCandidates = New-Object 'System.Collections.Generic.List[string]'
  $probeCandidates.Add($probeInAppData)
  $redirected = New-Object 'System.Collections.Generic.List[string]'
  try {
    [System.IO.File]::WriteAllText($probeInAppData, 'jenny storage move probe')
    if (Test-Path -LiteralPath $packageRoot) {
      foreach ($pkg in @(Get-ChildItem -LiteralPath $packageRoot -Directory -Filter 'AnthropicPBC.Claude_*')) {
        $shadowDir = Join-Path $pkg.FullName 'LocalCache\Roaming'
        if (-not (Test-Path -LiteralPath $shadowDir -PathType Container)) { continue }
        $shadow = Join-Path $shadowDir $probeName
        $probeCandidates.Add($shadow)
        if (Test-Path -LiteralPath $shadow) { $redirected.Add($shadow) }
      }
    }
  } finally {
    foreach ($candidate in $probeCandidates) { [System.IO.File]::Delete($candidate) }
  }
  if ($redirected.Count -gt 0) {
    throw ('This shell runs inside the Claude desktop app package (its %APPDATA% writes are redirected to {0}). Start the tool outside the package, for example from a PowerShell window the owner opens or by WMI.' -f $redirected[0])
  }
  Write-Step '  not inside the MSIX package'

  # Process refusal: list, never kill.
  $guardRoots = @($Source, (Join-Path $env:LOCALAPPDATA 'Programs\jenny')) + @(Get-CheckoutRoots) + @((Join-Path $env:LOCALAPPDATA 'Strata'))
  $guardNames = @('llama-server.exe', 'ninfer-serve.exe', 'sd.exe', 'strata-inkling.exe')
  $holders = New-Object 'System.Collections.Generic.List[string]'
  foreach ($proc in @(Get-CimInstance Win32_Process)) {
    $exe = [string]$proc.ExecutablePath
    $hit = $false
    if ($exe) {
      foreach ($root in $guardRoots) {
        if (Test-UnderPath $exe $root) { $hit = $true }
      }
    }
    foreach ($name in $guardNames) {
      if ($proc.Name -ieq $name) { $hit = $true }
    }
    if ($hit -and $proc.ProcessId -ne $PID) {
      $holders.Add(('PID {0}  {1}  {2}' -f $proc.ProcessId, $proc.Name, $exe))
    }
  }
  if ($holders.Count -gt 0) {
    foreach ($line in $holders) { Write-Step ('  running: {0}' -f $line) }
    throw 'Close the processes listed above (this tool stops nothing), then run it again.'
  }
  Write-Step '  no Jenny, Strata or engine process is running'

  # Pending restore.
  if (Test-Path -LiteralPath $restorePointer) {
    throw ('A restore is pending ({0}). Finish or discard it first.' -f $restorePointer)
  }
  Write-Step '  no restore is pending'

  # Destination drive: fixed NTFS, enough free space.
  $driveId = $Destination.Substring(0, 2).ToUpperInvariant()
  $disk = @(Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='{0}'" -f $driveId))
  if ($disk.Count -ne 1) { throw ('Drive {0} was not found.' -f $driveId) }
  if ($disk[0].DriveType -ne 3) { throw ('Drive {0} is not a fixed disk (DriveType {1}).' -f $driveId, $disk[0].DriveType) }
  if ($disk[0].FileSystem -ne 'NTFS') { throw ('Drive {0} is {1}, not NTFS.' -f $driveId, $disk[0].FileSystem) }
  $freeBytes = [long]$disk[0].FreeSpace
  $freeGB = [math]::Floor($freeBytes / 1GB)
  if ($freeBytes -lt ([long]$MinFreeGB * 1GB)) {
    throw ('Drive {0} has {1} GB free; -MinFreeGB is {2}.' -f $driveId, $freeGB, $MinFreeGB)
  }
  Write-Step ('  drive {0}: fixed, NTFS, {1} GB free' -f $driveId, $freeGB)

  # Destination absent or empty.
  if ([System.IO.Directory]::Exists((ConvertTo-LongPath $Destination))) {
    if (Test-DirectoryHasEntries $Destination) { throw ('-Destination exists and is not empty: {0}' -f $Destination) }
    Write-Step '  destination exists and is empty'
  } elseif ([System.IO.File]::Exists((ConvertTo-LongPath $Destination))) {
    throw ('-Destination is a file: {0}' -f $Destination)
  } else {
    Write-Step '  destination does not exist yet'
  }

  # Inventory (reparse points refused: robocopy /XJ would skip them silently).
  Write-Step '  walking the source (file list, sizes, link counts)...'
  $inventory = Get-FileEntries $Source
  if ($inventory.Reparse.Count -gt 0) {
    foreach ($link in $inventory.Reparse) { Write-Step ('  reparse point: {0}' -f (ConvertFrom-LongPath $link)) }
    throw ('The source holds {0} junction(s) or symlink(s); the move refuses them.' -f $inventory.Reparse.Count)
  }
  $totalBytes = [long]0
  foreach ($f in $inventory.Files) { $totalBytes += $f.Length }
  $linkGroups = Get-LinkGroups $inventory.Files
  Write-Step ('  inventory: {0} files, {1:N0} bytes ({2:N1} GB), {3} hard-link group(s)' -f $inventory.Files.Count, $totalBytes, ($totalBytes / 1GB), $linkGroups.Count)
  if ($freeBytes -lt $totalBytes) {
    throw ('Drive {0} has {1:N0} bytes free; the source needs {2:N0}.' -f $driveId, $freeBytes, $totalBytes)
  }
  foreach ($key in $linkGroups.Keys) {
    $names = $linkGroups[$key]
    $sample = 0
    foreach ($f in $inventory.Files) { if ($f.Rel -eq $names[0]) { $sample = $f; break } }
    Write-Step ('  hard-link group {0}: {1} name(s) in the profile, link count {2}' -f $key, $names.Count, $sample.Links)
    foreach ($name in $names) { Write-Step ('      {0}' -f $name) }
    if ($names.Count -ne $sample.Links) {
      Write-Step '      note: more links than names in the profile (a link lives outside it); the copy keeps only the names inside.'
    }
  }

  # Would-be config remap against the source profile.
  Write-Step '  would-be config remap (targets are checked after the copy, so [missing] is expected in this listing):'
  $remapResult = Invoke-Native $nodeExe @($remapScript, '--old', $Source, '--new', $Destination, '--profile', $Source, '--dry-run')
  Write-NativeOutput $remapResult
  if ($remapResult.ExitCode -ne 0) { throw ('remap-config.js dry run failed with exit code {0}.' -f $remapResult.ExitCode) }
} catch {
  Write-Step ('PREFLIGHT REFUSED: {0}' -f $_.Exception.Message)
  Write-Step 'Nothing was changed.'
  Write-Step ('Log: {0}' -f $script:LogFile)
  exit 1
}

$domainUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

if (-not $Execute) {
  Write-Step 'Plan (nothing below runs without -Execute):'
  Write-Step ('  [2] rename {0} -> {1}, then at once a new {0} holding only profile-moved.json (blocks launches during the copy)' -f $Source, $renamedSource)
  Write-Step ('  [3] create {0}; icacls /inheritance:r, full control for {1} and SYSTEM only' -f $Destination, $domainUser)
  Write-Step ('  [4] robocopy {0} {1} /E /COPY:DAT /DCOPY:DAT /XJ /R:1 /W:1 /NP, then rebuild {2} hard-link group(s) on the destination' -f $renamedSource, $Destination, $linkGroups.Count)
  Write-Step ('  [5] verify both trees (names, sizes, SHA-256 except model weights, link counts); manifest {0}' -f $manifestFile)
  Write-Step ('  [6] copy tessdata\eng.traineddata if present, remap config under {0}, list other JSON files that still name the old profile, delete strata\run\strata-engine.json if present' -f $Destination)
  Write-Step ('  [7] refresh the tombstone in {0}' -f $Source)
  if ($NoUserVariable) {
    Write-Step '  [8] skipped (-NoUserVariable)'
  } else {
    Write-Step ('  [8] set the user variable JENNY_PROFILE_DIR = {0}' -f $Destination)
  }
  Write-Step 'DRY RUN COMPLETE: nothing changed'
  exit 0
}

# ---------------------------------------------------------------------------
# Step 2: rename the source. Failure means something still holds it: nothing changed.
# ---------------------------------------------------------------------------
try {
  Write-Step ('[2] Renaming {0} -> {1}' -f $Source, $renamedSource)
  Rename-Item -LiteralPath $Source -NewName (Split-Path $renamedSource -Leaf)
} catch {
  Write-Step ('RENAME FAILED, something holds a file open (nothing changed): {0}' -f $_.Exception.Message)
  Write-Step ('Log: {0}' -f $script:LogFile)
  exit 1
}

function Undo-SourceRename {
  try {
    # The early tombstone (step 2) goes first: only the file this tool wrote, then the folder if it is empty.
    if (Test-Path -LiteralPath $tombstoneFile -PathType Leaf) {
      [System.IO.File]::Delete($tombstoneFile)
    }
    if ([System.IO.Directory]::Exists($Source)) {
      [System.IO.Directory]::Delete($Source, $false)
    }
    Write-Step ('Rolling back: renaming {0} -> {1}' -f $renamedSource, $Source)
    Rename-Item -LiteralPath $renamedSource -NewName $sourceLeaf
    Write-Step 'Rolled back: the original profile is back in place. Nothing on the destination was deleted.'
  } catch {
    Write-Step ('AUTOMATIC ROLLBACK FAILED: {0}' -f $_.Exception.Message)
    Write-Step ('Rename it back by hand: Rename-Item -LiteralPath ''{0}'' -NewName ''{1}''' -f $renamedSource, $sourceLeaf)
  }
}

# ---------------------------------------------------------------------------
# Steps 3-6: a failure renames the source back. Nothing on the destination is deleted.
# ---------------------------------------------------------------------------
function Write-Tombstone {
  [System.IO.Directory]::CreateDirectory($Source) | Out-Null
  $movedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [System.Globalization.CultureInfo]::InvariantCulture)
  $tombstone = ([ordered]@{ movedTo = $Destination; movedAt = $movedAt } | ConvertTo-Json -Compress)
  [System.IO.File]::WriteAllText($tombstoneFile, $tombstone, (New-Object System.Text.UTF8Encoding($false)))
  return $tombstone
}

try {
  # Step 2b: the tombstone goes in at once, so a launch during the copy (or after a crash of this
  # tool) is blocked instead of starting a blank profile where the original was.
  Write-Step ('    tombstone written now, so nothing starts on a blank profile during the copy: {0}' -f (Write-Tombstone))
  Write-Step ('    if this tool stops before it finishes, recover with: Remove-Item -LiteralPath ''{0}''; Remove-Item -LiteralPath ''{1}''; Rename-Item -LiteralPath ''{2}'' -NewName ''{3}''' -f $tombstoneFile, $Source, $renamedSource, $sourceLeaf)

  # Step 3
  Write-Step ('[3] Creating {0} with an owner-only ACL' -f $Destination)
  [System.IO.Directory]::CreateDirectory((ConvertTo-LongPath $Destination)) | Out-Null
  $icacls = Invoke-Native 'icacls.exe' @($Destination, '/inheritance:r', '/grant:r', ('{0}:(OI)(CI)F' -f $domainUser), 'SYSTEM:(OI)(CI)F')
  Write-NativeOutput $icacls
  if ($icacls.ExitCode -ne 0) { throw ('icacls failed with exit code {0}.' -f $icacls.ExitCode) }

  # Step 4
  Write-Step ('[4] robocopy {0} -> {1} (log {2})' -f $renamedSource, $Destination, $robocopyLog)
  $robo = Invoke-Native 'robocopy.exe' @($renamedSource, $Destination, '/E', '/COPY:DAT', '/DCOPY:DAT', '/XJ', '/R:1', '/W:1', '/NP', ('/LOG:{0}' -f $robocopyLog))
  Write-NativeOutput $robo
  Write-Step ('    robocopy exit code {0}' -f $robo.ExitCode)
  if ($robo.ExitCode -ge 8) { throw ('robocopy failed with exit code {0}; see {1}. Move {2} aside before running the tool again.' -f $robo.ExitCode, $robocopyLog, $Destination) }

  foreach ($key in $linkGroups.Keys) {
    $names = @($linkGroups[$key])
    if ($names.Count -lt 2) { continue }
    [System.Array]::Sort($names, [System.StringComparer]::Ordinal)
    $keepLong = ConvertTo-LongPath (Join-Path $Destination $names[0])
    $keepLength = ([System.IO.FileInfo]$keepLong).Length
    for ($i = 1; $i -lt $names.Count; $i++) {
      $dupLong = ConvertTo-LongPath (Join-Path $Destination $names[$i])
      if (-not [System.IO.File]::Exists($dupLong)) { throw ('Expected a copied file at {0}.' -f (ConvertFrom-LongPath $dupLong)) }
      if (([System.IO.FileInfo]$dupLong).Length -ne $keepLength) { throw ('{0} and {1} differ in size; not linking them.' -f $names[0], $names[$i]) }
      Write-Step ('    link {0} -> {1}' -f $names[$i], $names[0])
      [System.IO.File]::Delete($dupLong)
      New-Item -ItemType HardLink -Path $dupLong -Target $keepLong | Out-Null
    }
  }

  # Step 5
  Write-Step '[5] Verifying from fresh enumerations of both trees'
  $src = Get-FileEntries $renamedSource
  $dst = Get-FileEntries $Destination
  if ($src.Reparse.Count -gt 0) { throw 'The renamed source now holds a link; refusing.' }
  if ($dst.Reparse.Count -gt 0) { throw 'The destination holds a link; refusing.' }
  Write-Step ('    source {0} files, destination {1} files' -f $src.Files.Count, $dst.Files.Count)

  $dstByRel = New-Object 'System.Collections.Generic.Dictionary[string,object]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($f in $dst.Files) { $dstByRel.Add($f.Rel, $f) }
  $srcByRel = New-Object 'System.Collections.Generic.Dictionary[string,object]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($f in $src.Files) { $srcByRel.Add($f.Rel, $f) }
  $srcGroupSize = New-Object 'System.Collections.Generic.Dictionary[string,int]'
  foreach ($f in $src.Files) {
    if ($f.Links -gt 1) {
      if ($srcGroupSize.ContainsKey($f.Key)) { $srcGroupSize[$f.Key] = $srcGroupSize[$f.Key] + 1 } else { $srcGroupSize[$f.Key] = 1 }
    }
  }

  $problems = New-Object 'System.Collections.Generic.List[string]'
  foreach ($f in $src.Files) {
    if (-not $dstByRel.ContainsKey($f.Rel)) { $problems.Add(('missing on the destination: {0}' -f $f.Rel)) }
  }
  foreach ($f in $dst.Files) {
    if (-not $srcByRel.ContainsKey($f.Rel)) { $problems.Add(('extra on the destination: {0}' -f $f.Rel)) }
  }

  $manifest = New-Object 'System.Collections.Generic.List[string]'
  $manifest.Add("relative path`tbytes`tsha256 or size-only`tlinks (destination)")
  $done = 0
  $hashed = 0
  $hashedBytes = [long]0
  $sizeOnly = 0
  foreach ($f in $src.Files) {
    $done++
    if (-not $dstByRel.ContainsKey($f.Rel)) { continue }
    $d = $dstByRel[$f.Rel]
    if ($d.Length -ne $f.Length) {
      $problems.Add(('size differs: {0} (source {1}, destination {2})' -f $f.Rel, $f.Length, $d.Length))
      continue
    }
    $expectedLinks = if ($f.Links -gt 1) { $srcGroupSize[$f.Key] } else { 1 }
    if ($d.Links -ne $expectedLinks) {
      $problems.Add(('link count differs: {0} (source names in the profile {1}, destination {2})' -f $f.Rel, $expectedLinks, $d.Links))
    }
    if ($expectedLinks -ne $f.Links) {
      Write-Step ('    note: {0} has {1} links on the source, {2} of them inside the profile' -f $f.Rel, $f.Links, $expectedLinks)
    }
    if (Test-WeightFile $f.Rel $f.Length) {
      $sizeOnly++
      $manifest.Add(("{0}`t{1}`tsize-only`t{2}" -f $f.Rel, $f.Length, $d.Links))
    } else {
      $srcHash = [JennyMove.Fs]::Sha256((ConvertTo-LongPath (Join-Path $renamedSource $f.Rel)))
      $dstHash = [JennyMove.Fs]::Sha256((ConvertTo-LongPath (Join-Path $Destination $f.Rel)))
      $hashed++
      $hashedBytes += $f.Length
      if ($srcHash -ne $dstHash) { $problems.Add(('SHA-256 differs: {0}' -f $f.Rel)) }
      $manifest.Add(("{0}`t{1}`t{2}`t{3}" -f $f.Rel, $f.Length, $dstHash, $d.Links))
    }
    if (($done % 5000) -eq 0) { Write-Step ('    checked {0} of {1} files' -f $done, $src.Files.Count) }
  }
  [System.IO.File]::WriteAllLines($manifestFile, $manifest.ToArray(), (New-Object System.Text.UTF8Encoding($false)))
  Write-Step ('    manifest written: {0}' -f $manifestFile)
  Write-Step ('    SHA-256 compared for {0} files ({1:N1} GB), size and count only for {2} model weight files' -f $hashed, ($hashedBytes / 1GB), $sizeOnly)
  if ($problems.Count -gt 0) {
    $shown = 0
    foreach ($problem in $problems) {
      Write-Step ('    MISMATCH {0}' -f $problem)
      $shown++
      if ($shown -ge 100) { Write-Step ('    ... and {0} more' -f ($problems.Count - $shown)); break }
    }
    throw ('Verification found {0} problem(s).' -f $problems.Count)
  }
  Write-Step '    verification passed: names, sizes, hashes and link counts agree'

  # Step 6
  Write-Step '[6] tessdata, config remap, stale runtime file'
  $tessSource = Join-Path $env:LOCALAPPDATA 'jenny\tessdata\eng.traineddata'
  $tessTarget = Join-Path $Destination 'tessdata\eng.traineddata'
  if (Test-Path -LiteralPath $tessSource -PathType Leaf) {
    if (Test-Path -LiteralPath $tessTarget) {
      Write-Step ('    tessdata already in the profile, left as is: {0}' -f $tessTarget)
    } else {
      [System.IO.Directory]::CreateDirectory((Split-Path $tessTarget -Parent)) | Out-Null
      [System.IO.File]::Copy($tessSource, $tessTarget, $false)
      Write-Step ('    copied {0} -> {1}' -f $tessSource, $tessTarget)
    }
  } else {
    Write-Step ('    no tessdata at {0}, nothing to copy' -f $tessSource)
  }
  $remap = Invoke-Native $nodeExe @($remapScript, '--old', $Source, '--new', $Destination, '--profile', $Destination)
  Write-NativeOutput $remap
  if ($remap.ExitCode -ne 0) { throw ('remap-config.js failed with exit code {0}.' -f $remap.ExitCode) }
  # Report only: saved paths outside the remapped fields that still name the old profile.
  # Session history is skipped (never rewritten; attachments are mapped at read time).
  $oldJson = $Source.Replace('\', '\\')
  $leftovers = New-Object 'System.Collections.Generic.List[string]'
  foreach ($f in $dst.Files) {
    if (-not $f.Rel.EndsWith('.json', [System.StringComparison]::OrdinalIgnoreCase)) { continue }
    if ($f.Rel.StartsWith('sessions\', [System.StringComparison]::OrdinalIgnoreCase) -or
        $f.Rel.StartsWith('session-runtime\', [System.StringComparison]::OrdinalIgnoreCase) -or
        $f.Length -gt 5MB) { continue }
    $text = [System.IO.File]::ReadAllText((ConvertTo-LongPath (Join-Path $Destination $f.Rel)))
    if ($text.IndexOf($oldJson, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
        $text.IndexOf($Source, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $leftovers.Add($f.Rel) }
  }
  if ($leftovers.Count -gt 0) {
    Write-Step ('    note: {0} other JSON file(s) still name the old profile (not changed; review before deleting the old folder):' -f $leftovers.Count)
    $shownLeft = 0
    foreach ($rel in $leftovers) {
      Write-Step ('      {0}' -f $rel)
      $shownLeft++
      if ($shownLeft -ge 50) { Write-Step ('      ... and {0} more' -f ($leftovers.Count - $shownLeft)); break }
    }
  } else {
    Write-Step '    no other JSON file names the old profile'
  }
  $staleRuntime = Join-Path $Destination 'strata\run\strata-engine.json'
  if (Test-Path -LiteralPath $staleRuntime -PathType Leaf) {
    [System.IO.File]::Delete($staleRuntime)
    Write-Step ('    deleted the stale runtime file {0}' -f $staleRuntime)
  }
} catch {
  Write-Step ('FAILED: {0}' -f $_.Exception.Message)
  Undo-SourceRename
  Write-Step ('The destination copy was left in place for inspection: {0}' -f $Destination)
  Write-Step ('Log: {0}' -f $script:LogFile)
  exit 1
}

# ---------------------------------------------------------------------------
# Steps 7-8: no automatic action on failure; print the manual rollback.
# ---------------------------------------------------------------------------
try {
  Write-Step ('[7] Refreshing the tombstone {0} (written at step 2)' -f $tombstoneFile)
  Write-Step ('    {0}' -f (Write-Tombstone))
  $sourceEntries = @([System.IO.Directory]::GetFileSystemEntries($Source))
  if ($sourceEntries.Count -ne 1) { throw ('{0} should hold only the tombstone; it holds {1} entries.' -f $Source, $sourceEntries.Count) }

  if ($NoUserVariable) {
    Write-Step '[8] Skipped the user variable (-NoUserVariable)'
  } else {
    Write-Step ('[8] Setting the user variable JENNY_PROFILE_DIR = {0}' -f $Destination)
    [Environment]::SetEnvironmentVariable('JENNY_PROFILE_DIR', $Destination, 'User')
    $readBack = [Environment]::GetEnvironmentVariable('JENNY_PROFILE_DIR', 'User')
    if ($readBack -ne $Destination) { throw ('The user variable reads back as "{0}".' -f $readBack) }
  }
} catch {
  Write-Step ('FAILED after the copy was verified: {0}' -f $_.Exception.Message)
  Write-Step 'No automatic rollback. To undo by hand, close Jenny and run:'
  Write-Step '  [Environment]::SetEnvironmentVariable(''JENNY_PROFILE_DIR'', $null, ''User'')'
  Write-Step ('  Remove-Item -LiteralPath ''{0}''' -f $tombstoneFile)
  Write-Step ('  Remove-Item -LiteralPath ''{0}''' -f $Source)
  Write-Step ('  Rename-Item -LiteralPath ''{0}'' -NewName ''{1}''' -f $renamedSource, $sourceLeaf)
  Write-Step ('Log: {0}' -f $script:LogFile)
  exit 1
}

Write-Step ('The original profile is untouched at {0} until you remove it.' -f $renamedSource)
Write-Step ('Manifest: {0}' -f $manifestFile)
Write-Step ('Log: {0}' -f $script:LogFile)
Write-Step 'VERIFICATION PASSED'
exit 0
