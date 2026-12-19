// The whole decision against a second model written from docs/SPEC.md alone (test/support/spec-model.ts), on
// random disputes. They must agree on every one: a difference is a defect in the code, a misreading in the
// model, or an unclear sentence in the spec, and is settled there. More cases, or others:
//   SPEC_MODEL_CASES=60000 SPEC_MODEL_SEED=8 npx vitest run test/core/spec-model.test.ts
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { challengeDispute } from '../../src/core/challenge/challenge';
import { collectEvidence } from '../../src/core/collect';
import { formatAmount } from '../../src/core/money';
import { evaluateDispute } from '../../src/core/rubric/evaluate';
import type { CollectInput } from '../../src/core/sources/types';
import { finalVerdict } from '../../src/core/verdict';
import { nextCase, random } from '../support/spec-cases';
import { opinion } from '../support/spec-model';

const CASES = Number(process.env.SPEC_MODEL_CASES ?? 5000);
const SEED = Number(process.env.SPEC_MODEL_SEED ?? 7);

const decide = (i: CollectInput) => {
  const evidence = collectEvidence(i);
  const evaluation = evaluateDispute(i.dispute, evidence);
  const challenge = challengeDispute(i.dispute, evidence, evaluation);
  return { evidence, evaluation, challenge };
};
const judge = (i: CollectInput) => {
  const { evaluation, challenge } = decide(i);
  return { ...finalVerdict(evaluation, challenge), findings: challenge.findings.map((f) => `${f.severity} ${f.rule}`) };
};

/** The facts of a case that differ from a plain one, short enough to read in a failure. */
const facts = ({ dispute, order, charges, refunds, incidents, tickets, closedProjects }: CollectInput) => ({
  closedProjects,
  dispute: `${dispute.amount} ${dispute.currency} on ${dispute.chargeId}, ${dispute.network}`,
  charges: charges.map((c) => `${c.id} on ${c.orderId} at ${c.chargedAt}: ${c.amount}, refunded ${c.amountRefunded} on ${c.refundedAt}`),
  refunds: refunds.map((r) => `${r.id} on ${r.chargeId}: ${r.status} ${r.amount} on ${r.completedAt}, ${r.declineReason}, ${r.linkedIncident}`),
  incidents: incidents.map((x) => `${x.effect}, ${x.link}, ${x.chargeIds}`),
  tickets: tickets.flatMap((t) => t.messages.map((m) => `${t.orderId} ${m.author}: ${m.text}`)),
  order: order && `${order.shipStatus} ${order.deliveredAt} ${order.addressMatch} ${order.signedBy} ${order.signatureNameMatch} ${order.descriptionMatches} ${order.subscriptionCancelledAt} ${order.termsAcceptedVersion}`,
});

describe('the decision against a model written from the spec', () => {
  it(`agrees on ${CASES} random disputes`, { timeout: 120_000 }, () => {
    const next = random(SEED);
    const seen = { fight: 0, accept: 0, investigate: 0 };
    const reasons = new Set<string>();
    const quotes = new Set<string>();
    const differences = new Map<string, { count: number; first: unknown }>();
    for (let n = 0; n < CASES; n++) {
      const input = nextCase(next);
      const expected = opinion(input);
      const actual = judge(input);
      seen[expected.answer] += 1;
      reasons.add(`${input.dispute.reasonCode} ${expected.answer}`);
      quotes.add(expected.because);
      // Submitting is allowed exactly when the answer is Fight.
      if (actual.recommendation === expected.answer && actual.canSubmit === (expected.answer === 'fight')) continue;
      const kind = `${input.dispute.reasonCode}: the spec says ${expected.answer} ("${expected.because}"), the code ${actual.recommendation} [${actual.findings.join(', ')}]`;
      const known = differences.get(kind);
      if (known) known.count += 1;
      else differences.set(kind, { count: 1, first: { why: actual.why, ...facts(input) } });
    }
    const worst = [...differences].sort((a, b) => b[1].count - a[1].count).slice(0, Number(process.env.SPEC_MODEL_SHOW ?? 5));
    expect(worst.map(([kind, d]) => ({ kind, ...d }))).toEqual([]);

    // The comparison says something only if every answer comes up, on every reason that can have it.
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(CASES / 20);
    for (const reason of ['visa-13.1', 'visa-13.3', 'visa-13.6', 'visa-12.6.1', 'visa-10.4', 'visa-13.2']) {
      for (const answer of ['fight', 'accept', 'investigate']) expect(reasons).toContain(`${reason} ${answer}`);
    }

    const spec = readFileSync('docs/SPEC.md', 'utf8');
    expect([...quotes].filter((q) => !spec.includes(q)), 'sentences the model rests on that are not in docs/SPEC.md').toEqual([]);
  });

  it(`and on the same disputes cites and says nothing untrue about them`, { timeout: 120_000 }, () => {
    const next = random(SEED);
    const wrong = new Map<string, unknown>();
    const note = (what: string, input: CollectInput, detail: unknown) => void (wrong.has(what) || wrong.set(what, { detail, ...facts(input) }));
    for (let n = 0; n < CASES; n++) {
      const input = nextCase(next);
      const { evidence, evaluation, challenge } = decide(input);
      const needed = evaluation.checks.filter((c) => c.required).map((c) => c.evidence);
      for (const c of evaluation.checks) {
        // A refund on another charge is cited only where this charge has nothing of its own to cite.
        if (input.dispute.chargeId && c.evidence?.type === 'refund' && c.evidence.meta?.chargeId && c.evidence.meta.chargeId !== input.dispute.chargeId) {
          const own = evidence.find((e) => e.meta?.chargeId === input.dispute.chargeId && e.type === 'refund' && ['declined-per-policy', 'completed-before-dispute', 'voided-nothing-owed'].includes(e.state));
          if (own) note(`${c.id} cites another refund than its own`, input, own.source.key);
        }
      }
      for (const f of challenge.findings) {
        if (f.rule === 'evidence-after-dispute' && f.severity === 'note' && f.evidence.some((e) => needed.includes(e))) note('a note calls needed evidence unneeded', input, f.detail);
        // Every charge here is in dollars. The only euros are the disputed amount, and nothing owed is nothing in any currency.
        const euros = input.dispute.currency === 'EUR' ? (`${f.detail} ${challenge.why}`.match(/€[\d,.]*\d/g) ?? []) : [];
        if (euros.some((a) => a !== formatAmount(input.dispute.amount, 'EUR') && a !== formatAmount(0, 'EUR'))) note(`${f.rule} calls dollars euros`, input, [f.detail, challenge.why]);
      }
    }
    expect([...wrong]).toEqual([]);
  });

  it('never borrows from the code it checks: the model and the cases import types only', () => {
    for (const file of ['test/support/spec-model.ts', 'test/support/spec-cases.ts']) {
      const imports = readFileSync(file, 'utf8').match(/^import .*$/gm) ?? [];
      expect(imports.filter((line) => line.includes('/src/') && !line.startsWith('import type '))).toEqual([]);
    }
  });
});
