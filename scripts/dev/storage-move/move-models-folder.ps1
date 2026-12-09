<#
.SYNOPSIS
  Row 216 step 2.3: move models, engines and runtimes out of the profile into a storage root.
.DESCRIPTION
  Dry run by default; -Execute acts. Run it from a process started outside the Claude desktop app
  package (WMI Win32_Process.Create), with Jenny, the dev launcher, Strata and the engines closed.
  The three folders are renamed (same drive: no copy), counted and link-checked before and after,
  then set-models-folder.js remaps the saved paths and sets storage.modelsFolder in one write.
  Any failure moves the folders back. It deletes nothing and stops no process.
#>
param(
    [string]$ProfileDir = 'G:\Jenny\profile',
    [string]$Root = 'G:\llmmodels\jenny',
    [string]$LogDir = (Join-Path $env:TEMP 'jenny-storage-move'),
    [switch]$Execute
)
$ErrorActionPreference = 'Stop'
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
$Names = @('models', 'engines', 'runtimes')
$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$Log = Join-Path $LogDir "move-models-$Stamp.log"
function Write-Step([string]$text) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $text"
    Add-Content -LiteralPath $Log -Value $line -Encoding utf8
    Write-Output $line
}
function Stop-Move([string]$text) { Write-Step "REFUSED: $text"; exit 2 }

# File count, bytes and the link count of every file over 100 MB (the hard-linked model files).
function Get-Inventory([string]$base) {
    $inv = [ordered]@{}
    foreach ($name in $Names) {
        $dir = Join-Path $base $name
        $files = @(Get-ChildItem -LiteralPath $dir -Recurse -Force -File)
        $links = @{}
        foreach ($f in $files | Where-Object { $_.Length -gt 100MB }) {
            $count = @(& fsutil hardlink list $f.FullName).Count
            $links[$f.FullName.Substring($dir.Length + 1)] = $count
        }
        $inv[$name] = [pscustomobject]@{ Files = $files.Count; Bytes = ($files | Measure-Object Length -Sum).Sum; Links = $links }
    }
    return $inv
}
function Compare-Inventory($before, $after) {
    foreach ($name in $Names) {
        $b = $before[$name]; $a = $after[$name]
        if ($b.Files -ne $a.Files -or $b.Bytes -ne $a.Bytes) { return "$name changed: $($b.Files) files/$($b.Bytes) bytes -> $($a.Files)/$($a.Bytes)" }
        foreach ($key in $b.Links.Keys) { if ($a.Links[$key] -ne $b.Links[$key]) { return "$name\$key link count $($b.Links[$key]) -> $($a.Links[$key])" } }
    }
    return $null
}

Write-Step "Jenny models move, mode $(if ($Execute) { 'EXECUTE' } else { 'DRY RUN' })"
Write-Step "    profile $ProfileDir"
Write-Step "    root    $Root"
Write-Step '[1] Preflight'
$guardRoots = @($ProfileDir, $Root) + @(Get-CheckoutRoots) + @("$env:LOCALAPPDATA\Programs\jenny", "$env:LOCALAPPDATA\Strata", "$env:APPDATA\jenny")
$running = @(Get-CimInstance Win32_Process | Where-Object {
    $p = $_.ExecutablePath
    ($p -and ($guardRoots | Where-Object { $p.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })) -or
    $_.Name -in @('llama-server.exe', 'ninfer-serve.exe', 'sd.exe', 'strata-inkling.exe')
})
if ($running.Count) { $running | ForEach-Object { Write-Step "    running: pid $($_.ProcessId) $($_.ExecutablePath)" }; Stop-Move 'close Jenny and its engines first' }
Write-Step '    no Jenny, Strata or engine process is running'
foreach ($name in $Names) {
    $item = Get-Item -LiteralPath (Join-Path $ProfileDir $name) -Force -ErrorAction SilentlyContinue
    if (-not $item -or -not $item.PSIsContainer) { Stop-Move "$ProfileDir\$name is not a folder" }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Stop-Move "$ProfileDir\$name is a link" }
}
if ([IO.Path]::GetPathRoot($ProfileDir) -ne [IO.Path]::GetPathRoot($Root)) { Stop-Move 'the root must be on the profile''s drive (a rename, never a copy)' }
if (-not (Test-Path -LiteralPath (Split-Path $Root -Parent))) { Stop-Move "$(Split-Path $Root -Parent) does not exist" }
if (Test-Path -LiteralPath $Root) {
    if (@(Get-ChildItem -LiteralPath $Root -Force).Count) { Stop-Move "$Root exists and is not empty" }
}
$config = Join-Path $ProfileDir 'shell-config.json'
$current = (Get-Content -LiteralPath $config -Raw | ConvertFrom-Json).storage.modelsFolder
if ($current) { Stop-Move "storage.modelsFolder is already $current" }
if (Test-Path -LiteralPath "$config.pre-models.bak") { Stop-Move "$config.pre-models.bak exists (an earlier run?); inspect and remove it first" }
Write-Step '    walking the three folders (counts, sizes, link counts)...'
$before = Get-Inventory $ProfileDir
foreach ($name in $Names) { Write-Step ("    {0}: {1} files, {2:N1} GB, {3} large file(s) checked for links" -f $name, $before[$name].Files, ($before[$name].Bytes / 1GB), $before[$name].Links.Count) }
$setter = Join-Path $PSScriptRoot 'set-models-folder.js'
$node = (Get-Command node -ErrorAction Stop).Source
$backup = "$config.pre-models.bak"
# Windows PowerShell 5.1 turns a native command's stderr line into a terminating error under 'Stop':
# the setter runs under 'Continue' and is judged by its exit code alone.
function Invoke-Setter([string[]]$extra) {
    $ErrorActionPreference = 'Continue'
    & $node $setter --profile $ProfileDir --root $Root @extra 2>&1 | ForEach-Object { Write-Step "      $_" }
    $script:SetterExit = $LASTEXITCODE
}
Write-Step '    would-be settings change:'
Invoke-Setter @('--dry-run')
if ($script:SetterExit -ne 0) { Stop-Move 'set-models-folder.js refused the dry run' }

if (-not $Execute) {
    Write-Step 'Plan (nothing below runs without -Execute):'
    Write-Step "    [2] create $Root, owner-only ACL"
    Write-Step "    [3] rename $($Names -join ', ') from $ProfileDir into $Root"
    Write-Step '    [4] recount and compare (files, bytes, link counts)'
    Write-Step '    [5] remap the saved paths and set storage.modelsFolder (shell-config.json.pre-models.bak)'
    Write-Step 'DRY RUN COMPLETE: nothing changed'
    exit 0
}

$moved = @()
function Undo-Move {
    foreach ($name in $moved) {
        try {
            [IO.Directory]::Move((Join-Path $Root $name), (Join-Path $ProfileDir $name))
            Write-Step "    moved back $name"
        } catch {
            Write-Step "    COULD NOT MOVE BACK $name (still in $Root): $($_.Exception.Message)"
        }
    }
    # Preflight refused an existing backup, so one here was written by this run: the settings go back too.
    if (Test-Path -LiteralPath $backup) {
        Copy-Item -LiteralPath $backup -Destination $config -Force
        Remove-Item -LiteralPath $backup
        Write-Step "    restored shell-config.json from $backup"
    }
}
try {
    Write-Step "[2] Creating $Root with an owner-only ACL"
    if (-not (Test-Path -LiteralPath $Root)) { New-Item -ItemType Directory -Path $Root | Out-Null }
    & icacls $Root /inheritance:r /grant:r "$env:USERDOMAIN\$($env:USERNAME):(OI)(CI)F" 'SYSTEM:(OI)(CI)F' | ForEach-Object { Write-Step "    $_" }
    if ($LASTEXITCODE -ne 0) { throw "icacls exit $LASTEXITCODE" }
    Write-Step '[3] Renaming the folders'
    foreach ($name in $Names) {
        # One rename that succeeds or fails whole: Move-Item falls back to moving children one by one when the
        # rename fails (a file held open), which can leave a folder split between both places.
        [IO.Directory]::Move((Join-Path $ProfileDir $name), (Join-Path $Root $name))
        $moved += $name
        Write-Step "    $name -> $Root\$name"
    }
    Write-Step '[4] Recounting'
    $after = Get-Inventory $Root
    $diff = Compare-Inventory $before $after
    if ($diff) { throw "verification failed: $diff" }
    foreach ($name in $Names) { if (Test-Path -LiteralPath (Join-Path $ProfileDir $name)) { throw "$ProfileDir\$name still exists" } }
    Write-Step '    files, bytes and link counts agree'
    Write-Step '[5] Settings'
    Invoke-Setter @()
    if ($script:SetterExit -ne 0) { throw 'set-models-folder.js failed' }
} catch {
    Write-Step "FAILED: $($_.Exception.Message)"
    Undo-Move
    Write-Step "Rolled back; $Root is left for inspection (empty if every folder moved back). Log: $Log"
    exit 1
}
Write-Step "Log: $Log"
Write-Step 'MODELS MOVE COMPLETE'
exit 0
