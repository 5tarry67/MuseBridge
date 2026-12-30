# Native Muse Latency Reference Benchmarks

These sanitized JSONL logs record local WSL2 (Ubuntu 24.04) latency measurements against a dedicated Muse side chat using `meta/muse-gadget-sdk` (commit `decedeb`, Python `LinkSession` directly via `tools/muse-latency.py`):

- `muse-timings.jsonl`: Group A (7 serial turns)
- `muse-extra-timings.jsonl`: Group B (3 serial turns, including multi-paragraph output)

## Summary (10 turns, after connection established)

| Metric | Median (10 turns) | Notes |
| --- | ---: | --- |
| First non-empty text | 2.58 s | Measured from `send_and_wait`; excludes QQ API & client render time |
| Full SDK completion | 3.28 s | Includes SDK completion confirmation & cleanup |

> **Scope note:** These numbers do **not** represent production end-to-end QQ latency. No chat text, credentials, or user identifiers are stored in these files.
