import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

export interface ProcInfo {
  pid: number;
  ppid: number;
  name: string;
}

function windowsTable(): Map<number, ProcInfo> {
  const out = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)" }',
    ],
    { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 },
  );
  const table = new Map<number, ProcInfo>();
  for (const line of out.split(/\r?\n/)) {
    const [pid, ppid, name] = line.split('\t');
    if (pid && ppid) table.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), name: name ?? '' });
  }
  return table;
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
}

/**
 * Running Codex windows (the TUI client: `codex`, not its `app-server` daemon,
 * proxy or helpers), with their start times. Throws when the process table
 * can't be read.
 */
export function codexWindows(): StartedProc[] {
  const isWindow = (args: string) => !/\bapp-server\b/.test(args);
  if (process.platform === 'win32') {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name = 'codex.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CreationDate.ToUniversalTime().ToString('o'))`t$($_.CommandLine)\" }",
      ],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 },
    );
    return out
      .split(/\r?\n/)
      .map((line) => line.split('\t'))
      .filter(([pid, at, args]) => pid && at && isWindow(args ?? ''))
      .map(([pid, at]) => ({ pid: Number(pid), started: Date.parse(at) }));
  }
  // etime ([[dd-]hh:]mm:ss), not etimes: macOS's ps has only etime (sonnet review).
  const out = execFileSync('ps', ['-eo', 'pid=,etime=,args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const now = Date.now();
  const procs: StartedProc[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(\S+)(.*)$/.exec(line);
    if (!m) continue;
    const [, pid, d, h, min, s, exe, rest] = m;
    // The executable itself is codex, not some command naming a codex path.
    if (basename(exe) !== 'codex' || !isWindow(rest)) continue;
    const secs = ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(min)) * 60 + Number(s);
    procs.push({ pid: Number(pid), started: now - secs * 1000 });
  }
  return procs;
}

/** The nearest ancestor whose executable name matches `pattern` (for example /^claude(\.exe)?$/i). */
export function findAncestor(pattern: RegExp, pid: number = process.pid): ProcInfo | null {
  return ancestors(pid).find((p) => pattern.test(p.name)) ?? null;
}
