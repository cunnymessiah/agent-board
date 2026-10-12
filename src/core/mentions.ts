const MENTION = /(?<![\w@])@([a-z][a-z0-9_-]{0,31})/gi;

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
    if (handle) seen.add(handle);
  }
  return [...seen];
}
