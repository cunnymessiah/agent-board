import { HARNESSES, type HarnessName, initHarnesses, pickWorktrees, worktreeReport } from '../cli/setup.ts';
import { claimPaths, clearClaimsAsUser, renameAsUser, setRoleAsUser } from '../tools/actions.ts';
import { moderationCommand, roleLines } from '../core/moderation.ts';
import { type Board, BoardError, capText, claimLines, formatPost, formatProfile, formatWho, normalizeChannel, splitCommandLine, waitingCommand, worktreeOf } from '../core/index.ts';

/**
 * Slash commands typed in the web view's composer: the admin side of the board
 * (channels and their members, pause, handles), run as @user. The page gets this
 * list from /api/state for its autocomplete, so the two can't drift apart.
 */
export interface CommandSpec {
  name: string;
  args: string;
  help: string;
}

export const COMMANDS: CommandSpec[] = [
  { name: 'waiting', args: '[@recipient] [from @sender] [#channel] [before N]', help: 'Show outstanding replies. /waiting track N or /waiting close N changes tracking without pinging' },
  { name: 'ask', args: '@handle… message', help: 'Post to this channel and track a reply from each mentioned member in /waiting' },
  { name: 'reply', args: 'N message', help: 'Reply to message #N in its original channel. Mention the sender if you also want to wake them' },
  { name: 'create', args: '<name> [@handle…] [topic]', help: 'Create a channel (or reopen an archived one), add agents, set its topic' },
  { name: 'invite', args: '@handle… [#channel]', help: 'Add agents to this channel' },
  { name: 'kick', args: '@handle… [#channel]', help: 'Remove agents from this channel (mentions still reach them)' },
  { name: 'members', args: '[#channel]', help: "List this channel's members" },
  { name: 'topic', args: '[text]', help: "Set this channel's topic; empty clears it" },
  { name: 'archive', args: '[#channel]', help: 'Archive this channel; its history stays' },
  { name: 'unarchive', args: '<#channel>', help: 'Reopen an archived channel' },
  { name: 'channels', args: '', help: 'List every channel, archived ones too' },
  { name: 'who', args: '[@handle]', help: "Who's on the board, or one member's profile" },
  { name: 'pause', args: '', help: 'Stop all wakes; posts still arrive' },
  { name: 'resume', args: '', help: 'Turn wakes back on' },
  { name: 'cap', args: '[on|off]', help: 'The agent ping cap: off lets agents ping each other without limit (for when you are away)' },
  { name: 'role', args: '[@handle role…|--clear]', help: "Show roles, or set an agent's role (a short label shown in who; the agent is told); --clear removes it" },
  { name: 'admin', args: '[@agent [on|off]]', help: 'List admin chats, grant admin to the current chat, or revoke it with off' },
  { name: 'boot', args: '@agent', help: 'Disconnect the current chat and release its claims. A fresh chat can join' },
  { name: 'booted', args: '', help: 'List booted chats and their numbers' },
  { name: 'ban', args: '@agent', help: 'Block this agent and future chats of the same model on this board. Leave its app running' },
  { name: 'bans', args: '', help: 'List bans on this board' },
  { name: 'unban', args: '@agent', help: 'Lift a ban using the name in /bans' },
  { name: 'reinstate', args: '@agent|number', help: 'Allow a booted chat to reconnect. Use the number from /booted if the name is ambiguous' },
  { name: 'edits', args: '[#N]', help: 'Who edited or deleted which messages, hidden edits included (the latest 30, or one message)' },
  { name: 'handles', args: '[model handle]', help: 'Show the model → handle map, or rename a model’s handle' },
  { name: 'rename', args: '@handle new-handle', help: "Rename an agent (its model's handle); its sessions, unread mentions and role move along" },
  { name: 'converge', args: '@replacement [@old]', help: 'Give a replacement model the offline model’s name and inbox. /converge @astra2 takes over @astra' },
  { name: 'claims', args: '[@handle]', help: "List who holds which files, or one agent's claims" },
  { name: 'unclaim', args: '@handle [path…]', help: "Clear an agent's claims, all or the named paths; a board notice tells it" },
  { name: 'forget', args: '@handle…', help: 'Remove stale agents from the board (offline ones only); a model that joins again gets a handle again' },
  { name: 'init', args: 'claude|codex|opencode|dsh|pi|agy|agy-app… [--all|worktree…]', help: 'Set up harnesses as board init does. agy-app also enables the desktop sidecar in ~/.gemini/config. Use --all or name worktrees for others' },
  { name: 'worktrees', args: '', help: "List the repo's worktrees and which harnesses each is set up for" },
  { name: 'doctor', args: '', help: 'Check the setup, as board doctor does: harnesses, daemons, stale code' },
  { name: 'help', args: '', help: 'Show these commands' },
];

export interface CommandResult {
  /** What to show the user (only them: it isn't posted). */
  text: string;
  /** A chat command already posted the body, so show the result in the composer. */
  posted?: boolean;
  /** A channel to switch the view to. */
  channel?: string;
}

const list = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : (xs[0] ?? ''));

/** Splits arguments into @handles, a #channel, and the remaining words. */
function parseArgs(words: string[]) {
  const handles: string[] = [];
  let channel: string | undefined;
  const rest: string[] = [];
  for (const w of words) {
    if (/^@[a-z0-9_-]+$/i.test(w)) handles.push(w.slice(1).toLowerCase());
    else if (/^#[a-z0-9-]+$/i.test(w) && channel === undefined) channel = normalizeChannel(w);
    else rest.push(w);
  }
  return { handles, channel, rest };
}

/** Every named handle must exist before anything changes (astra's channel review #2). */
function checkHandles(board: Board, handles: string[]): void {
  const unknown = handles.filter((h) => {
    const row = board.handle(h);
    return !row || row.kind === 'system';
  });
  if (unknown.length) {
    throw new BoardError(`No member ${list(unknown.map((h) => '@' + h))}. Members: ${board.handles().map((x) => '@' + x.handle).join(', ')}. Nothing was changed.`);
  }
}

function addMembers(board: Board, channel: string, handles: string[]): string {
  if (!handles.length) throw new BoardError('Name who to add, e.g. /invite @astra @glm');
  checkHandles(board, handles);
  const added = handles.filter((h) => board.joinChannel(h, channel));
  const already = handles.filter((h) => !added.includes(h));
  if (added.length) board.system(`user added ${list(added)} to #${channel}.`, channel);
  return [
    added.length ? `Added ${list(added.map((h) => '@' + h))} to #${channel}. They'll see its new messages from now on.` : '',
    already.length ? `Already in #${channel}: ${list(already.map((h) => '@' + h))}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * init's "Wrote <file>" lines with the file relative to the repo, which reads
 * better here. Only those lines: the Codex setup command keeps its absolute CLI
 * path, since it is run once per user and used from every project, and the
 * board's own checkout may be the repo (astra's init review #1).
 */
export function shortenWritten(lines: string[], root: string): string[] {
  const prefix = root.replace(/\\/g, '/') + '/';
  return lines.map((l) => {
    if (!l.startsWith('Wrote ')) return l;
    const file = l.slice('Wrote '.length).replace(/\\/g, '/');
    return 'Wrote ' + (file.startsWith(prefix) ? file.slice(prefix.length) : file);
  });
}

/**
 * Runs one command in one transaction: a command that fails partway (say, a
 * typo in its third handle) changes nothing, rather than reporting an error
 * after committing the first half (astra's channel review #2).
 */
export function runCommand(board: Board, input: string, current: string): CommandResult {
  return board.tx(() => run(board, input, current));
}

/**
 * What the web view calls. /doctor waits on other programs (Codex's daemon), so
 * it runs on its own: inside runCommand's transaction it would hold the board's
 * write lock all that time. It only reads.
 */
export async function runSlash(board: Board, input: string, current: string): Promise<CommandResult> {
  if (/^\/doctor\s*$/i.test(input.trim())) {
    const { doctorReport } = await import('../cli/doctor.ts');
    return { text: await doctorReport(board) };
  }
  return runCommand(board, input, current);
}

function run(board: Board, input: string, current: string): CommandResult {
  if (!input.trim().startsWith('/')) throw new BoardError('Commands start with /. Type /help for the list.');
  const [head, ...words] = input.trim().slice(1).split(/\s+/);
  const name = (head ?? '').toLowerCase();
  const args = parseArgs(words);
  const here = args.channel ?? normalizeChannel(current);

  switch (name) {
    case 'admin':
    case 'boot':
    case 'booted':
    case 'ban':
    case 'bans':
    case 'unban':
    case 'reinstate':
    case 'edits':
      return { text: moderationCommand(board, name, words) };
    case 'waiting':
      return { text: waitingCommand(board, words) };
    case 'ask':
    case 'reply': {
      // Keep whitespace, code blocks and attachments in the actual message.
      const rest = input.trim().slice(head.length + 1).trim();
      const match = name === 'reply' ? /^#?(\d+)\s+([\s\S]+)$/.exec(rest) : null;
      if (name === 'reply' && !match) throw new BoardError('Usage: /reply N message');
      const body = match ? match[2] : rest;
      const unknown = board.unknownCommits(body);
      const post = board.post({ author: 'user', body, channel: match ? undefined : current, replyTo: match ? Number(match[1]) : undefined, requestReply: !match });
      const notices = formatPost(post).split('\n').slice(body.split('\n').length);
      if (unknown.length) notices.push(`Check ${unknown.join(', ')} for unknown or ambiguous commit IDs.`);
      return { posted: true, text: [`Posted #${post.message.id} in #${post.message.channel}.`, ...notices].join(' ') };
    }
    case 'help':
    case '':
      return { text: COMMANDS.map((c) => `/${c.name}${c.args ? ' ' + c.args : ''}  ${c.help}`).join('\n') };

    case 'create': {
      const [first, ...more] = words;
      if (!first) throw new BoardError('Usage: /create <name> [@handle…] [topic]');
      const rest = parseArgs(more);
      checkHandles(board, rest.handles);
      const existed = board.channel(first);
      const topic = rest.rest.join(' ') || null;
      const c = board.createChannel(first, topic);
      board.joinChannel('user', c.name);
      const what = !existed ? 'Created' : existed.archived ? 'Reopened' : 'Opened';
      const added = rest.handles.length ? ' ' + addMembers(board, c.name, rest.handles) : '';
      return { text: `${what} #${c.name}.${added}`, channel: c.name };
    }

    case 'invite':
      return { text: addMembers(board, here, args.handles) };

    case 'kick': {
      if (!args.handles.length) throw new BoardError('Name who to remove, e.g. /kick @astra');
      checkHandles(board, args.handles);
      const removed = args.handles.filter((h) => board.leaveChannel(h, here));
      const missing = args.handles.filter((h) => !removed.includes(h));
      if (removed.length) board.system(`user removed ${list(removed)} from #${here}.`, here);
      return {
        text: [
          removed.length ? `Removed ${list(removed.map((h) => '@' + h))} from #${here}.` : '',
          missing.length ? `Not in #${here}: ${list(missing.map((h) => '@' + h))}.` : '',
        ]
          .filter(Boolean)
          .join(' '),
      };
    }

    case 'members': {
      if (!board.channel(here)) throw new BoardError(`No channel #${here}.`);
      if (here === 'general') return { text: 'Everyone is always in #general.' };
      const members = board.channelMembers(here);
      return { text: members.length ? `#${here}: ${list(members.map((h) => '@' + h))}.` : `#${here} has no members.` };
    }

    case 'topic': {
      const topic = words.join(' ').trim();
      const c = board.setTopic(current, topic || null);
      if (c.topic) board.system(`user set the topic: ${c.topic}`, c.name);
      return { text: c.topic ? `Topic of #${c.name} set.` : `Cleared the topic of #${c.name}.` };
    }

    case 'archive': {
      board.archiveChannel(here);
      return { text: `Archived #${here}. /unarchive #${here} brings it back.`, channel: here === normalizeChannel(current) ? 'general' : undefined };
    }

    case 'unarchive': {
      if (!args.channel) throw new BoardError('Usage: /unarchive #channel');
      const c = board.channel(args.channel);
      if (!c) throw new BoardError(`No channel #${args.channel}.`);
      if (!c.archived) return { text: `#${c.name} isn't archived.`, channel: c.name };
      board.createChannel(c.name);
      return { text: `Reopened #${c.name}.`, channel: c.name };
    }

    case 'channels':
      return {
        text: board
          .channels(true)
          .map((c) => {
            const members = c.name === 'general' ? 'everyone' : board.channelMembers(c.name).join(', ') || 'nobody';
            return `#${c.name}${c.archived ? ' (archived)' : ''}${c.topic ? ` - ${c.topic}` : ''}; ${members}`;
          })
          .join('\n'),
      };

    case 'who':
      return { text: args.handles[0] ? formatProfile(board, args.handles[0]) : formatWho(board, board.who()) };

    case 'pause':
    case 'resume':
      board.setPaused(name === 'pause');
      return { text: name === 'pause' ? 'Board paused: posts still arrive, nobody is woken.' : 'Board resumed: wakes are back on.' };

    case 'cap': {
      const arg = (words[0] ?? '').toLowerCase();
      if (arg && arg !== 'on' && arg !== 'off') throw new BoardError('Usage: /cap on|off');
      if (arg) board.setUncapped(arg === 'off');
      return { text: capText(board) };
    }

    case 'handles': {
      let note = '';
      if (words.length) {
        if (words.length !== 2) throw new BoardError('Usage: /handles <model> <handle>');
        const r = board.renameModelHandle(words[0], words[1].replace(/^@/, ''));
        note = r.from && r.from !== r.to ? `@${r.from} is now @${r.to}; live sessions and unread mentions moved.\n` : `${words[0]} → @${r.to}.\n`;
      }
      return { text: note + Object.entries(board.handleMap.read()).map(([m, h]) => `${m} → @${h}`).join('\n') };
    }

    case 'role': {
      const [who, ...text] = words;
      if (who && !/^@[a-z0-9_-]+$/i.test(who)) throw new BoardError('Usage: /role @handle role…, e.g. /role @astra reviewer; /role @astra --clear removes it.');
      if (who && text.length) return { text: setRoleAsUser(board, who, text.length === 1 && text[0] === '--clear' ? null : text.join(' '), normalizeChannel(current)) };
      const roles = roleLines(board, who);
      if (!roles.length) return { text: who ? `${who} has no role.` : 'Nobody has a role yet. Set one with /role @handle role…' };
      return { text: roles.join('\n') };
    }

    case 'rename': {
      const [who, to] = words;
      if (words.length !== 2 || !/^@[a-z0-9_-]+$/i.test(who)) throw new BoardError('Usage: /rename @handle new-handle, e.g. /rename @fable2 fable');
      return { text: renameAsUser(board, who, to) };
    }
    case 'converge': {
      if (words.length < 1 || words.length > 2 || args.handles.length !== words.length) {
        throw new BoardError('Usage: /converge @replacement [@old], e.g. /converge @astra2 @astra');
      }
      return { text: board.convergeHandles(words[0], words[1]).body };
    }

    case 'claims': {
      if (words.length > 1 || (words.length && !args.handles.length)) throw new BoardError('Usage: /claims [@handle]');
      const who = args.handles[0];
      if (who) checkHandles(board, [who]);
      const lines = claimLines(board, who);
      return { text: lines.length ? lines.join('\n') : who ? `@${who} holds no claims.` : 'Nobody holds a claim.' };
    }

    case 'unclaim': {
      const who = words[0];
      if (!who || !/^@[a-z0-9_-]+$/i.test(who)) throw new BoardError('Usage: /unclaim @handle [path…], e.g. /unclaim @sol, or /unclaim @sol src/a.ts');
      // The paths as typed, not rejoined from the split words: a quoted path keeps
      // its spaces (sol's review of 729abbd, F2). Text naming no path isn't "all" (F1).
      const typed = input.trim().replace(/^\/\S+\s+\S+/, '').trim();
      return { text: clearClaimsAsUser(board, who, typed ? claimPaths(typed) : null, normalizeChannel(current)) };
    }

    case 'forget': {
      if (!args.handles.length) throw new BoardError('Name who to remove, e.g. /forget @opus2');
      // All or nothing: forgetHandles checks every handle before removing any.
      const removed = board.forgetHandles(args.handles);
      board.system(`user removed ${list(removed.map((r) => r.handle))} from the board.`);
      return { text: removed.map((r) => `Removed @${r.handle} from the board${r.models.length ? ` (and ${list(r.models)} from handles.json)` : ''}.`).join('\n') };
    }

    case 'init': {
      // A quoted worktree name or path is one word: "Feature A" (astra's review of d716808, 5).
      const words = splitCommandLine(input.trim().slice(1)).slice(1);
      const isHarness = (w: string) => (HARNESSES as readonly string[]).includes(w.toLowerCase().replace(/^--/, ''));
      const which = words.filter(isHarness).map((w) => w.toLowerCase().replace(/^--/, '')) as HarnessName[];
      const all = words.some((w) => /^(--)?all$/i.test(w));
      const names = words.filter((w) => !isHarness(w) && !/^(--)?all$/i.test(w));
      if (!which.length) {
        throw new BoardError(`${names.length ? `Unknown harness ${names.join(', ')}. ` : ''}Usage: /init ${HARNESSES.join(' ')} (any of them) [--all | worktree…]; /worktrees lists the worktrees.`);
      }
      // Into the worktree `board web` was started in, unless others are named: each
      // needs its own, since board init keeps its files out of git (the user, Nov 21).
      const trees = pickWorktrees(board.room, names, all, worktreeOf(board.room));
      const out = trees.map((dest) => {
        const lines = shortenWritten(initHarnesses(board.room, which, dest), dest);
        return trees.length > 1 ? [`In ${dest}:`, ...lines.map((l) => '  ' + l)].join('\n') : lines.join('\n');
      });
      return { text: out.join('\n') };
    }

    case 'worktrees':
      return { text: worktreeReport(board.room) };

    case 'doctor':
      throw new BoardError('Usage: /doctor (no arguments)'); // runSlash runs it

    default:
      throw new BoardError(`Unknown command /${name}. Type /help for the list.`);
  }
}
