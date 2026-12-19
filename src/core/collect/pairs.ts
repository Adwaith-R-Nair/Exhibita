// A charge taken twice is owed back once. Whether the extra charge is still owed is decided here, for the
// evidence, the cluster plan and the check just before accepting, so all three always agree.

import { checklistFor } from '../rubric/reasons';
import type { ChargeRow } from '../sources/types';
import type { EvidenceItem } from '../types';

/** The processor refunded this charge in full. A part refund is not that, and a date alone says nothing. */
export const isRefunded = (c: ChargeRow): boolean => c.amount > 0 && c.amountRefunded >= c.amount;

/** Some or all of it went back, or a refund date with no amount says it may have. */
const moneyBack = (c: ChargeRow): boolean => c.amountRefunded > 0 || !!c.refundedAt;

export const sameMoney = (a: ChargeRow, b: ChargeRow): boolean => a.amount === b.amount && a.currency === b.currency;

/** Two charges for the same money on one order are one charge taken twice: is the extra one still owed back? */
export function twinState(a: ChargeRow, b: ChargeRow): 'duplicate' | 'duplicate-refunded' | 'duplicate-refund-unclear' {
  // By the amount the processor refunded, never by a date alone.
  if (isRefunded(a) || isRefunded(b)) return 'duplicate-refunded';
  return moneyBack(a) || moneyBack(b) ? 'duplicate-refund-unclear' : 'duplicate';
}

/** The other charges for the same money on the disputed charge's order. */
export const twinsOf = (disputed: ChargeRow, charges: readonly ChargeRow[]): ChargeRow[] =>
  charges.filter((c) => c.id !== disputed.id && c.orderId === disputed.orderId && sameMoney(c, disputed));

/**
 * Whether money went back on the other half of a charge taken twice: the two are one payment, owed back once. Only for
 * a pair an incident's record names as that, since an order can also be paid in two equal parts.
 */
export const otherHalfReturned = (c: ChargeRow, charges: readonly ChargeRow[], takenTwice: ReadonlySet<string>): boolean =>
  twinsOf(c, charges).some((t) => moneyBack(t) && (takenTwice.has(c.id) || takenTwice.has(t.id)));

/** What the refunds recorded on one charge come to, and how far they went: the half with the lowest number comes first. */
export interface RefundedHalf {
  amount: number;
  /** 0: the processor or a dispute returned money of them. 1: one is queued. 2: one is on hold, or was cancelled for something. 3: neither. */
  rank: number;
}

/**
 * Whether the refunds on the other half of a payment taken twice leave no room for all of the ones on this charge: one
 * of the charges stays paid. The half whose refund went furthest comes first, so one of them is in doubt, or both once
 * money went back on both.
 */
export function otherHalfOwed(c: ChargeRow, charges: readonly ChargeRow[], takenTwice: ReadonlySet<string>, refunded: ReadonlyMap<string, RefundedHalf>): boolean {
  const twins = twinsOf(c, charges);
  const mine = refunded.get(c.id);
  if (!mine || ![c, ...twins].some((t) => takenTwice.has(t.id))) return false;
  const first = twins.flatMap((t) => {
    const other = refunded.get(t.id);
    const comesFirst = other && (other.rank === 0 || (other.rank - mine.rank || (t.id < c.id ? -1 : 1)) < 0);
    return comesFirst ? [other.amount] : [];
  });
  return first.length > 0 && first.reduce((a, b) => a + b, mine.amount) > c.amount * twins.length;
}

/**
 * For a charge recorded as taken twice: is one still owed back? One purchase can also go through as two
 * orders, so a refund of the customer's same-amount charge on another order leaves it unclear. With no second
 * charge on record at all, the record that says it was taken twice stands.
 */
export function extraCharge(disputed: ChargeRow, charges: readonly ChargeRow[]): 'owed' | 'repaired' | 'unclear' {
  const states = twinsOf(disputed, charges).map((c) => twinState(c, disputed));
  if (states.includes('duplicate')) return 'owed';
  if (states.length > 0) return states.includes('duplicate-refund-unclear') ? 'unclear' : 'repaired';
  const others = charges.filter((c) => c.id !== disputed.id);
  // A second charge that does not match: nothing says which of them is extra.
  if (others.some((c) => c.orderId === disputed.orderId)) return 'unclear';
  return others.some((c) => c.customerId === disputed.customerId && sameMoney(c, disputed) && moneyBack(c)) ? 'unclear' : 'owed';
}

/** Whether accepting this dispute would return a charge because it was taken twice. */
export const restsOnPair = (evidence: readonly EvidenceItem[]): boolean =>
  evidence.some((e) => (e.type === 'order-pair' && e.state === 'duplicate') || (e.type === 'incident' && e.state === 'caused-duplicate-charge'));

/** The processor refunded all of this charge by that moment, going by its own date: nothing more can be owed on it. */
export const returnedBy = (c: ChargeRow, moment: number | null): boolean =>
  isRefunded(c) && !!c.refundedAt && moment !== null && Date.parse(c.refundedAt) <= moment;

/** Whether every extra one of a charge taken several times was back by that moment. One of them stays paid. */
export const extrasReturnedBy = (disputed: ChargeRow, charges: readonly ChargeRow[], moment: number | null): boolean => {
  const twins = twinsOf(disputed, charges);
  return [disputed, ...twins].filter((c) => returnedBy(c, moment)).length >= twins.length;
};

/** The reasons that ask for a credit still owed, so for the extra charge, and not for what was bought. */
const ASKS_FOR_CREDIT: ReadonlySet<string> = new Set(['visa-12.6.1', 'visa-13.6']);

/** Whether the dispute is about a credit that is missing, so a refund still owed is the very money it asks for. */
export const asksForCredit = (dispute: Parameters<typeof checklistFor>[0]): boolean => ASKS_FOR_CREDIT.has(checklistFor(dispute)?.key ?? '');

/** The payment was taken twice, whatever part of it went back since. */
const ofTakenTwice = (e: EvidenceItem): boolean =>
  (e.type === 'order-pair' && ['duplicate', 'duplicate-refunded', 'duplicate-refund-unclear'].includes(e.state)) ||
  (e.type === 'incident' && ['caused-duplicate-charge', 'duplicate-charge-repaired', 'duplicate-charge-unclear'].includes(e.state));

/**
 * Whether this dispute pays back the extra one of a charge taken twice, so also a refund of the other half that is
 * still owed, by itself or by the refund queued in its place. Only then, never the other half as such: with no
 * refund owed there, a dispute on it stands on its own (D-43). Part of the money may have gone back already.
 * `takenTwice`: an incident's record names the pair, which the evidence of a dispute that names another order cannot show.
 */
export const paysExtraCharge = (dispute: Parameters<typeof checklistFor>[0], evidence: readonly EvidenceItem[], takenTwice = false): boolean =>
  (takenTwice || evidence.some(ofTakenTwice)) && asksForCredit(dispute);

/** Another dispute that returns its charge to the customer, or is about to. */
export interface ReturningDispute {
  orderId: string | null;
  /** Null when its record could not be read or names no charge. */
  chargeId: string | null;
  amount: number | null;
}

/**
 * Why the extra charge is not owed back through this dispute, or null when it is. A chargeback on the other
 * half returns that money just as a refund does, so disputes on both halves are not both accepted. The reason
 * never names the other dispute: the person reading it may not be allowed to see that one.
 */
export function whyExtraNotOwed(chargeId: string, charges: readonly ChargeRow[], returning: readonly ReturningDispute[]): string | null {
  const disputed = charges.find((c) => c.id === chargeId);
  if (!disputed) return null;
  if (extraCharge(disputed, charges) !== 'owed') {
    const back = charges.filter((c) => c.id !== chargeId && sameMoney(c, disputed) && moneyBack(c)).map((c) => c.id);
    return back.length > 0 ? `the processor already refunded some or all of ${back.join(', ')}, the other half of this charge` : 'the records do not show which charge is the extra one';
  }
  const orders = new Set(charges.map((c) => c.orderId));
  if (returning.some((d) => d.chargeId === null && d.orderId !== null && orders.has(d.orderId))) return 'another dispute on the same order does not say which charge it returned';
  const after = charges.map((c) => {
    const back = c.id === chargeId ? 0 : returning.filter((d) => d.chargeId === c.id).reduce((sum, d) => sum + (d.amount ?? 0), 0);
    return back > 0 ? { ...c, amountRefunded: (c.amountRefunded + back) as ChargeRow['amountRefunded'] } : c;
  });
  return extraCharge(disputed, after) === 'owed' ? null : 'only one of the two charges is owed back, and another dispute returns the other';
}
