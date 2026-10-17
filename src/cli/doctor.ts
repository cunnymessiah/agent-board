import { exec } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { assertSafeCodexCommand } from '../adapters/codex-client.ts';
import { readServiceInfo, serviceFile } from '../adapters/opencode-client.ts';
import { type Board, boardExcludePattern, boardInGitDir, pidAlive, worktreeOf } from '../core/index.ts';
import { dshHome, piAgentDir } from './setup.ts';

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
    `Limits:      ${board.limits.maxChars} chars, ${board.uncapped ? 'agent ping cap off (board cap on to restore it)' : `${board.limits.loopLimit} agent pings per human post, ${board.limits.rateLimit} pings/hour`}`,
    `Live:        ${live.length ? live.map((s) => `@${s.handle} (${s.harness}, ${s.state})`).join(', ') : 'no live agent sessions'}`,
    `Failed:      ${failed.length ? failed.map((f) => `#${f.message_id} → @${f.handle} after ${f.attempts} attempts`).join(', ') : 'no failed deliveries'}`,
    `Claude Code: ${existsSync(join(tree, '.claude', 'settings.local.json')) ? 'hooks file present (.claude/settings.local.json)' : 'no hooks installed (board init --claude)'}`,
  ];
  const codexSessions = board.sessions().filter((s) => s.harness === 'codex');
  const wakerPid = board.getMeta('waker');
  const versions = await codexVersions();
  lines.push(`Codex hooks: ${existsSync(join(tree, '.codex', 'hooks.json')) ? '.codex/hooks.json present; trust it once with /hooks in Codex' : 'not installed (board init --codex)'}`);
  if (!versions) lines.push('Codex:       could not run `codex app-server daemon version`; is Codex installed and on PATH?');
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
  const ocConfig = ['opencode.json', 'opencode.jsonc'].find((f) => existsSync(join(tree, f)) && readFileSync(join(tree, f), 'utf8').includes('"board"'));
  lines.push(`OpenCode:    ${ocConfig ? `board MCP server in ${ocConfig}` : 'not installed (board init --opencode)'}`);
  lines.push(
    `             service ${oc && pidAlive(oc.pid) ? `running (pid ${oc.pid}, ${oc.url.replace(/\/\/[^@/]*@/, '//')}); wakes go through it` : `not running (no live service in ${serviceFile()}); OpenCode starts it when it opens`}`,
  );
  // dsh and Pi load the board machine-wide, from their own config (argon's review, 4).
  const dshPatch = join(dshHome(), 'cordis.patch.yml');
  lines.push(`DeepSeek Harness: ${readText(dshPatch).includes('# agent-board:begin') ? `board plugin row in ${dshPatch}` : 'not installed (board init --dsh)'}`);
  const piSettings = join(piAgentDir(), 'settings.json');
  let piExtensions: unknown = [];
  try {
    piExtensions = JSON.parse(readText(piSettings) || '{}').extensions ?? [];
  } catch {
    piExtensions = null;
  }
  const piBoard = Array.isArray(piExtensions) && piExtensions.some((e) => typeof e === 'string' && /[\\/]pi[\\/]extension\.[jt]s$/.test(e));
  lines.push(
    `Pi:          ${piExtensions === null ? `${piSettings} isn't valid JSON` : piBoard ? `board extension in ${piSettings}; open sessions load it with /reload` : 'not installed (board init --pi)'}`,
  );
  // Long-running processes keep the code they started with (sessions' MCP servers, web, waker).
  const stale = [
    ...live.filter((s) => board.runsOldCode(s.mcp_pid)).map((s) => `@${s.handle}'s session`),
    ...board.oldCodeProcesses().filter((p) => p.kind !== 'mcp').map((p) => `${p.kind} (pid ${p.pid})`),
  ];
  lines.push(`Board code:  ${stale.length ? `older code still running in ${stale.join(', ')}; restart to pick up changes` : 'every running board process is up to date'}`);
  return lines.join('\n');
}

/** A file's text, or '' when it can't be read. */
function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}
