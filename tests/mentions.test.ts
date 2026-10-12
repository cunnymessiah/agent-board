import { describe, expect, it } from 'vitest';
import { parseMentions } from '../src/core/index.ts';

describe('parseMentions', () => {
  it('finds mentions in order, lowercased and deduplicated', () => {
    expect(parseMentions('@Astra review done, @opus too. @ASTRA again')).toEqual(['astra', 'opus']);
  });

  it('ignores email addresses and double @', () => {
    expect(parseMentions('mail me@example.com or @@astra')).toEqual([]);
  });

  it('ignores inline code and fenced blocks', () => {
    expect(parseMentions('see `@astra` and\n```\n@opus\n```\nbut @sol')).toEqual(['sol']);
  });

  it('trims trailing punctuation-like characters', () => {
    expect(parseMentions('@astra- done, @opus_: yes, (@sol)')).toEqual(['astra', 'opus', 'sol']);
  });

  it('accepts handles with digits and suffixes', () => {
    expect(parseMentions('@opus-2 and @gpt5')).toEqual(['opus-2', 'gpt5']);
  });
});
