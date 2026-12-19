// Evidence collectors: turn source records (CollectInput) into EvidenceItems the rubric and challenge
// engine understand. Pure and deterministic: stable ids, stable order, no clock.
//
// Rules this file keeps:
// - Every item has provenance: a source, the time of the underlying fact, a state and a kind (invariant 5).
// - Absent data produces no item. The exceptions are query results whose emptiness is itself a recorded
//   fact; each is marked "Recorded absence" below. Those queries all start from the order row, so with
//   no order there is no absence to record. Absence items are dated at the dispute's arrival: the
//   absence held then (records are not deleted), and dating them later would make the challenge engine
//   treat them as evidence created after the dispute.
// - Initiated, approved and completed are different states.
// - Text classification is always kind 'inference' and quotes the phrase it came from (invariant 6).
// - An incident is a cause only through an explicit link (invariant 7), and only while the harm it
//   caused is still there: a dropped refund that was later paid and settled is no longer a cause (B5).
// - Customer messages count only from tickets about this order, or whose order is unknown (B4).
// - Text whose author is unconfirmed, or a recorded message that can no longer be read, is never support for
//   our side: it is listed only when it could speak against us, and then a person reads it (D-31).
// - The processor's view of a refund (charges.amountRefunded) is read separately from the merchant's
//   refund service, so the two can be reconciled (D1).
// - The evidence is about the disputed charge. A refund or an incident on another charge of the order gets a
//   state of its own, which neither concedes nor defends, so every reader of the evidence treats it alike.

import { classifyMessage, type MessageLabel } from '../classify/lexicon';
import { plainAmount, sameCurrency } from '../money';
import { checklistFor } from '../rubric/reasons';
import { messagesAgainst } from '../rubric/messages';
import { isUnclear, shareCredit, type Share } from './allocate';
import { extraCharge, extrasReturnedBy, isRefunded, returnedBy, sameMoney, twinsOf, twinState } from './pairs';
import { VOID_REASON, withoutTheDispute } from '../sources/types';
import type { ChargeRow, CollectInput, CollectSource, ObservedIncident, ObservedRefund, OrderRow } from '../sources/types';
import type { EvidenceCriterion, EvidenceItem, EvidenceType, ReasonKey } from '../types';

/** How many messages of one kind are listed from each end of a long conversation. */
const MESSAGES_PER_END = 5;
/** How many of the customer's charges on other orders are listed in one state, the nearest in time first. */
const OTHER_CHARGES_LISTED = 5;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** Two identical orders this close together may be one purchase submitted twice (review B7). */
const POSSIBLE_DUPLICATE_MS = 10 * MINUTE_MS;

/**
 * Evidence only one reason's rubric reads. Other reasons skip it so the exhibit list stays focused;
 * a dispute whose reason is unknown gets everything, because a person will review it.
 * Types read by the challenge engine for every reason (delivery, refund, messages, policy, incident)
 * are never skipped.
 */
export const ONLY_FOR: Partial<Record<EvidenceType, readonly ReasonKey[]>> = {
  'product-description': ['visa-13.3'],
  'order-pair': ['visa-12.6.1'],
  '3ds': ['visa-10.4'],
  avs: ['visa-10.4'],
  cvv: ['visa-10.4'],
  'prior-orders': ['visa-10.4'],
  cancellation: ['visa-13.2'],
};

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

interface Context {
  input: CollectInput;
  /** The reason key, or null when the reason is not one Exhibita covers. */
  reason: ReasonKey | null;
  order: OrderRow | null;
  customerId: string | null;
  /** What the processor shows for each refund the refund service marked completed. Null: not read yet. */
  settlement: Map<string, Settlement> | null;
  /** The disputed charge, when the processor has it. */
  disputed: ChargeRow | null;
  /** Other charges on the same order for exactly the same money: the other half of a charge taken twice. */
  twins: ChargeRow[];
  /** Whether a charge is the one this dispute is about. */
  isOwn: (chargeId: string) => boolean;
  /** Whether the processor had refunded all of a charge before the dispute arrived, so nothing can be owed on it. */
  isReturned: (chargeId: string) => boolean;
}

/**
 * settled: the processor refunded this refund in full. partial: it refunded only part of it. none: nothing.
 * unclear: it refunded money since a refund was queued on the charge, which may have paid this one or another.
 * no-charge: the processor has no record of the charge the refund names, so nothing confirms it.
 */
type Settlement = { state: 'settled' | 'none'; charge: ChargeRow } | { state: 'partial' | 'unclear'; charge: ChargeRow; credited: number } | { state: 'no-charge'; charge: null };

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** What the processor's credit paid of every refund, shared out charge by charge exactly as the refund queue does. */
function creditShares(input: CollectInput): Map<string, Share> {
  const refundedOn = (chargeId: string) => input.charges.find((c) => c.id === chargeId)?.amountRefunded ?? 0;
  return new Map([...new Set(input.refunds.map((r) => r.chargeId))].flatMap((id) => [...shareCredit(input.refunds.filter((r) => r.chargeId === id), refundedOn(id))]));
}

/**
 * Reconcile the refund service against the processor. A completed refund its share of the credit cannot cover
 * was marked sent but never reached the card, or reached it only in part (F-03).
 */
function reconcile(input: CollectInput): Map<string, Settlement> {
  const out = new Map<string, Settlement>();
  const shares = creditShares(input);
  for (const r of input.refunds.filter((x) => x.status === 'completed')) {
    const charge = input.charges.find((c) => c.id === r.chargeId);
    const share = shares.get(r.id)!;
    const credited = share.credit;
    if (!charge) out.set(r.id, { state: 'no-charge', charge: null });
    else if (isUnclear(share)) out.set(r.id, { state: 'unclear', charge, credited });
    else if (credited >= r.amount) out.set(r.id, { state: 'settled', charge });
    else out.set(r.id, credited > 0 ? { state: 'partial', charge, credited } : { state: 'none', charge });
  }
  return out;
}

/** What the processor refunded on the disputed charge that no completed refund record explains. */
function unexplainedCredit({ input, settlement, disputed: charge }: Context): { charge: ChargeRow; credited: number } | null {
  if (!charge || !settlement) return null;
  const explained = input.refunds.reduce((sum, r) => {
    const s = settlement.get(r.id);
    if (s?.charge?.id !== charge.id) return sum;
    return sum + (s.state === 'settled' ? r.amount : s.state === 'partial' || s.state === 'unclear' ? s.credited : 0);
  }, 0);
  const credited = charge.amountRefunded - explained;
  return credited > 0 ? { charge, credited } : null;
}

/**
 * What the disputed charge took, on evidence about it, when the dispute is for less: then no refund is surely about
 * the disputed part. In another currency there is no telling which is less (charge-currency-differs).
 */
const partOf = ({ input: { dispute }, disputed }: Context): EvidenceItem['meta'] =>
  disputed && sameCurrency(disputed.currency, dispute.currency) && disputed.amount > dispute.amount ? { chargeAmount: disputed.amount } : {};

const orderSource = (order: OrderRow, title?: string): EvidenceItem['source'] => ({
  kind: 'sql',
  key: `orders/${order.id}`,
  ...(title ? { title } : {}),
});

function delivery({ input, order }: Context): EvidenceItem[] {
  if (!order?.shipStatus) return [];
  let state: string = order.shipStatus;
  if (order.shipStatus === 'delivered') {
    state = order.addressMatch === true ? (order.deliveredAt ? 'delivered' : 'delivered-date-unknown') : order.addressMatch === false ? 'delivered-address-mismatch' : 'delivered-address-unverified';
  }
  const tracking = [order.carrier, order.tracking].filter(Boolean).join(' ');
  const undated = order.shipStatus === 'delivered' && !order.deliveredAt;
  const notes = [tracking ? `Carrier tracking ${tracking}` : null, undated ? 'The order gives no delivery date' : null].filter(Boolean);
  return [
    {
      id: `ev-delivery-${order.id}`,
      type: 'delivery',
      state,
      kind: 'fact',
      source: orderSource(order, `Order ${order.id}`),
      // The order row keeps no status-change time, so a shipment not yet delivered is dated by the purchase. One
      // delivered on no recorded date is dated like any absence: the purchase date would read as the delivery's.
      at: order.deliveredAt ?? (undated ? input.dispute.receivedAt : order.purchasedAt),
      ...(notes.length ? { note: notes.join('. ') } : {}),
      // A part dispute of a high-value order still needs the proof that order needs.
      meta: { orderAmount: order.amount },
    },
  ];
}

function signature({ input, order }: Context): EvidenceItem[] {
  if (!order?.signedBy) return [];
  const state = order.signatureNameMatch === true ? (order.deliveredAt ? 'signed' : 'signed-date-unknown') : order.signatureNameMatch === false ? 'signature-name-mismatch' : 'signed-name-unverified';
  return [
    {
      id: `ev-signature-${order.id}`,
      type: 'delivery-signature',
      state,
      kind: 'fact',
      source: orderSource(order, `Order ${order.id}`),
      at: order.deliveredAt ?? input.dispute.receivedAt,
      note: `Signed for by ${order.signedBy}${order.deliveredAt ? '' : '. The order gives no date for it'}`,
    },
  ];
}

function description({ order, input }: Context): EvidenceItem[] {
  if (!order || order.descriptionMatches === null) return [];
  // Checked at fulfilment, which is recorded no later than delivery. With no delivery date nothing dates the check.
  const undated = order.deliveredAt ? null : 'The order gives no delivery date, so this check has no date either';
  const notes = [input.product ? `Description at purchase: ${input.product.description}` : null, undated].filter(Boolean);
  return [
    {
      id: `ev-description-${order.id}`,
      type: 'product-description',
      state: !order.descriptionMatches ? 'differs-from-delivered' : undated ? 'matches-date-unknown' : 'matches-delivered',
      kind: 'fact',
      source: orderSource(order, input.product?.name),
      at: order.deliveredAt ?? input.dispute.receivedAt,
      ...(notes.length ? { note: notes.join(' ') } : {}),
    },
  ];
}

function refundState(r: ObservedRefund, receivedAt: number | null, disputed: number): { state: string; at: string } {
  switch (r.status) {
    case 'completed': {
      const done = ms(r.completedAt);
      // A completion with no date cannot be placed before or after the dispute.
      if (done === null || receivedAt === null) return { state: 'completed-date-unknown', at: r.requestedAt };
      return { state: done <= receivedAt ? 'completed-before-dispute' : 'completed-after-dispute', at: r.completedAt! };
    }
    case 'approved':
      // A person said yes but no money moved: the refund is owed. Owing less than the disputed amount is
      // not the same as the customer being right about all of it (review B6).
      return { state: r.amount < disputed ? 'partial-approved-not-completed' : 'approved-not-completed', at: r.approvedAt ?? r.requestedAt };
    case 'initiated':
      return { state: 'initiated', at: r.approvedAt ?? r.requestedAt };
    case 'declined':
      // The row keeps no decline time; the request is the latest recorded step.
      return { state: 'declined-per-policy', at: r.approvedAt ?? r.requestedAt };
    case 'requested':
      return { state: 'requested', at: r.requestedAt };
    case 'voided':
      // Replaced: a proactive refund was queued instead, and no chargeback has settled anything (F-02).
      if (r.declineReason?.startsWith(VOID_REASON.replaced)) return { state: 'voided-replaced-by-proactive-refund', at: r.approvedAt ?? r.requestedAt };
      // Cancelled because the chargeback was accepted or lost and settles the amount: nothing is owed by refund.
      if (r.declineReason?.startsWith(VOID_REASON.accepted) || r.declineReason?.startsWith(VOID_REASON.lost)) return { state: 'voided-settled-by-dispute', at: r.approvedAt ?? r.requestedAt };
      // Cancelled by someone else, or for no recorded reason: nothing here says a chargeback settled it.
      return { state: 'voided-cancelled', at: r.approvedAt ?? r.requestedAt };
  }
}

/**
 * Refund states where the money may still be paid, by the refund itself or by the proactive refund that
 * replaced it. On another charge it is owed whatever happens to this dispute.
 */
const STILL_OPEN: ReadonlySet<string> = new Set(['requested', 'approved-not-completed', 'partial-approved-not-completed', 'initiated', 'voided-replaced-by-proactive-refund']);

/** Refund states that are over, and that would count for or against us if the refund were on the disputed charge. */
const CLOSED: ReadonlySet<string> = new Set(['voided-settled-by-dispute', 'voided-cancelled', 'completed-after-dispute', 'completed-date-unknown']);

function refunds(ctx: Context): EvidenceItem[] {
  const { input, order, isOwn, isReturned } = ctx;
  const received = ms(input.dispute.receivedAt);
  if (input.refunds.length === 0) {
    if (!order) return [];
    const orderId = order.id;
    // Recorded absence: the refunds table was queried for this order and returned nothing.
    return [
      {
        id: `ev-refund-none-${orderId}`,
        type: 'refund',
        state: 'none',
        kind: 'fact',
        source: { kind: 'sql', key: `refunds?order=${orderId}`, title: `Refunds on ${orderId}` },
        at: input.dispute.receivedAt,
        note: 'No refund has been requested or issued on this order.',
      },
    ];
  }
  return [...input.refunds]
    .sort(byId)
    .map((r) => {
      const { state: recorded, at } = refundState(r, received, input.dispute.amount);
      const elsewhere = !isOwn(r.chargeId);
      const closed = elsewhere && CLOSED.has(recorded);
      // Cancelled, on a charge that was refunded in full all the same: whoever cancelled it, nothing is left to owe.
      const over = !elsewhere && r.status === 'voided' && isReturned(r.chargeId);
      const state = elsewhere && STILL_OPEN.has(recorded) ? 'open-on-another-charge' : closed ? 'closed-on-another-charge' : over ? 'voided-nothing-owed' : recorded;
      const meta: EvidenceItem['meta'] = { refundId: r.id, amount: r.amount, currency: r.currency, chargeId: r.chargeId, ...(elsewhere ? {} : partOf(ctx)) };
      if (r.linkedIncident) meta.linkedIncident = r.linkedIncident;
      if (r.linkedDeploy) meta.linkedDeploy = r.linkedDeploy;
      const reason = r.declineReason ? (r.status === 'voided' ? `Cancelled: ${withoutTheDispute(r.declineReason)}` : `Declined: ${r.declineReason}`) : r.status === 'voided' ? 'Cancelled, no reason recorded' : null;
      const sent = closed && r.status === 'completed' ? (r.completedAt ? `Marked as sent on ${r.completedAt.slice(0, 10)}` : 'Marked as sent, with no date') : null;
      const notes = [elsewhere && (closed || r.status !== 'completed') ? `For charge ${r.chargeId}, not the disputed charge` : null, sent, r.ticketKey ? `Support ticket ${r.ticketKey}` : null, reason].filter(Boolean);
      return {
        id: `ev-refund-${r.id}`,
        type: 'refund' as const,
        state,
        kind: 'fact' as const,
        source: { kind: 'sql' as const, key: `refunds/${r.id}`, title: `Refund ${r.id}` },
        at,
        ...(notes.length ? { note: notes.join('. ') } : {}),
        meta,
      };
    });
}

/**
 * The processor's view of each refund the refund service marked completed (review D1). Settled: the
 * processor refunded at least that amount on the charge. Partially settled: it refunded less. Not settled:
 * the refund service says sent, but the money never reached the card. Charge not found: a recorded absence,
 * the charges were read and the one this refund names is not there (F-09). Settlement unclear: the processor
 * refunded money since a refund was queued on the charge, and nothing says whether it paid this one. A credit
 * on the disputed charge that no completed refund explains gets its own item, so it is never overlooked (F-04).
 * So does a disputed
 * charge the processor has no record of: whether money already went back on it cannot be checked (D-28). So
 * does one that does not fit the dispute (chargeMismatch).
 */
function processorRefunds(ctx: Context): EvidenceItem[] {
  const { input, settlement, isOwn } = ctx;
  if (!settlement) return [];
  const { chargeId, receivedAt } = input.dispute;
  // With neither an order nor a charge, nothing was found to look from, so no absence is recorded.
  const charge: EvidenceItem[] = ctx.disputed
    ? chargeMismatch(ctx, ctx.disputed)
    : !input.order && input.charges.length === 0
      ? []
      : [
          {
            id: 'ev-processor-charge-unknown',
            type: 'processor-refund',
            state: 'charge-unknown',
            kind: 'fact',
            source: { kind: 'sql', key: `charges/${chargeId ?? 'none'}`, title: chargeId ? `Charge ${chargeId} at the processor` : 'Charges at the processor' },
            at: receivedAt,
            note: chargeId ? `The processor has no record of ${chargeId}, the charge this dispute names.` : 'The dispute does not name a charge, so there is none to look up.',
            ...(chargeId ? { meta: { chargeId } } : {}),
          },
        ];
  const matched = [...input.refunds]
    .sort(byId)
    .flatMap((r) => {
      const s = settlement.get(r.id);
      if (!s) return [];
      const meta: EvidenceItem['meta'] = { refundId: r.id, amount: r.amount, currency: s.charge?.currency ?? r.currency, chargeId: s.charge?.id ?? r.chargeId };
      if (r.linkedIncident) meta.linkedIncident = r.linkedIncident;
      if (r.linkedDeploy) meta.linkedDeploy = r.linkedDeploy;
      const sent = `The refund service marked ${r.id} (${plainAmount(r.amount, r.currency)}) as sent${r.completedAt ? ` on ${r.completedAt.slice(0, 10)}` : ''}`;
      if (!s.charge) {
        return [
          {
            id: `ev-processor-refund-${r.id}`,
            type: 'processor-refund' as const,
            state: 'charge-not-found',
            kind: 'fact' as const,
            source: { kind: 'sql' as const, key: `charges/${r.chargeId}`, title: `Charge ${r.chargeId} at the processor` },
            at: input.dispute.receivedAt,
            note: `${sent}, but there is no processor record of ${r.chargeId} to confirm it.`,
            meta,
          },
        ];
      }
      const settled = s.state === 'settled';
      if (s.state === 'partial' || s.state === 'unclear') meta.credited = s.credited;
      // The merchant's date is not the processor's: say so when the processor gave none (F-08).
      if (settled && !s.charge.refundedAt) meta.settledAt = null;
      return [
        {
          id: `ev-processor-refund-${r.id}`,
          type: 'processor-refund' as const,
          state: settled ? 'settled' : !isOwn(s.charge.id) ? 'unpaid-on-another-charge' : s.state === 'partial' ? 'partially-settled' : s.state === 'unclear' ? 'settlement-unclear' : 'not-settled',
          kind: 'fact' as const,
          source: { kind: 'sql' as const, key: `charges/${s.charge.id}`, title: `Charge ${s.charge.id} at the processor` },
          // A missing refund is an absence, dated like the others at the dispute's arrival.
          at: settled ? (s.charge.refundedAt ?? r.completedAt ?? r.requestedAt) : s.state === 'partial' || s.state === 'unclear' ? (s.charge.refundedAt ?? input.dispute.receivedAt) : input.dispute.receivedAt,
          note: settled
            ? `The processor shows ${plainAmount(s.charge.amountRefunded, s.charge.currency)} refunded on ${s.charge.id}, covering ${r.id}.`
            : s.state === 'unclear'
              ? `${sent}. The processor shows ${plainAmount(s.charge.amountRefunded, s.charge.currency)} refunded on ${s.charge.id}, some of it after another refund was queued there, and the records do not show which refund that paid. A person should check at the processor.`
              : `${sent}, but the processor shows ${s.state === 'partial' ? 'only ' : ''}${plainAmount(s.charge.amountRefunded, s.charge.currency)} refunded on ${s.charge.id}.`,
          meta,
        },
      ];
    });
  const extra = unexplainedCredit(ctx);
  if (!extra) return [...charge, ...matched];
  const { charge: paid, credited } = extra;
  return [
    ...charge,
    ...matched,
    {
      id: `ev-processor-credit-${paid.id}`,
      type: 'processor-refund',
      state: 'credited-unmatched',
      kind: 'fact',
      source: { kind: 'sql', key: `charges/${paid.id}`, title: `Charge ${paid.id} at the processor` },
      at: paid.refundedAt ?? input.dispute.receivedAt,
      note: `The processor shows ${plainAmount(paid.amountRefunded, paid.currency)} refunded on ${paid.id}, and no completed refund record explains ${credited === paid.amountRefunded ? 'it' : plainAmount(credited, paid.currency)}.`,
      meta: { chargeId: paid.id, credited, currency: paid.currency, ...partOf(ctx) },
    },
  ];
}

/**
 * Where the disputed charge does not fit the dispute: it is on another order, in another currency, or took
 * less than is disputed. Then the rest of the evidence cannot be set against this dispute. Nothing when it fits.
 */
function chargeMismatch({ input: { dispute, order } }: Context, charge: ChargeRow): EvidenceItem[] {
  const took = plainAmount(charge.amount, charge.currency);
  const item = (state: string, note: string, meta: EvidenceItem['meta'] = {}): EvidenceItem[] => [
    {
      id: 'ev-processor-charge-mismatch',
      type: 'processor-refund',
      state,
      kind: 'fact',
      source: { kind: 'sql', key: `charges/${charge.id}`, title: `Charge ${charge.id} at the processor` },
      at: dispute.receivedAt,
      note,
      meta: { chargeId: charge.id, ...meta },
    },
  ];
  if (order && charge.orderId !== order.id) return item('charge-on-another-order', `The disputed charge ${charge.id} is on ${charge.orderId}, not on ${order.id}, the order this dispute names.`);
  if (!sameCurrency(charge.currency, dispute.currency)) return item('charge-currency-differs', `The disputed charge ${charge.id} was for ${took}.`, { currency: charge.currency });
  if (charge.amount < dispute.amount) return item('charge-smaller-than-dispute', `The dispute is for ${plainAmount(dispute.amount, dispute.currency)}, but ${charge.id} was for only ${took}.`);
  return [];
}

/**
 * The charges that matter, and the nearest few of the rest. A customer can have any number of charges for one
 * amount, and the stored record cannot (D-32). Those on the disputed charge's own order decide whether money is
 * owed, so all of them stay; on other orders only the state decides, so each state keeps its nearest and says
 * how many more there are.
 */
function trimPairs(pairs: readonly { item: EvidenceItem; sameOrder: boolean; apart: number }[]): EvidenceItem[] {
  const dropped = new Set<EvidenceItem>();
  const noted = new Map<EvidenceItem, string>();
  for (const state of new Set(pairs.map((p) => p.item.state))) {
    const nearest = pairs.filter((p) => !p.sameOrder && p.item.state === state).sort((a, b) => a.apart - b.apart).map((p) => p.item);
    const more = nearest.slice(OTHER_CHARGES_LISTED);
    if (more.length === 0) continue;
    for (const e of more) dropped.add(e);
    const last = nearest[OTHER_CHARGES_LISTED - 1]!;
    noted.set(last, `${last.note} ${more.length} more ${more.length === 1 ? 'charge' : 'charges'} for the same amount on other orders, further apart in time, ${more.length === 1 ? 'is' : 'are'} not listed.`);
  }
  return pairs.map((p) => p.item).filter((e) => !dropped.has(e)).map((e) => (noted.has(e) ? { ...e, note: noted.get(e)! } : e));
}

function orderPairs({ input, order, disputed }: Context): EvidenceItem[] {
  if (!disputed) return [];
  const others = input.charges
    .filter((c) => c.id !== disputed.id && (c.orderId === disputed.orderId || sameMoney(c, disputed)))
    .sort((a, b) => (a.chargedAt < b.chargedAt ? -1 : a.chargedAt > b.chargedAt ? 1 : a.id < b.id ? -1 : 1));
  if (others.length === 0) {
    // Only the named order's charges were read, so nothing can be said about a charge on another one.
    if (disputed.orderId !== order?.id) return [];
    // Recorded absence: the charges on this order, and the customer's same-amount charges within a week,
    // were read and there is no second one (review B7).
    return [
      {
        id: `ev-order-pair-only-${disputed.id}`,
        type: 'order-pair',
        state: 'only-charge',
        kind: 'fact',
        source: { kind: 'sql', key: `charges?order=${disputed.orderId}`, title: `Charges on ${disputed.orderId}` },
        at: input.dispute.receivedAt,
        note: `${disputed.id} is the only charge on ${disputed.orderId}, and the customer has no other charge of the same amount within 7 days.`,
        meta: { chargeId: disputed.id, currency: disputed.currency },
      },
    ];
  }
  const pairs = others.map((other: ChargeRow) => {
    let state: string;
    let at = other.chargedAt;
    let undated = false;
    let note = `Disputed charge ${disputed.id} is on ${disputed.orderId}; this charge is on ${other.orderId}.`;
    const apart = Math.abs((ms(other.chargedAt) ?? 0) - (ms(disputed.chargedAt) ?? 0));
    if (!sameMoney(other, disputed)) {
      // Not a plain duplicate, and not nothing either: a retry can change the tax, tip or shipping.
      state = 'other-charge-on-order';
      note = `${disputed.orderId} also has ${other.id} for ${plainAmount(other.amount, other.currency)}, next to the disputed ${disputed.id} for ${plainAmount(disputed.amount, disputed.currency)}. A person should check whether one was charged by mistake.`;
    } else if (other.orderId !== disputed.orderId) {
      // Two orders for the same amount minutes apart may be one purchase submitted twice (review B7).
      if (other.customerId === disputed.customerId && apart <= POSSIBLE_DUPLICATE_MS) {
        state = 'possible-duplicate';
        note = `${disputed.id} on ${disputed.orderId} and ${other.id} on ${other.orderId} are for the same amount, ${Math.round(apart / MINUTE_MS)} minutes apart. Check whether the customer meant to buy twice.`;
      } else {
        state = 'distinct';
      }
    } else {
      state = twinState(other, disputed);
      // With no date the dispute's arrival stands in, as for any absence.
      if (state === 'duplicate-refunded') {
        const back = isRefunded(other) ? other.refundedAt : disputed.refundedAt;
        undated = !back;
        at = back ?? input.dispute.receivedAt;
      }
      if (state === 'duplicate-refund-unclear') note = `${other.id} and ${disputed.id} are the same charge twice, and the processor does not show either refunded in full. A person should check what is still owed.`;
    }
    const item: EvidenceItem = {
      id: `ev-order-pair-${other.id}`,
      type: 'order-pair',
      state,
      kind: 'fact',
      source: { kind: 'sql', key: `charges/${other.id}`, title: `Charge ${other.id} on ${other.orderId}` },
      at,
      note,
      ...(undated ? { meta: { settledAt: null } } : {}),
    };
    return { item, sameOrder: other.orderId === disputed.orderId, apart };
  });
  return trimPairs(pairs);
}

const CAUSED: Record<ObservedIncident['effect'], string> = {
  unknown: 'linked-effect-unknown',
  'duplicate-charges': 'caused-duplicate-charge',
  'dropped-refunds': 'caused-dropped-refund',
  other: 'caused-charge-problem',
};

/**
 * What an incident with an explicit link did to this dispute's charge, as it stands now. Only the 'caused-'
 * states are a cause. One that cannot be read any more did something nobody here knows. One whose refund was paid since, or whose extra charge was refunded, is repaired
 * (review B5); one that touched only another charge of the order says nothing about this one.
 */
function harmOf(incident: ObservedIncident, ctx: Context): string {
  const { input, settlement, disputed, twins, isOwn, isReturned } = ctx;
  const shares = settlement ? creditShares(input) : new Map<string, Share>();
  const linked = input.refunds.filter((r) => r.linkedIncident === (incident.recordedKey ?? incident.key) || incident.refundIds?.includes(r.id));
  const own = linked.filter((r) => isOwn(r.chargeId));
  // Paid itself, or cancelled on a charge that was refunded in full all the same.
  const isPaid = (r: ObservedRefund) => (shares.get(r.id)?.least ?? 0) >= r.amount || (r.status === 'voided' && isReturned(r.chargeId));
  // A refund it dropped on another charge has its own finding, so this charge is judged by its own refunds. An
  // incident that names this charge is never over because another one was paid.
  const judged = own.length > 0 || incident.chargeIds?.some(isOwn) ? own : linked;
  if (incident.effect === 'dropped-refunds' && judged.length > 0 && judged.every(isPaid)) return 'dropped-refund-repaired';
  // It may have taken the payment twice, so what it did to a double of this charge counts here as well.
  const pair = incident.effect === 'duplicate-charges' || incident.effect === 'unknown' ? twins.map((c) => c.id) : [];
  const touched = [...(incident.chargeIds ?? []), ...linked.map((r) => r.chargeId)];
  // No charge named: the link came another way, so it stands.
  if (touched.length > 0 && !touched.some((id) => isOwn(id) || pair.includes(id))) return 'linked-to-another-charge';

  // Some of the money reached the card, or may have, so the customer is no longer right about all of it (F-03).
  if (incident.effect === 'dropped-refunds' && own.some((r) => (shares.get(r.id)?.most ?? 0) > 0)) return 'caused-partial-refund';
  if (incident.effect === 'duplicate-charges' && disputed) {
    const extra = extraCharge(disputed, input.charges);
    // Money that came back after the customer disputed, or nobody knows when, does not answer the dispute (D-20).
    if (extra === 'repaired' && !extrasReturnedBy(disputed, input.charges, ms(input.dispute.receivedAt))) return 'duplicate-charge-repaired-late';
    if (extra !== 'owed') return `duplicate-charge-${extra}`;
  }
  return CAUSED[incident.effect];
}

/** Why an incident that is not a cause is listed. */
const NOT_A_CAUSE: Record<string, string> = {
  'dropped-refund-repaired': 'Linked to this order, but the refund it dropped has since been paid and has reached the card. No longer a cause.',
  'duplicate-charge-repaired': 'Linked to this order, but the extra charge it caused has since been refunded in full. No longer a cause.',
  'duplicate-charge-repaired-late': 'Linked to this order as the cause of an extra charge. It has been refunded, but the records do not show that this was before the dispute arrived.',
  'duplicate-charge-unclear': 'Linked to this order as the cause of an extra charge, but the records do not show which charge is extra or whether it was refunded in full. A person should check what is still owed.',
  'linked-to-another-charge': 'Linked to another charge on this order, not to the disputed charge. Not a cause of this dispute.',
  'linked-effect-unknown': "Exhibita's own records link it to this order or charge, but its work item was deleted, cannot be opened or no longer holds the incident's details. What it did is not known.",
  'linked-through-ticket': 'Linked to a support ticket about this order, but the records do not show that it affected this charge. A person should check what it did.',
  unrelated: 'Open around the time of purchase but not linked to this order or charge. Not a cause.',
};

function incidents(ctx: Context): EvidenceItem[] {
  const { input, reason, order } = ctx;
  if (input.incidents.length === 0) {
    // Recorded absence: the incident search ran and found nothing linked or overlapping. Only the
    // charged-twice rubric reads it, so other reasons skip it.
    if (!order || (reason !== null && reason !== 'visa-12.6.1')) return [];
    const ref = order.id;
    return [
      {
        id: `ev-incident-none-${ref}`,
        type: 'incident',
        state: 'none',
        kind: 'fact',
        source: { kind: 'jira', key: `incidents?order=${ref}`, title: 'Incident search' },
        at: input.dispute.receivedAt,
        // With no project to search, what our own records and the tickets link is still known. Overlaps are not.
        note: input.closedProjects?.incidents
          ? `No incident is linked to this order or charge. Exhibita cannot open the incidents project (${input.closedProjects.incidents}), so it could not look for others open at the time of purchase.`
          : 'No incident is linked to this order or charge, and none overlapped the purchase.',
      },
    ];
  }
  return [...input.incidents]
    .sort((a, b) => (a.windowStart < b.windowStart ? -1 : a.windowStart > b.windowStart ? 1 : a.key < b.key ? -1 : 1))
    .map((i) => {
      const state = i.link === 'explicit' ? harmOf(i, ctx) : i.link === 'ticket' ? 'linked-through-ticket' : 'unrelated';
      const causes = state.startsWith('caused-');
      // With no record of the incident, only the date of the ticket that links it is known, not its window.
      const meta: EvidenceItem['meta'] = i.title ? { windowStart: i.windowStart, windowEnd: i.windowEnd } : {};
      if (i.recordedKey) meta.recordedIncident = i.recordedKey;
      if (i.refundIds?.length) meta.linkedRefundIds = i.refundIds;
      // The incident-to-deploy link is explicit, but it only explains this dispute when the incident does.
      if (causes && i.linkedDeploy) meta.linkedDeploy = i.linkedDeploy;
      return {
        id: `ev-incident-${i.key}`,
        type: 'incident' as const,
        state,
        kind: 'fact' as const,
        source: { kind: 'jira' as const, key: i.key, ...(i.title ? { title: i.title } : {}), ...(i.url ? { url: i.url } : {}) },
        at: i.windowStart,
        note: causes ? `Explicitly linked to this order or charge${i.linkedDeploy ? `; caused by ${i.linkedDeploy}` : ''}.` : `${NOT_A_CAUSE[state]}${i.tickets?.length ? ` Linked on ${i.tickets.join(', ')}.` : ''}`,
        meta,
      };
    });
}

function paymentChecks({ order }: Context): EvidenceItem[] {
  if (!order) return [];
  const check = (type: '3ds' | 'avs' | 'cvv', state: string, title: string): EvidenceItem => ({
    id: `ev-${type}-${order.id}`,
    type,
    state,
    kind: 'fact',
    source: orderSource(order, title),
    at: order.purchasedAt,
  });
  return [
    check('3ds', order.threeDS, '3-D Secure result'),
    check('avs', order.avs, 'Address verification result'),
    check('cvv', order.cvv, 'Security code check result'),
  ];
}

const present = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim().length > 0;
/** Two identifiers match only when both are present and equal: empty or missing never matches. */
const same = (a: string | null | undefined, b: string | null | undefined) => present(a) && present(b) && a === b;

/**
 * Visa Compelling Evidence 3.0 (review B8): two or more earlier transactions on the same card, each 120 to
 * 365 days before the dispute was received, never disputed or reported as fraud, and each sharing at least
 * two of IP address, device, account and shipping address with the disputed order, at least one of them
 * IP address or device. Each criterion is listed so the UI can tell a candidate from a qualified case.
 * Visa rules only: other networks get no item.
 */
function compellingEvidence({ input, order, customerId }: Context): EvidenceItem[] {
  if (!order) return [];
  const network = input.dispute.network ?? 'unknown';
  if (network !== 'visa' && network !== 'unknown') return [];
  const anchor = ms(input.dispute.receivedAt) ?? ms(order.purchasedAt)!;
  const tested = input.priorOrders.map((p) => {
    const t = ms(p.purchasedAt);
    const age = t === null ? null : (anchor - t) / DAY_MS;
    const ipOrDevice = same(p.ip, order.ip) || same(p.deviceId, order.deviceId);
    const shared = [same(p.ip, order.ip), same(p.deviceId, order.deviceId), same(p.accountId, order.accountId), same(p.shippingAddressHash, order.shippingAddressHash)].filter(Boolean).length;
    const checks = {
      'same-card': same(p.cardFingerprint, order.cardFingerprint),
      window: age !== null && age >= 120 && age <= 365,
      clean: !p.disputed && !p.fraudReported,
      identity: ipOrDevice && shared >= 2,
    };
    return { p, checks, all: Object.values(checks).every(Boolean) };
  });
  const count = (id: keyof (typeof tested)[number]['checks']) => tested.filter((x) => x.checks[id]).length;
  const LABELS: Record<keyof (typeof tested)[number]['checks'], string> = {
    'same-card': 'Earlier transactions on the same card',
    window: 'Made 120 to 365 days before the dispute',
    clean: 'Never disputed or reported as fraud',
    identity: 'Share two of IP address, device, account and shipping address, one of them IP address or device',
  };
  const criteria: EvidenceCriterion[] = (Object.keys(LABELS) as (keyof typeof LABELS)[]).map((id) => ({
    id,
    label: LABELS[id],
    passed: count(id) >= 2,
    detail: `${count(id)} of ${tested.length} earlier ${tested.length === 1 ? 'order' : 'orders'}`,
  }));
  const qualifying = tested.filter((x) => x.all).map((x) => x.p.id).sort();
  const state = qualifying.length >= 2 ? 'ce30-eligible' : count('identity') >= 2 ? 'ce30-candidate' : 'not-eligible';
  const failed = criteria.filter((c) => !c.passed).map((c) => c.label.toLowerCase());
  // Recorded absence when not eligible: the order history was read in full.
  return [
    {
      id: `ev-prior-orders-${order.id}`,
      type: 'prior-orders',
      state,
      kind: 'fact',
      source: { kind: 'sql', key: `orders?customer=${customerId ?? order.customerId}`, title: 'Earlier orders from this customer or card' },
      at: order.purchasedAt,
      note:
        state === 'ce30-eligible'
          ? `${qualifying.length} earlier transactions meet every Compelling Evidence 3.0 criterion: ${qualifying.join(', ')}.`
          : state === 'ce30-candidate'
            ? `Compelling Evidence 3.0 candidate: earlier orders look like the same person, but not every criterion is met (${failed.join('; ')}).`
            : 'Not enough earlier transactions meet the Compelling Evidence 3.0 criteria.',
      meta: { criteria },
    },
  ];
}

function cancellation({ order, disputed }: Context): EvidenceItem[] {
  if (!order) return [];
  const chargedAt = disputed?.chargedAt ?? order.purchasedAt;
  const cancelled = ms(order.subscriptionCancelledAt);
  const before = cancelled !== null && cancelled < ms(chargedAt)!;
  return [
    {
      id: `ev-cancellation-${order.id}`,
      type: 'cancellation',
      // An empty cancellation field is not proof the customer never cancelled: they may have asked by email
      // or in a system that does not feed this record (review round 2). Only a cancellation recorded after
      // the charge is evidence the charge itself was valid.
      state: before ? 'cancelled-before-charge' : cancelled !== null ? 'none-before-charge' : 'none-recorded',
      kind: 'fact',
      source: orderSource(order, 'Subscription status'),
      at: before ? order.subscriptionCancelledAt! : chargedAt,
      ...(order.subscriptionCancelledAt && !before ? { note: `Cancelled on ${order.subscriptionCancelledAt.slice(0, 10)}, after this charge.` } : {}),
    },
  ];
}

function policy({ input, order, reason }: Context): EvidenceItem[] {
  // The order records which version of the refund policy was accepted. That says nothing about the cancellation
  // terms, which are what a cancelled subscription asks for, so those stay missing.
  if (reason === 'visa-13.2') return [];
  const version = order?.termsAcceptedVersion;
  if (!order || !version) return [];
  const page = input.policies.find((p) => p.kind === 'refund-returns' && p.version === version);
  // A version the customer accepted but that is not on record cannot be cited.
  if (!page) return [];
  return [
    {
      id: `ev-policy-${page.pageId}-${page.version}`,
      type: 'policy',
      state: 'accepted-at-checkout',
      kind: 'fact',
      source: { kind: 'confluence', key: page.pageId, title: page.title, ...(page.url ? { url: page.url } : {}) },
      at: order.purchasedAt,
      note: `Accepted ${page.version} at checkout.`,
      // The purchase date travels with the policy, so the in-force check runs without webhook metadata (B11).
      meta: { version: page.version, effectiveFrom: page.effectiveFrom, effectiveTo: page.effectiveTo, purchasedAt: order.purchasedAt },
    },
  ];
}

/**
 * The earliest and latest messages of each kind. A customer can write without limit, and the stored record
 * cannot grow without limit; the decision rests on which kinds there are, so nothing it needs is dropped.
 */
function trimMessages(items: readonly EvidenceItem[]): EvidenceItem[] {
  const groups = new Map<string, EvidenceItem[]>();
  for (const e of items) groups.set(`${e.type}:${e.state}`, [...(groups.get(`${e.type}:${e.state}`) ?? []), e]);
  const dropped = new Set<EvidenceItem>();
  const noted = new Map<EvidenceItem, string>();
  for (const group of groups.values()) {
    const left = group.length - 2 * MESSAGES_PER_END;
    if (left <= 0) continue;
    const byTime = [...group].sort((a, b) => (ms(a.at) ?? 0) - (ms(b.at) ?? 0));
    for (const e of byTime.slice(MESSAGES_PER_END, -MESSAGES_PER_END)) dropped.add(e);
    noted.set(byTime[byTime.length - 1]!, `${left} more ${left === 1 ? 'message says' : 'messages say'} the same. The earliest ${MESSAGES_PER_END} and the latest ${MESSAGES_PER_END} are listed.`);
  }
  return items.filter((e) => !dropped.has(e)).map((e) => (noted.has(e) ? { ...e, note: noted.get(e)! } : e));
}

function customerMessages({ input, order }: Context): EvidenceItem[] {
  // Only tickets about this order count. A ticket whose order is unknown might be about it, so it is read;
  // one about another order is not this dispute's evidence (review B4).
  const orderId = order?.id ?? input.dispute.orderId;
  const about = input.tickets.filter((t) => t.orderId === null || orderId === null || t.orderId === orderId);
  const tickets = [...about].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.key < b.key ? -1 : 1));
  const against = messagesAgainst(input.dispute, !input.refunds.some((r) => r.chargeId === input.dispute.chargeId));
  const found: EvidenceItem[] = [];
  for (const t of tickets) {
    t.messages.forEach((m, i) => {
      if (m.author === 'agent') return;
      const source: EvidenceItem['source'] = { kind: 'jsm', key: t.key, ...(t.url ? { url: t.url } : {}) };
      if (m.text === null) {
        if (m.author !== 'customer' || against.length === 0) return;
        found.push({
          id: `ev-message-${t.key}-${i}-no-longer-readable`,
          type: 'customer-message',
          state: 'no-longer-readable',
          kind: 'fact',
          source,
          at: m.at,
          note: 'Exhibita recorded that the customer wrote this message, but Jira no longer returns its text.',
        });
        return;
      }
      const confirmed = m.author === 'customer';
      const seen = new Set<MessageLabel>();
      for (const match of classifyMessage(m.text, orderId)) {
        if (seen.has(match.label) || (!confirmed && !against.includes(match.label))) continue;
        seen.add(match.label);
        found.push({
          id: `ev-${confirmed ? 'message' : 'unattributed'}-${t.key}-${i}-${match.label}`,
          type: confirmed ? 'customer-message' : 'unattributed-message',
          state: match.label,
          kind: 'inference',
          source,
          at: m.at,
          meta: { quote: match.phrase },
        });
      }
    });
  }
  const items = trimMessages(found);
  // Nothing can be said about tickets nobody could look for: not that there are any, and not that there are none.
  if (order && input.closedProjects?.tickets) {
    items.push({
      id: `ev-tickets-not-searched-${order.id}`,
      type: 'customer-message',
      state: 'not-searched',
      kind: 'fact',
      source: { kind: 'jsm', key: `tickets?order=${order.id}`, title: 'Support tickets about this order' },
      at: input.dispute.receivedAt,
      note: `The support project (${input.closedProjects.tickets}) was deleted or is closed to Exhibita, so it could not look for tickets that name this order.`,
    });
    return items;
  }
  // Recorded absence: the customer has no ticket about this order at all, so they never raised a problem
  // with us (review B2). When tickets exist, nothing is inferred from what the lexicon did not find: a
  // person reads them. Still an inference, because it rests on tickets being filed against the right order.
  if (order && tickets.length === 0) {
    const elsewhere = input.tickets.length;
    items.push({
      id: `ev-no-complaint-${order.id}`,
      type: 'customer-message',
      state: 'no-complaint',
      kind: 'inference',
      source: { kind: 'jsm', key: `tickets?order=${order.id}`, title: 'Support tickets about this order' },
      at: input.dispute.receivedAt,
      note: `The customer has no support tickets about this order${elsewhere ? ` (${elsewhere} about other orders, not counted)` : ''}, and no other ticket names it.`,
    });
  }
  return items;
}

const COLLECTORS: readonly ((ctx: Context) => EvidenceItem[])[] = [
  delivery,
  signature,
  description,
  refunds,
  processorRefunds,
  orderPairs,
  incidents,
  paymentChecks,
  compellingEvidence,
  cancellation,
  policy,
  customerMessages,
];

/** Which system each evidence type is read from, so unread sources contribute nothing. */
const SOURCE_OF: Record<EvidenceType, CollectSource> = {
  delivery: 'order',
  'delivery-signature': 'order',
  'product-description': 'order',
  'order-pair': 'order',
  '3ds': 'order',
  avs: 'order',
  cvv: 'order',
  'prior-orders': 'order',
  cancellation: 'order',
  'customer-message': 'tickets',
  'unattributed-message': 'tickets',
  refund: 'refunds',
  'processor-refund': 'settlements',
  incident: 'incidents',
  deploy: 'incidents',
  policy: 'policies',
};

export function collectEvidence(input: CollectInput): EvidenceItem[] {
  const reason = checklistFor(input.dispute)?.key ?? null;
  const pending = new Set(input.pending ?? []);
  const { chargeId } = input.dispute;
  const disputed = input.charges.find((c) => c.id === chargeId) ?? null;
  const twins = disputed ? twinsOf(disputed, input.charges) : [];
  // "Charged twice" is about the pair, so a refund of the other half settles it, while neither was refunded yet.
  const pair = new Set(reason === 'visa-12.6.1' ? twins.filter((c) => twinState(c, disputed!) === 'duplicate').map((c) => c.id) : []);
  const ctx: Context = {
    disputed,
    twins,
    // A dispute that names no charge cannot tell its refunds apart; charge-unknown sends it to a person.
    isOwn: (id) => chargeId === null || id === chargeId || pair.has(id),
    isReturned: (id) => input.charges.some((c) => c.id === id && returnedBy(c, ms(input.dispute.receivedAt))),
    input,
    reason,
    order: input.order,
    customerId: input.dispute.customer ?? input.order?.customerId ?? null,
    settlement: pending.has('settlements') ? null : reconcile(input),
  };
  const relevant = (e: EvidenceItem) => reason === null || !ONLY_FOR[e.type] || ONLY_FOR[e.type]!.includes(reason);
  const read = (e: EvidenceItem) => !pending.has(SOURCE_OF[e.type]);
  // Collector order, then each collector's own sort, gives a stable exhibit order.
  return COLLECTORS.flatMap((collect) => collect(ctx)).filter(relevant).filter(read);
}
