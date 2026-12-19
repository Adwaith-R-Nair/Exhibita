// The table of evidence states (rubric/meaning.ts) is what keeps a fact from being dropped, so it is checked
// against everything that makes, names or reads a state, and each meaning against what it does to a Fight.
import { describe, expect, it } from 'vitest';
import { challengeDispute } from '../../src/core/challenge/challenge';
import { collectEvidence, ONLY_FOR } from '../../src/core/collect/collect';
import { evaluateDispute } from '../../src/core/rubric/evaluate';
import { MEANING, meaningOf, type Meaning } from '../../src/core/rubric/meaning';
import { contradictingMessages, refundClaims } from '../../src/core/rubric/messages';
import { REASONS } from '../../src/core/rubric/reasons';
import { hasPhrase } from '../../src/core/rubric/states';
import { minor, type Dispute, type EvidenceItem, type EvidenceType, type ReasonKey } from '../../src/core/types';
import { finalVerdict } from '../../src/core/verdict';
import { nextCase, random } from '../support/spec-cases';

const KEYS = Object.keys(REASONS) as ReasonKey[];
const RECEIVED = '2026-11-20T00:00:00.000Z';
const EARLY = '2026-10-05T00:00:00.000Z';

const dispute = (reason: ReasonKey): Dispute => ({
  externalId: 'dp_1', chargeId: 'ch_a', orderId: 'ORD-1', customer: 'cus_1', amount: minor(10_000), currency: 'USD', network: 'visa', processorReason: 'test', reasonCode: reason, respondBy: null, receivedAt: RECEIVED, purchasedAt: '2026-10-01T00:00:00.000Z',
});
const ev = (type: EvidenceType, state: string, patch: Partial<EvidenceItem> = {}): EvidenceItem => ({ id: `${type}-${state}`, type, state, kind: 'fact', source: { kind: 'sql', key: `${type}/${state}` }, at: EARLY, ...patch });

/** Just enough for a Fight on each reason. */
const PROOF: Record<ReasonKey, EvidenceItem[]> = {
  'visa-13.1': [ev('delivery', 'delivered'), ev('refund', 'none')],
  'visa-13.3': [ev('product-description', 'matches-delivered'), ev('customer-message', 'no-complaint'), ev('refund', 'none')],
  'visa-13.6': [ev('refund', 'none')],
  'visa-12.6.1': [ev('order-pair', 'only-charge'), ev('incident', 'none')],
  'visa-10.4': [ev('3ds', 'authenticated')],
  'visa-13.2': [ev('cancellation', 'none-before-charge')],
};
const judge = (reason: ReasonKey, evidence: EvidenceItem[]) => {
  const evaluation = evaluateDispute(dispute(reason), evidence);
  const challenge = challengeDispute(dispute(reason), evidence, evaluation);
  return { findings: challenge.findings, ...finalVerdict(evaluation, challenge) };
};

const listed = (Object.entries(MEANING) as [EvidenceType, (typeof MEANING)[EvidenceType]][]).flatMap(([type, m]) => (typeof m === 'string' ? [] : Object.keys(m).map((state) => [type, state] as const)));
const having = (...meanings: Meaning[]) => listed.filter(([type, state]) => meanings.includes(meaningOf({ type, state })));
/** The reasons whose evidence can hold this type at all. */
const seenBy = (type: EvidenceType): readonly ReasonKey[] => ONLY_FOR[type] ?? KEYS;

describe('every state has one meaning', () => {
  it('each state the collector gives is in the table and has a phrase', () => {
    const next = random(11);
    const found = new Set<string>();
    for (let n = 0; n < 3000; n++) for (const e of collectEvidence(nextCase(next))) if (typeof MEANING[e.type] !== 'string') found.add(`${e.type} ${e.state}`);
    const known = new Set(listed.map(([type, state]) => `${type} ${state}`));
    expect([...found].filter((s) => !known.has(s))).toEqual([]);
    // The cases reach nearly all of them, or this would say little.
    expect(found.size).toBeGreaterThan(known.size * 0.8);
  });

  it('each state in the table has plain words for the panel and the pack', () => {
    expect(listed.filter(([, state]) => !hasPhrase(state))).toEqual([]);
  });

  it('each state a checklist names is in the table, and is accepted only if it can help', () => {
    for (const reason of Object.values(REASONS)) {
      for (const req of reason.requirements) {
        const states = (sets: typeof req.accepts | undefined) => (sets ?? []).flatMap((m) => m.states.map((state) => [m.type, state] as const));
        expect([...states(req.accepts), ...states(req.concedes), ...states(req.opposes)].filter(([type, state]) => !listed.some(([t, s]) => t === type && s === state))).toEqual([]);
        for (const [type, state] of states(req.accepts)) expect(['helps', 'helps-in-time', 'nothing-against', 'context']).toContain(meaningOf({ type, state }));
        for (const [type, state] of states(req.concedes)) expect(meaningOf({ type, state })).toBe('customer-right');
      }
    }
  });

  it('a state nobody listed is for a person, on every reason', () => {
    for (const reason of KEYS) expect(judge(reason, [...PROOF[reason], ev('refund', 'something-new')]).recommendation).toBe('investigate');
  });
});

describe('each meaning does what it says', () => {
  it.each(KEYS)('%s: the proof alone is a Fight', (reason) => {
    expect(judge(reason, PROOF[reason])).toMatchObject({ recommendation: 'fight', canSubmit: true, findings: [] });
  });

  it.each(having('person'))('%s %s stops a Fight and is named, whatever the reason', (type, state) => {
    // A type only one reason collects would never be seen by the others.
    expect(ONLY_FOR[type]).toBeUndefined();
    for (const reason of KEYS) {
      const item = ev(type, state);
      const j = judge(reason, [...PROOF[reason], item]);
      expect([reason, j.recommendation, j.canSubmit]).toEqual([reason, 'investigate', false]);
      expect(j.findings.filter((f) => f.severity !== 'note').flatMap((f) => f.evidence)).toContain(item);
    }
  });

  it.each(having('customer-right'))('%s %s is never a Fight', (type, state) => {
    for (const reason of seenBy(type)) expect([reason, judge(reason, [...PROOF[reason], ev(type, state)]).recommendation]).not.toEqual([reason, 'fight']);
  });

  it.each(having('helps-in-time'))('%s %s helps only when it is dated before the dispute, also behind another item', (type, state) => {
    for (const reason of seenBy(type)) {
      const verdict = (patch: Partial<EvidenceItem>) => judge(reason, [...PROOF[reason], ev(type, state, patch)]).recommendation;
      expect(verdict({})).toBe('fight');
      expect(verdict({ at: '2026-12-01T00:00:00.000Z' })).toBe('investigate');
      expect(verdict({ at: RECEIVED, meta: { settledAt: null } })).toBe('investigate');
    }
  });

  it.each(having('nothing-against'))('%s %s says so whatever its date (EV-2)', (type, state) => {
    for (const reason of seenBy(type)) {
      const asked = REASONS[reason].requirements.some((r) => r.accepts.some((m) => m.type === type && m.states.includes(state)));
      const proof = PROOF[reason].filter((e) => !asked || e.type !== type);
      const j = judge(reason, [...proof, ev(type, state, { at: '2026-12-01T00:00:00.000Z' })]);
      expect([reason, j.recommendation, j.findings]).toEqual([reason, 'fight', []]);
    }
  });

  it.each(having('over', 'context'))('%s %s changes nothing next to the proof', (type, state) => {
    for (const reason of seenBy(type)) {
      const proof = PROOF[reason].filter((e) => !(e.type === type && e.state === 'none'));
      const j = judge(reason, [...PROOF[reason], ev(type, state)]);
      expect([reason, j.recommendation, j.findings.filter((f) => f.severity !== 'note')]).toEqual([reason, 'fight', []]);
      // Alone it stands for "none here". Only credit not processed needs more: which charge was meant.
      if (meaningOf({ type, state }) === 'over') {
        const alone = judge(reason, [...proof, ev(type, state, { meta: { chargeId: 'ch_b', refundId: 'REF-B' }, at: '2026-12-01T00:00:00.000Z' })]);
        expect([reason, alone.recommendation]).toEqual([reason, reason === 'visa-13.6' ? 'investigate' : 'fight']);
      }
    }
  });

  it.each(having('checklist'))('%s %s is against us wherever a checklist needs that type', (type, state) => {
    const asking = KEYS.filter((k) => REASONS[k].requirements.some((r) => (typeof r.required === 'function' || r.required) && r.accepts.some((m) => m.type === type)));
    // Otherwise the state would count nowhere at all.
    expect(asking.length).toBeGreaterThan(0);
    for (const reason of asking) {
      const d = { ...dispute(reason), amount: minor(type === 'delivery-signature' ? 20_000 : 10_000) };
      // Without the other proofs the same item takes: 3-D Secure stands in for an order history, and the reverse.
      const same = REASONS[reason].requirements.filter((r) => r.accepts.some((m) => m.type === type)).flatMap((r) => r.accepts.map((m) => m.type));
      const evidence = [...PROOF[reason].filter((e) => !same.includes(e.type)), ev(type, state)];
      expect([reason, evaluateDispute(d, evidence).recommendation]).toEqual([reason, 'investigate']);
    }
  });

  it('what a customer can write against us counts on at least one reason, and nothing else does', () => {
    const counted = new Set(KEYS.flatMap((k) => [...contradictingMessages(dispute(k)), ...refundClaims(dispute(k))]));
    expect([...counted].sort()).toEqual(having('said-against').map(([, state]) => state).sort());
  });
});
