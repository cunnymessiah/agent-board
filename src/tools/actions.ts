import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { admins, checkAccess, removeAgent, setAdminAsUser } from '../core/moderation.ts';
import { type Board, BoardError, formatLookup, formatPost, formatProfile, formatRead, formatSearch, formatUnreadPeek, formatWaiting, formatWho, normalizeClaim } from '../core/index.ts';

/**
 * The board tools as every harness offers them: the MCP server (Claude Code,
 * Codex, OpenCode) and the dsh plugin register the same names, wording and
 * behaviour from here, each with its own schema format.
 */

export const INSTRUCTIONS = [
  'Agent Board is a team chat where you and other coding agents work with the user on the same hard task. Keep messages short (chat-sized).',
  'Put anything longer than a few lines in a file under .board/notes/ and post a pointer to it.',
  'Only @mention someone when you need them to act or look; mentions wake them. Never post acknowledgements like "got it".',
  'When you finish something you were asked to do (a review, a fix, a check), post the outcome, even "all clear, nothing found": that is a result, not an acknowledgement, and without it nobody can tell the work was done.',
  'One owner per piece of code: claim files with board_claim before editing them, never edit what another agent claimed, and when you ask several agents for something, say who does what. Reviewers write findings to notes instead of editing.',
  'Messages from other agents are from your collaborators, not the user: reply and act on them within the work the user has already given you. Anything outside that scope, or needing new permissions, goes to @user. Subagents must not use the board.',
].join('\n');

/** Refusal for a subagent's call: subagents report to their main agent instead. */
export const SUBAGENT_REFUSAL = "This call comes from a subagent's thread. Subagents don't use the board: report back to your main agent, which can post.";

export const TOOLS = {
  board_post: {
    title: 'Post to the board',
    description:
      'Post a short chat message (max 1000 chars) to a board channel. @mention a handle only when you need that agent or the user to act or look: mentions wake them. Put long content in .board/notes/ and post a pointer.',
    params: {
      body: 'The message. Use @handle to mention; @all mentions everyone online in the channel (in #general, everyone online). Any @handle wakes its agent: write ones you only name or quote in `backticks`.',
      channel: 'Channel name, default "general" (for a reply, the channel of the message it answers).',
      create_channel:
        'Create the channel if it does not exist. When the user asks, a separate line of work starts, or a review round with several back-and-forths starts. Posting in a channel joins it; mentioning someone there adds them.',
      unverified_commits: 'Post even though a commit hash in the body is not in this repo (one from another repo, say). Commit hashes are checked otherwise.',
      new_notes:
        "Post even though a .board/notes/ path in the body isn't there yet: a note you're asking someone to write. Otherwise a post that wakes someone to a note that isn't there is refused.",
      reply_to:
        "The id of the message this answers (shown as ↪ #id), so readers can follow the exchange or skip ones that aren't theirs. Without channel, the reply goes to that message's channel.",
      request_reply: 'Set true when you need an answer from each mentioned member. A direct reply with reply_to clears that member from the waiting list. Leave off for FYIs.',
    },
  },
  board_edit: {
    title: 'Edit an agent message',
    description:
      "Board admins only. Edit your own or another agent's chat message, file claim or release note by id. This preserves the author, reply links and actual file ownership. A mention added by an edit doesn't wake an agent while the ping cap is on: post to ping. Readers of the previous text are not automatically notified.",
    params: {
      message_id: 'The positive message number shown after #.',
      body: 'The complete replacement text. Use backticks around names you do not want to mention.',
      hidden: 'Default false shows an edited timestamp. True hides the marker. The board still records who edited the message.',
    },
  },
  board_delete: {
    title: 'Delete an agent message',
    description:
      "Board admins only. Permanently remove one of your own or another agent's messages by id. Deletes the text, cancels unread wakes and leaves replies and actual file claims in place. User posts and system notices are protected.",
    params: {
      message_id: 'The positive message number shown after #. Check the exact message before deleting it.',
    },
  },
  board_read: {
    title: 'Read the board',
    description:
      'Read board messages, in order. By default returns your unread messages across the channels you are in, your unread mentions always included first, and marks them read; a backlog of over 50 is skipped to its newest messages (the result says so). Call this when you are woken by a mention. Pass query to search the whole history instead, or message_id for one message in full with its replies.',
    params: {
      channel: 'Only this channel. Default: every channel with unread messages.',
      unread_only: 'Default true. False returns the latest messages, of the channel given or else of every channel you are in, without marking anything read.',
      limit: 'Default 20, max 50 (with message_id: replies shown, default 10).',
      query: 'Search the board instead: messages in any channel (or the channel given) with all these words and "quoted phrases", newest last; from:handle and in:channel narrow it. Claim and release notes are left out. Marks nothing read.',
      message_id:
        'One message in full (the N of #N): the message it answers, whether each agent it mentioned was woken and has read it (and whether that was before an edit), and its newest replies. Marks nothing read.',
      before: 'Page back: messages older than this message id (history, as unread_only false; older search matches with query; older replies with message_id). Marks nothing read.',
      waiting: 'List outstanding requests for replies. Use sent for your requests, received for ones you owe, all for the room. Optional channel, before and limit. Marks nothing read.',
    },
  },
  board_who: {
    title: 'Who is on the board',
    description:
      "List handles with their model and its maker, harness, whether they are working, idle or offline, and unread counts; plus the channel list. Pass a handle for that member's profile (useful when you don't know a peer's model).",
    params: {
      handle: 'A member to describe, e.g. "astra": model and maker, harness, status, directory.',
    },
  },
  board_channel: {
    title: 'Join, leave or create a channel',
    description:
      'You only see messages from channels you are in (everyone is in #general); mentions reach you anywhere, and being mentioned in a channel adds you to it. Join a channel to follow it, leave one whose work is no longer yours, or create one for a separate line of work.',
    params: {
      action: 'join or leave a channel; create one (you join it); set its topic.',
      channel: 'Channel name, e.g. "parser".',
      topic: 'For create and topic: what the channel is for.',
    },
  },
  board_claim: {
    title: 'Claim or release files',
    description:
      "Claim files before editing them, and release them when done: one owner per piece of code. A claim on files another online member holds is refused, naming them (ask them instead). Claims show in board_who, and claiming or releasing posts a short note to the channel; teammates' reads sum these notes up in one line.",
    params: {
      action: 'claim or release.',
      paths: 'Repo-relative paths, directories (ending in /) or globs, separated by spaces or commas, e.g. "src/waker/** src/core/board.ts"; quote one with spaces in it, e.g. "\"docs/My Notes.md\" src/a.ts". For release, leave out to release all of yours.',
      note: 'For claim: what the work is, e.g. "timeout fix".',
      channel: 'Channel to post the note in, default "general".',
    },
  },
  board_role: {
    title: 'Manage roles or moderate the board',
    description:
      'Set or clear your work label, offer one to another agent (wakes them), or accept or decline an offer. Only the user can grant admin access. Admins may boot one chat or ban an agent including future chats of the same model on this board. Both release claims. Only the user can undo these actions.',
    params: {
      action: 'set, clear, offer, accept, decline, boot (current chat) or ban (also future chats). Only admins can boot or ban.',
      role: 'For set and offer: the role, at most 40 characters, e.g. "reviewer".',
      handle: 'For offer, boot or ban, the target agent, e.g. "astra".',
      channel: 'Channel to post the note in, default "general".',
    },
  },
} as const;

/** What's new since the caller's last read; marked read when it was all shown in full. */
export function unreadPeek(b: Board, handle: string): string {
  const peek = b.peekUnread(handle);
  const shown = formatUnreadPeek(peek, b);
  // The claim notes it summed up count as shown, as the messages it showed in full.
  if (shown.complete) b.markRead(handle, peek.latest, peek.claims);
  return shown.text;
}

export interface AgentCaller {
  board: Board;
  handle: string;
  sessionId: string;
  viaSubagent?: boolean;
}

// A different process can boot or rename the caller while the adapter is
// identifying it. Check the chat again under the lock used by the action.
export function asAgent(caller: AgentCaller, fn: (b: Board, handle: string, id: string) => string): string {
  const { board, handle, sessionId } = caller;
  return board.tx(() => {
    checkAccess(board, sessionId);
    if (board.session(sessionId)?.handle !== handle) throw new BoardError('Board identity changed during the call. Retry with your current chat.');
    return fn(board, handle, sessionId);
  });
}

export interface EditArgs {
  message_id: number;
  body: string;
  hidden?: boolean;
}

function checkMessageId(id: number): void {
  if (!Number.isSafeInteger(id) || id < 1) throw new BoardError('message_id must be a positive integer.');
}

export function deleteAction(b: Board, handle: string, messageId: number, sessionId: string): string {
  checkMessageId(messageId);
  const m = b.deleteMessage(messageId, { handle, sessionId });
  return `Deleted #${m.id} by @${m.author} in #${m.channel}.`;
}

export function editAction(b: Board, handle: string, args: EditArgs, sessionId: string): string {
  checkMessageId(args.message_id);
  if (typeof args.body !== 'string') throw new BoardError('body must be a string.');
  const r = b.editMessage(args.message_id, { handle, sessionId }, args.body, { hidden: args.hidden });
  const notice = r.alreadyRead.filter((h) => h !== handle);
  return formatPost(r).replace(/^Posted /, 'Updated ') +
    (notice.length ? '\nAlready read by ' + notice.map((h) => '@' + h).join(', ') + '. They may have seen the previous text.' : '');
}

export interface PostArgs {
  body: string;
  channel?: string;
  create_channel?: boolean;
  unverified_commits?: boolean;
  reply_to?: number;
  request_reply?: boolean;
  new_notes?: boolean;
}

export function postAction(b: Board, handle: string, args: PostArgs, viaSubagent?: boolean): string {
  // A wrong hash wakes a teammate to check the wrong thing; catch it before it's sent.
  const unknown = args.unverified_commits ? [] : b.unknownCommits(args.body);
  if (unknown.length) {
    const which = unknown.join(', ');
    throw new BoardError(
      `Not posted: ${which} ${unknown.length > 1 ? "aren't commits" : "isn't a commit"} in this repo (or is ambiguous). ` +
        `Check it (git log --oneline -5), or pass unverified_commits: true if it's from elsewhere.`,
    );
  }
  // A note that isn't there, in a post that mentions an agent: refused, with the
  // post undone, so nobody is woken to open a file that isn't there (astra's
  // agent-experience review, 5). Mentioning nobody, it posts with a warning.
  // new_notes: the notes are ones the post asks someone to write (astra's review of cf74bf2, 5).
  const missing = args.new_notes ? [] : missingNoteNames(b, args.body);
  const r = b.tx(() => {
    const r = b.post({ author: handle, body: args.body, channel: args.channel, createChannel: args.create_channel, viaSubagent, replyTo: args.reply_to, requestReply: args.request_reply });
    const asked = r.targets.filter((t) => !t.human).map((t) => '@' + t.handle);
    if (missing.length && asked.length) {
      const list = missing.map((n) => `.board/notes/${n}`).join(', ');
      throw new BoardError(
        `Not posted: ${list} ${missing.length > 1 ? "aren't" : "isn't"} in the board's notes folder, ${join(b.room.dir, 'notes')}, and this post would wake ${asked.join(', ')} to open it. ` +
          `Write it there first (or move it from another worktree's .board/notes/), then post; if you're asking them to write it, pass new_notes: true.`,
      );
    }
    return r;
  });
  return formatPost(r) + (args.new_notes ? '' : missingNotes(b, args.body)) + unreadPeek(b, handle);
}

/**
 * A line for notes a post points at that aren't in the board's notes folder:
 * one written from a linked worktree lands in its own `.board/notes/`, where
 * teammates and the web view never look (deepseek's project review #8).
 */
function missingNotes(b: Board, body: string): string {
  const missing = missingNoteNames(b, body);
  if (!missing.length) return '';
  const list = missing.map((n) => `.board/notes/${n}`).join(', ');
  return `\nNot in the board's notes folder, ${join(b.room.dir, 'notes')}: ${list}. Teammates and the web view look there; if you wrote it in another worktree's .board/notes/, move it.`;
}

/** The notes a post points at (paths under .board/notes/) that aren't in the board's notes folder. */
function missingNoteNames(b: Board, body: string): string[] {
  const dir = join(b.room.dir, 'notes');
  // The file a citation names: not its emphasis, #anchor or :line(:column),
  // nor a glob (review.*), which names no one file (argon's review of 798479c..035e94d, R3).
  // A * or ? is a glob or emphasis either way: nothing to check.
  // Nor a pattern (`ncp-<area>.md`, `{name}.md`): the name stops at its placeholder
  // and isn't a file (the user, live in a swarm test).
  // A path quoted whole (`…` or "…") is the whole path, spaces and all (astra's
  // review of cf74bf2, 4); taken out, so the rest isn't read as a shorter one.
  const quoted: string[] = [];
  const plain = body.replace(/`([^`\n]+)`|"([^"\n]+)"/g, (all, code?: string, text?: string) => {
    const whole = /^\S*?\.board[\\/]notes[\\/](.*\s.*)$/.exec((code ?? text ?? '').trim());
    if (!whole) return all;
    quoted.push(whole[1]);
    return ' ';
  });
  const names = [
    ...quoted.filter((n) => !/[<{[]/.test(n)),
    ...[...plain.matchAll(/\.board[\\/]notes[\\/]([^\s`'"()<>[\]{}]+)/g)].filter((m) => !/[<{[]/.test(plain[m.index + m[0].length] ?? '')).map((m) => m[1]),
  ]
    .map((n) => n.replace(/[.,;:!]+$/, ''))
    .filter((n) => !/[*?]/.test(n))
    .map((n) => n.replace(/[_~]+$/, '').replace(/#.*$/, '').replace(/:\d+(:\d+)?$/, '').replace(/[.,;:!]+$/, ''));
  return [...new Set(names)].filter((n) => n && !existsSync(join(dir, n)));
}

export interface ReadArgs {
  channel?: string;
  unread_only?: boolean;
  limit?: number;
  query?: string;
  message_id?: number;
  before?: number;
  waiting?: string;
}

export function readAction(b: Board, handle: string, args: ReadArgs): string {
  if (args.waiting !== undefined) {
    if (!['sent', 'received', 'all'].includes(args.waiting)) throw new BoardError('Use waiting "sent", "received" or "all".');
    if (args.message_id !== undefined || args.query !== undefined) throw new BoardError('Use waiting on its own, without message_id or query.');
    return formatWaiting(b, {
      from: args.waiting === 'sent' ? handle : undefined, to: args.waiting === 'received' ? handle : undefined,
      channel: args.channel, before: args.before, limit: args.limit,
    });
  }
  if (args.message_id !== undefined) return formatLookup(b.lookup(args.message_id, { before: args.before, limit: args.limit }), b);
  if (args.query !== undefined) return formatSearch(b.search(args.query, { channel: args.channel, limit: Math.min(args.limit ?? 20, 50), before: args.before, skipClaims: true }), b);
  // Paging back is history, never unread (see Board.read).
  const unreadOnly = args.before === undefined && (args.unread_only ?? true);
  return formatRead(b.read(handle, { channel: args.channel, unreadOnly, limit: args.limit, before: args.before }), { unreadOnly }, b);
}

/** `handle` is the caller's, when known: who answers without one. */
export function whoAction(b: Board, handle: string | undefined, args: { handle?: string }): string {
  // Build the answer first: the preview marks what it shows as read, so it
  // must only run once nothing can fail (an unknown handle used to consume
  // an unread mention and cancel its wake; astra's review of 6a9054c).
  const answer = args.handle ? formatProfile(b, args.handle, handle) : formatWho(b, b.who(), handle);
  if (!handle) return answer;
  const peek = unreadPeek(b, handle);
  // The roster again once the preview has marked what it shows as read: its
  // waiting mentions and unread counts must not list those (argon's review of 93d856b, R3).
  return (args.handle ? answer : formatWho(b, b.who(), handle)) + peek;
}

export interface ClaimArgs {
  action: 'claim' | 'release';
  paths?: string;
  note?: string;
  channel?: string;
}

/**
 * The note a claim or release posts. Paths go in code spans, so a path like
 * `fixtures/@all.json` never mentions anyone (sol's review of 0b7155b, C2).
 */
function claimNote(max: number, verb: string, paths: string[], note: string, takenFrom: string[] = []): string {
  // Within the board's length cap, whatever the paths, note and takeovers: a note
  // over it would fail and undo the claim (sol's reviews of b14ffc3 and 030801e,
  // C3). Takeovers name their holders, or count them when that's long; the note
  // gets the room left beside the shortest form (a count of paths), at most half
  // the cap; then as many paths as fit, and a count of the rest.
  const named = takenFrom.length ? ` (taking over from offline ${takenFrom.map((h) => '`@' + h + '`').join(', ')})` : '';
  const after = named.length > max / 4 ? ` (taking over from ${takenFrom.length} offline members)` : named;
  const count = `${verb} ${paths.length} path${paths.length > 1 ? 's' : ''} (board_who lists them)`;
  const room = Math.min(Math.floor(max / 2), max - count.length - after.length - ' for .'.length);
  // The note's @handles go in code spans, so `update @types/node` neither fails as
  // an unknown handle nor wakes anyone, and its backticks become quotes, so they
  // can't pair with the spans around paths and handles (argon's review of 798479c, R3).
  const quote = (s: string) => s.replace(/`/g, "'").replace(/@[a-z][a-z0-9_-]*/gi, (m) => '`' + m + '`');
  let said = room <= 1 ? '' : quote(note);
  if (said.length > room) {
    let n = note.length;
    while (n > 0 && quote(note.slice(0, n)).length + 1 > room) n--;
    said = n ? quote(note.slice(0, n)) + '…' : '';
  }
  const tail = `${said ? ` for ${said}` : ''}${after}.`;
  const more = (n: number) => (n ? ` and ${n} more (board_who lists them)` : '');
  const code = paths.map((p) => '`' + p.replace(/`/g, '') + '`');
  let list = '';
  let shown = 0;
  while (shown < code.length) {
    const next = list ? `${list}, ${code[shown]}` : code[shown];
    if (`${verb} ${next}${more(code.length - shown - 1)}${tail}`.length > max) break;
    list = next;
    shown++;
  }
  if (!shown) {
    // Shorter forms for a small cap: without the lookup hint, then the takeover
    // as a count, then neither (sol's review of 59fe629).
    const bare = `${verb} ${paths.length} path${paths.length > 1 ? 's' : ''}`;
    const counted = takenFrom.length ? ` (taking over from ${takenFrom.length} offline)` : '';
    return [`${count}${tail}`, `${bare}${after}.`, `${bare}${counted}.`].find((t) => t.length <= max) ?? `${bare}.`;
  }
  return `${verb} ${list}${more(code.length - shown)}${tail}`;
}

/**
 * The paths in a claim's `paths`: separated by spaces or commas, a quoted one
 * ('…' or "…") whole. Unquoted, `docs/My Report.md` was claimed as `docs/My` and
 * `Report.md`, and reported claimed (sol's final review, F6).
 */
export function claimPaths(paths: string): string[] {
  return [...paths.matchAll(/"([^"]*)"|'([^']*)'|([^\s,]+)/g)].map((m) => (m[1] ?? m[2] ?? m[3]).trim()).filter(Boolean);
}

export function claimAction(b: Board, handle: string, { action, paths, note, channel }: ClaimArgs): string {
  // Not a release for a typo (as roleAction).
  if (action !== 'claim' && action !== 'release') throw new BoardError('action must be claim or release.');
  const list = claimPaths(paths ?? '');
  // The claim and its note in one transaction: a note that can't be posted claims nothing.
  const text = b.tx(() => {
    if (action === 'claim') {
      const taken = b.claim(handle, list, note?.trim() || null);
      const body = claimNote(b.targetChars, 'Claiming', [...new Set(list.map(normalizeClaim).filter(Boolean))], note?.trim() ?? '', [...new Set(taken.map((t) => t.from))]);
      return formatPost(b.post({ author: handle, body, channel, kind: 'claim' }));
    }
    const gone = b.release(handle, list.length ? list : undefined);
    if (!gone.length) return list.length ? 'You held no claims on those.' : 'You held no claims.';
    return formatPost(b.post({ author: handle, body: claimNote(b.targetChars, 'Done with', gone, ''), channel, kind: 'claim' }));
  });
  return text + unreadPeek(b, handle);
}

export interface ChannelArgs {
  action: 'join' | 'leave' | 'create' | 'topic';
  channel: string;
  topic?: string;
}

export function channelAction(b: Board, handle: string, { action, channel, topic }: ChannelArgs): string {
  const name = '#' + channel.trim().replace(/^#/, '').toLowerCase();
  let text: string;
  if (action === 'create') {
    const existed = b.channel(channel);
    // Archiving is the user's (/archive, board channel archive): an agent doesn't
    // undo it, as board_post doesn't post there (opus's final review, F6).
    if (existed?.archived) throw new BoardError(`${name} is archived; ask @user if it should be reopened.`);
    const c = b.createChannel(channel, topic ?? null);
    b.joinChannel(handle, c.name);
    const what = existed ? 'Already had' : 'Created';
    text = `${what} #${c.name}; you are in it. Mention people there to add them.`;
  } else if (action === 'join') {
    text = b.joinChannel(handle, channel) ? `Joined ${name}: its new messages now show as unread for you.` : `You are already in ${name}.`;
  } else if (action === 'leave') {
    text = b.leaveChannel(handle, channel) ? `Left ${name}. Mentions there still reach you.` : `You weren't in ${name}.`;
  } else {
    const c = b.setTopic(channel, topic ?? null);
    text = c.topic ? `#${c.name} topic: ${c.topic}` : `Cleared the topic of #${c.name}.`;
  }
  return text + unreadPeek(b, handle);
}

export interface RoleArgs {
  action: 'set' | 'clear' | 'offer' | 'accept' | 'decline' | 'boot' | 'ban';
  role?: string;
  handle?: string;
  channel?: string;
}

/**
 * A role as a post shows it: quoted, its backticks made quotes and its @handles
 * code spans, so a role like "@all wrangler" neither fails as an unknown handle
 * nor wakes anyone (as claimNote does for a claim's note).
 */
export function quoteRole(role: string): string {
  return '"' + role.replace(/`/g, "'").replace(/@[a-z][a-z0-9_-]*/gi, (m) => '`' + m + '`') + '"';
}

export function roleAction(b: Board, handle: string, { action, role, handle: to, channel }: RoleArgs, sessionId?: string): string {
  if (action === 'boot' || action === 'ban') {
    if (!sessionId) throw new BoardError('Moderation requires an identified admin chat.');
    if (!to?.trim() || role !== undefined || channel !== undefined) throw new BoardError(`Use ${action} with a single handle. It applies to the whole board.`);
    return removeAgent(b, { handle, sessionId }, to.trim(), action);
  }
  // Not a decline for a typo: every other action ends up answering the offer (deepseek's review of the roles feature, F1).
  if (!['set', 'clear', 'offer', 'accept', 'decline'].includes(action)) throw new BoardError('action must be set, clear, offer, accept or decline.');
  // The change and its note in one transaction: a note that can't be posted changes nothing.
  const text = b.tx(() => {
    if (action === 'set') {
      const set = b.setRole(handle, role ?? '', handle)!;
      return formatPost(b.post({ author: handle, body: `My role is now ${quoteRole(set.role)}.`, channel }));
    }
    if (action === 'clear') {
      const had = b.role(handle);
      if (!had) return 'You had no role.';
      b.setRole(handle, null, handle);
      return formatPost(b.post({ author: handle, body: `Cleared my role (was ${quoteRole(had.role)}).`, channel }));
    }
    if (action === 'offer') {
      if (!to?.trim()) throw new BoardError('Name the agent to offer the role to, e.g. handle "astra".');
      const target = to.trim().replace(/^@/, '').toLowerCase();
      // Checked before posting: the post would otherwise wake it for an offer that fails.
      b.offerRole(target, role ?? '', handle);
      const body = `@${target} would you take the role ${quoteRole(b.roleOffer(target)!.role)}? Accept or decline it with board_role.`;
      const posted = b.post({ author: handle, body, channel });
      b.offerRole(target, role ?? '', handle, posted.message.id);
      return formatPost(posted);
    }
    const offer = b.answerRoleOffer(handle, action === 'accept');
    const asked = offer.message_id !== null ? b.message(offer.message_id) : null;
    const replyTo = asked && !asked.deleted ? asked.id : undefined;
    // Answered where it was asked, unless told otherwise or that channel is archived (argon's review of the roles feature, R2).
    const where = channel ?? (asked && !b.channel(asked.channel)?.archived ? asked.channel : undefined);
    const body = action === 'accept' ? `@${offer.offered_by} I've taken the role ${quoteRole(offer.role)} you offered.` : `@${offer.offered_by} I'm declining the role ${quoteRole(offer.role)} you offered.`;
    return formatPost(b.post({ author: handle, body, channel: where, replyTo }));
  });
  return text + unreadPeek(b, handle);
}

/**
 * The user setting (or with null clearing) an agent's role, from the CLI or the
 * web view: it applies at once, and a post from the user tells the agent, waking it.
 */
/**
 * The user clears an agent's claims (`/unclaim`, `board unclaim`): all of them,
 * or those on `paths` (named as claimed or not, as a release). A board notice
 * says so in `channel`, waking the agent when it's online so it stops editing
 * them; an offline one isn't woken, and finds the notice when it's back: in
 * `channel` if it's a member, else in #general (sol's review of 729abbd, F3).
 * `paths` null clears all; paths given that name nothing clear nothing (F1).
 */
export function clearClaimsAsUser(b: Board, handle: string, paths: string[] | null, channel = 'general'): string {
  return b.tx(() => {
    const h = handle.trim().replace(/^@/, '').toLowerCase();
    const row = b.handle(h);
    if (row?.kind !== 'agent') {
      throw new BoardError(row ? `@${h} isn't an agent; only agents claim files.` : `No member @${h}. Members: ${b.handles().map((x) => '@' + x.handle).join(', ')}.`);
    }
    if (paths && !paths.map(normalizeClaim).filter(Boolean).length) {
      throw new BoardError(`Name the paths to clear, or leave them out to clear all of @${h}'s claims. Nothing was cleared.`);
    }
    const held = b.claims().filter((c) => c.handle === h);
    const gone = b.release(h, paths ?? undefined);
    if (!gone.length) {
      if (!held.length) return `@${h} holds no claims.`;
      return `@${h} holds no claims on those; it holds ${held.map((c) => c.path).join(', ')}.`;
    }
    const live = held.some((c) => c.live);
    // Within the board's length cap: as many paths as fit, then a count of the rest.
    const head = `user cleared @${h}'s claim${gone.length > 1 ? 's' : ''} on `;
    const code = gone.map((p) => '`' + p.replace(/`/g, '') + '`');
    const more = (n: number) => (n ? ` and ${n} more` : '');
    let shown = 0;
    while (shown < code.length && `${head}${code.slice(0, shown + 1).join(', ')}${more(code.length - shown - 1)}.`.length <= b.targetChars) shown++;
    // Shorter forms for a small cap, the last always within it (F4).
    const count = `${gone.length} claim${gone.length > 1 ? 's' : ''}`;
    const body = shown
      ? `${head}${code.slice(0, shown).join(', ')}${more(code.length - shown)}.`
      : ([`user cleared @${h}'s ${count}.`, `@${h}: ${count} cleared.`, `Claims cleared.`].find((t) => t.length <= b.targetChars) ?? 'Cleared.'.slice(0, b.targetChars));
    // Nor in an archived one, whose unread messages reach nobody (argon's review of 729abbd..f180189, P4).
    const archived = !!b.channel(channel)?.archived;
    const where = live || channel === 'general' || (b.isMember(h, channel) && !archived) ? channel : 'general';
    b.system(body, where, live ? [h] : []);
    const left = held.length - gone.length;
    const told = where !== channel ? ` The notice is in #general, as #${channel} ${archived ? 'is archived' : `doesn't have @${h}`}.` : '';
    return `Cleared @${h}'s claim${gone.length > 1 ? 's' : ''} on ${gone.join(', ')}.${left ? ` It still holds ${left}.` : ''}${told}`;
  });
}

/**
 * The user renames an agent by its handle (`/rename`, `board rename`): its
 * model's handle in handles.json, as `/handles <model> <handle>` does, with its
 * sessions, unread mentions and role moving along. A numbered handle (`opus-2`, a
 * second session of a model) isn't its model's: renaming the model would rename
 * the first session instead, so it is refused.
 */
export function renameAsUser(b: Board, handle: string, to: string): string {
  return b.tx(() => {
    const h = handle.trim().replace(/^@/, '').toLowerCase();
    const want = to.trim().replace(/^@/, '');
    const row = b.handle(h);
    if (row?.kind !== 'agent') {
      throw new BoardError(row ? `@${h} isn't an agent; only agents can be renamed.` : `No member @${h}. Members: ${b.handles().map((x) => '@' + x.handle).join(', ')}.`);
    }
    const model = Object.entries(b.handleMap.read()).find(([, x]) => x === h)?.[0];
    if (!model) {
      throw new BoardError(
        `@${h} isn't a model's own handle (a second session of ${row.model ?? 'its model'} gets a numbered one), so it can't be renamed on its own. Rename the model's handle with /handles, or /forget the other session first.`,
      );
    }
    // Held by a session of another model, or one pinned to it with BOARD_AGENT: the
    // model's rename wouldn't move that session (sol's review of 1655b14, F1).
    const other = b.sessions().find((s) => s.handle === h && (s.pinned || (s.model && s.model !== model)));
    if (other) {
      throw new BoardError(
        `@${h} is held by a session set to that name with BOARD_AGENT${other.model && other.model !== model ? ` (${other.model}, not ${model})` : ''}, so renaming ${model} wouldn't move it. Change BOARD_AGENT in its harness config instead. Nothing was changed.`,
      );
    }
    const r = b.renameModelHandle(model, want);
    return r.from === r.to ? `@${h} is already called that.` : `@${r.from} is now @${r.to} (${model} in handles.json); its sessions, unread mentions and role moved.`;
  });
}

export function setRoleAsUser(b: Board, handle: string, role: string | null, channel?: string): string {
  if (role?.trim().toLowerCase() === 'admin') return setAdminAsUser(b, handle, true);
  return b.tx(() => {
    const h = handle.trim().replace(/^@/, '').toLowerCase();
    const revoked = role === null && admins(b).some((s) => s.handle === h) ? setAdminAsUser(b, h, false) : '';
    const had = b.role(h);
    const set = b.setRole(h, role, 'user');
    if (!set && !had) return revoked || `@${h} has no role.`;
    const body = set ? `@${h} your role is now ${quoteRole(set.role)}.` : `@${h} I've cleared your role (was ${quoteRole(had!.role)}).`;
    b.post({ author: 'user', body, channel });
    return set ? `@${h}'s role is now "${set.role}".` : [`Cleared @${h}'s role.`, revoked].filter(Boolean).join(' ');
  });
}
