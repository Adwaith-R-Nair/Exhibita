import { describe, expect, it } from 'vitest';
import type { DisputeOutcome } from '../../src/core/account';
import { decideHeld as decide, heldCounts, heldToken, settledNote, type HeldDecision, type HeldRefund } from '../../src/core/held';

interface HeldDispute {
  issueKey: string;
  orderId: string;
  amount: number | null;
  currency: string | null;
  outcome: DisputeOutcome;
  chargeId?: string | null;
}

/** Each refund decided from its order's account. credited is what the processor returned of it; no entry means no charge on record. */
const decideHeld = (held: readonly (HeldRefund & { chargeId?: string | null })[], disputes: readonly HeldDispute[], credited: ReadonlyMap<string, number>): HeldDecision[] =>
  held.flatMap((h) =>
    decide(
      {
        orderId: h.orderId,
        refunds: [],
        rows: [{ incidentKey: 'INC-1', amount: h.amount, currency: h.currency, status: 'held', owed: h.amount - (credited.get(h.orderId) ?? 0), checked: credited.has(h.orderId), refundIds: ['REF'], chargeId: h.chargeId === undefined ? 'ch_a' : h.chargeId }],
        disputes: disputes.filter((d) => d.orderId === h.orderId).map(({ chargeId = 'ch_a', ...d }) => ({ ...d, id: d.issueKey, charges: chargeId === null ? [] : [chargeId] })),
        settled: [],
      },
      'INC-1',
    ),
  );

const refund = (orderId: string, amount = 10000): HeldRefund => ({ orderId, amount, currency: 'USD' });
const dispute = (orderId: string, outcome: HeldDispute['outcome'], amount: number | null = 10000, currency: string | null = 'USD', n = 1): HeldDispute => ({ issueKey: `DSP-${orderId}-${n}`, orderId, amount, currency, outcome });
const uncredited = (...orders: string[]) => new Map(orders.map((o) => [o, 0]));

describe('decideHeld', () => {
  it('releases a refund whose disputes were all won', () => {
    expect(decideHeld([refund('A')], [dispute('A', 'won'), dispute('A', 'won', 500, 'USD', 2)], uncredited('A'))).toEqual([{ orderId: 'A', action: 'release', issueKeys: ['DSP-A-1', 'DSP-A-2'] }]);
  });

  it('cancels, not releases, a won one the processor already credited', () => {
    expect(decideHeld([refund('A')], [dispute('A', 'won')], new Map([['A', 10000]]))[0]).toMatchObject({ action: 'cancel', why: 'credited' });
  });

  it('leaves a won one to a person when the processor returned only part of it', () => {
    expect(decideHeld([refund('A')], [dispute('A', 'won')], new Map([['A', 9999]]))[0]).toMatchObject({ action: 'wait', byHand: true });
  });

  it('says whether waiting will settle it or a person must decide', () => {
    const [open, small, odd] = decideHeld([refund('A'), refund('B'), refund('C')], [dispute('A', 'open'), dispute('B', 'lost', 1), dispute('C', 'unknown')], uncredited('A', 'B', 'C'));
    expect([open, small, odd].map((d) => (d as { byHand: boolean }).byHand)).toEqual([false, true, true]);
  });

  it('cancels a refund whose dispute was lost and covered it', () => {
    expect(decideHeld([refund('A', 10000)], [dispute('A', 'lost', 10000)], uncredited('A'))[0]).toMatchObject({ action: 'cancel', why: 'lost' });
    expect(decideHeld([refund('A', 10000)], [dispute('A', 'lost', 12000)], new Map())[0]).toMatchObject({ action: 'cancel', why: 'lost' });
  });

  it('keeps it held when the lost dispute was smaller than the refund, in another currency, or unreadable', () => {
    expect(decideHeld([refund('A', 10000)], [dispute('A', 'lost', 4000)], uncredited('A'))[0]).toMatchObject({ action: 'wait', why: expect.stringMatching(/does not cover/) });
    expect(decideHeld([refund('A')], [dispute('A', 'lost', 10000, 'GBP')], uncredited('A'))[0]).toMatchObject({ action: 'wait' });
    expect(decideHeld([refund('A')], [dispute('A', 'lost', null, null)], uncredited('A'))[0]).toMatchObject({ action: 'wait' });
  });

  it('counts two lost disputes together toward covering the refund', () => {
    expect(decideHeld([refund('A', 10000)], [dispute('A', 'lost', 6000), dispute('A', 'lost', 4000, 'USD', 2)], uncredited('A'))[0]).toMatchObject({ action: 'cancel', why: 'lost' });
  });

  it('leaves it held while any dispute is open or unreadable, however the others ended', () => {
    expect(decideHeld([refund('A')], [dispute('A', 'won'), dispute('A', 'open', 100, 'USD', 2)], uncredited('A'))[0]!.action).toBe('wait');
    expect(decideHeld([refund('A')], [dispute('A', 'lost'), dispute('A', 'unknown', null, null, 2)], uncredited('A'))[0]!.action).toBe('wait');
  });

  it('leaves it held when no dispute is on record, or the processor has no charge to check', () => {
    expect(decideHeld([refund('A')], [], new Map())[0]!.action).toBe('wait');
    expect(decideHeld([refund('A')], [dispute('A', 'won')], new Map())[0]).toMatchObject({ action: 'wait', why: expect.stringMatching(/no record of the charge/) });
  });
});

describe('decideHeld goes by the charge the held refund pays back', () => {
  const on = (chargeId: string | null) => ({ ...refund('A'), chargeId });
  const about = (chargeId: string | null, outcome: HeldDispute['outcome'], n = 1): HeldDispute => ({ ...dispute('A', outcome, 10000, 'USD', n), chargeId });

  it('cancels it only for a lost dispute on that charge', () => {
    expect(decideHeld([on('ch_a')], [about('ch_a', 'lost')], uncredited('A'))[0]).toMatchObject({ action: 'cancel', why: 'lost' });
    expect(decideHeld([on('ch_a')], [about('ch_b', 'lost')], uncredited('A'))[0]).toMatchObject({ action: 'wait', byHand: true, why: expect.stringMatching(/not on the charge/) });
    expect(decideHeld([on('ch_a')], [about('ch_a', 'lost'), about('ch_b', 'lost', 2)], uncredited('A'))[0]).toMatchObject({ action: 'cancel', why: 'lost' });
  });

  it('leaves it to a person when either side does not name one charge', () => {
    expect(decideHeld([on(null)], [about('ch_a', 'lost')], uncredited('A'))[0]).toMatchObject({ action: 'wait', byHand: true });
    expect(decideHeld([on('ch_a')], [about(null, 'lost')], uncredited('A'))[0]).toMatchObject({ action: 'wait', byHand: true });
    expect(decideHeld([on(null)], [about(null, 'lost')], uncredited('A'))[0]).toMatchObject({ action: 'wait', byHand: true });
  });
});

describe('heldCounts and heldToken', () => {
  const held = [refund('A'), refund('B'), refund('C'), refund('D')];
  const disputes = [dispute('A', 'won'), dispute('B', 'lost'), dispute('C', 'open')];
  const credited = new Map([['A', 0], ['B', 0], ['C', 0]]);
  const decisions = decideHeld(held, disputes, credited);

  it('counts what each outcome would do, and what waits', () => {
    expect(heldCounts(decisions)).toEqual({ open: 1, won: 1, lost: 1, credited: 0, byHand: 1 });
  });

  it('changes when a dispute is decided, and not otherwise', () => {
    const same = heldToken(held, decideHeld(held, [...disputes], credited));
    expect(heldToken(held, decisions)).toBe(same);
    expect(heldToken(held, decideHeld(held, [dispute('A', 'won'), dispute('B', 'lost'), dispute('C', 'won')], credited))).not.toBe(same);
  });

  it('writes a plain note for each action', () => {
    expect(settledNote(decisions[0]!, 'INC-1')).toMatch(/released.*won/);
    expect(settledNote(decisions[1]!, 'INC-1')).toMatch(/cancelled.*lost/);
    expect(settledNote({ orderId: 'A', action: 'cancel', why: 'credited', issueKeys: [] }, 'INC-1')).toMatch(/already returned at least that much/);
  });
});

describe('a crash between confirming cancellation and removing the held row', () => {
  it.each(['lost', 'won'] as const)('finishes a recorded cancellation even if other debts share its charge (%s)', (outcome) => {
    const decisions = decide({
      orderId: 'A', refunds: [],
      rows: [{ incidentKey: 'INC-1', amount: 8900, currency: 'USD', status: 'held', owed: 8900, checked: true, refundIds: ['REF'], chargeId: 'ch_a' }],
      disputes: [{ id: 'dp', issueKey: 'DSP-1', charges: ['ch_a'], amount: 1500, currency: 'USD', outcome }],
      settled: [
        { by: 'dp', item: 'queue:INC-1:A', amount: 1500, currency: 'USD' },
        { by: 'person', item: 'queue:INC-1:A', amount: 6400, currency: 'USD' },
      ],
    }, 'INC-1');
    expect(decisions).toMatchObject([{ action: 'cancel', why: 'person', settles: [] }]);
  });
});
