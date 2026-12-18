import { describe, expect, it, vi } from 'vitest';
import { PAGE } from '../src/web/page.ts';

/** Just enough DOM for the page script: elements as trees with listeners. */
class El {
  tag: string;
  children: (El | string)[] = [];
  listeners: Record<string, ((e: any) => unknown)[]> = {};
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  className = '';
  value = '';
  placeholder = '';
  title = '';
  href = '';
  disabled = false;
  checked = false;
  selectionStart = 0;
  selectionEnd = 0;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  constructor(tag: string) {
    this.tag = tag;
  }
  get textContent(): string {
    return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(t: string) {
    this.children = [String(t)];
  }
  append(...nodes: (El | string)[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: (El | string)[]) {
    this.children = nodes;
  }
  attrs: Record<string, string> = {};
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  addEventListener(type: string, fn: (e: any) => unknown) {
    (this.listeners[type] ??= []).push(fn);
  }
  fire(type: string, e: Record<string, unknown> = {}) {
    for (const fn of this.listeners[type] ?? []) fn({ preventDefault() {}, ...e });
  }
  /** The focused element: document.activeElement. */
  static active: El | null = null;
  focus() {
    El.active = this;
  }
  scrolledTo = false;
  scrollIntoView() {
    this.scrolledTo = true;
  }
  /** Only the selectors the page uses: `.class` and `[data-id="n"]`. */
  querySelector(sel: string): El | null {
    const id = /^\[data-id="(.+)"\]$/.exec(sel);
    return this.elements().find((e) => (id ? String(e.dataset.id) === id[1] : e.className.split(' ').includes(sel.slice(1)))) ?? null;
  }
  querySelectorAll(sel: string): El[] {
    return this.elements().filter((e) => e.className.split(' ').includes(sel.slice(1)));
  }
  elements(): El[] {
    return this.children.flatMap((c) => (typeof c === 'string' ? [] : [c, ...c.elements()]));
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

/** Runs the page script against fake DOM, fetch and EventSource; `/api/post` answers only when released. */
async function loadPage(
  history: unknown[] = [],
  opts: {
    holdEdits?: boolean;
    holdFiles?: boolean;
    /** Hold history loads after the first, answering each with an empty channel. */
    holdHistory?: boolean;
    /** Hold scrollback pages (history before a message) until released, then answer them in full. */
    holdOlder?: boolean;
    /** Hold channel loads after the first until released, then answer them in full. */
    holdChannels?: boolean;
    /** Hold /api/command answers until released. */
    holdCommands?: boolean;
    /** Every history load after the first fails (a network error). */
    failHistoryAfterFirst?: boolean;
    /** POSTs are refused as from a stale token. */
    forbidPosts?: boolean;
    storageDenied?: boolean;
    state?: Record<string, unknown>;
    receipts?: Record<string, string[]>;
    /** What /api/message answers, by id. */
    messages?: Record<number, unknown>;
  } = {},
) {
  const heldFiles: (() => void)[] = [];
  const heldHistory: (() => void)[] = [];
  const heldOlder: (() => void)[] = [];
  const heldChannels: (() => void)[] = [];
  let channelLoads = 0;
  const heldCommands: (() => void)[] = [];
  let historyLoads = 0;
  const historyFetches: string[] = [];
  const searches: string[] = [];
  const byId = new Map<string, El>();
  El.active = null;
  const window = Object.assign(new El('window'), {
    setTimeout: vi.fn((_run: () => void, _ms: number) => 1),
    clearTimeout: vi.fn(),
  });
  const events = new El('document');
  const document = {
    get activeElement() {
      return El.active;
    },
    hidden: false,
    title: '',
    getElementById: (id: string) => byId.get(id) ?? byId.set(id, new El('div')).get(id)!,
    createElement: (tag: string) => new El(tag),
    createElementNS: (_ns: string, tag: string) => new El(tag),
    addEventListener: events.addEventListener.bind(events),
    fire: events.fire.bind(events),
  };
  const state = {
    room: { id: 'r', root: 'F:/repo' },
    lastMessageId: 0,
    lastRev: 7,
    paused: false,
    maxChars: 1000,
    channels: [
      { name: 'general', topic: '' },
      { name: 'auth', topic: '' },
    ],
    members: [],
    standby: [],
    commands: [{ name: 'create', args: '<name>', help: 'Create a channel' }],
    ...opts.state,
  };
  const posts: { body: any; release: (message: unknown) => void }[] = [];
  const commands: any[] = [];
  const edits: any[] = [];
  const held: (() => void)[] = [];
  const json = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
  const uploads: any[] = [];
  const fetch = (url: string, init?: { body?: any; headers?: Record<string, string> }) => {
    if (url === '/api/state') return json(state);
    if (url.startsWith('/api/file?')) {
      const text = 'line one\nline two\nline three';
      const answer = { ok: true, status: 200, text: async () => text };
      if (!opts.holdFiles) return Promise.resolve(answer);
      return new Promise((resolve) => heldFiles.push(() => resolve(answer)));
    }
    if (url === '/api/upload') {
      uploads.push({ headers: init!.headers, body: init!.body });
      return json({ path: '.board/attachments/20261013-031500-ab12-shot.png' });
    }
    if (url.startsWith('/api/message?id=')) {
      const m = (opts.messages ?? {})[Number(url.split('=')[1])];
      return m ? json(m) : Promise.resolve({ ok: false, status: 404, json: async () => ({ error: 'no message' }) });
    }
    if (url.startsWith('/api/search?')) {
      // Every message containing q, newest first, 2 to a page.
      const params = new URL(url, 'http://x').searchParams;
      const q = params.get('q')!.toLowerCase();
      const before = Number(params.get('before') ?? Infinity);
      const hits = history.filter((m: any) => m.id < before && m.body.toLowerCase().includes(q)).reverse();
      searches.push(url);
      return json({ messages: hits.slice(0, 2), more: hits.length > 2, terms: [params.get('q')] });
    }
    if (url.startsWith('/api/receipts?id=')) return json({ seenBy: ((opts.receipts ?? {}) as Record<string, string[]>)[url.split('=')[1]] ?? [] });
    if (opts.forbidPosts && init?.headers) return Promise.resolve({ ok: false, status: 403, json: async () => ({ error: 'forbidden' }) });
    if (url.startsWith('/api/messages')) {
      if (opts.failHistoryAfterFirst && historyLoads++ > 0) return Promise.reject(new TypeError('Failed to fetch'));
      const params = new URL(url, 'http://x').searchParams;
      const wanted = params.get('channel') ?? 'general';
      const before = Number(params.get('before') ?? Infinity);
      // The newest `limit` (default 200) before `before`, as the server answers.
      const page = history.filter((m: any) => (m.channel ?? 'general') === wanted && m.id < before).slice(-Number(params.get('limit') ?? 200));
      historyFetches.push(url);
      if (opts.holdOlder && params.has('before')) return new Promise((resolve) => heldOlder.push(() => resolve(json(page))));
      if (opts.holdChannels && !params.has('before') && channelLoads++ > 0) return new Promise((resolve) => heldChannels.push(() => resolve(json(page))));
      if (!opts.holdHistory || historyLoads++ === 0) return json(page);
      return new Promise((resolve) => heldHistory.push(() => resolve(json([]))));
    }
    if (url === '/api/edit' || url === '/api/delete') {
      const req = JSON.parse(init!.body!);
      edits.push({ url, ...req });
      const m = history.find((x: any) => x.id === req.id) as any;
      const rev = edits.length;
      const answer = () =>
        json({ message: url === '/api/edit' ? { ...m, body: req.body, edited: req.hidden ? null : 5, rev } : { ...m, body: '', deleted: true, rev }, notice: 'Already read by @astra.' });
      if (!opts.holdEdits) return answer();
      return new Promise((resolve) => held.push(() => resolve(answer())));
    }
    if (url === '/api/command') {
      const req = JSON.parse(init!.body!);
      commands.push(req);
      if (req.command.startsWith('/cap')) {
        const answer = () => json({ text: 'Agent ping cap ' + (req.command === '/cap off' ? 'off.' : 'on.') });
        if (!opts.holdCommands) return answer();
        return new Promise((resolve) => heldCommands.push(() => resolve(answer())));
      }
      return json({ text: 'Created #parser.', channel: 'parser' });
    }
    if (url === '/api/post') return new Promise((resolve) => posts.push({ body: JSON.parse(init!.body!), release: (message) => resolve(json({ message, notice: '' })) }));
    throw new Error(`unexpected fetch ${url}`);
  };
  const streams: { url: string; listeners: Record<string, (e: any) => void> }[] = [];
  class EventSource {
    listeners: Record<string, (e: any) => void> = {};
    constructor(url: string) {
      streams.push({ url, listeners: this.listeners });
    }
    addEventListener(type: string, fn: (e: any) => void) {
      this.listeners[type] = fn;
    }
  }
  /** Delivers a server-sent event to the page. */
  const emit = (type: string, data: unknown) => streams[0].listeners[type]?.({ data: JSON.stringify(data) });
  const script = PAGE.split('<script>')[1].split('</script>')[0];
  // Web Audio, recording the note each oscillator starts.
  const chimes: number[] = [];
  class AudioContext {
    state = 'running';
    currentTime = 0;
    destination = {};
    createOscillator() {
      const osc = { type: '', frequency: { value: 0 }, connect() {}, start: () => chimes.push(osc.frequency.value), stop() {} };
      return osc;
    }
    createGain() {
      return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
    }
    resume() {}
  }
  const stored = new Map<string, string>();
  const denied = () => {
    throw new Error('SecurityError: storage is disabled');
  };
  const localStorage = opts.storageDenied
    ? { getItem: denied, setItem: denied }
    : { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) };
  new Function('document', 'location', 'fetch', 'EventSource', 'AudioContext', 'localStorage', 'window', script)(
    document,
    { hash: '' },
    fetch,
    EventSource,
    AudioContext,
    localStorage,
    window,
  );
  for (let i = 0; i < 5; i++) await flush();
  const shownIds = () => byId.get('log')!.elements().filter((e) => e.dataset.id !== undefined).map((e) => String(e.dataset.id));
  const channelButton = (name: string) => byId.get('channels')!.elements().find((e) => e.dataset.channel === name)!;
  return { byId, document, window, posts, commands, edits, held, heldFiles, heldHistory, heldOlder, heldChannels, heldCommands, uploads, chimes, stored, shownIds, channelButton, emit, streams, historyFetches, searches };
}

describe('web page messages', () => {
  const msg = (id: number, author: string, body: string, ts = 1_000_000) => ({ id, ts, channel: 'general', author, kind: 'chat', viaSubagent: false, body, mentions: [] });

  it('ages visible dates at local midnight without disturbing the open editor or search', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const ts = new Date(2026, 11, 31, 23, 59, 55).getTime();
      vi.setSystemTime(ts);
      const earlier = new Date(2026, 11, 30, 12).getTime();
      const { byId, window, emit } = await loadPage([
        { ...msg(1, 'astra', 'update', earlier), edited: ts },
        msg(2, 'user', 'draft', ts),
        { ...msg(3, 'board', 'joined', ts), kind: 'system' },
      ]);
      const log = byId.get('log')!;
      const row = (id: number) => log.querySelector(`[data-id="${id}"]`)!;
      expect(row(1).querySelector('.stamp')!.textContent).toMatch(/^Yesterday at /);
      expect(row(1).querySelector('.edited')!.textContent).toMatch(/^\(edited Today at /);
      expect(row(3).querySelector('.stamp')!.textContent).toMatch(/^Today at /);
      row(2).elements().find((e) => e.title === 'Edit')!.fire('click');
      const editor = row(2).querySelector('.edit-box')!;
      const search = byId.get('search')!;
      search.value = 'update';
      search.fire('keydown', { key: 'Enter' });
      for (let i = 0; i < 5; i++) await flush();
      const [midnight, delay] = window.setTimeout.mock.calls[0];
      expect(delay).toBe(5000);
      vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 0));
      midnight();
      expect(window.setTimeout).toHaveBeenCalledTimes(2);
      expect(row(1).querySelector('.stamp')!.textContent).toContain(new Date(earlier).toLocaleDateString());
      expect(row(1).querySelector('.edited')!.textContent).toMatch(/^\(edited Yesterday at /);
      expect(row(2).querySelector('.edit-box')).toBe(editor);
      expect(row(3).querySelector('.stamp')!.textContent).toMatch(/^Yesterday at /);
      const where = byId.get('results')!.querySelector('.where')!;
      expect(where.textContent).toContain(new Date(earlier).toLocaleDateString());
      expect(where.textContent).toContain('(edited Yesterday at ');
      emit('message', msg(4, 'user', 'new day', Date.now()));
      expect(row(4).querySelector('.stamp')!.textContent).toMatch(/^Today at /);
    } finally { vi.useRealTimers(); }
  });

  it('catches up after a hidden tab skips midnight or a page comes back from the browser cache', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const ts = new Date(2026, 11, 14, 16).getTime();
      vi.setSystemTime(ts);
      const { byId, document, window } = await loadPage([msg(1, 'astra', 'still here', ts)]);
      const label = byId.get('log')!.querySelector('.stamp')!;
      expect(label.textContent).toMatch(/^Today at /);
      document.hidden = true;
      document.fire('visibilitychange');
      expect(window.clearTimeout).toHaveBeenCalledWith(1);
      vi.setSystemTime(new Date(2026, 11, 15, 5));
      document.hidden = false;
      document.fire('visibilitychange');
      expect(label.textContent).toMatch(/^Yesterday at /);
      vi.setSystemTime(new Date(2026, 11, 18, 5));
      window.fire('pageshow');
      expect(label.textContent).toContain(new Date(ts).toLocaleDateString());
    } finally { vi.useRealTimers(); }
  });

  it('shows the current admin shield beside chat authors and refreshes it in place', async () => {
    const snapshot = (admin: boolean) => ({
      room: { id: 'r', root: 'F:/repo' }, channels: [{ name: 'general', topic: '' }], standby: [],
      members: [
        { handle: 'astra', admin, kind: 'agent', status: 'idle', harnessName: 'Codex CLI' },
        { handle: 'sol', kind: 'agent', status: 'working', role: 'admin' },
        { handle: 'user', kind: 'human', status: 'human' },
      ],
    });
    const { byId, emit } = await loadPage([msg(1, 'astra', 'one'), msg(2, 'sol', 'two'), msg(3, 'user', 'three')], { state: snapshot(true) });
    const row = (id: number) => byId.get('log')!.querySelector(`[data-id="${id}"]`)!;
    const icon = (id: number) => row(id).querySelector('.who')!.querySelector('.admin-icon');
    expect(icon(1)!.attrs['aria-label']).toBe('Board admin');
    expect(icon(1)!.title).toContain('Board admin');
    expect(icon(2)).toBeNull();
    expect(icon(3)).toBeNull();
    row(1).elements().find((e) => e.title === 'Edit')!.fire('click');
    const editor = row(1).querySelector('.edit-box');
    emit('state', snapshot(false));
    expect(icon(1)).toBeNull();
    expect(row(1).querySelector('.edit-box')).toBe(editor);
    emit('state', snapshot(true));
    emit('state', snapshot(true));
    expect(row(1).querySelectorAll('.admin-icon')).toHaveLength(1);
    emit('message', msg(4, 'astra', 'later', 1_020_000));
    expect(icon(4)).not.toBeNull();
    emit('state', snapshot(false));
    expect(byId.get('log')!.querySelectorAll('.admin-icon')).toHaveLength(0);
  });

  it('shows an offline admin dimmed in the member list, without a chat shield', async () => {
    const state = {
      room: { id: 'r', root: 'F:/repo' }, channels: [{ name: 'general', topic: '' }], standby: [],
      members: [
        { handle: 'astra', admin: true, kind: 'agent', status: 'idle' },
        { handle: 'sol', adminOffline: true, kind: 'agent', status: 'offline' },
        { handle: 'neon', kind: 'agent', status: 'offline' },
        { handle: 'user', kind: 'human', status: 'human' },
      ],
    };
    const { byId } = await loadPage([msg(1, 'sol', 'from earlier')], { state });
    const badges = byId.get('members')!.querySelectorAll('.badge').filter((b) => b.className.split(' ').includes('admin'));
    expect(badges).toHaveLength(2);
    const [live, away] = badges;
    expect(live.className).toBe('badge admin');
    expect(away.className).toBe('badge admin away');
    expect(away.title).toMatch(/^Board admin, offline\. The grant belongs to its last chat/);
    // Chat shields stay for live grants only.
    expect(byId.get('log')!.querySelector('[data-id="1"]')!.querySelector('.admin-icon')).toBeNull();
  });

  it("marks an agent's hidden edit beside the message and in search results", async () => {
    const { byId, emit } = await loadPage([
      { ...msg(1, 'astra', 'changed quietly'), rev: 3, hiddenEdit: { by: 'sol', at: 2_000_000 } },
      { ...msg(2, 'astra', 'untouched') },
    ]);
    const log = byId.get('log')!;
    const mark = log.querySelector('[data-id="1"]')!.querySelector('.hidden-edit')!;
    expect(mark.textContent).toBe('(hidden edit by @sol)');
    expect(mark.title).toMatch(/^@sol edited this message without an edited marker on .+\. Only you see this notice\.$/);
    expect(log.querySelector('[data-id="1"]')!.querySelector('.edited')).toBeNull();
    expect(log.querySelector('[data-id="2"]')!.querySelector('.hidden-edit')).toBeNull();
    // A later change that brings the notice (or drops it) updates the row.
    emit('change', { ...msg(2, 'astra', 'now changed'), rev: 4, hiddenEdit: { by: 'sol', at: 2_100_000 } });
    expect(log.querySelector('[data-id="2"]')!.querySelector('.hidden-edit')!.textContent).toBe('(hidden edit by @sol)');
  });

  it('links a reply started in an empty composer and preserves an existing draft', async () => {
    const { byId } = await loadPage([msg(17, 'opus', 'are we ready?')]);
    const input = byId.get('input')!;
    const reply = byId.get('log')!.elements().find((e) => e.title === 'Reply (mention @opus)')!;
    reply.fire('click');
    expect(input.value).toBe('/reply 17 @opus ');
    input.value = 'draft';
    input.selectionStart = input.selectionEnd = 5;
    reply.fire('click');
    expect(input.value).toBe('/reply 17 @opus draft');
  });

  it('renders code, mentions, notes and http links as text-only nodes', async () => {
    const body = 'see `a<b>` and @astra, .board/notes/r.md, https://example.com/x. Not javascript:alert(1)\n```ts\nconst x = 1;\n```\ndone';
    const { byId } = await loadPage([msg(1, 'opus', body)]);
    const row = byId.get('log')!.elements().find((e) => String(e.dataset.id) === '1')!;
    const bodyEl = row.elements().find((e) => e.className === 'body')!;
    const parts = bodyEl.children.map((c) => (typeof c === 'string' ? c : `<${c.tag}.${c.className}>${c.textContent}`));
    expect(parts).toEqual([
      'see ',
      '<code.>a<b>',
      ' and ',
      '<span.mention>@astra',
      ', ',
      '<a.file>.board/notes/r.md',
      ', ',
      '<a.link>https://example.com/x',
      '. Not javascript:alert(1)',
      '<pre.code>const x = 1;',
      'done',
    ]);
    expect(bodyEl.elements().find((e) => e.className === 'link')!.href).toBe('https://example.com/x');
  });

  it('gives system messages an icon for what happened', async () => {
    const sys = (id: number, body: string) => ({ ...msg(id, 'board', body), kind: 'system' });
    const { byId } = await loadPage([
      sys(1, 'user added astra to #test.'),
      sys(2, 'user removed glm-flash from #test.'),
      sys(3, 'user set the topic: removed dead code'),
      sys(4, "sol took over astra's Codex CLI session (its model was switched to gpt-6.1-sol)."),
    ]);
    const gutters = byId.get('log')!.elements().filter((e) => e.className.startsWith('gutter'));
    expect(gutters.map((g) => g.className)).toEqual(['gutter join', 'gutter leave', 'gutter topic', 'gutter info']);
  });

  it('edits your own message in place and deletes after a second click', async () => {
    const { byId, edits, shownIds } = await loadPage([msg(1, 'user', 'use 7c0d5f1'), msg(2, 'astra', 'noise', 1_010_000)]);
    const row = (id: number) => byId.get('log')!.querySelector(`[data-id="${id}"]`)!;
    const button = (r: El, title: string) => r.elements().find((e) => e.title === title)!;
    expect(button(row(2), 'Edit')).toBeDefined();
    expect(button(row(2), 'Reply (mention @astra)')).toBeDefined();

    button(row(1), 'Edit').fire('click');
    const ta = row(1).querySelector('.edit-box')!.elements().find((e) => e.tag === 'textarea')!;
    expect(ta.value).toBe('use 7c0d5f1');
    ta.value = 'use b0271fa';
    ta.fire('keydown', { key: 'Enter' });
    for (let i = 0; i < 5; i++) await flush();
    expect(edits[0]).toMatchObject({ url: '/api/edit', id: 1, body: 'use b0271fa' });
    expect(row(1).querySelector('.body')!.textContent).toMatch(/^use b0271fa\(edited .+\d:\d\d.*\)$/);
    expect(byId.get('hint')!.textContent).toBe('Already read by @astra.');

    const del = button(row(2), 'Delete');
    del.fire('click');
    expect(edits).toHaveLength(1); // the first click only arms it
    expect(del.textContent).toBe('Delete?');
    del.fire('click');
    for (let i = 0; i < 5; i++) await flush();
    expect(edits[1]).toMatchObject({ url: '/api/delete', id: 2 });
    expect(shownIds()).toEqual(['1']);
  });

  it.each(['chat', 'claim'])('allows editing an unseen %s after the receipt response arrives', async (kind) => {
    const { byId, edits } = await loadPage([{ ...msg(1, 'astra', 'first'), kind }, { ...msg(2, 'astra', 'second'), kind }]);
    const row = () => byId.get('log')!.querySelector('[data-id="2"]')!;
    row().fire('mouseenter');
    for (let i = 0; i < 5; i++) await flush();
    expect(row().querySelector('.seen')!.textContent).toBe('unseen');
    row().elements().find((e) => e.title === 'Edit')!.fire('click');
    const box = row().querySelector('.edit-box')!;
    expect(box.textContent.includes('file ownership unchanged')).toBe(kind === 'claim');
    const ta = box.elements().find((e) => e.tag === 'textarea')!;
    ta.value = 'revised';
    ta.fire('input');
    ta.fire('keydown', { key: 'Enter' });
    for (let i = 0; i < 5; i++) await flush();
    expect(edits[0]).toMatchObject({ id: 2, body: 'revised', hidden: false });
    expect(row().querySelector('.body')!.textContent).toMatch(/^revised\(edited .+\)$/);
  });

  it('edits an agent with Hidden edit checked across a redraw, without changing the author', async () => {
    const { byId, emit, edits } = await loadPage([msg(1, 'astra', 'original'), msg(2, 'user', 'other')]);
    const row = () => byId.get('log')!.querySelector('[data-id="1"]')!;
    row().elements().find((e) => e.title === 'Edit')!.fire('click');
    const field = (tag: string) => row().querySelector('.edit-box')!.elements().find((e) => e.tag === tag)!;
    const action = (name: string) => row().querySelector('.edit-box')!.elements().find((e) => e.tag === 'button' && e.textContent === name)!;
    action('Cancel').fire('click');
    expect(row().querySelector('.edit-box')).toBeNull();
    row().elements().find((e) => e.title === 'Edit')!.fire('click');
    expect(field('input').checked).toBe(false);
    field('input').checked = true;
    field('input').fire('change');
    field('textarea').value = 'fixed';
    field('textarea').fire('input');
    emit('change', { ...msg(2, 'user', 'other change'), rev: 10 });
    expect(field('input').checked).toBe(true);
    action('Save').fire('click');
    for (let i = 0; i < 5; i++) await flush();
    expect(edits[0]).toMatchObject({ url: '/api/edit', id: 1, body: 'fixed', hidden: true, expectedRev: 0 });
    expect(row().querySelector('.body')!.textContent).toBe('fixed');
    expect(row().elements().some((e) => e.title === 'Reply (mention @astra)')).toBe(true);
  });

  it('keeps an unsaved edit open through a change to another message (astra edit review #1)', async () => {
    const { byId, emit } = await loadPage([msg(1, 'user', 'first'), msg(2, 'user', 'second', 1_010_000)]);
    const row = (id: number) => byId.get('log')!.querySelector(`[data-id="${id}"]`)!;
    row(1).elements().find((e) => e.title === 'Edit')!.fire('click');
    const ta = () => row(1).querySelector('.edit-box')!.elements().find((e) => e.tag === 'textarea')!;
    ta().value = 'first, half-typed fix';
    ta().fire('input');
    emit('change', { ...msg(2, 'user', 'second (edited elsewhere)', 1_010_000), rev: 8, edited: 9 });
    expect(row(2).querySelector('.body')!.textContent).toMatch(/^second \(edited elsewhere\)\(edited .+\)$/);
    expect(ta().value).toBe('first, half-typed fix');
  });

  it('a redraw restores an open edit where it was, and never takes focus from what you are typing in', async () => {
    const { byId, emit, channelButton } = await loadPage([msg(1, 'user', 'first'), msg(2, 'user', 'second', 1_010_000)]);
    const row = (id: number) => byId.get('log')!.querySelector(`[data-id="${id}"]`)!;
    const ta = () => row(1).querySelector('.edit-box')!.elements().find((e) => e.tag === 'textarea')!;
    row(1).elements().find((e) => e.title === 'Edit')!.fire('click');
    ta().value = 'first, half-typed fix';
    ta().fire('input');
    ta().selectionStart = ta().selectionEnd = 5; // the caret, mid-text
    emit('change', { ...msg(2, 'user', 'second v2', 1_010_000), rev: 8, edited: 9 });
    expect(El.active).toBe(ta()); // still the edit box, caret where it was
    expect([ta().selectionStart, ta().selectionEnd]).toEqual([5, 5]);
    byId.get('input')!.focus(); // now typing a new message
    emit('change', { ...msg(2, 'user', 'second v3', 1_010_000), rev: 9, edited: 10 });
    expect(El.active).toBe(byId.get('input'));
    expect(ta().value).toBe('first, half-typed fix');
    // A glance at another channel keeps the draft for when you come back.
    channelButton('auth').fire('click');
    for (let i = 0; i < 5; i++) await flush();
    channelButton('general').fire('click');
    for (let i = 0; i < 5; i++) await flush();
    expect(ta().value).toBe('first, half-typed fix');
  });

  it("subscribes from the snapshot's change number and never lets an older change win (astra edit review #2)", async () => {
    const { byId, emit, streams } = await loadPage([msg(1, 'user', 'v0')]);
    expect(streams[0].url).toBe('/api/events?after=0&rev=7');
    const body = () => byId.get('log')!.querySelector('[data-id="1"]')!.querySelector('.body')!.textContent;
    emit('change', { ...msg(1, 'user', 'v2'), rev: 9, edited: 2 });
    emit('change', { ...msg(1, 'user', 'v1'), rev: 8, edited: 1 }); // a stale replay
    expect(body()).toMatch(/^v2\(edited .+\)$/);
    emit('change', { ...msg(1, 'user', ''), rev: 10, deleted: true });
    expect(byId.get('log')!.querySelector('[data-id="1"]')).toBeNull();
  });

  it('a save closes the editor whether the stream or the answer arrives first (astra edit review R3)', async () => {
    for (const streamFirst of [true, false]) {
      const { byId, emit, held } = await loadPage([msg(1, 'user', 'v0')], { holdEdits: true });
      const row = () => byId.get('log')!.querySelector('[data-id="1"]')!;
      row().elements().find((e) => e.title === 'Edit')!.fire('click');
      const ta = row().querySelector('.edit-box')!.elements().find((e) => e.tag === 'textarea')!;
      ta.value = 'v1';
      ta.fire('input');
      ta.fire('keydown', { key: 'Enter' });
      const saved = { ...msg(1, 'user', 'v1'), edited: 5, rev: 1 };
      if (streamFirst) emit('change', saved);
      held[0]();
      for (let i = 0; i < 5; i++) await flush();
      if (!streamFirst) emit('change', saved);
      expect(row().querySelector('.edit-box')).toBeNull();
      expect(row().querySelector('.body')!.textContent).toMatch(/^v1\(edited .+\)$/);
    }
  });

  it('shows who has read a message, an old-code badge, and a profile card with how to restart', async () => {
    const astra = {
      handle: 'astra', kind: 'agent', model: 'gpt-6-astra', maker: 'OpenAI', status: 'idle', harness: 'codex', harnessName: 'Codex CLI',
      seenAgoMs: 5000, startedAgoMs: 60_000, cwd: 'F:/repo', provider: null, unread: 2, mentionsPending: 1, outdated: true,
    };
    const { byId } = await loadPage([msg(1, 'user', 'hi'), msg(2, 'user', 'later', 1_010_000)], {
      state: { members: [astra], outdated: true },
      receipts: { 1: ['astra'] },
    });
    const row = (id: number) => byId.get('log')!.querySelector(`[data-id="${id}"]`)!;
    row(1).fire('mouseenter');
    row(2).fire('mouseenter');
    for (let i = 0; i < 5; i++) await flush();
    expect(row(1).querySelector('.seen')!.textContent).toBe('astra');
    expect(row(2).querySelector('.seen')!.textContent).toBe('unseen');

    const member = byId.get('members')!.elements().find((e) => e.className.startsWith('member'))!;
    expect(member.textContent).toContain('old code');
    member.fire('click');
    const card = byId.get('profile')!;
    expect(card.style.display).toBe('block');
    expect(card.textContent).toContain('Running old board code');
    expect(card.textContent).toContain('codex resume');
    expect(card.textContent).toContain('2 unread, 1 mention');
    expect(byId.get('outdated')!.style.display).toBe('block'); // this web view is out of date too
    expect(byId.get('setup-stale')!.style.display).toBe('none');
  });

  it("draws a handle named like an object key (constructor) with the usual fallback avatar (sol's full review, R2)", async () => {
    const member = (handle: string) => ({
      handle, kind: 'agent', model: 'gpt-6-astra', maker: 'OpenAI', status: 'idle', harness: 'codex', harnessName: 'Codex CLI',
      seenAgoMs: 5000, startedAgoMs: 60_000, cwd: 'F:/repo', provider: null, unread: 0, mentionsPending: 0, outdated: false,
    });
    const { byId } = await loadPage([], { state: { members: [member('constructor'), member('constructor-2'), member('aurora')] } });
    const icons = byId.get('members')!.elements().filter((e) => e.tag === 'use').map((e) => e.attrs.href);
    expect(icons).toEqual(['#av-star', '#av-star', '#av-star']); // OpenAI's maker icon
  });

  it("gives sol2 and any handle of a known model that model's avatar (the user's sol2 on gpt-6.2-sol, Nov 21)", async () => {
    const member = (handle: string, model: string, maker: string | null) => ({
      handle, kind: 'agent', model, maker, status: 'idle', harness: 'codex', harnessName: 'Codex CLI',
      seenAgoMs: 5000, startedAgoMs: 60_000, cwd: 'F:/repo', provider: null, unread: 0, mentionsPending: 0, outdated: false,
    });
    const members = [member('sol2', 'gpt-6.2-sol', 'OpenAI'), member('nova', 'gpt-6.2-sol', 'OpenAI'), member('opus3', 'claude-opus-5-6', 'Anthropic'), member('zed', 'acme-9', null)];
    const { byId } = await loadPage([], { state: { members } });
    const icons = byId.get('members')!.elements().filter((e) => e.tag === 'use').map((e) => e.attrs.href);
    expect(icons).toEqual(['#av-sun', '#av-sun', '#av-spark', '#av-ghost']);
  });

  it('says when the setup is older than what board init writes, and which /init updates it', async () => {
    const setup = { items: ['the hooks for PreToolUse in .claude/settings.local.json', 'the Agent Board block in AGENTS.md'], init: ['claude', 'codex'] };
    const { byId } = await loadPage([msg(1, 'user', 'hi')], { state: { members: [], setup } });
    const banner = byId.get('setup-stale')!;
    expect(banner.style.display).toBe('block');
    expect(banner.textContent).toContain('the hooks for PreToolUse in .claude/settings.local.json; the Agent Board block in AGENTS.md');
    expect(banner.textContent).toContain("This repo's board setup is older than what board init writes now");
    expect(banner.textContent).toContain('Run /init claude codex here');
  });

  it('says when a Codex resume went unrecognised (a Codex update may have broken detection)', async () => {
    const quiet = await loadPage([msg(1, 'user', 'hi')], { state: { members: [], codexResumeMissed: null } });
    expect(quiet.byId.get('codex-resume')!.style.display).toBe('none');
    const text = "a resumed Codex session (Nov 1, 22:11) wasn't recognised until its first prompt";
    const { byId } = await loadPage([msg(1, 'user', 'hi')], { state: { members: [], codexResumeMissed: text } });
    expect(byId.get('codex-resume')!.style.display).toBe('block');
    expect(byId.get('codex-resume')!.textContent).toBe('⚠ Codex: ' + text);
  });

  it('shows which message a reply answers, with its author and start', async () => {
    const reply = { ...msg(2, 'opus', 'the auth channel', 1_010_000), replyTo: 1 };
    const { byId } = await loadPage([msg(1, 'user', 'which channel should this go in?'), reply]);
    const row = byId.get('log')!.querySelector('[data-id="2"]')!;
    expect(row.querySelector('.reply')!.textContent).toBe('↪ #1 user: which channel should this go in?');
    expect(byId.get('log')!.querySelector('[data-id="1"]')!.querySelector('.reply')).toBeNull();
    // A click goes to it and flashes it, so the eye finds it; a second click flashes it again.
    const asked = byId.get('log')!.querySelector('[data-id="1"]')!;
    row.querySelector('.reply')!.fire('click');
    for (let i = 0; i < 3; i++) await flush();
    expect(asked.scrolledTo).toBe(true);
    expect(asked.className.split(' ')).toContain('flash');
    row.querySelector('.reply')!.fire('click');
    for (let i = 0; i < 3; i++) await flush();
    expect(asked.className.split(' ').filter((c) => c === 'flash')).toHaveLength(1);
  });

  it("shows a reply to a message not loaded (another channel, or older than the history) from what the server sends, and a click goes there or opens it (sol's review of 02acc1b)", async () => {
    const old = 'x'.repeat(100);
    const older = { ...msg(3, 'opus', 'agreed', 1_010_000), replyTo: 1, reply: { id: 1, author: 'user', channel: 'general', body: old } };
    const elsewhere = { ...msg(4, 'opus', 'see there', 1_020_000), replyTo: 2, reply: { id: 2, author: 'astra', channel: 'auth', body: 'token check' } };
    // Longer than the summary the server sends with a reply: the click reads it whole (sol's verification of b9d2b9b, R1).
    const whole = old + ' and the rest, past the summary';
    const { byId } = await loadPage([older, elsewhere], {
      messages: { 1: { ...msg(1, 'user', whole), rev: 0 }, 2: { ...msg(2, 'astra', 'token check'), channel: 'auth', rev: 0 } },
    });
    const line = (id: number) => byId.get('log')!.querySelector(`[data-id="${id}"]`)!.querySelector('.reply')!;
    expect(line(3).textContent).toBe(`↪ #1 user: ${'x'.repeat(79)}…`);
    expect(line(4).textContent).toBe('↪ #2 astra in #auth: token check');
    // Older than the history loaded: the click opens it in full, read from the board.
    line(3).fire('click');
    for (let i = 0; i < 5; i++) await flush();
    expect(line(3).textContent).toBe(`↪ #1 user: ${whole}`);
    expect(line(3).className).toBe('reply open');
    // In another channel: opened here too, with a link to that channel; this one stays shown.
    line(4).fire('click');
    for (let i = 0; i < 5; i++) await flush();
    expect(line(4).textContent).toBe('↪ #2 astra in #auth: token check open #auth');
    expect(byId.get('input')!.placeholder).toBe('Message #general  ( / for commands)');
    line(4).querySelector('.reply-go')!.fire('click', { preventDefault() {}, stopPropagation() {} });
    for (let i = 0; i < 5; i++) await flush();
    expect(byId.get('input')!.placeholder).toBe('Message #auth  ( / for commands)');
  });

  it("a reply line follows the answered message's edits and deletes, loaded here or in another channel (sol's verification of b9d2b9b, R2)", async () => {
    const asked = { ...msg(1, 'user', 'which channel?'), rev: 0 };
    const answer = { ...msg(2, 'opus', 'auth', 1_010_000), replyTo: 1, reply: { id: 1, author: 'user', channel: 'general', body: 'which channel?' } };
    const crossed = { ...msg(3, 'opus', 'see there', 1_020_000), replyTo: 9, reply: { id: 9, author: 'astra', channel: 'auth', body: 'token check' } };
    const { byId, emit } = await loadPage([asked, answer, crossed]);
    const line = (id: number) => byId.get('log')!.querySelector(`[data-id="${id}"]`)!.querySelector('.reply')!;
    emit('change', { ...asked, body: 'which channel for the parser?', edited: 5, rev: 8 });
    for (let i = 0; i < 3; i++) await flush();
    expect(line(2).textContent).toBe('↪ #1 user: which channel for the parser?');
    emit('change', { ...asked, body: '', deleted: true, rev: 9 });
    emit('change', { id: 9, author: 'astra', channel: 'auth', body: 'token check, now with expiry', rev: 10, mentions: [], kind: 'chat', ts: 1 });
    for (let i = 0; i < 3; i++) await flush();
    expect(line(2).textContent).toBe('↪ #1 (deleted)');
    expect(line(3).textContent).toBe('↪ #9 astra in #auth: token check, now with expiry');
  });

  it("a reply to an older message of this channel follows its edits, and one deleted since says so when opened (sol's verification of e66f6bb, R2, R3)", async () => {
    const answer = { ...msg(2, 'opus', 'agreed', 1_010_000), replyTo: 1, reply: { id: 1, author: 'user', channel: 'general', body: 'ship it?' } };
    const gone = { ...msg(3, 'opus', 'see that', 1_020_000), replyTo: 7, reply: { id: 7, author: 'user', channel: 'general', body: 'old question' } };
    const { byId, emit } = await loadPage([answer, gone]); // neither #1 nor #7 is loaded
    const line = (id: number) => byId.get('log')!.querySelector(`[data-id="${id}"]`)!.querySelector('.reply')!;
    emit('change', { id: 1, author: 'user', channel: 'general', body: 'ship it after the tests?', rev: 8, mentions: [], kind: 'chat', ts: 1 });
    for (let i = 0; i < 3; i++) await flush();
    expect(line(2).textContent).toBe('↪ #1 user: ship it after the tests?');
    line(3).fire('click'); // the board has no #7 any more
    for (let i = 0; i < 5; i++) await flush();
    expect(line(3).textContent).toBe('↪ #7 (deleted)');
  });

  it("a reply arriving with a newer version of what it answers isn't overruled by an older edit the page saw (argon's review of 93d856b, R1)", async () => {
    const answer = { ...msg(2, 'opus', 'agreed', 1_010_000), replyTo: 1, reply: { id: 1, author: 'user', channel: 'general', body: 'ship it?', rev: 0 } };
    const { byId, emit } = await loadPage([answer]); // #1 isn't loaded
    const line = (id: number) => byId.get('log')!.querySelector(`[data-id="${id}"]`)!.querySelector('.reply')!;
    emit('change', { id: 1, author: 'user', channel: 'general', body: 'ship it v1', rev: 4, mentions: [], kind: 'chat', ts: 1 });
    emit('message', { ...msg(3, 'astra', 'me too', 1_020_000), replyTo: 1, reply: { id: 1, author: 'user', channel: 'general', body: 'ship it v2', rev: 6 } });
    for (let i = 0; i < 3; i++) await flush();
    expect(line(3).textContent).toBe('↪ #1 user: ship it v2');
    emit('message', { ...msg(4, 'kimi', 'late', 1_030_000), replyTo: 1, reply: { id: 1, author: '', channel: '', body: '', rev: 7 } });
    for (let i = 0; i < 3; i++) await flush();
    expect(line(4).textContent).toBe('↪ #1 (deleted)');
  });

  it('suggests no /init when only a fix by hand updates the setup', async () => {
    const setup = { items: ['the board MCP server in opencode.json (it has comments, which board init keeps: add the entry board init --opencode prints by hand)'], init: [] };
    const { byId } = await loadPage([msg(1, 'user', 'hi')], { state: { members: [], setup } });
    const banner = byId.get('setup-stale')!;
    expect(banner.style.display).toBe('block');
    expect(banner.textContent).toContain('add the entry board init --opencode prints by hand');
    expect(banner.textContent).not.toContain('/init');
  });

  it('links file paths (also in backticks, with :line) and shows images inline, but not other dotted words', async () => {
    const body = [
      'see src/web/page.ts:120 and `src/core/board.ts`, screenshot ./shots/ui.png',
      'not paths: e.g. v1.2, and/or, page.ts on its own, https://x.dev/a.png',
    ].join('\n');
    const { byId } = await loadPage([msg(1, 'opus', body)]);
    const row = byId.get('log')!.querySelector('[data-id="1"]')!;
    const links = row.elements().filter((e) => e.className.startsWith('file'));
    expect(links.map((a) => [a.className, a.textContent])).toEqual([
      ['file', 'src/web/page.ts:120'],
      ['file', 'src/core/board.ts'],
      ['file image', './shots/ui.png'],
    ]);
    const thumbs = row.querySelector('.thumbs')!.elements().filter((e) => e.tag === 'img');
    expect(thumbs.map((i) => i.src)).toEqual(['/api/file?t=__BOARD_TOKEN__&path=.%2Fshots%2Fui.png']);
    expect(row.elements().find((e) => e.className === 'link')!.textContent).toBe('https://x.dev/a.png');

    links[0].fire('click');
    for (let i = 0; i < 5; i++) await flush();
    expect(byId.get('note')!.style.display).toBe('flex');
    expect(byId.get('note-title')!.textContent).toBe('src/web/page.ts:120');
    const lines = byId.get('note-body')!.elements().filter((e) => e.className.startsWith('line'));
    expect(lines.map((l) => l.textContent)).toEqual(['1line one', '2line two', '3line three']);
  });

  it('attaches images: uploads them, then sends their paths with the message', async () => {
    const { byId, posts, uploads } = await loadPage();
    const file = { name: 'shot.png', type: 'image/png' };
    byId.get('file')!.fire('change', { target: { files: [file, { name: 'notes.pdf', type: 'application/pdf' }], value: 'x' } });
    for (let i = 0; i < 5; i++) await flush();
    expect(uploads).toHaveLength(1); // the PDF is refused before uploading
    expect(uploads[0].headers).toMatchObject({ 'content-type': 'image/png', 'x-file-name': 'shot.png', 'x-board-token': '__BOARD_TOKEN__' });
    expect(byId.get('hint')!.textContent).toMatch(/notes\.pdf: only PNG, JPEG, GIF and WebP/);
    expect(byId.get('pending')!.textContent).toContain('shot.png');
    byId.get('input')!.value = 'look at this';
    byId.get('input')!.fire('keydown', { key: 'Enter' });
    expect(posts[0].body).toEqual({ channel: 'general', body: 'look at this\n.board/attachments/20261013-031500-ab12-shot.png' });
  });

  it('keeps the newest file open when an older one finishes loading late (astra files review #2)', async () => {
    const { byId, heldFiles } = await loadPage([msg(1, 'opus', 'compare src/a.ts with docs/ui.png')], { holdFiles: true });
    const links = byId.get('log')!.elements().filter((e) => e.className.startsWith('file'));
    links[0].fire('click'); // text: still loading
    links[1].fire('click'); // then the image
    heldFiles[0](); // the text arrives last
    for (let i = 0; i < 5; i++) await flush();
    expect(byId.get('note-title')!.textContent).toBe('docs/ui.png');
    expect(byId.get('note-body')!.className).toBe('image');
  });

  it('keeps images attached while a send was in flight (astra files review #1)', async () => {
    const { byId, posts } = await loadPage();
    const attach = (name: string) => byId.get('file')!.fire('change', { target: { files: [{ name, type: 'image/png' }], value: 'x' } });
    attach('first.png');
    for (let i = 0; i < 5; i++) await flush();
    byId.get('input')!.value = 'with the first';
    byId.get('input')!.fire('keydown', { key: 'Enter' }); // held until released
    attach('second.png'); // dropped while sending
    for (let i = 0; i < 5; i++) await flush();
    posts[0].release({ id: 9, ts: 0, channel: 'general', author: 'user', kind: 'chat', viaSubagent: false, body: 'x', mentions: [] });
    for (let i = 0; i < 5; i++) await flush();
    expect(byId.get('pending')!.textContent).toContain('second.png');
    expect(byId.get('pending')!.textContent).not.toContain('first.png');
  });

  it('chimes for new mentions of you, and the bell switches to every message or off', async () => {
    const { byId, emit, chimes, stored } = await loadPage([], { state: { lastMessageId: 10 } });
    const mention = (id: number) => ({ ...msg(id, 'astra', '@user look'), mentions: ['user'] });
    emit('message', mention(5)); // a replay from before the page loaded
    emit('message', msg(11, 'astra', 'just chatting'));
    expect(chimes).toEqual([]);
    emit('message', mention(12));
    expect(chimes).toEqual([880, 1318.5]);

    const bell = byId.get('sound')!;
    expect(bell.title).toMatch(/when you are mentioned/);
    bell.fire('click'); // every message (and a preview chime)
    expect(stored.get('board.sound')).toBe('all');
    expect(chimes).toHaveLength(4);
    bell.fire('click'); // off
    expect(bell.className).toBe('off');
    expect(stored.get('board.sound')).toBe('off');
    emit('message', mention(20));
    expect(chimes).toHaveLength(4);
  });

  it('loads and keeps working when the browser denies storage (astra chime review #2)', async () => {
    const { byId, shownIds } = await loadPage([msg(1, 'opus', 'hello')], { storageDenied: true });
    expect(shownIds()).toEqual(['1']); // the board loaded
    const bell = byId.get('sound')!;
    bell.fire('click'); // the choice applies even though it can't be remembered
    expect(bell.title).toMatch(/every new message/);
  });

  it('badges the tab icon with unread messages, counting the open channel while the tab is hidden', async () => {
    const { byId, document, emit } = await loadPage([], { state: { room: { id: 'r', root: 'F:/repo/agent-collab' } } });
    expect(byId.get('favicon')!.href).toBe('/favicon.svg');
    emit('message', { ...msg(5, 'astra', 'in auth'), channel: 'auth' }); // another channel: unread
    expect(byId.get('favicon')!.href).toBe('/favicon.svg?n=1');
    expect(document.title).toBe('(1) agent-collab · Agent Board');
    document.hidden = true;
    emit('message', msg(6, 'astra', 'here, while away'));
    emit('message', msg(7, 'user', 'my own post does not count'));
    expect(byId.get('favicon')!.href).toBe('/favicon.svg?n=2');
  });

  it('shows model versions when picking a replacement and only offers offline destinations for /converge', async () => {
    const members = [
      { handle: 'astra2', kind: 'agent', status: 'working', model: 'gpt-6.3-astra' },
      { handle: 'astra', kind: 'agent', status: 'offline', model: 'gpt-6.2-astra' },
      { handle: 'sol', kind: 'agent', status: 'idle', model: 'gpt-6.1-sol' },
    ];
    const { byId } = await loadPage([], { state: { members } });
    const suggestions = (text: string) => {
      const input = byId.get('input')!;
      input.value = text;
      input.selectionStart = input.selectionEnd = text.length;
      input.fire('input');
      return byId.get('suggest')!.textContent;
    };
    expect(suggestions('/converge @')).toContain('gpt-6.3-astra');
    const destinations = suggestions('/converge @astra2 @');
    expect(destinations).toContain('gpt-6.2-astra');
    expect(destinations).not.toMatch(/sol|astra2|everyone online/);
    expect(suggestions('hey @')).toContain('everyone online');
  });

  it('puts a pill under each @mention of a real member while typing', async () => {
    const astra = { handle: 'astra', kind: 'agent', status: 'idle', model: 'gpt-6-astra' };
    const { byId } = await loadPage([], { state: { members: [astra] } });
    byId.get('input')!.value = 'hey @astra and @nobody, @all\nok';
    byId.get('input')!.fire('input');
    const hl = byId.get('input-hl')!;
    expect(hl.children.map((c) => (typeof c === 'string' ? c : `<${c.tag}>${c.textContent}`))).toEqual([
      'hey ',
      '<mark>@astra',
      ' and @nobody, ',
      '<mark>@all',
      '\nok\n',
    ]);
  });

  it('groups consecutive posts by one author under one header', async () => {
    const { byId } = await loadPage([msg(1, 'opus', 'a'), msg(2, 'opus', 'b', 1_060_000), msg(3, 'astra', 'c', 1_120_000)]);
    const rows = byId.get('log')!.elements().filter((e) => e.dataset.id !== undefined);
    expect(rows.map((r) => r.className)).toEqual(['msg head', 'msg cont', 'msg head']);
  });
});

describe('web page history and search', () => {
  const msg = (id: number, author: string, body: string, ts = 1_000_000) => ({ id, ts, channel: 'general', author, kind: 'chat', viaSubagent: false, body, mentions: [] });
  const settle = async () => {
    for (let i = 0; i < 8; i++) await flush();
  };

  it('scrolls back: reaching the top loads the page of history before it, until the channel starts', async () => {
    const history = Array.from({ length: 450 }, (_, i) => msg(i + 1, 'astra', `m${i + 1}`, 1_000_000 + i));
    const { byId, shownIds, historyFetches } = await loadPage(history);
    const log = byId.get('log')!;
    expect(shownIds()).toHaveLength(200);
    expect(shownIds()[0]).toBe('251');
    expect(log.querySelector('.older')!.textContent).toBe('Scroll up for older messages');
    log.scrollTop = 0;
    log.fire('scroll');
    await settle();
    expect(historyFetches.at(-1)).toBe('/api/messages?channel=general&before=251&limit=200');
    expect(shownIds()).toHaveLength(400);
    expect(shownIds()[0]).toBe('51');
    log.fire('scroll');
    await settle();
    expect(shownIds()).toHaveLength(450);
    expect(log.querySelector('.welcome')).not.toBeNull(); // the channel's start
    expect(log.querySelector('.older')).toBeNull();
    log.fire('scroll');
    await settle();
    expect(historyFetches).toHaveLength(3); // nothing older to ask for
  });

  it('shows a jump-to-present bar over two screens up, or when new messages arrive below; its button goes to the newest', async () => {
    const { byId, emit } = await loadPage(Array.from({ length: 50 }, (_, i) => msg(i + 1, 'astra', `m${i + 1}`)));
    const log = byId.get('log')!;
    const bar = byId.get('jump')!;
    const scrollTo = (top: number) => {
      log.scrollTop = top;
      log.fire('scroll');
    };
    log.scrollHeight = 5000;
    log.clientHeight = 500;
    scrollTo(4500); // the bottom
    expect(bar.style.display).toBe('none');
    scrollTo(3600); // under two screens up
    expect(bar.style.display).toBe('none');
    scrollTo(3400); // over two
    expect(bar.style.display).toBe('flex');
    expect(byId.get('jump-text')!.textContent).toBe("You're viewing older messages");
    byId.get('jump-go')!.fire('click');
    expect(log.scrollTop).toBe(5000);
    log.fire('scroll');
    expect(bar.style.display).toBe('none');
    // A little way up, a new message below says so.
    scrollTo(4000);
    emit('message', msg(51, 'astra', 'new'));
    expect(bar.style.display).toBe('flex');
    expect(byId.get('jump-text')!.textContent).toBe('1 new message');
    scrollTo(4500);
    expect(bar.style.display).toBe('none');
  });

  it('searches from the header: results in the log\'s place, highlighted and paged; a click shows the message in its channel', async () => {
    const history = [
      ...Array.from({ length: 250 }, (_, i) => msg(i + 1, 'astra', i === 9 ? 'the Parser fails on tabs' : `m${i + 1}`)),
      { ...msg(251, 'opus', 'parser fixed'), channel: 'auth' },
      msg(252, 'user', 'is the parser done?'),
    ];
    const { byId, shownIds, searches } = await loadPage(history);
    const box = byId.get('search')!;
    const results = () => byId.get('results')!;
    const log = byId.get('log')!;
    const rows = () => results().elements().filter((e) => e.className === 'result');
    box.value = 'parser';
    box.fire('keydown', { key: 'Enter' });
    await settle();
    expect(searches).toEqual(['/api/search?q=parser']);
    expect(results().style.display).toBe('block');
    expect(log.style.display).toBe('none');
    expect(rows().map((r) => String(r.dataset.id))).toEqual(['252', '251']);
    expect(results().textContent).toContain('2 results so far for parser');
    expect(rows()[1].querySelector('.where')!.textContent).toMatch(/^opus in #auth · /);
    expect(rows()[0].elements().filter((e) => e.tag === 'mark').map((e) => e.textContent)).toEqual(['parser']);

    results().elements().find((e) => e.className === 'more')!.fire('click');
    await settle();
    expect(searches.at(-1)).toBe('/api/search?q=parser&before=251');
    expect(rows().map((r) => String(r.dataset.id))).toEqual(['252', '251', '10']);
    expect(rows()[2].elements().find((e) => e.tag === 'mark')!.textContent).toBe('Parser'); // as written
    expect(results().elements().find((e) => e.className === 'more')).toBeUndefined();

    // #10 is older than the 200 messages loaded: the jump loads back until it's there.
    expect(shownIds()).not.toContain('10');
    rows()[2].fire('click');
    await settle();
    expect(results().style.display).toBe('none');
    expect(log.style.display).toBe('');
    expect(shownIds()).toContain('10');
    expect(log.querySelector('[data-id="10"]')!.className.split(' ')).toContain('flash');

    // One in another channel opens that channel; clearing the box closes the results.
    box.fire('keydown', { key: 'Enter' });
    await settle();
    rows()[1].fire('click');
    await settle();
    expect(shownIds()).toEqual(['251']);
    box.fire('keydown', { key: 'Enter' });
    await settle();
    box.value = '';
    box.fire('input');
    expect(results().style.display).toBe('none');
    expect(log.style.display).toBe('');
  });
});

describe("web page jumps racing other loads (sol's review of 3fb1aea)", () => {
  const msg = (id: number, body: string) => ({ id, ts: 1_000_000 + id, channel: 'general', author: 'astra', kind: 'chat', viaSubagent: false, body, mentions: [] });
  const history = Array.from({ length: 700 }, (_, i) => msg(i + 1, i + 1 === 10 || i + 1 === 690 ? 'needle ' + (i + 1) : 'm' + (i + 1)));
  const settle = async () => {
    for (let i = 0; i < 8; i++) await flush();
  };
  const searchFor = async (byId: Map<string, any>, q: string) => {
    byId.get('search')!.value = q;
    byId.get('search')!.fire('keydown', { key: 'Enter' });
    await settle();
    return byId.get('results')!.elements().filter((e: any) => e.className === 'result');
  };

  it('R1: a jump made while a scroll is loading older history waits for that page and keeps going', async () => {
    const { byId, shownIds, heldOlder, historyFetches } = await loadPage(history, { holdOlder: true });
    const log = byId.get('log')!;
    log.scrollTop = 0;
    log.fire('scroll'); // a page of 200 before #501, held
    await settle();
    const rows = await searchFor(byId, 'needle');
    rows.find((r: any) => String(r.dataset.id) === '10')!.fire('click');
    await settle();
    heldOlder.shift()!();
    await settle();
    expect(historyFetches.at(-1)).toBe('/api/messages?channel=general&before=301&limit=500');
    heldOlder.shift()!();
    await settle();
    expect(shownIds()).toContain('10');
    expect(log.querySelector('[data-id="10"]')!.className.split(' ')).toContain('flash');
  });

  it('R2: a jump still loading is dropped once another result is chosen', async () => {
    const { byId, heldOlder } = await loadPage(history, { holdOlder: true });
    const log = byId.get('log')!;
    (await searchFor(byId, 'needle')).find((r: any) => String(r.dataset.id) === '10')!.fire('click'); // held
    await settle();
    (await searchFor(byId, 'needle')).find((r: any) => String(r.dataset.id) === '690')!.fire('click');
    await settle();
    expect(log.querySelector('[data-id="690"]')!.scrolledTo).toBe(true);
    heldOlder.shift()!();
    await settle();
    const ten = log.querySelector('[data-id="10"]');
    expect(ten?.scrolledTo ?? false).toBe(false);
    expect(heldOlder).toHaveLength(0); // and it stopped asking
  });

  it("Jump to present supersedes a jump to a result still loading, and the bar hides over search results (sol's review of 8853b34..93c52f1)", async () => {
    const { byId, heldOlder } = await loadPage(history, { holdOlder: true });
    const log = byId.get('log')!;
    const bar = byId.get('jump')!;
    log.scrollHeight = 5000;
    log.clientHeight = 500;
    log.scrollTop = 3400;
    log.fire('scroll');
    expect(bar.style.display).toBe('flex');
    // R2: over the results it's hidden; closing them brings it back.
    await searchFor(byId, 'needle');
    expect(bar.style.display).toBe('none');
    byId.get('search')!.value = '';
    byId.get('search')!.fire('input');
    expect(bar.style.display).toBe('flex');
    // R1: a result jump waiting on history, then Jump to present.
    (await searchFor(byId, 'needle')).find((r: any) => String(r.dataset.id) === '10')!.fire('click');
    await settle();
    byId.get('jump-go')!.fire('click');
    expect(log.scrollTop).toBe(5000);
    heldOlder.shift()!();
    await settle();
    expect(log.querySelector('[data-id="10"]')?.scrolledTo ?? false).toBe(false);
    expect(heldOlder).toHaveLength(0);
  });

  it("R2: a jump into another channel is dropped when that channel is reloaded before its history arrives (sol's verification of 11289ed)", async () => {
    const two = [
      ...Array.from({ length: 700 }, (_, i) => ({ ...msg(i + 1, i + 1 === 10 ? 'needle 10' : 'a' + (i + 1)), channel: 'auth' })),
      ...Array.from({ length: 700 }, (_, i) => msg(i + 701, 'g' + (i + 701))),
    ];
    const { byId, shownIds, heldChannels, historyFetches, channelButton } = await loadPage(two, { holdChannels: true });
    (await searchFor(byId, 'needle')).find((r: any) => String(r.dataset.id) === '10')!.fire('click'); // auth's history, held
    await settle();
    channelButton('auth').fire('click'); // a reload, held too
    await settle();
    heldChannels[1](); // the newer answer first
    await settle();
    expect(shownIds()[0]).toBe('501');
    heldChannels[0]();
    await settle();
    expect(historyFetches.filter((u) => u.includes('before='))).toEqual([]);
    expect(shownIds()).not.toContain('10');
  });

  it("argon's review of d6b51da..8853b34, R1: while a channel's history loads, scrollback waits and a jump there waits for it", async () => {
    const two = [
      ...Array.from({ length: 700 }, (_, i) => ({ ...msg(i + 1, i + 1 === 10 ? 'needle 10' : 'a' + (i + 1)), channel: 'auth' })),
      ...Array.from({ length: 700 }, (_, i) => msg(i + 701, 'g' + (i + 701))),
    ];
    const { byId, shownIds, heldChannels, historyFetches, channelButton } = await loadPage(two, { holdChannels: true });
    const log = byId.get('log')!;
    channelButton('auth').fire('click'); // held: the view still shows #general's latest 200
    await settle();
    log.scrollTop = 0;
    log.fire('scroll');
    await settle();
    expect(historyFetches.filter((u) => u.includes('before='))).toEqual([]); // nothing asked from #general's oldest id
    (await searchFor(byId, 'needle')).find((r: any) => String(r.dataset.id) === '10')!.fire('click');
    await settle();
    expect(historyFetches.filter((u) => u.includes('before='))).toEqual([]);
    heldChannels[0]();
    await settle();
    expect(historyFetches.filter((u) => u.includes('before='))).toEqual(['/api/messages?channel=auth&before=501&limit=500']);
    expect(shownIds()).toContain('10');
    expect(log.querySelector('[data-id="10"]')!.className.split(' ')).toContain('flash');
  });
});

describe('web page composer', () => {
  it('runs a slash command instead of posting it, and shows the answer only here', async () => {
    const { byId, posts, commands } = await loadPage();
    byId.get('input')!.value = '/create parser';
    byId.get('input')!.fire('keydown', { key: 'Enter' });
    for (let i = 0; i < 10; i++) await flush();
    expect(posts).toEqual([]);
    expect(commands).toEqual([{ channel: 'general', command: '/create parser' }]);
    expect(byId.get('title')!.textContent).toBe('parser');
    const reply = byId.get('log')!.elements().find((e) => e.className.includes('ephemeral'))!;
    expect(reply.textContent).toContain('Created #parser.');
    expect(byId.get('input')!.value).toBe('');
    // "//" escapes the slash: it posts "/shrug".
    byId.get('input')!.value = '//shrug';
    byId.get('input')!.fire('keydown', { key: 'Enter' });
    expect(posts[0].body).toEqual({ channel: 'parser', body: '/shrug' });
  });

  it("doesn't count your own posts as unread in another channel", async () => {
    const { byId, emit } = await loadPage();
    emit('message', { id: 3, ts: 0, channel: 'auth', author: 'user', kind: 'chat', viaSubagent: false, body: 'from the CLI', mentions: [] });
    expect(byId.get('favicon')!.href).toBe('/favicon.svg');
    emit('message', { id: 4, ts: 0, channel: 'auth', author: 'astra', kind: 'chat', viaSubagent: false, body: 'hi', mentions: [] });
    expect(byId.get('favicon')!.href).toBe('/favicon.svg?n=1');
  });

  it('a history load that fails keeps the stream running and says so', async () => {
    const general = { id: 1, ts: 0, channel: 'general', author: 'astra', kind: 'chat', viaSubagent: false, body: 'general-only history', mentions: [] };
    const { byId, emit, shownIds, channelButton } = await loadPage([general], { failHistoryAfterFirst: true });
    expect(shownIds()).toEqual(['1']);
    channelButton('auth').fire('click');
    for (let i = 0; i < 5; i++) await flush();
    expect(byId.get('hint')!.textContent).toMatch(/Could not load the history of #auth/);
    // #auth's view, not #general's (astra's subagent-fixes #2): no general rows, no welcome to it.
    expect(shownIds()).toEqual([]);
    expect(byId.get('log')!.textContent).not.toContain('general');
    emit('message', { id: 5, ts: 0, channel: 'auth', author: 'astra', kind: 'chat', viaSubagent: false, body: 'live', mentions: [] });
    expect(shownIds()).toEqual(['5']);
  });

  it('tells you to reload when the server was restarted and the token changed', async () => {
    const { byId, posts } = await loadPage([], { forbidPosts: true });
    byId.get('input')!.value = 'hello';
    byId.get('input')!.fire('keydown', { key: 'Enter' });
    for (let i = 0; i < 5; i++) await flush();
    expect(posts).toEqual([]);
    expect(byId.get('hint')!.textContent).toMatch(/restarted: reload this page/);
  });

  it('lifts and restores the agent ping cap from the button by the bell, with a banner while lifted', async () => {
    const { byId, commands, emit } = await loadPage([], { state: { limits: { loop: 10, rate: 20 } } });
    const cap = byId.get('cap')!;
    expect(cap.title).toMatch(/^Agent ping cap: on \(10 agent pings per post of yours, 20 an hour/);
    expect(byId.get('uncapped')!.style.display).toBe('none');
    const stateEvent = (uncapped: boolean) =>
      emit('state', { room: { id: 'r', root: 'F:/repo' }, channels: [{ name: 'general', topic: '' }], members: [], standby: [], uncapped, limits: { loop: 10, rate: 20 } });
    cap.fire('click');
    for (let i = 0; i < 5; i++) await flush();
    expect(commands).toEqual([{ channel: 'general', command: '/cap off' }]);
    stateEvent(true); // the board's state, over the stream
    expect(cap.className).toBe('lifted');
    expect(byId.get('uncapped')!.style.display).toBe('block');
    // Restored elsewhere (/cap on typed in another tab, or the CLI): the stream says so.
    stateEvent(false);
    expect(cap.className).toBe('');
    expect(byId.get('uncapped')!.style.display).toBe('none');
  });

  it("a late /cap answer never overrides a newer change from elsewhere (sol's ping-cap review #1)", async () => {
    const { byId, emit, heldCommands } = await loadPage([], { holdCommands: true, state: { limits: { loop: 10, rate: 20 } } });
    const stateEvent = (uncapped: boolean) =>
      emit('state', { room: { id: 'r', root: 'F:/repo' }, channels: [{ name: 'general', topic: '' }], members: [], standby: [], uncapped, limits: { loop: 10, rate: 20 } });
    byId.get('cap')!.fire('click'); // /cap off, its answer held
    stateEvent(true); // applied on the server
    stateEvent(false); // then `board cap on` from the CLI
    heldCommands.splice(0).forEach((release) => release());
    for (let i = 0; i < 5; i++) await flush();
    expect(byId.get('cap')!.className).toBe('');
    expect(byId.get('uncapped')!.style.display).toBe('none');
  });

  it('has a channel picker for narrow windows that switches channels', async () => {
    const { byId } = await loadPage();
    const picker = byId.get('chan-select')!;
    expect(picker.children.map((o: any) => o.value)).toEqual(['general', 'auth']);
    picker.fire('change', { target: { value: 'auth' } });
    for (let i = 0; i < 5; i++) await flush();
    expect(byId.get('title')!.textContent).toBe('auth');
    expect(picker.value).toBe('auth');
  });

  it('shows a sent message in its own channel', async () => {
    const { byId, posts, shownIds } = await loadPage();
    byId.get('input')!.value = 'hello';
    byId.get('input')!.fire('keydown', { key: 'Enter' });
    expect(posts[0].body).toEqual({ channel: 'general', body: 'hello' });
    posts[0].release({ id: 7, ts: 0, channel: 'general', author: 'user', kind: 'chat', viaSubagent: false, body: 'hello', mentions: [] });
    for (let i = 0; i < 5; i++) await flush();
    expect(shownIds()).toEqual(['7']);
  });

  it("keeps a message the stream brought while the channel's history was loading (sol project review #3)", async () => {
    const { emit, heldHistory, shownIds, channelButton } = await loadPage([], { holdHistory: true });
    channelButton('auth').fire('click');
    for (let i = 0; i < 5; i++) await flush();
    const m = { id: 2, ts: 1_000_000, channel: 'auth', author: 'astra', kind: 'chat', viaSubagent: false, body: 'new in auth', mentions: [] };
    emit('message', m);
    expect(shownIds()).toEqual(['2']);
    heldHistory[0](); // the history snapshot, taken before message 2
    for (let i = 0; i < 5; i++) await flush();
    expect(shownIds()).toEqual(['2']);
    emit('message', m); // and a replay of it still shows once
    expect(shownIds()).toEqual(['2']);
  });

  it('does not show a send in a channel the user switched to while it was in flight (web review #1 repro)', async () => {
    const { byId, posts, shownIds, channelButton } = await loadPage();
    byId.get('input')!.value = 'for general';
    byId.get('input')!.fire('keydown', { key: 'Enter' });
    channelButton('auth').fire('click');
    for (let i = 0; i < 5; i++) await flush();
    expect(byId.get('title')!.textContent).toBe('auth');
    posts[0].release({ id: 8, ts: 0, channel: 'general', author: 'user', kind: 'chat', viaSubagent: false, body: 'for general', mentions: [] });
    for (let i = 0; i < 5; i++) await flush();
    expect(shownIds()).toEqual([]);
  });
});
