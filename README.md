# MuseBridge

English | [简体中文](README.zh-CN.md)

> **[部署扩展网关 · 中文快速上手](gateway/README.md)** · The optional gateway adds owner-only uploads, quoted group images, stickers, follow-ups and opt-in streaming. Use `npm run gateway:doctor` and `npm run start:gateway`. The original `npm start` entry and its feature matrix below are unchanged. Run one entry per bot.

An unofficial, self-hosted bridge that connects **QQ Official Bot API v2** (WebSocket) to **native Meta Muse** via the official [Meta Muse Gadget Linux SDK](https://github.com/meta/muse-gadget-sdk), preserving Muse's native persona, dedicated side-chat context, memory, and tool capabilities—even on a **headless cloud VPS without Bluetooth**.

> **Disclaimer (Unofficial Community Project)**
> MuseBridge is an independent, personal, non-commercial open-source project. It is **not** affiliated with, endorsed by, or supported by Meta Platforms, Inc. (Muse) or Tencent (QQ).
> - The upstream `meta/muse-gadget-sdk` source code is licensed under Apache-2.0, while **Muse Gadget SDK Tokens** are governed separately by the [Muse Gadget SDK Token Terms of Use](https://gadgets.muse.ai/sdk-terms) (**personal, non-commercial use with your own Muse account only**).
> - MuseBridge ships **no credentials, no hosted service, and no vendored SDK code**. You must register your own QQ Bot on [QQ Open Platform](https://q.qq.com) and pair your own Muse account.

## Highlights

- **Native Muse Experience**: Routes QQ messages into a dedicated Muse side chat (`--session-id`) rather than calling a stateless third-party LLM wrapper.
- **Headless Cloud Operation**: Supports **cross-machine BLE pairing** (pair once on a local Bluetooth-capable Linux/WSL2 machine, transfer the `age`-encrypted state to a headless Ubuntu 24.04 VPS).
- **Zero External Runtime Dependencies**: Built entirely on Node.js 22+ built-ins (`WebSocket`, `fetch`, `node:child_process`, `node:sqlite`, `node:test`).
- **Fail-Closed Security Defaults**:
  - Owner C2C OpenID allowlist required at startup.
  - Group chat **disabled by default** (`ENABLE_GROUP_CHAT=false`) and requires a separate allowlist + isolated group side-chat ID.
  - Calls `musegadget send-user-msg` strictly via `execFile` argument arrays (zero shell interpolation) and handles SDK exit code `3` (timeout/partial) without unsafe blind retries.
  - Dedicated `systemd` service template isolates bridge secrets (`musebridge` user) from the SDK command account (`muse-gadget`).

## Feature Status Matrix

| Capability | Status | Notes |
| --- | --- | --- |
| QQ Bot API v2 WebSocket + Heartbeat + Resume | Verified in production | Persisted `session_id` & `seq`, `intents = 1 << 25` |
| Persistent deduplication & JSONL inbox | Verified in production | Metadata-only JSONL + bounded `seen-ids.json` |
| C2C Typing Indicator (`msg_type=6`) | Verified in production | Reserves `msg_seq=1`; plain text starts at `msg_seq=2` |
| Plain text & chunked passive replies | Verified in production | Respects 60 min / 4 replies passive window |
| Inbound image forwarding (`--image`, ≤ 2 MiB) | Verified in production | HTTPS-only, magic-byte validated (JPEG/PNG/GIF/WebP), auto-cleaned |
| Group `@` replies | Verified in production (Opt-in) | **Disabled by default** in open-source build; requires isolated side chat |
| Native Muse side-chat context | Verified in production | Dedicated UUID per chat scope |
| Cross-app long-term memory & native tools | Preserved (verify per account) | Retained by native Muse; run your own acceptance checks |
| SQLite WAL queue + Unix socket incremental probe | Experimental (`experimental/`) | 13/13 offline tests pass; not yet enabled in production |
| QQ C2C streaming replies (`/stream_messages`) | Not enabled | Depends on bot-level platform authorization |
| Sending images back to QQ | Not implemented | Text replies only for now |

## Architecture Overview

```mermaid
flowchart LR
    U["QQ User (Owner C2C)"] <--> QQ["QQ Official Bot API v2<br/>WebSocket + REST"]
    QQ <--> GW["MuseBridge (Node.js 22)<br/>Allowlist · Dedup · Resume · Serial Queue"]
    GW -->|"execFile: musegadget send-user-msg<br/>--session-id ... --wait 180 [--image]"| CLI["musegadget CLI"]
    CLI <-->|"Unix Socket<br/>/run/musegadget/musegadget.sock"| DAEMON["musegadget Daemon<br/>(Headless VPS, Pre-paired)"]
    DAEMON <-->|"Encrypted LinkSession"| MUSE["Native Meta Muse<br/>(Dedicated Side Chat)"]
```

See [docs/architecture.md](docs/architecture.md) for the architecture evolution, cross-machine BLE pairing flow, and the experimental SQLite state machine.

## Quick Start

### Prerequisites

- **Ubuntu 24.04 LTS** (or similar Linux VPS) with **Node.js 22+** (`node -v`).
- Official [`meta/muse-gadget-sdk`](https://github.com/meta/muse-gadget-sdk) (v0.1.0+) installed and paired (see [docs/deployment.md](docs/deployment.md) for headless cross-machine BLE pairing).
- A **QQ Official Bot** registered on [q.qq.com](https://q.qq.com) with WebSocket mode enabled and your VPS IPv4 added to the IP allowlist.

### Install & Run

```bash
git clone https://github.com/5tarry67/MuseBridge.git
cd MuseBridge

# Verify Node.js 22+ and run offline test suite (no network calls)
npm run check
npm test

# Configure credentials & allowlist
cp .env.example .env
chmod 600 .env
# Edit .env with your QQ_APP_ID, QQ_APP_SECRET, QQ_ALLOWED_USER_OPENIDS, and MUSE_C2C_SESSION_ID

# Start the bridge
npm start
```

For production `systemd` deployment with user/group privilege isolation, follow [docs/deployment.md](docs/deployment.md).

## Project Layout

```text
MuseBridge/
├── src/
│   ├── index.mjs              # Process entrypoint & graceful shutdown
│   ├── config.mjs             # .env loader, fail-closed validation, metadata logger
│   ├── qq/
│   │   ├── qq-api.mjs         # OAuth2 token cache, typing indicator, chunked replies
│   │   └── ws-gateway.mjs     # WebSocket Identify, Heartbeat+ACK, OpCode 6 Resume
│   ├── muse/
│   │   └── muse-client.mjs    # Safe execFile wrapper for musegadget CLI
│   ├── storage/
│   │   └── jsonl-store.mjs    # JSONL inbox, persisted dedup ring, WS cursor
│   └── bridge/
│       ├── media.mjs          # Bounded HTTPS image downloader (<= 2 MiB)
│       └── router.mjs         # Allowlists, per-session serialization, quick commands
├── experimental/              # Reference SQLite WAL queue & Unix socket observer (13 tests)
├── tools/                     # Linux BLE preflight, cross-machine age pairing, latency benchmark
├── benchmarks/                # Sanitized WSL2 native Muse timing logs
├── deploy/                    # Hardened systemd unit template
├── docs/                      # Architecture, deployment, security & compliance guides
└── test/                      # Offline unit & mocked integration tests
```

## Documentation

- [Architecture & Evolution (EN)](docs/architecture.md) | [架构设计与演进 (中文)](docs/architecture.zh-CN.md)
- [Deployment & Cross-Machine BLE Pairing (EN)](docs/deployment.md) | [部署与异机蓝牙配对教程 (中文)](docs/deployment.zh-CN.md)
- [Security, Licensing & Compliance](docs/security-and-compliance.md)
- [Experimental SQLite Queue & Observer](experimental/README.md)

## License

Released under the [MIT License](LICENSE). Note that your access to Meta Muse and QQ Open Platform remains subject to their respective Terms of Use.
