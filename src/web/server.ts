import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { join, sep } from 'node:path';
import { type Board, BoardError, type MessageRow, formatPost, harnessName, isGitDir, modelMaker, standbyName, worktreeOf } from '../core/index.ts';
import { initFor, staleSetup, staleText } from '../cli/setup.ts';
import { COMMANDS, runSlash } from './commands.ts';
import { FileError, MAX_UPLOAD, readRepoFile, saveAttachment } from './files.ts';
import { resumeDetectionMissed, resumeMissedText } from '../mcp/codex-session.ts';
import { PAGE, favicon } from './page.ts';

export interface WebOptions {
  port?: number;
  pollMs?: number;
}

const POST_ROUTES: Record<string, 'post' | 'command' | 'edit' | 'delete'> = {
  '/api/post': 'post',
  '/api/command': 'command',
  '/api/edit': 'edit',
  '/api/delete': 'delete',
};

const NOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.md$/;

/** What the page shows about each handle: model, presence, unread count. */
/** What board init would update here: shown as a banner telling the user which /init to run. */
type SetupState = { items: string[]; init: string[] };

function state(board: Board, setup: SetupState = { items: [], init: [] }) {
  const now = Date.now();
  return {
    room: { id: board.room.id, root: board.room.root },
    // The page subscribes to events from here, so nothing posted between its
    // history fetch and its subscription is lost (review #7).
    lastMessageId: board.recent(1)[0]?.id ?? 0,
    // Likewise for edits and deletes: the page subscribes with this and is sent every change after it.
    lastRev: board.lastRev(),
    paused: board.paused,
    uncapped: board.uncapped,
    // Codex resume detection missed a resume: a Codex update may have broken it (see noteResumeDetection).
    codexResumeMissed: (() => {
      const at = resumeDetectionMissed(board);
      return at ? resumeMissedText(at) : null;
    })(),
    limits: { loop: board.limits.loopLimit, rate: board.limits.rateLimit },
    maxChars: board.limits.maxChars,
    channels: board.channels().map((c) => ({ name: c.name, topic: c.topic, members: c.name === 'general' ? null : board.channelMembers(c.name) })),
    commands: COMMANDS,
    members: board.who().map((w) => {
      const live = w.sessions.filter((s) => s.live);
      const last = w.sessions.at(-1);
      // The session the profile card describes: the live one, else the last seen.
      const row = board.sessions().filter((s) => s.handle === w.handle && (!live.length || board.isLive(s))).at(-1);
      return {
        handle: w.handle,
        admin: !!w.admin,
        adminOffline: !!w.adminOffline,
        banned: !!w.banned,
        kind: w.kind,
        model: w.model,
        status: w.kind === 'human' ? 'human' : live.length ? live[0].state : 'offline',
        harness: live[0]?.harness ?? last?.harness ?? null,
        listener: live[0]?.listener,
        harnessName: (live[0] ?? last) ? harnessName((live[0] ?? last)!.harness) : null,
        maker: modelMaker(w.model),
        seenAgoMs: last ? now - last.updated : null,
        startedAgoMs: row ? now - row.started : null,
        cwd: row?.cwd ?? null,
        provider: row?.provider ?? null,
        unread: w.unread,
        mentionsPending: board.mentionsPending(w.handle),
        role: board.role(w.handle)?.role ?? null,
        roleOffer: board.roleOffer(w.handle),
        // Its board server runs older board code than is on disk: restart the session.
        outdated: live.some((s) => s.outdated),
      };
    }),
    // This web view itself runs older code than is on disk.
    outdated: board.runsOldCode(process.pid),
    setup,
    // Harnesses open without a session yet (Codex until its first prompt after /new or a resume).
    standby: board.standby().map((s) => ({ harness: standbyName(s.harness), sinceAgoMs: now - s.since })),
  };
}

/**
 * What a reply answers, from the board: the page may not have it loaded (another
 * channel, or older than its history), and the reply line still has to say
 * who said what (sol's review of 02acc1b).
 */
function replyOf(board: Board, m: MessageRow): { id: number; author: string; channel: string; body: string; rev: number } | null {
  if (!m.reply_to) return null;
  const to = board.message(m.reply_to);
  // Its rev too: the page keeps the newest version of a message it has seen,
  // and an older edit it saw must not win over this (argon's review of 93d856b, R1).
  const rev = to?.rev ?? 0;
  if (!to || to.deleted) return { id: m.reply_to, author: '', channel: '', body: '', rev };
  return { id: to.id, author: to.author, channel: to.channel, body: to.body.length > 300 ? to.body.slice(0, 299) + '…' : to.body, rev };
}

function message(m: MessageRow, board?: Board) {
  return {
    id: m.id,
    ts: m.ts,
    channel: m.channel,
    author: m.author,
    kind: m.kind,
    viaSubagent: !!m.via_subagent,
    body: m.body,
    mentions: JSON.parse(m.mentions) as string[],
    edited: m.edited ?? null,
    // Shown to the user even though the edit was hidden: an agent made it.
    hiddenEdit: board?.hiddenAgentEdit(m) ?? null,
    deleted: !!m.deleted,
    // Which change this version is: a page keeps the highest it has seen per message.
    rev: m.rev ?? 0,
    replyTo: m.reply_to ?? null,
    reply: board ? replyOf(board, m) : null,
  };
}

function changeEvent(m: MessageRow, board?: Board): string {
  return `event: change\ndata: ${JSON.stringify(message(m, board))}\n\n`;
}

/** A message as an SSE event; its id lets a reconnecting browser resume after it. */
function messageEvent(m: MessageRow, board?: Board): string {
  return `id: ${m.id}\nevent: message\ndata: ${JSON.stringify(message(m, board))}\n\n`;
}

function send(res: ServerResponse, status: number, body: string, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    // frame-ancestors: no other page may frame this one and steer clicks on it.
    'content-security-policy':
      "default-src 'self'; img-src 'self' blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'x-frame-options': 'DENY',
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
 * Whether a POST comes from our own page. Any site the user visits can send a
 * form POST to 127.0.0.1, so a post needs the token embedded in the page (which
 * other origins can't read) in a custom header (which they can't send without a
 * CORS preflight we never answer), and a same-origin Origin header if any.
 */
function postAllowed(req: IncomingMessage, port: number, token: Buffer): boolean {
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return false;
  const given = Buffer.from(String(req.headers['x-board-token'] ?? ''));
  return given.length === token.length && timingSafeEqual(given, token);
}

/** A repo file for the page: sandboxed, so an SVG or HTML file can't run script in our origin. */
function sendFile(res: ServerResponse, body: Buffer, type: string) {
  res.writeHead(200, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
  });
  res.end(body);
}

/** The raw bytes of a request body, up to `max`. */
function readBytes(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    // Past the limit, keep reading but drop the bytes: cutting the connection
    // would reset it before the browser sees why.
    req.on('data', (d: Buffer) => {
      size += d.length;
      if (size <= max) chunks.push(d);
    });
    req.on('end', () => (size > max ? reject(new FileError(413, `Images can be up to ${max / 1024 / 1024} MB.`)) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
    req.on('close', () => {
      if (!req.complete) reject(new BoardError('Request aborted.'));
    });
  });
}

/** Saves an image attached in the composer; answers with its repo-relative path. */
async function uploadFromPage(board: Board, req: IncomingMessage, res: ServerResponse) {
  try {
    const bytes = await readBytes(req, MAX_UPLOAD);
    const name = decodeURIComponent(String(req.headers['x-file-name'] ?? 'image'));
    const path = saveAttachment(board.room.dir, String(req.headers['content-type'] ?? ''), name, bytes);
    send(res, 200, JSON.stringify({ path }));
  } catch (e) {
    const status = e instanceof FileError ? e.status : e instanceof BoardError || e instanceof URIError ? 400 : 500;
    send(res, status, JSON.stringify({ error: (e as Error).message }));
  }
}

function readBody(req: IncomingMessage, max = 16_384): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    let over = false;
    req.setEncoding('utf8');
    // Past the limit, keep reading but drop it, then answer: cutting the
    // connection resets it before the page sees why (as readBytes does).
    req.on('data', (d: string) => {
      if (!over) body += d;
      if (body.length > max) over = true;
    });
    req.on('end', () => (over ? reject(new BoardError('Request too large.')) : resolve(body)));
    req.on('error', reject);
    // A client that disconnects mid-body never sends 'end' (kimi review #14).
    req.on('close', () => {
      if (!req.complete) reject(new BoardError('Request aborted.'));
    });
  });
}

/**
 * Handles a JSON POST from the page: `{channel, body}` to post as @user,
 * `{channel, command}` for a slash command (see commands.ts), `{id, body}` to
 * edit a chat message or claim note (optional hidden and expectedRev), `{id}` to delete any message.
 */
async function fromPage(board: Board, req: IncomingMessage, res: ServerResponse, kind: 'post' | 'command' | 'edit' | 'delete') {
  try {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return send(res, 415, JSON.stringify({ error: 'Expected JSON.' }));
    const input = JSON.parse(await readBody(req)) as { channel?: unknown; body?: unknown; command?: unknown; id?: unknown; hidden?: unknown; expectedRev?: unknown };
    const channel = typeof input.channel === 'string' ? input.channel : 'general';
    if (kind === 'edit' || kind === 'delete') {
      if (!Number.isInteger(input.id)) return send(res, 400, JSON.stringify({ error: 'Missing message id.' }));
      if (kind === 'delete') return send(res, 200, JSON.stringify({ message: message(board.deleteMessage(input.id as number), board) }));
      if (typeof input.body !== 'string') return send(res, 400, JSON.stringify({ error: 'Missing body.' }));
      const { hidden = false, expectedRev } = input;
      if (typeof hidden !== 'boolean') throw new BoardError('hidden must be a boolean.');
      if (expectedRev !== undefined && (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 0)) {
        throw new BoardError('Invalid message revision.');
      }
      // Checked before the edit: afterwards the message itself names the hash.
      const unknown = board.unknownCommits(input.body);
      const r = board.editMessage(input.id as number, 'user', input.body, { hidden, expectedRev });
      const notice = formatPost(r).split('\n').slice(1);
      if (unknown.length) notice.push(`Check ${unknown.join(', ')}: not a commit in this repo (or ambiguous).`);
      if (r.alreadyRead.length) notice.push(`Already read by ${r.alreadyRead.map((h) => '@' + h).join(', ')}: they won't see the edit unless you mention them.`);
      return send(res, 200, JSON.stringify({ message: message(r.message, board), notice: notice.join(' ') }));
    }
    if (kind === 'command') {
      if (typeof input.command !== 'string') return send(res, 400, JSON.stringify({ error: 'Missing command.' }));
      return send(res, 200, JSON.stringify(await runSlash(board, input.command, channel)));
    }
    if (typeof input.body !== 'string') return send(res, 400, JSON.stringify({ error: 'Missing body.' }));
    // You can fix a post here, so a hash that isn't in the repo is a warning, not a
    // refusal. Checked before posting: afterwards the post itself names the hash.
    const unknown = board.unknownCommits(input.body);
    const r = board.post({ author: 'user', body: input.body, channel });
    // formatPost's first line echoes the message, which the page already shows.
    const notice = formatPost(r).split('\n').slice(1);
    if (unknown.length) notice.push(`Check ${unknown.join(', ')}: not a commit in this repo (or ambiguous). Edit the message to fix it.`);
    send(res, 200, JSON.stringify({ message: message(r.message, board), notice: notice.join(' ') }));
  } catch (e) {
    const known = e instanceof BoardError || e instanceof SyntaxError;
    send(res, known ? 400 : 500, JSON.stringify({ error: (e as Error).message }));
  }
}

/**
 * The web view (`board web`): a Discord-style page with channels, members and
 * messages, live over Server-Sent Events, with a composer that posts as @user.
 * Viewing never marks anything read, and it listens on 127.0.0.1 only.
 */
const SETUP_CHECK_MS = 5000;

export async function startWeb(board: Board, opts: WebOptions = {}): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const pollMs = opts.pollMs ?? 1000;
  board.registerProcess('web');
  const clients = new Set<ServerResponse>();
  let lastId = board.recent(1)[0]?.id ?? 0;
  let lastRev = board.lastRev();
  let port = 0;
  const token = randomBytes(24).toString('hex');
  // The worktree this was started in: where the files messages cite are read from.
  const tree = worktreeOf(board.room);
  // It reads a few files, so every few seconds rather than every poll; a /init shows within that.
  let setup: SetupState = { items: [], init: [] };
  let setupAt = -Infinity;
  const setupNow = (): SetupState => {
    if (Date.now() - setupAt < SETUP_CHECK_MS) return setup;
    setupAt = Date.now();
    try {
      const items = staleSetup(board.room, tree);
      setup = { items: items.map(staleText), init: initFor(items) };
    } catch {
      // Unreadable now: the last result stands.
    }
    return setup;
  };
  let lastState = JSON.stringify(state(board, setupNow()));
  const page = PAGE.replace('__BOARD_TOKEN__', token);

  const server = createServer((req, res) => {
    try {
      if (!hostAllowed(req, port)) return send(res, 403, 'forbidden host', 'text/plain');
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      const action = req.method === 'POST' ? POST_ROUTES[url.pathname] : undefined;
      if (action) {
        if (!postAllowed(req, port, Buffer.from(token))) return send(res, 403, JSON.stringify({ error: 'forbidden' }));
        void fromPage(board, req, res, action);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/upload') {
        if (!postAllowed(req, port, Buffer.from(token))) return send(res, 403, JSON.stringify({ error: 'forbidden' }));
        void uploadFromPage(board, req, res);
        return;
      }
      if (req.method !== 'GET') return send(res, 405, 'method not allowed', 'text/plain');
      // A repo file a message points at. It can be anything in the repo, so it
      // needs the page's token (in the query, so <img> tags can carry it).
      if (url.pathname === '/api/file') {
        const given = Buffer.from(url.searchParams.get('t') ?? '');
        if (given.length !== token.length || !timingSafeEqual(given, Buffer.from(token))) return send(res, 403, 'forbidden', 'text/plain');
        try {
          // .board/ paths (notes, attachments) are the board's; the rest is the
          // worktree's. A board kept in a git dir (bare repo, submodule) serves
          // only its own files, never git's.
          const path = url.searchParams.get('path') ?? '';
          const inBoard = /^\.board[\\/]/.test(path.trim());
          if (!inBoard && isGitDir(board.room, tree)) throw new FileError(404, 'No worktree here to show files from; run board web in one.');
          // Confined to the board's own folder, so .board/../ can't climb into
          // what holds it (a git dir, for a bare repo; astra's subagent-fixes #1).
          const f = inBoard ? readRepoFile(board.room.dir, path.trim().slice('.board/'.length)) : readRepoFile(tree, path);
          return sendFile(res, f.body, f.type);
        } catch (e) {
          return send(res, e instanceof FileError ? e.status : 500, (e as Error).message, 'text/plain; charset=utf-8');
        }
      }

      if (url.pathname === '/') return send(res, 200, page, 'text/html; charset=utf-8');
      if (url.pathname === '/favicon.svg') return send(res, 200, favicon(Number(url.searchParams.get('n')) || 0), 'image/svg+xml');
      if (url.pathname === '/api/state') return send(res, 200, JSON.stringify(state(board, setupNow())));
      // Which agents were shown a message (asked on hover, so it's always current).
      if (url.pathname === '/api/receipts') {
        const id = Number(url.searchParams.get('id'));
        if (!Number.isInteger(id)) return send(res, 400, JSON.stringify({ error: 'Missing message id.' }));
        return send(res, 200, JSON.stringify({ seenBy: board.seenBy(id) }));
      }
      if (url.pathname === '/api/messages') {
        const channel = url.searchParams.get('channel') ?? 'general';
        if (!board.channel(channel)) return send(res, 404, JSON.stringify({ error: `no channel #${channel}` }));
        // Anything not a positive count is the default, not one message (deepseek's re-verify).
        const asked = Math.floor(Number(url.searchParams.get('limit') ?? 200));
        const limit = Math.min(asked > 0 ? asked : 200, 500);
        // before: the page scrolling back, a page of history older than what it has.
        const before = Number(url.searchParams.get('before') ?? Infinity);
        return send(res, 200, JSON.stringify(board.recent(limit, channel, Number.isNaN(before) ? Infinity : before).map((m) => message(m, board))));
      }
      // A search of every channel (or one, by in:channel), newest first, a page at a time.
      if (url.pathname === '/api/search') {
        const asked = Math.floor(Number(url.searchParams.get('limit') ?? 50));
        const before = Number(url.searchParams.get('before') ?? Infinity);
        let r;
        try {
          r = board.search(url.searchParams.get('q') ?? '', { limit: Math.min(asked > 0 ? asked : 50, 200), before: Number.isNaN(before) ? Infinity : before });
        } catch (e) {
          if (e instanceof BoardError) return send(res, 400, JSON.stringify({ error: e.message }));
          throw e;
        }
        return send(res, 200, JSON.stringify({ messages: r.messages.reverse().map((m) => message(m, board)), more: r.more, terms: r.terms }));
      }
      // One message in full: what a reply answers, when the page hasn't loaded it
      // (another channel, or older than its history; sol's verification of b9d2b9b, R1).
      if (url.pathname === '/api/message') {
        const id = Number(url.searchParams.get('id'));
        const m = Number.isInteger(id) ? board.message(id) : null;
        if (!m || m.deleted) return send(res, 404, JSON.stringify({ error: `no message #${url.searchParams.get('id')}` }));
        return send(res, 200, JSON.stringify(message(m, board)));
      }
      if (url.pathname.startsWith('/notes/')) {
        let name = '';
        try {
          name = decodeURIComponent(url.pathname.slice('/notes/'.length));
        } catch {
          // A malformed escape: a bad name like any other.
        }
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
            for (const m of page) res.write(messageEvent(m, board));
            cursor = page.at(-1)!.id;
          }
        }
        // Then every edit and delete after the page's snapshot, which would otherwise
        // be lost between its history fetch and this subscription (astra's edit review #2).
        // Each is the message as it is now, so replaying one twice is harmless.
        const rev = Number(url.searchParams.get('rev') ?? NaN);
        if (Number.isFinite(rev)) for (const m of board.changedSince(rev)) res.write(changeEvent(m, board));
        res.write(`event: state\ndata: ${JSON.stringify(state(board, setupNow()))}\n\n`);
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
        const data = messageEvent(m, board);
        for (const c of clients) c.write(data);
      }
      // Edits and deletes of messages already sent: the page updates them in place.
      for (const m of board.changedSince(lastRev)) {
        lastRev = m.rev ?? lastRev;
        const data = changeEvent(m, board);
        for (const c of clients) c.write(data);
      }
      const s = JSON.stringify(state(board, setupNow()));
      // seenAgoMs changes every tick; only push when something else changed.
      // (Every *AgoMs field is a clock: leaving one in made an idle board resend
      // state and rebuild the sidebar each poll; astra's receipts review #3.)
      const comparable = (x: string) => x.replace(/"\w+AgoMs":\d+/g, '');
      if (comparable(s) !== comparable(lastState) || fresh.length) {
        lastState = s;
        for (const c of clients) c.write(`event: state\ndata: ${s}\n\n`);
      }
    } catch {
      // A busy database is retried on the next tick.
    }
  }, pollMs);
  tick.unref();

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port ?? 0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (e) {
    // A port in use, say: said plainly, not as a stack trace (sonnet's project review #4).
    clearInterval(tick);
    board.unregisterProcess();
    const err = e as NodeJS.ErrnoException;
    throw new BoardError(err.code === 'EADDRINUSE' ? `Port ${opts.port} is in use; pick another with --port.` : `Can't listen on port ${opts.port}: ${err.message}`);
  }
  port = (server.address() as { port: number }).port;
  return {
    server,
    url: `http://127.0.0.1:${port}/`,
    close: async () => {
      clearInterval(tick);
      board.unregisterProcess();
      for (const c of clients) c.end();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
