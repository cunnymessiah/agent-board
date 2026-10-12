import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Board, ancestors, resolveRoom } from '../src/core/index.ts';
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
  it('uses the cwd outside git', () => {
    const dir = tempDir();
    const room = resolveRoom(dir, {});
    expect(room.root).toBe(dir);
    expect(room.gitCommonDir).toBeNull();
    expect(room.id).toMatch(/^[0-9a-f]{12}$/);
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
