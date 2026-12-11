@echo off
rem Installs the MeshCore virtual companion service. Double-click this file, or run
rem it from a command prompt; it asks for administrator rights.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
if "%~1"=="" pause
