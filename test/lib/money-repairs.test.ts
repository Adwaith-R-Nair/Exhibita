// What an earlier run, or an earlier version, left half done with the refund queue: it must show on the page,
// and the confirmed actions must finish it, once. Also what the Incidents page may say and how much it may ask for.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { findRelatedDisputes } from '../../src/actions';
import { chargesLike, chargesLikeAll, getChargesFor } from '../../src/lib/store';
import { systemicHandler } from '../../src/resolvers/systemic';
import { bulkSite } from '../support/bulk-site';
import { demoSite, disputeFor, intake, issueFor, newDispute, world } from '../support/demo-site';
import { addIssue, hidden, httpHooks, invoke, issues, reply, requests, runSql, sqlHooks, store, type FakeIssue } from '../support/forge';

/* eslint-disable @typescript-eslint/no-explicit-any */
const INC = 'INC-1';
const L = 'ORD-10039';
const M = 'ORD-10040';
const ref = world.refunds.find((r) => r.orderId === L)!;

const call = async <T = any>(fn: string, payload: unknown = {}): Promise<T> => {
  const r = (await invoke(systemicHandler, fn, payload)) as any;
  if (r?.__exhibitaError) throw new Error(r.__exhibitaError);
  return r as T;
};
const card = async (inc = INC) => (await call('getView')).clusters.find((c: any) => c.cluster.incidentKey === inc);
const queue = async () => call('queueRefunds', { incidentKey: INC, token: (await card()).tokens.refunds });
const settle = async () => call('settleHeld', { incidentKey: INC, token: (await card()).tokens.held });
/** As the page does: call again while something is left, with the token the last answer gave. */
async function settleAll(): Promise<{ released: number; cancelled: number; calls: number }> {
  let token = (await card()).tokens.held;
  const sum = { released: 0, cancelled: 0, calls: 0 };
  for (let more = true; more; sum.calls += 1) {
    const r = await call('settleHeld', { incidentKey: INC, token });
    sum.released += r.released; sum.cancelled += r.cancelled;
    more = !!r.remaining; token = r.token;
    if (sum.calls > 100) throw new Error('never ended');
  }
  return sum;
}
const row = (o = L) => runSql('SELECT status, amount, currency FROM refund_queue WHERE order_id = ?', o)[0]!;
const bodies = (i: FakeIssue) => i.comments.map((c) => JSON.stringify(c.body));
const audits = (action: string) => runSql('SELECT detail FROM audit_log WHERE action = ?', action).map((r) => JSON.parse(String(r.detail)));
const failOnce = (pattern: RegExp, nth = 1) => {
  let n = 0;
  sqlHooks.push((t) => { if (pattern.test(t) && ++n === nth) throw new Error('sql down'); });
};
const links = () => requests.filter((r) => r.method === 'POST' && r.path.startsWith('/rest/api/3/issueLink'));

beforeEach(() => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

describe('refunds the released version queued', () => {
  beforeEach(async () => { await demoSite(['ORD-10001', 'ORD-10002']); });
  /** The released intake did not hold the refund, and kept no order for a dispute that names only its charge. */
  const disputeNotHeld = async (status: string, chargeOnly = true) => {
    await queue();
    await intake(newDispute(L, 'dp_late'));
    runSql("UPDATE refund_queue SET status = 'queued' WHERE order_id = ?", L);
    const issue = issueFor(L);
    if (chargeOnly) runSql("UPDATE disputes SET order_id = NULL, charge_order_id = NULL WHERE external_id = 'dp_late'");
    issue.comments = [];
    issue.status = status;
    return issue;
  };

  for (const chargeOnly of [true, false]) {
    it(`UPG-1: a payable refund whose order is disputed is shown, then held with its note (${chargeOnly ? 'dispute names only its charge' : 'its hold failed'})`, async () => {
      const issue = await disputeNotHeld('Lost', chargeOnly);
      expect((await card()).queueFixes).toEqual({ hold: 1, reduce: 0 });
      expect(row().status).toBe('queued'); // reading changes nothing
      const r = await queue();
      expect(r).toMatchObject({ held: 1 });
      expect(row().status).toBe('held');
      expect(bodies(issue).filter((b) => b.includes('on hold'))).toHaveLength(1);
      expect(audits('cluster-fix-queue')).toMatchObject([{ incidentKey: INC, orderId: L, fix: 'hold' }]);
      const c = await card();
      expect(c).toMatchObject({ queueFixes: { hold: 0, reduce: 0 }, held: { lost: 1 } });
      expect(await settleAll()).toMatchObject({ cancelled: 1 });
      expect(row().status).toBe('cancelled');
    });
  }

  it('UPG-1: a refund whose dispute was won, or that was released after weighing it, stays payable', async () => {
    await disputeNotHeld('Won');
    expect((await card()).queueFixes).toEqual({ hold: 0, reduce: 0 });
    runSql("UPDATE refund_queue SET status = 'held' WHERE order_id = ?", L);
    await settleAll();
    issueFor(L).status = 'Lost';
    expect((await card()).queueFixes).toEqual({ hold: 0, reduce: 0 });
  });

  it('UPG-1: it can be put right after the incident itself was deleted', async () => {
    await disputeNotHeld('Lost');
    issues.delete(INC);
    expect(await card()).toMatchObject({ incidentGone: true, queueFixes: { hold: 1 } });
    await queue();
    expect(row().status).toBe('held');
  });

  it('UPG-1: someone who cannot see that dispute is told totals are withheld, not shown the figure', async () => {
    const issue = await disputeNotHeld('Lost');
    hidden.add(issue.key);
    expect(await card()).toMatchObject({ totalsWithheld: true, queueFixes: null });
  });

  it('UPG-1: a call that dies after holding it still leaves the note and the audit entry to the next press, once', async () => {
    const issue = await disputeNotHeld('Lost');
    failOnce(/INSERT INTO audit_log/);
    await queue().catch(() => undefined);
    sqlHooks.length = 0;
    expect(row().status).toBe('held');
    expect((await card()).untold).toBe(1);
    await settleAll();
    expect(bodies(issue).filter((b) => b.includes('is on hold'))).toHaveLength(1);
    expect(audits('cluster-fix-queue')).toHaveLength(1);
  });

  it('UPG-3: a refund queued for more than is owed is shown, then lowered to what is owed', async () => {
    runSql('UPDATE charges SET amount_refunded = 1000 WHERE id = ?', ref.chargeId);
    await queue();
    runSql('UPDATE refund_queue SET amount = ? WHERE order_id = ?', ref.amount, L);
    expect((await card()).queueFixes).toEqual({ hold: 0, reduce: 1 });
    expect(await queue()).toMatchObject({ reduced: 1 });
    expect(row()).toMatchObject({ status: 'queued', amount: ref.amount - 1000 });
    expect((await card()).queueFixes).toEqual({ hold: 0, reduce: 0 });
  });

  it('UPG-3: one the processor has returned in full leaves the queue', async () => {
    await queue();
    runSql('UPDATE charges SET amount_refunded = amount WHERE id = ?', ref.chargeId);
    expect((await card()).queueFixes).toEqual({ hold: 0, reduce: 1 });
    await queue();
    expect(row().status).toBe('cancelled');
  });

  it('UPG-1 and 3: holding comes before lowering, and a long list is put right over several calls', async () => {
    await disputeNotHeld('Lost');
    const others = runSql("SELECT order_id FROM refund_queue WHERE order_id <> ? ORDER BY order_id LIMIT 20", L).map((r) => String(r.order_id));
    for (const o of others) runSql('UPDATE charges SET amount_refunded = 1000 WHERE order_id = ?', o);
    const first = await queue();
    expect(first.held).toBe(1);
    expect(first.remaining).toBeGreaterThan(0);
    let calls = 1;
    for (let r = first; r.remaining; calls += 1) r = await queue();
    expect(calls).toBeLessThan(10);
    expect((await card()).queueFixes).toEqual({ hold: 0, reduce: 0 });
  });

  describe('UPG-4: a second refund in another currency, cancelled without being queued', () => {
    beforeEach(async () => {
      runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) SELECT 'ch_eur', order_id, customer_id, amount, 'EUR', charged_at, 0 FROM charges WHERE id = ?", ref.chargeId);
      runSql("INSERT INTO refunds SELECT 'REF-EUR', order_id, 'ch_eur', amount, 'EUR', status, requested_at, approved_at, completed_at, decline_reason, ticket_key FROM refunds WHERE id = ?", ref.id);
      runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES ('INC-1', 'REF-EUR', NULL)");
      const { trackingKey } = await queue();
      runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = 'REF-EUR'", `Replaced by a proactive refund (INC-1, tracked in ${trackingKey})`);
      runSql("DELETE FROM queue_replaces WHERE refund_id = 'REF-EUR'");
    });
    it('is listed to be paid by hand until the processor shows it paid', async () => {
      expect((await card()).cancelledUnpaid).toEqual([{ orderId: L, amount: '€89.00' }]);
      expect((await card()).notQueued).toEqual([]);
      runSql("UPDATE charges SET amount_refunded = amount WHERE id = 'ch_eur'");
      expect((await card()).cancelledUnpaid).toEqual([]);
    });
    it('is not listed while a dispute on that charge may return it, nor after one did', async () => {
      await intake(newDispute(L, 'dp_eur', { chargeId: 'ch_eur', currency: 'EUR' as never }));
      expect((await card()).cancelledUnpaid).toEqual([]);
      issueFor(L).status = 'Lost';
      expect((await card()).cancelledUnpaid).toEqual([]);
      issueFor(L).status = 'Won';
      expect((await card()).cancelledUnpaid).toHaveLength(1);
    });
    it.each(['Collecting evidence', 'Lost', 'Accepted'])('M-2: a dispute for part of it leaves the rest listed (%s)', async (status) => {
      await intake(newDispute(L, 'dp_eur', { chargeId: 'ch_eur', currency: 'EUR' as never, amount: 2000 as never }));
      issueFor(L).status = status;
      expect((await card()).cancelledUnpaid).toEqual([{ orderId: L, amount: '€69.00' }]);
    });
    it('M-2: one whose dispute names no charge is listed, with a warning that the dispute may have paid some of it', async () => {
      await intake(newDispute(L, 'dp_eur', { chargeId: null, currency: 'EUR' as never, amount: 2000 as never }));
      issueFor(L).status = 'Lost';
      expect((await card()).cancelledUnpaid).toEqual([{ orderId: L, amount: '€89.00', unsure: true }]);
    });
    it.each(['after', 'before'])('M-6: it is listed once, and never offered to the queue, when that run did not finish (its id sorts %s the other)', async (where) => {
      if (where === 'before') for (const [t, col] of [['refunds', 'id'], ['incident_impacts', 'refund_id']]) runSql(`UPDATE ${t} SET ${col} = 'A-EUR' WHERE ${col} = 'REF-EUR'`);
      const before = (await card()).toQueue;
      for (const k of [...store.keys()]) if (k.endsWith(':refundsQueued')) store.delete(k);
      const c = await card();
      expect(c.actions.refundsQueued).toBeUndefined();
      expect(c.notQueued).toEqual([]);
      expect(c.cancelledUnpaid).toEqual([{ orderId: L, amount: '€89.00' }]);
      expect(c.toQueue).toEqual(before);
      expect(c.toQueue.total).not.toContain('€');
      await queue();
      expect((await card()).cancelledUnpaid).toEqual([{ orderId: L, amount: '€89.00' }]);
      expect(row()).toMatchObject({ status: 'queued', amount: ref.amount, currency: 'USD' });
    });
  });
});

describe('each amount owed is paid once, whichever queue row or list carries it', () => {
  beforeEach(async () => { await demoSite(['ORD-10001', 'ORD-10002']); });
  const rowsOf = (o = L) => runSql('SELECT incident_key, status, amount FROM refund_queue WHERE order_id = ? ORDER BY incident_key', o).map((r) => ({ ...r }));
  /** Two incidents of the released version queued one refund: the first run stopped before cancelling it, the second cancelled it as its own. */
  const queuedTwice = async () => {
    await queue();
    addIssue('INC', { key: 'INC-2' });
    runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES ('INC-2', ?, NULL)", ref.id);
    const r = runSql('SELECT * FROM refund_queue WHERE order_id = ?', L)[0]!;
    const copy = { ...r, incident_key: 'INC-2' } as Record<string, unknown>;
    runSql(`INSERT INTO refund_queue (${Object.keys(copy).join(',')}) VALUES (${Object.keys(copy).map(() => '?').join(',')})`, ...Object.values(copy));
    runSql('DELETE FROM queue_replaces WHERE order_id = ?', L);
    runSql('UPDATE refunds SET decline_reason = ? WHERE id = ?', 'Replaced by a proactive refund (INC-2, tracked in SUP-28)', ref.id);
  };

  it('M-1: a queued refund nothing on record stands behind is shown, then held for a person, who can only take it out', async () => {
    await queuedTwice();
    expect((await card()).queueFixes).toEqual({ hold: 0, reduce: 0, unclear: 1 });
    expect(rowsOf().map((r) => r.status)).toEqual(['queued', 'queued']); // reading changes nothing
    expect(await queue()).toMatchObject({ held: 1, reduced: 0 });
    expect(rowsOf()).toEqual([{ incident_key: INC, status: 'held', amount: ref.amount }, { incident_key: 'INC-2', status: 'queued', amount: ref.amount }]);
    expect(audits('cluster-fix-queue')).toMatchObject([{ incidentKey: INC, orderId: L, fix: 'unclear' }]);
    const c = await card();
    expect(c).toMatchObject({ queueFixes: { hold: 0, reduce: 0 }, held: { byHand: 1 } });
    expect(c.byHand).toMatchObject([{ orderId: L, release: null, why: expect.stringContaining('another refund in the queue may already pay it') }]);
    expect(c.byHand[0].why).not.toContain('INC-2');
    const token = c.byHand[0].token;
    await expect(call('settleByHand', { incidentKey: INC, orderId: L, choice: 'release', token })).rejects.toThrow();
    await call('settleByHand', { incidentKey: INC, orderId: L, choice: 'cancel', token });
    expect(rowsOf().map((r) => r.status)).toEqual(['cancelled', 'queued']);
    expect((await card()).queueFixes).toEqual({ hold: 0, reduce: 0 });
  });

  it('M-1: the incident stays listed for it when nothing else is left there', async () => {
    await queuedTwice();
    for (const i of [...issues.values()]) if (i.key === INC || i.key.startsWith('DSP-')) issues.delete(i.key);
    expect(await card()).toMatchObject({ incidentGone: true, queueFixes: { unclear: 1 } });
    await queue();
    expect(rowsOf().map((r) => r.status)).toEqual(['held', 'queued']);
  });

  it('M-1: finishing an interrupted queue run holds it as well', async () => {
    await queuedTwice();
    for (const k of [...store.keys()]) if (k.endsWith(':refundsQueued')) store.delete(k);
    await queue();
    expect(rowsOf().map((r) => r.status)).toEqual(['held', 'queued']);
  });

  /** A second stuck refund on the same order, recorded later. */
  const another = (amount: number) => {
    runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) SELECT 'ch_2', order_id, customer_id, ?, currency, charged_at, 0 FROM charges WHERE id = ?", amount, ref.chargeId);
    runSql("INSERT INTO refunds SELECT 'REF-2', order_id, 'ch_2', ?, currency, 'initiated', requested_at, approved_at, completed_at, NULL, ticket_key FROM refunds WHERE id = ?", amount, ref.id);
    runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES ('INC-1', 'REF-2', NULL)");
  };

  it('M-3: only what the queue does not carry is to be paid by hand', async () => {
    await queue();
    another(1500);
    expect((await card()).notQueued).toEqual([{ orderId: L, amount: '$15.00' }]);
    expect(row()).toMatchObject({ status: 'queued', amount: ref.amount });
  });

  it('M-3: a refund recorded before an interrupted run is finished is cancelled only once the queued one carries it', async () => {
    await queue();
    for (const k of [...store.keys()]) if (k.endsWith(':refundsQueued')) store.delete(k);
    another(1500);
    // The person confirms the new total, and the queued refund is raised to it first (D-43).
    await queue();
    expect(row()).toMatchObject({ status: 'queued', amount: ref.amount + 1500 });
    expect(runSql("SELECT status FROM refunds WHERE id = 'REF-2'")[0]!.status).toBe('voided');
    expect((await card()).notQueued).toEqual([]);
  });

  it('M-3: nor is it cancelled for one on hold, which is never raised', async () => {
    await queue();
    for (const k of [...store.keys()]) if (k.endsWith(':refundsQueued')) store.delete(k);
    runSql("UPDATE refund_queue SET status = 'held' WHERE order_id = ?", L);
    another(1500);
    await queue();
    expect(row()).toMatchObject({ status: 'held', amount: ref.amount });
    expect(runSql("SELECT status FROM refunds WHERE id = 'REF-2'")[0]!.status).toBe('initiated');
    expect((await card()).notQueued).toEqual([{ orderId: L, amount: '$15.00' }]);
  });

  it.each(['REF-2', 'A-2'])('M-3: nor for one the released version queued, which kept no links (%s)', async (id) => {
    await queue();
    for (const k of [...store.keys()]) if (k.endsWith(':refundsQueued')) store.delete(k);
    runSql('DELETE FROM queue_replaces WHERE order_id = ?', L);
    runSql("UPDATE refunds SET status = 'initiated', decline_reason = NULL WHERE id = ?", ref.id);
    another(1500);
    for (const [t, col] of [['refunds', 'id'], ['incident_impacts', 'refund_id']]) runSql(`UPDATE ${t} SET ${col} = ? WHERE ${col} = 'REF-2'`, id);
    await queue();
    // Whichever of the two the queued refund is taken to stand for, the order gets what it is owed, once.
    const still = runSql("SELECT COALESCE(SUM(amount), 0) AS n FROM refunds WHERE order_id = ? AND status = 'initiated'", L)[0]!.n;
    expect(Number(row().amount) + Number(still)).toBe(ref.amount + 1500);
    expect((await card()).notQueued).toEqual([]);
  });
});

describe('settling held refunds', () => {
  /** Queue the refunds, then dispute these orders and end each dispute like this. */
  const held = async (orders: string[], status = 'Won') => {
    await queue();
    for (const o of orders) { await intake(newDispute(o)); issueFor(o).status = status; }
  };
  beforeEach(async () => { await demoSite(['ORD-10001', 'ORD-10002']); });

  it('F2: a cancel by a person that stopped between its writes stays that person\'s decision', async () => {
    await held([L], 'Closed');
    httpHooks.push((r) => (r.path.includes('bulkfetch') ? reply(200, { issues: (r.body as any).issueIdsOrKeys.map((k: string) => issues.get(k)).filter(Boolean).map((i: any) => ({ id: i.id, key: i.key, fields: { summary: i.summary, status: { name: i.status, statusCategory: { key: i.status === 'Closed' ? 'done' : 'new' } } } })) }) : undefined));
    const item = (await card()).byHand.find((b: any) => b.orderId === L);
    failOnce(/UPDATE refund_queue SET status = 'cancelled'/);
    await expect(call('settleByHand', { incidentKey: INC, orderId: L, choice: 'cancel', token: item.token })).rejects.toThrow();
    sqlHooks.length = 0;
    expect((await card()).held).toMatchObject({ credited: 0, lost: 0, person: 1 });
    await settleAll();
    expect(row().status).toBe('cancelled');
    const last = bodies(issueFor(L)).at(-1)!;
    expect(last).toContain('cancelled by a person');
    expect(last).not.toContain('processor');
    expect(audits('cluster-settle-by-hand')).toMatchObject([{ incidentKey: INC, orderId: L, choice: 'cancel' }]);
  });

  it('F3: a stop part way returns what was done, and each refund has its own audit entry and note', async () => {
    await held([L, M]);
    failOnce(/UPDATE refund_queue SET amount/, 2);
    expect(await settle()).toMatchObject({ released: 1, cancelled: 0, stopped: true });
    sqlHooks.length = 0;
    expect(row(L).status).toBe('queued');
    expect(bodies(issueFor(L)).at(-1)).toContain('was released to the payments queue');
    expect(await settleAll()).toMatchObject({ released: 1 });
    expect(audits('cluster-settle-held')).toMatchObject([{ orderId: L, released: 1 }, { orderId: M, released: 1 }]);
    expect(bodies(issueFor(M)).at(-1)).toContain('was released to the payments queue');
  });

  it('F3: the first failure with nothing done is an error', async () => {
    await held([L]);
    failOnce(/UPDATE refund_queue SET amount/);
    await expect(settle()).rejects.toThrow();
    expect(audits('cluster-settle-held')).toEqual([]);
  });

  for (const [what, hook] of [
    ['the audit entry', () => failOnce(/INSERT INTO audit_log/)],
    ['clearing the reminder', () => failOnce(/UPDATE refund_queue SET untold = NULL/)],
  ] as const) {
    it(`F3: a call that dies at ${what} leaves the rest to the next press, written once`, async () => {
      await held([L]);
      hook();
      await settle().catch(() => undefined);
      sqlHooks.length = 0;
      expect(row().status).toBe('queued');
      expect(await card()).toMatchObject({ untold: 1 });
      await settleAll();
      expect((await card()).untold).toBe(0);
      expect(audits('cluster-settle-held')).toHaveLength(1);
      expect(bodies(issueFor(L)).filter((b) => b.includes('was released to the payments queue'))).toHaveLength(1);
      await settleAll();
      expect(audits('cluster-settle-held')).toHaveLength(1);
    });
  }

  it('F3: a note Jira refuses is named, and does not stay behind as unfinished work', async () => {
    await held([L]);
    httpHooks.push((r) => (r.method === 'POST' && r.path.endsWith('/comment') ? reply(403, {}) : undefined));
    expect(await settle()).toMatchObject({ released: 1, notesMissing: [issueFor(L).key] });
    expect((await card()).untold).toBe(0);
  });

  it('SCALE-3: 20 held refunds take several bounded calls under one confirmation', async () => {
    const orders = [L, M, ...world.orders.filter((o) => o.id > 'ORD-10109' && o.id < 'ORD-10128').map((o) => o.id)];
    await held(orders);
    const shown = (await card()).held.won;
    expect(shown).toBe(20);
    const before = requests.length;
    const first = await settle();
    expect(first.released).toBeLessThanOrEqual(6);
    expect(first.remaining).toBe(shown - first.released);
    expect(requests.length - before).toBeLessThan(40);
    expect(await settleAll()).toMatchObject({ released: shown - first.released, cancelled: 0 });
    expect(audits('cluster-settle-held')).toHaveLength(shown);
    for (const o of orders) expect(bodies(issueFor(o)).at(-1)).toContain('was released');
  });

  it('SCALE-3: the confirmation stops covering the rest when one of them changes in between', async () => {
    const orders = [L, M, ...world.orders.filter((o) => o.id > 'ORD-10109' && o.id < 'ORD-10118').map((o) => o.id)];
    await held(orders);
    const first = await settle();
    issueFor(orders.at(-1)!).status = 'Lost';
    await expect(call('settleHeld', { incidentKey: INC, token: first.token })).rejects.toThrow(/changed since you reviewed/);
  });
});

describe('F7: links that Jira did not make', () => {
  beforeEach(async () => { await demoSite(['ORD-10001', 'ORD-10002']); });
  const down = () => httpHooks.push((r) => (r.method === 'POST' && r.path.startsWith('/rest/api/3/issueLink') ? reply(503, {}) : undefined));

  it('the cost bug names its missing links, shows them, and the next call makes them', async () => {
    const file = async () => call('fileCostBug', { incidentKey: INC, token: (await card()).tokens.bug });
    down();
    const first = await file();
    expect(first.unlinked).toEqual(['DEP-1', INC]);
    expect((await card()).actions.costBug.unlinked).toEqual(['DEP-1', INC]);
    httpHooks.length = 0; requests.length = 0;
    expect(await file()).toEqual({ key: first.key });
    expect(links()).toHaveLength(2);
    expect((await card()).actions.costBug.unlinked).toBeUndefined();
    requests.length = 0;
    await file();
    expect(links()).toHaveLength(0);
  });

  it('a brief failure is tried again at once', async () => {
    let n = 0;
    httpHooks.push((r) => (r.method === 'POST' && r.path.startsWith('/rest/api/3/issueLink') && ++n === 1 ? reply(429, {}) : undefined));
    expect(await call('fileCostBug', { incidentKey: INC, token: (await card()).tokens.bug })).not.toHaveProperty('unlinked');
    expect(links()).toHaveLength(3);
  });

  it('the refund tracking item as well', async () => {
    down();
    const first = await queue();
    expect(first.unlinked).toEqual([INC]);
    expect((await card()).actions.refundsQueued.unlinked).toEqual([INC]);
    httpHooks.length = 0; requests.length = 0;
    expect(await call('addLinks', { incidentKey: INC })).not.toHaveProperty('unlinked');
    expect(links()).toHaveLength(1);
    expect((await card()).actions.refundsQueued.unlinked).toBeUndefined();
  });

  it('M-4: adding links changes no refund', async () => {
    down();
    await queue();
    await intake(newDispute(L));
    runSql("UPDATE refund_queue SET status = 'queued' WHERE order_id = ?", L);
    runSql('UPDATE charges SET amount_refunded = amount WHERE order_id = ?', M);
    httpHooks.length = 0;
    const all = () => runSql('SELECT * FROM refund_queue ORDER BY order_id');
    const before = all();
    await call('addLinks', { incidentKey: INC });
    expect(all()).toEqual(before);
    expect((await card()).queueFixes).toEqual({ hold: 1, reduce: 1 });
  });

  it('M-5: every missing link can be made once the incident has no dispute left, and one failure does not stop the others', async () => {
    down();
    await queue();
    await call('fileCostBug', { incidentKey: INC, token: (await card()).tokens.bug });
    await intake(newDispute(L)); issueFor(L).status = 'Won';
    for (const k of [...issues.keys()]) if (k.startsWith('DSP-')) issues.delete(k);
    const left = await card();
    expect(left.disputes).toEqual([]);
    expect(left.actions).toMatchObject({ costBug: { unlinked: ['DEP-1', INC] }, refundsQueued: { unlinked: [INC] } });
    expect((await call('addLinks', { incidentKey: INC })).unlinked).toEqual(['DEP-1', INC]);
    httpHooks.length = 0; requests.length = 0;
    failOnce(/INSERT IGNORE INTO action_claims/);
    await expect(call('addLinks', { incidentKey: INC })).rejects.toThrow();
    sqlHooks.length = 0;
    expect(links().length).toBeGreaterThan(0);
    await call('addLinks', { incidentKey: INC });
    const { actions } = await card();
    expect([actions.costBug.unlinked, actions.refundsQueued.unlinked]).toEqual([undefined, undefined]);
  });

  it('M-4: adding links needs someone who can see every dispute', async () => {
    down();
    await queue();
    hidden.add(issueFor('ORD-10001').key);
    requests.length = 0;
    await expect(call('addLinks', { incidentKey: INC })).rejects.toThrow(/do not have access/);
    expect(links()).toHaveLength(0);
  });

  it('a link to a work item that was deleted is given up, not asked for for ever', async () => {
    down();
    const { key } = await call('fileCostBug', { incidentKey: INC, token: (await card()).tokens.bug });
    issues.delete(key);
    httpHooks.length = 0;
    httpHooks.push((r) => (r.method === 'POST' && r.path.startsWith('/rest/api/3/issueLink') ? reply(404, {}) : undefined));
    expect(await call('fileCostBug', { incidentKey: INC, token: null })).not.toHaveProperty('unlinked');
  });
});

describe('what the page may ask for', () => {
  const dsp = () => [...issues.values()].filter((i) => i.key.startsWith('DSP-')).sort((a, b) => Number(a.key.slice(4)) - Number(b.key.slice(4)));

  it('SCALE-2: disputes already submitted are neither sent nor checked, so the ones behind them are reached', async () => {
    await bulkSite(60);
    const before = await card();
    const list = before.plan.accept.map(({ issueKey, token }: any) => ({ issueKey, token }));
    for (const i of dsp().slice(0, 55)) i.status = 'Submitted';
    expect((await card()).plan.accept).toHaveLength(5);
    let sql = 0;
    sqlHooks.push(() => { sql += 1; });
    requests.length = 0;
    const step = await call('acceptStep', { incidentKey: INC, reviewed: list });
    expect(step.accepted).toHaveLength(5);
    expect(step.skipped).toHaveLength(55);
    expect(step.skipped[0].why).toMatch(/submitted to the network/);
    expect(step.skipped[0].why).not.toContain('changed since');
    expect(step.remaining).toBe(0);
    expect(sql).toBeLessThan(150);
    expect(requests.length).toBeLessThan(60);
  });

  it('SCALE-2: a step is bounded by the disputes it looks at, not the ones it accepts', async () => {
    await bulkSite(30);
    const list = (await card()).plan.accept.map(({ issueKey, token }: any) => ({ issueKey, token }));
    httpHooks.push((r) => (r.method === 'POST' && r.path.endsWith('/transitions') ? reply(400, {}) : undefined));
    requests.length = 0;
    const step = await call('acceptStep', { incidentKey: INC, reviewed: list });
    expect(step.skipped).toHaveLength(6);
    expect(step.remaining).toBe(24);
    expect(requests.length).toBeLessThan(50);
  });

  it('SCALE-2: refunds still owed on disputes accepted in Jira are cancelled a few at a time, to the end', async () => {
    await bulkSite(20);
    for (const i of dsp()) i.status = 'Accepted';
    const c = await card();
    let remaining = 1; let calls = 0; let repaired = 0;
    for (; remaining > 0 && calls < 20; calls += 1) {
      const step = await call('acceptStep', { incidentKey: INC, reviewed: c.repairs.map((issueKey: string) => ({ issueKey, token: '' })) });
      expect(step.repaired).toBeLessThanOrEqual(6);
      remaining = step.remaining; repaired += step.repaired;
    }
    expect({ remaining, repaired, calls }).toEqual({ remaining: 0, repaired: 20, calls: 4 });
  });

  it('SCALE-5: charges taken twice are read in batches, by the same rule as one at a time', async () => {
    await demoSite(['ORD-10265']);
    const tpl = issueFor('ORD-10265');
    const record = JSON.stringify(store.get(`record:${tpl.id}`));
    const of = (table: string) => runSql(`SELECT * FROM ${table} WHERE order_id = 'ORD-10265'`);
    const order = runSql("SELECT * FROM orders WHERE id = 'ORD-10265'")[0]!;
    const charges = of('charges'); const ledger = of('disputes')[0]!;
    const ids = ['ORD-10265', String(order.customer_id), String(ledger.external_id), ...charges.map((c) => String(c.id))];
    const impacts = runSql(`SELECT incident_key, refund_id, charge_id FROM incident_impacts WHERE charge_id IN (${charges.map(() => '?').join(',')})`, ...charges.map((c) => c.id));
    const insert = (t: string, r: Record<string, unknown>) => runSql(`INSERT INTO ${t} (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`, ...Object.values(r));
    for (let n = 1; n < 60; n++) {
      const swap = (v: unknown) => (typeof v === 'string' ? ids.reduce((s, id) => s.replaceAll(id, `${id}x${n}`), v) : v);
      const copy = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, swap(v)]));
      insert('orders', copy(order)); for (const c of charges) insert('charges', copy(c)); for (const i of impacts) insert('incident_impacts', copy(i));
      const issue = addIssue('DSP', { status: 'Collecting evidence' });
      insert('disputes', { ...copy(ledger), issue_key: issue.key });
      store.set(`record:${issue.id}`, JSON.parse(swap(record) as string));
    }
    let sql = 0;
    sqlHooks.push(() => { sql += 1; });
    expect((await card('INC-3')).openToAccept).toBe(60);
    expect(sql).toBeLessThan(40);
  });

  it('SCALE-5: exactly the charges the single read finds', async () => {
    await demoSite(['ORD-10265']);
    const c = runSql("SELECT * FROM charges WHERE order_id = 'ORD-10265' ORDER BY id LIMIT 1")[0]!;
    const at = Date.parse(`${String(c.charged_at).replace(' ', 'T')}Z`);
    const day = 86_400_000;
    const add = (id: string, o: Record<string, unknown>) => {
      const r = { ...c, id, order_id: `ORD-${id}`, ...o } as Record<string, unknown>;
      runSql(`INSERT INTO charges (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`, ...Object.values(r));
    };
    const time = (ms: number) => new Date(ms).toISOString().slice(0, 23).replace('T', ' ');
    add('in', { charged_at: time(at + 7 * day) }); add('out', { charged_at: time(at + 7 * day + 1) });
    add('early', { charged_at: time(at - 7 * day) }); add('tooearly', { charged_at: time(at - 7 * day - 1) });
    add('other', { customer_id: 'cus_other' }); add('amount', { amount: Number(c.amount) + 1 }); add('eur', { currency: 'EUR' });
    add('sameorder', { order_id: c.order_id, amount: 5, customer_id: 'cus_other', charged_at: time(at + 90 * day) });
    const ids = runSql('SELECT id FROM charges').map((r) => String(r.id));
    const all = await chargesLikeAll(ids);
    const rows = new Map(runSql('SELECT * FROM charges').map((r) => [String(r.id), r]));
    for (const id of ids) {
      const r = rows.get(id)!;
      const single = await getChargesFor({ id: String(r.order_id), customerId: String(r.customer_id) }, Number(r.amount), `${String(r.charged_at).replace(' ', 'T')}Z`);
      expect(all.get(id)!.map((x) => x.id), id).toEqual(single.map((x) => x.id));
    }
    expect((await chargesLike(String(c.id))).map((x) => x.id).sort()).toEqual([...new Set([...charges(c), 'early', 'eur', 'in', 'sameorder'])].sort());
    expect(await chargesLike('ch_unknown')).toEqual([]);
  });
  const charges = (c: Record<string, unknown>) => runSql("SELECT id FROM charges WHERE order_id = ? AND id LIKE 'ch_%'", c.order_id).map((r) => String(r.id));

  it('SCALE-7: a deleted work item is asked for singly until a confirmed action remembers it, and again when it is back', async () => {
    await bulkSite(30);
    const gone = dsp().slice(5);
    for (const i of gone) issues.delete(i.key);
    const singles = async () => { requests.length = 0; await card(); return requests.filter((r) => r.method === 'GET' && /\/issue\/DSP-\d+\?/.test(r.path)).length; };
    expect(await singles()).toBe(25);
    expect(await singles()).toBe(25); // a page load may only read (D-06), so it remembers nothing
    await queue();
    expect(await singles()).toBe(0);
    // The bulk read still asks for it, so one that is back is seen at once, and the next action forgets it was gone.
    issues.set(gone[0]!.key, gone[0]!);
    expect((await card()).disputes).toHaveLength(6);
    await queue();
    expect(runSql('SELECT COUNT(*) AS n FROM disputes WHERE missing_since IS NOT NULL')[0]!.n).toBe(24);
    // Asked again singly after a while: Jira also says "not found" while the app has lost access.
    runSql("UPDATE disputes SET missing_since = '2026-01-01 00:00:00.000' WHERE missing_since IS NOT NULL");
    expect(await singles()).toBe(24);
  });
});

describe('what the page may say', () => {
  it('A1: no reason names another dispute', async () => {
    await demoSite(['ORD-10265']);
    const other = String(runSql('SELECT id FROM charges WHERE order_id = ? AND id <> ?', 'ORD-10265', disputeFor('ORD-10265').chargeId)[0]!.id);
    await intake({ ...disputeFor('ORD-10265'), externalId: 'dp_second', chargeId: other });
    const before = await card('INC-3');
    const offered = before.plan.accept[0].issueKey as string;
    const blocked = before.plan.review[0].issueKey as string;
    hidden.add(offered);
    const c = await card('INC-3');
    expect(c.plan.review).toMatchObject([{ issueKey: blocked, why: expect.stringContaining('only one of the two charges is owed back') }]);
    expect(JSON.stringify(c)).not.toContain(offered);
    const step = await call('acceptStep', { incidentKey: 'INC-3', reviewed: [{ issueKey: blocked, token: 'old' }] });
    expect(JSON.stringify(step)).not.toContain(offered);
  });

  describe('visibility', () => {
    beforeEach(async () => { await demoSite(['ORD-10001', 'ORD-10002', 'ORD-10003']); });

    it('A5: someone who sees nothing of an incident is told nothing of it; one who sees the incident keeps the card', async () => {
      for (const k of issues.keys()) hidden.add(k);
      expect((await call('getView')).clusters).toEqual([]);
      hidden.delete(INC);
      expect((await call('getView')).clusters).toHaveLength(1);
      hidden.add(INC); hidden.delete(issueFor('ORD-10001').key);
      expect((await call('getView')).clusters).toHaveLength(1);
    });

    it('A5: refunds left on a deleted incident with no dispute left stay listed', async () => {
      await queue();
      await intake(newDispute(L)); issueFor(L).status = 'Won';
      for (const i of [...issues.values()]) if (i.key === INC || i.key.startsWith('DSP-')) issues.delete(i.key);
      expect((await call('getView')).clusters).toMatchObject([{ incidentGone: true, held: { byHand: 1 } }]);
    });

    it('PAGES-4: when Jira cannot check, the page and the agent say that, not that access is missing', async () => {
      httpHooks.push((r) => (r.as === 'user' && /bulkfetch/.test(r.path) ? reply(503, 'down') : undefined));
      await expect(call('getView')).rejects.toThrow(/could not check which disputes you can see.*Try again/);
      const answer: any = await findRelatedDisputes({ issueKey: issueFor('ORD-10001').key });
      expect(answer.error).toMatch(/could not check which disputes you can see/);
      expect(JSON.stringify(answer)).not.toMatch(/do not have access|hiddenFromYou/);
    });
  });

  it('PAGES-5: the figures to confirm are the refunds that will be queued', async () => {
    await demoSite(['ORD-10001', 'ORD-10002', 'ORD-10003']);
    runSql('UPDATE orders SET customer_id = ? WHERE id = ?', world.orders.find((o) => o.id === 'ORD-10110')!.customerId, 'ORD-10111');
    runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) SELECT 'ch_eur', order_id, customer_id, 5000, 'EUR', charged_at, 0 FROM charges WHERE order_id = 'ORD-10110' LIMIT 1");
    runSql("INSERT INTO refunds SELECT 'REF-EUR', order_id, 'ch_eur', 5000, 'EUR', status, requested_at, approved_at, completed_at, decline_reason, ticket_key FROM refunds WHERE order_id = 'ORD-10110' LIMIT 1");
    runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES ('INC-1', 'REF-EUR', NULL)");
    const c = await card();
    expect(c.toQueue).toMatchObject({ refunds: 247, customers: 246 });
    expect(c.toQueue.total).not.toContain('€');
    await queue();
    const [total] = runSql('SELECT COUNT(*) AS n, SUM(amount) AS cents FROM refund_queue');
    expect(total!.n).toBe(247);
    expect(c.toQueue.total.replace(/[$,]/g, '')).toBe((Number(total!.cents) / 100).toFixed(2));
    const tracking = [...issues.values()].find((i) => i.labels.includes('proactive-refund'))!;
    expect(tracking.summary).toBe(`Proactive refunds for INC-1: 247 refunds for 246 customers, ${c.toQueue.total} at review`);
    expect(JSON.stringify(tracking.description)).toContain('246 customers were affected');
  });
});
