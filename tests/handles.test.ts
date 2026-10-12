import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HandleMap, deriveHandle, normalizeModel } from '../src/core/index.ts';
import { tempDir } from './helpers.ts';

describe('normalizeModel', () => {
  it('strips variants, providers and dates', () => {
    expect(normalizeModel('claude-opus-5-5[1m]')).toBe('claude-opus-5-5');
    expect(normalizeModel('openai/GPT-6-Astra')).toBe('gpt-6-astra');
    expect(normalizeModel('claude-sonnet-5-5-20260901')).toBe('claude-sonnet-5-5');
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

  it('never returns a reserved handle', () => {
    expect(deriveHandle('acme-user')).toBe('user-agent');
  });
});

describe('HandleMap', () => {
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

  it('rejects invalid and reserved renames', () => {
    const map = new HandleMap(tempDir());
    map.ensure();
    expect(() => map.set('gpt-6-astra', 'all')).toThrow(/reserved/);
    expect(() => map.set('gpt-6-astra', '9lives')).toThrow(/valid handle/);
    map.set('gpt-6-astra', 'Star');
    expect(map.handleFor('gpt-6-astra')).toBe('star');
  });
});
