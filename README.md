# MeshCore Virtual Companion

LAN-only software MeshCore companion that uses an authorized EastMesh MQTT bridge instead of a LoRa radio.

## Status

There are two ways to run it:

- **TCP companion (`npm run companion`)**: a software MeshCore companion radio. MeshCore apps (the phone/desktop app over its TCP/WiFi connection, `meshcore-cli`, `meshcore_py`, `meshcore.js`) connect to it as they would to a WiFi companion on port 5000. Mesh packets go through the MQTT bridge instead of a LoRa radio. This is the main mode.
- **Web preview (`npm start`)**: the earlier experimental browser UI for channel chat. Do not run it at the same time as the TCP companion with the same `STATE_DIR`: both would answer for the same identity.

The envelope follows the EastMesh firmware `src/helpers/bridges/MQTTBridge.cpp` and `BridgeBase.cpp`: `0xc03e`, then a big-endian Fletcher-16 checksum and serialized mesh packet, with the checksum and packet XORed using the bridge secret. XOR and Fletcher-16 are **not cryptographic protection or authentication**. Broker credentials and network isolation remain essential.

## Test

Requires Node.js 20+:

```sh
npm ci
npm test
```

The transport test uses an in-process broker bound to loopback on an ephemeral port. It never connects to a configured production broker.

## Run the TCP companion

```sh
MQTT_URL=mqtt://broker.lan:1883 BRIDGE_SECRET=... ENABLE_SEND=1 TCP_HOST=192.168.1.20 npm run companion
```

Then, in the MeshCore app, add a TCP/WiFi connection to `TCP_HOST` on port 5000 (or `meshcore-cli -t 192.168.1.20 -p 5000`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `MQTT_URL`, `BRIDGE_SECRET` | required | Broker and bridge secret, as for the web preview |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | | Broker credentials |
| `TCP_HOST` | `127.0.0.1` | Address the companion listens on. Set it to the LAN interface address for a phone to reach it |
| `TCP_PORT` | `5000` | Same default port as WiFi companion firmware |
| `ENABLE_SEND` | `0` | `1` lets the companion transmit through the bridge. Without it, the app can read but anything that would transmit gets `RESP_CODE_DISABLED` |
| `STATE_DIR` | `./state` | Identity, contacts, channels and queued messages (`identity.key`, `companion.json`). Must be mode 0700 |
| `TX_INTERVAL_MS` | `100` | Minimum gap between packets published to the bridge |
| `ALLOW_KEY_EXPORT` | `0` | `1` allows the app's "export private key" command |
| `CHANNEL_KEY`, `CHANNEL_NAME` | | Extra channel added on first run, after Public (channels saved by the web preview are imported instead, if present) |

It implements the firmware's companion protocol (version code 14) following `examples/companion_radio/MyMesh.cpp` and `BaseChatMesh.cpp`:

- Device query, app start/self info, name, location, time, advert (zero-hop and flood), and radio/tuning/other settings (stored and reported back).
- Contacts: auto-add from verified adverts (with manual-add and auto-add type/hop settings), get/add/update/remove, reset path, share, export/import, and advert paths.
- Direct messages with ACKs (`PUSH_CODE_SEND_CONFIRMED`), path learning from path returns, reciprocal paths, multi-ACKs, and CLI data/command text types.
- Channels: 40 slots, with Public preconfigured. Channel text and channel data send/receive.
- Repeater/room login, status, telemetry, binary and anonymous requests, path discovery, trace, raw data, raw packets, control data, flood scopes, signing, stats and a small CLI.
- Incoming messages queue for the app (`PUSH_CODE_MSG_WAITING` / sync next message) and persist across restarts. Every bridged packet is also pushed to the app's RX log.

Differences from a hardware companion:

- There is no radio. Radio parameters and TX power are only stored, and only affect the ACK timeout estimates sent to the app. SNR and RSSI are reported as 0. The battery always reads 4.2 V.
- It never repeats packets. Client repeat mode is refused.
- One app connection at a time; a new connection replaces the old one, like the firmware.
- Private key import and factory reset are disabled. Key export is disabled unless `ALLOW_KEY_EXPORT=1`.
- Its clock is the host clock. "Set time" is accepted but ignored.

The TCP port has no authentication or encryption, just like WiFi companion firmware. Anyone who can reach it controls the node, including sending as this identity. Bind it only to a trusted LAN interface; never expose it to the internet. Broker submission does not prove the gateway transmitted a packet. Only an ACK confirms delivery of a direct message.

## Run the web preview

Supply configuration via your local process environment, not via files committed to git. `MQTT_URL` (for example `mqtt://127.0.0.1:1883`) and `BRIDGE_SECRET` are required. Optional variables: `MQTT_USERNAME`, `MQTT_PASSWORD`, `CHANNEL_KEY` (16- or 32-byte key in hex), `CHANNEL_NAME`, `HOST` (default 127.0.0.1), and `PORT` (default 8080). Without a channel key the app counts valid packets but does not display channel messages. Sending is disabled by default; set `ENABLE_SEND=1` to enable it for a configured channel. A global 10-second send interval limits airtime; messages go to the shared bridge and may be retransmitted over LoRa. Start with `npm start`. By default, open `http://127.0.0.1:8080`. To use a trusted LAN, set `HOST` to the specific local network interface address. The HTTP server has no authentication or TLS: everyone who can reach that address can read and, when enabled, send channel messages. Same-origin controls are not user authentication. Do not expose it on the internet or an untrusted network.

The persistent state directory defaults to `./state` and can be changed with `STATE_DIR`. It must be owned by the service user and inaccessible to group/others. Identity keys and channel keys are stored unencrypted in owner-only files; back up the directory securely. On first run, `CHANNEL_KEY` and `CHANNEL_NAME` are imported into the channel store. Later environment changes do not overwrite stored channels.

The bridge and channel tests include independently generated cryptographic vectors, and the integration tests use a disposable broker. Hardware/radio interoperability and end-to-end delivery must still be checked on the target network.

## Remaining work

- Test against a real bridge gateway and radio. The automated tests use two virtual companions on an in-process broker, and the `meshcore` Python client library was checked against it by hand. Whether a bridged packet is retransmitted depends on the gateway and repeater settings, region policy, queue capacity and radio availability.
- Private key import (needs Ed25519 signing from an expanded key), and keep-alive for room connections (also unused by the companion firmware).
- Secure key storage. Keys are stored unencrypted in owner-only files.
