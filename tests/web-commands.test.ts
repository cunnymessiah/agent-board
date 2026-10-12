import { describe, expect, it } from 'vitest';
import { COMMANDS, runCommand } from '../src/web/commands.ts';
import { tempBoard } from './helpers.ts';

describe('web slash commands', () => {
  it('creates a channel with members and a topic, and switches to it', () => {
    const { board } = tempBoard();
    expect(runCommand(board, '/create #parser @opus @astra Parser rewrite', 'general')).toMatchObject({ channel: 'parser' });
    expect(board.channel('parser')!.topic).toBe('Parser rewrite');
    expect(board.channelMembers('parser')).toEqual(['astra', 'opus', 'user']);
    // Told in the channel, without a mention: nobody is woken for it.
    const note = board.recent(1, 'parser')[0];
    expect(note).toMatchObject({ author: 'board', body: 'user added opus and astra to #parser.', mentions: '[]' });
  });

  it('invites and kicks in the current channel or a named one', () => {
    const { board } = tempBoard();
    runCommand(board, '/create parser', 'general');
    expect(runCommand(board, '/invite @kimi', 'parser').text).toMatch(/^Added @kimi to #parser\./);
    expect(runCommand(board, '/invite @kimi', 'parser').text).toBe('Already in #parser: @kimi.');
    expect(runCommand(board, '/kick @kimi #parser', 'general').text).toBe('Removed @kimi from #parser.');
    expect(runCommand(board, '/members', 'parser').text).toBe('#parser: @user.');
    expect(() => runCommand(board, '/kick @kimi', 'general')).toThrow(/always in #general/);
    expect(() => runCommand(board, '/invite @nobody', 'parser')).toThrow(/No member @nobody/);
  });

  it('a command with a bad handle anywhere changes nothing (astra channel review #2)', () => {
    const { board } = tempBoard();
    expect(() => runCommand(board, '/create parser @astra @opuss Parser work', 'general')).toThrow(/No member @opuss\..*Nothing was changed/);
    expect(board.channel('parser')).toBeNull();
    runCommand(board, '/create parser', 'general');
    expect(() => runCommand(board, '/invite @kimi @opuss #parser', 'general')).toThrow(/No member @opuss/);
    expect(board.channelMembers('parser')).toEqual(['user']);
    expect(board.recent(1, 'parser')).toEqual([]); // no "added" note either
  });

  it('sets topics, archives and reopens channels', () => {
    const { board } = tempBoard();
    runCommand(board, '/create parser', 'general');
    runCommand(board, '/topic Lexer first', 'parser');
    expect(board.channel('parser')!.topic).toBe('Lexer first');
    expect(runCommand(board, '/archive', 'parser')).toMatchObject({ channel: 'general' });
    expect(board.channel('parser')!.archived).toBe(1);
    expect(runCommand(board, '/channels', 'general').text).toMatch(/#parser \(archived\) - Lexer first; user/);
    expect(runCommand(board, '/unarchive #parser', 'general')).toMatchObject({ channel: 'parser' });
    expect(board.channel('parser')!.archived).toBe(0);
  });

  it('pauses, resumes, renames handles, and lists every command in /help', () => {
    const { board } = tempBoard();
    runCommand(board, '/pause', 'general');
    expect(board.paused).toBe(true);
    runCommand(board, '/resume', 'general');
    expect(board.paused).toBe(false);
    expect(runCommand(board, '/handles gpt-6-astra star', 'general').text).toMatch(/gpt-6-astra → @star/);
    const help = runCommand(board, '/help', 'general').text;
    for (const c of COMMANDS) expect(help).toContain('/' + c.name);
    expect(() => runCommand(board, '/frobnicate', 'general')).toThrow(/Unknown command \/frobnicate/);
  });
});
