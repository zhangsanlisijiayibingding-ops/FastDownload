[CmdletBinding()]
param([string]$InstallDir = '')

$ErrorActionPreference = 'Stop'
$regPath = 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.fastdownload.bridge.dev'
if (Test-Path -LiteralPath $regPath) { Remove-Item -LiteralPath $regPath -Recurse -Force }
if ($InstallDir) {
    $manifestPath = Join-Path ([IO.Path]::GetFullPath($InstallDir)) 'native-host\com.fastdownload.bridge.dev.json'
    if (Test-Path -LiteralPath $manifestPath) { Remove-Item -LiteralPath $manifestPath -Force }
}
Write-Output 'DEV_HOST_UNREGISTERED'
