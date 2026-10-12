import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The board's own code: src/ when run from source, dist/ when built. */
export const CODE_DIR = fileURLToPath(new URL('..', import.meta.url));
const CACHE_MS = 5000;
const cache = new Map<string, { stamp: string; at: number }>();

function hashDir(dir: string, hash: ReturnType<typeof createHash>): void {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, e.name);
    if (e.isDirectory()) hashDir(path, hash);
    else if (/\.(ts|js)$/.test(e.name)) hash.update(e.name).update(readFileSync(path));
  }
}

/**
 * A fingerprint of the board code on disk now. A long-running process (an MCP
 * server, the web view, the waker) records the one it started with (see
 * startupCode); when they differ, it is running older code and needs a restart.
 * Cached for a few seconds: the web view asks on every poll.
 */
export function codeStamp(dir: string = CODE_DIR, now = Date.now()): string {
  const hit = cache.get(dir);
  if (hit && now - hit.at < CACHE_MS) return hit.stamp;
  const hash = createHash('sha256');
  hashDir(dir, hash);
  const stamp = hash.digest('hex').slice(0, 12);
  cache.set(dir, { stamp, at: now });
  return stamp;
}

let startup: string | null = null;

/**
 * The fingerprint of the code this process loaded: taken on the first call,
 * which long-running processes make as they start. Taking it later (say, when
 * an MCP server first opens the board) would record code changed on disk since
 * and hide that the process runs older code (astra's receipts review #2).
 */
export function startupCode(): string {
  startup ??= codeStamp();
  return startup;
}
