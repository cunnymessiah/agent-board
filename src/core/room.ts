import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';

export interface Room {
  /** Directory that owns the board: the main worktree root, or the cwd outside git. */
  root: string;
  /** `<root>/.board` */
  dir: string;
  /** First 12 hex chars of sha256(realpath(root)). */
  id: string;
  /** The git common dir when the room is a git repo, used for `info/exclude`. */
  gitCommonDir: string | null;
}

function gitCommonDir(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * The main worktree's root, when the common dir is a `.git` with one: its
 * parent, as git itself takes it (`git worktree list` names it as the main
 * worktree from every worktree, a separate git dir's included, so every worktree
 * finds the same room). A bare repo has none, whatever its dir is called
 * (deepseek's project review #4): the board goes in the common dir itself.
 */
function mainWorktreeOf(common: string): string | null {
  if (basename(common) !== '.git') return null;
  try {
    return coreBare(readFileSync(join(common, 'config'), 'utf8')) ? null : dirname(common);
  } catch {
    return dirname(common);
  }
}

/** Whether a git config sets `core.bare` (in a [core] section; other sections' `bare` keys are theirs) (sol's R1). */
export function coreBare(config: string): boolean {
  let core = false;
  let bare = false;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[\s*([^\]\s"]+)(?:\s+"[^"]*")?\s*\]/.exec(line);
    if (section) {
      core = section[1].toLowerCase() === 'core' && !/"/.test(line);
      continue;
    }
    const kv = /^\s*bare\s*(?:=\s*(\S+))?\s*(?:[#;].*)?$/i.exec(line);
    // Git drops the quotes in a value: bare = "true" is true (astra's review).
    if (core && kv) bare = kv[1] === undefined || /^(true|yes|on|1)$/i.test(kv[1].replaceAll('"', ''));
  }
  return bare;
}

/** Outside git, with no board here or above, and not asked to make one. */
export class NoRoomError extends Error {}

/** The nearest directory at or above `dir` that already has a board. */
function existingBoardAbove(dir: string): string | null {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, '.board', 'board.db'))) return d;
    if (dirname(d) === d) return null;
  }
}

/**
 * Where a caller may start a board that doesn't exist yet: 'never' (MCP servers
 * and hooks: they serve a board, they don't make one; Codex runs its board
 * server in every folder it opens), 'git' (the CLI: a repo's board is made on
 * first use), 'always' (board init --here: this folder too, outside git).
 */
export type RoomCreate = 'never' | 'git' | 'always';

/**
 * Resolves the room for a working directory. Every worktree of a repo shares one
 * room because it resolves from the git common dir. Outside git, the room is the
 * nearest directory at or above with a board, so subfolders share it. `create`
 * says whether a board may be started where none exists; without that, a stray
 * command or a harness opened anywhere would quietly leave a .board/ behind.
 * `BOARD_ROOM_DIR` overrides all of this.
 */
export function resolveRoom(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env, opts: { create?: RoomCreate } = {}): Room {
  const create = opts.create ?? 'git';
  let root: string;
  let common: string | null = null;
  if (env.BOARD_ROOM_DIR) {
    if (!existsSync(env.BOARD_ROOM_DIR)) throw new Error(`BOARD_ROOM_DIR points to ${env.BOARD_ROOM_DIR}, which doesn't exist.`); // kimi review #19
    root = realpathSync(env.BOARD_ROOM_DIR);
    common = gitCommonDir(root);
  } else {
    common = gitCommonDir(cwd);
    if (common) {
      // The main worktree's root, when the common dir is its .git. A bare repo, a
      // submodule or a separate git dir not called .git has no such root (its
      // parent may hold other repos): the board goes in the common dir itself,
      // which git never tracks and every worktree shares.
      root = realpathSync(mainWorktreeOf(common) ?? common);
      if (create === 'never' && !existsSync(join(root, '.board', 'board.db'))) {
        throw new NoRoomError(`No board in ${root} yet. Run \`board init\` there (or \`board web\` and /init) to set one up.`);
      }
    } else {
      const here = realpathSync(cwd);
      const found = existingBoardAbove(here);
      if (!found && create !== 'always') {
        throw new NoRoomError(
          `Not in a git repo, and no board in ${here} or above. Run \`git init\` first (the board then covers the whole repo), ` +
            'or `board init --here` to make a board in this folder.',
        );
      }
      root = found ?? here;
    }
  }
  return {
    root,
    dir: join(root, '.board'),
    id: createHash('sha256').update(root).digest('hex').slice(0, 12),
    gitCommonDir: common,
  };
}

/**
 * The checkout of the room's repo whose top is `dir`, or that holds `dir` when
 * `within`, by its real path; null when it is another repo's (a folder now in the
 * place of a worktree that moved), a git dir, or no repo's (astra's review of
 * d716808, 4 and 6).
 */
export function checkoutOf(room: Room, dir: string, within = false): string | null {
  if (!room.gitCommonDir) return null;
  try {
    const [top, common] = execFileSync('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .trim()
      .split(/\r?\n/);
    if (!top || !common || realpathSync(common) !== realpathSync(room.gitCommonDir)) return null;
    const real = realpathSync(top);
    return within || real === realpathSync(dir) ? real : null;
  } catch {
    return null;
  }
}

/**
 * Where harness configs go for a command run in `cwd`: the worktree it is in,
 * when that belongs to the room's repo, else the room's root. The board is shared
 * by every worktree of a repo, but Claude Code, Codex and OpenCode read their
 * configs from the worktree they run in (sol's project review #4).
 */
export function worktreeOf(room: Room, cwd: string = process.cwd()): string {
  if (!room.gitCommonDir) return room.root;
  try {
    const [top, common] = execFileSync('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .trim()
      .split(/\r?\n/);
    return top && common && realpathSync(common) === realpathSync(room.gitCommonDir) ? realpathSync(top) : room.root;
  } catch {
    return room.root;
  }
}

/** The worktree containing `dir`, or null when `dir` is in none (inside a git dir, or outside git). */
function worktreeContaining(dir: string): string | null {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    return top ? realpathSync(top) : null;
  } catch {
    return null;
  }
}

/**
 * The `info/exclude` pattern that keeps the room's .board/ out of git, rooted at
 * the worktree that holds it (the main one, a linked one, or that of a separate
 * git dir): `/.board/`, or `/sub/.board/` for a BOARD_ROOM_DIR deeper in. The
 * common dir's info/exclude applies in every worktree. Null when the board is
 * in no worktree (no git, or inside a git dir, which git never tracks; see
 * boardInGitDir) (sol's doctor review #1).
 */
export function boardExcludePattern(room: Room): string | null {
  if (!room.gitCommonDir) return null;
  const top = worktreeContaining(room.root);
  if (!top) return null;
  const rel = relative(top, room.root).replace(/\\/g, '/');
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return `/${rel ? rel + '/' : ''}.board/`;
}

/**
 * Whether the room's board sits inside its git dir (a bare repo's, a
 * submodule's), where git never tracks it. By path, not by asking git: in a
 * submodule's git dir git follows core.worktree and says it is outside (sol's
 * doctor review #2).
 */
export function boardInGitDir(room: Room): boolean {
  if (!room.gitCommonDir) return false;
  try {
    const rel = relative(realpathSync(room.gitCommonDir), room.root);
    return !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Whether `dir` is the room's git directory itself (a bare repo's, say): no worktree files there. */
export function isGitDir(room: Room, dir: string): boolean {
  try {
    return !!room.gitCommonDir && realpathSync(dir) === realpathSync(room.gitCommonDir);
  } catch {
    return false;
  }
}

/**
 * Adds `pattern` (rooted at the repo, like `/.board/`) to the repo's
 * `info/exclude`, which git honours like .gitignore without the file being
 * committed. No-op outside git or when the pattern is already there.
 */
export function excludeFromGit(gitCommonDir: string | null, pattern: string): void {
  if (!gitCommonDir) return;
  const infoDir = join(gitCommonDir, 'info');
  const exclude = join(infoDir, 'exclude');
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  const bare = pattern.replace(/^\//, '');
  if (current.split(/\r?\n/).some((l) => l.trim() === bare || l.trim() === `/${bare}`)) return;
  mkdirSync(infoDir, { recursive: true });
  appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}

/**
 * Keeps the setup files board init wrote out of git, as `.board/` is: each one
 * git doesn't track goes in `info/exclude`, rooted at its worktree. One the repo
 * tracks (its own CLAUDE.md, say) is left as it is: the block init added shows as
 * an edit, for the owner to commit or not. Returns the files excluded.
 */
export function excludeSetupFiles(room: Room, files: string[]): string[] {
  const gitCommonDir = room.gitCommonDir;
  if (!gitCommonDir || !files.length) return [];
  const done: string[] = [];
  for (const file of files) {
    // Only a file in a checkout of this repo: one of another (Pi's settings.json in
    // a repo of its own, say) would put an unrelated rule here (astra's review of d716808, 6).
    const top = existsSync(dirname(file)) ? checkoutOf(room, dirname(file), true) : null;
    if (!top) continue;
    let real: string;
    try {
      real = realpathSync(file);
    } catch {
      continue;
    }
    const rel = relative(top, real).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    try {
      // Tracked: listed by ls-files. Untracked, or git unreadable: nothing listed.
      const tracked = execFileSync('git', ['ls-files', '--', rel], { cwd: top, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
      if (tracked) continue;
    } catch {
      continue;
    }
    excludeFromGit(gitCommonDir, `/${rel}`);
    done.push(rel);
  }
  return done;
}

/**
 * For an agent working in `cwd` whose own `.board/notes/` isn't the board's (in
 * a linked worktree, or with the board kept in a git dir): where notes go
 * instead, since one written there is a note nobody else finds and the web view
 * can't show (deepseek's project review #8). '' when it is the board's.
 */
export function notesHint(room: Room, cwd: string): string {
  const tree = worktreeOf(room, cwd);
  if (tree === room.root) return '';
  return `Board notes go in ${join(room.dir, 'notes')}, not this worktree's .board/notes/; refer to them in posts as .board/notes/<name>.`;
}

/** Whether two directories are the same: case- and slash-insensitive on Windows, a trailing slash aside. */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}
