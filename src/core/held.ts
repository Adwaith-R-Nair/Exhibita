// Refunds held back because the customer also disputed (F-05), and what happens to each once the dispute
// is decided. Pure and tested. The rule is the one the payments team would apply by hand, so it is written
// down here and a person confirms it; nothing runs without that (D-27).
//
// A held refund pays the customer only if the dispute ends in the merchant's favour:
//   - every dispute on the order is won      -> release it (back to queued) while all of it is still owed
//   - a dispute was lost or accepted         -> the chargeback returned the money, so cancel it, but only when the
//                                               disputed amount, less what it already settled, covers the refund and
//                                               was on the charge the refund pays back
//   - nothing is owed on it any more         -> cancel it
//   - a person already decided to cancel it  -> finish that, as the person's decision
//   - a credit may have paid it or another -> a person looks, unless the disputes covered all that was left (D-43)
//   - any dispute still open                 -> leave it held
//   - anything else                          -> a person decides, and Exhibita proposes the amount still owed
// What is owed and what each dispute has left come from the order's account (core/account), so one disputed
// amount never cancels two refunds and an older credit never counts towards this one.

import { BY_PERSON, countsFor, mayReturnOf, partlySettled, partsOf, refundItem, rowAtMost, rowItem, rowOwed, returned, returnsOf, settleAccount, stillOwedOn, type AccountRow, type LeftOpen, type OrderAccount, type OtherHalf, type Settlement } from './account';
import { fingerprint } from './fingerprint';

/** Why a person must look at a refund before it is paid, queued or cancelled: the end of a sentence about it. */
const UNCLEAR_CREDIT = 'the processor refunded money on its charge after a refund was queued there, and the records do not show which refund that paid';

/** The same when that credit was on the other half of a payment taken twice. */
const OTHER_HALF = 'the processor refunded money on the other half of a payment taken twice, so the customer may have this money back already';

/** The same when refunds are recorded on both halves: the refund of the other half comes first. */
const BOTH_HALVES = 'refunds are recorded on both halves of a payment taken twice, for more than is owed back, so this one may be the same refund recorded twice';

/** Why a refund that a credit, or the other half of its payment, puts in doubt is not paid by the queue. */
export const inDoubtBecause = ({ otherHalf }: { otherHalf?: OtherHalf }): string => (otherHalf === 'owed' ? BOTH_HALVES : otherHalf ? OTHER_HALF : UNCLEAR_CREDIT);

/** A dispute that only names this order returned money on another order's charge. */
const ELSEWHERE = "a dispute that names its order was accepted or lost, and returned money on another order's charge";

/** The same for a refund that was not queued and that the disputes on its order did not settle. */
export const LEFT_OPEN: Record<LeftOpen['why'], string> = {
  unclear: `${UNCLEAR_CREDIT}, and a dispute on its order may have returned money as well`,
  'other-half': `${OTHER_HALF}, and a dispute on its order may have returned money as well`,
  'both-halves': `${BOTH_HALVES}, and a dispute on its order may have returned money as well`,
  part: 'a dispute that was accepted or lost returned only part of it',
  unknown: 'a dispute on its order ended without saying whether it was won or lost',
  elsewhere: ELSEWHERE,
  surplus: 'more refunds are recorded on its charge than the charge was for, and the others leave nothing for this one, so it may be the same refund recorded twice',
  'not-returned': 'a dispute on its order was accepted or lost, and the records do not show that it returned this refund',
};

export interface HeldRefund {
  orderId: string;
  amount: number;
  currency: string;
}

export type HeldDecision =
  | { orderId: string; action: 'release'; issueKeys: string[] }
  /** `settles` is what each dispute paid of it, to be recorded before the refund is cancelled. */
  | { orderId: string; action: 'cancel'; why: 'lost' | 'credited' | 'person'; issueKeys: string[]; settles: Settlement[] }
  /**
   * `byHand` is true when waiting will not settle it: a person must decide. Then `release` is the most that may
   * still be paid (null when that cannot be worked out, 0 when nothing is left), and `settles` what the
   * disputes already paid of it. `most` is set when a credit may have paid it or another refund: the most that can
   * be owed. That is never offered for release: pressed on both refunds, it would pay the same money twice.
   */
  | { orderId: string; action: 'wait'; why: string; byHand: boolean; issueKeys: string[]; release: number | null; most?: number; settles: Settlement[] };

/** Decide each refund on hold for this order and incident. */
export function decideHeld(account: OrderAccount, incidentKey: string): HeldDecision[] {
  const { orderId, disputes } = account;
  const issueKeys = disputes.flatMap((d) => (d.issueKey ? [d.issueKey] : []));
  const settling = settleAccount(account);
  const held = account.rows.filter((r) => r.status === 'held');
  const inPart = partlySettled(account, settling);

  const decide = (row: AccountRow): HeldDecision => {
    const item = rowItem(row.incidentKey, orderId);
    const need = rowOwed(account, row);
    const settles = settling.spent.filter((s) => s.item === item);
    const parts = inPart.get(item) ?? settles;
    // A dispute that may have paid this charge back, by an amount that cannot be counted, makes the rest impossible to work out.
    const paid = disputes.filter((d) => returned(d) && mayReturnOf(d, row));
    const countable = row.unclear === undefined && paid.every((d) => countsFor(d, row));
    const release = countable ? need - parts.reduce((sum, p) => sum + p.amount, 0) : null;
    const byHand = (why: string, offer = release): HeldDecision => ({ orderId, action: 'wait', why, byHand: true, issueKeys, release: offer, ...(row.unclear === undefined ? {} : { most: rowAtMost(account, row) }), settles: parts });

    if (disputes.some((d) => d.outcome === 'open')) return { orderId, action: 'wait', why: 'a dispute is still open', byHand: false, issueKeys, release: null, settles: [] };
    // A person already confirmed cancelling this row. A partial settlement can leave a balance for
    // other refunds on the charge. It does not reopen this one if the final queue write was interrupted.
    if (account.settled.some((s) => s.item === item && s.by === BY_PERSON)) {
      return { orderId, action: 'cancel', why: 'person', issueKeys, settles: [] };
    }
    // A refund it replaced can have been settled before it was queued, by a dispute that was won in between.
    const by = account.settled.filter((s) => s.item === item || row.refundIds.some((id) => s.item === refundItem(id))).map((s) => s.by);
    if (row.unclear !== undefined && !(need === 0 && by.length > 0) && (settles.length === 0 || partsOf(row).some((p) => stillOwedOn(account, settling.spent, p.chargeId)))) return byHand(inDoubtBecause(row));
    if (need === 0 && settles.length === 0) {
      // A person writes the decision down before the refund is cancelled, so a run that stopped in between left it here.
      const why = by.includes(BY_PERSON) ? 'person' : disputes.some((d) => returned(d) && by.includes(d.id)) ? 'lost' : 'credited';
      return { orderId, action: 'cancel', why, issueKeys, settles: [] };
    }
    // Never offered for release: the refund it stood for may be another queued refund's to pay by now.
    if (row.refundIds.length === 0) return byHand('nothing on record says which refund it replaced, so another refund in the queue may already pay it. If the customer is still owed it, pay it by hand and then cancel this one', null);
    if (disputes.length === 0) return byHand('no dispute on record for this order');
    const unknown = disputes.filter((d) => d.outcome === 'unknown');
    if (unknown.length > 0 && unknown.every((d) => d.returnedElsewhere)) return byHand(ELSEWHERE);
    if (unknown.length > 0) return byHand('a dispute ended without saying whether it was won or lost');
    if (settles.length > 0) return { orderId, action: 'cancel', why: 'lost', issueKeys, settles };
    if (paid.some((d) => returnsOf(d, row))) return byHand('the disputed amount does not cover the refund');
    if (disputes.some(returned)) return byHand('the lost dispute was not on the charge this refund pays back, or that cannot be checked');
    if (!row.checked) return byHand('the processor has no record of the charge');
    return need < row.amount ? byHand('the processor already returned part of the refund') : { orderId, action: 'release', issueKeys };
  };
  return held.filter((row) => row.incidentKey === incidentKey).map(decide);
}

export interface HeldCounts {
  /** A dispute is still open. */
  open: number;
  /** Won: settling puts these back in the queue. */
  won: number;
  /** Lost, and the chargeback covered the refund: settling cancels these. */
  lost: number;
  /** The processor already returned the whole refund: settling cancels these. */
  credited: number;
  /** A person cancelled it, but that run stopped half way: settling finishes these. Left out when there are none. */
  person?: number;
  /** A person decides each of these on its own, and settling leaves them alone. */
  byHand: number;
}

/** What the page shows: how many held refunds a dispute outcome would release, cancel, or leave. */
export function heldCounts(decisions: readonly HeldDecision[]): HeldCounts {
  const count = (is: (d: HeldDecision) => boolean) => decisions.filter(is).length;
  const person = count((d) => d.action === 'cancel' && d.why === 'person');
  return {
    open: count((d) => d.action === 'wait' && !d.byHand),
    won: count((d) => d.action === 'release'),
    lost: count((d) => d.action === 'cancel' && d.why === 'lost'),
    credited: count((d) => d.action === 'cancel' && d.why === 'credited'),
    ...(person > 0 ? { person } : {}),
    byHand: count((d) => d.action === 'wait' && d.byHand),
  };
}

/** Changes whenever a held refund, or what would be done with it, changes: the token a confirmation carries. */
export const heldToken = (held: readonly HeldRefund[], decisions: readonly HeldDecision[]): string => {
  const of = new Map(decisions.map((d) => [d.orderId, d]));
  return fingerprint(
    held
      .map((h) => {
        const d = of.get(h.orderId);
        return [h.orderId, h.amount, h.currency, d?.action ?? 'wait', d && 'why' in d ? d.why : '', d?.action === 'wait' ? (d.release ?? d.most ?? null) : null];
      })
      .sort(),
  );
};

/** The short internal note on each dispute of a settled order. */
export function settledNote(decision: Pick<HeldDecision, 'orderId' | 'action'> & { why?: string; issueKeys?: readonly string[] }, incidentKey: string): string {
  const queued = `The proactive refund queued for ${decision.orderId} after ${incidentKey}`;
  if (decision.action === 'release') return `${queued} was released to the payments queue: every dispute on this order was won, so the customer is owed it.`;
  if (decision.action === 'cancel' && decision.why === 'person') return byHandNote(decision.orderId, incidentKey, null);
  if (decision.action === 'cancel' && decision.why === 'credited') return `${queued} was cancelled: the processor already returned at least that much of it.`;
  return `${queued} was cancelled: the dispute was lost or accepted, so the chargeback already returned the money.`;
}

/** The note when a person decided one refund. `released` is the amount as shown, or null when it was cancelled. */
export const byHandNote = (orderId: string, incidentKey: string, released: string | null): string =>
  `The proactive refund queued for ${orderId} after ${incidentKey} was ${released === null ? 'cancelled by a person, who decided nothing more should be paid through the queue' : `released to the payments queue by a person, for the ${released} still owed`}.`;
