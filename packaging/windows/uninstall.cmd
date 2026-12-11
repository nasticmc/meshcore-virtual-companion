@echo off
rem Removes the MeshCore virtual companion service. Add -Purge to also delete the
rem settings and state (the node's identity) in C:\ProgramData\MeshCoreCompanion.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" %*
if "%~1"=="" pause
