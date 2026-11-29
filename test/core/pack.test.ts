import { describe, expect, it } from 'vitest';
import { challengeDispute } from '../../src/core/challenge/challenge';
import { buildDefensePack, packFingerprint } from '../../src/core/pack';
import { evaluateDispute } from '../../src/core/rubric/evaluate';
import { minor, type Dispute, type EvidenceItem } from '../../src/core/types';
import { finalVerdict } from '../../src/core/verdict';

const dispute: Dispute = {
  externalId: 'dp_1', chargeId: 'ch_1', orderId: 'ORD-1', customer: 'cus_1', amount: minor(8900), currency: 'USD',
  processorReason: 'product_not_received', reasonCode: 'visa-13.1', respondBy: '2026-12-10T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z', purchasedAt: '2026-10-01T00:00:00Z',
};
const ev = (id: string, type: EvidenceItem['type'], state: string, key: string, kind: EvidenceItem['kind'] = 'fact', quote?: string): EvidenceItem => ({
  id, type, state, kind, source: { kind: 'sql', key, url: `https://example.test/${key}` }, at: '2026-10-05T10:00:00Z', ...(quote ? { meta: { quote } } : {}),
});
const evidence = [ev('a', 'delivery', 'delivered', 'orders/ORD-1'), ev('b', 'refund', 'none', 'refunds?order=ORD-1'), ev('c', 'customer-message', 'acknowledged-receipt', 'SUP-9', 'inference', 'got it, thanks')];
const run = (items: EvidenceItem[]) => {
  const evaluation = evaluateDispute(dispute, items);
  const challenge = challengeDispute(dispute, items, evaluation);
  return { evaluation, challenge, verdict: finalVerdict(evaluation, challenge) };
};

describe('buildDefensePack', () => {
  const { evaluation, challenge, verdict } = run(evidence);
  const pack = buildDefensePack({ issueKey: 'DSP-7', dispute, evidence, evaluation, challenge, verdict, builtAt: '2026-11-29T00:00:00Z' });

  it('numbers exhibits in order and keeps each source, date, state and Record or Inference label', () => {
    expect(pack.ok).toBe(true);
    if (!pack.ok) return;
    expect(pack.exhibits.map((e) => e.number)).toEqual([1, 2, 3]);
    expect(pack.exhibits[0]).toMatchObject({ title: 'Exhibit 1: Delivery', label: 'Record', source: 'orders/ORD-1', date: '2026-10-05' });
    expect(pack.exhibits[2]).toMatchObject({ label: 'Inference', quote: 'got it, thanks' });
  });

  it('maps each requirement to the exhibit that meets it', () => {
    if (!pack.ok) return;
    expect(pack.requirements.find((r) => r.label.startsWith('Proof of delivery'))?.exhibits).toEqual([1]);
  });

  it('fingerprints the evidence snapshot so later edits are detectable', () => {
    if (!pack.ok) return;
    expect(pack.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(packFingerprint(dispute, evidence)).toBe(pack.fingerprint);
    expect(packFingerprint(dispute, [...evidence].reverse())).not.toBe(pack.fingerprint);
    const edited = evidence.map((e) => (e.id === 'b' ? { ...e, state: 'approved-not-completed' } : e));
    expect(packFingerprint(dispute, edited)).not.toBe(pack.fingerprint);
  });

  it('refuses to build a pack for a dispute that should not be submitted', () => {
    const weak = run([ev('b', 'refund', 'none', 'refunds?order=ORD-1')]);
    const refused = buildDefensePack({ issueKey: 'DSP-8', dispute, evidence: [], evaluation: weak.evaluation, challenge: weak.challenge, verdict: weak.verdict, builtAt: '2026-11-29T00:00:00Z' });
    expect(refused).toMatchObject({ ok: false });
  });

  it('never states a win percentage', () => {
    if (!pack.ok) return;
    expect(JSON.stringify(pack)).not.toMatch(/%|probab|likely to win|chance/i);
  });
});
