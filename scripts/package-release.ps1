param(
    [string]$LoaderVersion = "4.1.9",
    [string]$LoaderSha256 = "2A9ADD408E30DD55A4C67322DBCE42AC1CE6375F7C6A8B9A1211AE91E71BDD93"
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$modStage = Join-Path $projectRoot "release\dirt_map_bridge\mods\dirt_map_bridge"
$cacheDir = Join-Path $projectRoot ".cache\loader-$LoaderVersion"
$loaderZip = Join-Path $cacheDir "DirtTownModLoader_$LoaderVersion.zip"
$loaderExtract = Join-Path $cacheDir "extracted"
$releaseRoot = Join-Path $projectRoot "release\DirtMap-Launcher-Bundle"
$payloadMod = Join-Path $releaseRoot "payload\mods\dirt_map_bridge"
$archive = Join-Path $projectRoot "release\DirtMap-Launcher-Bundle.zip"

if (-not (Test-Path -LiteralPath (Join-Path $modStage "mod.toml") -PathType Leaf)) {
    throw "Run npm run stage:mod before packaging the release."
}

New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
if (-not (Test-Path -LiteralPath $loaderZip -PathType Leaf)) {
    $url = "https://github.com/veilednet/DirtTownModLoader/releases/download/v$LoaderVersion/DirtTownModLoader_$LoaderVersion.zip"
    Write-Output "Downloading Mod Loader $LoaderVersion"
    Invoke-WebRequest -Uri $url -OutFile $loaderZip
}

$stream = [System.IO.File]::OpenRead($loaderZip)
try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $actualHash = ([System.BitConverter]::ToString($sha.ComputeHash($stream))).Replace("-", "")
    } finally {
        $sha.Dispose()
    }
} finally {
    $stream.Dispose()
}
if ($actualHash -ne $LoaderSha256) {
    Remove-Item -LiteralPath $loaderZip -Force
    throw "Mod Loader SHA-256 mismatch. Expected $LoaderSha256, got $actualHash."
}

if (Test-Path -LiteralPath $loaderExtract) {
    Remove-Item -LiteralPath $loaderExtract -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $loaderExtract | Out-Null
& tar.exe -xf $loaderZip -C $loaderExtract
if ($LASTEXITCODE -ne 0) {
    throw "Could not extract the Mod Loader archive."
}
if (-not (Test-Path -LiteralPath (Join-Path $loaderExtract "version.dll") -PathType Leaf)) {
    throw "The downloaded Mod Loader archive does not contain version.dll."
}

if (Test-Path -LiteralPath $releaseRoot) {
    Remove-Item -LiteralPath $releaseRoot -Recurse -Force
}
New-Item -ItemType Directory -Force -Path (Join-Path $payloadMod "..") | Out-Null

foreach ($file in @(
    "Install.cmd",
    "Install-DirtMap.ps1",
    "Uninstall-DirtMap.ps1",
    "RELEASE-README.txt"
)) {
    Copy-Item -LiteralPath (Join-Path $projectRoot "installer\$file") -Destination $releaseRoot -Force
}
Copy-Item -LiteralPath (Join-Path $loaderExtract "version.dll") -Destination (Join-Path $releaseRoot "version.dll") -Force
$loaderLicense = Join-Path $loaderExtract "licenses\Dirt Town Mod Loader.txt"
if (Test-Path -LiteralPath $loaderLicense -PathType Leaf) {
    Copy-Item -LiteralPath $loaderLicense -Destination (Join-Path $releaseRoot "LICENSE-DirtTownModLoader.txt") -Force
}
Copy-Item -LiteralPath $modStage -Destination $payloadMod -Recurse -Force

if (Test-Path -LiteralPath $archive -PathType Leaf) {
    Remove-Item -LiteralPath $archive -Force
}
Compress-Archive -Path (Join-Path $releaseRoot "*") -DestinationPath $archive -CompressionLevel Optimal
Write-Output "Packaged self-installing release at $archive"
