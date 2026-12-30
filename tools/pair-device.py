"""Cross-machine BLE pairing helper for the official Muse Gadget Linux SDK.

Never starts the SDK command service. Stores token and pairing state strictly in
a private 0700 directory outside the repository, and encrypts the transfer archive
with `age` before moving it to a headless Linux VPS.
"""
import getpass
import hashlib
import io
import json
import logging
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import warnings

os.umask(0o077)
base = Path(os.environ["MUSE_TRANSFER_DIR"]).expanduser().absolute()
seed = base / "seed"

target = os.environ["MUSE_NODE_ID"]
if not re.fullmatch(r"gadget-[0-9a-f]{6}", target):
    raise SystemExit("Expected an explicit gadget node ID (format: gadget-xxxxxx)")
ble_name = "MuseGadget" + target.split("-")[-1].upper()

for p in (base, seed):
    if p.is_symlink() or p.stat().st_uid != os.getuid() or stat.S_IMODE(p.stat().st_mode) != 0o700:
        raise SystemExit("Unexpected state directory permissions (require 0700 owned by current user)")

os.environ["MUSEGADGET_STATE_DIR"] = str(seed)
os.environ.pop("MUSEGADGET_SDK_TOKEN", None)

sdk_src = os.environ.get("MUSE_SDK_SRC")
if sdk_src:
    sys.path.insert(0, str(Path(sdk_src).expanduser().absolute()))
else:
    default_src = Path.home() / "muse-gadget-sdk/linux/src"
    if default_src.is_dir():
        sys.path.insert(0, str(default_src))

from musegadget import config, identity
from musegadget.pair import pair, PairOutcome


def check_file(name):
    p = seed / name
    if p.is_symlink() or not p.is_file() or p.stat().st_uid != os.getuid() or stat.S_IMODE(p.stat().st_mode) != 0o600:
        raise SystemExit("Missing or unsafe file (require 0600 owned by current user): " + name)
    return p


def verify_identity():
    data = json.loads(check_file("identity.json").read_bytes())
    if set(data) != {"mac"} or not re.fullmatch(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}", data["mac"]):
        raise SystemExit("Invalid device identity")
    if identity.Identity(data["mac"]).setup_node_id != target or config.state_dir() != seed:
        raise SystemExit("Device identity mismatch")


def enter():
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise SystemExit("Please use a local interactive terminal")
    warnings.simplefilter("error", getpass.GetPassWarning)
    print(f"{ble_name} | Enter your personal Muse Gadget SDK Token locally (hidden input).")
    print("Stored only in your private 0700 staging directory. Press Ctrl+C to cancel.")
    print(f"When pairing in the Muse app, select ONLY {ble_name}. Never share credentials.")
    p = seed / "sdk_token"
    if p.exists():
        check_file("sdk_token")
        if config.sdk_token():
            return
    for _ in range(4):
        value = getpass.getpass("SDK Token (hidden): ").strip()
        if not config._SDK_TOKEN.fullmatch(value):
            print("Invalid token format; please copy the full SDK token from gadgets.muse.ai.")
            continue
        with p.open("x") as f:
            f.write(value)
        print("Token format verified. Continue with the `pair` step.")
        return
    raise SystemExit(2)


def valid_token():
    check_file("sdk_token")
    if not config.sdk_token():
        raise SystemExit("No valid SDK token staged")


def connect():
    valid_token()
    if (seed / "pairing.json").exists():
        raise SystemExit("Existing pairing.json detected; refusing to overwrite")
    logging.disable(logging.CRITICAL)

    def opened(window):
        if window.ble_name != ble_name or not window.has_sdk_token:
            raise SystemExit("Unexpected setup window details")
        print("WINDOW OPEN:", ble_name, flush=True)

    result = pair(on_open=opened, timeout_s=600)
    print("PAIR RESULT:", result.outcome.name, flush=True)
    if result.outcome != PairOutcome.PAIRED:
        raise SystemExit(3)


def pack():
    valid_token()
    check_file("pairing.json")
    state, record = config.pairing_state()
    if (
        state != config.VALID
        or record.get("node_id") != target
        or record.get("sdk_token_hint") != config.sdk_token_hint(config.sdk_token())
    ):
        raise SystemExit("Incomplete or mismatched pairing")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as out:
        for name in ("identity.json", "pairing.json", "sdk_token"):
            data = check_file(name).read_bytes()
            item = tarfile.TarInfo(name)
            item.size, item.mode = len(data), 0o600
            out.addfile(item, io.BytesIO(data))

    pub = os.environ["MUSE_AGE_RECIPIENT"]
    if not re.fullmatch(r"age1[0-9a-z]{58}", pub):
        raise SystemExit("Expected a valid age recipient public key (MUSE_AGE_RECIPIENT)")
    encrypted = subprocess.run(
        ["age", "-r", pub],
        input=buf.getvalue(),
        stdout=subprocess.PIPE,
        check=True,
    ).stdout
    if not encrypted.startswith(b"age-encryption.org/v1"):
        raise SystemExit("age encryption failed")

    dest = base / "paired.tar.age"
    with dest.open("xb") as f:
        f.write(encrypted)
    if dest.read_bytes() != encrypted:
        raise SystemExit("Encrypted archive verification failed")
    print(dest.name, hashlib.sha256(encrypted).hexdigest())


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("check", "enter", "ready", "pair", "pack"):
        raise SystemExit("Usage: pair-device.py <check|enter|ready|pair|pack>")
    try:
        verify_identity()
        action = sys.argv[1]
        if action == "check":
            from musegadget import tls, ble_server  # noqa: F401
            tls.client_context()
            print(
                "Preflight OK",
                target,
                "SDK token staged:",
                (seed / "sdk_token").exists(),
                "pairing present:",
                (seed / "pairing.json").exists(),
            )
        else:
            {"enter": enter, "pair": connect, "pack": pack, "ready": valid_token}[action]()
    except Exception as error:
        print("Stopped:", type(error).__name__, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
