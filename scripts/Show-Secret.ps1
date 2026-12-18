#requires -Version 7.6
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Aria2Common.ps1')

$Root = Split-Path -Parent $PSScriptRoot
$secret = Get-FastDownloadSecret -Root $Root
Set-Clipboard -Value $secret
Write-Output 'The FastDownload RPC secret has been copied to the clipboard. It is intentionally not printed.'
Write-Output 'Paste it into the extension Settings page, then clear the clipboard if you no longer need it.'
