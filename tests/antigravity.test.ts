import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { AGY_STALE_MS, type Board, agyLock, formatPost } from '../src/core/index.ts';
import { agySidecar, installAgySidecar, installAntigravity } from '../src/cli/setup.ts';
import { AgyDelivery, agentApi } from '../src/antigravity/delivery.ts';
import { APP_LOCK, agyHook, runAgyHook, sessionId } from '../src/antigravity/session.ts';
import { tempBoard, tempDir } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
const launcher = 'node "board/cli/index.js"';
const host = () => ({ pid: process.pid, ppid: process.ppid, name: 'agy' });
function hook(b: Board, id = 'one', extra: Record<string, unknown> = {}, detect = host) {
  return agyHook(b, {
    hookEventName: 'PreInvocation', conversationId: id, rootConversationId: id,
    invocationNum: 0, modelName: 'gemini-4-neon', cwd: b.room.root,
    lastUserInput: 'start a task', ...extra,
  }, launcher, detect);
}
function stop(b: Board, id = 'one') {
  hook(b, id, { hookEventName: 'Stop', fullyIdle: true });
}
const api = () => ({
  matches: vi.fn(async (_id: string, _cwd: string) => true),
  send: vi.fn(async (_id: string, _message: string) => {}),
});
const id = sessionId('one');
const mention = (b: Board, handle = 'neon') => b.post({ author: 'user', body: `@${handle} private message body` });

describe('Antigravity hooks', () => {
  it('keeps a resumed conversation out of both boards when its directory differs from the project', () => {
    const { board: current } = tempBoard();
    const { board: old } = tempBoard();
    const input = { cwd: old.room.root, hookEventName: 'PreInvocation', conversationId: 'one', modelName: 'gemini-4-neon' };
    const result = runAgyHook(input, launcher, current.room.id);
    expect(JSON.stringify(result)).toContain('/new');
    expect(JSON.stringify(result)).not.toContain('agy listen');
    expect(runAgyHook({ ...input, invocationNum: 1 }, launcher, current.room.id)).toEqual({});
    expect(runAgyHook({ ...input, hookEventName: 'Stop' }, launcher, current.room.id)).toEqual({});
    expect(current.sessions()).toEqual([]);
    expect(old.sessions()).toEqual([]);
  });

  it('recognises model display names with an effort suffix', () => {
    const { board: b } = tempBoard();
    hook(b, 'one', { modelName: 'Gemini 4 Neon (XHigh)' });
    expect(b.session(id)).toMatchObject({ handle: 'neon', model: 'gemini-4-neon' });
  });

  it('joins, prompts once for the listener, tracks status and moves a pending mention when the model changes', () => {
    const { board: b } = tempBoard();
    const first = JSON.stringify(hook(b));
    expect(first).toContain('IsDaemon: true');
    expect(first).toContain('agy listen');
    expect(first).toContain('@neon');
    expect(b.session(id)).toMatchObject({ harness: 'antigravity', handle: 'neon', state: 'working', harness_pid: process.pid });
    expect(hook(b, 'one', { invocationNum: 1 })).toEqual({});
    stop(b);
    expect(b.session(id)!.state).toBe('idle');
    expect(formatPost(mention(b))).toMatch(/Not woken/);
    const switched = JSON.stringify(hook(b, 'one', { modelName: 'gemini-4-argon' }));
    expect(switched).toContain('@argon');
    expect(switched).toContain('[board]');
    expect(switched).not.toMatch(/private message body|agy listen/);
    expect(b.unreadMentions('argon')).toHaveLength(1);
    expect(b.unreadMentions('neon')).toHaveLength(0);
    expect(b.session(id)!.state).toBe('working');
    expect(hook(b, 'one', { hookEventName: 'Stop', fullyIdle: false })).toEqual({});
    expect(b.session(id)!.state).toBe('working');
    stop(b);
    expect(b.session(id)!.state).toBe('idle');
  });

  it('ignores children and malformed input, and never creates a board outside an installed room', () => {
    const { board: b } = tempBoard();
    for (const bad of [{ rootConversationId: 'other' }, { conversationId: '--help' }, { modelName: '' }, { cwd: '' }]) {
      expect(hook(b, 'one', bad)).toEqual({});
    }
    expect(b.sessions()).toEqual([]);
    const cwd = tempDir();
    const out = execFileSync(process.execPath, [cli, 'hook', 'agy'], {
      cwd, encoding: 'utf8', input: JSON.stringify({ cwd, hookEventName: 'PreInvocation', modelName: 'gemini', conversationId: 'x' }),
    });
    expect(JSON.parse(out)).toEqual({});
    expect(existsSync(join(cwd, '.board'))).toBe(false);
  });

  it('does not reset the ping cap on a repeated user input, wake, or later model step', () => {
    const { board: b } = tempBoard();
    hook(b);
    b.system('checkpoint');
    const after = () => b.getMeta('human_prompt_after');
    expect(after()).toBe('0');
    hook(b);
    hook(b, 'one', { lastUserInput: '<board-notification>notice' });
    hook(b, 'one', { invocationNum: 1, lastUserInput: 'not the first invocation' });
    expect(after()).toBe('0');
    hook(b, 'one', { lastUserInput: 'new prompt' });
    expect(after()).toBe('1');
    expect(b.getMeta('agy-prompt:' + id)).not.toContain('new prompt');
  });

  it('keeps an explicit handle through model changes and ignores a stale listener on resume', () => {
    const { board: b } = tempBoard();
    mkdirSync(join(b.room.root, '.agents'));
    writeFileSync(join(b.room.root, '.agents/mcp_config.json'), JSON.stringify({ mcpServers: { board: { env: { BOARD_AGENT: 'pinned' } } } }));
    hook(b);
    b.setSessionState(id, 'offline');
    b.takeLock(agyLock(id), String(process.pid));
    b.setMeta(agyLock(id) + ':beat', String(Date.now() - AGY_STALE_MS - 100));
    expect(JSON.stringify(hook(b, 'one', { modelName: 'gemini-4-argon' }))).toContain('agy listen');
    expect(b.session(id)).toMatchObject({ state: 'working', handle: 'pinned', model: 'gemini-4-argon' });
    expect(b.agyListening(id)).toBe(false);
  });

  it('expires orphaned registrations even without a readable process table', () => {
    const { board: b, clock } = tempBoard();
    const input = { hookEventName: 'PreInvocation', cwd: b.room.root, conversationId: 'one', modelName: 'gemini-4-neon' };
    agyHook(b, input, launcher, () => null);
    expect(b.liveSessions()).toHaveLength(1);
    clock.t += 121_000;
    expect(b.liveSessions()).toHaveLength(0);
    agyHook(b, input, launcher, () => null);
    b.takeLock(agyLock(id), '2147483647');
    expect(b.liveSessions()).toHaveLength(0);
    agyHook(b, input, launcher, () => null);
    expect(b.liveSessions()).toHaveLength(1);
  });
});

describe('Antigravity delivery', () => {
  it('waits for the initial MCP turn, wakes idle, steers busy and honors pause without duplicate delivery', async () => {
    const { board: b } = tempBoard();
    const a = api();
    const worker = new AgyDelivery(b, a, 'one');
    b.registerSession({ sessionId: id, harness: 'antigravity', model: 'gemini-4-neon', state: 'offline' });
    mention(b);
    expect(JSON.stringify(hook(b))).not.toContain('[board]');
    expect(await worker.tick()).toBe(true);
    expect(a.send).not.toHaveBeenCalled();
    stop(b);
    await worker.tick();
    expect(a.send).toHaveBeenCalledTimes(1);
    const [recipient, text] = a.send.mock.calls[0];
    expect(recipient).toBe('one');
    expect(text).toContain('<board-notification>');
    expect(text).toContain('[board] @neon');
    expect(text).not.toContain('private message body');
    expect(b.unreadMentions('neon')).toHaveLength(1);
    b.read('neon');
    expect(hook(b)).toEqual({});
    b.setPaused(true);
    mention(b);
    await worker.tick();
    expect(a.send).toHaveBeenCalledTimes(1);
    b.setPaused(false);
    expect(formatPost(mention(b))).toContain('Will wake: @neon.');
    await worker.tick();
    await worker.tick();
    expect(a.send).toHaveBeenCalledTimes(2);
    expect(a.send.mock.calls[1][1]).toContain('2 new mentions');
    worker.close();
    expect(formatPost(mention(b))).toMatch(/Not woken/);
  });

  it('gives back failed sends, keeps its lock through one failure and preserves unread mail', async () => {
    const { board: b, clock } = tempBoard();
    const a = api();
    a.send.mockRejectedValueOnce(new Error('connection gone'));
    const worker = new AgyDelivery(b, a, 'one');
    hook(b);
    stop(b);
    mention(b);
    await worker.tick();
    expect(a.send).toHaveBeenCalledOnce();
    expect(b.claimableCount('neon')).toBe(1);
    expect(b.agyListening(id)).toBe(true);
    expect(b.unreadMentions('neon')).toHaveLength(1);
    expect(await worker.tick()).toBe(true);
    expect(a.send).toHaveBeenCalledOnce();
    clock.t += 10_000;
    expect(await worker.tick()).toBe(true);
    expect(a.send).toHaveBeenCalledTimes(2);
    worker.close();
  });

  it('keeps an unlinked conversation on the board across a failed send, and lets go after repeated failures', async () => {
    const { board: b, clock } = tempBoard();
    const a = api();
    const worker = new AgyDelivery(b, a, 'one');
    // The hook could not find the host process: the row is live only through its listener.
    hook(b, 'one', {}, () => null);
    stop(b);
    await worker.tick();
    expect(b.agyListening(id)).toBe(true);
    clock.t += 121_000;
    a.send.mockRejectedValue(new Error('timed out'));
    mention(b);
    expect(await worker.tick()).toBe(true);
    expect(b.liveSessions().map((s) => s.session_id)).toEqual([id]);
    expect(b.claimableCount('neon')).toBe(1);
    // Retried after its backoff, still live while it waits.
    clock.t += 5_000;
    expect(await worker.tick()).toBe(true);
    expect(a.send).toHaveBeenCalledTimes(2);
    expect(b.liveSessions().map((s) => s.session_id)).toEqual([id]);
    // A third failure gives up, as before.
    clock.t += 10_000;
    expect(await worker.tick()).toBe(false);
    expect(a.send).toHaveBeenCalledTimes(3);
    expect(b.agyListening(id)).toBe(false);
    expect(b.unreadMentions('neon')).toHaveLength(1);
  });

  it('parks an old task across /new and reuses it on /resume without waking the hidden chat', async () => {
    const { board: b } = tempBoard();
    const a = api();
    let hidden = false;
    const worker = new AgyDelivery(b, a, 'one', () => hidden);
    hook(b);
    stop(b);
    await worker.tick();
    hidden = true;
    expect(await worker.tick()).toBe(true);
    expect(b.session(id)!.state).toBe('offline');
    hook(b, 'next');
    stop(b, 'next');
    expect(b.session(sessionId('next'))!.handle).toBe('neon');
    mention(b);
    await worker.tick();
    expect(a.send).not.toHaveBeenCalled();
    hidden = false;
    expect(JSON.stringify(hook(b))).not.toContain('agy listen');
    stop(b);
    expect(b.session(sessionId('next'))!.state).toBe('offline');
    expect(b.liveSessions().map((s) => s.handle)).toEqual(['neon']);
    await worker.tick();
    expect(a.send).toHaveBeenCalledOnce();
    worker.close();
  });

  it('keeps two windows separate even with the same model, and never switches a busy peer away', () => {
    const { board: b } = tempBoard();
    hook(b);
    stop(b);
    const secondHost = () => ({ ...host(), pid: process.ppid });
    hook(b, 'two', {}, secondHost);
    hook(b, 'three', {}, secondHost);
    expect(b.liveSessions().map((s) => s.handle)).toEqual(['neon', 'neon-2', 'neon-3']);
    stop(b, 'two');
    hook(b, 'four', {}, secondHost);
    expect(b.session(sessionId('two'))!.state).toBe('offline');
    expect(b.session(id)!.state).toBe('idle');
    expect(b.session(sessionId('three'))!.state).toBe('working');
  });

  it('checks the workspace again at send time and never delivers into a different project', async () => {
    const { board: b } = tempBoard();
    const a = api();
    const worker = new AgyDelivery(b, a, 'one');
    hook(b);
    stop(b);
    await worker.tick();
    a.matches.mockResolvedValueOnce(false);
    mention(b);
    await worker.tick();
    expect(a.send).not.toHaveBeenCalled();
    expect(b.claimableCount('neon')).toBe(1);
    expect(b.agyListening(id)).toBe(false);
  });

  it('checks the owner again after awaiting metadata', async () => {
    const { board: b } = tempBoard();
    const a = api();
    const worker = new AgyDelivery(b, a, 'one');
    hook(b);
    stop(b);
    await worker.tick();
    mention(b);
    a.matches.mockImplementationOnce(async () => {
      b.takeLock(agyLock(id), String(process.ppid));
      return true;
    });
    await worker.tick();
    worker.close();
    expect(a.send).not.toHaveBeenCalled();
    expect(b.getMeta(agyLock(id))).toBe(String(process.ppid));
    expect(b.claimableCount('neon')).toBe(1);
  });

  it('routes only app conversations through the sidecar and never wakes offline or CLI sessions', async () => {
    const { board: b } = tempBoard();
    const a = api();
    const worker = new AgyDelivery(b, a, null);
    b.takeLock(APP_LOCK, String(process.pid));
    const app = { artifactDirectoryPath: '/home/test/.gemini/antigravity/brain/one' };
    expect(JSON.stringify(hook(b, 'one', app))).not.toContain('agy listen');
    hook(b, 'two', { ...app, modelName: 'gemini-4-argon' });
    hook(b, 'three', { modelName: 'gemini-4-hydrogen', artifactDirectoryPath: 'C:\\User\\antigravity-cli\\brain\\three' });
    for (const name of ['one', 'two', 'three']) stop(b, name);
    await worker.tick();
    expect(a.matches).toHaveBeenCalledTimes(2);
    b.setSessionState(sessionId('two'), 'offline');
    for (const h of ['neon', 'argon', 'hydrogen']) mention(b, h);
    expect(await worker.tick()).toBe(true);
    expect(a.send).toHaveBeenCalledTimes(1);
    expect(a.send.mock.calls[0][0]).toBe('one');
    expect(b.agyListening(sessionId('two'))).toBe(false);
    expect(b.claimableCount('argon')).toBe(1);
    worker.close();
  });

  it('requires the runtime environment, refusing to send from a plain shell', () => {
    expect(() => agentApi({})).toThrow(/Antigravity run_command/);
  });
});

describe('Antigravity setup', () => {
  it('enables a room-specific sidecar without replacing other options, even on rerun', () => {
    const { board } = tempBoard();
    const home = tempDir();
    const { id, path, config } = agySidecar(board.room, cli, home);
    mkdirSync(dirname(config), { recursive: true });
    const other = { enabled: true, projectId: 'keep' };
    writeFileSync(config, JSON.stringify({ other: 5, sidecars: { other, [id]: { enabled: false, projectId: 'mine' } } }));
    for (let i = 0; i < 2; i++) installAgySidecar(board.room, cli, home);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ other: 5, sidecars: { other, [id]: { enabled: true, projectId: 'mine' } } });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      command: process.execPath, args: [cli.replaceAll('\\', '/'), 'agy', 'sidecar', board.room.root],
    });
    writeFileSync(path, '{"command":"other"}');
    expect(() => installAgySidecar(board.room, cli, home)).toThrow(/Another sidecar/);
  });

  it('refuses conflicting hook groups before writing anything', () => {
    const root = tempDir();
    mkdirSync(join(root, '.agents'));
    writeFileSync(join(root, '.agents/hooks.json'), '{"agent-board":{"PreInvocation":[{"command":"custom"}]}}');
    expect(() => installAntigravity(root)).toThrow(/different hook group/);
    expect(existsSync(join(root, '.agents/mcp_config.json'))).toBe(false);
  });
});
