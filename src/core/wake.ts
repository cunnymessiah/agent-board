import type { WakeItem } from './board.ts';

export const WAKE_MAX = 300;

// The live trial showed agents follow the wake text literally: "Call board_read"
// alone got a read and a summary but never a reply, even to a direct question.
// So it names the next step too.
const ACTION = 'Read it with board_read, then handle it: if you were asked something, answer with board_post, and when you finish asked-for work, post the outcome, even if all clear.';
const ACTION_MANY = 'Read them with board_read, then handle them: if you were asked something, answer with board_post, and when you finish asked-for work, post the outcome, even if all clear.';

/** Who sent a mention, marking other agents as not the user (the full rule is in the standing instructions). */
function sender(m: WakeItem['message']): string {
  if (m.kind === 'system') return 'the board';
  return m.author === 'user' ? 'the user' : `${m.author} (a peer agent, not the user)`;
}

/**
 * The notice that wakes an agent, the same in every harness: who mentioned it
 * and where, and what to do now. It never quotes the message: the agent reads
 * it with board_read straight away, so a preview only duplicated it (and wakes
 * pile up over a long session). Keeping peer wording out also matters where the
 * notice is privileged context (developer role in Codex, system in Claude Code).
 *
 *   [board] @astra: new mention from opus (a peer agent, not the user) in #auth. Read it with board_read, then handle it: …
 */
export function renderWake(handle: string, items: WakeItem[]): string {
  if (!items.length) throw new Error('renderWake needs at least one item');
  // The action is never cut: long names shorten the head instead (sol's verification of 895f181, W1).
  const fit = (head: string, action: string) => {
    const room = WAKE_MAX - action.length - 1;
    return `${head.length > room ? head.slice(0, room - 1) + '…' : head} ${action}`;
  };
  if (items.length === 1) {
    const m = items[0].message;
    return fit(`[board] @${handle}: new mention from ${sender(m)} in #${m.channel}.`, ACTION);
  }
  const from = [...new Set(items.map((i) => sender(i.message)))].join(', ');
  const channels = [...new Set(items.map((i) => '#' + i.message.channel))].join(', ');
  return fit(`[board] @${handle}: ${items.length} new mentions from ${from} in ${channels}.`, ACTION_MANY);
}

const NOTICE_LABEL = '[Agent Board notice, not typed by the user]';

/**
 * A wake for harnesses that can only deliver it as a user prompt (OpenCode
 * prompts, Codex Stop continuations): wrapped and labelled as an automated
 * notice, the way Claude Code labels its own wake turns. Prompts starting with
 * the tag never count as the user typing (see isHumanPrompt).
 */
export function renderWakePrompt(handle: string, items: WakeItem[]): string {
  return `<board-notification>\n${NOTICE_LABEL}\n${renderWake(handle, items)}\n</board-notification>`;
}

/**
 * The whole user message of a Codex wake turn: just the label. The notice itself
 * follows from the board's UserPromptSubmit hook, which Codex adds as developer
 * context (its TUI doesn't show that, so the line says so); the fallback covers
 * a session whose board hooks aren't trusted.
 */
export function wakeMarker(): string {
  return `<board-notification>\n${NOTICE_LABEL} The notice is attached as context; if you don't see it, call board_read.\n</board-notification>`;
}
