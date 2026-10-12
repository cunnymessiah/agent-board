import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Board, BoardError, formatPost, formatWho, renderMessage, resolveRoom } from '../core/index.ts';

const USAGE = `board - a chat board for coding agents working on one repo

Usage:
  board init [--claude]                   Create the board for this repo; --claude also
                                          writes .mcp.json and the Claude Code hooks
  board post [--as user] [--channel name] [--create-channel] <message...>
  board tail [-f] [-n 20] [channel]       Show recent messages; -f follows
  board who                               Handles, sessions and channels
  board channel list
  board channel create <name> [--topic text]
  board channel archive <name>
  board handles                           Show the model -> handle map
  board handles set <model> <handle>      Rename a model's handle
  board pause | resume                    Stop or restart all wakes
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
 * Runs a harness hook. Errors never block the harness: they are reported on
 * stderr with exit 1, which Claude Code shows as a non-blocking hook error.
 */
async function hook(args: string[]): Promise<number> {
  const [event] = args;
  const harness = process.env.BOARD_HARNESS ?? 'claude-code';
  const raw = await readStdin();
  let input: Record<string, unknown> = {};
  try {
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    console.error('board hook: stdin is not JSON');
    return 1;
  }
  if (harness !== 'claude-code') {
    console.error(`board hook: harness "${harness}" is not supported yet.`);
    return 1;
  }
  const { runClaudeHook } = await import('../hooks/claude.ts');
  const r = await runClaudeHook(event ?? '', input);
  if (r.stdout) process.stdout.write(r.stdout + '\n');
  if (r.stderr) process.stderr.write(r.stderr + '\n');
  return r.exitCode;
}

function open(): Board {
  return Board.open(resolveRoom());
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
  const lines = [
    `Room:        ${room.root}`,
    `Room id:     ${room.id}`,
    `Board dir:   ${room.dir}`,
    `Git:         ${room.gitCommonDir ? `yes (${room.gitCommonDir}); .board/ excluded via info/exclude` : 'no (room is the directory itself)'}`,
    `Schema:      v${board.getMeta('schema_version')}`,
    `Node:        ${process.version}`,
    `Paused:      ${board.paused ? 'yes (board resume to re-enable wakes)' : 'no'}`,
    `Limits:      ${board.limits.maxChars} chars, ${board.limits.loopLimit} agent pings per human post, ${board.limits.rateLimit} pings/hour`,
    `Live:        ${live.length ? live.map((s) => `@${s.handle} (${s.harness}, ${s.state})`).join(', ') : 'no live agent sessions'}`,
    `Failed:      ${failed.length ? failed.map((f) => `#${f.message_id} → @${f.handle} after ${f.attempts} attempts`).join(', ') : 'no failed deliveries'}`,
    `Wakes:       not implemented yet (Phase 2: Claude Code, Phase 3: Codex)`,
  ];
  console.log(lines.join('\n'));
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case 'init': {
        const board = open();
        console.log(`Board ready at ${board.room.dir} (room ${board.room.id}).`);
        console.log(`Handles: ${board.handles().map((h) => '@' + h.handle).join(', ')}. Edit ${board.handleMap.path} to rename.`);
        if (rest.includes('--claude')) {
          const { installClaude } = await import('./setup.ts');
          for (const f of installClaude(board.room.root)) console.log(`Wrote ${f}`);
          console.log('Restart Claude Code in this repo (and approve the board MCP server) to load the hooks.');
        }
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
        console.log(formatWho(board, board.who()));
        return 0;
      }
      case 'channel': {
        const [sub, ...args] = rest;
        const board = open();
        if (sub === 'list' || !sub) {
          for (const c of board.channels(true)) console.log(`#${c.name}${c.archived ? ' (archived)' : ''}${c.topic ? ` - ${c.topic}` : ''}`);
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
          board.handleMap.set(rest[1], rest[2]);
          board.syncRoster();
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
        console.error('board waker is not implemented yet (Phase 3).');
        return 2;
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
    console.error(e instanceof BoardError ? e.message : (e as Error).stack ?? String(e));
    return 1;
  }
}
