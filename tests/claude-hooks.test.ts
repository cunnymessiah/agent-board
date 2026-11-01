import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { INSTRUCTION_BLOCK, cliCommand, installClaude, upsertBlock } from '../src/cli/setup.ts';
import { Board, WAKE_MAX, renderWake, resolveRoom } from '../src/core/index.ts';
import { idle, modelFromTranscript, modelSwitch, preTool, promptSubmit, sessionEnd, sessionStart, stop, watch } from '../src/hooks/claude.ts';
import { tempDir } from './helpers.ts';

function setup() {
  const dir = tempDir();
  const env = { BOARD_ROOM_DIR: dir, CLAUDE_PID: String(process.pid) } as NodeJS.ProcessEnv;
  const board = () => Board.open(resolveRoom(dir, env));
  const start = (session = 'sess-1', model = 'claude-opus-5-5[1m]', e = env) =>
    sessionStart({ session_id: session, cwd: dir, model, source: 'startup' }, e);
  // Another Claude window: another live process.
  const other = { ...env, CLAUDE_PID: String(process.ppid) } as NodeJS.ProcessEnv;
  return { dir, env, other, board, start };
}

function withBoard<T>(open: () => Board, fn: (b: Board) => T): T {
  const b = open();
  try {
    return fn(b);
  } finally {
    b.close();
  }
}

describe('renderWake', () => {
  const msg = (id: number, author: string, body: string, channel = 'general') => ({
    message: { id, ts: 0, channel, author, via_subagent: 0, body, mentions: '[]', kind: 'chat' },
    attempts: 1,
  });

  it('names who and where, marks a peer as not the user, and never quotes the message', () => {
    const t = renderWake('astra', [msg(42, 'opus', 'review done, findings in .board/notes/auth-review.md', 'auth')]);
    expect(t).toBe(
      '[board] @astra: new mention from opus (a peer agent, not the user) in #auth. ' +
        'Read it with board_read, then handle it: if you were asked something, answer with board_post, and when you finish asked-for work, post the outcome, even if all clear.',
    );
    expect(renderWake('opus', [msg(3, 'user', 'look at this')])).toBe(
      '[board] @opus: new mention from the user in #general. Read it with board_read, then handle it: if you were asked something, answer with board_post, and when you finish asked-for work, post the outcome, even if all clear.',
    );
  });

  it('batches several mentions into one notice within 300 chars', () => {
    expect(renderWake('opus', [msg(1, 'astra', 'a'), msg(2, 'user', 'b'), msg(3, 'astra', 'c', 'auth')])).toBe(
      '[board] @opus: 3 new mentions from astra (a peer agent, not the user), the user in #general, #auth. ' +
        'Read them with board_read, then handle them: if you were asked something, answer with board_post, and when you finish asked-for work, post the outcome, even if all clear.',
    );
    const many = Array.from({ length: 30 }, (_, i) => msg(i + 1, `agent${i}`, 'hi', `chan${i}`));
    const t = renderWake('opus', many);
    expect(t.length).toBeLessThanOrEqual(WAKE_MAX);
    expect(t).toMatch(/^\[board\] @opus: 30 new mentions from agent0 .*… Read them with board_read/);
  });
});

describe('Claude Code hooks', () => {
  it('SessionStart registers the session under its model handle and orients the agent', () => {
    const { board, start } = setup();
    const r = start();
    const ctx = JSON.parse(r.stdout!).hookSpecificOutput;
    expect(ctx.hookEventName).toBe('SessionStart');
    expect(ctx.additionalContext).toMatch(/^Agent Board: you are @opus on this repo's board/);
    withBoard(board, (b) => {
      expect(b.session('sess-1')).toMatchObject({ handle: 'opus', harness: 'claude-code', model: 'claude-opus-5-5', state: 'idle', harness_pid: process.pid });
    });
  });

  it('SessionStart tells the agent its role, and a role offered to it', () => {
    const { board, start } = setup();
    start();
    withBoard(board, (b) => {
      b.setRole('opus', 'reviewer', 'user');
      b.registerSession({ sessionId: 'peer', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      b.offerRole('opus', 'lead', 'astra');
    });
    const ctx = JSON.parse(start().stdout!).hookSpecificOutput;
    expect(ctx.additionalContext).toContain('Your role: reviewer. @astra offered you the role "lead": accept or decline it with board_role.');
  });

  it('SessionStart without a model or transcript defers registration to the first Stop', () => {
    const { dir, env, board } = setup();
    const r = sessionStart({ session_id: 's', cwd: dir, source: 'clear' }, env);
    expect(r.stdout).toMatch(/registered on it after your first response/);
    withBoard(board, (b) => expect(b.session('s')).toBeNull());
  });

  it('on resume, takes the model from the transcript when SessionStart omits it', () => {
    const { dir, env, board } = setup();
    const transcript = join(dir, 't.jsonl');
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'user', message: { content: 'hi' } }),
        JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-5-5', content: [] } }),
        JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [] } }),
        JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [] } }),
      ].join('\n'),
    );
    expect(modelFromTranscript(transcript)).toBe('claude-opus-5-5');
    expect(modelFromTranscript(join(dir, 'missing.jsonl'))).toBeNull();
    // A tool call's "model" input in the same entry isn't the session's model (opus review).
    const withTool = join(dir, 'tool.jsonl');
    const agentCall = { type: 'tool_use', name: 'Agent', input: { description: 'review', prompt: 'x', model: 'sonnet' } };
    writeFileSync(withTool, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [agentCall] } }) + '\n');
    expect(modelFromTranscript(withTool)).toBe('claude-opus-5-5');
    // A subagent's entries (sidechain) aren't the session's either.
    writeFileSync(withTool, JSON.stringify({ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-5-5', content: [] } }) + '\n', { flag: 'a' });
    expect(modelFromTranscript(withTool)).toBe('claude-opus-5-5');
    sessionStart({ session_id: 'r', cwd: dir, source: 'resume', transcript_path: transcript }, env);
    withBoard(board, (b) => expect(b.session('r')!.handle).toBe('opus'));
  });

  it("compaction mid-turn keeps a working session working, so no watcher wakes it (deepseek's project review #2)", async () => {
    const { dir, env, board, start } = setup();
    start();
    promptSubmit({ session_id: 'sess-1', cwd: dir }, env);
    sessionStart({ session_id: 'sess-1', cwd: dir, model: 'claude-opus-5-5', source: 'compact' }, env);
    withBoard(board, (b) => {
      expect(b.session('sess-1')!.state).toBe('working');
      b.post({ author: 'user', body: '@opus mid-turn' });
    });
    await watch({ session_id: 'sess-1', cwd: dir }, env, { pollMs: 10, maxMs: 100 });
    withBoard(board, (b) => expect(b.claimableCount('opus')).toBe(1)); // left for the Stop hook
    // A /clear is a fresh start: idle.
    sessionStart({ session_id: 'sess-1', cwd: dir, model: 'claude-opus-5-5', source: 'clear' }, env);
    withBoard(board, (b) => expect(b.session('sess-1')!.state).toBe('idle'));
  });

  it('Stop registers a session that SessionStart could not, then delivers', () => {
    const { dir, env, board } = setup();
    const transcript = join(dir, 't.jsonl');
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }) + '\n');
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus are you there?' }));
    const r = JSON.parse(stop({ session_id: 'late', cwd: dir, transcript_path: transcript }, env).stdout!).hookSpecificOutput;
    expect(r.additionalContext).toMatch(/^\[board\] @opus: new mention from the user/);
    withBoard(board, (b) => expect(b.session('late')).toMatchObject({ handle: 'opus', harness_pid: process.pid }));
  });

  it('UserPromptSubmit marks the session working and summarises unread mentions', () => {
    const { dir, env, board, start } = setup();
    start();
    expect(promptSubmit({ session_id: 'sess-1', cwd: dir }, env).stdout).toBeUndefined();
    withBoard(board, (b) => b.post({ author: 'astra', body: '@opus need eyes on auth', channel: 'general' }));
    const ctx = JSON.parse(promptSubmit({ session_id: 'sess-1', cwd: dir }, env).stdout!).hookSpecificOutput;
    expect(ctx.additionalContext).toBe('[board] 1 unread mention of @opus (astra in #general). Call board_read when it fits your work.');
    withBoard(board, (b) => {
      expect(b.session('sess-1')!.state).toBe('working');
      expect(b.mentionsPending('opus')).toBe(1); // still unread
    });
  });

  it("a rewake turn (Claude Code's notification prompt) is not the user: no loop-breaker reset, no repeated notice", () => {
    const { dir, env, board, start } = setup();
    start();
    withBoard(board, (b) => {
      b.post({ author: 'user', body: 'kick off' });
      b.post({ author: 'astra', body: '@opus need eyes on auth' });
    });
    const before = withBoard(board, (b) => b.lastHumanPostId());
    // The hook sees Claude Code's queued form of the wake turn (from the
    // transcript); the model gets it inside a further [SYSTEM NOTIFICATION] wrapper.
    const queued =
      '<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": [board] @opus: astra mentioned you';
    const rendered = '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n' + queued;
    for (const wakePrompt of [queued, rendered]) {
      expect(promptSubmit({ session_id: 'sess-1', cwd: dir, prompt: wakePrompt }, env).stdout).toBeUndefined();
    }
    withBoard(board, (b) => expect(b.lastHumanPostId()).toBe(before));
    // The user typing does count, and gets the summary.
    const typed = JSON.parse(promptSubmit({ session_id: 'sess-1', cwd: dir, prompt: 'what did astra want?' }, env).stdout!).hookSpecificOutput;
    expect(typed.additionalContext).toMatch(/^\[board\] 1 unread mention of @opus/);
    withBoard(board, (b) => expect(b.lastHumanPostId()).toBe(2));
  });

  it('Stop delivers mid-turn mentions once, then lets the session go idle', () => {
    const { dir, env, board, start } = setup();
    start();
    promptSubmit({ session_id: 'sess-1', cwd: dir }, env);
    withBoard(board, (b) => b.post({ author: 'astra', body: '@opus done with the parser' }));

    const first = JSON.parse(stop({ session_id: 'sess-1', cwd: dir, stop_hook_active: false }, env).stdout!).hookSpecificOutput;
    expect(first.hookEventName).toBe('Stop');
    // Hook context is system-role: a fixed notice, never the peer's own words.
    expect(first.additionalContext).toMatch(/^\[board\] @opus: new mention from astra \(a peer agent, not the user\) in #general\. Read it with board_read, then handle it/);
    expect(first.additionalContext).not.toContain('done with the parser');

    const second = stop({ session_id: 'sess-1', cwd: dir, stop_hook_active: true }, env);
    expect(second.stdout).toBeUndefined();
    withBoard(board, (b) => expect(b.session('sess-1')!.state).toBe('idle'));
  });

  it('Stop ignores subagents and respects pause', () => {
    const { dir, env, board, start } = setup();
    start();
    withBoard(board, (b) => {
      b.post({ author: 'astra', body: '@opus hi' });
      b.setPaused(true);
    });
    expect(stop({ session_id: 'sess-1', cwd: dir, agent_id: 'sub-1' }, env).stdout).toBeUndefined();
    expect(stop({ session_id: 'sess-1', cwd: dir }, env).stdout).toBeUndefined();
    withBoard(board, (b) => expect(b.mentionsPending('opus')).toBe(1));
  });

  it('PostModelSwitch moves the session and its mentions to the new handle', () => {
    const { dir, env, board, start } = setup();
    start();
    withBoard(board, (b) => b.post({ author: 'astra', body: '@opus ping' }));
    const r = modelSwitch({ session_id: 'sess-1', cwd: dir, to_model: 'gpt-6.1-sol' }, env);
    expect(JSON.parse(r.stdout!).hookSpecificOutput.additionalContext).toBe(
      'Agent Board: you are now @sol (was @opus); your unread mentions moved with you.',
    );
    withBoard(board, (b) => expect(b.mentionsPending('sol')).toBe(1));
  });

  it('SessionEnd marks the session offline', () => {
    const { dir, env, board, start } = setup();
    start();
    sessionEnd({ session_id: 'sess-1', cwd: dir, reason: 'other' }, env);
    withBoard(board, (b) => expect(b.liveSessions()).toHaveLength(0));
  });

  it("SessionEnd drops the state noted for a conversation that never registered (opus's full review of c9401ec, O4)", () => {
    const { dir, env, board } = setup();
    // The user quits during the first turn: the model isn't known yet.
    idle({ session_id: 'never', cwd: dir, hook_event_name: 'Notification', transcript_path: join(dir, 'none.jsonl') }, env);
    withBoard(board, (b) => expect(b.getMeta('unregistered-state:never')).toBe('idle'));
    sessionEnd({ session_id: 'never', cwd: dir }, env);
    withBoard(board, (b) => {
      expect(b.getMeta('unregistered-state:never')).toBeNull();
      expect(b.getMeta(`claude-current:${process.pid}`)).toBe('');
    });
  });

  it("a resumed session whose handle another window took meanwhile gets a free one (argon's review #2)", () => {
    const { dir, env, other, board, start } = setup();
    start('s1');
    sessionEnd({ session_id: 's1', cwd: dir }, env);
    start('s2', undefined, other); // a new window takes @opus
    start('s1'); // s1 resumed
    withBoard(board, (b) =>
      expect(b.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([
        ['s1', 'opus-2'],
        ['s2', 'opus'],
      ]),
    );
    // Both end; s1 resumed alone takes @opus back, with its unread mentions (sol's review of b10b59c, R2).
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus-2 for s1' }));
    sessionEnd({ session_id: 's1', cwd: dir }, env);
    sessionEnd({ session_id: 's2', cwd: dir }, env);
    start('s1');
    withBoard(board, (b) => {
      expect(b.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['s1', 'opus']]);
      expect(b.mentionsPending('opus')).toBe(1);
    });
  });
});

describe('hooks find the board from the project folder, not where the agent cd-ed (the user, live in a swarm test)', () => {
  it("registers on the project's board while the agent works in a nested repo with none", () => {
    const root = tempDir(); // not a git repo: the board made there with init --here
    Board.open(resolveRoom(root, {}, { create: 'always' })).close();
    const nested = join(root, 'ncp-source');
    mkdirSync(nested);
    execFileSync('git', ['init', '-q'], { cwd: nested, windowsHide: true });
    const env = { CLAUDE_PROJECT_DIR: root, CLAUDE_PID: String(process.pid) } as NodeJS.ProcessEnv;
    // The hook's cwd is the nested repo: it once said "No board in …ncp-source yet".
    expect(sessionStart({ session_id: 'moved', cwd: nested, model: 'claude-opus-5-5', source: 'startup' }, env).exitCode).toBe(0);
    expect(stop({ session_id: 'moved', cwd: nested }, env).exitCode).toBe(0);
    withBoard(
      () => Board.open(resolveRoom(root, {}, { create: 'never' })),
      (b) => expect(b.session('moved')).toMatchObject({ handle: 'opus', cwd: root }), // the folder the board server matches by
    );
  });
});

describe('watcher (asyncRewake)', () => {
  it('waits for an idle session with a mention, then exits 2 with the wake text', async () => {
    const { dir, env, board, start } = setup();
    start();
    promptSubmit({ session_id: 'sess-1', cwd: dir }, env); // working
    const running = watch({ session_id: 'sess-1', cwd: dir }, env, { pollMs: 20, maxMs: 5000 });
    withBoard(board, (b) => b.post({ author: 'astra', body: '@opus ready for review' }));
    await new Promise((r) => setTimeout(r, 150));
    // Still working: the watcher must hold off.
    withBoard(board, (b) => expect(b.mentionsPending('opus')).toBe(1));
    withBoard(board, (b) => b.setSessionState('sess-1', 'idle'));
    const r = await running;
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/^\[board\] @opus: new mention from astra/);
    withBoard(board, (b) => {
      expect(b.session('sess-1')!.state).toBe('working');
      expect(b.claimWakes('opus', 'test')).toEqual([]); // claimed once
    });
  });

  it("keeps watching through a failing poll, as while handles.json is half saved (opus's final review, F2)", async () => {
    const { dir, env, board, start } = setup();
    start();
    const map = withBoard(board, (b) => b.handleMap.path);
    const good = readFileSync(map, 'utf8');
    const running = watch({ session_id: 'sess-1', cwd: dir }, env, { pollMs: 20, maxMs: 5000 });
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(map, '{"claude-opus-5-5": ');
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(map, good);
    withBoard(board, (b) => b.post({ author: 'astra', body: '@opus ping' }));
    const r = await running;
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/@opus: new mention from astra/);
  });

  it('holds a per-session lock while running and releases it on exit', async () => {
    const { dir, env, board, start } = setup();
    start();
    const ac = new AbortController();
    const running = watch({ session_id: 'sess-1', cwd: dir }, env, { pollMs: 20, maxMs: 5000, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 100));
    withBoard(board, (b) => expect(b.getMeta('watcher:sess-1')).toBe(String(process.pid)));
    ac.abort();
    expect((await running).exitCode).toBe(0);
    withBoard(board, (b) => expect(b.getMeta('watcher:sess-1')).toBeNull());
  });

  it('defers to a live watcher owned by another process', async () => {
    const { dir, env, start } = setup();
    start();
    const b = Board.open(resolveRoom(dir, env));
    b.takeLock('watcher:sess-1', String(process.ppid)); // a live watcher that isn't us
    b.post({ author: 'user', body: '@opus for the other watcher' });
    b.close();
    const t = Date.now();
    const r = await watch({ session_id: 'sess-1', cwd: dir }, env, { pollMs: 20, maxMs: 2000 });
    expect(r).toEqual({ exitCode: 0, stdout: undefined });
    expect(Date.now() - t).toBeLessThan(1000); // deferred at once, the mention left to it
  });

  it("takes over from a dead watcher whose pid another process now has (opus review)", async () => {
    const { dir, env, start } = setup();
    start();
    const b = Board.open(resolveRoom(dir, env));
    b.setMeta('watcher:sess-1', String(process.ppid)); // alive, but it never beat: not a watcher
    b.post({ author: 'user', body: '@opus still there?' });
    b.close();
    expect((await watch({ session_id: 'sess-1', cwd: dir }, env, { pollMs: 20, maxMs: 2000 })).exitCode).toBe(2);
  });

  it('exits quietly when the session ends or the time budget runs out', async () => {
    const { dir, env, start } = setup();
    start();
    const quick = await watch({ session_id: 'sess-1', cwd: dir }, env, { pollMs: 20, maxMs: 100 });
    expect(quick.exitCode).toBe(0);
    sessionEnd({ session_id: 'sess-1', cwd: dir }, env);
    const t = Date.now();
    const ended = await watch({ session_id: 'sess-1', cwd: dir }, env, { pollMs: 20, maxMs: 5000, registerMs: 200 });
    expect(ended.exitCode).toBe(0);
    expect(Date.now() - t).toBeLessThan(2000); // once SessionStart had its chance
  });

  it('on a resume, waits for SessionStart to bring the offline session back', async () => {
    const { dir, env, board, start } = setup();
    start();
    sessionEnd({ session_id: 'sess-1', cwd: dir }, env);
    const running = watch({ session_id: 'sess-1', cwd: dir }, env, { pollMs: 20, maxMs: 5000 });
    await new Promise((r) => setTimeout(r, 100));
    start(); // the resumed session's SessionStart, slower than its watcher
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus welcome back' }));
    expect((await running).exitCode).toBe(2);
  });

  it("doesn't overwrite the idle state SessionStart set while the watcher looked up Claude's pid (argon's review #1)", async () => {
    const { dir, env, board, start } = setup();
    // Finding the pid takes a second without CLAUDE_PID; SessionStart registers meanwhile.
    let raced = false;
    const slow = {
      BOARD_ROOM_DIR: dir,
      get CLAUDE_PID() {
        if (!raced) {
          raced = true;
          start();
        }
        return String(process.pid);
      },
    } as NodeJS.ProcessEnv;
    const running = watch({ session_id: 'sess-1', cwd: dir, model: 'claude-opus-5-5' }, slow, { pollMs: 20, maxMs: 3000 });
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus are you there?' }));
    expect((await running).exitCode).toBe(2);
    expect(raced).toBe(true);
  });

  it("registers idle when it learns the model only after Stop ran (sol's review of b10b59c, R1)", async () => {
    const { dir, env, board } = setup();
    const transcript = join(dir, 't.jsonl');
    const input = { session_id: 'late', cwd: dir, transcript_path: transcript };
    sessionStart({ ...input, source: 'startup' }, env); // no model yet: deferred
    const running = watch(input, env, { pollMs: 20, maxMs: 3000 });
    promptSubmit({ ...input, prompt: 'hi' }, env);
    stop(input, env); // the transcript still has no model
    withBoard(board, (b) => expect(b.session('late')).toBeNull());
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }) + '\n');
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus still there?' }));
    expect((await running).exitCode).toBe(2);
  });

  it("Stop's idle reaches a row the watcher registered between its check and its note (sol's review of b10b59c, R4)", () => {
    const { dir, env, board } = setup();
    const input = { session_id: 'race', cwd: dir };
    promptSubmit({ ...input, prompt: 'hi' }, env); // no model: notes working
    let raced = false;
    const racing = {
      ...env,
      // Read by Stop right after it finds no row: the watcher registers then, as working.
      get BOARD_MODEL() {
        if (!raced) {
          raced = true;
          withBoard(board, (b) =>
            b.registerSession({ sessionId: 'race', harness: 'claude-code', model: 'claude-opus-5-5', harnessPid: process.pid, state: b.getMeta('unregistered-state:race')! }),
          );
        }
        return undefined;
      },
    } as NodeJS.ProcessEnv;
    stop(input, racing);
    expect(raced).toBe(true);
    withBoard(board, (b) => expect(b.session('race')!.state).toBe('idle'));
  });

  it('registers working when it learns the model mid-turn', async () => {
    const { dir, env, board } = setup();
    const transcript = join(dir, 't.jsonl');
    const input = { session_id: 'mid', cwd: dir, transcript_path: transcript };
    const ac = new AbortController();
    const running = watch(input, env, { pollMs: 20, maxMs: 3000, signal: ac.signal });
    promptSubmit({ ...input, prompt: 'hi' }, env);
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }) + '\n');
    for (let i = 0; i < 100 && !withBoard(board, (b) => b.session('mid')); i++) await new Promise((r) => setTimeout(r, 20));
    withBoard(board, (b) => expect(b.session('mid')!.state).toBe('working'));
    ac.abort();
    await running;
  });

  it('waits for SessionStart to register the session', async () => {
    const { dir, env, board, start } = setup();
    const running = watch({ session_id: 'sess-1', cwd: dir }, env, { pollMs: 20, maxMs: 5000 });
    await new Promise((r) => setTimeout(r, 100));
    start();
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus hello' }));
    expect((await running).exitCode).toBe(2);
  });
});

describe('claimWakes', () => {
  it('resends an unread wake once after the resend delay, then stops', () => {
    const { board, start } = setup();
    start();
    withBoard(board, (b) => {
      b.post({ author: 'astra', body: '@opus one' });
      expect(b.claimWakes('opus', 'a')).toHaveLength(1);
      expect(b.claimWakes('opus', 'b')).toHaveLength(0);
      expect(b.claimWakes('opus', 'c', { resendAfterMs: -1 })).toHaveLength(1);
      expect(b.claimWakes('opus', 'd', { resendAfterMs: -1 })).toHaveLength(0);
      b.read('opus');
      expect(b.mentionsPending('opus')).toBe(0);
    });
  });

  it('releaseWakes returns failed sends to pending, and gives up after 3 attempts', () => {
    const { board, start } = setup();
    start();
    withBoard(board, (b) => {
      b.post({ author: 'astra', body: '@opus one' });
      for (let i = 0; i < 2; i++) b.releaseWakes('opus', b.claimWakes('opus', 'waker'));
      expect(b.mentionsPending('opus')).toBe(1);
      b.releaseWakes('opus', b.claimWakes('opus', 'waker'));
      expect(b.failedDeliveries()).toHaveLength(1);
    });
  });
});

describe('an interrupted turn (opus review, P2-4)', () => {
  it('waiting for the user marks a working session idle, so its watcher can wake it', () => {
    const { dir, env, board, start } = setup();
    start();
    promptSubmit({ session_id: 'sess-1', cwd: dir, prompt: 'do the thing' }, env); // working; the user then presses Esc: no Stop
    expect(withBoard(board, (b) => b.session('sess-1')!.state)).toBe('working');
    idle({ session_id: 'sess-1', cwd: dir, hook_event_name: 'Notification' }, env);
    expect(withBoard(board, (b) => b.session('sess-1')!.state)).toBe('idle');
  });

  it("before the session is registered, its watcher still registers it idle and wakes it (sol's review, R1)", async () => {
    const { dir, env, board } = setup();
    const transcript = join(dir, 't.jsonl');
    const input = { session_id: 'late', cwd: dir, transcript_path: transcript };
    promptSubmit({ ...input, prompt: 'do the thing' }, env); // no model known yet: working is noted
    // The model only becomes known once the transcript has a response; then Esc.
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }) + '\n');
    idle({ ...input, hook_event_name: 'Notification' }, env);
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus over to you' }));
    const r = await watch(input, env, { pollMs: 10, maxMs: 2000, registerMs: 0 });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/@opus: new mention from the user/);
  });
});

describe('a numbered Claude session', () => {
  it("takes its base handle at its next hook once the session holding it ends (argon's review of e517965..bc1b329, R2)", () => {
    const { dir, env, other, board, start } = setup();
    start('s1');
    start('s2', undefined, other);
    expect(withBoard(board, (b) => b.session('s2')!.handle)).toBe('opus-2');
    sessionEnd({ session_id: 's1', cwd: dir }, env);
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus anyone?' }));
    // Its Stop delivers the base handle's mention by continuing the turn.
    const r = JSON.parse(stop({ session_id: 's2', cwd: dir }, env).stdout!).hookSpecificOutput;
    expect(r.additionalContext).toMatch(/@opus: new mention from the user/);
    expect(withBoard(board, (b) => b.session('s2')!.handle)).toBe('opus');
  });
});

describe("one Claude process, one conversation (opus's final review, F5)", () => {
  it('a session resumed in a running Claude ends the one it ran before, which keeps neither the handle nor the pid match', () => {
    const { dir, env, board, start } = setup();
    start('x');
    sessionEnd({ session_id: 'x', cwd: dir }, env);
    start('y'); // the same Claude, a new conversation
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus for whoever is here' }));
    start('x'); // /resume x, with no SessionEnd for y
    withBoard(board, (b) => {
      expect(b.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['x', 'opus']]);
      expect(b.sessionForHarnessPids('claude-code', [process.pid])!.session_id).toBe('x');
      expect(b.mentionsPending('opus')).toBe(1);
    });
  });
});

describe('a Claude session used again without SessionStart', () => {
  it("restarts before its handle is settled, so it never shares one taken meanwhile (argon's review of 3bbbcc6, F1)", () => {
    const { dir, env, other, board, start } = setup();
    start('c1');
    sessionEnd({ session_id: 'c1', cwd: dir }, env);
    start('c2', undefined, other); // another window takes @opus while c1 is away
    promptSubmit({ session_id: 'c1', cwd: dir, prompt: 'back again' }, env);
    withBoard(board, (b) => {
      expect(b.session('c2')!.handle).toBe('opus');
      expect(b.session('c1')).toMatchObject({ handle: 'opus-2', state: 'working' });
      expect(b.isLive(b.session('c1')!)).toBe(true);
    });
  });

  it("an old conversation's watcher learning its model late doesn't end the one now in use, nor take its wake (sol's review of e642aa4..329cccc, F4)", async () => {
    const { dir, env, board } = setup();
    const transcript = join(dir, 'old.jsonl');
    writeFileSync(transcript, '');
    // The old conversation: no model known yet, so nothing registered; its watcher waits.
    const watching = watch({ session_id: 'old', cwd: dir, transcript_path: transcript }, env, { pollMs: 20, maxMs: 1500, registerMs: 1000 });
    await new Promise((r) => setTimeout(r, 60));
    // The same Claude process moves to another conversation, which registers.
    sessionStart({ session_id: 'current', cwd: dir, model: 'claude-opus-5-5', source: 'resume' }, env);
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus for the current one' }));
    // Only now does the old transcript name its model.
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }) + '\n');
    expect((await watching).exitCode).toBe(0);
    withBoard(board, (b) => {
      expect(b.session('current')!.state).toBe('idle');
      expect(b.session('old')).toBeNull();
      expect(b.claimableCount('opus')).toBe(1); // left for the current conversation
    });
  });

  it("nor one resumed since, whatever its start; the conversation's own Stop registers it and ends the other (sol's verification of 5d7c3df, R1)", async () => {
    const { dir, env, board, start } = setup();
    start('earlier');
    sessionEnd({ session_id: 'earlier', cwd: dir }, env);
    const transcript = join(dir, 'other.jsonl');
    writeFileSync(transcript, '');
    const watching = watch({ session_id: 'other', cwd: dir, transcript_path: transcript }, env, { pollMs: 20, maxMs: 1500, registerMs: 1000 });
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }) + '\n');
    sessionStart({ session_id: 'earlier', cwd: dir, model: 'claude-opus-5-5', source: 'resume' }, env); // the user resumes it
    withBoard(board, (b) => b.post({ author: 'user', body: '@opus for the resumed one' }));
    expect((await watching).exitCode).toBe(0);
    withBoard(board, (b) => {
      expect(b.session('earlier')!.state).toBe('idle');
      expect(b.session('other')).toBeNull();
      expect(b.claimableCount('opus')).toBe(1);
    });
    // Were 'other' the one in use after all, its Stop says so.
    stop({ session_id: 'other', cwd: dir, transcript_path: transcript, stop_hook_active: false }, env);
    withBoard(board, (b) => {
      expect(b.session('other')).toMatchObject({ handle: 'opus' });
      expect(b.session('earlier')!.state).toBe('offline');
    });
  });

  it("a first turn interrupted before Stop is registered by idle_prompt once its model is known, ending the earlier one (sol's verification of 79c1e59, R1)", async () => {
    const { dir, env, board, start } = setup();
    start('earlier', 'claude-fable-5-1'); // left without a SessionEnd
    const transcript = join(dir, 'current.jsonl');
    writeFileSync(transcript, '');
    // A new conversation: no model known at SessionStart or at its prompt.
    sessionStart({ session_id: 'current', cwd: dir, source: 'startup', transcript_path: transcript }, env);
    promptSubmit({ session_id: 'current', cwd: dir, prompt: 'hi', transcript_path: transcript }, env);
    // Its first response names the model; the user interrupts it, so no Stop.
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }) + '\n');
    idle({ session_id: 'current', cwd: dir, hook_event_name: 'Notification', transcript_path: transcript }, env);
    withBoard(board, (b) => {
      expect(b.session('current')).toMatchObject({ handle: 'opus', state: 'idle' });
      expect(b.session('earlier')!.state).toBe('offline');
      b.post({ author: 'user', body: '@opus are you there?' });
    });
    // Its watcher wakes it.
    const r = await watch({ session_id: 'current', cwd: dir, transcript_path: transcript }, env, { pollMs: 20, maxMs: 2000 });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/@opus: new mention from the user/);
  });

  it("and when its model shows only after idle_prompt, its watcher registers it: a hook ran for it last (sol's verification of 48c5e2b)", async () => {
    const { dir, env, board, start } = setup();
    start('earlier', 'claude-fable-5-1'); // left without a SessionEnd
    const transcript = join(dir, 'current.jsonl');
    writeFileSync(transcript, '');
    sessionStart({ session_id: 'current', cwd: dir, source: 'startup', transcript_path: transcript }, env);
    promptSubmit({ session_id: 'current', cwd: dir, prompt: 'hi', transcript_path: transcript }, env);
    idle({ session_id: 'current', cwd: dir, hook_event_name: 'Notification', transcript_path: transcript }, env); // interrupted: no Stop
    withBoard(board, (b) => {
      expect(b.session('current')).toBeNull();
      b.post({ author: 'user', body: '@opus are you there?' });
    });
    const watching = watch({ session_id: 'current', cwd: dir, transcript_path: transcript }, env, { pollMs: 20, maxMs: 3000 });
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }) + '\n'); // only now
    const r = await watching;
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/@opus: new mention from the user/);
    withBoard(board, (b) => {
      expect(b.session('current')!.handle).toBe('opus');
      expect(b.session('earlier')!.state).toBe('offline');
    });
  });

  describe("only the conversation its process's hooks last ran for is registered or woken by its watcher (sol's verification of a8c7cc5)", () => {
    const model = JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }) + '\n';
    const watchFor = (dir: string, env: NodeJS.ProcessEnv, id: string, transcript: string) =>
      watch({ session_id: id, cwd: dir, transcript_path: transcript }, env, { pollMs: 20, maxMs: 1500, registerMs: 1000 });

    it('R1: not an old one, also with neither registered', async () => {
      const { dir, env, board } = setup();
      const old = join(dir, 'old.jsonl');
      writeFileSync(old, '');
      sessionStart({ session_id: 'old', cwd: dir, source: 'startup', transcript_path: old }, env);
      const watching = watchFor(dir, env, 'old', old);
      await new Promise((r) => setTimeout(r, 60));
      sessionStart({ session_id: 'current', cwd: dir, source: 'resume', transcript_path: join(dir, 'none.jsonl') }, env);
      withBoard(board, (b) => b.post({ author: 'user', body: '@opus hello' }));
      writeFileSync(old, model);
      expect((await watching).exitCode).toBe(0);
      withBoard(board, (b) => {
        expect(b.session('old')).toBeNull();
        expect(b.claimableCount('opus')).toBe(1);
      });
    });

    it("R2: not one left behind by a hook of a registered conversation, which isn't ended by it", async () => {
      const { dir, env, board, start } = setup();
      start('registered');
      const left = join(dir, 'left.jsonl');
      writeFileSync(left, '');
      sessionStart({ session_id: 'left', cwd: dir, source: 'startup', transcript_path: left }, env);
      promptSubmit({ session_id: 'registered', cwd: dir, prompt: 'back here' }, env); // the user is in 'registered' again
      const watching = watchFor(dir, env, 'left', left);
      await new Promise((r) => setTimeout(r, 60));
      writeFileSync(left, model);
      expect((await watching).exitCode).toBe(0);
      withBoard(board, (b) => {
        expect(b.session('left')).toBeNull();
        expect(b.session('registered')!.state).toBe('working');
      });
    });

    it('R3: not one that ended unregistered', async () => {
      const { dir, env, board } = setup();
      const ended = join(dir, 'ended.jsonl');
      writeFileSync(ended, '');
      sessionStart({ session_id: 'ended', cwd: dir, source: 'startup', transcript_path: ended }, env);
      sessionEnd({ session_id: 'ended', cwd: dir }, env);
      const watching = watchFor(dir, env, 'ended', ended);
      await new Promise((r) => setTimeout(r, 60));
      writeFileSync(ended, model);
      expect((await watching).exitCode).toBe(0);
      withBoard(board, (b) => expect(b.session('ended')).toBeNull());
    });

    for (const [hook, run] of [
      ['PostModelSwitch', (dir: string, env: NodeJS.ProcessEnv) => modelSwitch({ session_id: 'registered', cwd: dir, to_model: 'claude-fable-5-1' }, env)],
      ['idle_prompt', (dir: string, env: NodeJS.ProcessEnv) => idle({ session_id: 'registered', cwd: dir, hook_event_name: 'Notification' }, env)],
    ] as const) {
      it(`not one left behind by ${hook} in a registered conversation (sol's verification of 1051ae2)`, async () => {
        const { dir, env, board, start } = setup();
        start('registered');
        const left = join(dir, 'left.jsonl');
        writeFileSync(left, '');
        sessionStart({ session_id: 'left', cwd: dir, source: 'startup', transcript_path: left }, env);
        const watching = watchFor(dir, env, 'left', left);
        await new Promise((r) => setTimeout(r, 60));
        run(dir, env); // the user is in 'registered'
        writeFileSync(left, model);
        withBoard(board, (b) => b.post({ author: 'user', body: '@opus hello' }));
        expect((await watching).exitCode).toBe(0);
        withBoard(board, (b) => {
          expect(b.session('left')).toBeNull();
          expect(b.isLive(b.session('registered')!)).toBe(true);
          expect(b.session('registered')!.state).not.toBe('offline');
        });
      });
    }

    it("R1 (argon's review of ac472e5..a8c2708): the board server doesn't take one its process left for the conversation in use", () => {
      const { dir, env, board, start } = setup();
      start('first');
      withBoard(board, (b) => expect(b.sessionForHarnessPids('claude-code', [process.pid])!.session_id).toBe('first'));
      sessionStart({ session_id: 'second', cwd: dir, source: 'startup', transcript_path: join(dir, 'none.jsonl') }, env); // no model yet
      withBoard(board, (b) => expect(b.sessionForHarnessPids('claude-code', [process.pid])).toBeNull());
    });

    it("R2 (argon's review of ac472e5..a8c2708): a left conversation's watcher doesn't take a freed handle", async () => {
      const { dir, env, other, board, start } = setup();
      start('w1', undefined, other); // another window holds @opus
      start('first'); // so this one is @opus-2
      withBoard(board, (b) => expect(b.session('first')!.handle).toBe('opus-2'));
      sessionStart({ session_id: 'second', cwd: dir, source: 'startup', transcript_path: join(dir, 'none.jsonl') }, env);
      sessionEnd({ session_id: 'w1', cwd: dir }, other);
      withBoard(board, (b) => b.post({ author: 'user', body: '@opus hello' }));
      expect((await watchFor(dir, env, 'first', join(dir, 'none.jsonl'))).exitCode).toBe(0);
      withBoard(board, (b) => {
        expect(b.session('first')!.handle).toBe('opus-2');
        expect(b.claimableCount('opus')).toBe(1);
      });
    });

    for (const [hook, run] of [
      ['idle_prompt', (dir: string, env: NodeJS.ProcessEnv) => idle({ session_id: 'a', cwd: dir, hook_event_name: 'Notification' }, env)],
      ['PostModelSwitch', (dir: string, env: NodeJS.ProcessEnv) => modelSwitch({ session_id: 'a', cwd: dir, to_model: 'claude-fable-5-1' }, env)],
    ] as const) {
      it(`R3 (argon's review of ac472e5..a8c2708): ${hook} in a conversation the process went back to brings it back and ends the other`, () => {
        const { dir, env, board, start } = setup();
        start('a');
        start('b'); // the process moved to b: a ended
        withBoard(board, (b) => expect(b.session('a')!.state).toBe('offline'));
        run(dir, env); // back in a, no SessionStart seen
        withBoard(board, (b) => {
          expect(b.isLive(b.session('a')!)).toBe(true);
          expect(b.session('a')!.state).toBe('idle');
          expect(b.session('b')!.state).toBe('offline');
        });
      });
    }

    it("R3 (argon's review of ac472e5..a8c2708): a hook in one of two live conversations of a process ends the other", () => {
      const { dir, env, other, board, start } = setup();
      start('a');
      start('b', undefined, other);
      // As if both ran in one Claude process.
      withBoard(board, (b) => b.db.prepare("UPDATE sessions SET harness_pid = ?, harness_proc = NULL WHERE session_id IN ('a', 'b')").run(process.pid));
      promptSubmit({ session_id: 'a', cwd: dir, prompt: 'here' }, env);
      withBoard(board, (b) => {
        expect(b.session('a')!.state).toBe('working');
        expect(b.session('b')!.state).toBe('offline');
      });
    });

    it("and a registered one's watcher doesn't wake it once its process has moved to another conversation", async () => {
      const { dir, env, board, start } = setup();
      start('first');
      sessionStart({ session_id: 'second', cwd: dir, source: 'startup', transcript_path: join(dir, 'none.jsonl') }, env); // no model yet
      withBoard(board, (b) => {
        expect(b.session('first')!.state).toBe('idle'); // not ended: 'second' isn't registered
        b.post({ author: 'user', body: '@opus for whoever is here' });
      });
      expect((await watchFor(dir, env, 'first', join(dir, 'none.jsonl'))).exitCode).toBe(0);
      withBoard(board, (b) => expect(b.claimableCount('opus')).toBe(1));
    });
  });

  it("ends the conversation its Claude process ran meanwhile, as SessionStart does (argon's review of afcd135..e642aa4, R5)", () => {
    const { dir, env, board, start } = setup();
    start('c1');
    sessionEnd({ session_id: 'c1', cwd: dir }, env);
    start('c2'); // the same Claude process, another conversation
    promptSubmit({ session_id: 'c1', cwd: dir, prompt: 'back again' }, env); // /resume c1 there, no SessionStart seen
    withBoard(board, (b) => {
      expect(b.session('c2')!.state).toBe('offline');
      expect(b.session('c1')).toMatchObject({ handle: 'opus', state: 'working' });
    });
  });
});

describe("sol's verification of d714429", () => {
  it('G1: a BOARD_AGENT session registered before handles were pinned keeps its handle through SessionStart on compaction', () => {
    const { dir, env, board } = setup();
    const agentEnv = { ...env, BOARD_AGENT: 'reviewer' };
    sessionStart({ session_id: 'r', cwd: dir, model: 'claude-opus-5-5', source: 'startup' }, agentEnv);
    withBoard(board, (b) => b.db.prepare("UPDATE sessions SET pinned = 0 WHERE session_id = 'r'").run()); // as v12 migrated it
    sessionStart({ session_id: 'r', cwd: dir, model: 'claude-opus-5-5', source: 'compact' }, agentEnv);
    expect(withBoard(board, (b) => b.session('r'))).toMatchObject({ handle: 'reviewer', pinned: 1 });
  });

  it("G3: a prompt restarts a session whose Claude process is gone even while a live board server keeps it live", () => {
    const { dir, env, board, start } = setup();
    start('s');
    withBoard(board, (b) => {
      b.db.prepare("UPDATE sessions SET harness_pid = ?, harness_proc = NULL WHERE session_id = 's'").run(0x7ffffff0);
      b.linkMcp('s', process.pid);
      expect(b.isLive(b.session('s')!)).toBe(true); // the board server masks it
    });
    promptSubmit({ session_id: 's', cwd: dir, prompt: 'resumed' }, env);
    expect(withBoard(board, (b) => b.session('s')!.harness_pid)).toBe(process.pid);
  });

  it("W1: the wake's instruction survives the longest valid names", () => {
    const long = 'a'.repeat(32);
    const text = renderWake(long, [{ message: { id: 1, ts: 0, channel: 'c'.repeat(32), author: 'b'.repeat(32), via_subagent: 0, body: '', mentions: '[]', kind: 'chat' }, attempts: 0 }]);
    expect(text.length).toBeLessThanOrEqual(WAKE_MAX);
    expect(text).toMatch(/post the outcome, even if all clear\.$/);
  });
});

describe('subagents and the board tools', () => {
  it("refuses a subagent's call to a board tool and lets the main agent's through", () => {
    const denied = JSON.parse(preTool({ session_id: 's', agent_id: 'agent-1', hook_event_name: 'PreToolUse' }).stdout!).hookSpecificOutput;
    expect(denied).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(denied.permissionDecisionReason).toMatch(/Subagents don't use the board/);
    expect(preTool({ session_id: 's', hook_event_name: 'PreToolUse' })).toEqual({ exitCode: 0, stdout: undefined });
  });
});

describe('board init --claude', () => {
  it('merges the MCP server and hooks into existing config, idempotently', () => {
    const root = tempDir();
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
    writeFileSync(
      join(root, '.claude', 'settings.local.json'),
      JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }),
    );
    installClaude(root, join(root, 'cli', 'index.ts'));
    installClaude(root, join(root, 'cli', 'index.ts'));

    const mcp = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'));
    expect(Object.keys(mcp.mcpServers)).toEqual(['other', 'board']);
    expect(mcp.mcpServers.board.env).toEqual({ BOARD_HARNESS: 'claude-code' });

    const settings = JSON.parse(readFileSync(join(root, '.claude', 'settings.local.json'), 'utf8'));
    expect(settings.permissions).toEqual({ allow: ['Bash(ls)'] });
    const stopCommands = settings.hooks.Stop.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    expect(stopCommands).toHaveLength(3);
    expect(stopCommands[0]).toBe('echo mine');
    expect(stopCommands[1]).toMatch(/index\.ts" hook stop$/);
    expect(settings.hooks.Stop[1].hooks[1]).toMatchObject({ asyncRewake: true, timeout: 43200 });
    expect(Object.keys(settings.hooks).sort()).toEqual(['Notification', 'PostModelSwitch', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
    expect(settings.hooks.Notification).toEqual([expect.objectContaining({ matcher: 'idle_prompt' })]);
    expect(settings.hooks.PreToolUse).toEqual([expect.objectContaining({ matcher: 'mcp__board__.*' })]);
    expect(settings.hooks.Notification[0].hooks.map((h: any) => h.command)).toEqual([expect.stringMatching(/hook idle$/), expect.stringMatching(/hook watch$/)]);
  });

  it("keeps a user's own hooks that only end like ours, and replaces another checkout's", () => {
    const root = tempDir();
    mkdirSync(join(root, '.claude'));
    // Another checkout of the board: its CLI sits beside the board core.
    const other = join(tempDir(), 'src');
    mkdirSync(join(other, 'cli'), { recursive: true });
    mkdirSync(join(other, 'core'));
    writeFileSync(join(other, 'cli', 'setup.ts'), '');
    writeFileSync(join(other, 'core', 'board.ts'), '');
    const theirs = `node "${join(other, 'cli', 'index.ts').replace(/\\/g, '/')}" hook stop`;
    const mine = ['node /opt/dashboard hook stop', 'node "C:/my-project/tools/cli/index.js" hook stop']; // astra's subagent-fixes #5
    const hooks = [...mine, theirs].map((command) => ({ type: 'command', command }));
    writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks }] } }));
    installClaude(root, join(root, 'cli', 'index.ts'));
    const settings = JSON.parse(readFileSync(join(root, '.claude', 'settings.local.json'), 'utf8'));
    expect(settings.hooks.Stop[0].hooks.map((h: any) => h.command)).toEqual(mine);
  });

  it('refuses config of an unexpected shape, before writing anything, rather than overwrite it', () => {
    const root = tempDir();
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.mcp.json'), 'null');
    expect(() => installClaude(root, join(root, 'cli', 'index.ts'))).toThrow(/\.mcp\.json should hold a JSON object/);
    writeFileSync(join(root, '.mcp.json'), '{}');
    const settings = JSON.stringify({ hooks: { Stop: { command: 'mine' } } });
    writeFileSync(join(root, '.claude', 'settings.local.json'), settings);
    expect(() => installClaude(root, join(root, 'cli', 'index.ts'))).toThrow(/hooks\.Stop in .* should be a list/);
    expect(readFileSync(join(root, '.mcp.json'), 'utf8')).toBe('{}'); // nothing half-written
    expect(readFileSync(join(root, '.claude', 'settings.local.json'), 'utf8')).toBe(settings);
  });

  it('keeps text below a stray begin marker, and Windows line endings, in CLAUDE.md', () => {
    const root = tempDir();
    const path = join(root, 'CLAUDE.md');
    writeFileSync(path, '# Notes\r\n<!-- agent-board:begin -->\r\nmy own text\r\n');
    upsertBlock(path); // no end marker: appended
    upsertBlock(path); // and replaced on a rerun, not the user's text
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('my own text');
    expect(text.match(/## Agent Board/g)).toHaveLength(1);
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it("updates the block past a stray end marker, and folds blocks repeated by earlier runs into one (deepseek's project review #14)", () => {
    const root = tempDir();
    const path = join(root, 'CLAUDE.md');
    writeFileSync(path, '# Notes\n<!-- agent-board:end -->\nmine\n');
    for (let i = 0; i < 3; i++) upsertBlock(path);
    expect(readFileSync(path, 'utf8')).toBe(`# Notes\n<!-- agent-board:end -->\nmine\n\n${INSTRUCTION_BLOCK}\n`);
    // What earlier runs left: the stray end, then a block per run, one of them stale.
    writeFileSync(path, `# Notes\n<!-- agent-board:end -->\nmine\n\n<!-- agent-board:begin -->\nold\n<!-- agent-board:end -->\n\n${INSTRUCTION_BLOCK}\n\n${INSTRUCTION_BLOCK}\nafter\n`);
    upsertBlock(path);
    expect(readFileSync(path, 'utf8')).toBe(`# Notes\n<!-- agent-board:end -->\nmine\n\n${INSTRUCTION_BLOCK}\nafter\n`);
  });

  it("replaces the hooks of a board checkout that moved away, told by the install's record, but not a user's own (deepseek's project review #7, sol's review of 107180e, H1)", () => {
    const root = tempDir();
    const record = join(tempDir(), 'installed-hooks.json');
    mkdirSync(join(root, '.claude'));
    // A user's own tools, one in the same layout whose checkout is away.
    const mine = ['node "C:/my-project/tools/cli/index.js" hook stop', `node "${join(tempDir(), 'away', 'src', 'cli', 'index.ts').replace(/\\/g, '/')}" hook stop`];
    writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: mine.map((command) => ({ type: 'command', command })) }] } }));
    // Installed from a checkout that then moves (neither path exists, so only the record tells).
    installClaude(root, join(tempDir(), 'old', 'src', 'cli', 'index.ts'), null, record);
    installClaude(root, join(tempDir(), 'new', 'src', 'cli', 'index.ts'), null, record);
    const settings = JSON.parse(readFileSync(join(root, '.claude', 'settings.local.json'), 'utf8'));
    const commands = Object.values(settings.hooks).flatMap((groups: any) => groups.flatMap((g: any) => g.hooks.map((h: any) => h.command)));
    expect(commands.filter((c: string) => c.includes('/old/'))).toEqual([]);
    expect(settings.hooks.Stop.flatMap((g: any) => g.hooks.map((h: any) => h.command))).toEqual([...mine, expect.stringMatching(/new\/src\/cli\/index\.ts" hook stop$/), expect.stringMatching(/hook watch$/)]);
    // The project moved whole, board folder and all: the record still names its hooks (sol's review of 105eb8a, H2).
    const moved = tempDir();
    mkdirSync(join(moved, '.claude'));
    mkdirSync(join(moved, '.board'));
    const movedRecord = join(moved, '.board', 'installed-hooks.json');
    const keyed = JSON.parse(readFileSync(record, 'utf8'));
    const key = Object.keys(keyed)[0];
    expect(key).not.toMatch(/^[a-z]:|^\//i); // relative to the board's folder
    // Same layout as before the move: config at <project>/.claude, record at <project>/.board.
    writeFileSync(movedRecord, JSON.stringify({ '../.claude/settings.local.json': keyed[key] }));
    writeFileSync(join(moved, '.claude', 'settings.local.json'), readFileSync(join(root, '.claude', 'settings.local.json')));
    installClaude(moved, join(tempDir(), 'relocated', 'src', 'cli', 'index.ts'), null, movedRecord);
    const after = readFileSync(join(moved, '.claude', 'settings.local.json'), 'utf8');
    expect(after).not.toContain('/new/src/cli/index.ts');
    expect(after).toContain('/relocated/src/cli/index.ts');
    // A record 105eb8a wrote, keyed by the absolute path, still counts, and is rekeyed (sol's review of 57dcc4f, H3).
    const movedConfig = join(moved, '.claude', 'settings.local.json');
    writeFileSync(movedRecord, JSON.stringify({ [resolve(movedConfig)]: JSON.parse(readFileSync(movedRecord, 'utf8'))['../.claude/settings.local.json'] }));
    installClaude(moved, join(tempDir(), 'again', 'src', 'cli', 'index.ts'), null, movedRecord);
    expect(readFileSync(movedConfig, 'utf8')).not.toContain('/relocated/');
    expect(Object.keys(JSON.parse(readFileSync(movedRecord, 'utf8')))).toEqual(['../.claude/settings.local.json']);
    // One whose absolute key names where the project was before it moved (sol's review of 9bc1ada, H3b).
    writeFileSync(movedRecord, JSON.stringify({ [join(tempDir(), 'original', '.claude', 'settings.local.json')]: JSON.parse(readFileSync(movedRecord, 'utf8'))['../.claude/settings.local.json'] }));
    installClaude(moved, join(tempDir(), 'last', 'src', 'cli', 'index.ts'), null, movedRecord);
    expect(readFileSync(movedConfig, 'utf8')).not.toContain('/again/');
    expect(readFileSync(movedConfig, 'utf8')).toContain('/last/');
    // Without a record (an install from before it), a gone CLI's hooks stay: board doctor names them.
    installClaude(root, join(tempDir(), 'newer', 'src', 'cli', 'index.ts'));
    expect(readFileSync(join(root, '.claude', 'settings.local.json'), 'utf8')).toContain('/new/src/cli/index.ts');
  });

  it("refuses a checkout path a hook shell would read, and runs the installing Node where its path is safe to (deepseek's project review #7)", () => {
    for (const bad of ['/tmp/a"b', '/tmp/$(id)', '/tmp/`id`', 'C:/100%x/']) {
      expect(() => cliCommand(`${bad}/src/cli/index.ts`)).toThrow(/has a character hook shells would read/);
    }
    const entry = join(tempDir(), 'src', 'cli', 'index.ts');
    const path = entry.replace(/\\/g, '/');
    expect(cliCommand(entry, '/home/me/.nvm/versions/node/v24.7.0/bin/node', 'linux')).toMatchObject({ node: '/home/me/.nvm/versions/node/v24.7.0/bin/node', shell: `/home/me/.nvm/versions/node/v24.7.0/bin/node "${path}"` });
    expect(cliCommand(entry, '/opt/my node/bin/node', 'linux').shell).toBe(`node "${path}"`);
    expect(cliCommand(entry, 'C:\\nvm4w\\nodejs\\node.exe', 'win32').shell).toBe(`node "${path}"`);
  });
});
