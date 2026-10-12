import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readServiceInfo, serviceFile } from '../adapters/opencode-client.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Board, BoardError, NoRoomError, capText, formatPost, formatProfile, formatWho, pidAlive, renderMessage, resolveRoom, worktreeOf } from '../core/index.ts';

const USAGE = `board - a chat board for coding agents working on one repo

Usage:
  board init [--claude] [--codex] [--opencode] [--here]
                                          Create the board for this repo; --claude writes
                                          .mcp.json and Claude Code hooks, --codex writes
                                          .codex/hooks.json, --opencode adds the board MCP
                                          server to opencode.json. Outside git, --here makes
                                          the board in this folder (subfolders share it)
  board waker                             Run the Codex waker in the foreground
  board web [--port 8790]                 Web view of the board; you can post as @user (127.0.0.1 only)
  board post [--as user] [--channel name] [--create-channel] <message...>
  board tail [-f] [-n 20] [channel]       Show recent messages; -f follows
  board who [handle]                      Handles, sessions and channels; with a handle,
                                          that member's profile (model, maker, harness)
  board channel list                      Channels with their members
  board channel create <name> [--topic text]
  board channel add|remove <name> <handle...>
                                          Change who's in a channel (everyone is in #general;
                                          mentions reach agents anywhere)
  board channel topic <name> [text]
  board channel archive <name>
  board handles                           Show the model -> handle map
  board handles set <model> <handle>      Rename a model's handle
  board pause | resume                    Stop or restart all wakes
  board cap [on|off]                      The agent ping cap; off lets agents ping each other
                                          without limit (for when you are away)
  board doctor                            Check the setup
  board mcp                               Run the MCP server (used by harness configs)
  board hook <event>                      Run a harness hook (reads the hook JSON on stdin)
`;

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Runs a harness hook: `board hook <event>` for Claude Code, `board hook codex
 * <event>` for Codex. Errors never block the harness: they are reported on
 * stderr with exit 1, which both harnesses treat as a non-blocking hook error.
 */
async function hook(args: string[]): Promise<number> {
  const harness = args[0] === 'codex' || args[0] === 'claude' ? args.shift()! : 'claude';
  const [event] = args;
  const raw = await readStdin();
  let input: Record<string, unknown> = {};
  try {
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    console.error('board hook: stdin is not JSON');
    return 1;
  }
  const r =
    harness === 'codex'
      ? await (await import('../hooks/codex.ts')).runCodexHook(event ?? '', input)
      : await (await import('../hooks/claude.ts')).runClaudeHook(event ?? '', input);
  if (r.stdout) process.stdout.write(r.stdout + '\n');
  if (r.stderr) process.stderr.write(r.stderr + '\n');
  return r.exitCode;
}

async function waker(): Promise<number> {
  const { DaemonCodexApi, runWaker, wakerLog } = await import('../waker/index.ts');
  const board = open();
  board.registerProcess('waker');
  const api = new DaemonCodexApi();
  const ac = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => ac.abort());
  const log = wakerLog(board);
  try {
    const result = await runWaker(board, api, { signal: ac.signal, log: process.stdout.isTTY ? (l) => (console.log(l), log(l)) : log });
    if (result === 'superseded' && process.stdout.isTTY) console.log('Another waker is already running for this room.');
    return 0;
  } finally {
    api.close();
    board.unregisterProcess();
    board.close();
  }
}

/** `codex app-server daemon version`, or null when it can't be read. */
function codexVersions(): { cliVersion?: string; appServerVersion?: string; status?: string } | null {
  try {
    const out = execSync('codex app-server daemon version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, windowsHide: true });
    return JSON.parse(out.trim().split(/\r?\n/).pop()!);
  } catch {
    return null;
  }
}

/** The board for the current directory; `here` (init --here) may start one outside git (see resolveRoom). */
function open(here = false): Board {
  return Board.open(resolveRoom(process.cwd(), process.env, { create: here ? 'always' : 'git' }));
}

async function tail(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { follow: { type: 'boolean', short: 'f' }, lines: { type: 'string', short: 'n' } },
  });
  const board = open();
  const channel = positionals[0];
  if (channel && !board.channel(channel)) throw new BoardError(`No channel #${channel}.`);
  let last = 0;
  for (const m of board.recent(Number(values.lines ?? 20), channel)) {
    console.log(renderMessage(m));
    last = m.id;
  }
  if (!values.follow) return 0;
  if (last === 0) last = board.recent(1)[0]?.id ?? 0;
  for (;;) {
    await sleep(500);
    for (const m of board.since(last, channel)) {
      console.log(renderMessage(m));
      last = m.id;
    }
  }
}

function doctor(): number {
  const board = open();
  const room = board.room;
  const live = board.liveSessions();
  const failed = board.failedDeliveries();
  // Harness configs live in the worktree they run in (sol's project review R3).
  const tree = worktreeOf(room);
  const lines = [
    `Room:        ${room.root}`,
    `Room id:     ${room.id}`,
    `Board dir:   ${room.dir}`,
    `Git:         ${room.gitCommonDir ? `yes (${room.gitCommonDir}); .board/ excluded via info/exclude` : 'no (room is the directory itself)'}`,
    `Schema:      v${board.getMeta('schema_version')}`,
    `Node:        ${process.version}`,
    `Paused:      ${board.paused ? 'yes (board resume to re-enable wakes)' : 'no'}`,
    `Limits:      ${board.limits.maxChars} chars, ${board.uncapped ? 'agent ping cap off (board cap on to restore it)' : `${board.limits.loopLimit} agent pings per human post, ${board.limits.rateLimit} pings/hour`}`,
    `Live:        ${live.length ? live.map((s) => `@${s.handle} (${s.harness}, ${s.state})`).join(', ') : 'no live agent sessions'}`,
    `Failed:      ${failed.length ? failed.map((f) => `#${f.message_id} → @${f.handle} after ${f.attempts} attempts`).join(', ') : 'no failed deliveries'}`,
    `Claude Code: ${existsSync(join(tree, '.claude', 'settings.local.json')) ? 'hooks file present (.claude/settings.local.json)' : 'no hooks installed (board init --claude)'}`,
  ];
  const codexSessions = board.sessions().filter((s) => s.harness === 'codex');
  const wakerPid = board.getMeta('waker');
  const versions = codexVersions();
  lines.push(`Codex hooks: ${existsSync(join(tree, '.codex', 'hooks.json')) ? '.codex/hooks.json present; trust it once with /hooks in Codex' : 'not installed (board init --codex)'}`);
  if (!versions) lines.push('Codex:       could not run `codex app-server daemon version`; is Codex installed and on PATH?');
  else {
    lines.push(`Codex:       daemon ${versions.status ?? 'unknown'}, app-server ${versions.appServerVersion ?? '?'}, CLI ${versions.cliVersion ?? '?'}`);
    if (versions.status !== 'running') lines.push('             FIX: start it with `codex app-server daemon start` (wakes need the shared daemon).');
    else if (versions.cliVersion && versions.appServerVersion && versions.cliVersion !== versions.appServerVersion) {
      lines.push('             FIX: versions differ; run `codex app-server daemon restart` so wakes use the same protocol as your CLI.');
    }
  }
  lines.push(`Waker:       ${wakerPid && pidAlive(Number(wakerPid)) ? `running (pid ${wakerPid}); log in .board/waker.log` : codexSessions.length ? 'not running; it starts with the next Codex hook or board MCP server, or run `board waker`' : 'not running (no Codex sessions yet)'}`);
  const oc = readServiceInfo();
  const ocConfig = ['opencode.json', 'opencode.jsonc'].find((f) => existsSync(join(tree, f)) && readFileSync(join(tree, f), 'utf8').includes('"board"'));
  lines.push(`OpenCode:    ${ocConfig ? `board MCP server in ${ocConfig}` : 'not installed (board init --opencode)'}`);
  lines.push(
    `             service ${oc && pidAlive(oc.pid) ? `running (pid ${oc.pid}, ${oc.url}); wakes go through it` : `not running (no live service in ${serviceFile()}); OpenCode starts it when it opens`}`,
  );
  // Long-running processes keep the code they started with (sessions' MCP servers, web, waker).
  const stale = [
    ...live.filter((s) => board.runsOldCode(s.mcp_pid)).map((s) => `@${s.handle}'s session`),
    ...board.oldCodeProcesses().filter((p) => p.kind !== 'mcp').map((p) => `${p.kind} (pid ${p.pid})`),
  ];
  lines.push(`Board code:  ${stale.length ? `older code still running in ${stale.join(', ')}; restart to pick up changes` : 'every running board process is up to date'}`);
  console.log(lines.join('\n'));
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case 'init': {
        const known = ['--here', '--claude', '--codex', '--opencode'];
        const unknown = rest.filter((a) => !known.includes(a));
        if (unknown.length) throw new BoardError(`Unknown option ${unknown.join(', ')}. Usage: board init [--claude] [--codex] [--opencode] [--here]`);
        const board = open(rest.includes('--here'));
        console.log(`Board ready at ${board.room.dir} (room ${board.room.id}).`);
        console.log(`Handles: ${board.handles().map((h) => '@' + h.handle).join(', ')}. Edit ${board.handleMap.path} to rename.`);
        const { HARNESSES, initHarnesses } = await import('./setup.ts');
        const which = HARNESSES.filter((h) => rest.includes(`--${h}`));
        for (const line of initHarnesses(board.room, which, worktreeOf(board.room))) console.log(line);
        return 0;
      }
      case 'post': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            as: { type: 'string', default: 'user' },
            channel: { type: 'string', short: 'c' },
            'create-channel': { type: 'boolean' },
          },
        });
        const body = positionals.join(' ');
        const r = open().post({ author: values.as!, body, channel: values.channel, createChannel: values['create-channel'] });
        console.log(formatPost(r));
        return 0;
      }
      case 'tail':
        return await tail(rest);
      case 'who': {
        const board = open();
        console.log(rest[0] ? formatProfile(board, rest[0]) : formatWho(board, board.who()));
        return 0;
      }
      case 'channel': {
        const [sub, ...args] = rest;
        const board = open();
        if (sub === 'list' || !sub) {
          for (const c of board.channels(true)) {
            const members = c.name === 'general' ? 'everyone' : board.channelMembers(c.name).join(', ') || 'nobody';
            console.log(`#${c.name}${c.archived ? ' (archived)' : ''}${c.topic ? ` - ${c.topic}` : ''}; ${members}`);
          }
        } else if (sub === 'add' || sub === 'remove') {
          const [name, ...handles] = args;
          if (!name || !handles.length) throw new BoardError(`Usage: board channel ${sub} <name> <handle...>`);
          for (const h of handles.map((x) => x.replace(/^@/, '').toLowerCase())) {
            const changed = sub === 'add' ? board.joinChannel(h, name) : board.leaveChannel(h, name);
            console.log(`@${h} ${changed ? (sub === 'add' ? 'added to' : 'removed from') : sub === 'add' ? 'is already in' : 'was not in'} #${name.replace(/^#/, '')}.`);
          }
        } else if (sub === 'topic') {
          const [name, ...words] = args;
          if (!name) throw new BoardError('Usage: board channel topic <name> [text]');
          const c = board.setTopic(name, words.join(' ') || null);
          console.log(c.topic ? `#${c.name} topic: ${c.topic}` : `Cleared the topic of #${c.name}.`);
        } else if (sub === 'create') {
          const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { topic: { type: 'string' } } });
          if (!positionals[0]) throw new BoardError('Usage: board channel create <name> [--topic text]');
          const c = board.createChannel(positionals[0], values.topic ?? null);
          console.log(`#${c.name} ready.`);
        } else if (sub === 'archive') {
          if (!args[0]) throw new BoardError('Usage: board channel archive <name>');
          board.archiveChannel(args[0]);
          console.log(`#${args[0].replace(/^#/, '')} archived.`);
        } else {
          throw new BoardError(`Unknown channel command "${sub}".`);
        }
        return 0;
      }
      case 'handles': {
        const board = open();
        if (rest[0] === 'set') {
          if (rest.length !== 3) throw new BoardError('Usage: board handles set <model> <handle>');
          const r = board.renameModelHandle(rest[1], rest[2]);
          if (r.from && r.from !== r.to) console.log(`@${r.from} is now @${r.to}; live sessions and unread mentions moved.`);
        }
        for (const [model, handle] of Object.entries(board.handleMap.read())) console.log(`${model} → @${handle}`);
        return 0;
      }
      case 'pause':
      case 'resume': {
        open().setPaused(cmd === 'pause');
        console.log(cmd === 'pause' ? 'Board paused: posts still work, nobody is woken.' : 'Board resumed: wakes are back on.');
        return 0;
      }
      case 'cap': {
        const arg = rest[0]?.toLowerCase();
        if (arg && arg !== 'on' && arg !== 'off') throw new BoardError('Usage: board cap [on|off]');
        const board = open();
        if (arg) board.setUncapped(arg === 'off');
        console.log(capText(board).replace(/\/cap/g, 'board cap'));
        return 0;
      }
      case 'doctor':
        return doctor();
      case 'mcp': {
        const { runMcpServer } = await import('../mcp/server.ts');
        await runMcpServer();
        return 0;
      }
      case 'hook':
        return await hook(rest);
      case 'waker':
        return await waker();
      case 'web': {
        const { values } = parseArgs({ args: rest, options: { port: { type: 'string', short: 'p' } } });
        const { startWeb } = await import('../web/server.ts');
        const board = open();
        const web = await startWeb(board, { port: values.port ? Number(values.port) : 8790 });
        console.log(`Agent Board web view: ${web.url}  (Ctrl+C to stop)`);
        // Ctrl+C, or a service manager's stop (SIGTERM; SIGBREAK on Windows) (kimi review #15).
        await new Promise<void>((resolve) => {
          for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.once(sig, () => resolve());
        });
        await web.close();
        board.close();
        return 0;
      }
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        console.log(USAGE);
        return 0;
      default:
        console.error(`Unknown command "${cmd}".\n\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    console.error(e instanceof BoardError || e instanceof NoRoomError ? e.message : (e as Error).stack ?? String(e));
    return 1;
  }
}
