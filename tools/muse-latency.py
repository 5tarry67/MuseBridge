"""Isolated native Muse side-chat latency benchmark.

Records timings and text lengths only; never logs replies or serves commands.
Do NOT run with a device identity that already has an active daemon running.
"""
import asyncio
import fcntl
import json
import logging
import os
from pathlib import Path
from statistics import median
import sys
import time
import uuid

os.umask(0o077)
root = Path(os.environ["MUSE_TRANSFER_DIR"]).expanduser().absolute()
target = os.environ["MUSE_NODE_ID"]
if not target or os.environ.get("MUSE_ISOLATED_TEST") != "1":
    raise SystemExit("Only run with an isolated test identity (MUSE_ISOLATED_TEST=1) and no competing daemon.")

os.environ["MUSEGADGET_STATE_DIR"] = str(root / "seed")
os.environ.pop("MUSEGADGET_SDK_TOKEN", None)

sdk_src = os.environ.get("MUSE_SDK_SRC")
if sdk_src:
    sys.path.insert(0, str(Path(sdk_src).expanduser().absolute()))
else:
    default_src = Path.home() / "muse-gadget-sdk/linux/src"
    if default_src.is_dir():
        sys.path.insert(0, str(default_src))

logging.disable(logging.CRITICAL)
from musegadget import config, service, muse_api, server_hosts, __version__
from musegadget.link_client import LinkSession, DeviceDescription

clock = time.monotonic
stage = "check"
lock = (root / "timing.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

extra = sys.argv[1:] == ["--extra"]
report = root / ("muse-extra-timings.jsonl" if extra else "muse-timings.jsonl")


def log(**data):
    line = json.dumps(data, ensure_ascii=False)
    print(line, flush=True)
    with report.open("a", encoding="utf-8") as f:
        f.write(line + "\n")


prompts = [
    "This is an isolated latency test. Text only, no tools, no memory writes. Codeword: blue47. Reply only: OK",
    "What was the codeword from the previous message? Reply only with the codeword.",
    "Write one short encouraging sentence after a long day.",
    "Suggest one quick 10-minute way to relax tonight in one sentence.",
    "Give that suggestion a short playful title.",
    "Write two brief lines about light rain outside.",
    "Rewrite those two lines in a more casual tone.",
]
if extra:
    prompts = [
        "Just an isolated chat latency check, no tools or memory writes. How is your day going?",
        "If you could pick one warm drink right now, what would it be?",
        "Write a short two-paragraph cozy story featuring that drink (~120 words).",
    ]

pieces = []


class TimedTurn(service.MuseTurn):
    def feed(self, event):
        events = super().feed(event)
        text = service._reply_text(self)
        if text and (not pieces or text != pieces[-1][1]):
            pieces.append((clock(), text))
        return events


service.MuseTurn = TimedTurn


async def run():
    global stage
    state, p = config.pairing_state()
    if state != config.VALID or p.get("node_id") != target or not config.sdk_token():
        raise ValueError("pairing")
    start = clock()
    stage = "vm_lookup"
    api = muse_api.api_root(p.get("api_url_v2", ""))
    for attempt in range(3):
        vms, status = await asyncio.to_thread(muse_api.fetch_vms_with_status, p["access_token"], api)
        log(lookup_status=status, elapsed=round(clock() - start, 3), vm_available=bool(vms))
        if status == 200 and vms:
            break
        if status == 401 and attempt == 0:
            stage = "refresh"
            rotation, p = await asyncio.to_thread(
                service.rotate_tokens, p, p["node_id"], api, config.sdk_token()
            )
            log(rotation=rotation.name)
            if not p:
                return
            stage = "vm_lookup"
        elif status is None or status in (502, 503, 504):
            await asyncio.sleep(2)
        else:
            return
    else:
        return

    vm = service.select_vm(vms, p.get("preferred_vm_id"))
    if p.get("preferred_vm_id") and p["preferred_vm_id"] != muse_api.vm_session_id(vm):
        raise RuntimeError("preferred VM unavailable")

    owner = config.pairing_owner(p)
    sid = str(uuid.uuid4())
    results = []

    for attempt in range(3):
        stage = "connect"
        stop = asyncio.Event()
        session = LinkSession(
            noise_host=server_hosts.noise_host(p.get("noise_host")),
            vm_id=muse_api.vm_session_id(vm),
            vm_auth_token=vm["vm_auth_token"],
            device=DeviceDescription(p["node_id"], "MuseBridge latency test", __version__, {}),
            register_device=False,
            run_command=lambda *a: {"ok": False, "error": "unsupported command"},
            owner_guard=lambda: config.pairing_is(owner),
        )
        connection = asyncio.create_task(session.run(stop))
        try:
            try:
                await session.wait_transport_ready(30)
            except Exception as exc:
                await asyncio.sleep(0.1)
                err = type(exc).__name__
                if connection.done() and not connection.cancelled():
                    e = connection.exception()
                    err = type(e).__name__ if e else connection.result().name
                log(connect_error=err)
                if err in ("FORBIDDEN", "AUTH_REJECTED"):
                    return
                await asyncio.sleep(1)
                continue

            log(connection_ready_s=round(clock() - start, 3))
            for i, prompt in enumerate(prompts, 1):
                stage = "round_" + str(i)
                stamps = {}
                pieces.clear()

                async def send():
                    stamps["sent"] = clock()
                    ack = await session.send_chat(prompt, sid)
                    stamps["ack"] = clock()
                    return ack

                t = clock()
                r = await service.send_and_wait(session, send, sid, 55)
                end = clock()

                def offset(x):
                    return round(x - t, 3) if x else None

                text = (r.get("reply") or "").strip()
                success = bool(r.get("ok") and text and not r.get("partial"))
                row = dict(
                    turn=i,
                    ok=success,
                    pre_send_s=offset(stamps.get("sent")),
                    ack_s=offset(stamps.get("ack")),
                    first_s=offset(pieces[0][0] if pieces else None),
                    final_text_s=offset(pieces[-1][0] if pieces else None),
                    complete_s=offset(end),
                    chars=len(text),
                    text_updates=len(pieces),
                    first_is_prefix=bool(pieces and text.startswith(pieces[0][1])),
                    prefix_stable=bool(pieces and all(text.startswith(bit) for _, bit in pieces)),
                    first_chars=len(pieces[0][1]) if pieces else 0,
                    first_sentence_s=offset(
                        next((at for at, bit in pieces if any(x in bit for x in "。！？!?.")), None)
                    ),
                )
                if not extra and i == 2:
                    row["context_ok"] = "blue47" in text.lower().replace(" ", "")
                if not success:
                    row.update(
                        accepted=bool(r.get("ok")),
                        partial=bool(r.get("partial")),
                        status=r.get("status"),
                        error_type="no_subscription"
                        if "sent" not in stamps
                        else "reply"
                        if r.get("ok")
                        else "submission",
                    )
                log(**row)
                if not success:
                    break
                results.append(row)
                if i < len(prompts):
                    await asyncio.sleep(2)

            if results:
                log(
                    completed=len(results),
                    medians={
                        k: round(median(r[k] for r in results if r[k] is not None), 3)
                        for k in ["first_s", "complete_s"]
                        if any(r[k] is not None for r in results)
                    },
                )
            return
        finally:
            stop.set()
            await asyncio.wait({connection}, timeout=4)
            if not connection.done():
                connection.cancel()
            await asyncio.gather(connection, return_exceptions=True)


if __name__ == "__main__":
    try:
        asyncio.run(run())
    except Exception as e:
        log(stage=stage, error=type(e).__name__)
        sys.exit(1)
