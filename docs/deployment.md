# MuseBridge Deployment & Cross-Machine BLE Pairing Guide

[简体中文](deployment.zh-CN.md) | English

This guide walks through deploying **MuseBridge** on a headless **Ubuntu 24.04 LTS** VPS (e.g. AWS EC2) using **cross-machine BLE pairing** with the official [`meta/muse-gadget-sdk`](https://github.com/meta/muse-gadget-sdk) (v0.1.0+).

---

## 1. Prerequisites

1. **Cloud VPS**: Ubuntu 24.04 LTS with Node.js 22+ (`node -v`), Python 3.12+, `git`, and `age` (`sudo apt-get install -y age`).
2. **Local Pairing Machine** (only needed once): A Linux host or Windows WSL2 (with USB Bluetooth LE passthrough via `usbipd-win`) that supports BlueZ peripheral mode, `python3-dbus`, `python3-gi`, and `age`.
3. **Personal Muse Account**:
   - In the Muse phone app: **Settings → Devices → Developer mode → Allow community devices**.
   - Generate a **personal SDK Token** at [gadgets.muse.ai/settings/sdk-tokens](https://gadgets.muse.ai/settings/sdk-tokens) after reviewing the [Muse Gadget SDK Token Terms of Use](https://gadgets.muse.ai/sdk-terms).
4. **QQ Official Bot**:
   - Register on [QQ Open Platform](https://q.qq.com), create a Bot, enable **WebSocket** event mode, add your VPS public IPv4 to the **IP allowlist**, and note your `AppID`, `AppSecret`, and your own `user_openid` (you can add yourself under internal tester numbers for C2C testing).

---

## 2. Install Official `meta/muse-gadget-sdk` on Both Hosts

MuseBridge does **not** vendor the official SDK. Install it directly from Meta's repository following its official [linux/README.md](https://github.com/meta/muse-gadget-sdk/blob/main/linux/README.md):

```bash
git clone https://github.com/meta/muse-gadget-sdk.git ~/muse-gadget-sdk
# Follow the official Linux SDK installation instructions inside ~/muse-gadget-sdk/linux/README.md
```

> **Note:** Tested against `meta/muse-gadget-sdk` v0.1.0 (Python Linux SDK, including `decedeb`, `3e01d76`, and `e03fbcc` revisions).

---

## 3. Cross-Machine BLE Pairing (Local BLE Host → Headless VPS)

> **Never run two daemons with the same paired device identity simultaneously.** Once transferred to the VPS, remove the local staging seed directory.

### Step 3.1: Generate an `age` keypair on the VPS

```bash
# On the VPS
age-keygen -o ~/.age-transfer.key
chmod 600 ~/.age-transfer.key
# Copy the printed `age1...` public key to use on your local machine
```

### Step 3.2: Verify BlueZ BLE Peripheral Role Locally

```bash
# On the local Linux/WSL2 host with Bluetooth LE
python3 tools/ble-preflight.py
# Optional adapter guard:
# python3 tools/ble-preflight.py --hci hci0 --usb-id 8087:0033
```

Wait for `PASS: BlueZ accepted the test advertisement for 2 seconds`.

### Step 3.3: Pair & Encrypt the Device State Locally

Create an isolated staging directory outside the git repository with `0700` permissions, place the VPS-generated `identity.json` (`0600`) inside `$MUSE_TRANSFER_DIR/seed/`, and run `tools/pair-device.py`:

```bash
export MUSE_TRANSFER_DIR="$HOME/.muse-transfer"
export MUSE_NODE_ID="gadget-xxxxxx"            # matches your identity.json node ID
export MUSE_AGE_RECIPIENT="age1..."            # VPS public key from Step 3.1

mkdir -p -m 700 "$MUSE_TRANSFER_DIR" "$MUSE_TRANSFER_DIR/seed"
chmod 600 "$MUSE_TRANSFER_DIR/seed/identity.json"

python3 tools/pair-device.py check
python3 tools/pair-device.py enter             # interactively enter your personal SDK token
python3 tools/pair-device.py pair              # pair with Muse app on your phone
python3 tools/pair-device.py pack              # outputs paired.tar.age + SHA-256
```

### Step 3.4: Transfer & Decrypt on the Headless VPS

1. Copy `paired.tar.age` to the VPS via `scp`, verify its SHA-256 checksum, and decrypt into your `musegadget` state directory with `0600` file permissions.
2. Delete `~/.age-transfer.key`, `paired.tar.age`, and the local `$MUSE_TRANSFER_DIR/seed` directory.
3. Start the `musegadget` daemon on the VPS and verify it works end-to-end with a fresh side-chat UUID **before** starting MuseBridge:

```bash
SID="$(cat /proc/sys/kernel/random/uuid)"
echo "Save this UUID as MUSE_C2C_SESSION_ID: $SID"
musegadget send-user-msg --session-id "$SID" --wait 60 "Connectivity test: codeword pine27. Reply only: received."
musegadget send-user-msg --session-id "$SID" --wait 60 "What was the codeword? Reply only with the codeword."
```

Confirm both turns appear in the same side chat in the Muse app and the second turn returns `pine27`.

---

## 4. Deploy MuseBridge with Privilege Isolation (systemd)

Create a dedicated unprivileged `musebridge` account that belongs to the `muse-gadget` group (so it can access `/run/musegadget/musegadget.sock`), while keeping its `.env` and `data/` directory unreadable to `muse-gadget`:

```bash
# 1. Create dedicated user & directories
sudo useradd --system --home-dir /var/lib/musebridge --shell /usr/sbin/nologin musebridge
sudo usermod -aG muse-gadget musebridge

sudo mkdir -p /opt/musebridge /etc/musebridge /var/lib/musebridge
sudo chown -R musebridge:musebridge /var/lib/musebridge
sudo chmod 700 /var/lib/musebridge

# 2. Install MuseBridge source
sudo git clone https://github.com/5tarry67/MuseBridge.git /opt/musebridge
sudo chown -R root:root /opt/musebridge

# 3. Create tightly scoped .env (unreadable to muse-gadget!)
sudo cp /opt/musebridge/.env.example /etc/musebridge/.env
sudo chown musebridge:musebridge /etc/musebridge/.env
sudo chmod 600 /etc/musebridge/.env
sudo nano /etc/musebridge/.env
# Set DATA_DIR=/var/lib/musebridge and fill QQ_APP_ID, QQ_APP_SECRET,
# QQ_ALLOWED_USER_OPENIDS, and MUSE_C2C_SESSION_ID.

# 4. Install and start systemd service
sudo cp /opt/musebridge/deploy/musebridge.service /etc/systemd/system/musebridge.service
sudo systemctl daemon-reload
sudo systemctl enable --now musebridge
sudo journalctl -u musebridge -f
```

---

## 5. Post-Deployment Verification Checklist

- [ ] `/ping` in QQ C2C returns `pong (MuseBridge gateway is online)` immediately without waking Muse.
- [ ] `/status` reports `Gateway: connected` and counters only (no secrets or chat text).
- [ ] Normal C2C message shows typing indicator, then replies from your dedicated Muse side chat.
- [ ] Follow-up message remembers prior turn context inside the side chat.
- [ ] Image attachment (≤ 2 MiB JPEG/PNG/GIF/WebP) is forwarded via `--image` and temporary file is deleted afterward.
- [ ] An unauthorized QQ OpenID is rejected silently (`router.unauthorized_user` in logs).
- [ ] Verify permission isolation: `sudo -u muse-gadget cat /etc/musebridge/.env` returns **Permission denied**.
- [ ] Verify cross-app long-term memory and native tool behavior with non-sensitive test prompts.
