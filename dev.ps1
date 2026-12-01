<#
.SYNOPSIS
    Developer helper for the task-float window.

.DESCRIPTION
    The floating window is spawned by the Host half inside DSH, so there is no
    "start the project" step here - the project starts with DSH. This script
    wraps the operations around that window:

        status      is the window process alive, and for how long
        reload      kill the window process so the Host respawns it from the
                    code on disk (use it after editing companion.py, instead of
                    toggling the plugin in Settings)
        standalone  run the window on its own, outside DSH, redrawing whenever
                    .dev/state.ndjson is saved (fastest loop for visual work)
        test        run both unit-test suites

    ASCII only on purpose: Windows PowerShell 5.1 reads a .ps1 without a BOM as
    the ANSI code page, and a stray Chinese string turns into a parse error.

.EXAMPLE
    .\dev.ps1 reload
    .\dev.ps1 standalone
#>

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('status', 'reload', 'standalone', 'test')]
    [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$StateFile = Join-Path $Root '.dev\state.ndjson'

# ---- helpers -------------------------------------------------------------

function Get-FloatProcesses {
    Get-CimInstance Win32_Process -Filter "Name like '%python%'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like '*companion.py*' }
}

function Format-Age($since) {
    '{0:hh\:mm\:ss}' -f ((Get-Date) - $since)
}

function New-DemoState {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $demo = @{
        type  = 'state'
        tasks = @(
            @{ id = 'demo-done'; title = 'Just finished (ranked first)'; status = 'done'
               startedAt = $now - 132000; completedAt = $now - 3000; workspace = 'demo' }
            @{ id = 'demo-waiting'; title = 'Waiting for your answer'; status = 'waiting'
               startedAt = $now - 88000; completedAt = $null; workspace = 'demo' }
            @{ id = 'demo-running'; title = 'Still running'; status = 'running'
               startedAt = $now - 45000; completedAt = $null; workspace = 'demo' }
        )
    }
    return ($demo | ConvertTo-Json -Depth 5 -Compress)
}

# ---- actions -------------------------------------------------------------

function Show-Status {
    $procs = @(Get-FloatProcesses)
    if ($procs.Count -eq 0) {
        Write-Host 'Window is not running.' -ForegroundColor Yellow
        Write-Host '  The plugin is off, or the Host half did not load. To open it:'
        Write-Host '  sidebar More -> Show task float, or Settings -> Plugins -> Task float.'
        return
    }
    foreach ($p in $procs) {
        Write-Host ('running  PID {0}  started {1:HH:mm:ss}  age {2}' -f `
            $p.ProcessId, $p.CreationDate, (Format-Age $p.CreationDate)) -ForegroundColor Green
    }
}

function Invoke-Reload {
    $before = @(Get-FloatProcesses)
    if ($before.Count -eq 0) {
        Write-Host 'No window process to reload.' -ForegroundColor Yellow
        Write-Host '  If the plugin is off, turn it back on in Settings.'
        exit 1
    }

    $oldIds = @($before | ForEach-Object { $_.ProcessId })
    Write-Host ('stopping window process {0}; the Host respawns it from disk...' -f ($oldIds -join ', '))
    foreach ($processId in $oldIds) {
        Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
    }

    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 250
        $fresh = @(Get-FloatProcesses | Where-Object { $oldIds -notcontains $_.ProcessId })
        if ($fresh.Count -gt 0) {
            foreach ($p in $fresh) {
                Write-Host ('respawned  PID {0}  started {1:HH:mm:ss}' -f `
                    $p.ProcessId, $p.CreationDate) -ForegroundColor Green
            }
            return
        }
    }

    Write-Host 'No new process within 20s.' -ForegroundColor Red
    Write-Host '  Check the DSH log, or toggle the plugin off and on in Settings.'
    exit 1
}

function Invoke-Standalone {
    $dir = Split-Path -Parent $StateFile
    if (-not (Test-Path $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    if (-not (Test-Path $StateFile)) {
        # A BOM would break the first JSON line, so write UTF-8 without one.
        [System.IO.File]::WriteAllText(
            $StateFile, (New-DemoState) + "`n", [System.Text.UTF8Encoding]::new($false))
        Write-Host "wrote demo state: $StateFile"
    }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'python'
    $psi.Arguments = '"' + (Join-Path $Root 'companion.py') + '"'
    $psi.WorkingDirectory = $Root
    $psi.UseShellExecute = $false
    # Only stdin is piped: the child keeps our console for its own messages.
    $psi.RedirectStandardInput = $true
    $psi.EnvironmentVariables['PYTHONUTF8'] = '1'
    $psi.EnvironmentVariables['PYTHONIOENCODING'] = 'utf-8'

    try {
        $proc = [System.Diagnostics.Process]::Start($psi)
    } catch {
        Write-Host 'Could not start python (is it on PATH?).' -ForegroundColor Red
        exit 1
    }

    $stdin = $proc.StandardInput.BaseStream
    $send = {
        param($path)
        $text = Get-Content -LiteralPath $path -Raw -Encoding UTF8
        if (-not $text) { return }
        # Write UTF-8 bytes directly: the .NET writer would use the ANSI code page.
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($text.Trim() + "`n")
        $stdin.Write($bytes, 0, $bytes.Length)
        $stdin.Flush()
    }

    & $send $StateFile
    $last = (Get-Item $StateFile).LastWriteTimeUtc
    Write-Host 'window started standalone (next to the DSH one).' -ForegroundColor Cyan
    Write-Host "  edit $StateFile and save to redraw; Ctrl+C to stop."

    try {
        while (-not $proc.HasExited) {
            Start-Sleep -Milliseconds 250
            $stamp = (Get-Item $StateFile).LastWriteTimeUtc
            if ($stamp -ne $last) {
                $last = $stamp
                & $send $StateFile
            }
        }
        Write-Host 'window process exited.' -ForegroundColor Yellow
    } finally {
        if (-not $proc.HasExited) {
            try { $proc.Kill() } catch { }
        }
    }
}

function Invoke-Tests {
    Push-Location $Root
    try {
        Write-Host '-> node unit tests' -ForegroundColor Cyan
        & npm test
        if ($LASTEXITCODE -ne 0) { Write-Host 'node tests failed' -ForegroundColor Red; exit 1 }

        Write-Host '-> python unit tests' -ForegroundColor Cyan
        & python -m unittest discover -s test -p 'test_*.py'
        if ($LASTEXITCODE -ne 0) { Write-Host 'python tests failed' -ForegroundColor Red; exit 1 }

        Write-Host 'all green.' -ForegroundColor Green
    } finally {
        Pop-Location
    }
}

# ---- dispatch ------------------------------------------------------------

switch ($Action) {
    'status' { Show-Status }
    'reload' { Invoke-Reload }
    'standalone' { Invoke-Standalone }
    'test' { Invoke-Tests }
}
