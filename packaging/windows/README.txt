MeshCore virtual companion
==========================

A software MeshCore companion radio for your LAN: MeshCore apps connect to it
over TCP (port 5000) as they would to a WiFi companion, and it reaches the mesh
through an MQTT bridge instead of a LoRa radio.

Install as a Windows service that starts at boot:

    Double-click install.cmd (it asks for administrator rights)

It registers the "MeshCoreCompanion" service, allows it through Windows
Defender Firewall for private networks, starts it and opens the settings page,
http://localhost:5050, where you enter the MQTT broker URL, login and bridge
secret. "MeshCore Companion" in the Start menu opens that page later. Run the
installer again from a newer release to upgrade; the settings and the node's
identity are kept.

Remove it with uninstall.cmd (keeps settings and identity), or from PowerShell:
uninstall.ps1 -Purge to delete them too.

Files
  Program           C:\Program Files\MeshCoreCompanion\
  Settings          C:\ProgramData\MeshCoreCompanion\companion.env
  State, identity   C:\ProgramData\MeshCoreCompanion\state\
  Log               C:\ProgramData\MeshCoreCompanion\logs\companion.log

C:\ProgramData\MeshCoreCompanion is readable only by SYSTEM and Administrators.
Change settings in the settings page, or edit companion.env as administrator,
then: Restart-Service MeshCoreCompanion
Back up the state folder: identity.key in it IS the node's identity.

The network must be set to Private (not Public) in Windows settings for apps on
it to connect. The TCP port has no password or encryption, like WiFi companion
firmware: anyone who can reach it controls the node. By default only private LAN
addresses may connect (TCP_ALLOW=private). Never forward the port from the
internet.

meshcore-companion-service.exe is WinSW 2.12.0 (MIT licence,
https://github.com/winsw/winsw), which runs the program as a service.

More: https://github.com/nasticmc/meshcore-virtual-companion
