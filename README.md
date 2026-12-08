# MeshCore Virtual Companion

Early-stage LAN-only software companion for an authorized EastMesh MQTT bridge.

## Status

This is an **experimental channel chat implementation**, not a full MeshCore companion. It supports a chosen display name, persistent channels and an Ed25519 identity, signed advertisements, and sending and receiving channel messages through MQTT. It discovers contacts from verified adverts. Direct messages, room access and delivery acknowledgements are not yet complete. Messages are held in memory only, and channel-message sender names are not authenticated identities. Broker submission does not prove LoRa transmission or delivery.

The envelope follows the EastMesh firmware `src/helpers/bridges/MQTTBridge.cpp` and `BridgeBase.cpp`: `0xc03e`, then a big-endian Fletcher-16 checksum and serialized mesh packet, with the checksum and packet XORed using the bridge secret. XOR and Fletcher-16 are **not cryptographic protection or authentication**. Broker credentials and network isolation remain essential. The frame decoder validates the envelope, not the MeshCore packet contents.

## Test

Requires Node.js 20+:

```sh
npm ci
npm test
```

The transport test uses an in-process broker bound to loopback on an ephemeral port. It never connects to a configured production broker.

## Run the preview

Supply configuration via your local process environment, not via files committed to git. `MQTT_URL` (for example `mqtt://127.0.0.1:1883`) and `BRIDGE_SECRET` are required. Optional variables: `MQTT_USERNAME`, `MQTT_PASSWORD`, `CHANNEL_KEY` (16- or 32-byte key in hex), `CHANNEL_NAME`, `HOST` (default 127.0.0.1), and `PORT` (default 8080). Without a channel key the app counts valid packets but does not display channel messages. Sending is disabled by default; set `ENABLE_SEND=1` to enable it for a configured channel. A global 10-second send interval limits airtime; messages go to the shared bridge and may be retransmitted over LoRa. Start with `npm start`. By default, open `http://127.0.0.1:8080`. To use a trusted LAN, set `HOST` to the specific local network interface address. The HTTP server has no authentication or TLS: everyone who can reach that address can read and, when enabled, send channel messages. Same-origin controls are not user authentication. Do not expose it on the internet or an untrusted network.

The persistent state directory defaults to `./state` and can be changed with `STATE_DIR`. It must be owned by the service user and inaccessible to group/others. Identity keys and channel keys are stored unencrypted in owner-only files; back up the directory securely. On first run, `CHANNEL_KEY` and `CHANNEL_NAME` are imported into the channel store. Later environment changes do not overwrite stored channels.

The bridge and channel tests include independently generated cryptographic vectors, and the integration tests use a disposable broker. Hardware/radio interoperability and end-to-end delivery must still be checked on the target network.

## Remaining work

- Validate mesh packets against the matching firmware's limits, parse routes and prevent replay/loops.
- Software identities and secure key storage; signed adverts, channels, encrypted direct messages and replies.
- Bridge transmission with deliberate authorization, rate limits, and end-to-end compatibility tests. Firmware source review indicates that group text injected via the bridge needs flood routing with an initially empty path; actual retransmission depends on repeater/gateway settings, region policy, queue capacity, and radio availability. Broker acceptance does not prove radio transmission or delivery.
- A local web service and UI with honest connection/delivery status. No browser access to broker secrets.
- Test with an isolated broker and real bridge/radio before using a live mesh.
