import { execFileSync } from 'node:child_process';

/**
 * Words that read as a commit reference in prose: lowercase hex, 7-12 or 40
 * characters, standing on their own. Anything glued to its neighbours by - _ /
 * or a leading . # or 0x is something else: a UUID or session id segment, a
 * path or URL, a color, an identifier, the far end of an a..b range.
 */
const HASH = /(?<![\w/#.-])[0-9a-f]{7,40}(?![\w/-])/g;
const URL_RE = /\bhttps?:\/\/\S+/g;

function looksLikeHash(word: string): boolean {
  // Not a number in scientific notation (1e10000, 25e1000), the one hex word prose often has.
  return (word.length <= 12 || word.length === 40) && /[a-f]/.test(word) && /\d/.test(word) && !/^\d+e\d+$/.test(word);
}

/** The words in a message that would be checked as commit hashes. */
export function commitCandidates(body: string): string[] {
  return [...new Set(body.replace(URL_RE, ' ').match(HASH) ?? [])].filter(looksLikeHash).slice(0, 8);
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
 * (no git) or git can't be run. `seenBefore` says whether the board already has
 * a message naming the hash: then it's being discussed, as in a correction.
 */
export function unknownCommits(repo: string | null, body: string, seenBefore: (hash: string) => boolean = () => false): string[] {
  if (!repo) return [];
  // A hash the board has seen before is being discussed ("not 7c0d5f1"), not newly cited.
  const hashes = commitCandidates(body).filter((h) => !seenBefore(h));
  if (!hashes.length) return [];
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', timeout: 3000, windowsHide: true });
  } catch {
    return [];
  }
  return hashes.filter((h) => !isCommit(repo, h));
}
