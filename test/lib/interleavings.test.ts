// Seeded interleavings: two actions started together, each call yielding a different number of turns, so
// the order the calls land in differs per seed. Whatever the order, retrying must end with one work item
// per dispute, one tracking item, one cost bug, and no one owed twice.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { collectAndSave } from '../../src/lib/collect';
import { readStoredRecord } from '../../src/lib/records';
import { call, card, demoSite, FEW, INC, intake, LATE, later, money, newDispute, reviewOf } from '../support/faults';
import { issueFor } from '../support/demo-site';
import { httpHooks, kvHooks, sqlHooks } from '../support/forge';

const SEEDS = Number(process.env.SEEDS ?? 4);
const prng = (seed: number) => { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; };
const yieldy = (rnd: () => number) => async () => { for (let i = Math.floor(rnd() * 5); i > 0; i--) await new Promise((r) => setImmediate(r)); };
const install = (rnd: () => number) => { const y = yieldy(rnd); kvHooks.push(y); sqlHooks.push(y); httpHooks.push(y); };

const queue = async () => call('queueRefunds', { incidentKey: INC, token: (await card()).tokens?.refunds });
const bug = async () => call('fileCostBug', { incidentKey: INC, token: (await card()).tokens?.bug });
const acceptAll = async () => {
  const got: string[] = [];
  for (let i = 0; i < 6; i++) {
    const r = await call<{ accepted: string[]; remaining: number }>('acceptStep', { incidentKey: INC, reviewed: reviewOf(await card()) });
    got.push(...r.accepted);
    if (!r.remaining) break;
  }
  return got;
};
const redeliver = async (d: ReturnType<typeof newDispute>) => { for (let i = 0; i < 3; i++) { later(); if (!(await intake(d).catch(() => 1))) return; } };

const scenarios: Record<string, () => Promise<string[]>> = {
  'intake x intake (a duplicate webhook)': async () => {
    const d = newDispute(LATE);
    await Promise.allSettled([intake(d), intake(d)]);
    await redeliver(d);
    return [];
  },
  'intake x queue refunds': async () => {
    const d = newDispute(LATE);
    await Promise.allSettled([intake(d), queue()]);
    await redeliver(d);
    await queue().catch(() => undefined);
    return [];
  },
  'queue x queue': async () => { await Promise.allSettled([queue(), queue()]); later(); await queue().catch(() => undefined); return []; },
  'bug x bug': async () => { await Promise.allSettled([bug(), bug()]); later(); await bug().catch(() => undefined); return []; },
  'queue x file bug': async () => { await Promise.allSettled([queue(), bug()]); later(); await queue().catch(() => undefined); await bug().catch(() => undefined); return []; },
  'accept x accept (two people)': async () => {
    const [a, b] = await Promise.allSettled([acceptAll(), acceptAll()]);
    const both = a.status === 'fulfilled' && b.status === 'fulfilled' ? a.value.filter((k) => b.value.includes(k)) : [];
    await acceptAll().catch(() => undefined);
    return both.length ? [`both people were told they accepted ${both}`] : [];
  },
  'collect x collect': async () => {
    const t = issueFor(FEW[0]!);
    const run = async () => collectAndSave(t, (await readStoredRecord(t.id))!, 'DSP');
    await Promise.allSettled([run(), run(), run()]);
    return (await readStoredRecord(t.id))?.collectedAt ? [] : ['record left incomplete after every run finished'];
  },
};

describe('seeded interleavings', () => {
  afterEach(() => { vi.useRealTimers(); kvHooks.length = sqlHooks.length = httpHooks.length = 0; });
  for (const [name, run] of Object.entries(scenarios)) {
    it(name, async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const bad: string[] = [];
      for (let seed = 1; seed <= SEEDS; seed++) {
        await demoSite(FEW);
        install(prng(seed * 7919));
        const extra = await run();
        kvHooks.length = sqlHooks.length = httpHooks.length = 0;
        bad.push(...[...extra, ...(await money())].map((b) => `seed ${seed}: ${b}`));
      }
      expect(bad).toEqual([]);
    }, 60_000);
  }
});
void later;
