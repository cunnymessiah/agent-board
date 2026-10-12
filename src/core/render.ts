export interface MessageRow {
  id: number;
  ts: number;
  channel: string;
  author: string;
  via_subagent: number;
  body: string;
  mentions: string;
  kind: string;
  /** When the body was last edited, if ever. */
  edited?: number | null;
  /** 1 once deleted: hidden from reads and history, kept for accounting. */
  deleted?: number;
  /** Change counter of the last edit or delete (0 if never changed). */
  rev?: number;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** `#42 14:03 [#auth] opus → @astra: review done, findings in .board/notes/auth-review.md` */
export function renderMessage(m: MessageRow): string {
  const mentions = JSON.parse(m.mentions) as string[];
  const author = m.kind === 'system' ? '[system]' : m.via_subagent ? `${m.author} (subagent)` : m.author;
  const to = mentions.length ? ` → ${mentions.map((h) => '@' + h).join(' ')}` : '';
  return `#${m.id} ${hhmm(m.ts)} [#${m.channel}] ${author}${to}: ${m.body}${m.edited ? ' (edited)' : ''}`;
}
