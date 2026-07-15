# Keling Drama Web - start api-proxy + frontend (single port)
# PowerShell 5.1 compatible (ASCII messages)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

Write-Host "========================================" -ForegroundColor Cyan
Write-Host " Keling Drama Web Debug" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan

if (-not (Test-Path "config.yaml")) {
    Write-Host "ERROR: config.yaml not found" -ForegroundColor Red
    exit 1
}

# Resolve Python: prefer py -3.10, then py, then python
$Py = $null
$PyArgs = @()

if (Get-Command py -ErrorAction SilentlyContinue) {
    & py -3.10 --version 2>$null
    if ($LASTEXITCODE -eq 0) {
        $Py = "py"
        $PyArgs = @("-3.10")
    } else {
        & py --version 2>$null
        if ($LASTEXITCODE -eq 0) {
            $Py = "py"
            $PyArgs = @()
        }
    }
}

if (-not $Py -and (Get-Command python -ErrorAction SilentlyContinue)) {
    $Py = "python"
    $PyArgs = @()
}

if (-not $Py) {
    Write-Host "ERROR: Python 3.10+ not found (try: py -3.10 --version)" -ForegroundColor Red
    exit 1
}

Write-Host ("Using: " + $Py + " " + ($PyArgs -join " "))

Write-Host "Installing api-proxy dependencies..."
& $Py @PyArgs -m pip install -r api-proxy/requirements.txt -q
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: pip install failed" -ForegroundColor Red
    exit 1
}

$port = 8080
$match = Select-String -Path "config.yaml" -Pattern "port:\s*(\d+)" | Select-Object -First 1
if ($match -and $match.Matches.Groups[1].Success) {
    $port = $match.Matches.Groups[1].Value
}

# Stop stale api-proxy still bound to the port (code changes need a restart)
try {
    $pids = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique
    foreach ($procId in $pids) {
        if ($procId -and $procId -ne 0) {
            Write-Host ("Stopping old process on port " + $port + " (PID " + $procId + ")") -ForegroundColor Yellow
            Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        }
    }
    if ($pids) { Start-Sleep -Seconds 1 }
} catch {
    # Non-fatal: port may already be free
}

Write-Host ""
Write-Host ("Open browser: http://127.0.0.1:" + $port) -ForegroundColor Green
Write-Host "Press Ctrl+C to stop" -ForegroundColor Yellow
Write-Host ""

& $Py @PyArgs api-proxy/main.py
