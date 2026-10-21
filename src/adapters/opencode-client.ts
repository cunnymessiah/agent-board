import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Client for the OpenCode 2 service (`opencode serve --service`): the long-lived
 * local server every OpenCode window talks to. It writes its URL, pid and a
 * password to `service.json` in OpenCode's state directory; requests use HTTP
 * basic auth as user `opencode`. Only the `/api/...` routes are live in 2.0.
 */

export interface OpencodeSession {
  id: string;
  parentID?: string;
  model?: { id: string; providerID: string; variant?: string };
  title?: string;
  time: { created: number; updated: number; idle?: number; viewed?: number };
  location?: { directory: string };
}

export interface OpencodeMessage {
  id: string;
  type: string;
  text?: string;
  time: { created: number };
}

export type Delivery = 'steer' | 'queue';

/** What the board needs from OpenCode; the real one talks to the service over HTTP. */
export interface OpencodeApi {
  /** The service process: board sessions served by it are live while it runs. */
  readonly pid: number;
  listSessions(): Promise<OpencodeSession[]>;
  /** The session, or null if OpenCode has no such session. */
  getSession(id: string): Promise<OpencodeSession | null>;
  /** Ids of sessions with a turn running. */
  activeSessions(): Promise<Set<string>>;
  /** Newest first. */
  messages(id: string, limit: number): Promise<OpencodeMessage[]>;
  /** `steer` adds the text to the running turn; `queue` starts a turn once the session is idle. */
  prompt(id: string, text: string, delivery: Delivery): Promise<void>;
}

export interface ServiceInfo {
  url: string;
  pid: number;
  password: string;
}

/** OpenCode's state directory: `$XDG_STATE_HOME/opencode`, else `~/.local/state/opencode` (on Windows too). */
export function serviceFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'opencode', 'service.json');
}

export function readServiceInfo(env: NodeJS.ProcessEnv = process.env): ServiceInfo | null {
  const path = serviceFile(env);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<ServiceInfo>;
    return typeof raw.url === 'string' && typeof raw.password === 'string' ? { url: raw.url, pid: Number(raw.pid), password: raw.password } : null;
  } catch {
    return null;
  }
}

export class OpencodeServiceError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class OpencodeService implements OpencodeApi {
  readonly pid: number;
  private readonly url: string;
  private readonly auth: string;

  constructor(info: ServiceInfo) {
    this.url = info.url.replace(/\/+$/, '');
    this.pid = info.pid;
    this.auth = OpencodeService.authOf(info);
  }

  /** Whether `info` (the state file as it is now) still names this service: a restarted one has a new address and password. */
  describes(info: ServiceInfo): boolean {
    return info.pid === this.pid && info.url.replace(/\/+$/, '') === this.url && this.auth === OpencodeService.authOf(info);
  }

  private static authOf(info: ServiceInfo): string {
    return 'Basic ' + Buffer.from(`opencode:${info.password}`).toString('base64');
  }

  /** The running service, or null if OpenCode's service isn't up. */
  static discover(env: NodeJS.ProcessEnv = process.env): OpencodeService | null {
    const info = readServiceInfo(env);
    return info ? new OpencodeService(info) : null;
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await fetch(this.url + path, {
      method,
      headers: { authorization: this.auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {
        // Not JSON; keep the raw text.
      }
      throw new OpencodeServiceError(res.status, `${method} ${path}: ${res.status} ${message}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async listSessions(): Promise<OpencodeSession[]> {
    return (await this.call<{ data: OpencodeSession[] }>('GET', '/api/session')).data;
  }

  async getSession(id: string): Promise<OpencodeSession | null> {
    try {
      return (await this.call<{ data: OpencodeSession }>('GET', `/api/session/${encodeURIComponent(id)}`)).data;
    } catch (e) {
      if (e instanceof OpencodeServiceError && e.status === 404) return null;
      throw e;
    }
  }

  async activeSessions(): Promise<Set<string>> {
    return new Set(Object.keys((await this.call<{ data: Record<string, unknown> }>('GET', '/api/session/active')).data));
  }

  async messages(id: string, limit: number): Promise<OpencodeMessage[]> {
    return (await this.call<{ data: OpencodeMessage[] }>('GET', `/api/session/${encodeURIComponent(id)}/message?limit=${limit}`)).data;
  }

  async prompt(id: string, text: string, delivery: Delivery): Promise<void> {
    await this.call('POST', `/api/session/${encodeURIComponent(id)}/prompt`, { text, delivery });
  }
}
