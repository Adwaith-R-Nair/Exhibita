// A small seeded property test: random changes to the demo disputes must never break the rules that matter
// most. Fixed seed, so a failure repeats; small enough to run in well under two seconds.
import { describe, expect, it } from 'vitest';
import { challengeDispute } from '../../src/core/challenge/challenge';
import { blastRadius, clusterDisputes } from '../../src/core/cluster/cluster';
import { planClusterActions, type PlanCase } from '../../src/core/cluster/plan';
import { collectEvidence } from '../../src/core/collect';
import { demoKeys, generateWorld, observeWorld } from '../../src/core/demo';
import { evaluateDispute } from '../../src/core/rubric/evaluate';
import type { CollectInput } from '../../src/core/sources/types';
import { minor } from '../../src/core/types';
import { finalVerdict } from '../../src/core/verdict';

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x9e3779b9) >>> 0;
    let t = a ^ (a >>> 16);
    t = Math.imul(t, 0x21f0aaad);
    t ^= t >>> 15;
    t = Math.imul(t, 0x735a2d97);
    t ^= t >>> 15;
    return (t >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const shuffle = <T,>(xs: readonly T[]): T[] => {
    const o = [...xs];
    for (let i = o.length - 1; i > 0; i--) {
      const j = int(0, i);
      [o[i], o[j]] = [o[j]!, o[i]!];
    }
    return o;
  };
  return { next, int, pick, shuffle };
}

const world = generateWorld({ seed: 20261126, now: '2026-12-18T00:00:00.000Z' });
const bases = observeWorld(world, demoKeys(world)).map((o) => o.input);
const TEXTS = ['I never received my package', 'Package arrived, thanks!', 'I want a refund', 'The agent promised I would be refunded', "My refund hasn't arrived", 'half of my order arrived', '', "'; DROP TABLE refunds; --"];

function mutate(base: CollectInput, r: ReturnType<typeof rng>): CollectInput {
  const i = structuredClone(base);
  for (let k = r.int(1, 3); k > 0; k--) {
    const charge = i.charges.length ? r.pick(i.charges) : null;
    switch (r.int(0, 8)) {
      case 0: i.dispute.network = r.pick(['visa', 'visa', 'unknown', 'mastercard', 'amex'] as const); break;
      case 1: i.dispute.amount = r.pick([1, 4999, 14999, 15000, 24900, 100000]) as never; break;
      case 2: i.dispute.currency = r.pick(['USD', 'GBP', 'JPY', 'KWD']); break;
      case 3: if (charge) charge.amountRefunded = r.pick([0, 1, Math.floor(charge.amount / 2), charge.amount]) as never; break;
      case 4: if (i.refunds.length) { const x = r.pick(i.refunds); x.status = r.pick(['requested', 'approved', 'initiated', 'completed', 'declined', 'voided'] as const); x.amount = r.pick([100, 4999, 24900, 99999]) as never; } break;
      case 5: i.tickets.push({ key: 'SUP-X', orderId: i.order?.id ?? null, createdAt: i.dispute.receivedAt, messages: [{ author: 'customer', at: i.dispute.receivedAt, text: r.pick(TEXTS) }] }); break;
      case 6: i.refunds = []; break;
      case 7: i.pending = r.pick([[], ['settlements'], ['order', 'tickets']]); break;
      case 8: i.dispute.reasonCode = r.pick(['visa-13.1', 'visa-13.3', 'visa-12.6.1', 'visa-10.4', 'visa-13.2', 'visa-13.6', 'weird']); i.dispute.networkReasonCode = i.dispute.reasonCode.replace('visa-', ''); break;
    }
  }
  return i;
}

function judge(i: CollectInput) {
  const evidence = collectEvidence(i);
  const evaluation = evaluateDispute(i.dispute, evidence);
  const challenge = challengeDispute(i.dispute, evidence, evaluation);
  return { evidence, evaluation, challenge, verdict: finalVerdict(evaluation, challenge, { collectionComplete: !i.pending?.length }) };
}

describe('seeded property test over changed demo disputes', () => {
  it('keeps the invariants that matter most', () => {
    const r = rng(1);
    for (let n = 0; n < 400; n++) {
      const input = mutate(r.pick(bases), r);
      const { evidence, evaluation, challenge, verdict } = judge(input);
      const tag = JSON.stringify({ n, dispute: input.dispute });

      // Fight only on a Visa dispute the rules cover, every required item met, nothing serious against it.
      if (verdict.canSubmit) {
        expect([tag, input.dispute.network]).toEqual([tag, 'visa']);
        expect([tag, evaluation.supported && evaluation.canSubmit && challenge.recommendation === 'fight']).toEqual([tag, true]);
        expect([tag, challenge.findings.filter((f) => f.severity !== 'note').length]).toEqual([tag, 0]);
        expect([tag, input.pending?.length ?? 0]).toEqual([tag, 0]);
      }
      // Missing data never decides, and a win percentage is never shown.
      expect(`${evaluation.why} ${challenge.why}`).not.toMatch(/\b(undefined|NaN|null)\b|\d\s?%/);
      // A Visa code is only claimed for a Visa dispute.
      if (input.dispute.network !== 'visa' && evaluation.reasonCode) expect([tag, evaluation.reasonCode]).not.toEqual([tag, expect.stringMatching(/Visa/)]);
      // Every item has a source, a time and a state; inference is labelled as such.
      for (const e of evidence) {
        expect(e.source.key && e.state && e.at).toBeTruthy();
        if (e.type === 'customer-message' && e.meta?.quote) expect(e.kind).toBe('inference');
      }
      // The same facts in another order give the same answer.
      const shuffled = structuredClone(input);
      shuffled.charges = r.shuffle(shuffled.charges);
      shuffled.refunds = r.shuffle(shuffled.refunds);
      shuffled.tickets = r.shuffle(shuffled.tickets);
      const again = judge(shuffled);
      expect([tag, again.verdict.recommendation, again.evaluation.why]).toEqual([tag, verdict.recommendation, evaluation.why]);
    }
  });

  it('never cancels refunds worth more than the dispute it accepts, and orders clusters the same whatever the input order', () => {
    const r = rng(2);
    for (let n = 0; n < 100; n++) {
      const cases: PlanCase[] = Array.from({ length: r.int(2, 5) }, (_, k) => {
        const amount = r.pick([1000, 3000, 24900]);
        const refunds = Array.from({ length: r.int(0, 3) }, (_, m) => ({
          id: `e${k}${m}`, type: 'refund' as const, state: r.pick(['approved-not-completed', 'initiated', 'completed-before-dispute']), kind: 'fact' as const,
          source: { kind: 'sql' as const, key: `refunds/REF-${k}${m}` }, at: '2026-11-01T00:00:00Z',
          meta: { refundId: `REF-${k}${m}`, amount: r.pick([500, 3000, 24900]), currency: r.pick(['USD', 'USD', 'GBP']), linkedIncident: r.pick(['INC-1', 'INC-2']) },
        }));
        return { issueKey: `DSP-${k + 1}`, orderId: `O${k}`, customer: `c${k}`, amount: minor(amount), currency: 'USD', chargeId: `ch${k}`, blocked: null, hasQueuedRefund: false, evidence: refunds };
      });
      const orders = new Set<string>();
      for (const arrangement of [cases, [...cases].reverse(), r.shuffle(cases)]) {
        const clusters = clusterDisputes(arrangement, { minSize: 1 });
        orders.add(clusters.map((c) => c.incidentKey).join(','));
        for (const c of clusters) {
          const plan = planClusterActions(c, arrangement, blastRadius(c, [], { disputeFee: minor(1500), analystMinutesPerDispute: 25 }));
          for (const a of plan.accept) {
            const size = arrangement.find((x) => x.issueKey === a.issueKey)!;
            const cancelled = a.refundIds.reduce((sum, id) => sum + size.evidence.find((e) => e.meta?.refundId === id)!.meta!.amount!, 0);
            expect([a.issueKey, cancelled <= size.amount]).toEqual([a.issueKey, true]);
            for (const id of a.refundIds) expect(size.evidence.find((e) => e.meta?.refundId === id)!.meta!.currency).toBe('USD');
          }
        }
      }
      expect(orders.size).toBe(1);
    }
  });
});
