// Queue and cluster flows: F-17 (submitted disputes), held refunds settled by a person (D-27), and the
// number of calls the pages make as disputes grow.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { queueSummary } from '../../src/actions';
import { loadOpenQueue } from '../../src/lib/queue';
import { systemicHandler } from '../../src/resolvers/systemic';
import { demoSite, issueFor } from '../support/demo-site';
import { invoke } from '../support/forge';

describe('F-17: a submitted dispute is not ready to submit', () => {
  const ORDER = 'ORD-10252'; // a Fight with every item met
  beforeEach(() => demoSite([ORDER]));

  it.each(['Submitted', 'Submitted (dispute)'])('the queue marks a dispute in %s as submitted and not ready', async (status) => {
    const t = issueFor(ORDER);
    expect((await loadOpenQueue()).find((x) => x.issueKey === t.key)).toMatchObject({ canSubmit: true, submitted: false });
    t.status = status;
    expect((await loadOpenQueue()).find((x) => x.issueKey === t.key)).toMatchObject({ canSubmit: false, submitted: true });
  });

  it('the page counts it as waiting for the outcome, not as ready', async () => {
    const t = issueFor(ORDER);
    expect(((await invoke(systemicHandler, 'getQueue')) as { counts: Record<string, number> }).counts).toMatchObject({ readyToSubmit: 1, awaitingOutcome: 0 });
    t.status = 'Submitted';
    expect(((await invoke(systemicHandler, 'getQueue')) as { counts: Record<string, number> }).counts).toMatchObject({ readyToSubmit: 0, awaitingOutcome: 1 });
  });

  it('the agent summary says the same', async () => {
    const t = issueFor(ORDER);
    t.status = 'Submitted';
    const summary = (await queueSummary({} as never)) as { counts: Record<string, number>; disputes: { issueKey: string; readyToSubmit: boolean; awaitingOutcome: boolean }[] };
    expect(summary.counts).toMatchObject({ readyToSubmit: 0, awaitingOutcome: 1 });
    expect(summary.disputes.find((d) => d.issueKey === t.key)).toMatchObject({ readyToSubmit: false, awaitingOutcome: true });
  });
});

// --- Held refunds (D-27) -------------------------------------------------------------------------------

import { hidden, issues, runSql } from '../support/forge';
import { intake, newDispute } from '../support/demo-site';

interface HeldCard {
  held: { open: number; won: number; lost: number } | null;
  tokens: { refunds: string; bug: string; held: string } | null;
  heldRefunds: number | null;
  totalsWithheld: boolean;
}
const INC = 'INC-1';
const LATE = 'ORD-10039'; // affected by INC-1, not disputed yet
const call = async <T>(fn: string, payload: unknown = {}): Promise<T> => {
  const r = (await invoke(systemicHandler, fn, payload)) as unknown;
  if (/"__exhibitaError"|"exhibitaError"|"failed":true/.test(JSON.stringify(r) ?? '')) throw new Error(JSON.stringify(r));
  return r as T;
};
const card = async () => (await call<{ clusters: HeldCard[] }>('getView')).clusters[0]!;
const queueEverything = async () => call('queueRefunds', { incidentKey: INC, token: (await card()).tokens?.refunds });
const queueRow = (orderId: string) => runSql('SELECT status FROM refund_queue WHERE order_id = ?', orderId)[0]?.status;
const settle = async () => call<{ released: number; cancelled: number }>('settleHeld', { incidentKey: INC, token: (await card()).tokens?.held });
const commentsOn = (key: string) => JSON.stringify(issues.get(key)!.comments);

describe('D-27: settling held refunds once their disputes have ended', () => {
  let late: ReturnType<typeof issueFor>;
  const dispute = async (patch: Parameters<typeof newDispute>[2] = {}) => {
    await intake(newDispute(LATE, 'dp_late', patch));
    late = issueFor(LATE);
  };
  beforeEach(async () => {
    await demoSite(['ORD-10001', 'ORD-10002', 'ORD-10003']);
    await queueEverything();
  });

  it('shows the held refund as open while its dispute is open, and settles nothing', async () => {
    await dispute();
    expect(queueRow(LATE)).toBe('held');
    expect(await card()).toMatchObject({ heldRefunds: 1, held: { open: 1, won: 0, lost: 0 } });
    expect(await settle()).toEqual({ released: 0, cancelled: 0 });
    expect(queueRow(LATE)).toBe('held');
  });

  it('releases a held refund whose dispute was won, and notes it on the dispute', async () => {
    await dispute();
    late.status = 'Won';
    expect(await card()).toMatchObject({ held: { open: 0, won: 1, lost: 0 } });
    expect(await settle()).toEqual({ released: 1, cancelled: 0 });
    expect(queueRow(LATE)).toBe('queued');
    expect(commentsOn(late.key)).toMatch(/released to the payments queue/);
    expect(runSql("SELECT action FROM audit_log WHERE action = 'cluster-settle-held'")).toHaveLength(1);
  });

  it('cancels one whose dispute was lost and covered the refund', async () => {
    await dispute();
    late.status = 'Lost';
    expect(await settle()).toEqual({ released: 0, cancelled: 1 });
    expect(queueRow(LATE)).toBe('cancelled');
    expect(commentsOn(late.key)).toMatch(/cancelled.*lost/);
  });

  it('keeps one held when the lost dispute was smaller than the refund', async () => {
    await dispute({ amount: 1000 as never });
    late.status = 'Lost';
    expect(await card()).toMatchObject({ held: { open: 0, won: 0, lost: 0, byHand: 1 } });
    expect(await settle()).toEqual({ released: 0, cancelled: 0 });
    expect(queueRow(LATE)).toBe('held');
  });

  it('cancels, never releases, a won one the processor already credited', async () => {
    await dispute();
    late.status = 'Won';
    runSql('UPDATE charges SET amount_refunded = amount WHERE order_id = ?', LATE);
    expect(await settle()).toEqual({ released: 0, cancelled: 1 });
    expect(queueRow(LATE)).toBe('cancelled');
    expect(commentsOn(late.key)).toMatch(/already returned at least that much/);
  });

  it('refuses a confirmation whose figures changed since the page was drawn', async () => {
    await dispute();
    late.status = 'Won';
    const token = (await card()).tokens?.held;
    late.status = 'Lost';
    await expect(call('settleHeld', { incidentKey: INC, token })).rejects.toThrow(/changed since you reviewed/);
    await expect(call('settleHeld', { incidentKey: INC, token: null })).rejects.toThrow(/changed since you reviewed/);
    expect(queueRow(LATE)).toBe('held');
  });

  it('reads the processor credit again at the moment of settling, not from the page', async () => {
    await dispute();
    late.status = 'Won';
    const token = (await card()).tokens?.held;
    runSql('UPDATE charges SET amount_refunded = amount WHERE order_id = ?', LATE);
    await expect(call('settleHeld', { incidentKey: INC, token })).rejects.toThrow(/changed since you reviewed/);
    expect(queueRow(LATE)).toBe('held');
  });

  it('is for someone who can see the whole cluster, and shows no counts to anyone else', async () => {
    await dispute();
    late.status = 'Won';
    const token = (await card()).tokens?.held;
    hidden.add(issueFor('ORD-10002').key);
    expect(await card()).toMatchObject({ held: null, tokens: null, totalsWithheld: true });
    await expect(call('settleHeld', { incidentKey: INC, token })).rejects.toThrow(/do not have access/);
    expect(queueRow(LATE)).toBe('held');
  });

  it('runs one settle at a time', async () => {
    await dispute();
    late.status = 'Won';
    const token = (await card()).tokens?.held;
    const [a, b] = await Promise.allSettled([call('settleHeld', { incidentKey: INC, token }), call('settleHeld', { incidentKey: INC, token })]);
    expect([a.status, b.status].filter((s) => s === 'fulfilled')).toHaveLength(1);
    expect(queueRow(LATE)).toBe('queued');
  });

  it('accepting a dispute smaller than the queued refund leaves that refund on hold, not cancelled', async () => {
    await dispute({ amount: 1000 as never });
    late.status = 'Accepted'; // by hand, in Jira
    const c = (await call<{ clusters: { plan: { accept: { issueKey: string; token: string }[] } }[] }>('getView')).clusters[0]!;
    const reviewed = [...c.plan.accept.map(({ issueKey, token }) => ({ issueKey, token })), { issueKey: late.key, token: 'seen' }];
    await call('acceptStep', { incidentKey: INC, reviewed });
    expect(queueRow(LATE)).toBe('held');
    expect(await card()).toMatchObject({ held: { byHand: 1 } });
  });

  it('accepting a dispute that covers the queued refund cancels it', async () => {
    await dispute();
    late.status = 'Accepted';
    const c = (await call<{ clusters: { plan: { accept: { issueKey: string; token: string }[] } }[] }>('getView')).clusters[0]!;
    await call('acceptStep', { incidentKey: INC, reviewed: [...c.plan.accept.map(({ issueKey, token }) => ({ issueKey, token })), { issueKey: late.key, token: 'seen' }] });
    expect(queueRow(LATE)).toBe('cancelled');
  });

  it('is never automatic: a dispute ending changes nothing until someone confirms', async () => {
    await dispute();
    late.status = 'Won';
    await card();
    await loadOpenQueue();
    expect(queueRow(LATE)).toBe('held');
  });
});
