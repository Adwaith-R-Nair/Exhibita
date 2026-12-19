import { describe, expect, it } from 'vitest';
import { allocateCredit, byCompletion, isUnclear, shareCredit, type SharedRefund } from '../../src/core/collect/allocate';
import { VOID_REASON } from '../../src/core/sources/types';

const r = (id: string, amount: number) => ({ id, amount });
const split = (refunds: { id: string; amount: number }[], credit: number) => Object.fromEntries(allocateCredit(refunds, credit));

describe('allocateCredit', () => {
  it.each([
    ['nothing', 0, { a: 0, b: 0 }],
    ['part of the first', 40, { a: 40, b: 0 }],
    ['the first in full', 100, { a: 100, b: 0 }],
    ['the first and part of the second', 130, { a: 100, b: 30 }],
    ['both', 200, { a: 100, b: 100 }],
    ['more than both', 500, { a: 100, b: 100 }],
  ])('covers %s', (_what, credit, expected) => expect(split([r('a', 100), r('b', 100)], credit)).toEqual(expected));

  it('gives a whole smaller refund its money before part of a larger one', () => {
    expect(split([r('a', 100), r('b', 30)], 30)).toEqual({ a: 0, b: 30 });
  });

  it('orders by completion, with the ones that never completed last', () => {
    const list = [{ id: 'c', completedAt: null }, { id: 'b', completedAt: '2026-02-01T00:00:00Z' }, { id: 'a', completedAt: '2026-01-01T00:00:00Z' }];
    expect(list.sort(byCompletion).map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('shareCredit', () => {
  const sent = (id: string, amount: number): SharedRefund => ({ id, amount: amount as never, status: 'completed', completedAt: '2026-01-01T00:00:00Z', declineReason: null });
  const replaced = (id: string, amount: number, credited: number | null, incidentKey = 'INC-1'): SharedRefund => ({
    ...sent(id, amount), status: 'voided', declineReason: `${VOID_REASON.replaced} (${incidentKey}, tracked in SUP-1)`, queued: credited === null ? null : { incidentKey, credited },
  });
  const gone = (id: string, amount: number): SharedRefund => ({ ...sent(id, amount), status: 'voided', declineReason: 'Settled by accepting the chargeback on DSP-9' });
  const asked = (id: string, amount: number): SharedRefund => ({ ...sent(id, amount), status: 'requested', completedAt: null });
  const settled = (id: string, amount: number, byDisputes: number): SharedRefund => ({ ...replaced(id, amount, 0), queued: { incidentKey: 'INC-1', credited: 0, byDisputes } });
  const shares = (refunds: SharedRefund[], credited: number) =>
    Object.fromEntries([...shareCredit(refunds, credited)].map(([id, s]) => [id, isUnclear(s) ? `${s.least} to ${s.most}, counted ${s.credit}` : s.credit]));

  it.each<[string, SharedRefund[], number, Record<string, unknown>]>([
    ['a credit from before the queue goes to the refund recorded as sent', [replaced('a', 100, 100), sent('b', 100)], 100, { a: 0, b: 100 }],
    ['a later one may be either, and is counted for the queued refund', [replaced('a', 100, 0), sent('b', 100)], 100, { a: '0 to 100, counted 100', b: '0 to 100, counted 0' }],
    ['both are certain once the credit covers both', [replaced('a', 100, 0), sent('b', 100)], 200, { a: 100, b: 100 }],
    ['the queued refund alone on its charge is certain, in part too', [replaced('a', 100, 0)], 40, { a: 40 }],
    ['refunds paid together by one queued refund are no doubt to each other', [replaced('a', 100, 0), replaced('b', 50, 0)], 100, { a: 100, b: 0 }],
    ['two queued refunds are', [replaced('a', 100, 0), replaced('b', 100, 0, 'INC-2')], 100, { a: '0 to 100, counted 100', b: '0 to 100, counted 0' }],
    ['a refund paid before the queue is no doubt to anything', [sent('b', 100), replaced('a', 100, 100)], 200, { a: 100, b: 100 }],
    ['only what can be someone else\'s is in doubt', [replaced('a', 100, 0), sent('b', 40)], 100, { a: '60 to 100, counted 100', b: '0 to 40, counted 0' }],
    ['a refund a dispute settled is not expected to be paid', [replaced('a', 100, 0), gone('b', 100)], 100, { a: 100, b: 0 }],
    ['with no total kept from then, sent refunds come first as before', [replaced('a', 100, null), sent('b', 100)], 100, { a: 0, b: 100 }],
    ['a credit the processor took back leaves nothing in doubt', [replaced('a', 100, 100), sent('b', 100)], 0, { a: 0, b: 0 }],
    ['a refund nobody approved yet was not paid by a replay', [replaced('a', 100, 0), asked('b', 100)], 100, { a: 100, b: 0 }],
    ['and takes credit only after the ones that were', [asked('a', 100), sent('b', 100)], 150, { a: 50, b: 100 }],
    ['a queued refund a dispute settled gets no credit, so it casts no doubt', [settled('a', 100, 100), sent('b', 100)], 100, { a: 0, b: 100 }],
    ['one it settled in part can still have been paid the rest', [settled('a', 100, 60), sent('b', 100)], 50, { a: '0 to 40, counted 40', b: '10 to 50, counted 10' }],
    ['what it settled comes off the refund that had no credit before', [{ ...settled('a', 100, 170), queued: { incidentKey: 'INC-1', credited: 30, byDisputes: 170 } }, { ...settled('b', 100, 170), queued: { incidentKey: 'INC-1', credited: 30, byDisputes: 170 } }], 30, { a: 30, b: 0 }],
  ])('%s', (_what, refunds, credited, expected) => {
    expect(shares(refunds, credited)).toEqual(expected);
    expect(shares([...refunds].reverse(), credited)).toEqual(expected);
  });

  it('keeps a part that was written down, whatever is cancelled or agreed afterwards (MF-1, MF-2)', () => {
    const kept = (id: string, share: number, incidentKey: string): SharedRefund => ({ ...replaced(id, 100, 60), queued: { incidentKey, credited: 60, share } });
    // Both are cancelled for queued refunds now, so by its state neither comes before the other any more.
    expect(shares([kept('a', 0, 'INC-1'), kept('b', 60, 'INC-2')], 60)).toEqual({ a: 0, b: 60 });
    expect(shares([kept('a', 60, 'INC-1'), sent('b', 100)], 60)).toEqual({ a: 60, b: 0 });
    // What came later can have paid only what the queued refund was still for.
    expect(shares([kept('a', 60, 'INC-1')], 100)).toEqual({ a: 100 });
    // A dispute settled 70 of the first, so the processor had paid 30, and pays nothing more of it.
    expect(shares([{ ...gone('a', 100), settled: 70 }, sent('b', 100)], 50)).toEqual({ a: 30, b: 20 });
  });

  it('counts credit first for what a settlement no longer pays, since a person was asked to pay that by hand (ATK-2)', () => {
    const again = (id: string, amount: number, reopened: number, credited: number | null): SharedRefund => ({ ...gone(id, amount), settled: amount, reopened: { amount: reopened, credited } });
    // Nothing says it was not a replay of the other one, so the other one's part is in doubt, and neither is counted twice.
    expect(shares([again('a', 30, 30, 0), replaced('b', 59, 0)], 30)).toEqual({ a: '0 to 30, counted 30', b: '0 to 30, counted 0' });
    // What the processor had paid before the settlement is for the refund recorded as sent.
    expect(shares([again('a', 30, 30, 59), sent('b', 59)], 59)).toEqual({ a: 0, b: 59 });
    expect(shares([again('a', 30, 30, 59), sent('b', 59)], 89)).toEqual({ a: 30, b: 59 });
    // Only the part that does not count any more, also with no payer or total on record.
    expect(shares([{ ...gone('a', 30), reopened: { amount: 10, credited: null } }, replaced('b', 59, 0)], 10)).toEqual({ a: 10, b: '0 to 10, counted 0' });
  });

  it('says the most still owed on refunds that are paid together, which is less than on each of them added up', () => {
    const of = shareCredit([replaced('a', 100, 0), replaced('b', 50, 0), sent('c', 100)], 150);
    expect(of.get('a')!.unit).toEqual({ id: 'queued INC-1', atMost: 100 });
    expect(of.get('b')!.unit).toEqual(of.get('a')!.unit);
    expect(of.get('c')!.unit).toEqual({ id: 'c', atMost: 100 });
  });

  it('counts every part of the credit once, within its bounds', () => {
    for (let credited = 0; credited <= 300; credited += 10) {
      const all = [...shareCredit([replaced('a', 100, 30), sent('b', 70), replaced('c', 50, 60, 'INC-2'), sent('d', 80)], credited).values()];
      expect(all.reduce((sum, s) => sum + s.credit, 0)).toBe(credited);
      for (const s of all) expect(s.least <= s.credit && s.credit <= s.most).toBe(true);
    }
  });
});
