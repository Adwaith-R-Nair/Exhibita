// Random disputes for the comparison with the spec (spec-model.ts). Each starts fully proven and then has a few
// facts changed, so every rule is met alone and in company. The same seed always gives the same cases.

import type { ChargeRow, CollectInput, ObservedRefund, OrderRow, PriorOrder } from '../../src/core/sources/types';
import { SAYS } from './spec-model';

const BOUGHT = '2026-10-01T12:00:00.000Z';
const RECEIVED = '2026-11-20T00:00:00.000Z';
const BEFORE = '2026-10-22T00:00:00.000Z';
const AFTER = '2026-12-01T00:00:00.000Z';
const REASONS = ['visa-13.1', 'visa-13.3', 'visa-13.6', 'visa-12.6.1', 'visa-10.4', 'visa-13.2'];

/** The fields each case sets, with amounts as plain numbers. */
type Loose<T> = { [K in keyof T]?: T[K] extends number ? number : T[K] };

const charge = (id: string, patch: Loose<ChargeRow> = {}) => ({ id, orderId: 'ORD-1', customerId: 'cus_1', amount: 10_000, currency: 'USD', chargedAt: BOUGHT, refundedAt: null, amountRefunded: 0, ...patch }) as ChargeRow;

const proven = (reason: string): CollectInput =>
  ({
    dispute: { externalId: 'dp_1', chargeId: 'ch_a', orderId: 'ORD-1', customer: 'cus_1', amount: 10_000, currency: 'USD', processorReason: 'test', reasonCode: reason, respondBy: null, receivedAt: RECEIVED, purchasedAt: BOUGHT, network: 'visa', networkReasonCode: reason.slice(5) },
    order: {
      id: 'ORD-1', customerId: 'cus_1', sku: 'sku', amount: 10_000, currency: 'USD', purchasedAt: BOUGHT, ip: 'ip1', deviceId: 'd1', termsAcceptedVersion: 'v1', carrier: 'Courier', tracking: 'T1', shipStatus: 'delivered',
      deliveredAt: '2026-10-06T00:00:00.000Z', addressMatch: true, signedBy: 'A. Person', signatureNameMatch: true, descriptionMatches: true, threeDS: 'authenticated', avs: 'match', cvv: 'match',
      subscriptionCancelledAt: '2026-10-20T00:00:00.000Z', cardFingerprint: 'card1', cardNetwork: 'visa', accountId: 'acc1', shippingAddressHash: 'home', fraudReported: false,
    },
    product: null,
    charges: [charge('ch_a')],
    refunds: [],
    priorOrders: [],
    tickets: [],
    incidents: [],
    policies: [{ pageId: '1', title: 'Refund & Returns Policy', kind: 'refund-returns', version: 'v1', effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null }],
  }) as unknown as CollectInput;

export function random(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function nextCase(next: () => number): CollectInput {
  const pick = <T,>(...xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const chance = (p: number) => next() < p;
  const i = proven(pick(...REASONS));
  const own = i.charges[0]!;
  const dispute = i.dispute as Loose<CollectInput['dispute']>;
  const order = i.order as Loose<OrderRow>;

  // The dispute and its charge.
  if (chance(0.06)) dispute.network = pick('unknown', 'mastercard', 'jcb', undefined);
  if (chance(0.03)) dispute.networkReasonCode = pick('12.6.2', '13.7', '11.1');
  if (i.dispute.reasonCode === 'visa-12.6.1' && chance(0.2)) dispute.networkReasonCode = '12.6';
  if (chance(0.02)) dispute.reasonCode = 'unknown';
  if (chance(0.3)) {
    order.amount = 20_000;
    Object.assign(own, { amount: pick(10_000, 20_000) });
    if (chance(0.5)) dispute.amount = own.amount;
  }
  // Often half of the charge, or the 60 in 100 that a refund can be for as well.
  if (chance(0.2)) dispute.amount = pick(5000, 6000, 12_000);
  if (chance(0.02)) dispute.currency = 'EUR';
  if (chance(0.02)) own.orderId = 'ORD-9';
  if (chance(0.02)) dispute.chargeId = pick('ch_zz', null);

  // Other charges, and what the processor refunded.
  const refundSome = (c: ChargeRow) => {
    const all = chance(0.67);
    Object.assign(c, { amountRefunded: all ? c.amount : c.amount * pick(0.5, 0.6), refundedAt: pick(BEFORE, BEFORE, AFTER, null) });
  };
  for (let k = chance(0.35) ? pick(1, 1, 2) : 0; k > 0; k--) {
    const sameOrder = chance(0.5);
    const c = charge(`ch_${k === 1 ? 'b' : 'c'}`, { orderId: sameOrder ? 'ORD-1' : `ORD-${k + 1}`, amount: sameOrder && chance(0.2) ? 3000 : own.amount, chargedAt: pick('2026-09-28T12:00:00.000Z', '2026-10-01T12:03:00.000Z', '2026-10-03T12:00:00.000Z', AFTER) });
    if (chance(0.5)) refundSome(c);
    i.charges.push(c);
  }
  if (chance(0.25)) refundSome(own);

  // What the refund service says. Only refunds of this order and of the disputed charge are read.
  const onOrder = i.charges.filter((c) => c.orderId === 'ORD-1' || c.id === dispute.chargeId);
  for (let k = chance(0.5) && onOrder.length > 0 ? pick(1, 1, 2) : 0; k > 0; k--) {
    const c = chance(0.7) ? onOrder[0]! : pick(...onOrder);
    const status = pick<ObservedRefund['status']>('requested', 'approved', 'initiated', 'completed', 'completed', 'completed', 'declined', 'voided');
    i.refunds.push({
      id: `REF-${k}`, orderId: c.orderId, chargeId: c.id, amount: pick(c.amount, c.amount, c.amount / 2, c.amount * 0.6) as ObservedRefund['amount'], currency: 'USD', status, requestedAt: ['requested', 'declined'].includes(status) && chance(0.3) ? AFTER : '2026-10-20T00:00:00.000Z',
      approvedAt: ['approved', 'initiated', 'completed'].includes(status) ? '2026-10-21T00:00:00.000Z' : null, completedAt: status === 'completed' ? pick(BEFORE, BEFORE, BEFORE, AFTER, null) : null,
      declineReason: status === 'declined' ? 'Outside the 30-day window' : status === 'voided' ? pick(null, 'Replaced by a proactive refund (INC-1)', 'Settled by accepting the chargeback on DSP-9', 'Asked us to stop') : null,
      ticketKey: null, linkedIncident: null, linkedDeploy: null,
    });
    if (status === 'completed' && chance(0.5)) Object.assign(c, { amountRefunded: Math.min(c.amount, c.amountRefunded + i.refunds.at(-1)!.amount), refundedAt: pick(BEFORE, BEFORE, BEFORE, AFTER, null) });
  }

  // The order's own records.
  if (chance(0.1)) order.shipStatus = pick('in-transit', 'lost', 'returned-to-sender', null);
  if (chance(0.08)) order.addressMatch = pick(false, null);
  if (chance(0.08)) Object.assign(order, { signedBy: null, signatureNameMatch: null });
  else if (chance(0.08)) order.signatureNameMatch = pick(false, null);
  if (chance(0.08)) order.deliveredAt = pick(AFTER, null);
  if (chance(0.08)) order.descriptionMatches = pick(false, null);
  if (chance(0.4)) order.threeDS = pick('attempted', 'not-attempted', 'failed');
  if (chance(0.4)) order.subscriptionCancelledAt = pick(null, '2026-09-20T00:00:00.000Z');
  for (let k = pick(0, 0, 1, 2, 3); k > 0; k--) {
    i.priorOrders.push({
      id: `OLD-${k}`, purchasedAt: pick('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z', '2025-11-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'), ip: pick('ip1', 'ip2'), deviceId: pick('d1', 'd2'), disputed: chance(0.1),
      fraudReported: chance(0.1), cardFingerprint: pick('card1', 'card1', 'card2'), accountId: pick('acc1', 'acc2', null), shippingAddressHash: pick('home', 'work'),
    } as PriorOrder);
  }

  // What the customer wrote, and which incidents were open.
  for (let k = chance(0.3) ? pick(1, 1, 2) : 0; k > 0; k--) {
    const text = chance(0.08) ? null : pick(...Object.keys(SAYS));
    const at = pick('2026-10-10T00:00:00.000Z', AFTER);
    i.tickets.push({ key: `SUP-${k}`, orderId: pick('ORD-1', 'ORD-1', null, 'ORD-7'), createdAt: pick('2026-10-10T00:00:00.000Z', at), messages: [{ author: text !== null && chance(0.2) ? pick('unconfirmed', 'agent') : 'customer', at, text }] });
  }
  if (chance(0.25)) {
    const link = pick('explicit', 'explicit', 'ticket', 'none');
    // Only a link in Exhibita's own records can lead to an incident that is gone, and only one that can be read has a title.
    const effect = pick('dropped-refunds', 'dropped-refunds', 'duplicate-charges', 'duplicate-charges', 'other', link === 'explicit' ? 'unknown' : 'other');
    // Moved since: the tables, and so the refunds, still hold the key it had.
    const recordedKey = link === 'explicit' && chance(0.3) ? 'OLD-1' : undefined;
    i.incidents.push({ key: 'INC-1', title: effect === 'unknown' ? '' : 'A fault', effect, link, windowStart: '2026-09-30T00:00:00.000Z', windowEnd: '2026-10-25T00:00:00.000Z', linkedDeploy: 'DEP-1', ...(recordedKey ? { recordedKey } : {}), ...(link === 'explicit' && chance(0.5) ? { chargeIds: [pick(...i.charges).id] } : {}) });
    if (link === 'explicit' && (effect === 'dropped-refunds' || effect === 'unknown')) for (const r of i.refunds) if (chance(0.7)) Object.assign(r, { linkedIncident: recordedKey ?? 'INC-1', linkedDeploy: 'DEP-1' });
  }

  // A project that was deleted or closed to the app. What only a search there finds is then not known.
  if (chance(0.05)) i.closedProjects = pick({ tickets: 'SUP' }, { incidents: 'INC' }, { tickets: 'SUP', incidents: 'INC' });

  // The policy changed, or was never accepted.
  if (chance(0.1)) {
    i.policies[0]!.effectiveTo = '2026-09-01T00:00:00.000Z';
    i.policies.push({ ...i.policies[0]!, pageId: '2', version: 'v2', effectiveFrom: '2026-09-01T00:00:00.000Z', effectiveTo: null });
    if (chance(0.5)) order.termsAcceptedVersion = 'v2';
  }
  if (chance(0.05)) order.termsAcceptedVersion = null;
  // Everything but the tickets is read from the order, so without one there is nothing else.
  if (chance(0.02)) Object.assign(i, { order: null, charges: [], refunds: [], incidents: [], priorOrders: [] });
  return i;
}
