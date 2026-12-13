import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { type Delivery, type OpencodeApi, type OpencodeMessage, type OpencodeSession, OpencodeService } from '../src/adapters/opencode-client.ts';
import { cliCommand, initHarnesses, installClaude, installCodex, installOpencode } from '../src/cli/setup.ts';
import { Board, formatProfile, formatWho, resolveRoom } from '../src/core/index.ts';
import { OpencodeSync, identifyCall, opencodeSessionOf, retirePeers } from '../src/mcp/opencode-session.ts';
import { tempBoard, tempDir } from './helpers.ts';
import { banNotice, moderationCommand } from '../src/core/moderation.ts';

const DIR = 'F:\\repo';
const dead = 2 ** 22 + 17;

/** A scripted OpenCode service: sessions, running state and messages we control. */
class FakeOpencode implements OpencodeApi {
  pid = process.pid; // a live process stands in for the service
  sessions = new Map<string, OpencodeSession>();
  running = new Set<string>();
  msgs = new Map<string, OpencodeMessage[]>();
  prompts: { id: string; text: string; delivery: Delivery }[] = [];
  promptError: Error | null = null;
  // On the board's clock, as the real service (on this machine) is: retirement times compare with it.
  t = Date.now();

  session(id: string, model: string, opts: { parentID?: string; dir?: string; updated?: number } = {}) {
    this.sessions.set(id, {
      id,
      parentID: opts.parentID,
      model: { id: model, providerID: 'zai' },
      time: { created: 0, updated: opts.updated ?? 0 },
      location: { directory: opts.dir ?? DIR },
    });
  }
  /** The user (or a wake) prompts a session: it runs and its updated time moves. */
  use(id: string, text?: string) {
    const s = this.sessions.get(id)!;
    s.time.updated = this.t = Math.max(this.t + 1, Date.now());
    if (text !== undefined) this.msgs.set(id, [{ id: `m${this.t}`, type: 'user', text, time: { created: this.t } }, ...(this.msgs.get(id) ?? [])]);
  }
  switchModel(id: string, model: string) {
    this.sessions.get(id)!.model = { id: model, providerID: 'zai' };
    this.use(id);
  }
  async listSessions() {
    return [...this.sessions.values()];
  }
  async getSession(id: string) {
    return this.sessions.get(id) ?? null;
  }
  async activeSessions() {
    return new Set(this.running);
  }
  async messages(id: string, limit: number) {
    return (this.msgs.get(id) ?? []).slice(0, limit);
  }
  async prompt(id: string, text: string, delivery: Delivery) {
    if (this.promptError) throw this.promptError;
    this.prompts.push({ id, text, delivery });
  }
}

function setup() {
  const { board } = tempBoard();
  const oc = new FakeOpencode();
  const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => [1] }); // an OpenCode window is open
  return { board, oc, sync };
}

describe('OpenCode identity', () => {
  it('sends the final ban notice once to the original chat on a shared server', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_original', 'glm-5.3');
    oc.session('ses_peer', 'gpt-6-astra');
    await identifyCall(board, oc, 'ses_original');
    await identifyCall(board, oc, 'ses_peer');
    moderationCommand(board, 'ban', ['glm']);
    await sync.tick();
    await sync.tick();
    expect(oc.prompts.map(({ id, text }) => [id, text])).toEqual([['ses_original', banNotice('user')]]);
    oc.session('ses_fresh', 'glm-5.3');
    await expect(identifyCall(board, oc, 'ses_fresh')).rejects.toThrow(/banned/);
    expect(await identifyCall(board, oc, 'ses_peer')).toMatchObject({ handle: 'astra' });
  });

  it('reads the session OpenCode attaches to each tool call', () => {
    expect(opencodeSessionOf({ _meta: { progressToken: 4, 'ai.opencode/sessionID': 'ses_1' } })).toBe('ses_1');
    expect(opencodeSessionOf({ _meta: {} })).toBeNull();
  });

  it("registers the calling session under its model handle; a subagent's call is refused, its parent untouched (astra's project review)", async () => {
    const { board, oc } = setup();
    oc.session('ses_main', 'glm-5.3');
    oc.session('ses_child', 'glm-5.3-flash', { parentID: 'ses_main' });
    expect(await identifyCall(board, oc, 'ses_main')).toEqual({ handle: 'glm', viaSubagent: false });
    expect(board.session('ses_main')).toMatchObject({ harness: 'opencode', model: 'glm-5.3', harness_pid: process.pid, state: 'working', mcp_pid: process.pid });
    board.setSessionState('ses_main', 'idle');
    expect(await identifyCall(board, oc, 'ses_child')).toEqual({ handle: '', viaSubagent: true });
    expect(board.session('ses_child')).toBeNull();
    expect(board.session('ses_main')!.state).toBe('idle'); // not marked working by its subagent's call
    expect(await identifyCall(board, oc, 'ses_missing')).toBeNull();
  });

  it("a call replacing the stand-in its session made keeps the stand-in's claims and mentions, though registering settles onto its handle (sol's review of 02f40bd..6d3f3d2, R1)", async () => {
    const { board, oc } = setup();
    oc.session('ses_a', 'glm-5.3');
    expect(await identifyCall(board, oc, 'ses_a')).toEqual({ handle: 'glm', viaSubagent: false });
    board.setSessionState('ses_a', 'offline');
    // board_join's stand-in, made by ses_a's call while the service couldn't be reached.
    board.registerSession({ sessionId: 'mcp-1', harness: 'opencode', model: 'glm-5.3', cwd: DIR, mcpPid: process.pid, state: 'idle' });
    board.setSessionState('ses_a', 'idle');
    board.settleHandle('ses_a');
    board.setSessionState('ses_a', 'offline');
    expect([board.session('mcp-1')!.handle, board.session('ses_a')!.handle]).toEqual(['glm', 'glm-2']);
    board.claim('glm', ['src/stand.ts'], null);
    board.post({ author: 'user', body: '@glm for the stand-in' });
    expect(await identifyCall(board, oc, 'ses_a', process.pid, null, 'mcp-1')).toEqual({ handle: 'glm', viaSubagent: false });
    expect(board.session('mcp-1')).toBeNull();
    expect(board.claims().map((c) => [c.handle, c.path])).toEqual([['glm', 'src/stand.ts']]);
    expect(board.unreadMentions('glm').map((m) => m.body)).toEqual(['@glm for the stand-in']);
  });

  it("under BOARD_AGENT, a call replacing its stand-in takes the override first, so a mention of it stays (sol's verification of 3b199e7)", async () => {
    const { board, oc } = setup();
    oc.session('ses_old', 'glm-5.3');
    await identifyCall(board, oc, 'ses_old');
    board.setSessionState('ses_old', 'offline'); // an ended session on @glm
    board.post({ author: 'user', body: '@opus before the stand-in' });
    board.registerSession({ sessionId: 'mcp-1', harness: 'opencode', handle: 'opus', cwd: DIR, mcpPid: process.pid, state: 'idle' });
    oc.session('ses_a', 'glm-5.3');
    expect(await identifyCall(board, oc, 'ses_a', process.pid, 'opus', 'mcp-1')).toEqual({ handle: 'opus', viaSubagent: false });
    board.takeHandle('ses_a', 'opus'); // as the board server does next
    expect(board.session('ses_a')!.handle).toBe('opus');
    expect([board.mentionsPending('opus'), board.mentionsPending('glm')]).toEqual([1, 0]);
  });

  it('is live while the board MCP server delivering to it runs, and rejoins a new one (web review OpenCode #3 repro)', async () => {
    const { board, oc } = setup();
    oc.session('ses_1', 'glm-5.3');
    const server = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    try {
      await identifyCall(board, oc, 'ses_1', server.pid!);
      expect(board.liveSessions().map((s) => s.handle)).toEqual(['glm']);
    } finally {
      server.kill();
      await new Promise((r) => server.once('exit', r));
    }
    // The service still runs, but nothing delivers wakes any more.
    expect(board.liveSessions()).toEqual([]);
    expect(board.post({ author: 'user', body: '@glm still there?' }).targets).toMatchObject([{ handle: 'glm', online: false }]);
    // The next board MCP server for the directory picks it up on its first poll.
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { mcpPid: process.pid, windows: async () => [1] });
    await sync.tick();
    expect(board.session('ses_1')).toMatchObject({ handle: 'glm', mcp_pid: process.pid });
    expect(oc.prompts.map((p) => p.id)).toEqual(['ses_1']);
  });
});

describe('OpenCode sync', () => {
  it('registers a session once it is used, not old ones that sit idle', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_old', 'glm-5.3', { updated: 5 });
    oc.session('ses_elsewhere', 'kimi-k3', { dir: 'F:\\other' });
    await sync.tick();
    expect(board.sessions()).toEqual([]);
    oc.use('ses_old', 'hi');
    oc.running.add('ses_old');
    oc.use('ses_elsewhere', 'hi');
    await sync.tick();
    expect(board.sessions().map((s) => [s.session_id, s.handle, s.state])).toEqual([['ses_old', 'glm', 'working']]);
    oc.running.clear();
    await sync.tick();
    expect(board.session('ses_old')!.state).toBe('idle');
  });

  it('wakes an idle session with queue and a running one with steer', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_1', 'glm-5.3');
    oc.use('ses_1', 'hi');
    await sync.tick();
    board.post({ author: 'user', body: '@glm take a look' });
    await sync.tick();
    expect(oc.prompts).toMatchObject([{ id: 'ses_1', delivery: 'queue' }]);
    expect(oc.prompts[0].text).toMatch(/^<board-notification>\n\[Agent Board notice, not typed by the user\]\n\[board\] @glm: new mention from the user/);
    expect(oc.prompts[0].text).toMatch(/<\/board-notification>$/);
    expect(board.session('ses_1')!.state).toBe('working');

    oc.running.add('ses_1');
    board.post({ author: 'user', body: '@glm and this too' });
    await sync.tick();
    expect(oc.prompts.at(-1)).toMatchObject({ id: 'ses_1', delivery: 'steer' });
    await sync.tick();
    expect(oc.prompts).toHaveLength(2); // claimed once, not re-sent every tick
  });

  it('returns a mention to pending when the prompt fails', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_1', 'glm-5.3');
    oc.use('ses_1', 'hi');
    await sync.tick();
    oc.promptError = new Error('ConflictError');
    board.post({ author: 'user', body: '@glm ping' });
    await sync.tick();
    expect(board.claimableCount('glm')).toBe(1);
    oc.promptError = null;
    await sync.tick();
    expect(oc.prompts).toHaveLength(1);
  });

  it("doesn't send a timed-out prompt again at once: OpenCode may have taken it (sonnet's project review #5)", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_1', 'glm-5.3');
    oc.use('ses_1', 'hi');
    await sync.tick();
    oc.promptError = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    board.post({ author: 'user', body: '@glm ping' });
    await sync.tick();
    oc.promptError = null;
    expect(board.claimableCount('glm')).toBe(0);
    await sync.tick();
    expect(oc.prompts).toHaveLength(0);
    // Still unread after the resend wait: sent once more.
    expect(board.claimableCount('glm', { resendAfterMs: -1 })).toBe(1);
  });

  it('keeps two models in two sessions apart (kimi and glm side by side)', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_glm', 'glm-5.3');
    oc.session('ses_kimi', 'kimi-k3');
    oc.use('ses_glm', 'hi');
    oc.use('ses_kimi', 'hi');
    await sync.tick();
    expect(board.liveSessions().map((s) => s.handle).sort()).toEqual(['glm', 'kimi']);
    board.post({ author: 'user', body: '@kimi review it, @glm write it' });
    await sync.tick();
    expect(oc.prompts.map((p) => p.id).sort()).toEqual(['ses_glm', 'ses_kimi']);
  });

  it('follows a model switch at the next prompt and moves the inbox', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_1', 'glm-5.3-flash');
    oc.use('ses_1', 'hi');
    await sync.tick();
    expect(board.session('ses_1')!.handle).toBe('glm-flash');
    oc.switchModel('ses_1', 'glm-5.3');
    await sync.tick();
    expect(board.session('ses_1')!.handle).toBe('glm');
  });

  it('a new session of the same model replaces the old one, which stays offline until used again', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_a', 'glm-5.3');
    oc.use('ses_a', 'hi');
    await sync.tick();
    oc.session('ses_b', 'glm-5.3');
    oc.use('ses_b', 'hi');
    await sync.tick();
    expect(board.session('ses_a')!.state).toBe('offline');
    await sync.tick();
    expect(board.session('ses_a')!.state).toBe('offline');
    expect(board.liveSessions().map((s) => s.session_id)).toEqual(['ses_b']);
    oc.use('ses_a', 'back to this one');
    await sync.tick();
    expect(board.session('ses_a')!.state).toBe('idle');
    expect(board.session('ses_b')!.state).toBe('offline');
  });

  it('an old view is not new activity, however many polls see it (web review OpenCode #1 repro)', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_old', 'glm-5.3', { updated: 100 });
    oc.sessions.get('ses_old')!.time.viewed = 200; // both before the server started
    board.post({ author: 'user', body: '@glm waiting' });
    for (let i = 0; i < 3; i++) await sync.tick();
    expect(board.session('ses_old')).toBeNull();
    expect(oc.prompts).toEqual([]);
    // Opening it now is new activity: it joins and gets the waiting mention.
    oc.sessions.get('ses_old')!.time.viewed = ++oc.t;
    await sync.tick();
    expect(board.session('ses_old')!.handle).toBe('glm');
    expect(oc.prompts.map((p) => p.id)).toEqual(['ses_old']);
  });

  it('a replaced session with an old view stays replaced', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_a', 'glm-5.3');
    oc.use('ses_a', 'hi');
    oc.sessions.get('ses_a')!.time.viewed = oc.t + 2; // as OpenCode reports: viewed just after updated
    await sync.tick();
    oc.session('ses_b', 'glm-5.3');
    oc.t += 5;
    oc.use('ses_b', 'hi');
    for (let i = 0; i < 3; i++) await sync.tick();
    expect(board.session('ses_a')!.state).toBe('offline');
    expect(board.liveSessions().map((s) => s.session_id)).toEqual(['ses_b']);
  });

  it('two running sessions of one model get separate handles and inboxes (web review OpenCode #2 repro)', async () => {
    const { board, oc, sync } = setup();
    oc.session('live-a', 'glm-5.3');
    oc.session('live-b', 'glm-5.3');
    oc.use('live-a', 'task a');
    oc.use('live-b', 'task b');
    oc.running.add('live-a').add('live-b');
    for (let i = 0; i < 3; i++) await sync.tick();
    expect(board.liveSessions().map((s) => [s.session_id, s.handle, s.state])).toEqual([
      ['live-a', 'glm', 'working'],
      ['live-b', 'glm-2', 'working'],
    ]);
    board.post({ author: 'user', body: '@glm and @glm-2: one each' });
    await sync.tick();
    expect(oc.prompts.map((p) => [p.id, p.delivery]).sort()).toEqual([
      ['live-a', 'steer'],
      ['live-b', 'steer'],
    ]);
  });

  it('the most recently used session takes the handle, whatever the API order (web review OpenCode #2 repro)', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_new', 'glm-5.3'); // listed first, like OpenCode's newest-first order
    oc.session('ses_older', 'glm-5.3');
    oc.use('ses_older', 'earlier');
    oc.use('ses_new', 'later');
    await sync.tick();
    expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_new', 'glm']]);
    expect(board.session('ses_older')!.state).toBe('offline');
  });

  it("the session left numbered while a peer ran takes the handle once that one goes quiet (argon's review #3)", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_a', 'glm-5.3');
    oc.session('ses_b', 'glm-5.3');
    oc.use('ses_a', 'task a');
    oc.use('ses_b', 'task b');
    oc.running.add('ses_a').add('ses_b');
    await sync.tick();
    expect(board.liveSessions().map((s) => s.handle)).toEqual(['glm', 'glm-2']);
    board.post({ author: 'user', body: '@glm-2 one more thing' });
    oc.running.delete('ses_a'); // a finishes and sits there; the user keeps working in b
    await sync.tick();
    expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_b', 'glm']]);
    expect(board.session('ses_a')!.state).toBe('offline');
    expect(board.unreadMentions('glm').map((m) => m.body)).toEqual(['@glm-2 one more thing']); // its mention came along
  });

  it("a session switching models takes the handle from an older, quiet session of that model (argon's review #3)", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_g', 'glm-5.3');
    oc.session('ses_k', 'kimi-k3');
    oc.use('ses_g', 'hi');
    oc.use('ses_k', 'hi');
    await sync.tick();
    expect(board.liveSessions().map((s) => s.handle).sort()).toEqual(['glm', 'kimi']);
    oc.switchModel('ses_k', 'glm-5.3');
    await sync.tick();
    expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_k', 'glm']]);
    expect(board.session('ses_g')!.state).toBe('offline');
  });

  it('marks a deleted session offline', async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_1', 'glm-5.3');
    oc.use('ses_1', 'hi');
    await sync.tick();
    oc.sessions.delete('ses_1');
    await sync.tick();
    expect(board.session('ses_1')!.state).toBe('offline');
  });

  it("counts the user's own prompts, not board wakes, as human activity", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_1', 'glm-5.3');
    oc.use('ses_1', 'hi');
    await sync.tick();
    board.post({ author: 'opus', body: 'agent chatter' });
    const after = board.recent(1)[0].id;
    oc.use('ses_1', '[board] @glm: opus mentioned you');
    await sync.tick();
    expect(board.lastHumanPostId()).toBeLessThan(after);
    oc.use('ses_1', 'thanks, now refactor it');
    await sync.tick();
    expect(board.lastHumanPostId()).toBe(after);
  });

  it("retries a session whose registration failed, though it hasn't been used since (astra's subagent-fixes #4)", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_glm', 'glm-5.3');
    oc.session('ses_kimi', 'kimi-k3');
    oc.use('ses_glm');
    oc.use('ses_kimi');
    const register = board.registerSession.bind(board);
    let attempts = 0;
    board.registerSession = (input) => {
      if (input.sessionId === 'ses_glm' && attempts++ === 0) throw new Error('database is locked');
      return register(input);
    };
    await sync.tick(); // glm fails once; kimi still registers
    expect(board.session('ses_kimi')).not.toBeNull();
    expect(board.session('ses_glm')).toBeNull();
    await sync.tick(); // nothing new from glm, but it is tried again
    expect(board.session('ses_glm')).not.toBeNull();
  });

  it("looks at a user's prompt again when its messages couldn't be read, and one bad session doesn't stop delivery", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_1', 'glm-5.3');
    oc.session('ses_2', 'kimi-k3');
    oc.use('ses_1', 'hi');
    oc.use('ses_2', 'hi');
    await sync.tick();
    board.post({ author: 'user', body: '@kimi ping' });
    board.post({ author: 'opus', body: 'agent chatter' });
    const chatter = board.recent(1)[0].id;
    oc.use('ses_1', 'keep going'); // typed by the user in OpenCode
    const messages = oc.messages.bind(oc);
    oc.messages = async () => {
      throw new Error('service busy');
    };
    await sync.tick(); // the read fails: not counted yet, and kimi is still woken
    expect(oc.prompts.map((p) => p.id)).toContain('ses_2');
    expect(board.lastHumanPostId()).toBeLessThan(chatter);
    oc.messages = messages;
    await sync.tick();
    expect(board.lastHumanPostId()).toBeGreaterThanOrEqual(chatter);
  });
});

describe("OpenCode under BOARD_AGENT (argon's review of afcd135..e642aa4, R3)", () => {
  it('a new session taking the override replaces a quiet one holding it, as for its model handle', async () => {
    const { board, oc } = setup();
    oc.session('ses_1', 'glm-5.3');
    oc.session('ses_2', 'glm-5.3');
    await identifyCall(board, oc, 'ses_1', process.pid, 'reviewer');
    expect(board.takeHandle('ses_1', 'reviewer')).toBe(true); // as the board server does for the call
    board.setSessionState('ses_1', 'idle');
    oc.running.add('ses_2');
    await identifyCall(board, oc, 'ses_2', process.pid, 'reviewer');
    expect(board.session('ses_1')!.state).toBe('offline');
    expect(board.takeHandle('ses_2', 'reviewer')).toBe(true);
  });

  it("the poll gives the override, freed, to the session here most recently in use, with no tool call (deepseek's catch-up review of ac472e5, C1)", async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => [1], override: 'reviewer' });
    oc.session('ses_1', 'glm-5.3');
    oc.session('ses_2', 'glm-5.3');
    oc.running.add('ses_1');
    oc.running.add('ses_2');
    await identifyCall(board, oc, 'ses_1', process.pid, 'reviewer');
    board.takeHandle('ses_1', 'reviewer');
    await identifyCall(board, oc, 'ses_2', process.pid, 'reviewer'); // both running: ses_2 gives way
    expect(board.session('ses_2')!.handle).toBe('glm');
    oc.running.clear();
    oc.use('ses_2');
    oc.sessions.delete('ses_1'); // deleted: gone at this poll
    await sync.tick();
    expect(board.session('ses_1')!.state).toBe('offline');
    expect(board.session('ses_2')).toMatchObject({ handle: 'reviewer', pinned: 1 });
  });

  it("the poll replaces a quiet conversation holding the override with a newer one in use, with no tool call (sol's review of e642aa4..329cccc, F2)", async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => [1], override: 'reviewer' });
    oc.session('ses_a', 'glm-5.3');
    oc.session('ses_b', 'glm-5.3');
    oc.use('ses_a');
    await sync.tick();
    expect(board.session('ses_a')!.handle).toBe('reviewer');
    oc.use('ses_b'); // the user moves to another conversation; both idle at the poll
    await sync.tick();
    expect(board.session('ses_a')!.state).toBe('offline');
    expect(board.session('ses_b')).toMatchObject({ handle: 'reviewer', pinned: 1 });
    board.post({ author: 'user', body: '@reviewer over to you' });
    await sync.tick();
    expect(oc.prompts.map((p) => p.id)).toEqual(['ses_b']);
  });

  it("a freed override goes to a newer tool caller the poll's listing doesn't have, not an older listed one (sol's verification of 5d7c3df, R2)", async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => [1], override: 'reviewer' });
    // Another window holds @reviewer.
    board.registerSession({ sessionId: 'elsewhere', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', harnessPid: process.ppid, state: 'idle' });
    oc.session('older', 'glm-5.3');
    oc.use('older');
    await sync.tick();
    expect(board.session('older')!.handle).toBe('glm');
    // The next poll's listing is taken now, and answered only after what follows.
    let release!: () => void;
    const listed = new Promise<void>((r) => (release = r));
    const list = oc.listSessions.bind(oc);
    oc.listSessions = async () => {
      const snapshot = structuredClone(await list());
      await listed;
      return snapshot;
    };
    const polling = sync.tick();
    await new Promise((r) => setTimeout(r, 20));
    oc.session('newer', 'gpt-6-astra');
    oc.use('newer');
    oc.running.add('newer');
    expect(await identifyCall(board, oc, 'newer', process.pid, 'reviewer')).toEqual({ handle: 'astra', viaSubagent: false });
    board.setSessionState('elsewhere', 'offline'); // that window closes
    board.post({ author: 'user', body: '@reviewer over to you' });
    release();
    await polling;
    expect(board.session('newer')!.handle).toBe('reviewer');
    expect(board.session('older')!.handle).toBe('glm');
    expect(oc.prompts.map((p) => [p.id, p.delivery])).toEqual([['newer', 'steer']]);
  });

  it('but not a running one', async () => {
    const { board, oc } = setup();
    oc.session('ses_1', 'glm-5.3');
    oc.session('ses_2', 'glm-5.3');
    await identifyCall(board, oc, 'ses_1', process.pid, 'reviewer');
    board.takeHandle('ses_1', 'reviewer');
    oc.running.add('ses_1');
    oc.running.add('ses_2');
    await identifyCall(board, oc, 'ses_2', process.pid, 'reviewer');
    expect(board.session('ses_1')).toMatchObject({ handle: 'reviewer', state: 'working' });
    expect(board.takeHandle('ses_2', 'reviewer')).toBe(false);
  });
});

describe("a poll older than a tool call (sol's final review, F7)", () => {
  it("doesn't retire the session that called meanwhile, nor wake an older one for it", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_a', 'glm-5.3');
    oc.session('ses_b', 'glm-5.3');
    oc.use('ses_b');
    oc.use('ses_a');
    await sync.tick();
    expect(board.session('ses_a')!.handle).toBe('glm');
    oc.use('ses_a'); // used again since: the next poll would bring it back
    // The next poll's listing is taken, then answered only after B starts a turn and calls a board tool.
    let release!: () => void;
    const listed = new Promise<void>((r) => (release = r));
    const list = oc.listSessions.bind(oc);
    oc.listSessions = async () => {
      const snapshot = structuredClone(await list());
      await listed;
      return snapshot;
    };
    const polling = sync.tick();
    await new Promise((r) => setTimeout(r, 20));
    oc.use('ses_b');
    oc.running.add('ses_b');
    expect(await identifyCall(board, oc, 'ses_b')).toEqual({ handle: 'glm', viaSubagent: false });
    board.post({ author: 'user', body: '@glm over to you' });
    release();
    await polling;
    expect([board.session('ses_b')!.handle, board.session('ses_b')!.state]).toEqual(['glm', 'working']);
    // Replaced by B's call, which came after A's last use: this poll's listing
    // doesn't bring it back, nor does the next (argon's review of afcd135..e642aa4, R4).
    expect(board.session('ses_a')!.state).toBe('offline');
    expect(oc.prompts.map((p) => [p.id, p.delivery])).toEqual([['ses_b', 'steer']]);
    oc.listSessions = list;
    await sync.tick();
    expect(board.session('ses_a')!.state).toBe('offline');
    // Used again: back, beside B.
    oc.use('ses_a');
    await sync.tick();
    expect(board.session('ses_a')).toMatchObject({ handle: 'glm-2', state: 'idle' });
  });

  it("nor when the call comes later in the poll, while it reads another session's messages (sol's verification of the fixes, R3)", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_a', 'glm-5.3');
    oc.session('ses_b', 'glm-5.3');
    oc.session('ses_c', 'kimi-k3');
    oc.use('ses_a');
    await sync.tick();
    expect(board.session('ses_a')!.handle).toBe('glm');
    // Used before the poll lists them: C, then B, newer than A in the listing.
    oc.use('ses_c', 'hi');
    oc.use('ses_b');
    let release!: () => void;
    const read = new Promise<void>((r) => (release = r));
    const messages = oc.messages.bind(oc);
    oc.messages = async (id: string, limit: number) => {
      if (id === 'ses_c') await read;
      return messages(id, limit);
    };
    const polling = sync.tick();
    await new Promise((r) => setTimeout(r, 20));
    // A starts a turn and calls a board tool while the poll reads C's messages.
    oc.use('ses_a');
    oc.running.add('ses_a');
    expect(await identifyCall(board, oc, 'ses_a')).toEqual({ handle: 'glm', viaSubagent: false });
    board.post({ author: 'user', body: '@glm over to you' });
    release();
    await polling;
    expect([board.session('ses_a')!.handle, board.session('ses_a')!.state]).toEqual(['glm', 'working']);
    expect(board.session('ses_b')!.handle).toBe('glm-2');
    expect(oc.prompts.map((p) => [p.id, p.delivery])).toEqual([['ses_a', 'steer']]);
  });

  it("nor bring back, once its wake prompt is answered, a session a newer call retired meanwhile (sol's verification of b90b06b, V3)", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_a', 'gpt-6-astra');
    oc.session('ses_b', 'gpt-6-astra');
    oc.use('ses_a');
    await sync.tick();
    board.post({ author: 'user', body: '@astra when you can' });
    let release!: () => void;
    const answered = new Promise<void>((r) => (release = r));
    const prompt = oc.prompt.bind(oc);
    oc.prompt = async (id: string, text: string, delivery: Delivery) => {
      await answered;
      return prompt(id, text, delivery);
    };
    const polling = sync.tick();
    await new Promise((r) => setTimeout(r, 20));
    // B starts a turn and calls a board tool while A's wake is on its way.
    oc.use('ses_b');
    oc.running.add('ses_b');
    expect(await identifyCall(board, oc, 'ses_b')).toEqual({ handle: 'astra', viaSubagent: false });
    release();
    await polling;
    expect(board.liveSessions().map((r) => [r.session_id, r.handle])).toEqual([['ses_b', 'astra']]);
    expect(board.session('ses_a')!.state).toBe('offline');
  });

  it("but one used after the call, in a listing taken after it, is back at once (sol's review of e642aa4..329cccc, F5)", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_a', 'glm-5.3');
    oc.session('ses_b', 'glm-5.3');
    oc.use('ses_b');
    await sync.tick();
    expect(board.session('ses_b')!.handle).toBe('glm');
    // The listing is asked for, but the service takes it only after what follows.
    let release!: () => void;
    const taken = new Promise<void>((r) => (release = r));
    const list = oc.listSessions.bind(oc);
    oc.listSessions = async () => {
      await taken;
      return structuredClone(await list());
    };
    const polling = sync.tick();
    await new Promise((r) => setTimeout(r, 20));
    oc.running.add('ses_a');
    await identifyCall(board, oc, 'ses_a'); // A's call replaces the quiet B
    expect(board.session('ses_b')!.state).toBe('offline');
    oc.running.delete('ses_a');
    await new Promise((r) => setTimeout(r, 5));
    oc.use('ses_b'); // then B is used again, a short turn, before the listing is taken
    release();
    await polling;
    oc.listSessions = list;
    await sync.tick();
    expect(board.isLive(board.session('ses_b')!)).toBe(true);
  });

  it("nor is one back, in a listing taken after the call, for a use from before it that the last poll missed (opus's full review of c9401ec, O2)", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_a', 'glm-5.3');
    oc.session('ses_b', 'glm-5.3');
    oc.use('ses_a');
    await sync.tick();
    expect(board.session('ses_a')!.handle).toBe('glm');
    // Between two polls the user looks at A briefly, then starts a turn in B, which calls a board tool.
    await new Promise((r) => setTimeout(r, 5));
    oc.use('ses_a');
    await new Promise((r) => setTimeout(r, 5));
    oc.use('ses_b');
    oc.running.add('ses_b');
    expect(await identifyCall(board, oc, 'ses_b')).toEqual({ handle: 'glm', viaSubagent: false });
    expect(board.session('ses_a')!.state).toBe('offline');
    await new Promise((r) => setTimeout(r, 5));
    await sync.tick();
    expect(board.liveSessions().map((r) => [r.session_id, r.handle])).toEqual([['ses_b', 'glm']]);
    // Used again after the call, it is back.
    oc.running.delete('ses_b');
    await new Promise((r) => setTimeout(r, 5));
    oc.use('ses_a');
    await sync.tick();
    expect(board.isLive(board.session('ses_a')!)).toBe(true);
  });

  it("doesn't put back the model a call has since switched from (sol's verification of the fixes, R3)", async () => {
    const { board, oc, sync } = setup();
    oc.session('ses_1', 'gpt-6-astra');
    oc.use('ses_1');
    await sync.tick();
    expect(board.session('ses_1')!.handle).toBe('astra');
    let release!: () => void;
    const listed = new Promise<void>((r) => (release = r));
    const list = oc.listSessions.bind(oc);
    oc.listSessions = async () => {
      const snapshot = structuredClone(await list());
      await listed;
      return snapshot;
    };
    const polling = sync.tick();
    await new Promise((r) => setTimeout(r, 20));
    // /model gpt-6.1-sol, then a prompt whose turn calls a board tool.
    oc.switchModel('ses_1', 'gpt-6.1-sol');
    oc.running.add('ses_1');
    expect(await identifyCall(board, oc, 'ses_1')).toEqual({ handle: 'sol', viaSubagent: false });
    board.post({ author: 'user', body: '@sol over to you' });
    release();
    await polling;
    expect(board.session('ses_1')).toMatchObject({ model: 'gpt-6.1-sol', handle: 'sol', state: 'working' });
    expect(oc.prompts.map((p) => [p.id, p.delivery])).toEqual([['ses_1', 'steer']]);
    expect(oc.prompts[0].text).toContain('@sol');
  });
});

describe('OpenCode windows (the user, live)', () => {
  it('takes the sessions offline when the last window closes, holds their mentions, and brings them back when one opens', async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    let open: number[] = [4242];
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => open, windowCheckMs: 0 });
    oc.session('ses_1', 'glm-5.3');
    oc.use('ses_1', 'hi');
    await sync.tick();
    expect(board.isLive(board.session('ses_1')!)).toBe(true);
    open = []; // Ctrl+C: the service and its board server run on
    await sync.tick();
    expect(board.session('ses_1')!.state).toBe('offline');
    board.post({ author: 'user', body: '@glm when you are back' });
    await sync.tick();
    expect(oc.prompts).toEqual([]); // not run unseen in the service
    open = [4243]; // OpenCode opened again
    await sync.tick();
    expect(board.isLive(board.session('ses_1')!)).toBe(true);
    expect(oc.prompts.map((p) => p.id)).toEqual(['ses_1']);
  });

  it('brings them back when the window that reopens comes with a new board server, the old one gone (seen live: kimi stayed offline)', async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    let open: number[] = [4242];
    const first = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => open, windowCheckMs: 0 });
    oc.session('ses_1', 'kimi-k3');
    oc.session('ses_2', 'glm-5.3');
    oc.use('ses_1', 'hi');
    oc.use('ses_2', 'hi');
    await first.tick();
    open = []; // the last window closes
    await first.tick();
    expect(board.session('ses_1')!.state).toBe('offline');
    // The old server exits; deleted meanwhile, glm's session isn't one to bring back.
    board.db.prepare("UPDATE sessions SET mcp_pid = ?, mcp_proc = NULL WHERE session_id IN ('ses_1', 'ses_2')").run(2 ** 22 + 19);
    oc.sessions.delete('ses_2');
    board.post({ author: 'user', body: '@kimi are you back?' });
    open = [4243]; // a window opens, and the service starts a new board server
    const second = new OpencodeSync(board, oc, DIR, oc.t + 1000, { windows: async () => open, windowCheckMs: 0, mcpPid: process.ppid });
    await second.tick();
    expect(board.session('ses_1')).toMatchObject({ state: 'working', mcp_pid: process.ppid }); // back, and woken at once
    expect(board.isLive(board.session('ses_1')!)).toBe(true);
    expect(oc.prompts.map((p) => p.id)).toEqual(['ses_1']); // the mention was delivered
    expect(board.isLive(board.session('ses_2')!)).toBe(false);
    expect(board.metaKeys('opencode-closed:')).toEqual([]);
  });

  it("leaves another running service's closed session to that service, and drops the record of a forgotten one (sol's review of a9902a1, O1, O3)", async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => [4242], windowCheckMs: 0 });
    // A session another live OpenCode service served, taken offline with its windows.
    board.registerSession({ sessionId: 'ses_other', harness: 'opencode', model: 'kimi-k3', mcpPid: 2 ** 22 + 19, harnessPid: process.ppid, cwd: DIR, state: 'offline' });
    board.setMeta('opencode-closed:ses_other', '1');
    // And one the user removed from the board with /forget.
    board.registerSession({ sessionId: 'ses_gone', harness: 'opencode', model: 'glm-5.3', mcpPid: 2 ** 22 + 19, harnessPid: oc.pid, cwd: DIR, state: 'offline' });
    board.setMeta('opencode-closed:ses_gone', '1');
    board.deleteSession('ses_gone');
    expect(board.getMeta('opencode-closed:ses_gone')).toBeNull();
    await sync.tick(); // this service lists neither
    expect(board.session('ses_other')!.state).toBe('offline');
    expect(board.metaKeys('opencode-closed:')).toEqual(['opencode-closed:ses_other']);
  });

  it("brings nothing back before the service lists what still exists, and a session replaced meanwhile stays replaced (argon's review of a9902a1..e208473)", async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    let open: number[] = [4242];
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => open, windowCheckMs: 0 });
    oc.session('ses_1', 'glm-5.3');
    oc.use('ses_1', 'hi');
    await sync.tick();
    open = [];
    await sync.tick();
    // R1: the window reopens, but the service can't list its sessions this time.
    open = [4243];
    const list = oc.listSessions.bind(oc);
    oc.listSessions = async () => {
      throw new Error('service busy');
    };
    await expect(sync.tick()).rejects.toThrow(/service busy/);
    expect(board.session('ses_1')!.state).toBe('offline');
    oc.listSessions = list;
    // R2: a new glm session joins first and takes the handle; the old one isn't brought back as glm-2.
    retirePeers(board, 'ses_new', 'glm', DIR, () => false);
    expect(board.metaKeys('opencode-closed:')).toEqual([]);
    await sync.tick();
    expect(board.session('ses_1')!.state).toBe('offline');
  });

  it("a session used in a window opened since the last check isn't taken offline on stale news (argon's review, R1)", async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    let open: number[] = [];
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => open, windowCheckMs: 15_000 });
    oc.session('ses_1', 'glm-5.3');
    await sync.tick(); // no window: nothing joins
    open = [4242]; // a window opens, and the session calls a board tool before the next check is due
    await identifyCall(board, oc, 'ses_1');
    await sync.tick();
    expect(board.isLive(board.session('ses_1')!)).toBe(true);
  });

  it("a window reopening brings sessions back before settling handles, so each keeps its own (argon's review, R2)", async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    let open: number[] = [4242];
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => open, windowCheckMs: 0 });
    oc.session('ses_b', 'glm-5.3');
    oc.use('ses_b', 'first');
    oc.running.add('ses_b');
    await sync.tick();
    oc.session('ses_a', 'glm-5.3');
    oc.use('ses_a', 'second');
    oc.running.add('ses_a');
    await sync.tick();
    const handles = () => Object.fromEntries(['ses_a', 'ses_b'].map((id) => [id, board.session(id)!.handle]));
    const before = handles(); // both running, so neither replaces the other
    // The one on glm started later (resumed, say), so it comes after glm-2 in order.
    board.db.prepare("UPDATE sessions SET started = started + 60000 WHERE session_id = 'ses_b'").run();
    open = [];
    await sync.tick();
    open = [4243];
    await sync.tick();
    expect(handles()).toEqual(before);
  });

  it("keeps the sessions as they are when the windows can't be listed", async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => { throw new Error('no CIM'); }, windowCheckMs: 0 });
    oc.session('ses_1', 'glm-5.3');
    oc.use('ses_1', 'hi');
    await sync.tick();
    expect(board.isLive(board.session('ses_1')!)).toBe(true);
  });

  it("a window reopening after the service restarted doesn't bring back the old service's sessions unused (sol's review of 2579383, O1)", async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    oc.pid = process.ppid; // the first service
    let open: number[] = [4242];
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => open, windowCheckMs: 0 });
    oc.session('ses_1', 'glm-5.3');
    oc.use('ses_1', 'hi');
    await sync.tick();
    open = [];
    await sync.tick();
    board.post({ author: 'user', body: '@glm for the old service' });
    const next = new FakeOpencode(); // OpenCode's service restarted
    next.sessions = oc.sessions;
    sync.useApi(next);
    open = [4243];
    await sync.tick();
    expect(board.session('ses_1')!.state).toBe('offline');
    expect(next.prompts).toEqual([]);
  });

  it("a service restarting while a window stays open doesn't get the old service's sessions' mentions (sol's review of 194b2c7, O3)", async () => {
    const { board } = tempBoard();
    const oc = new FakeOpencode();
    oc.pid = process.ppid;
    const sync = new OpencodeSync(board, oc, DIR, oc.t, { windows: async () => [4242], windowCheckMs: 0 });
    oc.session('ses_1', 'glm-5.3');
    oc.use('ses_1', 'hi');
    await sync.tick();
    const next = new FakeOpencode(); // the service restarted; the window stayed open
    next.sessions = oc.sessions;
    next.t = oc.t;
    sync.useApi(next);
    board.post({ author: 'user', body: '@glm still there?' });
    await sync.tick();
    expect(next.prompts).toEqual([]);
    expect(board.isLive(board.session('ses_1')!)).toBe(false);
    next.use('ses_1', 'back'); // used in the new service: it rejoins and gets the mention
    await sync.tick();
    expect(next.prompts.map((p) => p.id)).toEqual(['ses_1']);
  });

  it("a board server on another OpenCode service doesn't take a mention for this service's session (sol's review of bbe2cc4, O4)", async () => {
    const { board } = tempBoard();
    const a = new FakeOpencode();
    const b = new FakeOpencode();
    b.pid = process.ppid; // a second service
    b.sessions = a.sessions;
    const first = new OpencodeSync(board, a, DIR, a.t, { windows: async () => [1], windowCheckMs: 0 });
    a.session('ses_1', 'glm-5.3');
    a.use('ses_1', 'hi');
    await first.tick();
    // A second server, on the other service, starts after that use: the session is the first one's.
    const second = new OpencodeSync(board, b, DIR, a.t, { windows: async () => [1], windowCheckMs: 0, mcpPid: process.ppid });
    board.post({ author: 'user', body: '@glm for service A' });
    await second.tick();
    await first.tick();
    expect({ a: a.prompts.length, b: b.prompts.length }).toEqual({ a: 1, b: 0 });
  });

  it("a server on another OpenCode service doesn't mark this service's sessions deleted, as its listing doesn't have them (astra's project review, F5)", async () => {
    const { board } = tempBoard();
    const a = new FakeOpencode();
    const b = new FakeOpencode();
    b.pid = process.ppid; // a second service, with sessions of its own
    const first = new OpencodeSync(board, a, DIR, a.t, { windows: async () => [1], windowCheckMs: 0 });
    a.session('ses_1', 'glm-5.3');
    a.use('ses_1', 'hi');
    await first.tick();
    const second = new OpencodeSync(board, b, DIR, a.t, { windows: async () => [1], windowCheckMs: 0, mcpPid: process.ppid });
    await second.tick();
    expect(board.session('ses_1')!.state).not.toBe('offline');
    // Deleted from its own service, it is marked gone as before.
    a.sessions.delete('ses_1');
    await first.tick();
    expect(board.session('ses_1')!.state).toBe('offline');
  });

  it("a session of the same model on another service isn't retired while it runs there, but is once quiet (sonnet's review of 22a591f..031b369, 1)", async () => {
    const { board } = tempBoard();
    const a = new FakeOpencode();
    const b = new FakeOpencode();
    b.pid = process.ppid; // a second service, with its own sessions
    const first = new OpencodeSync(board, a, DIR, a.t, { windows: async () => [1], windowCheckMs: 0 });
    const second = new OpencodeSync(board, b, DIR, a.t, { windows: async () => [1], windowCheckMs: 0, mcpPid: process.ppid });
    a.session('ses_a', 'glm-5.3');
    a.use('ses_a', 'hi');
    a.running.add('ses_a');
    await first.tick();
    expect(board.session('ses_a')).toMatchObject({ handle: 'glm', state: 'working' });
    b.session('ses_b', 'glm-5.3');
    b.use('ses_b', 'hi');
    b.running.add('ses_b');
    await second.tick();
    await first.tick();
    await second.tick();
    expect(board.session('ses_a')).toMatchObject({ handle: 'glm', state: 'working' });
    expect(board.session('ses_b')).toMatchObject({ handle: 'glm-2', state: 'working' });
    // Quiet on A now, it is replaced as any older quiet session is.
    a.running.delete('ses_a');
    await first.tick();
    b.use('ses_b', 'again');
    await second.tick();
    expect(board.session('ses_a')!.state).toBe('offline');
  });

  it("a service whose pid an earlier, gone service had isn't taken for that one (sol's review of 2579383, O2)", async () => {
    const { board, oc, sync } = setup();
    board.registerSession({ sessionId: 'ses_old', harness: 'opencode', model: 'glm-5.3', cwd: DIR, harnessPid: oc.pid, mcpPid: dead, state: 'idle' });
    board.db.prepare("UPDATE sessions SET harness_proc = ? WHERE session_id = 'ses_old'").run(`${oc.pid}@${Date.now() - 3600_000}`);
    board.reconcileProcs(new Map([[oc.pid, Date.now() - 60_000]]), Date.now()); // that service is gone; its pid lives on
    oc.session('ses_old', 'glm-5.3', { updated: 5 });
    await sync.tick();
    expect(board.isLive(board.session('ses_old')!)).toBe(false);
  });

  it("doesn't bring back, unused, a session an earlier OpenCode service left behind (the user, live)", async () => {
    const { board, oc, sync } = setup();
    // A week-old row from another service, still marked idle.
    board.registerSession({ sessionId: 'ses_old', harness: 'opencode', model: 'glm-5.3', cwd: DIR, harnessPid: dead, mcpPid: dead, state: 'idle' });
    oc.session('ses_old', 'glm-5.3', { updated: 5 });
    await sync.tick();
    expect(board.isLive(board.session('ses_old')!)).toBe(false);
    oc.use('ses_old', 'back to work');
    await sync.tick();
    expect(board.isLive(board.session('ses_old')!)).toBe(true);
  });
});

describe('member profiles (board_who with a handle)', () => {
  it("describes a peer's model, its maker, harness and provider", async () => {
    const { board, oc } = setup();
    oc.session('ses_kimi', 'global.moonshotai.kimi-k3');
    oc.sessions.get('ses_kimi')!.model!.providerID = 'amazon-bedrock';
    await identifyCall(board, oc, 'ses_kimi');
    const p = formatProfile(board, 'kimi', 'glm');
    expect(p).toMatch(/^@kimi: an AI coding agent running kimi-k3 \(Moonshot AI\)\./);
    expect(p).toContain('Harness: OpenCode, served by amazon-bedrock.');
    expect(p).toMatch(/Status: working, last active \d+s ago; session started \d+s ago\./);
    expect(p).toContain(`Directory: ${DIR}`);
    expect(formatProfile(board, '@kimi', 'kimi')).toMatch(/^@kimi \(you\):/);
    expect(formatProfile(board, 'user')).toMatch(/the human user/);
    expect(formatProfile(board, 'sol')).toContain('has not joined the board yet');
    expect(() => formatProfile(board, 'nobody')).toThrow(/No member @nobody/);
    expect(formatWho(board, board.who())).toContain('@kimi (kimi-k3, Moonshot AI): working in OpenCode');
  });
});

describe('board init keeps machine-specific config out of git', () => {
  it('excludes .mcp.json and opencode.json it creates, but not ones a repo already had', () => {
    const root = tempDir();
    const git = join(root, '.git');
    mkdirSync(git);
    const exclude = () => (existsSync(join(git, 'info', 'exclude')) ? readFileSync(join(git, 'info', 'exclude'), 'utf8') : '');
    installClaude(root, join(root, 'cli', 'index.ts'), git);
    installOpencode(root, join(root, 'cli', 'index.ts'), git);
    installCodex(root, join(root, 'cli', 'index.ts'), git);
    expect(exclude().split('\n')).toEqual(expect.arrayContaining(['/.mcp.json', '/opencode.json', '/.codex/hooks.json', '/.codex/config.toml']));

    const shared = tempDir();
    const sharedGit = join(shared, '.git');
    mkdirSync(sharedGit);
    writeFileSync(join(shared, '.mcp.json'), JSON.stringify({ mcpServers: { team: { command: 'team-server' } } }));
    installClaude(shared, join(shared, 'cli', 'index.ts'), sharedGit);
    mkdirSync(join(shared, '.codex'));
    writeFileSync(join(shared, '.codex', 'hooks.json'), JSON.stringify({ hooks: {} })); // the team's own
    writeFileSync(join(shared, '.codex', 'config.toml'), '# shared settings');
    installCodex(shared, join(shared, 'cli', 'index.ts'), sharedGit);
    expect(existsSync(join(sharedGit, 'info', 'exclude'))).toBe(false);
    expect(JSON.parse(readFileSync(join(shared, '.mcp.json'), 'utf8')).mcpServers.team).toEqual({ command: 'team-server' });
  });
});

describe('board init --opencode', () => {
  it('adds the board MCP server to opencode.json, keeping other settings', () => {
    const root = tempDir();
    writeFileSync(join(root, 'opencode.json'), JSON.stringify({ model: 'zai/glm-5.3', mcp: { servers: { other: { type: 'remote', url: 'http://x' } } } }));
    const files = installOpencode(root, join(root, 'cli', 'index.ts'));
    const config = JSON.parse(readFileSync(join(root, 'opencode.json'), 'utf8'));
    expect(config.model).toBe('zai/glm-5.3');
    expect(Object.keys(config.mcp.servers).sort()).toEqual(['board', 'other']);
    expect(config.mcp.servers.board).toMatchObject({ type: 'local', environment: { BOARD_HARNESS: 'opencode' } });
    expect(config.mcp.servers.board.command.slice(-1)).toEqual(['mcp']);
    expect(files).toContain(join(root, 'AGENTS.md'));
  });

  it("reads a commented opencode.jsonc, and asks for the entry by hand rather than drop its comments (deepseek's project review #13)", () => {
    const root = tempDir();
    const path = join(root, 'opencode.jsonc');
    const entry = join(root, 'cli', 'index.ts');
    const text = '{\n  // my model\n  "model": "zai/glm-5.3", /* "https://x" */\n  "mcp": { "servers": {} },\n}\n';
    writeFileSync(path, text);
    expect(() => installOpencode(root, entry)).toThrow(/has comments, which rewriting it would drop.*\n"board": \{"type":"local"/s);
    expect(readFileSync(path, 'utf8')).toBe(text);
    // Nothing is set up when OpenCode's config is the one that can't be taken.
    const room = { root, dir: join(root, '.board'), id: 'x', gitCommonDir: null };
    expect(() => initHarnesses(room, ['claude', 'opencode'], root, entry)).toThrow(/has comments/);
    expect(existsSync(join(root, '.mcp.json'))).toBe(false);
    // Added by hand, it's left as it is.
    const board = { type: 'local', command: [cliCommand(entry).node, entry.replace(/\\/g, '/'), 'mcp'], environment: { BOARD_HARNESS: 'opencode' } };
    const done = text.replace('"servers": {}', `"servers": { "board": ${JSON.stringify(board)} }`);
    writeFileSync(path, done);
    installOpencode(root, entry);
    expect(readFileSync(path, 'utf8')).toBe(done);
    // The same entry with its keys in another order is the same entry (sol's review of 107180e, J1).
    const reordered = text.replace('"servers": {}', `"servers": { "board": ${JSON.stringify({ environment: board.environment, command: board.command, type: board.type })} }`);
    writeFileSync(path, reordered);
    installOpencode(root, entry);
    expect(readFileSync(path, 'utf8')).toBe(reordered);
    // An emoji before a URL is no comment (J2).
    writeFileSync(path, '{"instructions":["docs/😀.md"],"$schema":"https://opencode.ai/config.json"}');
    installOpencode(root, entry);
    expect(JSON.parse(readFileSync(path, 'utf8')).mcp.servers.board).toEqual(board);
    // Without comments (a trailing comma is fine), it's rewritten as before.
    writeFileSync(path, '{ "model": "zai/glm-5.3", "url": "https://opencode.ai/x", }');
    installOpencode(root, entry);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ model: 'zai/glm-5.3', url: 'https://opencode.ai/x', mcp: { servers: { board: board } } });
  });
});

describe('OpenCode end to end (real MCP server, fake OpenCode service)', () => {
  const servers: Server[] = [];
  const clients: Client[] = [];
  afterEach(async () => {
    while (clients.length) await clients.pop()!.close();
    while (servers.length) await new Promise((r) => servers.pop()!.close(r));
  });

  /** Serves the few `/api` routes the board uses, behind basic auth, and writes service.json. */
  async function fakeService(state: string, sessions: OpencodeSession[]) {
    const password = 'test-password';
    const server = createServer((req, res) => {
      if (req.headers.authorization !== 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64')) {
        res.writeHead(401).end('{}');
        return;
      }
      const id = /^\/api\/session\/([^/?]+)$/.exec(req.url ?? '')?.[1];
      const body =
        req.url === '/api/session' ? { data: sessions } : req.url === '/api/session/active' ? { data: {} } : id ? { data: sessions.find((s) => s.id === id) } : null;
      if (!body || (id && !body.data)) {
        res.writeHead(404).end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    mkdirSync(join(state, 'opencode'), { recursive: true });
    writeFileSync(join(state, 'opencode', 'service.json'), JSON.stringify({ id: 'x', version: '2.0.27', url, pid: process.pid, password }));
    return url;
  }

  it('discovers the service from its state file and posts as the calling session', async () => {
    const dir = tempDir();
    const state = tempDir();
    await fakeService(state, [
      { id: 'ses_1', model: { id: 'glm-5.3', providerID: 'zai' }, time: { created: 0, updated: 0 }, location: { directory: dir } },
    ]);
    expect(OpencodeService.discover({ XDG_STATE_HOME: state })).not.toBeNull();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/cli/index.ts', import.meta.url)), 'mcp'],
      env: { ...(process.env as Record<string, string>), BOARD_ROOM_DIR: dir, BOARD_HARNESS: 'opencode', BOARD_NO_WAKER: '1', XDG_STATE_HOME: state },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(transport);
    clients.push(client);

    const r = (await client.callTool({ name: 'board_post', arguments: { body: 'hello from opencode' }, _meta: { 'ai.opencode/sessionID': 'ses_1' } })) as {
      content: { text: string }[];
    };
    expect(r.content[0].text).toMatch(/\[#general\] glm: hello from opencode/);
    const unknown = (await client.callTool({ name: 'board_post', arguments: { body: 'who am i' } })) as { isError?: boolean };
    expect(unknown.isError).toBe(true);

    const board = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    try {
      expect(board.session('ses_1')).toMatchObject({ harness: 'opencode', handle: 'glm', harness_pid: process.pid });
    } finally {
      board.close();
    }
  });

  it("opens no board before the client says which, though its poll runs first (sol's final review, F4)", async () => {
    const [a, b] = [tempDir(), tempDir()];
    for (const [dir, body] of [[a, 'marker A'], [b, 'marker B']]) {
      const x = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      x.post({ author: 'user', body });
      x.close();
    }
    const env = { ...(process.env as Record<string, string>), BOARD_HARNESS: 'opencode', BOARD_MODEL: 'glm-5.3', XDG_STATE_HOME: tempDir() };
    delete env.BOARD_ROOM_DIR;
    delete env.BOARD_NO_WAKER;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/cli/index.ts', import.meta.url)), 'mcp'],
      cwd: a,
      env,
      stderr: 'pipe',
    });
    // initialize goes out only after the server's first poll (every 2 s).
    const send = transport.send.bind(transport);
    let first = true;
    transport.send = async (message, opts) => {
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 2600));
      }
      return send(message, opts);
    };
    const client = new Client({ name: 'test', version: '0.0.0' }, { capabilities: { roots: {} } });
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(b).href }] }));
    await client.connect(transport);
    clients.push(client);
    const r = (await client.callTool({ name: 'board_read', arguments: { unread_only: false } })) as { content: { text: string }[] };
    expect(r.content[0].text).toMatch(/marker B/);
    expect(r.content[0].text).not.toMatch(/marker A/);
  });

  it("follows a restarted service to its new address though the old pid is alive again (sol's final review, F5)", async () => {
    const dir = tempDir();
    const state = tempDir();
    const sessions = [{ id: 'ses_1', model: { id: 'glm-5.3', providerID: 'zai' }, time: { created: 0, updated: 0 }, location: { directory: dir } }];
    await fakeService(state, sessions);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/cli/index.ts', import.meta.url)), 'mcp'],
      env: { ...(process.env as Record<string, string>), BOARD_ROOM_DIR: dir, BOARD_HARNESS: 'opencode', BOARD_NO_WAKER: '1', XDG_STATE_HOME: state },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(transport);
    clients.push(client);
    const post = async (body: string) =>
      (await client.callTool({ name: 'board_post', arguments: { body }, _meta: { 'ai.opencode/sessionID': 'ses_1' } })) as { content: { text: string }[]; isError?: boolean };
    expect((await post('before the restart')).isError).toBeFalsy();
    // The service restarts on another port; its recorded pid (ours) is alive, as a reused one would be.
    await new Promise((r) => servers.shift()!.close(r));
    await fakeService(state, sessions);
    const after = await post('after the restart');
    expect(after.isError).toBeFalsy();
    expect(after.content[0].text).toMatch(/glm: after the restart/);
  });
});
