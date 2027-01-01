$ErrorActionPreference = "Stop"

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-Administrator)) {
    $arguments = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"")
    $process = Start-Process -FilePath "powershell.exe" -Verb RunAs -ArgumentList $arguments -PassThru
    $process.WaitForExit()
    exit $process.ExitCode
}

$installDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$recordPath = Join-Path $installDir "install.json"
if (-not (Test-Path -LiteralPath $recordPath -PathType Leaf)) {
    throw "Dirt Map install record was not found at $recordPath"
}
$record = Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json

if (Get-Process -Name "dirttown" -ErrorAction SilentlyContinue) {
    throw "Close Dirt Town before uninstalling Dirt Map."
}

if (Test-Path -LiteralPath $record.modDirectory) {
    Remove-Item -LiteralPath $record.modDirectory -Recurse -Force
}

if ($record.loaderBackup -and (Test-Path -LiteralPath $record.loaderBackup -PathType Leaf)) {
    Copy-Item -LiteralPath $record.loaderBackup -Destination $record.loaderPath -Force
} elseif (Test-Path -LiteralPath $record.loaderPath -PathType Leaf) {
    Remove-Item -LiteralPath $record.loaderPath -Force
}

$safeRoot = [System.IO.Path]::GetFullPath($record.gameDirectory)
$safeInstallDir = [System.IO.Path]::GetFullPath($installDir)
if ($safeInstallDir.StartsWith($safeRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
    Remove-Item -LiteralPath $safeInstallDir -Recurse -Force
} else {
    throw "Install record points outside the recorded game folder. Remove only $safeInstallDir manually."
}

Write-Host "Dirt Map was removed from Dirt Town." -ForegroundColor Green
Read-Host "Press Enter to close"
