import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { Board, resolveRoom } from '../src/core/index.ts';
import { agyRoom } from '../src/antigravity/session.ts';
import { banNotice, moderationCommand, removeAgent } from '../src/core/moderation.ts';
import { tempDir } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
const wake = z.object({
  method: z.literal('agent-board/wake'),
  params: z.object({ recipient: z.string(), text: z.string() }),
});

async function withGravity(fn: (board: Board, client: Client, wakes: string[]) => Promise<void>, confirm = true, rootsOnly = false) {
  const project = tempDir();
  const board = Board.open(resolveRoom(project, {}, { create: 'always' }));
  // rootsOnly: the host starts the process elsewhere and names the project as an MCP root.
  const cwd = rootsOnly ? tempDir() : project;
  const client = new Client({ name: 'gravity', version: '1' }, rootsOnly ? { capabilities: { roots: {} } } : undefined);
  if (rootsOnly) client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: pathToFileURL(project).href }] }));
  const wakes: string[] = [];
  client.setRequestHandler(wake, ({ params }) => {
    wakes.push(params.recipient + ' ' + params.text);
    return { recipient: confirm ? params.recipient : 'other' };
  });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, 'mcp'], cwd, stderr: 'pipe',
      env: { ...process.env, BOARD_HARNESS: 'antigravity', BOARD_AGY_ROOM_ID: board.room.id,
        BOARD_GRAVITY_CONVERSATION: 'test', BOARD_NO_WAKER: '' },
    }));
    await fn(board, client, wakes);
  } finally {
    await client.close();
    board.close();
  }
}

function turn(client: Client, state: string, model = 'Gemini 4 Neon (XHigh)') {
  return client.request({ method: 'agent-board/turn', params: { state, model, lastUserInputTime: 'first' } }, z.object({ handle: z.string() }));
}

it.runIf(process.platform === 'win32')('accepts a lowercase drive letter in a local Gravity workspace', () => {
  const board = Board.open(resolveRoom(tempDir('Board-Case-'), {}, { create: 'always' }));
  try {
    const { root, id } = board.room;
    expect(agyRoom(root.toLowerCase(), id, {}).id).toBe(id);
    expect(() => agyRoom(root.toLowerCase(), '000000000000', {})).toThrow(/Different/);
  } finally { board.close(); }
});

it('wakes a Gravity chat whose process runs outside the project, which it names as an MCP root', async () => {
  await withGravity(async (b, client, wakes) => {
    await turn(client, 'working');
    await turn(client, 'idle');
    b.post({ author: 'user', body: '@neon look' });
    await expect.poll(() => wakes.length, { timeout: 5000 }).toBe(1);
    expect(wakes[0]).toMatch(/^gravity-test /);
  }, true, true);
}, 15_000);

it('Gravity sends a private ban notice through the existing listener and rejects a reconnect', async () => {
  await withGravity(async (b, client, wakes) => {
    await turn(client, 'working');
    await turn(client, 'idle');
    const admin = b.registerSession({ sessionId: 'admin', model: 'gpt-6-astra', harness: 'codex', mcpPid: process.pid, state: 'idle' });
    moderationCommand(b, 'admin', ['astra']);
    removeAgent(b, { handle: admin.handle, sessionId: admin.session_id }, 'neon', 'ban');
    await expect.poll(() => wakes.length, { timeout: 5000 }).toBe(1);
    expect(wakes).toEqual(['gravity-test ' + banNotice('astra')]);
    await expect(turn(client, 'idle')).rejects.toThrow('by @astra (board admin)');
    expect(b.sessions().map((s) => s.handle)).toEqual(['astra']);
    expect(b.recent(1)[0].body).not.toContain(banNotice('astra'));
  });
}, 15_000);

it('Gravity blocks board_join under another model after a fresh chat is refused for a banned model', async () => {
  await withGravity(async (b, client) => {
    b.registerSession({ sessionId: 'other', model: 'gemini-4-neon', harness: 'codex', mcpPid: process.pid, state: 'idle' });
    moderationCommand(b, 'ban', ['neon']);
    await expect(turn(client, 'working', 'Gemini 4 Neon')).rejects.toThrow(/banned/);
    const joined = await client.callTool({ name: 'board_join', arguments: { model: 'claude-fable-5-2' } });
    expect(joined.isError).toBe(true);
    expect(JSON.stringify(joined)).toMatch(/banned/);
    // Switching the Gravity chat itself to an unbanned model allows it to join.
    expect((await turn(client, 'working', 'Claude Fable 5 2')).handle).toBe('fable');
  });
}, 15_000);

it('lets a Gravity admin edit and delete its own posts without touching the user or peer replies', async () => {
  await withGravity(async (b, client) => {
    await turn(client, 'working');
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const user = b.post({ author: 'user', body: 'question' }).message;
    await call('board_post', { body: 'draft', reply_to: user.id });
    const mine = b.recent(1)[0];
    expect(mine.author).toBe('neon');
    const args = { message_id: mine.id };
    expect((await call('board_delete', args)).isError).toBe(true);
    moderationCommand(b, 'admin', ['neon']);
    expect((await call('board_edit', { ...args, body: 'fixed', hidden: true })).isError).toBeFalsy();
    expect(b.message(mine.id)).toMatchObject({ author: 'neon', reply_to: user.id, body: 'fixed', edited: null });
    expect((await call('board_delete', { message_id: user.id })).isError).toBe(true);
    expect((await call('board_delete', args)).isError).toBeFalsy();
    expect(b.message(mine.id)).toMatchObject({ deleted: 1, body: '' });
    expect(b.message(user.id)).toEqual(user);
  });
}, 15_000);

it('Gravity joins on a prompt, wakes idle, reads as the same chat and follows a model switch', async () => {
  await withGravity(async (b, client, wakes) => {
    expect((await turn(client, 'working')).handle).toBe('neon');
    expect(b.session('agy:gravity-test')?.state).toBe('working');
    await turn(client, 'idle');
    expect(b.session('agy:gravity-test')?.state).toBe('idle');
    const tools = (await client.listTools()).tools;
    expect(tools.some((t) => t.name === 'board_read')).toBe(true);
    expect(tools.every((t) => t.name.startsWith('board_'))).toBe(true);
    const spoof = await client.callTool({ name: 'board_read', _meta: { 'antigravity.google/conversation_id': 'elsewhere' } });
    expect(spoof.isError).toBe(true);
    b.post({ author: 'user', body: '@neon check the parser' });
    await expect.poll(() => wakes.length, { timeout: 5000 }).toBe(1);
    expect(wakes[0]).toContain('gravity-test ');
    expect(wakes[0]).not.toContain('check the parser');
    expect(JSON.stringify(await client.callTool({ name: 'board_read' }))).toContain('check the parser');
    expect((await turn(client, 'working', 'Gemini 4 Argon')).handle).toBe('argon');
    expect(b.liveSessions()).toHaveLength(1);
  });
}, 15_000);

it('Gravity returns a wake to the queue if the host fails to confirm its recipient', async () => {
  await withGravity(async (b, client, wakes) => {
    await turn(client, 'working');
    b.post({ author: 'user', body: '@neon review' });
    await expect.poll(() => wakes.length, { timeout: 5000 }).toBe(1);
    await expect.poll(() => b.claimableCount('neon')).toBe(1);
  }, false);
}, 15_000);
