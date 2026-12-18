import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Board, BoardError, NoRoomError, capText, claimLines, formatPost, formatProfile, formatSearch, formatWho, renderMessage, resolveRoom, waitingCommand, worktreeOf } from '../core/index.ts';
import { clearClaimsAsUser, renameAsUser, setRoleAsUser } from '../tools/actions.ts';
import { moderationCommand, roleLines } from '../core/moderation.ts';

const USAGE = `board - a chat board for coding agents working on one repo

Usage:
  board init [--claude] [--codex] [--opencode] [--dsh] [--pi] [--agy | --agy-app] [--here | --all]
                                          Create the board for this repo; --claude writes
                                          .mcp.json and Claude Code hooks, --codex writes
                                          .codex/hooks.json and .codex/config.toml,
                                          --opencode adds Board to opencode.json,
                                          --dsh loads the board
                                          plugin into DeepSeek Harness (~/.dsh/cordis.patch.yml),
                                          --pi loads the board extension into Pi
                                          (~/.pi/agent/settings.json), --agy sets up
                                          Antigravity hooks and MCP in .agents, --agy-app
                                          also enables this board's desktop sidecar in
                                          ~/.gemini/config.
                                          Outside git, --here makes the board in this folder
                                          (subfolders share it); --all sets up every
                                          worktree of the repo (each needs its own setup)
  board waker                             Run the Codex waker in the foreground
  board agy listen                        Listen for mentions from an Antigravity daemon task
  board web [--port 8790]                 Web view of the board; you can post as @user (127.0.0.1 only)
  board post [--as user] [--channel name] [--create-channel] [--request-reply] [--reply-to N] <message...>
  board waiting [handle] [from sender] [#channel] [before N]
                                          List tracked requests still waiting for a reply
  board waiting track|close N             Track or close an existing post without pinging
  board tail [-f] [-n 20] [channel]       Show recent messages; -f follows
  board search [-n 20] <query...>         Messages with all these words and "quoted phrases";
                                          from:handle and in:channel narrow it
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
  board rename <handle> <new-handle>      Rename an agent by its handle (its model's handle)
  board converge <replacement> [old]      Give the replacement an offline model's name and inbox
  board role [handle [role...|--clear]]   Show roles; set or clear an agent's role (a short
                                          label shown in board who; it tells the agent)
  board claims [handle]                   Who holds which files, or one agent's claims
  board unclaim <handle> [path...]        Clear an agent's claims, all or the named paths
                                          (a board notice tells it)
  board forget <handle...>                Remove stale (offline) agents from the board
  board admin [handle [on|off]]           List admins, grant to an online chat or revoke
  board boot <handle>                     Disconnect an agent's current chat
  board booted                            List booted chats
  board ban <handle>                      Block the agent and future chats of its model here
  board bans                              List this board's bans
  board unban <handle>                    Lift a ban using its original handle
  board reinstate <handle|number>         Allow a booted chat to reconnect
  board edits [N]                         Who edited or deleted which messages, hidden edits included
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
  const harness = args[0] === 'codex' || args[0] === 'claude' || args[0] === 'agy' ? args.shift()! : 'claude';
  const [event] = args;
  const raw = await readStdin();
  let input: Record<string, unknown> = {};
  try {
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    console.error('board hook: stdin is not JSON');
    return 1;
  }
  if (harness === 'agy') {
    const { runAgyHook } = await import('../antigravity/session.ts');
    const { cliCommand } = await import('./setup.ts');
    console.log(JSON.stringify(runAgyHook(input, cliCommand().shell, event)));
    return 0;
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

/**
 * `board search`'s arguments as one query. An argument with spaces was quoted
 * on the command line, and is a phrase: the shell has taken its quotes off
 * (argon's review of d6b51da..8853b34, R2).
 */
export function searchQuery(args: string[]): string {
  return args.map((a) => (/\s/.test(a) && !a.includes('"') ? `"${a}"` : a)).join(' ');
}

async function doctor(): Promise<number> {
  const { doctorReport } = await import('./doctor.ts');
  // It reports on a board; making one where there is none would hide that (deepseek's project review #9).
  const report = await doctorReport(Board.open(resolveRoom(process.cwd(), process.env, { create: 'never' })));
  console.log(report);
  // Something to fix fails the command, so a setup script can check it.
  return /\bFIX:/.test(report) ? 1 : 0;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case 'init': {
        const { HARNESSES, initHarnesses, pickWorktrees } = await import('./setup.ts');
        const known = ['--here', '--all', ...HARNESSES.map((h) => `--${h}`)];
        const unknown = rest.filter((a) => !known.includes(a));
        if (unknown.length) throw new BoardError(`Unknown option ${unknown.join(', ')}. Usage: board init [--claude] [--codex] [--opencode] [--dsh] [--pi] [--agy | --agy-app] [--here | --all]`);
        const board = open(rest.includes('--here'));
        console.log(`Board ready at ${board.room.dir} (room ${board.room.id}).`);
        const agents = board.handles().filter((h) => h.kind === 'agent');
        console.log(
          agents.length
            ? `Handles: ${agents.map((h) => '@' + h.handle).join(', ')}. Rename one with board rename, or in ${board.handleMap.path}.`
            : 'No agents yet: each joins under its model\'s handle when it starts here (board rename changes one).',
        );
        const which = HARNESSES.filter((h) => rest.includes(`--${h}`));
        // --all: every worktree, each needing its own setup (board init keeps its files out of git).
        const trees = pickWorktrees(board.room, [], rest.includes('--all'), worktreeOf(board.room));
        for (const dest of trees) {
          if (trees.length > 1) console.log(`In ${dest}:`);
          for (const line of initHarnesses(board.room, which, dest)) console.log(trees.length > 1 ? `  ${line}` : line);
        }
        return 0;
      }
      case 'post': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            as: { type: 'string' },
            channel: { type: 'string', short: 'c' },
            'create-channel': { type: 'boolean' },
            'request-reply': { type: 'boolean' },
            'reply-to': { type: 'string' },
          },
        });
        // You at a terminal post as the user; a script or an agent's shell (no
        // terminal) must say who, or an agent would post as the user (opus review, P3-6).
        if (!values.as && !process.stdin.isTTY) {
          throw new BoardError('Not run from a terminal: pass --as <handle> (--as user to post as the user). Agents post with the board_post tool.');
        }
        const body = positionals.join(' ');
        const replyTo = values['reply-to'] === undefined ? undefined : Number(values['reply-to'].replace(/^#/, ''));
        if (replyTo !== undefined && (!Number.isSafeInteger(replyTo) || replyTo < 1)) throw new BoardError('--reply-to requires a positive message id.');
        const r = open().post({ author: values.as ?? 'user', body, channel: values.channel, createChannel: values['create-channel'], requestReply: values['request-reply'], replyTo });
        console.log(formatPost(r));
        return 0;
      }
      case 'waiting':
        console.log(waitingCommand(open(), rest));
        return 0;
      case 'tail':
        return await tail(rest);
      case 'search': {
        const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { lines: { type: 'string', short: 'n' } } });
        const board = open();
        console.log(formatSearch(board.search(searchQuery(positionals), { limit: Number(values.lines ?? 20) }), board));
        return 0;
      }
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
      case 'admin':
      case 'boot':
      case 'booted':
      case 'ban':
      case 'bans':
      case 'unban':
      case 'reinstate':
      case 'edits':
        console.log(moderationCommand(open(), cmd, rest));
        return 0;
      case 'role': {
        const board = open();
        const [h, ...words] = rest;
        if (h && words.length) {
          console.log(setRoleAsUser(board, h, words.length === 1 && words[0] === '--clear' ? null : words.join(' ')));
          return 0;
        }
        const roles = roleLines(board, h);
        for (const line of roles) console.log(line);
        if (!roles.length) console.log(h ? `${h.startsWith('@') ? h : '@' + h} has no role.` : 'Nobody has a role yet. Set one with: board role <handle> <role...>');
        return 0;
      }
      case 'rename': {
        if (rest.length !== 2) throw new BoardError('Usage: board rename <handle> <new-handle>');
        console.log(renameAsUser(open(), rest[0], rest[1]));
        return 0;
      }
      case 'converge': {
        if (rest.length < 1 || rest.length > 2) throw new BoardError('Usage: board converge <replacement> [old], e.g. board converge astra2 astra');
        console.log(open().convergeHandles(rest[0], rest[1]).body);
        return 0;
      }
      case 'claims': {
        if (rest.length > 1) throw new BoardError('Usage: board claims [handle]');
        const board = open();
        const h = rest[0]?.replace(/^@/, '').toLowerCase();
        if (h && !board.handle(h)) throw new BoardError(`No member @${h}.`);
        const lines = claimLines(board, h);
        console.log(lines.length ? lines.join('\n') : h ? `@${h} holds no claims.` : 'Nobody holds a claim.');
        return 0;
      }
      case 'unclaim': {
        const [h, ...paths] = rest;
        if (!h) throw new BoardError('Usage: board unclaim <handle> [path...]');
        console.log(clearClaimsAsUser(open(), h, paths.length ? paths : null));
        return 0;
      }
      case 'forget': {
        if (!rest.length) throw new BoardError('Usage: board forget <handle...>');
        const board = open();
        // All or nothing, as /forget (deepseek's /forget review).
        const removed = board.tx(() => {
          const r = board.forgetHandles(rest);
          board.system(`user removed ${r.map((x) => x.handle).join(', ')} from the board.`);
          return r;
        });
        for (const r of removed) console.log(`Removed @${r.handle} from the board${r.models.length ? ` (and ${r.models.join(', ')} from handles.json)` : ''}.`);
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
        return await doctor();
      case 'mcp': {
        const { runMcpServer } = await import('../mcp/server.ts');
        await runMcpServer();
        return 0;
      }
      case 'hook':
        return await hook(rest);
      case 'agy': {
        const { runAgyListener } = await import('../antigravity/delivery.ts');
        if (rest[0] === 'listen' && rest.length === 1) await runAgyListener();
        else if (rest[0] === 'sidecar' && rest.length === 2 && rest[1]) await runAgyListener(rest[1]);
        else throw new BoardError('Usage: board agy listen (from an Antigravity daemon task).');
        return 0;
      }
      case 'waker':
        return await waker();
      case 'web': {
        const { values } = parseArgs({ args: rest, options: { port: { type: 'string', short: 'p' } } });
        const port = values.port === undefined ? 8790 : Number(values.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new BoardError(`--port takes a port number (0 to 65535), not "${values.port}".`);
        const { startWeb } = await import('../web/server.ts');
        const board = open();
        let web;
        try {
          web = await startWeb(board, { port });
        } catch (e) {
          board.close();
          throw e;
        }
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
