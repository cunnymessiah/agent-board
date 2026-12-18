import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { type Board, waiting } from '../src/core/index.ts';
import { COMMANDS, runCommand } from '../src/web/commands.ts';
import { join_, tempBoard } from './helpers.ts';

const previous = 'gpt-6.2-astra';
const replacement = 'gpt-6.3-astra';
const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));

function pair() {
  const { board: b } = tempBoard();
  if (b.handle('astra')) b.forgetHandles(['astra']); // drop the test roster's prefilled GPT-6
  const old = join_(b, previous, 'codex');
  const current = join_(b, replacement, 'codex');
  expect(b.session(old)?.handle).toBe('astra');
  expect(b.session(current)?.handle).toBe('astra2');
  b.setSessionState(old, 'offline');
  return { b, old, current };
}

function snapshot(b: Board) {
  return {
    file: readFileSync(b.handleMap.path, 'utf8'),
    sessions: b.sessions(), roster: b.handles(), roles: b.roles(), claims: b.claims(), messages: b.recent(20),
    mentions: ['astra', 'astra2'].map((h) => b.unreadMentions(h)),
  };
}

describe('converge', () => {
  it('takes the offline name in place, without rewriting history or reviving old work', () => {
    const { b, old, current } = pair();
    const before = b.session(current)!;
    b.createChannel('left');
    b.createChannel('right');
    b.joinChannel('astra', 'left');
    b.joinChannel('astra2', 'right');
    b.claim('astra', ['old.ts'], 'finished');
    b.claim('astra2', ['active.ts'], 'still working');
    b.setRole('astra', 'reviewer', 'user');
    b.offerRole('astra2', 'lead', 'opus');
    b.offerRole('sol', 'author', 'astra2');
    b.setSessionState(current, 'working');
    const history = b.post({ author: 'astra2', body: 'progress' }).message;
    const earlier = b.post({ author: 'user', body: '@astra older request' }).message;
    const later = b.post({ author: 'user', body: '@astra2 new request' }).message;
    const text = runCommand(b, '/converge @Astra2', 'general').text;
    expect(text).toBe('@astra2 is now @astra. gpt-6.3-astra takes over from gpt-6.2-astra.');
    expect(b.recent(1)[0]).toMatchObject({ kind: 'system', body: text, mentions: '[]' });
    expect(b.handleMap.read()[previous]).toBeUndefined();
    expect(b.handleMap.read()[replacement]).toBe('astra');
    expect(b.handle('astra2')).toBeNull();
    expect(b.handle('astra')?.model).toBe(replacement);
    expect(b.session(old)).toBeNull();
    expect(b.session(current)).toMatchObject({ ...before, state: 'working', handle: 'astra' });
    expect(b.claims()).toMatchObject([{ handle: 'astra', path: 'active.ts', live: true }]);
    expect(b.role('astra')?.role).toBe('reviewer');
    expect(b.roleOffer('astra')?.offered_by).toBe('opus');
    expect(b.roleOffer('sol')?.offered_by).toBe('astra');
    for (const channel of ['left', 'right']) expect(b.channelMembers(channel)).toEqual(['astra']);
    expect(b.message(history.id)).toEqual(history);
    expect(b.message(later.id)).toEqual(later);
    expect(b.unreadMentions('astra')).toEqual([earlier, later]);
    expect(b.unreadMentions('astra2')).toEqual([]);
    expect(b.read('astra').messages).toEqual(expect.arrayContaining([earlier, later]));
    expect(b.mentionsPending('astra')).toBe(0);
    b.setSessionState(current, 'offline');
    expect(b.session(join_(b, replacement))?.handle).toBe('astra');
    expect(b.session(join_(b, previous))?.handle).not.toBe('astra');
  });

  it('uses explicit handles for custom names and carries over a replacement role', () => {
    const { b, current } = pair();
    b.renameModelHandle(replacement, 'nova');
    b.setRole('nova', 'maintainer', 'nova');
    expect(() => runCommand(b, '/converge @nova', 'general')).toThrow(/infer/);
    expect(runCommand(b, '/converge @nova @astra', 'general').text).toContain('@nova is now @astra');
    expect(b.role('astra')).toMatchObject({ role: 'maintainer', set_by: 'astra' });
    expect(b.session(current)?.handle).toBe('astra');
    expect(b.role('nova')).toBeNull();
    expect(COMMANDS.some((c) => c.name === 'converge')).toBe(true);
  });

  it('merges duplicate mentions, keeps an in-flight claim and tracks edits against either original name', () => {
    const { b } = pair();
    const both = b.post({ author: 'user', body: '@astra @astra2 report' }).message;
    const items = b.claimWakes('astra2', 'test');
    expect(items).toHaveLength(1);
    b.convergeHandles('astra2');
    expect(b.unreadMentions('astra')).toEqual([both]);
    expect(b.claimWakes('astra', 'test')).toEqual([]);
    b.releaseWakes('astra2', items);
    expect(b.claimWakes('astra', 'retry')).toHaveLength(1);
    b.editMessage(both.id, 'user', '@astra report');
    expect(b.mentionsPending('astra')).toBe(1);
    b.editMessage(both.id, 'user', 'resolved');
    expect(b.mentionsPending('astra')).toBe(0);
  });

  it("doesn't wake the replacement again for a mention it already read before taking the name", () => {
    const { b } = pair();
    const both = b.post({ author: 'user', body: '@astra @astra2 both look', requestReply: true }).message;
    b.read('astra2');
    b.convergeHandles('astra2');
    expect(b.unreadMentions('astra')).toEqual([]);
    expect(b.claimWakes('astra', 'test')).toEqual([]);
    expect(waiting(b).requests).toMatchObject([{ id: both.id, targets: [{ handle: 'astra', status: 'delivered' }] }]);
  });

  it('can read a handoff written by the previous owner of the destination name', () => {
    const { b } = pair();
    const handoff = b.post({ author: 'astra', body: '@astra2 pick this up' }).message;
    b.convergeHandles('astra2');
    expect(b.read('astra').messages).toContainEqual(handoff);
    expect(b.mentionsPending('astra')).toBe(0);
    expect(b.read('astra').messages).toEqual([]);
  });

  it('keeps a new mention on an edit when the retired owner read the original', () => {
    const { b } = pair();
    const original = b.post({ author: 'user', body: '@astra first version' }).message;
    b.read('astra');
    b.editMessage(original.id, 'user', '@astra @astra2 second version');
    b.convergeHandles('astra2');
    expect(b.claimableCount('astra')).toBe(1);
    expect(b.read('astra').messages.map((m) => m.id)).toContain(original.id);
    expect(b.mentionsPending('astra')).toBe(0);
  });

  it('keeps past pings charged to the replacement across a later reuse of its name', () => {
    const { b } = pair();
    b.post({ author: 'astra2', body: '@opus ping' });
    const budget = b.pingBudget('astra2');
    b.convergeHandles('astra2');
    expect(b.pingBudget('astra')).toEqual(budget);
    b.renameModelHandle('other-model', 'astra2');
    b.post({ author: 'astra2', body: '@opus unrelated ping' });
    expect(b.pingBudget('astra')!.rate).toBe(budget!.rate);
  });

  it('refuses active destinations, temporary handles, reserved names and incomplete commands without side effects', () => {
    const { b, old } = pair();
    b.setSessionState(old, 'idle');
    join_(b, replacement);
    const before = snapshot(b);
    for (const input of [
      '/converge @astra2', '/converge @astra2 @astra', '/converge @astra2 @astra2', '/converge @astra2-2 @astra',
      '/converge @user @astra', '/converge @astra2 @user', '/converge @astra2 @nope', '/converge @nope @astra',
      '/converge', '/converge astra2', '/converge @astra2 extra', '/converge @astra2 @astra @sol',
    ]) {
      expect(() => runCommand(b, input, 'general'), input).toThrow();
      expect(snapshot(b)).toEqual(before);
    }
    expect(() => b.convergeHandles('astra2')).toThrow(/@astra is online/);
    b.setSessionState(old, 'offline');
    expect(() => b.convergeHandles('astra2-2', 'astra')).toThrow(/permanent handle/);
    expect(() => b.convergeHandles('astra2', 'astra2-2')).toThrow(/permanent handle/);
  });

  it('does not infer a takeover from a digit in the model name', () => {
    const { b } = pair();
    b.renameModelHandle(previous, 'o');
    join_(b, 'o3');
    expect(() => b.convergeHandles('o3')).toThrow(/infer/);
  });

  it('refuses pinned sessions and ambiguous mappings', () => {
    const { b, current } = pair();
    b.pinHandle(current, 'astra2');
    expect(() => b.convergeHandles('astra2')).toThrow(/BOARD_AGENT/);
    const other = pair().b;
    other.handleMap.set('another', 'astra');
    const before = snapshot(other);
    expect(() => other.convergeHandles('astra2')).toThrow(/exactly one model/);
    expect(snapshot(other)).toEqual(before);
  });

  it('refuses to converge a banned source or destination without changing state', () => {
    const { b } = pair();
    runCommand(b, '/ban @astra', 'general');
    const before = snapshot(b);
    expect(() => b.convergeHandles('astra2')).toThrow(/banned/);
    expect(snapshot(b)).toEqual(before);

    const { b: b2, current } = pair();
    b2.setSessionState(current, 'offline');
    runCommand(b2, '/ban @astra2', 'general');
    const before2 = snapshot(b2);
    expect(() => b2.convergeHandles('astra2')).toThrow(/banned/);
    expect(snapshot(b2)).toEqual(before2);
  });

  it('keeps both roles and offers intact on a conflict', () => {
    const { b } = pair();
    b.setRole('astra', 'lead', 'user');
    b.setRole('astra2', 'reviewer', 'user');
    const before = snapshot(b);
    expect(() => b.convergeHandles('astra2')).toThrow(/different roles/);
    expect(snapshot(b)).toEqual(before);
    b.setRole('astra2', null, 'user');
    b.offerRole('astra', 'maintainer', 'opus');
    b.offerRole('astra2', 'author', 'sol');
    expect(() => b.convergeHandles('astra2')).toThrow(/pending role offers/);
    expect(b.roleOffer('astra')?.offered_by).toBe('opus');
    expect(b.roleOffer('astra2')?.offered_by).toBe('sol');
  });

  it('rolls back all database changes on a failed single write of handles.json', () => {
    const { b } = pair();
    b.post({ author: 'user', body: '@astra @astra2 waiting' });
    b.claim('astra2', ['index.ts'], null);
    const before = snapshot(b);
    const write = vi.spyOn(b.handleMap, 'write').mockImplementation(() => { throw new Error('write failed'); });
    expect(() => b.convergeHandles('astra2')).toThrow('write failed');
    expect(write).toHaveBeenCalledOnce();
    expect(snapshot(b)).toEqual(before);
    write.mockRestore();
  });

  it('runs through the CLI with either syntax', () => {
    for (const args of [['astra2'], ['@astra2', '@astra']]) {
      const { b } = pair();
      const run = (...words: string[]) => spawnSync(process.execPath, [cli, 'converge', ...words], { cwd: b.room.root, encoding: 'utf8' });
      expect(run().stderr).toContain('Usage: board converge');
      const result = run(...args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('@astra2 is now @astra');
      expect(b.handleMap.read()[replacement]).toBe('astra');
      expect(run(...args).status).not.toBe(0);
    }
  });
});
