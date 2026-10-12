import { describe, expect, it } from 'vitest';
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
  focus() {}
  elements(): El[] {
    return this.children.flatMap((c) => (typeof c === 'string' ? [] : [c, ...c.elements()]));
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

/** Runs the page script against fake DOM, fetch and EventSource; `/api/post` answers only when released. */
async function loadPage(history: unknown[] = []) {
  const byId = new Map<string, El>();
  const document = {
    getElementById: (id: string) => byId.get(id) ?? byId.set(id, new El('div')).get(id)!,
    createElement: (tag: string) => new El(tag),
    createElementNS: (_ns: string, tag: string) => new El(tag),
    addEventListener() {},
  };
  const state = {
    room: { id: 'r', root: 'F:/repo' },
    lastMessageId: 0,
    paused: false,
    maxChars: 1000,
    channels: [
      { name: 'general', topic: '' },
      { name: 'auth', topic: '' },
    ],
    members: [],
    standby: [],
    commands: [{ name: 'create', args: '<name>', help: 'Create a channel' }],
  };
  const posts: { body: any; release: (message: unknown) => void }[] = [];
  const commands: any[] = [];
  const json = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
  const fetch = (url: string, init?: { body?: string }) => {
    if (url === '/api/state') return json(state);
    if (url.startsWith('/api/messages')) return json(history);
    if (url === '/api/command') {
      commands.push(JSON.parse(init!.body!));
      return json({ text: 'Created #parser.', channel: 'parser' });
    }
    if (url === '/api/post') return new Promise((resolve) => posts.push({ body: JSON.parse(init!.body!), release: (message) => resolve(json({ message, notice: '' })) }));
    throw new Error(`unexpected fetch ${url}`);
  };
  class EventSource {
    addEventListener() {}
  }
  const script = PAGE.split('<script>')[1].split('</script>')[0];
  new Function('document', 'location', 'fetch', 'EventSource', script)(document, { hash: '' }, fetch, EventSource);
  for (let i = 0; i < 5; i++) await flush();
  const shownIds = () => byId.get('log')!.elements().filter((e) => e.dataset.id !== undefined).map((e) => String(e.dataset.id));
  const channelButton = (name: string) => byId.get('channels')!.elements().find((e) => e.dataset.channel === name)!;
  return { byId, posts, commands, shownIds, channelButton };
}

describe('web page messages', () => {
  const msg = (id: number, author: string, body: string, ts = 1_000_000) => ({ id, ts, channel: 'general', author, kind: 'chat', viaSubagent: false, body, mentions: [] });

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
      '<a.note>.board/notes/r.md',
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
      sys(4, 'astra is now sol in this session (model gpt-6.1-sol).'),
    ]);
    const gutters = byId.get('log')!.elements().filter((e) => e.className.startsWith('gutter'));
    expect(gutters.map((g) => g.className)).toEqual(['gutter join', 'gutter leave', 'gutter topic', 'gutter info']);
  });

  it('groups consecutive posts by one author under one header', async () => {
    const { byId } = await loadPage([msg(1, 'opus', 'a'), msg(2, 'opus', 'b', 1_060_000), msg(3, 'astra', 'c', 1_120_000)]);
    const rows = byId.get('log')!.elements().filter((e) => e.dataset.id !== undefined);
    expect(rows.map((r) => r.className)).toEqual(['msg head', 'msg cont', 'msg head']);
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
