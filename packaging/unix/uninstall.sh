#!/bin/sh
# Removes the MeshCore virtual companion service.
#
#   sudo ./uninstall.sh [--purge]
#
# The configuration and the state directory (the node's identity and messages)
# are kept unless --purge is given. The "meshcore" user on Linux is kept too.
set -eu

NAME=meshcore-companion
PURGE=0
case ${1:-} in
  --purge) PURGE=1 ;;
  "") ;;
  -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "Unknown option $1" >&2; exit 1 ;;
esac
[ "$(id -u)" -eq 0 ] || { echo "Run this as root: sudo $0" >&2; exit 1; }

case $(uname -s) in
  Linux)
    CONF=/etc/meshcore-companion/companion.env
    PORT=$(sed -n 's/^[[:space:]]*TCP_PORT[[:space:]]*=[[:space:]]*["'\'']\{0,1\}\([0-9]*\).*/\1/p' "$CONF" 2>/dev/null | tail -n 1)
    PORT=${PORT:-5000}
    if [ -f /etc/systemd/system/$NAME.service ]; then
      systemctl disable --now "$NAME" 2>/dev/null || true
      rm -f /etc/systemd/system/$NAME.service
      systemctl daemon-reload
      echo "Removed the systemd service $NAME"
    fi
    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
      for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
        ufw delete allow proto tcp from "$net" to any port "$PORT" >/dev/null 2>&1 || true
      done
    elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
      for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
        firewall-cmd --permanent --remove-rich-rule="rule family=ipv4 source address=$net port port=$PORT protocol=tcp accept" >/dev/null 2>&1 || true
      done
      firewall-cmd --reload >/dev/null 2>&1 || true
    fi
    rm -rf /opt/meshcore-companion
    rm -f /usr/share/applications/meshcore-companion.desktop /usr/share/pixmaps/meshcore-companion.png
    if [ "$PURGE" -eq 1 ]; then
      rm -rf /etc/meshcore-companion /var/lib/meshcore-companion
      echo "Removed the configuration and state"
    else
      echo "Kept /etc/meshcore-companion and /var/lib/meshcore-companion (use --purge to delete them)"
    fi
    ;;
  Darwin)
    LABEL=io.github.nasticmc.meshcore-companion
    BASE="/Library/Application Support/MeshCoreCompanion"
    launchctl bootout "system/$LABEL" 2>/dev/null || true
    rm -f "/Library/LaunchDaemons/$LABEL.plist"
    FW=/usr/libexec/ApplicationFirewall/socketfilterfw
    [ -x "$FW" ] && "$FW" --remove "$BASE/bin/$NAME" >/dev/null 2>&1 || true
    # Literal paths, so a removal can never depend on a variable's value.
    rm -rf "/Library/Application Support/MeshCoreCompanion/bin"
    rm -f "/Applications/MeshCore Companion.webloc"
    echo "Removed the launchd daemon $LABEL"
    if [ "$PURGE" -eq 1 ]; then
      rm -rf "/Library/Application Support/MeshCoreCompanion" /Library/Logs/MeshCoreCompanion
      echo "Removed the configuration, state and logs"
    else
      echo "Kept \"$BASE\" (configuration and state) and /Library/Logs/MeshCoreCompanion (use --purge to delete them)"
    fi
    ;;
  *) echo "Unsupported system" >&2; exit 1 ;;
esac
