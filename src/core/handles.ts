import { existsSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BoardError } from './errors.ts';

/** Handles that can never belong to an agent. */
export const RESERVED = new Set(['all', 'user', 'board', 'here', 'everyone']);

// No trailing - or _: parseMentions trims those, so such a handle could never
// be mentioned (kimi review #10).
export const HANDLE_RE = /^[a-z](?:[a-z0-9_-]{0,30}[a-z0-9])?$/;

export const DEFAULT_HANDLES: Record<string, string> = {
  'claude-opus-5-5': 'opus',
  'gpt-6-astra': 'astra',
  'gpt-6.1-sol': 'sol',
  'glm-5.3': 'glm',
  'glm-5.3-flash': 'glm-flash',
  'kimi-k3': 'kimi',
};

/** Segments that describe a model's size or tier rather than naming it. */
const GENERIC = new Set([
  'pro', 'mini', 'max', 'flash', 'lite', 'nano', 'turbo', 'latest', 'preview', 'exp',
  'experimental', 'instruct', 'chat', 'large', 'small', 'medium', 'high', 'low', 'xhigh',
]);

/**
 * Refuses a model id an agent supplied (board_join) that no real model id looks
 * like: board notices and handles.json quote it (opus review, P2-1).
 */
export function checkModelId(model: string): string {
  const m = model.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/[\]+-]{0,99}$/.test(m)) {
    throw new BoardError(`"${m.slice(0, 40)}${m.length > 40 ? '…' : ''}" isn't a model id (letters, digits and . _ : / [ ] + -, up to 100).`);
  }
  return m;
}

/**
 * Normalises a model id as harnesses report it: lowercase, without bracketed
 * variants such as "[1m]", date suffixes, provider prefixes like "openai/", or
 * Bedrock-style ones like "global.moonshotai." (all-letter segments ending in a
 * dot, so a version such as "glm-5.3" is left alone) and their "-v1:0" suffix.
 */
export function normalizeModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, '')
    .replace(/^.*\//, '')
    .replace(/^(?:[a-z]+\.)+/, '')
    .replace(/-v\d+(?::\d+)?$/, '')
    .replace(/-\d{8}$/, '');
}

/**
 * Derives a short handle from a model id: the last all-letter segment that isn't
 * a generic tier word, else the last segment that starts with a letter.
 * "gpt-6.1-sol" -> "sol", "claude-opus-5-5" -> "opus", "gemini-3-pro" -> "gemini",
 * "kimi-k3" -> "kimi", "o3" -> "o3".
 */
export function deriveHandle(model: string): string {
  const segments = normalizeModel(model).split(/[-_.\s]+/).filter(Boolean);
  const named = segments.filter((s) => /^[a-z][a-z0-9]*$/.test(s));
  const pick =
    [...named].reverse().find((s) => /^[a-z]+$/.test(s) && !GENERIC.has(s)) ??
    [...named].reverse().find((s) => !GENERIC.has(s)) ??
    named.at(-1) ??
    'agent';
  let handle = pick.slice(0, 32);
  if (!HANDLE_RE.test(handle)) handle = 'agent';
  return RESERVED.has(handle) ? `${handle}-agent` : handle;
}

/**
 * `base` numbered (`astra-2`), shortened to leave room for the number: a
 * handle is at most 32 characters, and the mention parser reads no further, so
 * `<32 characters>-2` was read as a mention of the first session (sol's final review, F1).
 */
export function numberedHandle(base: string, n: number, sep = '-'): string {
  const suffix = `${sep}${n}`;
  return base.slice(0, 32 - suffix.length).replace(/[-_]+$/, '') + suffix;
}

/** The derived handle plus the model's tier words: "glm-5.3-flash" -> "glm-flash". Null without tier words. */
function tierHandle(model: string): string | null {
  const tiers = normalizeModel(model).split(/[-_.\s]+/).filter((s) => GENERIC.has(s));
  const handle = [deriveHandle(model), ...tiers].join('-').slice(0, 32);
  return tiers.length && HANDLE_RE.test(handle) ? handle : null;
}

/** The `.board/handles.json` file: model id -> handle. The human may edit it. */
export class HandleMap {
  readonly path: string;
  /**
   * Whether a handle is someone's outside this file, for a model `id` new to it
   * (the board sets this: a roster entry or session of another model, as a
   * BOARD_AGENT handle is). An automatic handle never takes one (sol's full review, R1).
   */
  reserved: (handle: string, id: string) => boolean = () => false;

  constructor(boardDir: string) {
    this.path = join(boardDir, 'handles.json');
  }

  read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch (e) {
      throw new BoardError(`${this.path} is not valid JSON: ${(e as Error).message}`);
    }
    // A user error to fix, shown as is, not a crash (argon's review, R3).
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new BoardError(`${this.path} must be a JSON object of model to handle, like {"claude-opus-4-8": "opus"}.`);
    }
    const out: Record<string, string> = {};
    for (const [model, handle] of Object.entries(raw)) {
      if (typeof handle === 'string') out[normalizeModel(model)] = handle.toLowerCase();
    }
    return out;
  }

  write(map: Record<string, string>): void {
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n');
    renameSync(tmp, this.path);
  }

  ensure(): void {
    if (!existsSync(this.path)) this.createDefaults();
  }

  /**
   * Creates the file, empty, unless it exists, atomically: a hard link fails if
   * the target exists. Another process may have created the file and added a
   * model between our check and this write, and a replacing write would erase
   * that mapping (astra's recheck of kimi #4). Empty: the roster lists the agents
   * that joined, not every model with a default handle, which also reserved those
   * handles from newer models (gpt-6.2-sol became sol2 beside a gpt-6.1-sol that
   * never joined; the user, Nov 21). A model's default handle is still the one
   * it gets when it joins (see handleFor).
   */
  createDefaults(): void {
    const tmp = `${this.path}.${process.pid}.init.tmp`;
    // BOARD_PREFILL_ROSTER=1: the usual models' handles at once, so they can be
    // mentioned (and their mentions wait) before they first join.
    const empty = JSON.stringify(process.env.BOARD_PREFILL_ROSTER === '1' ? DEFAULT_HANDLES : {}, null, 2) + '\n';
    writeFileSync(tmp, empty);
    try {
      linkSync(tmp, this.path);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return;
      // No hard links here (FAT32 or exFAT, some network drives): an exclusive
      // create, which still never replaces a file another process made (opus's final review, F15).
      try {
        writeFileSync(this.path, empty, { flag: 'wx' });
      } catch (e2) {
        if ((e2 as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  /**
   * Returns the handle for `model`, adding an automatic one to the file when the
   * model is new: its default if it has one, else a derived one. The automatic
   * handle avoids handles already used by other models: a tier variant first
   * ("glm-flash" when "glm" is taken), then a number.
   *
   * Adding is a read-modify-write of the file, so the board calls this inside
   * its write transaction, which serialises it across processes.
   */
  handleFor(model: string): string {
    const id = normalizeModel(model);
    const map = this.read();
    if (map[id]) {
      // The file is edited by hand; a typo here must not make an agent @user or
      // a handle the roster leaves out (deepseek's project review #1).
      const h = map[id];
      if (!HANDLE_RE.test(h) || RESERVED.has(h)) {
        throw new BoardError(
          `${this.path} maps ${id} to "${h}", which ${RESERVED.has(h) ? 'is reserved' : "isn't a valid handle (a-z, 0-9, _ and -, starting with a letter)"}. Fix it there.`,
        );
      }
      return h;
    }
    const values = new Set(Object.values(map));
    const taken = { has: (h: string) => values.has(h) || this.reserved(h, id) };
    const base = deriveHandle(id);
    let handle = [DEFAULT_HANDLES[id], base, tierHandle(id)].find((h) => h && !taken.has(h)) ?? base;
    for (let n = 2; taken.has(handle); n++) handle = numberedHandle(base, n, '');
    map[id] = handle;
    this.write(map);
    return handle;
  }

  /** Drops every model's mapping to these handles, in one write. Returns the models, by handle. */
  unset(handles: string[]): Record<string, string[]> {
    const map = this.read();
    // No inherited keys: `constructor` is a valid handle (astra's review, R4).
    const dropped: Record<string, string[]> = Object.create(null);
    for (const m of Object.keys(map)) {
      if (!handles.includes(map[m])) continue;
      (dropped[map[m]] ??= []).push(m);
      delete map[m];
    }
    if (Object.keys(dropped).length) this.write(map);
    return dropped;
  }

  set(model: string, handle: string): void {
    const h = handle.toLowerCase();
    if (!HANDLE_RE.test(h)) throw new BoardError(`"${handle}" is not a valid handle (a-z, 0-9, _ and -, starting with a letter).`);
    if (RESERVED.has(h)) throw new BoardError(`"${h}" is reserved.`);
    const map = this.read();
    map[normalizeModel(model)] = h;
    this.write(map);
  }
}
