import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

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
 * Resolves the room for a working directory. Every worktree of a repo shares one
 * room because it resolves from the git common dir. `BOARD_ROOM_DIR` overrides.
 */
export function resolveRoom(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): Room {
  let root: string;
  let common: string | null = null;
  if (env.BOARD_ROOM_DIR) {
    if (!existsSync(env.BOARD_ROOM_DIR)) throw new Error(`BOARD_ROOM_DIR points to ${env.BOARD_ROOM_DIR}, which doesn't exist.`); // kimi review #19
    root = realpathSync(env.BOARD_ROOM_DIR);
    common = gitCommonDir(root);
  } else {
    common = gitCommonDir(cwd);
    root = common ? dirname(common) : cwd;
    root = realpathSync(root);
  }
  return {
    root,
    dir: join(root, '.board'),
    id: createHash('sha256').update(root).digest('hex').slice(0, 12),
    gitCommonDir: common,
  };
}
