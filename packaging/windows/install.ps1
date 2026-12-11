<#
.SYNOPSIS
Installs the MeshCore virtual companion as a Windows service that starts at boot.

.DESCRIPTION
Copies the program to "C:\Program Files\MeshCoreCompanion", keeps its settings and
state in "C:\ProgramData\MeshCoreCompanion" (readable only by SYSTEM and
Administrators), registers the "MeshCoreCompanion" service (automatic start,
restarted if it stops), and allows the TCP port from private networks in Windows
Defender Firewall.

Then it opens the settings page, http://localhost:5050, to finish the setup.
The Start menu gets a "MeshCore Companion" shortcut to it.

Run it again to upgrade: the program is replaced and the settings and state (the
node's identity) are kept. Asks for administrator rights if needed.

A new configuration also takes MQTT_URL, BRIDGE_SECRET, MQTT_USERNAME,
MQTT_PASSWORD, ENABLE_SEND, TCP_PORT and TCP_ALLOW from environment variables.

.PARAMETER Ask
Answer the setup questions in this window instead of the settings page.

.PARAMETER NonInteractive
Do not ask anything and do not open the browser.

.PARAMETER NoOpen
Do not open the settings page in the browser.

.PARAMETER NoFirewall
Do not add the firewall rule.

.PARAMETER NoStart
Install the service without starting it now.
#>
[CmdletBinding()]
param([switch]$Ask, [switch]$NonInteractive, [switch]$NoFirewall, [switch]$NoStart, [switch]$NoOpen)

$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'Administrator rights are needed: asking for them in a new window.'
  $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', "`"$PSCommandPath`"")
  if ($Ask) { $arguments += '-Ask' }
  if ($NonInteractive) { $arguments += '-NonInteractive' }
  if ($NoOpen) { $arguments += '-NoOpen' }
  if ($NoFirewall) { $arguments += '-NoFirewall' }
  if ($NoStart) { $arguments += '-NoStart' }
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $arguments
  exit
}

$Here = $PSScriptRoot
$ServiceName = 'MeshCoreCompanion'
$Exe = 'meshcore-companion.exe'
$Wrapper = 'meshcore-companion-service.exe'
$InstallDir = Join-Path $env:ProgramFiles 'MeshCoreCompanion'
$DataDir = Join-Path $env:ProgramData 'MeshCoreCompanion'
$Conf = Join-Path $DataDir 'companion.env'
$State = Join-Path $DataDir 'state'
$LogDir = Join-Path $DataDir 'logs'
$Log = Join-Path $LogDir 'companion.log'
$RuleName = 'MeshCoreCompanion-TCP'

function Say($message) { Write-Host "==> $message" -ForegroundColor Cyan }

foreach ($file in @($Exe, $Wrapper, 'uninstall.ps1')) {
  if (-not (Test-Path (Join-Path $Here $file))) { throw "$file not found: run install.ps1 from the extracted release folder" }
}

# --- data directory, readable only by SYSTEM and Administrators --------------
New-Item -ItemType Directory -Force -Path $DataDir, $State, $LogDir | Out-Null
# Set on the folder only: its files and subfolders inherit these entries.
& icacls.exe $DataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed on $DataDir" }

# --- configuration -------------------------------------------------------------
$interactive = $Ask -and (-not $NonInteractive) -and [Environment]::UserInteractive

function Ask($name, $question, $default) {
  $value = [Environment]::GetEnvironmentVariable($name)
  if ([string]::IsNullOrEmpty($value)) { $value = $default }
  if ($interactive) {
    $answer = Read-Host "$question [$value]"
    if ($answer) { $value = $answer }
  }
  return $value
}

function AskSecret($name, $question) {
  $value = [Environment]::GetEnvironmentVariable($name)
  if ($interactive) {
    $hint = if ($value) { 'Enter keeps the value from the environment' } else { 'Enter for none' }
    $secure = Read-Host "$question (hidden, $hint)" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $answer = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    if ($answer) { $value = $answer }
  }
  if ($null -eq $value) { $value = '' }
  return $value
}

# Quotes a value if the configuration parser would otherwise change it.
function Quote($value) {
  if ($value -match "[\r\n]") { throw 'Values cannot contain line breaks' }
  if ($value -match "^\s|\s$|^[`"']") {
    if ($value.Contains("'")) { return "`"$value`"" }
    return "'$value'"
  }
  return $value
}

function Setting($name) {
  $value = $null
  foreach ($line in [IO.File]::ReadAllLines($Conf)) {
    if ($line -match "^\s*(export\s+)?$name\s*=\s*(.*?)\s*$") {
      $value = $Matches[2]
      if ($value.Length -ge 2 -and ($value[0] -eq '"' -or $value[0] -eq "'") -and $value[-1] -eq $value[0]) { $value = $value.Substring(1, $value.Length - 2) }
    }
  }
  return $value
}

if (Test-Path $Conf) {
  Say "Keeping the existing configuration $Conf"
} else {
  Say "Creating $Conf"
  if ($interactive) { Write-Host 'Answer a few questions (Enter accepts the value in brackets). You can change them later in the settings page.' }
  $mqttUrl = Ask 'MQTT_URL' 'MQTT broker URL (mqtt://host:1883 or mqtts://host:8883)' ''
  $mqttUser = Ask 'MQTT_USERNAME' 'MQTT username' ''
  $mqttPassword = AskSecret 'MQTT_PASSWORD' 'MQTT password'
  $bridgeSecret = AskSecret 'BRIDGE_SECRET' 'Bridge secret configured on the gateway'
  $enableSend = Ask 'ENABLE_SEND' "Allow transmitting through the bridge, with the operator's authorization (1 = yes, 0 = no)" '0'
  $port = Ask 'TCP_PORT' 'TCP port for MeshCore apps' '5000'
  $allow = Ask 'TCP_ALLOW' 'Addresses allowed to connect (private = this LAN)' 'private'
  $text = @(
    '# MeshCore virtual companion settings. Change them in the settings page,'
    '# http://localhost:5050, or edit this file as administrator and run:'
    '#   Restart-Service MeshCoreCompanion'
    '# companion.env.example in the release lists every option.'
    "MQTT_URL=$(Quote $mqttUrl)"
    "MQTT_USERNAME=$(Quote $mqttUser)"
    "MQTT_PASSWORD=$(Quote $mqttPassword)"
    "BRIDGE_SECRET=$(Quote $bridgeSecret)"
    "ENABLE_SEND=$(Quote $enableSend)"
    ''
    '# Listen on every interface; TCP_ALLOW limits who may connect.'
    'TCP_HOST=0.0.0.0'
    "TCP_PORT=$(Quote $port)"
    "TCP_ALLOW=$(Quote $allow)"
    ''
    "STATE_DIR=$State"
    "LOG_FILE=$Log"
    ''
    '# Settings page, on this computer only'
    'UI_PORT=5050'
  ) -join "`r`n"
  [IO.File]::WriteAllText($Conf, $text + "`r`n", (New-Object Text.UTF8Encoding $false))
}

$Port = Setting 'TCP_PORT'
if (-not $Port) { $Port = '5000' }
$configured = [bool](Setting 'MQTT_URL')
$UiPort = Setting 'UI_PORT'
if (-not $UiPort) { $UiPort = '5050' }
$Url = "http://localhost:$UiPort"
$Shortcut = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\MeshCore Companion.url'

# --- program files and service -------------------------------------------------
$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existing) {
  Say 'Stopping and removing the existing service for the upgrade'
  if ($existing.Status -ne 'Stopped') { Stop-Service -Name $ServiceName -Force; $existing.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30)) }
  & (Join-Path $InstallDir $Wrapper) uninstall | Out-Null
  for ($i = 0; $i -lt 30 -and (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
  if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) { throw 'The old service is still registered: close the Services window and run the installer again.' }
}

Say "Installing to $InstallDir"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
foreach ($file in @($Exe, $Wrapper, 'uninstall.ps1', 'uninstall.cmd', 'VERSION', 'companion.env.example')) {
  $source = Join-Path $Here $file
  if (Test-Path $source) { Copy-Item -Force -Path $source -Destination $InstallDir }
}
Get-ChildItem -Path $InstallDir -File | Unblock-File

$esc = { param($s) [Security.SecurityElement]::Escape($s) }
$xml = @"
<service>
  <id>$ServiceName</id>
  <name>MeshCore Virtual Companion</name>
  <description>MeshCore companion for apps on the LAN (TCP port $(& $esc $Port)), using an MQTT bridge instead of a radio.</description>
  <executable>%BASE%\$Exe</executable>
  <arguments>--config "$(& $esc $Conf)"</arguments>
  <startmode>Automatic</startmode>
  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="30 sec"/>
  <resetfailure>1 hour</resetfailure>
  <stoptimeout>15 sec</stoptimeout>
  <logpath>$(& $esc $LogDir)</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>1024</sizeThreshold>
    <keepFiles>2</keepFiles>
  </log>
</service>
"@
[IO.File]::WriteAllText((Join-Path $InstallDir 'meshcore-companion-service.xml'), $xml, (New-Object Text.UTF8Encoding $false))

# Start menu shortcut to the settings page.
$shortcutText = "[InternetShortcut]`r`nURL=$Url`r`nIconFile=$(Join-Path $InstallDir $Exe)`r`nIconIndex=0`r`n"
[IO.File]::WriteAllText($Shortcut, $shortcutText, (New-Object Text.UTF8Encoding $false))

Say "Registering the $ServiceName service (automatic start)"
& (Join-Path $InstallDir $Wrapper) install
if ($LASTEXITCODE -ne 0) { throw "Service registration failed ($LASTEXITCODE)" }

# --- firewall ------------------------------------------------------------------
if (-not $NoFirewall) {
  Say 'Allowing the companion to accept connections from private networks in Windows Defender Firewall'
  Get-NetFirewallRule -Name $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -Name $RuleName -DisplayName 'MeshCore virtual companion' -Description 'MeshCore apps on the LAN' `
    -Direction Inbound -Action Allow -Protocol TCP -Program (Join-Path $InstallDir $Exe) `
    -RemoteAddress @('LocalSubnet', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16') -Profile @('Domain', 'Private') | Out-Null
  $public = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' })
  foreach ($netProfile in $public) {
    Write-Warning "The network '$($netProfile.Name)' is set to Public, so apps on it cannot connect. If it is your home or office network, make it Private: Settings > Network & internet > Properties > Private network."
  }
}

# --- start ---------------------------------------------------------------------
Write-Host ''
if ($NoStart) { Write-Host "Installed. The service starts with the next boot; then open $Url to set it up."; return }

Start-Service -Name $ServiceName
for ($i = 0; $i -lt 20; $i++) {
  try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "http://127.0.0.1:$UiPort/api/status" | Out-Null; break } catch { Start-Sleep -Seconds 1 }
}
$service = Get-Service -Name $ServiceName
if ($service.Status -eq 'Running') { Say 'The service is running and starts at boot.' } else { Write-Warning "The service is $($service.Status)." }
if (Test-Path $Log) { Get-Content -Tail 12 $Log }
Write-Host @"

Settings page: $Url  (also "MeshCore Companion" in the Start menu)
Configuration: $Conf
State (back up identity.key): $State
Log:      Get-Content -Wait "$Log"
Control:  Restart-Service $ServiceName  /  Stop-Service $ServiceName
Remove:   "$InstallDir\uninstall.cmd"

"@
if ($configured) {
  Write-Host "In the MeshCore app, add a TCP/WiFi connection to this computer's LAN address, port $Port."
} else {
  Write-Host "Next: enter your MQTT bridge details in the settings page, $Url"
}
if (-not $NonInteractive -and -not $NoOpen) { Start-Process $Url }
