# Experimental Modules (Reference Implementation)

> **Status: Not yet deployed in production.**
> The production bridge currently uses `src/` (JSONL inbox + `execFile` calling `musegadget send-user-msg --wait`).
> The modules in this directory are verified offline reference implementations for the next reliability & latency milestone.

## Contents

- `schema.sql` & `queue.mjs`: Single-owner, single-side-chat SQLite WAL queue with frozen batch membership, 90-second lease fencing, atomic settlement, and fail-closed `unknown` recovery (never double-sending ambiguous turns).
- `observe.mjs`: Direct NDJSON Unix socket probe (`/run/musegadget/musegadget.sock`) demonstrating `subscribe_chat` + immediate `send_chat` ACK correlation, pre-ACK buffering, separate sequence lanes, and provisional incremental updates.
  - **Warning**: Do **not** forward provisional `onUpdate` snapshots directly to QQ. Muse can revise or clear provisional text before task completion.
- `lab.test.mjs`: 13 offline tests covering chunked UTF-8 frames, pre-ACK events, lease expiration, crash-to-unknown recovery, and SQLite multi-connection contention.

## Running Offline Tests

Requires Node.js 22+ (uses built-in `node:sqlite` and `node:test`, zero external dependencies; makes no network calls to Muse or QQ):

```bash
node --test experimental/lab.test.mjs
```
