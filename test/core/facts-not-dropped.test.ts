// A fact a person would need to check is never dropped because the reason code does not ask for it, because
// another item was cited first, or because a date is missing. A fact about another charge neither helps nor
// hurts. Each case starts from one real demo order with complete proof, and changes one thing.
import { describe, expect, it } from 'vitest';
import { challengeDispute } from '../../src/core/challenge/challenge';
import { collectEvidence } from '../../src/core/collect';
import { demoKeys, generateWorld, observeWorld } from '../../src/core/demo';
import { buildDefensePack } from '../../src/core/pack';
import { evaluateDispute } from '../../src/core/rubric/evaluate';
import type { ChargeRow, CollectInput, ObservedRefund } from '../../src/core/sources/types';
import { minor, type EvidenceType } from '../../src/core/types';
import { finalVerdict } from '../../src/core/verdict';

const world = generateWorld({ seed: 20261126, now: '2026-12-18T00:00:00.000Z' });
const observed = observeWorld(world, demoKeys(world));

const BOUGHT = '2026-10-01T00:00:00.000Z';
const BEFORE = '2026-10-22T00:00:00.000Z';
const RECEIVED = '2026-11-20T00:00:00.000Z';
const AFTER = '2026-12-01T00:00:00.000Z';
const FIGHT = ['fight', true];
const PERSON = ['investigate', false];
const ALL = ['visa-13.1', 'visa-13.3', 'visa-13.6', 'visa-12.6.1', 'visa-10.4', 'visa-13.2'];
const NOT_CHARGED_TWICE = ALL.filter((r) => r !== 'visa-12.6.1');

/** A $100 charge with everything any reason asks for, and no refund, incident or ticket. */
function proven(reason: string): CollectInput {
  const i = structuredClone(observed.find((o) => o.dispute.orderId === 'ORD-10252')!.input);
  const charge = i.charges.find((c) => c.id === i.dispute.chargeId)!;
  Object.assign(i.dispute, { reasonCode: reason, network: 'visa', networkReasonCode: reason.replace('visa-', ''), amount: minor(10_000), receivedAt: RECEIVED, purchasedAt: BOUGHT });
  Object.assign(charge, { amount: minor(10_000), amountRefunded: minor(0), refundedAt: null, chargedAt: BOUGHT });
  Object.assign(i.order!, {
    amount: minor(10_000), purchasedAt: BOUGHT, shipStatus: 'delivered', deliveredAt: '2026-10-05T00:00:00.000Z', addressMatch: true, signedBy: 'A. Person', signatureNameMatch: true,
    descriptionMatches: true, threeDS: 'authenticated', subscriptionCancelledAt: '2026-10-20T00:00:00.000Z', termsAcceptedVersion: null,
  });
  return Object.assign(i, { charges: [charge], refunds: [], incidents: [], tickets: [] });
}

const own = (i: CollectInput): ChargeRow => i.charges.find((c) => c.id === i.dispute.chargeId)!;
const addCharge = (i: CollectInput, id: string, patch: Partial<ChargeRow> = {}) => void i.charges.push({ ...own(i), id, amountRefunded: minor(0), refundedAt: null, ...patch });
const refund = (i: CollectInput, id: string, status: ObservedRefund['status'], patch: Partial<ObservedRefund> = {}): ObservedRefund => ({
  id, orderId: i.order!.id, chargeId: own(i).id, amount: minor(10_000), currency: 'USD', status, requestedAt: '2026-10-20T00:00:00.000Z', approvedAt: status === 'requested' ? null : '2026-10-21T00:00:00.000Z',
  completedAt: status === 'completed' ? BEFORE : null, declineReason: null, ticketKey: null, linkedIncident: null, linkedDeploy: null, ...patch,
});
const say = (i: CollectInput, text: string, author: 'customer' | 'unconfirmed' = 'customer') =>
  void (i.tickets = [{ key: 'SUP-1', orderId: i.order!.id, createdAt: '2026-11-10T00:00:00.000Z', messages: [{ author, at: '2026-11-10T00:00:00.000Z', text }] }]);
const chargedTwiceBy = (i: CollectInput) =>
  void (i.incidents = [{ key: 'INC-3', title: 'Payment retries', effect: 'duplicate-charges', link: 'explicit', chargeIds: [own(i).id], windowStart: '2026-09-30T00:00:00.000Z', windowEnd: '2026-10-25T00:00:00.000Z', linkedDeploy: 'DEP-3' }]);
/** Half of the charge refunded in time and confirmed, half asked for a second time. The dispute is for one half. */
const twoRefunds = (i: CollectInput, second: ObservedRefund['status'], patch: Partial<ObservedRefund> = {}) => {
  i.dispute.amount = minor(5000);
  Object.assign(own(i), { amountRefunded: minor(5000), refundedAt: BEFORE });
  i.refunds = [refund(i, 'REF-A', 'completed', { amount: minor(5000) }), refund(i, 'REF-B', second, { amount: minor(5000), ...patch })];
};

const judge = (i: CollectInput) => {
  const evidence = collectEvidence(i);
  const evaluation = evaluateDispute(i.dispute, evidence);
  const challenge = challengeDispute(i.dispute, evidence, evaluation);
  const verdict = finalVerdict(evaluation, challenge);
  return { evidence, evaluation, challenge, verdict, out: [verdict.recommendation, verdict.canSubmit], item: (type: EvidenceType) => evidence.find((e) => e.type === type) };
};

describe('the starting point', () => {
  it.each(ALL)('%s is a Fight that can be submitted', (reason) => {
    const j = judge(proven(reason));
    expect(j.out).toEqual(FIGHT);
    expect(j.challenge.findings).toEqual([]);
  });
});

describe('a fact the reason code does not ask about', () => {
  it.each(NOT_CHARGED_TWICE)("%s: an incident's extra charge, refunded only in part, goes to a person (GATE-1)", (reason) => {
    const i = proven(reason);
    chargedTwiceBy(i);
    addCharge(i, 'ch_b', { amountRefunded: minor(5000) });
    const j = judge(i);
    expect(j.out).toEqual(PERSON);
    const f = j.challenge.findings.find((x) => x.evidence.some((e) => e.source.key === 'INC-3'))!;
    expect(f).toMatchObject({ severity: 'weakens', detail: expect.stringMatching(/check what is still owed/) });
    // With nothing refunded the customer is right, whatever the reason: a part refund must not be worth a Fight.
    i.charges[1]!.amountRefunded = minor(0);
    expect(judge(i).verdict.recommendation).toBe('accept');
  });

  it.each(ALL)("%s: an incident's extra charge, refunded only after the dispute or on no recorded date, goes to a person", (reason) => {
    for (const refundedAt of [AFTER, null]) {
      const i = proven(reason);
      chargedTwiceBy(i);
      addCharge(i, 'ch_b', { amountRefunded: minor(10_000), refundedAt });
      const j = judge(i);
      expect([reason, refundedAt, ...j.out]).toEqual([reason, refundedAt, ...PERSON]);
      expect(j.challenge.findings.some((f) => f.severity !== 'note' && f.evidence.some((e) => e.source.key === 'INC-3'))).toBe(true);
      i.charges[1]!.refundedAt = BEFORE;
      expect([reason, ...judge(i).out]).toEqual([reason, ...FIGHT]);
    }
  });

  it('an incident that took a charge three times is over only when two of them were back before the dispute', () => {
    const i = proven('visa-13.1');
    chargedTwiceBy(i);
    addCharge(i, 'ch_b', { amountRefunded: minor(10_000), refundedAt: BEFORE });
    addCharge(i, 'ch_c', { amountRefunded: minor(10_000), refundedAt: AFTER });
    expect(judge(i).out).toEqual(PERSON);
    i.charges[2]!.refundedAt = BEFORE;
    expect(judge(i).out).toEqual(FIGHT);
  });

  it.each(ALL)('%s: a refund request on this charge that nobody decided goes to a person (GATE-3)', (reason) => {
    const i = proven(reason);
    i.refunds = [refund(i, 'REF-B', 'requested')];
    const j = judge(i);
    expect(j.out).toEqual(PERSON);
    expect(j.challenge.findings.map((f) => f.title)).toContain('A refund request is waiting for a decision');
  });

  it.each([
    ['cancelled by someone', 'voided', {}],
    ['cancelled for another dispute', 'voided', { declineReason: 'Settled by accepting the chargeback on DSP-9' }],
    ['replaced by a queued one', 'voided', { declineReason: 'Replaced by a proactive refund (INC-1)' }],
    ['paid after the dispute', 'completed', { completedAt: AFTER }],
    ['sent on no recorded date', 'completed', { completedAt: null }],
  ] as const)('a refund on this charge %s goes to a person on every reason', (_what, status, patch) => {
    for (const reason of ALL) {
      const i = proven(reason);
      i.refunds = [refund(i, 'REF-B', status, patch)];
      if (status === 'completed') Object.assign(own(i), { amountRefunded: minor(10_000), refundedAt: AFTER });
      const j = judge(i);
      expect([reason, ...j.out]).toEqual([reason, ...PERSON]);
      expect(j.challenge.findings.some((f) => f.severity !== 'note' && f.evidence.some((e) => e.meta?.refundId === 'REF-B'))).toBe(true);
    }
  });

  it.each(ALL)('%s: "my refund still hasn\'t arrived" with none on record goes to a person, whoever wrote it (GATE-4)', (reason) => {
    for (const author of ['customer', 'unconfirmed'] as const) {
      const i = proven(reason);
      say(i, "My refund still hasn't arrived", author);
      const j = judge(i);
      expect(j.out).toEqual(PERSON);
      expect(j.challenge.findings.map((f) => f.detail).join()).toMatch(/SUP-1/);
    }
  });
});

describe('a cancelled refund on a charge the processor refunded in full before the dispute', () => {
  const VOIDED = [
    ['entered twice', { declineReason: 'Entered twice' }],
    ['replaced by a queued one', { declineReason: 'Replaced by a proactive refund (INC-1)' }],
    ['settled by a dispute', { declineReason: 'Settled by accepting the chargeback on DSP-9' }],
    ['dropped by an incident, then issued again', { declineReason: 'Issued again', linkedIncident: 'INC-1' }],
  ] as const;
  /** REF-A was cancelled and REF-B paid the whole charge in its place. */
  const issuedAgain = (reason: string, patch: Partial<ObservedRefund>, refundedAt: string | null = BEFORE) => {
    const i = proven(reason);
    Object.assign(own(i), { amountRefunded: minor(10_000), refundedAt });
    i.refunds = [refund(i, 'REF-A', 'voided', patch), refund(i, 'REF-B', 'completed')];
    if (patch.linkedIncident) i.incidents = [{ key: 'INC-1', title: 'Refund worker', effect: 'dropped-refunds', link: 'explicit', windowStart: BOUGHT, windowEnd: null, linkedDeploy: null }];
    return i;
  };

  it.each(VOIDED)('%s: leaves nothing to owe, so it does not stop a Fight', (_what, patch) => {
    for (const reason of ALL) {
      const j = judge(issuedAgain(reason, patch));
      expect([reason, ...j.out]).toEqual([reason, ...FIGHT]);
      expect(j.challenge.findings).toEqual([]);
      expect(j.item('refund')).toMatchObject({ state: 'voided-nothing-owed', meta: { refundId: 'REF-A' } });
    }
  });

  it.each(VOIDED)('%s: still goes to a person when that refund came late, has no date or was only part of the charge', (_what, patch) => {
    for (const reason of ALL) {
      expect([reason, ...judge(issuedAgain(reason, patch, AFTER)).out]).toEqual([reason, ...PERSON]);
      expect([reason, ...judge(issuedAgain(reason, patch, null)).out]).toEqual([reason, ...PERSON]);
      const part = issuedAgain(reason, patch);
      own(part).amount = minor(12_000);
      expect([reason, ...judge(part).out]).toEqual([reason, ...PERSON]);
    }
  });

  it('answers "credit not processed" when several refunds made up the whole charge', () => {
    const i = issuedAgain('visa-13.6', { declineReason: 'Sent in two parts' });
    i.refunds = [i.refunds[0]!, refund(i, 'REF-B', 'completed', { amount: minor(5000) }), refund(i, 'REF-C', 'completed', { amount: minor(5000) })];
    expect(judge(i).out).toEqual(FIGHT);
  });
});

it.each(ALL)('%s: one sentence from the customer is one finding', (reason) => {
  for (const text of ["My refund still hasn't arrived", 'You promised me a refund', 'I want a refund please']) {
    const i = proven(reason);
    say(i, text);
    const quoting = judge(i).challenge.findings.filter((f) => f.evidence.some((e) => e.source.key === 'SUP-1'));
    expect([text, quoting.length <= 1]).toEqual([text, true]);
  }
});

describe('a fact behind another item', () => {
  it('a duplicate refunded after the dispute is seen next to an unrelated earlier order (GATE-2)', () => {
    const i = proven('visa-12.6.1');
    addCharge(i, 'ch_b', { amountRefunded: minor(10_000), refundedAt: AFTER });
    expect(judge(i).out).toEqual(PERSON);
    addCharge(i, 'ch_c', { orderId: 'ORD-2', chargedAt: '2026-09-28T12:00:00.000Z' });
    const j = judge(i);
    expect(j.out).toEqual(PERSON);
    expect(j.challenge.findings.map((f) => f.rule)).toEqual(['evidence-after-dispute']);
    expect(j.challenge.findings[0]!.evidence.map((e) => e.source.key)).toEqual(['charges/ch_b']);
  });

  it('a duplicate refunded after the dispute is seen next to one refunded in time (GATE-2)', () => {
    const i = proven('visa-12.6.1');
    addCharge(i, 'ch_b', { amountRefunded: minor(10_000), refundedAt: BEFORE });
    expect(judge(i).out).toEqual(FIGHT);
    addCharge(i, 'ch_c', { amountRefunded: minor(10_000), refundedAt: AFTER });
    expect(judge(i).out).toEqual(PERSON);
  });

  it.each(['visa-13.1', 'visa-13.3', 'visa-13.6'])('%s: a credit paid in time does not hide a second refund still to be decided (GATE-3)', (reason) => {
    const i = proven(reason);
    // The whole charge is back, so the credit is a full one.
    Object.assign(own(i), { amountRefunded: minor(10_000), refundedAt: BEFORE });
    i.refunds = [refund(i, 'REF-A', 'completed'), refund(i, 'REF-B', 'requested')];
    const j = judge(i);
    expect(j.evaluation.checks[0]).toMatchObject({ id: 'credit-issued', status: 'met' });
    expect(j.out).toEqual(PERSON);
  });
});

describe('a missing date', () => {
  it('a refund of the extra charge with no date is not known to be in time (GATE-7)', () => {
    const i = proven('visa-12.6.1');
    addCharge(i, 'ch_b', { amountRefunded: minor(10_000) });
    const j = judge(i);
    expect(j.out).toEqual(PERSON);
    expect(j.item('order-pair')).toMatchObject({ state: 'duplicate-refunded', meta: { settledAt: null } });
    expect(j.challenge.findings[0]!.detail).toMatch(/no date/);
  });

  it('a delivery with no date is not proof, and neither it nor the signature shows the purchase date (GATE-8)', () => {
    const i = proven('visa-13.1');
    i.order!.deliveredAt = null;
    const j = judge(i);
    expect(j.out).toEqual(PERSON);
    for (const type of ['delivery', 'delivery-signature'] as const) {
      expect(j.item(type)).toMatchObject({ at: RECEIVED, note: expect.stringMatching(/no .*date/i) });
    }
    expect(j.item('delivery')!.state).toBe('delivered-date-unknown');
    expect(j.item('delivery-signature')!.state).toBe('signed-date-unknown');
  });

  it('a description check with no delivery date is not proof, and does not show the purchase date', () => {
    const i = proven('visa-13.3');
    i.order!.deliveredAt = null;
    const j = judge(i);
    expect(j.out).toEqual(PERSON);
    expect(j.item('product-description')).toMatchObject({ state: 'matches-date-unknown', at: RECEIVED, note: expect.stringMatching(/no .*date/i) });
    // One that failed is still said.
    i.order!.descriptionMatches = false;
    expect(judge(i).item('product-description')).toMatchObject({ state: 'differs-from-delivered', at: RECEIVED });
  });

  it('a signature by someone else is still said when it has no date (GATE-8)', () => {
    const i = proven('visa-13.1');
    Object.assign(i.order!, { deliveredAt: null, signatureNameMatch: false });
    const j = judge(i);
    expect(j.item('delivery-signature')).toMatchObject({ state: 'signature-name-mismatch', at: RECEIVED });
    expect(j.challenge.findings.map((f) => f.rule)).toContain('delivery-mismatch');
  });

  it('a delivery to another address is still said when it has no date (GATE-8)', () => {
    const i = proven('visa-13.1');
    Object.assign(i.order!, { deliveredAt: null, addressMatch: false });
    expect(judge(i).challenge.findings.map((f) => f.rule)).toContain('delivery-mismatch');
  });
});

describe('a closed refund on another charge of the order (GATE-5)', () => {
  const CLOSED: [string, Partial<ObservedRefund>, Partial<ChargeRow>][] = [
    ['settled by the dispute on it', { status: 'voided', declineReason: 'Settled by accepting the chargeback on DSP-9' }, {}],
    ['cancelled with no reason', { status: 'voided' }, {}],
    ['paid after this dispute', { status: 'completed', completedAt: AFTER }, { amountRefunded: minor(3000), refundedAt: AFTER }],
    ['paid on no recorded date', { status: 'completed', completedAt: null }, { amountRefunded: minor(3000) }],
  ];
  const withOther = (reason: string, patch: Partial<ObservedRefund>, charge: Partial<ChargeRow>) => {
    const i = proven(reason);
    addCharge(i, 'ch_b', { amount: minor(3000), ...charge });
    i.refunds = [refund(i, 'REF-B', patch.status!, { chargeId: 'ch_b', amount: minor(3000), ...patch })];
    return i;
  };

  it.each(CLOSED)('%s: does not stop a proven dispute', (_what, patch, charge) => {
    for (const reason of ['visa-13.1', 'visa-13.3', 'visa-10.4', 'visa-13.2']) {
      const j = judge(withOther(reason, patch, charge));
      expect([reason, ...j.out]).toEqual([reason, ...FIGHT]);
      expect(j.challenge.findings).toEqual([]);
      expect(j.item('refund')).toMatchObject({ state: 'closed-on-another-charge', note: expect.stringMatching(/ch_b, not the disputed charge/) });
    }
  });

  it.each(CLOSED)('%s: is not the answer to "credit not processed" either', (_what, patch, charge) => {
    const i = withOther('visa-13.6', patch, charge);
    expect(judge(i).out).toEqual(PERSON);
    // Nor does it get in the way of this charge's own record, which is the one cited.
    i.refunds.push(refund(i, 'REF-C', 'declined', { declineReason: 'Outside the 30-day window' }));
    const j = judge(i);
    expect(j.out).toEqual(FIGHT);
    expect(j.evaluation.checks[0]!.evidence!.source.key).toBe('refunds/REF-C');
  });

  it('marked as sent there, when the processor does not have that charge, is still for a person', () => {
    const i = withOther('visa-13.1', { status: 'completed', completedAt: AFTER }, {});
    i.charges.pop();
    expect(judge(i).out).toEqual(PERSON);
  });
});

it('an incident that names this charge is not over because its refund on another charge was paid', () => {
  const i = proven('visa-13.1');
  addCharge(i, 'ch_b', { amountRefunded: minor(10_000), refundedAt: BEFORE });
  i.refunds = [refund(i, 'REF-B', 'completed', { chargeId: 'ch_b', linkedIncident: 'INC-1' })];
  i.incidents = [{ key: 'INC-1', title: 'Refund worker', effect: 'dropped-refunds', link: 'explicit', windowStart: BOUGHT, windowEnd: null, linkedDeploy: null }];
  expect(judge(i).out).toEqual(FIGHT);
  i.incidents[0]!.chargeIds = [own(i).id];
  expect(judge(i).out).toEqual(PERSON);
});

describe('what the panel and the pack say', () => {
  it('never shows the refund policy as the cancellation terms the customer agreed to (GATE-6)', () => {
    const cancelled = observed.filter((o) => o.dispute.reasonCode === 'visa-13.2');
    expect(cancelled).toHaveLength(2);
    for (const o of cancelled) {
      const j = judge(structuredClone(o.input));
      expect(o.input.order!.termsAcceptedVersion).toBeTruthy();
      expect(j.item('policy')).toBeUndefined();
      expect(j.evaluation.checks.find((c) => c.id === 'policy')).toMatchObject({ status: 'missing', required: false });
    }
  });

  it('does not say accepting pays twice while another refund on the charge is unpaid (GATE-9)', () => {
    const i = proven('visa-13.6');
    twoRefunds(i, 'approved');
    const j = judge(i);
    expect(j.out).toEqual(PERSON);
    expect(j.verdict.why).not.toMatch(/twice/);
    expect(j.verdict.why).toMatch(/\$50\.00.*REF-B/);
    // Nor when the other one was marked as sent and never reached the card.
    twoRefunds(i, 'completed', { completedAt: '2026-10-23T00:00:00.000Z' });
    const sent = judge(i);
    expect(sent.out).toEqual(PERSON);
    expect(sent.challenge.findings[0]!.rule).toBe('refund-not-settled');
    expect(sent.verdict.why).not.toMatch(/twice/);
    expect(sent.verdict.why).toMatch(/\$50\.00.*REF-B/);
    // With nothing else open on the charge, the plain sentence stands.
    i.refunds.pop();
    i.refunds[0]!.status = 'voided';
    own(i).amount = minor(5000);
    expect(judge(i).verdict.why).toMatch(/twice/);
  });
});

describe('a refund of part of a charge, and a dispute of part of it (EV-1)', () => {
  /** `back` of the $100 went back in time, in these refunds, and `amount` is disputed. Nothing else proves the case. */
  const partly = (reason: string, amount: number, ...back: number[]) => {
    const i = proven(reason);
    i.dispute.amount = minor(amount);
    Object.assign(own(i), { amountRefunded: minor(back.reduce((a, b) => a + b, 0)), refundedAt: BEFORE });
    i.refunds = back.map((b, n) => refund(i, `REF-${n + 1}`, 'completed', { amount: minor(b) }));
    Object.assign(i.order!, { shipStatus: 'lost', deliveredAt: null, signedBy: null, descriptionMatches: false });
    return i;
  };
  const CREDIT = ['visa-13.1', 'visa-13.3', 'visa-13.6'];

  it.each(CREDIT)('%s: the refund of one part does not answer a dispute that can be about another', (reason) => {
    // The other half; 60 of 100, which overlap in part; and a small part of a large refund.
    for (const [amount, back] of [[5000, 5000], [6000, 6000], [1000, 9900]] as const) {
      const j = judge(partly(reason, amount, back));
      expect([reason, amount, ...j.out]).toEqual([reason, amount, ...PERSON]);
      expect(j.evaluation.checks.map((c) => c.id)).not.toContain('credit-issued');
    }
  });

  it.each(CREDIT)('%s: the whole charge back answers a dispute of any part, in one refund or several', (reason) => {
    for (const amount of [1000, 5000, 10_000]) {
      for (const back of [[10_000], [5000, 5000], [3000, 6000, 1000]]) {
        const j = judge(partly(reason, amount, ...back));
        expect([reason, amount, back, ...j.out]).toEqual([reason, amount, back, ...FIGHT]);
        for (let n = 1; n <= back.length; n++) expect(j.verdict.why).toContain(`REF-${n}`);
      }
    }
    // One of several parts not confirmed by the processor is not a full credit.
    const short = partly(reason, 10_000, 5000, 5000);
    own(short).amountRefunded = minor(5000);
    expect(judge(short).out).toEqual(PERSON);
  });

  it('a proven delivery still wins next to a refund of part, and the panel claims no full credit', () => {
    const i = partly('visa-13.1', 5000, 5000);
    Object.assign(i.order!, { shipStatus: 'delivered', deliveredAt: '2026-10-05T00:00:00.000Z', signedBy: 'A. Person' });
    const j = judge(i);
    expect(j.out).toEqual(FIGHT);
    expect(j.verdict.why).not.toMatch(/credit|full amount/i);
  });

  it('on credit not processed the finding gives all three amounts', () => {
    const f = judge(partly('visa-13.6', 5000, 6000)).challenge.findings;
    expect(f.map((x) => x.rule)).toEqual(['credit-unconfirmed']);
    expect(f[0]!.detail).toMatch(/\$60\.00 of the \$100\.00 charged.*\$50\.00/);
  });

  it.each(['visa-13.1', 'visa-13.3', 'visa-10.4', 'visa-13.2'])('%s: a refund still owed for one part does not concede a dispute that can be about another', (reason) => {
    for (const patch of [{ status: 'approved' }, { status: 'completed' }, { status: 'voided', declineReason: 'Replaced by a proactive refund (INC-1)', linkedIncident: 'INC-1' }] as const) {
      const owed = (amount: number) => {
        const i = proven(reason);
        i.dispute.amount = minor(amount);
        i.refunds = [refund(i, 'REF-1', patch.status, { amount: minor(amount), ...patch })];
        if (patch.status === 'voided') i.incidents = [{ key: 'INC-1', title: 'Refund worker', effect: 'dropped-refunds', link: 'explicit', windowStart: BOUGHT, windowEnd: null, linkedDeploy: null }];
        return judge(i);
      };
      const part = owed(5000);
      expect([reason, patch.status, ...part.out]).toEqual([reason, patch.status, ...PERSON]);
      expect(part.challenge.findings.map((f) => f.rule)).toContain('refund-for-another-part');
      // The whole charge owed and disputed is still an Accept.
      expect([reason, patch.status, owed(10_000).out[0]]).toEqual([reason, patch.status, 'accept']);
    }
  });

  it('credit not processed asks for the very refund that is owed, so a part of the charge is still an Accept', () => {
    const i = proven('visa-13.6');
    i.dispute.amount = minor(5000);
    i.refunds = [refund(i, 'REF-1', 'approved', { amount: minor(5000) })];
    expect(judge(i).out[0]).toBe('accept');
  });

  it('does not say accepting pays twice when the disputed part may not be the refunded one', () => {
    const i = partly('visa-13.1', 5000, 5000);
    i.refunds = [];
    const { why } = judge(i).verdict;
    expect(why).not.toMatch(/twice|leaves/);
    expect(why).toMatch(/\$50\.00 refunded of the \$100\.00 charged/);
  });
});

describe('evidence from after the dispute (EV-2)', () => {
  const RECEIPT = 'I received the parcel, thank you';
  const ticket = (key: string, opened: string, at: string) => ({ key, orderId: 'ORD-10252', createdAt: opened, messages: [{ author: 'customer' as const, at, text: RECEIPT }] });

  it('is a note, also for the pack, when nothing required rests on it', () => {
    const i = proven('visa-13.1');
    i.tickets = [ticket('SUP-1', AFTER, AFTER)];
    const j = judge(i);
    expect(j.out).toEqual(FIGHT);
    expect(j.challenge.findings.map((f) => [f.rule, f.severity, f.evidence[0]!.source.key])).toEqual([['evidence-after-dispute', 'note', 'SUP-1']]);
  });

  it('is not cited when evidence from before the dispute meets the same item', () => {
    const i = proven('visa-13.1');
    i.tickets = [ticket('SUP-1', '2026-10-08T00:00:00.000Z', AFTER), ticket('SUP-2', '2026-10-10T00:00:00.000Z', '2026-10-10T00:00:00.000Z')];
    const j = judge(i);
    expect(j.evaluation.checks.find((c) => c.id === 'customer-ack')!.evidence!.source.key).toBe('SUP-2');
    expect(j.out).toEqual(FIGHT);
    expect(j.challenge.findings).toEqual([]);
  });

  it('still stops a Fight that rests on it', () => {
    const i = proven('visa-13.1');
    i.order!.deliveredAt = AFTER;
    const j = judge(i);
    expect(j.out).toEqual(PERSON);
    expect(j.challenge.findings.map((f) => f.severity)).toContain('weakens');
  });

  it.each(['visa-13.1', 'visa-13.3'])('%s: a parcel that arrives late takes nothing from a full credit paid in time', (reason) => {
    const i = proven(reason);
    Object.assign(own(i), { amountRefunded: minor(10_000), refundedAt: BEFORE });
    i.refunds = [refund(i, 'REF-1', 'completed')];
    i.order!.deliveredAt = AFTER;
    expect(judge(i).out).toEqual(FIGHT);
  });

  it.each(NOT_CHARGED_TWICE)('%s: a refund asked for after the dispute and declined leaves the case as it was', (reason) => {
    const i = proven(reason);
    i.refunds = [refund(i, 'REF-1', 'declined', { requestedAt: AFTER, approvedAt: null })];
    expect([reason, ...judge(i).out]).toEqual([reason, ...FIGHT]);
  });

  it('a later order for the same amount is still a separate order', () => {
    const i = proven('visa-12.6.1');
    addCharge(i, 'ch_b', { orderId: 'ORD-2', chargedAt: AFTER });
    expect(judge(i).out).toEqual(FIGHT);
  });

  it.each(['visa-13.1', 'visa-13.3', 'visa-13.6'])('%s: a refund declined after the dispute is cited before a closed one on another charge (PA-1)', (reason) => {
    for (const [status, amountRefunded] of [['voided', 0], ['completed', 3000]] as const) {
      const i = proven(reason);
      addCharge(i, 'ch_b', { amount: minor(3000), amountRefunded: minor(amountRefunded), refundedAt: amountRefunded ? BEFORE : null });
      i.refunds = [refund(i, 'REF-OTHER', status, { chargeId: 'ch_b', amount: minor(3000) }), refund(i, 'REF-OWN', 'declined', { requestedAt: AFTER, approvedAt: null })];
      const j = judge(i);
      expect([reason, status, ...j.out]).toEqual([reason, status, ...FIGHT]);
      expect(j.evaluation.checks.find((c) => c.evidence?.type === 'refund')!.evidence!.source.key).toBe('refunds/REF-OWN');
    }
  });

  it('is never called unneeded while the checklist lists it as required: a full credit is all a Fight then needs (PA-2)', () => {
    const i = proven('visa-13.1');
    i.order!.amount = minor(20_000); // above the signature threshold
    Object.assign(own(i), { amountRefunded: minor(10_000), refundedAt: BEFORE });
    i.refunds = [refund(i, 'REF-1', 'completed')];
    i.order!.deliveredAt = AFTER;
    const j = judge(i);
    expect(j.out).toEqual(FIGHT);
    expect(j.evaluation.checks.filter((c) => c.required).map((c) => c.id)).toEqual(['credit-issued']);
    expect(j.evaluation.checks.filter((c) => c.status === 'met').map((c) => c.id)).toEqual(expect.arrayContaining(['delivery-proof', 'signed-pod', 'refund-status']));
    expect(j.evaluation.coverage).toEqual({ met: 1, total: 1, label: 'Strong' });
    const [note, ...rest] = j.challenge.findings;
    expect(rest).toEqual([]);
    expect(note).toMatchObject({ severity: 'note', detail: expect.stringMatching(/^orders\/ORD-10252 was recorded after .* no required item rests on it\.$/) });
    // The pack prints that note, so it says which of its items are only support.
    const pack = buildDefensePack({ issueKey: 'DSP-1', dispute: i.dispute, ...j, builtAt: AFTER });
    if (!pack.ok) throw new Error(pack.reason);
    expect(pack.requirements.filter((r) => !r.label.endsWith(' (supporting)')).map((r) => r.label)).toEqual(['Credit issued before the dispute']);
  });
});

describe('a charge in another currency than its dispute (PA-3)', () => {
  /** 18,900 yen were charged and the dispute says $120.00. No sentence may call yen dollars, or compare the two. */
  const yen = (reason: string, refunds: (i: CollectInput) => ObservedRefund[], back = 0) => {
    const i = proven(reason);
    i.dispute.amount = minor(12_000);
    Object.assign(own(i), { currency: 'JPY', amount: minor(18_900), amountRefunded: minor(back), refundedAt: back ? BEFORE : null });
    i.refunds = refunds(i);
    return i;
  };
  const linked = (i: CollectInput): CollectInput => Object.assign(i, { incidents: [{ key: 'INC-1', title: 'Refund worker', effect: 'dropped-refunds', link: 'explicit', windowStart: BOUGHT, windowEnd: null, linkedDeploy: null }] });

  it.each(ALL)('%s: goes to a person, and no amount is shown in the wrong currency', (reason) => {
    const cases: Record<string, CollectInput> = {
      owed: yen(reason, (i) => [refund(i, 'REF-1', 'approved', { amount: minor(9000), currency: 'JPY' })]),
      dropped: linked(yen(reason, (i) => [refund(i, 'REF-1', 'approved', { amount: minor(9000), currency: 'JPY', linkedIncident: 'INC-1' })])),
      'never received': yen(reason, (i) => [refund(i, 'REF-1', 'completed', { amount: minor(9000), currency: 'JPY' })]),
      'part back, less than the number disputed': yen(reason, (i) => [refund(i, 'REF-1', 'completed', { amount: minor(9000), currency: 'JPY' })], 9000),
      'part back, more than the number disputed': yen(reason, (i) => [refund(i, 'REF-1', 'completed', { amount: minor(13_000), currency: 'JPY' })], 13_000),
      'refund recorded in dollars': yen(reason, (i) => [refund(i, 'REF-1', 'completed', { amount: minor(12_000) })], 12_000),
      'credit nothing explains': yen(reason, () => [], 9000),
      'paid short': yen(reason, (i) => [refund(i, 'REF-1', 'completed', { amount: minor(18_900), currency: 'JPY' })], 9000),
    };
    for (const [what, i] of Object.entries(cases)) {
      const j = judge(i);
      expect([reason, what, ...j.out]).toEqual([reason, what, ...PERSON]);
      expect([what, j.evaluation.checks.map((c) => c.id).includes('credit-issued')]).toEqual([what, false]);
      const said = [j.verdict.why, ...j.challenge.findings.map((f) => f.detail)].join('\n');
      expect([what, (said.match(/\$[\d,.]*\d/g) ?? []).filter((a) => a !== '$120.00')]).toEqual([what, []]);
      expect([what, said]).toEqual([what, expect.not.stringMatching(/less than the disputed|twice/)]);
      expect(j.challenge.findings.map((f) => f.rule)).not.toContain('refund-for-another-part');
    }
  });
});
