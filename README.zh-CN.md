# MuseBridge

[English](README.md) | 简体中文

> **[第一次部署扩展网关？从中文安装指南开始](gateway/README.md)**
> 支持主人私聊收文件、群引用看图、表情包、消息合并和可选流式。用 `npm run gateway:doctor` 自检，`npm run start:gateway` 启动。下文介绍原版 `npm start`，同一机器人只运行一个入口。

一个非官方、自部署的轻量桥接项目：通过 **QQ 官方机器人 API v2（WebSocket）** 与官方 [Meta Muse Gadget Linux SDK](https://github.com/meta/muse-gadget-sdk)，将**原生 Meta Muse** 接入 QQ，完整保留 Muse 原生人格、专属侧聊上下文、记忆与工具能力，并支持在**无蓝牙的云端 Linux VPS（如 AWS EC2 Ubuntu 24.04）**上长期稳定运行。

> **免责声明（非官方社区项目）**
> MuseBridge 是个人、非商业性质的独立开源项目，与 Meta Platforms, Inc.（Muse）及腾讯（QQ）**无任何官方关联、授权或背书**。
> - 上游 `meta/muse-gadget-sdk` 源码遵循 Apache-2.0 许可，但 **Muse Gadget SDK Token** 受独立的 [Muse Gadget SDK Token Terms of Use](https://gadgets.muse.ai/sdk-terms) 约束（**仅限个人非商业用途、仅限访问本人 Muse 账号**）。
> - 本仓库**不包含任何密钥、托管服务或第三方 SDK 源码**。使用者须自行在 [QQ 开放平台](https://q.qq.com) 注册机器人并在 [gadgets.muse.ai](https://gadgets.muse.ai) 申请个人 SDK Token。

## 核心特性

- **原生 Muse 体验**：将 QQ 对话路由至**专属 Muse 侧聊（`--session-id`）**，而非无状态的第三方模型套壳，优先保留原生人格、记忆与工具能力。
- **云端无蓝牙运行**：支持**异机蓝牙配对**——先在本地带蓝牙 LE 的 Linux/WSL2 主机完成配对，再通过 `age` 加密迁移配对态至无蓝牙云端 VPS。
- **零外部运行依赖**：完全基于 Node.js 22+ 原生能力（`WebSocket`、`fetch`、`node:child_process`、`node:sqlite`、`node:test`），无需安装庞大依赖树。
- **默认安全关闭（Fail-Closed）**：
  - 启动时强制要求配置主人单聊白名单（`QQ_ALLOWED_USER_OPENIDS`）。
  - **群聊默认关闭**（`ENABLE_GROUP_CHAT=false`），开启时强制配置群白名单且必须绑定与私聊不同的独立侧聊 ID。
  - 严格通过 `execFile` 参数数组调用 `musegadget send-user-msg`（杜绝 Shell 注入），正确识别退出码 `3`（超时或仍在生成），避免盲目重发引发重复副作用。
  - 提供加固后的 `systemd` 模板，通过独立 `musebridge` 用户与 `muse-gadget` 组权限隔离桥接凭据与 SDK 命令执行账号。

## 功能状态矩阵

| 能力项 | 当前状态 | 说明 |
| --- | --- | --- |
| QQ 官方机器人 WebSocket + 心跳 + Resume | ✅ 生产已验证 | 持久化 `session_id` 与事件序号 `s`，订阅 `1 << 25` |
| 持久化去重与 JSONL 收件箱 | ✅ 生产已验证 | 仅记录元数据与有界去重表，不落盘敏感密钥 |
| C2C 输入状态（`msg_type=6`） | ✅ 生产已验证 | 预留 `msg_seq=1`，正文从 `msg_seq=2` 开始 |
| 普通文本及分段被动回复 | ✅ 生产已验证 | 遵守单条消息 60 分钟内最多 4 次被动回复限制 |
| 图片入站与 `--image` 转发 | ✅ 生产已验证 | 仅限 HTTPS、魔数校验（JPEG/PNG/GIF/WebP）、≤ 2 MiB、用完即删 |
| 群聊 `@` 回复 | ✅ 生产已验证（默认关闭） | 开源版默认关闭，开启需配置群白名单与独立群侧聊 |
| 原生 Muse 同一侧聊上下文 | ✅ 生产已验证 | 按聊天作用域绑定固定 UUID 侧聊 |
| 跨 App 长期记忆 & 原生工具调用 | ⏳ 能力保留（需按账号验收） | 由原生 Muse 保留，部署后请按文档做专项验收 |
| SQLite WAL 队列 + Unix Socket 增量监听 | 🧪 实验参考（`experimental/`） | 13/13 离线单测通过，尚未在生产默认启用 |
| QQ C2C 流式回复（`/stream_messages`） | ❌ 未启用 | 依赖具体机器人的平台流式授权与计次规则 |
| 图片回传至 QQ | ❌ 未实现 | 当前仅支持文本回复 |

## 系统架构一览

```mermaid
flowchart LR
    U["QQ 用户（主人单聊）"] <--> QQ["QQ 官方机器人 API v2<br/>WebSocket + REST"]
    QQ <--> GW["MuseBridge（Node.js 22）<br/>白名单 · 去重 · Resume · 侧聊串行队列"]
    GW -->|"execFile: musegadget send-user-msg<br/>--session-id ... --wait 180 [--image]"| CLI["musegadget CLI"]
    CLI <-->|"本机 Unix Socket<br/>/run/musegadget/musegadget.sock"| DAEMON["musegadget 守护进程<br/>（云端无蓝牙，已异机配对）"]
    DAEMON <-->|"加密 LinkSession"| MUSE["原生 Meta Muse<br/>（专属侧聊）"]
```

架构演进历程、异机蓝牙配对流程与实验性 SQLite 状态机详见 [docs/architecture.zh-CN.md](docs/architecture.zh-CN.md)。

## 快速开始

### 环境前提

- **Ubuntu 24.04 LTS**（或其他 Linux VPS），已安装 **Node.js 22+**（`node -v`）。
- 已安装官方 [`meta/muse-gadget-sdk`](https://github.com/meta/muse-gadget-sdk)（v0.1.0+）并完成配对（无蓝牙云机请参考 [docs/deployment.zh-CN.md](docs/deployment.zh-CN.md) 的异机配对步骤）。
- 已在 [QQ 开放平台](https://q.qq.com) 注册机器人，开启 WebSocket 模式，并将服务器公网 IPv4 加入 IP 白名单。

### 安装与启动

```bash
git clone https://github.com/5tarry67/MuseBridge.git
cd MuseBridge

# 语法检查与离线测试（不会连接 Muse 或 QQ）
npm run check
npm test

# 配置环境变量与白名单
cp .env.example .env
chmod 600 .env
# 编辑 .env，填入 QQ_APP_ID、QQ_APP_SECRET、QQ_ALLOWED_USER_OPENIDS 与 MUSE_C2C_SESSION_ID

# 启动桥接服务
npm start
```

生产环境 `systemd` 部署、用户权限隔离与完整排查清单请查阅 [docs/deployment.zh-CN.md](docs/deployment.zh-CN.md)。

## 目录结构

```text
MuseBridge/
├── src/
│   ├── index.mjs              # 进程入口与信号优雅退出
│   ├── config.mjs             # .env 读取、fail-closed 参数校验与元数据日志
│   ├── qq/
│   │   ├── qq-api.mjs         # OAuth2 Token 缓存、输入状态、被动回复分段发送
│   │   └── ws-gateway.mjs     # WebSocket Identify、心跳 ACK 与 OpCode 6 Resume
│   ├── muse/
│   │   └── muse-client.mjs    # 安全的 execFile musegadget CLI 封装
│   ├── storage/
│   │   └── jsonl-store.mjs    # JSONL 收件箱、持久化去重表、WS 游标状态
│   └── bridge/
│       ├── media.mjs          # 有界 HTTPS 图片下载器（≤ 2 MiB 魔数校验）
│       └── router.mjs         # 白名单鉴权、侧聊串行队列、快捷指令与主流程编排
├── experimental/              # 参考实现：SQLite WAL 队列与 Unix Socket 增量探针（13 项单测）
├── tools/                     # Linux BLE 预检、异机 age 加密配对与独立测速脚本
├── benchmarks/                # 脱敏后的 WSL2 原生 Muse 延迟参考数据
├── deploy/                    # 加固版 systemd 服务单元模板
├── docs/                      # 中英文架构文档、部署教程与安全合规说明
└── test/                      # 离线单元测试与模拟集成测试
```

## 文档导航

- [架构设计与演进（中文）](docs/architecture.zh-CN.md) | [Architecture & Evolution (EN)](docs/architecture.md)
- [部署与异机蓝牙配对教程（中文）](docs/deployment.zh-CN.md) | [Deployment Guide (EN)](docs/deployment.md)
- [安全隔离、开源许可与平台合规说明](docs/security-and-compliance.md)
- [实验性 SQLite 队列与增量观测器说明](experimental/README.md)

## 开源许可

本项目代码基于 [MIT License](LICENSE) 开源。使用 Meta Muse 与 QQ 开放平台服务时，请同时遵守各自平台的服务条款。
