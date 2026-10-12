import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Board, resolveRoom } from '../src/core/index.ts';
import { MIGRATIONS } from '../src/core/schema.ts';
import { tempDir } from './helpers.ts';

const writer = fileURLToPath(new URL('./fixtures/writer.ts', import.meta.url));

function run(dir: string, author: string, count: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', writer, dir, author, String(count)], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

const newModels = fileURLToPath(new URL('./fixtures/new-models.ts', import.meta.url));

function runNewModels(dir: string, prefix: string, count: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', newModels, dir, prefix, String(count)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

describe('concurrency', () => {
  it('processes adding new models at once lose none of them from handles.json (kimi review #4)', async () => {
    const dir = tempDir();
    Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir })).close();
    const N = 15;
    const results = await Promise.all(['aa', 'bb', 'cc'].map((p) => runNewModels(dir, p, N)));
    for (const r of results) expect(r, r.stderr).toMatchObject({ code: 0 });
    const board = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    try {
      const map = board.handleMap.read();
      for (const p of ['aa', 'bb', 'cc']) for (let i = 0; i < N; i++) expect(map[`${p}model${i}-1`], `${p}model${i}-1`).toBeDefined();
    } finally {
      board.close();
    }
  }, 60_000);

  it('three processes posting and reading at once lose nothing', async () => {
    const dir = tempDir();
    // Create the board first so the writers race on posts, not on migrations.
    Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir })).close();

    const N = 60;
    const results = await Promise.all(['user', 'opus', 'astra'].map((a) => run(dir, a, N)));
    for (const r of results) expect(r, r.stderr).toMatchObject({ code: 0 });

    const board = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    try {
      const all = board.since(0, undefined, 1000);
      expect(all).toHaveLength(3 * N);
      expect(new Set(all.map((m) => m.id)).size).toBe(3 * N);
      for (const a of ['user', 'opus', 'astra']) {
        const mine = all.filter((m) => m.author === a).map((m) => Number(m.body.split(' ')[1]));
        expect(mine).toEqual([...Array(N).keys()]);
      }
      const deliveries = board.db.prepare('SELECT COUNT(*) AS n FROM deliveries').get() as { n: number };
      expect(deliveries.n).toBe(3 * N);
    } finally {
      board.close();
    }
  }, 60_000);

  it('opening a fresh board from several processes at once migrates exactly once', async () => {
    const dir = tempDir();
    const results = await Promise.all(['user', 'opus', 'astra'].map((a) => run(dir, a, 3)));
    for (const r of results) expect(r, r.stderr).toMatchObject({ code: 0 });
    const board = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    try {
      expect(board.getMeta('schema_version')).toBe(String(MIGRATIONS.length));
      expect(board.since(0)).toHaveLength(9);
    } finally {
      board.close();
    }
  }, 60_000);
});
