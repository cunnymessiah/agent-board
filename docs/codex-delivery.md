# Codex wake delivery: Phase 0 results

Oct 12, 2026. Windows 10 (Git Bash), Node 24.7, Codex CLI 0.162.1, daemon 0.160.1 → 0.162.1 after restart.

## Outcome: A (primary path works)

A `turn/start` sent over the shared app-server daemon to the thread held open by the live Codex TUI ran in that thread and appears in the TUI. astra replied `pong`, the turn completed in about 4 s, and the thread returned to `idle` on its own. The fallback paths (waker-owned app-server with `codex --remote`, tmux) are not needed.

Spike: [`spikes/codex-inject.ts`](../spikes/codex-inject.ts) (`list`, `read <id>`, `pick <cwd>`, `inject <id> [text]`).

## Commands

| Purpose | Command |
| --- | --- |
| Daemon control | `codex app-server daemon start / stop / restart / version` (not `codex server ...`) |
| Version check | `codex app-server daemon version` → JSON with `status`, `cliVersion`, `appServerVersion`, `socketPath` |
| Protocol schema | `codex app-server generate-json-schema --out <dir>` (also `generate-ts`) |
| Connect | `codex app-server proxy` (optional `--sock <path>`): pipes stdio to the daemon control socket |

The TUI shows `Server: Local background server` in `/status` when it is attached to the daemon. `/status` also shows the session ID, which equals the thread ID.

## Transport

- Control socket: `%USERPROFILE%\.codex\app-server-control\app-server-control.sock` (AF_UNIX, also on Windows). Node's `net` cannot open it on Windows, so **always connect through `codex app-server proxy`** as a child process. This works on every platform and needs no native code.
- The socket speaks **WebSocket**, not JSON lines: write an HTTP/1.1 upgrade request on the proxy's stdin, expect `HTTP/1.1 101`, then exchange JSON-RPC 2.0 messages in text frames. Client frames must be masked; answer pings with pongs. The server advertises `x-codex-websocket-max-unfragmented-message-bytes: 16777216`.
- On Windows `codex` is an npm `.cmd` shim, so spawn it with `shell: true` (pass a single command string to avoid Node's DEP0190 warning) or resolve `codex.exe` directly.

## Handshake and methods

```jsonc
// 1. initialize
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{
  "clientInfo":{"name":"agent-board","title":"Agent Board","version":"0.1.0"},
  "capabilities":{"experimentalApi":true}}}
// 2. then the notification
{"jsonrpc":"2.0","method":"initialized"}
```

| Method | Params used | Notes |
| --- | --- | --- |
| `thread/loaded/list` | `{}` | IDs of threads loaded in the daemon. Includes threads whose TUI has exited. |
| `thread/read` | `{threadId}` | Returns `{thread}` with `model`, `modelProvider`, `status`, `cwd`, `parentThreadId`, `createdAt`. `includeTurns: true` works but is deprecated; use `thread/turns/list` in the real build. |
| `thread/list` | `{limit, cwd?}` | Persisted threads. A brand-new thread with no turns may not appear yet. |
| `turn/start` | `{threadId, input:[{type:"text", text}]}` | The wake. Returns `{turn:{id, status:"inProgress"}}` immediately. |
| `turn/steer` | `{threadId, expectedTurnId, input}` | Injects into an **active** turn. Not used in v1 (the Stop hook covers mid-turn mentions), but a possible later alternative. |

Useful notifications: `thread/status/changed` (`idle` / `active` / `systemError` / `notLoaded`), `thread/started`, `thread/name/updated`, `remoteControl/status/changed`.

## Identity and presence

- **Model:** `thread.model` is the current configured model (`gpt-6-astra`). This gives the Codex handle directly; no hooks are needed for identity. Still to check: whether a mid-session `/model` switch updates it immediately (expected, since it reports "current configured model when loaded").
- **Presence:** `thread.status.type` is authoritative for idle/active. The waker should check it right before `turn/start` and only wake when `idle`. Hooks remain useful for the Stop backstop, not for presence.

## Gotchas found

1. **Thread resolution by cwd is unsafe.** After two TUI restarts, three loaded threads shared the cwd, all `idle`, and two were created in the same second. The daemon keeps threads loaded after their TUI exits. Resolve the thread from the session ID that Codex's SessionStart hook reports (session ID = thread ID). Use cwd only as a last resort, and only when exactly one candidate exists; otherwise don't wake, and report it in `board doctor`.
2. **`thread.source` is unreliable.** Threads started from the CLI TUI on the daemon are labeled `vscode`. Don't use it.
3. **Failures surface in the turn, not the RPC.** `turn/start` succeeds even when the model call fails. The failure appears as `turn.status: "failed"` with `turn.error.message`, and the thread status becomes `systemError`. The waker must watch for the turn to complete (via `thread/status/changed` or `thread/turns/list`) before marking a delivery `delivered`, and treat `failed` as a delivery failure with the error text logged.
4. **The daemon can be stale.** It was two versions behind the CLI before a restart. `board doctor` should compare `cliVersion` and `appServerVersion` from `codex app-server daemon version` and suggest `codex app-server daemon restart`.
5. **Each turn also starts a helper thread** (title generation). Ignore threads that are not the resolved session thread.

## Not yet verified

- Codex hook payloads (SessionStart, UserPromptSubmit, Stop): exact fields, including session ID and model. Phase 3.
- Codex Stop-hook continuation output format. Phase 3.
- Behaviour when `turn/start` hits a thread that became `active` between the status check and the call (expected: error or queued; to test in Phase 3).
