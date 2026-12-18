$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\scripts\service-config.ps1')
function Expect-WdbFailure($Action,$Pattern){
    try {& $Action} catch {if($_.Exception.Message -match $Pattern){return};throw}
    throw "Expected failure matching $Pattern"
}
$dir=Join-Path ([IO.Path]::GetTempPath()) ('wdb-ports-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dir | Out-Null
$busy=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$other=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
try {
    $busy.Start()
    $other.Start()
    $port=$busy.LocalEndpoint.Port
    $free=$other.LocalEndpoint.Port
    $other.Stop()
    $file=Join-Path $dir 'installation.json'
    $base=@{InstallDirectory=$dir;DataDirectory=$dir}
    foreach($role in @('server','helper')){
        $ports=@{port=$port;helperPort=$free;listenAddress='127.0.0.1'}
        if($role -eq 'helper'){$ports.port=$free;$ports.helperPort=$port}
        $ports | ConvertTo-Json | Set-Content -LiteralPath $file -Encoding UTF8
        $saved=Get-WdbInstallEndpoints -DataDirectory $dir -Port 18766 -HelperPort 18767
        Expect-WdbFailure {Assert-WdbPorts @base @saved -AllowInstalled} "$role TCP port $port .*PID $PID"
    }
    $busy.Stop()
    Assert-WdbPorts @base @saved
    $conflict=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,$port)
    try {
        $conflict.Start()
        Expect-WdbFailure {Assert-WdbPorts @base @saved} "helper TCP port $port"
    } finally {$conflict.Stop()}
    foreach($bad in @('{','{}','{"port":1024,"helperPort":1024,"listenAddress":"127.0.0.1"}','{"port":65536,"helperPort":1024,"listenAddress":"127.0.0.1"}')){
        [IO.File]::WriteAllText($file,$bad)
        Expect-WdbFailure {Get-WdbInstallEndpoints -DataDirectory $dir} 'Invalid'
    }
    Assert-WdbPersistentData $dir
    [IO.File]::WriteAllText((Join-Path $dir 'clients.json'),'{')
    Expect-WdbFailure {Assert-WdbPersistentData $dir} 'clients.json'
    [IO.File]::WriteAllText((Join-Path $dir 'clients.json'),'[]')
    Expect-WdbFailure {Assert-WdbPersistentData $dir} 'TLS'
    foreach($name in @('tls.pfx','tls-password','fingerprint')){
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot ("..\.runtime\server\"+$name)) -Destination $dir
    }
    Assert-WdbPersistentData $dir
    [IO.File]::WriteAllText((Join-Path $dir 'fingerprint'),'invalid')
    Expect-WdbFailure {Assert-WdbPersistentData $dir} 'TLS identity'
    Write-Output 'PASS: occupied, released, reoccupied, invalid and persisted ports; trust files'
} finally {
    $busy.Stop()
    $other.Stop()
    if((Split-Path $dir -Leaf) -match '^wdb-ports-[a-f0-9]{32}$' -and (Split-Path $dir -Parent) -eq [IO.Path]::GetTempPath().TrimEnd('\')){
        Remove-Item -LiteralPath $dir -Recurse -Force
    }
}
