[CmdletBinding()]
param([string]$OutDir = '')

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not $OutDir) { $OutDir = Join-Path $repo 'dev-extension' }
$keyInfo = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'dev-extension-key.json') | ConvertFrom-Json
if (Test-Path -LiteralPath $OutDir) { Remove-Item -LiteralPath $OutDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
Copy-Item -Path (Join-Path $repo 'extension\*') -Destination $OutDir -Recurse -Force

$configPath = Join-Path $OutDir 'native-config.js'
$config = Get-Content -Raw -Encoding UTF8 -LiteralPath $configPath
$config = $config.Replace("com.fastdownload.bridge'", "com.fastdownload.bridge.dev'")
[IO.File]::WriteAllText($configPath, $config, [Text.UTF8Encoding]::new($false))

$manifestPath = Join-Path $OutDir 'manifest.json'
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestPath | ConvertFrom-Json
$manifest | Add-Member -NotePropertyName 'key' -NotePropertyValue $keyInfo.publicKey -Force
$manifest | Add-Member -NotePropertyName 'name' -NotePropertyValue 'FastDownloadDev' -Force
$json = $manifest | ConvertTo-Json -Depth 10
[IO.File]::WriteAllText($manifestPath, $json + "`n", [Text.UTF8Encoding]::new($false))
Write-Output "DEV_EXTENSION_DIR=$OutDir"
Write-Output "DEV_EXTENSION_ID=$($keyInfo.extensionId)"
Write-Output "DEV_NATIVE_HOST=com.fastdownload.bridge.dev"
