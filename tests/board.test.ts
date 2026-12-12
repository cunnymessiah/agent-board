import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Board, SELF_STARTED, STALE_BACKLOG, claimRepo, claimsOverlap, claudeCurrentKey, codexWindowKey, formatPost, formatRead, formatUnreadPeek, formatProfile, formatWho, normalizeClaim, renderMessage, resolveRoom, roleNote } from '../src/core/index.ts';
import { channelAction, claimAction, claimPaths, postAction, readAction, roleAction, setRoleAsUser, whoAction } from '../src/tools/actions.ts';
import { searchQuery } from '../src/cli/main.ts';
import { join_, tempBoard, tempDir } from './helpers.ts';

describe('posting', () => {
  it('rejects messages over the length cap with a pointer hint', () => {
    const { board } = tempBoard({ limits: { maxChars: 50 } });
    expect(() => board.post({ author: 'user', body: 'x'.repeat(51) })).toThrow(/51 chars; the limit is 50.*\.board\/notes/);
    expect(board.post({ author: 'user', body: 'x'.repeat(50) }).message.id).toBe(1);
  });

  it('rejects unknown handles and lists the known ones', () => {
    const { board } = tempBoard();
    expect(() => board.post({ author: 'user', body: '@nobody hi' })).toThrow(/Unknown handle @nobody\. Known: .*@astra.*@all/);
    expect(board.recent(10)).toHaveLength(0);
  });

  it('accepts mentions of offline handles and leaves them pending', () => {
    const { board } = tempBoard();
    const r = board.post({ author: 'user', body: '@astra when you start, look at this' });
    expect(r.targets).toEqual([{ handle: 'astra', status: 'pending', reason: undefined, online: false }]);
    expect(board.mentionsPending('astra')).toBe(1);
  });

  it('ignores self-mentions', () => {
    const { board } = tempBoard();
    expect(board.post({ author: 'opus', body: 'note to @opus: later' }).targets).toEqual([]);
  });

  it('expands @all to every other live session', () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    join_(board, 'gpt-6-astra', 'codex');
    const r = board.post({ author: 'opus', body: '@all heads up' });
    expect(r.targets.map((t) => t.handle)).toEqual(['astra']);
  });

  it('reports pause in the result without changing deliveries', () => {
    const { board } = tempBoard();
    board.setPaused(true);
    const r = board.post({ author: 'user', body: '@opus ping' });
    expect(r.paused).toBe(true);
    expect(r.targets[0].status).toBe('pending');
    board.setPaused(false);
    expect(board.paused).toBe(false);
  });
});

describe('channels', () => {
  it('starts with #general and rejects unknown channels unless asked to create', () => {
    const { board } = tempBoard();
    expect(board.channels().map((c) => c.name)).toEqual(['general']);
    expect(() => board.post({ author: 'user', body: 'hi', channel: 'auth' })).toThrow(/No channel #auth\. Open channels: #general/);
    const r = board.post({ author: 'user', body: 'hi', channel: '#Auth', createChannel: true });
    expect(r.createdChannel).toBe(true);
    expect(r.message.channel).toBe('auth');
  });

  it('archives channels and rejects posts to them', () => {
    const { board } = tempBoard();
    board.createChannel('auth');
    board.archiveChannel('auth');
    expect(() => board.post({ author: 'user', body: 'hi', channel: 'auth', createChannel: true })).toThrow(/archived/);
    expect(() => board.archiveChannel('general')).toThrow();
    expect(() => board.createChannel('Bad Name!')).toThrow(/not a valid channel/);
  });
});

describe('editing and deleting', () => {
  it('an edit that adds a mention wakes and adds them; one that drops a mention cancels its wake', () => {
    const { board } = tempBoard();
    board.createChannel('parser');
    const { message } = board.post({ author: 'user', body: '@astra take the lexer', channel: 'parser' });
    const r = board.editMessage(message.id, 'user', '@kimi take the lexer');
    expect(r.targets.map((t) => t.handle)).toEqual(['kimi']);
    expect(r.joined).toEqual(['kimi']);
    expect(board.mentionsPending('astra')).toBe(0); // its unread mention went with the edit
    expect(board.claimWakes('kimi', 'test').map((w) => w.message.body)).toEqual(['@kimi take the lexer']);
    expect(board.message(message.id)).toMatchObject({ body: '@kimi take the lexer', mentions: '["kimi"]' });
    expect(board.message(message.id)!.edited).toBeGreaterThan(0);
    expect(board.read('kimi').messages.map((m) => m.body)).toEqual(['@kimi take the lexer']);
  });

  it('dropping a mention cancels its wake even after a model switch moved it (astra edit review #3)', () => {
    const { board } = tempBoard();
    const s = join_(board, 'gpt-6-astra', 'codex');
    const { message } = board.post({ author: 'user', body: '@astra please review' });
    board.post({ author: 'user', body: '@astra and this one' });
    board.setSessionModel(s, 'gpt-6.1-sol'); // the session's unread mentions move to sol
    expect(board.claimableCount('sol')).toBe(2);
    board.editMessage(message.id, 'user', 'Assignment canceled.');
    expect(board.claimWakes('sol', 'test').map((w) => w.message.body)).toEqual(['@astra and this one']);
  });

  it('a wake moved before origins were recorded survives an edit that keeps a mention (astra edit review R1)', () => {
    const { board } = tempBoard();
    const { message } = board.post({ author: 'user', body: '@astra please review' });
    // As a v4 board left it: moved to sol, with no record of what it stood for.
    board.db.prepare("UPDATE deliveries SET handle = 'sol' WHERE message_id = ?").run(message.id);
    board.editMessage(message.id, 'user', '@astra please review this correction');
    expect(board.claimableCount('sol')).toBe(1);
    board.editMessage(message.id, 'user', 'never mind');
    expect(board.claimableCount('sol')).toBe(0);
  });

  it('a wake standing for several mentions stays while any of them does (astra edit review R2)', () => {
    const { board } = tempBoard();
    const s = join_(board, 'gpt-6-astra', 'codex');
    const both = board.post({ author: 'user', body: '@astra @sol please review' }).message;
    const one = board.post({ author: 'user', body: '@astra second' }).message;
    board.setSessionModel(s, 'gpt-6.1-sol'); // astra's wakes merge into sol's
    board.editMessage(both.id, 'user', '@astra please review this correction');
    board.editMessage(one.id, 'user', '@astra @sol second'); // adds sol to a moved wake
    board.editMessage(one.id, 'user', '@astra second, again'); // drops sol, keeps astra
    expect(board.claimWakes('sol', 'test').map((w) => w.message.id)).toEqual([both.id, one.id]);
  });

  it('names the agents that already read the old text, and only the author edits', () => {
    const { board } = tempBoard();
    const { message } = board.post({ author: 'user', body: 'use commit 7c0d5f1' });
    board.read('astra');
    const r = board.editMessage(message.id, 'user', 'use commit b0271fa');
    expect(r.alreadyRead).toEqual(['astra']);
    expect(r.targets).toEqual([]);
    expect(() => board.editMessage(message.id, 'opus', 'mine now')).toThrow(/Only the author/);
    const note = board.system("sol took over astra's Codex CLI session (its model was switched to gpt-6.1-sol).");
    expect(() => board.editMessage(note.id, 'board', 'x')).toThrow(/Only the author/);
    expect(() => board.editMessage(message.id, 'user', '  ')).toThrow(/empty/);
  });

  it('a deleted message disappears from reads and history, its wakes are cancelled and its text wiped', () => {
    const { board } = tempBoard();
    const keep = board.post({ author: 'user', body: 'keep' }).message;
    const gone = board.post({ author: 'user', body: '@astra my-secret-token' }).message;
    const rev = board.lastRev();
    board.deleteMessage(gone.id);
    expect(board.mentionsPending('astra')).toBe(0);
    expect(board.claimWakes('astra', 'test')).toEqual([]);
    expect(board.read('astra').messages.map((m) => m.id)).toEqual([keep.id]);
    expect(board.recent(10).map((m) => m.id)).toEqual([keep.id]);
    expect(board.message(gone.id)).toMatchObject({ deleted: 1, body: '' });
    expect(board.changedSince(rev).map((m) => m.id)).toEqual([gone.id]);
    expect(() => board.deleteMessage(gone.id)).toThrow(/No message/);
  });
});

describe('channel membership', () => {
  it("shows a channel's messages as unread only to its members; a mention reaches anyone and adds them", () => {
    const { board } = tempBoard();
    board.createChannel('parser');
    board.post({ author: 'user', body: 'parser chatter', channel: 'parser' });
    expect(board.channelMembers('parser')).toEqual(['user']); // posting joined it
    expect(board.unreadCount('opus')).toBe(0);
    const r = board.post({ author: 'user', body: '@opus take the tokenizer', channel: 'parser' });
    expect(r.joined).toEqual(['opus']);
    // The history before joining isn't dumped on the newcomer as unread.
    expect(board.read('opus').messages.map((m) => m.body)).toEqual(['@opus take the tokenizer']);
    // A follow-up without a mention reaches them now: they're in the channel.
    board.post({ author: 'user', body: 'correction: the lexer', channel: 'parser' });
    expect(board.read('opus').messages.map((m) => m.body)).toEqual(['correction: the lexer']);
  });

  it('leaving stops the unread, a mention brings them back; #general cannot be left', () => {
    const { board } = tempBoard();
    board.createChannel('parser');
    expect(board.joinChannel('opus', 'parser')).toBe(true);
    expect(board.joinChannel('opus', 'parser')).toBe(false);
    expect(board.leaveChannel('opus', 'parser')).toBe(true);
    board.post({ author: 'user', body: 'chatter', channel: 'parser' });
    expect(board.unreadCount('opus')).toBe(0);
    board.post({ author: 'user', body: '@opus back please', channel: 'parser' });
    expect(board.read('opus').messages.map((m) => m.body)).toEqual(['@opus back please']);
    expect(board.isMember('opus', 'parser')).toBe(true);
    expect(() => board.leaveChannel('opus', 'general')).toThrow(/always in #general/);
    expect(() => board.joinChannel('nobody', 'parser')).toThrow(/No member/);
  });

  it('@all in a channel wakes only its members', () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    join_(board, 'gpt-6-astra', 'codex');
    board.createChannel('parser');
    board.joinChannel('astra', 'parser');
    expect(board.post({ author: 'user', body: '@all standup', channel: 'parser' }).targets.map((t) => t.handle)).toEqual(['astra']);
    expect(board.post({ author: 'user', body: '@all standup' }).targets.map((t) => t.handle).sort()).toEqual(['astra', 'opus']);
  });

  it('a model switch keeps the session in its channels', () => {
    const { board } = tempBoard();
    const s = join_(board, 'gpt-6-astra', 'codex');
    board.createChannel('parser');
    board.joinChannel('astra', 'parser');
    board.setSessionModel(s, 'gpt-6.1-sol');
    expect(board.channelMembers('parser')).toEqual(['sol']); // moved, not copied
    // Leaving as sol sticks when the session switches back (astra's channel review #1).
    board.leaveChannel('sol', 'parser');
    board.setSessionModel(s, 'gpt-6-astra');
    board.post({ author: 'user', body: 'parser chatter', channel: 'parser' });
    expect(board.read('astra').messages.map((m) => m.channel)).not.toContain('parser');
    expect(board.channelMembers('parser')).toEqual(['user']);
  });
});

describe('handle moves and limits', () => {
  it("a handle given up keeps no read position for the next session to inherit (deepseek's project review #5)", () => {
    const { board } = tempBoard();
    board.post({ author: 'user', body: 'before anyone joined' });
    const s = join_(board, 'gpt-6-astra', 'codex');
    board.read('astra');
    board.setSessionModel(s, 'gpt-6.1-sol'); // the conversation's read position goes with it
    for (let i = 0; i < 5; i++) board.post({ author: 'user', body: `backlog ${i}` });
    board.read('sol');
    join_(board, 'gpt-6-astra', 'codex');
    board.post({ author: 'user', body: 'after the new session joined' });
    // A new session on the freed handle starts fresh, as on any new handle, not
    // from where the old conversation had read to.
    expect(board.read('astra').messages.map((m) => m.body)).toEqual(['after the new session joined']);
  });

  it("an old offline session left on the freed handle doesn't stop the next one starting fresh (sol's R2)", () => {
    const { board } = tempBoard();
    const old = join_(board, 'gpt-6-astra', 'codex');
    board.setSessionState(old, 'offline');
    const s = join_(board, 'gpt-6-astra', 'codex');
    for (let i = 0; i < 5; i++) board.post({ author: 'user', body: `read before the switch ${i}` });
    board.read('astra');
    board.setSessionModel(s, 'gpt-6.1-sol');
    for (let i = 0; i < 3; i++) board.post({ author: 'user', body: `backlog ${i}` });
    board.read('sol');
    join_(board, 'gpt-6-astra', 'codex');
    board.post({ author: 'user', body: 'after the new session joined' });
    expect(board.read('astra').messages.map((m) => m.body)).toEqual(['after the new session joined']);
  });

  it("board_who shows no unread count for the human, whose reading the board never sees (deepseek's project review #11)", () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra', 'codex');
    board.post({ author: 'astra', body: 'hello' });
    const who = formatWho(board, board.who());
    expect(who).toMatch(/^@user: human$/m);
    expect(who).toMatch(/^@astra .*; \d+ unread$/m);
  });

  it("a post says the human isn't woken, rather than listing them under Will wake (deepseek's project review #11)", () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra', 'codex');
    const text = formatPost(board.post({ author: 'opus', body: '@astra and @user, have a look' }));
    expect(text).toMatch(/^Will wake: @astra\.$/m);
    expect(text).toMatch(/^For @user: not woken, they'll see it when they next look at the board\.$/m);
  });

  it("caps recent() at both ends: a negative count isn't 'everything' (deepseek's project review #10)", () => {
    const { board } = tempBoard();
    for (let i = 0; i < 3; i++) board.post({ author: 'user', body: `m${i}` });
    expect(board.recent(-1)).toHaveLength(1);
    expect(board.recent(0)).toHaveLength(1);
    expect(board.recent(2)).toHaveLength(2);
    expect(board.recent(Infinity)).toHaveLength(3); // board tail -n Infinity (argon's review, R4)
  });

  it('a board notice wakes only who it names, not handles in its text (opus review, P2-1)', () => {
    const { board } = tempBoard();
    board.post({ author: 'astra', body: 'here' });
    board.system('astra is now x @astra in this session.');
    expect(board.claimableCount('astra')).toBe(0);
    board.system('@astra a real notice', 'general', ['astra']);
    expect(board.claimableCount('astra')).toBe(1);
  });

  it("an edit that adds @user doesn't list them as woken (argon's review, R1)", () => {
    const { board } = tempBoard();
    const { message } = board.post({ author: 'astra', body: 'a note' });
    const text = formatPost(board.editMessage(message.id, 'astra', 'a note for @user'));
    expect(text).not.toContain('Will wake');
    expect(text).toContain("For @user: not woken, they'll see it when they next look at the board.");
  });
});

describe('claims', () => {
  it('tells overlapping claims apart', () => {
    expect(claimsOverlap('src/waker/**', 'src/waker/index.ts')).toBe(true);
    expect(claimsOverlap('src/waker/', 'src/waker/index.ts')).toBe(true);
    expect(claimsOverlap('src/*.ts', 'src/waker/**')).toBe(true);
    expect(claimsOverlap('src/core/board.ts', 'SRC/core/Board.ts')).toBe(true);
    expect(claimsOverlap('src/waker/**', 'src/web.ts')).toBe(false);
    expect(claimsOverlap('src/a.ts', 'src/b.ts')).toBe(false);
    expect(claimsOverlap('src/a/**', 'src/b/**')).toBe(false);
    expect(normalizeClaim('.\\src\\waker\\index.ts')).toBe('src/waker/index.ts');
    // sol's review of 0b7155b, C1: equivalent spellings are one path; outside the repo is refused.
    expect(normalizeClaim('src/core/./board.ts')).toBe('src/core/board.ts');
    expect(normalizeClaim('src/ui/../core/board.ts')).toBe('src/core/board.ts');
    expect(normalizeClaim('src/waker/')).toBe('src/waker/');
    expect(() => normalizeClaim('../other/x.ts')).toThrow(/isn't in the repo/);
  });

  describe('the same file in two git worktrees in the room is one claim (the user, live in a swarm test)', () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'ignore', windowsHide: true });
    /** `client/` with two linked worktrees beside it, as the swarm had them. */
    const worktrees = (root: string) => {
      const client = join(root, 'client');
      mkdirSync(join(client, 'src'), { recursive: true });
      git(client, 'init', '-q');
      git(client, 'commit', '-q', '--allow-empty', '-m', 'init');
      git(client, 'worktree', 'add', '-q', join(root, 'client-sol'), '-b', 'sol');
      git(client, 'worktree', 'add', '-q', join(root, 'client-argon'), '-b', 'argon');
    };

    it('reads which repo a path is in from .git files and folders', () => {
      const { board } = tempBoard(); // a room that isn't a repo: the board made with init --here
      const root = board.room.root;
      worktrees(root);
      const main = claimRepo(root, 'client/src/main/java/EntityPlayerSP.java');
      expect(main).toMatchObject({ rel: 'src/main/java/EntityPlayerSP.java' });
      expect(claimRepo(root, 'client-sol/src/main/java/EntityPlayerSP.java')).toEqual(main);
      expect(claimRepo(root, 'client-argon/src/**')).toEqual({ repo: main!.repo, rel: 'src/**' });
      expect(claimRepo(root, 'client-sol/')).toEqual({ repo: main!.repo, rel: '' }); // the whole checkout
      expect(claimRepo(root, 'notes/plan.md')).toBeNull();
      expect(claimRepo(root, '**/*.java')).toBeNull();
    });

    it('refuses a claim on the same file in another worktree; other files there stay free', () => {
      const { board } = tempBoard();
      worktrees(board.room.root);
      join_(board, 'gpt-6.1-sol', 'codex');
      join_(board, 'gemini-4-argon', 'pi');
      board.claim('sol', ['client-sol/src/main/java/EntityPlayerSP.java'], 'NoSlow');
      expect(() => board.claim('argon', ['client/src/main/java/EntityPlayerSP.java'], null)).toThrow(/client-sol\/src\/main\/java\/EntityPlayerSP\.java is @sol's \(NoSlow\)/);
      expect(() => board.claim('argon', ['client-argon/src/main/**'], null)).toThrow(/is @sol's/);
      // Other files, and the same name outside the repo, are free.
      expect(board.claim('argon', ['client-argon/src/main/java/World.java', 'EntityPlayerSP.java'], null)).toEqual([]);
    });

    it("a whole checkout holds every file of its repo in the other worktrees, either way round (sol's review of edf522b, F1)", () => {
      for (const [first, second] of [
        ['client/', 'client-sol/src/X.ts'],
        ['client-sol/src/X.ts', 'client'],
        ['client-argon', 'client-sol/src/**'],
      ]) {
        const { board } = tempBoard();
        worktrees(board.room.root);
        join_(board, 'gpt-6.1-sol', 'codex');
        join_(board, 'gemini-4-argon', 'pi');
        board.claim('sol', [first], null);
        expect(() => board.claim('argon', [second], null), `${first} then ${second}`).toThrow(/is @sol's/);
      }
    });

    it("counts a board folder's offset inside the checkout it sits in (sol's review of edf522b, F3)", () => {
      const repo = tempDir();
      git(repo, 'init', '-q');
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
      const area = join(repo, 'area');
      mkdirSync(area);
      git(repo, 'worktree', 'add', '-q', join(area, 'wt'), '-b', 'wt'); // checks out the whole repo, area/ included
      const board = Board.open(resolveRoom(area, { BOARD_ROOM_DIR: area }));
      try {
        expect(claimRepo(area, 'X.ts')).toEqual({ repo: expect.any(String), rel: 'area/X.ts' });
        expect(claimRepo(area, 'wt/area/X.ts')).toEqual(claimRepo(area, 'X.ts'));
        join_(board, 'gpt-6.1-sol', 'codex');
        join_(board, 'gemini-4-argon', 'pi');
        board.claim('sol', ['X.ts'], null);
        expect(() => board.claim('argon', ['wt/area/X.ts'], null)).toThrow(/X\.ts is @sol's/);
        expect(board.claim('argon', ['wt/X.ts'], null)).toEqual([]); // another file: the repo's X.ts, not area/X.ts
      } finally {
        board.close();
      }
    });

    it("matches the room's own checkout with a worktree of it inside the room", () => {
      const dir = tempDir();
      git(dir, 'init', '-q');
      git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
      git(dir, 'worktree', 'add', '-q', join(dir, '.worktrees', 'feat'), '-b', 'feat');
      const board = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
      try {
        join_(board, 'gpt-6.1-sol', 'codex');
        join_(board, 'gemini-4-argon', 'pi');
        board.claim('sol', ['src/core/board.ts'], null);
        expect(() => board.claim('argon', ['.worktrees/feat/src/core/board.ts'], null)).toThrow(/src\/core\/board\.ts is @sol's/);
      } finally {
        board.close();
      }
    });
  });

  it("claims a quoted path with spaces in it whole, and releases it (sol's final review, F6)", () => {
    expect(claimPaths(`"Agent Board Spec.md", 'docs/My Report.md' src/it's.ts,src/a.ts`)).toEqual([
      'Agent Board Spec.md',
      'docs/My Report.md',
      "src/it's.ts",
      'src/a.ts',
    ]);
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra', 'codex');
    join_(board, 'claude-opus-5-5');
    expect(claimAction(board, 'astra', { action: 'claim', paths: "'docs/My Report.md'" })).toMatch(/Claiming `docs\/My Report\.md`\./);
    expect(() => board.claim('opus', ['docs/My Report.md'], null)).toThrow(/is @astra's/);
    expect(claimAction(board, 'astra', { action: 'release', paths: '"docs/My Report.md"' })).toMatch(/Done with `docs\/My Report\.md`/);
  });

  it("posts paths as code, never mentions, and keeps a long list's note short (sol's review of 0b7155b, C2 and C3)", () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra', 'codex');
    join_(board, 'claude-opus-5-5');
    const posted = claimAction(board, 'opus', { action: 'claim', paths: 'packages/@types/utils.ts fixtures/@all.json' });
    expect(posted).toMatch(/Claiming `packages\/@types\/utils\.ts`, `fixtures\/@all\.json`\./);
    expect(board.mentionsPending('astra')).toBe(0);
    const many = (n: number) => Array.from({ length: 14 }, (_, i) => `src/batch${n}/a-long-directory-name/file-${i}.ts`).join(' ');
    claimAction(board, 'opus', { action: 'claim', paths: many(1) });
    claimAction(board, 'opus', { action: 'claim', paths: many(2) });
    expect(claimAction(board, 'opus', { action: 'release' })).toMatch(/and \d+ more \(board_who lists them\)/);
    expect(board.claims()).toEqual([]);
  });

  it("keeps the note within the cap when it takes over from many offline holders, or the cap is small (sol's review of 030801e, C3)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    for (let i = 0; i < 21; i++) {
      const h = `holder-${String(i).padStart(2, '0')}-${'x'.repeat(22)}`; // 32 characters
      board.registerSession({ sessionId: `h${i}`, harness: 'codex', model: 'gpt-6-astra', handle: h, mcpPid: process.pid, state: 'idle' });
      board.claim(h, [`src/area-${i}/**`], null);
      board.setSessionState(`h${i}`, 'offline');
    }
    claimAction(board, 'opus', { action: 'claim', paths: 'src/**', note: 'n'.repeat(200) });
    expect(board.claims().map((c) => c.handle)).toEqual(['opus']);
    expect(board.recent(1)[0].body).toMatch(/taking over from 21 offline members/);
    expect(board.recent(1)[0].body.length).toBeLessThanOrEqual(board.limits.maxChars);

    const small = tempBoard({ limits: { maxChars: 100 } }).board;
    join_(small, 'claude-opus-5-5');
    const s = small.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' }).session_id;
    small.claim('astra', ['src/x.ts'], null);
    small.setSessionState(s, 'offline');
    claimAction(small, 'opus', { action: 'claim', paths: 'src/x.ts', note: 'n'.repeat(200) });
    expect(small.claims().map((c) => c.handle)).toEqual(['opus']);

    // A smaller cap still: a long path taken over, no note (sol's review of 59fe629).
    const tiny = tempBoard({ limits: { maxChars: 64 } }).board;
    join_(tiny, 'claude-opus-5-5');
    const t = tiny.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' }).session_id;
    const long = `src/${'deep/'.repeat(26)}x.ts`; // 136 characters
    tiny.claim('astra', [long], null);
    tiny.setSessionState(t, 'offline');
    claimAction(tiny, 'opus', { action: 'claim', paths: long });
    expect(tiny.claims().map((c) => c.handle)).toEqual(['opus']);
    expect(tiny.recent(1)[0].body.length).toBeLessThanOrEqual(64);
  });

  it("keeps the note within the board's length cap whatever the paths and note (sol's review of b14ffc3, C3)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    const long = (i: number) => `src/part-${i}/${'deeply-nested-directory-name/'.repeat(4)}file.ts`.padEnd(136, 'x');
    claimAction(board, 'opus', { action: 'claim', paths: [0, 1, 2, 3].map(long).join(' ') });
    claimAction(board, 'opus', { action: 'claim', paths: [4, 5, 6, 7].map(long).join(' ') });
    claimAction(board, 'opus', { action: 'release' });
    expect(board.claims()).toEqual([]);
    const paths = Array.from({ length: 7 }, (_, i) => long(i + 10).slice(0, 122)).join(' '); // about 860 characters
    claimAction(board, 'opus', { action: 'claim', paths, note: 'n'.repeat(200) });
    expect(board.claims()).toHaveLength(7);
    expect(Math.max(...board.recent(10).map((m) => m.body.length))).toBeLessThanOrEqual(board.limits.maxChars);
  });

  it("refuses a claim on an online member's files, takes over an offline one's, and releases", () => {
    const { board } = tempBoard();
    const astra = join_(board, 'gpt-6-astra', 'codex');
    join_(board, 'claude-opus-5-5');
    board.claim('astra', ['src/waker/**'], 'timeout fix');
    expect(() => board.claim('opus', ['src/core/board.ts', 'src/waker/index.ts'], null)).toThrow(/src\/waker\/\*\* is @astra's \(timeout fix\).*Nothing was claimed/);
    expect(board.claims().map((c) => [c.handle, c.path])).toEqual([['astra', 'src/waker/**']]);
    board.setSessionState(astra, 'offline');
    expect(board.claim('opus', ['src/waker/index.ts'], null)).toEqual([{ from: 'astra', path: 'src/waker/**' }]);
    expect(board.claims().map((c) => [c.handle, c.path])).toEqual([['opus', 'src/waker/index.ts']]);
    board.claim('opus', ['src/core/board.ts'], null);
    expect(board.release('opus', ['src/waker/index.ts'])).toEqual(['src/waker/index.ts']);
    expect(board.release('opus')).toEqual(['src/core/board.ts']);
    expect(board.claims()).toEqual([]);
  });

  it('shows in board_who, moves with a model switch, and goes with /forget', () => {
    const { board } = tempBoard();
    const s = join_(board, 'gpt-6-astra', 'codex');
    board.claim('astra', ['src/waker/**', 'src/core/wake.ts'], 'timeout fix');
    expect(formatWho(board, board.who())).toMatch(/Claims .*\n@astra: src\/core\/wake\.ts, src\/waker\/\*\* - timeout fix \(since /);
    // Paths claimed together list in one order, whatever the clock's resolution: Ubuntu CI's ticked between them.
    let t = Date.UTC(2026, 9, 12);
    const ticking = tempBoard({ now: () => ++t }).board;
    join_(ticking, 'gpt-6-astra', 'codex');
    ticking.claim('astra', ['src/waker/**', 'src/core/wake.ts'], 'timeout fix');
    expect(ticking.claims().map((c) => c.path)).toEqual(['src/core/wake.ts', 'src/waker/**']);
    board.setSessionModel(s, 'gpt-6.1-sol');
    expect(board.claims().map((c) => c.handle)).toEqual(['sol', 'sol']);
    board.setSessionState(s, 'offline');
    board.forgetHandles(['sol']);
    expect(board.claims()).toEqual([]);
  });

  it("a directory named without / overlaps what's in it, and release ignores case and a trailing / (argon's review of 798479c, R1)", () => {
    expect(claimsOverlap('src/waker', 'src/waker/index.ts')).toBe(true);
    expect(claimsOverlap('src/waker', 'src/waker/**')).toBe(true);
    expect(claimsOverlap('src/waker', 'src/waker/')).toBe(true);
    expect(claimsOverlap('src/waker/*.ts', 'src/waker')).toBe(true);
    expect(claimsOverlap('src/waker', 'src/waker-old/x.ts')).toBe(false);
    expect(claimsOverlap('src/a.ts', 'src/a.tsx')).toBe(false);
    expect(() => normalizeClaim('src/waker/*/../core/board.ts')).toThrow(/after a wildcard/);
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    board.claim('opus', ['src/Core/Board.ts', 'src/waker/'], null);
    expect(board.release('opus', ['src/core/board.ts', 'src/waker'])).toEqual(['src/Core/Board.ts', 'src/waker/']);
    expect(board.claims()).toEqual([]);
  });

  it("a session moving to a handle doesn't bring back the claims an ended session left on it (argon's review of 798479c, R2)", () => {
    const { board } = tempBoard();
    const old = board.registerSession({ sessionId: 'old', harness: 'codex', model: 'gpt-6.1-sol', mcpPid: process.pid, state: 'idle' }).session_id;
    board.claim('sol', ['src/waker/**'], 'an ended session');
    board.setSessionState(old, 'offline');
    const s = join_(board, 'gpt-6-astra', 'codex');
    board.claim('astra', ['src/core/board.ts'], 'current work');
    board.setSessionModel(s, 'gpt-6.1-sol');
    expect(board.claims().map((c) => [c.handle, c.path, c.note])).toEqual([['sol', 'src/core/board.ts', 'current work']]);
  });

  it("a claim's note never mentions anyone, and its backticks can't unquote a holder (argon's review of 798479c, R3)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    const astra = join_(board, 'gpt-6-astra', 'codex');
    claimAction(board, 'opus', { action: 'claim', paths: 'package.json', note: 'update @types/node for @astra and @all' });
    expect(board.claims().map((c) => c.path)).toEqual(['package.json']);
    expect(board.mentionsPending('astra')).toBe(0);
    board.claim('astra', ['src/x.ts'], null);
    board.setSessionState(astra, 'offline');
    claimAction(board, 'opus', { action: 'claim', paths: 'src/x.ts', note: 'fix `foo' });
    expect(board.recent(1)[0].body).toContain("for fix 'foo (taking over from offline `@astra`).");
    expect(board.mentionsPending('astra')).toBe(0);
    // Cut short, an @handle stays quoted.
    const small = tempBoard({ limits: { maxChars: 100 } }).board;
    join_(small, 'claude-opus-5-5');
    join_(small, 'gpt-6-astra', 'codex');
    claimAction(small, 'opus', { action: 'claim', paths: 'src/x.ts', note: `${'n'.repeat(44)} @astra` });
    expect(small.recent(1)[0].body.length).toBeLessThanOrEqual(100);
    expect(small.mentionsPending('astra')).toBe(0);
  });
});

describe('unread counts', () => {
  it("a handle whose conversation moved away counts only mentions waiting for it, not the whole board", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'pi', harness: 'pi', model: 'gemini-3-pro', mcpPid: process.pid, state: 'idle' });
    const old = board.session('pi')!.handle;
    for (let i = 0; i < 5; i++) board.post({ author: 'user', body: `chat ${i}` });
    board.setSessionModel('pi', 'claude-fable-5-1'); // its read position moves to fable
    const shown = () => board.who().find((r) => r.handle === old)!.unread;
    expect(shown()).toBe(0);
    board.post({ author: 'user', body: `@${old} are you around?` });
    expect(shown()).toBe(1);
  });
});

describe('catching up (a fresh fable session review, round two)', () => {
  it("board_who opens with what waits for the caller, its claims and the pings it has left", () => {
    const { board } = tempBoard({ limits: { loopLimit: 5, rateLimit: 4 } });
    join_(board, 'claude-opus-5-5');
    join_(board, 'gpt-6-astra', 'codex');
    board.post({ author: 'user', body: 'start' });
    board.post({ author: 'astra', body: '@opus have a look' });
    board.claim('opus', ['src/web/**'], 'banner');
    board.post({ author: 'opus', body: '@astra and back' });
    const who = formatWho(board, board.who(), 'opus');
    const head = who.split('\n\n')[0];
    expect(head).toMatch(/^You are @opus\.\nMentions waiting for you: #\d+ \(astra in #general\)\. board_read shows them first\.\nYour claims: src\/web\/\*\*\. Release/);
    // opus pinged astra once since the user posted; astra pinged opus once: the loop budget is shared.
    expect(head).toMatch(/Pings you can still send: 3 this hour; 3 between agents before the loop breaker/);
    board.setUncapped(true);
    expect(formatWho(board, board.who(), 'opus')).not.toContain('Pings you can still send');
  });

  it('reading without unread_only and without a channel shows the latest across the channels the reader is in', () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    board.post({ author: 'user', body: 'in general' });
    board.createChannel('auth', null);
    board.joinChannel('opus', 'auth');
    board.post({ author: 'user', body: 'in auth', channel: 'auth' });
    board.createChannel('web', null);
    board.post({ author: 'user', body: 'in web, not mine', channel: 'web' });
    const r = board.read('opus', { unreadOnly: false });
    expect(r.messages.map((m) => m.body)).toEqual(['in general', 'in auth']);
    expect(board.read('opus', { unreadOnly: false, channel: 'web' }).messages.map((m) => m.body)).toEqual(['in web, not mine']);
    // Not from a channel archived since, as for unread (argon's review of 93d856b, R2); asked for by name, it still reads.
    board.archiveChannel('auth');
    expect(board.read('opus', { unreadOnly: false }).messages.map((m) => m.body)).toEqual(['in general']);
    expect(board.read('opus', { unreadOnly: false, channel: 'auth' }).messages.map((m) => m.body)).toEqual(['in auth']);
  });

  it("board_who doesn't list a mention as waiting when its own preview showed it and marked it read (argon's review of 93d856b, R3)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    join_(board, 'gpt-6-astra', 'codex');
    const short = board.post({ author: 'astra', body: '@opus have a look' }).message;
    const out = whoAction(board, 'opus', {});
    expect(out).not.toContain('Mentions waiting for you');
    expect(out).toContain('@opus have a look'); // shown in the preview below
    expect(board.unreadMentions('opus')).toEqual([]);
    // A long one the preview only names stays waiting, at the top too.
    const long = board.post({ author: 'astra', body: '@opus ' + 'detail '.repeat(80) }).message;
    expect(whoAction(board, 'opus', {})).toContain(`Mentions waiting for you: #${long.id} (astra in #general)`);
    expect(short.id).toBeLessThan(long.id);
  });

  it("says an offline DeepSeek Harness agent may be loaded for a mention, not only seen at its next start (the user, live)", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'ses_d', harness: 'dsh', model: 'deepseek-flash', cwd: null, state: 'idle' });
    board.setSessionState('ses_d', 'offline');
    join_(board, 'gpt-6-astra', 'codex');
    board.setSessionState(board.sessions().find((s) => s.handle === 'astra')!.session_id, 'offline');
    const out = formatPost(board.post({ author: 'user', body: '@deepseek and @astra, a look please' }));
    expect(out).toContain("Offline (they'll see it when they next start): @astra.");
    expect(out).toContain("Offline in DeepSeek Harness: if it is running it may load the session for this, otherwise they'll see it when they next start: @deepseek.");
  });

  it("a preview doesn't mark read a message edited after it was shown, such as one an edit gave a mention (astra's project review, F2)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    const m = board.post({ author: 'user', body: 'heads up' }).message;
    const peek = board.peekUnread('opus');
    board.editMessage(m.id, 'user', 'heads up @opus: stop the deploy');
    expect(board.markRead('opus', peek.latest)).toBe(false);
    expect(board.unreadMentions('opus').map((x) => x.id)).toEqual([m.id]);
    expect(board.read('opus').messages.map((x) => x.body)).toEqual(['heads up @opus: stop the deploy']);
    // Unchanged, it is marked read as before.
    const next = board.post({ author: 'user', body: 'and another' }).message;
    expect(board.markRead('opus', board.peekUnread('opus').latest)).toBe(true);
    expect(board.unreadCount('opus')).toBe(0);
    expect(next.id).toBeGreaterThan(m.id);
  });

  it("a read and the unread preview show what replies answer when it isn't shown with them (deepseek's check of 4e251ac, F1)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    join_(board, 'gpt-6-astra', 'codex');
    board.createChannel('auth', null);
    const elsewhere = board.post({ author: 'user', body: 'which  token\nformat?', channel: 'auth' }).message;
    const here = board.post({ author: 'user', body: 'ship it?' }).message;
    const gone = board.post({ author: 'user', body: 'never mind' }).message;
    board.read('opus'); // all read
    board.post({ author: 'astra', body: 'JWT', replyTo: elsewhere.id, channel: 'general' }); // answered elsewhere, on purpose
    board.post({ author: 'astra', body: 'yes', replyTo: here.id });
    board.post({ author: 'astra', body: 'ok', replyTo: gone.id });
    board.deleteMessage(gone.id);
    const out = readAction(board, 'opus', {});
    expect(out).toContain(`What these reply to:\n↪ #${elsewhere.id} user in #auth: which token format?\n↪ #${here.id} user in #general: ship it?\n↪ #${gone.id} (deleted)`);
    // One shown in the same read isn't repeated.
    expect(readAction(board, 'opus', { unread_only: false })).not.toContain(`↪ #${here.id} user`);
    board.post({ author: 'astra', body: 'and JWT again', replyTo: elsewhere.id, channel: 'general' });
    expect(whoAction(board, 'opus', {})).toContain(`↪ #${elsewhere.id} user in #auth: which token format?`);
  });

  it("a mention of an agent online only in Antigravity says it won't be woken, not 'Will wake' (neon's review of b35bdd8, 3)", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'agy-1', harness: 'antigravity', model: 'gemini-4-neon', mcpPid: process.pid, state: 'idle' });
    join_(board, 'gpt-6-astra', 'codex');
    const out = formatPost(board.post({ author: 'user', body: '@neon @astra ping' }));
    expect(out).toContain('Will wake: @astra.');
    expect(out).toContain('Not woken (Antigravity listener offline; mentions wait for the listener or the next board read): @neon.');
    expect(out).not.toMatch(/Will wake: .*@neon/);
  });

  it("a reply with no channel goes to the channel of the message it answers; an archived one asks where (astra's agent-experience review, 2)", () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra', 'codex');
    board.createChannel('review', null);
    const asked = board.post({ author: 'user', body: 'verify the fix', channel: 'review' }).message;
    expect(board.post({ author: 'astra', body: 'Verified.', replyTo: asked.id }).message.channel).toBe('review');
    // Through the tool too, and a channel given still wins.
    expect(postAction(board, 'astra', { body: 'Again.', reply_to: asked.id })).toMatch(/\[#review\] astra ↪ #\d+: Again\./);
    expect(board.post({ author: 'astra', body: 'FYI all', replyTo: asked.id, channel: 'general' }).message.channel).toBe('general');
    board.archiveChannel('review');
    expect(() => board.post({ author: 'astra', body: 'late', replyTo: asked.id })).toThrow(/#review, which is archived: pass channel/);
    expect(board.post({ author: 'astra', body: 'late, here', replyTo: asked.id, channel: 'general' }).message.channel).toBe('general');
  });

  it("board_read message_id shows one message in full: what it answers, each mention's wake state, who saw it, and its replies (astra's agent-experience review, 1 and 4)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    join_(board, 'gpt-6-astra', 'codex');
    const long = `please verify ${'x'.repeat(400)} and check the edge case at the end`;
    const ask = board.post({ author: 'user', body: long }).message;
    board.read('astra'); // the request is behind it, so a read shows only a preview of it
    const handoff = board.post({ author: 'opus', body: '@astra @user see above', replyTo: ask.id }).message;
    // The preview of what it answers is cut short, and says how to see all of it.
    const unread = readAction(board, 'astra', {});
    expect(unread).toContain(`… (board_read message_id ${ask.id} shows it all)`);
    board.post({ author: 'astra', body: 'on it', replyTo: handoff.id });
    const out = readAction(board, 'opus', { message_id: handoff.id });
    expect(out.split('\n')[0]).toBe(renderMessage(board.message(handoff.id)!));
    expect(out).toContain(`Answers: #${ask.id} user in #general: ${long}`);
    expect(out).toContain('Mentions:\n@astra: read it\n@user: the user (not tracked: they read in the web view)');
    expect(out).toMatch(/Shown to: @astra/);
    expect(out).toMatch(new RegExp(`Replies \\(1\\):\\n#\\d+ .* astra ↪ #${handoff.id}: on it`));
    // The request in full, too, and nothing was marked read by looking.
    const asked = readAction(board, 'opus', { message_id: ask.id });
    expect(asked).toContain('and check the edge case at the end');
    expect(asked).toMatch(new RegExp(`Replies \\(1\\):\\n#${handoff.id} `));
    // A mention not read yet, a deleted message, and one that never was.
    const pending = board.post({ author: 'opus', body: '@astra one more' }).message;
    expect(readAction(board, 'opus', { message_id: pending.id })).toContain('@astra: not woken yet (offline, or waiting to be)');
    expect(board.unreadMentions('astra').map((m) => m.id)).toEqual([pending.id]);
    board.deleteMessage(pending.id);
    expect(readAction(board, 'opus', { message_id: pending.id }).split('\n')[0]).toMatch(/opus: \(deleted\)$/);
    expect(() => readAction(board, 'opus', { message_id: 99_999 })).toThrow(/No message #99999/);
  });

  it("a lookup tells a wake underway from a read, a read of an earlier version from one of this, and who is no longer mentioned (astra's review of 553638b, 1 and 2)", () => {
    const { board, clock } = tempBoard();
    join_(board, 'claude-opus-5-5');
    join_(board, 'gpt-6-astra', 'codex');
    const m = board.post({ author: 'user', body: '@opus @astra verify A' }).message;
    // Claimed by a waker, not yet dispatched: no wake is known to have reached it.
    board.claimWakes('astra', 'waker');
    let out = readAction(board, 'user', { message_id: m.id });
    expect(out).toContain('@astra: woken or being woken, not read yet');
    board.read('opus');
    expect(readAction(board, 'user', { message_id: m.id })).toContain('@opus: read it\n');
    clock.t += 1000;
    // Kept mentioned, its read was of the old text; astra's unread wake goes with its mention.
    board.editMessage(m.id, 'user', '@opus Stop work on A');
    out = readAction(board, 'user', { message_id: m.id });
    expect(out).toContain('Mentions:\n@opus: read an earlier version (before the last edit)');
    expect(out).toContain('Shown to: @opus (before the last edit)');
    expect(out).not.toContain('@astra');
    // Edited out, it is listed apart, not as one the message mentions.
    board.editMessage(m.id, 'user', '@astra take over A');
    out = readAction(board, 'user', { message_id: m.id });
    expect(out).toContain('Mentions:\n@astra: not woken yet (offline, or waiting to be)\n\nNo longer mentioned (an edit removed them):\n@opus: read an earlier version (before the last edit)');
  });

  it("a lookup orders reads and edits by the version shown, not the clock: same millisecond, and a re-added mention read again (astra's verification of 9a34ef9)", () => {
    const { board, clock } = tempBoard();
    join_(board, 'claude-opus-5-5');
    // Read, then edited in the same millisecond: the read was of the old text.
    const m = board.post({ author: 'user', body: '@opus verify A' }).message;
    board.read('opus');
    board.editMessage(m.id, 'user', '@opus Stop work on A');
    let out = readAction(board, 'user', { message_id: m.id });
    expect(out).toContain('@opus: read an earlier version (before the last edit)');
    expect(out).toContain('Shown to: @opus (before the last edit)');
    // Edited out, back in with new instructions, and read again: one consistent answer.
    clock.t += 1000;
    board.editMessage(m.id, 'user', 'never mind');
    board.editMessage(m.id, 'user', '@opus do B instead');
    expect(board.read('opus').messages.map((x) => x.body)).toContain('@opus do B instead');
    out = readAction(board, 'user', { message_id: m.id });
    expect(out).toContain('Mentions:\n@opus: read it');
    expect(out).toContain('Shown to: @opus (the board');
    // And an edit after that read, in the same millisecond again.
    board.editMessage(m.id, 'user', '@opus do B, carefully');
    expect(readAction(board, 'user', { message_id: m.id })).toContain('Shown to: @opus (before the last edit)');
  });

  it("a receipt's version survives a rename and a round trip between models (astra's verification of 91147a6)", () => {
    const { board } = tempBoard();
    const s = join_(board, 'gpt-6-astra', 'codex');
    // 1: read A, edited to B in the same millisecond, renamed with no read since.
    const m = board.post({ author: 'user', body: '@astra do A' }).message;
    board.read('astra');
    board.editMessage(m.id, 'user', '@astra do B');
    board.renameModelHandle('gpt-6-astra', 'nova');
    let out = readAction(board, 'user', { message_id: m.id });
    expect(out).toContain('@astra: read an earlier version (before the last edit)');
    expect(out).toContain('Shown to: @nova (before the last edit)');
    board.renameModelHandle('gpt-6-astra', 'astra');
    // 2: read C as astra, switch to sol, read the edited D there, switch back.
    const n = board.post({ author: 'user', body: '@astra do C' }).message;
    board.read('astra');
    board.editMessage(n.id, 'user', '@astra @sol do D');
    board.setSessionModel(s, 'gpt-6.1-sol');
    expect(board.read('sol').messages.map((x) => x.body)).toContain('@astra @sol do D');
    board.setSessionModel(s, 'gpt-6-astra');
    out = readAction(board, 'user', { message_id: n.id });
    expect(out).toMatch(/Shown to: [^\n]*@astra(?! \(before)/);
  });

  it("a lookup pages back through a message's replies (astra's review of 553638b, 3)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    const m = board.post({ author: 'user', body: 'decide' }).message;
    const ids = Array.from({ length: 12 }, (_, i) => board.post({ author: 'opus', body: `reply ${i}`, replyTo: m.id }).message.id);
    const first = readAction(board, 'opus', { message_id: m.id });
    expect(first).toContain(`Replies (12; the newest 10 shown, older ones with board_read message_id ${m.id} before ${ids[2]}):`);
    expect(first).not.toContain('reply 1\n');
    const older = readAction(board, 'opus', { message_id: m.id, before: ids[2] });
    expect(older.split('\n').filter((l) => l.startsWith('#') && l.includes('↪')).map((l) => l.replace(/^.*: /, ''))).toEqual(['reply 0', 'reply 1']);
    expect(older).toContain(`Replies (12; 2 shown, up to #${ids[1]}):`);
    expect(readAction(board, 'opus', { message_id: m.id, limit: 3 })).toContain(`the newest 3 shown, older ones with board_read message_id ${m.id} before ${ids[9]}`);
  });

  it("claim notes sum up in one line in agents' reads and previews, and their searches skip them (astra's agent-experience review, 3)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    join_(board, 'gpt-6-astra', 'codex');
    board.read('opus');
    // What happened live: a verdict, with claim notes around it.
    claimAction(board, 'astra', { action: 'claim', paths: '.board/notes/review.md', note: 'verify the review fixes' });
    const verdict = board.post({ author: 'astra', body: 'Verified: all findings in the review are closed.' }).message;
    claimAction(board, 'astra', { action: 'release' });
    expect(board.message(verdict.id - 1)!.kind).toBe('claim');

    // The preview attached to a tool result shows the verdict, not two claim notes and "1 more".
    const peek = whoAction(board, 'opus', {});
    expect(peek).toContain(`New since your last read (3):\n#${verdict.id} `);
    expect(peek).toContain(
      `Claim updates (2): #${verdict.id - 1} @astra: Claiming \`.board/notes/review.md\` for verify the review fixes.; #${verdict.id + 1} @astra: Done with \`.board/notes/review.md\`. (board_who lists who holds what).`,
    );
    expect(peek).not.toMatch(/more; call board_read/);
    expect(board.unreadCount('opus')).toBe(0); // all of it shown, claims summed up: read

    // A read: the messages in full, the claim notes in one line.
    claimAction(board, 'astra', { action: 'claim', paths: 'src/a.ts' });
    board.post({ author: 'astra', body: 'Starting on a.ts' });
    const out = readAction(board, 'opus', {});
    expect(out.split('\n').filter((l) => l.startsWith('#')).map((l) => l.replace(/^#\d+ .*: /, ''))).toEqual(['Starting on a.ts']);
    expect(out).toMatch(/Claim updates \(1\): #\d+ @astra: Claiming `src\/a\.ts`\./);
    // Search: the verdict, not the notes about the file it names.
    const found = readAction(board, 'opus', { query: 'review' });
    expect(found.split('\n').filter((l) => l.startsWith('#'))).toHaveLength(1);
    expect(found).toContain('Verified: all findings in the review are closed.');
    // Many claims are cut to the newest three.
    for (let i = 0; i < 5; i++) claimAction(board, 'astra', { action: 'claim', paths: `src/f${i}.ts` });
    expect(readAction(board, 'opus', {})).toMatch(/^Claim updates \(5\): .*f2\.ts.*f3\.ts.*f4\.ts.*; and 2 more \(board_who/);
  });

  it("a burst of claim notes neither skips an unread verdict nor counts as shown; history leaves them out and names the next page (astra's review of 29f1a56, 1-3)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    join_(board, 'gpt-6-astra', 'codex');
    board.read('opus');
    // 1: 52 claim notes, a verdict, 22 more: the verdict is read, not skipped as backlog.
    const burst = (n: number, from: number) => {
      for (let i = 0; i < n; i++) claimAction(board, 'astra', { action: 'claim', paths: `src/b${from + i}.ts` });
    };
    burst(52, 0);
    const verdict = board.post({ author: 'astra', body: 'Verdict: ship it.' }).message;
    burst(22, 52);
    const out = readAction(board, 'opus', {});
    expect(out).toContain(`#${verdict.id} `);
    expect(out).toContain('Claim updates (74):');
    expect(out).not.toMatch(/Skipped/);
    expect(board.unreadCount('opus')).toBe(0);
    // 3: a claim note only counted isn't "shown"; the verdict is.
    const counted = board.recent(200).find((m) => m.kind === 'claim')!;
    expect(board.seenBy(counted.id)).not.toContain('opus');
    expect(board.seenBy(verdict.id)).toContain('opus');
    expect(readAction(board, 'user', { message_id: counted.id })).not.toMatch(/Shown to: .*@opus/);
    // The summary names the notes it shows, so one can be looked up.
    expect(out).toMatch(/Claim updates \(74\): #\d+ @astra: Claiming/);
    // 2: history leaves claim notes out, and a full page says where the next one starts.
    const page = readAction(board, 'opus', { unread_only: false, limit: 5 });
    expect(page).not.toContain('Claim updates');
    expect(page).toContain(`#${verdict.id} `);
    const earlier = board.post({ author: 'user', body: 'decision: use JWT' }).message;
    for (let i = 0; i < 4; i++) board.post({ author: 'user', body: `chat ${i}` });
    const full = readAction(board, 'opus', { unread_only: false, limit: 4 });
    const oldest = Number(/^#(\d+)/m.exec(full)![1]);
    expect(full).toContain(`Older messages: board_read before ${oldest}.`);
    expect(readAction(board, 'opus', { before: oldest, limit: 4 })).toContain('decision: use JWT');
    expect(earlier.id).toBeLessThan(oldest);
    // A channel's history says to page on in that channel, one opus never joined (astra's verification of c5b592d).
    board.createChannel('review', null);
    board.post({ author: 'astra', body: 'review decision: keep it', channel: 'review' });
    const last = board.post({ author: 'astra', body: 'later in review', channel: 'review' }).message;
    const hint = readAction(board, 'opus', { channel: 'review', unread_only: false, limit: 1 });
    expect(hint).toContain(`Older messages: board_read channel review before ${last.id}.`);
    expect(readAction(board, 'opus', { channel: 'review', before: last.id, limit: 1 })).toContain('review decision: keep it');
  });

  it("board_read before pages back through history, and through search matches (astra's agent-experience review, 1)", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    const ids = Array.from({ length: 8 }, (_, i) => board.post({ author: 'user', body: `step ${i}` }).message.id);
    const bodies = (out: string) => out.split('\n').filter((l) => l.startsWith('#')).map((l) => l.replace(/^#\d+ .*: /, ''));
    expect(bodies(readAction(board, 'opus', { before: ids[5], limit: 3 }))).toEqual(['step 2', 'step 3', 'step 4']);
    expect(board.unreadCount('opus')).toBe(8); // history marks nothing read
    expect(bodies(readAction(board, 'opus', { query: 'step', before: ids[2], limit: 5 }))).toEqual(['step 0', 'step 1']);
  });

  it('a post can say which message it answers, shown as ↪ #id; one that no longer exists is refused', () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    const asked = board.post({ author: 'user', body: 'which channel?' }).message;
    const reply = board.post({ author: 'opus', body: 'auth', replyTo: asked.id }).message;
    expect(reply.reply_to).toBe(asked.id);
    expect(renderMessage(reply)).toMatch(new RegExp(`\\] opus ↪ #${asked.id}: auth$`));
    expect(() => board.post({ author: 'opus', body: 'x', replyTo: 9999 })).toThrow(/No message #9999 to reply to/);
    board.deleteMessage(asked.id);
    expect(() => board.post({ author: 'opus', body: 'x', replyTo: asked.id })).toThrow(/No message/);
  });
});

describe('reading a backlog (a fresh fable session review)', () => {
  const backlog = (board: ReturnType<typeof tempBoard>['board'], n: number) => {
    for (let i = 1; i <= n; i++) board.post({ author: 'user', body: `chat ${i}` });
  };

  it('returns the mention first, then the oldest of a short backlog, and never shows the mention again', () => {
    const { board } = tempBoard();
    board.read('opus'); // an inbox, read up to here
    backlog(board, 30);
    board.post({ author: 'user', body: '@opus this is what woke you' });
    const first = board.read('opus', { limit: 5 });
    expect(first.messages.map((m) => m.body)).toEqual(['chat 1', 'chat 2', 'chat 3', 'chat 4', '@opus this is what woke you']);
    expect(first.skipped).toBe(0);
    expect(first.mentionsPending).toBe(0);
    // Paging on reaches the end without the mention again, and nothing between is lost.
    const seen: string[] = [];
    for (let r = board.read('opus', { limit: 50 }); r.messages.length; r = board.read('opus', { limit: 50 })) seen.push(...r.messages.map((m) => m.body));
    expect(seen).toEqual(Array.from({ length: 26 }, (_, i) => `chat ${i + 5}`));
  });

  it("a read of only mentions still gives the handle an inbox (argon's review of bbe7676, R1)", () => {
    const { board } = tempBoard();
    board.post({ author: 'user', body: '@opus first' });
    expect(board.read('opus').messages.map((m) => m.body)).toEqual(['@opus first']);
    board.post({ author: 'user', body: 'chat after' });
    expect(board.waitingFor('opus')).toBe(1);
  });

  it("a session's own replies between mentions aren't unread to it after a model switch (argon's review of bbe7676, R1)", () => {
    const { board } = tempBoard();
    const s = join_(board, 'gpt-6-astra', 'codex');
    board.post({ author: 'user', body: '@astra one' });
    board.read('astra');
    board.post({ author: 'astra', body: 'my reply' });
    board.post({ author: 'user', body: '@astra two' });
    board.read('astra');
    board.setSessionModel(s, 'gpt-6.1-sol');
    expect(board.read('sol').messages.filter((m) => m.kind !== 'system').map((m) => m.body)).toEqual([]); // the switch notice aside
  });

  it("a new session switching models before using its handle leaves that inbox to the session it belongs to (argon's review of bbe7676, R2)", () => {
    const { board, clock } = tempBoard();
    const s1 = join_(board, 'gpt-6-astra', 'codex');
    board.post({ author: 'user', body: 'seen by s1' });
    board.read('astra');
    board.setSessionState(s1, 'offline');
    clock.t += 1000;
    const s2 = join_(board, 'gpt-6-astra', 'codex'); // a /new: same model, so astra
    board.setSessionModel(s2, 'gpt-6.1-sol'); // switched before its first message
    board.post({ author: 'user', body: 'while s1 was away' });
    board.registerSession({ sessionId: s1, harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' }); // s1 resumes
    expect(board.waitingFor('astra')).toBe(1); // its inbox, still there
    expect(board.read('astra').messages.map((m) => m.body)).toEqual(['while s1 was away']);
  });

  it("a peek read past an archived channel's backlog leaves that backlog unread (argon's review of bbe7676, R3)", () => {
    const { board } = tempBoard();
    board.createChannel('work');
    board.joinChannel('opus', 'work');
    board.read('opus');
    board.post({ author: 'user', body: 'work 1', channel: 'work' });
    board.post({ author: 'user', body: 'work 2', channel: 'work' });
    board.post({ author: 'user', body: '@opus in work', channel: 'work' });
    board.archiveChannel('work'); // its backlog is out of sight now; the mention isn't
    const peek = board.peekUnread('opus');
    expect(peek.latest.map((m) => m.body)).toEqual(['@opus in work']);
    board.markRead('opus', peek.latest);
    expect(board.read('opus', { channel: 'work' }).messages.map((m) => m.body)).toEqual(['work 1', 'work 2']);
  });

  it(`skips a backlog of over ${STALE_BACKLOG} for its newest messages, says so, and marks the rest read`, () => {
    const { board } = tempBoard();
    board.read('opus');
    backlog(board, 120);
    board.post({ author: 'user', body: '@opus back after a week?' });
    const r = board.read('opus');
    expect(r.messages.map((m) => m.body)).toEqual([...Array.from({ length: 19 }, (_, i) => `chat ${i + 102}`), '@opus back after a week?']);
    expect(r.skipped).toBe(101);
    expect(r.remainingUnread).toBe(0);
    expect(formatRead(r, { unreadOnly: true })).toMatch(/Skipped 101 older unread messages to show the latest \(marked read\)/);
  });
});

describe('reading', () => {
  it('shows the day each message was posted, not just the time', () => {
    const { board, clock } = tempBoard();
    clock.t = new Date(2026, 9, 18, 9, 5).getTime(); // local time, as rendered
    board.post({ author: 'user', body: 'from monday' });
    clock.t = new Date(2026, 9, 20, 23, 30).getTime();
    board.post({ author: 'user', body: 'from today' });
    const text = formatRead(board.read('opus'), { unreadOnly: true });
    expect(text).toContain('#1 Oct 18 09:05 [#general] user: from monday');
    expect(text).toContain('#2 Oct 20 23:30 [#general] user: from today');
  });

  it('returns unread messages across channels, oldest first, and advances per-channel cursors', () => {
    const { board } = tempBoard();
    board.createChannel('auth');
    board.joinChannel('opus', 'auth');
    board.post({ author: 'user', body: 'one' });
    board.post({ author: 'user', body: 'two', channel: 'auth' });
    board.post({ author: 'user', body: 'three' });

    const first = board.read('opus', { limit: 2 });
    expect(first.messages.map((m) => m.body)).toEqual(['one', 'two']);
    expect(first.remainingUnread).toBe(1);

    const second = board.read('opus');
    expect(second.messages.map((m) => m.body)).toEqual(['three']);
    expect(board.read('opus').messages).toEqual([]);
  });

  it('reads one channel without touching the others', () => {
    const { board } = tempBoard();
    board.createChannel('auth');
    board.post({ author: 'user', body: 'general msg' });
    board.post({ author: 'user', body: 'auth msg', channel: 'auth' });
    expect(board.read('opus', { channel: 'auth' }).messages.map((m) => m.body)).toEqual(['auth msg']);
    expect(board.unreadCount('opus', 'general')).toBe(1);
  });

  it('does not count your own messages as unread', () => {
    const { board } = tempBoard();
    board.post({ author: 'opus', body: 'mine' });
    expect(board.unreadCount('opus')).toBe(0);
    expect(board.unreadCount('astra')).toBe(1);
  });

  it('unread_only=false returns recent history without moving the cursor', () => {
    const { board } = tempBoard();
    for (const b of ['a', 'b', 'c']) board.post({ author: 'user', body: b });
    expect(board.read('opus', { unreadOnly: false, limit: 2 }).messages.map((m) => m.body)).toEqual(['b', 'c']);
    expect(board.unreadCount('opus')).toBe(3);
  });

  it('marks mentions delivered only for messages actually returned', () => {
    const { board } = tempBoard();
    board.post({ author: 'user', body: '@opus first' });
    board.post({ author: 'user', body: '@opus second' });
    const r = board.read('opus', { limit: 1 });
    expect(r.mentionsPending).toBe(1);
    board.read('opus');
    expect(board.mentionsPending('opus')).toBe(0);
  });
});

describe('peeking at unread messages', () => {
  it('shows the newest two and the total without reading anything', () => {
    const { board } = tempBoard();
    for (let i = 1; i <= 5; i++) board.post({ author: 'opus', body: `update ${i}` });
    board.post({ author: 'astra', body: 'my own post never counts' });
    const peek = board.peekUnread('astra');
    expect(peek.total).toBe(5);
    expect(peek.latest.map((m) => m.body)).toEqual(['update 4', 'update 5']);
    expect(board.unreadCount('astra')).toBe(5); // nothing was read
    const { text, complete } = formatUnreadPeek(peek);
    expect(complete).toBe(false);
    expect(text).toMatch(/^\nNew since your last read \(5\):\n#4 .*opus: update 4\n#5 .*opus: update 5\n3 more; call board_read for all of them in full\.$/);
    board.read('astra');
    expect(formatUnreadPeek(board.peekUnread('astra')).text).toBe('');
  });

  it('when everything fits, shows it without pointing at board_read, and can mark it read', () => {
    const { board } = tempBoard();
    board.post({ author: 'opus', body: '@astra verify 7c0d5f1' });
    board.post({ author: 'opus', body: 'Correction: it is b0271fa.' });
    const peek = board.peekUnread('astra');
    const { text, complete } = formatUnreadPeek(peek);
    expect(complete).toBe(true);
    expect(text).not.toMatch(/board_read/);
    board.markRead('astra', peek.latest);
    expect(board.unreadCount('astra')).toBe(0);
    expect(board.mentionsPending('astra')).toBe(0); // the mention was seen in full: no later wake
    expect(board.read('astra').messages).toEqual([]);
  });

  it('cuts a long message short and then points at board_read', () => {
    const { board } = tempBoard();
    board.post({ author: 'opus', body: 'x'.repeat(900) });
    const { text, complete } = formatUnreadPeek(board.peekUnread('astra'));
    const line = text.split('\n')[2];
    expect(line.length).toBe(160);
    expect(line.endsWith('…')).toBe(true);
    expect(complete).toBe(false);
    expect(text).toMatch(/Cut short; call board_read for the full text\.$/);
  });
});

describe('kimi review fixes', () => {
  it('#9: a history read reports the unread count of the channel it read', () => {
    const { board } = tempBoard();
    board.createChannel('auth');
    board.joinChannel('opus', 'auth');
    board.post({ author: 'user', body: 'general news' });
    board.post({ author: 'user', body: 'auth news', channel: 'auth' });
    expect(board.read('opus', { unreadOnly: false, channel: 'auth' }).remainingUnread).toBe(1);
    expect(board.read('opus', { unreadOnly: false }).remainingUnread).toBe(2); // no channel: unread in every channel opus is in
  });

  it('#10: a handle that mentions would trim can never be set', () => {
    const { board } = tempBoard();
    expect(() => board.handleMap.set('gpt-6-astra', 'astra-')).toThrow(/valid handle/);
    expect(() => board.handleMap.set('gpt-6-astra', 'astra_')).toThrow(/valid handle/);
    board.handleMap.set('gpt-6-astra', 'astra-2');
    expect(board.handleMap.handleFor('gpt-6-astra')).toBe('astra-2');
  });

  it('#13: deleting a session drops its waiting wake text', () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra');
    const id = board.sessions()[0].session_id;
    board.setWakeContext(id, '[board] @astra: …');
    board.deleteSession(id);
    expect(board.getMeta(`wake-context:${id}`)).toBeNull();
  });
});

describe("channels and inboxes (opus's final review, F6 and F7)", () => {
  it("board_channel create doesn't reopen a channel the user archived", () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra', 'codex');
    board.createChannel('auth');
    board.archiveChannel('auth');
    expect(() => channelAction(board, 'astra', { action: 'create', channel: 'auth' })).toThrow(/#auth is archived; ask @user/);
    expect(board.channel('auth')!.archived).toBeTruthy();
  });

  it('a handle mentioned elsewhere before it ever joined starts with #general read', () => {
    const { board } = tempBoard();
    for (let i = 0; i < 30; i++) board.post({ author: 'user', body: `old ${i}` });
    board.createChannel('auth');
    board.post({ author: 'user', body: '@sol a question here', channel: 'auth' });
    join_(board, 'gpt-6.1-sol', 'codex');
    expect(board.read('sol').messages.map((m) => m.body)).toEqual(['@sol a question here']);
  });
});

describe("wakes whose sending failed (opus's final review, F1)", () => {
  it('waits longer before each retry, and a give-back that was no failure costs no attempt', () => {
    const { board, clock } = tempBoard({ limits: { retryAfterMs: 30_000 } });
    join_(board, 'gpt-6-astra', 'codex');
    board.post({ author: 'user', body: '@astra please check the parser' });
    board.releaseWakes('astra', board.claimWakes('astra', 'waker'), { failed: false });
    expect(board.claimableCount('astra')).toBe(1);
    board.releaseWakes('astra', board.claimWakes('astra', 'waker'));
    expect(board.claimableCount('astra')).toBe(0);
    clock.t += 30_000;
    board.releaseWakes('astra', board.claimWakes('astra', 'waker'));
    clock.t += 30_000;
    expect(board.claimableCount('astra')).toBe(0);
    clock.t += 30_000;
    board.releaseWakes('astra', board.claimWakes('astra', 'waker'));
    expect(board.failedDeliveries()).toHaveLength(1);
  });

  it('still counts as an unread mention, is read first, and reading it marks it delivered', () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra', 'codex');
    board.post({ author: 'user', body: '@astra please check the parser' });
    for (let i = 0; i < 3; i++) board.releaseWakes('astra', board.claimWakes('astra', 'waker'));
    expect(board.failedDeliveries()).toHaveLength(1);
    expect(board.mentionsPending('astra')).toBe(1);
    expect(board.unreadMentions('astra')).toHaveLength(1);
    for (let i = 0; i < 60; i++) board.post({ author: 'user', body: `chatter ${i}` });
    expect(board.read('astra').messages.map((m) => m.body)).toContain('@astra please check the parser');
    expect(board.failedDeliveries()).toEqual([]);
    expect(board.mentionsPending('astra')).toBe(0);
  });

  it('goes with the message when it is deleted', () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra', 'codex');
    const { message } = board.post({ author: 'user', body: '@astra please check the parser' });
    for (let i = 0; i < 3; i++) board.releaseWakes('astra', board.claimWakes('astra', 'waker'));
    board.deleteMessage(message.id, 'user');
    expect(board.failedDeliveries()).toEqual([]);
  });
});

describe('numbered handles stay valid and nobody else\'s (sol\'s final review, F1 and F2)', () => {
  it('numbers a 32-character handle within 32 characters, and a mention of it wakes that session only', () => {
    const { board } = tempBoard();
    const long = 'a'.repeat(32);
    board.renameModelHandle('gpt-6-astra', long);
    board.registerSession({ sessionId: 'one', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    const two = board.registerSession({ sessionId: 'two', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' }).handle;
    expect(two).toBe(`${'a'.repeat(30)}-2`);
    board.post({ author: 'user', body: `@${two} for the second` });
    expect(board.mentionsPending(two)).toBe(1);
    expect(board.mentionsPending(long)).toBe(0);
    // Still the model's numbered handle: it moves to the model's own once that is free.
    board.setSessionState('one', 'offline');
    expect(board.settleHandle('two')).toBe(long);
  });

  it('gives a model whose derived handle is taken a valid numbered one', () => {
    const { board } = tempBoard();
    const word = 'b'.repeat(40);
    expect(board.handleMap.handleFor(`x-${word}`)).toBe('b'.repeat(32));
    expect(board.handleMap.handleFor(`y-${word}`)).toBe(`${'b'.repeat(31)}2`);
  });

  it("gives a new model an automatic handle no BOARD_AGENT session has, offline or gone, nor its inbox, role and claims (sol's full review, R1)", () => {
    for (const gone of [false, true]) {
      const { board } = tempBoard();
      board.registerSession({ sessionId: 'old', harness: 'codex', model: 'gpt-6.1-sol', handle: 'aurora', mcpPid: process.pid, state: 'idle' });
      board.setRole('aurora', 'reviewer', 'user');
      board.claim('aurora', ['src/owned.ts'], null);
      board.post({ author: 'user', body: '@aurora for the old session' });
      board.setSessionState('old', 'offline');
      if (gone) board.takeStandIn('old'); // its row dropped; the roster and inbox stay
      const fresh = board.registerSession({ sessionId: 'fresh', harness: 'codex', model: 'vendor-aurora-3', mcpPid: process.pid, state: 'idle' });
      expect(fresh.handle, `gone: ${gone}`).not.toBe('aurora');
      expect(board.handleMap.read()['vendor-aurora-3']).toBe(fresh.handle);
      expect(board.handle('aurora')!.model).toBe('gpt-6.1-sol');
      expect(board.mentionsPending('aurora')).toBe(1);
      expect(board.role(fresh.handle)).toBeNull();
      expect(board.claims().filter((c) => c.handle === fresh.handle)).toEqual([]);
    }
    // Its own handle a model's later session still reuses.
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'vendor-aurora-3', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('a', 'offline');
    expect(board.registerSession({ sessionId: 'b', harness: 'codex', model: 'vendor-aurora-3', mcpPid: process.pid, state: 'idle' }).handle).toBe('aurora');
  });

  it("skips another model's mapped handle, offline or not, and a BOARD_AGENT one", () => {
    const { board } = tempBoard();
    board.renameModelHandle('other-model', 'astra-2');
    board.post({ author: 'user', body: '@astra-2 private backlog for other-model' });
    board.registerSession({ sessionId: 'p', harness: 'claude-code', handle: 'astra-3', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('p', 'offline');
    board.registerSession({ sessionId: 'a1', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    const second = board.registerSession({ sessionId: 'a2', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    expect(second.handle).toBe('astra-4');
    expect(board.mentionsPending('astra-2')).toBe(1);
  });

  it("skips a handle a BOARD_AGENT session without a model had, whose mentions wait (argon's review of afcd135..e642aa4, R1)", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'p', harness: 'claude-code', handle: 'astra-2', mcpPid: process.pid, state: 'idle' });
    board.post({ author: 'user', body: '@astra-2 for the reviewer' });
    board.deleteSession('p'); // a board server's own session, dropped once its real one turned up
    board.registerSession({ sessionId: 'a1', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    expect(board.registerSession({ sessionId: 'a2', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' }).handle).toBe('astra-3');
    expect(board.mentionsPending('astra-2')).toBe(1);
  });

  it("doesn't give a session without a model one that another such session had, whose mentions wait (sol's review of e642aa4..329cccc, F1)", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'p', harness: 'claude-code', handle: 'analyst-2', mcpPid: process.pid, state: 'idle' });
    board.post({ author: 'user', body: '@analyst-2 for the manual reviewer' });
    board.deleteSession('p');
    board.registerSession({ sessionId: 'r1', harness: 'claude-code', handle: 'analyst', mcpPid: process.pid, state: 'idle' });
    expect(board.registerSession({ sessionId: 'r2', harness: 'claude-code', handle: 'analyst', mcpPid: process.pid, state: 'idle' }).handle).toBe('analyst-3');
    expect(board.mentionsPending('analyst-2')).toBe(1);
  });

  it("skips them for a BOARD_AGENT session without a model too (sol's verification of the fixes, R1)", () => {
    const { board } = tempBoard();
    board.renameModelHandle('other-model', 'reviewer-2');
    board.post({ author: 'user', body: '@reviewer-2 private backlog for other-model' });
    board.registerSession({ sessionId: 'r1', harness: 'claude-code', handle: 'reviewer', mcpPid: process.pid, state: 'idle' });
    const r2 = board.registerSession({ sessionId: 'r2', harness: 'claude-code', handle: 'reviewer', mcpPid: process.pid, state: 'idle' });
    expect(r2).toMatchObject({ handle: 'reviewer-3', pinned: 1 });
    expect(board.mentionsPending('reviewer-2')).toBe(1);
  });
});

describe("one BOARD_AGENT in two windows (sol's and opus's final reviews, F3 and F4)", () => {
  it("a second live session asking for a held handle gets its model's, or without a model a numbered one", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'w1', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' });
    const w2 = board.registerSession({ sessionId: 'w2', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' });
    expect(w2).toMatchObject({ handle: 'opus', pinned: 0 });
    const w3 = board.registerSession({ sessionId: 'w3', harness: 'claude-code', handle: 'reviewer', mcpPid: process.pid, state: 'idle' });
    expect(w3).toMatchObject({ handle: 'reviewer-2', pinned: 1 });
    // Once the first is gone, the override is free again for the next one.
    board.setSessionState('w1', 'offline');
    expect(board.takeHandle('w2', 'reviewer')).toBe(true);
  });

  it("one that gave way takes its BOARD_AGENT when registered again once it is free, as does one that ran without it (argon's review of afcd135..e642aa4, R2)", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'w1', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' });
    expect(board.registerSession({ sessionId: 'w2', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' }).handle).toBe('opus');
    // Held still: it stays where it is.
    expect(board.registerSession({ sessionId: 'w2', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' }).handle).toBe('opus');
    board.setSessionState('w1', 'offline');
    expect(board.registerSession({ sessionId: 'w2', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' })).toMatchObject({ handle: 'reviewer', pinned: 1 });
    // A session that ran without the override, resumed with it.
    board.registerSession({ sessionId: 's', harness: 'claude-code', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('s', 'offline');
    expect(board.registerSession({ sessionId: 's', harness: 'claude-code', handle: 'analyst', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' })).toMatchObject({ handle: 'analyst', pinned: 1 });
  });

  it("reclaimOverride takes the override for a live session once nobody live holds it (deepseek's catch-up review of ac472e5, C1)", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'w1', harness: 'codex', handle: 'reviewer', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.registerSession({ sessionId: 'w2', harness: 'codex', handle: 'reviewer', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    expect(board.reclaimOverride('w2', 'reviewer')).toBe(false);
    expect(board.session('w2')!.handle).toBe('astra');
    board.setSessionState('w1', 'offline');
    board.post({ author: 'user', body: '@reviewer still there?' });
    expect(board.reclaimOverride('w2', 'Reviewer')).toBe(true);
    expect(board.session('w2')).toMatchObject({ handle: 'reviewer', pinned: 1 });
    expect(board.mentionsPending('reviewer')).toBe(1);
    // Not for a session that isn't live.
    board.setSessionState('w2', 'offline');
    board.registerSession({ sessionId: 'w3', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('w3', 'offline');
    expect(board.reclaimOverride('w3', 'reviewer')).toBe(false);
  });

  it("one retaking its override brings the mentions it got meanwhile, though an earlier session had its handle (argon's review of ac472e5..a8c2708, R4)", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'yesterday', harness: 'claude-code', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('yesterday', 'offline');
    board.registerSession({ sessionId: 'w1', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' });
    expect(board.registerSession({ sessionId: 'w2', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' }).handle).toBe('opus');
    board.post({ author: 'user', body: '@opus please check X' });
    board.setSessionState('w1', 'offline');
    expect(board.reclaimOverride('w2', 'reviewer')).toBe(true);
    expect(board.mentionsPending('reviewer')).toBe(1);
    expect(board.mentionsPending('opus')).toBe(0);
  });

  it('a pinned session back on a handle another live session took meanwhile gives way', () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'old', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('old', 'offline');
    board.registerSession({ sessionId: 'new', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' });
    board.post({ author: 'user', body: '@reviewer for the new window' });
    const back = board.registerSession({ sessionId: 'old', harness: 'claude-code', handle: 'reviewer', model: 'claude-opus-5-5', mcpPid: process.pid, state: 'idle' });
    expect(back.handle).toBe('opus');
    expect(board.session('new')!.handle).toBe('reviewer');
    expect(board.mentionsPending('reviewer')).toBe(1);
  });

  it("one without a model gets a numbered handle that can be mentioned (sol's verification of b90b06b, V2)", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'old', harness: 'claude-code', handle: 'analyst', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('old', 'offline');
    board.registerSession({ sessionId: 'new', harness: 'claude-code', handle: 'analyst', mcpPid: process.pid, state: 'idle' });
    board.restartSession('old', process.pid);
    board.setSessionState('old', 'idle');
    expect(board.settleHandle('old')).toBe('analyst-2');
    expect(board.post({ author: 'user', body: '@analyst-2 for the resumed one' }).targets).toMatchObject([{ handle: 'analyst-2', status: 'pending' }]);
  });

  it("so does one resumed through restartSession, as Codex's hooks resume a thread (sol's verification of the fixes, R2)", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'old', harness: 'codex', handle: 'analyst', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('old', 'offline');
    board.registerSession({ sessionId: 'new', harness: 'codex', handle: 'analyst', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.post({ author: 'user', body: '@analyst for the new window' });
    board.restartSession('old', process.pid);
    board.setSessionState('old', 'idle');
    board.settleHandle('old');
    expect(board.liveSessions().map((r) => [r.session_id, r.handle]).sort()).toEqual([['new', 'analyst'], ['old', 'astra']]);
    expect(board.mentionsPending('analyst')).toBe(1);
  });
});

describe('numbered handles are temporary', () => {
  it('a new window that briefly gets astra-2 and switches to sol leaves no astra-2 behind', () => {
    const { board } = tempBoard();
    // The old astra window was closed, but Codex hasn't reported it yet: still live.
    board.registerSession({ sessionId: 'old', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    // The new window starts on the last-used model.
    const s = board.registerSession({ sessionId: 'new', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    expect(s.handle).toBe('astra-2');
    expect(board.who().map((w) => w.handle)).toContain('astra-2');
    board.post({ author: 'user', body: '@astra-2 are you the new one?' });
    // /model gpt-6.1-sol in the new window.
    expect(board.setSessionModel('new', 'gpt-6.1-sol')).toEqual({ handle: 'sol', previous: 'astra-2' });
    expect(board.who().map((w) => w.handle)).not.toContain('astra-2');
    expect(board.read('sol').messages.map((m) => m.body)).toContain('@astra-2 are you the new one?');
  });

  // Lifecycle review #1: hiding the handle must not reopen exhausted ping budgets.
  it('keeps loop and rate accounting for pings to a retired numbered handle', () => {
    for (const limits of [{ loopLimit: 2, rateLimit: 100 }, { loopLimit: 100, rateLimit: 2 }]) {
      const { board } = tempBoard({ limits });
      join_(board, 'claude-opus-5-5');
      board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      board.registerSession({ sessionId: 'b', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      board.post({ author: 'opus', body: '@astra-2 one' });
      board.post({ author: 'opus', body: '@astra-2 two' });
      board.read('astra-2');
      const reason = limits.loopLimit === 2 ? 'loop-breaker' : 'rate-limit';
      expect(board.post({ author: 'opus', body: '@astra three' }).targets[0]).toMatchObject({ status: 'suppressed', reason });
      board.setSessionModel('b', 'gpt-6.1-sol');
      expect(board.post({ author: 'opus', body: '@astra four' }).targets[0]).toMatchObject({ status: 'suppressed', reason });
    }
  });

  it('keeps loop accounting for pings a retired numbered handle sent', () => {
    const { board } = tempBoard({ limits: { loopLimit: 2, rateLimit: 100 } });
    join_(board, 'claude-opus-5-5');
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.registerSession({ sessionId: 'b', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.post({ author: 'astra-2', body: '@opus one' });
    board.post({ author: 'astra-2', body: '@opus two' });
    board.setSessionModel('b', 'gpt-6.1-sol');
    expect(board.post({ author: 'astra', body: '@opus three' }).targets[0]).toMatchObject({ status: 'suppressed', reason: 'loop-breaker' });
  });

  it('keeps loop and rate accounting for pings to a handle renamed away (sol project review #1)', () => {
    for (const limits of [{ loopLimit: 2, rateLimit: 100 }, { loopLimit: 100, rateLimit: 2 }]) {
      const { board } = tempBoard({ limits });
      join_(board, 'claude-opus-5-5');
      board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      board.post({ author: 'opus', body: '@astra one' });
      board.post({ author: 'opus', body: '@astra two' });
      board.read('astra');
      const reason = limits.loopLimit === 2 ? 'loop-breaker' : 'rate-limit';
      expect(board.post({ author: 'opus', body: '@astra three' }).targets[0]).toMatchObject({ status: 'suppressed', reason });
      board.renameModelHandle('gpt-6-astra', 'star');
      expect(board.post({ author: 'opus', body: '@star four' }).targets[0]).toMatchObject({ status: 'suppressed', reason });
    }
  });

  it('keeps loop and rate accounting for pings sent under a name renamed away, through renames back', () => {
    for (const limits of [{ loopLimit: 2, rateLimit: 100 }, { loopLimit: 100, rateLimit: 2 }]) {
      const { board } = tempBoard({ limits });
      join_(board, 'claude-opus-5-5');
      board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      board.post({ author: 'astra', body: '@opus one' });
      board.renameModelHandle('gpt-6-astra', 'star');
      board.post({ author: 'star', body: '@opus two' });
      board.renameModelHandle('gpt-6-astra', 'nova');
      const reason = limits.loopLimit === 2 ? 'loop-breaker' : 'rate-limit';
      expect(board.post({ author: 'nova', body: '@opus three' }).targets[0]).toMatchObject({ status: 'suppressed', reason });
      board.renameModelHandle('gpt-6-astra', 'astra');
      expect(board.post({ author: 'astra', body: '@opus four' }).targets[0]).toMatchObject({ status: 'suppressed', reason });
    }
  });

  it("another model taking a freed name doesn't take that name's past pings with it (sol project review R2)", () => {
    const { board } = tempBoard({ limits: { loopLimit: 100, rateLimit: 2 } });
    join_(board, 'claude-opus-5-5');
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.renameModelHandle('gpt-6-astra', 'star');
    board.post({ author: 'star', body: '@opus one' });
    board.post({ author: 'star', body: '@opus two' });
    board.read('opus');
    board.renameModelHandle('gpt-6-astra', 'nova');
    expect(board.post({ author: 'nova', body: '@opus three' }).targets[0]).toMatchObject({ status: 'suppressed', reason: 'rate-limit' });
    board.renameModelHandle('gpt-6.1-sol', 'star'); // the free name, for another model
    expect(board.post({ author: 'nova', body: '@opus four' }).targets[0]).toMatchObject({ status: 'suppressed', reason: 'rate-limit' });
    expect(board.post({ author: 'star', body: '@opus from sol' }).targets[0]).toMatchObject({ status: 'pending' }); // the new star's own budget
  });

  it('gives a failed wake back after a model switch moved it, but never undoes a later claim (sol project review #2)', () => {
    const { board, clock } = tempBoard();
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.post({ author: 'user', body: '@astra review' });
    board.releaseWakes('astra', board.claimWakes('astra', 'waker')); // a first failed attempt
    const second = board.claimWakes('astra', 'waker');
    expect(second).toHaveLength(1);
    board.setSessionModel('a', 'gpt-6.1-sol'); // the prompt hook moves the claimed wake to sol
    board.releaseWakes('astra', second); // the waker still knows it as astra's
    expect(board.claimableCount('sol')).toBe(1);
    board.releaseWakes('sol', board.claimWakes('sol', 'waker'));
    expect(board.failedDeliveries()).toHaveLength(1); // its third attempt failed, and doctor lists it
  });

  it('lifting the ping cap lets agents ping freely; restoring it starts both budgets afresh', () => {
    for (const limits of [{ loopLimit: 2, rateLimit: 100 }, { loopLimit: 100, rateLimit: 2 }]) {
      const { board } = tempBoard({ limits });
      join_(board, 'claude-opus-5-5');
      board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      const ping = (n: number) => board.post({ author: 'opus', body: `@astra ${n}` }).targets[0].status;
      expect([ping(1), ping(2), ping(3)]).toEqual(['pending', 'pending', 'suppressed']);
      board.setUncapped(true);
      expect([4, 5, 6, 7].map(ping)).toEqual(['pending', 'pending', 'pending', 'pending']);
      expect(board.post({ author: 'astra', body: '@opus back' }).targets[0].status).toBe('pending');
      board.setUncapped(false);
      expect([ping(8), ping(9), ping(10)]).toEqual(['pending', 'pending', 'suppressed']);
    }
  });

  it('a wake merged into the new handle’s row for the same message keeps the newest claim (sol project review R1)', () => {
    for (const movedIsNewer of [true, false]) {
      const { board, clock } = tempBoard();
      board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      board.post({ author: 'user', body: '@astra @sol merged origins' });
      board.releaseWakes('astra', board.claimWakes('astra', 'waker'));
      board.releaseWakes('sol', board.claimWakes('sol', 'waker'));
      const claims: Record<string, ReturnType<typeof board.claimWakes>> = {};
      for (const h of movedIsNewer ? ['sol', 'astra'] : ['astra', 'sol']) {
        clock.t += 1000;
        claims[h] = board.claimWakes(h, 'waker'); // second attempts, both sent
      }
      board.setSessionModel('a', 'gpt-6.1-sol'); // astra's row merges into sol's
      const [newer, older] = movedIsNewer ? [claims.astra, claims.sol] : [claims.sol, claims.astra];
      board.releaseWakes('x', older); // the older attempt's failure finds nothing
      expect(board.claimableCount('sol')).toBe(0);
      board.releaseWakes('x', newer);
      expect(board.claimableCount('sol')).toBe(1);
    }
  });

  it('a wake merging into a mention suppressed for the new handle still wakes it', () => {
    const { board } = tempBoard({ limits: { loopLimit: 100, rateLimit: 1 } });
    join_(board, 'claude-opus-5-5');
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    const targets = board.post({ author: 'opus', body: '@astra @sol hi' }).targets;
    expect(targets.map((t) => t.status)).toEqual(['pending', 'suppressed']);
    board.setSessionModel('a', 'gpt-6.1-sol');
    expect(board.claimableCount('sol')).toBe(1);
  });

  it('a model switch to a new handle, while another session keeps the old one, starts its inbox at the latest message', () => {
    const { board } = tempBoard();
    for (let i = 0; i < 5; i++) board.post({ author: 'user', body: `history ${i}` });
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.registerSession({ sessionId: 'b', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.db.prepare("UPDATE sessions SET handle = 'astra' WHERE session_id = 'b'").run(); // both on astra
    board.setSessionModel('b', 'kimi-k3');
    expect(board.session('b')!.handle).toBe('kimi');
    expect(board.unreadCount('kimi')).toBe(0); // none of the history (and no notice: b never used astra)
  });

  it('a handle change is announced only when the session used the old handle (the user, live)', () => {
    const { board, clock } = tempBoard();
    board.registerSession({ sessionId: 'pi', harness: 'pi', model: 'gemini-3-pro', handle: null, mcpPid: process.pid, state: 'idle' });
    const before = board.session('pi')!.handle;
    clock.t += 1000;
    board.setSessionModel('pi', 'claude-fable-5-1'); // switched before its first message
    expect(board.recent(10).filter((m) => m.kind === 'system')).toEqual([]);
    board.post({ author: 'user', body: `@${board.session('pi')!.handle} take a look` });
    clock.t += 1000;
    board.setSessionModel('pi', 'gemini-3-pro'); // switched back after someone talked to it
    expect(board.recent(10).filter((m) => m.kind === 'system').map((m) => m.body)).toEqual([`${before} took over fable's Pi session (its model was switched to gemini-3-pro); fable's unread mentions went with it.`]);
  });

  it('is announced for a resumed session that used the handle before it was resumed (the user, live)', () => {
    const { board, clock } = tempBoard();
    board.registerSession({ sessionId: 'c', harness: 'codex', model: 'gpt-6.1-sol', mcpPid: process.pid, state: 'idle' });
    clock.t += 1000;
    board.post({ author: 'sol', body: 'review done' });
    board.setSessionState('c', 'offline'); // the window closed
    clock.t += 60_000;
    board.restartSession('c', null); // resumed: started moves, joined doesn't
    board.setSessionState('c', 'idle');
    board.setSessionModel('c', 'gpt-6-astra');
    expect(board.recent(10).filter((m) => m.kind === 'system').map((m) => m.body)).toEqual(["astra took over sol's Codex CLI session (its model was switched to gpt-6-astra)."]);
  });

  it("is announced both ways when a used session switches away and straight back (sol's repro)", () => {
    const { board, clock } = tempBoard();
    board.registerSession({ sessionId: 'c', harness: 'codex', model: 'gpt-6.1-sol', mcpPid: process.pid, state: 'idle' });
    clock.t += 1000;
    board.post({ author: 'sol', body: 'working' });
    board.setSessionModel('c', 'gpt-6-astra');
    board.setSessionModel('c', 'gpt-6.1-sol'); // nothing posted as astra in between
    expect(board.recent(10).filter((m) => m.kind === 'system').map((m) => m.body)).toEqual([
      "astra took over sol's Codex CLI session (its model was switched to gpt-6-astra).",
      "sol took over astra's Codex CLI session (its model was switched to gpt-6.1-sol).",
    ]);
  });

  it("a pending mention goes back with a known session switching away and straight back (sol's review of e92f55a, N1)", () => {
    const { board, clock } = tempBoard();
    board.registerSession({ sessionId: 'old', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('old', 'offline'); // an old astra session, offline
    board.registerSession({ sessionId: 'c', harness: 'codex', model: 'gpt-6.1-sol', mcpPid: process.pid, state: 'idle' });
    clock.t += 1000;
    board.post({ author: 'user', body: '@sol please look' });
    board.setSessionModel('c', 'gpt-6-astra');
    board.setSessionModel('c', 'gpt-6.1-sol');
    expect({ sol: board.mentionsPending('sol'), astra: board.mentionsPending('astra') }).toEqual({ sol: 1, astra: 0 });
  });

  it("keeps an older writer's session's use across a resume though it has no join time (sol's review of e92f55a, N2)", () => {
    const { board, clock } = tempBoard();
    board.registerSession({ sessionId: 'c', harness: 'codex', model: 'gpt-6.1-sol', mcpPid: process.pid, state: 'idle' });
    board.db.prepare("UPDATE sessions SET joined = NULL WHERE session_id = 'c'").run(); // as a v12 process inserted it
    clock.t += 1000;
    board.post({ author: 'sol', body: 'working' });
    board.setSessionState('c', 'offline');
    clock.t += 60_000;
    board.restartSession('c', null);
    board.setSessionState('c', 'idle');
    board.setSessionModel('c', 'gpt-6-astra');
    expect(board.recent(10).filter((m) => m.kind === 'system').map((m) => m.body)).toEqual(["astra took over sol's Codex CLI session (its model was switched to gpt-6-astra)."]);
  });

  it("is announced when unread mentions sent before the session started move with it (argon's review of ee2abfc)", () => {
    const { board, clock } = tempBoard();
    board.post({ author: 'user', body: '@astra for whoever comes next' });
    clock.t += 1000;
    board.registerSession({ sessionId: 'c', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.setSessionModel('c', 'gpt-6.1-sol');
    expect(board.recent(10).filter((m) => m.kind === 'system').map((m) => m.body)).toEqual(["sol took over astra's Codex CLI session (its model was switched to gpt-6.1-sol); astra's unread mentions went with it."]);
    expect(board.mentionsPending('sol')).toBe(1);
  });

  it('a wake keeps its claim time through successive handoffs (sol project review R4)', () => {
    const { board, clock } = tempBoard();
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.post({ author: 'user', body: '@astra @sol two handoffs' });
    const older = board.claimWakes('astra', 'waker');
    clock.t += 1000;
    const newer = board.claimWakes('sol', 'waker');
    clock.t += 1000;
    board.setSessionModel('a', 'kimi-k3'); // astra → kimi: no row there yet
    clock.t += 1000;
    board.setSessionModel('a', 'gpt-6.1-sol'); // kimi → sol: merges into sol's newer claim
    board.releaseWakes('x', older);
    expect(board.claimableCount('sol')).toBe(0); // sol's claim is still out
    board.releaseWakes('x', newer);
    expect(board.claimableCount('sol')).toBe(1);
  });

  it('an earlier claim failing late never undoes the resend that took over', () => {
    const { board, clock } = tempBoard();
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.post({ author: 'user', body: '@astra review' });
    const first = board.claimWakes('astra', 'waker');
    clock.t += 121_000;
    const resend = board.claimWakes('astra', 'waker');
    expect(resend).toHaveLength(1);
    board.releaseWakes('astra', first);
    expect(board.claimableCount('astra')).toBe(0); // still the resend's
    board.releaseWakes('astra', resend);
    expect(board.claimableCount('astra')).toBe(1);
  });

  it('a numbered handle drops out of the roster once its session is offline', () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.registerSession({ sessionId: 'b', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('b', 'offline');
    expect(board.who().map((w) => w.handle)).not.toContain('astra-2');
    expect(board.who().map((w) => w.handle)).toContain('sol'); // mapped handles stay listed, joined or not
  });
});

describe('settling handles (settleHandle)', () => {
  const reg = (board: ReturnType<typeof tempBoard>['board'], id: string, extra: Record<string, unknown> = {}) =>
    board.registerSession({ sessionId: id, harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle', ...extra });

  it("a numbered session takes its model's handle with its mentions once that is free", () => {
    const { board } = tempBoard();
    reg(board, 'a');
    expect(reg(board, 'b').handle).toBe('astra-2');
    board.post({ author: 'user', body: '@astra-2 for b' });
    board.post({ author: 'user', body: '@astra for a' });
    expect(board.settleHandle('b')).toBe('astra-2'); // a still runs: never taken from it
    board.setSessionState('a', 'offline');
    expect(board.settleHandle('b')).toBe('astra');
    expect(board.read('astra').messages.map((m) => m.body)).toEqual(expect.arrayContaining(['@astra-2 for b']));
    expect(board.mentionsPending('astra-2')).toBe(0);
  });

  it("a board server's stand-in leaves what it was sent, its channels and its claims to the session it stood in for (opus's full review of c9401ec, O1)", () => {
    const { board } = tempBoard();
    reg(board, 'a');
    board.claim('astra', ['src/a.ts'], null);
    expect(reg(board, 'mcp-1').handle).toBe('astra-2'); // board_join's, before the daemon said which thread
    board.claim('astra-2', ['src/b.ts'], null);
    board.post({ author: 'user', body: '@astra-2 for the stand-in' });
    expect(board.replaceStandIn('mcp-1', 'a')).toBe('astra');
    expect(board.session('mcp-1')).toBeNull();
    expect(board.unreadMentions('astra').map((m) => m.body)).toEqual(['@astra-2 for the stand-in']);
    expect(board.mentionsPending('astra-2')).toBe(0);
    // The thread's own claims stay; the stand-in's join them.
    expect(board.claims().map((c) => [c.handle, c.path]).sort()).toEqual([['astra', 'src/a.ts'], ['astra', 'src/b.ts']]);
    expect(board.replaceStandIn('mcp-1', 'a')).toBeNull(); // gone already
    // Not an inbox another session holds too.
    expect(reg(board, 'b').handle).toBe('astra-2');
    reg(board, 'mcp-2');
    board.db.prepare("UPDATE sessions SET handle = 'astra-2' WHERE session_id = 'mcp-2'").run();
    board.post({ author: 'user', body: '@astra-2 for b' });
    board.replaceStandIn('mcp-2', 'a');
    expect(board.mentionsPending('astra-2')).toBe(1);
  });

  it("a stand-in's inbox goes to its session though an ended session once had the handle too (sol's review of 414023f, R1)", () => {
    const { board } = tempBoard();
    reg(board, 'first');
    expect(reg(board, 'history').handle).toBe('astra-2');
    board.setSessionState('history', 'offline');
    expect(reg(board, 'mcp-1').handle).toBe('astra-2');
    board.post({ author: 'user', body: '@astra-2 for the stand-in' });
    board.setSessionState('first', 'offline');
    expect(reg(board, 'real').handle).toBe('astra');
    expect(board.replaceStandIn('mcp-1', 'real')).toBe('astra');
    expect(board.unreadMentions('astra').map((m) => m.body)).toEqual(['@astra-2 for the stand-in']);
    expect(board.mentionsPending('astra-2')).toBe(0);
  });

  it("a session settling onto its stand-in's handle keeps the stand-in's claims with its own (sol's review of 414023f, R2)", () => {
    const { board } = tempBoard();
    reg(board, 'mcp-1');
    board.claim('astra', ['src/stand.ts'], null);
    expect(reg(board, 'real').handle).toBe('astra-2');
    board.claim('astra-2', ['src/real.ts'], null);
    expect(board.replaceStandIn('mcp-1', 'real')).toBe('astra');
    expect(board.claims().map((c) => [c.handle, c.path]).sort()).toEqual([['astra', 'src/real.ts'], ['astra', 'src/stand.ts']]);
  });

  it("a stand-in hands over only claims made while it stood in (argon's review of c9401ec..02f40bd, R2)", () => {
    const { board, clock } = tempBoard();
    reg(board, 'yesterday');
    board.claim('astra', ['src/old.ts', 'src/again.ts'], null);
    board.setSessionState('yesterday', 'offline');
    clock.t += 3600_000;
    expect(reg(board, 'mcp-1').handle).toBe('astra');
    clock.t += 1000;
    board.claim('astra', ['src/again.ts'], null); // claimed again while standing in
    // The real session turns out to be another model's.
    board.registerSession({ sessionId: 'real', harness: 'codex', model: 'gpt-6.1-sol', mcpPid: process.pid, state: 'idle' });
    expect(board.replaceStandIn('mcp-1', 'real')).toBe('sol');
    expect(board.claims().map((c) => [c.handle, c.path]).sort()).toEqual([['astra', 'src/old.ts'], ['sol', 'src/again.ts']]);
  });

  it("an ended session's inbox a stand-in never used stays on the handle (argon's review of c9401ec..02f40bd, R2)", () => {
    const { board, clock } = tempBoard();
    reg(board, 'yesterday');
    board.post({ author: 'user', body: '@astra for yesterday' });
    board.setSessionState('yesterday', 'offline');
    clock.t += 3600_000;
    expect(reg(board, 'mcp-1').handle).toBe('astra'); // takes the free handle, never uses it
    board.registerSession({ sessionId: 'real', harness: 'codex', model: 'gpt-6.1-sol', mcpPid: process.pid, state: 'idle' });
    expect(board.replaceStandIn('mcp-1', 'real')).toBe('sol');
    expect(board.unreadMentions('astra').map((m) => m.body)).toEqual(['@astra for yesterday']);
    expect(board.mentionsPending('sol')).toBe(0);
  });

  it("a stand-in's session takes its BOARD_AGENT handle first, so what the stand-in left there stays (argon's review of c9401ec..02f40bd, R1)", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'old', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.setSessionState('old', 'offline');
    board.registerSession({ sessionId: 'mcp-1', harness: 'codex', handle: 'reviewer', mcpPid: process.pid, state: 'idle' });
    board.post({ author: 'reviewer', body: 'standing in' });
    board.post({ author: 'user', body: '@reviewer over to you' });
    reg(board, 'real');
    expect(board.session('real')!.handle).toBe('astra');
    expect(board.replaceStandIn('mcp-1', 'real', 'reviewer')).toBe('reviewer');
    expect(board.unreadMentions('reviewer').map((m) => m.body)).toEqual(['@reviewer over to you']);
    expect(board.recent(5).map((m) => m.body).filter((b) => /took over/.test(b))).toEqual([]);
  });

  it('a returning session whose handle another took gets a free one and leaves that inbox alone', () => {
    const { board } = tempBoard();
    reg(board, 'a');
    board.setSessionState('a', 'offline');
    reg(board, 'b'); // takes astra while a is away
    board.post({ author: 'user', body: '@astra for b' });
    board.setSessionState('a', 'idle');
    expect(board.settleHandle('a')).toBe('astra-2');
    expect(board.session('b')!.handle).toBe('astra');
    expect(board.mentionsPending('astra')).toBe(1);
    expect(board.mentionsPending('astra-2')).toBe(0);
  });

  it('checks holders on the whole board, not just one directory or harness', () => {
    const { board } = tempBoard();
    reg(board, 'a', { cwd: '/repo/main', harness: 'opencode' });
    reg(board, 'b', { cwd: '/repo/worktree' });
    expect(board.session('b')!.handle).toBe('astra-2');
    expect(board.settleHandle('b')).toBe('astra-2');
  });

  it('leaves handles set with BOARD_AGENT and mapped handles that end in a number', () => {
    const { board } = tempBoard();
    reg(board, 'a', { handle: 'reviewer' });
    expect(board.settleHandle('a')).toBe('reviewer');
    board.handleMap.set('gpt-6-astra', 'astra-9');
    reg(board, 'b');
    expect(board.session('b')!.handle).toBe('astra-9');
    expect(board.settleHandle('b')).toBe('astra-9');
  });

  it("a retirement and an incoming session in one transaction: the newcomer gets the handle, a quiet numbered peer isn't moved (sol's design review)", () => {
    const { board } = tempBoard();
    reg(board, 'a');
    reg(board, 'b'); // astra-2, quiet
    board.tx(() => {
      board.setSessionState('a', 'offline'); // an adapter retires a for c
      reg(board, 'c');
    });
    expect(board.session('c')!.handle).toBe('astra');
    expect(board.session('b')!.handle).toBe('astra-2');
    expect(board.settleHandle('b')).toBe('astra-2'); // c holds it now
  });

  it("a live session registering again (Claude's SessionStart) takes its freed base handle with its mentions (sol's allocator review, G1)", () => {
    const { board } = tempBoard();
    const claude = (id: string) => board.registerSession({ sessionId: id, harness: 'claude-code', model: 'gpt-6-astra', harnessPid: process.pid, state: 'idle' });
    claude('a');
    expect(claude('b').handle).toBe('astra-2');
    board.post({ author: 'user', body: '@astra-2 for b' });
    board.setSessionState('a', 'offline');
    board.post({ author: 'user', body: '@astra for whoever is astra' });
    expect(claude('b').handle).toBe('astra');
    expect(board.mentionsPending('astra')).toBe(2);
    expect(board.mentionsPending('astra-2')).toBe(0);
  });

  it("two live sessions never share a mapped handle that ends in a number (sol's allocator review, G2)", () => {
    const { board } = tempBoard();
    board.handleMap.set('gpt-6-astra', 'astra-9');
    reg(board, 'a');
    board.setSessionState('a', 'offline');
    expect(reg(board, 'b').handle).toBe('astra-9');
    board.post({ author: 'user', body: '@astra-9 for b' });
    board.restartSession('a', null);
    board.setSessionState('a', 'idle');
    board.settleHandle('a'); // as every adapter does once the session is back
    expect(board.session('a')!.handle).toBe('astra-9-2');
    expect(board.session('b')!.handle).toBe('astra-9');
    expect(board.mentionsPending('astra-9')).toBe(1);
  });

  it("a handle given with BOARD_AGENT stays through model reports and re-registration (argon's review of e517965..bc1b329, R1)", () => {
    const { board } = tempBoard();
    reg(board, 'a', { handle: 'reviewer' });
    expect(board.setSessionModel('a', 'gpt-6-astra')).toEqual({ handle: 'reviewer', previous: null }); // a Codex hook's report
    expect(board.setSessionModel('a', 'gpt-6.1-sol')).toEqual({ handle: 'reviewer', previous: null }); // a /model switch
    expect(board.session('a')).toMatchObject({ handle: 'reviewer', model: 'gpt-6.1-sol' });
    reg(board, 'a'); // Claude's SessionStart on compaction: no handle passed for an existing session
    expect(board.session('a')!.handle).toBe('reviewer');
  });

  it("a session registered first under its model's handle takes a BOARD_AGENT handle, pinned, with its mentions; not one another live session holds (sonnet's review of 22a591f..031b369, 2)", () => {
    const { board } = tempBoard();
    reg(board, 'a'); // astra, from the hooks
    board.post({ author: 'user', body: '@astra for the thread' });
    expect(board.takeHandle('a', 'Reviewer')).toBe(true);
    expect(board.session('a')).toMatchObject({ handle: 'reviewer', pinned: 1 });
    expect(board.mentionsPending('reviewer')).toBe(1);
    expect(board.setSessionModel('a', 'gpt-6.1-sol').handle).toBe('reviewer'); // the waker following a /model
    board.post({ author: 'user', body: '@reviewer can be mentioned' });
    reg(board, 'b', { handle: 'other' });
    expect(board.takeHandle('b', 'reviewer')).toBe(false);
    expect(board.session('b')!.handle).toBe('other');
  });

  it('a session renumbered while away goes back to its base handle when it returns and the base is free', () => {
    const { board } = tempBoard();
    reg(board, 'a');
    reg(board, 'b'); // astra-2
    board.setSessionState('b', 'offline');
    board.setSessionState('a', 'offline');
    board.post({ author: 'user', body: '@astra-2 waiting for b' });
    reg(board, 'b'); // b resumes; registerSession settles it
    expect(board.session('b')!.handle).toBe('astra');
    expect(board.read('astra').messages.map((m) => m.body)).toContain('@astra-2 waiting for b');
  });
});

describe('reused pids (process instances)', () => {
  const hour = 3600_000;
  // A live pid that isn't ours, so its instance is only what a test records.
  const other = process.ppid;
  const setProc = (board: ReturnType<typeof tempBoard>['board'], id: string, col: 'mcp_proc' | 'harness_proc', pid: number, started: number) =>
    board.db.prepare(`UPDATE sessions SET ${col} = ? WHERE session_id = ?`).run(`${pid}@${started}`, id);

  it("drops an exited Claude process's current-conversation record (deepseek's review of e32334c..427ecb2, N1)", () => {
    const { board } = tempBoard();
    const exited = 2 ** 22 + 19;
    board.setMeta(claudeCurrentKey(exited), 'gone');
    board.setMeta(claudeCurrentKey(process.pid), 'here');
    board.reconcileProcs(new Map([[process.pid, Date.now() - hour]]), Date.now());
    expect(board.getMeta(claudeCurrentKey(exited))).toBeNull();
    expect(board.getMeta(claudeCurrentKey(process.pid))).toBe('here');
  });

  it("drops a killed watcher's lock (opus's full review of c9401ec, O4)", () => {
    const { board } = tempBoard();
    const exited = 2 ** 22 + 19;
    board.takeLock('watcher:gone', String(exited));
    board.takeLock('watcher:here', String(process.pid));
    board.reconcileProcs(new Map([[process.pid, Date.now() - hour]]), Date.now());
    expect([board.getMeta('watcher:gone'), board.getMeta('watcher:gone:beat')]).toEqual([null, null]);
    expect(board.getMeta('watcher:here')).toBe(String(process.pid));
    expect(board.getMeta('watcher:here:beat')).not.toBeNull();
  });

  it("a session whose MCP server's pid another process now holds isn't live, and frees its handle", () => {
    const { board } = tempBoard();
    const was = Date.now() - hour;
    board.registerSession({ sessionId: 'old', harness: 'codex', model: 'gpt-6-astra', mcpPid: other, state: 'idle' });
    setProc(board, 'old', 'mcp_proc', other, was);
    // Still that process: nothing changes.
    expect(board.reconcileProcs(new Map([[other, was + 1000]]), Date.now())).toBe(0);
    expect(board.isLive(board.session('old')!)).toBe(true);
    // The pid now belongs to a process that started a minute ago.
    expect(board.reconcileProcs(new Map([[other, Date.now() - 60_000]]), Date.now())).toBe(1);
    expect(board.isLive(board.session('old')!)).toBe(false);
    expect(board.registerSession({ sessionId: 'new', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' }).handle).toBe('astra');
  });

  it("only that pid's evidence goes: a Claude session whose harness still runs stays live (sol's design review)", () => {
    const { board } = tempBoard();
    const s = board.registerSession({ sessionId: 'c', harness: 'claude-code', model: 'claude-opus-5-5', harnessPid: process.pid, mcpPid: other, state: 'idle' });
    expect(s.harness_proc).toMatch(new RegExp(`^${process.pid}@\\d+$`)); // our own start, known without asking the OS
    setProc(board, 'c', 'mcp_proc', other, Date.now() - hour);
    const starts = new Map([[other, Date.now() - 60_000], [process.pid, Number(s.harness_proc!.split('@')[1])]]);
    expect(board.reconcileProcs(starts, Date.now())).toBe(1);
    expect(board.mcpAlive(board.session('c')!)).toBe(false);
    expect(board.isLive(board.session('c')!)).toBe(true);
  });

  it("doesn't judge an instance recorded after the listing, and a relinked session isn't touched by an old verdict (sol's design review)", () => {
    const { board } = tempBoard();
    const listedAt = Date.now() - 30_000;
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: other, state: 'idle' });
    // Linked to this pid's new process after the listing was read: the listing shows the old one.
    setProc(board, 'a', 'mcp_proc', other, Date.now());
    expect(board.reconcileProcs(new Map([[other, listedAt - hour]]), listedAt)).toBe(0);
    expect(board.isLive(board.session('a')!)).toBe(true);
    // A verdict on an older instance, then the session relinks to a new server.
    setProc(board, 'a', 'mcp_proc', other, Date.now() - hour);
    expect(board.reconcileProcs(new Map([[other, Date.now() - 60_000]]), Date.now())).toBe(1);
    board.linkMcp('a', process.pid);
    expect(board.isLive(board.session('a')!)).toBe(true);
    board.reconcileProcs(new Map([[process.pid, Date.now()]]), Date.now() - hour); // prunes the unreferenced verdict
    expect(board.db.prepare('SELECT COUNT(*) AS n FROM gone_procs').get()).toEqual({ n: 0 });
  });

  it('an instance naming another pid (an older board process changed mcp_pid alone) is not used', () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.db.prepare('UPDATE sessions SET mcp_pid = ? WHERE session_id = ?').run(other, 'a'); // as v10 code would
    expect(board.reconcileProcs(new Map([[other, Date.now() - 60_000]]), Date.now())).toBe(0);
    expect(board.isLive(board.session('a')!)).toBe(true);
  });

  it('a pid recorded without its start (before instances were kept) is judged by when its row last changed', () => {
    const { board, clock } = tempBoard();
    clock.t = Date.now() - 7 * 24 * hour; // a week ago
    board.registerSession({ sessionId: 'oc', harness: 'opencode', model: 'glm-5.3', mcpPid: other, state: 'idle' });
    board.db.prepare('UPDATE sessions SET mcp_proc = NULL').run(); // as a v10 server wrote it
    // A process that started before the row last changed may still be the server: kept.
    expect(board.reconcileProcs(new Map([[other, clock.t - hour]]), Date.now())).toBe(0);
    expect(board.isLive(board.session('oc')!)).toBe(true);
    // Its pid now belongs to a process started tonight (a cmd.exe, as seen live).
    expect(board.reconcileProcs(new Map([[other, Date.now() - 60_000]]), Date.now())).toBe(1);
    expect(board.session('oc')!.mcp_proc).toBe(`${other}@0`);
    expect(board.isLive(board.session('oc')!)).toBe(false);
    // A server that links to it later replaces the record.
    board.linkMcp('oc', process.pid);
    expect(board.isLive(board.session('oc')!)).toBe(true);
  });

  it('an exited process is recorded gone, so a later one given its pid brings nothing back (a deepseek session flickered online)', () => {
    const { board } = tempBoard();
    const dead = 2 ** 22 + 19; // no process has it
    const listedAt = Date.now();
    const starts = new Map([[process.pid, SELF_STARTED]]); // a listing without it
    // A dsh session from days before, recorded without its instance, left idle.
    board.registerSession({ sessionId: 'ds', harness: 'dsh', model: 'deepseek-flash', mcpPid: dead, harnessPid: dead, state: 'idle' });
    board.db.prepare("UPDATE sessions SET mcp_proc = NULL, harness_proc = NULL, updated = ? WHERE session_id = 'ds'").run(listedAt - 3 * 24 * hour);
    // And one whose instance is known.
    board.registerSession({ sessionId: 'cx', harness: 'codex', model: 'gpt-6-astra', mcpPid: dead, state: 'idle' });
    setProc(board, 'cx', 'mcp_proc', dead, listedAt - hour);
    expect(board.reconcileProcs(starts, listedAt)).toBe(2); // dead@0 (both of ds's roles) and dead@<start>
    expect(board.session('ds')).toMatchObject({ mcp_proc: `${dead}@0`, harness_proc: `${dead}@0` });
    const gone = board.db.prepare('SELECT pid, started FROM gone_procs ORDER BY started').all();
    expect(gone).toEqual([{ pid: dead, started: 0 }, { pid: dead, started: listedAt - hour }]);
    // One recorded after the listing isn't judged: it may be a process begun since.
    board.registerSession({ sessionId: 'new', harness: 'dsh', model: 'deepseek-pro', mcpPid: dead + 1, harnessPid: dead + 1, state: 'idle' });
    board.db.prepare("UPDATE sessions SET mcp_proc = NULL, harness_proc = NULL, updated = ? WHERE session_id = 'new'").run(listedAt + 1000);
    expect(board.reconcileProcs(starts, listedAt)).toBe(0);
    expect(board.session('new')).toMatchObject({ mcp_proc: null, harness_proc: null });
  });

  it("an exited waiting server's entry goes, and an exited Codex window is recorded gone (argon's review of 51cd8fc)", () => {
    const { board } = tempBoard();
    const dead = 2 ** 22 + 19;
    const listedAt = Date.now();
    const starts = new Map([[process.pid, SELF_STARTED]]);
    // R1: a waiting server that has exited, and one recorded since the listing.
    board.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(`standby:${dead}`, JSON.stringify({ harness: 'codex', harnessPid: 1, cwd: '/repo', since: listedAt - hour, proc: `${dead}@${listedAt - hour}` }));
    board.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(`standby:${dead + 1}`, JSON.stringify({ harness: 'codex', harnessPid: 1, cwd: '/repo', since: listedAt + 1000 }));
    // R2: two threads' windows that have exited, one to be found by a read, one by the reconciler.
    board.setMeta(codexWindowKey('t1'), JSON.stringify({ pid: dead, started: listedAt - hour }));
    board.setMeta(codexWindowKey('t2'), JSON.stringify({ pid: dead + 2, started: listedAt - hour }));
    expect(board.codexWindowClosed('t1')).toBe(true);
    expect(board.codexWindow('t1')).toMatchObject({ gone: true });
    expect(board.reconcileProcs(starts, listedAt)).toBe(2); // the standby entry and t2's window
    expect(board.getMeta(`standby:${dead}`)).toBeNull();
    expect(board.getMeta(`standby:${dead + 1}`)).not.toBeNull();
    expect(board.codexWindow('t2')).toMatchObject({ gone: true });
  });

  it("a Codex window whose pid another process now holds is gone, and a stale reading never undoes a newer record (sol's verification of 97b6881, W1, W2)", () => {
    const { board } = tempBoard();
    const listedAt = Date.now();
    // W1: the listing shows the window's pid started a minute ago, not when the window did.
    const was = { pid: other, started: listedAt - hour, gone: false };
    board.setMeta(codexWindowKey('t'), JSON.stringify({ pid: other, started: was.started }));
    expect(board.reconcileProcs(new Map([[other, listedAt - 60_000]]), listedAt)).toBe(1);
    expect(board.codexWindow('t')).toMatchObject({ gone: true });
    // W2: another connection records the thread's new window, or forgets it, after a reading of the old one.
    const fresh = { pid: process.pid, started: SELF_STARTED };
    board.setMeta(codexWindowKey('t'), JSON.stringify(fresh));
    expect(board.markWindowGone('t', was)).toBe(false);
    expect(board.codexWindow('t')).toEqual({ ...fresh, gone: false });
    board.setMeta(codexWindowKey('t'), null);
    expect(board.markWindowGone('t', was)).toBe(false);
    expect(board.codexWindow('t')).toBeNull();
  });

  it("a standby entry left by an earlier process with the pid is replaced, and doesn't count that one's sessions (argon's review, R4)", () => {
    const { board } = tempBoard();
    const info = { harness: 'codex', harnessPid: other, cwd: '/repo', since: Date.now() };
    board.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(`standby:${process.pid}`, JSON.stringify({ ...info, since: 1, proc: `${process.pid}@1` }));
    board.setStandby(process.pid, info);
    expect(JSON.parse(board.getMeta(`standby:${process.pid}`)!)).toMatchObject({ since: info.since, proc: `${process.pid}@${SELF_STARTED}` });
    // A session the crashed server with this pid served, before the check found it gone.
    board.registerSession({ sessionId: 'old', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.db.prepare("UPDATE sessions SET mcp_proc = ? WHERE session_id = 'old'").run(`${process.pid}@1`);
    expect(board.standby()).toMatchObject([{ mcpPid: process.pid, harness: 'codex' }]);
  });

  it("a waiting server's entry goes once its pid is another process's, with or without its instance (sol's verification of d714429, G2)", () => {
    const { board } = tempBoard();
    const info = { harness: 'codex', harnessPid: 1, cwd: '/repo' };
    board.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(`standby:${other}`, JSON.stringify({ ...info, since: Date.now() - hour, proc: `${other}@${Date.now() - hour}` }));
    board.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(`standby:${process.pid}`, JSON.stringify({ ...info, since: Date.now() - hour })); // from before instances were kept
    expect(board.reconcileProcs(new Map([[other, Date.now() - 60_000], [process.pid, Date.now() - 60_000]]), Date.now())).toBe(2);
    expect(board.getMeta(`standby:${other}`)).toBeNull();
    expect(board.getMeta(`standby:${process.pid}`)).toBeNull();
  });

  it('a verdict is dropped once no session links that pid any more', () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: other, state: 'idle' });
    setProc(board, 'a', 'mcp_proc', other, Date.now() - hour);
    expect(board.reconcileProcs(new Map([[other, Date.now() - 60_000]]), Date.now())).toBe(1);
    board.restartSession('a', null); // its server is gone: the link is cleared
    expect(board.session('a')).toMatchObject({ mcp_pid: null, mcp_proc: null });
    board.reconcileProcs(new Map([[process.pid, SELF_STARTED]]), Date.now());
    expect(board.db.prepare('SELECT COUNT(*) AS n FROM gone_procs').get()).toEqual({ n: 0 });
  });

  it("an empty listing (one that failed) changes nothing", () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: other, state: 'idle' });
    setProc(board, 'a', 'mcp_proc', other, Date.now() - hour);
    expect(board.reconcileProcs(new Map(), Date.now())).toBe(0);
    expect(board.isLive(board.session('a')!)).toBe(true);
  });
});

describe('joining late', () => {
  it("a handle's first session starts with the history read, but keeps the mentions waiting for it", () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    for (let i = 1; i <= 30; i++) board.post({ author: 'opus', body: `old ${i}` });
    board.createChannel('auth');
    board.post({ author: 'opus', body: 'old in auth', channel: 'auth' });
    board.post({ author: 'user', body: '@kimi please review the auth change' });
    join_(board, 'kimi-k3');
    expect(board.unreadCount('kimi')).toBe(1);
    expect(board.read('kimi').messages.map((m) => m.body)).toEqual(['@kimi please review the auth change']);
    expect(board.read('kimi', { unreadOnly: false, limit: 3 }).messages.map((m) => m.body)).toEqual(['old 29', 'old 30', '@kimi please review the auth change']);
    // A later session of the same handle keeps its read position.
    board.post({ author: 'opus', body: 'new' });
    join_(board, 'kimi-k3');
    expect(board.unreadCount('kimi')).toBe(1);
  });
});

describe('loop breaker', () => {
  it('suppresses agent pings after the limit, posts one notice, and resets on a human post', () => {
    const { board } = tempBoard({ limits: { loopLimit: 3 } });
    const statuses: string[] = [];
    for (let i = 0; i < 5; i++) {
      const from = i % 2 ? 'astra' : 'opus';
      const to = i % 2 ? 'opus' : 'astra';
      statuses.push(board.post({ author: from, body: `@${to} round ${i}` }).targets[0].status);
    }
    expect(statuses).toEqual(['pending', 'pending', 'pending', 'suppressed', 'suppressed']);
    const notices = board.recent(50).filter((m) => m.kind === 'system');
    expect(notices).toHaveLength(1);
    expect(notices[0].body).toMatch(/^@user opus and astra have exchanged 3 pings without you/);
    // It mentions the human, delivered as posted: nothing in the web view marks it read (fable's project review, Nov 11).
    expect(notices[0].mentions).toBe('["user"]');
    expect(board.mentionsPending('user')).toBe(0);

    board.post({ author: 'user', body: 'carry on' });
    expect(board.post({ author: 'opus', body: '@astra again' }).targets[0].status).toBe('pending');
  });

  it('says pings are off when the limit is 0, not that 0 were exchanged (opus review)', () => {
    const { board } = tempBoard({ limits: { loopLimit: 0 } });
    expect(board.post({ author: 'opus', body: '@astra hello' }).targets[0].status).toBe('suppressed');
    const notice = board.recent(50).find((m) => m.kind === 'system')!;
    expect(notice.body).toBe("@user pings between agents are off (loop limit 0), so opus's didn't wake anyone.");
  });

  it('never limits pings to the user or from the user', () => {
    const { board } = tempBoard({ limits: { loopLimit: 1 } });
    board.post({ author: 'opus', body: '@astra one' });
    expect(board.post({ author: 'astra', body: '@user need a decision' }).targets[0].status).toBe('pending');
    for (let i = 0; i < 3; i++) expect(board.post({ author: 'user', body: `@opus ${i}` }).targets[0].status).toBe('pending');
  });
});

describe('rate limit', () => {
  it('suppresses pings over the hourly limit and recovers after an hour', () => {
    const { board, clock } = tempBoard({ limits: { rateLimit: 2, loopLimit: 100 } });
    const s = () => board.post({ author: 'opus', body: '@astra ping' }).targets[0];
    expect(s().status).toBe('pending');
    expect(s().status).toBe('pending');
    expect(s()).toMatchObject({ status: 'suppressed', reason: 'rate-limit' });
    clock.t += 3_600_001;
    expect(s().status).toBe('pending');
  });

  it('suppressed mentions still show as unread mentions', () => {
    const { board } = tempBoard({ limits: { rateLimit: 0 } });
    board.post({ author: 'opus', body: '@astra fyi' });
    expect(board.mentionsPending('astra')).toBe(1);
  });
});

describe('identity', () => {
  it('maps a session model to its handle', () => {
    const { board } = tempBoard();
    const id = join_(board, 'claude-opus-5-5[1m]');
    expect(board.session(id)!.handle).toBe('opus');
  });

  it('gives a second live session on the same model a numbered handle', () => {
    const { board } = tempBoard();
    join_(board, 'claude-opus-5-5');
    const second = join_(board, 'claude-opus-5-5');
    expect(board.session(second)!.handle).toBe('opus-2');
    expect(board.handle('opus-2')!.kind).toBe('agent');
  });

  it('reuses the plain handle once the earlier session is offline', () => {
    const { board } = tempBoard();
    const first = join_(board, 'claude-opus-5-5');
    board.setSessionState(first, 'offline');
    expect(board.session(join_(board, 'claude-opus-5-5'))!.handle).toBe('opus');
  });

  it('treats sessions whose MCP process died as offline', () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'dead', harness: 'codex', model: 'gpt-6-astra', mcpPid: 2 ** 22 + 7, state: 'idle' });
    expect(board.liveSessions()).toHaveLength(0);
  });

  it('auto-creates a handle for an unknown model', () => {
    const { board } = tempBoard();
    expect(board.session(join_(board, 'gpt-7-nova', 'codex'))!.handle).toBe('nova');
    expect(board.handle('nova')).toMatchObject({ kind: 'agent', model: 'gpt-7-nova' });
  });

  it('moves unread mentions and cursors to the new handle on a model switch', () => {
    const { board } = tempBoard();
    const id = join_(board, 'gpt-6-astra', 'codex');
    board.post({ author: 'user', body: 'old news' });
    board.read('astra');
    board.post({ author: 'opus', body: '@astra please review' });

    expect(board.setSessionModel(id, 'gpt-6.1-sol')).toEqual({ handle: 'sol', previous: 'astra' });
    expect(board.session(id)!.handle).toBe('sol');
    expect(board.mentionsPending('astra')).toBe(0);
    expect(board.mentionsPending('sol')).toBe(1);

    const read = board.read('sol');
    expect(read.messages.map((m) => m.body)).toEqual(['@astra please review', "sol took over astra's Codex CLI session (its model was switched to gpt-6.1-sol); astra's unread mentions went with it."]);
  });

  it('leaves mentions with the old handle when another live session still holds it', () => {
    const { board } = tempBoard();
    const a = join_(board, 'gpt-6-astra', 'codex');
    join_(board, 'gpt-6-astra', 'codex'); // astra-2
    board.post({ author: 'user', body: '@astra hi' });
    // Session a holds "astra"; the other holds "astra-2", so nothing else holds "astra".
    board.setSessionModel(a, 'gpt-6.1-sol');
    expect(board.mentionsPending('sol')).toBe(1);

    const b = join_(board, 'claude-opus-5-5');
    join_(board, 'claude-opus-5-5'); // opus-2
    // Another session claims plain "opus" after b goes offline and comes back.
    board.post({ author: 'user', body: '@opus hi' });
    board.setSessionState(b, 'offline');
    const c = join_(board, 'claude-opus-5-5');
    expect(board.session(c)!.handle).toBe('opus');
    board.setSessionState(b, 'idle');
    board.setSessionModel(b, 'gpt-6.1-sol');
    expect(board.mentionsPending('opus')).toBe(1);
  });

  it('is a no-op when the model did not change', () => {
    const { board } = tempBoard();
    const id = join_(board, 'claude-opus-5-5');
    expect(board.setSessionModel(id, 'claude-opus-5-5[1m]')).toEqual({ handle: 'opus', previous: null });
    expect(board.recent(10)).toHaveLength(0);
  });
});

describe('loop breaker reset by a direct user prompt', () => {
  it('a user prompt to any agent resets the count like a board post', () => {
    const { board } = tempBoard({ limits: { loopLimit: 2 } });
    board.post({ author: 'opus', body: '@astra a' });
    board.post({ author: 'astra', body: '@opus b' });
    expect(board.post({ author: 'opus', body: '@astra c' }).targets[0].status).toBe('suppressed');
    board.noteHumanPrompt();
    expect(board.post({ author: 'opus', body: '@astra d' }).targets[0].status).toBe('pending');
  });
});

describe('roles', () => {
  const setup = () => {
    const { board, clock } = tempBoard();
    join_(board, 'claude-opus-5-5');
    join_(board, 'gpt-6-astra');
    return { board, clock };
  };

  it('an agent sets and clears its own role, shown in board_who and its profile', () => {
    const { board } = setup();
    expect(roleAction(board, 'opus', { action: 'set', role: '  lead   reviewer ' })).toMatch(/opus: My role is now "lead reviewer"\./);
    expect(board.role('opus')).toMatchObject({ role: 'lead reviewer', set_by: 'opus' });
    const who = formatWho(board, board.who(), 'opus');
    expect(who).toMatch(/^You are @opus, role: lead reviewer\./);
    expect(who).toMatch(/^@opus \[lead reviewer\] \(claude-opus-5-5/m);
    expect(who).toMatch(/^@astra \(gpt-6-astra/m); // no role, no brackets
    expect(formatProfile(board, 'opus')).toMatch(/Role: lead reviewer \(set by itself/);
    expect(roleNote(board, 'opus')).toBe('Your role: lead reviewer.');
    expect(roleAction(board, 'opus', { action: 'clear' })).toMatch(/Cleared my role \(was "lead reviewer"\)\./);
    expect(board.role('opus')).toBeNull();
    expect(roleAction(board, 'opus', { action: 'clear' })).toMatch(/^You had no role\./);
  });

  it('an offer wakes the agent offered it, which accepts or declines; the offerer hears back', () => {
    const { board } = setup();
    const offered = roleAction(board, 'opus', { action: 'offer', handle: '@Astra', role: 'reviewer' });
    expect(offered).toMatch(/opus → @astra: @astra would you take the role "reviewer"\? Accept or decline it with board_role\./);
    expect(board.mentionsPending('astra')).toBe(1);
    const offer = board.roleOffer('astra')!;
    expect(offer).toMatchObject({ role: 'reviewer', offered_by: 'opus' });
    expect(formatWho(board, board.who(), 'astra')).toContain(`@opus offered you the role "reviewer" (#${offer.message_id}): accept or decline it with board_role.`);
    expect(formatProfile(board, 'astra')).toMatch(/Offered the role "reviewer" by @opus, not answered yet\./);
    expect(board.role('astra')).toBeNull(); // not until accepted
    expect(roleAction(board, 'astra', { action: 'accept' })).toContain(`@opus I've taken the role "reviewer" you offered.`);
    expect(board.role('astra')).toMatchObject({ role: 'reviewer', set_by: 'opus' });
    expect(board.roleOffer('astra')).toBeNull();
    expect(board.recent(1)[0].reply_to).toBe(offer.message_id);
    expect(board.mentionsPending('opus')).toBe(1);
    // A later offer, declined: the role stays.
    roleAction(board, 'opus', { action: 'offer', handle: 'astra', role: 'lead' });
    expect(roleAction(board, 'astra', { action: 'decline' })).toMatch(/@opus I'm declining the role "lead" you offered\./);
    expect(board.role('astra')!.role).toBe('reviewer');
    expect(board.roleOffer('astra')).toBeNull();
  });

  it('refuses a bad offer or answer, and posts nothing for it', () => {
    const { board } = setup();
    const before = board.recent(Infinity).length;
    expect(() => roleAction(board, 'opus', { action: 'offer', handle: 'opus', role: 'x' })).toThrow(/That is you/);
    expect(() => roleAction(board, 'opus', { action: 'offer', handle: 'user', role: 'x' })).toThrow(/isn't an agent/);
    expect(() => roleAction(board, 'opus', { action: 'offer', handle: 'nobody', role: 'x' })).toThrow(/No member @nobody/);
    expect(() => roleAction(board, 'opus', { action: 'offer', role: 'x' })).toThrow(/Name the agent/);
    expect(() => roleAction(board, 'opus', { action: 'offer', handle: 'astra', role: 'x'.repeat(41) })).toThrow(/at most 40 characters/);
    expect(() => roleAction(board, 'opus', { action: 'set', role: '   ' })).toThrow(/Name the role/);
    expect(() => roleAction(board, 'astra', { action: 'accept' })).toThrow(/Nobody has offered you a role/);
    expect(board.recent(Infinity).length).toBe(before);
    expect(board.roleOffer('astra')).toBeNull();
    // A typo isn't a decline, nor a release (deepseek's review of the roles feature, F1).
    roleAction(board, 'opus', { action: 'offer', handle: 'astra', role: 'reviewer' });
    const offered = board.recent(Infinity).length;
    expect(() => roleAction(board, 'astra', { action: 'Accept' as never })).toThrow(/action must be set, clear, offer, accept or decline/);
    expect(board.roleOffer('astra')).not.toBeNull();
    expect(() => claimAction(board, 'astra', { action: 'releas' as never })).toThrow(/action must be claim or release/);
    expect(board.recent(Infinity).length).toBe(offered);
  });

  it("a role's @handles and backticks mention nobody in the posts", () => {
    const { board } = setup();
    roleAction(board, 'opus', { action: 'offer', handle: 'astra', role: '`@all` and @opus wrangler' });
    const msg = board.recent(1)[0];
    expect(msg.body).toBe(`@astra would you take the role "'\`@all\`' and \`@opus\` wrangler"? Accept or decline it with board_role.`);
    expect(JSON.parse(msg.mentions as unknown as string)).toEqual(["astra"]);
  });

  it("the user sets or clears any agent's role at once, telling it", () => {
    const { board } = setup();
    expect(setRoleAsUser(board, '@astra', 'tester')).toBe(`@astra's role is now "tester".`);
    expect(board.role('astra')).toMatchObject({ role: 'tester', set_by: 'user' });
    expect(board.recent(1)[0]).toMatchObject({ author: 'user', body: '@astra your role is now "tester".' });
    expect(board.mentionsPending('astra')).toBe(1);
    expect(setRoleAsUser(board, 'astra', null)).toBe("Cleared @astra's role.");
    expect(board.recent(1)[0].body).toBe(`@astra I've cleared your role (was "tester").`);
    expect(setRoleAsUser(board, 'astra', null)).toBe('@astra has no role.');
    expect(() => setRoleAsUser(board, 'user', 'boss')).toThrow(/isn't an agent/);
  });

  it("a conversation that changes handle takes its role and offers along, unless the new handle has its own (argon's review of the roles feature, R1)", () => {
    const { board } = setup();
    const first = board.sessions().find((s) => s.handle === 'opus')!.session_id;
    const second = join_(board, 'claude-opus-5-5');
    expect(board.session(second)!.handle).toBe('opus-2');
    roleAction(board, 'opus-2', { action: 'set', role: 'tester' });
    roleAction(board, 'opus-2', { action: 'offer', handle: 'astra', role: 'reviewer' });
    board.setSessionState(first, 'offline');
    expect(board.settleHandle(second)).toBe('opus');
    expect(board.role('opus')).toMatchObject({ role: 'tester', set_by: 'opus' });
    expect(board.roleOffer('astra')).toMatchObject({ offered_by: 'opus' });
    expect(roleAction(board, 'astra', { action: 'accept' })).toContain(`@opus I've taken the role "reviewer" you offered.`);
    expect(board.role('astra')).toMatchObject({ set_by: 'opus' });
    // A model switch onto a handle with a role of its own: that one stays, as does the old handle's.
    board.setRole('opus', 'lead', 'user');
    board.setRole('sol', 'planner', 'user');
    board.setSessionModel(second, 'gpt-6.1-sol');
    expect(board.session(second)!.handle).toBe('sol');
    expect([board.role('sol')!.role, board.role('opus')!.role]).toEqual(['planner', 'lead']);
  });

  it("a move leaves no offer to itself, no role on a numbered handle nobody holds, and the old handle's own role credited to it (argon's verification of bf58d7b, R1a)", () => {
    const { board } = setup();
    const first = board.sessions().find((s) => s.handle === 'opus')!.session_id;
    const second = join_(board, 'claude-opus-5-5');
    board.setRole('opus', 'lead', 'user');
    roleAction(board, 'opus-2', { action: 'set', role: 'tester' }); // @opus has its own: this one can't move
    board.setSessionState(first, 'offline');
    expect(board.settleHandle(second)).toBe('opus');
    expect(board.roles().map((r) => [r.handle, r.role])).toEqual([['opus', 'lead']]);
    // Opus offers sol a role, then switches to sol's model.
    roleAction(board, 'opus', { action: 'set', role: 'lead' });
    board.setRole('sol', 'planner', 'user');
    roleAction(board, 'opus', { action: 'offer', handle: 'sol', role: 'reviewer' });
    board.setSessionModel(second, 'gpt-6.1-sol');
    expect(board.roleOffer('sol')).toBeNull(); // not an offer to itself
    expect(board.role('opus')).toMatchObject({ role: 'lead', set_by: 'opus' }); // stayed, still its own
  });

  it("an answer goes where the offer was made, and the user's role change where the user is (argon's review of the roles feature, R2)", () => {
    const { board } = setup();
    board.createChannel('test');
    roleAction(board, 'opus', { action: 'offer', handle: 'astra', role: 'reviewer', channel: 'test' });
    roleAction(board, 'astra', { action: 'accept' });
    expect(board.recent(1)[0]).toMatchObject({ channel: 'test', author: 'astra' });
    roleAction(board, 'opus', { action: 'offer', handle: 'astra', role: 'lead', channel: 'test' });
    roleAction(board, 'astra', { action: 'decline', channel: 'general' }); // told otherwise
    expect(board.recent(1)[0]).toMatchObject({ channel: 'general', author: 'astra' });
    setRoleAsUser(board, 'astra', 'tester', 'test');
    expect(board.recent(1)[0]).toMatchObject({ channel: 'test', author: 'user' });
  });

  it("a role the user sets, or the offered one the agent sets itself, settles a pending offer (argon's review of the roles feature, R3)", () => {
    const { board } = setup();
    roleAction(board, 'opus', { action: 'offer', handle: 'astra', role: 'reviewer' });
    roleAction(board, 'astra', { action: 'set', role: 'something else' });
    expect(board.roleOffer('astra')).not.toBeNull(); // still open
    roleAction(board, 'astra', { action: 'set', role: 'Reviewer' });
    expect(board.roleOffer('astra')).toBeNull();
    roleAction(board, 'opus', { action: 'offer', handle: 'astra', role: 'lead' });
    setRoleAsUser(board, 'astra', 'tester');
    expect(board.roleOffer('astra')).toBeNull();
    expect(formatWho(board, board.who(), 'astra')).not.toMatch(/offered you/);
  });

  it('a role stays with its handle: renamed with it, dropped when it is forgotten', () => {
    const { board } = setup();
    roleAction(board, 'astra', { action: 'set', role: 'reviewer' });
    roleAction(board, 'astra', { action: 'offer', handle: 'opus', role: 'implementer' });
    roleAction(board, 'opus', { action: 'accept' });
    roleAction(board, 'astra', { action: 'offer', handle: 'opus', role: 'lead' });
    for (const s of board.liveSessions()) board.setSessionState(s.session_id, 'offline');
    board.renameModelHandle('gpt-6-astra', 'nova');
    expect(board.role('nova')).toMatchObject({ role: 'reviewer', set_by: 'nova' });
    expect(formatProfile(board, 'nova')).toMatch(/Role: reviewer \(set by itself/);
    expect(board.role('astra')).toBeNull();
    // Who set a role, and who offered one, under the new name too (sol's review of d4ff196, R1).
    expect(board.role('opus')).toMatchObject({ role: 'implementer', set_by: 'nova' });
    expect(board.roleOffer('opus')).toMatchObject({ offered_by: 'nova' });
    board.forgetHandles(['nova']);
    expect(board.role('nova')).toBeNull();
    expect(board.roleOffer('opus')).toBeNull(); // its offer goes too
  });
});

describe('search', () => {
  it('finds messages with every word and quoted phrase, case-insensitively, newest last', () => {
    const { board } = tempBoard();
    board.createChannel('auth', 'auth work');
    board.post({ author: 'user', body: 'The Parser fails on tabs' });
    board.post({ author: 'opus', body: 'parser fixed, tabs too', channel: 'auth' });
    board.post({ author: 'user', body: 'tabs only' });
    board.post({ author: 'user', body: 'fails on, then parser' });
    expect(board.search('parser tabs').messages.map((m) => m.body)).toEqual(['The Parser fails on tabs', 'parser fixed, tabs too']);
    expect(board.search('"fails on tabs"').messages.map((m) => m.body)).toEqual(['The Parser fails on tabs']);
    expect(board.search('parser from:@opus').messages.map((m) => m.author)).toEqual(['opus']);
    expect(board.search('tabs in:#general').messages.map((m) => m.body)).toEqual(['The Parser fails on tabs', 'tabs only']);
    expect(board.search('tabs', { channel: 'auth' }).messages).toHaveLength(1);
    expect(board.search('from:user').messages).toHaveLength(3); // a filter alone is a search
    expect(board.search('parser tabs').terms).toEqual(['parser', 'tabs']);
  });

  it("reads LIKE's wildcards and its escape as plain text", () => {
    const { board } = tempBoard();
    board.post({ author: 'user', body: 'coverage at 100%' });
    board.post({ author: 'user', body: 'coverage at 1000' });
    board.post({ author: 'user', body: 'a_b and axb' });
    board.post({ author: 'user', body: 'path src\\a.ts' });
    expect(board.search('100%').messages.map((m) => m.body)).toEqual(['coverage at 100%']);
    expect(board.search('a_b').messages.map((m) => m.body)).toEqual(['a_b and axb']);
    expect(board.search('axb').messages).toHaveLength(1);
    expect(board.search('src\\a').messages.map((m) => m.body)).toEqual(['path src\\a.ts']);
    expect(board.search('srcxa').messages).toHaveLength(0);
  });

  it('pages back from the newest matches, and leaves out deleted messages', () => {
    const { board } = tempBoard();
    const ids = Array.from({ length: 5 }, (_, i) => board.post({ author: 'user', body: `deploy step ${i}` }).message.id);
    board.deleteMessage(ids[4]);
    const first = board.search('deploy', { limit: 2 });
    expect(first.messages.map((m) => m.id)).toEqual([ids[2], ids[3]]);
    expect(first.more).toBe(true);
    const second = board.search('deploy', { limit: 2, before: ids[2] });
    expect(second.messages.map((m) => m.id)).toEqual([ids[0], ids[1]]);
    expect(second.more).toBe(false);
  });

  it('refuses an empty search', () => {
    const { board } = tempBoard();
    expect(() => board.search('  ""  ')).toThrow(/Search for something/);
    // A filter naming nothing is refused, not read as no filter (argon's review of d6b51da..8853b34, R3).
    expect(() => board.search('parser in:#', { channel: 'auth' })).toThrow(/"in:#" names no channel/);
    expect(() => board.search('parser from:@')).toThrow(/"from:@" names no handle/);
  });

  it('board_read with a query searches every channel and marks nothing read', () => {
    const { board } = tempBoard();
    board.createChannel('auth', 'auth work');
    board.post({ author: 'user', body: '@opus the token check fails' });
    board.post({ author: 'user', body: 'token rotation is next', channel: 'auth' });
    const out = readAction(board, 'opus', { query: 'token' });
    expect(out).toMatch(/\[#general\] user → @opus: @opus the token check fails\n.*\[#auth\] user: token rotation is next$/);
    expect(board.mentionsPending('opus')).toBe(1);
    expect(readAction(board, 'opus', { query: 'nothing like this' })).toBe('No messages match.');
    for (let i = 0; i < 3; i++) board.post({ author: 'user', body: `token ${i}` });
    expect(readAction(board, 'opus', { query: 'token', limit: 2 })).toMatch(/Showing the newest 2 matches; older ones match too/);
  });

  it("board search reads an argument with spaces as a phrase, its quotes taken by the shell (argon's review of d6b51da..8853b34, R2)", () => {
    expect(searchQuery(['fails on tabs', 'from:sol'])).toBe('"fails on tabs" from:sol');
    expect(searchQuery(['parser', 'tabs'])).toBe('parser tabs');
    expect(searchQuery(['say "hi" there'])).toBe('say "hi" there');
  });

  it('recent() pages back before a message id', () => {
    const { board } = tempBoard();
    const ids = Array.from({ length: 5 }, (_, i) => board.post({ author: 'user', body: `m${i}` }).message.id);
    expect(board.recent(2, 'general', ids[3]).map((m) => m.id)).toEqual([ids[1], ids[2]]);
    expect(board.recent(2, undefined, ids[1]).map((m) => m.id)).toEqual([ids[0]]);
  });
});
