// A second opinion on every verdict, written from docs/SPEC.md alone. It reads the source records and answers
// Fight, Accept or Investigate, and quotes the sentence of the spec that decides it.
//
// It must never import the code it checks: only types, and only those of the records both start from. When the
// two disagree, one of them misreads the spec, or the spec is unclear. Fix that one; never copy the code here.

import type { ChargeRow, CollectInput, ObservedIncident, ObservedRefund } from '../../src/core/sources/types';

export type Answer = 'fight' | 'accept' | 'investigate';

export interface Opinion {
  answer: Answer;
  /** A sentence, or part of one, that stands in docs/SPEC.md word for word. */
  because: string;
}

/** What each message the cases use says, in the words of the spec. */
export const SAYS = {
  'I received the parcel, thank you': 'received it',
  'My parcel never arrived': 'never came',
  'The item is broken and not what I ordered': 'complains',
  'I want a refund please': 'wants a refund',
  'You promised me a refund': 'was promised a refund',
  'My refund has not arrived yet': 'refund never arrived',
  'I got my refund, thanks': 'got the refund',
  'I cancelled my subscription last month': 'cancelled',
  'I will call my bank': 'mentions the bank',
  'What are your opening hours?': 'nothing',
} as const;
type Said = (typeof SAYS)[keyof typeof SAYS];

const CODES: Record<string, readonly string[]> = {
  'visa-13.1': ['13.1'],
  'visa-13.3': ['13.3'],
  'visa-13.6': ['13.6'],
  'visa-12.6.1': ['12.6', '12.6.1'],
  'visa-10.4': ['10.4'],
  'visa-13.2': ['13.2'],
};

/** What contradicts the claim the merchant makes on each reason. */
const CONTRADICTS: Record<string, readonly Said[]> = {
  'visa-13.1': ['never came'],
  'visa-13.3': ['complains', 'wants a refund'],
  'visa-13.6': ['refund never arrived'],
  'visa-12.6.1': [],
  'visa-10.4': [],
  'visa-13.2': ['cancelled', 'wants a refund'],
};

const DAY = 86_400_000;
const MINUTE = 60_000;
/** "Near-simultaneous" and "a value threshold" have no number in the spec. These are the app's defaults. */
const NEAR = 10 * MINUTE;
const SIGNED_FROM = 15_000;

const time = (iso: string) => Date.parse(iso);
const total = (amounts: readonly number[]) => amounts.reduce((a, b) => a + b, 0);
const sameMoney = (a: ChargeRow, b: ChargeRow) => a.amount === b.amount && a.currency === b.currency;
const refundedInFull = (c: ChargeRow) => c.amountRefunded >= c.amount;
const anyMoneyBack = (c: ChargeRow) => c.amountRefunded > 0;

export function opinion(input: CollectInput): Opinion {
  const { dispute, order, charges, refunds, incidents } = input;
  const reason = dispute.reasonCode;
  const inTime = (iso: string | null) => iso !== null && time(iso) <= time(dispute.receivedAt);

  /** Nothing more can be owed on a charge the processor refunded in full before the dispute. */
  const nothingOwed = (chargeId: string) => charges.some((c) => c.id === chargeId && refundedInFull(c) && inTime(c.refundedAt));

  const network = dispute.network ?? 'unknown';
  if (network !== 'visa' && network !== 'unknown') return { answer: 'investigate', because: 'is shown by name as not supported yet and left for review by hand' };
  if (!CODES[reason]) return { answer: 'investigate', because: 'For a network or reason with no checklist' };
  if (dispute.networkReasonCode && !CODES[reason].includes(dispute.networkReasonCode)) return { answer: 'investigate', because: "The network's own reason code must match the checklist's" };

  const right: string[] = []; // the customer is right on this point
  const ask: string[] = []; // a person has to look before a Fight
  const unsafe: string[] = []; // accepting could return the wrong amount
  const missing: string[] = []; // a required item is not met

  // ---- The disputed charge ----
  const charge = charges.find((c) => c.id === dispute.chargeId);
  const mismatch = 'a charge that does not match the dispute or that the processor does not have';
  if (!charge || (order && charge.orderId !== order.id) || charge.currency !== dispute.currency || charge.amount < dispute.amount) unsafe.push(mismatch);
  const twins = charge ? charges.filter((c) => c !== charge && c.orderId === charge.orderId && sameMoney(c, charge)) : [];
  const unrefundedTwins = charge && !anyMoneyBack(charge) ? twins.filter((c) => !anyMoneyBack(c)) : [];

  /**
   * No record says which part of a charge is disputed or was refunded. So an amount surely includes the disputed
   * money, or the disputed amount surely includes a refund, only when it is the whole charge.
   */
  const isWhole = (amount: number) => !charge || amount >= charge.amount;

  // ---- Refunds. Only those on the disputed charge count, or on either of a pair for Charged twice ----
  const pair = reason === 'visa-12.6.1' ? unrefundedTwins.map((c) => c.id) : [];
  const isMine = (chargeId: string) => dispute.chargeId === null || chargeId === dispute.chargeId || pair.includes(chargeId);
  const mine = refunds.filter((r) => isMine(r.chargeId));
  const replaced = (r: ObservedRefund) => r.status === 'voided' && !!r.declineReason?.startsWith('Replaced by a proactive refund');
  const sentOn = (chargeId: string) => refunds.filter((r) => r.chargeId === chargeId && r.status === 'completed');
  const creditOn = (chargeId: string) => charges.find((c) => c.id === chargeId)?.amountRefunded ?? 0;
  /** The processor did not refund everything the merchant marked as sent on this charge. */
  const short = (chargeId: string) => creditOn(chargeId) < total(sentOn(chargeId).map((r) => r.amount));

  if (refunds.some((r) => !isMine(r.chargeId) && (['requested', 'approved', 'initiated'].includes(r.status) || replaced(r) || (r.status === 'completed' && short(r.chargeId))))) {
    unsafe.push('a refund still open on another charge');
  }

  for (const r of mine) {
    const credited = creditOn(r.chargeId);
    if (r.status === 'approved') (r.amount >= dispute.amount ? right : ask).push(r.amount >= dispute.amount ? 'a refund still owed' : 'A partial amount still owed means Investigate');
    if (r.status === 'initiated') ask.push('Refund initiated but not completed');
    if (r.status === 'requested') ask.push('asked for and not decided');
    if (r.status === 'voided' && !nothingOwed(r.chargeId)) ask.push('any other refund on the charge that is not plainly over');
    if (r.status !== 'completed') continue;
    if (credited === 0) (r.amount >= dispute.amount ? right : ask).push(r.amount >= dispute.amount ? 'a refund the processor never received' : 'A partial amount still owed means Investigate');
    else if (short(r.chargeId)) ask.push('A part payment, a credit nothing explains');
    if (!inTime(r.completedAt)) ask.push('paid after the dispute or on no recorded date');
    if (credited > 0 && !inTime(charges.find((c) => c.id === r.chargeId)!.refundedAt)) ask.push('evidence created after the dispute date');
  }
  /** Everything the customer paid was back, by the merchant's records and by the processor's. */
  const back = total(mine.filter((r) => r.chargeId === charge?.id && r.status === 'completed' && inTime(r.completedAt)).map((r) => r.amount));
  const creditDefense = !!charge && charge.amountRefunded > 0 && inTime(charge.refundedAt) && !short(charge.id) && back >= dispute.amount && isWhole(back);
  if (charge && charge.amountRefunded > 0) {
    unsafe.push('a disputed charge the processor already refunded any part of');
    if (charge.amountRefunded > total(sentOn(charge.id).map((r) => r.amount))) ask.push('A part payment, a credit nothing explains');
  }
  /** Still owed on the disputed charge: asked for, agreed, or sent and never received. */
  const open = mine.filter((r) => ['requested', 'approved', 'initiated'].includes(r.status) || (r.status === 'completed' && creditOn(r.chargeId) === 0));
  if (total(open.map((r) => r.amount)) > dispute.amount) unsafe.push('refunds still owed that come to more than the dispute');
  // Accepting a dispute of a part may return another part than the one still owed. These two reasons ask for the owed one.
  if ((open.length > 0 || mine.some((r) => replaced(r) && !nothingOwed(r.chargeId))) && !isWhole(dispute.amount) && reason !== 'visa-13.6' && reason !== 'visa-12.6.1') unsafe.push('a refund still owed when only part of the charge is disputed');

  // ---- Incidents: a cause only through a link, and only while the harm is there ----
  const harm = (i: ObservedIncident): 'cause' | 'person' | 'over' | 'elsewhere' => {
    const linked = refunds.filter((r) => r.linkedIncident === (i.recordedKey ?? i.key));
    const own = linked.filter((r) => isMine(r.chargeId));
    const touched = [...(i.chargeIds ?? []), ...linked.map((r) => r.chargeId)];
    const here = touched.length === 0 || touched.some((id) => isMine(id) || (['duplicate-charges', 'unknown'].includes(i.effect) && twins.some((c) => c.id === id)));
    if (i.effect === 'dropped-refunds') {
      const paid = (r: ObservedRefund) => (r.status === 'completed' && creditOn(r.chargeId) > 0 && !short(r.chargeId)) || (r.status === 'voided' && nothingOwed(r.chargeId));
      // Whether it is over here is not answered by a refund on another charge.
      const judged = own.length > 0 || i.chargeIds?.some(isMine) ? own : linked;
      if (judged.length > 0 && judged.every(paid)) return 'over';
      if (!here) return 'elsewhere';
      if (own.some((r) => creditOn(r.chargeId) > 0)) return 'person';
      // What it leaves owed here. With no refund to count, the link stands on its own.
      const owed = mine.filter((r) => open.includes(r) || replaced(r));
      const counted = linked.length > 0 ? owed.filter((r) => r.linkedIncident === (i.recordedKey ?? i.key)) : owed;
      if (linked.length === 0 && counted.length === 0) return 'cause';
      return total(counted.map((r) => r.amount)) < dispute.amount ? 'person' : 'cause';
    }
    if (!here) return 'elsewhere';
    if (i.effect === 'unknown') return 'person';
    if (i.effect !== 'duplicate-charges' || !charge || unrefundedTwins.length > 0) return 'cause';
    // Of a charge taken several times one stays paid, and the rest must have been back before the dispute.
    if (twins.length > 0) return [charge, ...twins].filter((c) => nothingOwed(c.id)).length >= twins.length ? 'over' : 'person';
    const others = charges.filter((c) => c !== charge);
    if (others.some((c) => c.orderId === charge.orderId)) return 'person';
    return others.some((c) => c.customerId === charge.customerId && sameMoney(c, charge) && anyMoneyBack(c)) ? 'person' : 'cause';
  };
  for (const i of incidents) {
    if (i.link === 'explicit') {
      const did = harm(i);
      if (did === 'cause') right.push('an incident linked to the problem');
      if (did === 'person') ask.push(i.effect === 'unknown' ? 'What it did is then unknown' : i.effect === 'duplicate-charges' ? 'also when the extra charge it caused was refunded only in part, after the dispute or on no recorded date' : 'also when an incident dropped it');
      if (did === 'elsewhere' && reason === 'visa-12.6.1') ask.push('no linked incident whose duplicate charge is still unrefunded');
    }
    if (i.link === 'ticket' && reason === 'visa-12.6.1') ask.push('it sends a dispute that would be a Fight to a person');
  }

  // ---- What the customer wrote, on tickets about this order or about none in particular ----
  const tickets = input.tickets.filter((t) => t.orderId === null || t.orderId === (order?.id ?? dispute.orderId));
  const noneOnRecord = !refunds.some((r) => isMine(r.chargeId)) || refunds.length === 0;
  const aboutRefund: readonly Said[] = noneOnRecord ? ['was promised a refund', 'refund never arrived', ...(reason === 'visa-13.6' ? (['wants a refund'] as const) : [])] : [];
  const against = [...CONTRADICTS[reason]!, ...aboutRefund];
  for (const m of tickets.flatMap((t) => t.messages)) {
    if (m.author === 'agent' || against.length === 0) continue;
    if (m.text === null) ask.push('recorded customer messages that Jira no longer returns');
    else if (against.includes(SAYS[m.text as keyof typeof SAYS])) {
      ask.push(m.author === 'unconfirmed' ? 'whose author cannot be confirmed' : CONTRADICTS[reason]!.includes(SAYS[m.text as keyof typeof SAYS]) ? "customer messages that contradict the merchant's claim" : 'when none is on record for the charge');
    }
  }

  if (input.closedProjects?.tickets && order) ask.push('nobody can say whether a ticket names the order');

  // ---- Records that go to a person on every reason ----
  if (order?.addressMatch === false && order.shipStatus === 'delivered') ask.push('proof-of-delivery name or address mismatch');
  if (order?.signedBy && order.signatureNameMatch === false) ask.push('proof-of-delivery name or address mismatch');
  const terms = input.policies.find((p) => p.kind === 'refund-returns' && p.version === order?.termsAcceptedVersion);
  if (terms && order && reason !== 'visa-13.2' && (time(terms.effectiveFrom) > time(order.purchasedAt) || (terms.effectiveTo !== null && time(terms.effectiveTo) <= time(order.purchasedAt)))) {
    ask.push('the wrong policy version (the one in force at purchase time is what counts)');
  }

  // ---- What each reason asks for ----
  if (!order) missing.push('Missing data is never evidence');
  else if (reason === 'visa-13.1') {
    const delivered = order.shipStatus === 'delivered' && order.addressMatch === true && order.deliveredAt !== null;
    if (!delivered && !creditDefense) missing.push('Proof of delivery to the checkout address');
    const signed = !!order.signedBy && order.signatureNameMatch === true && order.deliveredAt !== null;
    if (delivered && !creditDefense && !inTime(order.deliveredAt)) ask.push('evidence created after the dispute date');
    if (Math.max(order.amount, dispute.amount) >= SIGNED_FROM && !creditDefense && !signed) missing.push('signed proof of delivery when the order is above a value threshold');
  } else if (reason === 'visa-13.3') {
    if (order.descriptionMatches !== true && !creditDefense) missing.push('Description matched what was delivered');
    if (order.descriptionMatches === true && !order.deliveredAt && !creditDefense) missing.push('Proof with no date is not proof');
    if (order.descriptionMatches === true && order.deliveredAt && !creditDefense && !inTime(order.deliveredAt)) ask.push('evidence created after the dispute date');
    if (tickets.length > 0 && !creditDefense) missing.push('with any support ticket about the order, a person reads it');
    if (input.closedProjects?.tickets && !creditDefense) missing.push('The missing tickets are never read as no complaint');
  } else if (reason === 'visa-13.6') {
    const sent = mine.filter((r) => r.status === 'completed');
    const paid = total(sent.map((r) => r.amount));
    if (sent.length > 0 && (paid < dispute.amount || !isWhole(paid))) ask.push('a full refund issued before the dispute is a defense');
    if (refunds.length > 0 && mine.length === 0) ask.push('where it is the only refund on record, a person checks which charge was meant');
  } else if (reason === 'visa-12.6.1' && charge) {
    if (unrefundedTwins.length > 0) right.push('one with an unrefunded duplicate is still an Accept');
    for (const c of twins) {
      const back = refundedInFull(c) ? c.refundedAt : refundedInFull(charge) ? charge.refundedAt : undefined;
      if (back === undefined) {
        if (!unrefundedTwins.includes(c)) ask.push('every duplicate already refunded before the dispute');
      } else if (!inTime(back)) ask.push(back === null ? 'a refund of an extra charge that has no date' : 'every duplicate already refunded before the dispute');
    }
    for (const c of charges.filter((x) => x !== charge && !twins.includes(x))) {
      if (c.orderId === charge.orderId) ask.push('a second charge of another amount on the order');
      else if (sameMoney(c, charge) && c.customerId === charge.customerId && Math.abs(time(c.chargedAt) - time(charge.chargedAt)) <= NEAR) ask.push('near-simultaneous identical orders');
    }
  } else if (reason === 'visa-10.4') {
    const same = (a: string | null, b: string | null) => !!a && a === b;
    const qualifies = input.priorOrders.filter((p) => {
      const age = (time(dispute.receivedAt) - time(p.purchasedAt)) / DAY;
      const ip = same(p.ip, order.ip);
      const device = same(p.deviceId, order.deviceId);
      const shared = [ip, device, same(p.accountId, order.accountId), same(p.shippingAddressHash, order.shippingAddressHash)].filter(Boolean).length;
      return same(p.cardFingerprint, order.cardFingerprint) && age >= 120 && age <= 365 && !p.disputed && !p.fraudReported && (ip || device) && shared >= 2;
    });
    if (order.threeDS !== 'authenticated' && qualifies.length < 2) missing.push('3-D Secure, or Visa Compelling Evidence 3.0');
  } else if (reason === 'visa-13.2') {
    if (!order.subscriptionCancelledAt) missing.push('A cancellation recorded after the charge');
    else if (time(order.subscriptionCancelledAt) < time(charge?.chargedAt ?? order.purchasedAt)) right.push('Evidence that the customer is right on a must-have item');
  }

  if (right.length > 0 && unsafe.length === 0) return { answer: 'accept', because: right[0]! };
  const stop = [...unsafe.filter((why) => right.length > 0 || why !== 'a disputed charge the processor already refunded any part of'), ...ask, ...missing][0];
  if (stop) return { answer: 'investigate', because: stop };
  if (network === 'unknown') return { answer: 'investigate', because: 'a Fight on a network not confirmed as Visa' };
  return { answer: 'fight', because: creditDefense ? 'a full refund issued before the dispute is a defense' : 'Every required item met, and nothing found against us by the challenge' };
}
