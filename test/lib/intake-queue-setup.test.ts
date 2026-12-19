// F-13, F-14 and F-27: setup and removal touch only what setup made, the queue never drops a dispute, and
// a work item never names the wrong card network.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { queueSummary } from '../../src/actions';
import { runMigrations } from '../../src/lib/sql';
import { removeDemoStep } from '../../src/lib/remove-demo';
import { getSeedState, recordTestDispute, runOf, startSeed, testDisputeIds, type SeedState } from '../../src/lib/seed';
import { adminHandler } from '../../src/resolvers/admin';
import { systemicHandler } from '../../src/resolvers/systemic';
import { demoSite, disputeFor, intake, issueFor, newDispute, world } from '../support/demo-site';
import { deletedProjects, invoke, issues, kvHooks, projects, queued, reset, runSql, store } from '../support/forge';

const text = (v: unknown) => JSON.stringify(v);

describe('F-27: the work item names the network the dispute came from', () => {
  beforeEach(() => demoSite(['ORD-10283', 'ORD-10252']));

  it('says Mastercard 4855, not Visa 13.1', () => {
    const described = text(issueFor('ORD-10283').description);
    expect(disputeFor('ORD-10283').network).toBe('mastercard');
    expect(described).toContain('Mastercard 4855');
    expect(described).not.toContain('Visa');
  });

  it('keeps the Visa code on a Visa dispute', () => expect(text(issueFor('ORD-10252').description)).toContain('(Visa 13.1)'));

  it('claims no network when the processor gave none', async () => {
    await intake({ ...newDispute('ORD-10039'), network: 'unknown', networkReasonCode: null });
    const described = text(issueFor('ORD-10039').description);
    expect(described).toContain('network not given');
    expect(described).not.toContain('(Visa');
  });
});

describe('F-14: every open dispute is counted and ranked', () => {
  it('shows the 201st when it is the most overdue', async () => {
    await demoSite([]);
    for (let i = 0; i < 201; i++) {
      await intake({ ...newDispute('ORD-10039', `dp_many_${String(i).padStart(3, '0')}`), orderId: null, respondBy: i === 200 ? '2025-01-01T00:00:00.000Z' : '2099-01-01T00:00:00.000Z' });
    }
    const last = runSql("SELECT issue_key FROM disputes WHERE external_id = 'dp_many_200'")[0]!.issue_key;
    const queue = (await invoke(systemicHandler, 'getQueue')) as { counts: { total: number; overdue: number }; items: { issueKey: string }[] };
    expect(queue.counts).toMatchObject({ total: 201, overdue: 1 });
    expect(queue.items[0]!.issueKey).toBe(last);
    const told = (await queueSummary({})) as { counts: { total: number }; disputes: { issueKey: string }[]; note: string };
    expect(told.counts.total).toBe(201);
    expect(told.disputes[0]!.issueKey).toBe(last);
    expect(told.note).toContain('201');
  });
});

describe('F-13: setup and removal keep what setup did not make', () => {
  const finished = (patch: Partial<SeedState> = {}): SeedState => ({
    seed: 20261126, now: world.now, disputesKey: 'DSP', stepIndex: 99, cursor: 0, refs: Object.fromEntries(['SUP', 'INC', 'DEP'].map((k) => [`project:${k}`, projects.get(k)!])), createdProjects: ['SUP', 'INC', 'DEP'],
    projectKeys: { tickets: 'SUP', incidents: 'INC', deploys: 'DEP' }, pendingCreate: null, createdSpace: null, notes: [], status: 'done', error: null,
    lockedUntil: null, startedAt: world.now, finishedAt: world.now, ...patch,
  });
  const remove = async () => {
    const confirmed = runOf((await getSeedState())!);
    for (let i = 0; i < 200; i++) if ((await removeDemoStep(confirmed)).status === 'done') return;
    throw new Error('removal never finished');
  };

  it('refuses to start when one of its ids is already in use, and changes nothing', async () => {
    reset();
    await runMigrations();
    const o = world.orders.find((x) => x.id === 'ORD-10001')!;
    runSql(`INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) VALUES (?, 'REAL-1', 'REAL', 100, 'USD', '2026-01-01 00:00:00.000', 0)`, world.charges.find((c) => c.orderId === o.id)!.id);
    await expect(startSeed()).rejects.toThrow(/already/i);
    expect(await getSeedState()).toBeNull();
    expect(runSql('SELECT order_id FROM charges')).toEqual([{ order_id: 'REAL-1' }]);
  });

  it('starts on a clean site, and still resumes a run that failed part way', async () => {
    reset();
    await runMigrations();
    expect((await startSeed()).status).toBe('running');
    await demoSite([]);
    store.set('demo:seed:v1', finished({ status: 'failed', stepIndex: 4 }));
    expect((await startSeed()).status).toBe('running');
  });

  it('deletes recorded test disputes only, in a project setup did not create', async () => {
    await demoSite(['ORD-10252']);
    const demo = issueFor('ORD-10252').key;
    await intake(newDispute('ORD-10039', 'dp_test_recorded'));
    await intake({ ...newDispute('ORD-10040', 'dp_test_not_ours'), orderId: 'REAL-9' }, false);
    const ours = issueFor('ORD-10039').key;
    const theirs = issueFor('REAL-9').key;
    store.set('demo:seed:v1', finished({ testDisputes: ['dp_test_recorded'] }));
    await remove();
    expect(issues.has(demo)).toBe(false);
    expect(issues.has(ours)).toBe(false);
    expect(issues.has(theirs)).toBe(true);
    expect(runSql("SELECT external_id FROM disputes").map((r) => r.external_id)).toEqual(['dp_test_not_ours']);
    expect(deletedProjects.sort()).toEqual(['DEP', 'INC', 'SUP']);
  });

  it('records a test dispute before sending it, so a failure between the two cannot orphan it', async () => {
    await demoSite([]);
    store.set('demo:seed:v1', finished());
    kvHooks.push((op, key) => { if (op === 'set' && key.startsWith('demo:test-dispute:')) throw new Error('storage is down'); });
    const context = { accountId: 'admin' };
    expect(text(await invoke(adminHandler, 'sendTestDispute', {}, context))).toContain('storage is down');
    expect(queued).toEqual([]);
    kvHooks.length = 0;
    const sent = (await invoke(adminHandler, 'sendTestDispute', {}, context)) as { externalId: string };
    expect(queued).toHaveLength(1);
    expect(await testDisputeIds()).toEqual([sent.externalId]);
  });

  it('keeps both when two are recorded at the same moment, and removal clears them', async () => {
    await demoSite([]);
    store.set('demo:seed:v1', finished());
    await Promise.all([recordTestDispute('dp_test_a'), recordTestDispute('dp_test_b')]);
    expect((await testDisputeIds()).sort()).toEqual(['dp_test_a', 'dp_test_b']);
    await remove();
    expect(await testDisputeIds()).toEqual([]);
  });
});
