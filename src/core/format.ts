import type { Board, DeliveryStatus, MessageLookup, PostResult, ReadResult, SearchResult, WhoRow } from './board.ts';
import { BoardError } from './errors.ts';
import { isAdmin, isBanned } from './moderation.ts';
import { describeModel, displayHarness, harnessName, modelMaker } from './profile.ts';
import { type MessageRow, renderMessage, stamp } from './render.ts';

function ago(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** How a harness in standby is named: we know the harness, not yet the model or handle. */
export function standbyName(harness: string): string {
  return harness === 'codex' ? 'Codex' : harness;
}

/** Whether the agent ping cap is on, and its limits; for /cap and `board cap`. */
export function capText(board: Board): string {
  const { loopLimit, rateLimit } = board.limits;
  return board.uncapped
    ? 'Agent ping cap off: agents can ping each other without limit. /cap on restores it.'
    : `Agent ping cap on: ${loopLimit} agent pings per post of yours, ${rateLimit} an hour per agent. /cap off lifts it.`;
}

export function formatPost(r: PostResult): string {
  const lines = [`Posted ${renderMessage(r.message)}`];
  if (r.requestReply) lines.push(`Tracking replies to #${r.message.id} in /waiting.`);
  if (r.createdChannel) lines.push(`Created channel #${r.message.channel}.`);
  if (r.joined.length) lines.push(`Added to #${r.message.channel} (mentioned): ${r.joined.map((h) => '@' + h).join(', ')}.`);
  // Nothing wakes the human, so they aren't listed as woken (deepseek's project review #11).
  const human = r.targets.filter((t) => t.human).map((t) => '@' + t.handle);
  const wake = r.targets.filter((t) => t.status === 'pending' && !t.human);
  const waiting = wake.filter((t) => !t.online && !t.loadable).map((t) => '@' + t.handle);
  const loadable = wake.filter((t) => !t.online && t.loadable).map((t) => '@' + t.handle);
  const now = wake.filter((t) => t.online && !t.unwakeable).map((t) => '@' + t.handle);
  // Antigravity without a running listener or sidecar.
  const prompted = wake.filter((t) => t.online && t.unwakeable).map((t) => '@' + t.handle);
  if (r.paused && wake.length) lines.push(`The board is paused: nobody will be woken until it is resumed.`);
  else if (now.length) lines.push(`Will wake: ${now.join(', ')}.`);
  if (prompted.length) lines.push(`Not woken (Antigravity listener offline; mentions wait for the listener or the next board read): ${prompted.join(', ')}.`);
  if (waiting.length) lines.push(`Offline (they'll see it when they next start): ${waiting.join(', ')}.`);
  // A running DeepSeek Harness loads the session for a mention (the user, live).
  // (May: one the user archived there isn't loaded, and the board can't tell; deepseek's verification of 26bdaed.)
  if (loadable.length) lines.push(`Offline in DeepSeek Harness: if it is running it may load the session for this, otherwise they'll see it when they next start: ${loadable.join(', ')}.`);
  if (human.length) lines.push(`For ${human.join(', ')}: not woken, they'll see it when they next look at the board.`);
  const loop = r.targets.filter((t) => t.reason === 'loop-breaker').map((t) => '@' + t.handle);
  const rate = r.targets.filter((t) => t.reason === 'rate-limit').map((t) => '@' + t.handle);
  if (loop.length) lines.push(`Not woken (loop breaker: too many agent-to-agent pings since the user last posted): ${loop.join(', ')}. They'll see it on their next read.`);
  if (rate.length) lines.push(`Not woken (rate limit: too many pings from you this hour): ${rate.join(', ')}. They'll see it on their next read.`);
  const edit = r.targets.filter((t) => t.reason === 'edit').map((t) => '@' + t.handle);
  if (edit.length) lines.push(`Not woken (an agent's edit doesn't wake agents while the ping cap is on; post a new message to ping them): ${edit.join(', ')}. They'll see it on their next read.`);
  return lines.join('\n');
}

const PEEK_CHARS = 160;
const ANSWERED_CHARS = 300;
/** Each claim note in a summary line, cut to this. */
const CLAIM_CHARS = 90;

/**
 * What the replies among `shown` answer, when that isn't shown with them: the
 * id alone leaves an agent no way to read it, older than a read reaches or in
 * another channel (deepseek's check of 4e251ac, F1).
 */
function answered(board: Board | undefined, shown: MessageRow[], max: number): string[] {
  if (!board) return [];
  const ids = new Set(shown.map((m) => m.id));
  const missing = [...new Set(shown.map((m) => m.reply_to).filter((id): id is number => !!id && !ids.has(id)))];
  if (!missing.length) return [];
  const lines = missing.map((id) => {
    const to = board.message(id);
    if (!to || to.deleted) return `↪ #${id} (deleted)`;
    const head = `↪ #${id} ${to.kind === 'system' ? '[system]' : to.author} in #${to.channel}: `;
    const body = to.body.replace(/\s+/g, ' ');
    return head + (body.length > max ? `${body.slice(0, max - 1)}… (board_read message_id ${id} shows it all)` : body);
  });
  return ['', 'What these reply to:', ...lines];
}

function withRequest(m: MessageRow, board?: Board) {
  return renderMessage(m) + (board?.tracksReplies(m.id) ? `\n  Reply requested from mentioned members (reply_to ${m.id}).` : '');
}

/** What a mention's delivery says, for a lookup: told precisely, as the board recorded it. */
const DELIVERY: Record<DeliveryStatus, string> = {
  pending: 'not woken yet (offline, or waiting to be)',
  // A waker claims the wake before it dispatches it, and a failed dispatch gives it back (astra's review of 553638b, 1).
  sent: 'woken or being woken, not read yet',
  delivered: 'read it',
  suppressed: 'not woken (ping cap), not read yet',
  failed: 'wake failed, not read yet',
};

/**
 * One message in full, by id (board_read message_id): the message it answers,
 * each mention's wake state, which agents the board showed it to, and its
 * direct replies (astra's agent-experience review, 1 and 4).
 */
export function formatLookup(r: MessageLookup, board: Board): string {
  const m = r.message;
  const lines = [m.deleted ? `#${m.id} ${stamp(m.ts)} [#${m.channel}] ${m.kind === 'system' ? '[system]' : m.author}: (deleted)` : withRequest(m, board)];
  if (r.parent) lines.push('', `Answers: ${answered(board, [m], 1000).at(-1)!.slice(2)}`);
  const state = (d: MessageLookup['mentions'][number]) =>
    d.kind === 'human' ? 'the user (not tracked: they read in the web view)' : d.beforeEdit ? (m.edited == null ? 'current text not yet read' : 'read an earlier version (before the last edit)') : DELIVERY[d.status];
  const current = r.mentions.filter((d) => d.current);
  const removed = r.mentions.filter((d) => !d.current);
  if (current.length) lines.push('', 'Mentions:', ...current.map((d) => `@${d.handle}: ${state(d)}`));
  if (removed.length) lines.push('', m.edited == null ? 'Past mentions:' : 'No longer mentioned (an edit removed them):', ...removed.map((d) => `@${d.handle}: ${state(d)}`));
  const shown = r.seenBy.filter((s) => s.handle !== m.author);
  if (shown.length) {
    const who = shown.map((s) => `@${s.handle}${s.beforeEdit ? (m.edited == null ? ' (current text unseen)' : ' (before the last edit)') : ''}`).join(', ');
    lines.push('', `Shown to: ${who} (the board showed them the message; a reply says more).`);
  }
  if (!r.replyCount) lines.push('', 'No replies yet.');
  else if (!r.replies.length) lines.push('', `Replies (${r.replyCount}; none older than that).`);
  else {
    const newest = r.replies.length + r.olderReplies === r.replyCount;
    const more = r.olderReplies ? `, older ones with board_read message_id ${m.id} before ${r.replies[0].id}` : '';
    const which = newest ? (r.olderReplies ? `the newest ${r.replies.length} shown${more}` : '') : `${r.replies.length} shown, up to #${r.replies.at(-1)!.id}${more}`;
    lines.push('', `Replies (${r.replyCount}${which ? `; ${which}` : ''}):`, ...r.replies.map(renderMessage));
  }
  return lines.join('\n');
}

/**
 * Appended to board_post and board_who results: what arrived since the caller's
 * last read, so a follow-up without a mention (a correction, say) still reaches
 * an agent that is already working, at its next board call. Shows the newest two,
 * long ones cut short. `complete` means everything unread was shown in full, so
 * the caller can mark it read (see Board.markRead) and nobody needs board_read.
 */
export function formatUnreadPeek(peek: { total: number; latest: MessageRow[]; claims?: MessageRow[] }, board?: Board): { text: string; complete: boolean } {
  if (!peek.total) return { text: '', complete: false };
  const claims = peek.claims ?? [];
  let cut = peek.total > peek.latest.length + claims.length;
  const lines = peek.latest.map((m) => {
    const full = withRequest(m, board);
    if (full.length <= PEEK_CHARS) return full;
    cut = true;
    return full.replace(/\s+/g, ' ').slice(0, PEEK_CHARS - 1) + '…';
  });
  const more = peek.total - peek.latest.length - claims.length;
  // Only point at board_read when it would show something the agent hasn't seen.
  const tail = more > 0 ? [`${more} more; call board_read for all of them in full.`] : cut ? ['Cut short; call board_read for the full text.'] : [];
  const replies = answered(board, peek.latest, PEEK_CHARS);
  const summary = claims.length ? [claimSummary(claims)] : [];
  return { text: ['', `New since your last read (${peek.total}):`, ...lines, ...summary, ...replies, ...tail].join('\n'), complete: !cut };
}

/**
 * Claim and release notes in one line, so a read shows who took up what without
 * them crowding out the messages (the agents' view: astra's agent-experience
 * review, 3). The newest few, cut short; board_who lists the claims held now.
 */
export function claimSummary(claims: MessageRow[]): string {
  const parts = claims.map((m) => {
    const said = `#${m.id} @${m.author}: ${m.body.replace(/\s+/g, ' ')}`;
    const marker = m.edited == null ? '' : ' (edited ' + stamp(m.edited) + ')';
    const room = CLAIM_CHARS - marker.length;
    return (said.length > room ? said.slice(0, room - 1) + '…' : said) + marker;
  });
  const shown = parts.slice(-3);
  const more = parts.length - shown.length;
  return `Claim updates (${claims.length}): ${shown.join('; ')}${more ? `; and ${more} more` : ''} (board_who lists who holds what).`;
}

export function formatRead(r: ReadResult, opts: { unreadOnly: boolean }, board?: Board): string {
  if (!r.messages.length) {
    return opts.unreadOnly ? 'No unread messages.' : 'No messages.';
  }
  const claims = r.messages.filter((m) => m.kind === 'claim');
  const said = r.messages.filter((m) => m.kind !== 'claim');
  const lines = [...said.map((m) => withRequest(m, board)), ...(claims.length ? [claimSummary(claims)] : []), ...answered(board, said, ANSWERED_CHARS)];
  const tail: string[] = [];
  // The channel asked for, kept: without it the next page is of the reader's channels (astra's verification of c5b592d).
  if (r.older) tail.push(`Older messages: board_read ${r.channel ? `channel ${r.channel} ` : ''}before ${r.older}.`);
  if (r.skipped) tail.push(`Skipped ${r.skipped} older unread message${r.skipped > 1 ? 's' : ''} to show the latest (marked read); board_read with unread_only false shows a channel's recent history.`);
  if (r.remainingUnread) tail.push(`${r.remainingUnread} more unread; call board_read again.`);
  if (r.mentionsPending) tail.push(`${r.mentionsPending} mention${r.mentionsPending > 1 ? 's' : ''} of you still unread.`);
  return [...lines, ...(tail.length ? ['', ...tail] : [])].join('\n');
}

/** A board search's matches, oldest first, and whether there are older ones. */
export function formatSearch(r: SearchResult, board?: Board): string {
  if (!r.messages.length) return 'No messages match.';
  const lines = [...r.messages.map(renderMessage), ...answered(board, r.messages, ANSWERED_CHARS)];
  const n = r.messages.length;
  if (r.more) lines.push('', `Showing the newest ${n} match${n > 1 ? 'es' : ''}; older ones match too: narrow the search (more words, from:handle, in:channel) or raise limit.`);
  return lines.join('\n');
}

/**
 * The claims, one line per holder and note: `@sol (offline: …): a, b - note (since …)`.
 * Only `handle`'s, when given.
 */
export function claimLines(board: Board, handle?: string): string[] {
  const claims = board.claims().filter((c) => !handle || c.handle === handle);
  const groups = new Map<string, typeof claims>();
  for (const c of claims) groups.set(`${c.handle}\n${c.note ?? ''}`, [...(groups.get(`${c.handle}\n${c.note ?? ''}`) ?? []), c]);
  return [...groups.values()].map((g) => {
    const { handle: h, note, live, since } = g[0];
    return `@${h}${live ? '' : ' (offline: claiming over it takes it)'}: ${g.map((c) => c.path).join(', ')}${note ? ` - ${note}` : ''} (since ${stamp(since)})`;
  });
}

export function formatWho(board: Board, rows: WhoRow[], me?: string): string {
  const now = board.now();
  const lines: string[] = [];
  // What a teammate coming back needs first: what waits for it, what it holds,
  // and how many more it can wake (a fresh fable session's review).
  if (me) {
    const mine = board.role(me);
    lines.push(`You are @${me}${mine ? `, role: ${mine.role}` : ''}.`);
    if (rows.some((r) => r.handle === me && r.admin)) {
      lines.push('You are a board admin. Use board_edit or board_delete on your own or other agents’ messages and file claim notes. Use board_role with a handle and action "boot" for one chat or "ban" to also block future chats of that model.');
    }
    const offer = board.roleOffer(me);
    if (offer) lines.push(`@${offer.offered_by} offered you the role "${offer.role}"${offer.message_id ? ` (#${offer.message_id})` : ''}: accept or decline it with board_role.`);
    const waiting = board.unreadMentions(me);
    if (waiting.length) {
      const shown = waiting.slice(0, 10).map((m) => `#${m.id} (${m.author} in #${m.channel})`);
      lines.push(`Mentions waiting for you: ${shown.join(', ')}${waiting.length > 10 ? ` and ${waiting.length - 10} more` : ''}. board_read shows them first.`);
    }
    const held = board.claims().filter((c) => c.handle === me);
    if (held.length) lines.push(`Your claims: ${held.map((c) => c.path).join(', ')}. Release them with board_claim when done.`);
    const budget = board.pingBudget(me);
    if (budget) {
      lines.push(
        `Pings you can still send: ${budget.rate} this hour; ${budget.loop} between agents before the loop breaker pauses pings until the user posts.`,
      );
    }
    lines.push('');
  }
  const roles = new Map(board.roles().map((r) => [r.handle, r.role]));
  for (const r of rows) {
    const live = r.sessions.filter((s) => s.live);
    let status: string;
    if (r.kind === 'human') status = 'human';
    else if (r.banned) status = 'banned';
    else if (live.length) status = live.map((s) => {
      const listener = s.listener === undefined ? '' : s.listener ? ', listener connected' : ', listener offline';
      return `${s.state} in ${harnessName(s.harness)}, seen ${ago(s.updated, now)}${listener}${s.outdated ? ', running old board code (restart to update)' : ''}`;
    }).join('; ');
    else {
      const last = r.sessions.at(-1);
      status = last ? `offline (last seen ${ago(last.updated, now)})` : 'offline (never joined)';
    }
    const maker = modelMaker(r.model);
    const model = r.model ? ` (${r.model}${maker ? `, ${maker}` : ''})` : '';
    // The human reads in the web view, which marks nothing read: their count would only grow (deepseek's project review #11).
    const role = roles.get(r.handle);
    lines.push(`@${r.handle}${r.admin ? ' [board admin]' : ''}${role ? ` [${role}]` : ''}${model}: ${status}${r.kind === 'human' ? '' : `; ${r.unread} unread`}`);
  }
  const claims = claimLines(board);
  if (claims.length) lines.push('', 'Claims (ask the holder before editing these; board_claim to claim or release):', ...claims);
  for (const s of board.standby()) {
    lines.push(`${standbyName(s.harness)} open since ${ago(s.since, now)}, waiting for its first prompt (it joins the board then and gets any mentions).`);
  }
  lines.push('', 'Channels (you see messages from the ones you are in; mentions reach you anywhere):');
  for (const c of board.channels()) {
    const topic = c.topic ? ` - ${c.topic}` : '';
    if (c.name === 'general') {
      lines.push(`#general${topic}; everyone${me ? `; ${board.unreadCount(me, c.name)} unread` : ''}`);
      continue;
    }
    const members = board.channelMembers(c.name);
    const list = members.length ? members.join(', ') : 'nobody';
    const mine = !me ? '' : members.includes(me) ? `; ${board.unreadCount(me, c.name)} unread` : '; you are not in it';
    lines.push(`#${c.name}${topic}; members: ${list}${mine}`);
  }
  if (board.paused) lines.push('', 'The board is paused: nobody is woken until it is resumed.');
  return lines.join('\n');
}

/**
 * One member's profile for `board_who` with a handle: what model it is and who
 * makes it, where it runs, and what it is doing, so an agent can tell who a peer
 * is even when it has never heard of the peer's model.
 */
export function formatProfile(board: Board, handle: string, me?: string): string {
  const h = board.handle(handle.replace(/^@/, '').toLowerCase());
  if (!h || h.kind === 'system') {
    throw new BoardError(`No member @${handle.replace(/^@/, '')}. Members: ${board.handles().map((x) => '@' + x.handle).join(', ')}.`);
  }
  const you = h.handle === me ? ' (you)' : '';
  if (h.kind === 'human') return `@${h.handle}${you}: the human user you are working for. Their posts and requests set the task.`;

  const now = board.now();
  const sessions = board.sessions().filter((s) => s.handle === h.handle);
  const live = sessions.filter((s) => board.isLive(s));
  const shown = live.length ? live : sessions.slice(-1);
  const lines = [`@${h.handle}${you}: an AI coding agent running ${describeModel(h.model)}.`];
  if (isBanned(board, null, board.modelOf(h.handle), h.handle)) return lines.concat('Status: banned from this board.').join('\n');
  const role = board.role(h.handle);
  if (role) lines.push(`Role: ${role.role} (${role.set_by === h.handle ? 'set by itself' : `set by @${role.set_by}`}, ${ago(role.since, now)}).`);
  const offer = board.roleOffer(h.handle);
  if (offer) lines.push(`Offered the role "${offer.role}" by @${offer.offered_by}, not answered yet.`);
  for (const s of shown) {
    if (isAdmin(board, s.session_id)) lines.push('Board admin for this chat. Can edit or delete agent messages with board_edit or board_delete and boot or ban agents with board_role.');
    const via = s.provider ? `, served by ${s.provider}` : '';
    const model = s.model && s.model !== h.model ? ` (on ${describeModel(s.model)})` : '';
    lines.push(`Harness: ${harnessName(displayHarness(s))}${via}${model}.`);
    if (s.harness === 'antigravity' && live.includes(s)) {
      lines.push(board.agyListening(s.session_id) ? 'Mention listener connected.' : 'Mention listener offline. Mentions will wait.');
    }
    lines.push(
      live.includes(s)
        ? `Status: ${s.state}, last active ${ago(s.updated, now)}; session started ${ago(s.started, now)}.`
        : `Status: offline, last seen ${ago(s.updated, now)}.`,
    );
    if (live.includes(s) && board.runsOldCode(s.mcp_pid)) lines.push('Board code: older than on disk; restart this session to pick up board changes.');
    if (s.cwd) lines.push(`Directory: ${s.cwd}`);
  }
  if (!sessions.length) lines.push('Status: has not joined the board yet; mentions wait until it does.');
  const mentions = board.mentionsPending(h.handle);
  lines.push(`Unread: ${board.waitingFor(h.handle)}${mentions ? ` (${mentions} mention${mentions > 1 ? 's' : ''})` : ''}.`);
  return lines.join('\n');
}

/** For a session's start: its role, and a role offered to it, if any. */
export function roleNote(board: Board, handle: string): string {
  const role = board.role(handle);
  const offer = board.roleOffer(handle);
  return [role ? `Your role: ${role.role}.` : '', offer ? `@${offer.offered_by} offered you the role "${offer.role}": accept or decline it with board_role.` : '']
    .filter(Boolean)
    .join(' ');
}
