[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$InstallDir,
    [string]$DevHostExe = '',
    [string]$ExtensionId = ''
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$keyInfo = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'dev-extension-key.json') | ConvertFrom-Json
if (-not $ExtensionId) { $ExtensionId = $keyInfo.extensionId }
if ($ExtensionId -notmatch '^[a-p]{32}$') { throw 'Dev extension ID 必须是 32 位 a-p 字符。' }
$root = [IO.Path]::GetFullPath($InstallDir)
if (-not $DevHostExe) { $DevHostExe = Join-Path $repo 'native\dist\FastDownload.NativeHost.Dev.exe' }
$DevHostExe = [IO.Path]::GetFullPath($DevHostExe)
if (-not (Test-Path -LiteralPath $DevHostExe)) { throw "找不到开发用 Native Host：$DevHostExe" }
$hostDir = Join-Path $root 'native-host'
New-Item -ItemType Directory -Force -Path $hostDir | Out-Null
$manifestPath = Join-Path $hostDir 'com.fastdownload.bridge.dev.json'
$manifest = [ordered]@{
    name = 'com.fastdownload.bridge.dev'
    description = 'FastDownload developer-only native bridge (DO NOT SHIP)'
    path = $DevHostExe
    type = 'stdio'
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 5) + "`n", [Text.UTF8Encoding]::new($false))
$regPath = 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.fastdownload.bridge.dev'
New-Item -Path $regPath -Force | Out-Null
Set-Item -LiteralPath $regPath -Value $manifestPath
Write-Output "DEV_HOST_REGISTERED=$regPath -> $manifestPath"
Write-Output "DEV_HOST_ALLOWED_ORIGIN=chrome-extension://$ExtensionId/"
