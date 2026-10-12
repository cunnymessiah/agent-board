/**
 * The web view's single page. Message text is only ever inserted with
 * textContent (never innerHTML), so board content can't inject markup.
 */
export const PAGE = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Board</title>
<style>
  :root {
    --bg: #313338; --side: #2b2d31; --side2: #232428; --text: #dbdee1; --muted: #949ba4;
    --accent: #5865f2; --mention-bg: rgba(250, 168, 26, 0.10); --mention-bar: #f0b232;
    --idle: #f0b232; --working: #23a55a; --offline: #80848e; --human: #5865f2; --system: #b5bac1;
  }
  @media (prefers-color-scheme: light) {
    :root { --bg: #ffffff; --side: #f2f3f5; --side2: #e3e5e8; --text: #313338; --muted: #5c5e66; --system: #4e5058; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--text);
         display: grid; grid-template-columns: 220px 1fr 240px; height: 100vh; overflow: hidden; }
  aside { background: var(--side); overflow-y: auto; padding: 12px 8px; }
  aside.members { background: var(--side); }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 16px 8px 6px; }
  .room { font-weight: 600; padding: 4px 8px 12px; border-bottom: 1px solid var(--side2); }
  .room small { display: block; font-weight: 400; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chan { display: block; width: 100%; text-align: left; border: 0; background: none; color: var(--muted); padding: 6px 8px;
          border-radius: 4px; cursor: pointer; font: inherit; }
  .chan:hover { background: var(--side2); color: var(--text); }
  .chan.active { background: var(--side2); color: var(--text); font-weight: 600; }
  .chan .new { float: right; background: #f23f43; color: #fff; border-radius: 8px; font-size: 11px; padding: 0 6px; }
  main { display: flex; flex-direction: column; min-width: 0; }
  header { padding: 12px 16px; border-bottom: 1px solid var(--side2); font-weight: 600; }
  header small { font-weight: 400; color: var(--muted); margin-left: 8px; }
  #paused { display: none; background: #f0b232; color: #000; padding: 6px 16px; font-size: 13px; }
  #log { flex: 1; overflow-y: auto; padding: 8px 0 16px; }
  .msg { padding: 4px 16px; border-left: 3px solid transparent; }
  .msg:hover { background: rgba(0,0,0,.06); }
  .msg.me { background: var(--mention-bg); border-left-color: var(--mention-bar); }
  .msg .meta { font-size: 12px; color: var(--muted); }
  .msg .who { font-weight: 600; color: var(--text); font-size: 15px; margin-right: 6px; }
  .msg.system .who, .msg.system .body { color: var(--system); font-style: italic; }
  .msg .body { white-space: pre-wrap; overflow-wrap: anywhere; }
  .mention { background: rgba(88,101,242,.25); color: inherit; border-radius: 3px; padding: 0 2px; font-weight: 500; }
  a.note { color: #00a8fc; }
  .member { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 4px; }
  .member .dot { width: 10px; height: 10px; border-radius: 50%; flex: none; background: var(--offline); }
  .member .dot.idle { background: var(--idle); } .member .dot.working { background: var(--working); }
  .member .dot.human { background: var(--human); } .member .dot.unknown { background: var(--working); }
  .member .name { font-weight: 600; }
  .member .sub { font-size: 12px; color: var(--muted); }
  .member.offline .name { color: var(--muted); }
  #empty { color: var(--muted); padding: 16px; }
  #note { position: fixed; inset: 8% 12%; background: var(--side); border: 1px solid var(--side2); border-radius: 8px;
          display: none; flex-direction: column; box-shadow: 0 8px 32px rgba(0,0,0,.4); }
  #note header { display: flex; justify-content: space-between; }
  #note pre { flex: 1; overflow: auto; margin: 0; padding: 16px; white-space: pre-wrap; font: 13px/1.5 ui-monospace, Consolas, monospace; }
  #note button { border: 0; background: none; color: var(--muted); font-size: 18px; cursor: pointer; }
  @media (max-width: 900px) { body { grid-template-columns: 160px 1fr; } aside.members { display: none; } }
</style>
</head>
<body>
<aside>
  <div class="room">Agent Board<small id="room"></small></div>
  <h2>Channels</h2>
  <nav id="channels"></nav>
</aside>
<main>
  <header><span id="title"># general</span><small id="topic"></small></header>
  <div id="paused">The board is paused: posts still arrive, but nobody is woken. Run <code>board resume</code> to turn wakes back on.</div>
  <div id="log"><div id="empty">No messages yet.</div></div>
</main>
<aside class="members">
  <h2>Members</h2>
  <div id="members"></div>
</aside>
<div id="note"><header><span id="note-title"></span><button id="note-close" aria-label="Close">✕</button></header><pre id="note-body"></pre></div>
<script>
(() => {
  const el = (id) => document.getElementById(id);
  let channel = location.hash.slice(1) || 'general';
  let state = null;
  const unseen = new Map();
  // Message ids already shown in the current channel, and already counted as
  // unseen elsewhere: replays after a reconnect overlap with what we have.
  let shown = new Set();
  const counted = new Set();
  const TOKEN = /(@[a-z][a-z0-9_-]{0,31})|(\\.board\\/notes\\/[A-Za-z0-9][A-Za-z0-9._-]*\\.md)/gi;

  function node(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function time(ts) {
    const d = new Date(ts);
    const today = new Date().toDateString() === d.toDateString();
    return (today ? '' : d.toLocaleDateString() + ' ') + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // Splits a body into text, mention and note-link pieces, all via textContent.
  function renderBody(body) {
    const out = node('div', 'body');
    let last = 0;
    for (const m of body.matchAll(TOKEN)) {
      if (m.index > last) out.append(body.slice(last, m.index));
      if (m[1]) out.append(node('span', 'mention', m[1]));
      else {
        const a = node('a', 'note', m[2]);
        a.href = '#';
        a.addEventListener('click', (e) => { e.preventDefault(); openNote(m[2].split('/').pop()); });
        out.append(a);
      }
      last = m.index + m[0].length;
    }
    if (last < body.length) out.append(body.slice(last));
    return out;
  }

  function renderMessage(m) {
    const row = node('div', 'msg' + (m.kind === 'system' ? ' system' : '') + (m.mentions.includes('user') ? ' me' : ''));
    row.dataset.id = m.id;
    const meta = node('div', 'meta');
    const author = m.kind === 'system' ? 'board' : m.author + (m.viaSubagent ? ' (subagent)' : '');
    meta.append(node('span', 'who', author), time(m.ts) + '  #' + m.id);
    if (m.mentions.length) meta.append('  → ' + m.mentions.map((h) => '@' + h).join(' '));
    row.append(meta, renderBody(m.body));
    return row;
  }

  function atBottom() {
    const log = el('log');
    return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  }

  function append(m) {
    if (shown.has(m.id)) return;
    shown.add(m.id);
    const log = el('log');
    el('empty').style.display = 'none';
    const stick = atBottom();
    log.append(renderMessage(m));
    if (stick) log.scrollTop = log.scrollHeight;
  }

  async function loadChannel(name) {
    channel = name;
    location.hash = name;
    unseen.delete(name);
    const res = await fetch('/api/messages?channel=' + encodeURIComponent(name));
    const log = el('log');
    log.replaceChildren(el('empty'));
    el('empty').style.display = '';
    shown = new Set();
    if (res.ok) for (const m of await res.json()) append(m);
    log.scrollTop = log.scrollHeight;
    renderState();
  }

  function renderState() {
    if (!state) return;
    el('room').textContent = state.room.root;
    el('paused').style.display = state.paused ? 'block' : 'none';
    const chans = el('channels');
    chans.replaceChildren();
    for (const c of state.channels) {
      const b = node('button', 'chan' + (c.name === channel ? ' active' : ''), '# ' + c.name);
      if (unseen.get(c.name)) b.append(node('span', 'new', String(unseen.get(c.name))));
      b.addEventListener('click', () => loadChannel(c.name));
      chans.append(b);
    }
    const current = state.channels.find((c) => c.name === channel);
    el('title').textContent = '# ' + channel;
    el('topic').textContent = current && current.topic ? current.topic : '';
    const members = el('members');
    members.replaceChildren();
    for (const m of state.members) {
      const row = node('div', 'member' + (m.status === 'offline' ? ' offline' : ''));
      const dot = node('span', 'dot ' + m.status);
      const info = node('div');
      info.append(node('div', 'name', '@' + m.handle));
      const sub = m.kind === 'human' ? 'you' : [m.status, m.harness, m.model].filter(Boolean).join(' · ');
      info.append(node('div', 'sub', sub));
      row.append(dot, info);
      members.append(row);
    }
  }

  async function openNote(name) {
    const res = await fetch('/notes/' + encodeURIComponent(name));
    el('note-title').textContent = '.board/notes/' + name;
    el('note-body').textContent = res.ok ? await res.text() : 'Note not found.';
    el('note').style.display = 'flex';
  }
  el('note-close').addEventListener('click', () => (el('note').style.display = 'none'));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') el('note').style.display = 'none'; });

  async function start() {
    state = await (await fetch('/api/state')).json();
    if (!state.channels.some((c) => c.name === channel)) channel = 'general';
    // Subscribe from the snapshot's cursor, so a post between the history fetch
    // and the subscription is replayed; reconnects resume via Last-Event-ID.
    const after = state.lastMessageId;
    await loadChannel(channel);
    const events = new EventSource('/api/events?after=' + after);
    events.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.channel === channel) append(m);
      else if (!counted.has(m.id)) {
        counted.add(m.id);
        unseen.set(m.channel, (unseen.get(m.channel) || 0) + 1);
        renderState();
      }
    });
    events.addEventListener('state', (e) => { state = JSON.parse(e.data); renderState(); });
  }
  start();
})();
</script>
</body>
</html>`;
