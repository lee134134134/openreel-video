# GPU Resource Lock Protocol (cross-process)

One machine-wide mutex for heavy accelerators that share Apple Silicon unified
memory: ComfyUI, FastMetal-5B-QAD (MLX) and indexTTS2. Implemented twice with
the same on-disk format so processes written in different runtimes exclude each
other:

- `packages/comfyui-mcp/src/gpu/lock.ts` (MCP server, ESM)
- `apps/server/src/common/gpu-resource-lock.service.ts` (NestJS backend, CJS)

The lock is advisory: every heavy worker must acquire it before submitting work
and release it in `finally`.

## Location

| Env | Default |
| --- | --- |
| `GPU_LOCK_DIR` | `~/.openreel/gpu-lock` |
| `GPU_LOCK_WAIT_MS` | `900000` (15 min) |
| `GPU_LOCK_LEASE_MS` | `600000` (10 min, heartbeat renewed every `lease/3`) |
| `GPU_LOCK_OWNER` | `<hostname>:<pid>` |

The mutex is the directory `<GPU_LOCK_DIR>/gpu.lock`, created with an atomic
`mkdir`. Its owner publishes `<GPU_LOCK_DIR>/gpu.lock/owner.json`:

```json
{
  "token": "host:pid:uuid",
  "owner": "comfyui-mcp",
  "kind": "comfyui",
  "pid": 12345,
  "host": "mac-mini.local",
  "priority": 5,
  "acquiredAt": 1733900000000,
  "heartbeatAt": 1733900300000,
  "expiresAt": 1733900600000
}
```

`owner.json` is written atomically (temp file inside the lock dir + `rename`).

## Acquire

1. Compute `token = host + ":" + pid + ":" + uuid`, `deadline = now + waitMs`.
2. Loop:
   - `mkdir(<dir>/gpu.lock)` → success: write `owner.json`, start an unref'd
     heartbeat timer (`max(1000, leaseMs / 3)`), return a lease handle.
   - `EEXIST`: read `owner.json`.
     - Stale when unreadable, `expiresAt <= now`, or (`host` is this host and
       `process.kill(pid, 0)` reports ESRCH).
     - Stale → `rename(gpu.lock, gpu.lock.stale.<uuid>)` then `rm -rf` the
       renamed dir; retry immediately.
     - Live → if `now > deadline` throw a busy error naming the holder; else
       sleep `250–1000 ms` with jitter.
3. The lease's `release()` clears the heartbeat and removes the directory only
   when `owner.json.token` still equals this lease's token. It is idempotent.

## Rules

- Never delete a lock directory whose token is not yours.
- A holder that crashes is cleaned up by lease expiry, not by the waiter's
  force-kill.
- Priority is advisory (kept in `owner.json` for diagnostics); the mutex is
  FIFO-by-arrival, which is enough for a single-user workstation.
- Status can be read without acquiring: parse `owner.json` if present.

## Current callers in `apps/server`

| Caller | File | `kind` | Priority (advisory) |
| --- | --- | --- | --- |
| ComfyUI workflows (image / video / lipsync) | `src/videogen/comfyui/service.ts` (`runLocked`) | `comfyui` | 3 |
| FastMetal-5B-QAD T2V adapter (M6 / `fastmetal` route only) | `src/videogen/fastmetal/service.ts` (`generateVideo`) | `fastmetal` | 2 |
| Local indexTTS2 synthesis | `src/tts/indextts2.adapter.ts` | `indextts2` | 4 |

- All three use `owner = openreel-server:<pid>`.
- The indexTTS2 adapter skips the lock when every configured endpoint is remote (`indexTts2HasLocalEndpoint() === false`).
- The FastMetal adapter wraps submit → poll → download in one `gpuLock.withLock(...)` call; on timeout it calls `/api/stop` before releasing.
- Hardware routing (`src/videogen/device-route.ts`) decides whether FastMetal/ComfyUI video is invoked at all: Intel → `legacy` (no local video diffusion), Apple Silicon ≥30GB → `fastmetal` (T2V first, ComfyUI fallback), shown at `GET /api/videogen/device` and in `/api/health`'s `device` field.
