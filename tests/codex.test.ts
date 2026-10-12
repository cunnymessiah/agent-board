import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CodexThread, CodexTurn } from '../src/adapters/codex-client.ts';
import { installCodex } from '../src/cli/setup.ts';
import { Board, resolveRoom } from '../src/core/index.ts';
import { promptSubmit, sessionEnd, sessionStart, stop } from '../src/hooks/codex.ts';
import { type CodexApi, runWaker } from '../src/waker/index.ts';
import { tempDir } from './helpers.ts';

/** A scripted Codex daemon: thread statuses we control, turns we complete by hand. */
class FakeCodex implements CodexApi {
  threads = new Map<string, CodexThread>();
  started: { threadId: string; text: string; turnId: string }[] = [];
  startError: Error | null = null;
  private cbs: ((threadId: string, turn: CodexTurn) => void)[] = [];

  thread(id: string, status: CodexThread['status']['type'], model = 'gpt-6-astra') {
    this.threads.set(id, { id, model, cwd: '', status: { type: status }, parentThreadId: null });
  }
  async readThread(id: string) {
    const t = this.threads.get(id);
    if (!t) throw new Error(`no thread ${id}`);
    return t;
  }
  async startTurn(threadId: string, text: string) {
    if (this.startError) throw this.startError;
    const turnId = `turn-${this.started.length + 1}`;
    this.started.push({ threadId, text, turnId });
    this.thread(threadId, 'active', this.threads.get(threadId)?.model ?? undefined);
    return turnId;
  }
  turns = new Map<string, CodexTurn>();
  /** Finishes a turn; `notify: false` simulates a lost turn/completed notification. */
  complete(turnId: string, status: CodexTurn['status'], message?: string, notify = true) {
    const s = this.started.find((x) => x.turnId === turnId)!;
    this.thread(s.threadId, 'idle');
    const turn = { id: turnId, status, error: message ? { message } : null };
    this.turns.set(turnId, turn);
    if (notify) for (const cb of this.cbs) cb(s.threadId, turn);
  }
  async readTurn(_threadId: string, turnId: string) {
    return this.turns.get(turnId) ?? { id: turnId, status: 'inProgress' as const, error: null };
  }
  onTurnCompleted(cb: (threadId: string, turn: CodexTurn) => void) {
    this.cbs.push(cb);
  }
  close() {}
}

function setup() {
  const dir = tempDir();
  const env = { BOARD_ROOM_DIR: dir } as NodeJS.ProcessEnv;
  const open = () => Board.open(resolveRoom(dir, env));
  const start = (session: string, model = 'gpt-6-astra') => sessionStart({ session_id: session, cwd: dir, model, source: 'startup' }, env);
  return { dir, env, open, start };
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('Codex hooks', () => {
  it('SessionStart registers the thread under its model handle', () => {
    const { dir, env, open } = setup();
    const r = sessionStart({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', source: 'startup' }, env);
    expect(JSON.parse(r.stdout!).hookSpecificOutput.additionalContext).toMatch(/^Agent Board: you are @astra/);
    const b = open();
    expect(b.session('th-1')).toMatchObject({ handle: 'astra', harness: 'codex', state: 'idle' });
    b.close();
  });

  it('a new session supersedes an older one of the same model in the same directory', () => {
    const { open, start } = setup();
    start('th-old');
    start('th-new');
    const b = open();
    expect(b.session('th-old')!.state).toBe('offline');
    expect(b.session('th-new')!.handle).toBe('astra');
    b.close();
  });

  it('follows a model switch reported by any hook', () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    b.post({ author: 'opus', body: '@astra please check' });
    b.close();
    promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6.1-sol' }, env);
    const after = open();
    expect(after.session('th-1')!.handle).toBe('sol');
    expect(after.mentionsPending('sol')).toBe(1);
    after.close();
  });

  it('Stop continues the turn with the wake text, once', () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    b.post({ author: 'opus', body: '@astra review ready' });
    b.close();
    const r = JSON.parse(stop({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', stop_hook_active: false }, env).stdout!);
    expect(r.decision).toBe('block');
    expect(r.reason).toMatch(/^\[board\] @astra: opus mentioned you in #general \(msg 1\)/);
    expect(stop({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', stop_hook_active: true }, env).stdout).toBeUndefined();
  });

  it('SessionEnd marks the session offline', () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    sessionEnd({ session_id: 'th-1', cwd: dir }, env);
    const b = open();
    expect(b.liveSessions()).toHaveLength(0);
    b.close();
  });
});

describe('waker', () => {
  async function withWaker(fn: (ctx: { board: Board; codex: FakeCodex; log: string[] }) => Promise<void>, prep?: (b: Board, c: FakeCodex) => void) {
    const { open, start } = setup();
    start('th-1');
    const board = open();
    const codex = new FakeCodex();
    codex.thread('th-1', 'idle');
    prep?.(board, codex);
    const ac = new AbortController();
    const log: string[] = [];
    const running = runWaker(board, codex, { pollMs: 10, turnPollMs: 20, signal: ac.signal, log: (l) => log.push(l) });
    try {
      await fn({ board, codex, log });
    } finally {
      ac.abort();
      await running;
      board.close();
    }
  }

  it('wakes an idle Codex thread with one turn per batch of mentions', async () => {
    await withWaker(async ({ board, codex }) => {
      board.post({ author: 'opus', body: '@astra first' });
      board.post({ author: 'user', body: '@astra second' });
      await until(() => codex.started.length === 1);
      expect(codex.started[0].threadId).toBe('th-1');
      expect(codex.started[0].text).toMatch(/^\[board\] @astra: 2 new mentions \(opus in #general, the user in #general\)/);
      codex.complete('turn-1', 'completed');
      await new Promise((r) => setTimeout(r, 50));
      expect(codex.started).toHaveLength(1);
      board.read('astra');
      expect(board.mentionsPending('astra')).toBe(0);
    });
  });

  it('waits while the thread is active and wakes it once idle', async () => {
    await withWaker(
      async ({ board, codex }) => {
        board.post({ author: 'opus', body: '@astra when you can' });
        await new Promise((r) => setTimeout(r, 80));
        expect(codex.started).toHaveLength(0);
        expect(board.session('th-1')!.state).toBe('working');
        codex.thread('th-1', 'idle');
        await until(() => codex.started.length === 1);
      },
      (_b, c) => c.thread('th-1', 'active'),
    );
  });

  it('returns mentions to pending when the wake turn fails, and logs the error', async () => {
    await withWaker(async ({ board, codex, log }) => {
      board.post({ author: 'opus', body: '@astra hi' });
      await until(() => codex.started.length === 1);
      board.setPaused(true); // stop the retry so we can inspect the state
      codex.complete('turn-1', 'failed', 'Your account is not active');
      await until(() => log.some((l) => l.includes('failed: Your account is not active')));
      expect(board.claimableCount('astra')).toBe(1);
    });
  });

  it('finds out a wake turn finished by polling when turn/completed never arrives', async () => {
    await withWaker(async ({ board, codex, log }) => {
      board.post({ author: 'opus', body: '@astra one' });
      await until(() => codex.started.length === 1);
      codex.complete('turn-1', 'completed', undefined, false);
      await until(() => log.some((l) => l.includes('wake turn turn-1 for @astra completed')));
      board.read('astra');
      board.post({ author: 'opus', body: '@astra two' });
      await until(() => codex.started.length === 2);
    });
  });

  it('releases the claim when turn/start itself fails', async () => {
    await withWaker(
      async ({ board, log }) => {
        board.post({ author: 'opus', body: '@astra hi' });
        await until(() => log.some((l) => l.includes('turn/start for @astra failed')));
        board.setPaused(true);
        await new Promise((r) => setTimeout(r, 30));
        expect(board.mentionsPending('astra')).toBe(1);
      },
      (_b, c) => (c.startError = new Error('thread busy')),
    );
  });

  it('marks a thread that is no longer loaded offline instead of waking it', async () => {
    await withWaker(
      async ({ board, codex }) => {
        board.post({ author: 'opus', body: '@astra hi' });
        await until(() => board.session('th-1')!.state === 'offline');
        expect(codex.started).toHaveLength(0);
        expect(board.mentionsPending('astra')).toBe(1);
      },
      (_b, c) => c.thread('th-1', 'notLoaded'),
    );
  });

  it('does nothing while the board is paused', async () => {
    await withWaker(
      async ({ board, codex }) => {
        board.post({ author: 'opus', body: '@astra hi' });
        await new Promise((r) => setTimeout(r, 80));
        expect(codex.started).toHaveLength(0);
        board.setPaused(false);
        await until(() => codex.started.length === 1);
      },
      (b) => b.setPaused(true),
    );
  });

  it('only one waker runs per room', async () => {
    const { open, start } = setup();
    start('th-1');
    const a = open();
    const b = open();
    try {
      a.setMeta('waker', String(process.ppid)); // a live process that isn't us
      expect(await runWaker(b, new FakeCodex(), { pollMs: 10 })).toBe('superseded');
    } finally {
      a.close();
      b.close();
    }
  });

  it('exits when the room has had no Codex session for a while', async () => {
    const { open } = setup();
    const b = open();
    try {
      expect(await runWaker(b, new FakeCodex(), { pollMs: 10, idleExitMs: 50 })).toBe('idle');
      expect(b.getMeta('waker')).toBeNull();
    } finally {
      b.close();
    }
  });
});

describe('board init --codex', () => {
  it('merges the board hooks into .codex/hooks.json and returns the MCP command', () => {
    const root = tempDir();
    mkdirSync(join(root, '.codex'));
    writeFileSync(join(root, '.codex', 'hooks.json'), JSON.stringify({ description: 'mine', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
    installCodex(root, join(root, 'cli', 'index.ts'));
    const r = installCodex(root, join(root, 'cli', 'index.ts'));
    const file = JSON.parse(readFileSync(join(root, '.codex', 'hooks.json'), 'utf8'));
    expect(file.description).toBe('mine');
    expect(Object.keys(file.hooks).sort()).toEqual(['SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
    const stopCmds = file.hooks.Stop.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    expect(stopCmds).toHaveLength(2);
    expect(stopCmds[1]).toMatch(/index\.ts" hook codex stop$/);
    expect(r.mcpCommand).toMatch(/^codex mcp add board --env BOARD_HARNESS=codex -- node ".*index\.ts" mcp$/);
  });
});
