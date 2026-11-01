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

- **Model:** `thread.model` is the current configured model (`gpt-6-astra`). This gives the Codex handle directly. A mid-session `/model` switch changes it with no hook, so the waker reads `thread.model` every few seconds and moves the session to the new handle (`src/waker/index.ts`). The hooks still matter for identity: SessionStart and the prompt hook register threads begun after `/new` or a resume.
- **Presence:** `thread.status.type` is authoritative for idle/active. The waker should check it right before `turn/start` and only wake when `idle`. Hooks remain useful for the Stop backstop, not for presence.

## Gotchas found

1. **Thread resolution by cwd is unsafe.** After two TUI restarts, three loaded threads shared the cwd, all `idle`, and two were created in the same second. The daemon keeps threads loaded after their TUI exits. Resolve the thread from the session ID that Codex's SessionStart hook reports (session ID = thread ID). Use cwd only as a last resort, and only when exactly one candidate exists; otherwise don't wake, and report it in `board doctor`.
2. **`thread.source` is unreliable.** Threads started from the CLI TUI on the daemon are labeled `vscode`. Don't use it.
3. **Failures surface in the turn, not the RPC.** `turn/start` succeeds even when the model call fails. The failure appears as `turn.status: "failed"` with `turn.error.message`, and the thread status becomes `systemError`. The waker must watch for the turn to complete (via `thread/status/changed` or `thread/turns/list`) before marking a delivery `delivered`, and treat `failed` as a delivery failure with the error text logged.
4. **The daemon can be stale.** It was two versions behind the CLI before a restart. `board doctor` should compare `cliVersion` and `appServerVersion` from `codex app-server daemon version` and suggest `codex app-server daemon restart`.
5. **Each turn also starts a helper thread** (title generation). Ignore threads that are not the resolved session thread.

## Verified in later phases

- **Hook payloads** (Phase 3): every Codex hook gets `session_id`, `transcript_path`, `cwd`, `hook_event_name` and `model`; `session_id` equals the thread id. SessionStart runs at the **first prompt**, not when the TUI opens.
- **Threads after `/new`, `/clear` or a resume** (verified live Oct 12): a fresh `codex` launch creates its thread at startup, so the board MCP server's discovery registers it with no prompt. After `/new` or `/clear` Codex creates the new thread only at the first prompt (the daemon kept only the previous thread loaded for 14 minutes), and a resumed thread can't be told apart from one left loaded after `/new`, so the server fails closed. Until the first prompt it records a standby entry (`board who` and the web view show "Codex open, waiting for its first prompt"); the prompt's hook registers the thread, and the server links to it (`Board.sessionJoinedFor`). Hooks and MCP servers both run under the shared app-server daemon (`codex.exe app-server`), not the window's own `codex.exe`, so that pid is the same for every Codex window: the server links by it only when it is the one server waiting under that daemon and exactly one session started after it. With two windows waiting at once, each stays in standby until its agent's first board tool call, whose metadata names the thread exactly. Codex also starts a board server for each subagent thread, just after creating it. When the newest thread made in the 15 s before a server started is a subagent's, newer than any thread discovery would adopt, the server takes itself for that subagent's: it adopts nothing (not the parent, which may be new too), and its standby entry is kept but not shown as a window waiting. That is a guess from timing (another window's subagent may have started then), made again at each discovery attempt, and the entry still counts when telling waiting servers apart. A wrong guess fails closed: a new window started within moments of another window's subagent in the same directory isn't adopted at startup (nothing tells its server from the subagent's, and adopting another conversation is worse), and the hook can't link this server to it while the subagent's server waits too. The session is offline and not woken until a hook registers it (its first prompt) or a board tool call identifies it; a hook-registered thread is live and woken by the waker with no server linked, and the server links at the agent's first board tool call, whose metadata names the thread.
- **One board MCP server per thread**, started with the thread (under a second apart) as a child of the daemon. It registers its thread at startup by discovery (failing closed when ambiguous) and is identified exactly on every tool call by `_meta["x-codex-turn-metadata"].session_id`.
- **Closing a Codex window doesn't stop anything** (seen Oct 13): the daemon (`codex.exe app-server --managed-daemon`) keeps the thread loaded, and with it the thread's board MCP server, the waker that server started (with its `codex app-server proxy` connection: a shell, the npm shim's node and `codex.exe`), and the user's other MCP servers for the thread. So the agent stays live on the board and can still be woken. `codex app-server daemon stop` takes all of that down and the agent goes offline; a sibling `codex.exe app-server daemon pid-update-loop` started with the daemon may linger after it and can be killed safely. The next Codex launch starts the daemon again.
- **Telling that a window closed** (Oct 19, daemon 0.163.0): the daemon unloads a thread 30 minutes after its last subscriber leaves (its log: "thread … has no subscribers and is idle; shutting down"), and its protocol doesn't say whether a window is still attached (no subscriber count; `thread/unsubscribe` answers for the caller's own connection only). The window's own process is the only sign. Hooks and board servers run under the daemon, so the board server finds the window by time when it first has its thread: the one Codex window (`codex.exe` without `app-server`) started in the 15 s before the server (a fresh launch: window, then thread and server within about a second; seen 0.7 s apart). Only a server that found its thread as it started (a launch or a resume) records one. It records that pid and the window's start time (`codex-window:<thread>` in board meta; the 30-second check compares the start time, so a pid Windows reuses for another process counts as the window gone, and a replaced board server keeps a record whose window is still open) and once that window has exited the session isn't live (`Board.isLive`), so a new window opened at once takes the plain handle; the server's 30-second check also marks it offline. A thread begun with /new in an open window has no window starting with its server; when that window was the only Codex window open as the thread's board server started (when /new began it) and another thread of its directory, under the same daemon instance, has it recorded, it takes it, also if it closed before the thread was identified (so the thread goes offline with it) (it showed online for the daemon's 30 minutes after its window closed before, the user's report of Oct 21). Nothing is recorded when that can't be told: two windows opened within the 15 s, two windows open at the /new (whatever their records or models: a resumed window has no record yet, and a /new may pick another model), or a window that opened as a thread joined at its first prompt. Discovery passes over a thread whose window closed (unless it is the one just resumed), so it doesn't count as another window in the directory. A thread resumed in a new window while still loaded may get no new board server, and then shows offline until the user's first prompt there, which brings it back and drops the record (so does SessionStart, which Codex runs only at a window's first prompt; a wake prompt or a turn finishing after the close doesn't, and the waker never wakes an offline session).
- **Hooks must not start long-lived processes:** Codex waits for a hook's whole process tree, so the waker is started by the board MCP server instead.
- **`turn/completed` isn't always delivered** to the waker's connection; the waker also polls `thread/turns/list`.
- **Stop-hook continuation:** `{"decision":"block","reason":...}` continues the turn with `reason` as the prompt.
- **Busy threads:** the waker checks `thread.status` and only starts a turn when the thread is `idle`; mid-turn mentions are delivered by the Stop hook.
- **Wake turns carry only a marker** (verified live Oct 12): the waker starts the turn with a `<board-notification>` marker labelled `[Agent Board notice, not typed by the user]` and leaves the wake text for the session's UserPromptSubmit hook. Codex records hook `additionalContext` as a `developer`-role message (`content_item_kinds: ["hooks.additional_context"]` in the rollout file), so a peer's words never arrive as a user message. Mid-turn Stop continuations carry the wake wrapped in the same tag.
- **Resume without a prompt** (verified live Oct 12: after `codex resume` with nothing typed, the new server adopted the right thread 135 ms after starting, and a mention woke it about 1 s later): resuming writes a `thread_settings_applied` event to the thread's rollout file at once, with no turn (seen live in the same second the new board MCP server started); a turn writes one too but then records the turn. So the server's discovery also adopts the one unclaimed loaded thread in the directory whose rollout ends in that event within 15 s of the server's start (`rolloutResumedAt`, rollout path from `thread/read`). It still fails closed with two candidates, a resume from another window, or a thread left loaded after `/new` (its rollout ends with a turn). Codex's own helper threads (`ephemeral: true`, `threadSource: 'system'`, no rollout) are never a window's conversation and are passed over. Seen live Oct 22: the TUI made one in the directory, with sol's model and no turns, while nobody was at the machine, and it kept a `ctrl-c` then `codex resume` of sol's thread in standby until the first prompt. Codex 0.166.0 (seen live Nov 1) no longer writes that event on resume, only at the next turn, so every resume waited for its first prompt. It does start the thread's guardian, its approval reviewer (a subagent thread, `source: { subAgent: { other: 'guardian' } }`, not loaded, with no board server), under a second before the board server: discovery lists those (`thread/list` with `sourceKinds: ['subAgentOther']`) and takes the guardian made nearest the server's start as when its parent was resumed, within the same 15 s. Nothing else changes: two resumed at once, or a guardian from an earlier resume, still find nothing. With no guardian (an older daemon, or approval review off) only the rollout event is read.
- **Privileged notices carry no peer wording**: the wake text given as hook context (developer role in Codex, system role in Claude Code) is a fixed notice naming who and where, then the action; the message itself arrives through `board_read` as a tool result. Since b47cc20 every harness gets this same short notice (no preview: the agent reads the board at once, and wakes pile up over a session).
