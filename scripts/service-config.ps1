function Assert-WdbPersistentData {
    param([string]$DataDirectory)
    # Never silently reset trust, pairing records or LAN scope during repair.
    $clients=Join-Path $DataDirectory 'clients.json'
    if(Test-Path -LiteralPath $clients){
        try {
            $text=[IO.File]::ReadAllText($clients).Trim()
            if(!$text.StartsWith('[') -or !$text.EndsWith(']')){throw 'Expected array'}
            $null=$text | ConvertFrom-Json
        } catch {throw 'Invalid WDB clients.json. Restore the pairing database from backup before retrying.'}
    }
    $tls=@('tls.pfx','tls-password','fingerprint' | Where-Object {Test-Path -LiteralPath (Join-Path $DataDirectory $_) -PathType Leaf})
    if(($tls.Count -gt 0 -or (Test-Path -LiteralPath $clients)) -and $tls.Count -ne 3){
        throw 'Invalid WDB TLS files. Restore tls.pfx, tls-password and fingerprint together before retrying.'
    }
    if($tls.Count -eq 3){
        $cert=$null
        $sha=$null
        try {
            $password=[IO.File]::ReadAllText((Join-Path $DataDirectory 'tls-password'))
            $cert=[Security.Cryptography.X509Certificates.X509Certificate2]::new((Join-Path $DataDirectory 'tls.pfx'),$password,[Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet)
            $sha=[Security.Cryptography.SHA256]::Create()
            $actual=[BitConverter]::ToString($sha.ComputeHash($cert.RawData)).Replace('-','')
            if(!$cert.HasPrivateKey -or $actual -ine [IO.File]::ReadAllText((Join-Path $DataDirectory 'fingerprint')).Trim()){throw 'Mismatch'}
        } catch {throw 'Invalid WDB TLS identity. Restore the matching certificate, password and fingerprint before retrying.'}
        finally {if($cert){$cert.Dispose()};if($sha){$sha.Dispose()}}
    }
    $network=Join-Path $DataDirectory 'network.json'
    if(Test-Path -LiteralPath $network){
        try {
            $scope=[IO.File]::ReadAllText($network) | ConvertFrom-Json
            if($scope.mode -notin @('Lan','Localhost')){throw 'Invalid mode'}
        } catch {throw 'Invalid WDB network.json. Restore the previous network scope before retrying.'}
    }
}

function Get-WdbInstallEndpoints {
    param([string]$DataDirectory,[string]$ListenAddress,[int]$Port,[int]$HelperPort)
    $record=Join-Path $DataDirectory 'installation.json'
    if(Test-Path -LiteralPath $record){
        try {
            $previous=[IO.File]::ReadAllText($record) | ConvertFrom-Json
            if(!$ListenAddress){$ListenAddress=$previous.listenAddress}
            if(!$ListenAddress){throw 'Missing listen address'}
            $Port=[int]$previous.port
            $HelperPort=[int]$previous.helperPort
        } catch {throw 'Invalid installation.json. Restore the previous network settings before retrying.'}
    }
    if(!$ListenAddress){$ListenAddress='0.0.0.0'}
    $parsed=$null
    if(![Net.IPAddress]::TryParse($ListenAddress,[ref]$parsed)){throw 'ListenAddress must be a numeric IP address'}
    if($Port -lt 1024 -or $Port -gt 65535 -or $HelperPort -lt 1024 -or $HelperPort -gt 65535 -or $Port -eq $HelperPort){
        throw "Invalid or conflicting service/helper ports $Port and $HelperPort"
    }
    return @{ListenAddress=$parsed.ToString();Port=$Port;HelperPort=$HelperPort}
}

function Assert-WdbPorts {
    param([string]$InstallDirectory,[string]$DataDirectory,[string]$ListenAddress,[int]$Port,[int]$HelperPort,[switch]$AllowInstalled)
    $owned=@{}
    # Some Windows builds return transient PID-0 rows. Confirm availability
    # with an exclusive bind, including ports excluded by the OS.
    foreach($row in @(Get-NetTCPConnection -LocalPort @($Port,$HelperPort) -ErrorAction SilentlyContinue)){
        if(!$row.OwningProcess -or $row.RemotePort -ne 0 -or $row.RemoteAddress -notin @('0.0.0.0','::')){continue}
        $owner=Get-CimInstance Win32_Process -Filter "ProcessId=$($row.OwningProcess)"
        if(!$owner){continue}
        $role=if($row.LocalPort -eq $Port){'server'}else{'helper'}
        $scriptPath=Join-Path $InstallDirectory "src\$role.js"
        $parent=Get-CimInstance Win32_Process -Filter "ProcessId=$($owner.ParentProcessId)"
        if($AllowInstalled -and $parent.ExecutablePath -ieq (Join-Path $InstallDirectory 'native\WdbServiceHost.exe') -and
            $owner.CommandLine -like "*$scriptPath*" -and $owner.CommandLine -like "*$DataDirectory*"){
            $owned[[int]$row.LocalPort]=$true
        } else {
            throw "WDB $role TCP port $($row.LocalPort) occupied by $($owner.Name) (PID $($row.OwningProcess)). Free this port and retry."
        }
    }
    foreach($number in @($Port,$HelperPort)){
        if($owned[$number]){continue}
        $address=if($number -eq $Port){$ListenAddress}else{'127.0.0.1'}
        $probe=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Parse($address),$number)
        try {
            $probe.ExclusiveAddressUse=$true
            $probe.Start()
        } catch {throw "Cannot bind WDB TCP endpoint $address port $number. Check address, reservations and other listeners. $($_.Exception.Message)"}
        finally {$probe.Stop()}
    }
}

# Keep the complete command line as a CIM string. Windows PowerShell 5.1 strips
# embedded quotes when forwarding this value through sc.exe's native argv.
function Set-WdbInstallationFirewall {
    param([string]$DataDirectory,[string]$ListenAddress,[int]$Port,[string]$NodePath)
    $networkFile=Join-Path $DataDirectory 'network.json'
    Get-NetFirewallRule -Name 'WdbService-LAN' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    if ([Net.IPAddress]::IsLoopback([Net.IPAddress]::Parse($ListenAddress))) { return }
    $rule=@{Name='WdbService-LAN';DisplayName='WDB HTTPS from local subnet';Direction='Inbound';Action='Allow';Enabled='True';Profile='Any';Protocol='TCP';LocalPort=$Port;LocalAddress='Any';RemoteAddress='LocalSubnet';Program=$NodePath;EdgeTraversalPolicy='Block'}
    if (Test-Path -LiteralPath $networkFile) {
        $network=Get-Content -LiteralPath $networkFile -Raw | ConvertFrom-Json
        if ($network.mode -ne 'Lan') { return }
        $rule.LocalAddress=$network.localAddress
        $rule.RemoteAddress=$network.remoteAddress
        $rule.InterfaceAlias=$network.interfaceAlias
    }
    New-NetFirewallRule @rule | Out-Null
}

function Set-WdbServiceConfiguration {
    [CmdletBinding()]
    param(
        [ValidatePattern('^[A-Za-z0-9_.-]+$')][string]$Name = 'WdbService',
        [Parameter(Mandatory=$true)][string]$BinaryPath
    )
    $service = Get-CimInstance -ClassName Win32_Service -Filter "Name='$Name'" -ErrorAction Stop
    if (!$service) { throw "Service $Name does not exist." }
    $result = Invoke-CimMethod -InputObject $service -MethodName Change -Arguments @{ PathName = $BinaryPath; StartMode = 'Automatic' } -ErrorAction Stop
    if ($result.ReturnValue -ne 0) { throw "Could not update ${Name}: Win32_Service.Change returned $($result.ReturnValue)." }
    $updated = Get-CimInstance -ClassName Win32_Service -Filter "Name='$Name'" -ErrorAction Stop
    if ($updated.PathName -cne $BinaryPath) { throw "Service $Name command line verification failed after update." }
}
