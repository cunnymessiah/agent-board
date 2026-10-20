import { exec } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assertSafeCodexCommand } from '../adapters/codex-client.ts';
import { readServiceInfo, serviceFile } from '../adapters/opencode-client.ts';
import { type Board, boardExcludePattern, boardInGitDir, pidAlive, worktreeOf } from '../core/index.ts';
import { boardHookPath, codexHasBoard, dshHome, hookRecord, installedHooks, isNode, piAgentDir, runsBoard, stripJsonc } from './setup.ts';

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
    `Claude Code: ${claudeCheck(tree, installedHooks(hookRecord(room), join(tree, '.claude', 'settings.local.json')))}`,
  ];
  const codexSessions = board.sessions().filter((s) => s.harness === 'codex');
  const wakerPid = board.getMeta('waker');
  const codexPath = join(tree, '.codex', 'hooks.json');
  const codexHooks = hookCheck(codexPath, CODEX_HOOKS, '--codex', installedHooks(hookRecord(room), codexPath));
  lines.push(`Codex hooks: ${codexHooks.text}${codexHooks.installed && !codexHasBoard() ? `\n             FIX: Codex has no board MCP server; ${'`board init --codex`'} prints the command to add it.` : ''}`);
  // Codex's daemon only matters to a repo that uses Codex.
  const usesCodex = codexHooks.installed || codexSessions.length > 0;
  const versions = usesCodex ? await codexVersions() : null;
  if (!usesCodex) lines.push('Codex:       not checked (no Codex hooks or sessions here)');
  // Wakes need it: a failure to fix, like the others (sol's review of 107180e, D2).
  else if (!versions) lines.push('Codex:       FIX: could not run `codex app-server daemon version`; is Codex installed and on PATH?');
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

/**
 * The hooks `board init` writes, by event: the command each one ends with, the
 * matcher its group needs, and whether the group also runs the wake watcher.
 */
interface HookSpec {
  end: string;
  matcher?: string;
  watch?: boolean;
}
const CLAUDE_HOOKS: Record<string, HookSpec> = {
  SessionStart: { end: 'hook session-start', watch: true },
  UserPromptSubmit: { end: 'hook prompt-submit' },
  Stop: { end: 'hook stop', watch: true },
  PostModelSwitch: { end: 'hook model-switch' },
  SessionEnd: { end: 'hook session-end' },
  Notification: { end: 'hook idle', matcher: 'idle_prompt', watch: true },
  PreToolUse: { end: 'hook pre-tool', matcher: 'mcp__board__.*' },
};
const CODEX_HOOKS: Record<string, HookSpec> = {
  SessionStart: { end: 'hook codex session-start' },
  UserPromptSubmit: { end: 'hook codex prompt-submit' },
  Stop: { end: 'hook codex stop' },
  SessionEnd: { end: 'hook codex session-end' },
};

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A JSON (or JSONC) object from a file: {} when there is none, null when it can't be read as one. */
function readObject(path: string): Record<string, any> | null {
  try {
    const value = JSON.parse(stripJsonc(readText(path)).trim() || '{}');
    return isObj(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * What a hooks file holds of the board's hooks: each event's entry running the
 * board's CLI, in a group with the matcher it needs and the wake watcher where
 * there is one, and that the CLI exists; rather than only that the file does
 * (deepseek's project review #9), or that some command ends like ours (sol's
 * review of 107180e, D1). `installed` is whether it has any.
 */
function hookCheck(path: string, expected: Record<string, HookSpec>, flag: string, known: ReadonlySet<string>): { text: string; installed: boolean } {
  const file = readObject(path);
  if (!file) return { text: `FIX: ${path} isn't a valid JSON object`, installed: false };
  const hooks = isObj(file.hooks) ? file.hooks : {};
  const groups = (event: string): Record<string, any>[] => (Array.isArray(hooks[event]) ? hooks[event].filter(isObj) : []);
  const entries = (g: Record<string, any>): Record<string, any>[] => (Array.isArray(g.hooks) ? g.hooks.filter(isObj) : []);
  const gone = new Set<string>();
  // The board's, or one whose CLI is gone (named below, whoever's it is).
  const ours = (h: Record<string, any>, end: string): boolean => {
    if (h.type !== 'command' || typeof h.command !== 'string' || !h.command.endsWith(` ${end}`)) return false;
    const cli = boardHookPath(h.command);
    if (cli && !existsSync(cli)) {
      gone.add(cli);
      return true;
    }
    return runsBoard(h.command, known);
  };
  const missing: string[] = [];
  const problems: string[] = [];
  for (const [event, spec] of Object.entries(expected)) {
    const found = groups(event).filter((g) => entries(g).some((h) => ours(h, spec.end)));
    if (!found.length) {
      missing.push(event);
      continue;
    }
    const matched = spec.matcher === undefined ? found : found.filter((g) => g.matcher === spec.matcher);
    if (!matched.length) problems.push(`${event} runs it for a matcher other than ${spec.matcher}`);
    else if (spec.watch && !matched.some((g) => entries(g).some((h) => ours(h, 'hook watch') && h.asyncRewake === true))) problems.push(`${event} has no wake watcher`);
  }
  if (missing.length === Object.keys(expected).length) return { text: `not installed (board init ${flag})`, installed: false };
  if (gone.size) problems.unshift(`they run ${[...gone].join(', ')}, which doesn't exist`);
  if (missing.length) problems.push(`none for ${missing.join(', ')}`);
  if (problems.length) return { text: `FIX: board hooks in ${path}: ${problems.join('; ')}. Rerun board init ${flag}.`, installed: true };
  return { text: `board hooks in ${path}${flag === '--codex' ? '; trust them once with /hooks in Codex' : ''}`, installed: true };
}

/** What's wrong with a board MCP server entry, given as its program and arguments; null when it runs the board's `mcp` command from a CLI that exists (D1). */
function mcpProblem(command: unknown, args: unknown): string | null {
  if (typeof command !== 'string' || !command || !Array.isArray(args)) return "isn't a command with its arguments";
  // Run by Node, not a command that only names the CLI (sol's review of 105eb8a, D1b);
  // a Node by path has to be there (D1c).
  if (!isNode(command)) return "doesn't run the board CLI with Node";
  if (/[\\/]/.test(command) && !existsSync(command)) return `runs ${command}, which doesn't exist`;
  // As board init writes it: the CLI as Node's script, then mcp. Anything before
  // the script (--eval, say) can change what Node runs (D1c).
  const [cli, sub] = args;
  if (typeof cli !== 'string' || !/[\\/]cli[\\/]index\.[jt]s$/.test(cli) || sub !== 'mcp') return "doesn't run the board CLI's mcp command as board init writes it";
  return existsSync(cli) ? null : `runs ${cli}, which doesn't exist`;
}

function claudeCheck(tree: string, known: ReadonlySet<string>): string {
  const hooks = hookCheck(join(tree, '.claude', 'settings.local.json'), CLAUDE_HOOKS, '--claude', known);
  const mcpPath = join(tree, '.mcp.json');
  const server = readObject(mcpPath)?.mcpServers?.board;
  if (!server) return hooks.installed ? `${hooks.text}\n             FIX: no board MCP server in ${mcpPath}; rerun board init --claude.` : hooks.text;
  const problem = isObj(server) ? mcpProblem(server.command, server.args) : "isn't an object";
  const mcp = problem ? `FIX: the board MCP server in ${mcpPath} ${problem}; rerun board init --claude.` : `board MCP server in ${mcpPath}`;
  return hooks.installed ? `${hooks.text}\n             ${mcp}` : `${mcp}\n             FIX: no board hooks; rerun board init --claude.`;
}

function opencodeCheck(tree: string): string {
  const path = ['opencode.json', 'opencode.jsonc'].map((f) => join(tree, f)).find((p) => existsSync(p));
  if (!path) return 'not installed (board init --opencode)';
  const config = readObject(path);
  if (!config) return `FIX: ${path} isn't a valid JSON object`;
  const server = config.mcp?.servers?.board;
  if (server === undefined) return 'not installed (board init --opencode)';
  const command = isObj(server) && Array.isArray(server.command) ? server.command : null;
  const problem = !isObj(server) || server.type !== 'local' ? "isn't a local server" : !command ? "has no command list" : mcpProblem(command[0], command.slice(1));
  return problem ? `FIX: the board MCP server in ${path} ${problem}; rerun board init --opencode.` : `board MCP server in ${path}`;
}

/** A file's text, or '' when it can't be read. */
function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}
