$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$stage = Join-Path $projectRoot "release\dirt_map_bridge"
$archive = Join-Path $projectRoot "release\dirt-map-live-loader.zip"

if (-not (Test-Path -LiteralPath $stage -PathType Container)) {
    throw "Run npm run stage:mod before packaging."
}

if (Test-Path -LiteralPath $archive -PathType Leaf) {
    Remove-Item -LiteralPath $archive
}

Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $archive -CompressionLevel Optimal
Write-Output "Packaged $archive"
