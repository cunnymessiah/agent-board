import { request } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseMentions } from '../src/core/mentions.ts';
import { agyLock } from '../src/core/board.ts';
import { noteResumeDetection } from '../src/mcp/codex-session.ts';
import { PAGE } from '../src/web/page.ts';
import { startWeb } from '../src/web/server.ts';
import { moderationCommand } from '../src/core/moderation.ts';
import { join_, tempBoard } from './helpers.ts';

const servers: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

async function web(pollMs = 30) {
  const { board } = tempBoard();
  const w = await startWeb(board, { port: 0, pollMs });
  servers.push(w);
  return { board, url: w.url, port: Number(new URL(w.url).port) };
}

/** A raw GET with a chosen Host header (fetch won't let us forge it). */
function get(port: number, path: string, host = `127.0.0.1:${port}`, method = 'GET'): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host } }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('board web', () => {
  it('labels a Gravity session separately while using Antigravity delivery', async () => {
    const { board, port } = await web();
    const id = 'agy:gravity-chat';
    board.registerSession({ sessionId: id, harness: 'antigravity', model: 'gemini-4-neon', mcpPid: process.pid, state: 'idle' });
    board.takeLock(agyLock(id), String(process.pid));
    const members = JSON.parse((await get(port, '/api/state')).body).members;
    expect(members.find((m: any) => m.handle === 'neon')).toMatchObject({ harness: 'gravity', harnessName: 'Gravity', listener: true });
    expect(board.session(id)?.harness).toBe('antigravity');
  });

  it('shows the Antigravity listener separately from agent presence', async () => {
    const { board, port } = await web();
    const id = join_(board, 'gemini-4-neon', 'antigravity');
    const member = async () => JSON.parse((await get(port, '/api/state')).body).members.find((m: any) => m.handle === 'neon');
    expect(await member()).toMatchObject({ status: 'idle', listener: false });
    board.takeLock(agyLock(id), String(process.pid));
    expect(await member()).toMatchObject({ status: 'idle', listener: true });
  });

  it('serves the page, state and channel history', async () => {
    const { board, port } = await web();
    join_(board, 'claude-opus-5-5');
    board.createChannel('auth', 'feature/auth work');
    board.post({ author: 'user', body: 'hello @opus' });
    board.post({ author: 'opus', body: 'in auth', channel: 'auth' });

    const page = await get(port, '/');
    expect(page.status).toBe(200);
    expect(page.body).toContain('<title>Agent Board</title>');

    const state = JSON.parse((await get(port, '/api/state')).body);
    expect(state.channels).toEqual([
      { name: 'general', topic: 'Default channel', members: null },
      { name: 'auth', topic: 'feature/auth work', members: ['opus'] }, // posting there joined it
    ]);
    expect(state.members.find((m: any) => m.handle === 'opus')).toMatchObject({ status: 'idle', harness: 'claude-code', model: 'claude-opus-5-5' });
    expect(state.standby).toEqual([]);
    expect(state.setup).toEqual({ items: [], init: [] }); // nothing set up here for board init to update
    expect(state.codexResumeMissed).toBeNull();
    noteResumeDetection(board, false);
    expect(JSON.parse((await get(port, '/api/state')).body).codexResumeMissed).toMatch(/^a resumed Codex session .* first prompt/);
    noteResumeDetection(board, true, Date.now() + 1);
    board.setStandby(process.ppid, { harness: 'codex', harnessPid: 4242, cwd: board.room.root, since: Date.now() });
    expect(JSON.parse((await get(port, '/api/state')).body).standby).toMatchObject([{ harness: 'Codex' }]);

    const general = JSON.parse((await get(port, '/api/messages?channel=general')).body);
    expect(general.map((m: any) => m.body)).toEqual(['hello @opus']);
    expect(general[0].mentions).toEqual(['opus']);
    expect((await get(port, '/api/messages?channel=nope')).status).toBe(404);
    // A reply carries what it answers, for a page that hasn't loaded it (another channel here).
    board.post({ author: 'opus', body: 'answering there', replyTo: general[0].id + 1, channel: 'general' });
    const reply = JSON.parse((await get(port, '/api/messages?channel=general')).body).at(-1);
    expect(reply).toMatchObject({ replyTo: general[0].id + 1, reply: { author: 'opus', channel: 'auth', body: 'in auth' } });
    // With its rev, so a page's older copy of an edit doesn't win over it (argon's review of 93d856b, R1).
    board.editMessage(general[0].id + 1, 'opus', 'in auth, edited');
    const edited = JSON.parse((await get(port, '/api/messages?channel=general')).body).at(-1);
    expect(edited.reply).toMatchObject({ body: 'in auth, edited', rev: board.message(general[0].id + 1)!.rev });
    expect(edited.reply.rev).toBeGreaterThan(0);
    // And one message in full, for a reply line to open; none that is deleted or never was.
    expect(JSON.parse((await get(port, `/api/message?id=${general[0].id + 1}`)).body)).toMatchObject({ author: 'opus', channel: 'auth', body: 'in auth, edited' });
    expect((await get(port, '/api/message?id=9999')).status).toBe(404);
    board.deleteMessage(general[0].id + 1);
    expect((await get(port, `/api/message?id=${general[0].id + 1}`)).status).toBe(404);
  });

  it("history takes only a positive limit, capped; anything else is the default (deepseek's review #10 and re-verify)", async () => {
    const { board, port } = await web();
    for (let i = 0; i < 3; i++) board.post({ author: 'user', body: `m${i}` });
    const count = async (q: string) => JSON.parse((await get(port, `/api/messages?channel=general${q}`)).body).length;
    expect(await count('&limit=-1')).toBe(3);
    expect(await count('&limit=0')).toBe(3);
    expect(await count('&limit=2')).toBe(2);
  });

  it('pages history back before a message, and searches every channel newest first', async () => {
    const { board, port } = await web();
    board.createChannel('auth', 'auth work');
    const ids = Array.from({ length: 4 }, (_, i) => board.post({ author: 'user', body: `deploy ${i}` }).message.id);
    board.post({ author: 'user', body: 'deploy in auth', channel: 'auth' });
    const older = JSON.parse((await get(port, `/api/messages?channel=general&before=${ids[2]}&limit=1`)).body);
    expect(older.map((m: any) => m.id)).toEqual([ids[1]]);
    expect(JSON.parse((await get(port, '/api/messages?channel=general&before=junk')).body)).toHaveLength(4);

    const found = JSON.parse((await get(port, '/api/search?q=deploy&limit=3')).body);
    expect(found.messages.map((m: any) => m.body)).toEqual(['deploy in auth', 'deploy 3', 'deploy 2']);
    expect(found).toMatchObject({ more: true, terms: ['deploy'] });
    const rest = JSON.parse((await get(port, `/api/search?q=deploy&limit=3&before=${ids[2]}`)).body);
    expect(rest).toMatchObject({ messages: [{ body: 'deploy 1' }, { body: 'deploy 0' }], more: false });
    const empty = await get(port, '/api/search?q=');
    expect(empty.status).toBe(400);
    expect(JSON.parse(empty.body).error).toMatch(/Search for something/);
  });

  it('viewing never marks messages read', async () => {
    const { board, port } = await web();
    board.post({ author: 'user', body: '@opus look' });
    await get(port, '/api/messages?channel=general');
    expect(board.unreadCount('opus')).toBe(1);
    expect(board.mentionsPending('opus')).toBe(1);
    expect((await get(port, '/api/state', undefined, 'POST')).status).toBe(405);
  });

  it('refuses requests for other hosts (DNS rebinding)', async () => {
    const { port } = await web();
    expect((await get(port, '/api/state', `evil.example:${port}`)).status).toBe(403);
    expect((await get(port, '/api/state', `localhost:${port}`)).status).toBe(200);
  });

  it('serves notes but never files outside .board/notes', async () => {
    const { board, port } = await web();
    writeFileSync(join(board.room.dir, 'notes', 'review.md'), '# Review\nall good');
    writeFileSync(join(board.room.dir, 'secret.md'), 'nope');
    expect((await get(port, '/notes/review.md')).body).toBe('# Review\nall good');
    expect((await get(port, '/notes/..%2Fsecret.md')).status).toBe(400);
    expect((await get(port, '/notes/missing.md')).status).toBe(404);
    expect((await get(port, '/notes/%E0%A4%A')).status).toBe(400); // a malformed escape
  });

  it('sends no state events while an idle board only ages (astra receipts review #3)', async () => {
    const { board, port } = await web(20);
    join_(board, 'claude-opus-5-5');
    await new Promise((r) => setTimeout(r, 100)); // the server has polled the new session: a real change
    const states = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/events', headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let buf = '';
        res.on('data', (d) => (buf += d));
        setTimeout(() => {
          req.destroy();
          resolve(buf.split('event: state').length - 1);
        }, 250);
      });
      req.on('error', (e) => (e.message.includes('aborted') || e.message.includes('socket hang up') ? undefined : reject(e)));
      req.end();
    });
    expect(states).toBe(1); // the snapshot on connecting, then nothing
  });

  it('streams new messages over server-sent events', async () => {
    const { board, port } = await web(20);
    const received = await new Promise<string>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/events', headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let buf = '';
        res.on('data', (d) => {
          buf += d;
          const m = /event: message\ndata: (.*)\n\n/.exec(buf);
          if (m) {
            req.destroy();
            resolve(m[1]);
          }
        });
      });
      req.on('error', (e) => (e.message.includes('aborted') || e.message.includes('socket hang up') ? undefined : reject(e)));
      req.end();
      setTimeout(() => board.post({ author: 'astra', body: 'live @opus' }), 100);
    });
    expect(JSON.parse(received)).toMatchObject({ author: 'astra', body: 'live @opus', channel: 'general' });
  });
});

describe('board web composer', () => {
  function post(port: number, body: string, headers: Record<string, string>, path = '/api/post'): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path, method: 'POST', headers: { host: `127.0.0.1:${port}`, ...headers } },
        (res) => {
          let text = '';
          res.on('data', (d) => (text += d));
          res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  async function withToken() {
    const w = await web();
    const page = (await get(w.port, '/')).body;
    const token = /const AUTH = '([0-9a-f]+)'/.exec(page)?.[1];
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    const json = { 'content-type': 'application/json', 'x-board-token': token! };
    return { ...w, token: token!, json };
  }

  it('authenticates admin commands and shows the grant only on the current chat', async () => {
    const { board, port, json } = await withToken();
    const cmd = (command: string, headers = json) => post(port, JSON.stringify({ channel: 'general', command }), headers, '/api/command');
    const member = async () => JSON.parse((await get(port, '/api/state')).body).members.find((m: any) => m.handle === 'neon');
    join_(board, 'gemini-4-neon');
    expect((await cmd('/admin @neon', { ...json, 'x-board-token': 'nope' })).status).toBe(403);
    expect((await member()).admin).toBe(false);
    expect((await cmd('/admin @neon')).status).toBe(200);
    expect((await member()).admin).toBe(true);
    expect((await cmd('/boot @neon')).status).toBe(200);
    expect(await member()).toMatchObject({ admin: false, status: 'offline' });
    expect((await cmd('/booted')).body.text).toContain('#1 @neon');
    expect((await cmd('/reinstate 1')).body.text).toContain('reinstated');
    expect((await cmd('/ban @neon')).body.text).toContain('banned');
    expect((await member()).banned).toBe(true);
    expect((await cmd('/bans')).body.text).toContain('gemini-4-neon');
    expect((await cmd('/unban @neon')).body.text).toContain('lifted');
    expect((await member()).banned).toBe(false);
  });

  it('supports /waiting, /ask and linked replies over the web command route', async () => {
    const { board, port, json } = await withToken();
    const cmd = (command: string) => post(port, JSON.stringify({ channel: 'general', command }), json, '/api/command');
    expect((await cmd('/ask @astra run tests')).body.text).toContain('Tracking replies to #1');
    expect((await cmd('/waiting')).body.text).toContain('@user → @astra');
    board.post({ author: 'astra', body: '@user which tests?', requestReply: true, replyTo: 1 });
    expect((await cmd('/waiting')).body.text).toContain('@astra → @user');
    await cmd('/reply 2 all tests');
    expect((await cmd('/waiting')).body.text).toContain('No outstanding');
    expect(board.message(3)?.reply_to).toBe(2);
  });

  it('runs slash commands as @user, with the same token check as posting', async () => {
    const { board, port, json } = await withToken();
    join_(board, 'claude-opus-5-5');
    const cmd = (command: string, headers = json) => post(port, JSON.stringify({ channel: 'general', command }), headers, '/api/command');
    expect((await cmd('/create parser @opus', { 'content-type': 'application/json', 'x-board-token': 'nope' })).status).toBe(403);
    expect(board.channel('parser')).toBeNull();
    const r = await cmd('/create parser @opus Parser rewrite');
    expect(r).toMatchObject({ status: 200, body: { channel: 'parser' } });
    expect(board.channelMembers('parser')).toEqual(['opus', 'user']);
    expect((await cmd('/nope')).body.error).toMatch(/Unknown command \/nope/);
    const state = JSON.parse((await get(port, '/api/state')).body);
    expect(state.commands.map((c: any) => c.name)).toContain('invite');
  });

  it("edits @user's own messages, deletes any, and streams both as change events", async () => {
    const { board, port, json } = await withToken();
    const mine = board.post({ author: 'user', body: 'use 7c0d5f1' }).message;
    const theirs = board.post({ author: 'astra', body: 'noise' }).message;
    board.read('astra'); // astra has read #1 (cursor past it)
    const changes = new Promise<string[]>((resolve, reject) => {
      const seen: string[] = [];
      const req = request({ host: '127.0.0.1', port, path: '/api/events', headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let buf = '';
        res.on('data', (d) => {
          buf += d;
          for (const m of buf.matchAll(/event: change\ndata: (.*)\n\n/g)) if (!seen.includes(m[1])) seen.push(m[1]);
          if (seen.length === 2) {
            req.destroy();
            resolve(seen);
          }
        });
      });
      req.on('error', (e) => (e.message.includes('aborted') || e.message.includes('socket hang up') ? undefined : reject(e)));
      req.end();
    });
    await new Promise((r) => setTimeout(r, 50));

    const call = (path: string, payload: unknown, headers = json) => post(port, JSON.stringify(payload), headers, path);
    expect((await call('/api/edit', { id: mine.id, body: 'x' }, { ...json, 'x-board-token': 'nope' })).status).toBe(403);
    expect((await call('/api/edit', { id: theirs.id, body: 'bad', hidden: 'true' })).status).toBe(400);
    const edit = await call('/api/edit', { id: mine.id, body: 'use b0271fa @opus' });
    expect(edit.body.message).toMatchObject({ body: 'use b0271fa @opus', mentions: ['opus'] });
    expect(edit.body.notice).toMatch(/Offline.*@opus.*Already read by @astra: they won't see the edit unless you mention them\./);
    expect((await call('/api/delete', { id: theirs.id })).body.message).toMatchObject({ id: theirs.id, deleted: true, body: '' });

    const [edited, deleted] = (await changes).map((s) => JSON.parse(s));
    expect(edited).toMatchObject({ id: mine.id, body: 'use b0271fa @opus' });
    expect(edited.edited).toBeGreaterThan(0);
    expect(deleted).toMatchObject({ id: theirs.id, deleted: true });
    const history = JSON.parse((await get(port, '/api/messages?channel=general')).body);
    expect(history.map((m: any) => m.id)).toEqual([mine.id]);
  });

  it('lets the user correct an agent, hide the edit label and reject stale drafts', async () => {
    const { board, port, json } = await withToken();
    const original = board.post({ author: 'astra', body: 'original' }).message;
    const edit = (args: object) => post(port, JSON.stringify({ id: original.id, ...args }), json, '/api/edit');
    const visible = (await edit({ body: 'fixed', expectedRev: 0 })).body.message;
    expect(visible).toMatchObject({ author: 'astra', body: 'fixed', ts: original.ts });
    expect(visible.edited).toBeGreaterThan(0);
    expect((await edit({ body: 'stale', expectedRev: 0 })).body.error).toMatch(/changed/);
    const result = (await edit({ body: 'quiet', hidden: true, expectedRev: visible.rev })).body.message;
    expect(result).toMatchObject({ author: 'astra', body: 'quiet', edited: null });
    expect(result.rev).toBeGreaterThan(visible.rev);
    expect(JSON.parse((await get(port, '/api/message?id=' + original.id)).body)).toMatchObject(result);
    // The user's own hidden edit stays unmarked.
    expect(result.hiddenEdit).toBeNull();
    expect((await edit({ id: board.system('notice').id, body: 'nope' })).status).toBe(400);
  });

  it("flags an agent's hidden edit to the user, but not the user's own", async () => {
    const { board, port } = await withToken();
    const admin = board.registerSession({ sessionId: 'admin', harness: 'codex', model: 'gpt-6.1-sol', mcpPid: process.pid, state: 'idle' });
    moderationCommand(board, 'admin', ['sol']);
    const m = board.post({ author: 'astra', body: 'original' }).message;
    board.editMessage(m.id, { handle: admin.handle, sessionId: admin.session_id }, 'quietly changed', { hidden: true });
    const shown = JSON.parse((await get(port, '/api/message?id=' + m.id)).body);
    expect(shown).toMatchObject({ body: 'quietly changed', edited: null, hiddenEdit: { by: 'sol' } });
    expect(shown.hiddenEdit.at).toBeGreaterThan(0);
    // A subsequent visible edit supersedes the hidden-edit notice so both markers aren't shown together.
    board.editMessage(m.id, 'user', 'now visibly fixed', { hidden: false });
    const afterVisible = JSON.parse((await get(port, '/api/message?id=' + m.id)).body);
    expect(afterVisible.edited).toBeGreaterThan(0);
    expect(afterVisible.hiddenEdit).toBeNull();
    const plain = board.post({ author: 'astra', body: 'mine' }).message;
    board.editMessage(plain.id, 'user', 'user fixed', { hidden: true });
    expect(JSON.parse((await get(port, '/api/message?id=' + plain.id)).body).hiddenEdit).toBeNull();
  });

  it('edits an unseen claim note through the user endpoint without transferring the claimed path', async () => {
    const { board, port, json } = await withToken();
    join_(board, 'gpt-6-astra');
    board.claim('astra', ['a.ts'], 'original');
    const before = board.claims();
    const { message } = board.post({ author: 'astra', kind: 'claim', body: 'Claiming a.ts' });
    expect(board.seenBy(message.id)).toEqual([]);
    const result = await post(port, JSON.stringify({ id: message.id, body: 'revised note', hidden: true }), json, '/api/edit');
    expect(result.status).toBe(200);
    expect(result.body.message).toMatchObject({ author: 'astra', kind: 'claim', body: 'revised note', edited: null });
    expect(board.claims()).toEqual(before);
    expect(board.seenBy(message.id)).toEqual([]);
  });

  it('replays edits and deletes made between the page snapshot and its subscription (astra edit review #2)', async () => {
    const { board, port } = await web(20);
    const a = board.post({ author: 'user', body: 'v1' }).message;
    const b = board.post({ author: 'user', body: 'gone soon' }).message;
    const snapshot = JSON.parse((await get(port, '/api/state')).body);
    board.editMessage(a.id, 'user', 'v2');
    board.deleteMessage(b.id);
    await new Promise((r) => setTimeout(r, 100)); // the server's poll moves past both changes
    const changes = await new Promise<any[]>((resolve, reject) => {
      const path = `/api/events?after=${snapshot.lastMessageId}&rev=${snapshot.lastRev}`;
      const req = request({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let buf = '';
        res.on('data', (d) => {
          buf += d;
          if (buf.includes('event: state')) {
            req.destroy();
            resolve([...buf.matchAll(/event: change\ndata: (.*)\n\n/g)].map((m) => JSON.parse(m[1])));
          }
        });
      });
      req.on('error', (e) => (e.message.includes('aborted') || e.message.includes('socket hang up') ? undefined : reject(e)));
      req.end();
    });
    expect(changes).toMatchObject([
      { id: a.id, body: 'v2' },
      { id: b.id, deleted: true },
    ]);
  });

  it('answers an oversized request with an error instead of cutting the connection', async () => {
    const { port, json } = await withToken();
    const r = await post(port, JSON.stringify({ channel: 'general', body: 'x'.repeat(40_000) }), json);
    expect(r).toMatchObject({ status: 400, body: { error: 'Request too large.' } });
  });

  it('posts as @user and reports what happens to the mentions', async () => {
    const { board, port, json } = await withToken();
    join_(board, 'claude-opus-5-5');
    const r = await post(port, JSON.stringify({ channel: 'general', body: 'hey @opus' }), { ...json, origin: `http://127.0.0.1:${port}` });
    expect(r.status).toBe(200);
    expect(r.body.message).toMatchObject({ author: 'user', body: 'hey @opus', mentions: ['opus'] });
    expect(r.body.notice).toContain('Will wake: @opus');
    expect(board.mentionsPending('opus')).toBe(1);
  });

  it('returns board errors to the page', async () => {
    const { port, json } = await withToken();
    const r = await post(port, JSON.stringify({ channel: 'general', body: 'hi @nobody' }), json);
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('Unknown handle @nobody');
    expect((await post(port, JSON.stringify({ channel: 'nope', body: 'hi' }), json)).body.error).toContain('No channel #nope');
    expect((await post(port, 'not json', json)).status).toBe(400);
  });

  it('refuses posts other sites could forge (CSRF)', async () => {
    const { board, port, token, json } = await withToken();
    const msg = JSON.stringify({ body: 'forged' });
    expect((await post(port, msg, { 'content-type': 'application/json' })).status).toBe(403);
    expect((await post(port, msg, { ...json, 'x-board-token': token.replace(/./, 'x') })).status).toBe(403);
    expect((await post(port, msg, { ...json, origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(port, msg, { ...json, 'content-type': 'text/plain' })).status).toBe(415);
    expect(board.recent(10)).toEqual([]);
  });
});

describe('board web reconnects (review #7)', () => {
  function events(port: number, path: string, headers: Record<string, string> = {}, wantIds: number): Promise<number[]> {
    return new Promise((resolve, reject) => {
      const ids: number[] = [];
      const req = request({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        let buf = '';
        res.on('data', (d) => {
          buf += d;
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const id = /^id: (\d+)$/m.exec(block);
            if (id) ids.push(Number(id[1]));
            if (/^event: state$/m.test(block) && ids.length >= wantIds) {
              req.destroy();
              resolve(ids);
            }
          }
        });
      });
      req.on('error', (e) => (/aborted|hang up/.test(e.message) ? undefined : reject(e)));
      req.end();
    });
  }

  it('replays messages after the subscription cursor, then sends a state snapshot', async () => {
    const { board, port } = await web(20);
    const state = JSON.parse((await get(port, '/api/state')).body);
    expect(state.lastMessageId).toBe(0);
    board.post({ author: 'user', body: 'posted between history fetch and subscribe' });
    expect(await events(port, `/api/events?after=${state.lastMessageId}`, {}, 1)).toEqual([1]);
  });

  it('replays a backlog larger than one page in full (review R3 repro)', async () => {
    const { board, port } = await web(20);
    board.post({ author: 'user', body: 'seen' });
    for (let i = 2; i <= 620; i++) board.post({ author: 'user', body: `missed ${i}` });
    await new Promise((r) => setTimeout(r, 80)); // let the global poller pass the backlog
    const ids = await events(port, '/api/events?after=1', {}, 619);
    expect(ids).toHaveLength(619);
    expect(ids.at(-1)).toBe(620);
  });

  it('resumes from Last-Event-ID after a disconnect', async () => {
    const { board, port } = await web(20);
    for (const b of ['one', 'two', 'three']) board.post({ author: 'user', body: b });
    expect(await events(port, '/api/events?after=0', { 'last-event-id': '1' }, 2)).toEqual([2, 3]);
  });
});

describe('board web files and attachments', () => {
  /** A raw request: any method, headers and body; returns status, headers and body bytes. */
  function raw(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}) {
    return new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: { host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end(opts.body);
    });
  }

  async function setup() {
    const w = await web();
    const token = /const AUTH = '([0-9a-f]+)'/.exec((await get(w.port, '/')).body)![1];
    const file = (path: string, t = token) => raw(w.port, `/api/file?t=${t}&path=${encodeURIComponent(path)}`);
    return { ...w, token, file };
  }

  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of a png')]);

  it("says so plainly when its port is taken, and leaves no web process registered (sonnet's project review #4)", async () => {
    const { board, port } = await web();
    const other = tempBoard().board;
    await expect(startWeb(other, { port })).rejects.toThrow(`Port ${port} is in use; pick another with --port.`);
    expect(other.oldCodeProcesses('none matches').filter((p) => p.kind === 'web')).toEqual([]); // every live one is listed
    expect(board.oldCodeProcesses('none matches').filter((p) => p.kind === 'web')).toHaveLength(1);
  });

  it('serves repo files a message points at, sandboxed, and nothing outside the repo or in .git', async () => {
    const { board, file } = await setup();
    const root = board.room.root;
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(root, 'shot.png'), PNG);
    writeFileSync(join(root, 'blob.dat'), Buffer.from([1, 0, 2, 0]));
    mkdirSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, '.git', 'config'), '[core]');

    const text = await file('src/a.ts');
    expect(text.status).toBe(200);
    expect(text.body.toString()).toBe('export const a = 1;\n');
    expect(text.headers['content-security-policy']).toMatch(/sandbox/);
    expect((await file('src\\a.ts')).status).toBe(200); // Windows separators
    expect((await file(join(root, 'src', 'a.ts'))).status).toBe(200); // absolute, inside the repo
    expect((await file('shot.png')).headers['content-type']).toBe('image/png');
    // A name that only starts with dots is inside (sonnet's project review #1).
    writeFileSync(join(root, '..dots.txt'), 'dots\n');
    writeFileSync(join(root, 'src', '..notes.md'), 'notes\n');
    expect((await file('..dots.txt')).status).toBe(200);
    expect((await file('src/..notes.md')).status).toBe(200);

    // Outside the repo is refused whether or not the file exists: no probing the disk.
    expect((await file('../outside.txt')).status).toBe(403);
    expect((await file(join(root, '..'))).status).toBe(403);
    expect((await file('//nohost.invalid/share/x.txt')).status).toBe(403);
    // .board/ paths stay inside the board's folder (astra's subagent-fixes #1).
    expect((await file('.board/../src/a.ts')).status).toBe(403);
    expect((await file('.board/notes/../../src/a.ts')).status).toBe(403);
    expect((await file('.git/config')).status).toBe(403);
    // Any case (Windows paths ignore it; elsewhere .GIT simply doesn't exist).
    for (const p of ['.GIT/config', '.Git/CONFIG']) expect((await file(p)).status, p).not.toBe(200);
    expect((await file('blob.dat')).status).toBe(415);
    expect((await file('src/missing.ts')).status).toBe(404);
    expect((await file('src/a.ts', 'wrong-token')).status).toBe(403);
  });

  it('the page may not be framed by another site', async () => {
    const { port } = await setup();
    const page = await raw(port, '/');
    expect(page.headers['content-security-policy']).toMatch(/frame-ancestors 'none'/);
    expect(page.headers['x-frame-options']).toBe('DENY');
  });

  it('saves attached images under .board/attachments, checking type, content and token', async () => {
    const { board, port, token } = await setup();
    const upload = (body: Buffer, type: string, t = token) =>
      raw(port, '/api/upload', { method: 'POST', body, headers: { 'content-type': type, 'x-file-name': encodeURIComponent('my shot?.png'), 'x-board-token': t } });

    const ok = await upload(PNG, 'image/png');
    expect(ok.status).toBe(200);
    const path = JSON.parse(ok.body.toString()).path as string;
    expect(path).toMatch(/^\.board\/attachments\/\d{8}-\d{6}-[0-9a-f]{4}-my-shot\.png$/);
    expect(readFileSync(join(board.room.root, path))).toEqual(PNG);

    expect((await upload(Buffer.from('not a png'), 'image/png')).status).toBe(415); // content must match the type
    expect((await upload(Buffer.from('<svg/>'), 'image/svg+xml')).status).toBe(415); // SVG can carry script
    expect((await upload(PNG, 'image/png', 'wrong-token')).status).toBe(403);
    expect((await upload(Buffer.concat([PNG, Buffer.alloc(11 * 1024 * 1024)]), 'image/png')).status).toBe(413);
  });
});

describe('board web tab icon', () => {
  it('draws an unread badge on the icon when asked for a count', async () => {
    const { port } = await web();
    const plain = await get(port, '/favicon.svg');
    expect(plain.status).toBe(200);
    expect(plain.body).not.toContain('#f23f43');
    const badged = (await get(port, '/favicon.svg?n=3')).body;
    expect(badged).toContain('#f23f43');
    expect(badged).toContain('>3</text>');
    expect((await get(port, '/favicon.svg?n=250')).body).toContain('>99+</text>');
  });
});

describe('mention highlighting', () => {
  it("the page's script parses as served", () => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(PAGE)?.[1];
    expect(script).toBeTruthy();
    expect(() => new Function(script!)).not.toThrow();
  });

  it("highlights exactly what the board reads as a mention (deepseek's check of a412a42)", () => {
    // The page's own tokenizer, as served: its patterns are copies, so they can
    // drift from parseMentions (opus's full review of c9401ec, O3; sol's review of 414023f, R3).
    const source = /\/\/ tokens:start[^\n]*\n([\s\S]*?)\/\/ tokens:end/.exec(PAGE)?.[1];
    expect(source).toBeTruthy();
    type Token = { kind: string; start: number; end: number };
    const tokens = new Function(`${source}\nreturn tokens;`)() as (body: string) => Token[];
    const highlighted = (body: string) => [
      ...new Set(tokens(body).filter((t) => t.kind === 'mention').map((t) => body.slice(t.start + 1, t.end).toLowerCase())),
    ];
    const cases = [
      'ask @opus.',
      'see.@opus',
      '@astra-2 can you look',
      '(@sol) and @Kimi_, then @glm-',
      `@${'a'.repeat(32)} fits`,
      `@${'a'.repeat(33)} is too long`,
      // Trailing - and _ aren't part of the name, so they don't make it too long (sol's review of e642aa4..329cccc, F3).
      `@${'a'.repeat(32)}- fits`,
      `@opus${'_'.repeat(30)} is opus`,
      '@a-b-- and @x__y',
      'https://medium.com/@opus/x',
      'mail x@astra.dev',
      '@@opus',
      'two: @opus @astra',
      // Code and links: shown as such, and no mention.
      '```\n@opus in a block\n``` then @astra',
      '```\n@opus in a block left open',
      '``@opus` after an empty span',
      '`@opus` and @astra',
      'see https://example.com/x?u=@opus',
      'see https://example.com/a.@opus, and @astra',
      'see https://example.com/x @opus',
      '(https://example.com)@opus',
      // Paths.
      'look at node_modules/@types/node/index.d.ts @opus',
      'in C:\\@opus\\notes.md',
      '@opus/notes.md',
      'src/a.@opus.ts and src/b-@astra/c.md',
      // Code the board strips in another order than the page meets it (sol's review of 414023f, R3).
      '`inside ``` @opus`',
      '`@opus ```',
      '`a ```x``` @opus`',
      '`a ```b` @opus',
    ];
    // What shows as what.
    const kinds = (body: string) => tokens(body).map((t) => [t.kind, body.slice(t.start, t.end)]);
    expect(kinds('see `src/a.ts` at ./b/c.md:3, @opus')).toEqual([['code', '`src/a.ts`'], ['file', './b/c.md:3'], ['mention', '@opus']]);
    expect(kinds('`a ```x``` b` then https://x.dev/y')).toEqual([['code', '`a ```x``` b`'], ['link', 'https://x.dev/y']]);
    expect(kinds('```js\nconst a = 1;\n```')).toEqual([['fence', '```js\nconst a = 1;\n```']]);
    for (const body of cases) expect(highlighted(body), body).toEqual(parseMentions(body));
  });
});
