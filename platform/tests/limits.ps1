#Requires -Version 5.1
<#
.SYNOPSIS
Check GameDock job lifetime and membership with two throwaway game servers
on ephemeral loopback ports and a real Rust gateway.
#>
[CmdletBinding()]
param(
    [string] $PokerPath = $env:POKERLAB_BIN,
    [string] $GuanDanPath = $env:GUANDANLAB_BIN,
    [string] $DockPath = $env:GAMEDOCK_BIN
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $DockPath) { $DockPath = (Get-Command gamedock.exe -CommandType Application | Select-Object -First 1).Source }
$limit = Join-Path (Split-Path -Parent $PSScriptRoot) 'Limit-GameDock.ps1'
$instance = 'Test_' + [guid]::NewGuid().ToString('N')
$temporary = Join-Path ([IO.Path]::GetTempPath()) $instance
$children = [Collections.Generic.List[Diagnostics.Process]]::new()

function Start-GameDockTestService([string]$Path, [string]$Arguments) {
    $info = [Diagnostics.ProcessStartInfo]::new($Path, $Arguments)
    $info.WorkingDirectory = $temporary
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WindowStyle = 'Hidden'
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($key in @($info.EnvironmentVariables.Keys)) {
        if ($key -match '^(POKERLAB_|GUANDANLAB_|GAMEDOCK_)') {
            $info.EnvironmentVariables.Remove($key)
        }
    }
    $children.Add([Diagnostics.Process]::Start($info))
}

function Assert-GameDockLimitFailure([scriptblock]$Attempt) {
    try { $null = & $Attempt }
    catch { return }
    throw 'A rejected test case unexpectedly succeeded.'
}

function Assert-GameDockLimitReport($Report, [int]$Added) {
    $rate = [Math]::Min(10000.0, [Math]::Floor(60000.0 / $Report.LogicalProcessors))
    if (-not $Report.Verified -or $Report.Assigned -ne $Added -or $Report.KillOnClose -or
        $Report.ActiveProcesses -ne 3 -or $Report.MemoryLimitBytes -ne 8GB -or
        $Report.CpuRate -ne $rate -or ($Report.ProcessIds -join ',') -ne ($targets.Id -join ',')) {
        throw "Incorrect job report: $($Report | ConvertTo-Json -Compress)"
    }
}

foreach ($file in @($PokerPath, $GuanDanPath, $DockPath)) {
    if (-not $file -or -not (Test-Path -LiteralPath $file -PathType Leaf)) {
        throw 'Supply the PokerLab, GuanDanLab and GameDock executable paths.'
    }
}
$null = New-Item -ItemType Directory -Path $temporary
try {
    $credential = [guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText((Join-Path $temporary 'gateway.key'), $credential + [guid]::NewGuid().ToString('N'))
    [IO.File]::WriteAllLines((Join-Path $temporary 'owner.txt'), @('Username: owner', "Password: $credential", "Key: $credential"))
    $poker = Join-Path $temporary 'pokerlab.exe'
    $guandan = Join-Path $temporary 'guandanlab.exe'
    Copy-Item -LiteralPath $PokerPath -Destination $poker
    Copy-Item -LiteralPath $GuanDanPath -Destination $guandan
    Start-GameDockTestService $poker '--bind 127.0.0.1:0'
    Start-GameDockTestService $guandan '--bind 127.0.0.1:0'
    Start-GameDockTestService $DockPath '--private . --domain games.test --port 0 --import-players .'
    $ready = $children[2].StandardOutput.ReadLineAsync()
    if (-not $ready.Wait(15000) -or $ready.Result -notmatch '^GameDock listening on 127\.0\.0\.1:\d+$') {
        throw 'Gateway failed to start within the test deadline.'
    }
    foreach ($child in $children) {
        if ($child.HasExited) { throw "Test service exited early: $($child.StandardError.ReadToEnd())" }
    }
    $targets = $children.ToArray()
    Assert-GameDockLimitFailure { & $limit -Processes $targets -Instance $instance -VerifyOnly }
    Assert-GameDockLimitFailure { & $limit -Processes $targets[0, 1] -Instance $instance }
    Assert-GameDockLimitFailure { & $limit -Processes $targets[0, 1, 1] -Instance $instance }
    Assert-GameDockLimitFailure { & $limit -Processes $targets -Instance 'wrong\name' }

    # The installer runs in a different PowerShell process and exits before
    # verification. Resolve only our three PIDs and check their start times.
    $identity = @($targets | ForEach-Object { "$($_.Id)/$($_.StartTime.ToFileTimeUtc())" })
    $installer = Start-Job -ScriptBlock {
        param($File, $Instance, $Identity)
        $ErrorActionPreference = 'Stop'
        $targets = foreach ($key in $Identity) {
            $processId, $started = $key.Split('/')
            $item = Get-Process -Id ([int]$processId)
            if ($item.StartTime.ToFileTimeUtc() -ne [long]$started) { throw 'Unexpected test service identity.' }
            $item
        }
        & $File -Processes $targets -Instance $Instance
    } -ArgumentList $limit, $instance, $identity
    try {
        if (-not (Wait-Job -Job $installer -Timeout 30)) { throw 'Installer timed out.' }
        $initial = Receive-Job -Job $installer -ErrorAction Stop
    } finally {
        Remove-Job -Job $installer -Force
    }
    Assert-GameDockLimitReport $initial 3
    if (-not $initial.Created) { throw 'Test job was not new.' }
    $verified = & $limit -Processes $targets -Instance $instance -VerifyOnly
    Assert-GameDockLimitReport $verified 0
    $again = & $limit -Processes $targets -Instance $instance
    Assert-GameDockLimitReport $again 0
    if ($again.Created) { throw 'Repeated application created a second job.' }
    foreach ($child in $children) {
        if ($child.HasExited) { throw 'A service exited with the installer.' }
    }
    # A replacement gateway must be rejected in read-only mode. Reapplying
    # after a restart attaches that gateway and leaves the game jobs alone.
    Start-GameDockTestService $DockPath '--private . --domain games.test --port 0 --import-players .'
    Assert-GameDockLimitFailure { & $limit -Processes @($children[0], $children[2], $children[3]) -Instance $instance }
    $children[2].Kill()
    if (-not $children[2].WaitForExit(5000)) { throw 'Test gateway did not stop.' }
    Assert-GameDockLimitFailure { & $limit -Processes $targets -Instance $instance }
    $targets = @($children[0], $children[1], $children[3])
    Assert-GameDockLimitFailure { & $limit -Processes $targets -Instance $instance -VerifyOnly }
    $updated = & $limit -Processes $targets -Instance $instance
    Assert-GameDockLimitReport $updated 1
    if ($updated.Created) { throw 'Restart created a different job.' }
    $verified = & $limit -Processes $targets -Instance $instance -VerifyOnly
    Assert-GameDockLimitReport $verified 0
    $verified | Select-Object Name, Verified, ActiveProcesses, LogicalProcessors, CpuRate,
        CpuPercent, CpuEquivalent, MemoryLimitBytes, KillOnClose
    Write-Output 'PASS aggregate limits, installer exit, readback, repeat application, gateway restart and invalid inputs.'
} finally {
    # Clean up only the processes and copies created above.
    foreach ($child in $children) {
        if (-not $child.HasExited) { $child.Kill(); $child.WaitForExit(5000) | Out-Null }
        $child.Dispose()
    }
    foreach ($name in 'owner.txt','gateway.key','accounts.db','accounts.db-shm','accounts.db-wal') {
        $generated = Join-Path $temporary $name
        if (Test-Path -LiteralPath $generated) { Remove-Item -LiteralPath $generated -Force }
    }
    foreach ($file in @($poker, $guandan)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
    }
    if (-not (Get-ChildItem -LiteralPath $temporary -Force)) { Remove-Item -LiteralPath $temporary }
}
