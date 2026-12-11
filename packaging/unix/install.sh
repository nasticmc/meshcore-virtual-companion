#!/bin/sh
# Installs the MeshCore virtual companion as a service that starts at boot:
# a systemd service on Linux, a launchd daemon on macOS.
#
#   sudo ./install.sh [options]
#
# Then finish the setup in the settings page, http://localhost:5050, which
# it opens on macOS. Run it again to upgrade: the binary is replaced and the
# configuration and state (the node's identity) are kept.
#
# Options:
#   --ask               Answer the setup questions in this terminal instead of
#                       the settings page (handy on a computer without a screen).
#   --user NAME         Account the service runs as. Linux default: "meshcore",
#                       created if needed. macOS default: the user running sudo.
#   --no-firewall       Do not open the port in the host firewall.
#   --no-start          Install and enable, but do not start now.
#   --no-open           Do not open the settings page in a browser.
#
# A new configuration also takes MQTT_URL, BRIDGE_SECRET, MQTT_USERNAME,
# MQTT_PASSWORD, ENABLE_SEND, TCP_PORT and TCP_ALLOW from the environment
# (sudo VAR=value ./install.sh).
set -eu

NAME=meshcore-companion
HERE=$(cd "$(dirname "$0")" && pwd)
OS=$(uname -s)
RUN_USER=""
INTERACTIVE=0
FIREWALL=1
START=1
OPEN=1

die() { echo "Error: $*" >&2; exit 1; }
say() { echo "==> $*"; }

while [ $# -gt 0 ]; do
  case $1 in
    --user) [ $# -ge 2 ] || die "--user needs a name"; RUN_USER=$2; shift 2 ;;
    --ask) INTERACTIVE=1; shift ;;
    --non-interactive) INTERACTIVE=0; shift ;;
    --no-open) OPEN=0; shift ;;
    --no-firewall) FIREWALL=0; shift ;;
    --no-start) START=0; shift ;;
    -h|--help) sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "run this as root: sudo $0"
[ -x "$HERE/$NAME" ] || die "$HERE/$NAME not found: run install.sh from the extracted release folder"
[ "$INTERACTIVE" -eq 0 ] || [ -t 0 ] || die "--ask needs a terminal"

case $OS in
  Linux)
    [ -d /run/systemd/system ] || die "systemd is not running. Start $HERE/$NAME --config FILE with your init system instead (see README.txt)."
    BIN_DIR=/opt/meshcore-companion
    CONF_DIR=/etc/meshcore-companion
    STATE=/var/lib/meshcore-companion
    LOG=""
    UNIT=/etc/systemd/system/$NAME.service
    [ -n "$RUN_USER" ] || RUN_USER=meshcore
    ;;
  Darwin)
    BASE="/Library/Application Support/MeshCoreCompanion"
    BIN_DIR="$BASE/bin"
    CONF_DIR="$BASE"
    STATE="$BASE/state"
    LOG_DIR=/Library/Logs/MeshCoreCompanion
    LOG="$LOG_DIR/companion.log"
    LABEL=io.github.nasticmc.meshcore-companion
    PLIST=/Library/LaunchDaemons/$LABEL.plist
    [ -n "$RUN_USER" ] || RUN_USER=${SUDO_USER:-}
    [ -n "$RUN_USER" ] && [ "$RUN_USER" != root ] || die "say which account runs the service: sudo $0 --user NAME"
    ;;
  *) die "unsupported system $OS: use the Windows installer on Windows" ;;
esac
CONF="$CONF_DIR/companion.env"
BIN="$BIN_DIR/$NAME"

# --- account ---------------------------------------------------------------
if ! id "$RUN_USER" >/dev/null 2>&1; then
  [ "$OS" = Linux ] && [ "$RUN_USER" = meshcore ] || die "user $RUN_USER does not exist"
  say "Creating system user $RUN_USER"
  NOLOGIN=$(command -v nologin || echo /bin/false)
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$STATE" --no-create-home --shell "$NOLOGIN" "$RUN_USER"
  elif command -v adduser >/dev/null 2>&1; then
    adduser --system --group --home "$STATE" --no-create-home --shell "$NOLOGIN" "$RUN_USER"
  else
    die "cannot create user $RUN_USER: create it, then run this again"
  fi
fi
RUN_GROUP=$(id -gn "$RUN_USER")

# --- configuration ---------------------------------------------------------
# Quotes a value if the configuration parser would otherwise change it.
quote() {
  case $1 in
    " "*|*" "|\"*|\'*) case $1 in *\'*) printf '"%s"' "$1" ;; *) printf "'%s'" "$1" ;; esac ;;
    *) printf '%s' "$1" ;;
  esac
}
ask() { # variable, question, default
  eval "current=\${$1:-$3}"
  if [ "$INTERACTIVE" -eq 1 ]; then
    printf '%s [%s]: ' "$2" "$current" >/dev/tty
    IFS= read -r answer </dev/tty || answer=""
    [ -n "$answer" ] && current=$answer
  fi
  eval "$1=\$current"
}
ask_secret() { # variable, question
  eval "current=\${$1:-}"
  if [ "$INTERACTIVE" -eq 1 ]; then
    if [ -n "$current" ]; then hint="Enter keeps the value from the environment"; else hint="Enter for none"; fi
    printf '%s (hidden, %s): ' "$2" "$hint" >/dev/tty
    stty -echo </dev/tty 2>/dev/null || true
    IFS= read -r answer </dev/tty || answer=""
    stty echo </dev/tty 2>/dev/null || true
    echo >/dev/tty
    [ -n "$answer" ] && current=$answer
  fi
  eval "$1=\$current"
}

mkdir -p "$CONF_DIR"
if [ -f "$CONF" ]; then
  say "Keeping the existing configuration $CONF"
else
  say "Creating $CONF"
  if [ "$INTERACTIVE" -eq 1 ]; then echo "Answer a few questions (Enter accepts the value in brackets). You can change them later in the settings page."; fi
  ask MQTT_URL "MQTT broker URL (mqtt://host:1883 or mqtts://host:8883)" ""
  ask MQTT_USERNAME "MQTT username" ""
  ask_secret MQTT_PASSWORD "MQTT password"
  ask_secret BRIDGE_SECRET "Bridge secret configured on the gateway"
  ask ENABLE_SEND "Allow transmitting through the bridge, with the operator's authorization (1 = yes, 0 = no)" "0"
  ask TCP_PORT "TCP port for MeshCore apps" "5000"
  ask TCP_ALLOW "Addresses allowed to connect (private = this LAN)" "private"
  for value in "$MQTT_URL" "$MQTT_USERNAME" "$MQTT_PASSWORD" "${BRIDGE_SECRET:-}" "$ENABLE_SEND" "$TCP_PORT" "$TCP_ALLOW"; do
    case $value in *"
"*) die "values cannot contain line breaks" ;; esac
  done
  (
  umask 077
  {
    echo "# MeshCore virtual companion settings. Change them in the settings page,"
    echo "# http://localhost:5050, or edit this file and restart the service."
    echo "# companion.env.example in the release lists every option."
    echo "MQTT_URL=$(quote "$MQTT_URL")"
    echo "MQTT_USERNAME=$(quote "$MQTT_USERNAME")"
    echo "MQTT_PASSWORD=$(quote "$MQTT_PASSWORD")"
    echo "BRIDGE_SECRET=$(quote "${BRIDGE_SECRET:-}")"
    echo "ENABLE_SEND=$(quote "$ENABLE_SEND")"
    echo ""
    echo "# Listen on every interface; TCP_ALLOW limits who may connect."
    echo "TCP_HOST=0.0.0.0"
    echo "TCP_PORT=$(quote "$TCP_PORT")"
    echo "TCP_ALLOW=$(quote "$TCP_ALLOW")"
    echo ""
    echo "STATE_DIR=$STATE"
    if [ -n "$LOG" ]; then echo "LOG_FILE=$LOG"; fi
    echo ""
    echo "# Settings page, on this computer only"
    echo "UI_PORT=5050"
  } > "$CONF.tmp"
  )
  mv "$CONF.tmp" "$CONF"
fi
# Owned by the service account, which saves changes from the settings page.
chown "$RUN_USER:$RUN_GROUP" "$CONF"
chmod 0600 "$CONF"
if [ "$OS" = Linux ]; then chown "$RUN_USER:$RUN_GROUP" "$CONF_DIR"; chmod 0700 "$CONF_DIR"; fi

setting() { sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1[[:space:]]*=[[:space:]]*//p" "$CONF" | tail -n 1 | sed "s/^[\"']\(.*\)[\"']\$/\1/"; }
PORT=$(setting TCP_PORT); [ -n "$PORT" ] || PORT=5000
UI_PORT=$(setting UI_PORT); [ -n "$UI_PORT" ] || UI_PORT=5050
URL="http://localhost:$UI_PORT"
CONFIGURED=1
[ -n "$(setting MQTT_URL)" ] || CONFIGURED=0

# --- files -----------------------------------------------------------------
say "Installing $BIN"
mkdir -p "$BIN_DIR"
chmod 0755 "$BIN_DIR"
[ "$OS" = Darwin ] && chmod 0755 "$BASE"
cp "$HERE/$NAME" "$BIN.new"
chmod 0755 "$BIN.new"
mv -f "$BIN.new" "$BIN"
[ -f "$HERE/VERSION" ] && cp "$HERE/VERSION" "$BIN_DIR/VERSION"
cp "$HERE/uninstall.sh" "$BIN_DIR/uninstall.sh"
chmod 0755 "$BIN_DIR/uninstall.sh"

# A "MeshCore Companion" launcher that opens the settings page.
if [ "$OS" = Linux ]; then
  if [ -d /usr/share/applications ]; then
    if [ -f "$HERE/meshcore-companion.png" ] && [ -d /usr/share/pixmaps ]; then install -m 0644 "$HERE/meshcore-companion.png" /usr/share/pixmaps/meshcore-companion.png; fi
    cat > /usr/share/applications/meshcore-companion.desktop <<EOF
[Desktop Entry]
Type=Application
Name=MeshCore Companion
Comment=Settings and status of the MeshCore virtual companion
Exec=xdg-open $URL
Icon=meshcore-companion
Terminal=false
Categories=Network;
EOF
    chmod 0644 /usr/share/applications/meshcore-companion.desktop
  fi
else
  cat > "/Applications/MeshCore Companion.webloc" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>URL</key><string>$URL</string></dict></plist>
EOF
  chmod 0644 "/Applications/MeshCore Companion.webloc"
fi
[ "$OS" = Darwin ] && xattr -dr com.apple.quarantine "$BIN" 2>/dev/null || true

mkdir -p "$STATE"
chown "$RUN_USER:$RUN_GROUP" "$STATE"
chmod 0700 "$STATE"

# --- service ---------------------------------------------------------------
if [ "$OS" = Linux ]; then
  say "Installing the systemd service $NAME"
  cat > "$UNIT" <<EOF
[Unit]
Description=MeshCore virtual companion
Documentation=https://github.com/nasticmc/meshcore-virtual-companion
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_GROUP
ExecStart=$BIN --config $CONF
ReadWritePaths=$CONF_DIR
Restart=always
RestartSec=5
StateDirectory=meshcore-companion
StateDirectoryMode=0700
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
RestrictNamespaces=yes
LockPersonality=yes

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable "$NAME" >/dev/null 2>&1
  if [ "$START" -eq 1 ]; then systemctl restart "$NAME"; fi
else
  say "Installing the launchd daemon $LABEL"
  mkdir -p "$LOG_DIR"
  chown "$RUN_USER:$RUN_GROUP" "$LOG_DIR"
  chmod 0750 "$LOG_DIR"
  launchctl bootout "system/$LABEL" 2>/dev/null || true
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$BIN</string>
    <string>--config</string>
    <string>$CONF</string>
  </array>
  <key>UserName</key><string>$RUN_USER</string>
  <key>GroupName</key><string>$RUN_GROUP</string>
  <key>Umask</key><integer>63</integer>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOG_DIR/stdout.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/stderr.log</string>
</dict>
</plist>
EOF
  chown root:wheel "$PLIST"
  chmod 0644 "$PLIST"
  if [ "$START" -eq 1 ]; then
    launchctl enable "system/$LABEL"
    launchctl bootstrap system "$PLIST"
  fi
fi

# --- firewall --------------------------------------------------------------
if [ "$FIREWALL" -eq 1 ]; then
  if [ "$OS" = Linux ]; then
    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
      say "Allowing TCP port $PORT from private networks in ufw"
      for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
        ufw allow proto tcp from "$net" to any port "$PORT" comment "MeshCore companion" >/dev/null
      done
    elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
      say "Allowing TCP port $PORT from private networks in firewalld"
      for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
        firewall-cmd --permanent --add-rich-rule="rule family=ipv4 source address=$net port port=$PORT protocol=tcp accept" >/dev/null
      done
      firewall-cmd --reload >/dev/null
    fi
  else
    FW=/usr/libexec/ApplicationFirewall/socketfilterfw
    if [ -x "$FW" ] && "$FW" --getglobalstate 2>/dev/null | grep -qi enabled; then
      say "Allowing incoming connections to $NAME in the macOS firewall"
      "$FW" --add "$BIN" >/dev/null 2>&1 || true
      "$FW" --unblockapp "$BIN" >/dev/null 2>&1 || true
    fi
  fi
fi

# --- result ----------------------------------------------------------------
echo
if [ "$START" -eq 0 ]; then
  echo "Installed and enabled at boot. It starts with the next boot; then open $URL to set it up."
  exit 0
fi
# Wait for the settings page to answer.
i=0
while [ $i -lt 20 ] && ! curl -fsS -o /dev/null "http://127.0.0.1:$UI_PORT/api/status" 2>/dev/null; do sleep 1; i=$((i + 1)); done
if [ "$OS" = Linux ]; then
  if systemctl is-active --quiet "$NAME"; then say "The service is running and starts at boot."; else echo "The service did not start:"; fi
  journalctl -u "$NAME" -n 12 --no-pager -o cat 2>/dev/null || true
  cat <<EOF

Settings page: $URL
  From another computer: ssh -L $UI_PORT:localhost:$UI_PORT <user>@<this computer>, then open $URL there.
Configuration: $CONF
State (back up identity.key): $STATE
Logs:     journalctl -u $NAME -f
Control:  sudo systemctl status|restart|stop $NAME
Remove:   sudo $BIN_DIR/uninstall.sh
EOF
else
  if launchctl print "system/$LABEL" 2>/dev/null | grep -q "state = running"; then say "The service is running and starts at boot."; else
    echo "The service did not start:"
    launchctl print "system/$LABEL" 2>&1 | grep -E "state =|last exit|spawn|reason" || true
    tail -n 5 "$LOG_DIR/stderr.log" 2>/dev/null || true
  fi
  tail -n 12 "$LOG" 2>/dev/null | cut -d' ' -f2- || true
  cat <<EOF

Settings page: $URL  (also "MeshCore Companion" in Applications)
Configuration: $CONF
State (back up identity.key): $STATE
Logs:     tail -f "$LOG"
Restart:  sudo launchctl kickstart -k system/$LABEL
Remove:   sudo "$BIN_DIR/uninstall.sh"
EOF
  # Open the settings page in the browser of the user who ran sudo.
  if [ "$OPEN" -eq 1 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
    launchctl asuser "$(id -u "$SUDO_USER")" sudo -u "$SUDO_USER" open "$URL" >/dev/null 2>&1 || true
  fi
fi
echo
if [ "$CONFIGURED" -eq 0 ]; then
  echo "Next: open $URL to enter your MQTT bridge details."
else
  echo "In the MeshCore app, add a TCP/WiFi connection to this computer's LAN address, port $PORT."
fi
