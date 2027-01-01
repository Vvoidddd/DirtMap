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
$setupRoot = Join-Path $projectRoot "native\dirt_map_setup"
$assets = Join-Path $setupRoot "assets"
$payloadRoot = Join-Path $setupRoot "payload-root"
$payloadZip = Join-Path $setupRoot "payload.zip"

if (-not (Test-Path -LiteralPath (Join-Path $modStage "mod.toml") -PathType Leaf)) {
    throw "Run npm run stage:mod before preparing the installer."
}

function Get-Sha256([string]$Path) {
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            return ([System.BitConverter]::ToString($sha.ComputeHash($stream))).Replace("-", "")
        } finally {
            $sha.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
if (-not (Test-Path -LiteralPath $loaderZip -PathType Leaf)) {
    $url = "https://github.com/veilednet/DirtTownModLoader/releases/download/v$LoaderVersion/DirtTownModLoader_$LoaderVersion.zip"
    Write-Output "Downloading Mod Loader $LoaderVersion"
    Invoke-WebRequest -Uri $url -OutFile $loaderZip
}
$actualHash = Get-Sha256 $loaderZip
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

New-Item -ItemType Directory -Force -Path $assets | Out-Null
$fontDownloads = @{
    "BarlowCondensed-SemiBold.ttf" = "https://raw.githubusercontent.com/google/fonts/main/ofl/barlowcondensed/BarlowCondensed-SemiBold.ttf"
    "IBMPlexSans.ttf" = "https://raw.githubusercontent.com/google/fonts/main/ofl/ibmplexsans/IBMPlexSans%5Bwdth%2Cwght%5D.ttf"
}
foreach ($font in $fontDownloads.GetEnumerator()) {
    $destination = Join-Path $assets $font.Key
    if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) {
        Invoke-WebRequest -Uri $font.Value -OutFile $destination
    }
}

Add-Type -AssemblyName System.Drawing
$bitmap = [System.Drawing.Bitmap]::new(256, 256)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.Clear([System.Drawing.ColorTranslator]::FromHtml("#f2a93b"))
$crossing = [System.Drawing.PointF[]]@(
    [System.Drawing.PointF]::new(52, 174),
    [System.Drawing.PointF]::new(98, 66),
    [System.Drawing.PointF]::new(136, 66),
    [System.Drawing.PointF]::new(165, 139),
    [System.Drawing.PointF]::new(188, 105),
    [System.Drawing.PointF]::new(224, 105),
    [System.Drawing.PointF]::new(181, 190),
    [System.Drawing.PointF]::new(150, 190),
    [System.Drawing.PointF]::new(119, 116),
    [System.Drawing.PointF]::new(93, 174)
)
$graphics.FillPolygon([System.Drawing.Brushes]::Black, $crossing)
$cut = [System.Drawing.PointF[]]@(
    [System.Drawing.PointF]::new(203, 151),
    [System.Drawing.PointF]::new(236, 151),
    [System.Drawing.PointF]::new(220, 184)
)
$graphics.FillPolygon([System.Drawing.SolidBrush]::new([System.Drawing.ColorTranslator]::FromHtml("#171b17")), $cut)
$graphics.Dispose()
$pngPath = Join-Path $assets "installer-preview.png"
$bitmap.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
$icon = [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
$iconStream = [System.IO.File]::Create((Join-Path $assets "installer.ico"))
try {
    $icon.Save($iconStream)
} finally {
    $iconStream.Dispose()
    $icon.Dispose()
    $bitmap.Dispose()
}

if (Test-Path -LiteralPath $payloadRoot) {
    Remove-Item -LiteralPath $payloadRoot -Recurse -Force
}
New-Item -ItemType Directory -Force -Path (Join-Path $payloadRoot "mods") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $payloadRoot "licenses") | Out-Null
Copy-Item -LiteralPath (Join-Path $loaderExtract "version.dll") -Destination (Join-Path $payloadRoot "version.dll")
Copy-Item -LiteralPath $modStage -Destination (Join-Path $payloadRoot "mods\dirt_map_bridge") -Recurse
$loaderLicense = Join-Path $loaderExtract "licenses\Dirt Town Mod Loader.txt"
if (Test-Path -LiteralPath $loaderLicense -PathType Leaf) {
    Copy-Item -LiteralPath $loaderLicense -Destination (Join-Path $payloadRoot "licenses\Dirt Town Mod Loader.txt")
}
foreach ($licenseUrl in @(
    "https://raw.githubusercontent.com/google/fonts/main/ofl/barlowcondensed/OFL.txt",
    "https://raw.githubusercontent.com/google/fonts/main/ofl/ibmplexsans/OFL.txt"
)) {
    $name = if ($licenseUrl -match "barlow") { "Barlow Condensed OFL.txt" } else { "IBM Plex Sans OFL.txt" }
    Invoke-WebRequest -Uri $licenseUrl -OutFile (Join-Path $payloadRoot "licenses\$name")
}

if (Test-Path -LiteralPath $payloadZip -PathType Leaf) {
    Remove-Item -LiteralPath $payloadZip -Force
}
Compress-Archive -Path (Join-Path $payloadRoot "*") -DestinationPath $payloadZip -CompressionLevel Optimal
Write-Output "Prepared embedded installer payload at $payloadZip"
