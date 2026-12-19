// saveSetup and getConfig check every field and say plainly what is wrong (stress, access lane).

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { DEFAULT_CONFIG, getConfig, saveConfig } from '../../src/lib/config';
import { admin } from '../support/fullsite';
import { reset, runSql, sqlHooks, store } from '../support/forge';
import { runMigrations } from '../../src/lib/sql';

beforeEach(() => {
  reset();
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

const save = (payload: unknown) => admin<{ config?: unknown; __exhibitaError?: string }>('saveSetup', payload);

describe('saveSetup', () => {
  it('rejects a threshold that is not a number', async () => {
    expect((await save({ signatureThresholdMinor: 'abc' })).__exhibitaError).toMatch(/threshold/i);
  });

  it.each([[-1], [1.5], [Number.MAX_SAFE_INTEGER + 2], [Number.NaN], [Infinity], [null], ['100']])('rejects the threshold %s', async (value) => {
    const r = await save({ signatureThresholdMinor: value });
    expect(r.__exhibitaError).toMatch(/threshold/i);
    expect(store.has('config:v1')).toBe(false);
  });

  it('accepts zero and a whole number of cents', async () => {
    expect((await save({ signatureThresholdMinor: 0 })).config).toMatchObject({ signatureThresholdMinor: 0 });
    expect((await save({ signatureThresholdMinor: 25_000 })).config).toMatchObject({ signatureThresholdMinor: 25_000 });
  });

  it('rejects unknown keys without echoing them', async () => {
    const r = await save({ evil: 1 });
    expect(r.__exhibitaError).toMatch(/projectKey/);
    expect(JSON.stringify(r)).not.toContain('evil');
  });

  it.each([[[]], ['text'], [7]])('rejects a payload that is not an object: %s', async (payload) => {
    expect((await save(payload)).__exhibitaError).toMatch(/settings/i);
  });

  it.each([['dsp'], ['D'], ['TOOLONGKEY99'], [7], ['A B']])('rejects the project key %s', async (key) => {
    expect((await save({ projectKey: key })).__exhibitaError).toMatch(/project key/i);
  });

  it('keeps what was saved before when a later save is refused', async () => {
    await save({ signatureThresholdMinor: 500 });
    await save({ projectKey: 'ok', signatureThresholdMinor: 1 });
    expect(await getConfig()).toMatchObject({ signatureThresholdMinor: 500 });
  });
});

describe('getConfig', () => {
  it('uses the defaults when nothing is stored', async () => {
    expect(await getConfig()).toEqual(DEFAULT_CONFIG);
  });

  it('falls back to the default for each field that is not valid, and ignores unknown keys', async () => {
    store.set('config:v1', { projectKey: 'lower', signatureThresholdMinor: -5, evil: 1 });
    expect(await getConfig()).toEqual(DEFAULT_CONFIG);
    store.set('config:v1', { projectKey: 'ABC', signatureThresholdMinor: 'x' });
    expect(await getConfig()).toEqual({ projectKey: 'ABC', signatureThresholdMinor: DEFAULT_CONFIG.signatureThresholdMinor });
  });

  it('saveConfig rejects a bad value before storing anything', async () => {
    await expect(saveConfig({ signatureThresholdMinor: -1 })).rejects.toThrow(/threshold/i);
    expect(store.has('config:v1')).toBe(false);
  });
});

describe('the audit log of the setup', () => {
  beforeEach(() => runMigrations());
  const entries = () => runSql("SELECT actor, detail FROM audit_log WHERE action = 'save-setup'").map((r) => ({ actor: r.actor, ...JSON.parse(String(r.detail)) }));

  it('says who changed a setting, from what to what, and nothing when nothing changed', async () => {
    const before = await getConfig();
    await save({ signatureThresholdMinor: 5 });
    await save({ signatureThresholdMinor: 5 });
    await save({ signatureThresholdMinor: -1 });
    expect(entries()).toEqual([{ actor: 'admin', from: before, to: { ...before, signatureThresholdMinor: 5 } }]);
  });

  it('a log that cannot be written does not say that the saved setup was not', async () => {
    sqlHooks.push((text) => { if (/INSERT INTO audit_log/.test(text)) throw new Error('down'); });
    expect((await save({ signatureThresholdMinor: 7 })).config).toMatchObject({ signatureThresholdMinor: 7 });
  });
});
