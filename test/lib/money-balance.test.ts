// One balance per charge: what was agreed on it, less what the processor returned and what disputes and people
// settled. Cancelling, queueing, holding or lowering a refund must not change what is left, everything payable must
// fit in it, and what nothing will pay must be named for a person. The random stories in money-sites.test.ts cover
// the same ground; these say what each defect was.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { accountNow } from '../../src/lib/systemic';
import { itemsOf, leftOn } from '../../src/core/account';
import { collectAndSave } from '../../src/lib/collect';
import { readStoredRecord } from '../../src/lib/records';
import { orderAccounts } from '../../src/lib/store';
import { demoSite, intake, newDispute, world } from '../support/demo-site';
import { httpHooks, issues, kvHooks, runSql, sqlHooks, store } from '../support/forge';
import { call, cardOf, secondIncident, type Card } from '../support/money';

const ORDER = 'ORD-10039'; // affected by INC-1, not disputed yet, $89.00
const R = world.refunds.find((r) => r.orderId === ORDER)!;
const INC = 'INC-1';
let two: string;

const card = async (incident = INC): Promise<Card> => (await cardOf(incident))!;
const queue = async (incident = INC) => call('queueRefunds', { incidentKey: incident, token: (await card(incident)).tokens.refunds });
const settle = async (incident = INC) => call('settleHeld', { incidentKey: incident, token: (await card(incident)).tokens.held });
const accept = async (incident = INC) => {
  const c = await card(incident);
  const reviewed = [...c.plan.accept.map(({ issueKey, token }) => ({ issueKey, token })), ...c.repairs.map((issueKey) => ({ issueKey, token: '' }))];
  return reviewed.length > 0 ? call('acceptStep', { incidentKey: incident, reviewed }) : null;
};
const byHand = async (choice: 'release' | 'cancel', incident = INC) => call('settleByHand', { incidentKey: incident, orderId: ORDER, choice, token: (await card(incident)).byHand.find((b) => b.orderId === ORDER)!.token });

const rows = (orderId = ORDER) => runSql('SELECT incident_key AS incident, amount, status FROM refund_queue WHERE order_id = ? ORDER BY incident_key', orderId);
const payable = () => rows().filter((r) => r.status === 'queued').reduce((sum, r) => sum + Number(r.amount), 0);
const statusOf = (refundId: string) => runSql('SELECT status FROM refunds WHERE id = ?', refundId)[0]!.status;
const audits = (action: string) => runSql('SELECT detail FROM audit_log WHERE action = ?', action).map((r) => JSON.parse(String(r.detail)) as Record<string, unknown>);
const itemOf = (id: string) => issues.get(String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', id)[0]!.issue_key))!;
const notes = (id: string, about: RegExp) => itemOf(id).comments.map((c) => JSON.stringify(c.body)).filter((text) => about.test(text));
/** What the incidents' cards name for this order, for a person to look at or pay. */
const named = async (...incidents: string[]) =>
  (await Promise.all(incidents.map((i) => cardOf(i)))).flatMap((c) => (c ? [...c.notQueued, ...c.cancelledUnpaid, ...c.byHand] : [])).filter((x) => x.orderId === ORDER).map((x) => x.amount);

const credit = (amount: number, chargeId: string = R.chargeId) => runSql('UPDATE charges SET amount_refunded = amount_refunded + ? WHERE id = ?', amount, chargeId);
const agree = (id: string, amount: number, status: 'approved' | 'initiated' | 'completed', incident: string, orderId = ORDER, chargeId: string = R.chargeId) => {
  runSql(
    "INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at, completed_at) VALUES (?, ?, ?, ?, 'USD', ?, '2026-12-01 00:00:00.000', '2026-12-01 00:00:00.000', ?)",
    id, orderId, chargeId, amount, status, status === 'completed' ? '2026-12-01 00:00:00.000' : null,
  );
  runSql('INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES (?, ?, NULL)', incident, id);
};
/** The order starts with no refund of its own, so a test says all of them. */
const noRefundYet = () => {
  runSql('DELETE FROM incident_impacts WHERE refund_id = ?', R.id);
  runSql('DELETE FROM refunds WHERE id = ?', R.id);
};
const dispute = async (status: 'Won' | 'Lost' | 'Accepted' | null, amount: number = R.amount, id = 'dp_x') => {
  await intake(newDispute(ORDER, id, { amount: amount as never }));
  if (status) itemOf(id).status = status;
};

/** The call is killed right after this statement: nothing it does later takes effect. */
const killAfter = (pattern: RegExp) => {
  let dead = false;
  const stop = () => { if (dead) throw new Error('killed'); };
  sqlHooks.push((sql) => { stop(); if (pattern.test(sql)) dead = true; });
  kvHooks.push(stop);
  httpHooks.push(stop);
};
const revive = () => {
  sqlHooks.length = kvHooks.length = httpHooks.length = 0;
  runSql('DELETE FROM action_claims RETURNING claim_key');
};

beforeEach(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  await demoSite(['ORD-10001', 'ORD-10002']);
  two = await secondIncident(['ORD-10004', 'ORD-10005']);
});

describe('what nothing but a settlement may change: what is left on a charge', () => {
  const left = async () => {
    const account = { ...(await orderAccounts([ORDER])).get(ORDER)!, disputes: [] };
    return account.balances.reduce((sum, b) => sum + leftOn(account, b), 0);
  };

  it('stays the same through queueing, cancelling what was replaced, holding, releasing and lowering', async () => {
    noRefundYet();
    agree('REF-A', 1000, 'approved', INC);
    agree('REF-B', 3000, 'completed', two);
    agree('REF-C', 4900, 'initiated', INC);
    credit(1500);
    const start = await left();
    expect(start).toBe(7400);
    const steps: [string, () => Promise<unknown>][] = [
      ['queue', () => queue()],
      ['queue the other incident', () => queue(two)],
      ['a dispute holds both', () => dispute('Won')],
      ['release', () => settle()],
      ['release the other', () => settle(two)],
      ['correct the queue', () => queue()],
      ['hold one', async () => runSql("UPDATE refund_queue SET status = 'held' WHERE incident_key = ?", INC)],
    ];
    for (const [what, step] of steps) {
      await step();
      expect([what, await left()]).toEqual([what, start]);
    }
    expect(rows().map((r) => r.status)).toEqual(['held', 'queued']);
  });

  it('goes down by exactly what a dispute settles, and by what the processor pays', async () => {
    noRefundYet();
    agree('REF-A', 1000, 'initiated', INC);
    agree('REF-B', 3000, 'approved', INC);
    await dispute('Lost', 1000);
    await accept();
    expect(await left()).toBe(3000);
    credit(500);
    expect(await left()).toBe(2500);
  });
});

describe('MF-1: the credit a queued amount rests on stays with it', () => {
  it('when the processor had paid a refund recorded as sent, and both were then cancelled for queued ones', async () => {
    noRefundYet();
    agree('REF-A', 1000, 'approved', INC);
    agree('REF-B', 7900, 'completed', two);
    credit(1000);
    await queue();
    await queue(two);
    expect(payable()).toBe(7900);
    await queue(); // nothing was paid since, so there is nothing to correct
    expect([payable(), await named(INC, two)]).toEqual([7900, []]);
  });

  it('when a refund recorded as sent is agreed later', async () => {
    noRefundYet();
    agree('REF-A', 3000, 'approved', INC);
    credit(500);
    await queue();
    agree('REF-B', 5000, 'completed', two);
    await queue(two);
    expect([payable(), await named(INC, two)]).toEqual([7500, []]);
  });
});

it('MF-2: a refund a dispute settled keeps the credit it had, so the rest of another one stays listed', async () => {
  noRefundYet();
  agree('REF-A', 1000, 'initiated', INC);
  agree('REF-B', 3000, 'approved', INC);
  credit(500);
  await dispute('Accepted', 3000);
  for (let press = 0; press < 3; press++) {
    await accept();
    expect([statusOf('REF-A'), statusOf('REF-B'), await named(INC)]).toEqual(['voided', 'approved', ['$5.00']]);
  }
});

describe('MF-3: two queued refunds on one charge, after the processor paid for one of them', () => {
  beforeEach(async () => {
    noRefundYet();
    agree('REF-A', 4450, 'initiated', INC);
    agree('REF-B', 4450, 'initiated', two);
    await queue();
    await queue(two);
    credit(4450);
  });

  it('are payable for no more than is left: the other goes on hold for a person, with the reason', async () => {
    expect([(await card()).queueFixes, (await card(two)).queueFixes]).toEqual([{ hold: 0, reduce: 0 }, { hold: 0, reduce: 0, credit: 1 }]);
    await queue();
    await queue(two);
    expect(rows()).toEqual([{ incident: INC, amount: 4450, status: 'queued' }, { incident: two, amount: 4450, status: 'held' }]);
    expect((await card(two)).byHand).toMatchObject([{ orderId: ORDER, release: null, most: '$44.50', why: expect.stringContaining('do not show which refund') }]);
  });

  it('a person who cancels the one on hold does not take the money from the other', async () => {
    await queue(two);
    await byHand('cancel', two);
    expect([(await card()).queueFixes, payable(), await named(two)]).toEqual([{ hold: 0, reduce: 0 }, 4450, []]);
  });

  it('settle themselves once the processor has paid both', async () => {
    await queue(two);
    credit(4450);
    await queue();
    await settle(two);
    expect(rows().map((r) => r.status)).toEqual(['cancelled', 'cancelled']);
  });
});

describe('MF-4: a refund of one half of a payment taken twice, once money went back on the other half', () => {
  const TWICE = 'ORD-10265';
  const [one, other] = world.charges.filter((c) => c.orderId === TWICE) as [(typeof world.charges)[number], (typeof world.charges)[number]];
  const line = (c: Card) => c.notQueued.filter((x) => x.orderId === TWICE);
  beforeEach(() => agree('REF-D', other.amount, 'completed', INC, TWICE, other.id));

  it.each([['in full', one.amount], ['in part', 100]])('is not queued, and a person is told why (%s)', async (_how, amount) => {
    credit(amount, one.id);
    expect(line(await card())).toEqual([{ orderId: TWICE, amount: '$32.00', why: expect.stringContaining('the other half of a payment taken twice') }]);
    await queue();
    expect([rows(TWICE), statusOf('REF-D')]).toEqual([[], 'completed']);
  });

  it('pays back what a dispute on the other half returned as well, when part of the refund was paid already', async () => {
    await queue();
    credit(100, other.id);
    await intake(newDispute(TWICE, 'dp_half', { chargeId: one.id, amount: 1500 as never, reasonCode: 'visa-12.6.1', processorReason: 'duplicate', networkReasonCode: '12.6.1' }));
    itemOf('dp_half').status = 'Lost';
    expect((await card()).byHand).toMatchObject([{ orderId: TWICE, release: '$16.00' }]);
  });

  it('goes on hold when it was queued already, and only a person cancels it', async () => {
    await queue();
    credit(one.amount, one.id);
    expect((await card()).queueFixes).toEqual({ hold: 0, reduce: 0, otherHalf: 1 });
    for (let press = 0; press < 2; press++) { await queue(); await settle(); }
    expect(rows(TWICE)).toMatchObject([{ status: 'held' }]);
    expect((await card()).byHand).toMatchObject([{ orderId: TWICE, release: null, why: expect.stringContaining('the other half of a payment taken twice') }]);
  });
});

describe('MF-5: a refund released after a win, whose dispute is lost after all', () => {
  beforeEach(async () => {
    await queue();
    await dispute('Won');
    await settle();
    expect(payable()).toBe(R.amount);
    while ((await card()).openToAccept > 0) await accept(); // nothing else is left to press that button for
  });

  it('is offered for cancelling by the confirmed step, and counted', async () => {
    itemOf('dp_x').status = 'Lost';
    expect(await card()).toMatchObject({ openToAccept: 0, repairs: [itemOf('dp_x').key], pendingRepairs: 1, refundsToCancel: 1 });
    await accept();
    expect([payable(), (await card()).pendingRepairs]).toEqual([0, 0]);
    expect(notes('dp_x', /was lost, which already returns the money/)).toHaveLength(1);
  });

  it('goes back on hold when that dispute returned only part of it', async () => {
    runSql("UPDATE refund_queue SET amount = amount WHERE order_id = ?", ORDER);
    await dispute('Won', 2000, 'dp_y');
    await settle();
    itemOf('dp_y').status = 'Lost';
    expect((await card()).queueFixes).toEqual({ hold: 1, reduce: 0 });
    await queue();
    expect((await card()).byHand).toMatchObject([{ orderId: ORDER, release: '$69.00' }]);
  });
});

describe('MF-6: what the accept step cancels is told once, whatever stops it', () => {
  const pressAll = async () => { for (let press = 0; press < 2; press++) { await queue(); await settle(); await accept(); } };
  const cancelled = (refundId: string) => audits('cluster-cancel-refunds').filter((a) => (a.refundIds as string[]).includes(refundId));

  it.each([
    ['a lost dispute, at the queued refund', 'Lost', /UPDATE refund_queue SET status = 'cancelled'/, true],
    ['an open one accepted, at the queued refund', null, /UPDATE refund_queue SET status = 'cancelled'/, true],
    ['a lost dispute, at the refund', 'Lost', /UPDATE refunds SET status = 'voided'/, false],
    ['a lost dispute, at the settlement', 'Lost', /INSERT IGNORE INTO dispute_settlements/, false],
  ] as const)('a call that is killed: %s', async (_what, status, at, isQueued) => {
    if (isQueued) await queue();
    await dispute(status);
    const key = itemOf('dp_x').key;
    const reviewed = [{ issueKey: key, token: (await card()).plan.accept.find((a) => a.issueKey === key)?.token ?? '' }];
    killAfter(at);
    await call('acceptStep', { incidentKey: INC, reviewed }).catch(() => undefined);
    revive();
    await pressAll();
    expect(isQueued ? rows()[0]!.status : statusOf(R.id)).toBe(isQueued ? 'cancelled' : 'voided');
    expect(audits('cluster-cancel-refunds').filter((a) => a.orderId === ORDER)).toHaveLength(1);
    expect([notes('dp_x', /[Cc]ancelled/).length, (await card()).untold]).toEqual([1, 0]);
  });

  it('a failed audit entry is written by the next press', async () => {
    await dispute('Lost');
    sqlHooks.push((sql) => { if (/INSERT INTO audit_log/.test(sql)) throw new Error('down'); });
    await accept();
    revive();
    expect([statusOf(R.id), (await card()).untold]).toEqual(['voided', expect.any(Number)]);
    await pressAll();
    expect([cancelled(R.id).length, (await card()).untold]).toEqual([1, 0]);
    expect(notes('dp_x', /[Cc]ancelled/)).toHaveLength(1);
  });

  it('an ordinary bulk accept names the refunds it cancelled', async () => {
    await dispute(null);
    await accept();
    expect([itemOf('dp_x').status, statusOf(R.id)]).toEqual(['Accepted', 'voided']);
    expect(cancelled(R.id)).toEqual([expect.objectContaining({ incidentKey: INC, orderId: ORDER, refundIds: [R.id], queued: false })]);
    expect(notes('dp_x', new RegExp(R.id))).toHaveLength(1);
  });
});

it('MF-7: the most that may be owed on a refund is never more than what is left on its charge', async () => {
  noRefundYet();
  agree('REF-A', 1500, 'completed', INC);
  await queue();
  agree('REF-B', 3000, 'completed', INC);
  credit(2000);
  expect(await named(INC)).toEqual(['$25.00']);
});

describe('MF-8: the released version cancelled 89.00 for an accepted dispute that returned 20.00', () => {
  const releasedVersion = async (what: 'refund' | 'queued refund') => {
    if (what === 'queued refund') {
      await queue();
      runSql('DELETE FROM queue_replaces WHERE order_id = ?', ORDER);
    }
    await dispute('Accepted', 2000);
    if (what === 'refund') runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = ?", `Settled by accepting the chargeback on ${itemOf('dp_x').key}`, R.id);
    else runSql("UPDATE refund_queue SET status = 'cancelled' WHERE order_id = ?", ORDER);
  };

  it.each(['refund', 'queued refund'] as const)('the rest of the %s is listed for a person, until it is paid', async (what) => {
    await releasedVersion(what);
    expect((await card()).cancelledUnpaid).toEqual([{ orderId: ORDER, amount: '$69.00', why: 'returned-less' }]);
    credit(6900);
    expect(await named(INC)).toEqual([]);
  });

  it('says so when what the dispute returned cannot be read', async () => {
    await releasedVersion('refund');
    await intake(newDispute(ORDER, 'dp_nocharge', { chargeId: null as never, amount: 2000 as never }));
    itemOf('dp_nocharge').status = 'Lost';
    expect((await card()).cancelledUnpaid).toEqual([{ orderId: ORDER, amount: '$69.00', unsure: true, why: 'returned-less' }]);
  });
});

describe('MF-9: cancelled for a dispute that was lost, and is corrected to won', () => {
  it.each(['queued refund', 'refund'] as const)('what the dispute had paid of the %s is listed for a person, and never queued', async (what) => {
    if (what === 'queued refund') await queue();
    await dispute('Lost');
    await (what === 'queued refund' ? settle() : accept());
    expect(await named(INC)).toEqual([]);
    itemOf('dp_x').status = 'Won';
    for (let press = 0; press < 2; press++) { await queue(); await settle(); await accept(); }
    expect([payable(), (await card()).cancelledUnpaid]).toEqual([0, [{ orderId: ORDER, amount: '$89.00', why: 'won' }]]);
    credit(5000);
    expect(await named(INC)).toEqual(['$39.00']);
    itemOf('dp_x').status = 'Lost';
    expect(await named(INC)).toEqual([]);
  });

  it('also when no impact record names the refund any more', async () => {
    await dispute('Lost');
    await accept();
    runSql('DELETE FROM incident_impacts WHERE refund_id = ?', R.id);
    itemOf('dp_x').status = 'Won';
    expect((await card()).cancelledUnpaid).toMatchObject([{ orderId: ORDER, amount: '$89.00', why: 'won' }]);
  });

  it('only for the part that dispute had paid, when a person released the rest', async () => {
    await queue();
    await dispute('Lost', 2000);
    await byHand('release');
    expect(payable()).toBe(6900);
    itemOf('dp_x').status = 'Won';
    expect([payable(), (await card()).cancelledUnpaid]).toEqual([6900, [{ orderId: ORDER, amount: '$20.00', why: 'won' }]]);
  });
});

describe('a first run that stopped before it was marked as done', () => {
  const stopSaving = () => kvHooks.push((op, key) => { if (op === 'set' && key.endsWith(':refundsQueued')) throw new Error('down'); });

  it('MF-10: the note about a refund it put on hold is posted by the retry', async () => {
    await dispute('Won');
    itemOf('dp_x').comments = [];
    stopSaving();
    await queue().catch(() => undefined);
    revive();
    expect(rows()).toMatchObject([{ status: 'held' }]);
    await queue();
    await queue();
    expect(notes('dp_x', /on hold/)).toHaveLength(1);
  });

  it('MF-11: each correction keeps its own audit entry', async () => {
    stopSaving();
    await queue().catch(() => undefined);
    credit(1000);
    sqlHooks.push((sql, params) => { if (/INSERT INTO audit_log/.test(sql) && JSON.stringify(params).includes('fix-queue')) throw new Error('down'); });
    await queue().catch(() => undefined);
    sqlHooks.length = 0;
    expect(payable()).toBe(7900);
    credit(1000);
    kvHooks.length = 0;
    await queue();
    expect(payable()).toBe(6900);
    expect(audits('cluster-fix-queue').map((a) => [a.from, a.to])).toEqual([[8900, 7900], [7900, 6900]]);
  });

  it('MF-12: the confirmation does not count a refund a person cancelled since', async () => {
    stopSaving();
    await queue().catch(() => undefined);
    revive();
    await dispute('Won');
    credit(1000);
    expect((await card()).byHand).toMatchObject([{ orderId: ORDER, release: '$79.00' }]);
    await byHand('cancel');
    const { refunds } = (await card()).toQueue;
    await queue();
    expect(rows()).toMatchObject([{ status: 'cancelled' }]);
    expect(refunds).toBe(Number(runSql("SELECT COUNT(*) AS n FROM refund_queue WHERE incident_key = ? AND status IN ('queued', 'held')", INC)[0]!.n));
  });
});

describe('a settlement whose dispute is won now counts nowhere, also not where the credit is shared out', () => {
  beforeEach(async () => {
    await queue();
    await dispute('Lost', 2000);
    await byHand('release');
    itemOf('dp_x').status = 'Won';
  });

  it('ATK-1: the rest is a person\'s to pay, and nothing is payable again once the processor returned it all', async () => {
    credit(6900);
    for (let n = 0; n < 2; n++) { await queue(); await settle(); }
    expect([payable(), (await card()).byHand]).toMatchObject([0, [{ orderId: ORDER, release: '$20.00' }]]);
    credit(2000);
    for (let n = 0; n < 3; n++) { await queue(); await settle(); }
    expect([rows()[0]!.status, await named(INC)]).toEqual(['cancelled', []]);
  });

  it('ATK-1: also when both were paid before anybody pressed a button', async () => {
    credit(8900);
    await queue();
    await settle();
    expect([rows()[0]!.status, await named(INC)]).toEqual(['cancelled', []]);
  });

  it('what a person released of the rest is cancelled too, once it is paid', async () => {
    credit(6900);
    await queue();
    await byHand('release');
    expect([payable(), await named(INC)]).toEqual([2000, []]);
    credit(2000);
    for (let n = 0; n < 2; n++) { await queue(); await settle(); }
    expect([rows()[0]!.status, await named(INC)]).toEqual(['cancelled', []]);
  });

  it('the part that was listed is not listed again once a person paid it first', async () => {
    credit(2000);
    expect([payable(), await named(INC)]).toEqual([6900, []]);
    await queue();
    expect(payable()).toBe(6900);
  });
});

describe('ATK-2: what a person paid by hand is not asked for again when another refund is open on the charge', () => {
  beforeEach(() => {
    noRefundYet();
    agree('REF-A', 3000, 'initiated', INC);
  });
  const now = async () => [payable(), (await card()).cancelledUnpaid.map((l) => l.amount)];
  const lostThenWon = async () => {
    await dispute('Lost', 3000);
    await accept();
    itemOf('dp_x').status = 'Won';
  };

  it('with the other one queued', async () => {
    agree('REF-B', 5900, 'approved', two);
    await lostThenWon();
    await queue(two);
    await settle(two);
    expect(await now()).toEqual([5900, ['$30.00']]);
    credit(3000);
    expect(await now()).toEqual([5900, []]);
    await queue(two);
    expect(await now()).toEqual([5900, []]);
  });

  it.each(['approved', 'completed'] as const)('with the other one %s and not queued', async (status) => {
    agree('REF-B', 5900, status, two);
    await lostThenWon();
    credit(1000);
    expect([(await card()).cancelledUnpaid.map((l) => l.amount), (await card(two)).notQueued.map((l) => l.amount)]).toEqual([['$20.00'], ['$59.00']]);
    credit(2000);
    expect([(await card()).cancelledUnpaid, (await card(two)).notQueued.map((l) => l.amount)]).toEqual([[], ['$59.00']]);
  });

  it('and the evidence for a later dispute says the same: nobody can tell which of the two that credit paid', async () => {
    agree('REF-B', 5900, 'completed', two);
    await lostThenWon();
    credit(3000);
    await dispute(null, 5900, 'dp_y');
    const stored = (await readStoredRecord(itemOf('dp_y').id))!;
    expect(stored.evidence.filter((e) => e.type === 'processor-refund' && e.meta?.refundId === 'REF-B').map((e) => [e.state, e.meta!.credited])).toEqual([['settlement-unclear', 0]]);
  });

  it('when an earlier version cancelled one for a queued refund that it never queued', async () => {
    agree('REF-0', 3000, 'approved', two);
    runSql("UPDATE refunds SET status = 'voided', decline_reason = 'Replaced by a proactive refund (INC-1, tracked in SUP-9)' WHERE id = 'REF-A'");
    expect((await card()).cancelledUnpaid.map((l) => l.amount)).toEqual(['$30.00']);
    credit(3000);
    expect((await card()).cancelledUnpaid).toEqual([]);
    await queue(two);
    expect(payable()).toBe(3000);
  });

  it('but what the processor had paid before is not taken for that', async () => {
    agree('REF-B', 5900, 'completed', two);
    credit(5900);
    await lostThenWon();
    expect([await now(), (await card(two))?.notQueued ?? []]).toEqual([[0, ['$30.00']], []]);
    credit(3000);
    expect(await named(INC, two)).toEqual([]);
  });

  it('when the released version cancelled it for a dispute that returned less', async () => {
    agree('REF-B', 5900, 'approved', two);
    await queue(two);
    await dispute('Accepted', 2000);
    runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = 'REF-A'", `Settled by accepting the chargeback on ${itemOf('dp_x').key}`);
    await byHand('release', two);
    expect(await now()).toEqual([5900, ['$10.00']]);
    credit(1000);
    await queue(two);
    expect(await now()).toEqual([5900, []]);
  });

  it('and if the processor paid the queued one instead, what is left waits for a person', async () => {
    agree('REF-B', 5900, 'approved', two);
    await lostThenWon();
    await queue(two);
    await settle(two);
    credit(5900);
    for (let n = 0; n < 2; n++) { await queue(two); await settle(two); }
    expect([await now(), (await card(two)).byHand]).toMatchObject([[0, []], [{ orderId: ORDER, most: '$30.00' }]]);
  });
});

describe('ATK-3: the accept step stopped between the settlement and cancelling the refund, and the dispute is won after all', () => {
  beforeEach(async () => {
    await dispute('Lost');
    sqlHooks.push((sql) => { if (/UPDATE refunds SET status = 'voided'/.test(sql)) throw new Error('down'); });
    await accept().catch(() => undefined);
    revive();
    itemOf('dp_x').status = 'Won';
  });

  it('it is queued, released and cancelled like any other', async () => {
    await queue();
    await settle();
    expect([payable(), statusOf(R.id), await named(INC), (await card()).untold]).toEqual([8900, 'voided', [], 0]);
    credit(8900);
    await queue();
    expect([rows()[0]!.status, await named(INC)]).toEqual(['cancelled', []]);
  });

  it.each([['released', true], ['on hold', false]])('and once the dispute is lost again, its settlement counts again (%s)', async (_what, release) => {
    await queue();
    if (release) await settle();
    itemOf('dp_x').status = 'Lost';
    for (let n = 0; n < 2; n++) { await queue(); await settle(); await accept(); }
    expect([rows()[0]!.status, statusOf(R.id), await named(INC)]).toEqual(['cancelled', 'voided', []]);
    expect(notes('dp_x', /processor already returned/)).toEqual([]);
  });
});

describe('ATK-4: a refund released after a win, whose dispute is lost after all and cannot be counted', () => {
  it.each([['names no charge', { chargeId: null }], ['is in another currency', { currency: 'EUR' }]])('goes back on hold for a person when it %s', async (_what, more) => {
    await queue();
    await intake(newDispute(ORDER, 'dp_x', { amount: R.amount as never, ...more }));
    itemOf('dp_x').status = 'Won';
    await settle();
    expect(payable()).toBe(8900);
    itemOf('dp_x').status = 'Lost';
    expect((await card()).queueFixes).toEqual({ hold: 1, reduce: 0 });
    for (let n = 0; n < 2; n++) { await queue(); await settle(); }
    expect([payable(), (await card()).byHand]).toMatchObject([0, [{ orderId: ORDER, release: null }]]);
  });

  it('and goes on hold while a dispute that was won is open again', async () => {
    await queue();
    await dispute('Won');
    await settle();
    itemOf('dp_x').status = 'Submitted';
    await queue();
    expect(payable()).toBe(0);
    itemOf('dp_x').status = 'Won';
    await settle();
    expect(payable()).toBe(8900);
  });
});

/** A second charge on the order. */
const second = (amount = 9600) =>
  runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) SELECT 'ch_2', order_id, customer_id, ?, 'USD', charged_at, 0 FROM charges WHERE id = ?", amount, R.chargeId);
/** The lines of refunds that were cancelled and are still owed, on one card. */
const unpaidOn = async (orderId: string, incident = INC) => ((await cardOf(incident))?.cancelledUnpaid ?? []).filter((l) => l.orderId === orderId);

describe('every charge keeps its own balance, also when one queued refund pays back several', () => {
  /** $15.00 on the first charge and $30.00 on the second, both in one queued refund. */
  const both = () => {
    noRefundYet();
    second();
    agree('REF-1', 1500, 'approved', INC);
    agree('REF-2', 3000, 'approved', INC, ORDER, 'ch_2');
  };

  it('MF-A: more credit on one charge than was agreed there takes nothing off the other', async () => {
    both();
    await queue();
    expect(payable()).toBe(4500);
    credit(8900);
    await queue();
    expect([payable(), await named(INC, two)]).toEqual([3000, []]);
  });

  it('MF-A: nor off what another incident queued there', async () => {
    both();
    agree('REF-3', 2500, 'approved', two, ORDER, 'ch_2');
    await queue();
    await queue(two);
    credit(8900);
    await queue();
    await queue(two);
    expect([payable(), await named(INC, two)]).toEqual([5500, []]);
  });

  it('MF-A: nor when a dispute had settled a refund on the first charge, and the processor then returned all of it', async () => {
    noRefundYet();
    second();
    agree('REF-0', 1500, 'approved', two);
    agree('REF-1', 1500, 'approved', INC);
    agree('REF-2', 3000, 'approved', INC, ORDER, 'ch_2');
    await queue();
    await dispute('Lost', 1500, 'dp_s');
    await accept(two);
    expect(statusOf('REF-0')).toBe('voided');
    credit(8900);
    expect((await card()).byHand).toMatchObject([{ orderId: ORDER, release: '$30.00' }]);
  });

  it('MF-B: what a dispute returned on one charge does not hide what is owed on the other', async () => {
    both();
    agree('REF-3', 2500, 'approved', two, ORDER, 'ch_2');
    await queue();
    await queue(two);
    await intake(newDispute(ORDER, 'dp_0', { chargeId: 'ch_2', amount: 2500 as never }));
    itemOf('dp_0').status = 'Lost';
    await settle(two);
    itemOf('dp_0').status = 'Won';
    const owed = [{ amount: '$25.00', why: 'won' }];
    expect(await unpaidOn(ORDER, two)).toMatchObject(owed);
    await dispute('Lost', 8900, 'dp_1');
    expect(await unpaidOn(ORDER, two)).toMatchObject(owed);
    expect((await unpaidOn(ORDER, two))[0]).not.toHaveProperty('unsure');
  });

  describe('MF-H: a dispute returned all of one charge and nothing of the other', () => {
    beforeEach(async () => {
      second(3000);
      agree('REF-2', 3000, 'completed', INC, ORDER, 'ch_2');
      await queue();
      await dispute('Lost');
    });

    it('a person is offered the rest, and it is paid once', async () => {
      expect((await card()).byHand).toMatchObject([{ orderId: ORDER, amount: '$119.00', release: '$30.00' }]);
      await byHand('release');
      expect([payable(), await named(INC, two)]).toEqual([3000, []]);
      for (let n = 0; n < 2; n++) { await queue(); await settle(); }
      expect([payable(), await named(INC, two)]).toEqual([3000, []]);
      credit(3000, 'ch_2');
      await queue();
      expect([payable(), await named(INC, two)]).toEqual([0, []]);
    });

    it('once that dispute is won after all, only what it had returned is a person\'s to pay', async () => {
      await byHand('release');
      itemOf('dp_x').status = 'Won';
      await queue();
      expect([payable(), await unpaidOn(ORDER)]).toMatchObject([3000, [{ amount: '$89.00', why: 'won' }]]);
    });

    it('a person who cancels it gives up the rest, and nothing is asked for again', async () => {
      await byHand('cancel');
      expect([payable(), await named(INC, two)]).toEqual([0, []]);
      itemOf('dp_x').status = 'Won';
      expect(await unpaidOn(ORDER)).toMatchObject([{ amount: '$89.00', why: 'won' }]);
    });

    it.each(['release', 'cancel'] as const)('the charges are written down together with the settlement when the %s stops right after', async (choice) => {
      killAfter(/INSERT IGNORE INTO dispute_settlements/);
      await byHand(choice).catch(() => undefined);
      revive();
      const { settled } = (await orderAccounts([ORDER])).get(ORDER)!;
      expect(settled.filter((s) => s.by === 'dp_x' && s.amount > 0)).toMatchObject([{ amount: 8900, on: [{ chargeId: R.chargeId, amount: 8900 }] }]);
      if (choice === 'release') await byHand('release');
      else await settle();
      expect([payable(), await named(INC, two)]).toEqual([choice === 'release' ? 3000 : 0, []]);
    });
  });
});

describe('the two halves of a payment taken twice stay one payment', () => {
  const TWICE = 'ORD-10265';
  const [ONE, OTHER] = world.charges.filter((c) => c.orderId === TWICE) as [(typeof world.charges)[number], (typeof world.charges)[number]];
  const duplicate = { reasonCode: 'visa-12.6.1', processorReason: 'duplicate', networkReasonCode: '12.6.1' };
  const disputed = async (id: string, chargeId: string, status: string) => {
    await intake(newDispute(TWICE, id, { chargeId, ...duplicate }));
    itemOf(id).status = status;
  };
  const sure = async () => (await unpaidOn(TWICE)).filter((l) => !l.unsure);

  it('an old cancelled queue on the first half cannot spend a dispute before a certain refund on the other half', async () => {
    agree('REF-T', ONE.amount, 'approved', INC, TWICE, ONE.id);
    runSql("INSERT INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES ('INC-1', ?, 'c', ?, 'USD', 'cancelled', '2026-12-01 00:00:00.000', 'x', 'SUP-9')", TWICE, ONE.amount);
    runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = 'REF-T'", `Replaced by a proactive refund (${INC}, tracked in SUP-9)`);
    await intake(newDispute(TWICE, 'dp_a', { chargeId: ONE.id, amount: 1500 as never, ...duplicate }));
    itemOf('dp_a').status = 'Accepted';
    credit(1000, OTHER.id);
    agree('REF-U', OTHER.amount, 'approved', two, TWICE, OTHER.id);
    const active = async () => (await card(two)).notQueued.filter((l) => l.orderId === TWICE);
    expect(await active()).toMatchObject([{ amount: '$7.00' }]);
    itemOf('dp_a').status = 'Won';
    expect(await active()).toEqual([]);
    itemOf('dp_a').status = 'Lost';
    expect(await active()).toMatchObject([{ amount: '$7.00' }]);
  });

  it('a legacy cancellation on both halves counts the chargeback on the half that is still certain', async () => {
    agree('REF-T', ONE.amount, 'approved', INC, TWICE, ONE.id);
    agree('REF-U', OTHER.amount, 'approved', INC, TWICE, OTHER.id);
    runSql("INSERT INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES ('INC-1', ?, 'c', ?, 'USD', 'cancelled', '2026-12-01 00:00:00.000', 'x', 'SUP-9')", TWICE, ONE.amount * 2);
    runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id IN ('REF-T', 'REF-U')", `Replaced by a proactive refund (${INC}, tracked in SUP-9)`);
    await intake(newDispute(TWICE, 'dp_a', { chargeId: ONE.id, amount: 1500 as never, ...duplicate }));
    itemOf('dp_a').status = 'Accepted';
    credit(1000, OTHER.id);
    expect(await sure()).toMatchObject([{ amount: '$7.00' }]);
  });

  it('MF-C: a dispute on the other half pays what is owed again since the first one was won', async () => {
    agree('REF-T', ONE.amount, 'completed', INC, TWICE, ONE.id);
    await disputed('dp_a', ONE.id, 'Lost');
    await accept();
    expect(statusOf('REF-T')).toBe('voided');
    itemOf('dp_a').status = 'Won';
    expect(await sure()).toMatchObject([{ why: 'won' }]);
    await disputed('dp_b', OTHER.id, 'Lost');
    expect(await unpaidOn(TWICE)).toEqual([]);
  });

  it('MF-C: also when the released version cancelled the refund for a dispute on the other half', async () => {
    agree('REF-T', ONE.amount, 'completed', INC, TWICE, ONE.id);
    await disputed('dp_b', OTHER.id, 'Accepted');
    const issue = itemOf('dp_b');
    runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = 'REF-T'", `Settled by accepting the chargeback on ${issue.key}`);
    expect(await sure()).toEqual([]);
    await collectAndSave(issue, (await readStoredRecord(issue.id))!, 'DSP');
    expect(await sure()).toEqual([]);
  });

  it('MF-D: what the processor returned on the other half puts it in doubt, and the page says so', async () => {
    agree('REF-T', ONE.amount, 'completed', INC, TWICE, ONE.id);
    await disputed('dp_a', ONE.id, 'Lost');
    await accept();
    itemOf('dp_a').status = 'Won';
    credit(OTHER.amount, OTHER.id);
    expect(await unpaidOn(TWICE)).toMatchObject([{ why: 'won', unsure: true, otherHalf: true }]);
  });

  it.each(['queued', 'not queued'])('a lost dispute on the other half that names another order pays it back all the same (%s)', async (how) => {
    agree('REF-T', ONE.amount, 'approved', INC, TWICE, ONE.id);
    if (how === 'queued') await queue();
    await intake(newDispute('ORD-10041', 'dp_b', { chargeId: OTHER.id, ...duplicate }));
    itemOf('dp_b').status = 'Lost';
    expect((await card()).byHand.filter((b) => b.orderId === TWICE)).toEqual([]);
    await accept();
    await settle();
    expect([rows(TWICE).filter((r) => r.status !== 'cancelled'), statusOf('REF-T')]).toEqual([[], 'voided']);
  });

  it('a dispute over the goods on the other half, naming another order, pays back nothing of it', async () => {
    agree('REF-T', ONE.amount, 'approved', INC, TWICE, ONE.id);
    await queue();
    await intake(newDispute('ORD-10041', 'dp_b', { chargeId: OTHER.id, reasonCode: 'visa-13.1', processorReason: 'product_not_received', networkReasonCode: '13.1' }));
    itemOf('dp_b').status = 'Lost';
    expect((await card()).byHand.filter((b) => b.orderId === TWICE)).toMatchObject([{ release: '$32.00' }]);
  });

  describe('with a refund recorded on each half', () => {
    const line = async (incident: string) => (await card(incident)).notQueued.filter((l) => l.orderId === TWICE);
    const both = /refunds are recorded on both halves of a payment taken twice/;
    const second = async (incident: string) => {
      agree('REF-T', ONE.amount, 'approved', INC, TWICE, ONE.id);
      agree('REF-U', OTHER.amount, 'approved', incident, TWICE, OTHER.id);
    };
    const payableOn = () => rows(TWICE).filter((r) => r.status === 'queued').reduce((n, r) => n + Number(r.amount), 0);

    it.each(['one incident', 'two incidents'])('only one is queued, and the other is for a person to look at (%s)', async (how) => {
      const other = how === 'one incident' ? INC : two;
      await second(other);
      expect(await line(other)).toMatchObject([{ amount: '$32.00', why: expect.stringMatching(both) }]);
      for (const i of [two, INC, two]) await queue(i);
      expect(payableOn()).toBe(3200);
      expect(await line(other)).toMatchObject([{ amount: '$32.00', why: expect.stringMatching(both) }]);
    });

    it('the one that is queued already comes first, whatever its charge is called', async () => {
      agree('REF-U', OTHER.amount, 'approved', two, TWICE, OTHER.id);
      await queue(two);
      agree('REF-T', ONE.amount, 'approved', INC, TWICE, ONE.id);
      await queue();
      expect(rows(TWICE)).toMatchObject([{ incident: two, amount: 3200, status: 'queued' }]);
      expect(await line(INC)).toMatchObject([{ amount: '$32.00', why: expect.stringMatching(both) }]);
    });

    it('queued before this rule, one of two goes on hold, and one for both halves as a whole', async () => {
      await second(two);
      const queuedBefore = (incident: string, amount: number, ...ids: string[]) => {
        runSql("INSERT INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES (?, ?, 'c', ?, 'USD', 'queued', '2026-12-01 00:00:00.000', 'x', 'SUP-9')", incident, TWICE, amount);
        for (const id of ids) {
          runSql('INSERT INTO queue_replaces (refund_id, incident_key, order_id) VALUES (?, ?, ?)', id, incident, TWICE);
          runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = ?", `Replaced by a proactive refund (${incident}, tracked in SUP-9)`, id);
        }
      };
      queuedBefore(INC, 3200, 'REF-T');
      queuedBefore(two, 3200, 'REF-U');
      expect([(await card()).queueFixes, (await card(two)).queueFixes]).toMatchObject([{ hold: 0, reduce: 0 }, { bothHalves: 1 }]);
      await queue();
      await queue(two);
      expect(payableOn()).toBe(3200);
      expect((await card(two)).byHand).toMatchObject([{ orderId: TWICE, release: null, why: expect.stringMatching(both) }]);
      runSql('DELETE FROM queue_replaces');
      runSql('DELETE FROM refund_queue');
      queuedBefore(INC, 6400, 'REF-T', 'REF-U');
      await queue();
      expect([payableOn(), (await card()).byHand]).toMatchObject([0, [{ orderId: TWICE, amount: '$64.00', most: '$64.00', release: null }]]);
    });

    it('a dispute that returned the payment once settles the queued one, and the other stays for a person', async () => {
      await second(INC);
      await queue();
      await disputed('dp_b', OTHER.id, 'Lost');
      expect((await card()).byHand).toEqual([]);
      await settle();
      expect(rows(TWICE)).toMatchObject([{ status: 'cancelled' }]);
      expect([statusOf('REF-U'), await line(INC)]).toMatchObject(['approved', [{ amount: '$32.00' }]]);
    });

    it('what a won dispute had settled on one half is in doubt while another one settled the refund of the other half', async () => {
      await second(INC);
      await queue();
      await disputed('dp_a', ONE.id, 'Lost');
      await settle();
      await disputed('dp_b', OTHER.id, 'Lost');
      await accept();
      expect([rows(TWICE), statusOf('REF-U')]).toMatchObject([[{ status: 'cancelled' }], 'voided']);
      itemOf('dp_a').status = 'Won';
      expect(await unpaidOn(TWICE)).toMatchObject([{ amount: '$32.00', why: 'won', unsure: true, otherHalf: 'owed' }]);
    });

    it('a small dispute takes its amount off what a won one had settled, not off the refund in doubt', async () => {
      await second(INC);
      await queue();
      await disputed('dp_a', ONE.id, 'Lost');
      await settle();
      itemOf('dp_a').status = 'Won';
      await intake(newDispute(TWICE, 'dp_b', { chargeId: OTHER.id, amount: 1500 as never, ...duplicate }));
      itemOf('dp_b').status = 'Lost';
      expect(await sure()).toMatchObject([{ amount: '$17.00', why: 'won' }]);
    });

    it('once money went back on both halves, what is left on either is in doubt', async () => {
      await second(INC);
      await queue();
      await intake(newDispute(TWICE, 'dp_b', { chargeId: OTHER.id, amount: 1500 as never, ...duplicate }));
      itemOf('dp_b').status = 'Lost';
      await queue();
      await call('settleByHand', { incidentKey: INC, orderId: TWICE, choice: 'release', token: (await card()).byHand.find((b) => b.orderId === TWICE)!.token });
      expect(payableOn()).toBe(1700);
      credit(1000, OTHER.id);
      await queue();
      expect([payableOn(), await line(INC)]).toMatchObject([0, [{ why: expect.stringMatching(both) }]]);
    });

    it('two parts of one half are no more than is owed, so both are queued', async () => {
      agree('REF-T', 1000, 'approved', INC, TWICE, ONE.id);
      agree('REF-U', 1500, 'approved', INC, TWICE, OTHER.id);
      await queue();
      expect([payableOn(), await line(INC)]).toEqual([2500, []]);
    });
  });
});

describe('MF-E: nobody is owed more on a charge than the charge', () => {
  it('a refund recorded twice is queued once, and nothing is left of it once that is paid', async () => {
    agree('REF-AGAIN', R.amount, 'approved', INC);
    await queue();
    expect([payable(), await named(INC, two)]).toEqual([R.amount, []]);
    credit(R.amount);
    await queue();
    expect([payable(), await named(INC, two)]).toEqual([0, []]);
  });

  it('when two incidents each name one of them, the second is for a person to look at', async () => {
    agree('REF-AGAIN', R.amount, 'approved', two);
    await queue();
    await queue(two);
    expect(payable()).toBe(R.amount);
    expect((await card(two)).notQueued).toMatchObject([{ orderId: ORDER, amount: '$89.00', why: expect.stringMatching(/more refunds are recorded on its charge/) }]);
  });

  it('a dispute that returned the whole charge settles both', async () => {
    agree('REF-AGAIN', R.amount, 'approved', INC);
    await dispute('Lost');
    await accept();
    expect([statusOf(R.id), statusOf('REF-AGAIN'), await named(INC, two)]).toEqual(['voided', 'voided', []]);
  });
});

describe('MF-F: the processor shows less refunded than before', () => {
  it('what a queued refund was cancelled for is named for a person', async () => {
    await queue();
    credit(R.amount);
    await queue();
    expect([rows()[0]!.status, await named(INC)]).toEqual(['cancelled', []]);
    credit(-R.amount);
    expect([payable(), await unpaidOn(ORDER)]).toEqual([0, [{ orderId: ORDER, amount: '$89.00', why: 'less-credit' }]]);
  });

  it('and so is what it was lowered for', async () => {
    await queue();
    credit(4000);
    await queue();
    expect([payable(), await named(INC)]).toEqual([4900, []]);
    credit(-4000);
    await queue();
    expect([payable(), await unpaidOn(ORDER)]).toEqual([4900, [{ orderId: ORDER, amount: '$40.00', why: 'less-credit' }]]);
  });

  it('but not what a person gave up', async () => {
    await queue();
    await dispute('Lost', 1000);
    await queue();
    await byHand('cancel');
    credit(2000);
    credit(-2000);
    expect([payable(), await named(INC, two)]).toEqual([0, []]);
  });
});

describe('MF-G: a dispute that only names this order, won and then lost after all', () => {
  const elsewhere = world.charges.find((c) => c.orderId === 'ORD-10040')!;
  beforeEach(async () => {
    await queue();
    await intake(newDispute(ORDER, 'dp_n', { chargeId: elsewhere.id }));
    itemOf('dp_n').status = 'Won';
    await settle();
    expect(payable()).toBe(R.amount);
    itemOf('dp_n').status = 'Lost';
  });

  it('puts the released refund back on hold, with the reason', async () => {
    expect((await card()).queueFixes.hold).toBe(1);
    await queue();
    expect([payable(), (await card()).byHand]).toMatchObject([0, [{ orderId: ORDER, release: '$89.00', why: expect.stringMatching(/another order's charge/) }]]);
  });

  it('and a person who releases it, knowing that, is not asked again', async () => {
    await queue();
    await byHand('release');
    for (let n = 0; n < 2; n++) { await queue(); await settle(); }
    expect([payable(), (await card()).queueFixes.hold]).toEqual([R.amount, 0]);
  });
});

it('MF-I: a refund and the queued one that stood for it, both cancelled by the released version for one dispute, are one', async () => {
  runSql("INSERT INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES ('INC-1', ?, 'c', ?, 'USD', 'cancelled', '2026-12-01 00:00:00.000', 'x', 'SUP-9')", ORDER, R.amount);
  await dispute('Accepted');
  runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = ?", `Settled by accepting the chargeback on ${itemOf('dp_x').key}`, R.id);
  expect(await named(INC, two)).toEqual([]);
  itemOf('dp_x').status = 'Won';
  expect(await unpaidOn(ORDER)).toMatchObject([{ amount: '$89.00' }]);
});

it('what a person paid by hand is not asked for again as certain while the records take it off another queued refund', async () => {
  noRefundYet();
  agree('REF-A2', 1500, 'approved', INC);
  agree('REF-Z1', 3000, 'completed', two);
  agree('REF-A3', 3000, 'initiated', two);
  agree('REF-Z4', 1400, 'completed', two);
  // Queued by the released version, which did not write down what a credit had paid of each.
  for (const [incident, amount, ids] of [[INC, 1500, ['REF-A2']], [two, 7400, ['REF-Z1', 'REF-A3', 'REF-Z4']]] as const) {
    runSql("INSERT INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES (?, ?, 'c', ?, 'USD', 'queued', '2026-12-01 00:00:00.000', 'x', 'SUP-9')", incident, ORDER, amount);
    for (const id of ids) runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = ?", `Replaced by a proactive refund (${incident}, tracked in SUP-9)`, id);
    store.set(`cluster:${issues.get(incident)!.id}`, { refundsQueued: { at: '2026-12-01T00:00:00.000Z', by: 'x', count: 1, trackingKey: 'SUP-9' } });
  }
  await dispute('Lost', 1500);
  await settle();
  await queue(two);
  await byHand('release', two);
  itemOf('dp_x').status = 'Won';
  expect([payable(), await unpaidOn(ORDER)]).toEqual([7400, [{ orderId: ORDER, amount: '$15.00', why: 'won' }]]);
  credit(1500);
  expect([payable(), await unpaidOn(ORDER)]).toEqual([7400, [{ orderId: ORDER, amount: '$15.00', why: 'won', unsure: true, credit: true }]]);
  // Once a person has looked at the queued one and lowered it, the line is what is left.
  await queue(two);
  await byHand('release', two);
  expect([payable(), await unpaidOn(ORDER)]).toEqual([5900, [{ orderId: ORDER, amount: '$15.00', why: 'won' }]]);
});

describe('a refund the released version dropped, for two currencies on one order, and then recorded again', () => {
  /** It kept one queued refund per order: the one in euros. The one in dollars was cancelled as replaced all the same. */
  beforeEach(async () => {
    noRefundYet();
    runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) SELECT 'ch_e', order_id, customer_id, 5000, 'EUR', charged_at, 0 FROM charges WHERE id = ?", R.chargeId);
    runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at) VALUES ('REF-E', ?, 'ch_e', 5000, 'EUR', 'approved', '2026-12-01 00:00:00.000', '2026-12-01 00:00:00.000')", ORDER);
    runSql('INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES (?, ?, NULL)', INC, 'REF-E');
    agree('REF-U', R.amount, 'completed', INC);
    runSql("INSERT INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES (?, ?, 'c', 5000, 'EUR', 'queued', '2026-12-01 00:00:00.000', 'x', 'SUP-9')", INC, ORDER);
    for (const id of ['REF-E', 'REF-U']) runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = ?", `Replaced by a proactive refund (${INC}, tracked in SUP-9)`, id);
    expect(await named(INC)).toEqual(['$89.00']);
  });

  it.each([[R.amount, ['$89.00']], [3000, ['$30.00', '$59.00']]])('all that is owed stays listed, once (%s again)', async (again, lines) => {
    agree('REF-N', again, 'approved', INC);
    expect(await named(INC)).toEqual(lines);
    await queue();
    expect(await named(INC)).toEqual(lines);
  });
});

describe('refunds a lost dispute left open on a charge, when a credit may have paid any of them', () => {
  const left = async (incident: string) => (await card(incident)).notQueued.filter((l) => l.orderId === ORDER).map((l) => l.amount);
  beforeEach(async () => {
    noRefundYet();
    second();
    agree('REF-Q', 1500, 'initiated', INC);
    await queue();
  });
  const lost = async () => {
    await intake(newDispute(ORDER, 'dp_2', { chargeId: 'ch_2', amount: 9600 as never }));
    itemOf('dp_2').status = 'Lost';
  };

  it.each([['a person cancelled the queued one', true, '$30.00'], ['the queued one is on hold', false, '$45.00']])('are listed for no more than is left there: %s', async (_how, cancelled, upTo) => {
    agree('REF-A', 3000, 'completed', two);
    agree('REF-B', 1000, 'initiated', two);
    agree('REF-C', 1500, 'approved', two);
    await lost();
    await queue();
    if (cancelled) await byHand('cancel');
    credit(2500);
    expect(await left(two)).toEqual([upTo]);
  });

  it('but the card of one incident does not use up what the card of another may list', async () => {
    agree('REF-A', 3000, 'completed', INC);
    agree('REF-B', 3000, 'completed', two);
    await lost();
    await queue();
    credit(4000);
    expect([await left(INC), await left(two)]).toEqual([['$30.00'], ['$30.00']]);
  });
});

describe.each([5000, 6400, 7000, 7500, 8900])('story 1200037: a shared refund after one dispute is corrected, with %d returned on the other', (amount) => {
  const format = (n: number) => '$' + (n / 100).toFixed(2);
  beforeEach(async () => {
    noRefundYet();
    second();
    agree('REF-SMALL', 2500, 'approved', INC, ORDER, 'ch_2');
    agree('REF-FIRST', 8900, 'initiated', two);
    agree('REF-SECOND', 9600, 'approved', two, ORDER, 'ch_2');
    await queue();
    await queue(two);
    expect(rows().map((r) => r.amount)).toEqual([2500, 16000]);
    await intake(newDispute(ORDER, 'dp_small', { chargeId: 'ch_2', amount: 3000 as never }));
    itemOf('dp_small').status = 'Accepted';
    await dispute('Lost', amount);
    await settle();
    itemOf('dp_small').status = 'Won';
  });

  it.each([false, true])('preserves the confirmed split between writing the settlement and releasing the row (stopped: %s)', async (stopped) => {
    const offer = Math.max(9600, 16000 - amount);
    expect((await card(two)).byHand).toMatchObject([{ release: format(offer) }]);
    if (stopped) {
      killAfter(/INSERT IGNORE INTO dispute_settlements/);
      await expect(byHand('release', two)).rejects.toThrow();
      revive();
      const a = await accountNow(ORDER);
      expect(itemsOf(a).filter((i) => i.kind === 'row').map((i) => [i.chargeId, i.need]).sort()).toEqual([[R.chargeId, offer - 9600], ['ch_2', 9600]].sort());
      expect((await card(two)).byHand).toMatchObject([{ release: format(offer) }]);
    }
    await byHand('release', two);
    const extra = 18500 - amount - offer;
    expect([payable(), await named(INC, two)]).toEqual([offer, extra ? [format(extra)] : []]);
  });
});
