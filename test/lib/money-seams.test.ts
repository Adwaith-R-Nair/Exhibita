// Ways the parts of the refund flow disagreed with each other: what one step counted as owed, another had already
// paid, cancelled or lost sight of. The random stories in money-model.test.ts cover the same ground; these say
// what each defect was.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { INCIDENT_PROPERTY } from '../../src/lib/collect-input';
import { readStoredRecord } from '../../src/lib/records';
import { systemicHandler } from '../../src/resolvers/systemic';
import { demoSite, intake, newDispute, world } from '../support/demo-site';
import { addIssue, hidden, invoke, issues, runSql, sqlHooks } from '../support/forge';

interface Card {
  cluster: { incidentKey: string };
  plan: { accept: { issueKey: string; token: string }[] };
  tokens: { refunds: string; held: string };
  held: { won: number };
  byHand: { orderId: string; release: string | null; token: string }[];
  notQueued: { orderId: string }[];
  repairs: string[];
  blast: { customersNotYetDisputed: number | null };
}

const ORDER = 'ORD-10039'; // affected by INC-1, not disputed yet
const R = world.refunds.find((r) => r.orderId === ORDER)!;
const HALF = R.amount / 2;
const TWICE = 'ORD-10265'; // charged twice
const [ONE, OTHER] = world.charges.filter((c) => c.orderId === TWICE) as [(typeof world.charges)[number], (typeof world.charges)[number]];
const chargedTwice = { reasonCode: 'visa-12.6.1', processorReason: 'duplicate', networkReasonCode: '12.6.1' } as const;

const call = async <T>(fn: string, payload: unknown = {}): Promise<T> => {
  const r = (await invoke(systemicHandler, fn, payload)) as { __exhibitaError?: string } | null;
  if (r?.__exhibitaError) throw new Error(r.__exhibitaError);
  return r as T;
};
const card = async (incident = 'INC-1') => (await call<{ clusters: Card[] }>('getView')).clusters.find((c) => c.cluster.incidentKey === incident);
const queue = async (incident = 'INC-1') => call('queueRefunds', { incidentKey: incident, token: (await card(incident))!.tokens.refunds });
const settle = async (incident = 'INC-1') => call('settleHeld', { incidentKey: incident, token: (await card(incident))!.tokens.held });
const accept = async (incident = 'INC-1') => {
  const c = (await card(incident))!;
  return call('acceptStep', { incidentKey: incident, reviewed: [...c.plan.accept.map(({ issueKey, token }) => ({ issueKey, token })), ...c.repairs.map((issueKey) => ({ issueKey, token: '' }))] });
};
const itemOf = (id: string) => issues.get(String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', id)[0]!.issue_key))!;
const queued = (orderId: string) => runSql('SELECT amount, status FROM refund_queue WHERE order_id = ?', orderId);
const statusOf = (refundId: string) => runSql('SELECT status FROM refunds WHERE id = ?', refundId)[0]!.status;
const agree = (id: string, orderId: string, chargeId: string, amount: number, incident: string) => {
  runSql(
    "INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at, completed_at) VALUES (?, ?, ?, ?, 'USD', 'completed', '2026-12-01 00:00:00.000', '2026-12-01 00:00:00.000', '2026-12-01 00:00:00.000')",
    id, orderId, chargeId, amount,
  );
  runSql('INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES (?, ?, NULL)', incident, id);
};
/** A second incident that dropped refunds as well. */
const secondIncident = () => {
  const i = addIssue('INC', { summary: 'A second refund incident' });
  i.properties[INCIDENT_PROPERTY] = structuredClone(issues.get('INC-1')!.properties[INCIDENT_PROPERTY]);
  return i.key;
};

beforeEach(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  await demoSite(['ORD-10001', 'ORD-10002']);
});

describe('a payment taken twice, with the refund of one half queued', () => {
  beforeEach(async () => {
    agree('REF-D', TWICE, OTHER.id, OTHER.amount, 'INC-1');
    await queue();
    await intake(newDispute(TWICE, 'dp_half', { chargeId: ONE.id, ...chargedTwice }));
    expect(queued(TWICE)).toEqual([{ amount: OTHER.amount, status: 'held' }]);
  });

  it.each(['accepted in bulk', 'lost'])('is not paid again once a dispute on the other half is %s', async (how) => {
    if (how === 'lost') itemOf('dp_half').status = 'Lost';
    else await accept();
    expect(['Accepted', 'Lost']).toContain(itemOf('dp_half').status);
    await settle();
    expect((await card())!.byHand.filter((b) => b.orderId === TWICE && b.release !== null)).toEqual([]);
    expect(queued(TWICE)).toEqual([{ amount: OTHER.amount, status: 'cancelled' }]);
  });

  it('is released when that dispute is won', async () => {
    itemOf('dp_half').status = 'Won';
    expect((await card())!.held.won).toBe(1);
    await settle();
    expect(queued(TWICE)).toEqual([{ amount: OTHER.amount, status: 'queued' }]);
  });
});

it('a queue run that stopped is finished at the amount confirmed the second time, not the first', async () => {
  runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, R.id);
  sqlHooks.push((sql) => { if (/UPDATE refunds SET status = 'voided'/.test(sql)) throw new Error('database down'); });
  await queue().catch(() => undefined);
  sqlHooks.length = 0;
  agree('REF-LATE', ORDER, R.chargeId, HALF, 'INC-1');
  await queue();
  const [cancelled] = runSql("SELECT SUM(amount) AS n FROM refunds WHERE order_id = ? AND status = 'voided'", ORDER);
  expect({ queued: queued(ORDER), cancelled: cancelled!.n }).toEqual({ queued: [{ amount: R.amount, status: 'queued' }], cancelled: R.amount });
});

it.each([false, true])('paying one incident\'s queued refund leaves the other incident\'s refund visible (paid: %s)', async (paid) => {
  runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, R.id);
  const other = secondIncident();
  for (const o of ['ORD-10004', 'ORD-10005']) {
    runSql('UPDATE incident_impacts SET incident_key = ? WHERE refund_id = ?', other, world.refunds.find((x) => x.orderId === o)!.id);
    await intake(newDispute(o));
  }
  agree('REF-B', ORDER, R.chargeId, HALF, other);
  await queue();
  if (paid) runSql('UPDATE charges SET amount_refunded = ? WHERE id = ?', HALF, R.chargeId);
  const c = (await card(other))!;
  // Offered for the queue, or listed for a person: either way somebody sees that it is still owed.
  expect((c.blast.customersNotYetDisputed ?? 0) + c.notQueued.length).toBeGreaterThan(0);
});

it('a refund still owed after a won dispute can be paid, though nothing was queued before the dispute', async () => {
  await intake(newDispute(ORDER, 'dp_won'));
  itemOf('dp_won').status = 'Won';
  await queue();
  await settle();
  expect(queued(ORDER)).toEqual([{ amount: R.amount, status: 'queued' }]);
});

it.each(['Accepted', 'Lost'])('a refund left open by a dispute that ended %s in Jira is shown and cancelled, even when it is the incident\'s only dispute', async (status) => {
  const other = secondIncident();
  runSql('UPDATE incident_impacts SET incident_key = ? WHERE refund_id = ?', other, R.id);
  await intake(newDispute(ORDER, 'dp_hand'));
  itemOf('dp_hand').status = status;
  expect((await card(other))?.repairs).toEqual([itemOf('dp_hand').key]);
  await accept(other);
  expect(statusOf(R.id)).toBe('voided');
});

it('an open dispute keeps its order out of the refunds to queue', async () => {
  await intake(newDispute(ORDER, 'dp_won'));
  await intake(newDispute(ORDER, 'dp_open'));
  itemOf('dp_won').status = 'Won';
  await queue();
  expect(queued(ORDER)).toEqual([]);
});

it('a dispute over a missing credit on one half, lost, cancels the open refund of the other half', async () => {
  agree('REF-D', TWICE, OTHER.id, OTHER.amount, 'INC-1');
  await intake(newDispute(TWICE, 'dp_half', { chargeId: ONE.id }));
  itemOf('dp_half').status = 'Lost';
  expect((await card('INC-3'))?.repairs).toEqual([itemOf('dp_half').key]);
  await accept('INC-3');
  expect(statusOf('REF-D')).toBe('voided');
  expect(runSql("SELECT decline_reason AS r FROM refunds WHERE id = 'REF-D'")[0]!.r).toContain('losing the chargeback');
  expect(JSON.stringify(itemOf('dp_half').comments)).toContain('This dispute was lost, which already returns the money');
});

it('a dispute over the goods on one half, lost, leaves the open refund of the other half alone', async () => {
  agree('REF-D', TWICE, OTHER.id, OTHER.amount, 'INC-1');
  await intake(newDispute(TWICE, 'dp_half', { chargeId: ONE.id, reasonCode: 'visa-13.1', processorReason: 'product_not_received', networkReasonCode: '13.1' }));
  itemOf('dp_half').status = 'Lost';
  expect((await card('INC-3'))?.repairs ?? []).toEqual([]);
  expect(statusOf('REF-D')).toBe('completed');
});

describe('a queue run that stopped, when another refund became owed since', () => {
  const stopAt = (pattern: RegExp) => { sqlHooks.push((sql) => { if (pattern.test(sql)) throw new Error('database down'); }); };
  const go = async () => { await queue().catch(() => undefined); sqlHooks.length = 0; };
  const open = () => Number(runSql("SELECT COALESCE(SUM(amount), 0) AS n FROM refunds WHERE order_id = ? AND status <> 'voided'", ORDER)[0]!.n);
  beforeEach(async () => {
    runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, R.id);
    stopAt(/UPDATE refunds SET status = 'voided'/);
    await go();
    agree('REF-LATE', ORDER, R.chargeId, HALF, 'INC-1');
  });

  it.each([/UPDATE refund_queue SET amount/, /INSERT IGNORE INTO queue_replaces/, /INSERT IGNORE INTO refund_queue/, /UPDATE refunds SET status = 'voided'/])('loses nothing when the second run stops at %s', async (at) => {
    stopAt(at);
    await go();
    // Whatever runs next must never cancel a refund the queued one does not pay for.
    await settle().catch(() => undefined);
    expect(Number(queued(ORDER)[0]!.amount) + open()).toBeGreaterThanOrEqual(R.amount);
    await queue();
    expect([queued(ORDER), open()]).toEqual([[{ amount: R.amount, status: 'queued' }], 0]);
  });

  it.each(['held', 'cancelled', 'released'])('leaves a refund that is %s as it is, and lists the new one for a person', async (state) => {
    if (state === 'released') runSql("INSERT INTO dispute_settlements (dispute_id, item, order_id, amount, currency, settled_at) VALUES ('dp_x', ?, ?, 0, 'USD', '2026-12-01 00:00:00.000')", `released:INC-1:${ORDER}`, ORDER);
    else runSql('UPDATE refund_queue SET status = ? WHERE order_id = ?', state, ORDER);
    await queue();
    expect(queued(ORDER)).toEqual([{ amount: HALF, status: state === 'released' ? 'queued' : state }]);
    expect(statusOf('REF-LATE')).toBe('completed');
    expect((await card())!.notQueued).toEqual([{ orderId: ORDER, amount: '$44.50' }]);
  });
});

describe('two refunds on one charge, one of them queued, after the processor refunded half', () => {
  let other: string;
  beforeEach(async () => {
    runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, R.id);
    other = secondIncident();
    for (const o of ['ORD-10004', 'ORD-10005']) {
      runSql('UPDATE incident_impacts SET incident_key = ? WHERE refund_id = ?', other, world.refunds.find((x) => x.orderId === o)!.id);
      await intake(newDispute(o));
    }
    agree('REF-B', ORDER, R.chargeId, HALF, other);
    await queue();
    runSql('UPDATE charges SET amount_refunded = ? WHERE id = ?', HALF, R.chargeId);
  });
  const listed = async (incident: string) => (await card(incident))!.notQueued as { orderId: string; amount?: string; why?: string }[];

  it('lists the order on both incidents with the reason, and nothing can pay it until a person decides', async () => {
    for (const i of ['INC-1', other]) expect(await listed(i)).toEqual([{ orderId: ORDER, amount: '$44.50', why: expect.stringContaining('do not show which refund') }]);
    await queue(other);
    await queue();
    // 44.50 is left, and the refund that was not queued can still be sent: the queued one must not be payable as well.
    expect(queued(ORDER)).toEqual([{ amount: HALF, status: 'held' }]);
    expect((await card())!.byHand).toMatchObject([{ orderId: ORDER, release: null, most: '$44.50' }]);
    expect(statusOf('REF-B')).toBe('completed');
  });

  it('is clear again once the processor refunded both', async () => {
    runSql('UPDATE charges SET amount_refunded = ? WHERE id = ?', R.amount, R.chargeId);
    for (const i of ['INC-1', other]) expect(await listed(i)).toEqual([]);
    await queue();
    expect(queued(ORDER)).toEqual([{ amount: HALF, status: 'cancelled' }]);
  });

  it('gives the evidence of a dispute the same answer as the page', async () => {
    await intake(newDispute(ORDER, 'dp_b', { amount: HALF as never }));
    const { evidence } = (await readStoredRecord(itemOf('dp_b').id))!;
    expect(evidence.filter((e) => e.type === 'processor-refund' && e.meta?.refundId === 'REF-B').map((e) => e.state)).toEqual(['settlement-unclear']);
    expect(evidence.filter((e) => e.type === 'incident' && e.source.key === other).map((e) => e.state)).toEqual(['caused-partial-refund']);
  });

  it('leaves the queued one to a person when the dispute is won, and cancels both when it is lost', async () => {
    await intake(newDispute(ORDER, 'dp_b', { amount: HALF as never }));
    itemOf('dp_b').status = 'Won';
    expect((await card())!.byHand).toMatchObject([{ orderId: ORDER, release: null }]);
    itemOf('dp_b').status = 'Lost';
    await settle();
    expect(queued(ORDER)).toEqual([{ amount: HALF, status: 'cancelled' }]);
    await accept(other);
    expect(statusOf('REF-B')).toBe('voided');
  });
});

it('a retry loses nothing when the first refund became unclear and another is owed on a second charge', async () => {
  const second = world.charges.find((c) => c.orderId !== ORDER && c.id !== R.chargeId)!;
  runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, R.id);
  sqlHooks.push((sql) => { if (/UPDATE refunds SET status = 'voided'/.test(sql)) throw new Error('database down'); });
  await queue().catch(() => undefined);
  sqlHooks.length = 0;
  agree('REF-OTHER', ORDER, R.chargeId, HALF, 'INC-9');
  runSql('UPDATE charges SET amount_refunded = ? WHERE id = ?', HALF, R.chargeId);
  agree('REF-LATE', ORDER, second.id, HALF, 'INC-1');
  await queue();
  // The queued refund was for the first one only, so it must not take the place of the new one.
  expect(queued(ORDER)).toEqual([{ amount: HALF, status: 'held' }]);
  expect(statusOf('REF-LATE')).toBe('completed');
  const { notQueued, byHand } = (await card())!;
  expect(notQueued).toEqual([{ orderId: ORDER, amount: '$44.50' }]);
  expect(byHand).toMatchObject([{ orderId: ORDER, release: null, most: '$44.50', why: expect.stringContaining('do not show which refund') }]);
});

describe('the most that can still be owed, when a credit may have paid one refund or another', () => {
  const second = () => {
    const charge = { ...world.charges.find((c) => c.id === R.chargeId)!, id: 'ch_2' };
    runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) VALUES ('ch_2', ?, ?, ?, 'USD', '2026-11-01 00:00:00.000', 0)", ORDER, charge.customerId, charge.amount + 700);
  };
  const credit = (amount: number, chargeId: string = R.chargeId) => runSql('UPDATE charges SET amount_refunded = ? WHERE id = ?', amount, chargeId);
  beforeEach(() => void runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, R.id));

  it('is all a person can still owe on the queued one, which goes on hold', async () => {
    agree('REF-B', ORDER, R.chargeId, 1000, secondIncident());
    await queue();
    credit(HALF);
    expect((await card())!.notQueued).toMatchObject([{ orderId: ORDER, amount: '$10.00' }]);
    await queue();
    expect(queued(ORDER)).toEqual([{ amount: HALF, status: 'held' }]);
    // On hold it can only be cancelled: releasing this one and the other would pay the same money twice.
    await intake(newDispute(ORDER, 'dp_won'));
    itemOf('dp_won').status = 'Won';
    expect((await card())!.byHand).toMatchObject([{ orderId: ORDER, release: null, most: '$10.00' }]);
  });

  it('leaves out what was surely paid on another charge', async () => {
    second();
    agree('REF-A2', ORDER, 'ch_2', HALF, 'INC-1');
    agree('REF-B', ORDER, R.chargeId, HALF, secondIncident());
    await queue();
    credit(HALF);
    credit(HALF, 'ch_2');
    await queue();
    expect(queued(ORDER)).toEqual([{ amount: R.amount, status: 'held' }]);
    expect((await card())!.byHand).toMatchObject([{ orderId: ORDER, release: null, most: '$44.50' }]);
  });

  it('is not raised by a refund that was only asked for', async () => {
    await queue();
    credit(HALF);
    runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at) VALUES ('REF-ASK', ?, ?, ?, 'USD', 'requested', '2026-12-17 00:00:00.000')", ORDER, R.chargeId, HALF);
    expect((await card())!.notQueued).toEqual([]);
    await queue();
    expect(queued(ORDER)).toEqual([{ amount: HALF, status: 'cancelled' }]);
  });

  it.each([HALF, R.amount])('a queued refund already paid never takes the place of a new one for %i', async (amount) => {
    second();
    sqlHooks.push((sql) => { if (/UPDATE refunds SET status = 'voided'/.test(sql)) throw new Error('database down'); });
    await queue().catch(() => undefined);
    sqlHooks.length = 0;
    credit(HALF);
    agree('REF-LATE', ORDER, 'ch_2', amount, 'INC-1');
    await queue();
    expect([queued(ORDER), statusOf('REF-LATE')]).toEqual([[{ amount: HALF, status: 'cancelled' }], 'completed']);
    expect((await card())!.notQueued).toEqual([{ orderId: ORDER, amount: amount === HALF ? '$44.50' : '$89.00' }]);
  });

  it('counts a refund a lost dispute settled through its queued one as settled', async () => {
    await queue();
    await intake(newDispute(ORDER, 'dp_1', { amount: HALF as never }));
    itemOf('dp_1').status = 'Lost';
    await settle();
    expect(queued(ORDER)).toEqual([{ amount: HALF, status: 'cancelled' }]);
    agree('REF-B', ORDER, R.chargeId, HALF, secondIncident());
    credit(HALF);
    await intake(newDispute(ORDER, 'dp_2', { amount: HALF as never }));
    const { evidence } = (await readStoredRecord(itemOf('dp_2').id))!;
    expect(evidence.filter((e) => e.type === 'processor-refund').map((e) => [e.state, e.meta?.refundId])).toEqual([['settled', 'REF-B']]);
  });
});

describe('a refund still open after its dispute returned money', () => {
  it.each(['Lost', 'Accepted'])('is offered for cancelling when it was agreed after the evidence was collected (%s)', async (status) => {
    const other = secondIncident();
    runSql('DELETE FROM incident_impacts WHERE refund_id = ?', R.id);
    runSql('DELETE FROM refunds WHERE id = ?', R.id);
    await intake(newDispute(ORDER, 'dp_1'));
    agree('REF-N', ORDER, R.chargeId, R.amount, other);
    itemOf('dp_1').status = status;
    expect((await card(other))?.repairs).toEqual([itemOf('dp_1').key]);
    await accept(other);
    expect(statusOf('REF-N')).toBe('voided');
    expect(await card(other)).toBeUndefined();
  });

  it.each(['Lost', 'Accepted'])('is offered when it is of the other half of a payment taken twice (%s)', async (status) => {
    await intake(newDispute(TWICE, 'dp_half', { chargeId: ONE.id, ...chargedTwice }));
    agree('REF-D', TWICE, OTHER.id, OTHER.amount, 'INC-1');
    itemOf('dp_half').status = status;
    expect((await card())!.repairs).toEqual([itemOf('dp_half').key]);
    await accept();
    expect(statusOf('REF-D')).toBe('voided');
  });

  it('is cancelled by the same step when the incident was deleted', async () => {
    const other = secondIncident();
    runSql('UPDATE incident_impacts SET incident_key = ? WHERE refund_id = ?', other, R.id);
    await intake(newDispute(ORDER, 'dp_1'));
    itemOf('dp_1').status = 'Lost';
    issues.delete(other);
    expect((await card(other))!.repairs).toEqual([itemOf('dp_1').key]);
    await accept(other);
    expect(statusOf(R.id)).toBe('voided');
    expect(await card(other)).toBeUndefined();
  });

  it.each(['Lost', 'Accepted'])('is listed with what is left of it when the dispute covered only part (%s)', async (status) => {
    const other = secondIncident();
    runSql('UPDATE incident_impacts SET incident_key = ? WHERE refund_id = ?', other, R.id);
    await intake(newDispute(ORDER, 'dp_1', { amount: HALF as never }));
    expect(await card(other)).toBeUndefined();
    itemOf('dp_1').status = status;
    expect(await card(other)).toMatchObject({ repairs: [], notQueued: [{ orderId: ORDER, amount: '$44.50', why: expect.stringContaining('only part of it') }] });
    // Once the rest is paid, the dispute covers what the records still show as owed.
    runSql('UPDATE charges SET amount_refunded = ? WHERE id = ?', HALF, R.chargeId);
    await accept(other);
    expect(statusOf(R.id)).toBe('voided');
    expect(await card(other)).toBeUndefined();
  });

  it('is not shown to someone who cannot see that dispute', async () => {
    const other = secondIncident();
    runSql('UPDATE incident_impacts SET incident_key = ? WHERE refund_id = ?', other, R.id);
    await intake(newDispute(ORDER, 'dp_1', { amount: HALF as never }));
    itemOf('dp_1').status = 'Lost';
    hidden.add(itemOf('dp_1').key);
    expect(await card(other)).toMatchObject({ totalsWithheld: true, repairs: [], notQueued: [] });
  });

  it('is listed when nothing says how the dispute ended', async () => {
    await intake(newDispute(ORDER, 'dp_1'));
    issues.delete(itemOf('dp_1').key);
    expect((await card())!.notQueued).toMatchObject([{ orderId: ORDER, amount: '$89.00', why: expect.stringContaining('without saying') }]);
  });
});
