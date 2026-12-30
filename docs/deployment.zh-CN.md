# MuseBridge 部署与异机蓝牙配对教程

[English](deployment.md) | 简体中文

本教程介绍如何在无蓝牙的 **Ubuntu 24.04 LTS 云端 VPS**（例如 AWS 东京 EC2）上，通过**异机蓝牙配对**与官方 [`meta/muse-gadget-sdk`](https://github.com/meta/muse-gadget-sdk)（v0.1.0+）完成 **MuseBridge** 的隔离部署。

---

## 1. 环境准备

1. **云端 VPS**：Ubuntu 24.04 LTS，已安装 Node.js 22+（`node -v`）、Python 3.12+、`git` 与 `age`（`sudo apt-get install -y age`）。
2. **本地配对主机（仅配对时使用一次）**：带蓝牙 LE 的 Linux 机器或 Windows WSL2（通过 `usbipd-win` 透传 USB 蓝牙适配器），需安装 `python3-dbus`、`python3-gi`、`bluez` 与 `age`。
3. **个人 Muse 账号**：
   - 在手机 Muse App 中开启：**Settings → Devices → Developer mode → Allow community devices**。
   - 阅读 [Muse Gadget SDK Token Terms of Use](https://gadgets.muse.ai/sdk-terms) 后，前往 [gadgets.muse.ai/settings/sdk-tokens](https://gadgets.muse.ai/settings/sdk-tokens) 生成个人 SDK Token。
4. **QQ 官方机器人**：
   - 前往 [QQ 开放平台](https://q.qq.com) 注册并创建机器人，事件接收方式选择 **WebSocket**；
   - 在「开发基础设置 → IP 白名单」填入 VPS 公网 IPv4；
   - 在「内部体验号码」中添加自己的 QQ 号，记下 `AppID`、`AppSecret` 和你的 `user_openid`。

---

## 2. 安装官方 `meta/muse-gadget-sdk`

MuseBridge **不包含** SDK 源码，请按官方仓库说明直接安装（参考 [linux/README.md](https://github.com/meta/muse-gadget-sdk/blob/main/linux/README.md)）：

```bash
git clone https://github.com/meta/muse-gadget-sdk.git ~/muse-gadget-sdk
# 按 ~/muse-gadget-sdk/linux/README.md 中的官方步骤安装 Python Linux SDK 及守护进程
```

> **版本说明**：当前已实测兼容 `meta/muse-gadget-sdk` `0.1.0`（含 `decedeb`、`3e01d76`、`e03fbcc` 系列 Python 实现）。

---

## 3. 异机蓝牙配对（本地蓝牙主机 → 云端无蓝牙 VPS）

> **切勿在两台机器上同时使用同一配对身份运行守护进程。** 迁移到 VPS 后请立即删除本地暂存的配对目录。

### 步骤 3.1：在云端 VPS 生成临时 `age` 密钥对

```bash
# 在 VPS 上执行
age-keygen -o ~/.age-transfer.key
chmod 600 ~/.age-transfer.key
# 复制终端输出的 `age1...` 公钥备用
```

### 步骤 3.2：在本地蓝牙主机检查 BlueZ Peripheral 广播

```bash
# 在本地 Linux / WSL2 主机执行
python3 tools/ble-preflight.py
# 若存在多个蓝牙适配器或需要校验 USB 型号，可指定：
# python3 tools/ble-preflight.py --hci hci0 --usb-id 8087:0033
```

看到 `PASS: BlueZ accepted the test advertisement for 2 seconds` 即表示蓝牙广播能力正常。

### 步骤 3.3：本地交互配对并加密打包

在仓库外的私有目录（权限 `0700`）放入待配对设备的 `identity.json`（权限 `0600`），然后按顺序执行 `tools/pair-device.py`：

```bash
export MUSE_TRANSFER_DIR="$HOME/.muse-transfer"
export MUSE_NODE_ID="gadget-xxxxxx"            # 与 identity.json 对应的节点 ID
export MUSE_AGE_RECIPIENT="age1..."            # 步骤 3.1 中 VPS 的 age 公钥

mkdir -p -m 700 "$MUSE_TRANSFER_DIR" "$MUSE_TRANSFER_DIR/seed"
chmod 600 "$MUSE_TRANSFER_DIR/seed/identity.json"

python3 tools/pair-device.py check
python3 tools/pair-device.py enter             # 本地隐藏输入个人 SDK Token
python3 tools/pair-device.py pair              # 打开手机 Muse App 添加对应的 MuseGadget 设备
python3 tools/pair-device.py pack              # 生成加密文件 paired.tar.age 并输出 SHA-256
```

### 步骤 3.4：加密传输至 VPS 并验证原生侧聊

1. 通过 `scp` 将 `paired.tar.age` 传输至 VPS，核对 SHA-256 后使用 `~/.age-transfer.key` 解密至 `musegadget` 状态目录，确保文件权限为 `0600`。
2. 立即清理 VPS 上的临时 `~/.age-transfer.key` / `paired.tar.age` 以及本地的 `$MUSE_TRANSFER_DIR/seed`。
3. 启动 VPS 上的 `musegadget` 守护进程，在接入 QQ 前先独立验证一个全新的专属侧聊 UUID：

```bash
SID="$(cat /proc/sys/kernel/random/uuid)"
echo "请保存此 UUID 作为 MUSE_C2C_SESSION_ID: $SID"
musegadget send-user-msg --session-id "$SID" --wait 60 "连通性测试：本轮暗号青松27，只回复已收到。"
musegadget send-user-msg --session-id "$SID" --wait 60 "刚才的测试暗号是什么？只回复暗号。"
```

确认手机 Muse App 中出现同一条侧聊的两轮对话，且第二轮准确回复 `青松27`。

---

## 4. 使用 `systemd` 隔离部署 MuseBridge

为了防止 `muse-gadget` 远端命令执行账号读取 QQ `AppSecret` 或桥接收件箱，推荐创建独立的无特权 `musebridge` 用户，仅将其加入 `muse-gadget` 组以访问 `/run/musegadget/musegadget.sock`：

```bash
# 1. 创建独立服务用户与数据目录
sudo useradd --system --home-dir /var/lib/musebridge --shell /usr/sbin/nologin musebridge
sudo usermod -aG muse-gadget musebridge

sudo mkdir -p /opt/musebridge /etc/musebridge /var/lib/musebridge
sudo chown -R musebridge:musebridge /var/lib/musebridge
sudo chmod 700 /var/lib/musebridge

# 2. 拉取 MuseBridge 代码
sudo git clone https://github.com/5tarry67/MuseBridge.git /opt/musebridge
sudo chown -R root:root /opt/musebridge

# 3. 编写严格隔离的 .env（确保 muse-gadget 无权读取！）
sudo cp /opt/musebridge/.env.example /etc/musebridge/.env
sudo chown musebridge:musebridge /etc/musebridge/.env
sudo chmod 600 /etc/musebridge/.env
sudo nano /etc/musebridge/.env
# 设置 DATA_DIR=/var/lib/musebridge，并填入 QQ_APP_ID、QQ_APP_SECRET、
# QQ_ALLOWED_USER_OPENIDS 与上一步验证通过的 MUSE_C2C_SESSION_ID

# 4. 安装并启动 systemd 服务
sudo cp /opt/musebridge/deploy/musebridge.service /etc/systemd/system/musebridge.service
sudo systemctl daemon-reload
sudo systemctl enable --now musebridge
sudo journalctl -u musebridge -f
```

---

## 5. 上线验收清单

- [ ] 在 QQ 单聊发送 `/ping`，立即收到 `pong (MuseBridge gateway is online)`（不唤醒 Muse）。
- [ ] 发送 `/status`，仅展示连接状态、运行时长和计数，不含密钥或聊天原文。
- [ ] 发送普通对话，QQ 客户端显示「正在输入」，随后收到来自专属侧聊的完整回复。
- [ ] 连续追问同一话题，确认保留侧聊上下文。
- [ ] 发送 ≤ 2 MiB 的图片（JPEG/PNG/GIF/WebP），确认 Muse 能看图回复且临时图片被自动清理。
- [ ] 使用未加入白名单的账号发消息，确认网关静默拦截（日志仅记录 `router.unauthorized_user`）。
- [ ] **权限隔离验收**：执行 `sudo -u muse-gadget cat /etc/musebridge/.env`，必须返回 **Permission denied**。
- [ ] 使用非敏感测试项分别验收跨 App 长期记忆与原生工具调用效果。
