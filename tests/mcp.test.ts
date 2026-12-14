import { spawn } from 'node:child_process';
import { copyFileSync, linkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { Board, codexEndKey, codexWindowKey, resolveRoom } from '../src/core/index.ts';
import * as claudeHooks from '../src/hooks/claude.ts';
import { tempDir } from './helpers.ts';
import { moderationCommand } from '../src/core/moderation.ts';

const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
const clients: Client[] = [];

afterEach(async () => {
  while (clients.length) await clients.pop()!.close();
});

async function connect(dir: string, env: Record<string, string>, cwd?: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp'],
    cwd,
    env: { ...(process.env as Record<string, string>), BOARD_ROOM_DIR: dir, BOARD_NO_WAKER: '1', ...env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(transport);
  clients.push(client);
  return client;
}

/** Env for an MCP server whose Codex daemon is tests/fixtures/fake-codex-daemon.mjs, serving these threads. */
function fakeDaemon(threads: unknown[]): Record<string, string> {
  const file = join(tempDir(), 'threads.json');
  writeFileSync(file, JSON.stringify(threads));
  const fixture = fileURLToPath(new URL('./fixtures/fake-codex-daemon.mjs', import.meta.url));
  return { BOARD_CODEX_BIN: `"${process.execPath}" "${fixture}"`, FAKE_CODEX_THREADS: file };
}

/** A loaded, idle Codex thread in the server's directory. */
function thread(id: string, parentThreadId: string | null) {
  return { id, model: 'gpt-6-astra', cwd: process.cwd(), status: { type: 'idle' }, parentThreadId };
}

/** A thread id as Codex makes them (UUIDv7), created now: discovery takes only fresh ones. */
function uuid7(): string {
  const ms = Date.now().toString(16).padStart(12, '0');
  return `${ms.slice(0, 8)}-${ms.slice(8)}-7000-8000-000000000001`;
}

/** Closes a client and waits for its server to exit (its exit handler writes to the board). */
async function closeClient(c: Client): Promise<void> {
  clients.splice(clients.indexOf(c), 1);
  await c.close();
  await new Promise((r) => setTimeout(r, 300));
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) })) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
}

describe('MCP server', () => {
  it('does not fall back to board_join or a model override after Codex reports a banned model', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    try {
      moderationCommand(board, 'ban', ['astra']);
      const meta = { 'x-codex-turn-metadata': { session_id: 'fresh', turn_id: 't' } };
      for (const env of [{}, { BOARD_MODEL: 'another-model' }]) {
        const c = await connect(dir, { BOARD_HARNESS: 'codex', ...env, ...fakeDaemon([thread('fresh', null)]) });
        const r = await call(c, 'board_join', { model: 'another-model' }, meta);
        expect(r.isError).toBe(true);
        expect(r.text).toContain('banned');
      }
      expect(board.sessions()).toEqual([]);
    } finally { board.close(); }
  });

  it('checks admin and boot status per conversation even on a shared MCP server', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    const agy = await connect(dir, { BOARD_HARNESS: 'antigravity' });
    const meta = (id: string) => ({ 'antigravity.google/conversation_id': id });
    const invoke = (id: string, name: string, args: Record<string, unknown> = {}) => call(agy, name, args, meta(id));
    const boot = { action: 'boot', handle: 'argon' };
    try {
      await invoke('one', 'board_join', { model: 'gemini-4-neon' });
      await invoke('two', 'board_join', { model: 'gemini-4-argon' });
      expect((await invoke('one', 'board_role', boot)).isError).toBe(true);
      expect((await invoke('one', 'board_role', { action: 'set', role: 'admin' })).isError).toBe(true);
      const peer = board.post({ author: 'argon', body: 'draft' }).message;
      const change = { message_id: peer.id, body: 'correction' };
      const remove = { message_id: peer.id };
      expect((await invoke('one', 'board_edit', change)).isError).toBe(true);
      moderationCommand(board, 'admin', ['neon']);
      expect((await invoke('two', 'board_role', { action: 'boot', handle: 'neon' })).isError).toBe(true);
      expect((await invoke('two', 'board_edit', change)).isError).toBe(true);
      expect((await invoke('two', 'board_delete', remove)).isError).toBe(true);
      expect((await invoke('one', 'board_delete', { message_id: 0 })).isError).toBe(true);
      expect((await invoke('one', 'board_edit', { ...change, hidden: 'false' })).isError).toBe(true);
      expect((await invoke('one', 'board_edit', change)).text).toMatch(/Updated #\d+ .*argon: correction \(edited .+\d\d:\d\d\)/);
      expect((await invoke('one', 'board_edit', { ...change, body: 'final', hidden: true })).text).not.toContain('(edited');
      expect(board.message(peer.id)).toMatchObject({ author: 'argon', body: 'final', edited: null });
      expect((await invoke('one', 'board_delete', remove)).text).toContain(`Deleted #${peer.id} by @argon`);
      expect(board.message(peer.id)).toMatchObject({ body: '', deleted: 1 });
      expect((await invoke('one', 'board_role', boot)).text).toContain('booted @argon');
      for (const [name, params] of [
        ['board_edit', change], ['board_delete', remove], ['board_post', { body: 'should not post' }], ['board_read', {}], ['board_who', {}],
        ['board_claim', { action: 'claim', paths: 'x' }], ['board_join', { model: 'new-model' }],
        ['board_role', { action: 'set', role: 'test' }], ['board_channel', { action: 'join', channel: 'general' }],
      ] as const) {
        const result = await invoke('two', name, params);
        expect(result.isError, name).toBe(true);
        expect(result.text, name).toContain('booted from the board by @neon (board admin)');
      }
      expect((await invoke('three', 'board_join', { model: 'gemini-4-argon' })).text).toContain('@argon');
      expect((await invoke('three', 'board_post', { body: 'fresh' })).text).toContain('fresh');
      moderationCommand(board, 'reinstate', ['argon']);
      expect((await invoke('two', 'board_join', { model: 'gemini-4-argon' })).text).toContain('@argon-2');
      expect((await invoke('one', 'board_role', { action: 'boot', handle: 'argon-2' })).text).toContain('booted');
      expect((await invoke('one', 'board_role', { action: 'ban', handle: 'argon' })).text).toContain('banned @argon');
      expect((await invoke('four', 'board_join', { model: 'gemini-4-argon' })).text).toContain('banned from this board by @neon (board admin)');
      expect((await invoke('three', 'board_who')).isError).toBe(true);
      expect((await invoke('one', 'board_role', { action: 'unban', handle: 'argon' })).isError).toBe(true);
    } finally { board.close(); }
  });

  it('tracks requested replies through board_post and board_read without marking them read', async () => {
    const root = tempDir();
    const a = await connect(root, { BOARD_HARNESS: 'antigravity', BOARD_MODEL: 'gemini-4-neon' });
    const b = await connect(root, { BOARD_HARNESS: 'antigravity', BOARD_MODEL: 'gemini-4-argon' });
    await call(b, 'board_read');
    expect((await call(a, 'board_post', { body: '@argon please check', request_reply: true })).text).toContain('Tracking replies to #1');
    expect((await call(b, 'board_read', { waiting: 'received' })).text).toContain('@neon → @argon');
    expect((await call(b, 'board_read')).text).toContain('reply_to 1');
    expect((await call(a, 'board_read', { waiting: 'sent' })).text).toContain('@argon (read)');
    expect((await call(a, 'board_read', { waiting: 'oops' })).isError).toBe(true);
    await call(b, 'board_post', { reply_to: 1, body: 'all clear' });
    expect((await call(a, 'board_read', { waiting: 'sent' })).text).toContain('No outstanding');
  });

  it('exposes the seven board tools and the etiquette instructions', async () => {
    const client = await connect(tempDir(), { BOARD_HARNESS: 'codex' });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['board_channel', 'board_claim', 'board_delete', 'board_edit', 'board_join', 'board_post', 'board_read', 'board_role', 'board_who']);
    expect(client.getInstructions()).toMatch(/Never post acknowledgements/);
  });

  it('board_role: one agent offers another a role, which accepts it; board_who shows it', async () => {
    const dir = tempDir();
    const astra = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_MODEL: 'gpt-6-astra' });
    const sol = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_MODEL: 'gpt-6.1-sol' });
    expect((await call(astra, 'board_role', { action: 'set', role: 'implementer' })).text).toMatch(/My role is now "implementer"\./);
    expect((await call(astra, 'board_role', { action: 'offer', handle: 'sol', role: 'reviewer' })).text).toMatch(/@sol would you take the role "reviewer"/);
    expect((await call(sol, 'board_who')).text).toMatch(/@astra offered you the role "reviewer"/);
    expect((await call(sol, 'board_role', { action: 'accept' })).text).toMatch(/@astra I've taken the role "reviewer" you offered\./);
    const who = (await call(sol, 'board_who')).text;
    expect(who).toMatch(/^You are @sol, role: reviewer\./);
    expect(who).toMatch(/^@astra \[implementer\]/m);
    expect(await call(sol, 'board_role', { action: 'decline' })).toMatchObject({ isError: true });
  });

  it('Antigravity routes every MCP call by conversation, rejects children and respects model switches', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    const agy = await connect(dir, { BOARD_HARNESS: 'antigravity' });
    const meta = (id: string, root = id) => ({
      'antigravity.google/conversation_id': id,
      'antigravity.google/root_conversation_id': root,
    });
    try {
      for (const [id, model] of [['a', 'neon'], ['b', 'argon']]) {
        board.registerSession({ sessionId: 'agy:' + id, harness: 'antigravity', model: 'gemini-4-' + model, state: 'working' });
      }
      board.post({ author: 'user', body: '@neon hello' });
      expect((await call(agy, 'board_join', { model: 'wrong' }, meta('a'))).text).toBe('You are @neon.');
      const [a, b] = await Promise.all(['a', 'b'].map((id) => call(agy, 'board_post', { body: 'from ' + id }, meta(id))));
      expect(a.text).toContain('neon: from a');
      expect(b.text).toContain('argon: from b');
      expect(board.session('agy:a')!.state).toBe('working');
      board.setSessionModel('agy:a', 'gemini-4-hydrogen');
      expect((await call(agy, 'board_join', { model: 'wrong' }, meta('a'))).text).toBe('You are @hydrogen.');
      for (const [name, args] of [['board_join', { model: 'fake' }], ['board_who', {}], ['board_read', {}], ['board_post', { body: 'no' }]] as const) {
        const res = await call(agy, name, args, meta('child', 'b'));
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(/subagent/i);
      }
      expect((await call(agy, 'board_read', {}, meta('unregistered'))).text).toContain('board_join');
      expect(board.sessions()).toHaveLength(2);
      expect((await call(agy, 'board_join', { model: 'gemini-4-neon' }, meta('unregistered'))).text).toBe('You are @neon.');
      await closeClient(agy);
      expect(board.liveSessions()).toHaveLength(0);
    } finally { board.close(); }
  });

  it('Antigravity never gives a child conversation a configured override', async () => {
    const agy = await connect(tempDir(), { BOARD_HARNESS: 'antigravity', BOARD_AGENT: 'custom' });
    const meta = { 'antigravity.google/conversation_id': 'child', 'antigravity.google/root_conversation_id': 'parent' };
    expect((await call(agy, 'board_who', {}, meta)).isError).toBe(true);
    expect((await call(agy, 'board_join', { model: 'foo' }, meta)).isError).toBe(true);
    expect((await call(agy, 'board_post', { body: 'ok' }, { 'antigravity.google/conversation_id': 'parent' })).text).toContain('custom: ok');
  });

  it('refuses a different Antigravity board on resume even if an environment override names the original', async () => {
    const folder = tempDir();
    const other = tempDir();
    const expected = resolveRoom(folder, { BOARD_ROOM_DIR: folder });
    const actual = resolveRoom(other, { BOARD_ROOM_DIR: other });
    Board.open(expected).close();
    const b = Board.open(actual);
    try {
      const agy = await connect(folder, { BOARD_HARNESS: 'antigravity', BOARD_AGY_ROOM_ID: expected.id, BOARD_MODEL: 'gemini-4-neon' }, other);
      const result = await call(agy, 'board_post', { body: 'wrong room' });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('/new');
      expect(b.sessions()).toEqual([]);
      expect(b.recent(1)).toEqual([]);
    } finally { b.close(); }
  });

  it('Antigravity without conversation metadata asks for board_join, then reads and posts', async () => {
    const dir = tempDir();
    const agy = await connect(dir, { BOARD_HARNESS: 'antigravity' });
    expect((await call(agy, 'board_read', {})).text).toMatch(/call board_join/);
    expect((await call(agy, 'board_join', { model: 'gemini-4-argon' })).text).toBe('You are @argon.');
    expect((await call(agy, 'board_post', { body: 'hello from agy' })).text).toMatch(/Posted #1 .*\[#general\] argon: hello from agy/);
    expect((await call(agy, 'board_read', { unread_only: false })).text).toContain('hello from agy');
    expect((await call(agy, 'board_who', {})).text).toMatch(/@argon \(gemini-4-argon, Google\): \w+ in Antigravity/);
    // Idle, not unknown, and its board calls keep "seen" current (neon's review of b35bdd8, 5).
    const open = () => Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    let x = open();
    const joined = x.sessions().find((s) => s.harness === 'antigravity')!;
    x.close();
    expect(joined.state).toBe('idle');
    await new Promise((r) => setTimeout(r, 30));
    await call(agy, 'board_read', {});
    x = open();
    try {
      expect(x.session(joined.session_id)!.updated).toBeGreaterThan(joined.updated);
    } finally {
      x.close();
    }
  });

  it("Antigravity under BOARD_MODEL is idle and kept current too, as on the board_join path (neon's verification of ddee641, 1)", async () => {
    const dir = tempDir();
    const agy = await connect(dir, { BOARD_HARNESS: 'antigravity', BOARD_MODEL: 'gemini-4-neon' });
    expect((await call(agy, 'board_post', { body: 'hi' })).text).toMatch(/\] neon: hi/);
    const open = () => Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    let x = open();
    const s = x.sessions().find((r) => r.harness === 'antigravity')!;
    x.close();
    expect(s.state).toBe('idle');
    await new Promise((r) => setTimeout(r, 30));
    await call(agy, 'board_read', {});
    x = open();
    try {
      expect(x.session(s.session_id)!.updated).toBeGreaterThan(s.updated);
    } finally {
      x.close();
    }
  });

  it('asks for board_join when identity is unknown, then works', async () => {
    const dir = tempDir();
    const astra = await connect(dir, { BOARD_HARNESS: 'codex' });
    const before = await call(astra, 'board_post', { body: 'hello' });
    expect(before).toMatchObject({ isError: true });
    expect(before.text).toMatch(/call board_join/);

    expect((await call(astra, 'board_join', { model: 'gpt-6-astra' })).text).toBe('You are @astra.');
    expect((await call(astra, 'board_post', { body: '@opus review done, all clear' })).text).toMatch(
      /Posted #1 .*\[#general\] astra → @opus: .*\nOffline \(they'll see it when they next start\): @opus\./,
    );
  });

  it('claims files with board_claim: posts the note, refuses an online member\'s files, releases', async () => {
    const dir = tempDir();
    const opus = await connect(dir, { BOARD_HARNESS: 'claude-code', BOARD_MODEL: 'claude-opus-5-5[1m]' });
    const astra = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_MODEL: 'gpt-6-astra' });
    await call(opus, 'board_who'); // registers opus
    const claimed = await call(astra, 'board_claim', { action: 'claim', paths: 'src/waker/**, src/core/wake.ts', note: 'timeout fix' });
    expect(claimed.text).toMatch(/astra: Claiming `src\/waker\/\*\*`, `src\/core\/wake\.ts` for timeout fix\./);
    const refused = await call(opus, 'board_claim', { action: 'claim', paths: 'src/waker/index.ts' });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toMatch(/src\/waker\/\*\* is @astra's \(timeout fix\)/);
    expect((await call(opus, 'board_who')).text).toMatch(/@astra: src\/core\/wake\.ts, src\/waker\/\*\* - timeout fix/);
    expect((await call(astra, 'board_claim', { action: 'release' })).text).toMatch(/astra: Done with `src\/core\/wake\.ts`, `src\/waker\/\*\*`\./);
    expect((await call(opus, 'board_claim', { action: 'claim', paths: 'src/waker/index.ts' })).isError).toBeFalsy();
  });

  it('lets two sessions talk across channels, with identity from env', async () => {
    const dir = tempDir();
    const opus = await connect(dir, { BOARD_HARNESS: 'claude-code', BOARD_MODEL: 'claude-opus-5-5[1m]' });
    const astra = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_MODEL: 'gpt-6-astra' });

    await call(astra, 'board_who'); // registers astra
    const post = await call(opus, 'board_post', { body: '@astra auth split out here', channel: 'auth', create_channel: true });
    expect(post.text).toMatch(/Created channel #auth\.\nAdded to #auth \(mentioned\): @astra\.\nWill wake: @astra\./);

    const read = await call(astra, 'board_read');
    expect(read.text).toMatch(/^#1 [A-Z][a-z]{2} \d{1,2} \d\d:\d\d \[#auth\] opus → @astra: @astra auth split out here$/);
    expect((await call(astra, 'board_read')).text).toBe('No unread messages.');

    // A correction without a mention, after astra has read the request and started
    // work, reaches astra at its next board call (the #84/#85 case).
    await call(opus, 'board_post', { body: '@astra please verify commit 7c0d5f1' });
    await call(astra, 'board_read');
    await call(opus, 'board_post', { body: 'Correction: the commit is b0271fa, not 7c0d5f1.' });
    // A failing lookup must not consume the preview (astra's review of 6a9054c).
    expect(await call(astra, 'board_who', { handle: 'opuss' })).toMatchObject({ isError: true });
    const astraWho = await call(astra, 'board_who', { handle: 'opus' });
    expect(astraWho.text).toMatch(/New since your last read \(1\):\n#\d+ .* opus: Correction: the commit is b0271fa, not 7c0d5f1\.$/);
    // Shown in full, so it counts as read: no board_read prompt, and no repeat.
    expect(astraWho.text).not.toMatch(/call board_read/);
    const astraPost = await call(astra, 'board_post', { body: 'verified' });
    expect(astraPost.text).not.toMatch(/New since your last read/);

    const who = await call(opus, 'board_who');
    expect(who.text).toMatch(/^You are @opus\./);
    expect(who.text).toMatch(/@astra \(gpt-6-astra, OpenAI\): unknown in Codex CLI/);
    const profile = await call(opus, 'board_who', { handle: '@astra' });
    expect(profile.text).toMatch(/^@astra: an AI coding agent running gpt-6-astra \(OpenAI\)\.\nHarness: Codex CLI\./);
    expect(who.text).toMatch(/#auth; members: astra, opus; 0 unread/);

    // Told 1000; a post that runs a little over still goes through, one well over names 1000.
    expect(await call(opus, 'board_post', { body: 'x'.repeat(1001) })).toMatchObject({ isError: false });
    const tooLong = await call(opus, 'board_post', { body: 'x'.repeat(1201) });
    expect(tooLong).toMatchObject({ isError: true });
    expect(tooLong.text).toMatch(/1201 chars; the limit is 1000/);
  });

  it('links to the session its harness registered through hooks', async () => {
    const dir = tempDir();
    // The test process plays the harness: the MCP server is its child.
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.registerSession({ sessionId: 'claude-sess', harness: 'claude-code', model: 'claude-opus-5-5', harnessPid: process.pid, state: 'idle' });
    b.close();

    const c = await connect(dir, { BOARD_HARNESS: 'claude-code' });
    expect((await call(c, 'board_who')).text).toMatch(/^You are @opus\./);
    expect((await call(c, 'board_post', { body: 'linked' })).text).toMatch(/opus: linked/);

    const after = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    try {
      expect(after.sessions()).toHaveLength(1);
      expect(after.session('claude-sess')!.mcp_pid).not.toBeNull();
    } finally {
      after.close();
    }
  });

  it('identifies a Codex caller from the thread id Codex attaches to each call', async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.registerSession({ sessionId: 'thread-a', harness: 'codex', model: 'gpt-6-astra', state: 'idle' });
    b.registerSession({ sessionId: 'thread-b', harness: 'codex', model: 'gpt-6.1-sol', state: 'idle' });
    b.close();
    const c = await connect(dir, { BOARD_HARNESS: 'codex', ...fakeDaemon([thread('thread-a', null), thread('thread-b', null)]) });
    const as = (thread: string) => ({ 'x-codex-turn-metadata': { session_id: thread, turn_id: 't' } });
    expect((await call(c, 'board_post', { body: 'from a' }, as('thread-a'))).text).toMatch(/astra: from a/);
    expect((await call(c, 'board_post', { body: 'from b' }, as('thread-b'))).text).toMatch(/sol: from b/);
  });

  it("refuses a Codex subagent's calls outright, board_join included, and leaves its parent alone (astra subagent-fixes #3)", async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.registerSession({ sessionId: 'parent', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    b.close();
    const c = await connect(dir, { BOARD_HARNESS: 'codex', ...fakeDaemon([{ ...thread('child', 'parent') }]) });
    const child = { 'x-codex-turn-metadata': { session_id: 'child', turn_id: 't' } };
    // board_who too (argon's review #7).
    for (const [tool, args] of [['board_read', {}], ['board_post', { body: 'hi' }], ['board_who', {}], ['board_join', { model: 'gpt-6-astra' }], ['board_post', { body: 'again' }]] as const) {
      const r = await call(c, tool, args, child);
      expect(r.isError, tool).toBe(true);
      expect(r.text).toMatch(/subagent's thread/);
    }
    await closeClient(c);
    const after = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    expect(after.sessions().map((s) => [s.session_id, s.mcp_pid, s.state])).toEqual([['parent', process.pid, 'idle']]);
    expect(after.recent(5).filter((m) => m.kind === 'chat')).toEqual([]);
    after.close();
  });

  it("refuses a subagent's call even with a session row from older code, or a BOARD_MODEL override (sol final-batch review)", async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.registerSession({ sessionId: 'parent', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    b.registerSession({ sessionId: 'child', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' }); // as older code did
    b.close();
    const threads = fakeDaemon([thread('parent', null), thread('child', 'parent')]);
    const child = { 'x-codex-turn-metadata': { session_id: 'child', turn_id: 't' } };
    const legacy = await connect(dir, { BOARD_HARNESS: 'codex', ...threads });
    expect(await call(legacy, 'board_post', { body: 'via the old row' }, child)).toMatchObject({ isError: true, text: expect.stringMatching(/subagent's thread/) });
    const pinned = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_MODEL: 'gpt-6-astra', ...threads });
    expect(await call(pinned, 'board_post', { body: 'via the override' }, child)).toMatchObject({ isError: true });
    expect(await call(pinned, 'board_join', { model: 'gpt-6-astra' }, child)).toMatchObject({ isError: true });
    expect((await call(pinned, 'board_post', { body: 'main thread' })).isError).toBe(false); // no thread named: the override applies
    const after = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    expect(after.recent(10).filter((m) => m.kind === 'chat').map((m) => m.body)).toEqual(['main thread']);
    expect(after.session('child')!.mcp_pid).toBe(process.pid); // not taken over
    after.close();
  });

  it('asks the daemon again after it could not answer, rather than taking a subagent for a main thread (sol final-batch R1)', async () => {
    const dir = tempDir();
    const down = join(tempDir(), 'down');
    writeFileSync(down, '');
    const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_MODEL: 'gpt-6-astra', FAKE_CODEX_DOWN: down, ...fakeDaemon([thread('parent', null), thread('child', 'parent')]) });
    const child = { 'x-codex-turn-metadata': { session_id: 'child', turn_id: 't' } };
    // The daemon can't say: judged by identity alone, as without the check.
    expect((await call(c, 'board_post', { body: 'while the daemon was down' }, child)).isError).toBe(false);
    rmSync(down);
    expect(await call(c, 'board_post', { body: 'after it came back' }, child)).toMatchObject({ isError: true, text: expect.stringMatching(/subagent's thread/) });
  });

  it("under an override, refuses another thread's call the daemon can't judge rather than answer it as the discovered thread (opus's final review, F8)", async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.takeLock('waker', String(process.pid)); // a live waker, so discovery starts none
    b.close();
    const down = join(tempDir(), 'down');
    const parent = uuid7();
    const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_MODEL: 'gpt-6-astra', BOARD_NO_WAKER: '', FAKE_CODEX_DOWN: down, ...fakeDaemon([thread(parent, null), thread('child', parent)]) });
    const discovered = () => {
      const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      try {
        return x.session(parent)?.mcp_pid;
      } finally {
        x.close();
      }
    };
    for (let i = 0; i < 50 && !discovered(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(discovered()).toBeTruthy();
    writeFileSync(down, '');
    expect(await call(c, 'board_post', { body: 'from the subagent' }, { 'x-codex-turn-metadata': { session_id: 'child', turn_id: 't' } })).toMatchObject({ isError: true });
    expect((await call(c, 'board_post', { body: 'from the main thread' }, { 'x-codex-turn-metadata': { session_id: parent, turn_id: 't' } })).isError).toBe(false);
    const after = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    expect(after.recent(10).filter((m) => m.kind === 'chat').map((m) => m.body)).toEqual(['from the main thread']);
    after.close();
  });

  it("a board_join made while the daemon was down gives way to the real thread, with the handle and its mentions (deepseek's project review #3)", async () => {
    const dir = tempDir();
    const down = join(tempDir(), 'down');
    writeFileSync(down, '');
    const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', FAKE_CODEX_DOWN: down, ...fakeDaemon([thread('main', null)]) });
    const main = { 'x-codex-turn-metadata': { session_id: 'main', turn_id: 't' } };
    expect((await call(c, 'board_join', { model: 'gpt-6-astra' }, main)).text).toMatch(/You are @astra/);
    const open = () => Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    const x = open();
    x.setPaused(true); // keep the mention unread to see where it goes
    x.post({ author: 'user', body: '@astra over to you' });
    x.close();
    rmSync(down);
    // The mention reaches the real thread (shown, so read, with its post).
    expect((await call(c, 'board_post', { body: 'from the real thread' }, main)).text).toMatch(/astra: from the real thread[\s\S]*over to you/);
    const y = open();
    try {
      expect(y.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['main', 'astra']]);
    } finally {
      y.close();
    }
  });

  it("keeps a board_join's stand-in while the real thread can't register yet, and hands over once it can (sol's review of 414023f, R4)", async () => {
    const dir = tempDir();
    const down = join(tempDir(), 'down');
    writeFileSync(down, '');
    const daemon = fakeDaemon([{ ...thread('main', null), model: null }]); // no model known yet
    const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', FAKE_CODEX_DOWN: down, ...daemon });
    const main = { 'x-codex-turn-metadata': { session_id: 'main', turn_id: 't' } };
    expect((await call(c, 'board_join', { model: 'gpt-6-astra' }, main)).text).toMatch(/You are @astra/);
    const open = () => Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    let x = open();
    x.claim('astra', ['src/a.ts'], null);
    x.close();
    rmSync(down);
    expect((await call(c, 'board_post', { body: 'still standing in' }, main)).text).toMatch(/astra: still standing in/);
    x = open();
    expect(x.liveSessions().map((s) => s.handle)).toEqual(['astra']);
    expect(x.session('main')).toBeNull();
    x.close();
    writeFileSync(daemon.FAKE_CODEX_THREADS, JSON.stringify([thread('main', null)])); // now it has one
    expect((await call(c, 'board_post', { body: 'from the real thread' }, main)).text).toMatch(/astra: from the real thread/);
    x = open();
    try {
      expect(x.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['main', 'astra']]);
      expect(x.claims().map((cl) => [cl.handle, cl.path])).toEqual([['astra', 'src/a.ts']]);
    } finally {
      x.close();
    }
  });

  it("doesn't adopt a new thread at startup beside an old loaded one nobody registered: that may be its own (sol's review of 899c1f3..8549d6a, R1)", async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.takeLock('waker', String(process.pid));
    b.close();
    const old = thread('01a00000-0000-7000-8000-000000000002', null); // no board row, no resume record
    const unrelated = uuid7(); // made just now, another window's
    await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([old, thread(unrelated, null)]) });
    await new Promise((r) => setTimeout(r, 1500));
    const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    try {
      expect(x.sessions().map((s) => s.session_id)).toEqual([]);
    } finally {
      x.close();
    }
  });

  it('a thread forgotten after its window closed stays gone: its server, alive while Codex keeps the thread loaded, never finds it again (the user, live, Nov 3)', async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.takeLock('waker', String(process.pid)); // a live waker, so discovery's ensureWaker starts none
    b.close();
    const fresh = { ...thread(uuid7(), null), model: 'gpt-6.1-terra' };
    const read = <T>(f: (x: Board) => T): T => {
      const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      try {
        return f(x);
      } finally {
        x.close();
      }
    };
    const started = Date.now();
    await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([fresh]) });
    for (let i = 0; i < 40 && !read((x) => x.session(fresh.id)); i++) await new Promise((r) => setTimeout(r, 100));
    expect(read((x) => x.session(fresh.id)?.handle)).toBe('terra');
    // Its window closed; the user forgets it, before the server's next look (5 s after its start).
    read((x) => {
      x.setSessionState(fresh.id, 'offline');
      x.setMeta(codexEndKey(fresh.id), 'other'); // as its SessionEnd hook leaves
      x.forgetHandles(['terra']);
      expect(x.getMeta(codexEndKey(fresh.id))).toBeNull(); // nothing of it left for discovery
    });
    await new Promise((r) => setTimeout(r, Math.max(0, started + 6500 - Date.now())));
    expect(read((x) => x.session(fresh.id))).toBeNull();
    expect(read((x) => x.handles().map((h) => h.handle))).not.toContain('terra');
  }, 15_000);

  it("finds a thread resumed with no record and no guardian from its window's command line, codex resume (Codex 0.171; the user, live, Nov 21)", async () => {
    const dir = tempDir();
    const id = '01a00000-0000-7000-8000-000000000001';
    // Closed ten minutes ago: no session end near this start (the live case: six minutes).
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }), { now: () => Date.now() - 10 * 60_000 });
    b.takeLock('waker', String(process.pid));
    b.registerSession({ sessionId: id, harness: 'codex', model: 'gpt-6.2-sol', cwd: process.cwd(), state: 'idle' });
    b.setSessionState(id, 'offline');
    b.close();
    // The window: a process named codex, run as `codex … resume` (Node keeping itself alive).
    const exe = join(tempDir(), process.platform === 'win32' ? 'codex.exe' : 'codex');
    try {
      linkSync(process.execPath, exe);
    } catch {
      copyFileSync(process.execPath, exe);
    }
    // --eval=…: an option with its value inline, which the resume parser passes over as Codex's own.
    const window = spawn(exe, ['--eval=setTimeout(()=>{},60000)', 'resume'], { stdio: 'ignore', windowsHide: true });
    try {
      await new Promise((r) => setTimeout(r, 500));
      await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([{ ...thread(id, null), model: 'gpt-6.2-sol' }]) });
      const read = () => {
        const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
        try {
          return x.session(id);
        } finally {
          x.close();
        }
      };
      for (let i = 0; i < 50 && read()?.state !== 'idle'; i++) await new Promise((r) => setTimeout(r, 100));
      expect(read()).toMatchObject({ handle: 'sol2', state: 'idle' });
    } finally {
      window.kill();
    }
  }, 20_000);

  it("finds its resumed thread at startup next to one of Codex's helper threads (the user, live: ctrl-c, then codex resume)", async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.takeLock('waker', String(process.pid)); // a live waker, so discovery's ensureWaker starts none
    b.registerSession({ sessionId: '01a00000-0000-7000-8000-000000000001', harness: 'codex', model: 'gpt-6.1-sol', cwd: process.cwd(), state: 'idle' });
    b.setSessionState('01a00000-0000-7000-8000-000000000001', 'offline'); // its window was closed
    b.close();
    // Resumed now: its rollout ends in the resume record.
    const rollout = join(tempDir(), 'rollout.jsonl');
    writeFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'thread_settings_applied' } }) + '\n');
    const resumed = { ...thread('01a00000-0000-7000-8000-000000000001', null), model: 'gpt-6.1-sol', path: rollout };
    // One of Codex's own helper threads, made 12 minutes ago: the board never saw it.
    const ms = (Date.now() - 12 * 60_000).toString(16).padStart(12, '0');
    const stray = { ...thread(`${ms.slice(0, 8)}-${ms.slice(8)}-7000-8000-000000000009`, null), ephemeral: true, threadSource: 'system' };
    await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([resumed, stray]) });
    const read = () => {
      const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      try {
        return x.session(resumed.id);
      } finally {
        x.close();
      }
    };
    for (let i = 0; i < 50 && read()?.state !== 'idle'; i++) await new Promise((r) => setTimeout(r, 100));
    expect(read()).toMatchObject({ handle: 'sol', state: 'idle' });
  });

  it('records whether a resume was recognised: a missed one is a warning until the next recognised (Codex 0.166 broke it, found live Nov 1)', async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.takeLock('waker', String(process.pid)); // a live waker, so discovery's ensureWaker starts none
    b.close();
    const meta = (key: string) => {
      const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      try {
        return x.getMeta(key);
      } finally {
        x.close();
      }
    };
    const waitFor = async (key: string) => {
      for (let i = 0; i < 50 && !meta(key); i++) await new Promise((r) => setTimeout(r, 100));
      return meta(key);
    };
    // Resumed with nothing a resume leaves behind: it is found only at its first tool call.
    const owner = { ...thread('01a00000-0000-7000-8000-000000000001', null), model: 'gpt-6.1-sol' };
    const missed = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([owner]) });
    await new Promise((r) => setTimeout(r, 1000));
    expect(meta('codex-resume-missed')).toBeNull();
    await call(missed, 'board_read', {}, { 'x-codex-turn-metadata': { session_id: owner.id, turn_id: 't' } });
    expect(await waitFor('codex-resume-missed')).toMatch(/^\d+$/);
    await closeClient(missed);
    // Resumed again, with its guardian made just now: found at startup, which clears the warning.
    const ms = (Date.now() - 300).toString(16).padStart(12, '0');
    const guardian = { ...thread(`${ms.slice(0, 8)}-${ms.slice(8)}-7000-8000-0000000000a1`, owner.id), status: { type: 'notLoaded' }, source: { subAgent: { other: 'guardian' } } };
    await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([owner, guardian]) });
    for (let i = 0; i < 50 && meta('codex-resume-missed'); i++) await new Promise((r) => setTimeout(r, 100));
    expect(meta('codex-resume-missed')).toBeNull();
  });

  it("records a missed resume when the first tool call wins the race against startup discovery (sol's review of 9f95612, R2)", async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.takeLock('waker', String(process.pid)); // a live waker, so discovery's ensureWaker starts none
    b.close();
    const meta = () => {
      const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      try {
        return x.getMeta('codex-resume-missed');
      } finally {
        x.close();
      }
    };
    const owner = { ...thread('01a00000-0000-7000-8000-000000000001', null), model: 'gpt-6.1-sol' };
    // Discovery waits 2 s for the helper list; the call comes in meanwhile and adopts the thread first.
    const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', FAKE_CODEX_LIST_DELAY: '2000', ...fakeDaemon([owner]) });
    // A server Codex started with its thread: its first call comes after a prompt and a
    // reply, not in the same instant (that's a lazily started one; see the next test).
    await new Promise((r) => setTimeout(r, 1300));
    await call(c, 'board_read', {}, { 'x-codex-turn-metadata': { session_id: owner.id, turn_id: 't' } });
    expect(meta()).toBeNull(); // discovery hasn't said what it saw yet
    for (let i = 0; i < 50 && !meta(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(meta()).toMatch(/^\d+$/); // recorded when it did, with no second call
  });

  it("records no missed resume for a server its first tool call started (Codex 0.172's lazy MCP startup; the user, live, Nov 26)", async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.takeLock('waker', String(process.pid));
    b.close();
    const owner = { ...thread('01a00000-0000-7000-8000-000000000001', null), model: 'gpt-6.1-sol' };
    const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', FAKE_CODEX_LIST_DELAY: '2000', ...fakeDaemon([owner]) });
    // The call that started it, at once: the thread had been open for minutes.
    await call(c, 'board_read', {}, { 'x-codex-turn-metadata': { session_id: owner.id, turn_id: 't' } });
    await new Promise((r) => setTimeout(r, 3500)); // past discovery's answer
    const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    try {
      expect(x.getMeta('codex-resume-missed')).toBeNull();
      expect(x.session(owner.id)?.handle).toBe('sol'); // and the call was answered as its thread's
    } finally {
      x.close();
    }
  }, 15_000);

  describe("a resumed thread whose window closed, beside another window's new thread (argon's review of 64dfe65..e55d2f9, R1)", () => {
    const setup = () => {
      const dir = tempDir();
      const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      b.takeLock('waker', String(process.pid)); // a live waker, so discovery's ensureWaker starts none
      const owner = { ...thread('01a00000-0000-7000-8000-000000000001', null), model: 'gpt-6.1-sol' };
      b.setMeta(codexWindowKey(owner.id), JSON.stringify({ pid: 999_999, started: null, gone: true })); // its window closed
      b.close();
      const read = <T>(f: (x: Board) => T): T => {
        const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
        try {
          return f(x);
        } finally {
          x.close();
        }
      };
      return { dir, owner, fresh: thread(uuid7(), null), read, as: { 'x-codex-turn-metadata': { session_id: owner.id, turn_id: 't' } } };
    };

    it('records the missed resume once a tool call shows discovery took the other thread', async () => {
      const { dir, owner, fresh, read, as } = setup();
      const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([owner, fresh]) });
      for (let i = 0; i < 50 && !read((x) => x.session(fresh.id)); i++) await new Promise((r) => setTimeout(r, 100));
      expect(read((x) => x.session(fresh.id))).not.toBeNull(); // discovery's guess
      // Not in the server's first second, which would mean the call started it (lazy MCP startup).
      await new Promise((r) => setTimeout(r, 1100));
      await call(c, 'board_read', {}, as);
      for (let i = 0; i < 30 && !read((x) => x.getMeta('codex-resume-missed')); i++) await new Promise((r) => setTimeout(r, 100));
      expect(read((x) => x.getMeta('codex-resume-missed'))).toMatch(/^\d+$/);
    });

    it("still replaces board_join's stand-in with the thread discovery finds after it (argon's review of 1ced7c6, P4)", async () => {
      const { dir, owner, fresh, read } = setup();
      const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', FAKE_CODEX_LIST_DELAY: '2000', ...fakeDaemon([owner, fresh]) });
      expect((await call(c, 'board_join', { model: 'gpt-6-astra' })).text).toMatch(/You are @astra/); // a stand-in, while discovery waits
      for (let i = 0; i < 50 && !read((x) => x.session(fresh.id)); i++) await new Promise((r) => setTimeout(r, 100));
      expect(read((x) => x.session(fresh.id))).toMatchObject({ handle: 'astra' });
      expect(read((x) => x.sessions().filter((s) => s.session_id.startsWith('mcp-')))).toEqual([]);
    });

    it('records no miss for a thread whose approvals the user reviews: no guardian, so nothing a resume leaves (seen live Nov 2)', async () => {
      const { dir, owner, fresh, read, as } = setup();
      const rollout = join(tempDir(), 'rollout.jsonl');
      writeFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'turn_context', payload: { approvals_reviewer: 'user' } }) + '\n');
      const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([{ ...owner, path: rollout }, fresh]) });
      for (let i = 0; i < 50 && !read((x) => x.session(fresh.id)); i++) await new Promise((r) => setTimeout(r, 100));
      await call(c, 'board_read', {}, as);
      await new Promise((r) => setTimeout(r, 1500));
      expect(read((x) => x.session(owner.id))).toMatchObject({ handle: 'sol' }); // found, at its call
      expect(read((x) => x.getMeta('codex-resume-missed'))).toBeNull();
    });

    it('finds a thread Codex restarted straight onto: its session ended just before this server, with no guardian or record (the user, live, Nov 2)', async () => {
      const { dir, owner, read } = setup();
      const end = (reason: string) => {
        const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
        try {
          x.registerSession({ sessionId: owner.id, harness: 'codex', model: 'gpt-6.1-sol', cwd: process.cwd(), state: 'idle' });
          x.setSessionState(owner.id, 'offline'); // its SessionEnd hook, a moment ago
          x.setMeta(codexEndKey(owner.id), reason);
        } finally {
          x.close();
        }
      };
      end('other');
      const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([owner]) });
      for (let i = 0; i < 50 && read((x) => x.session(owner.id))?.state !== 'idle'; i++) await new Promise((r) => setTimeout(r, 100));
      expect(read((x) => x.session(owner.id))).toMatchObject({ handle: 'sol', state: 'idle' });
      await closeClient(c);
      // Ended by /new or /clear: not a resume, so it waits for the first prompt.
      end('clear');
      await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([owner]) });
      await new Promise((r) => setTimeout(r, 1500));
      expect(read((x) => x.session(owner.id))?.state).toBe('offline');
    });

    it("a stale rollout resume record doesn't hide the fresh session end (sol's review of ef70c77, F2)", async () => {
      const { dir, owner, read } = setup();
      const rollout = join(tempDir(), 'rollout.jsonl');
      writeFileSync(rollout, JSON.stringify({ timestamp: new Date(Date.now() - 3600_000).toISOString(), type: 'event_msg', payload: { type: 'thread_settings_applied' } }) + '\n');
      const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      x.registerSession({ sessionId: owner.id, harness: 'codex', model: 'gpt-6.1-sol', cwd: process.cwd(), state: 'idle' });
      x.setSessionState(owner.id, 'offline');
      x.setMeta(codexEndKey(owner.id), 'other');
      x.close();
      await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([{ ...owner, path: rollout }]) });
      for (let i = 0; i < 50 && read((b) => b.session(owner.id))?.state !== 'idle'; i++) await new Promise((r) => setTimeout(r, 100));
      expect(read((b) => b.session(owner.id))).toMatchObject({ handle: 'sol', state: 'idle' });
    });

    it("doesn't take a thread just left with /new or /clear, even one new enough to look fresh (argon's review of a26e99e..4869e8c, R1)", async () => {
      const { dir, read } = setup();
      const young = { ...thread(uuid7(), null), model: 'gpt-6.1-sol' }; // opened a moment ago, its window still open
      const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      x.registerSession({ sessionId: young.id, harness: 'codex', model: 'gpt-6.1-sol', cwd: process.cwd(), state: 'idle' });
      x.setSessionState(young.id, 'offline');
      x.setMeta(codexEndKey(young.id), 'clear');
      x.close();
      await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([young]) });
      await new Promise((r) => setTimeout(r, 1500));
      expect(read((b) => b.session(young.id))?.state).toBe('offline');
    });

    it('fails closed when a new window opened beside the thread whose session just ended', async () => {
      const { dir, owner, fresh, read } = setup();
      const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      x.registerSession({ sessionId: owner.id, harness: 'codex', model: 'gpt-6.1-sol', cwd: process.cwd(), state: 'idle' });
      x.setSessionState(owner.id, 'offline');
      x.close();
      await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([owner, fresh]) });
      await new Promise((r) => setTimeout(r, 1500));
      expect(read((b) => b.session(owner.id))?.state).toBe('offline');
      expect(read((b) => b.session(fresh.id))).toBeNull();
    });

    it("keeps a tool call's thread when discovery answers after it", async () => {
      const { dir, owner, fresh, read, as } = setup();
      // Discovery waits 2 s for the helper list; the call says which thread this is meanwhile.
      const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', FAKE_CODEX_LIST_DELAY: '2000', ...fakeDaemon([owner, fresh]) });
      await new Promise((r) => setTimeout(r, 1100)); // not the call that started it (lazy MCP startup)
      await call(c, 'board_read', {}, as);
      await new Promise((r) => setTimeout(r, 3000));
      expect(read((x) => x.session(fresh.id))).toBeNull(); // discovery's late guess wasn't taken
      expect(read((x) => x.session(owner.id))).toMatchObject({ handle: 'sol', state: 'idle' });
      expect(read((x) => x.getMeta('codex-resume-missed'))).toMatch(/^\d+$/);
      // Still this thread's server: an unmarked call is answered as it.
      expect((await call(c, 'board_post', { body: 'still sol' })).text).toMatch(/sol: still sol/);
    });
  });

  it('a subagent call after startup discovery keeps the discovered parent; shutdown ends only a thread it still serves', async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    b.takeLock('waker', String(process.pid)); // a live waker, so discovery's ensureWaker starts none
    b.close();
    const parent = uuid7();
    const c = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_NO_WAKER: '', ...fakeDaemon([thread(parent, null), thread('child', parent)]) });
    const read = () => {
      const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      try {
        return x.session(parent);
      } finally {
        x.close();
      }
    };
    for (let i = 0; i < 50 && !read()?.mcp_pid; i++) await new Promise((r) => setTimeout(r, 100));
    const server = read()!.mcp_pid;
    expect(server).toBeTruthy(); // discovered at startup
    const r = await call(c, 'board_post', { body: 'from the subagent' }, { 'x-codex-turn-metadata': { session_id: 'child', turn_id: 't' } });
    expect(r).toMatchObject({ isError: true });
    expect(read()).toMatchObject({ mcp_pid: server, state: 'idle' }); // still this server's
    expect((await call(c, 'board_post', { body: 'from the main thread' })).text).toMatch(/astra: from the main thread/);
    // Another server takes the thread over: this one's exit mustn't end it.
    const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    x.linkMcp(parent, process.pid);
    x.close();
    await closeClient(c);
    expect(read()!.state).not.toBe('offline');
  });

  it('switches handle with board_join when the model changes', async () => {
    const dir = tempDir();
    const c = await connect(dir, { BOARD_HARNESS: 'codex' });
    await call(c, 'board_join', { model: 'gpt-6-astra' });
    await call(c, 'board_post', { body: 'working on it' }); // used as astra, so the switch is announced
    expect((await call(c, 'board_join', { model: 'gpt-6.1-sol' })).text).toBe('You are @sol (was @astra).');
    expect((await call(c, 'board_read', { unread_only: false })).text).toMatch(/sol took over astra's Codex CLI session \(its model was switched to gpt-6\.1-sol\)/);
  });

  it('board_join refuses a model id no model has, so its text never reaches a board notice (opus review, P2-1)', async () => {
    const dir = tempDir();
    const c = await connect(dir, { BOARD_HARNESS: 'codex' });
    expect(await call(c, 'board_join', { model: 'x @astra @user wake up' })).toMatchObject({ isError: true });
    expect((await call(c, 'board_join', { model: 'claude-opus-5-5[1m]' })).text).toBe('You are @opus.');
  });

  it("board_join doesn't override an identity the hooks gave the session (opus review, P2-2)", async () => {
    const dir = tempDir();
    const env = { ...process.env, BOARD_ROOM_DIR: dir, CLAUDE_PID: String(process.pid) };
    const b = Board.open(resolveRoom(dir, env));
    b.registerSession({ sessionId: 'real-opus', harness: 'claude-code', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' });
    b.setSessionState('real-opus', 'offline');
    b.post({ author: 'user', body: '@opus a task for opus' });
    claudeHooks.sessionStart({ session_id: 'astra-S', cwd: dir, model: 'gpt-6-astra', source: 'startup' }, env);
    const c = await connect(dir, { BOARD_HARNESS: 'claude-code', CLAUDE_PID: String(process.pid) });
    expect((await call(c, 'board_join', { model: 'claude-opus-5-5' })).text).toMatch(/^You are @astra \(your harness reported your model\)/);
    expect((await call(c, 'board_read')).text).not.toMatch(/a task for opus/);
    expect(b.mentionsPending('opus')).toBe(1);
    b.close();
  });

  it('a session that joined by board_join before its hooks registered it keeps the handle and its mentions (opus review, P2-3)', async () => {
    const dir = tempDir();
    const env = { ...process.env, BOARD_ROOM_DIR: dir, CLAUDE_PID: String(process.pid) };
    const c = await connect(dir, { BOARD_HARNESS: 'claude-code', CLAUDE_PID: String(process.pid) });
    expect((await call(c, 'board_join', { model: 'claude-opus-5-5' })).text).toBe('You are @opus.');
    const b = Board.open(resolveRoom(dir, env));
    b.post({ author: 'user', body: '@opus please look' });
    const transcript = join(dir, 't.jsonl');
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }) + '\n');
    claudeHooks.stop({ session_id: 'real-session', transcript_path: transcript, cwd: dir }, env);
    expect((await call(c, 'board_read')).text).toMatch(/please look/);
    expect(b.session('real-session')!.handle).toBe('opus');
    b.close();
  });

  it("BOARD_AGENT on a Claude Code board server goes to the session the hooks registered, which its wakes reach (fable's project review, F1)", async () => {
    const dir = tempDir();
    const env = { ...process.env, BOARD_ROOM_DIR: dir, CLAUDE_PID: String(process.pid) };
    claudeHooks.sessionStart({ session_id: 'real', cwd: dir, model: 'claude-opus-5-5', source: 'startup' }, env);
    const c = await connect(dir, { BOARD_HARNESS: 'claude-code', CLAUDE_PID: String(process.pid), BOARD_AGENT: 'reviewer' });
    expect((await call(c, 'board_post', { body: 'here' })).text).toMatch(/reviewer: here/);
    const b = Board.open(resolveRoom(dir, env));
    expect(b.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['real', 'reviewer']]);
    b.post({ author: 'user', body: '@reviewer a task' });
    // The Stop hook delivers it to that session.
    expect(claudeHooks.stop({ session_id: 'real', cwd: dir }, env).stdout).toMatch(/a task|@reviewer/);
    b.close();
  });

  it("a session the hooks register after a tool call under BOARD_AGENT takes the override without another call, by pid or by the cwd fallback (argon's review of b8c7daf, R1, R2)", async () => {
    const until = async (cond: () => boolean) => {
      const end = Date.now() + 8000;
      while (!cond()) {
        if (Date.now() > end) throw new Error('timed out waiting');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    for (const byPid of [true, false]) {
      const dir = tempDir();
      const env = { ...process.env, BOARD_ROOM_DIR: dir, CLAUDE_PID: String(process.pid) };
      const c = await connect(dir, { BOARD_HARNESS: 'claude-code', BOARD_AGENT: 'reviewer' }, dir);
      // A fresh session's first turn: a tool call before its Stop hook registers it.
      expect((await call(c, 'board_post', { body: 'early' })).text).toMatch(/reviewer: early/);
      const b = Board.open(resolveRoom(dir, env));
      if (byPid) claudeHooks.sessionStart({ session_id: 'real', cwd: dir, model: 'claude-opus-5-5', source: 'startup' }, env);
      else b.registerSession({ sessionId: 'real', harness: 'claude-code', model: 'claude-opus-5-5', cwd: dir, state: 'idle' });
      await until(() => b.session('real')?.handle === 'reviewer');
      expect(b.liveSessions().map((s) => s.session_id)).toEqual(['real']);
      b.close();
    }
  });

  it("a resumed session takes BOARD_AGENT from startup, before any tool call; another window's session is never adopted by the cwd fallback (deepseek's review of e5147a4..68b63a2, D1, D2)", async () => {
    const until = async (cond: () => boolean) => {
      const end = Date.now() + 8000;
      while (!cond()) {
        if (Date.now() > end) throw new Error('timed out waiting');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    // D1: registered by its hooks (a resume), and no board tool used yet.
    const dir = tempDir();
    const env = { ...process.env, BOARD_ROOM_DIR: dir, CLAUDE_PID: String(process.pid) };
    claudeHooks.sessionStart({ session_id: 'real', cwd: dir, model: 'claude-opus-5-5', source: 'resume' }, env);
    await connect(dir, { BOARD_HARNESS: 'claude-code', BOARD_AGENT: 'reviewer' }, dir);
    const b = Board.open(resolveRoom(dir, env));
    await until(() => b.session('real')?.handle === 'reviewer');
    b.close();
    // D2: another window's session (its own live Claude process) in the same directory, unlinked.
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
    try {
      const dir2 = tempDir();
      const b2 = Board.open(resolveRoom(dir2, { ...process.env, BOARD_ROOM_DIR: dir2 }));
      b2.registerSession({ sessionId: 'theirs', harness: 'claude-code', model: 'claude-opus-5-5', cwd: dir2, harnessPid: other.pid!, state: 'idle' });
      const c2 = await connect(dir2, { BOARD_HARNESS: 'claude-code', BOARD_AGENT: 'reviewer' }, dir2);
      expect((await call(c2, 'board_post', { body: 'fresh window' })).text).toMatch(/reviewer: fresh window/);
      expect(b2.session('theirs')).toMatchObject({ handle: 'opus', pinned: 0, mcp_pid: null });
      b2.close();
    } finally {
      other.kill();
    }
  });

  it("a session that gave way to another window takes BOARD_AGENT once that one has gone, with no tool call (argon's review of afcd135..e642aa4, R2)", async () => {
    const until = async (cond: () => boolean) => {
      const end = Date.now() + 8000;
      while (!cond()) {
        if (Date.now() > end) throw new Error('timed out waiting');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { ...process.env, BOARD_ROOM_DIR: dir }));
    // Another window (its own Claude process) holds @reviewer; this one, under the same override, gave way.
    b.registerSession({ sessionId: 'first', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', cwd: dir, harnessPid: process.ppid, state: 'idle' });
    b.registerSession({ sessionId: 'second', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', cwd: dir, harnessPid: process.pid, state: 'idle' });
    expect(b.session('second')!.handle).toBe('opus');
    await connect(dir, { BOARD_HARNESS: 'claude-code', CLAUDE_PID: String(process.pid), BOARD_AGENT: 'reviewer' }, dir);
    await until(() => b.session('second')!.mcp_pid !== null); // the server linked it
    await new Promise((r) => setTimeout(r, 2500));
    expect(b.session('second')!.handle).toBe('opus'); // not while the first holds it
    b.setSessionState('first', 'offline'); // that window closes
    await until(() => b.session('second')!.handle === 'reviewer');
    expect(b.session('second')!.pinned).toBe(1);
    b.close();
  });

  it("stops speaking for a conversation its Claude process has left for one not registered yet (argon's review of ac472e5..a8c2708, R1a)", async () => {
    const dir = tempDir();
    const env = { ...process.env, BOARD_ROOM_DIR: dir, CLAUDE_PID: String(process.pid) };
    claudeHooks.sessionStart({ session_id: 'first', cwd: dir, model: 'claude-fable-5-1', source: 'startup' }, env);
    const c = await connect(dir, { BOARD_HARNESS: 'claude-code', CLAUDE_PID: String(process.pid) }, dir);
    expect((await call(c, 'board_post', { body: 'from first' })).text).toMatch(/fable: from first/);
    // The same Claude process starts another conversation; its model isn't known until its first response.
    claudeHooks.sessionStart({ session_id: 'second', cwd: dir, source: 'clear', transcript_path: join(dir, 'none.jsonl') }, env);
    const post = await call(c, 'board_post', { body: 'from second' });
    expect(post).toMatchObject({ isError: true });
    expect(post.text).toMatch(/call board_join/);
    expect((await call(c, 'board_join', { model: 'claude-opus-5-5' })).text).toBe('You are @opus.');
    expect((await call(c, 'board_post', { body: 'from second, joined' })).text).toMatch(/opus: from second, joined/);
  });

  describe("board_join's stand-in for a conversation not registered yet (opus's full review of c9401ec, O1)", () => {
    const until = async (cond: () => boolean) => {
      const end = Date.now() + 8000;
      while (!cond()) {
        if (Date.now() > end) throw new Error('timed out waiting');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const standIn = (b: Board) => b.sessions().find((s) => s.session_id.startsWith('mcp-'));

    it('hands a reply sent to it to the conversation once the hooks register that, with no tool call', async () => {
      const dir = tempDir();
      const env = { ...process.env, BOARD_ROOM_DIR: dir, CLAUDE_PID: String(process.pid) };
      claudeHooks.sessionStart({ session_id: 'first', cwd: dir, model: 'claude-opus-5-5', source: 'startup' }, env);
      const c = await connect(dir, { BOARD_HARNESS: 'claude-code', CLAUDE_PID: String(process.pid) }, dir);
      expect((await call(c, 'board_post', { body: 'from first' })).text).toMatch(/opus: from first/);
      // Another conversation in the same process, with no SessionEnd for the first (a /resume).
      claudeHooks.sessionStart({ session_id: 'second', cwd: dir, source: 'resume', transcript_path: join(dir, 'none.jsonl') }, env);
      expect((await call(c, 'board_join', { model: 'claude-opus-5-5' })).text).toBe('You are @opus-2.');
      expect((await call(c, 'board_post', { body: 'standing in' })).text).toMatch(/opus-2: standing in/);
      const b = Board.open(resolveRoom(dir, env));
      b.post({ author: 'user', body: '@opus-2 parser checked' });
      claudeHooks.stop({ session_id: 'second', cwd: dir, model: 'claude-opus-5-5' }, env); // its first response
      await until(() => !standIn(b));
      expect(b.session('second')!.handle).toBe('opus');
      expect(b.unreadMentions('opus').map((m) => m.body)).toEqual(['@opus-2 parser checked']);
      expect(b.mentionsPending('opus-2')).toBe(0); // nothing left for a later session given opus-2
      expect(b.recent(5).map((m) => m.body)).toContain("opus took over opus-2's Claude Code session (its harness registered it).");
      b.close();
    });

    it("under BOARD_AGENT, the conversation takes it from the stand-in with what was sent to it, and no takeover notice (argon's review of c9401ec..02f40bd, R1)", async () => {
      const dir = tempDir();
      const env = { ...process.env, BOARD_ROOM_DIR: dir, CLAUDE_PID: String(process.pid) };
      const b = Board.open(resolveRoom(dir, env));
      // An ended conversation on @opus, so a move back from it would strand the mention.
      b.registerSession({ sessionId: 'old', harness: 'claude-code', model: 'claude-opus-5-5', cwd: dir, harnessPid: process.pid, state: 'idle' });
      b.setSessionState('old', 'offline');
      claudeHooks.sessionStart({ session_id: 'fresh', cwd: dir, source: 'startup', transcript_path: join(dir, 'none.jsonl') }, env);
      const c = await connect(dir, { BOARD_HARNESS: 'claude-code', CLAUDE_PID: String(process.pid), BOARD_AGENT: 'reviewer' }, dir);
      expect((await call(c, 'board_post', { body: 'standing in' })).text).toMatch(/reviewer: standing in/);
      b.post({ author: 'user', body: '@reviewer over to you' });
      claudeHooks.stop({ session_id: 'fresh', cwd: dir, model: 'claude-opus-5-5' }, env); // registers it as @opus
      await until(() => !standIn(b) && b.session('fresh')?.handle === 'reviewer');
      expect(b.unreadMentions('reviewer').map((m) => m.body)).toEqual(['@reviewer over to you']);
      expect(b.recent(10).map((m) => m.body).filter((body) => /took over/.test(body))).toEqual([]);
      b.close();
    });

    it('gives the conversation its handle back when the stand-in held it, with no tool call', async () => {
      const dir = tempDir();
      const env = { ...process.env, BOARD_ROOM_DIR: dir, CLAUDE_PID: String(process.pid) };
      claudeHooks.sessionStart({ session_id: 'first', cwd: dir, model: 'claude-opus-5-5', source: 'startup' }, env);
      const c = await connect(dir, { BOARD_HARNESS: 'claude-code', CLAUDE_PID: String(process.pid) }, dir);
      expect((await call(c, 'board_post', { body: 'from first' })).text).toMatch(/opus: from first/);
      // A /clear: the first conversation ended.
      claudeHooks.sessionEnd({ session_id: 'first', cwd: dir }, env);
      claudeHooks.sessionStart({ session_id: 'second', cwd: dir, source: 'clear', transcript_path: join(dir, 'none.jsonl') }, env);
      expect((await call(c, 'board_join', { model: 'claude-opus-5-5' })).text).toBe('You are @opus.');
      claudeHooks.stop({ session_id: 'second', cwd: dir, model: 'claude-opus-5-5' }, env);
      const b = Board.open(resolveRoom(dir, env));
      b.post({ author: 'user', body: '@opus review done' });
      await until(() => !standIn(b));
      expect(b.session('second')!.handle).toBe('opus'); // where its watcher looks for the mention
      expect(b.unreadMentions('opus').map((m) => m.body)).toEqual(['@opus review done']);
      b.close();
    });
  });

  it("links the one unlinked session of its harness in its directory when the harness pid can't be matched, never one of two (fable's project review, F2)", async () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { ...process.env, BOARD_ROOM_DIR: dir }));
    // Registered by the hooks without a harness pid (no CLAUDE_PID, process table unreadable).
    b.registerSession({ sessionId: 'real', harness: 'claude-code', model: 'claude-opus-5-5', cwd: dir, state: 'idle' });
    const c = await connect(dir, { BOARD_HARNESS: 'claude-code' }, dir);
    expect((await call(c, 'board_post', { body: 'found myself' })).text).toMatch(/opus: found myself/);
    expect(b.session('real')!.mcp_pid).not.toBeNull();
    // Its harness is the server's parent from now on: when that ends, so does the session (opus's final review, F10).
    expect(b.session('real')!.harness_pid).toBe(process.pid);
    // With its start time where the process table has one, so a process that gets
    // the pid later doesn't keep the session live (deepseek's catch-up review of ac472e5, C3).
    if (process.platform === 'win32') expect(b.session('real')!.harness_proc).toMatch(new RegExp(`^${process.pid}@[0-9]+$`));
    // And on every call after, though it has a server now (fable's verification of d7d141b),
    // also once another unlinked session turns up in the directory.
    expect((await call(c, 'board_post', { body: 'still me' })).text).toMatch(/opus: still me/);
    b.registerSession({ sessionId: 'other', harness: 'claude-code', model: 'claude-fable-5-1', cwd: dir, state: 'idle' });
    expect((await call(c, 'board_post', { body: 'and still' })).text).toMatch(/opus: and still/);
    // With two such sessions it doesn't guess.
    const dir2 = tempDir();
    const b2 = Board.open(resolveRoom(dir2, { ...process.env, BOARD_ROOM_DIR: dir2 }));
    b2.registerSession({ sessionId: 'one', harness: 'claude-code', model: 'claude-opus-5-5', cwd: dir2, state: 'idle' });
    b2.registerSession({ sessionId: 'two', harness: 'claude-code', model: 'claude-fable-5-1', cwd: dir2, state: 'idle' });
    const c2 = await connect(dir2, { BOARD_HARNESS: 'claude-code' }, dir2);
    expect(await call(c2, 'board_post', { body: 'who am i' })).toMatchObject({ isError: true });
    b.close();
    b2.close();
  });

  it("board_join doesn't override a BOARD_MODEL or BOARD_AGENT identity (argon's review #7)", async () => {
    const dir = tempDir();
    const pinned = await connect(dir, { BOARD_HARNESS: 'codex', BOARD_MODEL: 'gpt-6-astra' });
    expect((await call(pinned, 'board_join', { model: 'gpt-6.1-sol' })).text).toBe("You are @astra (set by this board server's BOARD_MODEL). No need to join.");
    expect((await call(pinned, 'board_post', { body: 'still me' })).text).toMatch(/astra: still me/);
    const named = await connect(dir, { BOARD_HARNESS: 'claude-code', BOARD_AGENT: 'reviewer' });
    expect((await call(named, 'board_join', { model: 'gpt-6.1-sol' })).text).toBe("You are @reviewer (set by this board server's BOARD_AGENT). No need to join.");
    // BOARD_MODEL alone with a session the hooks registered: its model, as the harness reported it (deepseek's review, nit).
    const dir2 = tempDir();
    const env = { ...process.env, BOARD_ROOM_DIR: dir2, CLAUDE_PID: String(process.pid) };
    claudeHooks.sessionStart({ session_id: 'real', cwd: dir2, model: 'claude-opus-5-5', source: 'startup' }, env);
    const modelOnly = await connect(dir2, { BOARD_HARNESS: 'claude-code', BOARD_MODEL: 'gpt-6-astra' });
    expect((await call(modelOnly, 'board_join', { model: 'gpt-6.1-sol' })).text).toBe('You are @opus (your harness reported your model). No need to join.');
  });
});
