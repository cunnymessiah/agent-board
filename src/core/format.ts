import type { Board, PostResult, ReadResult, WhoRow } from './board.ts';
import { renderMessage } from './render.ts';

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

export function formatPost(r: PostResult): string {
  const lines = [`Posted ${renderMessage(r.message)}`];
  if (r.createdChannel) lines.push(`Created channel #${r.message.channel}.`);
  const wake = r.targets.filter((t) => t.status === 'pending');
  const waiting = wake.filter((t) => !t.online).map((t) => '@' + t.handle);
  const now = wake.filter((t) => t.online).map((t) => '@' + t.handle);
  if (r.paused && wake.length) lines.push(`The board is paused: nobody will be woken until it is resumed.`);
  else if (now.length) lines.push(`Will wake: ${now.join(', ')}.`);
  if (waiting.length) lines.push(`Offline (they'll see it when they next start): ${waiting.join(', ')}.`);
  const loop = r.targets.filter((t) => t.reason === 'loop-breaker').map((t) => '@' + t.handle);
  const rate = r.targets.filter((t) => t.reason === 'rate-limit').map((t) => '@' + t.handle);
  if (loop.length) lines.push(`Not woken (loop breaker: too many agent-to-agent pings since the user last posted): ${loop.join(', ')}. They'll see it on their next read.`);
  if (rate.length) lines.push(`Not woken (rate limit: too many pings from you this hour): ${rate.join(', ')}. They'll see it on their next read.`);
  return lines.join('\n');
}

export function formatRead(r: ReadResult, opts: { unreadOnly: boolean }): string {
  if (!r.messages.length) {
    return opts.unreadOnly ? 'No unread messages.' : 'No messages.';
  }
  const lines = r.messages.map(renderMessage);
  const tail: string[] = [];
  if (r.remainingUnread) tail.push(`${r.remainingUnread} more unread; call board_read again.`);
  if (r.mentionsPending) tail.push(`${r.mentionsPending} mention${r.mentionsPending > 1 ? 's' : ''} of you still unread.`);
  return [...lines, ...(tail.length ? ['', ...tail] : [])].join('\n');
}

export function formatWho(board: Board, rows: WhoRow[], me?: string): string {
  const now = Date.now();
  const lines: string[] = [];
  if (me) lines.push(`You are @${me}.`, '');
  for (const r of rows) {
    const live = r.sessions.filter((s) => s.live);
    let status: string;
    if (r.kind === 'human') status = 'human';
    else if (live.length) status = live.map((s) => `${s.state} in ${s.harness}, seen ${ago(s.updated, now)}`).join('; ');
    else {
      const last = r.sessions.at(-1);
      status = last ? `offline (last seen ${ago(last.updated, now)})` : 'offline (never joined)';
    }
    const model = r.model ? ` (${r.model})` : '';
    lines.push(`@${r.handle}${model}: ${status}; ${r.unread} unread`);
  }
  for (const s of board.standby()) {
    lines.push(`${standbyName(s.harness)} open since ${ago(s.since, now)}, waiting for its first prompt (it joins the board then and gets any mentions).`);
  }
  lines.push('', 'Channels:');
  for (const c of board.channels()) {
    const unread = me ? `, ${board.unreadCount(me, c.name)} unread` : '';
    lines.push(`#${c.name}${c.topic ? ` - ${c.topic}` : ''}${unread}`);
  }
  if (board.paused) lines.push('', 'The board is paused: nobody is woken until it is resumed.');
  return lines.join('\n');
}
