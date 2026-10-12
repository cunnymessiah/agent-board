import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** How hook and MCP configs should launch this CLI: the running entry point, by absolute path. */
export function cliCommand(entry: string = process.argv[1]): { command: string; args: string[]; shell: string } {
  const path = resolve(entry).replace(/\\/g, '/');
  return { command: process.execPath.replace(/\\/g, '/'), args: [path], shell: `node "${path}"` };
}

function readJson(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${path} is not valid JSON (${(e as Error).message}); fix it and rerun.`);
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, path);
}

const HOOK_EVENTS = ['session-start', 'prompt-submit', 'stop', 'model-switch', 'session-end', 'watch'];

/** Whether a hook entry's command is one of ours, so reruns replace instead of duplicating. */
function isBoardHook(h: { command?: string }): boolean {
  const c = h.command ?? '';
  return HOOK_EVENTS.some((e) => c.endsWith(` hook ${e}`) || c.endsWith(` hook codex ${e}`)) && /(board|agent-board|cli[\\/]index\.(ts|js))/.test(c);
}

function mergeHooks(existing: Record<string, unknown>, ours: Record<string, HookGroup>): Record<string, HookGroup[]> {
  const out = { ...existing } as Record<string, HookGroup[]>;
  for (const [event, group] of Object.entries(ours)) {
    const groups: HookGroup[] = Array.isArray(out[event]) ? out[event] : [];
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isBoardHook(h as { command?: string })) }))
      .filter((g) => g.hooks.length);
    out[event] = [...kept, group];
  }
  return out;
}

/**
 * Writes the Codex hooks into `<root>/.codex/hooks.json`, preserving unrelated
 * entries. Codex runs project hooks only after the user trusts them with /hooks.
 * Returns the `codex mcp add` command for the MCP server, which lives in the
 * user's Codex config rather than the repo.
 */
export function installCodex(root: string, entry?: string): { files: string[]; mcpCommand: string } {
  const cli = cliCommand(entry);
  const path = join(root, '.codex', 'hooks.json');
  const file = readJson(path);
  const run = (event: string) => `${cli.shell} hook codex ${event}`;
  file.hooks = mergeHooks(file.hooks ?? {}, {
    SessionStart: { hooks: [{ type: 'command', command: run('session-start'), timeout: 30 }] },
    UserPromptSubmit: { hooks: [{ type: 'command', command: run('prompt-submit'), timeout: 15 }] },
    Stop: { hooks: [{ type: 'command', command: run('stop'), timeout: 15 }] },
    SessionEnd: { hooks: [{ type: 'command', command: run('session-end'), timeout: 3 }] },
  });
  writeJson(path, file);
  const mcpCommand = `codex mcp add board --env BOARD_HARNESS=codex -- node "${cli.args[0]}" mcp`;
  return { files: [path], mcpCommand };
}

type HookGroup = { matcher?: string; hooks: Record<string, unknown>[] };

/**
 * Writes the board MCP server into `.mcp.json` and the Claude Code hooks into
 * `.claude/settings.local.json` (machine-specific: it holds absolute paths),
 * preserving every unrelated entry.
 */
export function installClaude(root: string, entry?: string): string[] {
  const cli = cliCommand(entry);
  const changed: string[] = [];

  const mcpPath = join(root, '.mcp.json');
  const mcp = readJson(mcpPath);
  mcp.mcpServers ??= {};
  mcp.mcpServers.board = { command: 'node', args: [...cli.args, 'mcp'], env: { BOARD_HARNESS: 'claude-code' } };
  writeJson(mcpPath, mcp);
  changed.push(mcpPath);

  const settingsPath = join(root, '.claude', 'settings.local.json');
  const settings = readJson(settingsPath);
  settings.hooks ??= {};
  const run = (event: string) => `${cli.shell} hook ${event}`;
  // asyncRewake hooks keep running in the background; Claude Code enforces their
  // timeout, so give the watcher 12 hours (it exits on its own a minute earlier).
  const watcher = { type: 'command', command: run('watch'), asyncRewake: true, timeout: 43_200 };
  const ours: Record<string, HookGroup> = {
    SessionStart: { hooks: [{ type: 'command', command: run('session-start'), timeout: 30 }, watcher] },
    UserPromptSubmit: { hooks: [{ type: 'command', command: run('prompt-submit'), timeout: 15 }] },
    Stop: { hooks: [{ type: 'command', command: run('stop'), timeout: 15 }, watcher] },
    PostModelSwitch: { hooks: [{ type: 'command', command: run('model-switch'), timeout: 15 }] },
    SessionEnd: { hooks: [{ type: 'command', command: run('session-end'), timeout: 5 }] },
  };
  settings.hooks = mergeHooks(settings.hooks, ours);
  writeJson(settingsPath, settings);
  changed.push(settingsPath);
  return changed;
}
