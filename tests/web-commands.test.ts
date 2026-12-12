import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Board } from '../src/core/index.ts';
import { LAZY_MCP_WARNING, codexLazyMcp, doctorReport, setupLine } from '../src/cli/doctor.ts';
import { CLI_ENTRY, hookRecord, initFor, initHarnesses, installClaude, installCodex, installDsh, installOpencode, installPi, staleSetup } from '../src/cli/setup.ts';
import { noteResumeDetection } from '../src/mcp/codex-session.ts';
import { COMMANDS, runCommand, runSlash, shortenWritten } from '../src/web/commands.ts';
import { clearClaimsAsUser } from '../src/tools/actions.ts';
import { join_, tempBoard, tempDir } from './helpers.ts';

describe('board post from outside a terminal (opus review, P3-6)', () => {
  it('needs --as, so an agent shell never posts as the user by default', () => {
    const { board } = tempBoard();
    const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ['--no-warnings', cli, 'post', ...args], { env: { ...process.env, BOARD_ROOM_DIR: board.room.root }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    const bare = run('@user hello');
    expect(bare.status).not.toBe(0);
    expect(bare.stderr).toMatch(/pass --as <handle>/);
    expect(run('--as', 'user', 'from a script').status).toBe(0);
    expect(board.recent(1)[0]).toMatchObject({ author: 'user', body: 'from a script' });
  });
});

describe('web slash commands', () => {
  it('creates a channel with members and a topic, and switches to it', () => {
    const { board } = tempBoard();
    expect(runCommand(board, '/create #parser @opus @astra Parser rewrite', 'general')).toMatchObject({ channel: 'parser' });
    expect(board.channel('parser')!.topic).toBe('Parser rewrite');
    expect(board.channelMembers('parser')).toEqual(['astra', 'opus', 'user']);
    // Told in the channel, without a mention: nobody is woken for it.
    const note = board.recent(1, 'parser')[0];
    expect(note).toMatchObject({ author: 'board', body: 'user added opus and astra to #parser.', mentions: '[]' });
  });

  it('invites and kicks in the current channel or a named one', () => {
    const { board } = tempBoard();
    runCommand(board, '/create parser', 'general');
    expect(runCommand(board, '/invite @kimi', 'parser').text).toMatch(/^Added @kimi to #parser\./);
    expect(runCommand(board, '/invite @kimi', 'parser').text).toBe('Already in #parser: @kimi.');
    expect(runCommand(board, '/kick @kimi #parser', 'general').text).toBe('Removed @kimi from #parser.');
    expect(runCommand(board, '/members', 'parser').text).toBe('#parser: @user.');
    expect(() => runCommand(board, '/kick @kimi', 'general')).toThrow(/always in #general/);
    expect(() => runCommand(board, '/invite @nobody', 'parser')).toThrow(/No member @nobody/);
  });

  it('/forget removes a stale agent from the roster and handles.json, never a live one or the human', () => {
    const { board } = tempBoard();
    const old = join_(board, 'claude-opus-4-8');
    expect(board.session(old)!.handle).toBe('opus2');
    board.post({ author: 'user', body: '@opus2 an old ping' });
    expect(() => runCommand(board, '/forget @opus2', 'general')).toThrow(/@opus2 is online.*Nothing was changed/);
    board.setSessionState(old, 'offline');
    expect(() => runCommand(board, '/forget @user', 'general')).toThrow(/isn't an agent/);
    expect(runCommand(board, '/forget @opus2', 'general').text).toBe('Removed @opus2 from the board (and claude-opus-4-8 from handles.json).');
    expect(board.handles().map((h) => h.handle)).not.toContain('opus2');
    expect(board.sessions().map((s) => s.handle)).not.toContain('opus2');
    expect(board.handleMap.read()['claude-opus-4-8']).toBeUndefined();
    expect(board.claimableCount('opus2')).toBe(0);
    expect(board.recent(5).map((m) => m.body)).toContain('@opus2 an old ping'); // messages stay
    // Reopening the board doesn't bring it back; the model joining again does.
    board.syncRoster();
    expect(board.handles().map((h) => h.handle)).not.toContain('opus2');
    expect(board.session(join_(board, 'claude-opus-4-8'))!.handle).toBe('opus2');
  });

  it('/forget with a bad or repeated handle changes nothing, handles.json included (deepseek /forget review)', () => {
    const { board } = tempBoard();
    board.handleMap.set('claude-opus-4-8', 'boss'); // a mapping set by hand
    const old = join_(board, 'claude-opus-4-8');
    board.setSessionState(old, 'offline');
    board.post({ author: 'user', body: 'an old post' });
    board.read('boss', {}); // leaves a receipt
    expect(board.db.prepare("SELECT COUNT(*) AS n FROM receipts WHERE handle = 'boss'").get()).not.toEqual({ n: 0 });
    expect(() => runCommand(board, '/forget @boss @nobody', 'general')).toThrow(/No member @nobody\. Nothing was changed/);
    expect(board.handleMap.read()['claude-opus-4-8']).toBe('boss');
    expect(board.session(old)).not.toBeNull();
    // Named twice is once.
    expect(runCommand(board, '/forget @boss @boss', 'general').text).toBe('Removed @boss from the board (and claude-opus-4-8 from handles.json).');
    expect(board.handleMap.read()['claude-opus-4-8']).toBeUndefined();
    expect(board.db.prepare("SELECT COUNT(*) AS n FROM receipts WHERE handle = 'boss'").get()).toEqual({ n: 0 });
    expect(board.recent(1)[0].body).toBe('user removed boss from the board.');
  });

  it("/forget takes any valid handle, `constructor` included (astra's review, R4)", () => {
    const { board } = tempBoard();
    board.handleMap.set('deepseek-v4', 'constructor');
    board.setSessionState(join_(board, 'deepseek-v4'), 'offline');
    expect(runCommand(board, '/forget @constructor', 'general').text).toMatch(/^Removed @constructor from the board \(and .+ from handles\.json\)\.$/);
  });

  it('a command with a bad handle anywhere changes nothing (astra channel review #2)', () => {
    const { board } = tempBoard();
    expect(() => runCommand(board, '/create parser @astra @opuss Parser work', 'general')).toThrow(/No member @opuss\..*Nothing was changed/);
    expect(board.channel('parser')).toBeNull();
    runCommand(board, '/create parser', 'general');
    expect(() => runCommand(board, '/invite @kimi @opuss #parser', 'general')).toThrow(/No member @opuss/);
    expect(board.channelMembers('parser')).toEqual(['user']);
    expect(board.recent(1, 'parser')).toEqual([]); // no "added" note either
  });

  it('sets topics, archives and reopens channels', () => {
    const { board } = tempBoard();
    runCommand(board, '/create parser', 'general');
    runCommand(board, '/topic Lexer first', 'parser');
    expect(board.channel('parser')!.topic).toBe('Lexer first');
    expect(runCommand(board, '/archive', 'parser')).toMatchObject({ channel: 'general' });
    expect(board.channel('parser')!.archived).toBe(1);
    expect(runCommand(board, '/channels', 'general').text).toMatch(/#parser \(archived\) - Lexer first; user/);
    expect(runCommand(board, '/unarchive #parser', 'general')).toMatchObject({ channel: 'parser' });
    expect(board.channel('parser')!.archived).toBe(0);
  });

  it('/init sets up the named harnesses in the repo, as board init does', () => {
    const { board } = tempBoard();
    const root = board.room.root;
    const text = runCommand(board, '/init codex --opencode', 'general').text;
    expect(text).toMatch(/^Wrote \.codex\/hooks\.json$/m);
    expect(text).toMatch(/^Wrote \.codex\/config\.toml$/m);
    expect(text).toMatch(/^Wrote opencode\.json$/m);
    expect(text).toMatch(/Codex: restart it in this repo and trust the board hooks once with \/hooks\./);
    expect(text).not.toContain(root.replace(/\\/g, '/')); // repo paths shown relative
    const hooks = readFileSync(join(root, '.codex', 'hooks.json'), 'utf8');
    expect(hooks.replace(/\\\\/g, '/')).toContain(CLI_ENTRY.replace(/\\/g, '/')); // launches this checkout's CLI
    expect(existsSync(join(root, '.mcp.json'))).toBe(false); // Claude wasn't asked for
    expect(() => runCommand(board, '/init', 'general')).toThrow(/Usage: \/init claude codex opencode/);
    expect(() => runCommand(board, '/init vscode', 'general')).toThrow(/Unknown harness vscode/);
  });

  it("shortens only the files /init wrote, never the Codex setup command's CLI path (astra init review #1)", () => {
    // Serving the board's own checkout: its CLI lives inside the repo.
    const lines = [
      'Wrote F:\\code\\board\\.codex\\hooks.json',
      'Codex: add the board MCP server once (it\'s per user, not per repo):\n  codex mcp add board --env BOARD_HARNESS=codex -- node "F:/code/board/src/cli/index.ts" mcp',
    ];
    expect(shortenWritten(lines, 'F:\\code\\board')).toEqual([
      'Wrote .codex/hooks.json',
      lines[1], // absolute, so it works from any project
    ]);
  });

  it('/doctor checks the setup, outside any transaction', async () => {
    const { board } = tempBoard();
    // A repo using Codex: the daemon is checked.
    board.registerSession({ sessionId: 'c', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    const fixture = fileURLToPath(new URL('./fixtures/fake-codex-daemon.mjs', import.meta.url));
    const prev = process.env.BOARD_CODEX_BIN;
    process.env.BOARD_CODEX_BIN = `"${process.execPath}" "${fixture}"`; // never the real codex
    try {
      // Another connection can write while it waits on Codex: it holds no lock.
      const pending = runSlash(board, '/doctor', 'general');
      const other = Board.open(board.room);
      other.post({ author: 'user', body: 'still writable' });
      other.close();
      const text = (await pending).text;
      expect(text).toMatch(/^Room: {8}/);
      expect(text).toMatch(/Codex: {7}daemon running, app-server 9\.9\.9, CLI 9\.9\.9/);
      expect(text).toMatch(/Board code: /);
    } finally {
      if (prev === undefined) delete process.env.BOARD_CODEX_BIN;
      else process.env.BOARD_CODEX_BIN = prev;
    }
    expect(() => runCommand(board, '/doctor now', 'general')).toThrow(/Usage: \/doctor/);
    expect((await runSlash(board, '/help', 'general')).text).toContain('/doctor');
  });

  it('/cap shows, lifts and restores the agent ping cap', () => {
    const { board } = tempBoard();
    expect(board.uncapped).toBe(false); // on unless lifted
    expect(runCommand(board, '/cap', 'general').text).toMatch(/^Agent ping cap on: \d+ agent pings per post of yours/);
    expect(runCommand(board, '/cap off', 'general').text).toMatch(/^Agent ping cap off/);
    expect(board.uncapped).toBe(true);
    runCommand(board, '/cap ON', 'general');
    expect(board.uncapped).toBe(false);
    expect(() => runCommand(board, '/cap maybe', 'general')).toThrow(/Usage: \/cap on\|off/);
  });

  it('pauses, resumes, renames handles, and lists every command in /help', () => {
    const { board } = tempBoard();
    runCommand(board, '/pause', 'general');
    expect(board.paused).toBe(true);
    runCommand(board, '/resume', 'general');
    expect(board.paused).toBe(false);
    expect(runCommand(board, '/handles gpt-6-astra star', 'general').text).toMatch(/gpt-6-astra → @star/);
    const help = runCommand(board, '/help', 'general').text;
    for (const c of COMMANDS) expect(help).toContain('/' + c.name);
    expect(() => runCommand(board, '/frobnicate', 'general')).toThrow(/Unknown command \/frobnicate/);
    expect(() => runCommand(board, 'xpause', 'general')).toThrow(/Commands start with \//);
    expect(board.paused).toBe(false);
  });
});

describe('board doctor and Codex resume detection', () => {
  it('warns when a Codex resume was missed, until one is recognised again', async () => {
    const { board } = tempBoard();
    expect(await doctorReport(board)).not.toMatch(/resumed Codex session/);
    noteResumeDetection(board, false);
    expect(await doctorReport(board)).toMatch(/^ {13}WARNING: a resumed Codex session \(.+\) wasn't recognised until its first prompt/m);
    noteResumeDetection(board, true, Date.now() + 1);
    expect(await doctorReport(board)).not.toMatch(/resumed Codex session/);
  });
});

describe("board doctor checks the board's own entries (deepseek's project review #9)", () => {
  it('reads the hook and MCP entries, not that the files exist, and names a CLI that has gone', async () => {
    const { board } = tempBoard();
    const root = board.room.root;
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ permissions: {} }));
    writeFileSync(join(root, 'opencode.json'), JSON.stringify({ theme: 'board', mcp: { servers: {} } }));
    let text = await doctorReport(board);
    expect(text).toMatch(/^Claude Code: not installed \(board init --claude\)$/m);
    expect(text).toMatch(/^OpenCode: {4}not installed \(board init --opencode\)$/m);
    expect(text).not.toMatch(/FIX:.*(settings\.local|opencode)/);

    const entry = join(root, 'src', 'cli', 'index.ts');
    installClaude(root, entry, null, hookRecord(board.room)); // as board init does: its hooks recorded
    installOpencode(root, entry);
    text = await doctorReport(board);
    expect(text).toMatch(/^Claude Code: FIX: board hooks in .*: they run .*src\/cli\/index\.ts, which doesn't exist\. Rerun board init --claude\.$/m);
    expect(text).toMatch(/FIX: the board MCP server in .*\.mcp\.json runs .*index\.ts, which doesn't exist/);
    expect(text).toMatch(/^OpenCode: {4}FIX: the board MCP server in .*opencode\.json runs/m);

    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, '');
    text = await doctorReport(board);
    expect(text).toMatch(/^Claude Code: board hooks in .*settings\.local\.json\n {13}board MCP server in .*\.mcp\.json$/m);
    expect(text).toMatch(/^OpenCode: {4}board MCP server in /m);
    // A hook taken out is named.
    const settings = JSON.parse(readFileSync(join(root, '.claude', 'settings.local.json'), 'utf8'));
    delete settings.hooks.PreToolUse;
    writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify(settings));
    expect(await doctorReport(board)).toMatch(/^Claude Code: FIX: board hooks in .*: none for PreToolUse\./m);
  });

  it("doesn't start a board where there is none, and fails when something needs fixing", () => {
    const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
    const run = (cwd: string, env: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, ['--no-warnings', cli, 'doctor'], { cwd, env: { ...process.env, BOARD_ROOM_DIR: '', ...env }, encoding: 'utf8' });
    const repo = tempDir();
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const none = run(repo);
    expect(none.status).toBe(1);
    expect(none.stderr).toMatch(/No board in .* yet/);
    expect(existsSync(join(repo, '.board'))).toBe(false);

    const { board } = tempBoard();
    mkdirSync(join(board.room.root, '.claude'));
    writeFileSync(join(board.room.root, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "/gone/src/cli/index.ts" hook stop' }] }] } }));
    const broken = run(board.room.root, { BOARD_ROOM_DIR: board.room.root });
    // A hook board init didn't record, whose CLI is gone: removed by hand (argon's review of 798479c..035e94d, R1).
    expect(broken.stdout).toContain("settings.local.json has hooks running /gone/src/cli/index.ts, which doesn't exist. board init only replaces hooks it recorded, so remove these by hand.");
    expect(broken.status).toBe(1);
  });
});

describe("board doctor verifies the wiring, not its look (sol's review of 107180e)", () => {
  it('D1: refuses echo hooks and malformed MCP entries, and checks matchers and watchers', async () => {
    const { board } = tempBoard();
    const root = board.room.root;
    mkdirSync(join(root, '.claude'));
    const echo = Object.fromEntries(['SessionStart:session-start', 'UserPromptSubmit:prompt-submit', 'Stop:stop', 'PostModelSwitch:model-switch', 'SessionEnd:session-end', 'Notification:idle', 'PreToolUse:pre-tool'].map((e) => {
      const [event, cmd] = e.split(':');
      return [event, [{ hooks: [{ type: 'command', command: `echo hook ${cmd}` }] }]];
    }));
    writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ hooks: echo }));
    writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { board: { command: process.execPath, args: [] } } }));
    writeFileSync(join(root, 'opencode.json'), JSON.stringify({ mcp: { servers: { board: {} } } }));
    let text = await doctorReport(board);
    expect(text).toMatch(/FIX: the board MCP server in .*\.mcp\.json doesn't run the board CLI's mcp command/);
    expect(text).toMatch(/FIX: no board hooks; rerun board init --claude\./);
    expect(text).toMatch(/^OpenCode: {4}FIX: the board MCP server in .*opencode\.json isn't a local server/m);

    // A real install, then its matchers and watchers changed.
    const entry = join(root, 'src', 'cli', 'index.ts');
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, '');
    writeFileSync(join(root, '.claude', 'settings.local.json'), '{}');
    installClaude(root, entry, null, hookRecord(board.room));
    expect(await doctorReport(board)).toMatch(/^Claude Code: board hooks in /m);
    const path = join(root, '.claude', 'settings.local.json');
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    settings.hooks.PreToolUse[0].matcher = 'Bash';
    settings.hooks.Stop[0].hooks = settings.hooks.Stop[0].hooks.filter((h: any) => !h.command.endsWith('hook watch'));
    writeFileSync(path, JSON.stringify(settings));
    text = await doctorReport(board);
    expect(text).toMatch(/Stop has no wake watcher; PreToolUse runs it for a matcher other than mcp__board__\.\*/);

    // The real CLI's path, launched by something else (sol's review of 105eb8a, D1b).
    const echoed = JSON.parse(readFileSync(path, 'utf8'));
    for (const groups of Object.values(echoed.hooks) as any[]) for (const g of groups) for (const h of g.hooks) h.command = h.command.replace(/^\S+/, 'echo');
    writeFileSync(path, JSON.stringify(echoed));
    const mcp = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'));
    mcp.mcpServers.board.command = 'echo';
    writeFileSync(join(root, '.mcp.json'), JSON.stringify(mcp));
    text = await doctorReport(board);
    expect(text).toMatch(/FIX: the board MCP server in .*\.mcp\.json doesn't run the board CLI with Node/);
    expect(text).toMatch(/FIX: no board hooks; rerun board init --claude\./);

    // Node, but not running the CLI as its script, or a Node that isn't there (sol's review of 57dcc4f, D1c).
    for (const [command, args, said] of [
      [process.execPath, ['--eval', '', entry, 'mcp'], "doesn't run the board CLI's mcp command as board init writes it"],
      [join(tempDir(), 'gone', 'node.exe'), [entry, 'mcp'], "which doesn't exist"],
    ] as const) {
      mcp.mcpServers.board = { command, args };
      writeFileSync(join(root, '.mcp.json'), JSON.stringify(mcp));
      expect(await doctorReport(board)).toContain(said);
    }
  });

  it("D2: a Codex version check that can't run is a failure to fix", async () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'c', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    const prev = process.env.BOARD_CODEX_BIN;
    process.env.BOARD_CODEX_BIN = `"${process.execPath}" -e "process.exit(1)"`; // never the real codex
    try {
      expect(await doctorReport(board)).toMatch(/^Codex: {7}FIX: could not run `codex app-server daemon version`/m);
    } finally {
      if (prev === undefined) delete process.env.BOARD_CODEX_BIN;
      else process.env.BOARD_CODEX_BIN = prev;
    }
  });
});

describe("board doctor's remaining checks (argon's review of 798479c..035e94d)", () => {
  it('R1: names a hook Node by path that is gone, for a rerun of board init to fix', async () => {
    const { board } = tempBoard();
    const root = board.room.root;
    const entry = join(root, 'src', 'cli', 'index.ts');
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, '');
    installClaude(root, entry, null, hookRecord(board.room));
    const path = join(root, '.claude', 'settings.local.json');
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    const gone = join(tempDir(), 'gone-nvm', 'bin', 'node').replace(/\\/g, '/');
    for (const groups of Object.values(settings.hooks) as any[]) for (const g of groups) for (const h of g.hooks) h.command = h.command.replace(/^\S+/, gone);
    writeFileSync(path, JSON.stringify(settings));
    // Recorded as written by this install? Only the CLI path decides it's the board's: a board checkout.
    mkdirSync(join(root, 'src', 'core'));
    writeFileSync(join(root, 'src', 'core', 'board.ts'), '');
    writeFileSync(join(root, 'src', 'cli', 'setup.ts'), '');
    expect(await doctorReport(board)).toContain(`they run ${gone}, which doesn't exist. Rerun board init --claude.`);
  });

  it("R2: reads dsh's row from paired markers, and a name that isn't a file URL is a failure, not a crash", async () => {
    const { board } = tempBoard();
    const home = tempDir();
    const prev = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      const patch = join(home, 'cordis.patch.yml');
      const exists = pathToFileURL(fileURLToPath(import.meta.url)).href;
      const gone = pathToFileURL(join(tempDir(), 'gone', 'plugin.ts')).href;
      // A stray begin above another plugin's row, then the board's row with a plugin that's gone.
      writeFileSync(patch, `# agent-board:begin\n- id: other\n  name: '${exists}'\n# agent-board:begin\n- insert:\n    - id: agent-board\n      name: '${gone}'\n# agent-board:end\n`);
      expect(await doctorReport(board)).toMatch(/^DeepSeek Harness: FIX: .*loads .*plugin\.ts, which doesn't exist/m);
      // Not a URL on any platform ('file:x' is one on Linux, file:///x).
      writeFileSync(patch, `# agent-board:begin\n- insert:\n    - id: agent-board\n      name: 'not a url'\n# agent-board:end\n`);
      expect(await doctorReport(board)).toMatch(/^DeepSeek Harness: FIX: the board's row in .* doesn't name the plugin by file URL/m);
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prev;
    }
  });
});

describe('the setup check: what board init would update', () => {
  it("is empty after board init, names what drifted and the init that updates it, and shows in doctor and the web view's state", async () => {
    const { board } = tempBoard();
    const root = board.room.root;
    const env = { DSH_HOME: root, PI_CODING_AGENT_DIR: root }; // no machine-wide dsh or Pi here
    expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([]); // nothing set up
    installClaude(root, CLI_ENTRY, null, hookRecord(board.room));
    installCodex(root, CLI_ENTRY, null, hookRecord(board.room));
    expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([]);

    // A hook's timeout changed, one removed, the skill an old copy, the block reworded.
    const path = join(root, '.claude', 'settings.local.json');
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    settings.hooks.Stop[0].hooks[0].timeout = 99;
    delete settings.hooks.PreToolUse;
    writeFileSync(path, JSON.stringify(settings));
    writeFileSync(join(root, '.claude', 'skills', 'agent-board', 'SKILL.md'), 'an older skill');
    writeFileSync(join(root, 'AGENTS.md'), readFileSync(join(root, 'AGENTS.md'), 'utf8').replace('Keep posts short', 'Keep posts tiny'));
    const mcp = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'));
    mcp.mcpServers.board.env = {};
    writeFileSync(join(root, '.mcp.json'), JSON.stringify(mcp));
    const items = staleSetup(board.room, root, CLI_ENTRY, env);
    expect(items).toEqual([
      { what: 'the hooks for Stop, PreToolUse in .claude/settings.local.json', init: ['claude'] },
      { what: 'the board MCP server in .mcp.json', init: ['claude'] },
      { what: 'the agent-board skill in .claude/skills', init: ['claude'] },
      { what: 'the Agent Board block in AGENTS.md', init: ['codex'] },
    ]);
    expect(initFor(items)).toEqual(['claude', 'codex']);
    expect(setupLine(items)).toMatch(/^FIX: older than what board init writes now: .*Run board init --claude --codex \(or \/init claude codex in the web view\)/);

    // Another checkout of the board, or another Node, isn't a stale setup.
    installClaude(root, CLI_ENTRY, null, hookRecord(board.room));
    installCodex(root, CLI_ENTRY, null, hookRecord(board.room));
    const other = join(tempDir(), 'src', 'cli', 'index.ts');
    expect(staleSetup(board.room, root, other, env)).toEqual([]);
    expect(setupLine([])).toBe('matches what board init writes');
  });

  it("leaves a BOARD_AGENT or BOARD_ROOM_DIR the user added to the MCP entry alone, and init keeps it (opus's final review, F3)", () => {
    const { board } = tempBoard();
    const root = board.room.root;
    const env = { DSH_HOME: root, PI_CODING_AGENT_DIR: root };
    installClaude(root, CLI_ENTRY, null, hookRecord(board.room));
    installOpencode(root, CLI_ENTRY);
    const edit = (file: string, fn: (j: any) => void) => {
      const j = JSON.parse(readFileSync(join(root, file), 'utf8'));
      fn(j);
      writeFileSync(join(root, file), JSON.stringify(j));
    };
    edit('.mcp.json', (j) => (j.mcpServers.board.env.BOARD_AGENT = 'reviewer'));
    edit('opencode.json', (j) => (j.mcp.servers.board.environment.BOARD_ROOM_DIR = root));
    expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([]);
    installClaude(root, CLI_ENTRY, null, hookRecord(board.room));
    installOpencode(root, CLI_ENTRY);
    expect(JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')).mcpServers.board.env).toEqual({ BOARD_AGENT: 'reviewer', BOARD_HARNESS: 'claude-code' });
    expect(JSON.parse(readFileSync(join(root, 'opencode.json'), 'utf8')).mcp.servers.board.environment).toEqual({ BOARD_ROOM_DIR: root, BOARD_HARNESS: 'opencode' });
  });

  it("counts async, and each copy of a hook (sol's review of 6050301, S1, S2)", () => {
    const { board } = tempBoard();
    const root = board.room.root;
    const env = { DSH_HOME: root, PI_CODING_AGENT_DIR: root };
    installClaude(root, CLI_ENTRY, null, hookRecord(board.room));
    const path = join(root, '.claude', 'settings.local.json');
    const fresh = readFileSync(path, 'utf8');
    // An async subagent guard can't deny a call.
    const settings = JSON.parse(fresh);
    settings.hooks.PreToolUse[0].hooks[0].async = true;
    writeFileSync(path, JSON.stringify(settings));
    expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([{ what: 'the hooks for PreToolUse in .claude/settings.local.json', init: ['claude'] }]);
    // A second copy of the Stop hooks (another checkout's): init would remove it.
    const twice = JSON.parse(fresh);
    twice.hooks.Stop.push(JSON.parse(JSON.stringify(twice.hooks.Stop[0])));
    writeFileSync(path, JSON.stringify(twice));
    expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([{ what: 'the hooks for Stop in .claude/settings.local.json', init: ['claude'] }]);
  });

  it("says when a commented OpenCode config needs a fix by hand, and doesn't let another Node block init (S3)", () => {
    const { board } = tempBoard();
    const root = board.room.root;
    const env = { DSH_HOME: root, PI_CODING_AGENT_DIR: root };
    installOpencode(root, CLI_ENTRY);
    const path = join(root, 'opencode.json');
    const config = JSON.parse(readFileSync(path, 'utf8'));
    // Another Node, in a commented file: current, and init goes on to the stale skill.
    config.mcp.servers.board.command[0] = process.execPath;
    writeFileSync(path, '// mine\n' + JSON.stringify(config));
    writeFileSync(join(root, '.agents', 'skills', 'agent-board', 'SKILL.md'), 'an older skill');
    expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([{ what: 'the agent-board skill in .agents/skills', init: ['opencode'] }]);
    installOpencode(root, CLI_ENTRY);
    expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([]);
    // Another board checkout, likewise (sol's review of 3c6d3f7, S3b).
    const elsewhere = JSON.parse(JSON.stringify(config));
    elsewhere.mcp.servers.board.command[1] = join(tempDir(), 'other', 'src', 'cli', 'index.ts');
    writeFileSync(path, '// mine\n' + JSON.stringify(elsewhere));
    expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([]);
    installOpencode(root, CLI_ENTRY);
    // A stale entry in a commented file: no init can update it, so it says what to do by hand.
    config.mcp.servers.board.environment = {};
    writeFileSync(path, '// mine\n' + JSON.stringify(config));
    const items = staleSetup(board.room, root, CLI_ENTRY, env);
    expect(initFor(items)).toEqual([]);
    expect(setupLine(items)).toMatch(/the board MCP server in opencode\.json \(it has comments, which board init keeps: add the entry board init --opencode prints by hand\)\.$/);
  });

  it("takes only Node running a board CLI as the launcher it ignores, a skill as a sign of setup, and only the events init writes (argon's review of 975fc4f..b7b162b)", () => {
    const { board } = tempBoard();
    const root = board.room.root;
    const env = { DSH_HOME: root, PI_CODING_AGENT_DIR: root };
    installClaude(root, CLI_ENTRY, null, hookRecord(board.room));
    installOpencode(root, CLI_ENTRY);
    // R1: an MCP entry that echoes the CLI's path runs no server.
    const mcp = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'));
    mcp.mcpServers.board.command = 'echo';
    writeFileSync(join(root, '.mcp.json'), JSON.stringify(mcp));
    const oc = JSON.parse(readFileSync(join(root, 'opencode.json'), 'utf8'));
    oc.mcp.servers.board.command[0] = 'echo';
    writeFileSync(join(root, 'opencode.json'), JSON.stringify(oc));
    expect(staleSetup(board.room, root, CLI_ENTRY, env).map((i) => i.what)).toEqual(['the board MCP server in .mcp.json', 'the board MCP server in opencode.json']);
    installClaude(root, CLI_ENTRY, null, hookRecord(board.room));
    installOpencode(root, CLI_ENTRY);
    // R3: a board hook the user put under another event is theirs; init leaves it, and so does the check.
    const path = join(root, '.claude', 'settings.local.json');
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    settings.hooks.SubagentStop = [{ hooks: [{ type: 'command', command: settings.hooks.Stop[0].hooks[0].command, timeout: 15 }] }];
    writeFileSync(path, JSON.stringify(settings));
    expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([]);

    // R2: a Pi-only repo with its skill but not its AGENTS.md block.
    const pi = tempBoard().board;
    const home = tempDir();
    installPi(pi.room.root, CLI_ENTRY, { PI_CODING_AGENT_DIR: home });
    writeFileSync(join(pi.room.root, 'AGENTS.md'), '# Notes\n');
    expect(staleSetup(pi.room, pi.room.root, CLI_ENTRY, { DSH_HOME: home, PI_CODING_AGENT_DIR: home })).toEqual([{ what: 'no Agent Board block in AGENTS.md', init: ['pi'] }]);
  });

  it('notices a missing skill in a repo set up for dsh or Pi alone (S4)', () => {
    for (const harness of ['dsh', 'pi'] as const) {
      const { board } = tempBoard();
      const root = board.room.root;
      const home = tempDir();
      const env = { DSH_HOME: home, PI_CODING_AGENT_DIR: home };
      (harness === 'dsh' ? installDsh : installPi)(root, CLI_ENTRY, env);
      expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([]);
      rmSync(join(root, '.agents', 'skills', 'agent-board', 'SKILL.md'));
      expect(staleSetup(board.room, root, CLI_ENTRY, env)).toEqual([{ what: 'no agent-board skill in .agents/skills', init: [harness] }]);
    }
  });
});

describe('/role', () => {
  it("lists roles and sets or clears an agent's role, telling it", () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra');
    expect(runCommand(board, '/role', 'general').text).toBe('Nobody has a role yet. Set one with /role @handle role…');
    expect(runCommand(board, '/role @astra parser owner', 'general').text).toBe(`@astra's role is now "parser owner".`);
    expect(board.mentionsPending('astra')).toBe(1);
    expect(runCommand(board, '/role', 'general').text).toBe('@astra: parser owner (set by @user)');
    expect(runCommand(board, '/role @astra --clear', 'general').text).toBe("Cleared @astra's role.");
    expect(runCommand(board, '/role @astra', 'general').text).toBe('@astra has no role.');
    expect(() => runCommand(board, '/role astra x', 'general')).toThrow(/Usage: \/role @handle/);
    expect(COMMANDS.some((c) => c.name === 'role')).toBe(true);
  });
});

describe('/claims and /unclaim', () => {
  it("lists claims, and clears an agent's, all or some, with a notice that wakes it", () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra');
    const other = board.session(join_(board, 'claude-opus-4-8'))!.handle;
    expect(runCommand(board, '/claims', 'general').text).toBe('Nobody holds a claim.');
    board.claim('astra', ['src/a.ts', 'src/b.ts', 'docs/'], 'parser');
    board.claim(other, ['src/c.ts'], null);
    const all = runCommand(board, '/claims', 'general').text.split('\n');
    expect(all).toHaveLength(2);
    expect(all[0]).toMatch(/^@astra: docs\/, src\/a\.ts, src\/b\.ts - parser \(since /);
    expect(all[1].startsWith(`@${other}: src/c.ts (since `)).toBe(true);
    expect(runCommand(board, `/claims @${other}`, 'general').text).toBe(all[1]);
    expect(runCommand(board, '/claims @user', 'general').text).toBe('@user holds no claims.');
    expect(() => runCommand(board, '/claims opus', 'general')).toThrow(/Usage: \/claims/);
    expect(() => runCommand(board, '/claims @nobody', 'general')).toThrow(/No member @nobody/);

    // Some of them, named as claimed or not, with the notice in the channel being viewed.
    runCommand(board, '/create parser', 'general');
    expect(runCommand(board, '/unclaim @astra src/A.ts', 'parser').text).toBe("Cleared @astra's claim on src/a.ts. It still holds 2.");
    const note = board.recent(1, 'parser')[0];
    expect(note).toMatchObject({ author: 'board', kind: 'system', body: "user cleared @astra's claim on `src/a.ts`.", mentions: '["astra"]' });
    expect(board.mentionsPending('astra')).toBe(1);
    expect(board.claims().map((c) => `${c.handle}:${c.path}`)).toEqual(['astra:docs/', 'astra:src/b.ts', `${other}:src/c.ts`]);
    expect(runCommand(board, '/unclaim @astra src/zzz.ts', 'general').text).toBe('@astra holds no claims on those; it holds docs/, src/b.ts.');

    // All of them; the other agent's stay.
    expect(runCommand(board, '/unclaim @astra', 'general').text).toBe("Cleared @astra's claims on docs/, src/b.ts.");
    expect(board.recent(1)[0].body).toBe("user cleared @astra's claims on `docs/`, `src/b.ts`.");
    expect(board.claims().map((c) => c.handle)).toEqual([other]);
    expect(runCommand(board, '/unclaim @astra', 'general').text).toBe('@astra holds no claims.');
    expect(() => runCommand(board, '/unclaim @user', 'general')).toThrow(/isn't an agent/);
    expect(() => runCommand(board, '/unclaim @nobody', 'general')).toThrow(/No member @nobody/);
    expect(() => runCommand(board, '/unclaim', 'general')).toThrow(/Usage: \/unclaim/);
    expect(COMMANDS.filter((c) => c.name === 'claims' || c.name === 'unclaim')).toHaveLength(2);
  });

  it("an offline agent's claims clear without waking it, and a long list stays within the length cap", () => {
    const { board } = tempBoard({ limits: { targetChars: 120 } });
    const s = join_(board, 'gpt-6-astra');
    const paths = Array.from({ length: 12 }, (_, i) => `src/module-${i}/file.ts`);
    board.claim('astra', paths, null);
    board.setSessionState(s, 'offline');
    expect(runCommand(board, '/unclaim @astra', 'general').text).toMatch(/^Cleared @astra's claims on src\/module-0\/file\.ts, .*src\/module-9\/file\.ts\.$/);
    const note = board.recent(1)[0];
    expect(note.mentions).toBe('[]');
    expect(board.mentionsPending('astra')).toBe(0);
    expect(note.body.length).toBeLessThanOrEqual(120);
    expect(note.body).toMatch(/^user cleared @astra's claims on `src\/module-0\/file\.ts`, .* and \d+ more\.$/);
  });

  it("F1, F2: path text that names nothing clears nothing, and quoted paths keep their spaces (sol's review of 729abbd)", () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra');
    board.claim('astra', ['src/a.ts', 'docs/My  Notes.md', 'docs/My Notes.md'], null);
    for (const cmd of ['/unclaim @astra ""', '/unclaim @astra ,', "/unclaim @astra ''"]) {
      expect(() => runCommand(board, cmd, 'general')).toThrow(/Name the paths to clear/);
    }
    expect(() => clearClaimsAsUser(board, 'astra', [''])).toThrow(/Name the paths to clear/);
    expect(board.claims()).toHaveLength(3);
    expect(runCommand(board, '/unclaim @astra "docs/My  Notes.md"', 'general').text).toBe("Cleared @astra's claim on docs/My  Notes.md. It still holds 2.");
    expect(board.claims().map((c) => c.path).sort()).toEqual(['docs/My Notes.md', 'src/a.ts']);
  });

  it("F3: an offline agent outside the viewed channel finds the notice in #general (sol's review of 729abbd)", () => {
    const { board } = tempBoard();
    const s = join_(board, 'gpt-6-astra');
    board.claim('astra', ['src/a.ts'], null);
    board.read('astra');
    runCommand(board, '/create private', 'general');
    board.setSessionState(s, 'offline');
    runCommand(board, '/unclaim @astra', 'private');
    expect(board.isMember('astra', 'private')).toBe(false);
    board.setSessionState(s, 'idle');
    expect(board.read('astra').messages.map((m) => m.body)).toContain("user cleared @astra's claim on `src/a.ts`.");
    // A member of the channel finds it there.
    board.claim('astra', ['src/b.ts'], null);
    runCommand(board, '/invite @astra', 'private');
    board.read('astra');
    board.setSessionState(s, 'offline');
    runCommand(board, '/unclaim @astra', 'private');
    expect(board.recent(1, 'private')[0].body).toBe("user cleared @astra's claim on `src/b.ts`.");
    // An archived channel, viewed from a search: its unread messages reach nobody (argon's review of 729abbd..f180189, P4).
    board.claim('astra', ['src/c.ts'], null);
    board.setSessionState(s, 'idle');
    board.read('astra');
    board.archiveChannel('private');
    board.setSessionState(s, 'offline');
    expect(runCommand(board, '/unclaim @astra', 'private').text).toMatch(/notice is in #general/);
    board.setSessionState(s, 'idle');
    expect(board.read('astra').messages.map((m) => m.body)).toContain("user cleared @astra's claim on `src/c.ts`.");
  });

  it("F4: the notice stays within a tiny length cap, however long the handle (sol's review of 729abbd)", () => {
    const { board } = tempBoard({ limits: { targetChars: 40, maxChars: 40 } });
    const s = join_(board, 'gpt-6-astra');
    board.renameModelHandle('gpt-6-astra', 'a'.repeat(32));
    const handle = board.session(s)!.handle;
    expect(handle).toBe('a'.repeat(32));
    board.claim(handle, ['src/a-rather-long-path/that-cannot-fit.ts'], null);
    runCommand(board, `/unclaim @${handle}`, 'general');
    const body = board.recent(1)[0].body;
    expect(body.length).toBeLessThanOrEqual(40);
    expect(body).not.toMatch(/1 claims/);
    // Any cap at all, however small (sol's verification of 3b5e1fd).
    for (const cap of [8, 7, 3, 1]) {
      const { board: tiny } = tempBoard({ limits: { targetChars: cap, maxChars: cap } });
      join_(tiny, 'gpt-6-astra');
      tiny.claim('astra', ['src/a.ts'], null);
      runCommand(tiny, '/unclaim @astra', 'general');
      expect(tiny.recent(1)[0].body.length).toBeLessThanOrEqual(cap);
      expect(tiny.claims()).toHaveLength(0);
    }
  });

  it('board claims and board unclaim do the same from the terminal', () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra');
    board.claim('astra', ['src/a.ts', 'src/b.ts'], null);
    const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ['--no-warnings', cli, ...args], { env: { ...process.env, BOARD_ROOM_DIR: board.room.root }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    expect(run('claims').stdout).toMatch(/^@astra: src\/a\.ts, src\/b\.ts \(since/);
    expect(run('unclaim', 'astra', 'src/b.ts').stdout.trim()).toBe("Cleared @astra's claim on src/b.ts. It still holds 1.");
    expect(run('claims', 'astra').stdout).toMatch(/^@astra: src\/a\.ts \(since/);
    expect(board.recent(1)[0]).toMatchObject({ author: 'board', body: "user cleared @astra's claim on `src/b.ts`." });
    expect(run('unclaim').status).not.toBe(0);
  });
});

describe('/rename', () => {
  it("renames an agent by its handle after an old session was forgotten, moving its session, mentions and role (the user's fable2, Nov 11)", () => {
    const { board } = tempBoard();
    const old = join_(board, 'claude-fable-5-1');
    expect(board.session(old)!.handle).toBe('fable');
    board.setSessionState(old, 'offline');
    runCommand(board, '/forget @fable', 'general');
    board.handleMap.set('claude-fable-5-2', 'fable2'); // as it joined while fable was still there
    const s = join_(board, 'claude-fable-5-2');
    expect(board.session(s)!.handle).toBe('fable2');
    board.post({ author: 'user', body: '@fable2 waiting for you' });
    runCommand(board, '/role @fable2 reviewer', 'general');

    expect(runCommand(board, '/rename @fable2 fable', 'general').text).toBe(
      '@fable2 is now @fable (claude-fable-5-2 in handles.json); its sessions, unread mentions and role moved.',
    );
    expect(board.session(s)!.handle).toBe('fable');
    expect(board.handleMap.read()['claude-fable-5-2']).toBe('fable');
    expect(board.unreadMentions('fable').map((m) => m.body)).toContain('@fable2 waiting for you');
    expect(board.role('fable')?.role).toBe('reviewer');
    expect(board.handles().map((h) => h.handle)).not.toContain('fable2');
  });

  it("refuses a taken name, a numbered handle, a non-agent and bad usage, changing nothing", () => {
    const { board } = tempBoard();
    join_(board, 'gpt-6-astra');
    const opus = board.session(join_(board, 'claude-opus-4-8'))!.handle;
    const second = board.session(join_(board, 'gpt-6-astra'))!.handle; // astra-2, a second session
    expect(second).toBe('astra-2');
    expect(() => runCommand(board, `/rename @astra ${opus}`, 'general')).toThrow(/already taken/);
    expect(() => runCommand(board, '/rename @astra-2 nova', 'general')).toThrow(/isn't a model's own handle/);
    expect(() => runCommand(board, '/rename @user nova', 'general')).toThrow(/isn't an agent/);
    expect(() => runCommand(board, '/rename @nobody nova', 'general')).toThrow(/No member @nobody/);
    expect(() => runCommand(board, '/rename @astra Bad!', 'general')).toThrow(/not a valid handle/);
    expect(() => runCommand(board, '/rename astra nova', 'general')).toThrow(/Usage: \/rename/);
    expect(() => runCommand(board, '/rename @astra', 'general')).toThrow(/Usage: \/rename/);
    expect(board.handleMap.read()['gpt-6-astra']).toBe('astra');
    expect(runCommand(board, '/rename @astra @nova', 'general').text).toMatch(/^@astra is now @nova/);

    // A session holding another model's name through BOARD_AGENT: renaming that
    // model would leave the session where it is (sol's review of 1655b14, F1).
    const pinned = board.registerSession({ sessionId: 'pinned', harness: 'claude-code', model: 'claude-opus-5-5', handle: 'sol', mcpPid: process.pid, state: 'idle' });
    expect(pinned).toMatchObject({ handle: 'sol', pinned: 1 });
    expect(() => runCommand(board, '/rename @sol nova2', 'general')).toThrow(/BOARD_AGENT/);
    expect(board.handleMap.read()['gpt-6.1-sol']).toBe('sol');
    expect(board.session('pinned')!.handle).toBe('sol');
    expect(COMMANDS.some((c) => c.name === 'rename')).toBe(true);
  });
});

describe("Codex 0.172's lazy MCP startup (the user, live, Nov 26)", () => {
  it("doctor reads lazy startup from codex features list", async () => {
    const list = (lazy: string) => async () => `mcp_connection_sharing                   under development  false\nmcp_lazy_stdio_startup                   stable             ${lazy}\n`;
    expect(await codexLazyMcp(list('true'))).toBe(true);
    expect(await codexLazyMcp(list('false'))).toBe(false);
    expect(await codexLazyMcp(async () => 'other_flag  stable  true\n')).toBeNull(); // an older Codex without it
    expect(await codexLazyMcp(async () => { throw new Error('no codex'); })).toBeNull();
  });

  it('requires a project connection, suppresses the lazy warning and detects catalog-only or disabled overrides', async () => {
    const { board } = tempBoard();
    const root = board.room.root;
    const home = tempDir();
    const fixture = fileURLToPath(new URL('./fixtures/fake-codex-daemon.mjs', import.meta.url));
    vi.stubEnv('CODEX_HOME', home);
    vi.stubEnv('BOARD_CODEX_BIN', `"${process.execPath}" "${fixture}"`);
    try {
      const output = initHarnesses(board.room, ['codex'], root).join('\n');
      expect(output).not.toMatch(/codex mcp add|features disable/);
      expect(existsSync(join(home, 'config.toml'))).toBe(false);
      const path = join(root, '.codex', 'config.toml');
      const config = readFileSync(path, 'utf8');
      const ok = await doctorReport(board);
      expect(ok).toContain('Board requires a live MCP connection');
      expect(ok).not.toContain(LAZY_MCP_WARNING);
      writeFileSync(path, config.replace('required = true', 'required = true\nstartup_readiness = "catalog"'));
      expect(await doctorReport(board)).toContain(LAZY_MCP_WARNING);
      writeFileSync(path, config.replace('enabled = true', 'enabled = false'));
      expect(await doctorReport(board)).toContain('board MCP server is disabled');
      expect(staleSetup(board.room, root).some((i) => i.what.includes('config.toml'))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
