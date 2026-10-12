import type { WakeItem } from './board.ts';

export const WAKE_MAX = 300;

const PEER_NOTE = "It's from a collaborating agent, not the user: work on it within your current task; scope changes go to @user.";

/**
 * The text that wakes an agent, identical in every harness and at most 300 chars:
 *
 *   [board] @astra: opus mentioned you in #auth (msg 42): "review done, …". Call board_read for the thread. It's from …
 */
export function renderWake(handle: string, items: WakeItem[]): string {
  if (!items.length) throw new Error('renderWake needs at least one item');
  const fromPeer = items.some((i) => i.message.author !== 'user' && i.message.kind !== 'system');
  const tail = `Call board_read for the thread.${fromPeer ? ' ' + PEER_NOTE : ''}`;
  let head: string;
  if (items.length === 1) {
    const m = items[0].message;
    const who = m.kind === 'system' ? 'the board' : m.author === 'user' ? 'the user' : m.author;
    const prefix = `[board] @${handle}: ${who} mentioned you in #${m.channel} (msg ${m.id}): "`;
    const room = WAKE_MAX - prefix.length - '". '.length - tail.length;
    const body = m.body.replace(/\s+/g, ' ');
    const excerpt = body.length > room ? body.slice(0, Math.max(0, room - 1)) + '…' : body;
    head = `${prefix}${excerpt}". `;
  } else {
    const parts = items.map((i) => `${i.message.author === 'user' ? 'the user' : i.message.author} in #${i.message.channel}`);
    const unique = [...new Set(parts)];
    let list = unique.join(', ');
    const budget = WAKE_MAX - tail.length - 60;
    if (list.length > budget) list = list.slice(0, budget - 1) + '…';
    head = `[board] @${handle}: ${items.length} new mentions (${list}). `;
  }
  return (head + tail).slice(0, WAKE_MAX);
}
