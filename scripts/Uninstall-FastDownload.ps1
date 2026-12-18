#requires -Version 7.6
[CmdletBinding(SupportsShouldProcess)]
param(
    [switch]$Force,
    [switch]$NoBackup
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Aria2Common.ps1')

$Root = Split-Path -Parent $PSScriptRoot
$TaskName = 'FastDownload aria2'
$localAppData = [System.IO.Path]::GetFullPath($env:LOCALAPPDATA)
$resolvedRoot = Resolve-FastDownloadInstallRoot -Root $Root -LocalAppData $localAppData
$rootItem = Get-Item -LiteralPath $resolvedRoot -Force -ErrorAction SilentlyContinue
if ($rootItem -and ($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
    throw "Refusing to uninstall a reparse-point installation root: $resolvedRoot"
}

if ($WhatIfPreference) {
    Write-Output "WhatIf: would stop FastDownload, remove scheduled task '$TaskName', back up config, and remove '$resolvedRoot'."
    return
}

Write-Output "FastDownload uninstall: $resolvedRoot"

if (Test-Path -LiteralPath (Join-Path $Root 'scripts\Stop-FastDownload.ps1')) {
    try {
        & (Join-Path $Root 'scripts\Stop-FastDownload.ps1') -Quiet | Out-Null
    }
    catch {
        Write-Warning "Stop reported: $($_.Exception.Message)"
    }
}

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Removed scheduled task: $TaskName"
}

if (-not $NoBackup -and (Test-Path -LiteralPath $Root)) {
    $backup = Join-Path $localAppData ("FastDownload-backup-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Path $backup -Force | Out-Null
    foreach ($rel in @('config\aria2.conf', 'config\secret.txt', 'install-manifest.json')) {
        $src = Join-Path $Root $rel
        if (Test-Path -LiteralPath $src) {
            $dst = Join-Path $backup $rel
            New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
            Copy-Item -LiteralPath $src -Destination $dst -Force
        }
    }
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & icacls.exe $backup /inheritance:r /grant:r "*${sid}:(OI)(CI)(F)" /T | Out-Null
    Write-Output "Config backup: $backup (ACL user-only; it contains the RPC secret, delete it if not needed)"
}

if ($PSCmdlet.ShouldProcess($resolvedRoot, 'Remove FastDownload installation directory')) {
    Remove-Item -LiteralPath $resolvedRoot -Recurse -Force
    Write-Output 'FastDownload installation directory removed.'
}

Write-Output 'Downloaded files in your Downloads folder were NOT deleted.'
Write-Output 'Remove the FastDownload extension manually from Chrome/Edge if it is still loaded.'
