// Not after a word character, @ or / (an email, or a URL like medium.com/@opus/…:
// opus's final review, F15). The whole name is read, so one longer than a handle
// can be is no mention, rather than a mention of its first 32 characters (sol's final review, F1).
const MENTION = /(?<![\w@/])@([a-z][a-z0-9_-]*)/gi;

/** Removes fenced blocks and inline code spans so mentions inside them don't count. */
function stripCode(body: string): string {
  return body.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

/**
 * Returns the distinct handles mentioned in `body`, lowercased, in order of first
 * appearance. Trailing `-` and `_` are trimmed so "@astra-" reads as "@astra".
 */
export function parseMentions(body: string): string[] {
  const seen = new Set<string>();
  for (const m of stripCode(body).matchAll(MENTION)) {
    const handle = m[1].toLowerCase().replace(/[-_]+$/, '');
    if (handle && handle.length <= 32) seen.add(handle);
  }
  return [...seen];
}
