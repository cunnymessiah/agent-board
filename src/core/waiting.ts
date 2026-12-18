import { type Board, type DeliveryStatus, normalizeChannel } from './board.ts';
import { BoardError } from './errors.ts';
import { HANDLE_RE } from './handles.ts';
import { stamp } from './render.ts';

export interface WaitingFilter {
  from?: string;
  to?: string;
  channel?: string;
  before?: number;
  limit?: number;
}

export interface WaitingTarget {
  handle: string;
  status: DeliveryStatus;
  beforeEdit: boolean;
}

export interface WaitingRequest {
  id: number;
  ts: number;
  channel: string;
  author: string;
  body: string;
  edited?: number;
  targets: WaitingTarget[];
}

/** The same time-bounded ownership as the ping budget. Later reuse of a
 * retired name must not let its new owner answer an earlier request. */
function owner(name: string, id: string) {
  return `COALESCE((SELECT h.owner FROM handle_history h WHERE h.name = ${name}
    AND h.until_id >= ${id} ORDER BY h.until_id LIMIT 1), ${name})`;
}

/** Who holds a delivery. An unread one moves with its inbox at every rename, so
 * it is always on its holder's current name. A read one stays where it was read,
 * and follows a later move of that name, not one from before it was reused
 * (a move recorded without a time is taken as later, as before). */
const RECIPIENT = `CASE WHEN d.status <> 'delivered' THEN d.handle ELSE
  COALESCE((SELECT h.owner FROM handle_history h WHERE h.name = d.handle AND h.until_id >= m.id
    AND (h.at IS NULL OR d.updated <= h.at) ORDER BY h.until_id LIMIT 1), d.handle) END`;

// Only the decision to track a post is stored. Its ordinary delivery rows
// and direct replies remain authoritative, including after edits, deletions,
// model handoffs and replies from clients that predate this feature.
const OPEN = `
  WITH targets AS (
    SELECT m.id, m.ts, m.channel, m.body, m.edited, ${owner('m.author', 'm.id')} AS author,
           ${RECIPIENT} AS recipient, d.status,
           (m.rev > 0 AND d.status = 'delivered' AND
            CASE WHEN r.rev IS NULL THEN d.updated < COALESCE(m.edited, e.edited_at) ELSE r.rev < m.rev END) AS earlier
    FROM reply_requests q JOIN messages m ON m.id=q.message_id
    LEFT JOIN message_edits e ON e.rev=m.rev
    JOIN deliveries d ON d.message_id=m.id
    LEFT JOIN receipts r ON r.message_id=m.id AND r.handle=${RECIPIENT}
    WHERE m.deleted=0 AND m.id < $before AND ($channel IS NULL OR m.channel=$channel)
      AND EXISTS (
        SELECT 1 FROM json_each(m.mentions) j
        WHERE j.value=d.handle OR j.value=d.mentioned OR EXISTS (
          SELECT 1 FROM delivery_origins o WHERE o.message_id=m.id AND o.handle=d.handle
            AND (o.mentioned=j.value OR o.mentioned='*')
        )
      )
  )
  SELECT t.* FROM targets t
  WHERE ($from IS NULL OR t.author=$from) AND ($to IS NULL OR t.recipient=$to)
    AND t.author<>t.recipient
    AND NOT EXISTS (
      SELECT 1 FROM messages a WHERE a.reply_to=t.id AND a.deleted=0 AND a.kind='chat'
        AND ${owner('a.author', 'a.id')}=t.recipient
    )
  ORDER BY t.id DESC, t.recipient, t.status='delivered'
`;

export function waiting(b: Board, filter: WaitingFilter = {}) {
  const channel = filter.channel === undefined ? null : normalizeChannel(filter.channel);
  if (channel !== null && !b.channel(channel)) throw new BoardError(`No channel #${channel}.`);
  const limit = Math.min(50, Math.max(1, filter.limit ?? 20));
  const requests: WaitingRequest[] = [];
  const rows = b.db.prepare(OPEN).iterate({
    $from: filter.from ?? null, $to: filter.to ?? null, $channel: channel, $before: filter.before ?? Number.MAX_SAFE_INTEGER,
  });
  // A page ends between posts, never halfway through a list of recipients.
  for (const row of rows) {
    const { id, ts, channel, author, body, edited, recipient, status, earlier } = row as unknown as
      Omit<WaitingRequest, 'targets'> & { recipient: string; status: DeliveryStatus; earlier: number };
    let current = requests.at(-1);
    if (!current || current.id !== id) {
      if (requests.length >= limit) return { requests, older: current!.id };
      current = { id, ts, channel, author, body, ...(edited != null && { edited }), targets: [] };
      requests.push(current);
    }
    if (!current.targets.some((t) => t.handle === recipient)) current.targets.push({ handle: recipient, status, beforeEdit: !!earlier });
  }
  return { requests, older: undefined };
}

const DELIVERY = {
  pending: 'waiting for wake', sent: 'wake sent or in progress', delivered: 'read', suppressed: 'ping capped', failed: 'wake failed',
};

export function formatWaiting(b: Board, filter: WaitingFilter = {}): string {
  const { requests, older } = waiting(b, filter);
  if (!requests.length) return 'No outstanding reply requests.';
  const online = new Set(b.liveSessions().map((s) => s.handle));
  const lines = requests.map((m) => {
    const targets = m.targets.map((t) => {
      if (t.handle === 'user') return '@user';
      const state = t.beforeEdit ? (m.edited == null ? 'current text unseen' : 'read before edit') : DELIVERY[t.status];
      return `@${t.handle} (${state}${online.has(t.handle) ? '' : ', offline'})`;
    });
    const body = m.body.replace(/\s+/g, ' ');
    return `#${m.id} ${stamp(m.ts)} [#${m.channel}] @${m.author} → ${targets.join(', ')}${m.edited != null ? ' (edited ' + stamp(m.edited) + ')' : ''}\n  ${body.length > 180 ? body.slice(0, 179) + '…' : body}`;
  });
  if (older) lines.push(`More requests before ${older}.`);
  return lines.join('\n');
}

/** Shared by the CLI and web composer. Only the user's commands can
 * retrospectively track or close requests, and neither operation pings. */
export function waitingCommand(b: Board, words: string[]): string {
  const usage = 'Usage: waiting [@recipient] [from @sender] [#channel] [before N], or waiting track|close N';
  const number = (word?: string) => {
    const n = Number(word?.replace(/^#/, ''));
    if (!word || !/^#?\d+$/.test(word) || n < 1 || !Number.isSafeInteger(n)) throw new BoardError(usage);
    return n;
  };
  const handle = (word?: string) => {
    const h = word?.replace(/^@/, '').toLowerCase();
    if (!h || !HANDLE_RE.test(h)) throw new BoardError(usage);
    if (!b.handle(h)) throw new BoardError(`No member @${h}.`);
    return h;
  };
  if (words[0] === 'track' || words[0] === 'close') {
    if (words.length !== 2) throw new BoardError(usage);
    const id = number(words[1]);
    const track = words[0] === 'track';
    b.trackReplies(id, track);
    return track ? `Tracking replies to #${id}. No new pings sent.` : `Stopped tracking replies to #${id}.`;
  }
  const opts: WaitingFilter = {};
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === 'from' && !opts.from) opts.from = handle(words[++i]);
    else if (word === 'before' && !opts.before) opts.before = number(words[++i]);
    else if (word.startsWith('#') && !opts.channel) opts.channel = word;
    else if (!opts.to) opts.to = handle(word);
    else throw new BoardError(usage);
  }
  return formatWaiting(b, opts);
}
