import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { asDisputeRecord, canonicalJson, collectedUnderCurrentRules, COLLECTOR_VERSION, ordersOf, OUTDATED_MESSAGE, RECORD_SCHEMA_VERSION, upToDate, withKnownNetwork, withMissingFrom, type DisputeRecord } from '../../src/core/record';
import { reconcileRecord, reconcileSettled, RECORD_RECHECK_MS } from '../../src/core/record-copy';
import { challengeDispute } from '../../src/core/challenge/challenge';
import { evaluateDispute } from '../../src/core/rubric/evaluate';
import { whyBlocked } from '../../src/core/shown';
import { minor } from '../../src/core/types';
import { finalVerdict } from '../../src/core/verdict';

const valid = {
  schemaVersion: RECORD_SCHEMA_VERSION,
  dispute: { externalId: 'dp_1', amount: 100 },
  evidence: [],
  raw: {},
  collectedAt: null,
};

describe('asDisputeRecord', () => {
  it('accepts a record of the current schema version', () => {
    expect(asDisputeRecord(valid)).toBe(valid);
  });

  it.each([
    ['null', null],
    ['a string', 'exhibita'],
    ['an older schema version', { ...valid, schemaVersion: 0 }],
    ['a missing dispute', { ...valid, dispute: null }],
    ['evidence that is not a list', { ...valid, evidence: {} }],
  ])('rejects %s', (_label, value) => {
    expect(asDisputeRecord(value)).toBeNull();
  });
});

describe('minor', () => {
  it('rejects fractional cents', () => {
    expect(() => minor(12.5)).toThrow(RangeError);
    expect(minor(1250)).toBe(1250);
  });
});

describe('canonicalJson', () => {
  it('ignores key order but not values', () => {
    expect(canonicalJson({ a: 1, b: [1, { y: 2, x: 1 }] })).toBe(canonicalJson({ b: [1, { x: 1, y: 2 }], a: 1 }));
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});

describe('reconcileRecord', () => {
  const stored = { ...valid, dispute: { ...valid.dispute, amount: minor(8900) } } as unknown as DisputeRecord;
  const forged = { ...stored, evidence: [{ id: 'x', type: 'delivery', state: 'delivered' }] } as unknown as DisputeRecord;

  it('trusts the stored copy when the work item copy matches it', () => {
    const copy = JSON.parse(JSON.stringify(stored)) as DisputeRecord;
    expect(reconcileRecord(stored, copy)).toEqual({ trust: 'verified', record: stored });
  });

  it('uses the stored copy and flags it when the work item copy was edited', () => {
    expect(reconcileRecord(stored, forged)).toEqual({ trust: 'copy-changed', record: stored });
  });

  it('uses the stored copy and flags it when the work item copy was removed', () => {
    expect(reconcileRecord(stored, null)).toEqual({ trust: 'copy-changed', record: stored });
  });

  it('never trusts a work item copy that Exhibita did not store', () => {
    expect(reconcileRecord(null, forged)).toEqual({ trust: 'unverified', record: null });
  });

  it('reports no record when neither copy exists', () => {
    expect(reconcileRecord(null, null)).toEqual({ trust: 'none', record: null });
  });
});

describe('reconcileSettled', () => {
  const stored = { ...valid, dispute: { ...valid.dispute, amount: minor(8900) } } as unknown as DisputeRecord;
  const older = { ...stored, collectedAt: null, evidence: [{ id: 'old' }] } as unknown as DisputeRecord;
  const forged = { ...stored, evidence: [{ id: 'x', type: 'delivery', state: 'delivered' }] } as unknown as DisputeRecord;

  // Each call returns the next pair of reads, as app storage and the work item would answer them.
  const reads = (...pairs: Array<[DisputeRecord | null, DisputeRecord | null]>) => {
    let i = 0;
    return async () => pairs[Math.min(i++, pairs.length - 1)]!;
  };
  const waits: number[] = [];
  const wait = async (ms: number) => {
    waits.push(ms);
  };

  it('does not wait when the copies already match', async () => {
    waits.length = 0;
    expect(await reconcileSettled(reads([stored, stored]), wait)).toEqual({ trust: 'verified', record: stored });
    expect(waits).toEqual([]);
  });

  it('reads again before warning, so a save caught between its two writes is not called an edit', async () => {
    waits.length = 0;
    expect(await reconcileSettled(reads([stored, older], [stored, stored]), wait)).toEqual({ trust: 'verified', record: stored });
    expect(waits).toEqual([RECORD_RECHECK_MS]);
  });

  it('still flags a work item copy that differs on the second read', async () => {
    waits.length = 0;
    expect(await reconcileSettled(reads([stored, forged], [stored, forged]), wait)).toEqual({ trust: 'copy-changed', record: stored });
    expect(waits).toEqual([RECORD_RECHECK_MS]);
  });

  it('never waits for a record Exhibita did not store', async () => {
    waits.length = 0;
    expect(await reconcileSettled(reads([null, forged]), wait)).toEqual({ trust: 'unverified', record: null });
    expect(waits).toEqual([]);
  });
});

describe('withKnownNetwork (UPG-6)', () => {
  const rec = (network: string | undefined, raw: unknown) => ({ ...valid, dispute: { ...valid.dispute, network }, raw }) as unknown as DisputeRecord;
  const event = (brand: unknown) => ({ data: { object: { payment_method_details: { card: { brand } } } } });

  it('fills in only an unknown network, from the original event', () => {
    expect(withKnownNetwork(rec('unknown', event('JCB'))).dispute.network).toBe('jcb');
    expect(withKnownNetwork(rec(undefined, event('american express'))).dispute.network).toBe('amex');
    expect(withKnownNetwork(rec('visa', event('jcb'))).dispute.network).toBe('visa');
  });

  it.each([null, undefined, 'text', [], {}, { data: 5 }, { bytes: 99_000, sha256: 'ab' }, event(7), event('unknown')])('leaves it unknown when the event is %j', (raw) => {
    const r = rec('unknown', raw);
    expect(withKnownNetwork(r)).toBe(r);
  });
});

describe('collectedUnderCurrentRules', () => {
  it.each([[undefined, false], [null, false], ['2', false], [COLLECTOR_VERSION - 1, false], [COLLECTOR_VERSION, true]])('%j is %s', (collectedWith, expected) => {
    expect(collectedUnderCurrentRules({ collectedWith } as never)).toBe(expected);
  });
});

describe('what the pages import', () => {
  // The pages run in a browser: a Node module anywhere below them breaks the whole page.
  it.each(['panel.tsx', 'admin.tsx', 'systemic.tsx'])('%s reaches no Node or Forge backend module', (page) => {
    const seen = new Set<string>();
    const bad: string[] = [];
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [line, from] of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\b[^;]*?from '([^']+)'/gm)) {
        if (/^(import|export) type\b/.test(line)) continue;
        if (!from!.startsWith('.')) { if (!/^(react|@forge\/(react|bridge))$/.test(from!)) bad.push(`${file}: ${from}`); continue; }
        const base = join(dirname(file), from!);
        visit([`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find((f) => existsSync(f))!);
      }
    };
    visit(join(import.meta.dirname, '../../src/frontend', page));
    expect(bad).toEqual([]);
    expect(seen.size).toBeGreaterThan(1);
  });
});

describe('upToDate', () => {
  const refund = (state: string, note?: string) => ({ id: 'ev-refund-REF-1', type: 'refund', state, kind: 'fact', source: { kind: 'sql', key: 'refunds/REF-1' }, at: '2026-12-01T00:00:00.000Z', ...(note ? { note } : {}) });
  const stateOf = (item: unknown) => upToDate({ ...valid, evidence: [item] } as unknown as DisputeRecord).evidence[0]!.state;

  it('gives a refund replaced by a proactive one its own state, whatever the note begins with', () => {
    expect(stateOf(refund('voided-settled-by-dispute', 'Declined: Replaced by a proactive refund (INC-1, tracked in SUP-9)'))).toBe('voided-replaced-by-proactive-refund');
    expect(stateOf(refund('voided-settled-by-dispute', 'Support ticket SUP-3. Declined: Replaced by a proactive refund (INC-1, tracked in SUP-9)'))).toBe('voided-replaced-by-proactive-refund');
  });

  it('leaves every other refund, and a record with nothing to correct, as they are', () => {
    expect(stateOf(refund('voided-settled-by-dispute', 'Declined: Settled by accepting the chargeback on DSP-1'))).toBe('voided-settled-by-dispute');
    expect(stateOf(refund('voided-settled-by-dispute'))).toBe('voided-settled-by-dispute');
    expect(stateOf(refund('declined-per-policy', 'Declined: Replaced by a proactive refund (INC-1)'))).toBe('declined-per-policy');
    const record = { ...valid, evidence: [refund('requested')] } as unknown as DisputeRecord;
    expect(upToDate(record)).toBe(record);
  });
});

describe('upToDate, for a refund cancelled because of a dispute', () => {
  const noteOf = (note: string, type = 'refund') => upToDate({ ...valid, evidence: [{ id: 'e', type, state: 'voided-settled-by-dispute', kind: 'fact', source: { kind: 'sql', key: 'refunds/REF-1' }, at: '', note }] } as unknown as DisputeRecord).evidence[0]!.note;

  it.each([
    ['Cancelled: Settled by accepting the chargeback on DSP-3', 'Cancelled: Settled by accepting the chargeback'],
    ['Support ticket SUP-3. Declined: Settled by losing the chargeback on dp_demo_0034', 'Support ticket SUP-3. Declined: Settled by losing the chargeback'],
    ['Cancelled: Settled by accepting the chargeback', 'Cancelled: Settled by accepting the chargeback'],
    ['Cancelled: Replaced by a proactive refund (INC-1, tracked in SUP-9)', 'Cancelled: Replaced by a proactive refund (INC-1, tracked in SUP-9)'],
  ])('%s', (stored, shown) => {
    expect(noteOf(stored)).toBe(shown);
  });
  it('never touches what a customer wrote', () => {
    const said = 'They told me: Settled by losing the chargeback on DSP-3';
    expect(noteOf(said, 'customer-message')).toBe(said);
  });
});

describe('upToDate, for a refund on another charge of the order', () => {
  const DISPUTED = { ...valid.dispute, chargeId: 'ch_a', amount: 10_000, currency: 'USD', network: 'visa', networkReasonCode: '10.4', reasonCode: 'visa-10.4', receivedAt: '2026-11-20T00:00:00.000Z' };
  const item = (type: string, state: string, meta: object = {}, key = `${type}/1`) => ({ id: `${type}-${state}`, type, state, kind: 'fact', source: { kind: 'sql', key }, at: '2026-10-05T00:00:00.000Z', meta });
  const stored = (evidence: unknown[], dispute: object = {}) => ({ ...valid, dispute: { ...DISPUTED, ...dispute }, evidence, collectedAt: '2026-12-01T00:00:00.000Z' }) as unknown as DisputeRecord;
  const answer = (record: DisputeRecord) => {
    const { dispute, evidence, ...rest } = upToDate(record);
    const evaluation = evaluateDispute(dispute, evidence);
    const challenge = challengeDispute(dispute, evidence, evaluation);
    const verdict = finalVerdict(evaluation, challenge, { currentRules: collectedUnderCurrentRules(rest) });
    return { evidence, verdict, findings: challenge.findings, says: whyBlocked({ dispute, evaluation, findings: challenge.findings, verdict }) };
  };
  const CLOSED = ['completed-after-dispute', 'completed-date-unknown', 'voided-cancelled', 'voided-settled-by-dispute'];
  const refundB = { refundId: 'REF-B', amount: 3000, currency: 'USD' };

  it.each(CLOSED)('%s: the Fight stands, and the one thing to do is collect again', (state) => {
    const named = [item('3ds', 'authenticated'), item('refund', state, { ...refundB, chargeId: 'ch_b' })];
    // The released version named the charge only on the processor's item.
    const released = [item('3ds', 'authenticated'), item('refund', state, refundB), item('processor-refund', 'settled', { ...refundB, chargeId: 'ch_b' })];
    for (const record of [stored(named), stored(released)]) {
      const a = answer(record);
      expect([a.verdict.recommendation, a.verdict.outdated]).toEqual(['fight', true]);
      expect(a.findings).toEqual([]);
      expect(a.says).toBe(OUTDATED_MESSAGE);
      expect(a.evidence[1]!.state).toBe('closed-on-another-charge');
    }
  });

  it.each(CLOSED)('%s: keeps its state on the disputed charge, on an unknown one, and on the other half of a pair', (state) => {
    const stateOf = (record: DisputeRecord) => upToDate(record).evidence.find((e) => e.type === 'refund')!.state;
    expect(stateOf(stored([item('refund', state, { ...refundB, chargeId: 'ch_a' })]))).toBe(state);
    expect(stateOf(stored([item('refund', state, refundB)]))).toBe(state);
    expect(stateOf(stored([item('refund', state, { ...refundB, chargeId: 'ch_b' })], { chargeId: null }))).toBe(state);
    const pair = (pairState: string) => stored([item('refund', state, { ...refundB, chargeId: 'ch_b' }), item('order-pair', pairState, {}, 'charges/ch_b')], { reasonCode: 'visa-12.6.1', networkReasonCode: '12.6.1' });
    expect(stateOf(pair('duplicate'))).toBe(state);
    expect(stateOf(pair('duplicate-refunded'))).toBe('closed-on-another-charge');
  });
});

describe('withMissingFrom', () => {
  const rec = (dispute: object, raw: unknown) => ({ ...valid, dispute: { externalId: 'dp_1', amount: 100, ...dispute }, raw }) as unknown as DisputeRecord;
  const known = rec({ orderId: 'O-2', network: 'visa', networkReasonCode: '13.1', reasonCode: 'visa-13.1', processorReason: 'product_not_received', amount: 999 }, 'new');

  it('fills in the order alone, or the network with everything that came with it, and nothing else', () => {
    expect(withMissingFrom(rec({ orderId: null, network: 'amex' }, 'old'), known)).toEqual(rec({ orderId: 'O-2', network: 'amex' }, 'old'));
    expect(withMissingFrom(rec({ orderId: 'O-1', network: 'unknown' }, 'old'), known))
      .toEqual(rec({ orderId: 'O-1', network: 'visa', networkReasonCode: '13.1', reasonCode: 'visa-13.1', processorReason: 'product_not_received' }, 'new'));
  });

  it('returns the same record when there is nothing to fill in', () => {
    const full = rec({ orderId: 'O-1', network: 'amex' }, 'old');
    const empty = rec({ orderId: null }, 'old');
    expect(withMissingFrom(full, known)).toBe(full);
    expect(withMissingFrom(empty, rec({ orderId: null, network: 'unknown' }, 'new'))).toBe(empty);
  });

  it('fills in a charge, and never replaces one', () => {
    expect(withMissingFrom(rec({ orderId: 'O-1', chargeId: null }, 'old'), rec({ orderId: 'O-2', chargeId: 'ch_2' }, 'new'))).toEqual(rec({ orderId: 'O-1', chargeId: 'ch_2' }, 'old'));
    const full = rec({ orderId: 'O-1', chargeId: 'ch_1' }, 'old');
    expect(withMissingFrom(full, rec({ chargeId: 'ch_2' }, 'new'))).toBe(full);
  });

  it('keeps a known reason and code when the event with the network states neither, and works out the checklist again', () => {
    const before = rec({ network: 'unknown', networkReasonCode: '13.1', processorReason: 'product_not_received', reasonCode: 'visa-13.1' }, 'old');
    const after = withMissingFrom(before, rec({ network: 'visa', networkReasonCode: null, processorReason: 'general', reasonCode: 'unknown' }, 'new'));
    expect(after).toEqual(rec({ network: 'visa', networkReasonCode: '13.1', processorReason: 'product_not_received', reasonCode: 'visa-13.1' }, 'new'));
  });

  it('takes a missing reason or code later, but never from an event about another network', () => {
    const before = rec({ network: 'visa', networkReasonCode: null, processorReason: 'general', reasonCode: 'unknown' }, 'old');
    expect(withMissingFrom(before, known).dispute).toMatchObject({ networkReasonCode: '13.1', processorReason: 'product_not_received', reasonCode: 'visa-13.1' });
    expect(withMissingFrom(before, rec({ network: 'mastercard', networkReasonCode: '4853', processorReason: 'fraudulent' }, 'new'))).toBe(before);
  });

  it('does not give up a whole webhook for the size and hash of another', () => {
    const stub = { omitted: 'The webhook was too large to keep', bytes: 95_000, sha256: 'x' };
    const whole = { type: 'charge.dispute.created' };
    const visa = (raw: unknown) => rec({ network: 'visa' }, raw);
    expect(withMissingFrom(rec({ network: 'unknown' }, whole), visa(stub)).raw).toEqual(whole);
    expect(withMissingFrom(rec({ network: 'unknown' }, stub), visa(whole)).raw).toEqual(whole);
    expect(withMissingFrom(rec({ network: 'unknown' }, null), visa(stub)).raw).toEqual(stub);
  });

  it('has nothing more to take from a record it was just filled from, so no event is asked for twice', () => {
    for (const from of [known, rec({ orderId: 'O-2', chargeId: 'ch_2', network: 'visa', networkReasonCode: null, processorReason: 'general' }, 'new')]) {
      const filled = withMissingFrom(rec({ orderId: null, network: 'unknown', processorReason: 'general' }, 'old'), from);
      expect(withMissingFrom(filled, from)).toBe(filled);
    }
  });
});

describe('ordersOf', () => {
  it.each([
    ['nothing known', null, null, null, null, [null, null]],
    ['only the charge known', null, null, null, 'C', ['C', null]],
    ['the dispute and its charge agree', null, null, 'A', 'A', ['A', null]],
    ['the dispute names another order than its charge', null, null, 'A', 'C', ['A', 'C']],
    ['the ledger knows more than the event', null, { orderId: 'L', chargeOrderId: 'C' }, null, null, ['L', 'C']],
    ['the ledger keeps its order against a later event', null, { orderId: 'L', chargeOrderId: null }, 'A', null, ['L', null]],
    ['even when it only had the charge\'s', null, { orderId: 'C', chargeOrderId: null }, 'A', 'C', ['C', null]],
    ['the charge is learned after the ledger was written', null, { orderId: 'L', chargeOrderId: null }, 'L', 'C', ['L', 'C']],
    ['the ledger had neither', null, { orderId: null, chargeOrderId: null }, 'A', 'C', ['A', 'C']],
    ['the record names an order and the ledger only its charge\'s', 'R', { orderId: 'C', chargeOrderId: null }, 'A', 'C', ['R', 'C']],
    ['the record names the order the ledger has as the charge\'s', 'C', { orderId: 'L', chargeOrderId: 'C' }, null, 'C', ['C', null]],
  ])('%s', (_what, recorded, ledger, named, charge, [orderId, chargeOrderId]) => {
    const known = ordersOf(recorded, ledger, named, charge);
    expect(known).toEqual({ orderId, chargeOrderId });
    expect(ordersOf(recorded, known, named, charge)).toEqual(known);
  });
});
