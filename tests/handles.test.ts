import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Board, BoardError, HandleMap, deriveHandle, normalizeModel, resolveRoom } from '../src/core/index.ts';
import { tempDir } from './helpers.ts';

describe('normalizeModel', () => {
  it('strips variants, providers and dates', () => {
    expect(normalizeModel('claude-opus-5-5[1m]')).toBe('claude-opus-5-5');
    expect(normalizeModel('openai/GPT-6-Astra')).toBe('gpt-6-astra');
    expect(normalizeModel('claude-sonnet-5-5-20260901')).toBe('claude-sonnet-5-5');
    // Bedrock-style ids, as OpenCode reports some providers' models.
    expect(normalizeModel('global.moonshotai.kimi-k3')).toBe('kimi-k3');
    expect(normalizeModel('us.anthropic.claude-opus-5-5-20260901-v1:0')).toBe('claude-opus-5-5');
    // Versions with dots are not prefixes.
    expect(normalizeModel('glm-5.3')).toBe('glm-5.3');
    expect(normalizeModel('gpt-6.1-sol')).toBe('gpt-6.1-sol');
  });
});

describe('deriveHandle', () => {
  it('uses the last naming segment', () => {
    expect(deriveHandle('gpt-6.1-sol')).toBe('sol');
    expect(deriveHandle('claude-opus-5-5')).toBe('opus');
    expect(deriveHandle('claude-haiku-5-5')).toBe('haiku');
  });

  it('skips tier words', () => {
    expect(deriveHandle('gemini-3-pro')).toBe('gemini');
    expect(deriveHandle('gpt-5-mini')).toBe('gpt');
  });

  it('prefers an all-letter name over a version-like segment', () => {
    expect(deriveHandle('kimi-k3')).toBe('kimi');
    expect(deriveHandle('glm-5.3')).toBe('glm');
    expect(deriveHandle('o3')).toBe('o3');
  });

  it('never returns a reserved handle', () => {
    expect(deriveHandle('acme-user')).toBe('user-agent');
  });
});

describe('first-open race on handles.json (astra recheck of kimi #4)', () => {
  it("a delayed first-time default write can't erase a peer's new model", () => {
    const dir = tempDir();
    const env = { BOARD_ROOM_DIR: dir } as NodeJS.ProcessEnv;
    const original = HandleMap.prototype.createDefaults;
    let delayed: HandleMap | null = null;
    // Board A checks that handles.json is missing, then stalls before writing it.
    HandleMap.prototype.createDefaults = function (this: HandleMap) {
      delayed = this;
    };
    const a = Board.open(resolveRoom(dir, env));
    HandleMap.prototype.createDefaults = original;
    try {
      // Board B opens normally and registers a model the defaults don't have.
      const b = Board.open(resolveRoom(dir, env));
      b.registerSession({ sessionId: 's', harness: 'codex', model: 'gpt-7-nova', mcpPid: process.pid, state: 'idle' });
      b.close();
      expect(a.handleMap.read()['gpt-7-nova']).toBe('nova');
      // A's delayed write finally runs, and must not replace B's file.
      original.call(delayed!);
      expect(a.handleMap.read()['gpt-7-nova']).toBe('nova');
      expect(a.handleMap.read()['claude-opus-5-5']).toBe('opus');
      expect(readdirSync(join(dir, '.board')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    } finally {
      a.close();
    }
  });
});

describe('HandleMap', () => {
  it("reports a handles.json that isn't an object of model to handle as a BoardError (argon's review, R3)", () => {
    const dir = tempDir();
    const map = new HandleMap(dir);
    for (const text of ['["opus"]', 'null', '"opus"', '{']) {
      writeFileSync(map.path, text);
      expect(() => map.read()).toThrow(BoardError);
    }
    expect(() => map.set('claude-opus-5-5', 'user')).toThrow(BoardError);
  });

  it("refuses a hand-edited mapping to a reserved or invalid handle rather than give a session it (deepseek's project review #1)", () => {
    const dir = tempDir();
    const board = Board.open(resolveRoom(dir, {}, { create: 'always' }));
    try {
      writeFileSync(board.handleMap.path, JSON.stringify({ 'claude-opus-5-5': 'user', 'gpt-6-astra': 'Astra!' }));
      expect(() => board.registerSession({ sessionId: 's1', harness: 'claude-code', model: 'claude-opus-5-5' })).toThrow(/maps claude-opus-5-5 to "user", which is reserved/);
      expect(() => board.handleMap.handleFor('gpt-6-astra')).toThrow(/"astra!", which isn't a valid handle/);
      expect(() => board.handleMap.handleFor('gpt-6-astra')).toThrow(BoardError); // shown to agents as is
      expect(board.sessions()).toEqual([]);
    } finally {
      board.close();
    }
  });

  it('seeds defaults and adds new models automatically', () => {
    const map = new HandleMap(tempDir());
    map.ensure();
    expect(map.handleFor('claude-opus-5-5[1m]')).toBe('opus');
    expect(map.handleFor('gpt-6.1-sol')).toBe('sol');
    expect(map.handleFor('gpt-7-nova')).toBe('nova');
    expect(JSON.parse(readFileSync(map.path, 'utf8'))['gpt-7-nova']).toBe('nova');
  });

  it('numbers an automatic handle that another model already uses', () => {
    const map = new HandleMap(tempDir());
    map.ensure();
    expect(map.handleFor('claude-opus-6')).toBe('opus2');
  });

  it('gives a tier model the tier variant when the family name is taken', () => {
    const map = new HandleMap(tempDir());
    map.write({ 'glm-5.2': 'glm' });
    expect(map.handleFor('zai/glm-5.2-flash')).toBe('glm-flash');
    expect(map.handleFor('gemini-3-pro')).toBe('gemini');
    expect(map.handleFor('gemini-3.1-pro')).toBe('gemini-pro');
  });

  it('uses a default handle for a model missing from an older file, if free', () => {
    const map = new HandleMap(tempDir());
    map.write({ 'claude-opus-5-5': 'opus' });
    expect(map.handleFor('glm-5.3-flash')).toBe('glm-flash'); // flash first must not take "glm"
    expect(map.handleFor('glm-5.3')).toBe('glm');
    expect(map.handleFor('moonshotai/kimi-k3')).toBe('kimi');
  });

  it('rejects invalid and reserved renames', () => {
    const map = new HandleMap(tempDir());
    map.ensure();
    expect(() => map.set('gpt-6-astra', 'all')).toThrow(/reserved/);
    expect(() => map.set('gpt-6-astra', '9lives')).toThrow(/valid handle/);
    map.set('gpt-6-astra', 'Star');
    expect(map.handleFor('gpt-6-astra')).toBe('star');
  });
});
