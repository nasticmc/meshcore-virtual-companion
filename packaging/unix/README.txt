MeshCore virtual companion
==========================

A software MeshCore companion radio for your LAN: MeshCore apps connect to it
over TCP (port 5000) as they would to a WiFi companion, and it reaches the mesh
through an MQTT bridge instead of a LoRa radio.

Install as a service that starts at boot (systemd on Linux, launchd on macOS):

    sudo ./install.sh

It asks for the MQTT broker URL, credentials and bridge secret, then starts the
service and prints the addresses apps can connect to. Run it again from a newer
release to upgrade; the settings and the node's identity are kept.

Remove it with:

    sudo ./uninstall.sh            (keeps settings and identity)
    sudo ./uninstall.sh --purge    (deletes them too)

Files
                    Linux                               macOS
  Program           /opt/meshcore-companion/            /Library/Application Support/MeshCoreCompanion/bin/
  Settings          /etc/meshcore-companion/companion.env
                                                        /Library/Application Support/MeshCoreCompanion/companion.env
  State, identity   /var/lib/meshcore-companion/        /Library/Application Support/MeshCoreCompanion/state/
  Log               journalctl -u meshcore-companion    /Library/Logs/MeshCoreCompanion/companion.log

Back up the state directory: identity.key in it IS the node's identity.

Run without installing:

    ./meshcore-companion --config companion.env

(copy companion.env.example to companion.env and edit it first).

The TCP port has no password or encryption, like WiFi companion firmware: anyone
who can reach it controls the node. By default only private LAN addresses may
connect (TCP_ALLOW=private). Never forward the port from the internet.

macOS: if the system says the program cannot be opened because the developer
cannot be verified, install.sh removes that quarantine flag from the installed
copy. To run it in place, use: xattr -d com.apple.quarantine meshcore-companion

More: https://github.com/nasticmc/meshcore-virtual-companion
