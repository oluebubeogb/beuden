# Beuden (bdn) installer for Windows PowerShell.
# Usage: irm https://raw.githubusercontent.com/oluebubeogb/beuden/main/install.ps1 | iex
$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:BEUDEN_REPO_URL) { $env:BEUDEN_REPO_URL } else { "https://github.com/oluebubeogb/beuden.git" }
$InstallDir = if ($env:BEUDEN_DIR) { $env:BEUDEN_DIR } else { Join-Path $env:USERPROFILE ".beuden" }
$DefaultBinDir = Join-Path $env:USERPROFILE ".bun\bin"
$BinDir = if ($env:BEUDEN_BIN_DIR) { $env:BEUDEN_BIN_DIR } else { $DefaultBinDir }

function Fail($Message) {
  Write-Host "Error: $Message" -ForegroundColor Red
  exit 1
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Fail "git is required. Install Git for Windows, then run this again."
}

$BunExe = $null
$bunCommand = Get-Command bun -ErrorAction SilentlyContinue
if ($bunCommand) { $BunExe = $bunCommand.Source }
if (-not $BunExe) {
  $candidate = Join-Path $BinDir "bun.exe"
  if (Test-Path $candidate) { $BunExe = $candidate }
}
if (-not $BunExe) {
  $candidate = Join-Path $DefaultBinDir "bun.exe"
  if (Test-Path $candidate) { $BunExe = $candidate }
}
if (-not $BunExe) {
  Write-Host "Bun is not installed. Installing Bun now..."
  Invoke-RestMethod https://bun.sh/install.ps1 | Invoke-Expression
  $candidate = Join-Path $DefaultBinDir "bun.exe"
  if (Test-Path $candidate) {
    $BunExe = $candidate
  } else {
    $bunCommand = Get-Command bun -ErrorAction SilentlyContinue
    if ($bunCommand) { $BunExe = $bunCommand.Source }
  }
}
if (-not $BunExe) { Fail "Bun was not found after install. Open a new terminal and run this installer again." }

if (Test-Path (Join-Path $InstallDir ".git")) {
  Write-Host "Updating Beuden in $InstallDir ..."
  git -C $InstallDir pull --ff-only
  if ($LASTEXITCODE -ne 0) { Fail "git pull failed." }
} elseif ((Test-Path $InstallDir) -and (Get-ChildItem -Force $InstallDir | Select-Object -First 1)) {
  Fail "$InstallDir exists and is not a Beuden checkout. Move it, or set BEUDEN_DIR to another folder."
} else {
  Write-Host "Downloading Beuden into $InstallDir ..."
  git clone --depth 1 $RepoUrl $InstallDir
  if ($LASTEXITCODE -ne 0) { Fail "git clone failed." }
}

Write-Host "Installing dependencies ..."
Push-Location $InstallDir
try {
  & $BunExe install --backend=copyfile
  if ($LASTEXITCODE -ne 0) {
    Write-Host "Dependency install failed. Retrying once..."
    & $BunExe install --backend=copyfile
    if ($LASTEXITCODE -ne 0) { Fail "bun install failed. Open $InstallDir and run: bun install --backend=copyfile" }
  }
} finally {
  Pop-Location
}

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$entry = Join-Path $InstallDir "packages\cli\src\index.ts"

$cmdText = @"
@echo off
"$BunExe" "$entry" %*
"@
Set-Content -Path (Join-Path $BinDir "bdn.cmd") -Value $cmdText -Encoding ASCII

$bunSh = $BunExe -replace '\\', '/'
$entrySh = $entry -replace '\\', '/'
$shText = @"
#!/bin/sh
exec "$bunSh" "$entrySh" "`$@"
"@
Set-Content -Path (Join-Path $BinDir "bdn") -Value $shText -Encoding ASCII

if ($BinDir -eq $DefaultBinDir) {
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not $userPath) { $userPath = "" }
  if ($userPath -notlike "*$BinDir*") {
    [Environment]::SetEnvironmentVariable("Path", ($userPath.TrimEnd(';') + ";" + $BinDir).TrimStart(';'), "User")
    Write-Host "Added $BinDir to your PATH. Open a new terminal to use bdn."
  }
} else {
  Write-Host "Add $BinDir to your PATH to run bdn from any terminal."
}
if ($env:Path -notlike "*$BinDir*") { $env:Path = "$BinDir;$env:Path" }

Write-Host ""
Write-Host "Beuden is installed."
& $BunExe $entry --version
Write-Host ""
Write-Host "Next steps:"
Write-Host "  bdn settings set replicate_token r8_...   (or set REPLICATE_API_TOKEN)"
Write-Host "  bdn --help"
Write-Host "  bdn ui"
Write-Host ""
Write-Host "Run this installer again to update Beuden."
