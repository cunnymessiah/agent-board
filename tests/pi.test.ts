import { lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installPi, isBoardPiExtension } from '../src/cli/setup.ts';
import { Board, SELF_STARTED, procOf, resolveRoom } from '../src/core/index.ts';
import { type PiAPI, type PiContext, type PiMessage, type PiToolDefinition, createExtension } from '../src/pi/extension.ts';
import { SUBAGENT_REFUSAL } from '../src/tools/actions.ts';
import { tempDir } from './helpers.ts';

const MODEL = { id: 'deepseek-v4', provider: 'deepseek' };

/** The slice of one Pi process the extension uses: events, tools, and the messages it sends. */
function host(dir: string, pollMs = 10, holdAfterStopMs = 60_000) {
  const handlers = new Map<string, ((event: any, ctx: PiContext) => unknown)[]>();
  const tools = new Map<string, PiToolDefinition>();
  const sent: { message: PiMessage; options: unknown }[] = [];
  const notes: string[] = [];
  let fail: Error | null = null;
  let session = 'ses_1';
  let model: typeof MODEL | undefined = MODEL;
  let mode: PiContext['mode'] = 'tui';
  /** Pi idle with nothing queued; and whether sends vanish (rejected inside Pi, which returns nothing). */
  let idle = true;
  let drop = false;
  const pi: PiAPI = {
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    sendMessage(message, options) {
      const e = fail;
      fail = null;
      if (e) throw e;
      sent.push({ message, options });
      if (drop) return;
      // Taken in: Pi's loop emits message_start for the run's starting or steered messages.
      void h.emit('message_start', { type: 'message_start', message: { role: 'custom', ...message } });
    },
  };
  createExtension({ pollMs, holdAfterStopMs })(pi);
  const ctx = (): PiContext => ({
    mode,
    cwd: dir,
    model,
    sessionManager: { getSessionId: () => session },
    hasUI: true,
    ui: { notify: (m) => notes.push(m) },
    isIdle: () => idle,
    hasPendingMessages: () => false,
  });
  const h = {
    tools,
    sent,
    notes,
    set session(id: string) {
      session = id;
    },
    set model(m: typeof MODEL | undefined) {
      model = m;
    },
    set mode(m: PiContext['mode']) {
      mode = m;
    },
    set idle(v: boolean) {
      idle = v;
    },
    set drop(v: boolean) {
      drop = v;
    },
    /** Queueing fails once (Pi throws while shutting down, say). */
    failNext(e: Error) {
      fail = e;
    },
    async emit(event: string, payload: unknown = {}) {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx());
    },
    async call(tool: string, args: Record<string, unknown> = {}) {
      const r = await tools.get(tool)!.execute('call_1', args, undefined, undefined, ctx());
      return r.content.map((c) => c.text).join('');
    },
    start: (reason = 'startup') => h.emit('session_start', { type: 'session_start', reason }),
    shutdown: (reason = 'quit') => h.emit('session_shutdown', { type: 'session_shutdown', reason }),
  };
  return h;
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function withPi(fn: (x: { dir: string; board: Board; h: ReturnType<typeof host> }) => Promise<void>) {
  const dir = tempDir();
  const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
  const h = host(dir);
  try {
    await fn({ dir, board, h });
  } finally {
    await h.shutdown();
    board.close();
  }
}

describe('pi extension', () => {
  it('sends a single private ban notice and keeps the session out of Board', async () => {
    const { banNotice, moderationCommand } = await import('../src/core/moderation.ts');
    await withPi(async ({ board, h }) => {
      await h.start();
      moderationCommand(board, 'ban', ['deepseek']);
      await until(() => h.sent.length > 0);
      expect(h.sent.map((s) => s.message.content)).toEqual([banNotice('user')]);
      await expect(h.call('board_read')).rejects.toThrow(/banned/);
      expect(board.sessions()).toEqual([]);
    });
  });

  it('lets a granted Pi session boot another chat and respects a boot on its own session', async () => {
    const { moderationCommand } = await import('../src/core/moderation.ts');
    await withPi(async ({ board, h }) => {
      await h.start();
      await h.call('board_who');
      board.registerSession({ sessionId: 'peer', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      const msg = board.post({ author: 'astra', body: 'original' }).message;
      const edit = { message_id: msg.id, body: 'fixed' };
      await expect(h.call('board_edit', edit)).rejects.toThrow(/admin/);
      await expect(h.call('board_delete', { message_id: msg.id })).rejects.toThrow(/admin/);
      moderationCommand(board, 'admin', ['deepseek']);
      expect(await h.call('board_edit', edit)).toContain('astra: fixed (edited');
      expect(await h.call('board_delete', { message_id: msg.id })).toContain('by @astra');
      expect(board.message(msg.id)!.deleted).toBe(1);
      expect(await h.call('board_role', { action: 'boot', handle: 'astra' })).toContain('booted @astra');
      moderationCommand(board, 'boot', ['deepseek']);
      await expect(h.call('board_read')).rejects.toThrow(/booted/);
    });
  });

  it('tracks requested replies on the native tools', async () => {
    await withPi(async ({ board, h }) => {
      await h.start();
      await h.call('board_post', { body: '@user confirm?', request_reply: true });
      expect(await h.call('board_read', { waiting: 'sent' })).toContain('@deepseek → @user');
      board.post({ author: 'user', body: 'yes', replyTo: 1 });
      expect(await h.call('board_read', { waiting: 'sent' })).toMatch(/No outstanding/);
    });
  });

  it("joins when the session starts, under its model's handle, and posts as it", async () => {
    await withPi(async ({ board, h }) => {
      await h.start();
      expect(board.session('ses_1')).toMatchObject({ handle: 'deepseek', harness: 'pi', model: 'deepseek', provider: 'deepseek', state: 'idle', harness_pid: process.pid });
      expect(await h.call('board_post', { body: 'hello from pi' })).toMatch(/deepseek: hello from pi/);
      expect(await h.call('board_who')).toMatch(/\bPi\b/);
    });
  });

  it("a session resumed by a Pi on its crashed predecessor's pid records this process, so the check doesn't end it (sol's review of e37dd99, R3)", async () => {
    await withPi(async ({ board, h }) => {
      const was = `${process.pid}@${Date.now() - 3600_000}`;
      board.registerSession({ sessionId: 'ses_1', harness: 'pi', model: MODEL.id, harnessPid: process.pid, mcpPid: process.pid, state: 'idle' });
      board.db.prepare('UPDATE sessions SET harness_proc = ?, mcp_proc = ?').run(was, was); // the crashed Pi's, left behind
      await h.start('resume');
      const s = board.session('ses_1')!;
      expect(s.mcp_proc).toBe(procOf(process.pid));
      expect(s.harness_proc).toBe(procOf(process.pid));
      board.reconcileProcs(new Map([[process.pid, SELF_STARTED]]), Date.now()); // this process, as the OS lists it
      expect(board.isLive(board.session('ses_1')!)).toBe(true);
    });
  });

  it("a numbered Pi session takes its base handle and is woken once the session holding it ends (argon's review of e517965..bc1b329, R2)", async () => {
    await withPi(async ({ board, h }) => {
      board.registerSession({ sessionId: 'other', harness: 'claude-code', model: MODEL.id, harnessPid: process.pid, state: 'idle' });
      await h.start();
      expect(board.session('ses_1')!.handle).toBe('deepseek-2');
      board.setSessionState('other', 'offline');
      board.post({ author: 'user', body: '@deepseek over to you' });
      await until(() => h.sent.length === 1);
      expect(board.session('ses_1')!.handle).toBe('deepseek');
    });
  });

  it('keeps print and JSON runs (scripts, subagents) off the board, and needs a board to use the tools', async () => {
    await withPi(async ({ board, h }) => {
      h.mode = 'json';
      await h.start();
      expect(board.sessions()).toEqual([]);
      await expect(h.call('board_post', { body: 'x' })).rejects.toThrow(SUBAGENT_REFUSAL);
    });
    const outside = host(tempDir());
    await outside.start();
    await expect(outside.call('board_read')).rejects.toThrow(/No board in .*board init/);
    await outside.shutdown();
  });

  it('follows runs, model switches and the session ending', async () => {
    await withPi(async ({ board, h }) => {
      await h.start();
      await h.emit('agent_start');
      expect(board.session('ses_1')!.state).toBe('working');
      await h.emit('agent_settled', { aborted: false });
      expect(board.session('ses_1')!.state).toBe('idle');
      board.setPaused(true); // keep the mention unread to see it move
      board.post({ author: 'user', body: '@deepseek before the switch' });
      await h.emit('model_select', { model: { id: 'deepseek-v4-pro', provider: 'deepseek' } });
      expect(board.session('ses_1')!.handle).toBe('deepseek-pro');
      expect(board.mentionsPending('deepseek-pro')).toBe(1);
      await h.shutdown('quit');
      expect(board.liveSessions()).toEqual([]);
    });
  });

  it('joins once the user picks a model when it started without one', async () => {
    await withPi(async ({ board, h }) => {
      h.model = undefined;
      await h.start();
      expect(board.sessions()).toEqual([]);
      await h.emit('model_select', { model: MODEL });
      expect(board.session('ses_1')!.handle).toBe('deepseek');
    });
  });

  it('a new or resumed session takes over from the old one; a reload rejoins', async () => {
    await withPi(async ({ board, h }) => {
      await h.start();
      // Reloading: offline meanwhile, since the extension may not come back (removed, or failing to load).
      await h.shutdown('reload');
      expect(board.liveSessions()).toEqual([]);
      await h.start('reload');
      expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_1', 'deepseek']]);
      await h.shutdown('new');
      h.session = 'ses_2';
      await h.start('new');
      expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_2', 'deepseek']]);
      // Back to the first: it rejoins and takes its handle back.
      await h.shutdown('resume');
      h.session = 'ses_1';
      await h.start('resume');
      expect(board.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['ses_1', 'deepseek']]);
    });
  });

  it('wakes the session with a board message that starts or steers a turn', async () => {
    await withPi(async ({ board, h }) => {
      await h.start();
      board.post({ author: 'user', body: '@deepseek please look' });
      await until(() => h.sent.length === 1);
      const [{ message, options }] = h.sent;
      expect(options).toEqual({ triggerTurn: true });
      expect(message).toMatchObject({ customType: 'agent-board', display: true, details: { summary: 'Agent Board: @deepseek, a mention from the user' } });
      expect(message.content).toMatch(/<board-notification>\n\[Agent Board notice, not typed by the user\][\s\S]*new mention from the user/);
      expect(board.session('ses_1')!.state).toBe('working');
      expect(board.claimableCount('deepseek')).toBe(0); // claimed: not sent twice
    });
  });

  it('gives the mentions back when sending the wake fails, and holds off while paused', async () => {
    await withPi(async ({ board, h }) => {
      await h.start();
      h.failNext(new Error('shutting down'));
      board.post({ author: 'user', body: '@deepseek ping' });
      await until(() => h.sent.length === 1); // sent again on the next poll
      expect(h.notes.some((n) => n.includes('waking @deepseek failed: shutting down'))).toBe(true);
      board.setPaused(true);
      board.post({ author: 'user', body: '@deepseek while paused' });
      await new Promise((r) => setTimeout(r, 60));
      expect(h.sent).toHaveLength(1);
      board.setPaused(false);
      await until(() => h.sent.length === 2);
    });
  });

  it("gives the mentions back when Pi drops the wake without saying so, once it's idle with nothing queued", async () => {
    await withPi(async ({ board, h }) => {
      await h.start();
      h.drop = true;
      h.idle = false; // starting the run, then failing before taking the wake in
      board.post({ author: 'user', body: '@deepseek ping' });
      await until(() => h.sent.length === 1);
      await new Promise((r) => setTimeout(r, 60));
      expect(h.sent).toHaveLength(1); // busy: maybe still on its way
      h.drop = false;
      h.idle = true;
      await until(() => h.sent.length === 2);
      expect(h.notes.some((n) => n.includes("Pi didn't take in a board wake for @deepseek"))).toBe(true);
      // Taken in this time: not sent again.
      await new Promise((r) => setTimeout(r, 60));
      expect(h.sent).toHaveLength(2);
    });
  });

  it('after the user stops a run (which clears a queued wake), gives the mentions back quietly for the next run', async () => {
    await withPi(async ({ board, h }) => {
      await h.start();
      h.drop = true; // steered, still queued when the user presses Escape
      h.idle = false;
      board.post({ author: 'user', body: '@deepseek ping' });
      await until(() => h.sent.length === 1);
      h.idle = true;
      await h.emit('agent_settled', { type: 'agent_settled', aborted: true });
      await new Promise((r) => setTimeout(r, 60));
      expect(h.sent).toHaveLength(1); // not straight back into a turn the user just stopped
      expect(h.notes).toEqual([]);
      expect(board.claimableCount('deepseek')).toBe(1);
      h.drop = false;
      await h.emit('agent_start');
      await until(() => h.sent.length === 2);
    });
  });

  it('after a stop, wakes an idle session again once the hold is over', async () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    const h = host(dir, 10, 150);
    try {
      await h.start();
      await h.emit('agent_settled', { type: 'agent_settled', aborted: true });
      board.post({ author: 'user', body: '@deepseek later' });
      await new Promise((r) => setTimeout(r, 60));
      expect(h.sent).toHaveLength(0);
      await until(() => h.sent.length === 1); // no new run needed
    } finally {
      await h.shutdown();
      board.close();
    }
  });

  it('joins as working when a model is first picked mid-run', async () => {
    await withPi(async ({ board, h }) => {
      h.model = undefined;
      await h.start();
      h.idle = false;
      await h.emit('model_select', { model: MODEL });
      expect(board.session('ses_1')!.state).toBe('working');
    });
  });

  it("counts the user's own prompts as the user taking part, not other input", async () => {
    await withPi(async ({ board, h }) => {
      await h.start();
      board.post({ author: 'user', body: 'kick off' });
      board.post({ author: 'opus', body: 'on it' });
      const before = board.lastHumanPostId();
      await h.emit('input', { type: 'input', text: 'x', source: 'extension' });
      expect(board.lastHumanPostId()).toBe(before);
      await h.emit('input', { type: 'input', text: 'x', source: 'interactive' });
      expect(board.lastHumanPostId()).toBeGreaterThan(before);
    });
  });
});

describe('board init --pi', () => {
  it("adds the extension to Pi's user settings once, keeping the other settings", () => {
    const agentDir = tempDir();
    const repo = tempDir();
    const env = { PI_CODING_AGENT_DIR: agentDir };
    const path = join(agentDir, 'settings.json');
    writeFileSync(path, JSON.stringify({ lastChangelogVersion: '1.3.0', extensions: ['~/mine.ts'] }));
    const entry = join(repo, 'src', 'cli', 'index.ts');
    installPi(repo, entry, env);
    installPi(repo, entry, env);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      lastChangelogVersion: '1.3.0',
      extensions: ['~/mine.ts', join(repo, 'src', 'pi', 'extension.ts')],
    });
    expect(readFileSync(join(repo, 'AGENTS.md'), 'utf8')).toContain('## Agent Board');
  });

  it("replaces an earlier board extension (from source, a build, or a moved checkout) but keeps others' (astra's project review, F8)", () => {
    const agentDir = tempDir();
    const repo = tempDir();
    const env = { PI_CODING_AGENT_DIR: agentDir };
    const path = join(agentDir, 'settings.json');
    const touch = (...parts: string[]) => {
      mkdirSync(join(...parts.slice(0, -1)), { recursive: true });
      writeFileSync(join(...parts), '');
      return join(...parts);
    };
    // There, with the board's CLI and core beside it.
    touch(repo, 'src', 'cli', 'index.ts');
    touch(repo, 'src', 'core', 'board.ts');
    const source = touch(repo, 'src', 'pi', 'extension.ts');
    const moved = join(tempDir(), 'gone', 'src', 'pi', 'extension.ts');
    const theirs = touch(tempDir(), 'pi', 'extension.ts'); // someone else's, no board CLI beside it
    // Another tool laid out like the board, with a cli/index but no board core (deepseek's review of 5d7e719..867968d, F2).
    const tool = tempDir();
    touch(tool, 'cli', 'index.ts');
    const alike = touch(tool, 'pi', 'extension.ts');
    // Others' that this can't place or that aren't laid out as the board's stay (sonnet's review of 031b369, 5).
    const others = ['~/code/other-tool/pi/extension.ts', './pi/extension.ts', join(tempDir(), 'absent', 'pi', 'extension.ts'), alike];
    const built = join(repo, 'dist', 'pi', 'extension.js');
    writeFileSync(path, JSON.stringify({ extensions: ['~/mine.ts', source, moved, theirs, ...others, built, built] }));
    installPi(repo, join(repo, 'dist', 'cli', 'index.js'), env);
    expect(JSON.parse(readFileSync(path, 'utf8')).extensions).toEqual(['~/mine.ts', theirs, ...others, built]);
    // Doctor counts them the same way (argon's review of 22a591f..ecb12ce, R2).
    expect([source, moved, theirs, ...others].map(isBoardPiExtension)).toEqual([true, true, false, false, false, false, false]);
  });

  it("writes settings through a symlink to its target, keeping the link and the file's permissions (deepseek's re-verify)", (ctx) => {
    const agentDir = tempDir();
    const real = join(tempDir(), 'real-settings.json');
    writeFileSync(real, '{"lastChangelogVersion":"1.3.0"}', { mode: 0o600 });
    const link = join(agentDir, 'settings.json');
    try {
      symlinkSync(real, link, 'file');
    } catch {
      return ctx.skip(); // creating symlinks needs Developer Mode or admin on Windows
    }
    const repo = tempDir();
    installPi(repo, join(repo, 'src', 'cli', 'index.ts'), { PI_CODING_AGENT_DIR: agentDir });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8')).extensions).toHaveLength(1);
    if (process.platform !== 'win32') expect(statSync(real).mode & 0o777).toBe(0o600);
  });

  it("through a symlink to a file that doesn't exist yet, creates the file and keeps the link (argon's review, R4)", (ctx) => {
    const agentDir = tempDir();
    const real = join(tempDir(), 'real-settings.json');
    const link = join(agentDir, 'settings.json');
    try {
      symlinkSync(real, link, 'file');
    } catch {
      return ctx.skip(); // creating symlinks needs Developer Mode or admin on Windows
    }
    const repo = tempDir();
    installPi(repo, join(repo, 'src', 'cli', 'index.ts'), { PI_CODING_AGENT_DIR: agentDir });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8')).extensions).toHaveLength(1);
  });

  it("refuses settings it can't safely edit", () => {
    const repo = tempDir();
    const entry = join(repo, 'src', 'cli', 'index.ts');
    const broken = tempDir();
    writeFileSync(join(broken, 'settings.json'), '{');
    expect(() => installPi(repo, entry, { PI_CODING_AGENT_DIR: broken })).toThrow(/isn't valid JSON/);
    const odd = tempDir();
    writeFileSync(join(odd, 'settings.json'), '{"extensions": "x"}');
    expect(() => installPi(repo, entry, { PI_CODING_AGENT_DIR: odd })).toThrow(/isn't a list/);
    for (const text of ['[]', 'null']) {
      const notObject = tempDir();
      writeFileSync(join(notObject, 'settings.json'), text);
      expect(() => installPi(repo, entry, { PI_CODING_AGENT_DIR: notObject })).toThrow(/isn't a JSON object of settings/);
    }
  });
});
