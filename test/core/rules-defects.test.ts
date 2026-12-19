// Defects from the stress sweep (D1 to D7, N1 to N7) and the review that followed, each as a plain unit test.
import { describe, expect, it } from 'vitest';
import { challengeDispute } from '../../src/core/challenge/challenge';
import { classifyMessage } from '../../src/core/classify/lexicon';
import { causingIncident, clusterDisputes, type DisputeCase } from '../../src/core/cluster/cluster';
import { bulkAcceptBlock, planClusterActions, type PlanCase } from '../../src/core/cluster/plan';
import { blastRadius } from '../../src/core/cluster/cluster';
import { collectEvidence } from '../../src/core/collect';
import { demoKeys, generateWorld, observeWorld } from '../../src/core/demo';
import { evaluateDispute } from '../../src/core/rubric/evaluate';
import { describeReason } from '../../src/core/rubric/reasons';
import { describeState } from '../../src/core/rubric/states';
import type { CollectInput } from '../../src/core/sources/types';
import { minor, type EvidenceItem } from '../../src/core/types';
import { finalVerdict } from '../../src/core/verdict';

const world = generateWorld({ seed: 20261126, now: '2026-12-18T00:00:00.000Z' });
const observed = observeWorld(world, demoKeys(world));
const inputFor = (orderId: string): CollectInput => structuredClone(observed.find((o) => o.dispute.orderId === orderId)!.input);
const judge = (i: CollectInput) => {
  const evidence = collectEvidence(i);
  const evaluation = evaluateDispute(i.dispute, evidence);
  const challenge = challengeDispute(i.dispute, evidence, evaluation);
  return { evidence, evaluation, challenge, verdict: finalVerdict(evaluation, challenge) };
};

describe('D1 13.6 resting on "no refund on record" while the customer asks for or was promised one', () => {
  const base = observed.find((o) => o.dispute.reasonCode === 'visa-13.6')!.input;
  const withMessage = (text: string) => {
    const i = structuredClone(base);
    i.refunds = [];
    i.incidents = [];
    i.charges.forEach((c) => (c.amountRefunded = 0 as never));
    i.tickets = [{ key: 'SUP-1', orderId: i.order!.id, createdAt: i.dispute.receivedAt, messages: [{ author: 'customer', at: i.dispute.receivedAt, text }] }];
    return judge(i);
  };

  it.each(['I want a refund, you promised me', 'The agent promised I would be refunded', 'My refund never arrived'])('sends "%s" to a person, quoting it as an inference', (text) => {
    const j = withMessage(text);
    expect(j.verdict.canSubmit).toBe(false);
    expect(j.verdict.recommendation).toBe('investigate');
    const f = j.challenge.findings.find((x) => x.evidence.some((e) => e.type === 'customer-message'))!;
    expect(f.detail).toMatch(/inference/i);
    expect(f.evidence[0]!.kind).toBe('inference');
  });

  it('reads a promised refund on any reason, not only credit not processed', () => {
    const i = structuredClone(observed.find((o) => o.dispute.orderId === 'ORD-10252')!.input);
    expect(judge(i).verdict.recommendation).toBe('fight');
    i.tickets = [{ key: 'SUP-1', orderId: i.order!.id, createdAt: i.dispute.receivedAt, messages: [{ author: 'customer', at: i.dispute.receivedAt, text: 'You promised me a refund' }] }];
    const j = judge(i);
    expect(j.challenge.findings.map((f) => f.rule)).toContain('refund-claimed-unrecorded');
    expect(j.verdict.canSubmit).toBe(false);
  });

  it('still defends when the policy recorded a decline, even though the customer asked', () => {
    const i = structuredClone(base);
    i.incidents = [];
    i.refunds = [{ ...i.refunds[0]!, status: 'declined', completedAt: null, declineReason: 'Outside the 30-day window' }];
    i.charges.forEach((c) => (c.amountRefunded = 0 as never));
    i.tickets = [{ key: 'SUP-1', orderId: i.order!.id, createdAt: i.dispute.receivedAt, messages: [{ author: 'customer', at: i.dispute.receivedAt, text: 'I want a refund' }] }];
    const j = judge(i);
    expect(j.challenge.findings.map((f) => f.rule)).not.toContain('refund-claimed-unrecorded');
  });
});

describe('D2, N3 amounts in evidence notes use the currency and one format', () => {
  it('writes 24900 yen as yen, not 249.00', () => {
    const i = inputFor('ORD-10001');
    i.dispute.currency = 'JPY';
    i.charges.forEach((c) => (c.currency = 'JPY'));
    i.refunds.forEach((r) => (r.currency = 'JPY'));
    const notes = collectEvidence(i).filter((e) => e.type === 'processor-refund').map((e) => e.note ?? '').join(' ');
    expect(notes).toContain('24900 JPY');
    expect(notes).not.toContain('249.00');
  });
  it('writes a three-decimal currency with three decimals', () => {
    const i = inputFor('ORD-10001');
    i.charges.forEach((c) => (c.currency = 'KWD'));
    i.refunds.forEach((r) => (r.currency = 'KWD'));
    const notes = collectEvidence(i).filter((e) => e.type === 'processor-refund').map((e) => e.note ?? '').join(' ');
    expect(notes).toContain('24.900 KWD');
  });
});

describe('D3 cluster order does not depend on input order', () => {
  const mk = (issueKey: string, inc: string, amount: number, currency: string): DisputeCase => ({ issueKey, orderId: issueKey, customer: issueKey, amount: amount as never, currency, evidence: [{ id: 'e', type: 'incident', state: 'caused-dropped-refund', kind: 'fact', source: { kind: 'jira', key: inc }, at: '2026-01-01T00:00:00Z' }] });
  const perms = <T,>(a: T[]): T[][] => (a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
  it('gives the same order for every permutation', () => {
    const cases = [mk('1', 'A', 100, 'USD'), mk('2', 'B', 20, 'USD'), mk('3', 'B', 20, 'USD'), mk('4', 'B', 10, 'USD'), mk('5', 'C', 5, 'EUR'), mk('6', 'C', 5, 'EUR')];
    const orders = new Set(perms(cases).map((p) => clusterDisputes(p, { minSize: 1 }).map((c) => c.incidentKey).join(',')));
    expect([...orders]).toHaveLength(1);
  });
  it('goes by the number of disputes when currencies differ, so a small euro incident never outranks a large dollar one', () => {
    const cases = [mk('1', 'A', 100, 'EUR'), ...['2', '3', '4'].map((k) => mk(k, 'B', 900, 'USD'))];
    expect(clusterDisputes(cases, { minSize: 1 }).map((c) => c.incidentKey)).toEqual(['B', 'A']);
  });
  it('still lists the larger sum first within one currency', () => {
    const cases = [mk('1', 'A', 100, 'USD'), mk('2', 'B', 900, 'USD')];
    expect(clusterDisputes(cases, { minSize: 1 }).map((c) => c.incidentKey)).toEqual(['B', 'A']);
  });
});

describe('D5, N5 a duplicate charge is refunded by the amount the processor refunded', () => {
  const dup = () => {
    const i = inputFor('ORD-10268');
    const twin = i.charges.find((c) => c.id !== i.dispute.chargeId)!;
    i.refunds = [];
    twin.refundedAt = null;
    twin.amountRefunded = 0 as never;
    return { i, twin };
  };
  const stateOf = (i: CollectInput, id: string) => judge(i).evidence.find((e) => e.id === `ev-order-pair-${id}`)!.state;
  it('counts the full amount as refunded even with no processor date', () => {
    const { i, twin } = dup();
    twin.amountRefunded = twin.amount;
    expect(stateOf(i, twin.id)).toBe('duplicate-refunded');
    expect(judge(i).verdict.recommendation).not.toBe('accept');
  });
  it('sends a refund date with no amount to a person: accepting could pay the customer twice', () => {
    const { i, twin } = dup();
    twin.refundedAt = '2026-11-01T00:00:00.000Z';
    expect(stateOf(i, twin.id)).toBe('duplicate-refund-unclear');
    expect(judge(i).verdict.recommendation).toBe('investigate');
  });
  it('sends a part refund to a person', () => {
    const { i, twin } = dup();
    twin.amountRefunded = 100 as never;
    expect(stateOf(i, twin.id)).toBe('duplicate-refund-unclear');
    expect(judge(i).verdict.recommendation).toBe('investigate');
  });
});

describe('D6 one processor credit is never counted for two refunds in the repair check', () => {
  it('keeps the incident as a cause while a second linked refund is still unpaid', () => {
    const i = inputFor('ORD-10001');
    const c = i.charges.find((x) => x.id === i.dispute.chargeId)!;
    const r1 = i.refunds[0]!;
    c.amountRefunded = r1.amount;
    c.refundedAt = '2026-11-20T00:00:00.000Z';
    i.refunds.push({ ...r1, id: 'REF-1002', status: 'initiated', completedAt: null });
    const inc = collectEvidence(i).find((e) => e.type === 'incident' && e.source.key === r1.linkedIncident)!;
    expect(inc.state).not.toBe('dropped-refund-repaired');
  });
});

describe('D7 lexicon gaps', () => {
  const labels = (t: string) => classifyMessage(t).map((m) => m.label);
  it.each(['I never got a refund', "I haven't got my money back", 'I was never refunded', 'Still waiting for my refund', "I can't get my refund"])('%s is about a missing refund', (t) => {
    expect(labels(t)).toEqual(['refund-not-received']);
  });
  it.each(['I received nothing', "It hasn't shown up", 'I have yet to receive it', 'I have yet to receive my parcel'])('%s denies receipt', (t) => {
    expect(labels(t)).toEqual(['denied-receipt']);
  });
  it.each(['The agent promised I would be refunded', 'You promised me a refund', 'I was promised my money back'])('%s says a refund was promised', (t) => {
    expect(labels(t)).toContain('refund-promised');
  });
  it.each(['I was refunded yesterday', 'I got a refund, thanks', 'I received nothing but problems', 'I got the chance to try it', 'They promised delivery by Friday', 'I want to be refunded'])('keeps the meaning right for: %s', (t) => {
    const found = labels(t);
    expect(found).not.toContain('denied-receipt');
    expect(found).not.toContain('refund-not-received');
    expect(found).not.toContain('refund-promised');
  });
});

describe('N2, item 7: a refund cancelled for a reason that is not ours', () => {
  const stateWith = (declineReason: string | null) => {
    const i = inputFor('ORD-10002');
    i.refunds = [{ ...i.refunds[0]!, status: 'voided', completedAt: null, declineReason }];
    return collectEvidence(i).find((e) => e.type === 'refund')!;
  };
  it('has its own state, not "settled by the dispute"', () => {
    expect(stateWith(null).state).toBe('voided-cancelled');
    expect(stateWith('Customer asked us to stop').state).toBe('voided-cancelled');
    expect(stateWith('Customer asked us to stop').note).toMatch(/Customer asked us to stop/);
    expect(describeState('voided-cancelled')).toBe('cancelled');
  });
  it('keeps our two reasons as they were', () => {
    expect(stateWith('Settled by accepting the chargeback on DSP-1').state).toBe('voided-settled-by-dispute');
    expect(stateWith('Replaced by a proactive refund (INC-1, tracked in INC-2)').state).toBe('voided-replaced-by-proactive-refund');
  });
});

describe('N7, item 8: card network wording', () => {
  const run = (patch: Partial<CollectInput['dispute']>) => {
    const i = inputFor('ORD-10001');
    Object.assign(i.dispute, patch);
    return judge(i).evaluation;
  };
  it('does not claim a Visa code when the network is unknown', () => {
    const e = run({ network: 'unknown', networkReasonCode: null });
    expect(e.reasonCode).toBeNull();
    expect(e.reasonLabel).toBe('Credit not processed');
  });
  it('keeps the Visa code on a Visa dispute', () => {
    expect(run({}).reasonCode).toBe('Visa 13.6');
  });
  it('gives an unsupported network a plain label and its own code', () => {
    const e = run({ network: 'mastercard', networkReasonCode: '4860' });
    expect(e.supported).toBe(false);
    expect(e.reasonCode).toBe('4860');
    expect(e.reasonLabel).toBe('Credit not processed (Mastercard, not supported yet)');
  });
});

describe('networks and codes with no checklist', () => {
  it.each([['jcb', 'JCB'], ['unionpay', 'UnionPay'], ['diners', 'Diners Club'], ['cartes_bancaires', 'Cartes Bancaires'], ['constructor', 'Constructor']])('names %s and leaves it to a person, whatever the evidence says', (network, name) => {
    const i = inputFor('ORD-10001');
    Object.assign(i.dispute, { network, networkReasonCode: '541' });
    const j = judge(i);
    expect(j.evaluation.supported).toBe(false);
    expect(j.verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false });
    expect(j.evaluation.why).toContain(`${name} disputes are not supported yet`);
    expect(describeReason(i.dispute)).toBe(`Credit not processed (${name} 541, not covered by a checklist yet)`);
  });
  it('shows the code a Visa dispute came with when no checklist covers it', () => {
    const i = inputFor('ORD-10252');
    Object.assign(i.dispute, { reasonCode: 'unknown', processorReason: 'duplicate', networkReasonCode: '12.6.2' });
    expect(describeReason(i.dispute)).toBe('Unmapped reason: duplicate (Visa 12.6.2)');
    const j = judge(i);
    expect(j.evaluation).toMatchObject({ supported: false, reasonCode: 'Visa 12.6.2', why: expect.stringContaining('Visa 12.6.2') });
    expect(j.verdict.canSubmit).toBe(false);
  });
});

describe('item 10 wording', () => {
  it('does not capitalise a label in the middle of a sentence', () => {
    const i = inputFor('ORD-10001');
    i.refunds = [];
    i.charges.forEach((c) => (c.amountRefunded = 0 as never));
    i.policies = [];
    i.order!.termsAcceptedVersion = null;
    const e = judge(i).evaluation;
    for (const label of e.checks.map((c) => c.label)) expect(e.why).not.toContain(` ${label}`);
  });
});

// Refunds of different sizes and currencies against one dispute.
let n = 0;
const refundEv = (type: 'refund' | 'processor-refund', state: string, refundId: string, amount: number, currency = 'USD', incident = 'INC-1'): EvidenceItem => ({
  id: `e${++n}`, type, state, kind: 'fact', source: { kind: 'sql', key: `refunds/${refundId}` }, at: '2026-11-01T00:00:00Z',
  meta: { refundId, amount, currency, linkedIncident: incident, linkedDeploy: 'DEP-1' },
});
const dispute = (amount: number, currency = 'USD', reasonCode = 'visa-13.6') => ({
  externalId: 'dp_1', chargeId: 'ch_1', orderId: 'ORD-1', customer: 'cus_1', amount: minor(amount), currency, network: 'visa' as const, processorReason: 'x',
  reasonCode, respondBy: '2026-12-04T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z', purchasedAt: '2026-10-01T12:00:00Z',
});
const verdictOf = (d: ReturnType<typeof dispute>, evidence: EvidenceItem[]) => {
  const evaluation = evaluateDispute(d, evidence);
  const challenge = challengeDispute(d, evidence, evaluation);
  return { evaluation, challenge, verdict: finalVerdict(evaluation, challenge) };
};

describe('N1, item 1: a dispute for less than the stuck refund', () => {
  const owed = [refundEv('refund', 'approved-not-completed', 'REF-1', 24900)];
  it('goes to a person and names both amounts', () => {
    const { challenge, verdict } = verdictOf(dispute(1000), owed);
    expect(verdict.recommendation).toBe('investigate');
    const f = challenge.findings.find((x) => x.rule === 'refund-exceeds-dispute')!;
    expect(f.severity).toBe('weakens');
    expect(f.detail).toContain('$249.00');
    expect(f.detail).toContain('$10.00');
  });
  it('still accepts when the dispute covers the refund in full', () => {
    expect(verdictOf(dispute(24900), owed).verdict.recommendation).toBe('accept');
    expect(verdictOf(dispute(30000), owed).verdict.recommendation).toBe('accept');
  });

  const planFor = (amount: number, evidence: EvidenceItem[], more: Partial<PlanCase> = {}) => {
    const cases: PlanCase[] = ['DSP-1', 'DSP-2'].map((k) => ({ chargeId: 'ch_1', blocked: null, hasQueuedRefund: false, issueKey: k, orderId: `O-${k}`, customer: k, amount: minor(amount), currency: 'USD', evidence, ...more }));
    const [cluster] = clusterDisputes(cases);
    return planClusterActions(cluster!, cases, blastRadius(cluster!, [], { disputeFee: minor(1500), analystMinutesPerDispute: 25 }));
  };
  it('lists no refund for a dispute smaller than it, in the plan, the stuck list and the token', () => {
    const small = planFor(1000, owed);
    expect(small.accept.every((a) => a.refundIds.length === 0)).toBe(true);
    expect(small.stuck.every((s) => s.refundIds.length === 0)).toBe(true);
    expect(small.voidRefunds).toEqual([]);
    expect(planFor(24900, owed).voidRefunds.map((v) => v.refundId)).toEqual(['REF-1', 'REF-1']);
  });
  it('adds up several refunds on one order and covers only what fits in full', () => {
    const several = [refundEv('refund', 'approved-not-completed', 'REF-1', 3000), refundEv('refund', 'approved-not-completed', 'REF-2', 3000), refundEv('refund', 'approved-not-completed', 'REF-3', 3000)];
    expect(planFor(6000, several).accept[0]!.refundIds).toEqual(['REF-1', 'REF-2']);
    expect(planFor(9000, several).accept[0]!.refundIds).toEqual(['REF-1', 'REF-2', 'REF-3']);
    expect(planFor(5000, several).accept[0]!.refundIds).toEqual(['REF-1']);
  });
  it('sends several refunds that together exceed the dispute to a person', () => {
    const several = [refundEv('refund', 'approved-not-completed', 'REF-1', 3000), refundEv('refund', 'approved-not-completed', 'REF-2', 3000)];
    expect(verdictOf(dispute(5000), several).verdict.recommendation).toBe('investigate');
  });
  it('does not count a refund twice when the refund and the processor item are both listed', () => {
    const both = [refundEv('refund', 'completed-before-dispute', 'REF-1', 4000), refundEv('processor-refund', 'not-settled', 'REF-1', 4000)];
    expect(planFor(4000, both).accept[0]!.refundIds).toEqual(['REF-1']);
  });
  it('treats a refund of a record with no amount as not covered', () => {
    const old = refundEv('refund', 'approved-not-completed', 'REF-1', 100);
    delete old.meta!.amount;
    expect(planFor(24900, [old]).accept[0]!.refundIds).toEqual([]);
  });
  it('is not offered for accepting together', () => {
    const { evaluation, verdict } = verdictOf(dispute(1000), owed);
    expect(bulkAcceptBlock(evaluation, verdict)).toMatch(/Investigate/);
  });
});

describe('N6, item 2: a currency that differs from the refund or the charge', () => {
  const owed = [refundEv('refund', 'approved-not-completed', 'REF-1', 24900, 'USD')];
  it('is never decisive, and goes to a person', () => {
    const { challenge, verdict } = verdictOf(dispute(24900, 'GBP'), owed);
    expect(verdict.recommendation).toBe('investigate');
    expect(challenge.findings.map((f) => f.rule)).toContain('currency-differs');
    expect(challenge.findings.some((f) => f.severity === 'decisive')).toBe(false);
  });
  it('never cancels that refund', () => {
    const cases: PlanCase[] = ['DSP-1', 'DSP-2'].map((k) => ({ chargeId: 'ch_1', blocked: null, hasQueuedRefund: false, issueKey: k, orderId: `O-${k}`, customer: k, amount: minor(24900), currency: 'GBP', evidence: owed }));
    const [cluster] = clusterDisputes(cases);
    const plan = planClusterActions(cluster!, cases, blastRadius(cluster!, [], { disputeFee: minor(1500), analystMinutesPerDispute: 25 }));
    expect(plan.voidRefunds).toEqual([]);
  });
  it('is not a credit defense when the refund is in another currency', () => {
    const paid = [refundEv('refund', 'completed-before-dispute', 'REF-1', 24900, 'USD'), { ...refundEv('processor-refund', 'settled', 'REF-1', 24900, 'USD'), meta: { refundId: 'REF-1', amount: 24900, currency: 'USD', chargeId: 'ch_1' }, at: '2026-11-10T00:00:00Z' }];
    expect(verdictOf(dispute(24900, 'GBP'), paid).verdict.recommendation).toBe('investigate');
    expect(verdictOf(dispute(24900, 'USD'), paid).verdict.recommendation).toBe('fight');
  });
  it('lets a record with no currency noted through, as before', () => {
    const old = refundEv('refund', 'approved-not-completed', 'REF-1', 24900);
    delete old.meta!.currency;
    expect(verdictOf(dispute(24900, 'GBP'), [old]).verdict.recommendation).toBe('accept');
  });
});

describe('item 9 (F-19): a repaired incident is not reported as the cause', () => {
  const repaired = (): CollectInput => {
    const i = inputFor('ORD-10001');
    const c = i.charges.find((x) => x.id === i.dispute.chargeId)!;
    c.amountRefunded = i.refunds[0]!.amount;
    c.refundedAt = '2026-11-20T00:00:00.000Z';
    return i;
  };
  it('names no causing incident once the refund reached the card', () => {
    const j = judge(repaired());
    expect(j.evidence.find((e) => e.type === 'incident')!.state).toBe('dropped-refund-repaired');
    expect(causingIncident(j.evidence)).toBeNull();
  });
  it('names the incident while the refund is stuck', () => {
    expect(causingIncident(judge(inputFor('ORD-10001')).evidence)).toBe('INC-1');
  });
  it('does not call a repaired incident the cause in the challenge', () => {
    const i = inputFor('ORD-10001');
    const j = judge(i);
    const text = j.challenge.findings.map((f) => f.detail).join(' ');
    expect(text).toContain('INC-1');
    const r = judge(repaired());
    expect(r.challenge.findings.map((f) => f.rule)).not.toContain('incident-linked');
    expect(r.challenge.findings.map((f) => f.detail).join(' ')).not.toMatch(/is explicitly linked to this refund/);
  });
});

describe('a disputed charge the processor has no record of (D-28)', () => {
  const fight = () => inputFor('ORD-10252');

  it('was ready to submit when the charge is known', () => {
    expect(judge(fight()).verdict).toMatchObject({ recommendation: 'fight', canSubmit: true });
  });

  it.each(['ch_nope', null])('goes to a person, and is never ready, when the dispute names %j', (chargeId) => {
    const i = fight();
    i.dispute.chargeId = chargeId;
    const j = judge(i);
    expect(j.verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false });
    expect(j.challenge.findings.map((f) => f.rule)).toContain('charge-unknown');
    expect(bulkAcceptBlock(j.evaluation, j.verdict)).not.toBeNull();
  });

  it('is never an automatic Accept either: the money may already be back', () => {
    const i = inputFor('ORD-10001');
    expect(judge(i).verdict.recommendation).toBe('accept');
    i.dispute.chargeId = 'ch_nope';
    const j = judge(i);
    expect(j.verdict.recommendation).toBe('investigate');
    expect(j.verdict.why).toMatch(/no record of ch_nope/);
  });

  it('a refund only partly paid, on another charge, is not a defense', () => {
    const i = structuredClone(observed.find((o) => o.dispute.orderId === 'ORD-10019')!.input);
    i.incidents = [];
    Object.assign(i.dispute, { reasonCode: 'visa-13.6', networkReasonCode: '13.6' });
    const paid = i.charges.find((c) => c.id === i.dispute.chargeId)!;
    const before = new Date(Date.parse(i.dispute.receivedAt) - 5 * 86_400_000).toISOString();
    i.refunds = [{ ...i.refunds[0]!, status: 'completed', completedAt: before, linkedIncident: null, linkedDeploy: null, chargeId: 'ch_other' }];
    i.charges = [{ ...paid, amountRefunded: minor(0), refundedAt: null }, { ...paid, id: 'ch_other', amountRefunded: minor(Math.floor(i.refunds[0]!.amount / 2)), refundedAt: before }];
    i.tickets = [];
    const j = judge(i);
    expect(j.challenge.findings.map((f) => f.rule)).toContain('credit-unconfirmed');
    expect(j.verdict.canSubmit).toBe(false);
  });

  it('says nothing about it while the processor has not been read yet', () => {
    const i = fight();
    i.dispute.chargeId = 'ch_nope';
    i.pending = ['settlements'];
    expect(judge(i).evidence.some((e) => e.state === 'charge-unknown')).toBe(false);
  });
});

it('never writes about a queued refund for an order that is not known', () => {
  const cases: PlanCase[] = [1, 2].map((n) => ({ issueKey: `DSP-${n}`, orderId: null, customer: 'C-1', amount: minor(100), currency: 'USD', evidence: judge(inputFor('ORD-10001')).evidence, chargeId: null, blocked: null, hasQueuedRefund: true }));
  const cluster = clusterDisputes(cases)[0]!;
  const plan = planClusterActions(cluster, cases, blastRadius(cluster, [], { disputeFee: minor(0), analystMinutesPerDispute: 1, disputedOrders: new Set() }));
  expect(plan.accept.length).toBeGreaterThan(0);
  expect(JSON.stringify(plan.accept)).not.toMatch(/for null/);
});
