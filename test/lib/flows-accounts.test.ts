// One account per order (core/account): what is owed on it and what its disputes returned, through the real
// intake, page resolvers and actions. Each case is a way money could be paid twice, or a customer left short.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { INCIDENT_PROPERTY } from '../../src/lib/collect-input';
import { collectAndSave } from '../../src/lib/collect';
import { readStoredRecord } from '../../src/lib/records';
import { owedRefundIds } from '../../src/lib/store';
import { systemicHandler } from '../../src/resolvers/systemic';
import { findRelatedDisputes } from '../../src/actions';
import { demoSite, intake, issueFor, newDispute, world } from '../support/demo-site';
import { addIssue, addProject, gate, hidden, httpHooks, invoke, issues, moveIssue, reply, runSql, sqlHooks, type FakeIssue } from '../support/forge';

interface Card {
  cluster: { incidentKey: string; deployKey: string | null };
  disputes: { issueKey: string }[];
  plan: { accept: { issueKey: string; token: string; refundIds: string[] }[]; review: { issueKey: string; why: string }[] };
  tokens: { refunds: string; bug: string; held: string };
  held: { open: number; won: number; lost: number; credited: number; byHand: number };
  byHand: { orderId: string; why: string; amount: string; release: string | null; token: string }[];
  notQueued: { orderId: string; amount: string }[];
  repairs: string[];
  openToAccept: number;
  unfinished: number | null;
  incidentGone: boolean;
  totalsWithheld: boolean;
  blast: { customersNotYetDisputed: number | null };
}
interface Step { accepted: string[]; skipped: { issueKey: string; why: string }[]; notesMissing: string[]; remaining: number }

const L = 'ORD-10039'; // affected by INC-1, not disputed yet
const ref = world.refunds.find((r) => r.orderId === L)!;
const FULL = ref.amount;
const HALF = FULL / 2;
let INC2 = '';

const call = async <T>(fn: string, payload: unknown = {}): Promise<T> => {
  const r = (await invoke(systemicHandler, fn, payload)) as unknown;
  const failed = (r as { __exhibitaError?: string } | null)?.__exhibitaError;
  if (failed) throw new Error(failed);
  return r as T;
};
const cardOf = async (inc = 'INC-1') => (await call<{ clusters: Card[] }>('getView')).clusters.find((c) => c.cluster.incidentKey === inc)!;
const queue = async (inc = 'INC-1', c?: Card) => call<{ count: number; trackingKey: string }>('queueRefunds', { incidentKey: inc, token: (c ?? (await cardOf(inc))).tokens.refunds });
const settle = async (inc = 'INC-1') => call<{ released: number; cancelled: number }>('settleHeld', { incidentKey: inc, token: (await cardOf(inc)).tokens.held });
const accept = async (inc = 'INC-1', c?: Card) => call<Step>('acceptStep', { incidentKey: inc, reviewed: (c ?? (await cardOf(inc))).plan.accept.map(({ issueKey, token }) => ({ issueKey, token })) });
/** Cancel what is still owed on disputes accepted by hand in Jira. */
const repair = async (inc = 'INC-1') => {
  const c = await cardOf(inc);
  if (c?.repairs.length) await call('acceptStep', { incidentKey: inc, reviewed: c.repairs.map((issueKey) => ({ issueKey, token: '' })) });
};
const byHand = async (choice: 'release' | 'cancel', inc = 'INC-1') => {
  const item = (await cardOf(inc)).byHand.find((b) => b.orderId === L)!;
  return call<{ released: string | null }>('settleByHand', { incidentKey: inc, orderId: L, choice, token: item.token });
};
const rows = (o = L) => runSql('SELECT incident_key, amount, currency, status FROM refund_queue WHERE order_id = ? ORDER BY incident_key', o);
const refunds = (o = L) => runSql('SELECT id, amount, status FROM refunds WHERE order_id = ? ORDER BY id', o);
const voided = () => refunds().filter((r) => r.status === 'voided');
const disputeIssue = (id: string): FakeIssue => issues.get(String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', id)[0]!.issue_key))!;
const credited = (cents: number) => runSql('UPDATE charges SET amount_refunded = ? WHERE id = ?', cents, ref.chargeId);
const notes = (i: FakeIssue) => JSON.stringify(i.comments.map((c) => c.body));
const addRefund = (id: string, amount: number, status = 'completed', chargeId = ref.chargeId, currency = 'USD') =>
  runSql(
    "INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000', ?)",
    id, L, chargeId, amount, currency, status, status === 'completed' ? '2026-01-01 00:00:00.000' : null,
  );
const impact = (inc: string, refundId: string) => runSql('INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES (?, ?, NULL)', inc, refundId);

/** Two disputes in INC-1, and two more in a second incident that dropped refunds as well. */
async function twoIncidents(): Promise<void> {
  await demoSite([]);
  const second = addIssue('INC', { summary: 'Second refund incident' });
  second.properties[INCIDENT_PROPERTY] = structuredClone(issues.get('INC-1')!.properties[INCIDENT_PROPERTY]);
  INC2 = second.key;
  for (const o of ['ORD-10004', 'ORD-10005']) runSql('UPDATE incident_impacts SET incident_key = ? WHERE refund_id = ?', INC2, world.refunds.find((r) => r.orderId === o)!.id);
  for (const o of ['ORD-10001', 'ORD-10002', 'ORD-10004', 'ORD-10005']) await intake(newDispute(o));
}
/** Split the late order's stuck refund in two halves, the second stuck by this incident. */
function split(inc: string): void {
  runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, ref.id);
  runSql("INSERT INTO refunds SELECT 'REF-B', order_id, charge_id, amount, currency, status, requested_at, approved_at, completed_at, decline_reason, ticket_key FROM refunds WHERE id = ?", ref.id);
  impact(inc, 'REF-B');
}
const half = (id: string) => newDispute(L, id, { amount: HALF as never });

beforeEach(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await twoIncidents();
});

describe('a disputed amount is spent once', () => {
  it('a lost dispute cancels only as many held refunds as it paid for, across incidents', async () => {
    split(INC2);
    await queue('INC-1');
    await queue(INC2);
    expect(rows()).toHaveLength(2);
    await intake(half('dp_l'));
    issueFor(L).status = 'Lost';
    await settle('INC-1');
    await settle(INC2);
    await settle('INC-1');
    expect(rows().map((r) => r.status).sort()).toEqual(['cancelled', 'held']);
  });

  it('an accepted dispute settles a stuck refund or a queued one, never both', async () => {
    split(INC2);
    await queue(INC2);
    await intake(half('dp_l'));
    issueFor(L).status = 'Accepted';
    await repair('INC-1');
    await repair(INC2);
    expect(refunds().find((r) => r.id === ref.id)!.status).toBe('voided');
    expect(rows()).toMatchObject([{ incident_key: INC2, status: 'held' }]);
  });

  it('a new refund on the order and the queued one are not both cancelled by one dispute', async () => {
    runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, ref.id);
    await queue();
    addRefund('REF-NEW', HALF, 'approved');
    await intake(half('dp_l'));
    const step = await accept();
    if (!step.accepted.includes(issueFor(L).key)) issueFor(L).status = 'Accepted';
    await repair();
    await settle().catch(() => undefined);
    const cleared = (rows()[0]!.status === 'cancelled' ? HALF : 0) + (refunds().find((r) => r.id === 'REF-NEW')!.status === 'voided' ? HALF : 0);
    expect(cleared).toBe(HALF);
  });

  it('collecting the evidence again never spends the amount a second time', async () => {
    split('INC-1');
    await intake(half('dp_l'));
    const issue = issueFor(L);
    issue.status = 'Accepted';
    await repair();
    await repair();
    expect(voided()).toHaveLength(1);
    await collectAndSave(issue, (await readStoredRecord(issue.id))!, 'DSP');
    await repair();
    expect(voided()).toHaveLength(1);
  });

  it('a run that stops after writing down what was settled is finished, not spent again', async () => {
    split('INC-1');
    await intake(half('dp_l'));
    issueFor(L).status = 'Accepted';
    sqlHooks.push((t) => { if (/UPDATE refunds SET status = 'voided'/.test(t)) throw new Error('down'); });
    await repair().catch(() => undefined);
    sqlHooks.length = 0;
    expect(voided()).toHaveLength(0);
    await repair();
    await repair();
    expect(voided()).toHaveLength(1);
    expect((await cardOf()).repairs).toEqual([]);
  });

  it('a refund an accepted dispute settled before that was recorded still counts as settled', async () => {
    split('INC-1');
    await intake(half('dp_l'));
    const issue = issueFor(L);
    issue.status = 'Accepted';
    runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = ?", `Settled by accepting the chargeback on ${issue.key}`, ref.id);
    await repair();
    expect(voided()).toHaveLength(1);
  });
});

describe('two disputes on one order', () => {
  it('are not both accepted when only one refund is owed', async () => {
    await intake(newDispute(L, 'dp_1'));
    await intake(newDispute(L, 'dp_2'));
    const c = await cardOf();
    const mine = ['dp_1', 'dp_2'].map((id) => disputeIssue(id).key);
    expect(c.plan.accept.filter((a) => mine.includes(a.issueKey))).toEqual([]);
    expect(c.plan.review.filter((r) => mine.includes(r.issueKey)).map((r) => r.why)).toEqual([expect.stringContaining('another dispute on the same payment'), expect.stringContaining('another dispute on the same payment')]);
    await accept('INC-1', c);
    expect(mine.filter((k) => issues.get(k)!.status === 'Accepted')).toEqual([]);
  });

  it('are not both accepted when each is a part of the charge and one refund of that size is owed', async () => {
    runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, ref.id);
    await intake(half('dp_1'));
    await intake(half('dp_2'));
    await accept();
    expect(['dp_1', 'dp_2'].filter((id) => disputeIssue(id).status === 'Accepted')).toEqual([]);
  });

  it('are not both accepted when they are the two halves of one duplicate payment', async () => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    const order = 'ORD-10265';
    for (const [n, c] of world.charges.filter((x) => x.orderId === order).entries()) {
      await intake(newDispute(order, `dp_${n}`, { chargeId: c.id, reasonCode: 'visa-12.6.1', processorReason: 'duplicate', networkReasonCode: '12.6.1' }));
    }
    const c = await cardOf('INC-3');
    if (c.plan.accept.length > 0) await accept('INC-3', c);
    expect(['dp_0', 'dp_1'].filter((id) => disputeIssue(id).status === 'Accepted').length).toBeLessThan(2);
    expect(c.plan.accept).toHaveLength(1);
    expect(c.plan.review.map((r) => r.why)).toEqual([expect.stringContaining('only one of the two charges is owed back')]);
  });

  it('are both accepted when the refunds owed cover both, and each settles its own', async () => {
    runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, ref.id);
    await intake(half('dp_2'));
    await intake(half('dp_1'));
    addRefund('REF-B', HALF);
    impact('INC-1', 'REF-B');
    const step = await accept();
    expect(step.accepted).toEqual(expect.arrayContaining([disputeIssue('dp_1').key, disputeIssue('dp_2').key]));
    expect(voided()).toHaveLength(2);
    expect(notes(disputeIssue('dp_1'))).toContain(ref.id);
    expect(notes(disputeIssue('dp_2'))).toContain('REF-B');
    expect(notes(disputeIssue('dp_2'))).not.toContain(ref.id);
  });

  it('one arriving while the first is being accepted stops it', async () => {
    await intake(newDispute(L, 'dp_1'));
    const c = await cardOf();
    const g = gate();
    const first = disputeIssue('dp_1').key;
    let once = false;
    // Held at the last dispute's charge check, after the step has read the cluster.
    sqlHooks.push(async (t, p) => { if (!once && /amount_refunded FROM charges/.test(t) && p.length === 1 && p[0] === ref.chargeId) { once = true; await g.hold(); } });
    const running = accept('INC-1', c);
    await g.arrived;
    await intake(newDispute(L, 'dp_2'));
    g.open();
    const step = await running;
    expect(step.accepted).not.toContain(first);
    expect(step.skipped.find((s) => s.issueKey === first)!.why).toContain('another dispute on the same payment');
  });
});

describe('a won dispute gives back the refund that is owed', () => {
  it.each([['all of another refund', 5000], ['part of another refund', 2000]])('when the charge already carried %s', async (_, old) => {
    runSql('UPDATE refunds SET amount = 3000 WHERE id = ?', ref.id);
    addRefund('REF-OLD', old);
    credited(old);
    await queue();
    expect(rows()).toMatchObject([{ amount: 3000, status: 'queued' }]);
    await intake(newDispute(L, 'dp_l'));
    issueFor(L).status = 'Won';
    expect((await cardOf()).held).toMatchObject({ won: 1, credited: 0, byHand: 0 });
    expect(await settle()).toEqual({ released: 1, cancelled: 0 });
    expect(rows()).toMatchObject([{ amount: 3000, status: 'queued' }]);
  });

  it('but not while a dispute that arrived during settling is open', async () => {
    await queue();
    await intake(newDispute(L, 'dp_1'));
    disputeIssue('dp_1').status = 'Won';
    const g = gate();
    let once = false;
    sqlHooks.push(async (t) => { if (!once && /UPDATE refund_queue SET (status = \?|amount = \?, status = 'queued')/.test(t)) { once = true; await g.hold(); } });
    const running = settle();
    await g.arrived;
    await intake(newDispute(L, 'dp_2'));
    g.open();
    expect(await running).toEqual({ released: 0, cancelled: 0 });
    expect(rows()[0]!.status).toBe('held');
    expect(notes(disputeIssue('dp_1'))).not.toContain('was released');
  });

  it('and a late delivery of the same dispute does not hold it again', async () => {
    await queue();
    await intake(newDispute(L, 'dp_1'));
    issueFor(L).status = 'Won';
    await settle();
    await intake(newDispute(L, 'dp_1'));
    expect(rows()[0]!.status).toBe('queued');
  });

  it('but a late delivery of a dispute that is not won still holds it', async () => {
    await queue();
    await intake(newDispute(L, 'dp_1'));
    runSql("UPDATE refund_queue SET status = 'queued' WHERE order_id = ?", L);
    await intake(newDispute(L, 'dp_1'));
    expect(rows()[0]!.status).toBe('held');
  });
});

describe('queueing pays each refund once', () => {
  it('two incidents queueing one refund at the same time queue it once', async () => {
    impact(INC2, ref.id);
    const [a, b] = [await cardOf('INC-1'), await cardOf(INC2)];
    const done = await Promise.allSettled([queue('INC-1', a), queue(INC2, b)]);
    expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(rows()).toHaveLength(1);
  });

  it('a refund paid while the tracking work item is being created is not queued', async () => {
    const c = await cardOf();
    const g = gate();
    httpHooks.push(async (r) => { if (r.method === 'POST' && r.path.endsWith('/issue/bulk')) await g.hold(); });
    const running = queue('INC-1', c);
    await g.arrived;
    credited(FULL);
    g.open();
    await expect(running).rejects.toThrow('changed since you reviewed');
    httpHooks.length = 0;
    await queue();
    expect(rows().filter((r) => r.status === 'queued')).toEqual([]);
    expect([...issues.values()].filter((i) => i.summary.startsWith('Proactive refunds for INC-1'))).toHaveLength(1);
  });

  const queueThatDies = async () => {
    sqlHooks.push((t) => { if (/UPDATE refunds SET status = 'voided'/.test(t)) throw new Error('down'); });
    await queue().catch(() => undefined);
    sqlHooks.length = 0;
    expect(rows()).toHaveLength(1);
  };

  it.each([[FULL, []], [1000, [{ amount: FULL - 1000, status: 'queued' }]]])('a retry after a crash does not pay again what the processor paid meanwhile (%i)', async (paid, left) => {
    await queueThatDies();
    credited(paid);
    await queue();
    expect(rows().filter((r) => r.status === 'queued')).toMatchObject(left);
  });

  it.each(['with', 'without'])('a retry cancels the refund it replaced even when its order is disputed by then (%s a stored link)', async (link) => {
    await queueThatDies();
    if (link === 'without') runSql('DELETE FROM queue_replaces');
    await intake(newDispute(L, 'dp_1'));
    await queue();
    issueFor(L).status = 'Won';
    await settle();
    expect(rows()).toMatchObject([{ status: 'queued', amount: FULL }]);
    expect([...(await owedRefundIds([ref.id]))]).toEqual([]);
  });

  it('a second refund in another currency is neither queued nor cancelled, and is listed for a person', async () => {
    runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) VALUES ('ch_eur', ?, 'cus_demo_0039', 5000, 'EUR', '2026-11-01 00:00:00.000', 0)", L);
    addRefund('REF-EUR', 5000, 'completed', 'ch_eur', 'EUR');
    impact('INC-1', 'REF-EUR');
    const queuedOnly = () => rows().map((r) => r.currency);
    const { trackingKey } = await queue();
    expect(queuedOnly()).toHaveLength(1);
    expect(voided()).toHaveLength(1);
    const left = (await cardOf()).notQueued;
    expect(left).toMatchObject([{ orderId: L }]);
    expect(JSON.stringify(issues.get(trackingKey)!.description)).toContain('outside the queue at review. Check each balance before any manual payment.');
  });
});

describe('a dispute that names its charge but not its order', () => {
  const d = () => newDispute(L, 'dp_1', { orderId: null });
  it('holds the queued refund', async () => {
    await queue();
    await intake(d());
    expect(rows()[0]!.status).toBe('held');
  });
  it('keeps its customer out of the refunds offered later', async () => {
    await intake(d());
    await queue();
    expect(rows().filter((r) => r.status === 'queued')).toEqual([]);
  });
  it('is found through its charge when it was recorded before its order was looked up', async () => {
    await intake(d());
    runSql('UPDATE disputes SET order_id = NULL WHERE external_id = ?', 'dp_1');
    await queue();
    expect(rows().filter((r) => r.status === 'queued')).toEqual([]);
    expect(runSql('SELECT order_id FROM disputes WHERE external_id = ?', 'dp_1')).toEqual([{ order_id: L }]);
  });
  it('holds the refunds of both orders when the one it names is not the one its charge is for', async () => {
    await queue();
    await intake(newDispute(L, 'dp_1', { orderId: 'ORD-10040' }));
    expect([rows()[0]!.status, rows('ORD-10040')[0]!.status]).toEqual(['held', 'held']);
  });
});

describe('a work item that moved', () => {
  const move = (issue: FakeIssue, found: boolean) => {
    const old = issue.key;
    if (found) {
      issue.key = 'ARC-1'; // Jira still finds it by the old key, and answers with the new one
      return old;
    }
    moveIssue(old, 'ARC');
    return old;
  };
  it.each([true, false])('keeps its place in the cluster, its outcome and its held refund (%s)', async (found) => {
    await queue();
    await intake(newDispute(L, 'dp_1'));
    const before = (await cardOf()).disputes.length;
    const issue = issueFor(L);
    move(issue, found);
    issue.status = 'Won';
    const c = await cardOf();
    expect(c.disputes).toHaveLength(before);
    expect(c.disputes.map((x) => x.issueKey)).toContain('ARC-1');
    expect(c.held).toMatchObject({ won: 1, byHand: 0 });
  });
  it('reading changes nothing; the next confirmed action keeps the new key', async () => {
    await queue();
    await intake(newDispute(L, 'dp_1'));
    const issue = issueFor(L);
    const old = move(issue, false);
    issue.status = 'Won';
    const key = () => runSql("SELECT issue_key FROM disputes WHERE external_id = 'dp_1'")[0]!.issue_key;
    await cardOf();
    expect(key()).toBe(old);
    expect(await settle()).toEqual({ released: 1, cancelled: 0 });
    expect(key()).toBe('ARC-1');
  });
});

describe('a held refund only a person can finish', () => {
  const smallLost = async () => {
    await queue();
    await intake(newDispute(L, 'dp_l', { amount: 1000 as never }));
    issueFor(L).status = 'Lost';
  };
  it('is released for what is still owed, and never offered again', async () => {
    await smallLost();
    expect((await cardOf()).byHand).toMatchObject([{ orderId: L, release: expect.stringContaining(((FULL - 1000) / 100).toFixed(2)) }]);
    await byHand('release');
    expect(rows()).toMatchObject([{ amount: FULL - 1000, status: 'queued' }]);
    expect((await cardOf()).byHand).toEqual([]);
    expect(notes(issueFor(L))).toContain('released to the payments queue by a person');
  });
  it('can be cancelled instead', async () => {
    await smallLost();
    await byHand('cancel');
    expect(rows()[0]!.status).toBe('cancelled');
    expect((await cardOf()).byHand).toEqual([]);
  });
  it('is cancelled when settling once the rest has been paid', async () => {
    await smallLost();
    credited(FULL - 1000);
    expect(await settle()).toEqual({ released: 0, cancelled: 1 });
    expect(rows()[0]!.status).toBe('cancelled');
  });
  it('is refused when what is owed changed since it was shown', async () => {
    await smallLost();
    const item = (await cardOf()).byHand[0]!;
    credited(500);
    await expect(call('settleByHand', { incidentKey: 'INC-1', orderId: L, choice: 'release', token: item.token })).rejects.toThrow('changed since you reviewed');
    expect(rows()).toMatchObject([{ amount: FULL, status: 'held' }]);
  });
  it('needs someone who can see the whole incident', async () => {
    await smallLost();
    const item = (await cardOf()).byHand[0]!;
    hidden.add(issueFor('ORD-10001').key);
    await expect(call('settleByHand', { incidentKey: 'INC-1', orderId: L, choice: 'release', token: item.token })).rejects.toThrow('do not have access');
    expect(rows()[0]!.status).toBe('held');
  });
  it('is released once when the first try lost its way after writing down what was paid', async () => {
    await smallLost();
    sqlHooks.push((t) => { if (/UPDATE refund_queue SET amount = \?, status = 'queued'/.test(t)) throw new Error('down'); });
    await expect(byHand('release')).rejects.toThrow();
    sqlHooks.length = 0;
    await byHand('release');
    expect(rows()).toMatchObject([{ amount: FULL - 1000, status: 'queued' }]);
  });
});

describe('accepting together', () => {
  const audited = () => runSql("SELECT issue_key FROM audit_log WHERE action = 'cluster-accept' ORDER BY issue_key").map((r) => r.issue_key);
  it.each([403, 500])('a note Jira refuses once (%i) does not stop the batch, and is posted on the second try', async (status) => {
    let n = 0;
    httpHooks.push((r) => (r.method === 'POST' && r.path.endsWith('/comment') && ++n === 1 ? reply(status, { errorMessages: ['no'] }) : undefined));
    const step = await accept();
    expect(step.accepted).toHaveLength(2);
    expect(step.notesMissing).toEqual([]);
    expect(step.accepted.filter((k) => issues.get(k)!.comments.length === 0)).toEqual([]);
    expect(audited()).toEqual([...step.accepted].sort());
  });
  it('lists the disputes whose note Jira keeps refusing, and records every acceptance', async () => {
    httpHooks.push((r) => (r.method === 'POST' && r.path.endsWith('/comment') ? reply(403, { errorMessages: ['no'] }) : undefined));
    const step = await accept();
    expect(step.accepted).toHaveLength(2);
    expect(step.notesMissing).toEqual(step.accepted);
    expect(audited()).toEqual([...step.accepted].sort());
  });
  it('explains and records an acceptance whose refund could only be cancelled on the retry', async () => {
    let n = 0;
    sqlHooks.push((t) => { if (/UPDATE refunds SET status = 'voided'/.test(t) && ++n === 1) throw new Error('down'); });
    await accept().catch(() => undefined);
    const c = await cardOf();
    await call('acceptStep', { incidentKey: 'INC-1', reviewed: [...c.plan.accept, ...c.repairs.map((issueKey) => ({ issueKey, token: '' }))] });
    const done = [...issues.values()].filter((i) => i.status === 'Accepted');
    expect(done).toHaveLength(2);
    expect(done.filter((i) => !/REF-\d+/.test(notes(i)))).toEqual([]);
    expect(audited()).toEqual(done.map((i) => i.key).sort());
  });
  it('still reports what it accepted when Jira fails on a later dispute in the same call', async () => {
    let n = 0;
    httpHooks.push((r) => (r.method === 'POST' && r.path.endsWith('/transitions') && ++n === 2 ? reply(503, {}) : undefined));
    const step = await accept();
    expect(step.accepted).toHaveLength(1);
    expect(step.remaining).toBe(1);
    expect((await accept()).accepted).toHaveLength(1);
  });
  it('does not count a dispute already submitted to the network', async () => {
    issueFor('ORD-10001').status = 'Submitted';
    expect((await cardOf()).openToAccept).toBe(1);
    await accept();
    expect((await cardOf()).openToAccept).toBe(0);
  });
});

describe('incident and deploy titles never reach Jira text', () => {
  it('in the note, the tracking work item or the cost bug', async () => {
    const c = await cardOf();
    const titles = [c.cluster.incidentKey, c.cluster.deployKey!].map((k) => issues.get(k)!.summary);
    await accept('INC-1', c);
    const { trackingKey } = await queue();
    const bug = await call<{ key: string }>('fileCostBug', { incidentKey: 'INC-1', token: (await cardOf()).tokens.bug });
    const text = [notes(issueFor('ORD-10001')), JSON.stringify(issues.get(trackingKey)), JSON.stringify(issues.get(bug.key))];
    expect(titles.map((t) => text.filter((x) => x.includes(t)).length)).toEqual([0, 0]);
    expect(text.every((x) => x.includes('INC-1'))).toBe(true);
  });
});

describe('a queue run that stopped before cancelling the refunds it replaced', () => {
  const died = async (last: boolean) => {
    if (last) runSql("DELETE FROM incident_impacts WHERE incident_key = 'INC-1' AND refund_id NOT IN (?, ?, ?)", ref.id, ...['ORD-10001', 'ORD-10002'].map((o) => world.refunds.find((r) => r.orderId === o)!.id));
    sqlHooks.push((t) => { if (/UPDATE refunds SET status = 'voided'/.test(t)) throw new Error('down'); });
    await queue().catch(() => undefined);
    sqlHooks.length = 0;
    expect(rows()).toHaveLength(1);
  };
  const payable = async () => [...(await owedRefundIds([ref.id]))];

  it.each([[true, 'stored'], [false, 'stored'], [true, 'no'], [false, 'no']])('accepting the dispute cancels the replaced refund too (last customer: %s, %s link)', async (last, link) => {
    await died(last);
    if (link === 'no') runSql('DELETE FROM queue_replaces');
    await intake(newDispute(L, 'dp_1'));
    expect((await accept()).accepted).toContain(issueFor(L).key);
    expect(rows()[0]!.status).toBe('cancelled');
    expect(await payable()).toEqual([]);
  });

  it.each([[true, 'Won', 'queued'], [false, 'Won', 'queued'], [true, 'Lost', 'cancelled']])('settling cancels the replaced refund first (last customer: %s, %s)', async (last, status, row) => {
    await died(last);
    await intake(newDispute(L, 'dp_1'));
    issueFor(L).status = status;
    await settle();
    expect(rows()[0]!.status).toBe(row);
    expect(await payable()).toEqual([]);
  });

  it.each(['release', 'cancel'] as const)('so does a decision by hand (%s)', async (choice) => {
    await died(true);
    await intake(newDispute(L, 'dp_1', { amount: 1000 as never }));
    issueFor(L).status = 'Lost';
    await byHand(choice);
    expect(await payable()).toEqual([]);
  });

  it('nothing is released when the replaced refund cannot be cancelled', async () => {
    await died(true);
    await intake(newDispute(L, 'dp_1'));
    issueFor(L).status = 'Won';
    sqlHooks.push((t) => { if (/UPDATE refunds SET status = 'voided'/.test(t)) throw new Error('down'); });
    await expect(settle()).rejects.toThrow();
    expect(rows()[0]!.status).toBe('held');
  });

  it.each(['held', 'cancelled'])('is shown on the page and can be finished there when no customer is left to queue (%s)', async (status) => {
    await died(true);
    await intake(newDispute(L, 'dp_1'));
    runSql('UPDATE refund_queue SET status = ? WHERE order_id = ?', status, L);
    const c = await cardOf();
    expect(c).toMatchObject({ unfinished: 1, blast: { customersNotYetDisputed: 0 } });
    await queue('INC-1', c);
    expect(await payable()).toEqual([]);
    expect((await cardOf()).unfinished).toBe(0);
    expect([...issues.values()].filter((i) => i.summary.startsWith('Proactive refunds for INC-1'))).toHaveLength(1);
  });
});

describe('a held refund whose incident lost its other disputes', () => {
  const alone = async (how: 'paid' | 'deleted' | 'incident deleted') => {
    for (const o of ['ORD-10001', 'ORD-10002']) {
      const i = issueFor(o);
      if (how === 'deleted') { issues.delete(i.key); continue; }
      if (how === 'incident deleted') continue;
      const r = world.refunds.find((x) => x.orderId === o)!;
      runSql('UPDATE charges SET amount_refunded = ? WHERE id = ?', r.amount, r.chargeId);
      await collectAndSave(i, (await readStoredRecord(i.id))!, 'DSP');
    }
    if (how === 'incident deleted') issues.delete('INC-1');
  };
  it.each(['paid', 'deleted', 'incident deleted'] as const)('is still settled from its card (%s)', async (how) => {
    await queue();
    await intake(newDispute(L, 'dp_1'));
    issueFor(L).status = 'Won';
    await alone(how);
    expect(await cardOf()).toMatchObject({ held: { won: 1 }, incidentGone: how === 'incident deleted' });
    expect(await settle()).toEqual({ released: 1, cancelled: 0 });
    expect(rows()[0]!.status).toBe('queued');
  });
  it.each(['paid', 'deleted', 'incident deleted'] as const)('is still decided by hand (%s)', async (how) => {
    await queue();
    await intake(newDispute(L, 'dp_1', { amount: 1000 as never }));
    issueFor(L).status = 'Lost';
    await alone(how);
    await byHand('release');
    expect(rows()).toMatchObject([{ amount: FULL - 1000, status: 'queued' }]);
  });
  it('offers nothing else on an incident that no longer exists', async () => {
    await queue();
    await intake(newDispute(L, 'dp_1'));
    await alone('incident deleted');
    const c = await cardOf();
    expect(c).toMatchObject({ disputes: [], openToAccept: 0, repairs: [], blast: { customersNotYetDisputed: 0 } });
    await expect(call('fileCostBug', { incidentKey: 'INC-1', token: c.tokens.bug })).rejects.toThrow('This action is not open to you for INC-1 now');
  });
  it('needs someone who can see the dispute, even when it is not in the cluster', async () => {
    await queue();
    await intake(newDispute(L, 'dp_1', { amount: 1000 as never }));
    issueFor(L).status = 'Lost';
    await alone('incident deleted');
    const { token } = (await cardOf()).byHand[0]!;
    hidden.add(issueFor(L).key);
    // The incident is gone and the only dispute left is hidden: nothing of it is this person's to see.
    expect(await cardOf()).toBeUndefined();
    await expect(call('settleByHand', { incidentKey: 'INC-1', orderId: L, choice: 'release', token })).rejects.toThrow('This action is not open to you for INC-1 now');
    expect(rows()[0]!.status).toBe('held');
  });
  it('does not make the agent call one dispute a group', async () => {
    await queue();
    await intake(newDispute(L, 'dp_1'));
    await alone('deleted');
    expect(await cardOf()).toBeDefined();
    expect(await findRelatedDisputes({ issueKey: issueFor(L).key } as never)).toMatchObject({ related: false });
  });
});

describe('a late delivery of a dispute a refund was released after', () => {
  const released = async () => {
    await queue();
    const d = newDispute(L, 'dp_l', { amount: 1000 as never });
    await intake(d);
    issueFor(L).status = 'Lost';
    await byHand('release');
    return d;
  };
  it('does not put the refund back on hold', async () => {
    const d = await released();
    const said = issueFor(L).comments.length;
    await intake(d);
    expect(rows()).toMatchObject([{ amount: FULL - 1000, status: 'queued' }]);
    expect(issueFor(L).comments).toHaveLength(said);
  });
  it('does when the dispute was opened again since', async () => {
    const d = await released();
    issueFor(L).status = 'New';
    await intake(d);
    expect(rows()[0]!.status).toBe('held');
  });
  it('does when the refund was never held for that dispute', async () => {
    const d = newDispute(L, 'dp_l', { amount: 1000 as never });
    await queue();
    sqlHooks.push((t) => { if (/UPDATE refund_queue SET status = 'held'/.test(t)) throw new Error('down'); });
    await intake(d);
    sqlHooks.length = 0;
    expect(rows()[0]!.status).toBe('queued');
    issueFor(L).status = 'Lost';
    await intake(d);
    expect(rows()[0]!.status).toBe('held');
  });
  it('and neither does running an unfinished queue again', async () => {
    sqlHooks.push((t) => { if (/UPDATE refunds SET status = 'voided'/.test(t)) throw new Error('down'); });
    await queue().catch(() => undefined);
    sqlHooks.length = 0;
    await intake(newDispute(L, 'dp_l', { amount: 1000 as never }));
    issueFor(L).status = 'Lost';
    await byHand('release');
    await queue();
    expect(rows()).toMatchObject([{ amount: FULL - 1000, status: 'queued' }]);
  });
});

describe('a dispute that names a different order from its charge', () => {
  const d = (id = 'dp_1') => newDispute(L, id, { orderId: 'ord-0f9c-unknown' });
  it('arriving while refunds are being queued still holds the refund', async () => {
    const c = await cardOf();
    const g = gate();
    httpHooks.push(async (r) => { if (r.method === 'POST' && r.path.endsWith('/issue/bulk')) await g.hold(); });
    const running = queue('INC-1', c);
    await g.arrived;
    await intake(d());
    g.open();
    await running;
    expect(rows()[0]!.status).toBe('held');
  });
  it('arriving while a held refund is being released keeps it on hold', async () => {
    await queue();
    await intake(newDispute(L, 'dp_1'));
    disputeIssue('dp_1').status = 'Won';
    const g = gate();
    let once = false;
    sqlHooks.push(async (t) => { if (!once && /UPDATE refund_queue SET amount = \?, status = 'queued'/.test(t)) { once = true; await g.hold(); } });
    // Its own look for a refund to hold fails, so only the release's check can see it.
    sqlHooks.push((t) => { if (once && /SELECT incident_key, status FROM refund_queue/.test(t)) throw new Error('down'); });
    const running = settle();
    await g.arrived;
    await intake(d('dp_2'));
    g.open();
    expect(await running).toEqual({ released: 0, cancelled: 0 });
    expect(rows()[0]!.status).toBe('held');
  });
  it('recorded before both orders were kept has the second filled in by the next confirmed action', async () => {
    await queue();
    await intake(d());
    runSql('UPDATE disputes SET charge_order_id = NULL');
    issueFor('ord-0f9c-unknown').status = 'Won';
    await settle();
    expect(runSql("SELECT order_id, charge_order_id FROM disputes WHERE external_id = 'dp_1'")).toEqual([{ order_id: 'ord-0f9c-unknown', charge_order_id: L }]);
  });
});

describe('what a call did is never lost', () => {
  const trail = () => runSql("SELECT actor, issue_key, detail FROM audit_log WHERE action = 'cluster-cancel-refunds'");
  const refuseNotes = () => httpHooks.push((r) => (r.method === 'POST' && r.path.endsWith('/comment') ? reply(403, {}) : undefined));
  const refundOf = (o: string) => world.refunds.find((r) => r.orderId === o)!.id;

  it('cancelling refunds on a dispute accepted in Jira is in the audit log', async () => {
    issueFor('ORD-10001').status = 'Accepted';
    await repair();
    expect(trail()).toMatchObject([{ issue_key: issueFor('ORD-10001').key }]);
    expect(String(trail()[0]!.detail)).toContain(refundOf('ORD-10001'));
  });
  it('so is cancelling them on one somebody accepted during the step, and its note says so', async () => {
    const issue = issueFor('ORD-10001');
    httpHooks.push((r) => { if (r.method === 'GET' && r.path.includes(`/${issue.id}/transitions`)) issue.status = 'Accepted'; });
    await accept();
    // The other dispute, accepted by the step itself, has an entry of its own.
    expect(trail().filter((t) => t.issue_key === issue.key)).toHaveLength(1);
    expect(notes(issue)).toContain(refundOf('ORD-10001'));
  });
  it('a note refused on a refund cancelled afterwards is listed', async () => {
    const issue = issueFor('ORD-10001');
    issue.status = 'Accepted';
    const c = await cardOf();
    refuseNotes();
    const step = await call<Step>('acceptStep', { incidentKey: 'INC-1', reviewed: c.repairs.map((issueKey) => ({ issueKey, token: '' })) });
    expect(step.notesMissing).toEqual([issue.key]);
  });
  it('a database error on a later dispute does not hide the first one or its missing note', async () => {
    let armed = false;
    let n = 0;
    httpHooks.push((r) => { if (r.method === 'POST' && r.path.endsWith('/comment')) { armed = true; return reply(403, {}); } return undefined; });
    sqlHooks.push((t) => { if (armed && /amount_refunded FROM charges/.test(t) && n++ === 0) throw new Error('down'); });
    const first = await accept();
    expect(first).toMatchObject({ accepted: [expect.any(String)], remaining: 1 });
    const second = await accept();
    expect([...first.notesMissing, ...second.notesMissing].sort()).toEqual([issueFor('ORD-10001').key, issueFor('ORD-10002').key].sort());
  });
  it('a failure after Jira accepted the dispute still reports and explains it, and the next call finishes', async () => {
    let n = 0;
    sqlHooks.push((t) => { if (/INSERT IGNORE INTO dispute_settlements/.test(t) && ++n === 1) throw new Error('down'); });
    const c = await cardOf();
    const first = await accept('INC-1', c);
    expect(first.accepted).toHaveLength(1);
    expect(first.remaining).toBeGreaterThan(0);
    expect(notes(issues.get(first.accepted[0]!)!)).toContain('could not confirm');
    const second = await accept('INC-1', c);
    expect(second.remaining).toBe(0);
    expect([...(await owedRefundIds(['ORD-10001', 'ORD-10002'].map(refundOf)))]).toEqual([]);
  });
  it('an error with nothing done yet is still an error', async () => {
    sqlHooks.push((t) => { if (/INSERT IGNORE INTO dispute_settlements/.test(t)) throw new Error('down'); });
    issueFor('ORD-10001').status = 'Accepted';
    await expect(repair()).rejects.toThrow();
  });
});
