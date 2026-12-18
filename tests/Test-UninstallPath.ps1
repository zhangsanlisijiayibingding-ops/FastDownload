#requires -Version 7.0
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\Aria2Common.ps1')

$results = [System.Collections.Generic.List[object]]::new()

function Add-Result {
    param([string]$Name, [bool]$Passed, [string]$Detail = '')
    $results.Add([pscustomobject]@{ Test = $Name; Result = $(if ($Passed) { 'PASS' } else { 'FAIL' }); Detail = $Detail })
    Write-Host ("[{0}] {1}{2}" -f $(if ($Passed) { 'PASS' } else { 'FAIL' }), $Name, $(if ($Detail) { " — $Detail" } else { '' }))
}

function Test-Accepted {
    param([string]$Root, [string]$LocalAppData)
    try {
        $resolved = Resolve-FastDownloadInstallRoot -Root $Root -LocalAppData $LocalAppData
        return $resolved
    }
    catch {
        return $null
    }
}

function Test-Rejected {
    param([string]$Root, [string]$LocalAppData)
    try {
        Resolve-FastDownloadInstallRoot -Root $Root -LocalAppData $LocalAppData | Out-Null
        return $false
    }
    catch {
        return $true
    }
}

$local = 'C:\Users\TestUser\AppData\Local'
$expected = 'C:\Users\TestUser\AppData\Local\FastDownload'

$resolved = Test-Accepted -Root $expected -LocalAppData $local
Add-Result 'Exact install root is accepted' ($resolved -eq $expected) $resolved

$resolved = Test-Accepted -Root ($expected + '\') -LocalAppData $local
Add-Result 'Trailing separator is normalized' ($resolved -eq $expected) $resolved

$resolved = Test-Accepted -Root 'C:\Users\TestUser\AppData\Local\FastDownload\extra\..' -LocalAppData $local
Add-Result 'Normalized parent traversal resolving to install root is accepted' ($resolved -eq $expected) $resolved

$resolved = Test-Accepted -Root 'c:\users\testuser\appdata\local\fastdownload' -LocalAppData $local
Add-Result 'Windows path comparison is case-insensitive' ($resolved -ne $null) $resolved

$rejects = @(
    @{ Name = 'Adjacent LocalFastDownload/FastDownload'; Path = 'C:\Users\TestUser\AppData\LocalFastDownload\FastDownload' },
    @{ Name = 'Sibling FastDownload-evil'; Path = 'C:\Users\TestUser\AppData\Local\FastDownload-evil' },
    @{ Name = 'Nested directory under install root'; Path = 'C:\Users\TestUser\AppData\Local\FastDownload\nested' },
    @{ Name = 'Parent traversal escaping install root'; Path = 'C:\Users\TestUser\AppData\Local\FastDownload\..\FastDownload2' },
    @{ Name = 'Same leaf in a different parent'; Path = 'C:\Users\TestUser\AppData\Local\Backup\FastDownload' },
    @{ Name = 'Relative path'; Path = 'FastDownload' },
    @{ Name = 'Empty path'; Path = '' }
)

foreach ($case in $rejects) {
    $ok = Test-Rejected -Root $case.Path -LocalAppData $local
    Add-Result ("Rejected: " + $case.Name) $ok $case.Path
}

$uninstallPath = Join-Path $PSScriptRoot '..\scripts\Uninstall-FastDownload.ps1'
$uninstallText = Get-Content -LiteralPath $uninstallPath -Raw
Add-Result 'Uninstaller no longer uses StartsWith prefix matching' (-not $uninstallText.Contains('.StartsWith(')) ''
Add-Result 'Uninstaller calls the exact install-root resolver' ($uninstallText.Contains('Resolve-FastDownloadInstallRoot')) ''
Add-Result 'Uninstaller retains SupportsShouldProcess' ($uninstallText.Contains('SupportsShouldProcess')) ''
Add-Result 'Uninstaller retains ShouldProcess gate' ($uninstallText.Contains('$PSCmdlet.ShouldProcess')) ''
Add-Result 'Uninstaller removes only the resolved root' ($uninstallText.Contains('Remove-Item -LiteralPath $resolvedRoot')) ''
Add-Result 'Uninstaller rejects reparse-point roots' ($uninstallText.Contains('ReparsePoint')) ''
$whatIfIndex = $uninstallText.IndexOf('$WhatIfPreference')
$stopIndex = $uninstallText.IndexOf('Stop-FastDownload.ps1')
Add-Result 'WhatIf guard precedes stop/backup/task side effects' ($whatIfIndex -ge 0 -and $stopIndex -gt $whatIfIndex) "whatIf=$whatIfIndex stop=$stopIndex"

$failed = @($results | Where-Object { $_.Result -eq 'FAIL' })
Write-Host ''
Write-Host ("Summary: {0} passed, {1} failed" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 }
