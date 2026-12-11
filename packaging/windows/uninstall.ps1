<#
.SYNOPSIS
Removes the MeshCore virtual companion service.

.DESCRIPTION
Stops and removes the MeshCoreCompanion service, its firewall rule and
"C:\Program Files\MeshCoreCompanion". The settings and state (the node's
identity) in "C:\ProgramData\MeshCoreCompanion" are kept unless -Purge is given.
#>
[CmdletBinding()]
param([switch]$Purge)

$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'Administrator rights are needed: asking for them in a new window.'
  $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', "`"$PSCommandPath`"")
  if ($Purge) { $arguments += '-Purge' }
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $arguments
  exit
}

$ServiceName = 'MeshCoreCompanion'
$InstallDir = Join-Path $env:ProgramFiles 'MeshCoreCompanion'
$DataDir = Join-Path $env:ProgramData 'MeshCoreCompanion'
$Wrapper = Join-Path $InstallDir 'meshcore-companion-service.exe'

$service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($service) {
  if ($service.Status -ne 'Stopped') { Stop-Service -Name $ServiceName -Force; $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30)) }
  if (Test-Path $Wrapper) { & $Wrapper uninstall | Out-Null } else { & sc.exe delete $ServiceName | Out-Null }
  for ($i = 0; $i -lt 30 -and (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
  Write-Host "Removed the $ServiceName service"
}
Get-NetFirewallRule -Name 'MeshCoreCompanion-TCP' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\MeshCore Companion.url')

# This script may be running from the install folder: remove it from elsewhere.
Set-Location $env:TEMP
if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir -ErrorAction SilentlyContinue }
if (Test-Path $InstallDir) { Write-Warning "Could not delete everything in $InstallDir; delete it by hand." } else { Write-Host "Removed $InstallDir" }

if ($Purge) {
  Remove-Item -Recurse -Force $DataDir -ErrorAction SilentlyContinue
  Write-Host "Removed $DataDir (settings and state)"
} else {
  Write-Host "Kept $DataDir (settings and state). Run with -Purge to delete it."
}
