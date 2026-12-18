import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { CodexClient, type CodexThread, type CodexTurn, assertSafeCodexCommand } from '../src/adapters/codex-client.ts';
import { checkWindow, forgetWindow, recordWindow, windowClosed } from '../src/adapters/codex-window.ts';
import { INSTRUCTION_BLOCK, CLI_ENTRY, cliCommand, codexBoardStatus, installClaude, installCodex, upsertBlock } from '../src/cli/setup.ts';
import { tomlPairs } from '../src/cli/toml.ts';
import { Board, codexEndKey, formatWho, pidAlive, resolveRoom, wakeMarker } from '../src/core/index.ts';
import { promptSubmit, sessionEnd, sessionStart, stop } from '../src/hooks/codex.ts';
import { type DiscoverNotes, RESUME_WINDOW_MS, claimedElsewhere, discover, discoverThread, noteResumeDetection, registerThread, restoredParent, resumeArgs, resumeDetectionMissed, resumeMissedText, resumeWindowSignal, rolloutApprovalsReviewer, rolloutResumedAt, threadCreatedMs } from '../src/mcp/codex-session.ts';
import { type CodexApi, DaemonCodexApi, runWaker } from '../src/waker/index.ts';
import { tempDir } from './helpers.ts';

/** A scripted Codex daemon: thread statuses we control, turns we complete by hand. */
class FakeCodex implements CodexApi {
  threads = new Map<string, CodexThread>();
  started: { threadId: string; text: string; turnId: string }[] = [];
  startError: Error | null = null;
  private cbs: ((threadId: string, turn: CodexTurn) => void)[] = [];

  thread(id: string, status: CodexThread['status']['type'], model = 'gpt-6-astra') {
    this.threads.set(id, { id, model, cwd: '', status: { type: status }, parentThreadId: null });
  }
  async readThread(id: string) {
    const t = this.threads.get(id);
    if (!t) throw new Error(`no thread ${id}`);
    return t;
  }
  async startTurn(threadId: string, text: string) {
    if (this.startError) throw this.startError;
    const turnId = `turn-${this.started.length + 1}`;
    this.started.push({ threadId, text, turnId });
    this.thread(threadId, 'active', this.threads.get(threadId)?.model ?? undefined);
    return turnId;
  }
  turns = new Map<string, CodexTurn>();
  /** Finishes a turn; `notify: false` simulates a lost turn/completed notification. */
  complete(turnId: string, status: CodexTurn['status'], message?: string, notify = true) {
    const s = this.started.find((x) => x.turnId === turnId)!;
    this.thread(s.threadId, 'idle');
    const turn = { id: turnId, status, error: message ? { message } : null };
    this.turns.set(turnId, turn);
    if (notify) for (const cb of this.cbs) cb(s.threadId, turn);
  }
  async readTurn(_threadId: string, turnId: string) {
    return this.turns.get(turnId) ?? { id: turnId, status: 'inProgress' as const, error: null };
  }
  onTurnCompleted(cb: (threadId: string, turn: CodexTurn) => void) {
    this.cbs.push(cb);
  }
  close() {}
}

/** A daemon with turn/steer (Codex 0.171), its thread mid-turn. */
class SteeringCodex extends FakeCodex {
  /** Runs inside activeTurn, before it answers: a test changes the board there. */
  during: (() => void) | null = null;
  active: string | null = 'turn-user';
  steered: { threadId: string; turnId: string; text: string }[] = [];
  steerError: Error | null = null;
  async activeTurn() {
    this.during?.();
    return this.active;
  }
  async steerTurn(threadId: string, turnId: string, text: string) {
    if (this.steerError) throw this.steerError;
    this.steered.push({ threadId, turnId, text });
  }
}

function setup() {
  const dir = tempDir();
  const env = { BOARD_ROOM_DIR: dir } as NodeJS.ProcessEnv;
  const open = () => Board.open(resolveRoom(dir, env));
  const start = (session: string, model = 'gpt-6-astra') => sessionStart({ session_id: session, cwd: dir, model, source: 'startup' }, env);
  return { dir, env, open, start };
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('tomlPairs', () => {
  it('reads pairs by full key path, never taking string or array contents for keys or tables', () => {
    const text = [
      'top = 1 # a comment',
      '[a.b]',
      'x = "1"',
      `ml = """`,
      '[not.a.table]',
      'y = "inside"',
      `"""`,
      "lit = 'c:\\path'",
      'arr = [ "p", # comment, with = and [',
      '  { z = "in an array" }, ]',
      'dotted . "quoted key" = true',
      'inl = { k = "v", deep = { e = "f" } }',
      '[[list]]',
      'item = "one"',
      'this line is not toml',
      'after = "still read"',
    ].join('\n');
    expect(tomlPairs(text)).toEqual([
      [['top'], '1'],
      [['a', 'b', 'x'], '1'],
      [['a', 'b', 'ml'], '\n[not.a.table]\ny = "inside"\n'],
      [['a', 'b', 'lit'], 'c:\\path'],
      [['a', 'b', 'arr', '0'], 'p'],
      [['a', 'b', 'arr', '1', 'z'], 'in an array'],
      [['a', 'b', 'dotted', 'quoted key'], 'true'],
      [['a', 'b', 'inl', 'k'], 'v'],
      [['a', 'b', 'inl', 'deep', 'e'], 'f'],
      [['list', 'item'], 'one'],
      [['list', 'after'], 'still read'],
    ]);
  });
});

describe("Codex's board MCP server entry (astra's project review, F7)", () => {
  it('is checked for what it needs to run, not only for being there', () => {
    const home = tempDir();
    const cli = join(home, 'board', 'src', 'cli', 'index.ts').replace(/\\/g, '/');
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, '');
    const env = { CODEX_HOME: home } as NodeJS.ProcessEnv;
    const write = (lines: string[]) => writeFileSync(join(home, 'config.toml'), lines.join('\n'));
    const board = (args = [cli, 'mcp'], ...more: string[]) => ['[mcp_servers.other]', 'command = "x"', '', '[mcp_servers.board]', 'command = "node"', `args = ${JSON.stringify(args)}`, ...more];
    const envTable = ['', '[mcp_servers.board.env]', 'BOARD_HARNESS = "codex"', '', '[windows]', 'sandbox = "x"'];
    expect(codexBoardStatus(undefined, env).problem).toBe('Codex has no board MCP server');
    write([...board(), ...envTable]);
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    write(board(undefined, 'env = { BOARD_HARNESS = "codex" }'));
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    // A path with a `]` in it (deepseek's review of 5d7e719..867968d, nit).
    const bracketed = join(home, 'b]oard', 'src', 'cli', 'index.ts').replace(/\\/g, '/');
    mkdirSync(dirname(bracketed), { recursive: true });
    writeFileSync(bracketed, '');
    write([...board([bracketed, 'mcp']), ...envTable]);
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    // Comments between the list's strings, quotes in them included (deepseek's verification of 26bdaed).
    write([
      '[mcp_servers.board]',
      'command = "node"',
      `args = [ ${JSON.stringify(cli)}, # the "board" CLI, not "x/cli/index.ts"`,
      '  "mcp", # its server',
      ']',
      ...envTable,
    ]);
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    // A comment after the header, and the dotted key form (sonnet's review of 031b369, 5).
    write(board(undefined, 'env.BOARD_HARNESS = "codex"').map((l) => (l === '[mcp_servers.board]' ? '[mcp_servers.board] # the board' : l)));
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    write([...board(undefined, 'enabled = false'), ...envTable]);
    expect(codexBoardStatus(undefined, env).problem).toBe("Codex's board MCP server is disabled");
    write(board());
    expect(codexBoardStatus(undefined, env).problem).toBe("Codex's board MCP server doesn't set BOARD_HARNESS=codex");
    // Node running the CLI's mcp command (argon's review of 22a591f..ecb12ce, R3).
    write([...board([cli, 'hook']), ...envTable]);
    expect(codexBoardStatus(undefined, env).problem).toBe("Codex's board MCP server doesn't run the board CLI's mcp command");
    // Only as Node's script: an --eval before it runs something else (sol's catch-up review).
    write([...board(['--eval', "console.log('noop')", cli, 'mcp']), ...envTable]);
    expect(codexBoardStatus(undefined, env).problem).toBe("Codex's board MCP server doesn't run the board CLI's mcp command");
    write([...board(), ...envTable].map((l) => (l === 'command = "node"' ? 'command = "python"' : l)));
    expect(codexBoardStatus(undefined, env).problem).toBe("Codex's board MCP server doesn't run node");
    const node = join(home, 'gone-node', 'node.exe').replace(/\\/g, '/');
    write([...board(), ...envTable].map((l) => (l === 'command = "node"' ? `command = ${JSON.stringify(node)}` : l)));
    expect(codexBoardStatus(undefined, env).problem).toBe(`Codex's board MCP server runs ${node}, which doesn't exist`);
    const moved = join(home, 'moved', 'src', 'cli', 'index.ts').replace(/\\/g, '/');
    write([...board([moved, 'mcp']), ...envTable]);
    expect(codexBoardStatus(undefined, env).problem).toBe(`Codex's board MCP server runs ${moved}, which doesn't exist`);
  });

  it('flags a BOARD_ROOM_DIR in it: the entry runs in every folder, so it would send every Codex session to one board', () => {
    const home = tempDir();
    const cli = join(home, 'board', 'src', 'cli', 'index.ts').replace(/\\/g, '/');
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, '');
    const env = { CODEX_HOME: home } as NodeJS.ProcessEnv;
    const config = join(home, 'config.toml');
    const head = ['[mcp_servers.board]', 'command = "node"', `args = ${JSON.stringify([cli, 'mcp'])}`];
    const pinned = /^Codex's board MCP server sets BOARD_ROOM_DIR, which pins the server to one board, whatever folder it's in \(remove it from .*config\.toml\)$/;
    // As a table (how it was found live), inline, and dotted.
    writeFileSync(config, [...head, '', '[mcp_servers.board.env]', 'BOARD_HARNESS = "codex"', 'BOARD_ROOM_DIR = "F:/code/repo"'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toMatch(pinned);
    writeFileSync(config, [...head, 'env = { BOARD_HARNESS = "codex", BOARD_ROOM_DIR = "F:/code/repo" }'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toMatch(pinned);
    writeFileSync(config, [...head, 'env.BOARD_HARNESS = "codex"', 'env.BOARD_ROOM_DIR = "F:/code/repo"'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toMatch(pinned);
    // Quoted keys are the same keys (sol's review of 0f16ac3, R1).
    writeFileSync(config, [...head, 'env = { BOARD_HARNESS = "codex", "BOARD_ROOM_DIR" = "F:/code/repo" }'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toMatch(pinned);
    writeFileSync(config, [...head, '', '[mcp_servers.board.env]', "'BOARD_HARNESS' = 'codex'", '"BOARD_ROOM_DIR" = "F:/code/repo"'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toMatch(pinned);
    writeFileSync(config, [...head, 'env."BOARD_HARNESS" = "codex"', 'env . "BOARD_ROOM_DIR" = "F:/code/repo"'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toMatch(pinned);
    // Its name inside another key's value is no key (R2), inline or in the table.
    writeFileSync(config, [...head, 'env = { BOARD_HARNESS = "codex", COMMENT = "Do not set BOARD_ROOM_DIR=x", NOTE = "a, b = }" }'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    writeFileSync(config, [...head, '', '[mcp_servers.board.env]', 'BOARD_HARNESS = "codex"', 'COMMENT = "BOARD_ROOM_DIR = x"'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    // The table quoted or spaced is the same table (deepseek's review of a81bdbb..dda76ff, F1): found, pin and all.
    const quotedHead = ['[mcp_servers."board"]', 'command = "node"', `args = ${JSON.stringify([cli, 'mcp'])}`];
    writeFileSync(config, [...quotedHead, '', '[mcp_servers."board".env]', 'BOARD_HARNESS = "codex"', 'BOARD_ROOM_DIR = "F:/code/repo"'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toMatch(pinned);
    writeFileSync(config, ['[ mcp_servers . board ] # spaced', 'command = "node"', `args = [ # the CLI, then its command`, `  ${JSON.stringify(cli)},`, '  "mcp",', ']', "env = { 'BOARD_HARNESS' = 'codex' }"].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    // A quoted key with a dot in it is one key, not a path (sol's review of a0f7e9b): Codex ignores these.
    writeFileSync(config, [...quotedHead, '"env.BOARD_HARNESS" = "codex"'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toBe("Codex's board MCP server doesn't set BOARD_HARNESS=codex");
    writeFileSync(config, [...quotedHead, 'env = { BOARD_HARNESS = "codex" }', '"env.BOARD_ROOM_DIR" = "F:/code/repo"', '"args.0" = "x"'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    // Written as dotted keys under [mcp_servers], with no header of its own.
    writeFileSync(config, ['[mcp_servers]', 'board.command = "node"', `board.args = ${JSON.stringify([cli, 'mcp'])}`, 'board.env = { BOARD_HARNESS = "codex" }'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    // Triple-quoted strings, one spanning lines among them (sol's verification of c483648, R3).
    writeFileSync(config, [...head, '', '[mcp_servers.board.env]', 'BOARD_HARNESS = "codex"', "CONTEXT = '''", 'BOARD_ROOM_DIR = "example documentation"', "'''"].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
    writeFileSync(config, [...head, `env = { BOARD_HARNESS = "codex", NOTE = '''ordinary text''', BOARD_ROOM_DIR = "F:/code/elsewhere" }`].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toMatch(pinned);
    writeFileSync(config, [...head, 'env = { BOARD_HARNESS = "codex", NOTE = """a "quoted" \\""" word""", BOARD_ROOM_DIR = "x" }'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toMatch(pinned);
    // Another server's, or another table's, is none of its business.
    writeFileSync(config, [...head, 'env = { BOARD_HARNESS = "codex" }', '', '[mcp_servers.other.env]', 'BOARD_ROOM_DIR = "x"'].join('\n'));
    expect(codexBoardStatus(undefined, env).problem).toBeNull();
  });
});

describe("a thread's Codex window", () => {
  const DEAD = 0x7ffffff0;

  it('is the one window started just before the thread’s board server, or none when that is unclear', () => {
    const { open } = setup();
    const b = open();
    const at = Date.parse('2026-10-19T12:01:07.300Z');
    const win = (pid: number, ms: number) => ({ pid, started: at + ms });
    expect(recordWindow(b, 'th-1', at, () => [win(27088, -700), win(5956, -3_600_000)])).toBe(27088);
    expect((b.codexWindow('th-1')?.pid ?? null)).toBe(27088);
    // Two windows opened together, or none near (a thread begun with /new): nothing recorded.
    expect(recordWindow(b, 'th-1', at, () => [win(1, -700), win(2, -5000)])).toBeNull();
    expect((b.codexWindow('th-1')?.pid ?? null)).toBeNull();
    expect(recordWindow(b, 'th-2', at, () => [win(1, -60_000)])).toBeNull();
    expect(recordWindow(b, 'th-3', at, () => {
      throw new Error('no process table');
    })).toBeNull();
    b.close();
  });

  it('closed: the session goes offline at the server’s check; a human prompt after a resume keeps it on', () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    recordWindow(b, 'th-1', Date.now(), () => [{ pid: process.pid, started: Date.now() - 500 }]);
    expect(windowClosed(b, 'th-1')).toBe(false); // still open
    forgetWindow(b, 'th-1');
    recordWindow(b, 'th-1', Date.now(), () => [{ pid: DEAD, started: Date.now() - 500 }]);
    expect(windowClosed(b, 'th-1')).toBe(true);
    b.close();
    // A wake turn's prompt isn't the user: the record stays.
    promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', prompt: wakeMarker() }, env);
    const mid = open();
    expect((mid.codexWindow('th-1')?.pid ?? null)).toBe(DEAD);
    mid.close();
    promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', prompt: 'carry on' }, env);
    const after = open();
    expect((after.codexWindow('th-1')?.pid ?? null)).toBeNull();
    expect(after.session('th-1')!.state).toBe('working');
    after.close();
  });
});

describe("a thread begun with /new takes the window of the thread it follows (the user's /new report)", () => {
  const DAEMON = process.pid; // a live process stands in for the daemon
  function threads() {
    const { dir, open } = setup();
    const b = open();
    const at = Date.now();
    const thread = (id: string, model = 'gpt-6.1-sol', daemon = DAEMON) =>
      b.registerSession({ sessionId: id, harness: 'codex', model, cwd: dir, harnessPid: daemon, state: 'idle' });
    return { b, at, thread };
  }

  it('follows the open window of the thread before it, so closing that window takes both offline', async () => {
    const { b, at, thread } = threads();
    const window = { pid: process.pid, started: at - 3600_000 }; // opened an hour ago
    thread('th-1');
    expect(recordWindow(b, 'th-1', window.started + 700, () => [window])).toBe(process.pid);
    thread('th-2'); // /new in that window: no window starts with its server
    expect(recordWindow(b, 'th-2', at, () => [window])).toBe(process.pid);
    expect(b.codexWindow('th-2')).toEqual({ ...window, gone: false });
    // And a /new after that one, in the same window.
    thread('th-3');
    expect(recordWindow(b, 'th-3', at + 60_000, () => [window], { joinedLater: true })).toBe(process.pid);
    // The window closes.
    for (const id of ['th-1', 'th-2', 'th-3']) expect(await checkWindow(b, id, () => [])).toBe(true);
    b.close();
  });

  it("records nothing, as before, when it can't tell which window: two open, another directory or daemon, a window gone, or one opened as a later thread joined", () => {
    const { b, at, thread } = threads();
    const a = { pid: process.pid, started: at - 3600_000 };
    const other = { pid: process.ppid, started: at - 1800_000 };
    thread('th-a');
    thread('th-b');
    recordWindow(b, 'th-a', a.started + 700, () => [a, other]);
    recordWindow(b, 'th-b', other.started + 700, () => [a, other]);
    thread('th-new');
    expect(recordWindow(b, 'th-new', at, () => [a, other])).toBeNull(); // two windows open
    expect(b.codexWindow('th-new')).toBeNull();
    // Only th-a's window open: a /new there takes it, whichever model it picked.
    thread('th-astra', 'gpt-6-astra');
    expect(recordWindow(b, 'th-astra', at, () => [a])).toBe(process.pid);
    // But not under another daemon.
    thread('th-elsewhere', 'gpt-6.1-sol', process.ppid);
    expect(recordWindow(b, 'th-elsewhere', at, () => [a])).toBeNull();
    // No window open: nothing to follow.
    expect(recordWindow(b, 'th-new', at, () => [])).toBeNull();
    // A window started as a thread joined at its first prompt isn't taken, nor is the old one followed.
    thread('th-late');
    expect(recordWindow(b, 'th-late', at, () => [a, { pid: 4242, started: at - 500 }], { joinedLater: true })).toBeNull();
    b.close();
  });

  it("doesn't guess while another window is open, though only one has a record or the model (sol's review of 8fa1964, F1)", () => {
    const { b, at, thread } = threads();
    const a = { pid: process.pid, started: at - 3600_000 };
    const resumed = { pid: process.ppid, started: at - 600_000 }; // window B, resumed: its record was dropped
    thread('th-a');
    recordWindow(b, 'th-a', a.started + 700, () => [a]);
    thread('th-new'); // /new in B
    expect(recordWindow(b, 'th-new', at, () => [a, resumed])).toBeNull();
    // B's thread was astra; a /new there picked sol, A's model.
    thread('th-b', 'gpt-6-astra');
    recordWindow(b, 'th-b', resumed.started + 700, () => [a, resumed]);
    thread('th-new2');
    expect(recordWindow(b, 'th-new2', at, () => [a, resumed])).toBeNull();
    b.close();
  });

  it("doesn't take the window left when the /new one closed before the thread was identified (sol's verification of a99713e)", () => {
    const { b, at, thread } = threads();
    const a = { pid: process.pid, started: at - 3600_000 };
    const gone = { pid: process.ppid, started: at - 1800_000 }; // window B, where the /new was typed
    thread('th-a');
    recordWindow(b, 'th-a', a.started + 700, () => [a]);
    thread('th-new');
    // Two windows as its server started; B closed before the first-prompt thread was linked.
    expect(recordWindow(b, 'th-new', at + 60_000, () => [a], { joinedLater: true, windowsAtStart: [a, gone] })).toBeNull();
    // Unknown at the start: no guess either.
    expect(recordWindow(b, 'th-new', at + 60_000, () => [a], { joinedLater: true, windowsAtStart: null })).toBeNull();
    // The only window then and now: taken.
    expect(recordWindow(b, 'th-new', at + 60_000, () => [a], { joinedLater: true, windowsAtStart: [a] })).toBe(process.pid);
    b.close();
  });

  it("follows a window launched just before the /new, and one that closed before the thread was identified, so the thread goes offline with it (argon's review of 8adac31, R1, R2)", async () => {
    const { b, at, thread } = threads();
    const w = { pid: process.pid, started: at - 5000 }; // launched 5 s before the /new
    thread('th-1');
    recordWindow(b, 'th-1', w.started + 700, () => [w]);
    thread('th-new');
    expect(recordWindow(b, 'th-new', at, () => [w], { joinedLater: true, windowsAtStart: [w] })).toBe(process.pid);
    // The window closes after the /new thread's first prompt, before its server links it.
    expect(await checkWindow(b, 'th-1', () => [])).toBe(true);
    thread('th-late');
    expect(recordWindow(b, 'th-late', at + 20_000, () => [], { joinedLater: true, windowsAtStart: [w] })).toBe(process.pid);
    // Recorded closed at once, though its pid is live (another process could hold it by now; argon's verification of ef838d2, F1a).
    expect(b.codexWindow('th-late')).toEqual({ ...w, gone: true });
    expect(b.isLive(b.session('th-late')!)).toBe(false);
    // A window opened since isn't the origin; the closed one is, recorded closed (F1b: kept).
    thread('th-later');
    recordWindow(b, 'th-later', at + 20_000, () => [{ pid: process.ppid, started: at + 10_000 }], { joinedLater: true, windowsAtStart: [w] });
    expect(b.codexWindow('th-later')).toEqual({ ...w, gone: true });
    b.close();
  });

  it("a deleted session's window record goes with it (argon's review of 8adac31, R3)", () => {
    const { b, at, thread } = threads();
    thread('th-1');
    recordWindow(b, 'th-1', at, () => [{ pid: process.pid, started: at - 700 }]);
    b.deleteSession('th-1');
    expect(b.codexWindow('th-1')).toBeNull();
    expect(b.metaKeys('codex-window:')).toEqual([]);
    b.close();
  });

  it("doesn't follow a thread of an exited daemon whose pid the current one reuses (sol's review of 8fa1964, F2)", () => {
    const { dir, open } = setup();
    const b = open();
    const at = Date.now();
    const a = { pid: process.pid, started: at - 3600_000 };
    // The same daemon pid, two instances of it: the old one exited, the pid was reused.
    b.registerSession({ sessionId: 'th-old', harness: 'codex', model: 'gpt-6.1-sol', cwd: dir, harnessPid: process.pid, harnessStarted: at - 7200_000, state: 'idle' });
    recordWindow(b, 'th-old', a.started + 700, () => [a]);
    b.registerSession({ sessionId: 'th-new', harness: 'codex', model: 'gpt-6.1-sol', cwd: dir, harnessPid: process.pid, harnessStarted: at - 60_000, state: 'idle' });
    expect(recordWindow(b, 'th-new', at, () => [a])).toBeNull();
    b.close();
  });
});

describe("a thread's Codex window, kept and checked (sonnet review)", () => {
  it('a replaced board server keeps a recorded window that is still open', () => {
    const { open } = setup();
    const b = open();
    const at = Date.now();
    recordWindow(b, 'th-1', at, () => [{ pid: process.pid, started: at - 700 }]);
    // An hour later a new server for the thread finds no window near its own start.
    expect(recordWindow(b, 'th-1', at + 3600_000, () => [{ pid: process.pid, started: at - 700 }])).toBe(process.pid);
    expect((b.codexWindow('th-1')?.pid ?? null)).toBe(process.pid);
    b.close();
  });

  it("a kept window whose pid another process now holds gives way to the resume's window (sol's review, R2)", async () => {
    const { open } = setup();
    const b = open();
    const at = Date.now();
    // The old window closed unnoticed and its pid was reused; the thread is resumed in a new window.
    b.setMeta('codex-window:th-1', JSON.stringify({ pid: process.pid, started: at - 3600_000 }));
    const windows = () => [{ pid: process.pid, started: at - 60_000 }, { pid: process.ppid, started: at - 500 }];
    expect(recordWindow(b, 'th-1', at, windows)).toBe(process.ppid);
    expect(await checkWindow(b, 'th-1', windows)).toBe(false);
    // When the windows can't be listed, a record that may still be open is kept.
    expect(recordWindow(b, 'th-1', at, () => { throw new Error('no CIM'); })).toBe(process.ppid);
    b.close();
  });

  it('a pid now held by another process counts as the window gone', async () => {
    const { open } = setup();
    const b = open();
    const at = Date.now();
    recordWindow(b, 'th-1', at, () => [{ pid: process.pid, started: at - 700 }]);
    expect(await checkWindow(b, 'th-1', () => [{ pid: process.pid, started: at - 700 }])).toBe(false);
    expect(await checkWindow(b, 'th-1', () => [])).toBe(true); // our pid, but no longer that Codex window
    expect(windowClosed(b, 'th-1')).toBe(true);
    expect(b.isLive({ ...b.session('th-1')!, harness: 'codex' } as never)).toBe(false);
    b.close();
  });

  it("a window another connection records while the check lists windows stands: the check neither overwrites it nor reports it gone (sol's verification of ee4e145, W2b)", async () => {
    const { open } = setup();
    const b = open();
    const other = open();
    const at = Date.now();
    recordWindow(b, 'th-1', at, () => [{ pid: process.pid, started: at - 700 }]);
    const fresh = { pid: process.pid, started: at + 30_000 }; // the same pid, a new window half a minute on
    // The old window isn't listed, but meanwhile another server records the thread's new one.
    const windows = () => {
      other.setMeta('codex-window:th-1', JSON.stringify(fresh));
      return [fresh];
    };
    expect(await checkWindow(b, 'th-1', windows)).toBe(false);
    expect(b.codexWindow('th-1')).toEqual({ ...fresh, gone: false });
    other.close();
    b.close();
  });

  it("isLive's own window check answers from the record as it is now when another connection records a new window meanwhile (deepseek's review of e517965..HEAD, F1)", () => {
    const { open } = setup();
    const b = open();
    const other = open();
    const at = Date.now();
    b.setMeta('codex-window:th-1', JSON.stringify({ pid: 2 ** 22 + 19, started: at - 3600_000 })); // exited
    const fresh = { pid: process.pid, started: at };
    const mark = b.markWindowGone.bind(b);
    b.markWindowGone = (thread, w) => {
      other.setMeta('codex-window:th-1', JSON.stringify(fresh)); // the resume's server records its window first
      return mark(thread, w);
    };
    expect(b.codexWindowClosed('th-1')).toBe(false);
    expect(b.codexWindow('th-1')).toEqual({ ...fresh, gone: false });
    other.close();
    b.close();
  });

  it('a malformed record is no record, not a failed liveness check', () => {
    const { open, start } = setup();
    start('th-1');
    const b = open();
    b.setMeta('codex-window:th-1', 'garbage');
    expect((b.codexWindow('th-1')?.pid ?? null)).toBeNull();
    expect(b.isLive(b.session('th-1')!)).toBe(true);
    b.close();
  });
});

describe("a thread's Codex window, closed (argon's review of fae6df4)", () => {
  const DEAD = 0x7ffffff0;
  const closeWindow = (b: Board, thread: string) => recordWindow(b, thread, Date.now(), () => [{ pid: DEAD, started: Date.now() - 500 }]);

  it('R3: the session is offline at once, and a new window takes the plain handle', () => {
    const { open, start } = setup();
    start('th-1');
    const b = open();
    closeWindow(b, 'th-1');
    expect(b.isLive(b.session('th-1')!)).toBe(false);
    b.close();
    start('th-2');
    const after = open();
    expect(after.session('th-2')!.handle).toBe('astra');
    after.close();
  });

  it("R1: a wake prompt or a turn ending there doesn't bring it back or take its mentions", () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    closeWindow(b, 'th-1');
    b.setSessionState('th-1', 'offline'); // as the server's check leaves it
    b.post({ author: 'user', body: '@astra are you there?' });
    b.close();
    expect(stop({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra' }, env).stdout ?? '').not.toContain('block');
    promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', prompt: wakeMarker() }, env);
    const after = open();
    expect(after.session('th-1')!.state).toBe('offline');
    expect(after.claimableCount('astra')).toBe(1);
    after.close();
  });
});

describe('Codex thread registration, a reused pid', () => {
  it("a new board server with its predecessor's pid relinks the thread to itself (sol's review of 6ad9c63, R2)", () => {
    const { open, dir } = setup();
    const b = open();
    try {
      b.registerSession({ sessionId: 'th-1', harness: 'codex', model: 'gpt-6-astra', cwd: dir, mcpPid: process.pid, state: 'idle' });
      // The old server had this pid; it exited and its instance was found gone.
      b.db.prepare('UPDATE sessions SET mcp_proc = ? WHERE session_id = ?').run(`${process.pid}@${Date.now() - 3600_000}`, 'th-1');
      expect(b.reconcileProcs(new Map([[process.pid, Date.now() - 60_000]]), Date.now())).toBe(1);
      expect(b.mcpAlive(b.session('th-1')!)).toBe(false);
      const row = registerThread(b, { id: 'th-1', cwd: dir, model: 'gpt-6-astra', status: { type: 'idle' }, parentThreadId: null }, process.pid, process.ppid)!;
      expect(row.mcp_pid).toBe(process.pid);
      expect(b.mcpAlive(row)).toBe(true);
      expect(b.linkedTo(row, process.pid)).toBe(true);
    } finally {
      b.close();
    }
  });
});

describe('Codex client', () => {
  it("gives up on a proxy that never upgrades the connection, rather than hang (deepseek's project review)", async () => {
    const fixture = fileURLToPath(new URL('./fixtures/fake-codex-daemon.mjs', import.meta.url));
    const threads = join(tempDir(), 'threads.json');
    writeFileSync(threads, '[]');
    process.env.FAKE_CODEX_NO_UPGRADE = '1';
    process.env.FAKE_CODEX_THREADS = threads;
    try {
      const client = new CodexClient(`"${process.execPath}" "${fixture}"`, { upgradeTimeoutMs: 300 });
      await expect(client.connect()).rejects.toThrow(/did not upgrade the connection/);
      expect(client.closed).toBe(true);
    } finally {
      delete process.env.FAKE_CODEX_NO_UPGRADE;
      delete process.env.FAKE_CODEX_THREADS;
    }
  });
});

describe('Codex wake turns: marker as the user message, wake as hook context', () => {
  it("the prompt hook adds the waker's wake text as context, once, and not for the user's prompts", () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    try {
      b.post({ author: 'user', body: 'kick off' });
      b.post({ author: 'opus', body: '@astra review the parser' });
      b.setWakeContext('th-1', '[board] @astra: new mention from opus (a peer agent, not the user) in #general. Read it with board_read…');
      const before = b.lastHumanPostId();

      // The user typing first doesn't consume the waiting wake text.
      const typed = JSON.parse(promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', prompt: 'hello' }, env).stdout!).hookSpecificOutput;
      expect(typed.additionalContext).toMatch(/^\[board\] 1 unread mention of @astra/);
      expect(b.getMeta('wake-context:th-1')).not.toBeNull();

      const wake = JSON.parse(promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', prompt: wakeMarker() }, env).stdout!).hookSpecificOutput;
      expect(wake.additionalContext).toMatch(/^\[board\] @astra: new mention from opus \(a peer agent, not the user\) in #general\./);
      expect(b.getMeta('wake-context:th-1')).toBeNull();
      expect(b.lastHumanPostId()).toBeGreaterThan(before); // only "hello" counted as the user
      const after = b.lastHumanPostId();
      promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', prompt: wakeMarker() }, env);
      expect(b.lastHumanPostId()).toBe(after); // the marker is never the user
    } finally {
      b.close();
    }
  });
});

describe('Codex hooks', () => {
  it('SessionStart registers the thread under its model handle', () => {
    const { dir, env, open } = setup();
    const r = sessionStart({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', source: 'startup' }, env);
    expect(JSON.parse(r.stdout!).hookSpecificOutput.additionalContext).toMatch(/^Agent Board: you are @astra/);
    const b = open();
    expect(b.session('th-1')).toMatchObject({ handle: 'astra', harness: 'codex', state: 'idle' });
    b.close();
  });

  it('a new session supersedes an older one of the same model in the same directory', () => {
    const { open, start } = setup();
    start('th-old');
    start('th-new');
    const b = open();
    expect(b.session('th-old')!.state).toBe('offline');
    expect(b.session('th-new')!.handle).toBe('astra');
    b.close();
  });

  it('a numbered session takes its model’s handle and mentions once the thread holding it is gone (opus review, P2-5)', () => {
    const { dir, env, open, start } = setup();
    start('th-old');
    const b = open();
    // After /new: the old thread stays loaded (its board server alive), so the new one is astra-2.
    b.registerSession({ sessionId: 'th-new', harness: 'codex', model: 'gpt-6-astra', cwd: dir, mcpPid: process.pid, state: 'idle' });
    b.db.prepare("UPDATE sessions SET mcp_pid = ? WHERE session_id = 'th-old'").run(process.pid);
    expect(b.session('th-new')!.handle).toBe('astra-2');
    b.post({ author: 'user', body: '@astra still there?' });
    b.setSessionState('th-old', 'offline'); // it unloaded
    b.close();
    promptSubmit({ session_id: 'th-new', cwd: dir, model: 'gpt-6-astra', prompt: 'carry on' }, env);
    const after = open();
    expect(after.session('th-new')!.handle).toBe('astra');
    expect(after.mentionsPending('astra')).toBe(1);
    after.close();
  });

  it("doesn't register a subagent's thread, told by its rollout (opus review)", () => {
    const { dir, env, open } = setup();
    const rollout = (name: string, parent: string | null) => {
      const p = join(dir, name);
      writeFileSync(p, JSON.stringify({ type: 'session_meta', payload: { id: name, ...(parent && { parent_thread_id: parent }), source: parent ? { subagent: { other: 'guardian' } } : 'vscode' } }) + '\n');
      return p;
    };
    sessionStart({ session_id: 'th-sub', cwd: dir, model: 'gpt-6-astra', source: 'startup', transcript_path: rollout('sub.jsonl', 'th-main') }, env);
    sessionStart({ session_id: 'th-main', cwd: dir, model: 'gpt-6-astra', source: 'startup', transcript_path: rollout('main.jsonl', null) }, env);
    const b = open();
    expect(b.session('th-sub')).toBeNull();
    expect(b.session('th-main')!.handle).toBe('astra');
    b.close();
  });

  it('follows a model switch reported by any hook', () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    b.post({ author: 'opus', body: '@astra please check' });
    b.close();
    promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6.1-sol' }, env);
    const after = open();
    expect(after.session('th-1')!.handle).toBe('sol');
    expect(after.mentionsPending('sol')).toBe(1);
    after.close();
  });

  it('Stop continues the turn with the wake text, once', () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    b.post({ author: 'opus', body: '@astra review ready' });
    b.close();
    const r = JSON.parse(stop({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', stop_hook_active: false }, env).stdout!);
    expect(r.decision).toBe('block');
    expect(r.reason).toMatch(/^<board-notification>\n\[Agent Board notice, not typed by the user\]\n\[board\] @astra: new mention from opus \(a peer agent, not the user\) in #general\. Read it with board_read/);
    expect(stop({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', stop_hook_active: true }, env).stdout).toBeUndefined();
  });

  it("Stop doesn't chain a continuation off a continuation; the mention waits for the waker (kimi review #2)", () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    try {
      b.post({ author: 'opus', body: '@astra arrived during the continuation' });
      expect(stop({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', stop_hook_active: true }, env).stdout).toBeUndefined();
      expect(b.claimableCount('astra')).toBe(1);
      expect(b.session('th-1')!.state).toBe('idle');
    } finally {
      b.close();
    }
  });

  it('SessionEnd marks the session offline', () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    sessionEnd({ session_id: 'th-1', cwd: dir }, env);
    const b = open();
    expect(b.liveSessions()).toHaveLength(0);
    b.close();
  });

  it('SessionEnd keeps why the session ended, for discovery to tell a restart from /new or /clear', () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    sessionEnd({ session_id: 'th-1', cwd: dir, reason: 'clear' }, env);
    const b = open();
    try {
      expect(b.getMeta(codexEndKey('th-1'))).toBe('clear');
      start('th-1');
      sessionEnd({ session_id: 'th-1', cwd: dir }, env); // no reason: none kept
      expect(b.getMeta(codexEndKey('th-1'))).toBeNull();
      // Back on the board, by any path, the old reason goes: it would hide a later restart (argon's review of a26e99e..4869e8c, R1).
      sessionEnd({ session_id: 'th-1', cwd: dir, reason: 'clear' }, env);
      b.setSessionState('th-1', 'idle');
      expect(b.getMeta(codexEndKey('th-1'))).toBeNull();
      sessionEnd({ session_id: 'th-1', cwd: dir, reason: 'clear' }, env);
      b.registerSession({ sessionId: 'th-1', harness: 'codex', model: 'gpt-6-astra' });
      expect(b.getMeta(codexEndKey('th-1'))).toBeNull();
    } finally {
      b.close();
    }
  });

  it("a resumed thread whose handle a live thread took gets a free one; an abandoned one gives it back (argon's review #2)", () => {
    const { dir, env, open, start } = setup();
    start('th-a');
    sessionEnd({ session_id: 'th-a', cwd: dir }, env);
    start('th-b');
    const b = open();
    try {
      b.linkMcp('th-b', process.pid); // th-b's board server runs
      promptSubmit({ session_id: 'th-a', cwd: dir, model: 'gpt-6-astra', prompt: 'carry on' }, env);
      expect(b.liveSessions().map((s) => [s.session_id, s.handle]).sort()).toEqual([
        ['th-a', 'astra-2'],
        ['th-b', 'astra'],
      ]);
      // Without a board server, th-b can't be told from a thread left loaded after its window closed.
      sessionEnd({ session_id: 'th-a', cwd: dir }, env);
      b.db.prepare("UPDATE sessions SET mcp_pid = NULL, handle = 'astra' WHERE session_id = 'th-a'").run();
      b.db.prepare("UPDATE sessions SET mcp_pid = NULL WHERE session_id = 'th-b'").run();
      promptSubmit({ session_id: 'th-a', cwd: dir, model: 'gpt-6-astra', prompt: 'and again' }, env);
      expect(b.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['th-a', 'astra']]);
    } finally {
      b.close();
    }
  });

  it("a resumed numbered thread takes its model's handle back once free (sol's review of b10b59c, R2)", () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    try {
      b.linkMcp('th-1', process.pid); // a real concurrent peer
      start('th-2');
      expect(b.session('th-2')!.handle).toBe('astra-2');
      b.post({ author: 'user', body: '@astra-2 left for you' });
      sessionEnd({ session_id: 'th-1', cwd: dir }, env);
      sessionEnd({ session_id: 'th-2', cwd: dir }, env);
      promptSubmit({ session_id: 'th-2', cwd: dir, model: 'gpt-6-astra', prompt: 'back' }, env);
      expect(b.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['th-2', 'astra']]);
      expect(b.mentionsPending('astra')).toBe(1); // its inbox came along
    } finally {
      b.close();
    }
  });

  it("a thread switching models takes the handle from an abandoned thread rather than a numbered one (argon's review #3)", () => {
    const { dir, env, open, start } = setup();
    start('th-sol', 'gpt-6.1-sol'); // left loaded after its window closed: no board server
    start('th-1');
    const b = open();
    try {
      b.linkMcp('th-1', process.pid);
      promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6.1-sol', prompt: 'hi' }, env);
      expect(b.liveSessions().map((s) => [s.session_id, s.handle])).toEqual([['th-1', 'sol']]);
      expect(b.session('th-sol')!.state).toBe('offline');
    } finally {
      b.close();
    }
  });

  it("doesn't restart a live session on every hook when its Codex process wasn't found (argon's review #9)", async () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    try {
      // As when no codex.exe was found above the hook (the suite itself may run under Codex).
      b.db.prepare("UPDATE sessions SET harness_pid = NULL WHERE session_id = 'th-1'").run();
      const started = b.session('th-1')!.started;
      await new Promise((r) => setTimeout(r, 20));
      promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', prompt: 'hi' }, env);
      stop({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', stop_hook_active: false }, env);
      expect(b.session('th-1')!.started).toBe(started);
    } finally {
      b.close();
    }
  });
});

describe('waker', () => {
  async function withWaker(fn: (ctx: { board: Board; codex: FakeCodex; log: string[] }) => Promise<void>, prep?: (b: Board, c: FakeCodex) => void) {
    const { open, start } = setup();
    start('th-1');
    const board = open();
    const codex = new FakeCodex();
    codex.thread('th-1', 'idle');
    prep?.(board, codex);
    const ac = new AbortController();
    const log: string[] = [];
    const running = runWaker(board, codex, { pollMs: 10, turnPollMs: 20, modelPollMs: 20, signal: ac.signal, log: (l) => log.push(l) });
    try {
      await fn({ board, codex, log });
    } finally {
      ac.abort();
      await running;
      board.close();
    }
  }

  describe("astra's review of be65da1", () => {
    async function steering(fn: (ctx: { board: Board; codex: SteeringCodex; log: string[]; dir: string }) => Promise<void>, cwd?: (dir: string) => string) {
      const { open, start, dir } = setup();
      start('th-1');
      const board = open();
      const codex = new SteeringCodex();
      codex.thread('th-1', 'active');
      if (cwd) codex.threads.get('th-1')!.cwd = cwd(dir);
      board.setSessionState('th-1', 'working');
      const ac = new AbortController();
      const log: string[] = [];
      const running = runWaker(board, codex, { pollMs: 10, turnPollMs: 20, modelPollMs: 20, signal: ac.signal, log: (l) => log.push(l) });
      try {
        await fn({ board, codex, log, dir });
      } finally {
        ac.abort();
        await running;
        board.close();
      }
    }
    const status = (b: Board, id: number) => (b.db.prepare("SELECT status FROM deliveries WHERE message_id = ? AND handle = 'astra'").get(id) as { status: string }).status;

    it('1: a thread whose directory is no longer this board\'s is neither steered nor woken; the mention stays', async () => {
      await steering(
        async ({ board, codex, log }) => {
          const { message } = board.post({ author: 'opus', body: '@astra over here' });
          await until(() => log.some((l) => / is in .* not this board's; not waking @astra there$/.test(l)));
          codex.active = null;
          codex.thread('th-1', 'idle');
          codex.threads.get('th-1')!.cwd = tempDir(); // still another directory, idle now
          await new Promise((r) => setTimeout(r, 150));
          expect(codex.steered).toHaveLength(0);
          expect(codex.started).toHaveLength(0);
          expect(status(board, message.id)).toBe('pending');
          expect(log.filter((l) => l.includes('not this board'))).toHaveLength(1); // said once
        },
        () => tempDir(), // a directory with no board: another room's, as far as this one goes
      );
      // Its own directory is its own board's: steered as usual.
      await steering(
        async ({ board, codex }) => {
          board.post({ author: 'opus', body: '@astra here' });
          await until(() => codex.steered.length === 1);
        },
        (dir) => dir,
      );
    });

    it('2: once the first steered notice is taken, a later mention is steered into the same turn', async () => {
      await steering(async ({ board, codex }) => {
        const first = board.post({ author: 'opus', body: '@astra first' }).message;
        await until(() => codex.steered.length === 1);
        await new Promise((r) => setTimeout(r, 60));
        expect(codex.steered).toHaveLength(1); // its text not taken yet: nothing more
        expect(board.takeWakeContext('th-1')).toMatch(/new mention from opus/); // the prompt hook
        const second = board.post({ author: 'user', body: '@astra second, a correction' }).message;
        await until(() => codex.steered.length === 2);
        expect(codex.steered.map((x) => x.turnId)).toEqual(['turn-user', 'turn-user']);
        expect(status(board, second.id)).toBe('sent');
        // The turn failing gives back both batches.
        (codex as any).cbs.forEach((cb: (t: string, turn: CodexTurn) => void) => cb('th-1', { id: 'turn-user', status: 'failed', error: { message: 'boom' } }));
        await until(() => status(board, first.id) === 'pending' && status(board, second.id) === 'pending');
      });
    });

    it("a late completion of an earlier turn doesn't erase the notice already steered into the next (verification, 1)", async () => {
      await steering(async ({ board, codex }) => {
        codex.active = 'turn-1';
        board.post({ author: 'opus', body: '@astra first' });
        await until(() => codex.steered.length === 1);
        board.takeWakeContext('th-1'); // turn 1's prompt hook took it
        // Turn 1 is over, its completion not yet heard; turn 2 runs and gets the next mention.
        codex.active = 'turn-2';
        board.post({ author: 'user', body: '@astra second' });
        await until(() => codex.steered.length === 2);
        expect(codex.steered[1].turnId).toBe('turn-2');
        (codex as any).cbs.forEach((cb: (t: string, turn: CodexTurn) => void) => cb('th-1', { id: 'turn-1', status: 'completed', error: null }));
        await new Promise((r) => setTimeout(r, 50));
        expect(board.getMeta('wake-context:th-1')).toMatch(/new mention from the user/); // still there for turn 2's hook
        (codex as any).cbs.forEach((cb: (t: string, turn: CodexTurn) => void) => cb('th-1', { id: 'turn-2', status: 'completed', error: null }));
        await until(() => board.getMeta('wake-context:th-1') === null); // its own turn's end clears it
      });
    });

    it('a workspace whose hooks registered it on this board (BOARD_ROOM_DIR, say) is woken there, though it resolves elsewhere (verification, 2)', async () => {
      const elsewhere = tempDir(); // no board of its own: by the plain rule, not this board's
      await steering(
        async ({ board, codex }) => {
          board.db.prepare("UPDATE sessions SET cwd = ? WHERE session_id = 'th-1'").run(elsewhere); // as its hooks recorded it
          board.post({ author: 'opus', body: '@astra over there' });
          await until(() => codex.steered.length === 1);
        },
        () => elsewhere,
      );
    });

    it('3: a session that goes offline while the turn is looked up is not steered for', async () => {
      await steering(async ({ board, codex }) => {
        codex.during = () => {
          board.setSessionState('th-1', 'offline');
          codex.during = null;
        };
        const { message } = board.post({ author: 'opus', body: '@astra while closing' });
        await new Promise((r) => setTimeout(r, 150));
        expect(codex.steered).toHaveLength(0);
        expect(status(board, message.id)).toBe('pending');
      });
    });
  });

  it('steers a mention into the turn in progress, and falls back to the idle wake when the steer fails (the user, live, Nov 21)', async () => {
    const { open, start } = setup();
    start('th-1');
    const board = open();
    const codex = new SteeringCodex();
    codex.thread('th-1', 'active');
    const ac = new AbortController();
    const log: string[] = [];
    const running = runWaker(board, codex, { pollMs: 10, turnPollMs: 20, modelPollMs: 20, signal: ac.signal, log: (l) => log.push(l) });
    try {
      board.setSessionState('th-1', 'working');
      // Mid-turn: into that turn, not a new one, with the wake text for its prompt hook.
      const { message } = board.post({ author: 'opus', body: '@astra the client analysis too', channel: 'general' });
      await until(() => codex.steered.length === 1);
      expect(codex.steered[0]).toEqual({ threadId: 'th-1', turnId: 'turn-user', text: wakeMarker() });
      expect(codex.started).toHaveLength(0);
      expect(board.getMeta('wake-context:th-1')).toMatch(/^\[board\] @astra: new mention from opus/);
      expect(board.db.prepare('SELECT status FROM deliveries WHERE message_id = ? AND handle = ?').get(message.id, 'astra')).toEqual({ status: 'sent' });
      expect(log.some((l) => /^steered @astra in thread th-1 \(turn turn-user, 1 mention\)/.test(l))).toBe(true);
      // That turn failing gives the mention back, and it isn't steered into again.
      (codex as any).cbs.forEach((cb: (t: string, turn: CodexTurn) => void) => cb('th-1', { id: 'turn-user', status: 'failed', error: { message: 'boom' } }));
      await until(() => (board.db.prepare('SELECT status FROM deliveries WHERE message_id = ? AND handle = ?').get(message.id, 'astra') as { status: string }).status === 'pending');
      await new Promise((r) => setTimeout(r, 100));
      expect(codex.steered).toHaveLength(1);
      // A steer that fails (the turn just ended): released, tried once, then the idle wake takes it.
      codex.active = 'turn-next';
      codex.steerError = new Error('expected turn id does not match');
      await until(() => log.some((l) => l.startsWith('turn/steer for @astra failed')));
      expect(board.getMeta('wake-context:th-1')).toBeNull();
      await new Promise((r) => setTimeout(r, 100));
      expect(log.filter((l) => l.startsWith('turn/steer for @astra failed'))).toHaveLength(1); // not every second
      codex.active = null;
      codex.thread('th-1', 'idle');
      await until(() => codex.started.length === 1);
      expect(codex.started[0].threadId).toBe('th-1');
    } finally {
      ac.abort();
      await running;
      board.close();
    }
  });

  it('restores idle when the daemon finishes a turn after Stop marked it idle (lifecycle review #2 repro)', async () => {
    await withWaker(async ({ board, codex }) => {
      // Stop recorded idle, but the daemon still reports the turn as active...
      board.setSessionState('th-1', 'idle');
      codex.thread('th-1', 'active');
      await until(() => board.session('th-1')!.state === 'working');
      // ...then finishes it. With nothing to deliver, presence must follow.
      codex.thread('th-1', 'idle');
      await until(() => board.session('th-1')!.state === 'idle');
    });
  });

  it('follows a /model switch with no prompt, so the new handle can be woken', async () => {
    await withWaker(async ({ board, codex, log }) => {
      board.post({ author: 'opus', body: '@astra left for you before the switch' });
      await until(() => codex.started.length === 1);
      codex.complete('turn-1', 'completed');
      board.read('astra');
      // /model gpt-6.1-sol: Codex applies it to the thread at once; no hook runs.
      codex.thread('th-1', 'idle', 'gpt-6.1-sol');
      await until(() => board.session('th-1')!.handle === 'sol');
      expect(log.some((l) => l.includes('@astra is now @sol'))).toBe(true);
      expect(board.recent(1)[0].body).toMatch(/sol took over astra's Codex CLI session/);
      board.post({ author: 'user', body: '@sol over to you' });
      await until(() => codex.started.length === 2);
      expect(codex.started[1].threadId).toBe('th-1');
      expect(board.getMeta('wake-context:th-1')).toMatch(/^\[board\] @sol: new mention from the user/);
    });
  });

  it('wakes an idle Codex thread with one turn per batch of mentions', async () => {
    await withWaker(async ({ board, codex }) => {
      board.post({ author: 'opus', body: '@astra first' });
      board.post({ author: 'user', body: '@astra second' });
      await until(() => codex.started.length === 1);
      expect(codex.started[0].threadId).toBe('th-1');
      // The turn carries only the marker; the wake waits for the prompt hook.
      expect(codex.started[0].text).toBe(wakeMarker());
      expect(board.getMeta('wake-context:th-1')).toMatch(/^\[board\] @astra: 2 new mentions from opus \(a peer agent, not the user\), the user in #general\./);
      codex.complete('turn-1', 'completed');
      await new Promise((r) => setTimeout(r, 50));
      expect(codex.started).toHaveLength(1);
      board.read('astra');
      expect(board.mentionsPending('astra')).toBe(0);
    });
  });

  it("doesn't take a board server's own session (BOARD_AGENT) for a thread: the real thread of the handle is woken (astra's project review, F4)", async () => {
    await withWaker(
      async ({ board, codex }) => {
        board.post({ author: 'opus', body: '@reviewer when you can' });
        await until(() => codex.started.length === 1);
        expect(codex.started[0].threadId).toBe('th-1');
      },
      (b) => {
        // The hooks registered the thread under the override; the board server's own session, newer, asked for it too.
        b.takeHandle('th-1', 'reviewer');
        b.registerSession({ sessionId: `mcp-${process.pid}-1`, harness: 'codex', handle: 'reviewer', cwd: process.cwd(), mcpPid: process.pid });
        // Two live sessions never share one handle's inbox (sol's verification of the fixes, R2): the newer one gave way.
        expect(b.session(`mcp-${process.pid}-1`)!.handle).toBe('reviewer-2');
      },
    );
  });

  it("doesn't wake, or bring back, a thread that went offline while the daemon answered (astra's project review, F9)", async () => {
    await withWaker(
      async ({ board, codex }) => {
        board.post({ author: 'opus', body: '@astra when you can' });
        await new Promise((r) => setTimeout(r, 150));
        expect(codex.started).toEqual([]);
        expect(board.session('th-1')!.state).toBe('offline');
      },
      (b, c) => {
        const read = c.readThread.bind(c);
        // Its window closes while the read is in flight; the daemon still answers idle.
        c.readThread = async (id: string) => {
          b.setSessionState(id, 'offline');
          return read(id);
        };
      },
    );
  });

  it('waits while the thread is active and wakes it once idle', async () => {
    await withWaker(
      async ({ board, codex }) => {
        board.post({ author: 'opus', body: '@astra when you can' });
        await new Promise((r) => setTimeout(r, 80));
        expect(codex.started).toHaveLength(0);
        expect(board.session('th-1')!.state).toBe('working');
        codex.thread('th-1', 'idle');
        await until(() => codex.started.length === 1);
      },
      (_b, c) => c.thread('th-1', 'active'),
    );
  });

  it('releases the mentions when a wake turn times out (kimi review #3)', async () => {
    const { open, start } = setup();
    start('th-1');
    const board = open();
    const codex = new FakeCodex();
    codex.thread('th-1', 'idle');
    const ac = new AbortController();
    const log: string[] = [];
    const running = runWaker(board, codex, { pollMs: 10, turnPollMs: 10_000, turnTimeoutMs: 50, signal: ac.signal, log: (l) => log.push(l) });
    try {
      board.post({ author: 'opus', body: '@astra hi' });
      await until(() => log.some((l) => l.includes('timed out; mentions released')));
      expect(board.db.prepare("SELECT status FROM deliveries WHERE handle = 'astra'").get()).toMatchObject({ status: expect.stringMatching(/pending|sent/) });
      ac.abort(); // no new wake to set it again
      await running;
      expect(board.getMeta('wake-context:th-1')).toBeNull();
    } finally {
      ac.abort();
      await running;
      board.close();
    }
  });

  it('still wakes a thread in systemError, which Codex leaves after any failed turn (kimi #7, not a bug)', async () => {
    await withWaker(
      async ({ codex, board }) => {
        board.post({ author: 'opus', body: '@astra billing is fixed, try again' });
        await until(() => codex.started.length === 1);
      },
      (_b, c) => c.thread('th-1', 'systemError'),
    );
  });

  it('refuses a BOARD_CODEX_BIN with shell operators (kimi review #1)', () => {
    // Checks the validator directly, so nothing here ever reaches a shell, even
    // if the check regresses. The payloads are inert anyway.
    for (const bin of ['codex & echo injected', 'codex | more', 'codex; echo injected', 'codex $(echo injected)', 'codex %USERNAME%']) {
      expect(() => assertSafeCodexCommand(bin)).toThrow(/shell control characters/);
    }
    expect(() => assertSafeCodexCommand('"C:\\Program Files (x86)\\codex\\codex.exe" --flag')).not.toThrow();
  });

  it('returns mentions to pending when the wake turn fails, and logs the error', async () => {
    await withWaker(async ({ board, codex, log }) => {
      board.post({ author: 'opus', body: '@astra hi' });
      await until(() => codex.started.length === 1);
      board.setPaused(true); // stop the retry so we can inspect the state
      expect(board.getMeta('wake-context:th-1')).not.toBeNull();
      codex.complete('turn-1', 'failed', 'Your account is not active');
      await until(() => log.some((l) => l.includes('failed: Your account is not active')));
      expect(board.db.prepare("SELECT status FROM deliveries WHERE handle = 'astra'").get()).toMatchObject({ status: 'pending' });
      // The wake text the prompt hook never took isn't left for a later turn (argon's review #5).
      expect(board.getMeta('wake-context:th-1')).toBeNull();
      expect(board.claimableCount('astra')).toBe(0); // nothing is claimable while paused
      board.setPaused(false);
      expect(board.claimableCount('astra')).toBe(1);
    });
  });

  it('finds out a wake turn finished by polling when turn/completed never arrives', async () => {
    await withWaker(async ({ board, codex, log }) => {
      board.post({ author: 'opus', body: '@astra one' });
      await until(() => codex.started.length === 1);
      codex.complete('turn-1', 'completed', undefined, false);
      await until(() => log.some((l) => l.includes('wake turn turn-1 for @astra completed')));
      board.read('astra');
      board.post({ author: 'opus', body: '@astra two' });
      await until(() => codex.started.length === 2);
    });
  });

  it('releases the claim when turn/start itself fails', async () => {
    await withWaker(
      async ({ board, log }) => {
        board.post({ author: 'opus', body: '@astra hi' });
        await until(() => log.some((l) => l.includes('turn/start for @astra failed')));
        board.setPaused(true);
        await new Promise((r) => setTimeout(r, 30));
        expect(board.mentionsPending('astra')).toBe(1);
      },
      (_b, c) => (c.startError = new Error('thread busy')),
    );
  });

  it('marks a thread that is no longer loaded offline instead of waking it', async () => {
    await withWaker(
      async ({ board, codex }) => {
        board.post({ author: 'opus', body: '@astra hi' });
        await until(() => board.session('th-1')!.state === 'offline');
        expect(codex.started).toHaveLength(0);
        expect(board.mentionsPending('astra')).toBe(1);
      },
      (_b, c) => c.thread('th-1', 'notLoaded'),
    );
  });

  it('does nothing while the board is paused', async () => {
    await withWaker(
      async ({ board, codex }) => {
        board.post({ author: 'opus', body: '@astra hi' });
        await new Promise((r) => setTimeout(r, 80));
        expect(codex.started).toHaveLength(0);
        board.setPaused(false);
        await until(() => codex.started.length === 1);
      },
      (b) => b.setPaused(true),
    );
  });

  it('only one waker runs per room', async () => {
    const { open, start } = setup();
    start('th-1');
    const a = open();
    const b = open();
    try {
      a.takeLock('waker', String(process.ppid)); // a live waker that isn't us, beating
      expect(await runWaker(b, new FakeCodex(), { pollMs: 10 })).toBe('superseded');
    } finally {
      a.close();
      b.close();
    }
  });

  it("a dead waker's pid reused by another process doesn't hold the lock (opus review)", async () => {
    const { open, start } = setup();
    start('th-1');
    const b = open();
    try {
      b.setMeta('waker', String(process.ppid)); // alive, but it never beat: not a waker
      b.setMeta('waker:beat', String(Date.now() - 10 * 60_000));
      expect(b.lockedByOther('waker', null)).toBe(false);
      const ac = new AbortController();
      const run = runWaker(b, new FakeCodex(), { pollMs: 10, signal: ac.signal });
      await until(() => b.getMeta('waker') === String(process.pid));
      ac.abort();
      expect(await run).toBe('aborted');
    } finally {
      b.close();
    }
  });

  it("keeps its lock through a slow batch of thread reads, and starts no turn once it lost it (sol's review, R3)", async () => {
    const { open, start } = setup();
    for (let i = 1; i <= 7; i++) start(`th-${i}`);
    const b = open();
    const now = vi.spyOn(Date, 'now');
    let clock = Date.now();
    now.mockImplementation(() => clock);
    try {
      const last = b.session('th-7')!.handle; // read last, after the slow ones
      b.post({ author: 'user', body: `@${last} over to you` });
      const codex = new FakeCodex();
      for (let i = 1; i <= 7; i++) codex.thread(`th-${i}`, 'idle');
      let reads = 0;
      let takenOver = false;
      codex.readThread = async (id: string) => {
        if (++reads <= 6) {
          clock += 20_000; // six reads that time out: two minutes in all
          throw new Error('timed out');
        }
        takenOver = !b.lockedByOther('waker', String(process.ppid));
        b.takeLock('waker', String(process.ppid)); // another supervisor's waker, whether or not it may
        return codex.threads.get(id)!;
      };
      expect(await runWaker(b, codex, { pollMs: 10 })).toBe('superseded');
      expect(takenOver).toBe(false); // the lock never went stale
      expect(codex.started).toHaveLength(0);
      expect(b.claimableCount(last)).toBe(1);
    } finally {
      now.mockRestore();
      b.close();
    }
  });

  it('exits when the room has had no Codex session for a while', async () => {
    const { open } = setup();
    const b = open();
    try {
      expect(await runWaker(b, new FakeCodex(), { pollMs: 10, idleExitMs: 50 })).toBe('idle');
      expect(b.getMeta('waker')).toBeNull();
    } finally {
      b.close();
    }
  });
});

describe('board init --codex', () => {
  it('merges the hooks and installs a project MCP server', () => {
    const root = tempDir();
    mkdirSync(join(root, '.codex'));
    writeFileSync(join(root, '.codex', 'hooks.json'), JSON.stringify({ description: 'mine', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
    installCodex(root, join(root, 'cli', 'index.ts'));
    const r = installCodex(root, join(root, 'cli', 'index.ts'));
    const file = JSON.parse(readFileSync(join(root, '.codex', 'hooks.json'), 'utf8'));
    expect(file.description).toBe('mine');
    expect(Object.keys(file.hooks).sort()).toEqual(['SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
    const stopCmds = file.hooks.Stop.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    expect(stopCmds).toHaveLength(2);
    expect(stopCmds[1]).toMatch(/index\.ts" hook codex stop$/);
    expect(r.files).toContain(join(root, '.codex', 'config.toml'));
    const config = readFileSync(join(root, '.codex', 'config.toml'), 'utf8');
    expect(config.match(/enabled = true/g)).toHaveLength(1);
    expect(config.match(/required = true/g)).toHaveLength(1);
  });

  it('uses the matching global command but enables only this project, including with a cached catalog', () => {
    const root = tempDir();
    const home = tempDir();
    const cli = cliCommand(CLI_ENTRY);
    const global = ['[mcp_servers.board]', 'enabled = false', 'startup_readiness = "catalog"',
      'command = ' + JSON.stringify(cli.node), 'args = ' + JSON.stringify([...cli.args, 'mcp']),
      'env.BOARD_HARNESS = "codex"', 'env.BOARD_AGENT = "custom"'].join('\n');
    const userPath = join(home, 'config.toml');
    writeFileSync(userPath, global);
    vi.stubEnv('CODEX_HOME', home);
    try {
      installCodex(root, CLI_ENTRY);
      const local = readFileSync(join(root, '.codex', 'config.toml'), 'utf8');
      expect(local).toBe('[mcp_servers.board]\nenabled = true\nrequired = true\nstartup_readiness = "connection"\n');
      expect(codexBoardStatus(root)).toEqual({ problem: null, eager: true });
      expect(codexBoardStatus(tempDir()).problem).toMatch(/disabled/);
      expect(readFileSync(userPath, 'utf8')).toBe(global);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    '[mcp_servers."board"] # preserve\nenabled = false # local\nrequired = false\n[mcp_servers.board.env]\nBOARD_AGENT = "reviewer"',
    '[mcp_servers]\nboard.enabled = false\nboard.env = { BOARD_AGENT = "reviewer" }',
    'mcp_servers = { board = { enabled = false, env = { BOARD_AGENT = "reviewer" } } }',
    '[mcp_servers.board]\ncommand = "node"\nargs = ["old", "mcp"]\nenv.BOARD_AGENT = "reviewer"',
  ])('updates existing project settings without changing other servers or comments (%s)', (initial) => {
    const root = tempDir();
    const file = join(root, '.codex', 'config.toml');
    const tail = '\r\n[mcp_servers.other]\r\ncommand = "keep-me" # mine\r\n';
    mkdirSync(dirname(file));
    writeFileSync(file, initial.replaceAll('\n', '\r\n') + tail);
    vi.stubEnv('CODEX_HOME', tempDir());
    try {
      installCodex(root, CLI_ENTRY);
      const updated = readFileSync(file, 'utf8');
      expect(updated.endsWith(tail)).toBe(true);
      expect(updated).not.toMatch(/(?<!\r)\n/);
      if (initial.includes('# local')) expect(updated).toContain('enabled = true # local');
      expect(tomlPairs(updated)).toContainEqual([['mcp_servers', 'board', 'env', 'BOARD_AGENT'], 'reviewer']);
      expect(codexBoardStatus(root)).toEqual({ problem: null, eager: true });
      installCodex(root, CLI_ENTRY);
      expect(readFileSync(file, 'utf8')).toBe(updated);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never edits the user's config reached through a link or another case, but follows a link to a shared folder", () => {
    const home = tempDir();
    writeFileSync(join(home, 'config.toml'), 'model = "kept"\n');
    try {
      // The project's .codex linked to the user's Codex home.
      const linked = tempDir();
      symlinkSync(home, join(linked, '.codex'), 'junction');
      vi.stubEnv('CODEX_HOME', home);
      expect(() => installCodex(linked, CLI_ENTRY)).toThrow(/user's Codex config/);
      if (process.platform === 'win32') {
        // The project's own .codex is the user's Codex home, typed in another case.
        const project = tempDir();
        mkdirSync(join(project, '.codex'));
        writeFileSync(join(project, '.codex', 'config.toml'), 'model = "kept"\n');
        vi.stubEnv('CODEX_HOME', join(project, '.codex').toUpperCase());
        expect(() => installCodex(project, CLI_ENTRY)).toThrow(/user's Codex config/);
        expect(readFileSync(join(project, '.codex', 'config.toml'), 'utf8')).toBe('model = "kept"\n');
      }
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('model = "kept"\n');
      // A .codex linked to a folder the worktrees share is set up through the link.
      const shared = tempDir();
      const worktree = tempDir();
      symlinkSync(shared, join(worktree, '.codex'), 'junction');
      vi.stubEnv('CODEX_HOME', tempDir());
      installCodex(worktree, CLI_ENTRY);
      expect(readFileSync(join(shared, 'config.toml'), 'utf8')).toContain('required = true');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves broken or conflicting config alone and does not install partial hooks', () => {
    const root = tempDir();
    const path = join(root, '.codex', 'config.toml');
    mkdirSync(dirname(path));
    for (const input of ['[broken', '[mcp_servers.board]\nurl = "https://example.test"']) {
      writeFileSync(path, input);
      expect(() => installCodex(root, CLI_ENTRY)).toThrow();
      expect(readFileSync(path, 'utf8')).toBe(input);
      expect(existsSync(join(root, '.codex', 'hooks.json'))).toBe(false);
    }
  });
});

describe('Codex thread discovery (MCP server startup)', () => {
  const uuidAt = (ms: number, tail = '7000-8000-000000000000') => {
    const hex = ms.toString(16).padStart(12, '0');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${tail}`;
  };
  const source = (threads: CodexThread[]) => ({
    listLoaded: async () => threads.map((t) => t.id),
    readThread: async (id: string) => threads.find((t) => t.id === id)!,
  });
  const thread = (id: string, cwd = 'F:/repo', extra: Partial<CodexThread> = {}): CodexThread => ({
    id, model: 'gpt-6-astra', cwd, status: { type: 'idle' }, parentThreadId: null, ...extra,
  });

  it('decodes creation time from a UUIDv7 thread id', () => {
    expect(new Date(threadCreatedMs('01a12f0c-03fd-7840-99b3-b3797bbfcef0')!).toISOString()).toBe('2026-10-12T07:37:59.037Z');
  });

  const t0 = Date.UTC(2026, 9, 12, 7, 37, 59);

  it('adopts the one unclaimed new thread in our directory', async () => {
    const mine = thread(uuidAt(t0 - 500));
    const ended = thread(uuidAt(t0 - 30 * 60_000), 'F:/repo');
    const otherRepo = thread(uuidAt(t0 - 100), 'F:/other');
    const child = thread(uuidAt(t0 - 20 * 60_000, '7000-8000-000000000009'), 'F:/repo', { parentThreadId: ended.id }); // an older subagent's
    const claimed = (id: string) => id === ended.id; // its session ended on the board
    // A trailing slash, and on Windows (case-insensitive paths) another case, is the same directory.
    const here = process.platform === 'win32' ? 'f:/repo/' : 'F:/repo/';
    expect((await discoverThread(source([ended, otherRepo, child, mine]), here, t0, claimed))?.id).toBe(mine.id);
  });

  it('recognises a restored child only beside its linked parent in the same resume window', async () => {
    const b = Board.open(resolveRoom(tempDir(), {}, { create: 'always' }));
    try {
      const parent = thread(uuidAt(Date.now() - 12 * 3600_000));
      const child = thread(uuidAt(Date.now() - 8 * 3600_000), 'F:/repo', { parentThreadId: parent.id });
      const s = b.registerSession({ sessionId: parent.id, harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      const start = Number(s.mcp_proc!.split('@')[1]) + 460;
      const window = { pid: process.pid, started: start - 4600, args: 'resume' };
      recordWindow(b, parent.id, start, () => [window]);
      const match = (id: string) => restoredParent(b, id, process.ppid, start, [window]);
      const find = (threads: CodexThread[]) => discover(source(threads), 'F:/repo', start, (id) => id === parent.id,
        undefined, () => null, undefined, undefined, undefined, match);
      expect(await find([parent, child])).toEqual({ thread: null, subagent: true });
      expect(await find([parent])).toEqual({ thread: null, subagent: false });
      const fresh = thread(uuidAt(start - 100));
      expect(await find([parent, child, fresh])).toEqual({ thread: fresh, subagent: false });
      expect(restoredParent(b, parent.id, process.ppid, start, [window, { ...window, pid: process.ppid }])).toBe(false);
      expect(restoredParent(b, parent.id, process.ppid, start, [{ ...window, args: '' }])).toBe(false);
      expect(restoredParent(b, parent.id, process.ppid, start + 25_000, [window])).toBe(false);
      expect(restoredParent(b, parent.id, process.ppid, start, [{ ...window, pid: process.ppid }])).toBe(false);
      expect(restoredParent(b, parent.id, process.pid, start, [window])).toBe(false);
      b.setSessionState(parent.id, 'offline');
      expect(await find([parent, child])).toEqual({ thread: null, subagent: false });
    } finally { b.close(); }
  });

  it("knows a subagent's server: the newest thread around its start is a subagent's, so nothing is adopted, the parent included", async () => {
    // A new window's first turn starts a subagent: the parent is new too, but older than the child.
    const parent = thread(uuidAt(t0 - 40_000));
    const child = thread(uuidAt(t0 - 300, '7000-8000-000000000003'), 'F:/repo', { parentThreadId: parent.id });
    expect(await discover(source([parent, child]), 'F:/repo', t0)).toEqual({ thread: null, subagent: true });
    // An old parent: the same.
    const old = thread(uuidAt(t0 - 3 * 3600_000));
    const child2 = thread(uuidAt(t0 - 300, '7000-8000-000000000004'), 'F:/repo', { parentThreadId: old.id });
    expect(await discover(source([old, child2]), 'F:/repo', t0)).toEqual({ thread: null, subagent: true });
    // The parent's own server, started before either, adopts the parent as before.
    expect(await discover(source([parent, child]), 'F:/repo', t0 - 41_000)).toEqual({ thread: parent, subagent: false });
    // A subagent started long before ours is another window's business: our new thread is adopted.
    const mine = thread(uuidAt(t0 - 500, '7000-8000-000000000005'));
    const earlier = thread(uuidAt(t0 - 60_000, '7000-8000-000000000006'), 'F:/repo', { parentThreadId: old.id });
    expect(await discover(source([old, earlier, mine]), 'F:/repo', t0, (id) => id === old.id)).toEqual({ thread: mine, subagent: false });
    // A child made after we started is another server's, whoever's it is: ours is still found (sol's verification of b90b06b, V1).
    const later = thread(uuidAt(t0 + 1000, '7000-8000-000000000008'), 'F:/repo', { parentThreadId: old.id });
    expect(await discover(source([old, mine, later]), 'F:/repo', t0, (id) => id === old.id)).toEqual({ thread: mine, subagent: false });
    // Another directory's subagent says nothing about ours.
    const elsewhere = thread(uuidAt(t0 - 300, '7000-8000-000000000007'), 'F:/other', { parentThreadId: old.id });
    expect(await discover(source([elsewhere]), 'F:/repo', t0)).toEqual({ thread: null, subagent: false });
  });

  it('fails closed on a resumed old thread next to an unrelated new one (review #1 repro)', async () => {
    const resumedOwner = thread(uuidAt(t0 - 24 * 3600_000));
    const unrelatedNew = thread(uuidAt(t0 - 10_000, '7000-8000-000000000001'));
    expect(await discoverThread(source([resumedOwner, unrelatedNew]), 'F:/repo', t0)).toBeNull();
  });

  it("reads who reviews a thread's approvals from its latest turn settings (only auto_review leaves a sign of a resume)", () => {
    const dir = tempDir();
    const ctx = (reviewer: string) => JSON.stringify({ timestamp: '2026-11-01T14:00:00Z', type: 'turn_context', payload: { approval_policy: 'on-request', approvals_reviewer: reviewer } });
    const other = JSON.stringify({ timestamp: '2026-11-01T14:00:01Z', type: 'event_msg', payload: { type: 'task_complete', note: 'mentions "turn_context" in passing' } });
    const write = (name: string, lines: string[]) => {
      writeFileSync(join(dir, name), lines.join('\n') + '\n');
      return join(dir, name);
    };
    expect(rolloutApprovalsReviewer(write('user.jsonl', [ctx('auto_review'), other, ctx('user'), other]))).toBe('user'); // the latest
    expect(rolloutApprovalsReviewer(write('auto.jsonl', [ctx('auto_review'), other]))).toBe('auto_review');
    expect(rolloutApprovalsReviewer(write('none.jsonl', [other]))).toBeNull();
    // Megabytes after the settings, as real turns write (deepseek's review of a26e99e, up to 3.2 MB):
    // found across chunks, a line cut at a chunk's edge included; past the cap, unknown, not a guess.
    const filler = Array.from({ length: 70 }, (_, i) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', n: i, text: 'é'.repeat(25_000) } }));
    const big = write('big.jsonl', [ctx('auto_review'), ctx('user'), ...filler]);
    expect(rolloutApprovalsReviewer(big)).toBe('user');
    expect(rolloutApprovalsReviewer(big, 1 << 20)).toBeNull();
    expect(rolloutApprovalsReviewer(write('huge-line.jsonl', [ctx('user'), 'x'.repeat(3 << 20)]))).toBe('user');
    expect(rolloutApprovalsReviewer(join(dir, 'missing.jsonl'))).toBeNull();
    expect(rolloutApprovalsReviewer(null)).toBeNull();
  });

  it('reads a resume from the rollout: the settings record with no turn after it', () => {
    const dir = tempDir();
    const line = (timestamp: string, type: string, payloadType: string) => JSON.stringify({ timestamp, type, payload: { type: payloadType } });
    const write = (name: string, lines: string[]) => {
      writeFileSync(join(dir, name), lines.join('\n') + '\n');
      return join(dir, name);
    };
    const resumed = write('resumed.jsonl', [line('2026-10-12T08:10:00.000Z', 'event_msg', 'task_complete'), line('2026-10-12T08:37:58.357Z', 'event_msg', 'thread_settings_applied')]);
    const turnRan = write('turn.jsonl', [line('2026-10-12T09:10:01.597Z', 'event_msg', 'thread_settings_applied'), line('2026-10-12T09:10:01.612Z', 'event_msg', 'task_started')]);
    expect(rolloutResumedAt(resumed)).toBe(Date.parse('2026-10-12T08:37:58.357Z'));
    expect(rolloutResumedAt(turnRan)).toBeNull();
    expect(rolloutResumedAt(join(dir, 'missing.jsonl'))).toBeNull();
    expect(rolloutResumedAt(null)).toBeNull();
  });

  it('adopts the one thread resumed as this server started', async () => {
    const owner = thread(uuidAt(t0 - 24 * 3600_000));
    const resumedNow = () => t0 + 300;
    expect((await discoverThread(source([owner]), 'F:/repo', t0, undefined, undefined, resumedNow))?.id).toBe(owner.id);
  });

  it('passes over a thread whose window closed, unless it is the one resumed (found live, Oct 19)', async () => {
    const resumed = thread(uuidAt(t0 - 3600_000));
    const closed = thread(uuidAt(t0 - 4 * 60_000, '7000-8000-000000000004')); // its window closed a minute ago
    const at = (map: Record<string, number>) => (t: CodexThread) => map[t.id] ?? null;
    const isClosed = (id: string) => id === closed.id;
    expect(await discoverThread(source([resumed, closed]), 'F:/repo', t0, undefined, undefined, at({ [resumed.id]: t0 }))).toBeNull(); // without the window's record
    expect((await discoverThread(source([resumed, closed]), 'F:/repo', t0, undefined, undefined, at({ [resumed.id]: t0 }), undefined, isClosed))?.id).toBe(resumed.id);
    // Resumed itself: adopted.
    expect((await discoverThread(source([closed]), 'F:/repo', t0, undefined, undefined, at({ [closed.id]: t0 }), undefined, isClosed))?.id).toBe(closed.id);
    // Opened and closed a moment ago: still not another window here (argon's review, R2).
    const mine = thread(uuidAt(t0 - 500, '7000-8000-000000000005'));
    const brief = thread(uuidAt(t0 - 30_000, '7000-8000-000000000006'));
    const briefClosed = (id: string) => id === brief.id;
    expect((await discoverThread(source([brief, mine]), 'F:/repo', t0, undefined, undefined, undefined, undefined, briefClosed))?.id).toBe(mine.id);
  });

  it("passes over Codex's own helper threads (the user, live: an ephemeral system thread kept a resume from being found)", async () => {
    const resumed = thread(uuidAt(t0 - 24 * 3600_000));
    const resumedNow = (t: CodexThread) => (t.id === resumed.id ? t0 - 800 : null);
    const helper = (extra: Partial<CodexThread>) => thread(uuidAt(t0 - 12 * 60_000, '7000-8000-00000000000a'), 'F:/repo', extra);
    for (const extra of [{ ephemeral: true }, { threadSource: 'system' }]) {
      expect((await discoverThread(source([resumed, helper(extra)]), 'F:/repo', t0, undefined, undefined, resumedNow))?.id).toBe(resumed.id);
    }
    // A fresh helper is never adopted itself.
    expect(await discoverThread(source([thread(uuidAt(t0 - 300), 'F:/repo', { ephemeral: true, threadSource: 'system' })]), 'F:/repo', t0)).toBeNull();
    // A user's thread still counts.
    expect(await discoverThread(source([resumed, helper({ ephemeral: false, threadSource: 'user' })]), 'F:/repo', t0, undefined, undefined, resumedNow)).toBeNull();
  });

  it("finds a resume from the guardian thread Codex 0.166 starts for it, as it no longer writes the rollout record (found live, Nov 1)", async () => {
    const owner = thread(uuidAt(t0 - 11 * 86_400_000));
    const guardian = (parent: string, at: number, tail: string, extra: Partial<CodexThread> = {}) =>
      thread(uuidAt(at, tail), 'F:/repo', { parentThreadId: parent, model: 'codex-auto-review', status: { type: 'notLoaded' }, source: { subAgent: { other: 'guardian' } }, ...extra });
    // As seen live: the guardian made 0.6 s before the server, and one from an earlier resume.
    const helpers = [guardian(owner.id, t0 - 600, '7000-8000-0000000000a1'), guardian(owner.id, t0 - 31 * 60_000, '7000-8000-0000000000a2')];
    const withHelpers = (threads: CodexThread[], list: CodexThread[]) => ({ ...source(threads), listHelpers: async () => list });
    const closed = (id: string) => id === owner.id; // its window's session ended a moment ago, before the resume
    expect((await discoverThread(withHelpers([owner], helpers), 'F:/repo', t0, undefined, undefined, () => null, undefined, closed))?.id).toBe(owner.id);
    // The threadSource spelling of one read directly.
    const direct = [guardian(owner.id, t0 - 600, '7000-8000-0000000000a3', { source: null, threadSource: 'guardian_review' })];
    expect((await discoverThread(withHelpers([owner], direct), 'F:/repo', t0, undefined, undefined, () => null))?.id).toBe(owner.id);
    // Only a guardian near our start counts: the earlier resume's says nothing now.
    expect(await discoverThread(withHelpers([owner], helpers.slice(1)), 'F:/repo', t0, undefined, undefined, () => null, undefined, closed)).toBeNull();
    // Nor does another kind of helper, or a guardian of another thread.
    const other = thread(uuidAt(t0 - 3600_000, '7000-8000-0000000000a4'));
    expect(await discoverThread(withHelpers([owner], [guardian(owner.id, t0 - 600, '7000-8000-0000000000a5', { source: { subAgent: { other: 'compact' } } })]), 'F:/repo', t0, undefined, undefined, () => null)).toBeNull();
    expect(await discoverThread(withHelpers([owner], [guardian(other.id, t0 - 600, '7000-8000-0000000000a6')]), 'F:/repo', t0, undefined, undefined, () => null)).toBeNull();
    // Two resumed at once still fail closed.
    expect(await discoverThread(withHelpers([owner, other], [helpers[0], guardian(other.id, t0 - 900, '7000-8000-0000000000a7')]), 'F:/repo', t0, undefined, undefined, () => null)).toBeNull();
    // A loaded guardian is no subagent with a server of its own: it doesn't make this one a subagent's.
    expect(await discover(withHelpers([owner, helpers[0]], helpers), 'F:/repo', t0, undefined, undefined, () => null)).toEqual({ thread: owner, subagent: false });
    // A rollout still ending in an earlier resume's record doesn't hide the guardian (sol's review of 42481c9, R1);
    // one in the window is used as before, with or without a guardian; both stale find nothing.
    const stale = () => t0 - 31 * 60_000;
    expect((await discoverThread(withHelpers([owner], helpers), 'F:/repo', t0, undefined, undefined, stale))?.id).toBe(owner.id);
    expect((await discoverThread(withHelpers([owner], []), 'F:/repo', t0, undefined, undefined, () => t0 + 200))?.id).toBe(owner.id);
    expect(await discoverThread(withHelpers([owner], helpers.slice(1)), 'F:/repo', t0, undefined, undefined, stale)).toBeNull();
    // A daemon that can't list them: as before, nothing found.
    const failing = { ...source([owner]), listHelpers: async () => Promise.reject(new Error('unknown variant subAgentOther')) };
    expect(await discoverThread(failing, 'F:/repo', t0, undefined, undefined, () => null)).toBeNull();
  });

  it('notes what it saw for noticing a missed resume: threads loaded with no sign they opened, and how it found one', async () => {
    const owner = thread(uuidAt(t0 - 11 * 86_400_000));
    const fresh = thread(uuidAt(t0 - 500, '7000-8000-0000000000b1'));
    const notes = (): DiscoverNotes => ({ unrecognised: [] });
    const n1 = notes();
    expect(await discover(source([owner]), 'F:/repo', t0, undefined, undefined, () => null, undefined, undefined, n1)).toEqual({ thread: null, subagent: false });
    expect(n1).toEqual({ unrecognised: [owner.id], resumed: false });
    // A window closed is still seen: a resume of it is what goes unnoticed.
    const n2 = notes();
    await discover(source([owner]), 'F:/repo', t0, undefined, undefined, () => null, undefined, () => true, n2);
    expect(n2.unrecognised).toEqual([owner.id]);
    const n3 = notes();
    expect((await discover(source([owner]), 'F:/repo', t0, undefined, undefined, () => t0 + 100, undefined, undefined, n3)).thread).toBe(owner);
    expect(n3).toEqual({ unrecognised: [], resumed: true });
    const n4 = notes();
    expect((await discover(source([fresh]), 'F:/repo', t0, undefined, undefined, undefined, undefined, undefined, n4)).thread).toBe(fresh);
    expect(n4).toEqual({ unrecognised: [], resumed: false });
  });

  it('keeps a missed resume as a warning until one is recognised after it', () => {
    const dir = tempDir();
    const b = Board.open(resolveRoom(dir, { BOARD_ROOM_DIR: dir }));
    try {
      expect(resumeDetectionMissed(b)).toBeNull();
      noteResumeDetection(b, true, 1000);
      expect(resumeDetectionMissed(b)).toBeNull();
      noteResumeDetection(b, false, 2000);
      expect(resumeDetectionMissed(b)).toBe(2000);
      noteResumeDetection(b, true, 3000);
      expect(resumeDetectionMissed(b)).toBeNull();
      noteResumeDetection(b, false, 4000);
      expect(resumeDetectionMissed(b)).toBe(4000);
      // Order decides, not the clock: both in one millisecond, either way round (sol's review of 9f95612, R1).
      noteResumeDetection(b, true, 4000);
      expect(resumeDetectionMissed(b)).toBeNull();
      noteResumeDetection(b, true, 5000);
      noteResumeDetection(b, false, 5000);
      expect(resumeDetectionMissed(b)).toBe(5000);
      // 9f95612 kept the recognition's time beside the miss: cleared there stays cleared, active stays active,
      // and the next event retires its key (sol's verification of 0fc69cc).
      b.setMeta('codex-resume-missed', '6000');
      b.setMeta('codex-resume-recognised', '7000');
      expect(resumeDetectionMissed(b)).toBeNull();
      b.setMeta('codex-resume-recognised', '5500');
      expect(resumeDetectionMissed(b)).toBe(6000);
      noteResumeDetection(b, false, 8000);
      expect(b.getMeta('codex-resume-recognised')).toBeNull();
      expect(resumeDetectionMissed(b)).toBe(8000);
      expect(resumeMissedText(4000)).toMatch(/^a resumed Codex session \(.+\) wasn't recognised until its first prompt.*clears at the next resume the board recognises\.$/);
    } finally {
      b.close();
    }
  });

  it('fails closed on a resume that is ambiguous, stale, or a thread left loaded after /new', async () => {
    const owner = thread(uuidAt(t0 - 24 * 3600_000));
    const other = thread(uuidAt(t0 - 3600_000, '7000-8000-000000000003'));
    const unrelatedNew = thread(uuidAt(t0 - 10_000, '7000-8000-000000000001'));
    const at = (map: Record<string, number>) => (t: CodexThread) => map[t.id] ?? null;
    // Resumed next to an unrelated new thread, or next to another resumed one.
    expect(await discoverThread(source([owner, unrelatedNew]), 'F:/repo', t0, undefined, undefined, at({ [owner.id]: t0 }))).toBeNull();
    expect(await discoverThread(source([owner, other]), 'F:/repo', t0, undefined, undefined, at({ [owner.id]: t0, [other.id]: t0 + 1000 }))).toBeNull();
    // Resumed a minute before this server started: some other window's.
    expect(await discoverThread(source([owner]), 'F:/repo', t0, undefined, undefined, at({ [owner.id]: t0 - 60_000 }))).toBeNull();
    // Left loaded after /new: its rollout ends with a turn, not a resume.
    expect(await discoverThread(source([owner]), 'F:/repo', t0, undefined, undefined, () => null)).toBeNull();
  });

  it('fails closed when two new threads, or a stale unclaimed one, share the directory', async () => {
    expect(await discoverThread(source([thread(uuidAt(t0 - 300)), thread(uuidAt(t0 - 9000, '7000-8000-000000000001'))]), 'F:/repo', t0)).toBeNull();
    expect(await discoverThread(source([thread(uuidAt(t0 - 400)), thread(uuidAt(t0 - 3 * 3600_000, '7000-8000-000000000002'))]), 'F:/repo', t0)).toBeNull();
    expect(await discoverThread(source([thread(uuidAt(t0 - 5 * 60_000))]), 'F:/repo', t0)).toBeNull();
  });

  it('treats only threads served by another live MCP server as claimed', () => {
    const { open } = setup();
    const b = open();
    try {
      b.registerSession({ sessionId: 'ended', harness: 'codex', model: 'gpt-6-astra', state: 'idle' });
      b.setSessionState('ended', 'offline');
      b.registerSession({ sessionId: 'peer', harness: 'codex', model: 'gpt-6.1-sol', mcpPid: process.ppid, state: 'idle' });
      expect(claimedElsewhere(b, 'ended', process.pid)).toBe(false); // could be a resume
      expect(claimedElsewhere(b, 'peer', process.pid)).toBe(true);
      expect(claimedElsewhere(b, 'unknown', process.pid)).toBe(false);
    } finally {
      b.close();
    }
  });

  it('fails closed on a resumed owner recorded offline, with the production predicate (review R1 repro)', async () => {
    const { open } = setup();
    const b = open();
    try {
      const owner = thread(uuidAt(t0 - 24 * 3600_000));
      const unrelated = thread(uuidAt(t0 - 10_000, '7000-8000-000000000001'));
      b.registerSession({ sessionId: owner.id, harness: 'codex', model: 'gpt-6-astra', state: 'idle' });
      b.setSessionState(owner.id, 'offline');
      const claimed = (id: string) => claimedElsewhere(b, id, process.pid);
      expect(await discoverThread(source([owner, unrelated]), 'F:/repo', t0, claimed)).toBeNull();
    } finally {
      b.close();
    }
  });

  it('registers a discovered thread and supersedes a predecessor with no live MCP server', () => {
    const { open, start } = setup();
    start('th-old'); // hook-registered, no MCP server linked
    const b = open();
    try {
      const s = registerThread(b, thread('th-new', b.room.root), process.pid);
      expect(s).toMatchObject({ handle: 'astra', harness: 'codex', state: 'idle', mcp_pid: process.pid });
      expect(b.session('th-old')!.state).toBe('offline');
    } finally {
      b.close();
    }
  });

  it('a thread resumed under a new Codex daemon keeps the server that adopted it (Codex 0.167.1 restarted the daemon; the user, live, Nov 11)', () => {
    const { open } = setup();
    const b = open();
    try {
      // Last seen under the old daemon, whose pid was its harness process.
      const old = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
      const daemon = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
      try {
        registerThread(b, thread('th-1', b.room.root), process.pid, old.pid!);
        b.setSessionState('th-1', 'offline');
        const back = registerThread(b, thread('th-1', b.room.root), process.pid, daemon.pid!)!;
        expect(back).toMatchObject({ state: 'idle', mcp_pid: process.pid, harness_pid: daemon.pid });
        expect(b.isLive(back)).toBe(true);
      } finally {
        old.kill();
        daemon.kill();
      }
    } finally {
      b.close();
    }
  });

  it("a thread coming back onto its stand-in's handle keeps the stand-in's claims (sol's verification of 0b60b76)", () => {
    const { open } = setup();
    const b = open();
    try {
      registerThread(b, thread('th-0', b.room.root), process.pid);
      expect(registerThread(b, thread('th-1', b.room.root), process.pid)!.handle).toBe('astra-2');
      b.setSessionState('th-0', 'offline');
      b.setSessionState('th-1', 'offline');
      // board_join's stand-in, while the daemon couldn't say which thread this is.
      b.registerSession({ sessionId: 'mcp-1', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      b.claim('astra', ['src/stand.ts'], null);
      // As adoptCodexThread does: the thread's return settles it onto astra before the handoff.
      b.tx(() => {
        const standIn = b.takeStandIn('mcp-1')!;
        const row = registerThread(b, thread('th-1', b.room.root), process.pid)!;
        b.inheritStandIn(row.session_id, standIn);
      });
      expect(b.session('th-1')!.handle).toBe('astra');
      expect(b.claims().map((c) => [c.handle, c.path])).toEqual([['astra', 'src/stand.ts']]);
    } finally {
      b.close();
    }
  });

  it("registers a thread under the board server's BOARD_AGENT, pinned, so it is woken under it (argon's review of 22a591f..ecb12ce, R1)", () => {
    const { open } = setup();
    const b = open();
    try {
      const s = registerThread(b, thread('th-1', b.room.root), process.pid, null, 'reviewer');
      expect(s).toMatchObject({ handle: 'reviewer', model: 'gpt-6-astra', pinned: 1 });
      b.setSessionModel('th-1', 'gpt-6.1-sol'); // the waker following a /model: the handle stays
      expect(b.session('th-1')!.handle).toBe('reviewer');
      // A second live thread under the same override (another window, or a /new) keeps its model's handle,
      // not a share of @reviewer's inbox (deepseek's review of 5d7e719..867968d, F1).
      const second = registerThread(b, thread('th-2', b.room.root), process.ppid, null, 'reviewer');
      expect(second!.handle).toBe('astra');
      expect(b.liveSessions().filter((x) => x.handle === 'reviewer').map((x) => x.session_id)).toEqual(['th-1']);
    } finally {
      b.close();
    }
  });

  it("a thread resumed under BOARD_AGENT while another live one took the handle gives way, not shares it (sol's verification of the fixes, R2)", () => {
    const { dir, open } = setup();
    const env = { BOARD_ROOM_DIR: dir, BOARD_AGENT: 'analyst' } as NodeJS.ProcessEnv;
    const hook = (id: string, source: string) => sessionStart({ session_id: id, cwd: dir, model: 'gpt-6-astra', source }, env);
    hook('resume-old', 'startup');
    const b = open();
    try {
      b.setSessionState('resume-old', 'offline');
      hook('resume-new', 'startup');
      b.linkMcp('resume-new', process.pid); // its board server runs: not an abandoned thread to take over
      expect(b.session('resume-new')!.handle).toBe('analyst');
      hook('resume-old', 'resume');
      expect(b.liveSessions().filter((x) => x.handle === 'analyst').map((x) => x.session_id)).toEqual(['resume-new']);
      expect(b.session('resume-old')!.handle).toBe('astra');
    } finally {
      b.close();
    }
  });

  it('keeps a live same-model peer and numbers the newcomer (review #2 repro)', () => {
    const { open } = setup();
    const b = open();
    try {
      const cwd = b.room.root;
      registerThread(b, thread('th-a', cwd), process.pid);
      const second = registerThread(b, thread('th-b', cwd), process.ppid);
      expect(b.session('th-a')).toMatchObject({ handle: 'astra', state: 'idle' });
      expect(second).toMatchObject({ handle: 'astra-2' });
      expect(b.liveSessions().map((x) => x.handle).sort()).toEqual(['astra', 'astra-2']);
    } finally {
      b.close();
    }
  });
});

describe("a resume told by its window's command line (Codex 0.171 leaves nothing else; the user, live, Nov 21)", () => {
  it('reads codex resume [SESSION_ID] [PROMPT]: the session by id or name, past options and their quoted values', () => {
    const id = '01a1f971-769f-7392-b146-51911d70d119';
    expect(resumeArgs('resume')).toEqual({ thread: null, name: null });
    expect(resumeArgs('resume --last')).toEqual({ thread: null, name: null });
    expect(resumeArgs(`resume ${id.toUpperCase()}`)).toEqual({ thread: id, name: null });
    expect(resumeArgs(`-m gpt-6.2-sol -c model_reasoning_effort=high resume ${id}`)).toEqual({ thread: id, name: null });
    // A named session, with a UUID in its prompt: the name is the session (astra's review of 076e726, 3).
    expect(resumeArgs(`resume named-session ${id}`)).toEqual({ thread: null, name: 'named-session' });
    expect(resumeArgs(`resume "my session" "look at ${id}"`)).toEqual({ thread: null, name: 'my session' });
    // A quoted option value with a space is one value.
    expect(resumeArgs(`--cd "C:/Work Tree" resume ${id}`)).toEqual({ thread: id, name: null });
    expect(resumeArgs(`-C "C:/Work Tree" resume --last`)).toEqual({ thread: null, name: null });
    expect(resumeArgs('')).toBeNull();
    expect(resumeArgs('-m gpt-6.2-sol')).toBeNull();
    expect(resumeArgs('exec resume')).toBeNull(); // another subcommand
    expect(resumeArgs('"please resume the work"')).toBeNull(); // a prompt
    expect(resumeArgs('-m resume')).toBeNull(); // an option's value, not the subcommand
  });

  it('takes the one window opened shortly before the server, when it is a resume; another window near it makes it ambiguous', () => {
    const t0 = Date.UTC(2026, 10, 20, 15, 5, 16);
    const w = (secsBefore: number, args: string, pid = 1) => ({ pid, started: t0 - secsBefore * 1000, args });
    // Live: the picker window 3 s before the server.
    expect(resumeWindowSignal([w(3, 'resume')], t0)).toEqual({ thread: null, name: null, at: t0 - 3000 });
    // A picker browsed for a minute still counts; past the limit it doesn't.
    expect(resumeWindowSignal([w(60, 'resume')], t0)).toMatchObject({ thread: null });
    expect(resumeWindowSignal([w(RESUME_WINDOW_MS / 1000 + 1, 'resume')], t0)).toBeNull();
    // Another window in the span, before or just after: either could be the one (astra's review of 076e726, 1).
    expect(resumeWindowSignal([w(30, 'resume', 1), w(2, '', 2)], t0)).toBeNull();
    expect(resumeWindowSignal([w(1, '', 1), w(-1, 'resume', 2)], t0)).toBeNull(); // a launch, then a picker after the server
    expect(resumeWindowSignal([w(-1, 'resume')], t0)).toBeNull(); // opened after the server: not its window
    // `ps` rounds elapsed time to the second, so a window opened just before the server can
    // read as up to a second after it; dated no later than the server (CI on Ubuntu, Nov 21).
    expect(resumeWindowSignal([{ ...w(-0.6, 'resume'), precision: 1000 }], t0)).toEqual({ thread: null, name: null, at: t0 });
    expect(resumeWindowSignal([{ ...w(-1.5, 'resume'), precision: 1000 }], t0)).toBeNull();
    // Long before the span, or well after the server: not in question.
    expect(resumeWindowSignal([w(30, 'resume', 1), w(-20, '', 2), w(600, '', 3)], t0)).toMatchObject({ thread: null });
    expect(resumeWindowSignal(null, t0)).toBeNull();
    expect(resumeWindowSignal([{ pid: 1, started: t0 - 1000 }], t0)).toBeNull(); // no command line read
  });

  it('discovery adopts the one thread loaded here as resumed, and fails closed beside another', async () => {
    const t0 = Date.UTC(2026, 10, 20, 15, 5, 16);
    const hex = (ms: number) => ms.toString(16).padStart(12, '0');
    const id = (ms: number, n: number) => `${hex(ms).slice(0, 8)}-${hex(ms).slice(8)}-7000-8000-00000000000${n}`;
    const thread = (tid: string): CodexThread => ({ id: tid, model: 'gpt-6.2-sol', cwd: 'F:/project', status: { type: 'idle' }, parentThreadId: null });
    const source = (threads: CodexThread[]) => ({ listLoaded: async () => threads.map((t) => t.id), readThread: async (x: string) => threads.find((t) => t.id === x)! });
    const resumed = thread(id(t0 - 13 * 60_000, 1)); // made 13 minutes ago, resumed now
    const signal = resumeWindowSignal([{ pid: 1, started: t0 - 3000, args: 'resume' }], t0)!;
    const at = (t: CodexThread) => (signal.thread === null || signal.thread === t.id ? signal.at : null);
    // Without the window's word, nothing marks it resumed: the miss the user hit.
    expect((await discover(source([resumed]), 'F:/project', t0)).thread).toBeNull();
    expect((await discover(source([resumed]), 'F:/project', t0, undefined, undefined, at)).thread?.id).toBe(resumed.id);
    // Another thread left loaded here: the picker's choice can't be told, so nothing.
    const left = thread(id(t0 - 40 * 60_000, 2));
    expect((await discover(source([resumed, left]), 'F:/project', t0, undefined, undefined, at)).thread).toBeNull();
    // `resume <id>` names it.
    const named = (t: CodexThread) => (t.id === resumed.id ? t0 : null);
    expect((await discover(source([resumed]), 'F:/project', t0, undefined, undefined, named)).thread?.id).toBe(resumed.id);
    // A subagent made just before this server is newer than the window's resume: the
    // server is the child's, not the parent's (astra's review of 076e726, 2).
    const child: CodexThread = { ...thread(id(t0 - 200, 3)), parentThreadId: resumed.id };
    expect(await discover(source([resumed, child]), 'F:/project', t0, undefined, undefined, at)).toEqual({ thread: null, subagent: true });
    // A picker opened a minute ago, counted near at the 15 s edge: a child made at that edge is
    // still newer, by when the window really opened (astra's verification of 6e14aa2, 1).
    const picker = (t: CodexThread) => (t.id === resumed.id ? { at: t0 - 14_999, opened: t0 - 60_000 } : null);
    for (const age of [14_998, 14_999, 15_000]) {
      const edge: CodexThread = { ...thread(id(t0 - age, 4)), parentThreadId: resumed.id };
      expect(await discover(source([resumed, edge]), 'F:/project', t0, undefined, undefined, picker), `child ${age} ms old`).toEqual({ thread: null, subagent: true });
    }
    // With no child, the picker's resume is still found.
    expect((await discover(source([resumed]), 'F:/project', t0, undefined, undefined, picker)).thread?.id).toBe(resumed.id);
  });
});

describe('standby: Codex open without a thread (after /new, /clear or a resume)', () => {
  const codexPid = 4242; // the codex.exe both the MCP server and the hooks run under
  const dead = 2 ** 22 + 13;

  it('shows the open harness until a session joins under its Codex process', () => {
    const { open } = setup();
    const b = open();
    try {
      b.setStandby(process.pid, { harness: 'codex', harnessPid: codexPid, cwd: b.room.root, since: Date.now() });
      expect(b.standby()).toMatchObject([{ harness: 'codex', mcpPid: process.pid, harnessPid: codexPid }]);
      expect(formatWho(b, b.who())).toMatch(/Codex open since \d+s ago, waiting for its first prompt/);
      // The first prompt's hook registers the new thread under the same Codex process.
      b.registerSession({ sessionId: 'th-new', harness: 'codex', model: 'gpt-6-astra', harnessPid: codexPid, state: 'working' });
      expect(b.standby()).toEqual([]);
      expect(formatWho(b, b.who())).not.toContain('Codex open');
    } finally {
      b.close();
    }
  });

  it('drops the entry of an MCP server that exited', () => {
    const { open } = setup();
    const b = open();
    try {
      b.setStandby(dead, { harness: 'codex', harnessPid: codexPid, cwd: b.room.root, since: Date.now() });
      expect(b.standby()).toEqual([]);
      expect(b.getMeta(`standby:${dead}`)).toBeNull();
    } finally {
      b.close();
    }
  });

  /** Backdates a standby entry, as if its server started `ms` ago. */
  function backdate(b: Board, mcpPid: number, ms: number) {
    const key = `standby:${mcpPid}`;
    b.setMeta(key, JSON.stringify({ ...JSON.parse(b.getMeta(key)!), since: Date.now() - ms }));
  }

  it('lets the waiting MCP server find the session the hook registered, but nobody else', () => {
    const { open } = setup();
    const b = open();
    try {
      b.setStandby(process.pid, { harness: 'codex', harnessPid: codexPid, cwd: b.room.root, since: Date.now() });
      backdate(b, process.pid, 1000);
      b.registerSession({ sessionId: 'th-new', harness: 'codex', model: 'gpt-6-astra', harnessPid: codexPid, state: 'working' });
      expect(b.sessionJoinedFor(process.pid)?.session_id).toBe('th-new');
      // A server started after the session (a subagent thread's) must not take it.
      backdate(b, process.pid, -1000);
      expect(b.sessionJoinedFor(process.pid)).toBeNull();
      backdate(b, process.pid, 1000);
      // Nor may anyone take a session another live MCP server serves.
      b.linkMcp('th-new', process.ppid);
      expect(b.sessionJoinedFor(process.pid)).toBeNull();
    } finally {
      b.close();
    }
  });

  it('a first prompt that lands before the standby entry is written still links (web review R1 repro)', () => {
    const { open } = setup();
    const b = open();
    try {
      const serverStart = Date.now() - 1000;
      // The hook registers the thread while the server is still in discovery...
      b.registerSession({ sessionId: 'th-new', harness: 'codex', model: 'gpt-6-astra', harnessPid: codexPid, state: 'working' });
      b.db.prepare('UPDATE sessions SET started = ?').run(serverStart + 500);
      // ...and only then does the server record standby, stamped with its own start.
      b.setStandby(process.pid, { harness: 'codex', harnessPid: codexPid, cwd: b.room.root, since: serverStart });
      expect(b.sessionJoinedFor(process.pid)?.session_id).toBe('th-new');
      expect(b.standby()).toEqual([]);
    } finally {
      b.close();
    }
  });

  it('two windows waiting under the shared daemon pid stay apart (web review #3 repro)', () => {
    const { open } = setup();
    const b = open();
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    const third = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    try {
      // One Codex window joined and is linked; another is open with no thread yet.
      b.registerSession({ sessionId: 'th-joined', harness: 'codex', model: 'gpt-6-astra', harnessPid: codexPid, mcpPid: other.pid!, state: 'idle' });
      b.setStandby(process.pid, { harness: 'codex', harnessPid: codexPid, cwd: b.room.root, since: Date.now() });
      expect(b.standby().map((s) => s.mcpPid)).toEqual([process.pid]);
      // Two windows waiting: a new session can't be attributed to either one.
      b.setStandby(third.pid!, { harness: 'codex', harnessPid: codexPid, cwd: b.room.root, since: Date.now() });
      backdate(b, process.pid, 1000);
      backdate(b, third.pid!, 1000);
      b.registerSession({ sessionId: 'th-new', harness: 'codex', model: 'gpt-6.1-sol', harnessPid: codexPid, state: 'working' });
      expect(b.sessionJoinedFor(process.pid)).toBeNull();
      expect(b.sessionJoinedFor(third.pid!)).toBeNull();
      expect(b.standby()).toHaveLength(2);
      // Exact tool-call metadata links one; the other is then the only one waiting.
      b.linkMcp('th-new', third.pid!);
      expect(b.standby().map((s) => s.mcpPid)).toEqual([process.pid]);
    } finally {
      other.kill();
      third.kill();
      b.close();
    }
  });

  it("a subagent's server isn't shown as a window waiting, but still counts when telling waiting servers apart (sol's verification of b90b06b, V1)", () => {
    const { open } = setup();
    const b = open();
    const third = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    try {
      b.setStandby(process.pid, { harness: 'codex', harnessPid: codexPid, cwd: b.room.root, since: Date.now() });
      b.setStandby(third.pid!, { harness: 'codex', harnessPid: codexPid, cwd: b.room.root, since: Date.now(), subagent: true });
      expect(b.standby().map((s) => s.mcpPid)).toEqual([process.pid]);
      backdate(b, process.pid, 1000);
      backdate(b, third.pid!, 1000);
      b.registerSession({ sessionId: 'th-new', harness: 'codex', model: 'gpt-6-astra', harnessPid: codexPid, state: 'working' });
      // The guess may be wrong: the new session could be either one's.
      expect(b.sessionJoinedFor(process.pid)).toBeNull();
      // A later discovery that guesses otherwise shows it again.
      b.setStandby(third.pid!, { harness: 'codex', harnessPid: codexPid, cwd: b.room.root, since: Date.now() - 1000 });
      expect(b.standby().map((s) => s.mcpPid).sort()).toEqual([process.pid, third.pid!].sort());
    } finally {
      third.kill();
      b.close();
    }
  });

  it('a resumed thread whose old MCP server died is found by the waiting one (web review #2 repro)', () => {
    const { open } = setup();
    const b = open();
    try {
      b.registerSession({ sessionId: 'th-old', harness: 'codex', model: 'gpt-6-astra', harnessPid: codexPid, mcpPid: dead, state: 'idle' });
      b.setSessionState('th-old', 'offline');
      b.db.prepare('UPDATE sessions SET started = 0').run();
      b.setStandby(process.pid, { harness: 'codex', harnessPid: codexPid, cwd: b.room.root, since: Date.now() });
      backdate(b, process.pid, 1000);
      // What the Codex hook does when the resumed thread's first prompt arrives.
      b.restartSession('th-old', codexPid);
      b.setSessionState('th-old', 'working');
      expect(b.session('th-old')!.mcp_pid).toBeNull();
      expect(b.isLive(b.session('th-old')!)).toBe(true);
      expect(b.sessionJoinedFor(process.pid)?.session_id).toBe('th-old');
    } finally {
      b.close();
    }
  });

  it('the Codex hook restarts a resumed thread, clearing its dead MCP link', () => {
    const { dir, env, open, start } = setup();
    start('th-old');
    const b = open();
    try {
      b.linkMcp('th-old', dead); // its MCP server died without SessionEnd
      b.db.prepare('UPDATE sessions SET started = 0').run();
      const serverStart = Date.now() - 1000;
      promptSubmit({ session_id: 'th-old', cwd: dir, model: 'gpt-6-astra', prompt: 'carry on' }, env);
      const s = b.session('th-old')!;
      expect(s).toMatchObject({ state: 'working', mcp_pid: null });
      expect(s.started).toBeGreaterThanOrEqual(serverStart);
      expect(b.isLive(s)).toBe(true);
    } finally {
      b.close();
    }
  });
});

describe('review fixes', () => {
  it('a resumed Claude session with a dead MCP pid is live and relinkable (review #3 repro)', () => {
    const { open } = setup();
    const b = open();
    try {
      const dead = 2 ** 22 + 11;
      b.registerSession({ sessionId: 'c1', harness: 'claude-code', model: 'claude-opus-5-5', harnessPid: process.pid, mcpPid: dead, state: 'idle' });
      expect(b.liveSessions().map((x) => x.session_id)).toEqual(['c1']); // the harness is alive
      b.registerSession({ sessionId: 'c1', harness: 'claude-code', model: 'claude-opus-5-5', harnessPid: process.pid, state: 'idle' });
      expect(b.session('c1')!.mcp_pid).toBeNull(); // dead link cleared on refresh
      expect(b.sessionForHarnessPids('claude-code', [process.pid])!.session_id).toBe('c1');
    } finally {
      b.close();
    }
  });

  it('switching into a handle that already has unread mentions keeps them readable (review #4 repro)', () => {
    const { open, start } = setup();
    start('th-1'); // astra
    const b = open();
    try {
      b.post({ author: 'user', body: '@sol waiting for you' });
      b.read('astra');
      b.setSessionModel('th-1', 'gpt-6.1-sol');
      const r = b.read('sol');
      expect(r.messages.map((m) => m.body)).toContain('@sol waiting for you');
      expect(b.mentionsPending('sol')).toBe(0);
      expect(b.claimWakes('sol', 'test')).toEqual([]);
    } finally {
      b.close();
    }
  });

  it('renaming a handle moves live sessions and their inbox and retires the old name (review #5 repro)', () => {
    const { open, start } = setup();
    start('th-1');
    const b = open();
    try {
      b.post({ author: 'user', body: '@astra before the rename' });
      expect(b.renameModelHandle('gpt-6-astra', 'star')).toEqual({ from: 'astra', to: 'star' });
      expect(b.session('th-1')!.handle).toBe('star');
      expect(b.mentionsPending('star')).toBe(1);
      expect(b.handle('astra')).toBeNull();
      expect(() => b.post({ author: 'user', body: '@astra hello?' })).toThrow(/Unknown handle @astra/);
      expect(b.post({ author: 'user', body: '@star hello' }).targets[0].online).toBe(true);
      expect(b.setSessionModel('th-1', 'gpt-6-astra')).toEqual({ handle: 'star', previous: null });
    } finally {
      b.close();
    }
  });

  it('refuses to rename a model onto a handle another model holds (review R2 repro)', () => {
    const { open } = setup();
    const b = open();
    try {
      b.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      b.registerSession({ sessionId: 'b', harness: 'codex', model: 'gpt-6.1-sol', mcpPid: process.pid, state: 'idle' });
      expect(() => b.renameModelHandle('gpt-6-astra', 'sol')).toThrow(/@sol is already taken by gpt-6.1-sol/);
      expect(b.session('a')!.handle).toBe('astra');
      expect(b.handleMap.read()['gpt-6-astra']).toBe('astra');
      expect(() => b.renameModelHandle('gpt-6-astra', 'Astra')).not.toThrow(); // its own handle is fine
    } finally {
      b.close();
    }
  });

  it('refuses to rename onto a numbered handle of the same model (review R2 follow-up repro)', () => {
    const { open } = setup();
    const b = open();
    try {
      b.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      b.registerSession({ sessionId: 'b', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      expect(b.session('b')!.handle).toBe('astra-2');
      expect(() => b.renameModelHandle('gpt-6-astra', 'astra-2')).toThrow(/@astra-2 is already taken/);
      expect([b.session('a')!.handle, b.session('b')!.handle]).toEqual(['astra', 'astra-2']);
    } finally {
      b.close();
    }
  });

  it('a mention in an archived channel can still be read and acknowledged (review #6 repro)', () => {
    const { open } = setup();
    const b = open();
    try {
      b.createChannel('auth');
      b.post({ author: 'user', body: '@opus auth question', channel: 'auth' });
      b.archiveChannel('auth');
      expect(b.read('opus').messages.map((m) => m.body)).toEqual(['@opus auth question']);
      expect(b.mentionsPending('opus')).toBe(0);
      b.post({ author: 'user', body: 'more', channel: 'general' });
      expect(b.read('opus', { channel: 'auth' }).messages).toEqual([]);
    } finally {
      b.close();
    }
  });
});

describe('instruction block and skill', () => {
  it('adds the managed block once, keeps the rest of the file, and replaces it on rerun', () => {
    const root = tempDir();
    const path = join(root, 'AGENTS.md');
    writeFileSync(path, '# My rules\n\nBe nice.\n');
    upsertBlock(path);
    upsertBlock(path, INSTRUCTION_BLOCK.replace('Keep posts short', 'Keep posts VERY short'));
    const text = readFileSync(path, 'utf8');
    expect(text.startsWith('# My rules\n\nBe nice.\n\n<!-- agent-board:begin -->')).toBe(true);
    expect(text.match(/agent-board:begin/g)).toHaveLength(1);
    expect(text).toContain('Keep posts VERY short');
  });

  it('init installs the skill for both harnesses and the block in CLAUDE.md and AGENTS.md', () => {
    const root = tempDir();
    installClaude(root, join(root, 'cli', 'index.ts'));
    installCodex(root, join(root, 'cli', 'index.ts'));
    for (const p of ['.claude/skills/agent-board/SKILL.md', '.agents/skills/agent-board/SKILL.md']) {
      // \r?: a Windows checkout with core.autocrlf gives the skill CRLF line endings.
      expect(readFileSync(join(root, p), 'utf8')).toMatch(/^---\r?\nname: agent-board\r?\ndescription: /);
    }
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toContain("you don't need the user to confirm it first");
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain('<!-- agent-board:end -->');
  });
});

describe('prompt hooks and the loop breaker', () => {
  it('a typed prompt resets the breaker; a board wake delivered as a prompt does not', () => {
    const { dir, env, open, start } = setup();
    start('th-1');
    const b = open();
    b.post({ author: 'opus', body: '@astra x' });
    const before = b.getMeta('human_prompt_after');
    b.close();
    promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', prompt: '[board] @astra: opus mentioned you…' }, env);
    const mid = open();
    expect(mid.getMeta('human_prompt_after')).toBe(before);
    mid.close();
    promptSubmit({ session_id: 'th-1', cwd: dir, model: 'gpt-6-astra', prompt: 'please review the parser' }, env);
    const after = open();
    expect(after.getMeta('human_prompt_after')).toBe('1');
    after.close();
  });
});

describe('Codex client, a codex.bat in the working directory (opus review)', () => {
  it.skipIf(process.platform !== 'win32')('is never run in place of Codex', () => {
    const dir = tempDir();
    // Inert: it only writes a marker file next to itself.
    writeFileSync(join(dir, 'codex.bat'), '@echo off\r\necho planted> "%~dp0PLANTED-RAN.txt"\r\n');
    const client = new URL('../src/adapters/codex-client.ts', import.meta.url).href;
    const script = `const { CodexClient } = await import(${JSON.stringify(client)});
      const c = new CodexClient('codex', { upgradeTimeoutMs: 3000 });
      try { await c.connect(); } catch {}
      c.close();
      console.log('tried');`;
    // Vitest's own variables (NODE_OPTIONS, VITEST_*) would break the child's import.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(NODE_OPTIONS|VITEST|NoDefaultCurrentDirectoryInExePath$)/i.test(k)));
    env.PATH = 'C:\\Windows\\System32';
    const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { cwd: dir, env, timeout: 20_000, encoding: 'utf8' });
    expect(r.stdout, r.stderr).toContain('tried');
    expect(existsSync(join(dir, 'PLANTED-RAN.txt'))).toBe(false);
  });
});

describe('Codex client cleanup (review #8)', () => {
  it('kills the proxy when initialization fails, so retries do not leak processes', async () => {
    const dir = tempDir();
    const pidFile = join(dir, 'proxy.pid');
    const fake = fileURLToPath(new URL('./fixtures/fake-codex-proxy.mjs', import.meta.url));
    const prev = { bin: process.env.BOARD_CODEX_BIN, pid: process.env.FAKE_PROXY_PIDFILE };
    process.env.BOARD_CODEX_BIN = `"${process.execPath}" "${fake}"`;
    process.env.FAKE_PROXY_PIDFILE = pidFile;
    const api = new DaemonCodexApi();
    try {
      await expect(api.readThread('t')).rejects.toThrow(/daemon rejected initialize/);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await until(() => !pidAlive(pid), 5000);
    } finally {
      api.close();
      process.env.BOARD_CODEX_BIN = prev.bin;
      process.env.FAKE_PROXY_PIDFILE = prev.pid;
      if (prev.bin === undefined) delete process.env.BOARD_CODEX_BIN;
      if (prev.pid === undefined) delete process.env.FAKE_PROXY_PIDFILE;
    }
  }, 20_000);
});
