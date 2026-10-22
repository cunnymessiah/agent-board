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

  it("ignores links and Windows paths, which the web view shows as such (opus's full review of c9401ec, O3)", () => {
    expect(parseMentions('see https://example.com/x?u=@astra and http://a.dev/b.@opus, then @sol')).toEqual(['sol']);
    expect(parseMentions('in C:\\@astra\\notes.md')).toEqual([]);
  });

  it('trims trailing punctuation-like characters', () => {
    expect(parseMentions('@astra- done, @opus_: yes, (@sol)')).toEqual(['astra', 'opus', 'sol']);
  });

  it('accepts handles with digits and suffixes', () => {
    expect(parseMentions('@opus-2 and @gpt5')).toEqual(['opus-2', 'gpt5']);
  });

  it("reads a name longer than a handle as no mention, not its first 32 characters (sol's final review, F1)", () => {
    const long = 'a'.repeat(32);
    expect(parseMentions(`@${long} and @${long}-2`)).toEqual([long]);
    expect(parseMentions(`@${long}-`)).toEqual([long]);
  });

  it("ignores @ after a slash, as in a URL (opus's final review, F15)", () => {
    expect(parseMentions('see https://medium.com/@opus/post and packages/@types/x, @sol')).toEqual(['sol']);
  });
});
