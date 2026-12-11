# MeshCore Virtual Companion

A software MeshCore companion radio for the LAN. MeshCore apps connect to it as they would to a WiFi companion, over TCP on port 5000. It sends and receives mesh packets through an authorized EastMesh MQTT bridge instead of a LoRa radio.

```
MeshCore app ──TCP:5000──▶ virtual companion ──MQTT──▶ broker ──▶ bridge gateway node ──LoRa──▶ mesh
 (phone, CLI)              (this project)                                  (real radio)
```

The project has two programs:

- **TCP companion** (`npm run companion`): the main mode, described below.
- **Web preview** (`npm start`): the earlier experimental browser UI for channel chat. See [Web preview](#web-preview).

## Install

Download the archive for your system from the [latest release](https://github.com/nasticmc/meshcore-virtual-companion/releases/latest). Each one is a standalone program (Node.js is built in) with an installer that sets it up as a service that starts at boot and listens on the LAN.

| System | Archive | Install |
| --- | --- | --- |
| Windows 10/11 (x64) | `meshcore-companion-<version>-win-x64.zip` | Extract, double-click `install.cmd` |
| macOS, Apple silicon / Intel | not in releases for now: build it on a Mac (see below) | Extract, double-click `Install.command` (or `sudo ./install.sh`) |
| Linux x64 / arm64 (systemd) | `...-linux-x64.tar.gz` / `...-linux-arm64.tar.gz` | Extract, `sudo ./install.sh` |
| Anything with Node.js 20+ | `meshcore-companion-<version>.cjs` | `node meshcore-companion-<version>.cjs --config companion.env` |

Releases have no macOS archives for now. On a Mac with Node.js 24, `npm ci && npm run build` makes `dist/meshcore-companion-<version>-darwin-<arch>.tar.gz`, which installs the same way.

```sh
tar -xzf meshcore-companion-1.1.12-linux-x64.tar.gz
cd meshcore-companion-1.1.12-linux-x64
sudo ./install.sh
```

The installer:

- installs the program and a configuration file readable only by the service account,
- registers the service: a systemd unit on Linux (running as a `meshcore` system user it creates), a launchd daemon on macOS (running as the user who ran `sudo`, or `--user NAME`), a Windows service (`MeshCoreCompanion`, through the bundled [WinSW](https://github.com/winsw/winsw) wrapper),
- sets it to listen on every interface, accepting apps only from private LAN addresses (see [LAN access](#lan-access)),
- opens the port to private networks in the host firewall if one is active (ufw or firewalld on Linux, the application firewall on macOS, Windows Defender Firewall for Private and Domain networks); pass `--no-firewall` / `-NoFirewall` to skip this,
- starts the service and opens the [settings page](#settings-page) in your browser (on Windows and macOS; on Linux it prints the address), where you enter the broker URL, broker login and bridge secret,
- adds a "MeshCore Companion" shortcut to the settings page: in the Start menu, in Applications on macOS, in the desktop menu on Linux.

Run the installer of a newer release to upgrade: it replaces the program and keeps the configuration and state. To answer the setup questions in the terminal instead of the settings page, for example on a computer without a screen, pass `--ask` (`-Ask` on Windows). A new configuration also takes `MQTT_URL`, `BRIDGE_SECRET`, `MQTT_USERNAME`, `MQTT_PASSWORD`, `ENABLE_SEND`, `TCP_PORT` and `TCP_ALLOW` from the environment, for scripted installs.

| | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Program | `/opt/meshcore-companion/` | `/Library/Application Support/MeshCoreCompanion/bin/` | `C:\Program Files\MeshCoreCompanion\` |
| Configuration | `/etc/meshcore-companion/companion.env` | `/Library/Application Support/MeshCoreCompanion/companion.env` | `C:\ProgramData\MeshCoreCompanion\companion.env` |
| State | `/var/lib/meshcore-companion/` | `/Library/Application Support/MeshCoreCompanion/state/` | `C:\ProgramData\MeshCoreCompanion\state\` |
| Settings page | http://localhost:5050 | http://localhost:5050 | http://localhost:5050 |
| Log | `journalctl -u meshcore-companion -f` | `/Library/Logs/MeshCoreCompanion/companion.log` | `C:\ProgramData\MeshCoreCompanion\logs\companion.log` |
| Restart | `sudo systemctl restart meshcore-companion` | `sudo launchctl kickstart -k system/io.github.nasticmc.meshcore-companion` | `Restart-Service MeshCoreCompanion` |
| Remove | `sudo /opt/meshcore-companion/uninstall.sh` | `sudo ".../MeshCoreCompanion/bin/uninstall.sh"` | `uninstall.cmd` in the program folder |

Uninstalling keeps the configuration and state unless you add `--purge` (`-Purge` on Windows). On Windows, `C:\ProgramData\MeshCoreCompanion` is readable only by SYSTEM and Administrators, so edit the configuration file as administrator, or use the settings page.

### Settings page

While the companion runs, http://localhost:5050 shows its state and settings:

- when it is not set up yet, a short welcome and the form for the MQTT bridge (broker URL, username, password, bridge secret), with a **Test connection** button that connects and subscribes to the bridge topic the way the companion does,
- the addresses to enter in the MeshCore app, with copy buttons,
- whether the bridge is connected (and the last error if not), how many packets arrived and how many were rejected (a wrong bridge secret shows up there), whether an app is connected and from where, and the node's name and public key,
- the other settings: sending through the bridge, who may connect and the port, and under Advanced the listen address, packet gap and key export,
- the recent log.

**Save and restart** checks the settings, writes them to the configuration file (keeping its comments and other lines) and restarts the companion in place. Passwords and the bridge secret are never sent back to the browser: the page only shows whether one is saved, and leaving the field empty keeps it.

The page listens on 127.0.0.1 only. It has no login, so anyone who can use this computer can change the settings, as they could by editing the file as an administrator. To protect it, set `UI_PASSWORD` in the configuration (the browser then asks for it; any user name). To open it from another computer, use an SSH tunnel (`ssh -L 5050:localhost:5050 user@companion-host`, then open http://localhost:5050), or set `UI_HOST` to a LAN address together with `UI_PASSWORD`; the password travels unencrypted over plain HTTP, so only do that on a trusted network. It only answers requests addressed to localhost and refuses changes from other websites. `UI_PORT=off` turns it off.

### Connect an app

- **MeshCore app**: add a new connection of type TCP/WiFi, with this computer's LAN address and port `5000`. The log lists the addresses at startup (`Connect apps to 192.168.1.20:5000`).
- **meshcore-cli**: `meshcore-cli -t 192.168.1.20 -p 5000 infos`
- **meshcore_py**: `await MeshCore.create_tcp("192.168.1.20", 5000)`

On first run the node is named after its public key prefix. Set a name in the app, then send an advert so others can find you.

### LAN access

The installed service listens on all interfaces (`TCP_HOST=0.0.0.0`) so it works whichever network or DHCP address the computer has, and `TCP_ALLOW` decides who may connect. The default, `private`, admits loopback, the private IPv4 ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local addresses and IPv6 unique-local addresses; anything else is refused and logged. Add networks with commas, for example `TCP_ALLOW=private,100.64.0.0/10` to also admit Tailscale, or narrow it to one subnet or address. `TCP_ALLOW=any` turns the check off.

To listen on one interface only, set `TCP_HOST` to its address instead. On Windows, the network must be set to Private for the firewall rule to apply; the installer warns when it is not.

## Run from source

Requires Node.js 20 or later.

```sh
npm ci
MQTT_URL=mqtt://broker.lan:1883 BRIDGE_SECRET='...' ENABLE_SEND=1 TCP_HOST=0.0.0.0 npm run companion
```

Or put the settings in a file (see [`packaging/companion.env.example`](packaging/companion.env.example)) and run `npm run companion -- --config companion.env`; the [settings page](#settings-page) can then edit it at http://localhost:5050. Without `--config`, the page shows the state but cannot save. On start it logs its public key prefix, name and listening addresses:

```
Bridge connected
Companion 7c7f6738 "7c7f6738" listening on 0.0.0.0:5000
Connect apps to 192.168.1.20:5000
Accepting app connections from: private
Transmitting through the bridge is enabled.
```

The default `TCP_HOST`, `127.0.0.1`, cannot be reached from a phone.

## Configuration

Settings are environment variables. With `--config FILE` they are also read from `FILE`, one `KEY=value` per line; variables set in the environment take precedence. In the file, lines starting with `#` are comments, surrounding quotes are removed, and nothing else is interpreted, so values can contain `#` and `\` as they are. Never commit a configuration file with secrets to git.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MQTT_URL` | required | Broker URL, `mqtt://` or `mqtts://` |
| `BRIDGE_SECRET` | required | The bridge secret configured on the gateway: at most 15 UTF-8 bytes, may be empty |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | | Broker credentials |
| `TCP_HOST` | `127.0.0.1` | Address to listen on. `0.0.0.0` listens on every interface (the installers use this) |
| `TCP_PORT` | `5000` | The same default port as WiFi companion firmware |
| `TCP_ALLOW` | `private` | Who may connect: `private`, `loopback`, addresses and CIDR subnets, comma-separated, or `any`. See [LAN access](#lan-access) |
| `ENABLE_SEND` | `0` | `1` allows transmitting through the bridge. Without it the app can read, but adverts, messages and requests get `RESP_CODE_DISABLED` and incoming DMs are not acknowledged |
| `STATE_DIR` | `./state` | Persistent state. On Linux and macOS it must be owned by this user, with mode `0700` |
| `LOG_FILE` | | Write the log to this file, with timestamps, instead of standard output. Rotated at `LOG_MAX_BYTES` (default 5 MB), keeping one previous file |
| `TX_INTERVAL_MS` | `100` | Minimum gap between packets published to the bridge |
| `ALLOW_KEY_EXPORT` | `0` | `1` allows the app's "export private key" command |
| `CHANNEL_KEY`, `CHANNEL_NAME` | | First run only: one extra channel (16- or 32-byte hex key) after Public. If the web preview has saved channels in `STATE_DIR`, those are imported instead |
| `UI_PORT` | `5050` | Port of the [settings page](#settings-page); `off` disables it. With the page on, the program keeps running while the companion is not set up or cannot start, and retries every 30 seconds |
| `UI_HOST` | `127.0.0.1` | Address of the settings page. Any other address requires `UI_PASSWORD` |
| `UI_PASSWORD` | | Password for the settings page |

### State

`STATE_DIR` holds:

- `identity.key`: the node's Ed25519 seed. This file *is* the node's identity; losing it means a new node.
- `companion.json`: name and settings, contacts with their learned paths, channels, and messages waiting for the app.

Keys are stored unencrypted in owner-only files (on Windows, in a folder only SYSTEM and Administrators can read). Back the directory up somewhere secure.

## How it works

The bridge carries raw mesh packets on the MQTT topic `meshcore/bridge/packets`. Each message is the EastMesh bridge envelope (`src/helpers/bridges/MQTTBridge.cpp`, `BridgeBase.cpp`): `0xc03e`, then a big-endian Fletcher-16 checksum and the serialized packet, with the checksum and packet XORed with the bridge secret. XOR and Fletcher-16 are **not cryptographic protection or authentication**. Broker credentials and network isolation remain essential.

The companion does what the firmware's `examples/companion_radio/MyMesh.cpp` and `helpers/BaseChatMesh.cpp` do on a radio. It decrypts and verifies the packets addressed to it, and answers with ACKs and path returns. For the app, it queues messages and pushes notifications. When the app asks it to send, it builds the packets and publishes them for the gateway to transmit. Packets it publishes are marked as seen, so the broker's echo and repeated copies are ignored.

| File | Purpose |
| --- | --- |
| `src/cli.js`, `src/bin.js` | Command line: `--config`, `--version`, log file, signals |
| `src/companion-main.js` | Startup: configuration, state directory, MQTT bridge and TCP server |
| `src/config-file.js`, `src/lan.js` | Configuration file parser; `TCP_ALLOW` address filter and LAN address listing |
| `src/service.js`, `src/settings.js` | Keeps the companion running, restarts it with saved settings; editable settings and configuration file updates |
| `src/ui/` | The settings page: `server.js` (HTTP server and its checks) and `assets/` (page, script, style, logo) |
| `src/companion/tcp.js` | TCP framing (`<` + uint16 LE length for app to radio, `>` for radio to app), one app at a time |
| `src/companion/companion.js` | The companion: command handling, packet handling, contacts, channels, message queue |
| `src/companion/codec.js` | Packet encoding, encryption and MAC, transport codes, advert data, airtime estimates |
| `src/companion/protocol.js` | Command, response, push and error codes |
| `src/companion/store.js` | Owner-only JSON state with atomic, debounced writes |
| `src/receiver.js`, `src/bridge.js` | MQTT connection and bridge envelope, shared with the web preview |

### Protocol coverage

It reports firmware version code 14 (`v1.19.0`, build date `3 Dec 2026`) and answers every companion command with the same reply frames, error codes and length checks as that firmware. `test/companion-parity.test.js` covers the cases where that is easy to get wrong. It supports:

- Device query, app start and self info, name, location, time, adverts (zero-hop and flood), and radio, tuning and other settings (stored and reported back).
- Contacts: added automatically from verified adverts, following the app's manual-add, contact-type and hop-limit settings. Get, add, update, remove, reset path, share, export and import, and advert paths.
- Direct messages with ACKs (`PUSH_CODE_SEND_CONFIRMED`), path learning from path returns, reciprocal paths, multi-ACKs, and the CLI data and CLI command text types. A CLI command from a contact that has the remote CLI permission is run here and answered, as on the firmware. Signed room posts.
- Channels: 40 slots with Public preconfigured. Channel text and channel data, sent and received.
- Repeater and room login, status, telemetry, binary and anonymous requests, path discovery, trace, raw data, raw packets (`CMD_SEND_RAW_PACKET`), control data, flood scopes, signing and stats.
- The companion CLI (`CMD_RUN_CLI_COMMAND`): `ver`, `board`, `get/set name`, `set pin`, `get/set ble.name`, `get/set tz.offset`, the radio settings (`get/set radio`, `freq`, `tx`, `af`, `dutycycle`, `rxdelay`, `txdelay`, `direct.txdelay`, `multi.acks`, `path.hash.mode`, `int.thresh`, `cad`, `agc.reset.interval`, `radio.rxgain`), the GPS commands (answered as on a board without GPS) and `reboot`. Replies use the firmware's wording and number formatting.
- Reboot (`CMD_REBOOT` with "reboot") drops the app connection and clears what a restart clears; the service keeps running. Factory reset (`CMD_FACTORY_RESET` with "reset") wipes contacts, channels, settings and queued messages, then drops the connection.
- Incoming messages wait for the app (`PUSH_CODE_MSG_WAITING`, then "sync next message") and survive restarts. Every bridged packet also goes to the app's RX log.

### Differences from a hardware companion

- There is no radio. Radio parameters and TX power are stored but only affect the ACK timeout estimates sent to the app. SNR and RSSI read 0, and the battery always reads 4.2 V.
- It never repeats packets. Client repeat mode is stored and reported back (on the allowed repeat frequencies, as on the firmware) but has no effect.
- One app connection at a time. A new connection replaces the old one, as in the firmware.
- Private key import is disabled, as in firmware builds without `ENABLE_PRIVATE_KEY_IMPORT`. Key export (the firmware's 64-byte private key) is disabled unless `ALLOW_KEY_EXPORT=1`.
- Factory reset keeps the node's identity key, which belongs to the service configuration. The firmware erases it and makes a new one.
- The clock is the host clock. "Set time" with a time before it is refused, as on the firmware, and a later time is accepted but not applied, so keep the host on NTP.
- The offline message queue holds 256 messages instead of 16, and survives restarts. When it is full it drops messages the way the firmware does: the oldest channel message first, otherwise the new message.
- A few firmware quirks are not copied: sending on an unconfigured channel slot is refused with `ERR_CODE_NOT_FOUND` rather than encrypted with an all-zero key, and names and channel text are cut at a UTF-8 character boundary rather than mid-character.

## Security

- The TCP port has no authentication or encryption, like WiFi companion firmware. Anyone who can reach it controls the node, including sending as this identity and reading its messages. Only use it on a trusted LAN and never forward it from the internet. `TCP_ALLOW` refuses non-private addresses by default, but everyone on the LAN (or on a guest or public Wi-Fi network you join) can still connect: narrow `TCP_ALLOW` to your own devices or subnet where you can.
- Anything published to the broker may be transmitted over LoRa by the gateway. Only enable `ENABLE_SEND` with the bridge operator's authorization.
- Broker submission does not prove the gateway transmitted a packet. Only an ACK confirms that a direct message was delivered.
- Do not run the TCP companion and the web preview with the same `STATE_DIR` at the same time. Both would answer as the same identity.

## Troubleshooting

- **The app can't connect**: use one of the addresses in the `Connect apps to` log line, check that `TCP_HOST` is not `127.0.0.1`, and that the host firewall allows the port. A `Refused connection from ...: not in TCP_ALLOW` log line means the app's address must be added to `TCP_ALLOW` (for example a VPN or Tailscale address). On Windows, make sure the network is set to Private.
- **The companion does not start**: open the settings page; it shows the error. The log (see [Install](#install)) has the details.
- **The settings page does not open**: check that the service is running, and that nothing else uses port 5050 (the log says `Settings page unavailable`). Change `UI_PORT` in the configuration file if needed.
- **The port changed in the settings page and Linux apps cannot connect**: the installer opened the original port in ufw or firewalld. Run the installer again, or open the new port yourself. (Windows and macOS allow the program rather than a port.)
- **Sending fails with "disabled"**: start with `ENABLE_SEND=1`.
- **Sending fails with a bad-state error**: the bridge is disconnected. The log shows `Bridge reconnecting` or `Bridge error`; check `MQTT_URL` and the credentials.
- **Nothing is received**: check that `BRIDGE_SECRET` matches the gateway. With a wrong secret every packet fails the envelope checksum and is dropped. The app's RX log shows every packet that decoded.
- **Messages are not delivered**: other nodes only learn about you from an advert, and you only get a DM ACK if the gateway transmitted the message and the recipient's reply reached a bridged gateway.
- **"Unsafe state directory" at startup**: run `chmod 700` on it and make sure this user owns it.

## Releases

Every push to `main` runs `.github/workflows/build.yml`. Linux and Windows each have their own chain: build, then on a runner of that system, an install of the built release as a service, the setup finished through the settings page, a connection over the runner's LAN address, an upgrade that must keep the identity, and an uninstall. Once the unit tests pass the workflow creates a GitHub release tagged `v<major>.<minor>.<run number>` (major and minor from `package.json`), and each system's downloads are added to it as soon as its own chain passes, with a `SHA256SUMS-<system>.txt` file. One system's failure does not hold up the other; its downloads are simply missing from that release. Pull requests run the same checks without releasing. macOS builds are switched off in the workflow for now because GitHub's macOS runners were too often unavailable; the workflow file says how to switch them back on.

`npm run build` makes the archives for the current system in `dist/`; `node scripts/build.mjs --targets linux-x64,linux-arm64,win-x64` cross-builds others (macOS archives must be built on macOS, which signs them ad hoc). The build bundles `src/bin.js` with esbuild and injects it into the official Node.js binary for each target as a [single executable application](https://nodejs.org/api/single-executable-applications.html), downloading those binaries from nodejs.org and checking them against the release's `SHA256SUMS.txt`. The binaries are not signed with a developer certificate, so Windows SmartScreen may warn on first run and macOS needs the quarantine flag removed (the installer does this).

## Testing

```sh
npm test
```

The tests use an in-process broker on loopback and never connect to a configured broker. They include:

- Cryptographic vectors generated independently of this code, for the bridge envelope, channel messages and direct messages.
- Cross-checks of the companion's encoders and decoders against those vector-tested ones.
- An end-to-end test: two virtual companions on one broker, each driven over TCP the way an app would. It covers the handshake, adverts, contact sync, DMs with ACKs and path learning, channel messages, channel configuration, signing, read-only mode and persistence across a restart.

The `meshcore` Python client library (used by meshcore-cli) was also checked by hand against two running companions. Interoperability with a real gateway and radio must still be checked on the target network.

## Web preview

`npm start` runs the earlier browser UI for channel chat, direct messages and room login. It uses the same `MQTT_URL`, `BRIDGE_SECRET`, `MQTT_USERNAME`, `MQTT_PASSWORD`, `STATE_DIR`, `CHANNEL_KEY` and `CHANNEL_NAME` variables, plus:

- `HOST` (default `127.0.0.1`) and `PORT` (default `8080`).
- `ENABLE_SEND=1` to allow sending. Sending is disabled by default.

Open `http://127.0.0.1:8080`. Without a channel key, it counts valid packets but does not display channel messages. On first run, `CHANNEL_KEY` and `CHANNEL_NAME` are imported into its channel store. Later environment changes do not overwrite stored channels.

The HTTP server has no authentication or TLS: anyone who can reach it can read and, when enabled, send messages. Same-origin checks are not user authentication. Do not expose it on the internet or an untrusted network.

## Remaining work

- Test with a real bridge gateway and radio. Whether a bridged packet is retransmitted depends on the gateway and repeater settings, region policy, queue capacity and radio availability.
- Private key import (needs Ed25519 signing from an expanded key), and keep-alive for room connections (which the companion firmware does not use either).
- Encrypted key storage.
