export interface MessageRow {
  id: number;
  ts: number;
  channel: string;
  author: string;
  via_subagent: number;
  body: string;
  mentions: string;
  kind: string;
  /** Public edit timestamp. Null for an original message or a hidden edit. */
  edited?: number | null;
  /** 1 once deleted: hidden from reads and history, kept for accounting. */
  deleted?: number;
  /** Change counter of the last edit or delete (0 if never changed). */
  rev?: number;
  /** The message this one answers, if any. */
  reply_to?: number | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `Oct 20 14:03`, local time. The day matters: a board outlives a session, so a read can reach back days. */
export function stamp(ts: number): string {
  const d = new Date(ts);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`;
}

/** `#42 Oct 20 14:03 [#auth] opus → @astra: review done, findings in .board/notes/auth-review.md` */
export function renderMessage(m: MessageRow): string {
  const mentions = JSON.parse(m.mentions) as string[];
  const author = m.kind === 'system' ? '[system]' : m.via_subagent ? `${m.author} (subagent)` : m.author;
  const to = mentions.length ? ` → ${mentions.map((h) => '@' + h).join(' ')}` : '';
  const re = m.reply_to ? ` ↪ #${m.reply_to}` : '';
  return `#${m.id} ${stamp(m.ts)} [#${m.channel}] ${author}${to}${re}: ${m.body}${m.edited != null ? ' (edited ' + stamp(m.edited) + ')' : ''}`;
}
