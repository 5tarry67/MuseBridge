# MuseBridge Architecture & Evolution

[简体中文](architecture.zh-CN.md) | English

## 1. Architecture Evolution

MuseBridge evolved through four engineering iterations before reaching its current native-channel design:

| Stage | Architecture | Key Bottleneck / Lesson |
| --- | --- | --- |
| **1. Scheduled Hook** | QQ WebSocket → `inbox.jsonl` → 5 s periodic hook → Muse → QQ | Mean 2.5 s scan delay plus agent startup & tool overhead (typically 10–30+ s end-to-end). |
| **2. Short-Wait Long-Poll Hook** | 5 s hook polls local inbox every 0.1 s for 4.6 s | Cut idle scan delay by ~97.5% (~62 ms theoretical mean), but still depended on platform hook scheduling and agent-managed completion markers. |
| **3. Batch Reliability & SQLite Lab** | Program-owned batch freezing, 90 s leases, `unknown` recovery (`experimental/`) | Solved message backlog caused by manual completion markers; established fail-closed rules for ambiguous sends. |
| **4. Native Gadget SDK Bridge (Current)** | QQ WebSocket → MuseBridge (Node.js 22) → `musegadget send-user-msg` → Dedicated Muse Side Chat | Eliminates hook scheduling and extra agent file/send tool calls while preserving native Muse persona, side-chat context, memory, and tools. |

## 2. Current Production Architecture

```mermaid
flowchart TD
    subgraph QQ["QQ Official Bot Platform"]
        USER["Owner C2C Chat<br/>(Optional: Allowlisted Group)"]
        WS_API["WebSocket Gateway<br/>Intents: 1 << 25"]
        REST_API["Bot REST API v2<br/>OAuth2 AppAccessToken"]
    end

    subgraph VPS["Headless Linux VPS (Ubuntu 24.04, No Bluetooth)"]
        subgraph BRIDGE["MuseBridge Process (user: musebridge)"]
            GW["src/qq/ws-gateway.mjs<br/>Heartbeat · ACK · Resume"]
            ROUTER["src/bridge/router.mjs<br/>Allowlist · Dedup · Quick Cmds · Serial Queue"]
            MEDIA["src/bridge/media.mjs<br/>HTTPS <= 2 MiB Magic-Byte Check"]
            STORE[("data/<br/>inbox.jsonl · seen-ids.json · ws-state.json")]
            API["src/qq/qq-api.mjs<br/>Typing (seq=1) · Chunked Reply (seq=2..4)"]
            MCLIENT["src/muse/muse-client.mjs<br/>execFile(--session-id, --wait 180, --image)"]
        end

        SOCK["Unix Socket<br/>/run/musegadget/musegadget.sock<br/>(group: muse-gadget)"]
        DAEMON["musegadget Daemon<br/>(Pre-paired State)"]
    end

    subgraph META["Meta Muse Cloud"]
        SIDE["Dedicated Muse Side Chat<br/>(C2C UUID / Separate Group UUID)"]
    end

    USER <--> WS_API
    USER <--> REST_API
    WS_API --> GW --> ROUTER
    ROUTER --> STORE
    ROUTER --> MEDIA
    ROUTER --> API --> REST_API
    ROUTER --> MCLIENT --> SOCK --> DAEMON
    DAEMON <-->|"Encrypted Noise LinkSession"| SIDE
```

### Core Design Principles

1. **Dedicated Side-Chat Isolation**: Never bridge QQ traffic into the user's main Muse chat (concurrent main-chat messages can be mis-correlated). Bind C2C private chat to a dedicated UUID (`MUSE_C2C_SESSION_ID`), and if group chat is explicitly opted in, require a completely separate UUID (`MUSE_GROUP_SESSION_ID`).
2. **Per-Session Serialization**: Only one turn runs in-flight per side chat at a time via an in-memory promise chain in `BridgeRouter`, avoiding interleaved prompts and reply correlation bugs.
3. **Fail-Closed Ambiguity Handling**: `musegadget send-user-msg --wait` returns exit code `3` when timing out or while Muse is still answering. MuseBridge never blindly retries exit code `3`, preventing duplicated side effects or double replies.
4. **QQ Passive Reply Budget**: QQ C2C passive replies are valid for 60 minutes with a maximum of 4 replies per inbound `msg_id`. When typing indicator (`msg_type=6`) succeeds at `msg_seq=1`, reply chunks begin at `msg_seq=2` (at most 3 chunks), keeping deterministic `msg_seq` numbering across transient retries.

## 3. Cross-Machine BLE Pairing Flow

Cloud VPS instances (such as AWS EC2) lack Bluetooth LE hardware. MuseBridge separates one-time pairing from 24/7 operation:

```mermaid
sequenceDiagram
    participant Phone as Muse Phone App (Developer Mode)
    participant Local as Local Linux / WSL2 Host (BLE Adapter)
    participant VPS as Headless Cloud VPS (Ubuntu 24.04)
    participant Muse as Meta Muse Cloud

    Local->>Local: tools/ble-preflight.py (verify BlueZ peripheral role)
    Local->>Local: tools/pair-device.py enter (stage personal SDK token in 0700 dir)
    Local->>Phone: tools/pair-device.py pair (BLE advertise MuseGadgetXXXXXX)
    Phone-->>Local: Complete community device pairing (writes pairing.json)
    Local->>Local: tools/pair-device.py pack (age-encrypt -> paired.tar.age)
    Local->>VPS: Copy paired.tar.age (and verify SHA-256)
    VPS->>VPS: Decrypt with VPS age private key -> musegadget state dir (0600)
    Local->>Local: Securely delete local seed files (never run 2 daemons on 1 identity)
    VPS->>Muse: Start musegadget daemon (no Bluetooth needed after pairing)
```

## 4. Experimental Next-Stage Architecture (`experimental/`)

The `experimental/` directory contains verified offline reference code for two future upgrades (13/13 unit tests passing, not yet enabled in production):

1. **SQLite WAL Queue & Batch State Machine** (`experimental/schema.sql`, `experimental/queue.mjs`):
   ```mermaid
   stateDiagram-v2
       [*] --> pending: ingest(msg_id)
       pending --> claimed: claim() [freeze up to 16 msgs, 90s lease]
       claimed --> submitting: beforeMuse()
       claimed --> dead: reply window expired
       submitting --> waiting: acknowledged(muse_user_id)
       waiting --> ready: ready(answer_ref)
       ready --> sending: beforeQQ() [insert outbox]
       ready --> dead: reply window expired
       sending --> done: settle(qq_remote_id)
       submitting --> unknown: crash / timeout
       waiting --> unknown: crash / timeout
       sending --> unknown: crash / timeout
   ```
   An `unknown` state intentionally blocks further claims on that side chat until an operator checks Muse/QQ remote state, guaranteeing zero blind duplicate replies.

2. **Direct Unix Socket Observer** (`experimental/observe.mjs`):
   Opens two NDJSON connections to `/run/musegadget/musegadget.sock` (`subscribe_chat` + immediate `send_chat`) to observe provisional incremental text updates and correlate task completion without spawning a subprocess per turn.
