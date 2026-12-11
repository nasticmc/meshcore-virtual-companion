MeshCore virtual companion
==========================

A software MeshCore companion radio for your LAN: MeshCore apps connect to it
over TCP (port 5000) as they would to a WiFi companion, and it reaches the mesh
through an MQTT bridge instead of a LoRa radio.

Install as a service that starts at boot (systemd on Linux, launchd on macOS):

    sudo ./install.sh          (on macOS you can also double-click Install.command)

It starts the service and then you finish the setup in the settings page,
http://localhost:5050 (macOS opens it for you), entering the MQTT broker URL,
login and bridge secret. "MeshCore Companion" in Applications (macOS) or the
desktop menu (Linux) opens it later. On a computer without a screen, use
sudo ./install.sh --ask to answer in the terminal, or reach the page through
an SSH tunnel: ssh -L 5050:localhost:5050 user@this-computer

Run it again from a newer release to upgrade; the settings and the node's
identity are kept.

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

macOS: if double-clicking Install.command says it cannot be opened, right-click
it and choose Open. install.sh removes the download quarantine flag from the
installed program. To run it in place, use:
xattr -d com.apple.quarantine meshcore-companion

More: https://github.com/nasticmc/meshcore-virtual-companion
