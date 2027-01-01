param(
    [string]$GameDir = ""
)

$ErrorActionPreference = "Stop"
$packageRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-Administrator)) {
    $arguments = @(
        "-NoProfile",
        "-ExecutionPolicy", "Bypass",
        "-File", "`"$PSCommandPath`""
    )
    if ($GameDir) {
        $arguments += @("-GameDir", "`"$GameDir`"")
    }
    $process = Start-Process -FilePath "powershell.exe" -Verb RunAs -ArgumentList $arguments -PassThru
    $process.WaitForExit()
    exit $process.ExitCode
}

function Find-SteamLibraries {
    $libraries = [System.Collections.Generic.List[string]]::new()
    $steam = Get-ItemProperty "HKCU:\Software\Valve\Steam" -ErrorAction SilentlyContinue
    if ($steam.SteamPath) {
        $libraries.Add($steam.SteamPath)
        $vdf = Join-Path $steam.SteamPath "steamapps\libraryfolders.vdf"
        if (Test-Path -LiteralPath $vdf -PathType Leaf) {
            foreach ($match in (Select-String -LiteralPath $vdf -Pattern '"path"\s+"([^"]+)"')) {
                if ($match.Matches.Count -gt 0) {
                    $path = $match.Matches[0].Groups[1].Value.Replace("\\", "\")
                    if ($path -and -not $libraries.Contains($path)) {
                        $libraries.Add($path)
                    }
                }
            }
        }
    }
    return $libraries
}

function Find-DirtTown([string]$Requested) {
    if ($Requested) {
        $resolved = [System.IO.Path]::GetFullPath($Requested)
        if (Test-Path -LiteralPath (Join-Path $resolved "dirttown.exe") -PathType Leaf) {
            return $resolved
        }
        throw "dirttown.exe was not found in $resolved"
    }

    foreach ($library in (Find-SteamLibraries)) {
        $candidate = Join-Path $library "steamapps\common\Dirt Town"
        if (Test-Path -LiteralPath (Join-Path $candidate "dirttown.exe") -PathType Leaf) {
            return [System.IO.Path]::GetFullPath($candidate)
        }
    }
    return ""
}

$game = Find-DirtTown $GameDir
if (-not $game) {
    Write-Host "Dirt Town was not found in your Steam libraries." -ForegroundColor Yellow
    $entered = Read-Host "Paste the folder containing dirttown.exe"
    $game = Find-DirtTown $entered
}

if (Get-Process -Name "dirttown" -ErrorAction SilentlyContinue) {
    throw "Close Dirt Town before installing Dirt Map. No files were changed."
}

$payloadMod = Join-Path $packageRoot "payload\mods\dirt_map_bridge"
$loaderSource = Join-Path $packageRoot "version.dll"
if (-not (Test-Path -LiteralPath (Join-Path $payloadMod "mod.toml") -PathType Leaf)) {
    throw "The installer payload is incomplete: bridge mod is missing."
}
if (-not (Test-Path -LiteralPath $loaderSource -PathType Leaf)) {
    throw "The installer payload is incomplete: Mod Loader version.dll is missing."
}

$modsDir = Join-Path $game "mods"
$destinationMod = Join-Path $modsDir "dirt_map_bridge"
$installRecordDir = Join-Path $game "DirtMapInstall"
$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupDir = Join-Path $installRecordDir "backup-$timestamp"
$loaderDestination = Join-Path $game "version.dll"
$hadLoader = Test-Path -LiteralPath $loaderDestination -PathType Leaf

New-Item -ItemType Directory -Force -Path $modsDir | Out-Null
New-Item -ItemType Directory -Force -Path $installRecordDir | Out-Null
if ($hadLoader) {
    New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
    Copy-Item -LiteralPath $loaderDestination -Destination (Join-Path $backupDir "version.dll") -Force
}

if (Test-Path -LiteralPath $destinationMod) {
    Remove-Item -LiteralPath $destinationMod -Recurse -Force
}
Copy-Item -LiteralPath $payloadMod -Destination $destinationMod -Recurse -Force
Copy-Item -LiteralPath $loaderSource -Destination $loaderDestination -Force
Copy-Item -LiteralPath (Join-Path $packageRoot "Uninstall-DirtMap.ps1") -Destination $installRecordDir -Force

$record = [ordered]@{
    product = "Dirt Map"
    version = "0.5.1"
    gameDirectory = $game
    modDirectory = $destinationMod
    loaderPath = $loaderDestination
    loaderBackup = if ($hadLoader) { Join-Path $backupDir "version.dll" } else { $null }
    installedAt = (Get-Date).ToString("o")
}
$record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $installRecordDir "install.json") -Encoding UTF8

Write-Host ""
Write-Host "Dirt Map installed." -ForegroundColor Green
Write-Host "  Game: $game"
Write-Host "  Mod:  $destinationMod"
Write-Host ""
Write-Host "Start Dirt Town normally. Dirt Map will open its page automatically."
Write-Host "No server command or browser shortcut is needed."
Write-Host ""
Read-Host "Press Enter to close"
