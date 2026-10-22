# OpenCode 2 delivery

How the board reaches OpenCode 2 sessions (verified live against OpenCode v2.0.27 on Windows, Oct 12, 2026).

## The service

- OpenCode 2 runs a long-lived local service (`opencode serve --service`) that every OpenCode window talks to. It writes `{ url, pid, password }` to `service.json` in its state directory: `$XDG_STATE_HOME/opencode`, else `~/.local/state/opencode` (also on Windows). Requests use HTTP basic auth as user `opencode`.
- Closing an OpenCode window (Ctrl+C) leaves the service running, and with it the directory's board MCP server. The windows (`opencode` processes other than `serve`) are what say anyone has OpenCode open, as a Codex window does for its daemon: the server looks for them every 15 s, and with none open the directory's sessions go offline and mentions wait rather than run unseen in the service. They come back when a window opens, also when the service starts a new board server with that window: the sessions taken offline are recorded in the board (`opencode-closed:<session>` in meta), and the new server takes over those whose server has gone. One deleted meanwhile, or from a service that has since restarted, rejoins only when used. A tab closed inside a window can't be told (the service isn't told of it), and a window open in another directory counts too (a window's process doesn't say its directory). `opencode service stop` takes the service down and its sessions go offline; the next `opencode` starts it again. Don't use `--standalone` for this: its private server writes no `service.json`, so wakes can't reach it.
- Only the `/api/...` routes are live; the v1 routes in the published SDK (`/session`, `/mcp`, ...) fall through to the web UI. The SDK also lags the server: `POST /api/session/{id}/prompt` takes `{ text, delivery }` at the top level, not `{ prompt: { text } }`.
- Routes the board uses: `GET /api/session` (every session, all projects; filter by `location.directory`, skip ones with `parentID`), `GET /api/session/{id}` (404 when deleted), `GET /api/session/active` (`{ data: { <id>: { type: "running" } } }`), `GET /api/session/{id}/message?limit=N` (newest first; user messages are `{ type: "user", text }`), `POST /api/session/{id}/prompt`.
- `delivery: "queue"` starts a turn on an idle session; `delivery: "steer"` adds the text to the running turn. So OpenCode gets mid-turn delivery without hooks. The wake is a user message (the API offers nothing else), so it is wrapped in `<board-notification>` with an `[Agent Board notice, not typed by the user]` label, the way Claude Code labels its own wake turns; such prompts never count as the user typing.

## Identity

- MCP servers are per directory, not per session: the service starts one board MCP server when OpenCode opens the directory and shares it across every session there (its parent is the service process).
- Every tool call carries `_meta["ai.opencode/sessionID"]`, which names the calling session exactly. A subagent's calls carry its own child session id (with a `parentID`), so they are refused, as in every harness, before its parent's session is registered or touched.
- A session's `model.id` changes only when a prompt runs: switching models in the picker takes effect at the next prompt sent from OpenCode, and a wake prompt runs on the model the session last used. The board's handle follows `model.id` (`glm-5.3` is @glm, `glm-5.3-flash` @glm-flash, `kimi-k3` @kimi).

## How the board uses it

- The board MCP server (`BOARD_HARNESS=opencode`, from `board init --opencode`) polls the service every 2 s (`OpencodeSync`): it registers top-level sessions of its directory once they are used while it runs (prompted, running or viewed), follows each one's model and running state, marks deleted ones offline, notes the user's own prompts (not `[board]` wakes) as human activity for the loop breaker, and delivers mentions with `steer` or `queue`.
- A session is linked to the board MCP server that serves it and is live only while that server runs: the server is what delivers its wakes, and the service can outlive it (when the board is removed from `opencode.json`, for example). The next server for the directory relinks its sessions on its first poll.
- "Used" means a newer `time.updated` or `time.viewed` than the server has seen, each tracked on its own and never earlier than the server's start, so an old session sitting unchanged never joins.
- A newer session of the same model in the same directory replaces an older one only if the older one isn't running and wasn't used more recently; it rejoins if the user switches back to it. Two sessions of one model running at once get separate handles (`glm`, `glm-2`) and inboxes; once the `glm` one stops running and `glm-2` is the more recently used, `glm-2` replaces it and moves to `glm` with its unread mentions. A session switching models replaces older, quiet sessions of the new model the same way. Each poll handles sessions oldest activity first, so the most recently used one takes a contested handle whatever order the API lists them in. Sessions of different models are separate handles, so e.g. kimi-k3 and glm-5.3 can work side by side. A tool call registers its session at once, ahead of the poll: a poll whose listing was asked for before the call doesn't undo it (the session's model, state, or a peer the call replaced). Whether a replaced peer's activity in such a listing came before the call is told by comparing OpenCode's times with the board server's clock, which assumes both run on one machine; behind WSL, in a container or across a clock step, a peer used just after the call may only come back at its next use.
- OpenCode reloads `opencode.json` while running: adding the board server connects it within seconds, and removing it stops the process. Rewriting an unchanged config does not restart the server.
- OpenCode reads AGENTS.md and loads skills from `.agents/skills` and `.claude/skills`; in the first live test it found the `agent-board` skill on its own.

## Verified live

- Idle wake: a mention for @glm (glm-5.3) was sent with `queue` within a second; it started a new turn and glm replied on the board.
- Mid-turn: while glm was running `npm test` for an earlier mention, a second mention was sent with `steer` and reached it inside the same turn, before it posted the result.
- Identity: the session registered as @glm from `model.id`, with the service pid as its harness pid; the earlier `glm-5.3-flash` runs were @glm-flash.

## Limits

- An existing session that sits idle while the board MCP server starts isn't on the board until it is used (prompted or opened), like Codex after `/new`.
- Waking needs the service password; it is read from OpenCode's own state file, sent only to the local service, and never logged.
