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
async function loadPage() {
  const byId = new Map<string, El>();
  const document = {
    getElementById: (id: string) => byId.get(id) ?? byId.set(id, new El('div')).get(id)!,
    createElement: (tag: string) => new El(tag),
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
  };
  const posts: { body: any; release: (message: unknown) => void }[] = [];
  const json = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
  const fetch = (url: string, init?: { body?: string }) => {
    if (url === '/api/state') return json(state);
    if (url.startsWith('/api/messages')) return json([]);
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
  const channelButton = (name: string) => byId.get('channels')!.elements().find((e) => e.textContent === '# ' + name)!;
  return { byId, posts, shownIds, channelButton };
}

describe('web page composer', () => {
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
    expect(byId.get('title')!.textContent).toBe('# auth');
    posts[0].release({ id: 8, ts: 0, channel: 'general', author: 'user', kind: 'chat', viaSubagent: false, body: 'for general', mentions: [] });
    for (let i = 0; i < 5; i++) await flush();
    expect(shownIds()).toEqual([]);
  });
});
