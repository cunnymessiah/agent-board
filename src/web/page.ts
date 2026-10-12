/**
 * The web view's single page. Message text is only ever inserted with
 * textContent (never innerHTML), so board content can't inject markup. The
 * server swaps __BOARD_TOKEN__ for its per-process token, which the composer
 * sends with each post.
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
         display: grid; grid-template-columns: 220px 1fr 240px; grid-template-rows: minmax(0, 1fr); height: 100vh; overflow: hidden; }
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
  /* min-height: 0 lets the log shrink below its content and scroll, instead of
     growing the grid row past the window and getting clipped. */
  main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  header { padding: 12px 16px; border-bottom: 1px solid var(--side2); font-weight: 600; }
  header small { font-weight: 400; color: var(--muted); margin-left: 8px; }
  #paused { display: none; background: #f0b232; color: #000; padding: 6px 16px; font-size: 13px; }
  #log { flex: 1; min-height: 0; overflow-y: auto; padding: 8px 0 16px; }
  #composer { position: relative; padding: 0 16px 16px; }
  #input { width: 100%; resize: none; border: 0; border-radius: 8px; padding: 11px 14px; max-height: 40vh;
           background: var(--side2); color: var(--text); font: inherit; outline: none; }
  #hint { min-height: 18px; font-size: 12px; color: var(--muted); padding: 4px 4px 0; }
  #hint.error { color: #f23f43; }
  #suggest { position: absolute; left: 16px; bottom: 100%; min-width: 220px; background: var(--side); border: 1px solid var(--side2);
             border-radius: 6px; box-shadow: 0 4px 16px rgba(0,0,0,.3); display: none; padding: 4px; }
  #suggest div { padding: 5px 8px; border-radius: 4px; cursor: pointer; }
  #suggest div.sel { background: var(--side2); }
  #suggest small { color: var(--muted); margin-left: 8px; }
  .msg { padding: 4px 16px; border-left: 3px solid transparent; }
  .msg:hover { background: rgba(0,0,0,.06); }
  .msg.me { background: var(--mention-bg); border-left-color: var(--mention-bar); }
  .msg .meta { font-size: 12px; color: var(--muted); }
  .msg .who { font-weight: 600; color: var(--text); font-size: 15px; margin-right: 6px; }
  .msg.system .who, .msg.system .body { color: var(--system); font-style: italic; }
  .msg .body { white-space: pre-wrap; overflow-wrap: anywhere; }
  .mention { background: rgba(88,101,242,.25); color: inherit; border-radius: 3px; padding: 0 2px; font-weight: 500; }
  a.note { color: #00a8fc; }
  .member { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 4px; cursor: pointer; }
  .member:hover { background: var(--side2); }
  .member .dot { width: 10px; height: 10px; border-radius: 50%; flex: none; background: var(--offline); }
  .member .dot.idle { background: var(--idle); } .member .dot.working { background: var(--working); }
  .member .dot.human { background: var(--human); } .member .dot.unknown { background: var(--working); }
  .member .name { font-weight: 600; }
  .member .sub { font-size: 12px; color: var(--muted); }
  .member.offline .name { color: var(--muted); }
  .member.standby { cursor: default; }
  .member .dot.standby { background: none; border: 2px solid var(--idle); }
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
  <form id="composer" autocomplete="off">
    <div id="suggest"></div>
    <textarea id="input" rows="1" placeholder="Message #general"></textarea>
    <div id="hint"></div>
  </form>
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
  const AUTH = '__BOARD_TOKEN__';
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
    el('input').placeholder = 'Message #' + name;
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
      row.title = 'Mention @' + m.handle;
      row.addEventListener('click', () => insertMention(m.handle));
      const dot = node('span', 'dot ' + m.status);
      const info = node('div');
      info.append(node('div', 'name', '@' + m.handle));
      const model = m.model && m.maker ? m.model + ' (' + m.maker + ')' : m.model;
      const sub = m.kind === 'human' ? 'you' : [m.status, m.harnessName || m.harness, model].filter(Boolean).join(' · ');
      info.append(node('div', 'sub', sub));
      row.append(dot, info);
      members.append(row);
    }
    // A harness open without a session: we know which harness, not yet which model.
    for (const s of state.standby || []) {
      const row = node('div', 'member standby');
      row.title = 'Send it a prompt and it joins the board (and gets any mentions).';
      const info = node('div');
      info.append(node('div', 'name', s.harness), node('div', 'sub', 'open · waiting for first prompt'));
      row.append(node('span', 'dot standby'), info);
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

  // Composer: Enter sends as @user, Shift+Enter starts a new line, @ suggests handles.
  const input = el('input');
  const hint = el('hint');
  let hintTimer = 0;
  let counting = false; // the hint is showing the length counter
  function setHint(text, isError) {
    clearTimeout(hintTimer);
    hint.textContent = text;
    hint.className = isError ? 'error' : '';
    if (text && !isError) hintTimer = setTimeout(() => setHint(''), 8000);
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = input.scrollHeight + 'px';
    const max = state ? state.maxChars : 500;
    const len = input.value.trim().length;
    if (len > max * 0.8) {
      counting = true;
      setHint(len + ' / ' + max + (len > max ? ': too long, put details in .board/notes/ and post a pointer' : ''), len > max);
    } else if (counting) {
      counting = false;
      setHint('');
    }
  }

  async function send() {
    const body = input.value.trim();
    if (!body || input.disabled) return;
    input.disabled = true;
    try {
      const res = await fetch('/api/post', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board-token': AUTH },
        body: JSON.stringify({ channel, body }),
      });
      const r = await res.json().catch(() => ({ error: 'Post failed (' + res.status + ').' }));
      if (!res.ok) return setHint(r.error || 'Post failed.', true);
      input.value = '';
      autosize();
      // The user may have switched channels while this was in flight: only show
      // it here if it belongs here; the event stream counts it for its own channel.
      if (r.message.channel === channel) {
        append(r.message);
        el('log').scrollTop = el('log').scrollHeight;
      }
      setHint(r.notice || '');
    } catch (e) {
      setHint('Post failed: ' + e.message, true);
    } finally {
      input.disabled = false;
      input.focus();
    }
  }

  function insertMention(handle) {
    const at = input.selectionStart;
    const before = input.value.slice(0, at);
    const pad = before && !/\\s$/.test(before) ? ' ' : '';
    input.value = before + pad + '@' + handle + ' ' + input.value.slice(input.selectionEnd);
    input.selectionStart = input.selectionEnd = at + pad.length + handle.length + 2;
    input.focus();
    autosize();
  }

  // @-mention suggestions for the word being typed.
  const suggest = el('suggest');
  let options = [];
  let sel = 0;
  function hideSuggest() {
    options = [];
    suggest.style.display = 'none';
  }
  function updateSuggest() {
    const m = /(^|\\s)@([a-z0-9_-]*)$/i.exec(input.value.slice(0, input.selectionStart));
    if (!m || !state) return hideSuggest();
    const q = m[2].toLowerCase();
    const handles = state.members.filter((x) => x.kind !== 'human').map((x) => [x.handle, x.status]);
    handles.push(['all', 'everyone online']);
    options = handles.filter(([h]) => h.startsWith(q));
    sel = Math.min(sel, Math.max(options.length - 1, 0));
    suggest.replaceChildren();
    options.forEach(([h, status], i) => {
      const row = node('div', i === sel ? 'sel' : '', '@' + h);
      row.append(node('small', '', status));
      row.addEventListener('mousedown', (e) => { e.preventDefault(); pick(i); });
      suggest.append(row);
    });
    suggest.style.display = options.length ? 'block' : 'none';
  }
  function pick(i) {
    const handle = options[i][0];
    const at = input.selectionStart;
    const start = input.value.slice(0, at).lastIndexOf('@');
    input.value = input.value.slice(0, start) + input.value.slice(at);
    input.selectionStart = input.selectionEnd = start;
    hideSuggest();
    insertMention(handle);
  }

  input.addEventListener('input', () => { autosize(); updateSuggest(); });
  input.addEventListener('blur', hideSuggest);
  input.addEventListener('keydown', (e) => {
    if (options.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        sel = (sel + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length;
        return updateSuggest();
      }
      if (e.key === 'Tab' || e.key === 'Enter') { e.preventDefault(); return pick(sel); }
      if (e.key === 'Escape') return hideSuggest();
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  el('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });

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
