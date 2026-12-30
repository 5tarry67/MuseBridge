# Security, Licensing & Platform Compliance

This document summarizes the licensing boundaries, third-party platform terms, and security hardening requirements for self-hosting **MuseBridge**.

---

## 1. Open-Source License & Upstream SDK Terms

### MuseBridge Source Code
- Licensed under the **MIT License** ([`LICENSE`](../LICENSE)).
- Ships **zero vendored code** from `meta/muse-gadget-sdk` and **zero credentials**.

### Meta Muse Gadget SDK (`meta/muse-gadget-sdk`)
- **Code License**: The upstream repository is licensed under **Apache-2.0** (note that certain bundled third-party files and avatar artwork in the upstream repo have separate terms—do not copy them into MuseBridge).
- **SDK Token Terms (Separate from Code License)**: Access to Meta Muse via a Gadget SDK Token is governed by the [Muse Gadget SDK Token Terms of Use](https://gadgets.muse.ai/sdk-terms):
  1. **Personal, non-commercial use only** with your **own** Muse account.
  2. **Never publish, commit, or share** your SDK token or paired `pairing.json`.
  3. **Other people's data**: Do not use a Gadget SDK Token to access another person's Muse account or collect/process other people's Muse data.
  4. **Unsupported offering**: Meta explicitly states the Gadget SDK and tokens are provided *as-is* and may change or be withdrawn without notice.
  5. **No official endorsement**: Do not represent MuseBridge or any deployment as made by or endorsed by Meta.

### QQ Open Platform (`q.qq.com`)
- Governed by the [QQ Open Platform Service Agreement](https://q.qq.com/wiki/business/protocol/) and [QQ Bot Operation Guidelines](https://bot.qq.com/wiki/business/).
- MuseBridge connects exclusively through **official QQ Bot API v2** (OAuth2 + WebSocket + REST)—no reverse-engineered or unofficial client protocols.
- You are solely responsible for registering your own bot, complying with local laws, and respecting passive reply limits (60 min window / 4 replies per `msg_id`) and IPv4 allowlist rules.

---

## 2. Critical Security Hardening

### A. Privilege Isolation Between `musebridge` and `muse-gadget`
By default, the official `musegadget` Linux daemon runs as `root` and executes device commands under a non-sudo account (commonly `muse-gadget`). If remote shell or file commands remain enabled in `musegadget`, prompt injection could attempt to read files accessible to `muse-gadget`.

**Required mitigations (already configured in [`deploy/musebridge.service`](../deploy/musebridge.service)):**
1. Run MuseBridge as its **own dedicated unprivileged user** (`musebridge:musebridge`), **not** as `muse-gadget` or `root`.
2. Add `musebridge` to `SupplementaryGroups=muse-gadget` solely to access `/run/musegadget/musegadget.sock`.
3. Keep `/etc/musebridge/.env` (`0600`) and `/var/lib/musebridge` (`0700`) owned by `musebridge:musebridge` so `muse-gadget` receives **Permission denied** on all bridge secrets and logs.
4. For pure chat-bridge deployments where you do not need Muse to control the VPS, **disable or restrict remote shell/file commands** in your `musegadget` daemon configuration and run on an isolated VPS without sensitive SSH keys or unrelated production workloads.

### B. Group Chat Risk (`ENABLE_GROUP_CHAT=false` by Default)
Native Muse carries your personal memory, preferences, and connected tools. Allowing arbitrary group members to prompt your Muse creates both **privacy/tool-abuse risks** and **SDK Token Terms risks**.
- MuseBridge **disables group chat by default**.
- If you explicitly set `ENABLE_GROUP_CHAT=true`, MuseBridge enforces:
  - Explicit `QQ_ALLOWED_GROUP_OPENIDS` allowlist (and optional `QQ_ALLOWED_GROUP_MEMBER_OPENIDS` member allowlist);
  - A **separate** `MUSE_GROUP_SESSION_ID` that cannot equal `MUSE_C2C_SESSION_ID`.
- Even with a separate side chat, cross-session memory and tools remain attached to your Muse account—only enable group chat in strictly private groups you control.

### C. Transport & Execution Hygiene
- `MuseClient` invokes `musegadget` exclusively with `child_process.execFile` and an explicit `--` option terminator—user input is never interpolated into a shell command.
- `media.mjs` rejects non-HTTPS URLs and private/loopback/link-local addresses (blocking cloud metadata SSRF such as `169.254.169.254`), caps downloads at 2 MiB, validates image magic bytes, and deletes temporary files in `finally`.
- Logs (`createLogger`) and `inbox.jsonl` record operational metadata only—never log `QQ_APP_SECRET`, OAuth access tokens, SDK tokens, or raw private message bodies.
- Cross-machine pairing (`tools/pair-device.py`) uses `umask 0077`, verifies `0700/0600` permissions, encrypts transfer archives with `age`, and never starts the SDK command service.
