# MeshCore Virtual Companion

A software MeshCore companion radio for the LAN. MeshCore apps connect to it as they would to a WiFi companion, over TCP on port 5000. It sends and receives mesh packets through an authorized EastMesh MQTT bridge instead of a LoRa radio.

```
MeshCore app ──TCP:5000──▶ virtual companion ──MQTT──▶ broker ──▶ bridge gateway node ──LoRa──▶ mesh
 (phone, CLI)              (this project)                                  (real radio)
```

The project has two programs:

- **TCP companion** (`npm run companion`): the main mode, described below.
- **Web preview** (`npm start`): the earlier experimental browser UI for channel chat. See [Web preview](#web-preview).

## Quick start

Requires Node.js 20 or later.

```sh
npm ci
MQTT_URL=mqtt://broker.lan:1883 BRIDGE_SECRET='...' ENABLE_SEND=1 TCP_HOST=192.168.1.20 npm run companion
```

Set `TCP_HOST` to this machine's LAN address. The default, `127.0.0.1`, cannot be reached from a phone. On start it logs its public key prefix, name and listening address:

```
Bridge connected
Companion 7c7f6738 "7c7f6738" listening on 192.168.1.20:5000
Transmitting through the bridge is enabled.
```

### Connect an app

- **MeshCore app**: add a new connection of type TCP/WiFi, with the `TCP_HOST` address and port `5000`.
- **meshcore-cli**: `meshcore-cli -t 192.168.1.20 -p 5000 infos`
- **meshcore_py**: `await MeshCore.create_tcp("192.168.1.20", 5000)`

On first run the node is named after its public key prefix. Set a name in the app, then send an advert so others can find you.

## Configuration

Set these in the process environment, never in files committed to git.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MQTT_URL` | required | Broker URL, `mqtt://` or `mqtts://` |
| `BRIDGE_SECRET` | required | The bridge secret configured on the gateway: at most 15 UTF-8 bytes, may be empty |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | | Broker credentials |
| `TCP_HOST` | `127.0.0.1` | Address to listen on. Use a specific LAN interface address, not `0.0.0.0`, unless every network on the host is trusted |
| `TCP_PORT` | `5000` | The same default port as WiFi companion firmware |
| `ENABLE_SEND` | `0` | `1` allows transmitting through the bridge. Without it the app can read, but adverts, messages and requests get `RESP_CODE_DISABLED` and incoming DMs are not acknowledged |
| `STATE_DIR` | `./state` | Persistent state. It must be owned by this user, with mode `0700` |
| `TX_INTERVAL_MS` | `100` | Minimum gap between packets published to the bridge |
| `ALLOW_KEY_EXPORT` | `0` | `1` allows the app's "export private key" command |
| `CHANNEL_KEY`, `CHANNEL_NAME` | | First run only: one extra channel (16- or 32-byte hex key) after Public. If the web preview has saved channels in `STATE_DIR`, those are imported instead |

### State

`STATE_DIR` holds:

- `identity.key`: the node's Ed25519 seed. This file *is* the node's identity; losing it means a new node.
- `companion.json`: name and settings, contacts with their learned paths, channels, and messages waiting for the app.

Keys are stored unencrypted in owner-only files. Back the directory up somewhere secure.

### Run as a service

An example systemd unit. Keep the secrets in an environment file with mode `0600`:

```ini
# /etc/systemd/system/meshcore-companion.service
[Unit]
Description=MeshCore virtual companion
After=network-online.target
Wants=network-online.target

[Service]
User=meshcore
WorkingDirectory=/opt/meshcore-virtual-companion
EnvironmentFile=/etc/meshcore-companion.env
Environment=STATE_DIR=/var/lib/meshcore-companion
ExecStart=/usr/bin/node src/companion-main.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Create the state directory owned by `meshcore` with mode `0700` before the first start.

## How it works

The bridge carries raw mesh packets on the MQTT topic `meshcore/bridge/packets`. Each message is the EastMesh bridge envelope (`src/helpers/bridges/MQTTBridge.cpp`, `BridgeBase.cpp`): `0xc03e`, then a big-endian Fletcher-16 checksum and the serialized packet, with the checksum and packet XORed with the bridge secret. XOR and Fletcher-16 are **not cryptographic protection or authentication**. Broker credentials and network isolation remain essential.

The companion does what the firmware's `examples/companion_radio/MyMesh.cpp` and `helpers/BaseChatMesh.cpp` do on a radio. It decrypts and verifies the packets addressed to it, and answers with ACKs and path returns. For the app, it queues messages and pushes notifications. When the app asks it to send, it builds the packets and publishes them for the gateway to transmit. Packets it publishes are marked as seen, so the broker's echo and repeated copies are ignored.

| File | Purpose |
| --- | --- |
| `src/companion-main.js` | Entrypoint: configuration, state directory, MQTT bridge and TCP server |
| `src/companion/tcp.js` | TCP framing (`<` + uint16 LE length for app to radio, `>` for radio to app), one app at a time |
| `src/companion/companion.js` | The companion: command handling, packet handling, contacts, channels, message queue |
| `src/companion/codec.js` | Packet encoding, encryption and MAC, transport codes, advert data, airtime estimates |
| `src/companion/protocol.js` | Command, response, push and error codes |
| `src/companion/store.js` | Owner-only JSON state with atomic, debounced writes |
| `src/receiver.js`, `src/bridge.js` | MQTT connection and bridge envelope, shared with the web preview |

### Protocol coverage

It reports firmware version code 14 and supports:

- Device query, app start and self info, name, location, time, adverts (zero-hop and flood), and radio, tuning and other settings (stored and reported back).
- Contacts: added automatically from verified adverts, following the app's manual-add, contact-type and hop-limit settings. Get, add, update, remove, reset path, share, export and import, and advert paths.
- Direct messages with ACKs (`PUSH_CODE_SEND_CONFIRMED`), path learning from path returns, reciprocal paths, multi-ACKs, and the CLI data and CLI command text types. Signed room posts.
- Channels: 40 slots with Public preconfigured. Channel text and channel data, sent and received.
- Repeater and room login, status, telemetry, binary and anonymous requests, path discovery, trace, raw data, raw packets, control data, flood scopes, signing, stats and a small CLI (`ver`, `board`, `get/set name`, `clock`, `get radio`, `get public.key`).
- Incoming messages wait for the app (`PUSH_CODE_MSG_WAITING`, then "sync next message") and survive restarts. Every bridged packet also goes to the app's RX log.

### Differences from a hardware companion

- There is no radio. Radio parameters and TX power are stored but only affect the ACK timeout estimates sent to the app. SNR and RSSI read 0, and the battery always reads 4.2 V.
- It never repeats packets, and refuses client repeat mode.
- One app connection at a time. A new connection replaces the old one, as in the firmware.
- Private key import and factory reset are disabled. Key export is disabled unless `ALLOW_KEY_EXPORT=1`.
- The clock is the host clock. "Set time" is accepted but ignored, so keep the host on NTP.

## Security

- The TCP port has no authentication or encryption, like WiFi companion firmware. Anyone who can reach it controls the node, including sending as this identity and reading its messages. Bind it only to a trusted LAN interface and never expose it to the internet. A firewall rule limiting port 5000 to known devices is a good idea.
- Anything published to the broker may be transmitted over LoRa by the gateway. Only enable `ENABLE_SEND` with the bridge operator's authorization.
- Broker submission does not prove the gateway transmitted a packet. Only an ACK confirms that a direct message was delivered.
- Do not run the TCP companion and the web preview with the same `STATE_DIR` at the same time. Both would answer as the same identity.

## Troubleshooting

- **The app can't connect**: check that `TCP_HOST` is the LAN address the phone can reach, not `127.0.0.1`, and that the host firewall allows the port.
- **Sending fails with "disabled"**: start with `ENABLE_SEND=1`.
- **Sending fails with a bad-state error**: the bridge is disconnected. The log shows `Bridge reconnecting` or `Bridge error`; check `MQTT_URL` and the credentials.
- **Nothing is received**: check that `BRIDGE_SECRET` matches the gateway. With a wrong secret every packet fails the envelope checksum and is dropped. The app's RX log shows every packet that decoded.
- **Messages are not delivered**: other nodes only learn about you from an advert, and you only get a DM ACK if the gateway transmitted the message and the recipient's reply reached a bridged gateway.
- **"Unsafe state directory" at startup**: run `chmod 700` on it and make sure this user owns it.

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
