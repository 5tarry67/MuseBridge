# MuseBridge 扩展网关部署指南

适合在一台 Linux 主机上运行一个 QQ 官方机器人，连接自己的原生 Muse 侧聊。先用主人私聊验收，群聊、表情、流式和电脑端集成都可以晚些配置。原版仍用仓库根目录的 `npm start`，两种入口的配置和会话存储独立。**同一机器人一次只运行一个入口。**

## 1. 准备自己的账号和设备

- 准备 Linux、Git、Node.js 22.13+ 和 npm。下文命令在仓库根目录执行，不需要安装 npm 包。
- 在 [QQ 开放平台](https://q.qq.com/) 创建自己的机器人，配置 WebSocket、单聊消息、测试账号和服务器出口 IP 白名单。准备 AppID 和 AppSecret。
- 在同机安装并配对 [Muse Gadget Linux SDK](https://github.com/meta/muse-gadget-sdk/tree/main/linux)，遵守其使用条款。无蓝牙云机可参考[配对及迁移步骤](../docs/deployment.zh-CN.md)，完成 Gadget 部分后回到这里。网关无需填写 SDK 令牌。运行网关的用户需能访问 Gadget 守护进程的套接字。
- 不要用 root 运行网关。只向受信任的 Muse 账号开放必要工具。QQ 配置文件应与 Gadget 可访问的文件分开。

```bash
git clone https://github.com/5tarry67/MuseBridge.git
cd MuseBridge
node -v
npm test
musegadget send-user-msg --help
umask 077
cp -n gateway/.env.example gateway/.env
chmod 600 gateway/.env
nano gateway/.env
```

填入 `QQ_APP_ID` 和 `QQ_APP_SECRET`。路径或值含 `#` 或空格时加双引号。CLI 不在 PATH 时将 `MUSE_CLI_BIN` 改为绝对路径。不要把配置文件、配对状态或 data 目录发给别人。

## 2. 确认主人并启动

如果已知机器人私聊事件中的 `author.user_openid`，直接填入 `QQ_ALLOWED_USER_OPENIDS`，只填一个。不能用 QQ 号或群成员 ID 代替。首次使用也可以先只填 AppID 和 AppSecret，再执行以下命令。

```bash
npm run gateway:identify
```

在两分钟内用自己的 QQ **私聊**该机器人，发送终端显示的随机验证文本，勿转发。工具只在本机显示匹配的 OpenID，不回复消息或改配置。把输出的 `QQ_ALLOWED_USER_OPENIDS=...` 整行替换模板里的同名行。确认后执行以下命令。

```bash
npm run gateway:doctor
npm run start:gateway
```

自检会创建数据目录、检查配置和 CLI，报告可选组件。它不会验证 QQ 授权或配对。启动日志出现 `READY` 或 `RESUMED` 后，逐项检查。

| 操作 | 应看到的结果 |
| --- | --- |
| 主人私聊 `/ping` | `pong`，说明 QQ 收发正常 |
| 私聊“请把橙子翻译成英语” | 收到 Muse 的回答，验证完整链路 |
| 发送小的 UTF-8 文本文件，再让 Muse 读出内容 | 先收到文件名、字节数和路径。读取内容还需要 Gadget 的文件权限 |
| 其他账号私聊，或未配置的群里 @ 机器人 | 静默，附件不下载 |

`/ping` 正常但普通消息失败时，用网关运行账号检查 SDK 配对、套接字权限和 CLI 是否支持从标准输入读取消息。以下命令会真的向自己的 Muse 发送一条测试消息。

```bash
printf '%s' '请回复收到' | musegadget send-user-msg --session-id "$(node -p 'crypto.randomUUID()')" --wait 60 -
```

若持续重连，检查 QQ 应用配置、出口 IP、接收权限和重复运行的旧进程。不要把原始事件、下载链接或配置贴进 issue。

## 3. 可选功能

- **命令**　输入 `/help`、`/status`。`npm run gateway:panel` 会向 QQ 创建或核对仅面向主人的快捷菜单，遇到不匹配的已有菜单会停止。需要相应平台权限。普通聊天无需此步骤。
- **连发与流式**　两项均手动输入，菜单中没有按钮。`/合并 状态`、`/合并 开`、`/合并 关` 控制连续补充，默认开启。流式默认关闭。需 QQ 流式权限、支持相应接口的 SDK 和 `MUSE_PYTHON` 指向安装 SDK 的 Python 解释器。自检显示 ready 后使用 `/流式 开`、`/流式 状态`、`/流式 关`。
- **群聊**　默认关闭。把受信任的 `group_openid` 以英文逗号分隔填入 `QQ_ALLOWED_GROUP_OPENIDS` 并重启。群里 @ 机器人发送 `/群编号`，主人私聊 `/群列表`，再按实际编号发送 `/群白名单 G1` 开启该群的看图和主人绑定。Ubuntu 群图片解码需 `sudo apt install python3-pil`。可私聊 `/群绑定 确认`，或按 `/群绑定 G1` 的回执认领。`/群黑名单 G1` 可静默该群。群内回复所有人可见，分会话及提示词不能隔离 Muse 账号的所有记忆和工具权限。
- **文件**　每条最多 5 个，每个最多 10 MiB。文档、代码、压缩包、图片保存在 `GATEWAY_DATA_DIR/owner-files`，30 天后定期清理。网关通知 Muse 本机路径，不会把任意文件自动复制到另一台机器。群文件不下载。
- **表情包**　在数据目录的 `stickers/开心`、`委屈`、`撒娇`、`惊讶`、`生气`、`晚安` 等子目录放入自己的 PNG、JPEG、GIF 或 WebP，私聊 `/表情测试 开心`。发送需要 QQ 富媒体权限。
- **额度和派单**　`/额度` 默认显示已经观察到的 Muse 限额重置时间。AGY、Codex 额度和 `/派单` 依赖另行安装且已设好权限的兼容 `/usr/local/bin/pc-bridge`，仅显式设置 `ENABLE_PC_BRIDGE=true` 后才调用。本仓库不提供电脑端 worker、远程部署或生产凭据。

## 4. 在 Ubuntu 上常驻运行

以下示例假设代码位于 `/opt/musebridge`，Node 在 `/usr/bin/node`，SDK 使用 `muse-gadget` 组。先用 `command -v node` 和 `command -v musegadget` 验证路径。若不同，调整服务模板与配置文件。服务不能访问用户主目录，请将运行所需的程序安装在系统路径。使用独立服务账号，只给它套接字访问权限。

```bash
cd /opt/musebridge
id musebridge >/dev/null 2>&1 || sudo useradd --system --user-group --home-dir /var/lib/musebridge-gateway --shell /usr/sbin/nologin musebridge
sudo usermod -aG muse-gadget musebridge
sudo install -d -m 0750 -o root -g musebridge /etc/musebridge
sudo install -d -m 0710 -o musebridge -g muse-gadget /var/lib/musebridge-gateway
sudo install -d -m 2710 -o musebridge -g muse-gadget /var/lib/musebridge-gateway/owner-files
sudo test -f /etc/musebridge/gateway.env || sudo install -m 0600 -o musebridge -g musebridge gateway/.env /etc/musebridge/gateway.env
sudoedit /etc/musebridge/gateway.env
```

将 `GATEWAY_DATA_DIR` 设为 `/var/lib/musebridge-gateway`，`MUSE_CLI_BIN` 设为 CLI 绝对路径。这个示例使用新的数据目录，原来的会话映射不会自动迁移。若要延续原会话，先停止旧进程，再迁移整套数据并检查权限。仅收件目录向 Gadget 组提供路径遍历及按路径读取文件的权限。还需在自己的 Gadget 中允许所需的文件读取能力。

```bash
sudo -u musebridge env MUSEBRIDGE_CONFIG=/etc/musebridge/gateway.env /usr/bin/node gateway/start.mjs doctor
sudo install -m 0644 deploy/musebridge-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now musebridge-gateway
sudo systemctl status musebridge-gateway --no-pager
```

**更新和回退**　升级前记录 `git rev-parse HEAD`，备份配置和数据。新版本先跑 `npm test` 和自检，通过后再重启服务。失败时停止服务，切回先前记录的代码版本和对应数据备份，再启动。若回到原版入口，先执行 `sudo systemctl disable --now musebridge-gateway`，再按[原版说明](../README.zh-CN.md)启动。
