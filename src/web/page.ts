/**
 * The web view's single page. Message text is only ever inserted with
 * textContent (never innerHTML), so board content can't inject markup. The
 * server swaps __BOARD_TOKEN__ for its per-process token, which the composer
 * sends with each post.
 *
 * Avatars are SVG symbols in the page's sprite: a character per model family
 * (spark, star, gem, sun, moon, robot, whale, book, cat for @user; ghost for the rest),
 * drawn on a circle filled with currentColor so each handle can tint its own.
 */

/** The little face every avatar character wears. */
const FACE = /* svg */ `<g id="face">
      <circle cx="16.5" cy="21" r="1.7" fill="#1e1f22"/><circle cx="23.5" cy="21" r="1.7" fill="#1e1f22"/>
      <path d="M18 24.2q2 1.7 4 0" fill="none" stroke="#1e1f22" stroke-width="1.4" stroke-linecap="round"/>
      <circle cx="13.6" cy="23.6" r="1.6" fill="#ff8fa3" opacity=".7"/><circle cx="26.4" cy="23.6" r="1.6" fill="#ff8fa3" opacity=".7"/>
    </g>`;

const BUBBLE = /* svg */ `<rect x="8.5" y="10" width="23" height="17" rx="7" fill="#fff"/>
    <path d="M14 25.5 12.5 31.5 21 26.5Z" fill="#fff" stroke="#fff" stroke-linejoin="round"/>
    <use href="#face" transform="translate(0 -2.5)"/>`;

/** The tab icon: the board's speech bubble, with a red unread badge when `unread` > 0. */
export function favicon(unread = 0): string {
  const n = Math.max(0, Math.floor(unread));
  const label = n > 99 ? '99+' : String(n);
  const badge = n
    ? `<circle cx="28" cy="12" r="12" fill="#f23f43" stroke="#1e1f22" stroke-width="2"/>
  <text x="28" y="16.5" text-anchor="middle" font-family="Arial, sans-serif" font-weight="700" font-size="${label.length > 2 ? 9 : label.length > 1 ? 12 : 14}" fill="#fff">${label}</text>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">
  <defs>${FACE}</defs>
  <circle cx="20" cy="20" r="20" fill="#5865f2"/>
  ${BUBBLE}
  ${badge}
</svg>`;
}

const SPRITE = /* svg */ `<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <defs>
    ${FACE}
    <symbol id="av-spark" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      <path d="M20 21V8M20 21V34M20 21H7M20 21H33M20 21 27.4 13.6M20 21 27.4 28.4M20 21 12.6 28.4M20 21 12.6 13.6"
            stroke="#fff" stroke-width="4.6" stroke-linecap="round"/>
      <circle cx="20" cy="21" r="8.2" fill="#fff"/>
      <use href="#face" transform="translate(20 21.5) scale(.82) translate(-20 -21.5)"/>
    </symbol>
    <symbol id="av-star" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      <polygon points="20,7 24.23,15.18 33.31,16.67 26.85,23.22 28.23,32.33 20,28.2 11.77,32.33 13.15,23.22 6.69,16.67 15.77,15.18"
               fill="#fff" stroke="#fff" stroke-width="3" stroke-linejoin="round"/>
      <use href="#face" transform="translate(20 22) scale(.7) translate(-20 -22)"/>
    </symbol>
    <symbol id="av-gem" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      <path d="M31 6.5 31.8 9.2 34.5 10 31.8 10.8 31 13.5 30.2 10.8 27.5 10 30.2 9.2Z" fill="#e0f2fe" opacity=".95"/>
      <circle cx="9.5" cy="29.5" r="1.4" fill="#e0f2fe" opacity=".85"/>
      <path d="M20 5.5 Q24.2 15.8 34.5 20 Q24.2 24.2 20 34.5 Q15.8 24.2 5.5 20 Q15.8 15.8 20 5.5Z"
            fill="#fff" stroke="#fff" stroke-width="2.4" stroke-linejoin="round"/>
      <use href="#face" transform="translate(20 20.5) scale(.75) translate(-20 -22)"/>
    </symbol>
    <symbol id="av-sun" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      <path d="M20 9.5V6M31.5 21H35M20 32.5V36M8.5 21H5M28.1 12.9 30.6 10.4M28.1 29.1 30.6 31.6M11.9 29.1 9.4 31.6M11.9 12.9 9.4 10.4"
            stroke="#fff6d5" stroke-width="2.6" stroke-linecap="round"/>
      <circle cx="20" cy="21" r="9" fill="#fff6d5"/>
      <use href="#face" transform="translate(20 21.5) scale(.9) translate(-20 -21.5)"/>
    </symbol>
    <symbol id="av-moon" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      <path d="M8.5 6.5 9.3 9.2 12 10 9.3 10.8 8.5 13.5 7.7 10.8 5 10 7.7 9.2Z" fill="#fff" opacity=".9"/>
      <circle cx="32" cy="8.5" r="1" fill="#fff" opacity=".8"/>
      <circle cx="20" cy="20.5" r="11.5" fill="#f3efff"/>
      <circle cx="25.5" cy="13.8" r="2.2" fill="#ddd6f7"/><circle cx="15" cy="13.5" r="1.3" fill="#ddd6f7"/><circle cx="28" cy="27" r="1.4" fill="#ddd6f7"/>
      <path d="M14.6 20.6q1.7 1.5 3.4 0M22 20.6q1.7 1.5 3.4 0M18.7 24.3q1.3 1 2.6 0" fill="none" stroke="#1e1f22" stroke-width="1.4" stroke-linecap="round"/>
      <circle cx="13.6" cy="23.6" r="1.6" fill="#ff8fa3" opacity=".7"/><circle cx="26.4" cy="23.6" r="1.6" fill="#ff8fa3" opacity=".7"/>
    </symbol>
    <symbol id="av-robot" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      <path d="M20 12.5V8.5" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/>
      <circle cx="20" cy="7" r="2.4" fill="#ffe066"/>
      <rect x="7" y="18.5" width="3.5" height="6" rx="1.6" fill="#fff" opacity=".85"/>
      <rect x="29.5" y="18.5" width="3.5" height="6" rx="1.6" fill="#fff" opacity=".85"/>
      <rect x="9.5" y="12.5" width="21" height="17" rx="6.5" fill="#fff"/>
      <use href="#face"/>
    </symbol>
    <symbol id="av-cat" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      <path d="M10.5 18 11.2 7.8 18.5 13.2ZM29.5 18 28.8 7.8 21.5 13.2Z" fill="#fff" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>
      <path d="M12.6 15.2 12.9 10.6 16.3 13.3ZM27.4 15.2 27.1 10.6 23.7 13.3Z" fill="#ffb3c1"/>
      <ellipse cx="20" cy="22" rx="11.5" ry="10" fill="#fff"/>
      <path d="M7.5 22.5 12 23.1M7.5 25.5 12 24.9M32.5 22.5 28 23.1M32.5 25.5 28 24.9" stroke="#c9cdd4" stroke-width=".9" stroke-linecap="round"/>
      <circle cx="16.5" cy="21" r="1.7" fill="#1e1f22"/><circle cx="23.5" cy="21" r="1.7" fill="#1e1f22"/>
      <path d="M19.3 23h1.4l-.7.8Z" fill="#ff8fa3"/>
      <path d="M17.6 24.6q1.2 1.2 2.4 0q1.2 1.2 2.4 0" fill="none" stroke="#1e1f22" stroke-width="1.2" stroke-linecap="round"/>
      <circle cx="13.4" cy="24" r="1.5" fill="#ff8fa3" opacity=".7"/><circle cx="26.6" cy="24" r="1.5" fill="#ff8fa3" opacity=".7"/>
    </symbol>
    <symbol id="av-bubble" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      ${BUBBLE}
    </symbol>
    <symbol id="av-ghost" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      <path d="M10 31V19a10 10 0 0 1 20 0V31l-3.33-2.5-3.33 2.5-3.34-2.5-3.33 2.5-3.34-2.5-3.33 2.5Z"
            fill="#fff" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/>
      <use href="#face" transform="translate(0 -1.5)"/>
    </symbol>
    <symbol id="av-whale" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      <path d="M14.5 13V9.5M14.5 10.2Q12.6 7.2 9.8 8.2M14.5 10.2Q16.4 7.2 19.2 8.2" fill="none" stroke="#cfe0ff" stroke-width="1.6" stroke-linecap="round"/>
      <path d="M24.5 27.8Q31 27.4 32.4 18.2L29.8 18.6Q29.2 23.6 25 22.4Z" fill="#fff"/>
      <path d="M32.5 19.2C30.4 18.4 28.4 16.6 28 13.4C30.3 13.9 31.9 15.2 32.6 16.8C33.3 15 34.8 13.6 37.2 13.2C36.7 16.2 35 18.4 32.5 19.2Z"
            fill="#fff" stroke="#fff" stroke-width="1" stroke-linejoin="round"/>
      <ellipse cx="18" cy="22.5" rx="11" ry="9" fill="#fff"/>
      <path d="M8.6 26Q18 34.6 27.4 26.4Q18 31.2 8.6 26Z" fill="#cfe0ff"/>
      <use href="#face" transform="translate(16.5 21.5) scale(.82) translate(-20 -21.5)"/>
    </symbol>
    <symbol id="av-book" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill="currentColor"/>
      <path d="M31.5 6.5 32.3 9.2 35 10 32.3 10.8 31.5 13.5 30.7 10.8 28 10 30.7 9.2Z" fill="#fff" opacity=".9"/>
      <circle cx="8.5" cy="12" r="1.1" fill="#fff" opacity=".8"/>
      <rect x="12.5" y="10" width="18" height="22.5" rx="3" fill="#e6e9ef"/>
      <path d="M13 29.6H29M13 27.8H29" stroke="#c9ced8" stroke-width=".7"/>
      <rect x="10" y="8.5" width="18.5" height="21.5" rx="3" fill="#fff"/>
      <rect x="10" y="8.5" width="3.6" height="21.5" rx="1.6" fill="#dfe3ea"/>
      <path d="M22.5 29.5V35L24.2 33.6 25.9 35V29.5Z" fill="#ff8fa3"/>
      <use href="#face" transform="translate(1.3 -1.5)"/>
    </symbol>
  </defs>
</svg>`;

export const PAGE = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>Agent Board</title>
<link id="favicon" rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
  :root {
    --bg: #313338; --side: #2b2d31; --panel: #232428; --deep: #1e1f22; --input: #383a40;
    --row-hover: #2e3035; --chan-hover: #35373c; --chan-active: #404249;
    --text: #dbdee1; --strong: #f2f3f5; --muted: #949ba4; --faint: #6d6f78; --line: #3f4147;
    --accent: #5865f2; --link: #00a8fc; --mention: rgba(88,101,242,.3); --mention-text: #c9cdfb;
    --me-bg: rgba(240,178,50,.08); --me-hover: rgba(240,178,50,.12); --me-bar: #f0b232;
    --code-bg: #2b2d31; --code-border: #1e1f22;
    --online: #23a55a; --idle: #f0b232; --offline: #80848e; --danger: #f23f43;
    --thumb: #1a1b1e; --thumb-hover: #141517; --track: #2b2d31;
    --shadow: 0 1px 0 rgba(4,4,5,.2), 0 1.5px 0 rgba(6,6,7,.05), 0 2px 0 rgba(4,4,5,.05);
    --mono: ui-monospace, "Cascadia Code", "SF Mono", Consolas, monospace;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #ffffff; --side: #f2f3f5; --panel: #ebedef; --deep: #e3e5e8; --input: #ebedef;
      --row-hover: #f5f6f7; --chan-hover: #e0e1e5; --chan-active: #d4d7dc;
      --text: #313338; --strong: #060607; --muted: #5c5e66; --faint: #80848e; --line: #e1e2e4;
      --mention: rgba(88,101,242,.15); --mention-text: #4752c4; --link: #006ce7;
      --me-bg: rgba(240,178,50,.12); --me-hover: rgba(240,178,50,.18);
      --code-bg: #f2f3f5; --code-border: #e3e5e8;
      --thumb: #c1c4c9; --thumb-hover: #a6a9ae; --track: #f2f3f5;
      --shadow: 0 1px 0 rgba(6,6,7,.08), 0 1.5px 0 rgba(6,6,7,.03);
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.375 "gg sans", "Noto Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
         background: var(--bg); color: var(--text); -webkit-font-smoothing: antialiased;
         display: grid; grid-template-columns: 240px minmax(0, 1fr) 240px; grid-template-rows: minmax(0, 1fr);
         height: 100vh; overflow: hidden; }
  button { font: inherit; }

  /* Scrollbars: a slim rounded thumb that floats in its track, Discord-style.
     Sidebars only show theirs on hover. Firefox gets the standard thin bar. */
  ::-webkit-scrollbar { width: 14px; height: 14px; }
  ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-thumb { background-color: var(--thumb); border: 4px solid transparent; background-clip: padding-box;
                              border-radius: 8px; min-height: 40px; }
  ::-webkit-scrollbar-thumb:hover { background-color: var(--thumb-hover); }
  #log::-webkit-scrollbar-track, #results::-webkit-scrollbar-track { background-color: var(--track); border: 4px solid transparent; background-clip: padding-box; border-radius: 8px; }
  .thin::-webkit-scrollbar { width: 8px; }
  .thin::-webkit-scrollbar-thumb { border-width: 2px; background-color: transparent; }
  .thin:hover::-webkit-scrollbar-thumb { background-color: var(--thumb); }
  @supports not selector(::-webkit-scrollbar) {
    * { scrollbar-width: thin; scrollbar-color: var(--thumb) transparent; }
  }

  h2 { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .02em; color: var(--muted); margin: 18px 8px 4px; }
  .av { display: block; flex: none; border-radius: 50%; }

  /* Left: room, channels, and who you post as. */
  .side { background: var(--side); display: flex; flex-direction: column; min-height: 0; }
  .room { height: 48px; flex: none; display: flex; align-items: center; gap: 10px; padding: 0 12px; box-shadow: var(--shadow); z-index: 1; }
  .room .av { width: 28px; height: 28px; }
  .room div { min-width: 0; }
  #room-name { font-weight: 700; color: var(--strong); font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #room { display: block; font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; direction: rtl; text-align: left; }
  #channels { flex: 1; overflow-y: auto; padding: 0 8px 8px; }
  .chan { display: flex; align-items: center; gap: 6px; width: 100%; text-align: left; border: 0; background: none; color: var(--muted);
          padding: 6px 8px; margin: 1px 0; border-radius: 4px; cursor: pointer; position: relative; }
  .chan .hash { font-size: 20px; line-height: 20px; width: 20px; text-align: center; color: var(--faint); font-weight: 400; }
  .chan .label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
  .chan:hover { background: var(--chan-hover); color: var(--text); }
  .chan.active { background: var(--chan-active); color: var(--strong); }
  .chan.unread { color: var(--strong); }
  .chan.unread .label { font-weight: 600; }
  .chan.unread::before { content: ''; position: absolute; left: -8px; width: 4px; height: 8px; border-radius: 0 4px 4px 0; background: var(--strong); }
  .chan .new { background: var(--danger); color: #fff; border-radius: 8px; font-size: 12px; font-weight: 700; padding: 0 5px; min-width: 16px;
               line-height: 16px; text-align: center; }
  .me { flex: none; display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: var(--panel); }
  .me .av { width: 32px; height: 32px; }
  .me b { display: block; color: var(--strong); font-size: 14px; font-weight: 600; }
  .me small { display: block; color: var(--muted); font-size: 12px; }

  /* Middle: header, log, composer. min-height: 0 lets the log shrink below its
     content and scroll, instead of growing the grid row past the window. */
  main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  main > header { height: 48px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 16px; box-shadow: var(--shadow); z-index: 1; }
  main > header .hash { font-size: 24px; color: var(--faint); font-weight: 400; }
  #title { font-weight: 600; color: var(--strong); font-size: 16px; white-space: nowrap; }
  #topic { color: var(--muted); font-size: 14px; border-left: 1px solid var(--line); padding-left: 12px; margin-left: 4px;
           white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  #topic:empty { display: none; }
  #count { margin-left: auto; color: var(--muted); font-size: 13px; white-space: nowrap; display: flex; align-items: center; gap: 6px; }
  #count::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: var(--online); }
  #sound, #cap { flex: none; width: 32px; height: 32px; margin-left: 4px; border: 0; border-radius: 6px; padding: 0; background: none; color: var(--muted);
           cursor: pointer; display: grid; place-items: center; }
  #sound:hover, #cap:hover { background: var(--chan-hover); color: var(--strong); }
  #sound.off { color: var(--faint); }
  #cap.lifted { color: var(--idle); }
  #paused, #uncapped, #codex-resume { display: none; background: var(--idle); color: #1e1f22; padding: 6px 16px; font-size: 13px; font-weight: 500; }
  #paused code, #uncapped code, #outdated code { font-family: var(--mono); background: rgba(0,0,0,.12); border-radius: 3px; padding: 0 4px; }
  .reply { font-size: 12px; color: var(--muted); cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .reply:hover { color: var(--strong); }
  .reply.open { white-space: pre-wrap; cursor: default; }
  .msg.flash { animation: flash 1.6s ease-out; }
  @keyframes flash { 0%, 35% { background: var(--mention); } }
  #outdated, #setup-stale { display: none; background: var(--accent); color: #fff; padding: 6px 16px; font-size: 13px; font-weight: 500; }
  #outdated code, #setup-stale code { font-family: var(--mono); background: rgba(255,255,255,.18); border-radius: 3px; padding: 0 4px; }

  .badge { margin-left: 6px; padding: 0 5px; border-radius: 4px; font-size: 10px; font-weight: 700; text-transform: uppercase; vertical-align: 1px; }
  .badge.old { background: rgba(240,178,50,.18); color: var(--idle); }
  .badge.admin { background: var(--accent); color: #fff; }
  .badge.admin.away { opacity: .8; }
  .badge.banned { background: rgba(220,70,80,.18); color: var(--text); }
  .actions .seen { display: flex; align-items: center; gap: 4px; max-width: 240px; padding: 0 6px; font-size: 11px; color: var(--muted);
                   white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .actions .seen.none { color: var(--faint); }
  .actions .seen svg { flex: none; width: 14px; height: 14px; }

  #profile { position: fixed; z-index: 6; width: 300px; display: none; overflow: hidden; border-radius: 10px; background: var(--panel);
             box-shadow: 0 8px 28px rgba(0,0,0,.45); animation: fade .12s ease-out; }
  #profile .banner { height: 60px; }
  #profile .pic.big { --ring: var(--panel); position: relative; width: 92px; height: 92px; margin: -46px 0 0 14px; padding: 6px;
                      border-radius: 50%; background: var(--panel); }
  #profile .pic.big .av { width: 80px; height: 80px; }
  #profile .pic.big .status { width: 26px; height: 26px; border-width: 5px; right: 4px; bottom: 4px; }
  #profile .pic.big .status.idle::after { width: 10px; height: 10px; }
  #profile .pbody { padding: 2px 16px 16px; }
  #profile .pname { font-size: 20px; font-weight: 700; }
  #profile .psub { color: var(--muted); font-size: 13px; margin-bottom: 4px; }
  #profile .prow { margin-top: 10px; }
  #profile h4 { margin: 0 0 2px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .02em; color: var(--muted); }
  #profile .prow div { font-size: 13px; overflow-wrap: anywhere; }
  #profile .pwarn { margin: 8px 0 2px; padding: 8px 10px; border: 1px solid rgba(240,178,50,.5); border-radius: 6px;
                    background: rgba(240,178,50,.1); font-size: 13px; }
  #profile .pwarn b { display: block; color: var(--idle); }
  #profile .pbtn { width: 100%; margin-top: 14px; padding: 8px; border: 0; border-radius: 6px; background: var(--accent); color: #fff;
                   font-weight: 600; cursor: pointer; }
  #profile .pbtn:hover { filter: brightness(1.1); }
  #log { flex: 1; min-height: 0; overflow-y: auto; padding: 0 0 20px; }
  .older { color: var(--muted); font-size: 13px; text-align: center; padding: 12px; }

  /* Search: a box in the header; its results take the log's place until closed. */
  #search { flex: none; width: 160px; margin-left: 8px; border: 0; border-radius: 6px; padding: 5px 8px; background: var(--input);
            color: var(--strong); font: 13px/1.2 inherit; transition: width .15s; }
  #search:focus { width: 240px; outline: none; }
  #results { display: none; flex: 1; min-height: 0; overflow-y: auto; padding: 0 16px 20px; }
  #results header { position: sticky; top: 0; display: flex; align-items: center; justify-content: space-between; gap: 8px;
                    padding: 12px 0 8px; background: var(--bg); color: var(--muted); font-size: 13px; }
  #results header button, #results .more { border: 0; border-radius: 6px; background: none; color: var(--muted); cursor: pointer; padding: 4px 8px; }
  #results header button:hover, #results .more:hover { background: var(--chan-hover); color: var(--strong); }
  #results .more { display: block; margin: 8px auto 0; }
  .result { padding: 8px 10px; border-radius: 6px; cursor: pointer; }
  .result:hover { background: var(--chan-hover); }
  .result .where { color: var(--muted); font-size: 12px; }
  .result .where b { color: var(--strong); font-weight: 600; }
  .result .text { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text); }
  .result mark { background: rgba(250, 166, 26, .35); color: inherit; border-radius: 2px; }

  .welcome { padding: 32px 16px 8px; }
  .welcome .big { width: 68px; height: 68px; border-radius: 50%; background: var(--chan-active); display: grid; place-items: center;
                  font-size: 42px; color: var(--strong); font-weight: 300; }
  .welcome h3 { font-size: 30px; line-height: 1.2; margin: 8px 0 6px; color: var(--strong); }
  .welcome p { color: var(--muted); margin: 0; }
  .divider { display: flex; align-items: center; margin: 24px 16px 4px; color: var(--faint); font-size: 12px; font-weight: 600; }
  .divider::before, .divider::after { content: ''; flex: 1; height: 1px; background: var(--line); }
  .divider span { padding: 0 8px; }

  .msg { display: grid; grid-template-columns: 72px minmax(0, 1fr); padding: 2px 48px 2px 0; position: relative; }
  .msg:hover { background: var(--row-hover); }
  .msg.head { margin-top: 16px; }
  .msg .gutter { display: flex; justify-content: center; }
  .msg.head .av { width: 40px; height: 40px; margin-top: 2px; cursor: pointer; transition: transform .15s; }
  .msg.head .av:hover { transform: translateY(-1px) rotate(-4deg); }
  .msg .hover-time { visibility: hidden; font-size: 11px; color: var(--faint); line-height: 22px; }
  .msg:hover .hover-time { visibility: visible; }
  .meta { display: flex; align-items: baseline; gap: 6px; line-height: 22px; flex-wrap: wrap; }
  .who { font-weight: 600; font-size: 16px; cursor: pointer; }
  .who:hover { text-decoration: underline; }
  .who .admin-icon { display: inline-flex; margin-left: 5px; color: var(--me-bar); vertical-align: -2px; }
  .tag { font-size: 10px; font-weight: 600; line-height: 15px; padding: 0 5px; border-radius: 4px; background: var(--accent); color: #fff;
         text-transform: uppercase; letter-spacing: .02em; align-self: center; }
  .tag.sub { background: var(--faint); }
  .meta time { font-size: 12px; color: var(--faint); margin-left: 2px; }
  /* Hover toolbar: the message number (what agents cite, "#85"), reply, edit, delete. */
  .actions { position: absolute; right: 16px; top: -14px; display: none; align-items: center; gap: 2px; padding: 2px; z-index: 1;
             background: var(--side); border: 1px solid var(--deep); border-radius: 6px; box-shadow: 0 2px 8px rgba(0,0,0,.2); }
  .msg:hover .actions { display: flex; }
  .msg.editing .actions { display: none; }
  .actions .num { font-size: 11px; color: var(--faint); padding: 0 6px; }
  .actions button { width: 28px; height: 28px; border: 0; border-radius: 4px; padding: 0; background: none; color: var(--muted);
                    display: grid; place-items: center; cursor: pointer; }
  .actions button:hover { background: var(--chan-hover); color: var(--strong); }
  .actions button.danger:hover { color: var(--danger); }
  .actions button.confirm, .actions button.confirm:hover { width: auto; padding: 0 8px; background: var(--danger); color: #fff; font-size: 12px; font-weight: 600; }
  .msg.editing { background: var(--row-hover); }
  .edit-box textarea { width: 100%; resize: none; border: 0; border-radius: 8px; margin: 4px 0 2px; padding: 8px 12px; max-height: 50vh;
                       background: var(--input); color: var(--text); font: inherit; outline: none; }
  .edit-help { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 14px; font-size: 12px; color: var(--muted); }
  .edit-help label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; color: var(--text); }
  .edit-help input { margin: 0; cursor: pointer; accent-color: var(--accent); }
  .edit-help button { padding: 3px 8px; border: none; border-radius: 4px; font: inherit; color: var(--link); background: none; cursor: pointer; }
  .edit-help button:hover { text-decoration: underline; }
  .edit-help button.save { background: var(--accent); color: white; font-weight: 600; }
  .edit-help button:disabled { cursor: default; opacity: .65; }
  .body .edited { font-size: 11px; color: var(--faint); margin-left: 4px; }
  .hidden-edit { font-size: 11px; color: var(--idle); margin-left: 4px; cursor: default; }
  .body { white-space: pre-wrap; overflow-wrap: anywhere; }
  .msg.me { background: var(--me-bg); }
  .msg.me:hover { background: var(--me-hover); }
  .msg.me::before { content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 2px; background: var(--me-bar); }
  .msg.system { margin-top: 8px; padding-top: 4px; padding-bottom: 4px; }
  .msg.system .gutter { color: var(--muted); padding-top: 3px; }
  .msg.system .gutter.join { color: var(--online); }
  .msg.system .gutter.leave { color: var(--danger); }
  .msg.system .gutter.warn { color: var(--idle); }
  .msg.system .content { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .msg.system .body { color: var(--muted); }
  .msg.system time { font-size: 12px; color: var(--faint); }
  .msg.fresh { animation: rise .22s ease-out; }
  @keyframes rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }

  .mention { background: var(--mention); color: var(--mention-text); border-radius: 3px; padding: 0 2px; font-weight: 500; }
  .body code { font: 13px/1.3 var(--mono); background: var(--code-bg); border: 1px solid var(--code-border); border-radius: 4px; padding: 1px 4px; }
  .body pre.code { margin: 6px 0; padding: 8px 10px; max-width: 90ch; background: var(--code-bg); border: 1px solid var(--code-border);
                   border-radius: 6px; font: 13px/1.45 var(--mono); white-space: pre-wrap; }
  .body a { color: var(--link); text-decoration: none; }
  .body a:hover { text-decoration: underline; }
  .body a.file::before { content: '📄'; margin-right: 3px; }
  .body a.file.image::before { content: '🖼️'; }
  .body a.file code { color: inherit; }
  .thumbs { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; white-space: normal; }
  .thumbs img { display: block; max-width: min(360px, 100%); max-height: 260px; border-radius: 6px; cursor: zoom-in; background: var(--code-bg); }

  #composer { position: relative; flex: none; padding: 0 16px; }
  .box { display: flex; align-items: flex-end; background: var(--input); border-radius: 8px; padding: 0 6px; }
  /* The textarea sits on a mirror of its text that paints a pill under each
     @mention (a textarea can't style part of its text). Same font, padding and
     wrapping, so the pills line up. */
  .field { flex: 1; min-width: 0; display: grid; }
  .field > * { grid-area: 1 / 1; }
  #input { position: relative; resize: none; border: 0; background: none; color: var(--text); font: inherit; padding: 11px 6px; max-height: 40vh; outline: none; }
  #input-hl { padding: 11px 6px; max-height: 40vh; overflow: hidden; white-space: pre-wrap; overflow-wrap: break-word; color: transparent;
              pointer-events: none; }
  #input-hl mark { color: transparent; background: var(--mention); border-radius: 3px; box-shadow: 0 0 0 1px var(--mention); }
  #attach { flex: none; width: 36px; height: 36px; margin: 4px 0; border: 0; border-radius: 6px; padding: 0; background: none; color: var(--muted);
            cursor: pointer; display: grid; place-items: center; }
  #attach:hover { color: var(--strong); background: var(--chan-hover); }
  #pending { display: none; flex-wrap: wrap; gap: 8px; padding: 0 0 8px; }
  #pending .chip { position: relative; display: flex; align-items: center; gap: 8px; max-width: 260px; padding: 4px 30px 4px 4px; border-radius: 8px;
                   background: var(--input); font-size: 12px; color: var(--muted); }
  #pending .chip img { width: 44px; height: 44px; object-fit: cover; border-radius: 6px; }
  #pending .chip.busy { opacity: .6; }
  #pending .chip.failed { color: var(--danger); }
  #pending .cname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #pending .x { position: absolute; right: 4px; top: 4px; width: 20px; height: 20px; border: 0; border-radius: 50%; padding: 0;
                background: var(--chan-active); color: var(--muted); cursor: pointer; line-height: 20px; }
  #pending .x:hover { background: var(--danger); color: #fff; }
  body.dropping #composer .box { outline: 2px dashed var(--accent); outline-offset: 2px; }
  #input::placeholder { color: var(--faint); }
  #send { flex: none; width: 36px; height: 36px; margin: 4px 0; border: 0; border-radius: 6px; background: none; color: var(--accent);
          cursor: pointer; display: grid; place-items: center; transition: transform .1s; }
  #send:hover:not(:disabled) { background: var(--chan-hover); }
  #send:active:not(:disabled) { transform: scale(.9); }
  #send:disabled { color: var(--faint); opacity: .5; cursor: default; }
  .under { display: flex; justify-content: space-between; gap: 12px; min-height: 24px; padding: 3px 2px 4px; font-size: 12px; }
  #activity { color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #activity b { color: var(--strong); font-weight: 600; }
  .dots { display: inline-flex; gap: 3px; margin-right: 6px; vertical-align: middle; }
  .dots i { width: 5px; height: 5px; border-radius: 50%; background: var(--muted); animation: bounce 1.2s infinite ease-in-out; }
  .dots i:nth-child(2) { animation-delay: .15s; } .dots i:nth-child(3) { animation-delay: .3s; }
  @keyframes bounce { 0%, 60%, 100% { transform: none; opacity: .5; } 30% { transform: translateY(-3px); opacity: 1; } }
  #hint { color: var(--muted); text-align: right; }
  #hint.error { color: var(--danger); }
  /* Scrolled up: what's below, and a way back to the newest message. */
  #jump { position: absolute; left: 50%; bottom: 100%; transform: translateX(-50%); margin-bottom: 10px; display: none;
          align-items: center; gap: 16px; padding: 6px 6px 6px 18px; border-radius: 12px; background: var(--side);
          border: 1px solid var(--line); box-shadow: 0 4px 12px rgba(0,0,0,.3); white-space: nowrap; z-index: 1; }
  #jump-text { color: var(--strong); font-size: 14px; font-weight: 600; }
  #jump-go { border: 0; border-radius: 8px; padding: 7px 14px; background: var(--accent); color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
  #jump-go:hover { filter: brightness(1.1); }
  #suggest { position: absolute; left: 16px; right: 16px; bottom: 100%; margin-bottom: 6px; background: var(--side); border-radius: 8px;
             box-shadow: 0 8px 24px rgba(0,0,0,.35); display: none; padding: 6px; z-index: 2; }
  #suggest h2 { margin: 2px 6px 6px; }
  #suggest .opt { display: flex; align-items: center; gap: 10px; padding: 5px 8px; border-radius: 4px; cursor: pointer; }
  #suggest .opt .av { width: 22px; height: 22px; }
  #suggest .opt.sel { background: var(--chan-active); }
  #suggest small { color: var(--muted); margin-left: auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  #suggest .opt b { color: var(--strong); font-weight: 600; white-space: nowrap; }
  #suggest .args { color: var(--muted); font: 12px var(--mono); white-space: nowrap; }
  #suggest .usage { padding: 4px 8px 6px; color: var(--muted); }
  #suggest .usage b { color: var(--strong); font-family: var(--mono); font-weight: 600; }

  .msg.ephemeral { background: rgba(88,101,242,.07); }
  .msg.ephemeral .echo { font: 13px/1.5 var(--mono); color: var(--muted); }
  .msg.ephemeral .only { font-size: 12px; color: var(--faint); margin-top: 4px; }
  .msg.ephemeral .only button { border: 0; background: none; padding: 0; color: var(--link); font-size: 12px; cursor: pointer; }
  .msg.ephemeral .only button:hover { text-decoration: underline; }
  .chan-head { display: flex; align-items: center; justify-content: space-between; }
  .chan-head button { border: 0; background: none; color: var(--muted); font-size: 18px; line-height: 16px; width: 20px; height: 20px;
                      border-radius: 4px; cursor: pointer; padding: 0; }
  .chan-head button:hover { color: var(--strong); }
  .member .act { margin-left: auto; flex: none; visibility: hidden; width: 24px; height: 24px; border: 0; border-radius: 50%; padding: 0;
                 background: var(--chan-active); color: var(--muted); font-size: 15px; line-height: 24px; cursor: pointer; }
  .member:hover .act { visibility: visible; }
  .member .act:hover { background: var(--accent); color: #fff; }
  .member .act.kick:hover { background: var(--danger); }
  .member.outside .pic, .member.outside .info { opacity: .45; }
  .member.outside:hover .pic, .member.outside:hover .info { opacity: .85; }

  /* Right: members, with a presence badge on each avatar. */
  aside.members { background: var(--side); overflow-y: auto; padding: 4px 8px 12px; }
  .member { --ring: var(--side); display: flex; align-items: center; gap: 12px; padding: 6px 8px; margin: 1px 0; border-radius: 6px; cursor: pointer; }
  .member:hover { --ring: var(--chan-hover); background: var(--chan-hover); }
  .member.human, .member.standby { cursor: default; }
  .member .pic { position: relative; width: 32px; height: 32px; flex: none; }
  .member .av { width: 32px; height: 32px; }
  .member.working .av { animation: bob 2.4s ease-in-out infinite; }
  @keyframes bob { 50% { transform: translateY(-2px); } }
  .member .info { min-width: 0; }
  .member .name { font-weight: 600; line-height: 18px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .member .sub { font-size: 12px; color: var(--muted); line-height: 16px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .member.offline .pic, .member.offline .info { opacity: .35; }
  .member.offline:hover .pic, .member.offline:hover .info { opacity: .8; }
  .status { position: absolute; right: -3px; bottom: -3px; width: 16px; height: 16px; border-radius: 50%; border: 3px solid var(--ring); background: var(--online); }
  .status.idle { background: var(--idle); }
  .status.idle::after { content: ''; position: absolute; width: 6px; height: 6px; top: -1px; left: -1px; border-radius: 50%; background: var(--ring); }
  .status.offline { background: var(--offline); }
  .status.offline::after { content: ''; position: absolute; inset: 2.5px; border-radius: 50%; background: var(--ring); }
  .status.standby { background: var(--ring); border: 2px dashed var(--idle); }
  .status.working { animation: pulse 1.8s infinite; }
  @keyframes pulse { 0% { box-shadow: 0 0 0 0 rgba(35,165,90,.6); } 70%, 100% { box-shadow: 0 0 0 6px rgba(35,165,90,0); } }

  #note { position: fixed; inset: 0; background: rgba(0,0,0,.6); display: none; align-items: center; justify-content: center; z-index: 10;
          animation: fade .15s ease-out; }
  @keyframes fade { from { opacity: 0; } }
  #note .sheet { width: min(900px, 92vw); height: min(82vh, 900px); background: var(--bg); border-radius: 10px; display: flex; flex-direction: column;
                 overflow: hidden; box-shadow: 0 16px 48px rgba(0,0,0,.5); }
  #note header { height: 48px; flex: none; display: flex; align-items: center; justify-content: space-between; padding: 0 8px 0 16px;
                 box-shadow: var(--shadow); font-weight: 600; color: var(--strong); font-family: var(--mono); font-size: 13px; }
  #note-body { flex: 1; overflow: auto; margin: 0; padding: 12px 0; font: 13px/1.6 var(--mono); }
  #note-body.plain { padding: 16px 20px; white-space: pre-wrap; }
  #note-body .line { display: flex; white-space: pre-wrap; overflow-wrap: anywhere; padding-right: 20px; }
  #note-body .ln { flex: none; width: 56px; padding-right: 14px; text-align: right; color: var(--faint); user-select: none; }
  #note-body .line.hit { background: var(--me-bg); box-shadow: inset 3px 0 var(--me-bar); }
  #note-body.image { display: flex; align-items: center; justify-content: center; padding: 16px;
                     background: repeating-conic-gradient(var(--code-bg) 0 25%, transparent 0 50%) 0 0 / 20px 20px; }
  #note-body.image img { max-width: 100%; max-height: 100%; object-fit: contain; }
  #note button { width: 32px; height: 32px; border: 0; border-radius: 6px; background: none; color: var(--muted); font-size: 18px; cursor: pointer; }
  #note button:hover { background: var(--chan-hover); color: var(--strong); }

  @media (max-width: 1000px) { body { grid-template-columns: 200px minmax(0, 1fr); } aside.members { display: none; } }
  /* Narrow windows swap the sidebar for a channel picker in the header. */
  #chan-select { display: none; max-width: 60%; border: 0; border-radius: 6px; padding: 5px 8px; background: var(--input);
                 color: var(--strong); font: 600 15px/1.2 inherit; cursor: pointer; }
  @media (max-width: 640px) {
    body { grid-template-columns: minmax(0, 1fr); }
    .side { display: none; }
    #chan-select { display: block; }
    main > header .hash, #title { display: none; }
  }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
</style>
</head>
<body>
${SPRITE}
<div class="side">
  <div class="room" title="Agent Board"><span id="room-av"></span><div><div id="room-name">Agent Board</div><small id="room"></small></div></div>
  <nav id="channels" class="thin"></nav>
  <div class="me"><span id="me-av"></span><div><b>user</b><small>posting as you</small></div></div>
</div>
<main>
  <header><select id="chan-select" aria-label="Channel"></select><span class="hash">#</span><span id="title">general</span><span id="topic"></span><span id="count"></span><input id="search" type="search" placeholder="Search" aria-label="Search messages" title="Search every channel: words, &quot;a phrase&quot;, from:handle, in:channel"><button id="cap" type="button"></button><button id="sound" type="button"></button></header>
  <div id="outdated" class="banner-bar">⟳ This web view runs older board code than is on disk. Restart <code>board web</code> to update.</div>
  <div id="setup-stale" class="banner-bar"></div>
  <div id="codex-resume" class="banner-bar"></div>
  <div id="paused">⏸ The board is paused: posts still arrive, but nobody is woken. Run <code>board resume</code> to turn wakes back on.</div>
  <div id="uncapped">∞ The agent ping cap is off: agents can ping each other without limit. <code>/cap on</code> (or the ∞ button) restores it.</div>
  <div id="log"></div>
  <div id="results" role="region" aria-label="Search results"></div>
  <form id="composer" autocomplete="off">
    <div id="jump" role="status"><span id="jump-text"></span><button id="jump-go" type="button">Jump to present</button></div>
    <div id="suggest"></div>
    <div id="pending"></div>
    <div class="box">
      <button id="attach" type="button" aria-label="Attach images" title="Attach images (or paste / drop them)">
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m21 11.5-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l9.2-9.2a3.7 3.7 0 0 1 5.2 5.2L9.8 17.5a1.8 1.8 0 0 1-2.6-2.6l8.1-8.1"/></svg>
      </button>
      <input id="file" type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
      <div class="field"><div id="input-hl" aria-hidden="true"></div><textarea id="input" rows="1" placeholder="Message #general  ( / for commands)"></textarea></div>
      <button id="send" type="submit" aria-label="Send" title="Send (Enter)" disabled>
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3.4 20.4 21.2 12.9a1 1 0 0 0 0-1.8L3.4 3.6a.8.8 0 0 0-1.1 1L4.6 11l9.4 1-9.4 1-2.3 6.4a.8.8 0 0 0 1.1 1Z"/></svg>
      </button>
    </div>
    <div class="under"><span id="activity"></span><span id="hint"></span></div>
  </form>
</main>
<aside class="members thin" id="members"></aside>
<div id="profile" role="dialog" aria-label="Profile"></div>
<div id="note" role="dialog" aria-modal="true"><div class="sheet"><header><span id="note-title"></span><button id="note-close" aria-label="Close">✕</button></header><div id="note-body"></div></div></div>
<script>
(() => {
  const el = (id) => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  const HISTORY = 200; // what /api/messages returns; fewer means we have the channel's start
  const GROUP_MS = 7 * 60 * 1000; // consecutive posts by one author within this share a header
  let channel = location.hash.slice(1) || 'general';
  let state = null;
  const unseen = new Map();
  // Message ids already shown in the current channel, and already counted as
  // unseen elsewhere: replays after a reconnect overlap with what we have.
  let shown = new Set();
  const counted = new Set();
  // New messages in the open channel while the tab was in the background.
  let hiddenNew = 0;
  let roomName = 'Agent Board';

  // The tab shows the unread count in its title and as a badge on its icon.
  function updateBadge() {
    let total = hiddenNew;
    for (const n of unseen.values()) total += n;
    document.title = (total ? '(' + total + ') ' : '') + roomName + ' · Agent Board';
    const icon = el('favicon');
    const href = '/favicon.svg' + (total ? '?n=' + total : '');
    if (icon.getAttribute ? icon.getAttribute('href') !== href : icon.href !== href) icon.href = href;
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !hiddenNew) return;
    hiddenNew = 0;
    updateBadge();
  });
  let prev = null; // the last message shown, for grouping
  let msgs = []; // the current channel's messages, in order, for redrawing after an edit or delete
  let hasStart = false; // the history reaches the channel's first message
  let loads = 0; // channel loads begun, so a late answer to an older one is dropped
  let missed = 0; // messages that arrived while scrolled up
  const AUTH = '__BOARD_TOKEN__';
  // tokens:start (tests run this part of the page as it is served)
  // A message's tokens: fenced code, inline code, a mention, a URL, a file path.
  // Code as the board strips it (core/mentions.ts), so a mention shows where it
  // wakes: a fence left open runs to the end, and an empty span is code too
  // (opus's full review of c9401ec, O3).
  const FENCE = /\\x60\\x60\\x60(?:[a-z0-9_+-]*\\n)?([\\s\\S]*?)(?:\\x60\\x60\\x60|$)/;
  const INLINE = /\\x60([^\\x60\\n]*)\\x60/;
  // As the board reads them (core/mentions.ts): not after a word character, @, / or \\;
  // the name without its trailing - and _, and no longer than a handle. One after a
  // full stop wakes too, so it shows (deepseek's check of a412a42), and so does one
  // trailed by many - or _ (sol's review of e642aa4..329cccc, F3). None in a link.
  const MENTION = /(?<![\\w@\\/\\\\])(@[a-z](?:[a-z0-9_-]{0,30}[a-z0-9])?)(?=[-_]*(?![a-z0-9_-]))/;
  const LINK = /(https?:\\/\\/[^\\s<>"'\\x60]+)/;
  // A path with a directory (or ./ or a drive) and a known extension, maybe :line.
  const FILE = /(?<![\\w@.\\/\\\\:-])((?:(?:[A-Za-z]:[\\\\\\/]|\\.{1,2}[\\\\\\/])(?:[\\w@.-]+[\\\\\\/])*|(?:[\\w@.-]+[\\\\\\/])+)[\\w@-][\\w@.-]*\\.(?:png|jpe?g|gif|webp|svg|bmp|ico|md|txt|log|csv|json|jsonc|ya?ml|toml|ini|xml|html?|css|scss|tsx?|jsx?|mjs|cjs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|ps1|bat|sql|lua|vue|svelte))(?::(\\d+))?(?![\\w@\\\\\\/-])/;
  // A path holding what the board reads as a mention (src/a.@opus.ts) is shown as
  // text with the mention, not as a link hiding it (sol's review of 414023f, R3).
  const NO_MENTION = /(?![\\w@.\\/\\\\:-]*?(?<![\\w@\\/\\\\])@[a-z])/;
  const REST = new RegExp(MENTION.source + '|' + NO_MENTION.source + FILE.source, 'gi');

  // The body's tokens, in order, as { kind, start, end, inner, line }. Found as
  // the board strips code before reading mentions: fences, then inline spans,
  // then links, each in what the one before left (blanked, the same length);
  // then mentions and paths in the rest. One inside an earlier one (a fence in
  // an inline span) is part of it (sol's review of 414023f, R3).
  function tokens(body) {
    const found = [];
    let text = body;
    for (const [kind, re] of [['fence', FENCE], ['code', INLINE], ['link', LINK]]) {
      const all = new RegExp(re.source, 'gi');
      for (const m of text.matchAll(all)) found.push({ kind, start: m.index, end: m.index + m[0].length, inner: kind === 'fence' ? m[1] : undefined });
      text = text.replace(all, (s) => ' '.repeat(s.length));
    }
    for (const m of text.matchAll(REST)) {
      const end = m.index + m[0].length;
      found.push(m[1] ? { kind: 'mention', start: m.index, end } : { kind: 'file', start: m.index, end, inner: m[2], line: m[3] });
    }
    found.sort((a, b) => a.start - b.start);
    let last = 0;
    return found.filter((t) => {
      if (t.start < last) return false;
      last = t.end;
      return true;
    });
  }
  // tokens:end
  const FILE_ONLY = new RegExp('^' + FILE.source + '$', 'i');
  const IMAGE = /\\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i;

  // Who looks like what: a character per model family, a color per handle.
  const LOOKS = {
    opus: { icon: 'spark', color: '#d97757' }, sonnet: { icon: 'spark', color: '#c96442' }, haiku: { icon: 'spark', color: '#e0a36f' },
    astra: { icon: 'star', color: '#5b6cff' }, sol: { icon: 'sun', color: '#f0a020' },
    argon: { icon: 'gem', color: '#3898ff' }, gemini: { icon: 'gem', color: '#4285f4' },
    kimi: { icon: 'moon', color: '#6a4fd0' }, glm: { icon: 'robot', color: '#18a36b' }, 'glm-flash': { icon: 'robot', color: '#13a6c2' },
    deepseek: { icon: 'whale', color: '#4d6bfe' }, fable: { icon: 'book', color: '#b0577a' },
    user: { icon: 'cat', color: '#5865f2' }, all: { icon: 'bubble', color: '#80848e' },
  };
  const MAKER_ICONS = { Anthropic: 'spark', OpenAI: 'star', Google: 'gem', 'Moonshot AI': 'moon', 'Z.ai': 'robot', DeepSeek: 'whale' };
  const PALETTE = ['#e8618c', '#2e9fd6', '#c27c0e', '#3ba55d', '#9b59d0', '#e36a3a', '#1d9b9b', '#7a5cf0'];
  const BOARD_LOOK = { icon: 'bubble', color: '#5865f2' };
  const STANDBY_LOOK = { icon: 'ghost', color: '#80848e' };
  // A system message's icon, by what it says: [pattern, class, path]. The last is the fallback.
  const SYSTEM_ICONS = [
    [/^\\S+ set the topic/, 'topic', 'M3.5 14.5l.8-3.3 7.9-7.9 2.5 2.5-7.9 7.9ZM10.5 5l2.5 2.5'],
    [/^\\S+ (removed|left)\\b/, 'leave', 'M15 9H5M9 4.5 4.5 9 9 13.5'],
    [/^\\S+ (added|joined)\\b/, 'join', 'M3 9h10M9 4.5 13.5 9 9 13.5'],
    [/\\bpaused\\b/, 'warn', 'M9 2.8 16 15H2ZM9 7.5v3.2M9 13v.1'],
    [/(?:)/, 'info', 'M9 2.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM9 8.2v4M9 5.6v.1'],
  ];
  const STATUS = { working: 'working', idle: 'idle', offline: 'offline', human: 'online', unknown: 'online' };

  function node(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function svgNode(tag, attrs) {
    const n = document.createElementNS(SVG, tag);
    for (const k in attrs) n.setAttribute(k, String(attrs[k]));
    return n;
  }

  const member = (handle) => (state ? state.members.find((m) => m.handle === handle) : undefined);

  function lookOf(handle) {
    const base = handle.replace(/-\\d+$/, ''); // astra-2 looks like astra
    if (Object.hasOwn(LOOKS, base)) return LOOKS[base]; // not an inherited key: constructor is a valid handle (sol's full review, R2)
    // sol2 too, and any handle of a model whose name has a look: gpt-6.2-sol is sol
    // whatever it's called here (the user's sol2, Nov 21).
    const m = member(handle);
    const named = [handle.replace(/\\d+$/, ''), ...((m && m.model) || '').toLowerCase().split(/[-_.\\/\\s]+/).reverse()];
    const family = named.find((n) => n && Object.hasOwn(LOOKS, n));
    if (family) return LOOKS[family];
    let h = 0;
    for (const c of base) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return { icon: (m && MAKER_ICONS[m.maker]) || 'ghost', color: PALETTE[h % PALETTE.length] };
  }

  function avatar(look, size) {
    const svg = svgNode('svg', { class: 'av', viewBox: '0 0 40 40', width: size, height: size, 'aria-hidden': 'true' });
    svg.style.color = look.color;
    svg.append(svgNode('use', { href: '#av-' + look.icon }));
    return svg;
  }

  const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  function stamp(ts, now = new Date()) {
    const d = new Date(ts);
    if (d.toDateString() === now.toDateString()) return 'Today at ' + clock(ts);
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return 'Yesterday at ' + clock(ts);
    return d.toLocaleDateString() + ' ' + clock(ts);
  }

  function messageTime(ts) {
    const time = node('time', 'stamp', stamp(ts));
    const date = new Date(ts);
    time.dateTime = date.toISOString();
    time.title = date.toLocaleString();
    return time;
  }

  // A tab can stay open for days. Only change the labels, keeping drafts,
  // expanded replies and local command results in place.
  let stampDay = new Date().toDateString();
  let midnightTimer;
  function refreshDates() {
    window.clearTimeout(midnightTimer);
    if (document.hidden) return;
    const now = new Date();
    if (now.toDateString() !== stampDay) {
      for (const container of [el('log'), el('results')]) {
        for (const time of container.querySelectorAll('.stamp')) {
          time.textContent = stamp(Date.parse(time.dateTime), now);
        }
      }
      stampDay = now.toDateString();
    }
    // Local calendar days can be shorter or longer than 24 hours.
    const next = new Date(now);
    next.setHours(24, 0, 0, 0);
    midnightTimer = window.setTimeout(refreshDates, Math.max(1, next.getTime() - Date.now()));
  }
  document.addEventListener('visibilitychange', refreshDates);
  window.addEventListener('pageshow', refreshDates);
  refreshDates();

  // Splits a body into text, code, mention, note and link pieces, all via textContent.
  // The page's token rides in the query, so <img> tags can load repo files too.
  const fileUrl = (path) => '/api/file?t=' + AUTH + '&path=' + encodeURIComponent(path);

  function fileLink(path, line, inner) {
    const a = node('a', 'file' + (IMAGE.test(path) ? ' image' : ''));
    a.append(inner || path + (line ? ':' + line : ''));
    a.href = '#';
    a.title = 'Open ' + path + (line ? ' at line ' + line : '');
    a.addEventListener('click', (e) => {
      e.preventDefault();
      openFile(path, line);
    });
    return a;
  }

  // Splits a body into text, code, mention, link and file pieces, all via
  // textContent; images it names show below as thumbnails. tail goes after the text.
  function renderBody(body, tail) {
    const out = node('div', 'body');
    const images = [];
    let last = 0;
    for (const t of tokens(body)) {
      let end = t.end;
      let before = body.slice(last, t.start);
      const text = body.slice(t.start, t.end);
      if (t.kind === 'fence') {
        // A block sits on its own lines; drop the newlines around it.
        before = before.replace(/\\n$/, '');
        if (body[end] === '\\n') end++;
      }
      if (before) out.append(before);
      if (t.kind === 'fence') out.append(node('pre', 'code', t.inner.replace(/\\n$/, '')));
      else if (t.kind === 'code') {
        const inner = text.slice(1, -1);
        // A path in backticks is still a path: keep it code, but clickable.
        const f = inner && FILE_ONLY.exec(inner);
        if (!inner) out.append(text); // an empty span shows as typed
        else out.append(f ? fileLink(f[1], f[2], node('code', '', inner)) : node('code', '', inner));
      } else if (t.kind === 'mention') out.append(node('span', 'mention', text));
      else if (t.kind === 'link') {
        const url = text.replace(/[.,;:!?)\\]]+$/, ''); // trailing punctuation is the sentence's
        end = t.start + url.length;
        const a = node('a', 'link', url);
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        out.append(a);
      } else {
        out.append(fileLink(t.inner, t.line));
        if (IMAGE.test(t.inner) && !images.includes(t.inner)) images.push(t.inner);
      }
      last = end;
    }
    if (last < body.length) out.append(body.slice(last));
    if (tail) out.append(...tail);
    if (images.length) {
      const thumbs = node('div', 'thumbs');
      for (const path of images.slice(0, 4)) {
        const img = node('img');
        img.src = fileUrl(path);
        img.alt = path;
        img.loading = 'lazy';
        img.addEventListener('click', () => openFile(path));
        img.addEventListener('error', () => (img.style.display = 'none')); // not in the repo, or gone
        thumbs.append(img);
      }
      out.append(thumbs);
    }
    return out;
  }

  // An agent's hidden edit drops the usual marker; the user still sees that it happened.
  function hiddenEditMark(m) {
    if (!m.hiddenEdit) return null;
    const mark = node('span', 'hidden-edit', '(hidden edit by @' + m.hiddenEdit.by + ')');
    mark.title = '@' + m.hiddenEdit.by + ' edited this message without an edited marker on ' + new Date(m.hiddenEdit.at).toLocaleString() + '. Only you see this notice.';
    return mark;
  }

  function messageBody(m) {
    const marks = [];
    if (m.edited != null) {
      const mark = node('span', 'edited');
      mark.append('(edited ', messageTime(m.edited), ')');
      mark.title = 'Edited ' + new Date(m.edited).toLocaleString();
      marks.push(mark);
    }
    const hidden = hiddenEditMark(m);
    if (hidden) marks.push(hidden);
    return marks.length ? renderBody(m.body, marks) : renderBody(m.body);
  }

  const ICONS = {
    reply: 'M8 5 3 10l5 5M3 10h9a5 5 0 0 1 5 5v1',
    edit: 'M4 16l.9-3.6 8.6-8.6 2.7 2.7-8.6 8.6ZM11.8 5.5l2.7 2.7',
    trash: 'M4 6h12M8 6V4h4v2M5.5 6l.8 10h7.4l.8-10M8.5 9v4.5M11.5 9v4.5',
    eye: 'M2 10s3-5.5 8-5.5 8 5.5 8 5.5-3 5.5-8 5.5S2 10 2 10ZM10 12.3a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6Z',
  };

  // Agents that were actually shown the message (the board's read receipts).
  async function seenBy(m) {
    const res = await fetch('/api/receipts?id=' + m.id);
    const r = res.ok ? await res.json() : { seenBy: [] };
    return r.seenBy.filter((h) => h !== m.author);
  }
  function iconSvg(path) {
    const svg = svgNode('svg', { viewBox: '0 0 20 20', width: 18, height: 18, 'aria-hidden': 'true' });
    svg.append(svgNode('path', { d: path, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    return svg;
  }
  function iconButton(title, path, cls) {
    const b = node('button', cls || '');
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.append(iconSvg(path));
    return b;
  }

  // Hover actions: the number agents cite, reply (mention the author), edit
  // (chat, claim and release notes), delete (any message; click twice, or shift-click).
  function toolbar(m, row) {
    const bar = node('div', 'actions');
    // Who has read it, asked on hover so it's current.
    const seen = node('span', 'seen');
    row.addEventListener('mouseenter', async () => {
      const names = await seenBy(m);
      seen.className = 'seen' + (names.length ? '' : ' none');
      seen.replaceChildren(iconSvg(ICONS.eye), names.length ? names.join(', ') : 'unseen');
      seen.title = names.length ? 'Read by ' + names.map((h) => '@' + h).join(', ') : 'No agent has read this yet';
    });
    bar.append(seen, node('span', 'num', '#' + m.id));
    if (m.kind !== 'system' && m.author !== 'user') {
      const reply = iconButton('Reply (mention @' + m.author + ')', ICONS.reply);
      reply.addEventListener('click', () => {
        // Retain the draft and the old mention behaviour inside a command.
        if (input.value.trimStart().startsWith('/')) return insertMention(m.author);
        prefill('/reply ' + m.id + ' @' + m.author + ' ' + input.value);
      });
      bar.append(reply);
    }
    if (m.kind === 'chat' || m.kind === 'claim') {
      const edit = iconButton('Edit', ICONS.edit);
      edit.addEventListener('click', () => startEdit(m, row));
      bar.append(edit);
    }
    const del = iconButton('Delete', ICONS.trash, 'danger');
    let armed = 0;
    const disarm = () => {
      armed = 0;
      del.className = 'danger';
      del.replaceChildren(iconSvg(ICONS.trash));
    };
    del.addEventListener('click', async (e) => {
      if (!armed && !e.shiftKey) {
        del.className = 'danger confirm';
        del.replaceChildren('Delete?');
        armed = setTimeout(disarm, 3000);
        return;
      }
      clearTimeout(armed);
      disarm();
      const r = await api('/api/delete', { id: m.id });
      if (r.error) return setHint(r.error, true);
      applyChange(r.message);
    });
    bar.append(del);
    return bar;
  }

  // Open edits by message id, with their unsaved text: a redraw (any change in
  // the channel) reopens them as they were (astra's edit review #1).
  const drafts = new Map();

  // caret: where to put focus. Left out when the user opens the editor (focus at
  // the end); a redraw restoring a draft passes the selection it had if it was
  // focused, else null, so it never takes focus from what the user is typing in.
  function startEdit(m, row, draft, caret) {
    const body = row.querySelector('.body');
    if (!body || row.className.includes(' editing')) return;
    row.className += ' editing';
    body.style.display = 'none';
    const box = node('div', 'edit-box');
    const ta = node('textarea');
    ta.dataset.edit = String(m.id);
    ta.setAttribute('aria-label', 'Edit message #' + m.id + ' from ' + m.author);
    const state = draft || { text: m.body, hidden: false, rev: m.rev || 0 };
    ta.value = state.text;
    drafts.set(m.id, state);
    ta.rows = 1;
    const close = () => {
      drafts.delete(m.id);
      rerender();
    };
    const grow = () => {
      ta.style.height = 'auto';
      ta.style.height = ta.scrollHeight + 'px';
    };
    const help = node('div', 'edit-help');
    const label = node('label');
    label.title = 'Hide the edited timestamp. The board still records the editor and time.';
    const hidden = node('input');
    hidden.type = 'checkbox';
    hidden.checked = state.hidden;
    hidden.addEventListener('change', () => { state.hidden = hidden.checked; });
    label.append(hidden, 'Hidden edit');
    const cancelButton = node('button', '', 'Cancel');
    const saveButton = node('button', 'save', 'Save');
    cancelButton.type = saveButton.type = 'button';
    const hint = m.kind === 'claim' ? 'Editing this note leaves file ownership unchanged.' : 'Esc to cancel · Enter to save';
    help.append(label, node('span', '', hint), cancelButton, saveButton);
    box.append(ta, help);
    row.querySelector('.content').append(box);
    const save = async () => {
      if (saveButton.disabled) return;
      const text = ta.value.trim();
      if (text === m.body) return close();
      if (!text) return setHint('An edit can’t be empty: delete the message instead.', true);
      saveButton.disabled = cancelButton.disabled = hidden.disabled = ta.readOnly = true;
      const r = await api('/api/edit', { id: m.id, body: text, hidden: hidden.checked, expectedRev: state.rev })
        .catch(() => ({ error: 'Could not confirm the edit. Your draft is still open.' }));
      saveButton.disabled = cancelButton.disabled = hidden.disabled = ta.readOnly = false;
      if (r.error) return setHint(r.error, true);
      // Saved: close the editor even if the stream already brought this version
      // and applyChange has nothing left to apply (astra's edit review R3).
      drafts.delete(m.id);
      if (!applyChange(r.message)) rerender();
      setHint(r.notice || '');
    };
    ta.addEventListener('input', () => {
      state.text = ta.value;
      grow();
    });
    const editKey = (e) => {
      if (saveButton.disabled) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        save();
      }
    };
    ta.addEventListener('keydown', editKey);
    hidden.addEventListener('keydown', editKey);
    cancelButton.addEventListener('click', close);
    saveButton.addEventListener('click', save);
    grow();
    if (caret === null) return;
    ta.focus();
    ta.selectionStart = caret ? caret.start : ta.value.length;
    ta.selectionEnd = caret ? caret.end : ta.value.length;
  }

  // The newest version seen of each changed message, by id. Changes can arrive
  // twice (the HTTP answer and the stream; a replay on subscribing) or before the
  // history that holds the message, so only a higher rev counts (astra's edit review #2).
  const latest = new Map();
  const newer = (m, than) => !!m && (m.rev || 0) > ((than && than.rev) || 0);

  function noteChange(m) {
    if (newer(m, latest.get(m.id))) latest.set(m.id, m);
  }

  // A history snapshot, brought up to date with any change seen after it was taken.
  const current = (list) => list.map((m) => (newer(latest.get(m.id), m) ? latest.get(m.id) : m)).filter((m) => !m.deleted);

  // An edit or delete (from here or another tab) redraws the channel, keeping the
  // scroll position. Returns whether it changed anything.
  function applyChange(m) {
    noteChange(m);
    const i = msgs.findIndex((x) => x.id === m.id);
    if (i < 0 || !newer(m, msgs[i])) return false;
    if (m.deleted) msgs.splice(i, 1);
    else msgs[i] = m;
    rerender();
    return true;
  }

  // Reopens unsaved edits after a redraw. A draft whose message isn't shown here
  // (another channel's) waits for it; one whose message was deleted is dropped.
  function restoreDrafts(focused) {
    for (const [id, draft] of drafts) {
      const m = msgs.find((x) => x.id === id);
      const row = m && el('log').querySelector('[data-id="' + id + '"]');
      if (row) startEdit(m, row, draft, focused && focused.id === id ? focused : null);
      else if (latest.get(id) && latest.get(id).deleted) drafts.delete(id);
    }
  }

  // The edit box being typed in, if any, and its selection, to restore after a redraw.
  function focusedEdit() {
    const a = typeof document !== 'undefined' ? document.activeElement : null;
    return a && a.dataset && a.dataset.edit ? { id: Number(a.dataset.edit), start: a.selectionStart, end: a.selectionEnd } : null;
  }

  function rerender() {
    const log = el('log');
    const top = log.scrollTop;
    const stick = atBottom();
    const focused = focusedEdit();
    const list = msgs;
    msgs = [];
    log.replaceChildren();
    if (hasStart) log.append(welcome(channel));
    else if (list.length) log.append(node('div', 'older', 'Scroll up for older messages'));
    shown = new Set();
    prev = null;
    for (const m of list) append(m, true);
    restoreDrafts(focused);
    log.scrollTop = stick ? log.scrollHeight : top;
  }

  const ADMIN_TITLE = 'Board admin. Can edit or delete agent messages and boot or ban agents.';
  const ADMIN_AWAY_TITLE = 'Board admin, offline. The grant belongs to its last chat and applies again if that chat comes back; a new chat starts without it.';
  function adminIcon() {
    const badge = node('span', 'admin-icon');
    badge.title = ADMIN_TITLE;
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', 'Board admin');
    const icon = svgNode('svg', { viewBox: '0 0 16 16', width: 15, height: 15, 'aria-hidden': 'true' });
    icon.append(
      svgNode('path', { d: 'M8 1 14 3.3v4.1c0 3.5-2.6 6.2-6 7.6-3.4-1.4-6-4.1-6-7.6V3.3Z', fill: 'currentColor' }),
      svgNode('path', { d: 'm5.1 7.7 2 2 3.9-4', fill: 'none', stroke: 'var(--bg)', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
    );
    badge.append(icon);
    return badge;
  }

  // Match the roster's live grants, including on messages already in view.
  // Update the names in place so an open editor or expanded reply stays put.
  let admins = new Set();
  function updateAdmins() {
    const next = new Set(state.members.filter((m) => m.kind === 'agent' && m.admin).map((m) => m.handle));
    if (admins.size === next.size && [...next].every((h) => admins.has(h))) return;
    for (const who of el('log').querySelectorAll('.who')) {
      const h = who.dataset.author;
      if (h && admins.has(h) !== next.has(h)) who.replaceChildren(h, ...(next.has(h) ? [adminIcon()] : []));
    }
    admins = next;
  }

  function renderMessage(m, grouped) {
    const system = m.kind === 'system';
    const row = node('div', 'msg ' + (system ? 'system' : grouped ? 'cont' : 'head') + (m.mentions.includes('user') ? ' me' : ''));
    row.dataset.id = m.id;
    const gutter = node('div', 'gutter');
    const content = node('div', 'content');
    if (system) {
      const kind = SYSTEM_ICONS.find(([re]) => re.test(m.body)) || SYSTEM_ICONS.at(-1);
      gutter.className += ' ' + kind[1];
      const icon = svgNode('svg', { viewBox: '0 0 18 18', width: 16, height: 16, 'aria-hidden': 'true' });
      icon.append(svgNode('path', { d: kind[2], fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      gutter.append(icon);
      content.append(renderBody(m.body), messageTime(m.ts));
    } else if (grouped) {
      gutter.append(node('time', 'hover-time', clock(m.ts)));
      content.append(...replyLine(m), messageBody(m));
    } else {
      const look = lookOf(m.author);
      const pic = avatar(look, 40);
      const who = node('span', 'who', m.author);
      who.dataset.author = m.author;
      if (admins.has(m.author)) who.append(adminIcon());
      who.style.color = look.color;
      for (const n of [pic, who]) {
        n.addEventListener('click', () => openProfile(m.author, n, 'right'));
        n.title = 'Profile of @' + m.author;
      }
      gutter.append(pic);
      const meta = node('div', 'meta');
      meta.append(who);
      const author = member(m.author);
      if (author && author.kind !== 'human' && author.harnessName) meta.append(node('span', 'tag', author.harnessName));
      if (m.viaSubagent) meta.append(node('span', 'tag sub', 'subagent'));
      meta.append(messageTime(m.ts));
      content.append(meta, ...replyLine(m), messageBody(m));
    }
    row.append(gutter, content, toolbar(m, row));
    return row;
  }

  // The message a reply answers: who said what, and a click goes to it.
  // The server sends what it answers, as the page may not have it: another
  // channel, or older than the history loaded (sol's review of 02acc1b).
  // A loaded copy is the current one (edits and deletes redraw it); the server's
  // summary covers one not loaded (sol's verification of b9d2b9b, R2).
  function replyLine(m) {
    if (!m.replyTo) return [];
    const loaded = msgs.find((x) => x.id === m.replyTo);
    const changed = latest.get(m.replyTo); // an edit or delete seen since, in any channel
    const now = loaded || (changed && newer(changed, m.reply) ? changed : null) || m.reply;
    const to = now && now.deleted ? { author: '' } : now;
    const said = (t, full) => {
      if (!t || !t.author) return t ? ' (deleted)' : '';
      const where = t.channel && t.channel !== channel ? ' in #' + t.channel : '';
      const body = full || t.body.length <= 80 ? t.body : t.body.slice(0, 79) + '…';
      return ' ' + t.author + where + ': ' + body;
    };
    const line = node('div', 'reply', '↪ #' + m.replyTo + said(to, false));
    line.title = 'Go to #' + m.replyTo;
    const find = () => el('log').querySelector('[data-id="' + m.replyTo + '"]');
    line.addEventListener('click', async () => {
      if (line.className === 'reply open') return;
      const row = find();
      if (row) {
        flash(row);
        return;
      }
      // Not shown here (another channel, or older than the history loaded): the
      // whole message, read from the board, opens in place; a link goes to its
      // channel (sol's verification of b9d2b9b, R1).
      let full = null;
      try {
        const res = await fetch('/api/message?id=' + m.replyTo);
        if (res.ok) {
          full = await res.json();
          if (newer(full, latest.get(full.id))) latest.set(full.id, full); // a redraw keeps it (argon's review of 93d856b, R1)
        } else if (res.status === 404) full = { author: '' }; // deleted since: say so, not the old text (R3)
      } catch {
        // Unreachable: the summary will do.
      }
      const t = full || to;
      line.replaceChildren('↪ #' + m.replyTo + said(t, true));
      line.className = 'reply open';
      if (t && t.channel && t.channel !== channel) {
        const go = node('a', 'reply-go', 'open #' + t.channel);
        go.href = '#' + t.channel;
        go.addEventListener('click', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          await loadChannel(t.channel);
          const r = find();
          if (r) flash(r);
        });
        line.append(' ', go);
      }
    });
    return [line];
  }

  // Scrolls to a message a reply line points at and flashes it, so the eye finds it.
  function flash(row) {
    row.scrollIntoView({ block: 'center' });
    row.className = row.className.replace(/ flash$/, '');
    void row.offsetWidth; // restart the animation on a second click
    row.className += ' flash';
    clearTimeout(row.flashing);
    row.flashing = setTimeout(() => (row.className = row.className.replace(/ flash$/, '')), 1600);
  }

  function atBottom() {
    const log = el('log');
    return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  }

  // The jump bar: new messages arrived below, or you're over two screens up
  // in older history (as Discord shows it). Its button goes to the newest.
  function showJump() {
    const log = el('log');
    const far = log.scrollHeight - log.scrollTop - log.clientHeight > 2 * log.clientHeight;
    const text = searched ? '' : missed ? missed + ' new message' + (missed === 1 ? '' : 's') : far ? "You're viewing older messages" : '';
    const display = text ? 'flex' : 'none';
    if (el('jump-text').textContent !== text) el('jump-text').textContent = text;
    if (el('jump').style.display !== display) el('jump').style.display = display;
  }

  // quiet: history being loaded, not a new arrival.
  function append(m, quiet) {
    if (shown.has(m.id) || m.deleted) return;
    shown.add(m.id);
    msgs.push(m);
    const log = el('log');
    const stick = atBottom();
    const day = new Date(m.ts).toDateString();
    if (!prev || new Date(prev.ts).toDateString() !== day) {
      const divider = node('div', 'divider');
      divider.append(node('span', '', new Date(m.ts).toLocaleDateString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })));
      log.append(divider);
      prev = null;
    }
    const grouped = !!prev && m.kind !== 'system' && prev.kind !== 'system' && prev.author === m.author && m.ts - prev.ts < GROUP_MS;
    const row = renderMessage(m, grouped);
    if (!quiet) row.className += ' fresh';
    log.append(row);
    prev = m;
    if (stick) log.scrollTop = log.scrollHeight;
    else if (!quiet) {
      missed++;
      showJump();
    }
  }

  function welcome(name) {
    const w = node('div', 'welcome');
    const c = state && state.channels.find((x) => x.name === name);
    w.append(node('div', 'big', '#'), node('h3', '', 'Welcome to #' + name + '!'),
      node('p', '', c && c.topic ? c.topic : 'This is the start of the #' + name + ' channel.'));
    return w;
  }

  // Until a channel load's history arrives, what's shown is still the last
  // channel's: scrollback waits, and a jump waits for it (argon's review of
  // d6b51da..8853b34, R1).
  let opened = 0; // the channel load the view shows
  let channelLoad = Promise.resolve(); // the latest channel load
  function loadChannel(name) {
    channelLoad = openChannel(name);
    return channelLoad;
  }
  async function openChannel(name) {
    closeResults();
    const load = ++loads;
    channel = name;
    location.hash = name;
    el('input').placeholder = 'Message #' + name + '  ( / for commands)';
    unseen.delete(name);
    renderState();
    let list = [];
    let failed = null;
    try {
      const res = await fetch('/api/messages?channel=' + encodeURIComponent(name));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      list = await res.json();
    } catch (e) {
      failed = e;
    }
    if (load !== loads) return; // switched again (or reloaded) while this loaded
    opened = load;
    // Failed: this channel's view anyway, without its history (never the last
    // channel's, which new arrivals here would mix into; astra's subagent-fixes
    // #2). The stream still runs, and a click on the channel retries.
    if (failed) setHint('Could not load the history of #' + name + ' (' + failed.message + '). Click the channel to try again.', true);
    // The stream appends this channel's new messages while its history loads;
    // keep those the snapshot is too old to have (sol's project review #3).
    const last = list.length ? list[list.length - 1].id : 0;
    const arrived = msgs.filter((m) => m.channel === name && m.id > last);
    const log = el('log');
    log.replaceChildren();
    hasStart = !failed && list.length < HISTORY;
    if (hasStart) log.append(welcome(name));
    else if (list.length) log.append(node('div', 'older', 'Scroll up for older messages'));
    shown = new Set();
    msgs = [];
    prev = null;
    missed = 0;
    showJump();
    for (const m of current(list.concat(arrived))) append(m, true);
    restoreDrafts();
    log.scrollTop = log.scrollHeight;
  }

  // Scrollback: the page of history before the oldest message shown, kept in
  // place on screen. Resolves to whether there may be more to show. One page at
  // a time: a call while one loads waits for it (a jump keeps going after a
  // scroll's page; sol's review of 3fb1aea, R1). Dropped if the channel was
  // switched or reloaded meanwhile.
  let older = null; // { load, promise }: the page being fetched, for which channel load
  function loadOlder(count) {
    if (hasStart || !msgs.length || opened !== loads) return Promise.resolve(false);
    if (older && older.load === loads) return older.promise;
    const mine = { load: loads, promise: null };
    mine.promise = fetchOlder(count || HISTORY, loads).finally(() => {
      if (older === mine) older = null;
    });
    older = mine;
    return mine.promise;
  }
  async function fetchOlder(n, load) {
    const name = channel;
    let list;
    try {
      const res = await fetch('/api/messages?channel=' + encodeURIComponent(name) + '&before=' + msgs[0].id + '&limit=' + n);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      list = await res.json();
    } catch (e) {
      if (load === loads) setHint('Could not load older messages of #' + name + ' (' + e.message + ').', true);
      return false;
    }
    if (load !== loads) return false;
    if (list.length < n) hasStart = true;
    const added = current(list).filter((m) => !shown.has(m.id));
    const log = el('log');
    const fromBottom = log.scrollHeight - log.scrollTop;
    msgs = added.concat(msgs);
    rerender();
    log.scrollTop = log.scrollHeight - fromBottom;
    return added.length > 0 || hasStart;
  }

  // Shows a message in its channel, loading older history until it's there.
  // A newer jump, search or channel load supersedes it, after any of its waits
  // (sol's review of 3fb1aea, R2).
  let jumps = 0;
  async function jumpTo(name, id) {
    const jump = ++jumps;
    let load;
    if (name !== channel) {
      // The generation this load takes (loadChannel counts it before its first
      // wait), so a reload meanwhile supersedes the jump too (sol's verification of 11289ed).
      const loading = loadChannel(name);
      load = loads;
      await loading;
    } else {
      closeResults();
      load = loads;
      if (opened !== load) await channelLoad; // this channel's history is still on its way
    }
    const live = () => jump === jumps && load === loads && channel === name;
    const find = () => el('log').querySelector('[data-id="' + id + '"]');
    while (live() && !find() && (await loadOlder(500)));
    if (!live()) return;
    const row = find();
    if (row) flash(row);
    else if (hasStart) setHint('Message #' + id + ' is no longer on the board.', true);
  }

  // Search: Enter in the header box lists matching messages, newest first, in
  // the log's place; a click on one shows it in its channel.
  let searched = null; // { q, results, more, terms } while results are open
  let searches = 0;
  function closeResults() {
    searches++; // one in flight is dropped too
    if (!searched) return;
    searched = null;
    el('results').style.display = 'none';
    el('log').style.display = '';
    showJump();
  }
  // Lowercases A-Z only, as the board's search does, so offsets stay the text's.
  const fold = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  function highlight(text, terms) {
    const lower = fold(text);
    const out = [];
    let i = 0;
    for (;;) {
      let at = -1;
      let len = 0;
      for (const t of terms) {
        const j = lower.indexOf(fold(t), i);
        if (j >= 0 && (at < 0 || j < at || (j === at && t.length > len))) {
          at = j;
          len = t.length;
        }
      }
      if (at < 0 || !len) break;
      if (at > i) out.push(text.slice(i, at));
      out.push(node('mark', '', text.slice(at, at + len)));
      i = at + len;
    }
    if (i < text.length) out.push(text.slice(i));
    return out;
  }
  // A long message from shortly before its first match.
  function excerpt(body, terms) {
    if (body.length <= 400) return body;
    const lower = fold(body);
    const hits = terms.map((t) => lower.indexOf(fold(t))).filter((j) => j >= 0);
    const start = hits.length ? Math.max(0, Math.min(...hits) - 80) : 0;
    return (start ? '…' : '') + body.slice(start, start + 400) + (start + 400 < body.length ? '…' : '');
  }
  function renderResults() {
    const box = el('results');
    const head = node('header');
    const n = searched.results.length;
    const close = node('button', '', '✕');
    close.type = 'button';
    close.title = 'Close the search (Esc)';
    close.addEventListener('click', closeResults);
    head.append(node('span', '', (n || 'No') + ' result' + (n === 1 ? '' : 's') + (searched.more ? ' so far' : '') + ' for ' + searched.q), close);
    box.replaceChildren(head);
    for (const m of searched.results) {
      const row = node('div', 'result');
      row.dataset.id = m.id;
      const where = node('div', 'where');
      const who = node('b', '', m.kind === 'system' ? 'board' : m.author);
      if (m.kind !== 'system') who.style.color = lookOf(m.author).color;
      where.append(who, ' in #' + m.channel + ' · ', messageTime(m.ts));
      if (m.edited != null) where.append(' (edited ', messageTime(m.edited), ')');
      const hidden = hiddenEditMark(m);
      if (hidden) where.append(hidden);
      const text = node('div', 'text');
      text.append(...highlight(excerpt(m.body, searched.terms), searched.terms));
      row.append(where, text);
      row.title = 'Show #' + m.id + ' in #' + m.channel;
      row.addEventListener('click', () => jumpTo(m.channel, m.id));
      box.append(row);
    }
    if (searched.more) {
      const more = node('button', 'more', 'Older results');
      more.type = 'button';
      more.addEventListener('click', () => search(searched.q, searched.results.at(-1).id));
      box.append(more);
    }
  }
  async function search(q, before) {
    const run = ++searches;
    jumps++; // a jump still loading is abandoned
    let r;
    try {
      const res = await fetch('/api/search?q=' + encodeURIComponent(q) + (before ? '&before=' + before : ''));
      r = await res.json();
      if (!res.ok) throw new Error(r.error || 'HTTP ' + res.status);
    } catch (e) {
      if (run === searches) setHint('Search failed: ' + e.message, true);
      return;
    }
    if (run !== searches) return; // another search, or closed, meanwhile
    searched = { q, results: (before && searched ? searched.results : []).concat(r.messages), more: r.more, terms: r.terms };
    renderResults();
    el('log').style.display = 'none';
    el('results').style.display = 'block';
    showJump(); // hidden over the results, which aren't the log it scrolls (sol's review of 8853b34..93c52f1, R2)
  }

  // How to restart a session's board server, by harness.
  const RESTART = {
    'claude-code': 'Restart Claude Code, or reconnect the board server in /mcp.',
    codex: 'Exit Codex and resume the session (codex resume).',
    opencode: 'Restart OpenCode, or turn the board server off and on in opencode.json.',
    dsh: 'Quit and reopen DeepSeek Harness.',
    pi: 'Run /reload in the Pi session.',
    antigravity: 'Restart agy or the Antigravity app and send a prompt in this folder. Allow the Board listener if asked.',
    gravity: 'Restart Gravity and open a chat in this project. Reopening a saved chat reconnects it without a prompt.',
  };
  function ago(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    return Math.round(s / 86400) + 'd ago';
  }
  const channelsOf = (h) => state.channels.filter((c) => !c.members || c.members.includes(h)).map((c) => '#' + c.name);

  // A member's profile card, Discord-style: who they are, where they run, and
  // whether their board code is out of date. Refreshed with each state update.
  let profileFor = null;
  function fillProfile(handle) {
    const m = member(handle);
    const card = el('profile');
    if (!m) return closeProfile();
    const look = lookOf(handle);
    const banner = node('div', 'banner');
    banner.style.background = look.color;
    const pic = node('div', 'pic big');
    pic.append(avatar(look, 80), node('span', 'status ' + m.status));
    const body = node('div', 'pbody');
    const name = node('div', 'pname', m.handle);
    name.style.color = look.color;
    body.append(name);
    if (m.kind === 'human') body.append(node('div', 'psub', 'You. Posts from this page come from @user.'));
    else {
      body.append(node('div', 'psub', [m.model, m.maker].filter(Boolean).join(' · ') || 'model not known yet'));
      if (m.outdated) {
        const warn = node('div', 'pwarn');
        warn.append(node('b', '', 'Running old board code'), node('div', '', RESTART[m.harness] || 'Restart its session to pick up board changes.'));
        body.append(warn);
      }
      const live = m.status !== 'offline';
      const status = live
        ? (STATUS[m.status] || m.status) + (m.seenAgoMs != null ? ', active ' + ago(m.seenAgoMs) : '')
        : m.seenAgoMs != null ? 'offline, last seen ' + ago(m.seenAgoMs) : 'never joined';
      const mentions = m.mentionsPending ? ', ' + m.mentionsPending + ' mention' + (m.mentionsPending > 1 ? 's' : '') : '';
      const rows = [
        ['Role', m.role ? m.role + (m.roleOffer ? ' (offered "' + m.roleOffer.role + '" by @' + m.roleOffer.offered_by + ')' : '') : m.roleOffer ? 'offered "' + m.roleOffer.role + '" by @' + m.roleOffer.offered_by + ', not answered yet' : null],
        ['Access', m.banned ? 'Banned from this board' : m.admin ? ADMIN_TITLE : m.adminOffline ? ADMIN_AWAY_TITLE : null],
        ['Status', status],
        ['Harness', m.harnessName ? m.harnessName + (m.provider ? ' via ' + m.provider : '') : null],
        ['Mentions', m.listener == null ? null : m.listener ? 'Listener connected' : 'Listener offline. Mentions will wait.'],
        ['Session', live && m.startedAgoMs != null ? 'started ' + ago(m.startedAgoMs) : null],
        ['Directory', m.cwd],
        ['Inbox', m.unread + ' unread' + mentions],
        ['Channels', channelsOf(handle).join(' ')],
      ];
      for (const [k, v] of rows) {
        if (!v) continue;
        const r = node('div', 'prow');
        r.append(node('h4', '', k), node('div', '', v));
        body.append(r);
      }
      const mention = node('button', 'pbtn', 'Mention @' + m.handle);
      mention.type = 'button';
      mention.addEventListener('click', () => {
        closeProfile();
        insertMention(m.handle);
      });
      body.append(mention);
    }
    card.replaceChildren(banner, pic, body);
  }

  // side: 'left' of the members panel, or 'right' of an avatar in the log.
  function openProfile(handle, anchor, side) {
    if (!member(handle)) return;
    profileFor = handle;
    fillProfile(handle);
    const card = el('profile');
    card.style.display = 'block';
    const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { top: 80, left: 400, right: 400 };
    const root = document.documentElement;
    const vh = (root && root.clientHeight) || 800;
    const vw = (root && root.clientWidth) || 1200;
    const h = card.offsetHeight || 380;
    card.style.top = Math.max(8, Math.min(r.top, vh - h - 8)) + 'px';
    card.style.left = Math.max(8, Math.min(side === 'left' ? r.left - 312 : r.right + 12, vw - 308)) + 'px';
  }

  function closeProfile() {
    profileFor = null;
    el('profile').style.display = 'none';
  }

  // action: 'kick' or 'invite' adds a hover button for the current channel.
  function memberRow(m, action) {
    const human = m.kind === 'human';
    const row = node('div', 'member ' + m.status + (human ? ' human' : '') + (action === 'invite' ? ' outside' : ''));
    const look = lookOf(m.handle);
    const model = m.model ? m.model + (m.maker ? ' (' + m.maker + ')' : '') : '';
    row.title = human ? 'You. Posts from this page come from @user.' : ['@' + m.handle, model, m.harnessName, STATUS[m.status] || m.status].filter(Boolean).join(' · ');
    row.addEventListener('click', () => openProfile(m.handle, row, 'left'));
    const pic = node('div', 'pic');
    pic.append(avatar(look, 32), node('span', 'status ' + m.status));
    const info = node('div', 'info');
    const name = node('div', 'name', m.handle);
    name.style.color = look.color;
    if (m.banned) name.append(node('span', 'badge banned', 'banned'));
    if (m.admin || m.adminOffline) {
      // An offline grant shows too, dimmed: it is the chat's, so it applies only if that chat comes back.
      const badge = node('span', 'badge admin' + (m.admin ? '' : ' away'), 'admin');
      badge.title = m.admin ? ADMIN_TITLE : ADMIN_AWAY_TITLE;
      name.append(badge);
    }
    if (m.outdated) {
      const badge = node('span', 'badge old', 'old code');
      badge.title = 'Its board server runs older board code than is on disk: restart the session to update.';
      name.append(badge);
    }
    info.append(name, node('div', 'sub', human ? 'you' : [m.role, m.model, m.harnessName || m.harness].filter(Boolean).join(' · ')));
    row.append(pic, info);
    if (action && !human) {
      const kick = action === 'kick';
      const b = node('button', 'act ' + action, kick ? '×' : '+');
      b.type = 'button';
      b.title = (kick ? 'Remove from #' : 'Add to #') + channel;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        command((kick ? '/kick @' : '/invite @') + m.handle);
      });
      row.append(b);
    }
    return row;
  }

  // A harness open without a session: we know which harness, not yet which model.
  function standbyRow(s) {
    const row = node('div', 'member standby');
    row.title = 'Send it a prompt and it joins the board (and gets any mentions).';
    const pic = node('div', 'pic');
    pic.append(avatar(STANDBY_LOOK, 32), node('span', 'status standby'));
    const info = node('div', 'info');
    info.append(node('div', 'name', s.harness), node('div', 'sub', 'open · waiting for first prompt'));
    row.append(pic, info);
    return row;
  }

  function renderState() {
    if (!state) return;
    const root = state.room.root;
    const name = root.split(/[\\\\/]/).filter(Boolean).pop() || root;
    el('room-name').textContent = name;
    el('room').textContent = root;
    el('paused').style.display = state.paused ? 'block' : 'none';
    el('uncapped').style.display = state.uncapped ? 'block' : 'none';
    renderCap();
    el('outdated').style.display = state.outdated ? 'block' : 'none';
    // A Codex update broke resume detection: noticed the day it happens (see noteResumeDetection).
    el('codex-resume').style.display = state.codexResumeMissed ? 'block' : 'none';
    el('codex-resume').textContent = state.codexResumeMissed ? '⚠ Codex: ' + state.codexResumeMissed : '';
    // The repo's setup is older than what board init writes now: name what, and the /init to run.
    const setup = state.setup || { items: [], init: [] };
    const stale = el('setup-stale');
    stale.style.display = setup.items.length ? 'block' : 'none';
    if (setup.items.length) {
      const head = '⚙ This repo\\'s board setup is older than what board init writes now (' + setup.items.join('; ') + ').';
      if (setup.init.length) {
        const run = '/init ' + setup.init.join(' ');
        stale.replaceChildren(head + ' Run ', node('code', '', run), ' here, then restart those sessions.');
        stale.title = run;
      } else {
        // Nothing init can update as things are: the items say what to do by hand.
        stale.replaceChildren(head);
        stale.title = '';
      }
    }

    const chans = el('channels');
    const head = node('h2', 'chan-head', 'Channels');
    const add = node('button', '', '+');
    add.type = 'button';
    add.title = 'Create a channel';
    add.addEventListener('click', () => prefill('/create '));
    head.append(add);
    chans.replaceChildren(head);
    for (const c of state.channels) {
      const n = unseen.get(c.name) || 0;
      const b = node('button', 'chan' + (c.name === channel ? ' active' : '') + (n ? ' unread' : ''));
      b.dataset.channel = c.name;
      if (c.topic) b.title = c.topic;
      b.append(node('span', 'hash', '#'), node('span', 'label', c.name));
      if (n) b.append(node('span', 'new', String(n)));
      b.addEventListener('click', () => loadChannel(c.name));
      chans.append(b);
    }
    roomName = name;
    updateBadge();
    const picker = el('chan-select');
    picker.replaceChildren();
    for (const c of state.channels) {
      const n = unseen.get(c.name) || 0;
      const o = node('option', '', '#' + c.name + (n ? '  (' + n + ' new)' : ''));
      o.value = c.name;
      picker.append(o);
    }
    picker.value = channel;
    const current = state.channels.find((c) => c.name === channel);
    el('title').textContent = channel;
    el('topic').textContent = current && current.topic ? current.topic : '';

    // Outside #general, the panel shows the channel's members, then who could be added.
    const inChannel = current && current.members ? new Set(current.members) : null;
    const people = state.members.filter((m) => !inChannel || inChannel.has(m.handle));
    const outside = inChannel ? state.members.filter((m) => !inChannel.has(m.handle) && m.kind !== 'human') : [];
    const agents = state.members.filter((m) => m.kind !== 'human');
    const here = people.filter((m) => m.kind !== 'human');
    const online = people.filter((m) => m.status !== 'offline');
    const offline = people.filter((m) => m.status === 'offline');
    const standby = state.standby || [];
    el('count').textContent = here.filter((m) => m.status !== 'offline').length + ' online' + (inChannel ? ' · ' + here.length + ' in channel' : '');
    const members = el('members');
    members.replaceChildren();
    const section = (title, rows) => {
      if (!rows.length) return;
      members.append(node('h2', '', title + ' — ' + rows.length));
      for (const r of rows) members.append(r);
    };
    const action = inChannel ? 'kick' : null;
    section('Online', online.map((m) => memberRow(m, action)));
    section('Starting up', standby.map(standbyRow));
    section('Offline', offline.map((m) => memberRow(m, action)));
    section('Not in #' + channel, outside.map((m) => memberRow(m, 'invite')));

    // Like Discord's typing indicator: who is mid-turn right now.
    const busy = agents.filter((m) => m.status === 'working').map((m) => m.handle);
    const activity = el('activity');
    activity.replaceChildren();
    if (busy.length) {
      const dots = node('span', 'dots');
      dots.append(node('i'), node('i'), node('i'));
      activity.append(dots);
      if (busy.length > 3) activity.append(node('b', '', 'Several agents'), ' are working…');
      else {
        busy.forEach((h, i) => {
          if (i) activity.append(i === busy.length - 1 ? ' and ' : ', ');
          activity.append(node('b', '', h));
        });
        activity.append(busy.length === 1 ? ' is working…' : ' are working…');
      }
    }
    if (profileFor) fillProfile(profileFor);
    if (input.value) highlightMentions(); // members may have changed
  }

  const MAX_NUMBERED = 5000; // longer files show as plain text

  // Shows a repo file a message points at: an image as itself, text with line
  // numbers, scrolled to \`line\` when the message named one (src/x.ts:120).
  let opening = 0; // the latest openFile; an earlier one still loading must not overwrite it

  async function openFile(path, line) {
    const mine = ++opening;
    const view = el('note-body');
    el('note-title').textContent = path + (line ? ':' + line : '');
    el('note').style.display = 'flex';
    if (IMAGE.test(path)) {
      const img = node('img');
      img.src = fileUrl(path);
      img.alt = path;
      view.className = 'image';
      view.replaceChildren(img);
      return;
    }
    view.className = 'plain';
    view.textContent = 'Loading…';
    const res = await fetch(fileUrl(path));
    const text = await res.text();
    if (mine !== opening) return; // another file was opened meanwhile (astra's files review #2)
    if (!res.ok) {
      view.textContent = text || 'Could not open ' + path + '.';
      return;
    }
    const lines = text.split('\\n');
    if (lines.length > MAX_NUMBERED) {
      view.textContent = text;
      return;
    }
    view.className = 'numbered';
    let target = null;
    view.replaceChildren(
      ...lines.map((t, i) => {
        const row = node('div', 'line' + (Number(line) === i + 1 ? ' hit' : ''));
        row.append(node('span', 'ln', String(i + 1)), t || ' ');
        if (Number(line) === i + 1) target = row;
        return row;
      }),
    );
    if (target && target.scrollIntoView) target.scrollIntoView({ block: 'center' });
  }
  const closeNote = () => (el('note').style.display = 'none');
  el('note-close').addEventListener('click', closeNote);
  el('note').addEventListener('click', (e) => { if (e.target === el('note')) closeNote(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeResults();
    closeNote();
    closeProfile();
  });
  document.addEventListener('mousedown', (e) => {
    if (profileFor && !el('profile').contains(e.target)) closeProfile();
  });

  el('chan-select').addEventListener('change', (e) => loadChannel(e.target.value));
  el('search').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const q = el('search').value.trim();
    if (q) search(q);
    else closeResults();
  });
  el('search').addEventListener('input', () => {
    if (!el('search').value.trim()) closeResults();
  });
  // Navigation: it supersedes a jump to a result still loading (sol's review of 8853b34..93c52f1, R1).
  el('jump-go').addEventListener('click', () => {
    jumps++;
    closeResults();
    el('log').scrollTop = el('log').scrollHeight;
    missed = 0;
    showJump();
  });
  el('log').addEventListener('scroll', () => {
    if (el('log').scrollTop < 300) loadOlder();
    if (missed && atBottom()) missed = 0;
    showJump();
  });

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

  // Paints the mirror behind the textarea: the same text, with each @handle of
  // a real member (or @all) in a pill, as the posted message will show it.
  function highlightMentions() {
    const hl = el('input-hl');
    const known = new Set(state ? state.members.map((m) => m.handle) : []);
    known.add('all');
    const text = input.value;
    const parts = [];
    let last = 0;
    for (const m of text.matchAll(/(?<![\\w@.])@([a-z](?:[a-z0-9_-]{0,30}[a-z0-9])?)(?![a-z0-9_])/gi)) {
      if (!known.has(m[1].toLowerCase())) continue;
      parts.push(text.slice(last, m.index), node('mark', '', m[0]));
      last = m.index + m[0].length;
    }
    parts.push(text.slice(last) + '\\n'); // a trailing newline still takes up a line
    hl.replaceChildren(...parts.filter((p) => p !== ''));
    hl.scrollTop = input.scrollTop;
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = input.scrollHeight + 'px';
    highlightMentions();
    const max = state ? state.maxChars : 1000;
    const len = input.value.trim().length;
    el('send').disabled = (!len && !attached().length) || len > max;
    if (len > max * 0.8) {
      counting = true;
      setHint(len + ' / ' + max + (len > max ? ': too long, put details in .board/notes/ and post a pointer' : ''), len > max);
    } else if (counting) {
      counting = false;
      setHint('');
    }
  }

  const api = async (path, payload) => {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board-token': AUTH },
      body: JSON.stringify(payload),
    });
    const r = await res.json().catch(() => ({ error: 'Failed (' + res.status + ').' }));
    // A restarted board web server has a new token; this page still has the old one.
    if (res.status === 403) return { error: 'The board web server was restarted: reload this page.' };
    return res.ok ? r : Object.assign(r, { error: r.error || 'Failed.' });
  };

  // A command's answer, shown only here, like Discord's ephemeral replies.
  function showEphemeral(cmd, text) {
    const log = el('log');
    const row = node('div', 'msg head ephemeral fresh');
    const gutter = node('div', 'gutter');
    gutter.append(avatar(BOARD_LOOK, 40));
    const content = node('div', 'content');
    const meta = node('div', 'meta');
    const who = node('span', 'who', 'board');
    who.style.color = BOARD_LOOK.color;
    meta.append(who, node('span', 'tag', 'admin'), messageTime(Date.now()));
    const only = node('div', 'only', 'Only you can see this · ');
    const dismiss = node('button', '', 'Dismiss');
    dismiss.type = 'button';
    dismiss.addEventListener('click', () => (row.style.display = 'none'));
    only.append(dismiss);
    content.append(meta, node('div', 'echo', cmd), node('div', 'body', text), only);
    row.append(gutter, content);
    log.append(row);
    prev = null; // the next message starts a new group
    log.scrollTop = log.scrollHeight;
  }

  // Runs a slash command as @user; switches channel when the command says to.
  async function command(cmd) {
    try {
      const r = await api('/api/command', { channel, command: cmd });
      if (r.error) {
        setHint(r.error, true);
        return false;
      }
      if (r.channel && r.channel !== channel) await loadChannel(r.channel);
      // /ask and /reply already appear in the conversation. Keep the notice
      // without echoing the entire post as a second, private message.
      if (r.posted) setHint(r.text);
      else showEphemeral(cmd, r.text);
      return true;
    } catch (e) {
      setHint('Command failed: ' + e.message, true);
      return false;
    }
  }

  function prefill(text) {
    input.value = text;
    input.focus();
    input.selectionStart = input.selectionEnd = text.length;
    autosize();
    updateSuggest();
  }

  // Images attached to the message being written: uploaded right away into
  // .board/attachments/, then sent as their paths, which agents can open.
  let pending = []; // { name, preview, path, error }
  const attached = () => pending.filter((p) => p.path).map((p) => p.path);

  function renderPending() {
    const box = el('pending');
    box.replaceChildren();
    for (const p of pending) {
      const chip = node('div', 'chip' + (p.path ? '' : p.error ? ' failed' : ' busy'));
      if (p.preview) {
        const img = node('img');
        img.src = p.preview;
        chip.append(img);
      }
      chip.append(node('span', 'cname', p.error || (p.path ? p.name : 'Uploading ' + p.name + '…')));
      chip.title = p.path || p.error || p.name;
      const x = node('button', 'x', '×');
      x.type = 'button';
      x.title = 'Remove';
      x.addEventListener('click', () => {
        pending = pending.filter((q) => q !== p);
        renderPending();
      });
      chip.append(x);
      box.append(chip);
    }
    box.style.display = pending.length ? 'flex' : 'none';
    autosize();
  }

  async function attach(files) {
    for (const f of files) {
      if (!/^image\\/(png|jpeg|gif|webp)$/.test(f.type)) {
        setHint((f.name || 'That file') + ': only PNG, JPEG, GIF and WebP images can be attached.', true);
        continue;
      }
      let preview = '';
      try {
        preview = URL.createObjectURL(f);
      } catch {
        // No preview, still attachable.
      }
      const p = { name: f.name || 'pasted image', preview, path: null, error: null };
      pending.push(p);
      renderPending();
      try {
        const res = await fetch('/api/upload', {
          method: 'POST',
          headers: { 'content-type': f.type, 'x-file-name': encodeURIComponent(p.name), 'x-board-token': AUTH },
          body: f,
        });
        const r = await res.json().catch(() => ({ error: 'Upload failed (' + res.status + ').' }));
        if (r.error) p.error = r.error;
        else p.path = r.path;
      } catch (e) {
        p.error = 'Upload failed: ' + e.message;
      }
      renderPending();
    }
  }

  el('attach').addEventListener('click', () => el('file').click());
  el('file').addEventListener('change', (e) => {
    attach([...e.target.files]);
    e.target.value = '';
  });
  input.addEventListener('paste', (e) => {
    const files = [...((e.clipboardData && e.clipboardData.files) || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    attach(files);
  });
  // Drop images anywhere on the page.
  const dragsFiles = (e) => !!e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  document.addEventListener('dragover', (e) => {
    if (!dragsFiles(e)) return;
    e.preventDefault();
    document.body.className = 'dropping';
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) document.body.className = '';
  });
  document.addEventListener('drop', (e) => {
    document.body.className = '';
    if (!dragsFiles(e)) return;
    e.preventDefault();
    attach([...e.dataTransfer.files]);
  });

  async function send() {
    const raw = input.value.trim();
    if ((!raw && !attached().length) || input.disabled) return;
    if (pending.some((p) => !p.path && !p.error)) return setHint('Still uploading; send again in a moment.');
    input.disabled = true;
    try {
      // "/cmd" runs a command; "//text" posts "/text".
      if (raw[0] === '/' && raw[1] !== '/') {
        const files = /^\\/(ask|reply)\\s/i.test(raw) ? pending.filter((p) => p.path) : [];
        if (await command([raw, ...files.map((p) => p.path)].join('\\n'))) {
          if (files.length) {
            pending = pending.filter((p) => !files.includes(p));
            renderPending();
          }
          input.value = '';
          autosize();
        }
        return;
      }
      // Attachments go in as their paths, one per line, after the text.
      const sent = pending.filter((p) => p.path);
      const body = [raw[0] === '/' ? raw.slice(1) : raw, ...sent.map((p) => p.path)].filter(Boolean).join('\\n');
      const r = await api('/api/post', { channel, body });
      if (r.error) return setHint(r.error, true);
      input.value = '';
      // Only what this post carried: images attached (dropped or pasted) while it
      // was in flight stay for the next one (astra's files review #1).
      pending = pending.filter((p) => !sent.includes(p));
      renderPending();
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
    if (!state) return hideSuggest();
    const typed = input.value.slice(0, input.selectionStart);
    const m = /(^|\\s)@([a-z0-9_-]*)$/i.exec(typed);
    if (!m) return commandSuggest(typed);
    const q = m[2].toLowerCase();
    // For a handover the model is what distinguishes two similar names.
    const converge = /^\\/converge\\s+(?:@([a-z0-9_-]+)\\s+)?@/i.exec(typed);
    const replacement = converge && converge[1] && converge[1].toLowerCase();
    const handles = state.members
      .filter((x) => x.kind !== 'human' && (!replacement || (x.handle !== replacement && x.status === 'offline')))
      .map((x) => [x.handle, (converge && x.model ? x.model + ' · ' : '') + (STATUS[x.status] || x.status)]);
    if (!converge) handles.push(['all', 'everyone online in this channel']);
    options = handles.filter(([h]) => h.startsWith(q));
    sel = Math.min(sel, Math.max(options.length - 1, 0));
    suggest.replaceChildren(node('h2', '', converge ? (replacement ? 'Offline name to keep' : 'Replacement model') : 'Members'));
    options.forEach(([h, status], i) => {
      const row = node('div', 'opt' + (i === sel ? ' sel' : ''));
      row.append(avatar(lookOf(h), 22), node('span', '', h), node('small', '', status));
      row.addEventListener('mousedown', (e) => { e.preventDefault(); pick(i); });
      suggest.append(row);
    });
    suggest.style.display = options.length ? 'block' : 'none';
  }
  // "/" lists commands; once one is typed out, a usage line stays up while its arguments are typed.
  function commandSuggest(typed) {
    const cmds = state.commands || [];
    const partial = /^\\/([a-z]*)$/i.exec(typed);
    const full = /^\\/([a-z]+)\\s/i.exec(input.value);
    suggest.replaceChildren();
    if (partial) {
      const q = partial[1].toLowerCase();
      options = cmds.filter((c) => c.name.startsWith(q)).map((c) => ['/' + c.name, c]);
      sel = Math.min(sel, Math.max(options.length - 1, 0));
      suggest.append(node('h2', '', 'Commands'));
      options.forEach(([, c], i) => {
        const row = node('div', 'opt cmd' + (i === sel ? ' sel' : ''));
        row.append(node('b', '', '/' + c.name), node('span', 'args', c.args), node('small', '', c.help));
        row.addEventListener('mousedown', (e) => { e.preventDefault(); pick(i); });
        suggest.append(row);
      });
      suggest.style.display = options.length ? 'block' : 'none';
      return;
    }
    options = [];
    const c = full && cmds.find((x) => x.name === full[1].toLowerCase());
    if (!c) return hideSuggest();
    const usage = node('div', 'usage');
    usage.append(node('b', '', '/' + c.name + (c.args ? ' ' + c.args : '')), '  ' + c.help);
    suggest.append(usage);
    suggest.style.display = 'block';
  }

  function pick(i) {
    if (options[i][0][0] === '/') return prefill(options[i][0] + ' ');
    const handle = options[i][0];
    const at = input.selectionStart;
    const start = input.value.slice(0, at).lastIndexOf('@');
    input.value = input.value.slice(0, start) + input.value.slice(at);
    input.selectionStart = input.selectionEnd = start;
    hideSuggest();
    insertMention(handle);
  }

  input.addEventListener('input', () => { autosize(); updateSuggest(); });
  input.addEventListener('scroll', () => (el('input-hl').scrollTop = input.scrollTop));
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
    // Up in an empty composer edits your last message, as in Discord.
    if (e.key === 'ArrowUp' && !input.value) {
      const mine = msgs.filter((x) => x.author === 'user' && x.kind === 'chat').at(-1);
      const row = mine && el('log').querySelector('[data-id="' + mine.id + '"]');
      if (row) {
        e.preventDefault();
        startEdit(mine, row);
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  el('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });

  // A short chime for new messages: when you are mentioned (the default), for
  // every message, or never. The bell in the header cycles through them.
  const SOUND_MODES = ['mentions', 'all', 'off'];
  const SOUND_TITLES = {
    mentions: 'Sound: when you are mentioned. Click for every message.',
    all: 'Sound: every new message. Click to turn it off.',
    off: 'Sound: off. Click for mentions only.',
  };
  const BELL = 'M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0';
  const SOUND_ICONS = { mentions: BELL, all: BELL + 'M2 8c0-2.2.7-4.3 2-6M22 8a10 10 0 0 0-2-6', off: BELL + 'M3 3l18 18' };
  // The bell's choice is remembered when the browser allows storage, and only
  // then: a SecurityError here used to stop the page loading (astra's review #2).
  const store = {
    get(key) {
      try {
        return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
      } catch {
        // Not remembered; it still applies to this page.
      }
    },
  };
  const saved = store.get('board.sound');
  let soundMode = SOUND_MODES.includes(saved) ? saved : 'mentions';
  let pingAfter = Infinity; // set from the first state snapshot: history and replays stay quiet
  let lastPing = 0;
  let audio = null;

  function renderSound() {
    const b = el('sound');
    b.className = soundMode === 'off' ? 'off' : '';
    b.title = SOUND_TITLES[soundMode];
    b.setAttribute('aria-label', SOUND_TITLES[soundMode]);
    const svg = svgNode('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true' });
    svg.append(svgNode('path', { d: SOUND_ICONS[soundMode], fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    b.replaceChildren(svg);
  }
  el('sound').addEventListener('click', () => {
    soundMode = SOUND_MODES[(SOUND_MODES.indexOf(soundMode) + 1) % SOUND_MODES.length];
    store.set('board.sound', soundMode);
    renderSound();
    if (soundMode !== 'off') chime(); // a preview, and the click lets the browser play sound
  });
  renderSound();

  // The agent ping cap (loop breaker and hourly limit), next to the bell: on by
  // default; lift it while you're away for hours. It is the board's, not this page's.
  const SHIELD = 'M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6z';
  const INFINITY = 'M12 12c-2-2.7-4-4-6-4a4 4 0 0 0 0 8c2 0 4-1.3 6-4zm0 0c2 2.7 4 4 6 4a4 4 0 0 0 0-8c-2 0-4 1.3-6 4z';
  function renderCap() {
    const b = el('cap');
    const lifted = !!state.uncapped;
    const lim = state.limits || {};
    const title = lifted
      ? 'Agent ping cap: off. Agents can ping each other without limit. Click to restore it.'
      : 'Agent ping cap: on (' + lim.loop + ' agent pings per post of yours, ' + lim.rate + ' an hour per agent). Click to lift it while you are away.';
    b.className = lifted ? 'lifted' : '';
    b.title = title;
    b.setAttribute('aria-label', title);
    const svg = svgNode('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true' });
    svg.append(svgNode('path', { d: lifted ? INFINITY : SHIELD, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    b.replaceChildren(svg);
  }
  // The button and banner follow the stream's state, which arrives within a poll:
  // setting them from this command's answer let a late answer undo a newer
  // change made elsewhere (sol's ping-cap review #1).
  el('cap').addEventListener('click', () => command(state.uncapped ? '/cap on' : '/cap off'));

  function audioContext() {
    if (!audio && typeof AudioContext !== 'undefined') audio = new AudioContext();
    return audio;
  }
  // Browsers allow sound only after the page has been interacted with.
  const unlock = () => {
    const a = audioContext();
    if (a && a.state === 'suspended') a.resume();
  };
  document.addEventListener('pointerdown', unlock);
  document.addEventListener('keydown', unlock);

  // Two quick rising notes, synthesized: no sound file to load.
  function chime() {
    const a = audioContext();
    if (!a) return;
    const now = a.currentTime;
    for (const [freq, at] of [[880, 0], [1318.5, 0.09]]) {
      const osc = a.createOscillator();
      const gain = a.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, now + at);
      gain.gain.linearRampToValueAtTime(0.12, now + at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.35);
      osc.connect(gain);
      gain.connect(a.destination);
      osc.start(now + at);
      osc.stop(now + at + 0.4);
    }
  }

  function maybePing(m) {
    if (m.id <= pingAfter) return; // history, or a replay after reconnecting
    pingAfter = m.id;
    if (m.author === 'user' || soundMode === 'off') return;
    if (soundMode === 'mentions' && !m.mentions.includes('user')) return;
    const now = Date.now();
    if (now - lastPing < 1500) return; // one chime for a burst
    lastPing = now;
    chime();
  }

  async function start() {
    el('room-av').replaceChildren(avatar(BOARD_LOOK, 28));
    el('me-av').replaceChildren(avatar(LOOKS.user, 32));
    state = await (await fetch('/api/state')).json();
    updateAdmins();
    if (!state.channels.some((c) => c.name === channel)) channel = 'general';
    // Subscribe from the snapshot's cursor, so a post between the history fetch
    // and the subscription is replayed; reconnects resume via Last-Event-ID.
    // Likewise its change number, so edits and deletes in between are replayed too.
    const after = state.lastMessageId;
    const rev = state.lastRev || 0;
    pingAfter = after; // only messages newer than this snapshot can chime
    await loadChannel(channel);
    const events = new EventSource('/api/events?after=' + after + '&rev=' + rev);
    events.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      maybePing(m);
      if (m.channel === channel) {
        // Arriving while the tab is in the background counts toward the tab badge.
        const fresh = !shown.has(m.id);
        append(m);
        if (fresh && document.hidden && m.author !== 'user') {
          hiddenNew++;
          updateBadge();
        }
      } else if (!counted.has(m.id) && m.author !== 'user') {
        // Your own posts (sent from here just before switching, another tab or the CLI) aren't unread.
        counted.add(m.id);
        unseen.set(m.channel, (unseen.get(m.channel) || 0) + 1);
        renderState();
      }
    });
    events.addEventListener('state', (e) => { state = JSON.parse(e.data); updateAdmins(); renderState(); });
    events.addEventListener('change', (e) => {
      const m = JSON.parse(e.data);
      noteChange(m);
      const applied = m.channel === channel && applyChange(m);
      // Not shown here (another channel, or older than the history loaded), but
      // answered here: the reply lines show the change now (sol's verifications of b9d2b9b and e66f6bb, R2).
      if (!applied && msgs.some((x) => x.replyTo === m.id)) rerender();
    });
  }
  start();
})();
</script>
</body>
</html>`;
