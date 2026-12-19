// Regression tests for the verdict findings of 18 Dec 2026 (F-03, F-04, F-07, F-08, F-09, F-11). Each
// starts from a real demo dispute and changes one fact, so what fails is the rule and not the fixture.

import { describe, expect, it } from 'vitest';
import { challengeDispute } from '../../src/core/challenge/challenge';
import { collectEvidence } from '../../src/core/collect';
import { demoKeys, generateWorld, observeWorld } from '../../src/core/demo';
import { evaluateDispute } from '../../src/core/rubric/evaluate';
import type { CollectInput } from '../../src/core/sources/types';
import { minor } from '../../src/core/types';
import { finalVerdict } from '../../src/core/verdict';

const world = generateWorld({ seed: 20261126, now: '2026-12-18T00:00:00.000Z' });
const observed = observeWorld(world, demoKeys(world));
const DAY = 86_400_000;
const shift = (iso: string, days: number) => new Date(Date.parse(iso) + days * DAY).toISOString();

const inputFor = (orderId: string): CollectInput => structuredClone(observed.find((o) => o.dispute.orderId === orderId)!.input);
const disputedCharge = (i: CollectInput) => i.charges.find((c) => c.id === i.dispute.chargeId)!;
const unlink = (i: CollectInput) => {
  i.incidents = [];
  for (const r of i.refunds) {
    r.linkedIncident = null;
    r.linkedDeploy = null;
  }
};
const judge = (i: CollectInput) => {
  const evidence = collectEvidence(i);
  const evaluation = evaluateDispute(i.dispute, evidence);
  const challenge = challengeDispute(i.dispute, evidence, evaluation);
  return { evidence, evaluation, challenge, verdict: finalVerdict(evaluation, challenge) };
};
const expectReview = (i: CollectInput) => {
  const j = judge(i);
  expect(j.verdict.recommendation).toBe('investigate');
  expect(j.verdict.canSubmit).toBe(false);
  return j;
};

describe('demo verdicts stay as they were', () => {
  it('keeps 40 Accept, 12 Fight and 11 Investigate', () => {
    const counts = { accept: 0, fight: 0, investigate: 0 };
    for (const o of observed) counts[judge(o.input).verdict.recommendation] += 1;
    expect(counts).toEqual({ accept: 40, fight: 12, investigate: 11 });
  });

  it('still shows the hero as Fight before the processor is read, then Accept', () => {
    const i = inputFor('ORD-10001');
    expect(judge({ ...i, incidents: [], pending: ['settlements', 'incidents'] }).verdict.recommendation).toBe('fight');
    const full = judge(i);
    expect(full.evaluation.recommendation).toBe('fight');
    expect(full.verdict.recommendation).toBe('accept');
  });
});

describe('F-03: a partial processor credit is neither zero nor a full refund', () => {
  const partial = () => {
    const i = inputFor('ORD-10001');
    Object.assign(disputedCharge(i), { amountRefunded: minor(10_000), refundedAt: shift(i.dispute.receivedAt, -2) });
    return i;
  };

  it('sends a $100 credit on the $249 charge to a person, with the incident linked', () => {
    const { verdict, evidence } = expectReview(partial());
    expect(verdict.why).toMatch(/\$100\.00/);
    expect(verdict.why).toMatch(/\$149\.00/);
    expect(evidence.some((e) => e.type === 'processor-refund' && e.state === 'not-settled')).toBe(false);
  });

  it('does the same with no incident', () => {
    const i = partial();
    unlink(i);
    expectReview(i);
  });

  it('does not call an incident repaired when only one of its two refunds on this charge was paid', () => {
    const i = inputFor('ORD-10001');
    const [first] = i.refunds.filter((r) => r.linkedIncident);
    i.refunds.push({ ...structuredClone(first!), id: 'REF-SECOND' });
    Object.assign(disputedCharge(i), { amountRefunded: first!.amount, refundedAt: shift(i.dispute.receivedAt, -2) });
    expect(judge(i).evidence.find((e) => e.type === 'incident')!.state).toBe('caused-partial-refund');
  });

  it('judges it by the refund on the disputed charge when the other one is on another charge', () => {
    const i = inputFor('ORD-10001');
    const [first] = i.refunds.filter((r) => r.linkedIncident);
    i.charges.push({ ...structuredClone(disputedCharge(i)), id: 'ch_second', amountRefunded: minor(0), refundedAt: null });
    i.refunds.push({ ...structuredClone(first!), id: 'REF-SECOND', chargeId: 'ch_second' });
    Object.assign(disputedCharge(i), { amountRefunded: first!.amount, refundedAt: shift(i.dispute.receivedAt, -2) });
    expect(judge(i).evidence.find((e) => e.type === 'incident')!.state).toBe('dropped-refund-repaired');
  });

  it('never says the processor shows no refund', () => {
    const { challenge } = judge(partial());
    expect(challenge.findings.map((f) => f.detail).join(' ')).not.toMatch(/shows no refund/);
  });

  it('does not let a settled part payment answer "credit not processed" for the whole amount', () => {
    const i = inputFor('ORD-10001');
    unlink(i);
    i.refunds[0]!.amount = minor(10_000);
    Object.assign(disputedCharge(i), { amountRefunded: minor(10_000), refundedAt: shift(i.dispute.receivedAt, -2) });
    expectReview(i);
  });
});

describe('F-04: a credit on the disputed charge is seen even when its refund was replaced', () => {
  it('does not accept a charge the processor already credited in full', () => {
    const i = inputFor('ORD-10001');
    i.refunds[0]!.status = 'voided';
    const charge = disputedCharge(i);
    Object.assign(charge, { amountRefunded: charge.amount, refundedAt: shift(i.dispute.receivedAt, 1) });
    const { evidence, verdict } = expectReview(i);
    expect(evidence.some((e) => e.type === 'processor-refund' && e.meta?.chargeId === charge.id)).toBe(true);
    expect(verdict.why).toMatch(/\$249\.00/);
  });
});

describe('F-07: unsupported networks and reasons always go to a person', () => {
  it.each(['mastercard', 'amex', 'discover'] as const)('keeps a %s dispute at Investigate despite decisive evidence', (network) => {
    const i = inputFor('ORD-10001');
    i.dispute.network = network;
    const { challenge } = expectReview(i);
    expect(challenge.changed).toBe(false);
    // The facts are still shown to the person who reviews it.
    expect(challenge.findings.some((f) => f.severity === 'decisive')).toBe(true);
  });

  it('keeps an unmapped reason at Investigate', () => {
    const i = inputFor('ORD-10001');
    i.dispute.reasonCode = 'unknown';
    expectReview(i);
  });
});

describe('F-08: only a full credit on this charge, settled in time, replaces other evidence', () => {
  it('still fights the demo case with a valid credit', () => {
    expect(judge(inputFor('ORD-10254')).verdict.canSubmit).toBe(true);
  });

  it('ignores a credit on another charge of the same order', () => {
    const i = inputFor('ORD-10254');
    i.charges.push({ ...disputedCharge(i), id: 'ch_other', amountRefunded: minor(0), refundedAt: null });
    i.dispute.chargeId = 'ch_other';
    const { verdict } = expectReview(i);
    expect(verdict.why).not.toMatch(/Credit issued before/);
  });

  it('ignores a credit the processor settled after the dispute', () => {
    const i = inputFor('ORD-10254');
    disputedCharge(i).refundedAt = shift(i.dispute.receivedAt, 1);
    expectReview(i);
  });

  it('ignores a credit with no processor date', () => {
    const i = inputFor('ORD-10254');
    disputedCharge(i).refundedAt = null;
    expectReview(i);
  });

  it('applies the same checks to a "credit not processed" dispute', () => {
    const late = inputFor('ORD-10001');
    unlink(late);
    const charge = disputedCharge(late);
    Object.assign(charge, { amountRefunded: charge.amount, refundedAt: shift(late.dispute.receivedAt, -1) });
    expect(judge(late).verdict.recommendation).toBe('fight');
    charge.refundedAt = shift(late.dispute.receivedAt, 1);
    expectReview(late);

    const other = inputFor('ORD-10001');
    unlink(other);
    const paid = disputedCharge(other);
    other.charges.push({ ...paid, id: 'ch_other', amountRefunded: minor(0), refundedAt: null });
    Object.assign(paid, { amountRefunded: paid.amount, refundedAt: shift(other.dispute.receivedAt, -1) });
    other.dispute.chargeId = 'ch_other';
    expectReview(other);
  });
});

describe('F-09: a refund the processor cannot confirm is not a defense', () => {
  it('reviews a completed refund whose charge the processor does not have', () => {
    const i = inputFor('ORD-10001');
    unlink(i);
    i.charges = [];
    const { evidence, evaluation } = expectReview(i);
    expect(evaluation.recommendation).toBe('fight');
    expect(evidence.some((e) => e.type === 'processor-refund' && e.state === 'charge-not-found')).toBe(true);
  });

  it('says nothing about the processor before it has been read', () => {
    const i = inputFor('ORD-10001');
    unlink(i);
    i.charges = [];
    expect(judge({ ...i, pending: ['settlements', 'incidents'] }).evidence.some((e) => e.type === 'processor-refund')).toBe(false);
  });
});

describe('F-11: conflicting purchase dates need a person', () => {
  it('does not let a later event date make the policy valid', () => {
    const i = inputFor('ORD-10258');
    const policy = i.policies.find((p) => p.kind === 'refund-returns' && p.version === i.order!.termsAcceptedVersion)!;
    i.dispute.purchasedAt = shift(policy.effectiveFrom, 1);
    const { verdict } = expectReview(i);
    expect(verdict.why).toMatch(/policy/i);
  });

  it('does not let a later order date hide an earlier event date either', () => {
    const i = inputFor('ORD-10258');
    const policy = i.policies.find((p) => p.kind === 'refund-returns' && p.version === i.order!.termsAcceptedVersion)!;
    i.order!.purchasedAt = shift(policy.effectiveFrom, 1);
    expectReview(i);
  });

  it('ignores a harmless difference inside one policy version', () => {
    const i = inputFor('ORD-10252');
    i.dispute.purchasedAt = new Date(Date.parse(i.order!.purchasedAt) + 60_000).toISOString();
    expect(judge(i).verdict.canSubmit).toBe(true);
  });
});
