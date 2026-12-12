import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { harnessesIn, initHarnesses, pickWorktrees, staleSetup, worktrees } from '../src/cli/setup.ts';
import { doctorReport } from '../src/cli/doctor.ts';
import { runCommand } from '../src/web/commands.ts';
import { Board, NoRoomError, ancestors, boardExcludePattern, boardInGitDir, coreBare, isGitDir, notesHint, resolveRoom, worktreeOf } from '../src/core/index.ts';
import { sessionStart } from '../src/hooks/claude.ts';
import { postAction } from '../src/tools/actions.ts';
import { tempDir } from './helpers.ts';

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

describe('resolveRoom errors and process lookup (kimi review #18, #19)', () => {
  it('names BOARD_ROOM_DIR when it points nowhere', () => {
    expect(() => resolveRoom(tempDir(), { BOARD_ROOM_DIR: join(tempDir(), 'missing') })).toThrow(/BOARD_ROOM_DIR points to .*missing, which doesn't exist/);
  });

  it("doesn't pass off our own parent as another process's ancestor", () => {
    // Exercised only when the process table can't be read; a pid that isn't ours
    // must then get no ancestors rather than ours.
    expect(ancestors(process.pid).length).toBeGreaterThan(0);
    expect(ancestors(2 ** 22 + 19)).toEqual([]);
  });
});

describe('resolveRoom', () => {
  it('outside git, makes a board only when asked, and subfolders then share it', () => {
    const dir = tempDir();
    expect(() => resolveRoom(dir, {})).toThrow(NoRoomError);
    expect(() => resolveRoom(dir, {})).toThrow(/Not in a git repo.*git init.*board init --here/);
    const room = resolveRoom(dir, {}, { create: 'always' });
    expect(room.root).toBe(dir);
    expect(room.gitCommonDir).toBeNull();
    expect(room.id).toMatch(/^[0-9a-f]{12}$/);
    Board.open(room).close(); // the board now exists
    mkdirSync(join(dir, 'sub', 'deeper'), { recursive: true });
    expect(resolveRoom(join(dir, 'sub', 'deeper'), {}).root).toBe(dir);
  });

  it("in a git repo, board servers and hooks don't start a board; the CLI does", () => {
    const repo = tempDir();
    git(repo, 'init', '-q');
    // Codex runs its board server in every folder it opens: that alone mustn't leave a .board/ behind.
    expect(() => resolveRoom(repo, {}, { create: 'never' })).toThrow(/No board in .* yet\. Run `board init`/);
    Board.open(resolveRoom(repo, {})).close(); // the CLI's default: make the repo's board
    expect(resolveRoom(repo, {}, { create: 'never' }).root).toBe(resolveRoom(repo, {}).root);
  });

  it('shares one room across the main worktree, subdirectories and linked worktrees', () => {
    const base = tempDir();
    const repo = join(base, 'repo');
    execFileSync('git', ['init', '-q', repo]);
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', join(base, 'wt'), '-b', 'feature');
    execFileSync('git', ['-C', repo, 'rev-parse', '--show-toplevel']);

    const main = resolveRoom(repo, {});
    const linked = resolveRoom(join(base, 'wt'), {});
    expect(linked.root).toBe(main.root);
    expect(linked.id).toBe(main.id);
    expect(main.root.toLowerCase()).toBe(repo.toLowerCase());
  });

  it("a bare repo called .git holds the board itself, not its parent; only [core] bare counts (deepseek's project review #4, sol's R1)", () => {
    const base = tempDir();
    const bare = join(base, 'webroot', '.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    expect(resolveRoom(bare, {}).root.toLowerCase()).toBe(realpathSync(bare).toLowerCase());
    // A bare key in another section isn't core.bare.
    const repo = join(base, 'repo');
    execFileSync('git', ['init', '-q', repo]);
    git(repo, 'config', 'remote.fixture.bare', 'true');
    expect(resolveRoom(repo, {}).root.toLowerCase()).toBe(realpathSync(repo).toLowerCase());
    expect(coreBare('[core]\n\tbare = true\n')).toBe(true);
    expect(coreBare('[core]\n\tbare = false\n[remote "x"]\n\tbare = true\n')).toBe(false);
    expect(coreBare('[CORE]\n\tBare\n')).toBe(true);
    expect(coreBare('[core]\n\tbare = "true"\n')).toBe(true); // quoted (astra's review)
  });

  it("a separate git dir called .git: its worktrees share one room, where git places the main worktree (sol's R1)", () => {
    const base = tempDir();
    const meta = join(base, 'backup', 'meta', '.git');
    const work = join(base, 'work', 'repo');
    mkdirSync(join(base, 'backup', 'meta'), { recursive: true });
    execFileSync('git', ['init', '-q', '--separate-git-dir', meta, work]);
    git(work, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(work, 'worktree', 'add', '-q', join(base, 'linked'), '-b', 'linked');
    const primary = resolveRoom(work, {});
    expect(resolveRoom(join(base, 'linked'), {}).id).toBe(primary.id);
    expect(primary.root.toLowerCase()).toBe(realpathSync(dirname(meta)).toLowerCase());
  });

  it("tells an agent in a linked worktree where the board's notes are, and posts flag a note that isn't there (deepseek's project review #8)", () => {
    const base = tempDir();
    const repo = join(base, 'repo');
    const wt = join(base, 'wt');
    execFileSync('git', ['init', '-q', repo]);
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'feature');
    const room = resolveRoom(repo, {});
    expect(notesHint(room, repo)).toBe('');
    expect(notesHint(room, wt)).toContain(`Board notes go in ${join(room.dir, 'notes')}, not this worktree's .board/notes/`);

    const board = Board.open(room);
    try {
      // A fresh Claude Code session, registered only after its first response, is told too (R3).
      const fresh = sessionStart({ session_id: 'fresh', cwd: wt, source: 'startup' }, {});
      expect(JSON.parse(fresh.stdout!).hookSpecificOutput.additionalContext).toContain(`Board notes go in ${join(room.dir, 'notes')}`);
      mkdirSync(join(wt, '.board', 'notes'), { recursive: true });
      writeFileSync(join(wt, '.board', 'notes', 'review.md'), 'findings');
      const stray = postAction(board, 'user', { body: 'Findings in .board/notes/review.md.' });
      expect(stray).toContain(`Not in the board's notes folder, ${join(room.dir, 'notes')}: .board/notes/review.md.`);
      mkdirSync(join(room.dir, 'notes'), { recursive: true });
      writeFileSync(join(room.dir, 'notes', 'review.md'), 'findings');
      expect(postAction(board, 'user', { body: 'Findings in `.board/notes/review.md`.' })).not.toContain('notes folder');
      // Cited by line, anchor, emphasis or glob, it's the same note (argon's review of 798479c..035e94d, R3).
      const cited = 'See .board/notes/review.md:42, .board/notes/review.md:42:7, .board/notes/review.md#r1, *.board/notes/review.md*, _.board/notes/review.md_ and .board/notes/review.*';
      expect(postAction(board, 'user', { body: cited })).not.toContain('notes folder');
      expect(postAction(board, 'user', { body: 'And .board/notes/other.md:3.' })).toContain(': .board/notes/other.md.');
      // A naming pattern is no file (the user, live in a swarm test: `ncp-<area>.md` warned about `ncp-`).
      const pattern = 'Name yours .board/notes/ncp-<area>.md, `.board/notes/{name}-review.md` or .board/notes/[topic].md';
      expect(postAction(board, 'user', { body: pattern })).not.toContain('notes folder');

      // Waking an agent to open a note that isn't there is refused, and nothing is
      // posted or queued (astra's agent-experience review, 5).
      board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      const before = board.recent(1)[0].id;
      expect(() => postAction(board, 'user', { body: '@astra verify the fix in .board/notes/fix.md' })).toThrow(
        `Not posted: .board/notes/fix.md isn't in the board's notes folder, ${join(room.dir, 'notes')}, and this post would wake @astra to open it.`,
      );
      expect(board.recent(1)[0].id).toBe(before);
      expect(board.mentionsPending('astra')).toBe(0);
      // Once it's there, the same post goes; a note that's there with one that isn't is still refused.
      writeFileSync(join(room.dir, 'notes', 'fix.md'), 'the fix');
      expect(postAction(board, 'user', { body: '@astra verify the fix in .board/notes/fix.md' })).toMatch(/Will wake: @astra/);
      expect(() => postAction(board, 'user', { body: '@astra see .board/notes/fix.md and .board/notes/gone.md' })).toThrow(/\.board\/notes\/gone\.md isn't/);
      // Mentioning only the user, it posts with the warning, as before.
      expect(postAction(board, 'astra', { body: '@user planning .board/notes/plan.md' })).toContain(': .board/notes/plan.md.');
      // A quoted path is the whole path, spaces and all (astra's review of cf74bf2, 4).
      writeFileSync(join(room.dir, 'notes', 'Review Summary.md'), 'summary');
      expect(postAction(board, 'user', { body: '@astra see `.board/notes/Review Summary.md` please' })).toMatch(/Will wake: @astra/);
      expect(postAction(board, 'user', { body: '@astra and ".board/notes/Review Summary.md" too' })).toMatch(/Will wake: @astra/);
      expect(() => postAction(board, 'user', { body: '@astra see `.board/notes/Other Summary.md`' })).toThrow(/\.board\/notes\/Other Summary\.md isn't/);
      // Asking for a note to be written: new_notes says it isn't there yet on purpose (5).
      expect(() => postAction(board, 'user', { body: '@astra write findings to .board/notes/new-review.md' })).toThrow(/pass new_notes/);
      expect(postAction(board, 'user', { body: '@astra write findings to .board/notes/new-review.md', new_notes: true })).toMatch(/Will wake: @astra/);
    } finally {
      board.close();
    }
  });

  it("board init keeps the files it writes out of git, as .board/ is, but leaves a file the repo tracks alone (the user, Nov 21)", () => {
    const repo = tempDir();
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'CLAUDE.md'), '# Our own notes\n');
    git(repo, 'add', 'CLAUDE.md');
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
    const room = resolveRoom(repo, {});
    Board.open(room).close(); // as board init does first: .board/ goes in info/exclude
    const lines = initHarnesses(room, ['claude', 'codex'], repo);
    const exclude = readFileSync(join(room.gitCommonDir!, 'info', 'exclude'), 'utf8').split(/\r?\n/);
    for (const p of ['/.mcp.json', '/.claude/settings.local.json', '/.claude/skills/agent-board/SKILL.md', '/.agents/skills/agent-board/SKILL.md', '/AGENTS.md', '/.codex/hooks.json']) {
      expect(exclude, p).toContain(p);
    }
    expect(exclude).not.toContain('/CLAUDE.md');
    expect(lines.at(-1)).toMatch(/^Kept out of git \(in \.git\/info\/exclude; tracked files are left alone\): .*\.mcp\.json/);
    // Only the tracked file the board's block went into shows as changed.
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' });
    expect(status.trim()).toBe('M CLAUDE.md');
    // Again: nothing repeated.
    initHarnesses(room, ['claude', 'codex'], repo);
    const again = readFileSync(join(room.gitCommonDir!, 'info', 'exclude'), 'utf8').split(/\r?\n/);
    expect(again.filter((l) => l === '/.mcp.json')).toHaveLength(1);
  });

  it('board init --agy adds the board MCP server to .agents/mcp_config.json, keeping other servers, out of git (the user, Nov 26)', async () => {
    const repo = tempDir();
    git(repo, 'init', '-q');
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    mkdirSync(join(repo, '.agents'));
    writeFileSync(join(repo, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { other: { command: 'other-server' } } }));
    const room = resolveRoom(repo, {});
    Board.open(room).close();
    const lines = initHarnesses(room, ['agy'], repo);
    const config = JSON.parse(readFileSync(join(repo, '.agents', 'mcp_config.json'), 'utf8'));
    expect(config.mcpServers.other).toEqual({ command: 'other-server' });
    expect(config.mcpServers.board).toMatchObject({ env: { BOARD_HARNESS: 'antigravity' } });
    expect(config.mcpServers.board.args.at(-1)).toBe('mcp');
    expect(existsSync(join(repo, '.agents', 'skills', 'agent-board', 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(repo, 'AGENTS.md'), 'utf8')).toContain('agent-board:begin');
    expect(lines.join('\n')).toMatch(/Antigravity: restart agy in this repo/);
    expect(harnessesIn(repo)).toEqual(['agy']);
    const exclude = readFileSync(join(room.gitCommonDir!, 'info', 'exclude'), 'utf8').split(/\r?\n/);
    expect(exclude).toContain('/.agents/mcp_config.json');
    expect(exclude).toContain('/.agents/hooks.json');
    const path = join(repo, '.agents', 'hooks.json');
    const hooks = JSON.parse(readFileSync(path, 'utf8'));
    expect(hooks['agent-board'].PreInvocation[0].command).toMatch(new RegExp(` hook agy ${room.id}$`));
    expect(config.mcpServers.board.env.BOARD_AGY_ROOM_ID).toBe(room.id);
    expect(hooks['agent-board'].Stop).toEqual(hooks['agent-board'].PreInvocation);
    writeFileSync(path, JSON.stringify({ custom: { Stop: [] } }));
    expect(staleSetup(room, repo).some((i) => i.what.includes('.agents/hooks.json') && i.init.includes('agy'))).toBe(true);
    initHarnesses(room, ['agy'], repo);
    initHarnesses(room, ['agy'], repo);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ...hooks, custom: { Stop: [] } });
    // Current, it's reported so; stale (another server command, an old block), /init agy updates it (neon's review of b35bdd8, 1).
    const clean = { ...process.env, DSH_HOME: tempDir(), PI_CODING_AGENT_DIR: tempDir() };
    expect(staleSetup(room, repo, undefined, clean)).toEqual([]);
    config.mcpServers.board.env.BOARD_HARNESS = 'codex';
    writeFileSync(join(repo, '.agents', 'mcp_config.json'), JSON.stringify(config));
    writeFileSync(join(repo, 'AGENTS.md'), '<!-- agent-board:begin -->\nold\n<!-- agent-board:end -->\n');
    const stale = staleSetup(room, repo, undefined, clean);
    expect(stale.map((i) => [i.what, i.init])).toEqual([
      ['the board MCP server in .agents/mcp_config.json', ['agy']],
      [expect.stringContaining('AGENTS.md'), ['agy']],
    ]);
    // board doctor has an Antigravity line, and a FIX for a server that can't run (2).
    config.mcpServers.board.args = ['/nowhere/cli/index.ts', 'mcp'];
    writeFileSync(join(repo, '.agents', 'mcp_config.json'), JSON.stringify(config));
    const board = Board.open(room);
    try {
      const report = await doctorReport(board);
      expect(report).toMatch(/^Antigravity: FIX: the board MCP server in .*mcp_config\.json runs \/nowhere\/cli\/index\.ts, which doesn't exist; rerun board init --agy\.$/m);
      // Not between OpenCode's line and its service line (neon's verification of ddee641, 2).
      const lines = report.split('\n');
      expect(lines[lines.findIndex((l) => l.startsWith('OpenCode:')) + 1]).toMatch(/^ {13}service /);
    } finally {
      board.close();
    }
  });

  it("/worktrees lists each worktree's setup, and /init sets up all of them or the ones named (the user, Nov 21)", () => {
    const base = tempDir();
    const repo = join(base, 'repo');
    execFileSync('git', ['init', '-q', repo]);
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', join(base, 'wt-a'), '-b', 'a');
    git(repo, 'worktree', 'add', '-q', join(base, 'wt-b'), '-b', 'b');
    const board = Board.open(resolveRoom(repo, {}));
    try {
      // Set up where board web runs: the others have nothing (their files aren't in git).
      runCommand(board, '/init claude codex', 'general');
      let report = runCommand(board, '/worktrees', 'general').text.split('\n');
      expect(report).toHaveLength(3);
      expect(report[0]).toMatch(/^repo \(main\): set up for claude, codex {2}/);
      expect(report[1]).toMatch(/^wt-a: not set up {2}/);
      expect(report[2]).toMatch(/^wt-b: not set up {2}/);
      // One by name.
      expect(runCommand(board, '/init codex wt-a', 'general').text).toMatch(/Wrote .*hooks\.json/);
      expect(existsSync(join(base, 'wt-a', '.codex', 'hooks.json'))).toBe(true);
      expect(existsSync(join(base, 'wt-b', '.codex', 'hooks.json'))).toBe(false);
      expect(() => runCommand(board, '/init codex nowhere', 'general')).toThrow(/No worktree "nowhere"\. Worktrees: repo, wt-a, wt-b/);
      // All of them, each said apart.
      const all = runCommand(board, '/init claude codex --all', 'general').text;
      expect(all.match(/^In .*$/gm)).toHaveLength(3);
      report = runCommand(board, '/worktrees', 'general').text.split('\n');
      expect(report.every((l) => /: set up for claude, codex {2}/.test(l))).toBe(true);
      // Their files stay out of git in every worktree, through the shared info/exclude.
      for (const wt of ['wt-a', 'wt-b']) {
        expect(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: join(base, wt), encoding: 'utf8' }).trim(), wt).toBe('');
      }
      expect(() => runCommand(board, '/init --all', 'general')).toThrow(/Usage: \/init/);
    } finally {
      board.close();
    }
  });

  it("worktree setup sticks to this repo's checkouts, names them unambiguously, and reports only the board's own setup (astra's review of d716808, 4-7)", () => {
    const base = tempDir();
    const repo = join(base, 'repo');
    execFileSync('git', ['init', '-q', repo]);
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    mkdirSync(join(base, 'one'));
    mkdirSync(join(base, 'two'));
    git(repo, 'worktree', 'add', '-q', join(base, 'one', 'review'), '-b', 'r1');
    git(repo, 'worktree', 'add', '-q', join(base, 'two', 'review'), '-b', 'r2');
    git(repo, 'worktree', 'add', '-q', join(base, 'Feature A'), '-b', 'fa');
    git(repo, 'worktree', 'add', '-q', join(base, 'moved'), '-b', 'mv');
    // 4: a worktree moved by hand, and another repo now where it was.
    renameSync(join(base, 'moved'), join(base, 'moved-away'));
    execFileSync('git', ['init', '-q', join(base, 'moved')]);
    const board = Board.open(resolveRoom(repo, {}));
    try {
      const trees = worktrees(board.room).map((t) => t.replace(/\\/g, '/').toLowerCase());
      expect(trees.some((t) => t.endsWith('/moved'))).toBe(false);
      expect(trees).toHaveLength(4); // repo, one/review, two/review, Feature A
      // 5: a folder name two worktrees share is ambiguous; a path or a quoted name is exact.
      expect(() => runCommand(board, '/init codex review', 'general')).toThrow(/"review" names 2 worktrees/);
      runCommand(board, `/init codex ${join(base, 'two', 'review')}`, 'general');
      expect(existsSync(join(base, 'two', 'review', '.codex', 'hooks.json'))).toBe(true);
      expect(existsSync(join(base, 'one', 'review', '.codex', 'hooks.json'))).toBe(false);
      runCommand(board, '/init codex "Feature A"', 'general');
      expect(existsSync(join(base, 'Feature A', '.codex', 'hooks.json'))).toBe(true);
      // OpenCode, where its installer puts it, is reported (astra's verification of 6e14aa2, 2).
      initHarnesses(board.room, ['opencode'], join(base, 'Feature A'));
      expect(harnessesIn(join(base, 'Feature A'))).toEqual(['codex', 'opencode']);
      // A stale setup's repair hint names a spaced worktree so that following it works (3).
      writeFileSync(join(base, 'Feature A', '.agents', 'skills', 'agent-board', 'SKILL.md'), 'an old skill\n');
      const stale = runCommand(board, '/worktrees', 'general').text.split('\n').find((l) => l.startsWith('Feature A'))!;
      const hint = /\((\/init [^)]*)\)/.exec(stale)![1];
      expect(hint).toMatch(/"[^"]*Feature A"$/);
      runCommand(board, hint, 'general');
      expect(readFileSync(join(base, 'Feature A', '.agents', 'skills', 'agent-board', 'SKILL.md'), 'utf8')).not.toBe('an old skill\n');
      // A folder named like an /init word (all, a harness) is given by its path, so the hint
      // sets up only it, not every worktree (astra's verification of bbaa970).
      for (const name of ['all', 'codex']) {
        git(repo, 'worktree', 'add', '-q', join(base, name), '-b', `b-${name}`);
        initHarnesses(board.room, ['opencode'], join(base, name));
        writeFileSync(join(base, name, '.agents', 'skills', 'agent-board', 'SKILL.md'), 'an old skill\n');
      }
      const lines = runCommand(board, '/worktrees', 'general').text.split('\n');
      for (const name of ['all', 'codex']) {
        const h = /\((\/init [^)]*)\)/.exec(lines.find((l) => l.startsWith(`${name}:`))!)![1];
        expect(h, name).toMatch(new RegExp(`"[^"]*${name}"$`));
        runCommand(board, h, 'general');
      }
      expect(existsSync(join(base, 'one', 'review', 'opencode.json'))).toBe(false); // a sibling left alone
      // 7: someone else's hook isn't the board's; the board's instructions alone are said apart.
      mkdirSync(join(base, 'one', 'review', '.claude'), { recursive: true });
      writeFileSync(join(base, 'one', 'review', '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node my-hook.js' }] }] } }));
      expect(harnessesIn(join(base, 'one', 'review'))).toEqual([]);
      expect(harnessesIn(join(base, 'two', 'review'))).toEqual(['codex']);
      writeFileSync(join(base, 'one', 'review', 'AGENTS.md'), '<!-- agent-board:begin -->\nboard\n<!-- agent-board:end -->\n');
      const report = runCommand(board, '/worktrees', 'general').text;
      expect(report).toMatch(/review: the board instructions only \(Pi and DeepSeek Harness load the board machine-wide\)/);
      // 6: a setup file outside this repo's checkouts (Pi's settings in a repo of its own) adds no rule here.
      const piHome = join(base, 'pi-home');
      execFileSync('git', ['init', '-q', piHome]);
      const before = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = piHome;
      try {
        initHarnesses(board.room, ['pi'], repo);
      } finally {
        if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = before;
      }
      expect(existsSync(join(piHome, 'settings.json'))).toBe(true);
      expect(readFileSync(join(board.room.gitCommonDir!, 'info', 'exclude'), 'utf8')).not.toMatch(/^\/settings\.json$/m);
    } finally {
      board.close();
    }
    // 4: a bare repo with no checkouts has none to set up, not its git dir.
    const bare = join(base, 'bare.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    const bareBoard = Board.open(resolveRoom(bare, {}));
    try {
      expect(worktrees(bareBoard.room)).toEqual([]);
      expect(() => pickWorktrees(bareBoard.room, [], true, bare)).toThrow(/no worktrees to set up/);
    } finally {
      bareBoard.close();
    }
  });

  it('board init in a linked worktree sets up that worktree, on the shared board (sol project review #4)', () => {
    const base = tempDir();
    const repo = join(base, 'repo');
    const wt = join(base, 'wt');
    execFileSync('git', ['init', '-q', repo]);
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'feature');
    mkdirSync(join(wt, 'sub'));

    const room = resolveRoom(join(wt, 'sub'), {});
    expect(room.root.toLowerCase()).toBe(repo.toLowerCase()); // the board is the repo's
    const dest = worktreeOf(room, join(wt, 'sub'));
    expect(dest.toLowerCase()).toBe(wt.toLowerCase());
    expect(worktreeOf(room, repo).toLowerCase()).toBe(repo.toLowerCase());
    expect(worktreeOf(room, tempDir())).toBe(room.root); // another repo, or none: the room's

    initHarnesses(room, ['claude', 'codex', 'opencode'], dest);
    for (const f of ['.mcp.json', '.claude/settings.local.json', '.codex/hooks.json', '.codex/config.toml', 'opencode.json', 'AGENTS.md', 'CLAUDE.md']) {
      expect(existsSync(join(wt, f)), f).toBe(true);
      expect(existsSync(join(repo, f)), f).toBe(false);
    }
  });

  it('keeps the board of a bare repo inside it, not beside it where other repos sit', () => {
    const base = tempDir();
    execFileSync('git', ['init', '-q', '--bare', join(base, 'a.git')]);
    execFileSync('git', ['init', '-q', '--bare', join(base, 'b.git')]);
    const a = resolveRoom(join(base, 'a.git'), {});
    expect(a.root.toLowerCase()).toBe(join(base, 'a.git').toLowerCase());
    expect(resolveRoom(join(base, 'b.git'), {}).id).not.toBe(a.id);
    expect(boardExcludePattern(a)).toBeNull(); // git never tracks its own dir
    expect(isGitDir(a, a.root)).toBe(true);
  });

  it('a BOARD_ROOM_DIR inside a repo is kept out of git there', () => {
    const repo = tempDir();
    git(repo, 'init', '-q');
    mkdirSync(join(repo, 'sub'));
    Board.open(resolveRoom(repo, { BOARD_ROOM_DIR: join(repo, 'sub') })).close();
    expect(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8')).toContain('/sub/.board/');
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' });
    expect(status).toBe('');
  });

  it("keeps a board out of git in a linked worktree or a separate git dir's worktree too (sol's doctor review #1)", () => {
    const status = (dir: string) => execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: dir, encoding: 'utf8' });
    // A fresh repo whose main board was never opened, and a linked worktree beside it.
    const base = tempDir();
    const repo = join(base, 'repo');
    const wt = join(base, 'wt');
    execFileSync('git', ['init', '-q', repo]);
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'feature');
    // And a repo whose git dir lives elsewhere.
    const sep = join(base, 'sep');
    execFileSync('git', ['init', '-q', '--separate-git-dir', join(base, 'sep.git'), sep]);
    for (const dir of [wt, sep]) {
      const room = resolveRoom(dir, { BOARD_ROOM_DIR: dir });
      Board.open(room).close();
      expect(boardExcludePattern(room), dir).toBe('/.board/');
      expect(status(dir), dir).toBe('');
      expect(boardInGitDir(room)).toBe(false);
    }
    // A bare repo's board really is inside git's dir.
    execFileSync('git', ['init', '-q', '--bare', join(base, 'b.git')]);
    const bare = resolveRoom(join(base, 'b.git'), {});
    expect([boardExcludePattern(bare), boardInGitDir(bare)]).toEqual([null, true]);
  });

  it("a submodule's board lives in its git dir, and is reported so (sol's doctor review #2)", () => {
    const base = tempDir();
    const lib = join(base, 'lib');
    const app = join(base, 'app');
    execFileSync('git', ['init', '-q', lib]);
    git(lib, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'lib');
    execFileSync('git', ['init', '-q', app]);
    git(app, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib');
    const room = resolveRoom(join(app, 'lib'), {});
    expect(room.root.replace(/\\/g, '/').toLowerCase()).toMatch(/\/app\/\.git\/modules\/lib$/);
    Board.open(room).close();
    expect([boardExcludePattern(room), boardInGitDir(room)]).toEqual([null, true]);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: join(app, 'lib'), encoding: 'utf8' })).toBe('');
  });

  it('BOARD_ROOM_DIR overrides', () => {
    const a = tempDir();
    const b = tempDir();
    expect(resolveRoom(a, { BOARD_ROOM_DIR: b }).root).toBe(b);
  });

  it('adds .board/ to info/exclude once, not .gitignore', () => {
    const repo = tempDir();
    git(repo, 'init', '-q');
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '# existing');
    const room = resolveRoom(repo, {});
    Board.open(room).close();
    Board.open(room).close();
    const exclude = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude).toBe('# existing\n/.board/\n');
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    expect(status).toBe('');
  });
});
