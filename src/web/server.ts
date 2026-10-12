import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { join, sep } from 'node:path';
import type { Board, MessageRow } from '../core/index.ts';
import { PAGE } from './page.ts';

export interface WebOptions {
  port?: number;
  pollMs?: number;
}

const NOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.md$/;

/** What the page shows about each handle: model, presence, unread count. */
function state(board: Board) {
  const now = Date.now();
  return {
    room: { id: board.room.id, root: board.room.root },
    // The page subscribes to events from here, so nothing posted between its
    // history fetch and its subscription is lost (review #7).
    lastMessageId: board.recent(1)[0]?.id ?? 0,
    paused: board.paused,
    channels: board.channels().map((c) => ({ name: c.name, topic: c.topic })),
    members: board.who().map((w) => {
      const live = w.sessions.filter((s) => s.live);
      const last = w.sessions.at(-1);
      return {
        handle: w.handle,
        kind: w.kind,
        model: w.model,
        status: w.kind === 'human' ? 'human' : live.length ? live[0].state : 'offline',
        harness: live[0]?.harness ?? last?.harness ?? null,
        seenAgoMs: last ? now - last.updated : null,
        unread: w.unread,
      };
    }),
  };
}

function message(m: MessageRow) {
  return {
    id: m.id,
    ts: m.ts,
    channel: m.channel,
    author: m.author,
    kind: m.kind,
    viaSubagent: !!m.via_subagent,
    body: m.body,
    mentions: JSON.parse(m.mentions) as string[],
  };
}

/** A message as an SSE event; its id lets a reconnecting browser resume after it. */
function messageEvent(m: MessageRow): string {
  return `id: ${m.id}\nevent: message\ndata: ${JSON.stringify(message(m))}\n\n`;
}

function send(res: ServerResponse, status: number, body: string, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
  });
  res.end(body);
}

/**
 * Only answer requests addressed to this machine. A web page the user visits
 * could otherwise point a DNS name at 127.0.0.1 and read the board (DNS
 * rebinding).
 */
function hostAllowed(req: IncomingMessage, port: number): boolean {
  const host = (req.headers.host ?? '').toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

/**
 * The read-only web view (`board web`): a Discord-style page with channels,
 * members and messages, live over Server-Sent Events. It never marks anything
 * read and listens on 127.0.0.1 only.
 */
export async function startWeb(board: Board, opts: WebOptions = {}): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const pollMs = opts.pollMs ?? 1000;
  const clients = new Set<ServerResponse>();
  let lastId = board.recent(1)[0]?.id ?? 0;
  let lastState = JSON.stringify(state(board));
  let port = 0;

  const server = createServer((req, res) => {
    try {
      if (!hostAllowed(req, port)) return send(res, 403, 'forbidden host', 'text/plain');
      if (req.method !== 'GET') return send(res, 405, 'read-only', 'text/plain');
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);

      if (url.pathname === '/') return send(res, 200, PAGE, 'text/html; charset=utf-8');
      if (url.pathname === '/api/state') return send(res, 200, JSON.stringify(state(board)));
      if (url.pathname === '/api/messages') {
        const channel = url.searchParams.get('channel') ?? 'general';
        if (!board.channel(channel)) return send(res, 404, JSON.stringify({ error: `no channel #${channel}` }));
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 200) || 200, 500);
        return send(res, 200, JSON.stringify(board.recent(limit, channel).map(message)));
      }
      if (url.pathname.startsWith('/notes/')) {
        const name = decodeURIComponent(url.pathname.slice('/notes/'.length));
        if (!NOTE_RE.test(name)) return send(res, 400, 'bad note name', 'text/plain');
        const dir = join(board.room.dir, 'notes');
        const path = join(dir, name);
        if (!existsSync(path) || !realpathSync(path).startsWith(realpathSync(dir) + sep)) return send(res, 404, 'no such note', 'text/plain');
        return send(res, 200, readFileSync(path, 'utf8'), 'text/plain; charset=utf-8');
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(': connected\n\n');
        // Replay what the page hasn't seen: after the last event it received
        // (EventSource resends it as Last-Event-ID on reconnect), else after the
        // cursor it subscribed with. Then a fresh state snapshot, since presence
        // or pause may have changed while it was away. The page drops duplicates.
        // Drain the whole backlog in pages up to the newest id now: one page would
        // drop everything past it for good (review R3). Live events cover the rest.
        let cursor = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? NaN);
        if (Number.isFinite(cursor)) {
          const highWater = board.recent(1)[0]?.id ?? 0;
          while (cursor < highWater) {
            const page = board.since(cursor, undefined, 500).filter((m) => m.id <= highWater);
            if (!page.length) break;
            for (const m of page) res.write(messageEvent(m));
            cursor = page.at(-1)!.id;
          }
        }
        res.write(`event: state\ndata: ${JSON.stringify(state(board))}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      send(res, 404, 'not found', 'text/plain');
    } catch (e) {
      send(res, 500, JSON.stringify({ error: (e as Error).message }));
    }
  });

  const tick = setInterval(() => {
    try {
      const fresh = board.since(lastId);
      for (const m of fresh) {
        lastId = m.id;
        const data = messageEvent(m);
        for (const c of clients) c.write(data);
      }
      const s = JSON.stringify(state(board));
      // seenAgoMs changes every tick; only push when something else changed.
      const comparable = (x: string) => x.replace(/"seenAgoMs":\d+/g, '');
      if (comparable(s) !== comparable(lastState) || fresh.length) {
        lastState = s;
        for (const c of clients) c.write(`event: state\ndata: ${s}\n\n`);
      }
    } catch {
      // A busy database is retried on the next tick.
    }
  }, pollMs);
  tick.unref();

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  return {
    server,
    url: `http://127.0.0.1:${port}/`,
    close: async () => {
      clearInterval(tick);
      for (const c of clients) c.end();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
