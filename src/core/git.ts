import { execFileSync } from 'node:child_process';

/** Words that look like commit hashes: 7-12 or 40 hex characters, with a letter and a digit. */
const HASH = /(?<![0-9a-z])[0-9a-f]{7,40}(?![0-9a-z])/gi;

function looksLikeHash(word: string): boolean {
  return (word.length <= 12 || word.length === 40) && /[a-f]/i.test(word) && /\d/.test(word);
}

function isCommit(repo: string, hash: string): boolean {
  try {
    // No shell, and `hash` is hex only, so nothing in a message reaches a command line.
    execFileSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `${hash}^{commit}`], { stdio: 'ignore', timeout: 3000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The commit hashes a message names that aren't commits in `repo` (or are
 * ambiguous there). A wrong hash sends a teammate to check the wrong thing and
 * costs a correction and a second wake (#84, #115). Empty when `repo` is null
 * (no git) or git can't be run.
 */
export function unknownCommits(repo: string | null, body: string): string[] {
  if (!repo) return [];
  const hashes = [...new Set(body.match(HASH) ?? [])].filter(looksLikeHash).slice(0, 8);
  if (!hashes.length) return [];
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', timeout: 3000, windowsHide: true });
  } catch {
    return [];
  }
  return hashes.filter((h) => !isCommit(repo, h));
}
