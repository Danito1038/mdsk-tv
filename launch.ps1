param(
    [int]$Port = 5080,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Url = "http://localhost:$Port"
$ServerScript = Join-Path $Root "server.ps1"

$alreadyRunning = $false
try {
    $resp = Invoke-RestMethod -Uri "$Url/api/health" -TimeoutSec 1
    if ($resp.status -eq "ready") { $alreadyRunning = $true }
} catch { }

$proc = $null
if (-not $alreadyRunning) {
    Write-Host "Démarrage de MDSK TV sur $Url ..." -ForegroundColor Green
    $proc = Start-Process -FilePath "powershell.exe" `
        -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$ServerScript`" -Port $Port" `
        -WorkingDirectory $Root -PassThru -WindowStyle Hidden

    for ($i = 0; $i -lt 30; $i++) {
        try {
            $resp = Invoke-RestMethod -Uri "$Url/api/health" -TimeoutSec 1
            if ($resp.status -eq "ready") { break }
        } catch {
            Start-Sleep -Milliseconds 250
        }
    }
}

if (-not $NoBrowser) {
    $edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
    $chrome = "${env:ProgramFiles}\Google\Chrome\Application\chrome.exe"
    if (Test-Path $chrome) {
        Start-Process $chrome -ArgumentList "--app=$Url"
    } elseif (Test-Path $edge) {
        Start-Process $edge -ArgumentList "--app=$Url"
    } else {
        Start-Process $Url
    }
}

if ($proc) {
    Write-Host "MDSK TV est en ligne ($Url). Fermez cette fenêtre pour arrêter le serveur." -ForegroundColor Cyan
    Wait-Process -Id $proc.Id
}
