import { exec } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assertSafeCodexCommand } from '../adapters/codex-client.ts';
import { readServiceInfo, serviceFile } from '../adapters/opencode-client.ts';
import { type Board, boardExcludePattern, boardInGitDir, pidAlive, worktreeOf } from '../core/index.ts';
import { boardHookPath, codexHasBoard, dshHome, piAgentDir, stripJsonc } from './setup.ts';

/**
 * `codex app-server daemon version`, or null when it can't be read. Asynchronous,
 * so the web view's /doctor doesn't stall the server while Codex answers.
 */
async function codexVersions(): Promise<{ cliVersion?: string; appServerVersion?: string; status?: string } | null> {
  try {
    // The codex command the waker uses (BOARD_CODEX_BIN, checked for shell operators).
    const bin = process.env.BOARD_CODEX_BIN || 'codex';
    assertSafeCodexCommand(bin);
    const { stdout } = await promisify(exec)(`${bin} app-server daemon version`, { encoding: 'utf8', timeout: 20_000, windowsHide: true });
    return JSON.parse(stdout.trim().split(/\r?\n/).pop()!);
  } catch {
    return null;
  }
}

/** What `board doctor` and the web view's /doctor show: the setup, harness by harness. */
export async function doctorReport(board: Board): Promise<string> {
  const room = board.room;
  const live = board.liveSessions();
  const failed = board.failedDeliveries();
  // Harness configs live in the worktree they run in (sol's project review R3).
  const tree = worktreeOf(room);
  const exclude = boardExcludePattern(room);
  const where = exclude
    ? `${exclude} excluded via info/exclude`
    : boardInGitDir(room)
      ? 'the board lives in the git dir, which git never tracks'
      : 'WARNING: .board/ is not excluded; add it to .gitignore so its database is never committed';
  const git = !room.gitCommonDir ? 'no (room is the directory itself)' : `yes (${room.gitCommonDir}); ${where}`;
  const lines = [
    `Room:        ${room.root}`,
    `Room id:     ${room.id}`,
    `Board dir:   ${room.dir}`,
    `Git:         ${git}`,
    `Schema:      v${board.getMeta('schema_version')}`,
    `Node:        ${process.version}`,
    `Paused:      ${board.paused ? 'yes (board resume to re-enable wakes)' : 'no'}`,
    `Limits:      posts told ${board.targetChars} chars (${board.limits.maxChars} accepted), ${board.uncapped ? 'agent ping cap off (board cap on to restore it)' : `${board.limits.loopLimit} agent pings per human post, ${board.limits.rateLimit} pings/hour`}`,
    `Live:        ${live.length ? live.map((s) => `@${s.handle} (${s.harness}, ${s.state})`).join(', ') : 'no live agent sessions'}`,
    `Failed:      ${failed.length ? failed.map((f) => `#${f.message_id} → @${f.handle} after ${f.attempts} attempts`).join(', ') : 'no failed deliveries'}`,
    `Claude Code: ${claudeCheck(tree)}`,
  ];
  const codexSessions = board.sessions().filter((s) => s.harness === 'codex');
  const wakerPid = board.getMeta('waker');
  const codexHooks = hookCheck(join(tree, '.codex', 'hooks.json'), CODEX_HOOKS, '--codex');
  lines.push(`Codex hooks: ${codexHooks.text}${codexHooks.installed && !codexHasBoard() ? `\n             FIX: Codex has no board MCP server; ${'`board init --codex`'} prints the command to add it.` : ''}`);
  // Codex's daemon only matters to a repo that uses Codex.
  const usesCodex = codexHooks.installed || codexSessions.length > 0;
  const versions = usesCodex ? await codexVersions() : null;
  if (!usesCodex) lines.push('Codex:       not checked (no Codex hooks or sessions here)');
  else if (!versions) lines.push('Codex:       could not run `codex app-server daemon version`; is Codex installed and on PATH?');
  else {
    lines.push(`Codex:       daemon ${versions.status ?? 'unknown'}, app-server ${versions.appServerVersion ?? '?'}, CLI ${versions.cliVersion ?? '?'}`);
    if (versions.status !== 'running') lines.push('             FIX: start it with `codex app-server daemon start` (wakes need the shared daemon).');
    else if (versions.cliVersion && versions.appServerVersion && versions.cliVersion !== versions.appServerVersion) {
      lines.push('             FIX: versions differ; run `codex app-server daemon restart` so wakes use the same protocol as your CLI.');
    }
  }
  lines.push(`Waker:       ${wakerPid && pidAlive(Number(wakerPid)) ? `running (pid ${wakerPid}); log in .board/waker.log` : codexSessions.length ? 'not running; it starts with the next Codex hook or board MCP server, or run `board waker`' : 'not running (no Codex sessions yet)'}`);
  // Only the service's pid and address: never its password.
  const oc = readServiceInfo();
  lines.push(`OpenCode:    ${opencodeCheck(tree)}`);
  lines.push(
    `             service ${oc && pidAlive(oc.pid) ? `running (pid ${oc.pid}, ${oc.url.replace(/\/\/[^@/]*@/, '//')}); wakes go through it` : `not running (no live service in ${serviceFile()}); OpenCode starts it when it opens`}`,
  );
  // dsh and Pi load the board machine-wide, from their own config (argon's review, 4).
  const dshPatch = join(dshHome(), 'cordis.patch.yml');
  const dshRow = /# agent-board:begin[\s\S]*?name:\s*'(file:[^']*(?:''[^']*)*)'/.exec(readText(dshPatch));
  const dshPlugin = dshRow ? fileURLToPath(dshRow[1].replaceAll("''", "'")) : null;
  lines.push(
    `DeepSeek Harness: ${!dshRow ? 'not installed (board init --dsh)' : existsSync(dshPlugin!) ? `board plugin row in ${dshPatch}` : `FIX: ${dshPatch} loads ${dshPlugin}, which doesn't exist; rerun board init --dsh`}`,
  );
  const piSettings = join(piAgentDir(), 'settings.json');
  let piExtensions: unknown = [];
  try {
    piExtensions = JSON.parse(readText(piSettings) || '{}').extensions ?? [];
  } catch {
    piExtensions = null;
  }
  const piBoard = Array.isArray(piExtensions) ? piExtensions.filter((e): e is string => typeof e === 'string' && /[\\/]pi[\\/]extension\.[jt]s$/.test(e)) : [];
  const piGone = piBoard.filter((e) => !existsSync(e));
  lines.push(
    `Pi:          ${
      piExtensions === null
        ? `FIX: ${piSettings} isn't valid JSON`
        : !piBoard.length
          ? 'not installed (board init --pi)'
          : piGone.length
            ? `FIX: ${piSettings} loads ${piGone.join(', ')}, which doesn't exist; rerun board init --pi and remove it`
            : `board extension in ${piSettings}; open sessions load it with /reload`
    }`,
  );
  // Long-running processes keep the code they started with (sessions' MCP servers, web, waker).
  const stale = [
    ...live.filter((s) => board.runsOldCode(s.mcp_pid)).map((s) => `@${s.handle}'s session`),
    ...board.oldCodeProcesses().filter((p) => p.kind !== 'mcp').map((p) => `${p.kind} (pid ${p.pid})`),
  ];
  lines.push(`Board code:  ${stale.length ? `older code still running in ${stale.join(', ')}; restart to pick up changes` : 'every running board process is up to date'}`);
  return lines.join('\n');
}

/** The hooks `board init` writes, by event, as the command each one ends with. */
const CLAUDE_HOOKS: Record<string, string> = {
  SessionStart: 'hook session-start',
  UserPromptSubmit: 'hook prompt-submit',
  Stop: 'hook stop',
  PostModelSwitch: 'hook model-switch',
  SessionEnd: 'hook session-end',
  Notification: 'hook idle',
  PreToolUse: 'hook pre-tool',
};
const CODEX_HOOKS: Record<string, string> = {
  SessionStart: 'hook codex session-start',
  UserPromptSubmit: 'hook codex prompt-submit',
  Stop: 'hook codex stop',
  SessionEnd: 'hook codex session-end',
};

/** A JSON (or JSONC) object from a file: {} when there is none, null when it can't be read as one. */
function readObject(path: string): Record<string, any> | null {
  try {
    const value = JSON.parse(stripJsonc(readText(path)).trim() || '{}');
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * What a hooks file holds of the board's hooks: each event's entry, and that the
 * CLI it runs exists, rather than only that the file does (deepseek's project
 * review #9). `installed` is whether it has any.
 */
function hookCheck(path: string, expected: Record<string, string>, flag: string): { text: string; installed: boolean } {
  const file = readObject(path);
  if (!file) return { text: `FIX: ${path} isn't a valid JSON object`, installed: false };
  const hooks = typeof file.hooks === 'object' && file.hooks ? file.hooks : {};
  const commands = (event: string): string[] =>
    (Array.isArray(hooks[event]) ? hooks[event] : [])
      .flatMap((g: any) => (Array.isArray(g?.hooks) ? g.hooks : []))
      .map((h: any) => (typeof h?.command === 'string' ? h.command : ''));
  const ours = Object.entries(expected).map(([event, end]) => ({ event, found: commands(event).filter((c) => c.endsWith(` ${end}`)) }));
  const found = ours.filter((o) => o.found.length);
  if (!found.length) return { text: `not installed (board init ${flag})`, installed: false };
  const gone = [...new Set(found.flatMap((o) => o.found.map(boardHookPath)).filter((p): p is string => !!p && !existsSync(p)))];
  const missing = ours.filter((o) => !o.found.length).map((o) => o.event);
  const problems = [
    gone.length ? `they run ${gone.join(', ')}, which doesn't exist` : '',
    missing.length ? `none for ${missing.join(', ')}` : '',
  ].filter(Boolean);
  if (problems.length) return { text: `FIX: board hooks in ${path}: ${problems.join('; ')}. Rerun board init ${flag}.`, installed: true };
  return { text: `board hooks in ${path}${flag === '--codex' ? '; trust them once with /hooks in Codex' : ''}`, installed: true };
}

/** An MCP server entry's CLI, when it runs one by path that doesn't exist. */
function goneCli(args: unknown): string | null {
  const path = Array.isArray(args) ? args.find((a) => typeof a === 'string' && /[\\/]cli[\\/]index\.[jt]s$/.test(a)) : undefined;
  return path && !existsSync(path) ? path : null;
}

function claudeCheck(tree: string): string {
  const hooks = hookCheck(join(tree, '.claude', 'settings.local.json'), CLAUDE_HOOKS, '--claude');
  const mcpPath = join(tree, '.mcp.json');
  const server = readObject(mcpPath)?.mcpServers?.board;
  if (!server) return hooks.installed ? `${hooks.text}\n             FIX: no board MCP server in ${mcpPath}; rerun board init --claude.` : hooks.text;
  const gone = goneCli(server.args);
  const mcp = gone ? `FIX: the board MCP server in ${mcpPath} runs ${gone}, which doesn't exist; rerun board init --claude.` : `board MCP server in ${mcpPath}`;
  return hooks.installed ? `${hooks.text}\n             ${mcp}` : `${mcp}\n             FIX: no board hooks; rerun board init --claude.`;
}

function opencodeCheck(tree: string): string {
  const path = ['opencode.json', 'opencode.jsonc'].map((f) => join(tree, f)).find((p) => existsSync(p));
  if (!path) return 'not installed (board init --opencode)';
  const config = readObject(path);
  if (!config) return `FIX: ${path} isn't a valid JSON object`;
  const server = config.mcp?.servers?.board;
  if (!server) return 'not installed (board init --opencode)';
  const gone = goneCli(server.command);
  return gone ? `FIX: the board MCP server in ${path} runs ${gone}, which doesn't exist; rerun board init --opencode.` : `board MCP server in ${path}`;
}

/** A file's text, or '' when it can't be read. */
function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}
