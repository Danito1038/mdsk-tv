param(
    [int]$Port = 5080
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http
Add-Type -AssemblyName System.Web.Extensions

[System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12 -bor 12288
[System.Net.ServicePointManager]::DefaultConnectionLimit = 128
[System.Net.ServicePointManager]::Expect100Continue = $false

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$WwwRoot = Join-Path $Root "wwwroot"
$HandlersFile = Join-Path $Root "server-handlers.ps1"

$handler = New-Object System.Net.Http.HttpClientHandler
$handler.AllowAutoRedirect = $true
$handler.MaxAutomaticRedirections = 10
$handler.AutomaticDecompression = [System.Net.DecompressionMethods]::GZip -bor [System.Net.DecompressionMethods]::Deflate

$httpClient = New-Object System.Net.Http.HttpClient($handler)
$httpClient.Timeout = [System.Threading.Timeout]::InfiniteTimeSpan

$lanIp = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
    Where-Object {
        $_.OperationalStatus -eq 'Up' -and
        $_.NetworkInterfaceType -ne 'Loopback' -and
        $_.Description -notmatch 'VirtualBox|VMware|Hyper-V|vEthernet|TAP-|Tunnel|VPN'
    } |
    Sort-Object { if ($_.NetworkInterfaceType -eq 'Wireless80211') { 0 } else { 1 } } |
    ForEach-Object { $_.GetIPProperties().UnicastAddresses } |
    Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' -and -not $_.Address.ToString().StartsWith('169.254.') } |
    Select-Object -First 1 -ExpandProperty Address

$lanUrl = if ($lanIp) { "http://$($lanIp.ToString()):$Port" } else { "http://localhost:$Port" }

$listener = [System.Net.Sockets.TcpListener]::Create($Port)
$listener.Start()

$iss = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
$iss.Variables.Add((New-Object System.Management.Automation.Runspaces.SessionStateVariableEntry("WwwRoot", $WwwRoot, $null)))
$iss.Variables.Add((New-Object System.Management.Automation.Runspaces.SessionStateVariableEntry("HttpClient", $httpClient, $null)))
$iss.Variables.Add((New-Object System.Management.Automation.Runspaces.SessionStateVariableEntry("LanUrl", $lanUrl, $null)))
$iss.StartupScripts.Add($HandlersFile)

$pool = [runspacefactory]::CreateRunspacePool(4, 48, $iss, $Host)
$pool.Open()

Write-Host "MDSK TV Server prêt sur http://localhost:$Port" -ForegroundColor Green
Write-Host "Accès Téléphone / Tablette / TV (Wi-Fi) : $lanUrl" -ForegroundColor Cyan

try {
    while ($true) {
        $client = $listener.AcceptTcpClient()
        $client.NoDelay = $true
        $ps = [powershell]::Create()
        $ps.RunspacePool = $pool
        [void]$ps.AddCommand("Invoke-MdskClient").AddArgument($client)
        [void]$ps.BeginInvoke()
    }
} finally {
    $listener.Stop()
    $pool.Close()
}
