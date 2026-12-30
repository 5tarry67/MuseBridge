# MuseBridge 架构设计与演进

[English](architecture.md) | 简体中文

## 1. 架构演进历程

MuseBridge 经历了四个阶段的工程迭代，最终收敛到当前的原生 Gadget 通道架构：

| 阶段 | 架构形态 | 核心瓶颈与经验 |
| --- | --- | --- |
| **阶段 1：定时 Hook 扫描** | QQ WebSocket → `inbox.jsonl` → 每 5 秒 hook → Muse → QQ | 平均 2.5 秒扫描等待叠加 Agent 启动与工具开销，端到端通常需十几秒至数十秒。 |
| **阶段 2：短等待长轮询 Hook** | 每 5 秒启动 hook，4.6 秒内每 0.1 秒检查本地收件箱 | 空闲首问扫描等待降至理论均值 ~62 ms（-97.5%），但仍受限于平台 hook 调度与 Agent 手工维护完成标记。 |
| **阶段 3：批次可靠性与 SQLite 实验** | 程序冻结批次成员、90s 租约、未知态 `unknown` 保护（`experimental/`） | 解决连续消息合并漏标导致的积压问题，确立“结果未知严禁盲目重发”的状态机规范。 |
| **阶段 4：原生 Gadget SDK 桥接（当前生产）** | QQ WebSocket → MuseBridge（Node.js 22）→ `musegadget send-user-msg` → 专属侧聊 | 跳过自建 hook 调度与多余工具调用，直接复用原生 Muse 的人格、上下文、记忆与工具能力。 |

## 2. 当前生产架构

```mermaid
flowchart TD
    subgraph QQ["QQ 官方机器人平台"]
        USER["主人单聊（默认）<br/>（可选：白名单群聊）"]
        WS_API["WebSocket 网关<br/>Intents: 1 << 25"]
        REST_API["Bot REST API v2<br/>OAuth2 AppAccessToken"]
    end

    subgraph VPS["云端无蓝牙 Linux VPS（Ubuntu 24.04）"]
        subgraph BRIDGE["MuseBridge 进程（独立用户: musebridge）"]
            GW["src/qq/ws-gateway.mjs<br/>心跳 · ACK · 断线 Resume"]
            ROUTER["src/bridge/router.mjs<br/>白名单 · 去重 · 快捷指令 · 侧聊串行队列"]
            MEDIA["src/bridge/media.mjs<br/>HTTPS ≤ 2 MiB 魔数校验下载"]
            STORE[("data/<br/>inbox.jsonl · seen-ids.json · ws-state.json")]
            API["src/qq/qq-api.mjs<br/>输入状态(seq=1) · 分段回复(seq=2..4)"]
            MCLIENT["src/muse/muse-client.mjs<br/>execFile(--session-id, --wait 180, --image)"]
        end

        SOCK["本机 Unix Socket<br/>/run/musegadget/musegadget.sock<br/>（属组: muse-gadget）"]
        DAEMON["musegadget 守护进程<br/>（已载入异机配对态）"]
    end

    subgraph META["Meta Muse 云端"]
        SIDE["专属 Muse 侧聊<br/>（私聊 UUID / 独立群聊 UUID）"]
    end

    USER <--> WS_API
    USER <--> REST_API
    WS_API --> GW --> ROUTER
    ROUTER --> STORE
    ROUTER --> MEDIA
    ROUTER --> API --> REST_API
    ROUTER --> MCLIENT --> SOCK --> DAEMON
    DAEMON <-->|"加密 Noise LinkSession"| SIDE
```

### 核心设计原则

1. **专属侧聊隔离**：绝不把 QQ 消息投递到主聊天（并发使用主聊天可能导致串话）。C2C 单聊绑定固定 UUID（`MUSE_C2C_SESSION_ID`）；若显式开启群聊，强制配置与私聊完全不同的 `MUSE_GROUP_SESSION_ID`。
2. **单侧聊串行队列**：`BridgeRouter` 为每个 `sessionId` 维护内存串行链，确保同一侧聊同一时刻仅有一轮在途，避免回复错位。
3. **Fail-Closed 未知态处理**：官方 `musegadget send-user-msg --wait` 返回退出码 `3` 表示超时或仍在生成。MuseBridge 不会盲目重试退出码 `3`，避免触发重复执行或重复回复。
4. **QQ 被动回复预算控制**：单聊每条原始消息 `msg_id` 具备 60 分钟内最多 4 次被动回复额度。若输入状态（`msg_type=6`）占用 `msg_seq=1`，正文分段严格从 `msg_seq=2` 起分配（最多 3 段），瞬时网络重试复用相同 `msg_seq`。

## 3. 异机蓝牙配对流程

云端 VPS（如 AWS EC2）通常没有蓝牙 LE 硬件。MuseBridge 将“一次性蓝牙配对”与“7×24 云端运行”解耦：

```mermaid
sequenceDiagram
    participant Phone as 手机 Muse App（开发者模式）
    participant Local as 本地 Linux / WSL2（含蓝牙 LE）
    participant VPS as 云端无蓝牙 VPS（Ubuntu 24.04）
    participant Muse as Meta Muse 云端

    Local->>Local: tools/ble-preflight.py（校验 BlueZ Peripheral 广播）
    Local->>Local: tools/pair-device.py enter（在 0700 私有目录暂存 SDK Token）
    Local->>Phone: tools/pair-device.py pair（蓝牙广播 MuseGadgetXXXXXX）
    Phone-->>Local: 完成社区设备配对（生成 pairing.json）
    Local->>Local: tools/pair-device.py pack（age 加密为 paired.tar.age）
    Local->>VPS: 传输 paired.tar.age 并校验 SHA-256
    VPS->>VPS: 使用 VPS 私钥解密至 musegadget 状态目录（0600）
    Local->>Local: 彻底清理本地暂存态（严禁同一身份双机并发运行）
    VPS->>Muse: 启动 musegadget 守护进程（此后云端完全无需蓝牙）
```

## 4. 实验性下一代架构（`experimental/`）

`experimental/` 目录保留了两项已通过 13 项离线单测、尚未在生产默认启用的演进参考实现：

1. **SQLite WAL 队列与批次状态机**（`experimental/schema.sql`、`experimental/queue.mjs`）：
   ```mermaid
   stateDiagram-v2
       [*] --> pending: ingest(msg_id)
       pending --> claimed: claim() [冻结最多16条, 90s租约]
       claimed --> submitting: beforeMuse()
       claimed --> dead: 被动回复窗口过期
       submitting --> waiting: acknowledged(muse_user_id)
       waiting --> ready: ready(answer_ref)
       ready --> sending: beforeQQ() [写入发件箱]
       ready --> dead: 被动回复窗口过期
       sending --> done: settle(qq_remote_id)
       submitting --> unknown: 崩溃 / 超时
       waiting --> unknown: 崩溃 / 超时
       sending --> unknown: 崩溃 / 超时
   ```
   进入 `unknown` 状态后会主动阻塞该侧聊的新领取，直到维护者核对 Muse 与 QQ 远端结果，杜绝盲目重发。

2. **Unix Socket 增量观测器**（`experimental/observe.mjs`）：
   通过两条本地 NDJSON 连接直连 `/run/musegadget/musegadget.sock`（`subscribe_chat` + 即时 `send_chat`），支持 ACK 前事件缓存与双序号空间去重，为后续减少子进程开销与评估流式能力提供实验基座。
