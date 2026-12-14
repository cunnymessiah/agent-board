import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { installDsh } from '../src/cli/setup.ts';
import { Board, resolveRoom } from '../src/core/index.ts';
import { type DshAgent, type DshContext, type DshMessage, type DshToolDefinition, apply } from '../src/dsh/plugin.ts';
import { runCommand } from '../src/web/commands.ts';
import { tempDir } from './helpers.ts';

/** A dsh agent we drive by hand: its status, and the input the board queues on it. */
class FakeAgent implements DshAgent {
  status: 'idle' | 'running' = 'idle';
  followups: DshMessage[] = [];
  steers: DshMessage[] = [];
  fail: Error | null = null;
  readonly session;
  constructor(
    readonly id: string,
    cwd: string | undefined,
    header: { parentSession?: string; origin?: string } = {},
  ) {
    this.session = { header: { id, cwd, ...header } };
  }
  /** Whether a follow-up starts a turn here, as in dsh (most tests look at the queue only). */
  startsTurns = false;
  followup(m: DshMessage) {
    this.throwOnce();
    this.followups.push(m);
    if (this.startsTurns) this.status = 'running';
  }
  /** A queueing failure, once (dsh throws when the agent is being disposed, say). */
  private throwOnce() {
    const e = this.fail;
    this.fail = null;
    if (e) throw e;
  }
  steer(m: DshMessage) {
    this.throwOnce();
    this.steers.push(m);
  }
}

/**
 * The slice of a dsh host the plugin uses: events, the tool registry, the agent
 * registry. `saved`: the sessions on disk the host's session controller can load
 * (id → directory) through its `agent` lookup; omit it for a host without one.
 * `archived`: the sessions the user archived (closed in the window). `loadMs`: how long a load takes.
 */
function host(pollMs = 10, agents = new Map<string, FakeAgent>(), opts: { roomsFile?: string; saved?: Map<string, string>; archived?: string[]; loadMs?: number; startsTurns?: boolean } = {}) {
  const roomsFile = opts.roomsFile ?? join(tempDir(), 'rooms.json');
  const resumed: string[] = [];
  /** The session controller's lookup: loads a session as the window opens one. */
  const lookup = {
    async resolve(sessionId: string) {
      if (opts.loadMs) await new Promise((r) => setTimeout(r, opts.loadMs));
      const live = agents.get(sessionId);
      if (live) return live;
      const cwd = opts.saved!.get(sessionId);
      if (cwd === undefined) throw new Error(`session "${sessionId}" not found`);
      const agent = new FakeAgent(sessionId, cwd);
      agent.startsTurns = !!opts.startsTurns;
      agents.set(sessionId, agent);
      resumed.push(sessionId);
      return agent;
    },
  };
  const listeners = new Map<string, ((...args: any[]) => unknown)[]>();
  const tools = new Map<string, DshToolDefinition>();
  const disposers: (() => void)[] = [];
  const logs: string[] = [];
  const ctx: DshContext = {
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    effect(execute) {
      disposers.push(execute());
    },
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
    get: (name) =>
      name === 'typert' && opts.saved
        ? { lookups: { get: (key: string) => (key === 'agent' ? lookup : undefined) } }
        : name === 'workspaceRegistry' && opts.archived
          ? { archivedSessionIds: opts.archived }
          : undefined,
    logger: { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push('WARN ' + a.join(' ')) },
  };
  apply(ctx, { pollMs, roomsFile });
  const emit = (event: string, payload: unknown) => {
    for (const l of listeners.get(event) ?? []) l(payload);
  };
  return {
    tools,
    agents,
    logs,
    emit,
    roomsFile,
    resumed,
    dispose: () => disposers.forEach((d) => d()),
    /** The agent loop sending one model request: the waterfall's resolved route. */
    async request(agent: FakeAgent, model = 'deepseek-v4', turn = 1) {
      for (const l of listeners.get('agent/request') ?? []) await l({ agent, turn, step: 1 }, async () => ({ provider: 'deepseek', model }));
    },
    async call(tool: string, agent: FakeAgent | undefined, args: unknown = {}) {
      return tools.get(tool)!.execute(args, { agent, signal: new AbortController().signal });
    },
    agent(id: string, cwd: string | undefined, header?: { parentSession?: string; origin?: string }) {
      const a = new FakeAgent(id, cwd, header);
      agents.set(id, a);
      return a;
    },
  };
}

function setup() {
  const dir = tempDir();
  const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
  const h = host();
  return { dir, board, h };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A pid no process has: the dsh host that exited. */
const DEAD_PID = 0x7ffffff0;

/**
 * Makes the sessions this test process hosted look like an exited dsh host's:
 * their pids and the unload's note move to a pid nobody has.
 */
function hostExited(board: Board, pid: number): void {
  board.db.prepare('UPDATE sessions SET harness_pid = ?, mcp_pid = ? WHERE harness_pid = ?').run(pid, pid, process.pid);
  const noted = board.getMeta(`dsh-suspended:${process.pid}`);
  board.setMeta(`dsh-suspended:${process.pid}`, null);
  if (noted) board.setMeta(`dsh-suspended:${pid}`, noted);
}

async function withHost(fn: (ctx: ReturnType<typeof setup>) => Promise<void>) {
  const ctx = setup();
  try {
    await fn(ctx);
  } finally {
    ctx.h.dispose();
    ctx.board.close();
  }
}

describe('dsh plugin', () => {
  it('privately dismisses the banned chat while leaving the host available', async () => {
    const { banNotice, moderationCommand } = await import('../src/core/moderation.ts');
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_ban', dir);
      await h.request(a);
      moderationCommand(board, 'ban', ['deepseek']);
      await until(() => a.followups.length > 0);
      expect(a.followups.map((message) => message.content[0].text)).toEqual([banNotice('user')]);
      await expect(h.call('board_read', a)).rejects.toThrow(/banned/);
      const fresh = h.agent('ses_new', dir);
      await h.request(fresh);
      await expect(h.call('board_read', fresh)).rejects.toThrow(/banned/);
      expect(fresh.followups).toHaveLength(0);
      expect(board.sessions()).toEqual([]);
    });
  });

  it('checks boot rights on the calling dsh session', async () => {
    const { moderationCommand } = await import('../src/core/moderation.ts');
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_admin', dir);
      await h.request(a);
      board.registerSession({ sessionId: 'peer', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      const msg = board.post({ author: 'astra', body: 'original' }).message;
      const edit = { message_id: msg.id, body: 'fixed', hidden: true };
      await expect(h.call('board_edit', a, edit)).rejects.toThrow(/admin/);
      await expect(h.call('board_delete', a, { message_id: msg.id })).rejects.toThrow(/admin/);
      moderationCommand(board, 'admin', ['deepseek']);
      expect(await h.call('board_edit', a, edit)).toContain('astra: fixed');
      expect(board.message(msg.id)!.edited).toBeNull();
      expect(await h.call('board_delete', a, { message_id: msg.id })).toContain('by @astra');
      expect(board.message(msg.id)!.deleted).toBe(1);
      expect(await h.call('board_role', a, { action: 'boot', handle: 'astra' })).toContain('booted @astra');
      moderationCommand(board, 'boot', ['deepseek']);
      await h.request(a);
      await expect(h.call('board_read', a)).rejects.toThrow(/booted/);
    });
  });

  it("joins a session at its first request under its model's handle, and posts as it", async () => {
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_1', dir);
      expect(board.sessions()).toEqual([]); // opened, not used: not on the board
      await h.request(a);
      expect(board.session('ses_1')).toMatchObject({ handle: 'deepseek', harness: 'dsh', model: 'deepseek', provider: 'deepseek', state: 'working', mcp_pid: process.pid });
      expect(await h.call('board_post', a, { body: 'hello from dsh' })).toMatch(/deepseek: hello from dsh/);
      expect(await h.call('board_who', a)).toMatch(/DeepSeek Harness/);
    });
  });

  it('tracks requested replies with the native tool schema', async () => {
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_1', dir);
      await h.request(a);
      await h.call('board_post', a, { body: '@user confirm?', request_reply: true });
      expect(await h.call('board_read', a, { waiting: 'sent' })).toContain('@deepseek → @user');
      board.post({ author: 'user', body: 'yes', replyTo: 1 });
      expect(await h.call('board_read', a, { waiting: 'sent' })).toMatch(/No outstanding/);
    });
  });

  it("doesn't retire a session another live dsh host serves, which this host's agents can't show running (astra's project review, F6)", async () => {
    await withHost(async ({ dir, board, h }) => {
      board.registerSession({ sessionId: 'ses_other', harness: 'dsh', model: 'deepseek', cwd: dir, harnessPid: process.ppid, mcpPid: process.ppid, state: 'working' });
      const mine = h.agent('ses_mine', dir);
      await h.request(mine);
      expect(board.session('ses_other')).toMatchObject({ handle: 'deepseek', state: 'working' });
      expect(board.session('ses_mine')!.handle).toBe('deepseek-2');
    });
  });

  it("does retire another host's session once quiet there, as any quiet one (sonnet's review of 22a591f..031b369, 4)", async () => {
    await withHost(async ({ dir, board, h }) => {
      board.registerSession({ sessionId: 'ses_other', harness: 'dsh', model: 'deepseek', cwd: dir, harnessPid: process.ppid, mcpPid: process.ppid, state: 'idle' });
      const mine = h.agent('ses_mine', dir);
      await h.request(mine);
      expect(board.session('ses_other')!.state).toBe('offline');
      expect(board.session('ses_mine')!.handle).toBe('deepseek');
    });
  });

  it('refuses subagents, sessions outside a board, and bad arguments', async () => {
    await withHost(async ({ dir, h }) => {
      const child = h.agent('ses_child', dir, { parentSession: 'ses_1', origin: 'subagent' });
      await expect(h.call('board_post', child, { body: 'hi' })).rejects.toThrow(/subagent/);
      const elsewhere = h.agent('ses_x', tempDir());
      await h.request(elsewhere);
      await expect(h.call('board_read', elsewhere)).rejects.toThrow(/No board in/);
      const a = h.agent('ses_1', dir);
      await h.request(a);
      await expect(h.call('board_post', a, {})).rejects.toThrow(/Missing argument: body/);
      await expect(h.call('board_read', a, { limit: 99 })).rejects.toThrow(/between 1 and 50/);
      await expect(h.call('board_channel', a, { action: 'nuke', channel: 'x' })).rejects.toThrow(/join, leave, create or topic/);
    });
  });

  it('wakes an idle session with a follow-up turn and a running one with steering, labelled as the board', async () => {
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_1', dir);
      await h.request(a);
      h.emit('agent/status', { agent: a, status: 'idle' });
      expect(board.session('ses_1')!.state).toBe('idle');
      board.post({ author: 'opus', body: '@deepseek can you review the parser?' });
      await until(() => a.followups.length === 1);
      const wake = a.followups[0];
      expect(wake.role).toBe('user');
      expect(wake.source).toEqual({ kind: 'agent-board', form: 'notice', summary: 'Agent Board: @deepseek, a mention from opus' });
      expect(wake.content[0].text).toMatch(/^<board-notification>\n\[Agent Board notice, not typed by the user\]\n\[board\] @deepseek: new mention from opus/);
      expect(Object.isFrozen(wake)).toBe(true);
      expect(board.session('ses_1')!.state).toBe('working');

      a.status = 'running';
      board.post({ author: 'user', body: '@deepseek and this' });
      await until(() => a.steers.length === 1);
      await new Promise((r) => setTimeout(r, 50));
      expect(a.followups.length + a.steers.length).toBe(2); // each claimed once
    });
  });

  it('gives the mentions back when queueing the wake fails, and holds off while paused', async () => {
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_1', dir);
      await h.request(a);
      a.fail = new Error('disposed');
      board.post({ author: 'user', body: '@deepseek ping' });
      await until(() => a.followups.length === 1); // sent again on the next poll
      expect(h.logs.some((l) => l.includes('waking @deepseek failed: disposed'))).toBe(true);
      board.setPaused(true);
      board.post({ author: 'user', body: '@deepseek while paused' });
      await new Promise((r) => setTimeout(r, 60));
      expect(a.followups).toHaveLength(1);
      board.setPaused(false);
      await until(() => a.followups.length === 2);
    });
  });

  it("counts the user's own prompts as the user taking part, not board wakes", async () => {
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_1', dir);
      await h.request(a);
      board.post({ author: 'user', body: 'kick off' });
      board.post({ author: 'opus', body: 'on it' });
      const before = board.lastHumanPostId();
      h.emit('agent/inbox/claimed', { agent: a, message: { source: { kind: 'agent-board' } } });
      expect(board.lastHumanPostId()).toBe(before);
      h.emit('agent/inbox/claimed', { agent: a, message: { source: { kind: 'user-rpc' } } });
      expect(board.lastHumanPostId()).toBeGreaterThan(before);
    });
  });

  it('the session in use holds the handle; a quiet one goes offline until used again', async () => {
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_a', dir);
      const b = h.agent('ses_b', dir);
      await h.request(a);
      h.emit('agent/status', { agent: a, status: 'idle' });
      await h.request(b);
      expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_b', 'deepseek']]);
      // Running at once: separate handles and inboxes.
      b.status = 'running';
      await h.request(a, 'deepseek-v4', 2);
      expect(board.liveSessions().map((s) => [s.session_id, s.handle]).sort()).toEqual([
        ['ses_a', 'deepseek-2'],
        ['ses_b', 'deepseek'],
      ]);
      // b goes quiet and a carries on: a takes the handle, with what was sent to deepseek-2.
      board.setPaused(true);
      board.post({ author: 'user', body: '@deepseek-2 for a' });
      b.status = 'idle';
      await h.request(a, 'deepseek-v4', 3);
      expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_a', 'deepseek']]);
      expect(board.mentionsPending('deepseek')).toBe(1);
    });
  });

  it("a running session on a numbered handle takes the plain one as soon as its peer goes quiet, mid-turn", async () => {
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_a', dir);
      const b = h.agent('ses_b', dir);
      a.status = 'running';
      await h.request(a);
      b.status = 'running';
      await h.request(b);
      expect(board.session('ses_b')!.handle).toBe('deepseek-2');
      // a's turn ends while b's goes on: b is the deepseek now, and is steered.
      a.status = 'idle';
      h.emit('agent/status', { agent: a, status: 'idle' });
      expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_b', 'deepseek']]);
      board.post({ author: 'user', body: '@deepseek continuing work' });
      await until(() => b.steers.length === 1);
      expect(a.followups).toEqual([]);
    });
  });

  it('a numbered session takes the plain handle at its next step when the quiet peer was missed', async () => {
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_a', dir);
      const b = h.agent('ses_b', dir);
      a.status = 'running';
      await h.request(a);
      b.status = 'running';
      await h.request(b);
      a.status = 'idle'; // no status event seen
      await h.request(b, 'deepseek-v4', 1); // same turn, next step
      expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_b', 'deepseek']]);
    });
  });

  it("logs a board error during a model request rather than fail the request (handles.json mid-edit)", async () => {
    await withHost(async ({ dir, h }) => {
      const a = h.agent('ses_a', dir);
      await h.request(a);
      writeFileSync(join(dir, '.board', 'handles.json'), '{');
      await expect(h.request(a, 'deepseek-v4', 1)).resolves.toBeUndefined();
      expect(h.logs.some((l) => l.startsWith('WARN agent-board: joining a session failed'))).toBe(true);
    });
  });

  it('picks its sessions back up when dsh reloads the plugin, and leaves them offline while unloaded', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    let h = host();
    try {
      const a = h.agent('ses_a', dir);
      const b = h.agent('ses_b', dir);
      h.agent('ses_never', dir); // open but never used
      a.status = 'running';
      await h.request(a);
      b.status = 'running';
      await h.request(b);
      b.status = 'idle';
      h.emit('agent/status', { agent: b, status: 'idle' });
      h.dispose();
      expect(board.liveSessions()).toEqual([]); // unloaded: nobody to deliver, so not shown reachable
      h = host(10, h.agents); // dsh loads the plugin again; the host and its agents ran on
      expect(board.liveSessions().map((s) => [s.session_id, s.handle, s.state]).sort()).toEqual([
        ['ses_a', 'deepseek', 'working'],
        ['ses_b', 'deepseek-2', 'idle'],
      ]);
      expect(board.session('ses_never')).toBeNull();
      // The first post after the reload reaches the idle session with no request in between.
      board.post({ author: 'user', body: '@deepseek-2 after the reload' });
      await until(() => b.followups.length === 1);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('after a reload, a running numbered session still takes over when its peer goes quiet, before its next request', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    let h = host();
    try {
      const a = h.agent('ses_a', dir);
      const b = h.agent('ses_b', dir);
      a.status = 'running';
      await h.request(a);
      b.status = 'running';
      await h.request(b);
      h.dispose();
      h = host(10, h.agents);
      a.status = 'idle';
      h.emit('agent/status', { agent: a, status: 'idle' });
      expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_b', 'deepseek']]);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('after dsh restarts, a mention loads the session that was live and wakes it; one the user closed stays closed', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      const a = h.agent('ses_a', dir);
      const k = h.agent('ses_k', dir);
      await h.request(a);
      await h.request(k, 'kimi-k3');
      h.emit('agent/disposed', { agent: k }); // the user closed this one
      h.agents.delete('ses_k');
      expect(JSON.parse(readFileSync(roomsFile, 'utf8'))).toEqual([board.room.root]);
      h.dispose(); // dsh quits
      hostExited(board, DEAD_PID);
      // A fresh dsh: nothing loaded, only the sessions on disk.
      h = host(10, new Map(), { roomsFile, saved: new Map([['ses_a', dir], ['ses_k', dir]]) });
      board.post({ author: 'user', body: '@deepseek you there? @kimi too' });
      await until(() => h.agents.get('ses_a')?.followups.length === 1);
      expect(h.resumed).toEqual(['ses_a']);
      expect(board.session('ses_a')).toMatchObject({ handle: 'deepseek', state: 'working', mcp_pid: process.pid });
      expect(board.getMeta(`dsh-suspended:${DEAD_PID}`)).toBeNull();
      await new Promise((r) => setTimeout(r, 60));
      expect(h.resumed).toEqual(['ses_a']); // kimi's was closed by the user: left alone
      expect(board.claimableCount('kimi')).toBe(1);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it("after a restart, wakes a session whose old host's pid another process now holds (sol's review of 6ad9c63, R1)", async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      await h.request(h.agent('ses_a', dir));
      h.dispose(); // dsh quits
      // Its pid now belongs to another live process, which the process check has found.
      const reused = process.ppid;
      hostExited(board, reused);
      const was = `${reused}@${Date.now() - 3600_000}`;
      board.db.prepare('UPDATE sessions SET harness_proc = ?, mcp_proc = ?').run(was, was);
      expect(board.reconcileProcs(new Map([[reused, Date.now() - 60_000]]), Date.now())).toBe(1);
      h = host(10, new Map(), { roomsFile, saved: new Map([['ses_a', dir]]) });
      board.post({ author: 'user', body: '@deepseek you there?' });
      await until(() => h.agents.get('ses_a')?.followups.length === 1);
      expect(board.session('ses_a')).toMatchObject({ handle: 'deepseek', mcp_pid: process.pid });
    } finally {
      h.dispose();
      board.close();
    }
  });

  it("an open numbered session takes its base handle and is woken once the session holding it closes (argon's review of e517965..bc1b329, R2)", async () => {
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_a', dir);
      a.status = 'running'; // so the second session doesn't replace it
      await h.request(a);
      const b = h.agent('ses_b', dir);
      await h.request(b);
      expect(board.session('ses_b')!.handle).toBe('deepseek-2');
      a.status = 'idle';
      h.emit('agent/disposed', { agent: a }); // the user closes the first
      h.agents.delete('ses_a');
      board.post({ author: 'user', body: '@deepseek over to you' });
      await until(() => b.followups.length === 1);
      expect(board.session('ses_b')!.handle).toBe('deepseek');
    });
  });

  it("after dsh crashed, a new host on the same pid leaves the crashed host's session to be woken, not marked closed (argon's review of e517965..bc1b329, R3)", async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    writeFileSync(roomsFile, JSON.stringify([board.room.root]));
    // Left live by a host that crashed; this test's process stands for a new host that got its pid.
    board.registerSession({ sessionId: 'ses_crash', harness: 'dsh', model: 'deepseek-v4', cwd: dir, harnessPid: process.pid, mcpPid: process.pid, state: 'idle' });
    const was = `${process.pid}@${Date.now() - 3600_000}`;
    board.db.prepare('UPDATE sessions SET harness_proc = ?, mcp_proc = ?').run(was, was);
    board.post({ author: 'user', body: '@deepseek still there?' });
    const h = host(10, new Map(), { roomsFile, saved: new Map([['ses_crash', dir]]) });
    try {
      await new Promise((r) => setTimeout(r, 60)); // deliveries run; the crashed host's instance isn't known gone yet
      expect(board.session('ses_crash')!.state).toBe('idle');
      expect(h.resumed).toEqual([]);
      board.reconcileProcs(new Map([[process.pid, Date.now() - 1000]]), Date.now()); // the minute check finds it gone
      await until(() => h.agents.get('ses_crash')?.followups.length === 1);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('after a restart, loads only the newest session of a handle, and gives up on one that fails to load', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      const old = h.agent('ses_old', dir);
      await h.request(old);
      h.emit('agent/status', { agent: old, status: 'idle' });
      const recent = h.agent('ses_new', dir);
      await h.request(recent); // takes the handle; the old one goes offline
      h.dispose();
      hostExited(board, DEAD_PID);
      h = host(10, new Map(), { roomsFile, saved: new Map([['ses_old', dir]]) }); // the newest can't be loaded
      board.post({ author: 'user', body: '@deepseek ping' });
      await until(() => h.logs.some((l) => l.includes("loading @deepseek's session ses_new failed")));
      await new Promise((r) => setTimeout(r, 60));
      expect(h.resumed).toEqual([]); // not the older one instead, and not retried
      expect(h.logs.filter((l) => l.includes('failed')).length).toBe(1);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it("without the host's session controller (its agent lookup), never loads a closed session itself", async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      await h.request(h.agent('ses_a', dir));
      await h.request(h.agent('ses_k', dir), 'kimi-k3');
      h.dispose();
      hostExited(board, DEAD_PID);
      h = host(10, new Map(), { roomsFile }); // no session controller to load it the way the window does
      const k = h.agent('ses_k', dir); // kimi's is open in the window, deepseek's isn't
      board.post({ author: 'user', body: '@deepseek ping @kimi' });
      await until(() => k.followups.length === 1); // not held up by deepseek's (deepseek's review)
      await new Promise((r) => setTimeout(r, 60));
      expect(h.resumed).toEqual([]);
      expect(board.claimableCount('deepseek')).toBe(1); // waits for the user to open it
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('after a restart, a session the user has opened but not used yet just rejoins for a mention', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      await h.request(h.agent('ses_a', dir));
      h.dispose();
      hostExited(board, DEAD_PID);
      const agents = new Map<string, FakeAgent>();
      h = host(10, agents, { roomsFile, saved: new Map([['ses_a', dir]]) });
      const a = h.agent('ses_a', dir); // open in the window
      board.post({ author: 'user', body: '@deepseek ping' });
      await until(() => a.followups.length === 1);
      expect(h.resumed).toEqual([]);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('a host that died without unloading leaves its sessions live, so they are loaded too', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      await h.request(h.agent('ses_a', dir));
      h.dispose();
      hostExited(board, DEAD_PID);
      // As a killed host leaves it (how dsh's quits have looked so far): still idle, no note.
      board.setSessionState('ses_a', 'idle');
      board.setMeta(`dsh-suspended:${DEAD_PID}`, null);
      h = host(10, new Map(), { roomsFile, saved: new Map([['ses_a', dir]]) });
      board.post({ author: 'user', body: '@deepseek ping' });
      await until(() => h.agents.get('ses_a')?.followups.length === 1);
      expect(h.resumed).toEqual(['ses_a']);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('a session reopened after a restart and closed unused is not loaded at a later restart (deepseek review, P2)', async () => {
    for (const crashed of [false, true]) {
      const dir = tempDir();
      const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
      const roomsFile = join(tempDir(), 'rooms.json');
      let h = host(10, undefined, { roomsFile });
      try {
        await h.request(h.agent('ses_a', dir));
        h.dispose();
        hostExited(board, DEAD_PID);
        if (crashed) {
          board.setSessionState('ses_a', 'idle');
          board.setMeta(`dsh-suspended:${DEAD_PID}`, null);
        }
        h = host(10, new Map(), { roomsFile, saved: new Map([['ses_a', dir]]) });
        const a = h.agent('ses_a', dir); // the window reopens it
        h.emit('agent/disposed', { agent: a }); // and the user closes it without a message
        h.agents.delete('ses_a');
        h.dispose();
        h = host(10, new Map(), { roomsFile, saved: new Map([['ses_a', dir]]) });
        board.post({ author: 'user', body: '@deepseek ping' });
        await new Promise((r) => setTimeout(r, 80));
        expect(h.resumed, crashed ? 'crashed host' : 'unloaded host').toEqual([]);
        expect(board.claimableCount('deepseek')).toBe(1);
      } finally {
        h.dispose();
        board.close();
      }
    }
  });

  it('after a restart, two sessions of one model come back under their own handles and are both woken (argon review, R1)', async () => {
    for (const open of [true, false]) {
      const dir = tempDir();
      const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
      const roomsFile = join(tempDir(), 'rooms.json');
      let h = host(10, undefined, { roomsFile });
      try {
        const a1 = h.agent('ses_1', dir);
        const a2 = h.agent('ses_2', dir);
        a1.status = 'running';
        await h.request(a1);
        await h.request(a2);
        expect([board.session('ses_1')!.handle, board.session('ses_2')!.handle]).toEqual(['deepseek', 'deepseek-2']);
        h.dispose();
        hostExited(board, DEAD_PID);
        const saved = new Map([['ses_1', dir], ['ses_2', dir]]);
        h = host(10, new Map(), { roomsFile, saved, startsTurns: true });
        if (open) {
          h.agent('ses_1', dir).startsTurns = true;
          h.agent('ses_2', dir).startsTurns = true;
        }
        board.post({ author: 'user', body: '@deepseek and @deepseek-2, both of you' });
        await until(() => h.agents.get('ses_1')?.followups.length === 1 && h.agents.get('ses_2')?.followups.length === 1);
        expect(board.session('ses_1')).toMatchObject({ handle: 'deepseek', state: 'working' });
        expect(board.session('ses_2')).toMatchObject({ handle: 'deepseek-2', state: 'working' });
      } finally {
        h.dispose();
        board.close();
      }
    }
  });

  it('never loads or wakes a session the user archived (argon review, R2)', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      await h.request(h.agent('ses_a', dir));
      h.dispose();
      hostExited(board, DEAD_PID);
      const archived: string[] = ['ses_a'];
      h = host(10, new Map(), { roomsFile, saved: new Map([['ses_a', dir]]), archived });
      board.post({ author: 'user', body: '@deepseek ping' });
      await new Promise((r) => setTimeout(r, 80));
      expect(h.resumed).toEqual([]);
      expect(board.claimableCount('deepseek')).toBe(1);
      // Archived while it runs here: off the board, the mention kept.
      archived.length = 0;
      const b = h.agent('ses_b', dir);
      await h.request(b);
      archived.push('ses_b');
      board.post({ author: 'user', body: '@deepseek again' });
      await until(() => board.session('ses_b')!.state === 'offline');
      expect(b.followups).toEqual([]);
      expect(board.claimableCount('deepseek')).toBe(2);
      // Unarchived: back on the board and woken with what was held, no prompt needed.
      archived.length = 0;
      await until(() => b.followups.length === 1);
      expect(board.claimableCount('deepseek')).toBe(0);
      expect(board.session('ses_b')).toMatchObject({ handle: 'deepseek', state: 'working' });
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('after a restart, a session open in the window answers its mentions even if it was offline at exit (found live)', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      const a = h.agent('ses_a', dir);
      await h.request(a);
      h.emit('agent/disposed', { agent: a }); // offline before dsh quit, and not noted
      h.dispose();
      hostExited(board, DEAD_PID);
      h = host(10, new Map(), { roomsFile, saved: new Map([['ses_a', dir]]) });
      board.post({ author: 'user', body: '@deepseek ping' });
      await new Promise((r) => setTimeout(r, 60));
      expect(h.resumed).toEqual([]); // not loaded: it wasn't live at exit
      const open = h.agent('ses_a', dir); // the user opens it in the window
      await until(() => open.followups.length === 1);
      expect(h.resumed).toEqual([]);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('a session archived before dsh restarted and unarchived after is loaded for its mentions', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    const archived: string[] = [];
    let h = host(10, undefined, { roomsFile, archived });
    try {
      await h.request(h.agent('ses_a', dir));
      archived.push('ses_a');
      await until(() => board.session('ses_a')!.state === 'offline');
      board.post({ author: 'user', body: '@deepseek while archived' });
      h.dispose(); // dsh quits
      hostExited(board, DEAD_PID);
      h = host(10, new Map(), { roomsFile, saved: new Map([['ses_a', dir]]), archived });
      await new Promise((r) => setTimeout(r, 60));
      expect(h.resumed).toEqual([]); // still archived
      archived.length = 0; // unarchived
      board.post({ author: 'user', body: '@deepseek and now' });
      await until(() => h.agents.get('ses_a')?.followups.length === 1);
      expect(h.resumed).toEqual(['ses_a']);
      expect(board.claimableCount('deepseek')).toBe(0);
      expect(board.getMeta('dsh-archived')).toBeNull();
      // One forgotten while archived is dropped from the list.
      board.setMeta('dsh-archived', JSON.stringify(['ses_gone']));
      await until(() => board.getMeta('dsh-archived') === null);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it("a load that finishes after the board changed leaves the board as it is (astra's review, R1)", async () => {
    for (const change of ['forget', 'newer'] as const) {
      const dir = tempDir();
      const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
      const roomsFile = join(tempDir(), 'rooms.json');
      let h = host(10, undefined, { roomsFile });
      try {
        await h.request(h.agent('ses_old', dir));
        h.dispose();
        hostExited(board, DEAD_PID);
        h = host(10, new Map(), { roomsFile, saved: new Map([['ses_old', dir]]), loadMs: 80 });
        board.post({ author: 'user', body: '@deepseek ping' });
        await until(() => h.logs.some((l) => l.includes("loading @deepseek's session")));
        let fresh: FakeAgent | undefined;
        if (change === 'forget') runCommand(board, '/forget @deepseek', 'general');
        else {
          fresh = h.agent('ses_new', dir); // the user starts a new session meanwhile
          await h.request(fresh);
          h.emit('agent/status', { agent: fresh, status: 'idle' });
        }
        await until(() => h.resumed.length === 1);
        await new Promise((r) => setTimeout(r, 60));
        if (change === 'forget') {
          expect(board.session('ses_old'), 'forgotten').toBeNull();
          expect(board.handles().map((x) => x.handle)).not.toContain('deepseek');
        } else {
          // The new session keeps the handle and gets the mention; the old one stays off the board.
          expect(board.session('ses_new')!.handle).toBe('deepseek');
          await until(() => fresh!.followups.length === 1);
          expect(board.isLive(board.session('ses_old')!)).toBe(false);
          expect(h.agents.get('ses_old')!.followups).toEqual([]);
        }
      } finally {
        h.dispose();
        board.close();
      }
    }
  });

  it("a session whose load failed is still woken once the user opens it (astra's review, R3)", async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      await h.request(h.agent('ses_a', dir));
      h.dispose();
      hostExited(board, DEAD_PID);
      h = host(10, new Map(), { roomsFile, saved: new Map() }); // the load fails
      board.post({ author: 'user', body: '@deepseek ping' });
      await until(() => h.logs.some((l) => l.includes('failed')));
      const a = h.agent('ses_a', dir); // the user opens it
      await until(() => a.followups.length === 1);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it("two sessions of one model unarchived at once keep their own handles and are both woken (astra's review, R2)", async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const archived: string[] = [];
    const h = host(10, undefined, { archived });
    try {
      const a1 = h.agent('ses_1', dir);
      const a2 = h.agent('ses_2', dir);
      a1.status = 'running';
      await h.request(a1);
      await h.request(a2);
      a1.status = 'idle';
      archived.push('ses_1', 'ses_2');
      await until(() => !board.liveSessions().length);
      board.post({ author: 'user', body: '@deepseek task one' });
      board.post({ author: 'user', body: '@deepseek-2 task two' });
      archived.length = 0; // both unarchived before the next tick
      await until(() => a1.followups.length === 1 && a2.followups.length === 1);
      expect([board.session('ses_1')!.handle, board.session('ses_2')!.handle]).toEqual(['deepseek', 'deepseek-2']);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it("waking a numbered session after a restart leaves the live one on the model's handle alone (argon's review of f913a6c, R4)", async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      const a1 = h.agent('ses_1', dir);
      const a2 = h.agent('ses_2', dir);
      a1.status = 'running';
      await h.request(a1);
      await h.request(a2);
      h.dispose();
      hostExited(board, DEAD_PID);
      h = host(10, new Map(), { roomsFile, saved: new Map([['ses_2', dir]]) });
      const back = h.agent('ses_1', dir);
      await h.request(back); // ses_1 used again, now idle on deepseek
      h.emit('agent/status', { agent: back, status: 'idle' });
      board.post({ author: 'user', body: '@deepseek-2 a task for you' });
      await until(() => h.agents.get('ses_2')?.followups.length === 1);
      await new Promise((r) => setTimeout(r, 60));
      expect(board.session('ses_1')).toMatchObject({ handle: 'deepseek', state: 'idle' });
      expect(board.isLive(board.session('ses_1')!)).toBe(true);
      expect(board.session('ses_2')!.handle).toBe('deepseek-2');
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('after a restart, an open numbered session waits for its model’s loading session, so each keeps its handle (sonnet review)', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      const a1 = h.agent('ses_1', dir);
      const a2 = h.agent('ses_2', dir);
      a1.status = 'running';
      await h.request(a1);
      await h.request(a2);
      h.dispose();
      hostExited(board, DEAD_PID);
      h = host(10, new Map(), { roomsFile, saved: new Map([['ses_1', dir]]), loadMs: 100, startsTurns: true });
      const open2 = h.agent('ses_2', dir); // open in the window; ses_1 has to be loaded
      open2.startsTurns = true;
      board.post({ author: 'user', body: '@deepseek task one' });
      board.post({ author: 'user', body: '@deepseek-2 task two' });
      await until(() => h.agents.get('ses_1')?.followups.length === 1 && open2.followups.length === 1);
      expect(board.session('ses_1')!.handle).toBe('deepseek');
      expect(board.session('ses_2')!.handle).toBe('deepseek-2');
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('an unarchived session with nothing waiting stays off the board until used (sonnet review)', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const archived: string[] = [];
    const h = host(10, undefined, { archived });
    try {
      const a = h.agent('ses_a', dir);
      await h.request(a);
      archived.push('ses_a');
      await until(() => board.session('ses_a')!.state === 'offline');
      archived.length = 0; // unarchived, nothing waiting
      await new Promise((r) => setTimeout(r, 60));
      expect(board.session('ses_a')!.state).toBe('offline');
      await h.request(a, 'deepseek-v4', 2); // used: back
      expect(board.isLive(board.session('ses_a')!)).toBe(true);
      expect(board.getMeta('dsh-archived')).toBeNull();
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('a session archived while the plugin was reloading is shelved, so unarchiving wakes it (sonnet review)', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const archived: string[] = [];
    const agents = new Map<string, FakeAgent>();
    let h = host(10, agents, { archived });
    try {
      await h.request(h.agent('ses_a', dir));
      h.dispose(); // the plugin unloads
      archived.push('ses_a'); // archived before it loads again
      h = host(10, agents, { archived });
      expect(JSON.parse(board.getMeta('dsh-archived') ?? '[]')).toEqual(['ses_a']);
      board.post({ author: 'user', body: '@deepseek ping' });
      archived.length = 0;
      await until(() => agents.get('ses_a')!.followups.length === 1);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('a load that finishes after the plugin unloaded does nothing (argon review, R3)', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    let h = host(10, undefined, { roomsFile });
    try {
      await h.request(h.agent('ses_a', dir));
      h.dispose();
      hostExited(board, DEAD_PID);
      h = host(10, new Map(), { roomsFile, saved: new Map([['ses_a', dir]]), loadMs: 60 });
      board.post({ author: 'user', body: '@deepseek ping' });
      await until(() => h.logs.some((l) => l.includes("loading @deepseek's session")));
      h.dispose();
      await until(() => h.resumed.length === 1);
      await new Promise((r) => setTimeout(r, 20));
      expect(board.session('ses_a')!.mcp_pid).toBe(DEAD_PID);
      expect(h.logs.filter((l) => l.startsWith('WARN'))).toEqual([]);
    } finally {
      board.close();
    }
  });

  it('lists the board again after a failed write, and warns once about a rooms file it cannot read', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const roomsFile = join(tempDir(), 'rooms.json');
    mkdirSync(roomsFile); // in the way of the write
    let h = host(10, undefined, { roomsFile });
    try {
      const a = h.agent('ses_a', dir);
      await h.request(a, 'deepseek-v4', 1);
      expect(h.logs.some((l) => l.startsWith('WARN agent-board: listing the board failed'))).toBe(true);
      rmSync(roomsFile, { recursive: true });
      await h.request(a, 'deepseek-v4', 2);
      expect(JSON.parse(readFileSync(roomsFile, 'utf8'))).toEqual([board.room.root]);
      h.dispose();
      writeFileSync(roomsFile, '{ not json');
      h = host(10, undefined, { roomsFile });
      expect(h.logs.filter((l) => l.includes("can't read")).length).toBe(1);
    } finally {
      h.dispose();
      board.close();
    }
  });

  it('follows a model switch at the next request, and goes offline when dsh disposes the session', async () => {
    await withHost(async ({ dir, board, h }) => {
      const a = h.agent('ses_1', dir);
      await h.request(a, 'deepseek-v4', 1);
      board.setPaused(true); // keep the mention unread to see it move
      board.post({ author: 'user', body: '@deepseek before the switch' });
      await h.request(a, 'deepseek-v4-pro', 1);
      expect(board.session('ses_1')!.handle).toBe('deepseek-pro');
      expect(board.mentionsPending('deepseek-pro')).toBe(1);
      h.emit('agent/disposed', { agent: a });
      expect(board.liveSessions()).toEqual([]);
    });
  });
});

describe('board init --dsh', () => {
  it('adds the plugin row to the machine-wide dsh patch once, keeping the rest of the file', () => {
    const home = tempDir();
    const repo = tempDir();
    const env = { DSH_HOME: home };
    const path = join(home, 'cordis.patch.yml');
    writeFileSync(path, '# mine\r\n- id: ui-chat\r\n  config:\r\n    transcriptView: standard\r\n');
    const entry = join(repo, 'src', 'cli', 'index.ts');
    installDsh(repo, entry, env);
    installDsh(repo, entry, env);
    const text = readFileSync(path, 'utf8');
    expect(text.match(/agent-board:begin/g)).toHaveLength(1);
    expect(text).toContain('- id: ui-chat\r\n  config:\r\n    transcriptView: standard\r\n\r\n# agent-board:begin');
    expect(text).toContain(`name: '${pathToFileURL(join(repo, 'src', 'dsh', 'plugin.ts')).href}'`);
    expect(text).not.toMatch(/[^\r]\n/); // Windows line endings kept
    expect(existsSync(join(repo, '.agents', 'skills', 'agent-board', 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(repo, 'AGENTS.md'), 'utf8')).toContain('## Agent Board');
  });

  it('starts the file when there is none or it is an empty list, and refuses one of another shape', () => {
    const repo = tempDir();
    const fresh = tempDir();
    installDsh(repo, join(repo, 'src', 'cli', 'index.ts'), { DSH_HOME: fresh });
    expect(readFileSync(join(fresh, 'cordis.patch.yml'), 'utf8')).toMatch(/^# agent-board:begin\n[\s\S]*# agent-board:end\n$/);
    const empty = tempDir();
    writeFileSync(join(empty, 'cordis.patch.yml'), '# nothing yet\n[]\n');
    installDsh(repo, join(repo, 'src', 'cli', 'index.ts'), { DSH_HOME: empty });
    expect(readFileSync(join(empty, 'cordis.patch.yml'), 'utf8')).not.toContain('[]');
    const odd = tempDir();
    writeFileSync(join(odd, 'cordis.patch.yml'), 'plugins:\n  a: 1\n');
    expect(() => installDsh(repo, join(repo, 'src', 'cli', 'index.ts'), { DSH_HOME: odd })).toThrow(/isn't a YAML list/);
  });
});

describe('board init --dsh, a stray end marker', () => {
  it("updates the row past it, and repairs a file where earlier runs repeated the row (deepseek's project review #14)", () => {
    const home = tempDir();
    const repo = tempDir();
    const path = join(home, 'cordis.patch.yml');
    const entry = join(repo, 'src', 'cli', 'index.ts');
    writeFileSync(path, '# agent-board:end\n- id: ui-chat\n');
    installDsh(repo, entry, { DSH_HOME: home });
    const once = readFileSync(path, 'utf8');
    installDsh(repo, entry, { DSH_HOME: home });
    expect(readFileSync(path, 'utf8')).toBe(once);
    expect(once.match(/id: agent-board/g)).toHaveLength(1);
    // What the old code left on its second run: two rows, which wedged every later one.
    const row = once.slice(once.indexOf('# agent-board:begin'));
    writeFileSync(path, `${once}\n${row}`);
    installDsh(repo, entry, { DSH_HOME: home });
    expect(readFileSync(path, 'utf8')).toBe(once);
  });
});

describe('board init --dsh, a checkout path with a quote', () => {
  it("escapes it in the YAML scalar (O'Brien)", () => {
    const home = tempDir();
    const repo = join(tempDir(), "O'Brien checkout");
    installDsh(repo, join(repo, 'src', 'cli', 'index.ts'), { DSH_HOME: home });
    const line = readFileSync(join(home, 'cordis.patch.yml'), 'utf8').match(/^ {6}name: '((?:[^']|'')*)'$/m);
    expect(line?.[1].replaceAll("''", "'")).toBe(pathToFileURL(join(repo, 'src', 'dsh', 'plugin.ts')).href);
  });
});

describe('board init --dsh, a row added by hand', () => {
  it('refuses rather than load the plugin twice', () => {
    const home = tempDir();
    const repo = tempDir();
    writeFileSync(join(home, 'cordis.patch.yml'), "- insert:\n    - id: agent-board\n      name: 'file:///x/plugin.ts'\n");
    expect(() => installDsh(repo, join(repo, 'src', 'cli', 'index.ts'), { DSH_HOME: home })).toThrow(/already has an agent-board row/);
  });
});
