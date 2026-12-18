# Jenny (Dev) launcher -- current checkout -> dep refresh -> npm run dev.
# Shares the regular Jenny profile; close the other app before launching.
# `npm install` is skipped when the dependency stamp says nothing changed (npm's
# "no-op" install still resolves the whole tree, which is multi-second).
#
# Usage (from a shell):  powershell -NoProfile -File launch-jenny-dev.ps1
# Usage (from Desktop):  double-click the "Jenny (Dev)" shortcut, which
#                        invokes launch-jenny-dev.bat -> this script.
# -RefreshDeps  force `npm install` and the Python `pip install -e .` even when
#               their dependency stamps match.

[CmdletBinding()]
param(
    [switch]$RefreshDeps
)

$ErrorActionPreference = 'Continue'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
. (Join-Path $scriptDir 'jenny-dev-deps.ps1')

# Cold-start attribution: export the launcher's own start time and path label
# so main.js can measure launcher-to-main time (the preflight/npm/esbuild work
# below is otherwise invisible to the in-app startup audit). Consumed only when
# JENNY_COLD_START_AUDIT is enabled; inert otherwise.
$env:JENNY_LAUNCHER_STARTED_AT_MS = [string][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$env:JENNY_LAUNCH_PATH = 'dev'
$launchStopwatch = [System.Diagnostics.Stopwatch]::StartNew()
$depRefreshStopwatch = [System.Diagnostics.Stopwatch]::new()
$depRepaired = $false

Write-Host '==================================================' -ForegroundColor Cyan
Write-Host '  Jenny (Dev) Launcher' -ForegroundColor Cyan
Write-Host ('  repo: {0}' -f $repoRoot) -ForegroundColor DarkGray
Write-Host '==================================================' -ForegroundColor Cyan
Write-Host ''

# --- Step 1/3: identify the current source runtime ----------------------------
Write-Host '[1/3] Using this checkout and its Python sidecar.' -ForegroundColor Cyan
$devPython = Join-Path $repoRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $devPython -PathType Leaf)) {
    Write-Host ('Missing development Python: {0}. Run npm run setup first.' -f $devPython) -ForegroundColor Red
    exit 1
}
$env:JENNY_BACKEND_PYTHON = $devPython
Write-Host ('  Python: {0}' -f $devPython) -ForegroundColor DarkGray

# Python dependency stamp: hash pyproject.toml plus the interpreter version, and
# skip the editable install when the stamp from the last SUCCESSFUL install
# matches. The stamp lives inside .venv so recreating the venv invalidates it,
# and it is written only after a green install. Anything uncertain (missing
# manifest, unreadable stamp or version) falls back to running the install.
# A failed install stops the launch only when an earlier stamp shows the
# dependencies really changed; with no stamp it warns and launches.
$pyStampPath = Join-Path $repoRoot '.venv\.jenny-dev-pydeps-stamp.json'
$pyVersion = ''
try {
    $pyVersion = ('{0}' -f (& $devPython --version)).Trim()
} catch {
    $pyVersion = ''
}
$pyFingerprint = Get-JennyPythonDepsFingerprint -RepoRoot $repoRoot -PythonVersion $pyVersion
if (-not $RefreshDeps -and (Test-JennyDepsStampCurrent -StampPath $pyStampPath -Fingerprint $pyFingerprint)) {
    Write-Host 'Python deps unchanged since the last successful install -- skipping pip install (-RefreshDeps forces one).' -ForegroundColor DarkGray
} else {
    Write-Host 'Refreshing Python deps (pip install -e .)...' -ForegroundColor Cyan
    $depRepaired = $true
    $depRefreshStopwatch.Start()
    # A stamp that exists but no longer matches proves the manifest or the
    # interpreter changed since the last good install. No stamp at all (the
    # first launch with this check, or a fresh .venv from setup) proves nothing.
    $pyStampExists = Test-Path -LiteralPath $pyStampPath -PathType Leaf
    $pipExit = 1
    Push-Location $repoRoot
    try {
        & $devPython -m pip install --disable-pip-version-check -e .
        $pipExit = $LASTEXITCODE
    } catch {
        Write-Host ('pip install threw: {0}' -f $_.Exception.Message) -ForegroundColor Red
        $pipExit = 1
    }
    Pop-Location
    $depRefreshStopwatch.Stop()
    if ($pipExit -ne 0) {
        if ($pyStampExists) {
            Write-Host ('pip install failed (exit {0}). Python dependencies are out of date. Run npm run setup, then launch again.' -f $pipExit) -ForegroundColor Red
            exit 1
        }
        # For example offline: pip cannot fetch its build tools. Launch with the
        # environment as it is; no stamp is written, so the next launch retries.
        Write-Host ('pip install failed (exit {0}) and no earlier refresh is recorded. Launching with the Python dependencies as they are; if Jenny misbehaves, run npm run setup.' -f $pipExit) -ForegroundColor Yellow
    } elseif ($pyFingerprint) {
        try {
            @{ fingerprint = $pyFingerprint; written_at = (Get-Date).ToUniversalTime().ToString('o') } |
                ConvertTo-Json | Out-File -FilePath $pyStampPath -Encoding utf8
        } catch {
            # Best effort: a missing stamp just means the next launch installs again.
        }
    }
}

Write-Host 'Close the other Jenny app first. Dev shares your existing chats/settings and never terminates it.' -ForegroundColor Yellow
Write-Host ''

# --- Step 2/3: refresh node deps ---------------------------------------------
# Dependency stamp: hash the two manifests plus the Node version/arch, and skip
# npm install when the stamp from the last SUCCESSFUL install matches. The
# stamp lives inside node_modules so wiping node_modules invalidates it
# automatically, and it is written only after a green install, so a failed or
# partial install can never satisfy the gate. Anything uncertain (missing
# manifest, unreadable stamp) falls back to running the install.
Write-Host '[2/3] Refreshing node deps (npm install)...' -ForegroundColor Cyan
Push-Location $repoRoot
$stampPath = Join-Path $repoRoot 'node_modules\.jenny-dev-install-stamp.json'
$depFingerprint = $null
try {
    $nodeVersion = ('{0}' -f (& node --version)).Trim()
    $depFingerprint = Get-JennyNodeDepsFingerprint -RepoRoot $repoRoot -NodeVersion $nodeVersion -Arch $env:PROCESSOR_ARCHITECTURE
} catch {
    $depFingerprint = $null
}
$skipInstall = (-not $RefreshDeps) -and (Test-JennyDepsStampCurrent -StampPath $stampPath -Fingerprint $depFingerprint)
if ($skipInstall) {
    Write-Host 'Deps unchanged since the last successful install -- skipping npm install (-RefreshDeps forces one).' -ForegroundColor DarkGray
} else {
    $depRepaired = $true
    $depRefreshStopwatch.Start()
    try {
        & npm install --no-audit --no-fund
        $installExit = $LASTEXITCODE
    } catch {
        $depRefreshStopwatch.Stop()
        Write-Host ('npm install threw: {0}' -f $_.Exception.Message) -ForegroundColor Red
        Pop-Location
        exit 1
    }
    $depRefreshStopwatch.Stop()
    if ($installExit -ne 0) {
        Write-Host ('npm install failed (exit {0}). Aborting launch.' -f $installExit) -ForegroundColor Red
        Pop-Location
        exit 1
    }
    if ($depFingerprint) {
        try {
            @{ fingerprint = $depFingerprint; written_at = (Get-Date).ToUniversalTime().ToString('o') } |
                ConvertTo-Json | Out-File -FilePath $stampPath -Encoding utf8
        } catch {
            # Best effort: a missing stamp just means the next launch installs again.
        }
    }
}
$env:JENNY_LAUNCHER_PREFLIGHT_MS = [string]$launchStopwatch.ElapsedMilliseconds
$env:JENNY_LAUNCHER_DEP_REFRESH_MS = [string]$depRefreshStopwatch.ElapsedMilliseconds
$env:JENNY_LAUNCHER_DEP_REPAIRED = if ($depRepaired) { '1' } else { '0' }
Write-Host ('  preflight total {0} ms (runtime + dep check/install)' -f $launchStopwatch.ElapsedMilliseconds) -ForegroundColor DarkGray
Write-Host ''

# --- Long-context Ollama tuning ----------------------------------------------
# Export the long-context knobs here so a newly managed Ollama
# daemon inherits them (Jenny passes OLLAMA_* through to the child):
# Flash Attention + a quantized (q8_0) KV cache roughly halve the per-token KV
# footprint, which is what keeps 128K+ context from blowing past this 16GB GPU.
# Process-scoped on purpose -- nothing is written to the user/machine env. These
# mirror the in-code defaults in services/backend/ollama-env.js; set q4_0 instead
# of q8_0 for occasional 256K runs (quarters the KV cache, small quality cost).
$env:OLLAMA_FLASH_ATTENTION = '1'
$env:OLLAMA_KV_CACHE_TYPE = 'q8_0'
Write-Host ('Ollama long-context tuning: FLASH_ATTENTION={0} KV_CACHE_TYPE={1}' -f $env:OLLAMA_FLASH_ATTENTION, $env:OLLAMA_KV_CACHE_TYPE) -ForegroundColor DarkGray
Write-Host ''

# --- Step 3/3: launch Electron via direct node start.js (parity with npm run dev) ---
# package.json's "dev" script is literally "node start.js"; invoking node directly
# avoids npm's ~300-600 ms CLI dispatch overhead while preserving cwd, preload/sketch
# freshness checks inside start.js, env vars, Ctrl+C handling, and exit codes.
# Set JENNY_DEV_USE_NPM=1 to force npm dispatch.
$startScript = Join-Path $repoRoot 'start.js'
$useNpm = ($env:JENNY_DEV_USE_NPM -eq '1') -or (-not (Test-Path -LiteralPath $startScript -PathType Leaf))
if ($useNpm) {
    $env:JENNY_LAUNCHER_DISPATCH_MODE = 'npm'
    Write-Host '[3/3] Launching Jenny (npm run dev) -- Ctrl+C in this window to stop.' -ForegroundColor Cyan
    Write-Host ''
    & npm run dev
} else {
    $env:JENNY_LAUNCHER_DISPATCH_MODE = 'direct'
    Write-Host '[3/3] Launching Jenny (node start.js) -- Ctrl+C in this window to stop.' -ForegroundColor Cyan
    Write-Host ''
    & node $startScript
}
$devExit = $LASTEXITCODE
Pop-Location

Write-Host ''
if ($devExit -eq 0) {
    Write-Host 'Jenny exited cleanly.' -ForegroundColor Green
} else {
    Write-Host ('Jenny exited with code {0}.' -f $devExit) -ForegroundColor Yellow
}
exit $devExit
