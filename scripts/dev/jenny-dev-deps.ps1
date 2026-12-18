# Jenny dev dependency stamp helpers -- pure functions, dot-sourced by
# launch-jenny-dev.ps1. This file defines functions only: dot-sourcing it must
# not install, launch or write anything.
#
#   . (Join-Path $PSScriptRoot 'jenny-dev-deps.ps1')

function Get-JennyFileSha256 {
    # Uppercase hex SHA-256 of a file using .NET SHA256 directly (avoids loading
    # Microsoft.PowerShell.Utility / Get-FileHash on every cold launch while
    # preserving full content hashing, including same-size edits with preserved
    # timestamps). Returns $null if the file cannot be read.
    param([string]$FilePath)
    if ([string]::IsNullOrWhiteSpace($FilePath)) {
        return $null
    }
    $sha = $null
    $stream = $null
    try {
        if (-not [System.IO.File]::Exists($FilePath)) {
            return $null
        }
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $stream = [System.IO.File]::Open($FilePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        $bytes = $sha.ComputeHash($stream)
        return ([System.BitConverter]::ToString($bytes)).Replace('-', '')
    } catch {
        return $null
    } finally {
        if ($null -ne $stream) { $stream.Dispose() }
        if ($null -ne $sha) { $sha.Dispose() }
    }
}

function Get-JennyPythonDepsFingerprint {
    # SHA-256 of <RepoRoot>\pyproject.toml plus the interpreter version string,
    # as '<hash>|<version>'. Returns $null when either input is unavailable, so
    # the caller falls back to running the install.
    param([string]$RepoRoot, [string]$PythonVersion)
    if ([string]::IsNullOrWhiteSpace($RepoRoot) -or [string]::IsNullOrWhiteSpace($PythonVersion)) {
        return $null
    }
    $hash = Get-JennyFileSha256 -FilePath (Join-Path $RepoRoot 'pyproject.toml')
    if ([string]::IsNullOrWhiteSpace($hash)) {
        return $null
    }
    return ('{0}|{1}' -f $hash, $PythonVersion.Trim())
}

function Get-JennyNodeDepsFingerprint {
    # SHA-256 of package-lock.json and package.json plus Node version and CPU
    # architecture, as '<lockHash>|<pkgHash>|<nodeVersion>|<arch>'. Returns
    # $null when any input is unavailable so the caller falls back to install.
    param([string]$RepoRoot, [string]$NodeVersion, [string]$Arch)
    if ([string]::IsNullOrWhiteSpace($RepoRoot) -or [string]::IsNullOrWhiteSpace($NodeVersion)) {
        return $null
    }
    $lockHash = Get-JennyFileSha256 -FilePath (Join-Path $RepoRoot 'package-lock.json')
    $pkgHash = Get-JennyFileSha256 -FilePath (Join-Path $RepoRoot 'package.json')
    if ([string]::IsNullOrWhiteSpace($lockHash) -or [string]::IsNullOrWhiteSpace($pkgHash)) {
        return $null
    }
    return ('{0}|{1}|{2}|{3}' -f $lockHash, $pkgHash, $NodeVersion.Trim(), $Arch)
}

function Test-JennyDepsStampCurrent {
    # True only when the stamp file exists, parses, and its fingerprint equals
    # $Fingerprint. A missing, unreadable or different stamp (or an empty
    # fingerprint) is false.
    param([string]$StampPath, [string]$Fingerprint)
    if ([string]::IsNullOrWhiteSpace($Fingerprint) -or [string]::IsNullOrWhiteSpace($StampPath)) {
        return $false
    }
    try {
        if (-not (Test-Path -LiteralPath $StampPath -PathType Leaf)) { return $false }
        $stamp = Get-Content -LiteralPath $StampPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    } catch {
        return $false
    }
    if ($null -eq $stamp) { return $false }
    return ([string]$stamp.fingerprint -ceq $Fingerprint)
}
