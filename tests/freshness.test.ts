import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { Board, codeStamp, commitCandidates, formatProfile, formatWho, resolveRoom, unknownCommits } from '../src/core/index.ts';
import { join_, tempBoard, tempDir } from './helpers.ts';

/** A temporary git repo with one commit; returns it and that commit's short hash. */
function gitRepo(): { dir: string; head: string } {
  const dir = tempDir();
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  return { dir, head: git('rev-parse', '--short=7', 'HEAD') };
}

describe('old board code', () => {
  it('flags a live session whose MCP server started with other code, or never recorded any', () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra', 'codex'); // its MCP server is this process
    const astra = () => board.who().find((w) => w.handle === 'astra')!.sessions[0];
    expect(astra().outdated).toBe(true); // no record: started before the board kept track
    board.registerProcess('mcp', process.pid, codeStamp());
    expect(astra().outdated).toBe(false);
    board.registerProcess('mcp', process.pid, 'older-code');
    expect(astra().outdated).toBe(true);
    expect(formatWho(board, board.who())).toMatch(/@astra .*running old board code \(restart to update\)/);
    expect(formatProfile(board, 'astra')).toMatch(/Board code: older than on disk; restart this session/);
    expect(board.oldCodeProcesses().map((p) => p.pid)).toEqual([process.pid]);
    board.unregisterProcess();
    expect(board.oldCodeProcesses()).toEqual([]);
    expect(board.runsOldCode(null)).toBe(false);
  });
});

describe('read receipts', () => {
  it('counts only messages an agent was shown, not ones its read cursor passed (astra receipts review #1)', () => {
    const { board } = tempBoard();
    const waiting = board.post({ author: 'user', body: '@astra review this when you join' }).message;
    join_(board, 'gpt-6-astra', 'codex'); // joining starts its cursor at the latest message
    expect(board.seenBy(waiting.id)).toEqual([]);
    board.read('astra');
    expect(board.seenBy(waiting.id)).toEqual(['astra']);

    // A later message shown on its own (a full preview) skips past an older pending mention.
    const older = board.post({ author: 'user', body: '@astra older ask' }).message;
    const newer = board.post({ author: 'user', body: 'newer note' }).message;
    board.markRead('astra', [newer]);
    expect(board.seenBy(older.id)).toEqual([]);
    expect(board.seenBy(newer.id)).toEqual(['astra']);
    // An edit reports readers from receipts too: astra never saw the older ask.
    expect(board.editMessage(older.id, 'user', '@astra older ask, revised').alreadyRead).toEqual([]);
  });
});

describe('commit hashes in posts', () => {
  it('finds hashes that are not commits in the repo, ignoring words that only look hex', () => {
    const { dir, head } = gitRepo();
    expect(unknownCommits(dir, `fixed in ${head}, not in 7c0d5f1; see deadbeef and 1234567`)).toEqual(['7c0d5f1']);
    expect(unknownCommits(null, 'fixed in 7c0d5f1')).toEqual([]); // no git: no check
  });

  it('leaves ids, paths, links, colors and other hex-looking words alone', () => {
    const ordinary = [
      'session e17adc2e-0a60-4d56-afe7-3ca72480f418 resumed; thread mcp-31688-1a2b3c4d',
      'see .board/notes/a1b2c3d4.md and https://github.com/x/y/commit/7c0d5f1',
      'color #a1b2c3d4, value 0x1f2e3d4, constant ABC1234, words deadbeef and 1234567',
      'scope 2a78fdf..b63772e',
      'overflows past 1e10000 and 25e1000',
    ].join('\n');
    expect(commitCandidates(ordinary)).toEqual(['2a78fdf']); // only the start of the range reads as a hash
  });
});

const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
const clients: Client[] = [];
afterEach(async () => {
  while (clients.length) await clients.pop()!.close();
});

describe('startup code fingerprint', () => {
  it('is taken when the MCP server starts, not at its first board call (astra receipts review #2)', async () => {
    // A copy of the board to run, so its source can change under it.
    const repo = fileURLToPath(new URL('..', import.meta.url));
    const copy = tempDir();
    cpSync(join(repo, 'src'), join(copy, 'src'), { recursive: true });
    cpSync(join(repo, 'package.json'), join(copy, 'package.json'));
    symlinkSync(join(repo, 'node_modules'), join(copy, 'node_modules'), 'junction');
    const copySrc = join(copy, 'src');
    const loaded = codeStamp(copySrc);

    const room = tempDir();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(copySrc, 'cli', 'index.ts'), 'mcp'],
      env: { ...(process.env as Record<string, string>), BOARD_ROOM_DIR: room, BOARD_NO_WAKER: '1', BOARD_HARNESS: 'claude-code', BOARD_MODEL: 'claude-opus-5-5' },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(transport);
    clients.push(client);
    await client.listTools(); // loaded and serving; the board isn't open yet

    writeFileSync(join(copySrc, 'core', 'render.ts'), readFileSync(join(copySrc, 'core', 'render.ts'), 'utf8') + '\n// changed on disk\n');
    const onDisk = codeStamp(copySrc, Date.now() + 60_000);
    expect(onDisk).not.toBe(loaded);
    await client.callTool({ name: 'board_who', arguments: {} }); // opens the board, registers

    const b = Board.open(resolveRoom(room, { BOARD_ROOM_DIR: room }));
    try {
      const row = b.db.prepare("SELECT pid, code FROM processes WHERE kind = 'mcp'").get() as { pid: number; code: string };
      expect(row.code).toBe(loaded);
      expect(b.runsOldCode(row.pid, onDisk)).toBe(true);
    } finally {
      b.close();
    }
  });
});

describe('board_post and commit hashes', () => {
  it('refuses a hash that is not in the repo unless told it is from elsewhere', async () => {
    const { dir, head } = gitRepo();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'mcp'],
      env: { ...(process.env as Record<string, string>), BOARD_ROOM_DIR: dir, BOARD_NO_WAKER: '1', BOARD_HARNESS: 'claude-code', BOARD_MODEL: 'claude-opus-5-5' },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(transport);
    clients.push(client);
    const post = async (args: Record<string, unknown>) => {
      const r = (await client.callTool({ name: 'board_post', arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
    };
    const bad = await post({ body: 'verify 7c0d5f1 please' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/^Not posted: 7c0d5f1 isn't a commit in this repo/);
    expect((await post({ body: `verify ${head} please` })).isError).toBe(false);
    expect((await post({ body: 'upstream fixed it in 7c0d5f1', unverified_commits: true })).isError).toBe(false);
    // Once on the board, the hash is being discussed: a correction naming it goes through.
    expect((await post({ body: 'Correction: the fix is not 7c0d5f1' })).isError).toBe(false);
  });
});
