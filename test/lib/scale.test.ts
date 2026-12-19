// Scale: how many calls the queue, the Incidents view and one accept step make as disputes grow.
// SCALE_N=3000 npx vitest run test/lib/scale.test.ts prints the counts for that many disputes.

import { describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { systemicHandler } from '../../src/resolvers/systemic';
import { bulkSite } from '../support/bulk-site';
import { invoke, kvHooks, requests, sqlHooks, httpHooks } from '../support/forge';

const N = Number(process.env.SCALE_N ?? 450);
const DELAY = Number(process.env.SCALE_DELAY ?? 0);

async function measure<T>(label: string, run: () => Promise<T>): Promise<{ result: T; jira: number; kv: number; sql: number; ms: number }> {
  requests.length = 0;
  let kv = 0, sql = 0;
  kvHooks.length = sqlHooks.length = httpHooks.length = 0;
  const tick = DELAY ? () => new Promise<void>((r) => setTimeout(r, DELAY)) : () => undefined;
  kvHooks.push(() => { kv++; return tick(); });
  sqlHooks.push(() => { sql++; return tick(); });
  httpHooks.push(() => tick());
  const started = Date.now();
  const result = await run();
  const ms = Date.now() - started;
  const out = { result, jira: requests.length, kv, sql, ms };
  console.log(`SCALE N=${N} ${label}: jira=${out.jira} kv=${kv} sql=${sql} elapsed=${ms}ms${DELAY ? ` (about ${Math.round(ms / DELAY)} sequential round trips at ${DELAY}ms)` : ''}`);
  kvHooks.length = sqlHooks.length = httpHooks.length = 0;
  return out;
}

describe(`calls at ${N} disputes`, () => {
  it('reads work items a few pages at a time, never all at once', async () => {
    await bulkSite(N);
    let inFlight = 0;
    let peak = 0;
    httpHooks.push(async (r) => {
      if (!r.path.includes('bulkfetch')) return;
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
    });
    await invoke(systemicHandler, 'getQueue');
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('the queue, the Incidents view and an accept step', async () => {
    await bulkSite(N);
    const queue = await measure('getQueue', () => invoke(systemicHandler, 'getQueue') as Promise<{ counts: { total: number } }>);
    expect(queue.result.counts.total).toBe(N);
    // One page of 100 per hundred disputes, one record read per dispute, one ledger read: nothing per dispute but the record.
    expect(queue.jira).toBeLessThanOrEqual(Math.ceil(N / 100) + 2);
    expect(queue.kv).toBeLessThanOrEqual(N + 5);
    expect(queue.sql).toBe(1);
    const view = await measure('getView', () => invoke(systemicHandler, 'getView') as Promise<{ clusters: { plan: { accept: { issueKey: string; token: string }[] } }[] }>);
    const reviewed = view.result.clusters[0]!.plan.accept.map(({ issueKey, token }) => ({ issueKey, token }));
    expect(reviewed.length).toBe(N);
    const step = await measure('acceptStep', () => invoke(systemicHandler, 'acceptStep', { incidentKey: 'INC-1', reviewed }) as Promise<{ accepted: string[]; remaining: number }>);
    expect(step.result.accepted).toHaveLength(6);
    expect(step.result.remaining).toBe(N - 6);
    // A step reads the cluster once as the app and once as the user, then does the six accepts: no per-dispute Jira reads.
    expect(step.jira).toBeLessThanOrEqual(4 * Math.ceil(N / 100) + 60);
    expect(step.kv).toBeLessThanOrEqual(N + 20);
  }, 600_000);
});
