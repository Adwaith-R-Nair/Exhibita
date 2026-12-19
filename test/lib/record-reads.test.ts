// The queue and the Incidents page read every record. Forge counts reads by request, in steps of 10 KB, and
// allows a site 4,000 a minute, so records are read in batches; a record that could not be read is an error.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { readStoredRecord, readStoredRecords } from '../../src/lib/records';
import { systemicHandler } from '../../src/resolvers/systemic';
import { bulkSite } from '../support/bulk-site';
import { invoke, kvHooks, kvReads, kvsModule, reset, store } from '../support/forge';

const units = () => kvReads.reduce((sum, bytes) => sum + Math.max(1, Math.ceil(bytes / 10_240)), 0);
const call = (name: string, payload: unknown = {}) => invoke(systemicHandler, name, payload) as Promise<never>;
const put = (n: number, size = 10) => {
  for (let i = 0; i < n; i++) store.set(`record:${i}`, { schemaVersion: 1, n: i, pad: 'x'.repeat(size) });
  return Array.from({ length: n }, (_, i) => String(i));
};

beforeEach(() => { reset(); vi.restoreAllMocks(); });

describe('reading many records', () => {
  it.each([0, 1, 16, 17, 100])('returns each of %i under its own id', async (n) => {
    const found = await readStoredRecords(put(n));
    expect([...found].map(([id, r]) => [id, (r as unknown as { n: number } | null)?.n]).sort()).toEqual(Array.from({ length: n }, (_, i) => [String(i), i]).sort());
  });

  it('gives the same card network as reading one, for a brand an earlier version stored as unknown', async () => {
    const raw = { type: 'charge.dispute.created', data: { object: { id: 'dp_1', payment_method_details: { card: { brand: 'jcb' } } } } };
    store.set('record:0', { schemaVersion: 1, dispute: { network: 'unknown' }, raw });
    const one = await readStoredRecord('0');
    expect(one?.dispute.network).toBe('jcb');
    expect((await readStoredRecords(['0'])).get('0')).toEqual(one);
  });

  it('takes an id named twice, which Forge refuses in one batch', async () => {
    put(1);
    expect([...(await readStoredRecords(['0', '0'])).keys()]).toEqual(['0']);
  });

  it('keeps a batch under 4 MB when every record is as large as Forge allows', async () => {
    await readStoredRecords(put(40, 239 * 1024));
    expect(Math.max(...kvReads)).toBeLessThan(4_000_000);
  });

  it('says there is no record only when storage says so', async () => {
    put(2);
    expect((await readStoredRecords(['0', 'missing', '1'])).get('missing')).toBeNull();
  });

  it('fails when one record in a batch could not be read', async () => {
    const ids = put(20);
    kvHooks.push((_op, key) => { if (key === 'record:7') throw Object.assign(new Error('Too many requests'), { code: 'RATE_LIMIT_EXCEEDED' }); });
    await expect(readStoredRecords(ids)).rejects.toThrow(/record:7.*RATE_LIMIT_EXCEEDED/);
  });

  it('asks again on its own for a record the answer does not mention', async () => {
    const ids = put(3);
    const whole = kvsModule.kvs.batchGet;
    vi.spyOn(kvsModule.kvs, 'batchGet').mockImplementation(async (items) => {
      const r = await whole(items);
      return { successfulKeys: r.successfulKeys.filter((k) => k.key !== 'record:1'), failedKeys: [] };
    });
    const found = await readStoredRecords([...ids, 'missing']);
    expect(found.get('1')).toMatchObject({ n: 1 });
    expect(found.get('missing')).toBeNull();
  });
});

describe('at 500 disputes', () => {
  it('a page load and an accept step use a fraction of the 4,000 reads a minute', async () => {
    await bulkSite(500);
    kvReads.length = 0;
    const [view] = (await Promise.all([call('getView'), call('getQueue')])) as unknown as [{ clusters: { plan: { accept: { issueKey: string; token: string }[] } }[] }];
    expect(units()).toBeLessThanOrEqual(400);
    const reviewed = view.clusters[0]!.plan.accept.map(({ issueKey, token }) => ({ issueKey, token }));
    expect(reviewed).toHaveLength(500);
    kvReads.length = 0;
    await call('acceptStep', { incidentKey: 'INC-1', reviewed });
    expect(units()).toBeLessThanOrEqual(200);
  }, 120_000);

  it.each(['getView', 'getQueue'])('%s fails rather than leaving out a dispute whose record could not be read', async (name) => {
    await bulkSite(30);
    const key = [...store.keys()].filter((k) => k.startsWith('record:'))[20];
    kvHooks.push((op, k) => { if (op === 'get' && k === key) throw new Error('storage blip'); });
    expect(JSON.stringify(await call(name))).toContain('storage blip');
  });
});
