// The evidence for a dispute is about its own charge, its own amount and its own currency. Each case starts
// from a real demo dispute and changes one fact.
import { describe, expect, it } from 'vitest';
import { challengeDispute } from '../../src/core/challenge/challenge';
import { causingIncident } from '../../src/core/cluster/cluster';
import { collectEvidence } from '../../src/core/collect';
import { owedRefunds } from '../../src/core/collect/owed';
import { demoKeys, generateWorld, observeWorld } from '../../src/core/demo';
import { evaluateDispute } from '../../src/core/rubric/evaluate';
import { describeState } from '../../src/core/rubric/states';
import type { ChargeRow, CollectInput, ObservedRefund } from '../../src/core/sources/types';
import { minor, type EvidenceItem } from '../../src/core/types';
import { finalVerdict } from '../../src/core/verdict';

const world = generateWorld({ seed: 20261126, now: '2026-12-18T00:00:00.000Z' });
const observed = observeWorld(world, demoKeys(world));
const inputFor = (orderId: string): CollectInput => structuredClone(observed.find((o) => o.dispute.orderId === orderId)!.input);
const judgeOn = (i: CollectInput, evidence: EvidenceItem[]) => {
  const evaluation = evaluateDispute(i.dispute, evidence);
  const challenge = challengeDispute(i.dispute, evidence, evaluation);
  const verdict = finalVerdict(evaluation, challenge);
  return { evidence, evaluation, challenge, verdict, out: [verdict.recommendation, verdict.canSubmit], rules: challenge.findings.map((f) => f.rule) };
};
const judge = (i: CollectInput) => judgeOn(i, collectEvidence(i));
const statesOf = (evidence: EvidenceItem[], type: EvidenceItem['type']) => evidence.filter((e) => e.type === type).map((e) => e.state);
const own = (i: CollectInput): ChargeRow => i.charges.find((c) => c.id === i.dispute.chargeId)!;
const addCharge = (i: CollectInput, id: string, patch: Partial<ChargeRow> = {}): ChargeRow => {
  const c = { ...structuredClone(own(i)), id, amountRefunded: minor(0), refundedAt: null, ...patch };
  i.charges.push(c);
  return c;
};
const refundOn = (i: CollectInput, chargeId: string, patch: Partial<ObservedRefund> = {}): ObservedRefund => ({
  id: 'REF-B', orderId: i.order!.id, chargeId, amount: i.dispute.amount, currency: 'USD', status: 'approved', requestedAt: i.dispute.receivedAt,
  approvedAt: i.dispute.receivedAt, completedAt: null, declineReason: null, ticketKey: null, linkedIncident: null, linkedDeploy: null, ...patch,
});

const HERO = 'ORD-10001'; // refund dropped by INC-1
const DELIVERED = 'ORD-10252'; // item not received, with complete delivery proof
const DUPLICATE = 'ORD-10265'; // charged twice by INC-3
const ONLY_CHARGE = 'ORD-10271'; // charged twice claimed, one charge on record
const UNSIGNED = 'ORD-10256'; // a $279 order delivered with no signature

describe('a refund an incident dropped counts only for what it was worth', () => {
  it('goes to a person when it is less than the disputed amount', () => {
    const i = inputFor(HERO);
    i.refunds[0]!.amount = minor(1000);
    const j = judge(i);
    expect(j.out).toEqual(['investigate', false]);
    expect(j.challenge.findings.find((f) => f.rule === 'incident-linked')).toMatchObject({ severity: 'weakens', detail: expect.stringContaining('$10.00') });
  });

  it('still counts a refund that a proactive refund replaced', () => {
    const i = inputFor(HERO);
    Object.assign(i.refunds[0]!, { status: 'voided', completedAt: null, declineReason: 'Replaced by a proactive refund (INC-1, tracked in SUP-9)' });
    expect(judge(i).verdict.recommendation).toBe('accept');
    i.refunds[0]!.amount = minor(1000);
    expect(judge(i).verdict.recommendation).toBe('investigate');
  });

  it('does not count a refund that was already settled by another accepted dispute, or cancelled by someone', () => {
    for (const declineReason of ['Settled by accepting the chargeback on DSP-9', 'Customer asked us to stop']) {
      const i = inputFor(HERO);
      Object.assign(i.refunds[0]!, { status: 'voided', completedAt: null, declineReason });
      expect(judge(i).verdict.recommendation).toBe('investigate');
    }
  });

  it('stands on its own when the incident is linked another way and no refund is', () => {
    const i = inputFor(HERO);
    i.refunds = [];
    expect(judge(i).verdict.recommendation).toBe('accept');
  });

  it('works on evidence stored before refunds carried their charge', () => {
    const i = inputFor(HERO);
    const old = (items: EvidenceItem[]) => items.map((e) => (e.type === 'refund' ? { ...e, meta: { ...e.meta, chargeId: undefined } } : e)) as EvidenceItem[];
    expect(judgeOn(i, old(collectEvidence(i))).verdict.recommendation).toBe('accept');
    i.refunds[0]!.amount = minor(1000);
    expect(judgeOn(i, old(collectEvidence(i))).verdict.recommendation).toBe('investigate');
  });
});

describe('a refund on another charge of the order', () => {
  it.each(['approved', 'initiated', 'requested'] as const)('%s: never concedes, is never settled by this dispute, and goes to a person', (status) => {
    const i = inputFor(DELIVERED);
    addCharge(i, 'ch_b', { amount: minor(20_000) });
    i.refunds = [refundOn(i, 'ch_b', { status })];
    const j = judge(i);
    expect(j.out).toEqual(['investigate', false]);
    expect(owedRefunds(j.evidence)).toEqual([]);
    expect(j.challenge.findings.find((f) => f.rule === 'refund-on-another-charge')!.detail).toMatch(/REF-B.*ch_b/);
    expect(describeState(statesOf(j.evidence, 'refund')[0]!)).toBe('still open on another charge of this order');
  });

  it('does not make the incident that dropped it the cause of this dispute', () => {
    const i = inputFor(HERO);
    const other = own(i).id;
    addCharge(i, 'ch_b');
    i.dispute.chargeId = 'ch_b';
    i.dispute.reasonCode = 'visa-13.1';
    i.dispute.networkReasonCode = '13.1';
    const j = judge(i);
    expect(j.verdict.recommendation).toBe('investigate');
    expect(causingIncident(j.evidence)).toBeNull();
    expect(owedRefunds(j.evidence)).toEqual([]);
    expect(i.refunds[0]!.chargeId).toBe(other);
  });

  it('is left for a person when this charge has an owed refund as well: accepting would settle only one', () => {
    const i = inputFor(HERO);
    addCharge(i, 'ch_b');
    i.refunds.push(refundOn(i, 'ch_b'));
    const j = judge(i);
    expect(j.verdict.recommendation).toBe('investigate');
    expect(j.verdict.why).toMatch(/REF-B/);
    expect(owedRefunds(j.evidence).map((r) => r.id)).toEqual([i.refunds[0]!.id]);
  });

  it('is not the answer to "credit not processed" when it was declined, or when the customer was promised one here', () => {
    const i = inputFor(HERO);
    i.incidents = [];
    i.tickets = [];
    addCharge(i, 'ch_b');
    i.refunds = [refundOn(i, 'ch_b', { status: 'declined', declineReason: 'Outside the 30-day window' })];
    expect(judge(i).out).toEqual(['investigate', false]);
    i.refunds[0]!.chargeId = i.dispute.chargeId!;
    expect(judge(i).out).toEqual(['fight', true]);

    const d = inputFor(DELIVERED);
    addCharge(d, 'ch_b');
    d.refunds = [refundOn(d, 'ch_b', { status: 'declined' })];
    expect(judge(d).out).toEqual(['fight', true]);
    d.tickets = [{ key: 'SUP-1', orderId: d.order!.id, createdAt: d.dispute.receivedAt, messages: [{ author: 'customer', at: d.dispute.receivedAt, text: 'You promised me a refund' }] }];
    expect(judge(d).rules).toContain('refund-claimed-unrecorded');
  });

  it('does not weaken a refund of this charge that was declined', () => {
    const i = inputFor(HERO);
    i.incidents = [];
    i.tickets = [];
    const b = addCharge(i, 'ch_b');
    Object.assign(b, { amountRefunded: b.amount, refundedAt: '2026-11-01T00:00:00.000Z' });
    i.refunds = [refundOn(i, 'ch_b', { id: 'REF-A', status: 'completed', completedAt: '2026-10-30T00:00:00.000Z' }), refundOn(i, i.dispute.chargeId!, { status: 'declined' })];
    expect(judge(i).out).toEqual(['fight', true]);
  });

  it('belongs to a charged-twice dispute when it refunds the other half of the pair', () => {
    const i = inputFor(DUPLICATE);
    const twin = i.charges.find((c) => c.id !== i.dispute.chargeId)!;
    i.refunds = [refundOn(i, twin.id)];
    const j = judge(i);
    expect(j.verdict.recommendation).toBe('accept');
    expect(owedRefunds(j.evidence).map((r) => r.id)).toEqual(['REF-B']);
    // Once the processor paid it, a refund record that was never updated is not owed again.
    Object.assign(twin, { amountRefunded: twin.amount, refundedAt: '2026-12-01T00:00:00.000Z' });
    expect(judge(i).verdict.recommendation).not.toBe('accept');
  });
});

describe('an incident that charged an order twice', () => {
  const pair = () => {
    const i = inputFor(DUPLICATE);
    return { i, twin: i.charges.find((c) => c.id !== i.dispute.chargeId)! };
  };

  it('is no longer a cause once the extra charge was refunded in full', () => {
    const { i, twin } = pair();
    expect(judge(i).verdict.recommendation).toBe('accept');
    Object.assign(twin, { amountRefunded: twin.amount, refundedAt: '2026-12-01T00:00:00.000Z' });
    const j = judge(i);
    expect(statesOf(j.evidence, 'incident')).toEqual(['duplicate-charge-repaired']);
    expect(j.verdict.recommendation).toBe('fight');
    expect(causingIncident(j.evidence)).toBeNull();
    expect(j.evidence.find((e) => e.type === 'incident')!.note).toMatch(/refunded/);
  });

  it('goes to a person when the extra charge was refunded only in part', () => {
    const { i, twin } = pair();
    twin.amountRefunded = minor(100);
    const j = judge(i);
    expect(statesOf(j.evidence, 'incident')).toEqual(['duplicate-charge-unclear']);
    expect(j.out).toEqual(['investigate', false]);
  });

  it('still stands when three charges were taken and one was refunded', () => {
    const { i, twin } = pair();
    Object.assign(twin, { amountRefunded: twin.amount, refundedAt: '2026-12-01T00:00:00.000Z' });
    addCharge(i, 'ch_third');
    expect(judge(i).verdict.recommendation).toBe('accept');
  });

  it('says nothing about a third charge on the order that it did not touch', () => {
    const { i } = pair();
    const named = i.incidents.find((x) => x.link === 'explicit')!;
    addCharge(i, 'ch_other', { amount: minor(own(i).amount + 500) });
    i.dispute.chargeId = 'ch_other';
    i.dispute.amount = own(i).amount;
    expect(named.chargeIds).not.toContain('ch_other');
    const j = judge(i);
    expect(statesOf(j.evidence, 'incident')).toContain('linked-to-another-charge');
    expect(j.out).toEqual(['investigate', false]);
  });

  it('of any other kind is a cause only for the charge it names', () => {
    const i = inputFor(DELIVERED);
    addCharge(i, 'ch_b');
    i.incidents = [{ key: 'INC-9', title: 'Wrong amounts', effect: 'other', windowStart: i.order!.purchasedAt, windowEnd: null, linkedDeploy: 'DEP-9', link: 'explicit', chargeIds: ['ch_b'] }];
    const j = judge(i);
    expect(j.verdict.recommendation).toBe('fight');
    expect(j.evidence.find((e) => e.type === 'incident')).toMatchObject({ state: 'linked-to-another-charge', note: expect.stringMatching(/another charge/) });
    i.incidents[0]!.chargeIds = [i.dispute.chargeId!];
    expect(judge(i).verdict.recommendation).toBe('accept');
  });
});

describe('the dispute is checked against its own charge', () => {
  it.each([DELIVERED, DUPLICATE, HERO])('in another currency goes to a person (%s)', (orderId) => {
    const i = inputFor(orderId);
    i.refunds = [];
    i.dispute.currency = 'GBP';
    const j = judge(i);
    expect(j.out).toEqual(['investigate', false]);
    expect(j.rules).toContain('currency-differs');
  });

  it('does not mind how the currency is written, and adds nothing when they agree', () => {
    const i = inputFor(DELIVERED);
    const before = collectEvidence(i);
    i.dispute.currency = 'usd';
    expect(collectEvidence(i)).toEqual(before);
    expect(judge(i).out).toEqual(['fight', true]);
  });

  it.each([DELIVERED, DUPLICATE])('for more than the charge took goes to a person (%s)', (orderId) => {
    const i = inputFor(orderId);
    i.dispute.amount = minor(own(i).amount + 1);
    const j = judge(i);
    expect(j.out).toEqual(['investigate', false]);
    expect(j.rules).toContain('charge-mismatch');
  });

  it.each([DELIVERED, DUPLICATE, HERO])('on a different order than the one named goes to a person (%s)', (orderId) => {
    const i = inputFor(orderId);
    own(i).orderId = 'ORD-99999';
    const j = judge(i);
    expect(j.out).toEqual(['investigate', false]);
    expect(j.verdict.why).toMatch(/ORD-99999/);
    expect(statesOf(j.evidence, 'order-pair')).not.toContain('only-charge');
  });
});

describe('a second charge of another amount on the order', () => {
  it('is named, and stops the claim that there is only one', () => {
    const i = inputFor(ONLY_CHARGE);
    expect(judge(i).out).toEqual(['fight', true]);
    addCharge(i, 'ch_b', { amount: minor(own(i).amount + 1) });
    const j = judge(i);
    const pairs = j.evidence.filter((e) => e.type === 'order-pair');
    expect(pairs.map((e) => e.note).join(' ')).not.toMatch(/is the only charge on/);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.note).toMatch(/ch_b/);
    expect(j.out).toEqual(['investigate', false]);
  });

  it('is shown next to a same-amount charge on another order', () => {
    const i = inputFor(ONLY_CHARGE);
    addCharge(i, 'ch_far', { orderId: 'ORD-99999', chargedAt: '2026-01-01T00:00:00.000Z' });
    addCharge(i, 'ch_b', { currency: 'EUR' });
    expect(statesOf(collectEvidence(i), 'order-pair').sort()).toEqual(['distinct', 'other-charge-on-order']);
    expect(judge(i).out).toEqual(['investigate', false]);
  });
});

describe('the signature rule goes by the order, not the disputed part of it', () => {
  it('needs a signature on a part dispute of a high-value order', () => {
    const i = inputFor(UNSIGNED);
    i.dispute.amount = minor(14_999);
    const j = judge(i);
    expect(j.out).toEqual(['investigate', false]);
    expect(j.evaluation.blockers).toContain('Signed proof of delivery');
  });

  it('falls back to the disputed amount on evidence stored before the change', () => {
    const i = inputFor(UNSIGNED);
    const old = collectEvidence(i).map((e) => ({ ...e, meta: { ...e.meta, orderAmount: undefined } })) as EvidenceItem[];
    expect(judgeOn(i, old).out).toEqual(['investigate', false]);
    i.dispute.amount = minor(14_999);
    expect(judgeOn(i, old).out).toEqual(['fight', true]);
  });
});

describe('a purchase taken twice as two orders', () => {
  const twoOrders = (patch: Partial<ChargeRow> = {}) => {
    const i = inputFor(DUPLICATE);
    const twin = i.charges.find((c) => c.id !== i.dispute.chargeId)!;
    Object.assign(twin, { orderId: 'ORD-99999', chargedAt: own(i).chargedAt }, patch);
    i.incidents.find((x) => x.link === 'explicit')!.chargeIds = [i.dispute.chargeId!];
    return i;
  };

  it('is the fault of the incident while neither was refunded', () => {
    expect(judge(twoOrders()).verdict.recommendation).toBe('accept');
  });

  it.each([
    ['in full', { amountRefunded: own(inputFor(DUPLICATE)).amount }],
    ['in part', { amountRefunded: minor(100) }],
    ['twelve minutes later, in full', { amountRefunded: own(inputFor(DUPLICATE)).amount, chargedAt: new Date(Date.parse(own(inputFor(DUPLICATE)).chargedAt) + 12 * 60_000).toISOString() }],
  ])('goes to a person once the other order was refunded %s', (_name, patch) => {
    const j = judge(twoOrders(patch));
    expect(statesOf(j.evidence, 'incident')).toContain('duplicate-charge-unclear');
    expect(j.out).toEqual(['investigate', false]);
    expect(causingIncident(j.evidence)).toBeNull();
  });

  it('is not changed by a refund to somebody else', () => {
    expect(judge(twoOrders({ amountRefunded: own(inputFor(DUPLICATE)).amount, customerId: 'cus_other' })).verdict.recommendation).toBe('accept');
  });
});

describe('what a refund of the other half means for this dispute', () => {
  it('in another currency goes to a person, because it counts as owed here', () => {
    const i = inputFor(DUPLICATE);
    i.refunds = [refundOn(i, i.charges.find((c) => c.id !== i.dispute.chargeId)!.id, { currency: 'GBP' })];
    const j = judge(i);
    expect(j.out).toEqual(['investigate', false]);
    expect(j.rules).toContain('currency-differs');
  });

  it('in another currency on a charge of no concern here is not compared', () => {
    const i = inputFor(DELIVERED);
    addCharge(i, 'ch_b');
    i.refunds = [refundOn(i, 'ch_b', { currency: 'GBP' })];
    const j = judge(i);
    expect(j.rules).not.toContain('currency-differs');
    expect(j.rules).toContain('refund-on-another-charge');
  });
});

describe('evidence stored before refunds carried their charge', () => {
  it('goes by the charge the processor item names', () => {
    const i = inputFor(HERO);
    const old: EvidenceItem[] = collectEvidence(i).map((e) => (e.type === 'refund' ? { ...e, meta: { ...e.meta, chargeId: undefined } } : e)) as EvidenceItem[];
    expect(owedRefunds(old, i.dispute.chargeId).map((r) => r.id)).toEqual([i.refunds[0]!.id]);
    i.dispute.chargeId = 'ch_b';
    expect(owedRefunds(old, 'ch_b')).toEqual([]);
    expect(judgeOn(i, old).verdict.recommendation).toBe('investigate');
  });
});

describe('a refund on another charge that a proactive refund replaced', () => {
  it('is still open there, and a person is told', () => {
    const i = inputFor(HERO);
    addCharge(i, 'ch_b');
    Object.assign(i.refunds[0]!, { status: 'voided', completedAt: null, declineReason: 'Replaced by a proactive refund (INC-1, tracked in SUP-9)' });
    i.dispute.chargeId = 'ch_b';
    i.dispute.reasonCode = 'visa-13.1';
    i.dispute.networkReasonCode = '13.1';
    const j = judge(i);
    expect(statesOf(j.evidence, 'refund')).toEqual(['open-on-another-charge']);
    expect(j.rules).toContain('refund-on-another-charge');
  });
});

describe('an incident that dropped refunds on two charges of the order', () => {
  it('is repaired for the charge whose own refund was paid', () => {
    const i = inputFor(HERO);
    const mine = i.refunds[0]!;
    Object.assign(own(i), { amountRefunded: mine.amount, refundedAt: '2026-11-20T00:00:00.000Z' });
    addCharge(i, 'ch_b');
    i.refunds.push({ ...structuredClone(mine), id: 'REF-B', chargeId: 'ch_b' });
    const j = judge(i);
    expect(statesOf(j.evidence, 'incident')).toContain('dropped-refund-repaired');
    expect(causingIncident(j.evidence)).toBeNull();
    expect(j.rules).toContain('refund-on-another-charge');
    expect(j.rules).not.toContain('incident-linked');
  });
});

describe('a credit that may have paid this refund or a queued one on the same charge (D-43)', () => {
  const both = (credited: number, baseline?: number) => {
    const i = inputFor(HERO);
    const half = minor(i.dispute.amount / 2);
    Object.assign(i.refunds[0]!, { amount: half });
    i.refunds.push(refundOn(i, i.dispute.chargeId!, {
      id: 'REF-Q', amount: half, status: 'voided', declineReason: 'Replaced by a proactive refund (INC-9, tracked in SUP-9)',
      ...(baseline === undefined ? {} : { queued: { incidentKey: 'INC-9', credited: baseline } }),
    }));
    own(i).amountRefunded = minor(credited * half);
    i.dispute.amount = half;
    return i;
  };

  it('is neither settled nor missing, so a person decides', () => {
    const j = judge(both(1, 0));
    expect(statesOf(j.evidence, 'processor-refund')).toContain('settlement-unclear');
    expect(statesOf(j.evidence, 'incident')).toContain('caused-partial-refund');
    expect(j.out).toEqual(['investigate', false]);
    expect(j.evidence.find((e) => e.state === 'settlement-unclear')!.note).toContain('do not show which refund');
    expect(describeState('settlement-unclear')).not.toBe('settlement unclear');
  });

  it('is settled once the credit covers both, or came before the refund was queued', () => {
    expect(statesOf(judge(both(2, 0)).evidence, 'processor-refund')).toContain('settled');
    expect(statesOf(judge(both(1, inputFor(HERO).dispute.amount / 2)).evidence, 'processor-refund')).toContain('settled');
    expect(statesOf(judge(both(1)).evidence, 'processor-refund')).toContain('settled');
  });
});
