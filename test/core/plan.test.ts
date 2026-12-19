import { describe, expect, it } from 'vitest';
import { blastRadius, clusterDisputes, type AffectedOrder } from '../../src/core/cluster/cluster';
import { bulkAcceptBlock, correctionsToken, formatMoney, onePerOrder, owedText, planClusterActions, type PlanCase } from '../../src/core/cluster/plan';
import { plural, wasOrWere } from '../../src/core/cluster/words';
import { minor, type EvidenceItem } from '../../src/core/types';

let n = 0;
// The refunds are small, so every dispute here covers them in full. Sizes against the dispute are in rules-defects.test.ts.
const ev = (type: EvidenceItem['type'], state: string, refundId: string, incident = 'INC-1', deploy = 'DEP-1'): EvidenceItem => ({
  id: `e${++n}`, type, state, kind: 'fact', source: { kind: 'sql', key: `refunds/${refundId}` }, at: '2026-11-01T00:00:00Z',
  meta: { refundId, amount: 100, currency: 'USD', linkedIncident: incident, linkedDeploy: deploy },
});
const kase = (key: string, cents: number, evidence: EvidenceItem[], more: Partial<PlanCase> = {}): PlanCase => ({ chargeId: `ch-${key}`, blocked: null, hasQueuedRefund: false, ...more, issueKey: key, orderId: `O-${key}`, customer: `c-${key}`, amount: minor(cents), currency: 'USD', evidence });

const cases = [
  kase('DSP-1', 24900, [ev('refund', 'completed-before-dispute', 'REF-1'), ev('processor-refund', 'not-settled', 'REF-1')]),
  kase('DSP-2', 4900, [ev('refund', 'approved-not-completed', 'REF-2')]),
];
const affected: AffectedOrder[] = [
  { orderId: 'O-DSP-1', customer: 'c-DSP-1', amount: minor(24900), currency: 'USD' },
  { orderId: 'O-9', customer: 'c-9', amount: minor(10000), currency: 'USD' },
];
const [cluster] = clusterDisputes(cases);
const blast = blastRadius(cluster!, affected, { disputeFee: minor(1500), analystMinutesPerDispute: 25 });
const plan = planClusterActions(cluster!, cases, blast);

describe('planClusterActions', () => {
  it('accepts every dispute in the cluster', () => {
    expect(plan.accept.map((a) => a.issueKey)).toEqual(['DSP-1', 'DSP-2']);
  });

  it('cancels each stuck refund once, so accepting never pays a customer twice', () => {
    expect(plan.voidRefunds).toEqual([
      { refundId: 'REF-1', issueKey: 'DSP-1' },
      { refundId: 'REF-2', issueKey: 'DSP-2' },
    ]);
    expect(plan.accept[0]!.comment).toMatch(/REF-1/);
    expect(plan.accept[0]!.comment).toMatch(/not paid twice/);
  });

  it('queues proactive refunds only for orders nobody has disputed', () => {
    expect(plan.proactive.map((o) => o.orderId)).toEqual(['O-9']);
  });

  it('writes a cost bug that names the deploy and adds disputes and fees', () => {
    expect(plan.costBug.summary).toBe('DEP-1 has cost $328.00 in disputes so far');
    expect(plan.costBug.description).toMatch(/2 disputes/);
    expect(plan.costBug.description).toMatch(/1 customer has not disputed yet/);
    expect(plan.costBug.description).toMatch(/\$100\.00/);
  });

  it('never claims anything about refunds that are not linked to this incident', () => {
    const other = [kase('DSP-3', 1000, [ev('refund', 'approved-not-completed', 'REF-3', 'INC-9')])];
    const mixed = [...cases, ...other];
    const [c] = clusterDisputes(mixed).filter((x) => x.incidentKey === 'INC-1');
    const p = planClusterActions(c!, mixed, blastRadius(c!, affected, { disputeFee: minor(1500), analystMinutesPerDispute: 25 }));
    expect(p.voidRefunds.map((v) => v.refundId)).not.toContain('REF-3');
  });
});

describe('formatMoney', () => {
  it('formats minor units as currency', () => {
    expect(formatMoney({ amount: minor(3085900), currency: 'USD' })).toBe('$30,859.00');
    expect(formatMoney([{ amount: minor(100), currency: 'EUR' }, { amount: minor(250), currency: 'USD' }])).toBe('€1.00 + $2.50');
  });
});

describe('planClusterActions: every refund still owed on an accepted payment', () => {
  const owed = (state: string, refundId: string, incident?: string): EvidenceItem => ({
    id: `o-${refundId}`, type: 'refund', state, kind: 'fact', source: { kind: 'sql', key: `refunds/${refundId}` }, at: '2026-11-01T00:00:00Z',
    meta: { refundId, amount: 100, ...(incident ? { linkedIncident: incident } : {}) },
  });
  const both = [
    kase('DSP-1', 24900, [ev('refund', 'approved-not-completed', 'REF-1'), owed('approved-not-completed', 'REF-7', 'INC-2'), owed('requested', 'REF-8')]),
    kase('DSP-2', 4900, [ev('refund', 'approved-not-completed', 'REF-2')]),
  ];
  const [c] = clusterDisputes(both).filter((x) => x.incidentKey === 'INC-1');
  const p = planClusterActions(c!, both, blastRadius(c!, [], { disputeFee: minor(1500), analystMinutesPerDispute: 25 }));

  it('cancels refunds owed because of another incident, or none, as well: accepting returns the whole amount', () => {
    expect(p.accept[0]!.refundIds).toEqual(['REF-1', 'REF-7', 'REF-8']);
  });

  it('says which refunds the incident stuck and which were otherwise still owed', () => {
    expect(p.accept[0]!.comment).toMatch(/Refund REF-1 was recorded but the money never reached the card/);
    expect(p.accept[0]!.comment).toMatch(/Refunds REF-7, REF-8 were still owed on this payment/);
  });
});

describe('planClusterActions: a cluster with no linked deploy', () => {
  it('does not name the incident as its own cause', () => {
    const noDeploy = [
      kase('DSP-1', 24900, [ev('refund', 'approved-not-completed', 'REF-1', 'INC-1', '')]),
      kase('DSP-2', 4900, [ev('refund', 'approved-not-completed', 'REF-2', 'INC-1', '')]),
    ].map((k) => ({ ...k, evidence: k.evidence.map((e) => ({ ...e, meta: { refundId: e.meta!.refundId!, linkedIncident: 'INC-1' } })) }));
    const [c] = clusterDisputes(noDeploy);
    expect(c!.deployKey).toBeNull();
    const p = planClusterActions(c!, noDeploy, blastRadius(c!, [], { disputeFee: minor(1500), analystMinutesPerDispute: 25 }));
    expect(p.costBug.description).not.toMatch(/INC-1 is linked as the cause of INC-1/);
    expect(p.costBug.description).toMatch(/No deploy is linked as the cause of INC-1/);
  });
});

describe('blastRadius: orders disputed outside the cluster', () => {
  it('never refunds proactively an order that has a dispute anywhere', () => {
    const b = blastRadius(cluster!, affected, { disputeFee: minor(1500), analystMinutesPerDispute: 25, disputedOrders: new Set(['O-9']) });
    expect(b.notYetDisputed).toEqual([]);
  });
});

describe('formatMoney in currencies without cents', () => {
  it('shows 5000 JPY as five thousand yen, not fifty', () => {
    expect(formatMoney({ amount: minor(5000), currency: 'JPY' })).toBe('¥5,000');
  });
});

describe('planClusterActions: what may be accepted together (F-01, F-02)', () => {
  const opts = { disputeFee: minor(1500), analystMinutesPerDispute: 25 };
  const planOf = (list: PlanCase[]) => {
    const [c] = clusterDisputes(list);
    return planClusterActions(c!, list, blastRadius(c!, [], opts));
  };
  const stuck = (id: string) => [ev('refund', 'approved-not-completed', id)];

  it('leaves out a blocked dispute, says why, and still knows its stuck refund', () => {
    const p = planOf([kase('DSP-1', 100, stuck('REF-1')), kase('DSP-2', 100, stuck('REF-2'), { blocked: 'because' })]);
    expect(p.accept.map((a) => a.issueKey)).toEqual(['DSP-1']);
    expect(p.review).toEqual([{ issueKey: 'DSP-2', why: 'because' }]);
    expect(p.stuck.map((s) => s.refundIds)).toEqual([['REF-1'], ['REF-2']]);
    expect(p.voidRefunds).toEqual([{ refundId: 'REF-1', issueKey: 'DSP-1' }]);
  });

  it('gives a new token when the amount, charge or refunds change, and the same one otherwise', () => {
    const token = (c: PlanCase) => planOf([c, kase('DSP-2', 100, stuck('REF-2'))]).accept[0]!.token;
    const base = token(kase('DSP-1', 100, stuck('REF-1')));
    expect(token(kase('DSP-1', 100, stuck('REF-1')))).toBe(base);
    for (const other of [kase('DSP-1', 101, stuck('REF-1')), kase('DSP-1', 100, stuck('REF-9')), kase('DSP-1', 100, stuck('REF-1'), { chargeId: 'ch-x' })]) expect(token(other)).not.toBe(base);
  });

  it('says the queued proactive refund was cancelled', () => {
    const p = planOf([kase('DSP-1', 100, [ev('incident', 'caused-dropped-refund', 'x')].map((e) => ({ ...e, source: { kind: 'jira' as const, key: 'INC-1' }, meta: {} })), { hasQueuedRefund: true }), kase('DSP-2', 100, stuck('REF-2'))]);
    expect(p.accept[0]!.comment).toMatch(/proactive refund queued for O-DSP-1 was cancelled/);
    expect(p.accept[0]!.comment).not.toMatch(/No refund was owed/);
  });

  it.each([
    [{ supported: true }, { incomplete: false, recommendation: 'accept' as const }, true],
    [{ supported: false }, { incomplete: false, recommendation: 'accept' as const }, false],
    [{ supported: true }, { incomplete: true, recommendation: 'accept' as const }, false],
    [{ supported: true }, { incomplete: false, recommendation: 'fight' as const }, false],
    [{ supported: true }, { incomplete: false, recommendation: 'investigate' as const }, false],
  ])('for %j and %j, may accept is %s', (evaluation, verdict, ok) => {
    expect(bulkAcceptBlock(evaluation, verdict) === null).toBe(ok);
  });
});

describe('one queued refund per order', () => {
  it('queues the first and sets a second currency aside, never dropping it silently', () => {
    const twice = { ...blast, notYetDisputed: [{ orderId: 'O-2', customer: 'c', amount: 100 as never, currency: 'USD', refundIds: ['R-1'] }, { orderId: 'O-2', customer: 'c', amount: 50 as never, currency: 'EUR', refundIds: ['R-2'] }] };
    const p = planClusterActions(cluster!, cases, twice);
    expect(p.proactive.map((o) => o.refundIds)).toEqual([['R-1']]);
    expect(p.notQueued.map((o) => o.refundIds)).toEqual([['R-2']]);
  });
});

describe('what is owed and what a correction covers, in words and tokens', () => {
  const usd = (amount: number) => [{ currency: 'USD', amount: amount as never }];
  it('SCR-10: names the part to check, and never says nothing while there is one', () => {
    expect(owedText({ proactiveRefundTotals: [] })).toBe('nothing');
    expect(owedText({ proactiveRefundTotals: usd(1700), unclearRefundTotals: [] })).toBe('$17.00');
    expect(owedText({ proactiveRefundTotals: [], unclearRefundTotals: usd(4450) })).toBe('up to $44.50 to be checked');
    expect(owedText({ proactiveRefundTotals: usd(1700), unclearRefundTotals: usd(4450) })).toBe('$17.00, and up to $44.50 to be checked');
  });

  it('SCR-2: the token of the corrections changes with each of them, and not with their order', () => {
    const fix = (orderId: string, owed: number, issueKeys: string[] = []) => ({ orderId, fix: 'reduce' as const, owed, issueKeys, row: { incidentKey: 'INC-1', amount: 900, currency: 'USD', status: 'queued' as const, owed, checked: true, refundIds: ['R'], chargeId: null } });
    const token = correctionsToken([fix('A', 1), fix('B', 2)], ['R1', 'R2']);
    expect(correctionsToken([fix('B', 2), fix('A', 1)], ['R2', 'R1'])).toBe(token);
    for (const other of [correctionsToken([fix('A', 1)], ['R1', 'R2']), correctionsToken([fix('A', 1), fix('B', 3)], ['R1', 'R2']), correctionsToken([fix('A', 1), fix('B', 2)], ['R1']), correctionsToken([fix('A', 1), fix('B', 2, ['DSP-1'])], ['R1', 'R2'])]) expect(other).not.toBe(token);
  });

  it('SCR-4: an order whose queued refund was decided on takes nothing more in the queue', () => {
    const order = (orderId: string, decided?: boolean) => ({ orderId, customer: 'c', amount: 100 as never, currency: 'USD', ...(decided ? { decided } : {}) });
    expect(onePerOrder([order('A', true), order('B')])).toEqual({ queue: [order('B')], rest: [order('A', true)] });
    // CARD-A3: what cannot be added to a refund still in the queue does not take that refund out of the figures.
    expect(onePerOrder([order('A', true), order('A')])).toEqual({ queue: [order('A')], rest: [order('A', true)] });
  });

  it('SCR-12: counts and their verbs agree', () => {
    expect([plural(1, 'hour'), plural(0.4, 'hour'), plural(2, 'customer has', 'customers have'), wasOrWere(1), wasOrWere(0)]).toEqual(['1 hour', '0.4 hours', '2 customers have', 'was', 'were']);
  });
});
