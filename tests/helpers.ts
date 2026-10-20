import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { Board, type BoardOptions, type Room, resolveRoom } from '../src/core/index.ts';

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

export function tempDir(prefix = 'board-test-'): string {
  // The long form of the path: a Windows temp dir may be given in 8.3 form
  // (C:\Users\RUNNER~1, on GitHub's runners) while git reports the long one.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

export function tempRoom(): Room {
  const dir = tempDir();
  return resolveRoom(dir, { BOARD_ROOM_DIR: dir });
}

/** A board in a fresh room, with a controllable clock. */
export function tempBoard(opts: BoardOptions = {}): { board: Board; clock: { t: number } } {
  const clock = { t: Date.UTC(2026, 9, 12, 12, 0, 0) };
  const board = Board.open(tempRoom(), { now: () => clock.t, ...opts });
  // Cleanups run last-in first-out, so the database closes before its directory is removed.
  cleanups.push(() => board.close());
  return { board, clock };
}

let n = 0;
/** Registers a live session (owned by this test process) for `model`. */
export function join_(board: Board, model: string, harness = 'claude-code'): string {
  return board.registerSession({ sessionId: `s${++n}`, harness, model, mcpPid: process.pid, state: 'idle' }).session_id;
}
