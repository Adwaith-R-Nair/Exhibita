// One account per order: each disputed amount is spent once, in a fixed order, whoever asks.
import { describe, expect, it } from 'vitest';
import { BY_PERSON, BY_PROCESSOR, cancelledByPerson, givenUp, itemsOf, leftAfterDisputes, leftOn, leftUnpaid, offerAccept, queueFixes, refundItem, releaseItem, rowItem, settleAccount, withinLeft, type AccountDispute, type AccountRow, type DisputeOutcome, type OrderAccount } from '../../src/core/account';
import { decideHeld, heldCounts, settledNote } from '../../src/core/held';
import { otherHalfOwed, whyExtraNotOwed, type RefundedHalf } from '../../src/core/collect/pairs';
import type { ChargeRow } from '../../src/core/sources/types';

const refund = (id: string, amount: number, currency = 'USD', chargeId = 'ch_1') => ({ id, amount, currency, chargeId });
const row = (incidentKey: string, amount: number, extra: Partial<AccountRow> = {}): AccountRow => ({ incidentKey, amount, currency: 'USD', status: 'held', owed: amount, checked: true, refundIds: ['R'], chargeId: 'ch_1', ...extra });
const dispute = (id: string, outcome: DisputeOutcome, amount: number | null = 100, currency: string | null = 'USD', charges = ['ch_1']): AccountDispute => ({ id, issueKey: `DSP-${id}`, amount, currency, outcome, charges });
const account = (a: Partial<OrderAccount>): OrderAccount => ({ orderId: 'O', refunds: [], rows: [], disputes: [], settled: [], ...a });
/** The account after everything settled now is written down. */
const after = (a: OrderAccount): OrderAccount => ({ ...a, settled: [...a.settled, ...settleAccount(a).spent] });

describe('a refund released after a win is held again only for what changed since', () => {
  const released = (d: AccountDispute, settled: OrderAccount['settled'] = []) =>
    queueFixes(account({ rows: [row('INC-1', 100, { status: 'queued' })], disputes: [d], settled: [{ by: d.id, item: releaseItem('INC-1', 'O'), amount: 0, currency: 'USD' }, ...settled] })).map((f) => f.fix);

  it.each<[string, AccountDispute, string[]]>([
    ['still won', dispute('d', 'won'), []],
    ['open again', dispute('d', 'open'), ['hold']],
    ['lost, and it names no charge', dispute('d', 'lost', 100, 'USD', []), ['hold']],
    ['lost in another currency', dispute('d', 'accepted', 100, 'EUR'), ['hold']],
    ['lost, and its amount cannot be read', dispute('d', 'lost', null), ['hold']],
    ['lost for part of it', dispute('d', 'lost', 40), ['hold']],
    ['lost, but on another charge', dispute('d', 'lost', 100, 'USD', ['ch_9']), []],
    ['ended in a way nobody can read, as when it was decided', dispute('d', 'unknown'), []],
  ])('%s', (_what, d, fixes) => expect(released(d)).toEqual(fixes));

  it('not for one whose money was settled before the release', () => {
    const a = account({ rows: [row('INC-1', 60, { status: 'queued', owed: 100 })], disputes: [dispute('d', 'lost', 40)], settled: [{ by: 'd', item: releaseItem('INC-1', 'O'), amount: 0, currency: 'USD' }, { by: 'd', item: rowItem('INC-1', 'O'), amount: 40, currency: 'USD' }] });
    expect(queueFixes(a)).toEqual([]);
  });
});

describe('a dispute settles only what is owed on the charge it returns', () => {
  const on = (charge: string, id: string, outcome: DisputeOutcome) => dispute(id, outcome, 100, 'USD', [charge]);

  it('leaves a refund and a queued refund on another charge alone', () => {
    const a = account({ refunds: [refund('R1', 100, 'USD', 'ch_2')], rows: [row('INC-1', 100, { chargeId: 'ch_2' })], disputes: [on('ch_1', 'd1', 'accepted')] });
    expect(settleAccount(a).spent).toEqual([]);
    expect(decideHeld(a, 'INC-1')[0]).toMatchObject({ action: 'wait', byHand: true, release: 100, settles: [] });
  });

  it('pays for the charge it is about, next to one on another charge', () => {
    const a = account({ rows: [row('INC-1', 100, { chargeId: 'ch_2' })], disputes: [on('ch_1', 'd1', 'lost'), on('ch_2', 'd2', 'lost')] });
    expect(decideHeld(a, 'INC-1')[0]).toMatchObject({ action: 'cancel', why: 'lost', settles: [{ by: 'd2', amount: 100 }] });
  });

  it('does not count money owed on another charge as covering two disputes on this one', () => {
    const a = account({ refunds: [refund('R1', 50), refund('R2', 50, 'USD', 'ch_2')], disputes: [dispute('d1', 'open', 50), dispute('d2', 'open', 50)] });
    expect(offerAccept(a, 'd1').blocked).toMatch(/another dispute on the same payment/);
  });

  it('offers disputes on two separate charges each for its own refund', () => {
    const a = account({ refunds: [refund('R1', 100), refund('R2', 100, 'USD', 'ch_2')], disputes: [on('ch_1', 'd1', 'open'), on('ch_2', 'd2', 'open')] });
    expect(offerAccept(a, 'd1')).toEqual({ blocked: null, settles: [refundItem('R1')] });
    expect(offerAccept(a, 'd2')).toEqual({ blocked: null, settles: [refundItem('R2')] });
  });

  it('cannot work out what is left when the charge of a returned dispute is not known', () => {
    const a = account({ rows: [row('INC-1', 100)], disputes: [dispute('d1', 'lost', 100, 'USD', [])] });
    expect(decideHeld(a, 'INC-1')[0]).toMatchObject({ action: 'wait', byHand: true, release: null });
    expect(offerAccept({ ...a, disputes: [...a.disputes, dispute('d2', 'open')] }, 'd2').blocked).toMatch(/another dispute/);
  });
});

describe('settleAccount', () => {
  it('settles one item of two with one dispute, and nothing more when run again', () => {
    const a = account({ refunds: [refund('R1', 100)], rows: [row('INC-1', 100), row('INC-2', 100)], disputes: [dispute('d1', 'accepted')] });
    expect(settleAccount(a).spent).toEqual([{ by: 'd1', item: refundItem('R1'), amount: 100, currency: 'USD' }]);
    expect(settleAccount(after(a))).toMatchObject({ spent: [], unfinished: [refundItem('R1')] });
  });

  it.each(['accepted', 'lost'] as const)('cancels a refund that was not queued once a dispute that covers it in full was %s', (outcome) => {
    const of = (amount: number) => settleAccount(account({ refunds: [refund('R1', amount)], disputes: [dispute('d1', outcome)] })).spent;
    expect(of(100)).toEqual([{ by: 'd1', item: refundItem('R1'), amount: 100, currency: 'USD' }]);
    expect(of(101)).toEqual([]);
  });

  it('counts what was settled before the payer was recorded', () => {
    const a = account({ refunds: [refund('R2', 100)], disputes: [dispute('d1', 'accepted')], settled: [{ by: null, item: refundItem('R1'), amount: 100, currency: 'USD' }] });
    expect(settleAccount(a).spent).toEqual([]);
  });

  it('never spends more than the disputes returned, whatever is owed', () => {
    for (const [n, m] of [[1, 3], [2, 3], [3, 2], [3, 3]] as const) {
      let a = account({
        refunds: Array.from({ length: m }, (_, i) => refund(`R${i}`, 40 + i * 30)),
        rows: [row('INC-1', 60), row('INC-2', 90)],
        disputes: Array.from({ length: n }, (_, i) => dispute(`d${i}`, i % 2 ? 'lost' : 'accepted', 70 + i * 20)),
      });
      for (let run = 0; run < 3; run++) a = after(a);
      for (const d of a.disputes) expect(a.settled.filter((s) => s.by === d.id).reduce((t, s) => t + s.amount, 0)).toBeLessThanOrEqual(d.amount!);
    }
  });
});

describe('offerAccept', () => {
  const two = [dispute('d1', 'open'), dispute('d2', 'open')];
  it('offers two disputes on one order only when what is owed covers both, each with its own refund', () => {
    expect(offerAccept(account({ refunds: [refund('R1', 100)], disputes: two }), 'd1').blocked).toMatch(/another dispute/);
    const both = account({ refunds: [refund('R1', 100), refund('R2', 100)], disputes: two });
    expect([offerAccept(both, 'd1'), offerAccept(both, 'd2')]).toEqual([{ blocked: null, settles: [refundItem('R1')] }, { blocked: null, settles: [refundItem('R2')] }]);
  });
  it('gives the second the same answer after the first is accepted', () => {
    const both = account({ refunds: [refund('R1', 100), refund('R2', 100)], disputes: two });
    const first = after({ ...both, disputes: [dispute('d1', 'accepted'), dispute('d2', 'open')] });
    expect(offerAccept(first, 'd2')).toEqual(offerAccept(both, 'd2'));
  });
  it.each<DisputeOutcome>(['open', 'accepted', 'lost', 'unknown'])('blocks next to one that is %s, but not next to a won one', (outcome) => {
    const a = (o: DisputeOutcome) => account({ refunds: [refund('R1', 100)], disputes: [dispute('d1', 'open'), dispute('d2', o)] });
    expect(offerAccept(a(outcome), 'd1').blocked).toMatch(/another dispute/);
    expect(offerAccept(a('won'), 'd1').blocked).toBeNull();
  });
  it('blocks when more is owed than it disputes, or in another currency', () => {
    expect(offerAccept(account({ refunds: [refund('R1', 100)], rows: [row('INC-1', 50)], disputes: [dispute('d1', 'open')] }), 'd1').blocked).toMatch(/more is still owed/);
    expect(offerAccept(account({ refunds: [refund('R1', 100, 'EUR')], disputes: [dispute('d1', 'open')] }), 'd1').blocked).toMatch(/another currency/);
  });
});

describe('decideHeld on a shared order', () => {
  it('lets one lost dispute cancel one of two held refunds, and leaves the other to a person in full', () => {
    const a = account({ rows: [row('INC-1', 100), row('INC-2', 100)], disputes: [dispute('d1', 'lost')] });
    expect(decideHeld(a, 'INC-1')).toMatchObject([{ action: 'cancel', why: 'lost' }]);
    expect(decideHeld(a, 'INC-2')).toMatchObject([{ action: 'wait', byHand: true, release: 100 }]);
  });
  it('proposes what is owed less what the dispute returned, counting each part once', () => {
    const a = account({ rows: [row('INC-1', 100), row('INC-2', 100)], disputes: [dispute('d1', 'lost', 30)] });
    expect([...decideHeld(a, 'INC-1'), ...decideHeld(a, 'INC-2')].map((d) => (d as { release: number }).release)).toEqual([70, 100]);
  });
  it('proposes the rest when the processor paid part, and nothing when an amount is unknown', () => {
    expect(decideHeld(account({ rows: [row('INC-1', 100, { owed: 60 })], disputes: [dispute('d1', 'won')] }), 'INC-1')).toMatchObject([{ byHand: true, release: 60 }]);
    expect(decideHeld(account({ rows: [row('INC-1', 100)], disputes: [dispute('d1', 'lost', null, null)] }), 'INC-1')).toMatchObject([{ byHand: true, release: null }]);
  });
  it('cancels a refund with nothing left owed, whether or not a dispute covered it', () => {
    const a = account({ rows: [row('INC-1', 100, { owed: 0 })], disputes: [dispute('d1', 'lost', 10)] });
    expect(decideHeld(a, 'INC-1')).toMatchObject([{ action: 'cancel', why: 'credited' }]);
    expect(rowItem('INC-1', 'O')).toBe('queue:INC-1:O');
  });
});

describe('a refund in the queue is payable only while it is owed and undisputed', () => {
  const queued = (amount = 100, extra: Partial<AccountRow> = {}) => row('INC-1', amount, { status: 'queued', ...extra });

  it.each(['open', 'lost', 'accepted', 'unknown'] as const)('holds one whose dispute is %s', (outcome) => {
    expect(queueFixes(account({ rows: [queued()], disputes: [dispute('d1', outcome)] }))).toMatchObject([{ fix: 'hold', issueKeys: ['DSP-d1'] }]);
  });
  it('leaves one whose dispute was won, or was weighed when it was released', () => {
    expect(queueFixes(account({ rows: [queued()], disputes: [dispute('d1', 'won')] }))).toEqual([]);
    const weighed = { by: 'd1', item: releaseItem('INC-1', 'O'), amount: 0, currency: 'USD' };
    expect(queueFixes(account({ rows: [queued()], disputes: [dispute('d1', 'lost')], settled: [weighed] }))).toEqual([]);
    expect(queueFixes(account({ rows: [queued()], disputes: [dispute('d1', 'lost'), dispute('d2', 'open')], settled: [weighed] }))).toMatchObject([{ fix: 'hold', issueKeys: ['DSP-d2'] }]);
  });
  it('lowers one that is for more than is owed, after what disputes settled of it, and holds before it lowers', () => {
    expect(queueFixes(account({ rows: [queued(100, { owed: 60 })] }))).toMatchObject([{ fix: 'reduce', owed: 60 }]);
    expect(queueFixes(account({ rows: [queued(100, { owed: 60 })], disputes: [dispute('d1', 'lost')] }))).toMatchObject([{ fix: 'hold' }]);
    // Released for the 60 a dispute had not paid: exactly what is owed.
    expect(queueFixes(account({ rows: [queued(60, { owed: 100 })], settled: [{ by: 'd1', item: rowItem('INC-1', 'O'), amount: 40, currency: 'USD' }] }))).toEqual([]);
  });
  it('lowers nothing it cannot check, and never touches one on hold', () => {
    expect(queueFixes(account({ rows: [queued(100, { owed: 0, checked: false }), row('INC-2', 100, { owed: 0 })] }))).toEqual([]);
  });
  it('M-1: holds one that no refund on record stands behind, and leaves it to a person', () => {
    const nothing = { owed: 100, checked: false, refundIds: [], chargeId: null };
    expect(queueFixes(account({ rows: [queued(100, nothing)] }))).toMatchObject([{ fix: 'unclear', issueKeys: [] }]);
    expect(queueFixes(account({ rows: [queued(100, nothing)], disputes: [dispute('d1', 'open')] }))).toMatchObject([{ fix: 'hold' }]);
    for (const disputes of [[], [dispute('d1', 'won')]]) expect(decideHeld(account({ rows: [row('INC-1', 100, nothing)], disputes }), 'INC-1')).toMatchObject([{ action: 'wait', byHand: true, release: null }]);
  });
});

describe('a refund cancelled with nothing queued in its place', () => {
  const list = [refund('R', 100)];
  const left = (disputes: AccountDispute[], a: Partial<OrderAccount> = {}, dropped = list) => leftUnpaid(account({ ...a, disputes }), dropped).map((r) => [r.item.replace('refund:', ''), r.amount, r.unsure]);
  it('is for a person to pay, unless a dispute on that charge returned it or still may', () => {
    expect(left([])).toEqual([['R', 100, false]]);
    expect(left([dispute('d1', 'won')])).toEqual([['R', 100, false]]);
    for (const outcome of ['open', 'lost', 'accepted'] as const) expect(left([dispute('d1', outcome)])).toEqual([]);
    expect(left([dispute('d1', 'lost', 100, 'USD', ['ch_2'])])).toEqual([['R', 100, false]]);
  });
  it('M-2: is listed for what those disputes do not pay', () => {
    for (const outcome of ['open', 'lost', 'accepted'] as const) expect(left([dispute('d1', outcome, 20)])).toEqual([['R', 80, false]]);
    expect(left([dispute('d1', 'lost', 20), dispute('d2', 'accepted', 30), dispute('d3', 'won', 50)])).toEqual([['R', 50, false]]);
    // Money a dispute already settled something else with, or that a queued refund has first call on, did not pay this one.
    expect(left([dispute('d1', 'lost')], { settled: [{ by: 'd1', item: rowItem('INC-9', 'O'), amount: 70, currency: 'USD' }] })).toEqual([['R', 70, false]]);
    expect(left([dispute('d1', 'lost', 60)], { rows: [row('INC-2', 100)] })).toEqual([['R', 100, false]]);
    expect(left([dispute('d1', 'lost', 130)], {}, [refund('R1', 100), refund('R2', 100)])).toEqual([['R2', 70, false]]);
  });
  it('M-2: is listed in full, as unsure, when what a dispute paid of it cannot be worked out', () => {
    for (const d of [dispute('d1', 'lost', 100, 'USD', []), dispute('d1', 'open', null, null), dispute('d1', 'lost', 100, 'EUR'), dispute('d1', 'unknown')]) expect(left([d])).toEqual([['R', 100, true]]);
  });
});

describe('a cancel a person decided that stopped before it was carried out', () => {
  const by = (who: string, amount: number) => ({ by: who, item: rowItem('INC-1', 'O'), amount, currency: 'USD' });
  it.each([
    ['for all of it', [by(BY_PERSON, 100)]],
    ['after a dispute paid part', [by('d1', 40), by(BY_PERSON, 60)]],
  ])('is finished as that person\'s decision (%s)', (_what, settled) => {
    const [d] = decideHeld(account({ rows: [row('INC-1', 100)], disputes: [dispute('d1', 'lost', 40)], settled }), 'INC-1');
    expect(d).toMatchObject({ action: 'cancel', why: 'person' });
    expect(heldCounts([d!])).toEqual({ open: 0, won: 0, lost: 0, credited: 0, person: 1, byHand: 0 });
    expect(settledNote(d!, 'INC-1')).toContain('cancelled by a person');
  });
});

describe('why the other half of a charge taken twice is not owed', () => {
  const charge = (id: string) => ({ id, orderId: 'O', customerId: 'c', amount: 100, currency: 'USD', chargedAt: '2026-11-01T00:00:00.000Z', refundedAt: null, amountRefunded: 0 }) as ChargeRow;
  const charges = [charge('ch_1'), charge('ch_2')];
  it('is said without naming the other dispute', () => {
    const other = { issueKey: 'DSP-9', orderId: 'O', amount: 100 };
    for (const chargeId of ['ch_2', null]) expect(whyExtraNotOwed('ch_1', charges, [{ ...other, chargeId }])).toMatch(/^(only one of the two charges is owed back, and )?another dispute (?!.*DSP)/);
  });
});

describe('refunds recorded on both halves of a payment taken twice', () => {
  const charge = (id: string, amount = 100) => ({ id, orderId: 'O', customerId: 'c', amount, currency: 'USD', chargedAt: '2026-11-01T00:00:00.000Z', refundedAt: null, amountRefunded: 0 }) as ChargeRow;
  const doubted = (halves: Record<string, [amount: number, rank: number]>, takenTwice = ['ch_1']) => {
    const charges = Object.keys(halves).map((id) => charge(id));
    const refunded = new Map(Object.entries(halves).filter(([, [amount]]) => amount > 0).map(([id, [amount, rank]]): [string, RefundedHalf] => [id, { amount, rank }]));
    return charges.filter((c) => otherHalfOwed(c, charges, new Set(takenTwice), refunded)).map((c) => c.id);
  };

  it.each<[string, Parameters<typeof doubted>, string[]]>([
    ['the second one by id, with nothing else to tell them apart', [{ ch_1: [100, 3], ch_2: [100, 3] }], ['ch_2']],
    ['the one that is not queued', [{ ch_1: [100, 3], ch_2: [100, 1] }], ['ch_1']],
    ['the one that got nothing back', [{ ch_1: [100, 1], ch_2: [100, 0] }], ['ch_1']],
    ['both, once money went back on both', [{ ch_1: [100, 0], ch_2: [100, 0] }], ['ch_1', 'ch_2']],
    ['neither, while they fit in what is owed back', [{ ch_1: [40, 3], ch_2: [60, 3] }], []],
    ['neither, when no incident names the pair', [{ ch_1: [100, 3], ch_2: [100, 3] }, []], []],
    ['neither, when only one has a refund', [{ ch_1: [0, 3], ch_2: [100, 3] }], []],
    ['only the third of three: two of them are owed back', [{ ch_1: [100, 3], ch_2: [100, 3], ch_3: [100, 3] }], ['ch_3']],
  ])('puts in doubt %s', (_what, halves, ids) => expect(doubted(...halves)).toEqual(ids));

  it('a dispute that returned the payment once settles the one that comes first, whatever it is called', () => {
    const a = account({ refunds: [{ ...refund('R1', 100, 'USD', 'ch_2'), unclear: 100, otherHalf: 'owed' }], rows: [row('INC-1', 100)], disputes: [dispute('d1', 'lost', 100, 'USD', ['ch_1', 'ch_2'])] });
    expect(settleAccount(a).spent).toMatchObject([{ by: 'd1', item: rowItem('INC-1', 'O'), amount: 100 }]);
    expect(leftAfterDisputes(a)).toMatchObject([{ refundId: 'R1', amount: 100, why: 'both-halves' }]);
    expect(offerAccept({ ...a, disputes: [dispute('d1', 'open', 100, 'USD', ['ch_1', 'ch_2'])] }, 'd1').blocked).toMatch(/both halves of a payment taken twice/);
  });
});

it('the lines of one card come to no more than is left on each charge', () => {
  const line = (refundId: string, amount: number, chargeId = 'ch_1') => ({ orderId: 'O', refundId, chargeId, amount, left: 45, currency: 'USD', why: 'unclear' as const });
  expect(withinLeft([line('A', 30), line('B', 10), line('C', 15), line('D', 15), line('E', 30, 'ch_2')]).map((l) => [l.refundId, l.amount])).toEqual([['A', 30], ['B', 10], ['C', 5], ['E', 30]]);
});

describe('a credit that may have paid one refund or another on the same charge', () => {
  const unclearRow = (incidentKey: string, owed: number, extra: Partial<AccountRow> = {}) => row(incidentKey, 100, { owed, unclear: 100, ...extra });
  const a = (outcome: DisputeOutcome, amount = 100, extra: Partial<OrderAccount> = {}) =>
    account({ rows: [unclearRow('INC-1', 0)], refunds: [{ ...refund('R2', 100), unclear: 100 }], disputes: [dispute('d1', outcome, amount)], ...extra });

  it('lowers the queued one only to the most that can be owed, and offers no release of it', () => {
    expect(queueFixes(account({ rows: [unclearRow('INC-1', 0, { status: 'queued', unclear: 30 })] }))).toMatchObject([{ fix: 'reduce', owed: 30 }]);
    // 40 of what is in doubt was settled by a dispute before it was released for 60.
    const settled = [{ by: 'd1', item: rowItem('INC-1', 'O'), amount: 40, currency: 'USD' }];
    expect(queueFixes(account({ rows: [unclearRow('INC-1', 0, { status: 'queued', amount: 60 })], settled }))).toEqual([]);
    expect(decideHeld(account({ rows: [unclearRow('INC-1', 0, { unclear: 30 })], disputes: [dispute('d1', 'won')] }), 'INC-1')).toMatchObject([{ byHand: true, release: null, most: 30 }]);
  });

  it('never lowers the queued one by itself', () => {
    expect(queueFixes(account({ rows: [unclearRow('INC-1', 0, { status: 'queued' })] }))).toEqual([]);
    expect(queueFixes(account({ rows: [row('INC-1', 100, { owed: 0, status: 'queued' })] }))).toMatchObject([{ fix: 'reduce', owed: 0 }]);
  });

  it.each<[DisputeOutcome, number]>([['won', 100], ['lost', 60], ['accepted', 60]])('leaves one on hold to a person, who can only cancel it, when the dispute is %s for %i', (outcome, amount) => {
    expect(decideHeld(a(outcome, amount), 'INC-1')[0]).toMatchObject({ action: 'wait', byHand: true, release: null, why: expect.stringContaining('do not show which refund') });
  });

  it.each(['lost', 'accepted'] as const)('cancels both once a dispute that was %s covers all that was left', (outcome) => {
    expect(decideHeld(a(outcome), 'INC-1')[0]).toMatchObject({ action: 'cancel', why: 'lost' });
    expect(settleAccount(a(outcome)).spent.map((s) => [s.item, s.amount])).toEqual([[refundItem('R2'), 100], [rowItem('INC-1', 'O'), 0]]);
    expect(settleAccount(after(a(outcome)))).toMatchObject({ spent: [] });
  });

  it('is not settled by what a person cancelled before: that does not say which was paid', () => {
    const settled = [{ by: BY_PERSON, item: rowItem('INC-2', 'O'), amount: 100, currency: 'USD' }];
    expect(decideHeld(a('lost', 100, { settled }), 'INC-1')[0]).toMatchObject({ action: 'wait', byHand: true });
  });

  it('is not accepted in bulk', () => {
    expect(offerAccept(a('open'), 'd1').blocked).toMatch(/do not show which refund/);
  });
});

it('never offers to release what a lost dispute already paid, when how another ended is not known', () => {
  const [d] = decideHeld(account({ rows: [row('INC-1', 100)], disputes: [dispute('d1', 'lost'), dispute('d2', 'unknown', 100, 'USD', ['ch_2'])] }), 'INC-1');
  expect(d).toMatchObject({ action: 'wait', byHand: true, release: 0, settles: [{ by: 'd1', amount: 100 }] });
});

describe('a refund that was not queued, once the disputes on its order have ended', () => {
  const left = (disputes: AccountDispute[], extra: Partial<OrderAccount> = {}) => leftAfterDisputes(account({ refunds: [refund('R1', 100)], disputes, ...extra })).map((l) => [l.refundId, l.amount, l.why]);

  it.each<[string, AccountDispute[], unknown[]]>([
    ['nothing while none was raised', [], []],
    ['nothing while one is open', [dispute('d1', 'lost', 40), dispute('d2', 'open')], []],
    ['nothing once all were won: it can be queued', [dispute('d1', 'won')], []],
    ['nothing when one covers it: it is cancelled', [dispute('d1', 'lost')], []],
    ['what is left when they returned part', [dispute('d1', 'lost', 40), dispute('d2', 'accepted', 10)], [['R1', 50, 'part']]],
    ['all of it when the money went back on another charge', [dispute('d1', 'lost', 100, 'USD', ['ch_2'])], [['R1', 100, 'not-returned']]],
    ['all of it when nothing says how one ended', [dispute('d1', 'unknown', null)], [['R1', 100, 'unknown']]],
  ])('leaves a person %s', (_what, disputes, expected) => expect(left(disputes)).toEqual(expected));

  it('counts what the dispute returned once, on a refund on hold first', () => {
    const a = { rows: [row('INC-1', 100)], disputes: [dispute('d1', 'lost', 40)] };
    expect(decideHeld(account({ ...a, refunds: [refund('R1', 100)] }), 'INC-1')).toMatchObject([{ release: 60 }]);
    expect(left(a.disputes, { rows: a.rows })).toEqual([['R1', 100, 'not-returned']]);
  });

  it('says the most that can be owed when a credit may have paid it', () => {
    expect(left([dispute('d1', 'lost', 40)], { refunds: [{ ...refund('R1', 0), unclear: 70 }], rows: [row('INC-1', 100, { owed: 60, unclear: 100 })] })).toEqual([['R1', 70, 'unclear']]);
  });
});

describe('the balance of a charge', () => {
  const ROW = rowItem('INC-1', 'O');
  const OTHER = rowItem('INC-2', 'O');
  const balance = (agreed: number, credited: number, ...items: string[]) => ({ chargeId: 'ch_1', currency: 'USD', agreed, credited, items: new Set(items) });
  const held = (incidentKey: string, unclear?: number): AccountRow => row(incidentKey, 100, { status: 'queued', ...(unclear === undefined ? {} : { unclear, owed: 0 }) });
  const fixes = (a: Partial<OrderAccount>) => queueFixes(account(a)).map((f) => [f.row.incidentKey, f.fix]);

  it('goes down only by what came back: the processor, a dispute that still returned it, and a person', () => {
    const b = balance(300, 50, ROW, refundItem('R1'));
    const settled = (by: string | null) => [{ by, item: ROW, amount: 100, currency: 'USD' }];
    const left = (a: Partial<OrderAccount>) => leftOn(account({ balances: [b], ...a }), b);
    expect(left({})).toBe(250);
    expect(left({ rows: [held('INC-1')], refunds: [refund('R1', 200)] })).toBe(250);
    expect(left({ settled: settled(BY_PERSON) })).toBe(150);
    expect(left({ settled: settled('d1'), disputes: [dispute('d1', 'lost')] })).toBe(150);
    expect(left({ settled: settled('d1'), disputes: [dispute('d1', 'won')] })).toBe(250);
    // Already in the credit, so it is not counted twice.
    expect(left({ settled: settled(BY_PROCESSOR) })).toBe(250);
    // By an unknown payer: no more than its disputes returned.
    expect(left({ settled: settled(null), disputes: [dispute('d1', 'accepted', 20)] })).toBe(230);
  });

  it('is shared by what can be paid: refunds that were not queued, then sure ones, then the rest by incident', () => {
    const two = balance(200, 100, ROW, OTHER);
    expect(fixes({ balances: [two], rows: [held('INC-2', 100), held('INC-1', 100)] })).toEqual([['INC-2', 'credit']]);
    expect(fixes({ balances: [two], rows: [held('INC-2'), held('INC-1', 100)] })).toEqual([['INC-1', 'credit']]);
    expect(fixes({ balances: [balance(200, 100, ROW, refundItem('R1'))], refunds: [refund('R1', 100)], rows: [held('INC-1', 100)] })).toEqual([['INC-1', 'credit']]);
    expect(fixes({ balances: [balance(200, 0, ROW, OTHER)], rows: [held('INC-1'), held('INC-2')] })).toEqual([]);
  });

  it('keeps the money for the other refund when a person cancels one that may have been paid', () => {
    const a = account({ balances: [balance(200, 100, ROW, OTHER)], rows: [held('INC-1', 100), held('INC-2', 100)] });
    expect(givenUp(a, a.rows[1]!, 0)).toBe(0);
    expect(givenUp({ ...a, rows: [a.rows[1]!] }, a.rows[1]!, 0)).toBe(100);
    expect(givenUp(account({ rows: [held('INC-1')] }), held('INC-1'), 30)).toBe(70);
  });
});

describe('a queued refund on two charges is the sum of its parts', () => {
  const ROW = rowItem('INC-1', 'O');
  const both = (a: Partial<OrderAccount> = {}, amount = 130, status: AccountRow['status'] = 'held') => account({
    rows: [row('INC-1', amount, { status, owed: 130, refundIds: ['R1', 'R2'], chargeId: null, parts: [{ chargeId: 'ch_1', owed: 100 }, { chargeId: 'ch_2', owed: 30 }] })],
    balances: [['ch_1', 100, 'R1'] as const, ['ch_2', 30, 'R2'] as const].map(([chargeId, agreed, id]) => ({ chargeId, currency: 'USD', agreed, credited: 0, items: new Set([refundItem(id), ROW]), queuedFor: new Map([[ROW, agreed]]) })),
    ...a,
  });
  const parts = (a: OrderAccount) => itemsOf(a).map((i) => [i.chargeId, i.need]);

  it('a dispute on one charge pays only that part, and it is written down with its charge', () => {
    const a = both({ disputes: [dispute('d1', 'lost')] });
    const paid = { by: 'd1', item: ROW, amount: 100, currency: 'USD', on: [{ chargeId: 'ch_1', amount: 100 }] };
    expect(decideHeld(a, 'INC-1')).toMatchObject([{ action: 'wait', byHand: true, release: 30, settles: [paid] }]);
    expect(parts({ ...a, settled: [paid] })).toEqual([['ch_1', 0], ['ch_2', 30]]);
    expect(cancelledByPerson(a, a.rows[0]!, [paid])).toMatchObject({ by: BY_PERSON, amount: 30, on: [{ chargeId: 'ch_1', amount: 0 }, { chargeId: 'ch_2', amount: 30 }] });
  });

  it('is settled once the disputes cover every part, and not by one that is large enough in all', () => {
    expect(settleAccount(both({ disputes: [dispute('d1', 'lost', 130)] })).spent).toEqual([]);
    const a = both({ disputes: [dispute('d1', 'lost'), dispute('d2', 'accepted', 30, 'USD', ['ch_2'])] });
    expect(settleAccount(a).spent.map((s) => [s.by, s.amount, s.on])).toEqual([['d1', 100, [{ chargeId: 'ch_1', amount: 100 }]], ['d2', 30, [{ chargeId: 'ch_2', amount: 30 }]]]);
  });

  it('an amount too small for both goes first to the charge no dispute pays', () => {
    expect(parts(both({ disputes: [dispute('d1', 'lost')] }, 30))).toEqual([['ch_1', 0], ['ch_2', 30]]);
    expect(parts(both({ disputes: [dispute('d2', 'lost', 30, 'USD', ['ch_2'])] }, 30))).toEqual([['ch_1', 30], ['ch_2', 0]]);
  });

  it('is lowered by what is gone on one charge, and by nothing more', () => {
    const a = both({}, 130, 'queued');
    const credited = a.balances!.map((b) => (b.chargeId === 'ch_1' ? { ...b, credited: 100 } : b));
    expect(queueFixes({ ...a, balances: credited })).toMatchObject([{ fix: 'reduce', owed: 30 }]);
  });

  it('is never surely for more on a charge than the most it can be for there', () => {
    // 130 was queued; a credit of 50 on ch_1 may have paid another refund there, and the dispute that paid 40 is won now.
    const a = both({
      rows: [row('INC-1', 130, { status: 'queued', owed: 120, unclear: 170, refundIds: ['R1', 'R2'], chargeId: null, parts: [{ chargeId: 'ch_1', owed: 50, unclear: 100 }, { chargeId: 'ch_2', owed: 70 }] })],
      balances: [['ch_1', 100] as const, ['ch_2', 70] as const].map(([chargeId, agreed]) => ({ chargeId, currency: 'USD', agreed, credited: 0, items: new Set([ROW]), queuedFor: new Map([[ROW, agreed]]) })),
      disputes: [dispute('d1', 'won', 40, 'USD', ['ch_2'])],
      settled: [{ by: 'd1', item: ROW, amount: 40, currency: 'USD', on: [{ chargeId: 'ch_2', amount: 40 }] }],
    });
    expect(itemsOf(a).map((i) => [i.chargeId, i.need, i.most])).toEqual([['ch_1', 50, 100], ['ch_2', 30, 30]]);
    expect(leftUnpaid(a, [])).toMatchObject([{ chargeId: 'ch_2', amount: 40, why: 'won' }]);
  });

  it('a settlement without its charges is counted on the charge its dispute returned', () => {
    const a = both({ disputes: [dispute('d2', 'lost', 30, 'USD', ['ch_2'])], settled: [{ by: 'd2', item: ROW, amount: 30, currency: 'USD' }] });
    expect(a.balances!.map((b) => leftOn(a, b))).toEqual([100, 0]);
  });
});

it('where more is recorded on a charge than it was for, queued refunds share what is left, one after the other', () => {
  const items = new Set([rowItem('INC-1', 'O'), rowItem('INC-2', 'O')]);
  const a = account({ rows: [row('INC-1', 100), row('INC-2', 100)], balances: [{ chargeId: 'ch_1', currency: 'USD', agreed: 150, over: 50, credited: 0, items }] });
  expect(itemsOf(a).map((i) => i.need)).toEqual([100, 50]);
  // One that is payable comes before one on hold.
  expect(itemsOf({ ...a, rows: [a.rows[0]!, { ...a.rows[1]!, status: 'queued' }] }).map((i) => i.need)).toEqual([50, 100]);
});

it('cancelling an old queue entry without links gives up no money on any charge', () => {
  const old = row('INC-1', 52500, { checked: false, refundIds: [], chargeId: null });
  expect(cancelledByPerson(account({ rows: [old] }), old, []).amount).toBe(0);
});

it('a later settlement cannot refill a reduced single-charge refund after the earlier payer won', () => {
  const item = rowItem('INC-4', 'O');
  const a = account({
    rows: [row('INC-4', 5900, { owed: 7400 })],
    disputes: [dispute('first', 'won', 3000), dispute('second', 'accepted', 8900)],
    settled: [{ by: 'first', item, amount: 1500, currency: 'USD' }],
  });
  const { spent } = settleAccount(a);
  expect(spent.map((s) => s.amount)).toEqual([5900]);
  expect(itemsOf({ ...a, settled: [...a.settled, ...spent] })[0]?.need).toBe(0);
});

it('does not offer a full charge against a smaller refund even when the earlier dispute is won', () => {
  const a = account({
    disputes: [dispute('earlier', 'won', 3000), dispute('current', 'open', 8900)],
    settled: [{ by: null, item: refundItem('R'), amount: 4000, currency: 'USD' }],
    balances: [{ chargeId: 'ch_1', currency: 'USD', agreed: 4000, credited: 0, items: new Set([refundItem('R')]) }],
  });
  expect(offerAccept(a, 'current').blocked).not.toBeNull();
});
