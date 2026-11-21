import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { promisify } from 'node:util';

export interface ProcInfo {
  pid: number;
  ppid: number;
  name: string;
  /** When it started (ms since the epoch), where the process table says (Windows). */
  started?: number;
}

/**
 * When this process started, in ms since the epoch: an estimate, taken as the
 * module loads (so a later clock change doesn't move it), within a second or so
 * of what the OS records. Process ids are reused, so a pid is recorded with its
 * start time: a pid that later shows another start time is another process.
 */
export const SELF_STARTED = Math.round(Date.now() - process.uptime() * 1000);

/** How far apart two readings of one process's start time may be (an estimate against the OS's, or `ps`'s whole seconds). */
export const SAME_PROC_MS = 5000;

/** `Get-CimInstance Win32_Process` piped into this prints pid, parent pid, start (UTC, ISO) and name, tab-separated. */
const CIM_ROW =
  'ForEach-Object { $c = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString(\'o\') } else { \'\' }; "$($_.ProcessId)`t$($_.ParentProcessId)`t$c`t$($_.Name)" }';

function parseCim(out: string): Map<number, ProcInfo> {
  const table = new Map<number, ProcInfo>();
  for (const line of out.split(/\r?\n/)) {
    const [pid, ppid, at, name] = line.split('\t');
    if (!pid || !ppid) continue;
    const started = at ? Date.parse(at) : NaN;
    table.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), name: name ?? '', ...(Number.isFinite(started) ? { started } : {}) });
  }
  return table;
}

function windowsTable(): Map<number, ProcInfo> {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process | ${CIM_ROW}`], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 15_000,
  });
  return parseCim(out);
}

/**
 * Every running process's start time, by pid, read without blocking (the
 * Windows process table takes about a second). Throws when it can't be read.
 */
export async function processStarts(): Promise<Map<number, number>> {
  const run = promisify(execFile);
  const starts = new Map<number, number>();
  if (process.platform === 'win32') {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process | ${CIM_ROW}`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    for (const p of parseCim(stdout).values()) if (p.started !== undefined) starts.set(p.pid, p.started);
    return starts;
  }
  // lstart is the start the kernel recorded, unlike now minus etime, which a clock change moves.
  const { stdout } = await run('ps', ['-A', '-o', 'pid=,lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024 });
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    const started = m ? Date.parse(m[2]) : NaN;
    if (m && Number.isFinite(started)) starts.set(Number(m[1]), started);
  }
  return starts;
}

function unixInfo(pid: number): ProcInfo | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // pid (comm) state ppid ...; comm may contain spaces and parentheses.
    const close = stat.lastIndexOf(')');
    const name = stat.slice(stat.indexOf('(') + 1, close);
    const ppid = Number(stat.slice(close + 2).split(' ')[1]);
    return { pid, ppid, name };
  } catch {
    try {
      const out = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const m = /^(\d+)\s+(.*)$/.exec(out);
      return m ? { pid, ppid: Number(m[1]), name: basename(m[2]) } : null;
    } catch {
      return null;
    }
  }
}

/**
 * The chain of ancestors of `pid` (nearest first, excluding `pid` itself). On
 * Windows this runs one PowerShell process-table query, which takes about a
 * second, so call it once per process and cache the result.
 */
export function ancestors(pid: number = process.pid, maxDepth = 12): ProcInfo[] {
  const chain: ProcInfo[] = [];
  if (process.platform === 'win32') {
    let table: Map<number, ProcInfo>;
    try {
      table = windowsTable();
    } catch {
      // Without the process table only our own parent is known (kimi review #18).
      return pid === process.pid ? [{ pid: process.ppid, ppid: 0, name: '' }] : [];
    }
    let cur = table.get(pid);
    const seen = new Set<number>([pid]);
    while (cur && chain.length < maxDepth && !seen.has(cur.ppid)) {
      seen.add(cur.ppid);
      const parent = table.get(cur.ppid);
      if (!parent) break;
      chain.push(parent);
      cur = parent;
    }
    return chain;
  }
  let cur = unixInfo(pid);
  while (cur && cur.ppid > 1 && chain.length < maxDepth) {
    const parent = unixInfo(cur.ppid);
    if (!parent) break;
    chain.push(parent);
    cur = parent;
  }
  return chain;
}

export interface StartedProc {
  pid: number;
  /** When it started, in ms since the epoch. */
  started: number;
  /** Its arguments after the executable, when the listing has them (`resume <id>`). */
  args?: string;
  /**
   * How far `started` may be off, in ms: `ps` gives whole seconds of elapsed time,
   * so a start up to a second earlier reads as later (CI on Ubuntu, Nov 21). 0 on Windows.
   */
  precision?: number;
}

/** The process listing codexWindows reads, by platform. */
const CODEX_LISTING: [string, string[]] =
  process.platform === 'win32'
    ? [
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name = 'codex.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CreationDate.ToUniversalTime().ToString('o'))`t$($_.CommandLine)\" }",
        ],
      ]
    : ['ps', ['-eo', 'pid=,etime=,args=']];

/**
 * Splits a command line into words as a shell would for these purposes: on
 * whitespace, a double-quoted part ("C:/Work Tree") kept whole without its quotes.
 */
export function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  let cur = '';
  let quoted = false;
  let any = false;
  for (const c of line) {
    if (c === '"') {
      quoted = !quoted;
      any = true;
    } else if (!quoted && /\s/.test(c)) {
      if (any) words.push(cur);
      cur = '';
      any = false;
    } else {
      cur += c;
      any = true;
    }
  }
  if (any) words.push(cur);
  return words;
}

/** A Windows command line's arguments: what follows the (maybe quoted) executable. */
function windowArgs(commandLine: string): string {
  const s = commandLine.trim();
  const end = s.startsWith('"') ? s.indexOf('"', 1) + 1 : s.search(/\s|$/);
  return s.slice(end > 0 ? end : s.length).trim();
}

/** The Codex windows in a listing (see codexWindows), read at `now`. */
function codexWindowsIn(out: string, now: number): StartedProc[] {
  const isWindow = (args: string) => !/\bapp-server\b/.test(args);
  if (process.platform === 'win32') {
    return out
      .split(/\r?\n/)
      .map((line) => line.split('\t'))
      .filter(([pid, at, args]) => pid && at && isWindow(args ?? ''))
      .map(([pid, at, args]) => ({ pid: Number(pid), started: Date.parse(at), args: windowArgs(args ?? '') }));
  }
  // etime ([[dd-]hh:]mm:ss), not etimes: macOS's ps has only etime (sonnet review).
  const procs: StartedProc[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(\S+)(.*)$/.exec(line);
    if (!m) continue;
    const [, pid, d, h, min, s, exe, rest] = m;
    // The executable itself is codex, not some command naming a codex path.
    if (basename(exe) !== 'codex' || !isWindow(rest)) continue;
    const secs = ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(min)) * 60 + Number(s);
    procs.push({ pid: Number(pid), started: now - secs * 1000, args: rest.trim(), precision: 1000 });
  }
  return procs;
}

/**
 * Running Codex windows (the TUI client: `codex`, not its `app-server` daemon,
 * proxy or helpers), with their start times. Throws when the process table
 * can't be read.
 */
export function codexWindows(): StartedProc[] {
  const [cmd, args] = CODEX_LISTING;
  const out = execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
  return codexWindowsIn(out, Date.now());
}

/**
 * codexWindows without blocking: a board server checks its window every 30 s,
 * and the PowerShell listing held up its tool calls for a second each time
 * (opus's final review, F9).
 */
export async function codexWindowsAsync(): Promise<StartedProc[]> {
  const [cmd, args] = CODEX_LISTING;
  const { stdout } = await promisify(execFile)(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
  return codexWindowsIn(stdout, Date.now());
}

/**
 * Running OpenCode windows (its TUI: `opencode` without `serve`), as pids. The
 * service (`opencode serve --service`) outlives them, so they are the only sign
 * that anyone has OpenCode open. Read without blocking; throws when the process
 * table can't be read.
 */
export async function opencodeWindows(): Promise<number[]> {
  const run = promisify(execFile);
  const isWindow = (args: string) => !/(^|\s)serve(\s|$)/.test(args);
  if (process.platform === 'win32') {
    const { stdout } = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name = 'opencode.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"],
      { encoding: 'utf8', windowsHide: true, timeout: 30_000 },
    );
    return stdout
      .split(/\r?\n/)
      .map((line) => line.split('\t'))
      .filter(([pid, args]) => pid && isWindow(args ?? ''))
      .map(([pid]) => Number(pid));
  }
  const { stdout } = await run('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const pids: number[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)(.*)$/.exec(line);
    if (m && basename(m[2]) === 'opencode' && isWindow(m[3])) pids.push(Number(m[1]));
  }
  return pids;
}

/** The nearest ancestor whose executable name matches `pattern` (for example /^claude(\.exe)?$/i). */
export function findAncestor(pattern: RegExp, pid: number = process.pid): ProcInfo | null {
  return ancestors(pid).find((p) => pattern.test(p.name)) ?? null;
}
