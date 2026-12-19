// What each recorded state means for a Fight, in one place. The checklist and the challenge both read it, so a
// fact is never dropped because the reason code does not ask for it, because another item was cited first, or
// because it has no date. A state that is not here is for a person to look at.

import type { MessageLabel } from '../classify/lexicon';
import type { EvidenceItem, EvidenceType } from '../types';

export type Meaning =
  /** Can back our side: it shows something that happened, so what a Fight needs must be dated before the dispute. */
  | 'helps'
  /** Says there is nothing against us here. That is as true from after the dispute, so its date never counts. */
  | 'nothing-against'
  /** The same, but only when it happened before the dispute. Every such item is checked, not only the one cited. */
  | 'helps-in-time'
  /** The customer is right on this point. */
  | 'customer-right'
  /** A person has to look before a Fight, whatever the reason. The challenge always raises it. */
  | 'person'
  /** Counts only where the checklist asks about it. There, a state it does not accept is against us. */
  | 'checklist'
  /** What the customer wrote against us. Which reasons it counts for is in messages.ts. */
  | 'said-against'
  /** Over, and nothing can be owed by it here: on another charge, or cancelled on one refunded in full. The same as no record. */
  | 'over'
  /** Shown for context. It never decides anything. */
  | 'context';

type Meanings = Readonly<Record<string, Meaning>>;

const WORDS: Record<MessageLabel, Meaning> = {
  'acknowledged-receipt': 'helps',
  'denied-receipt': 'said-against',
  complained: 'said-against',
  'received-incomplete': 'said-against',
  'requested-refund': 'said-against',
  'refund-not-received': 'said-against',
  'refund-promised': 'said-against',
  cancelled: 'said-against',
  'tried-to-cancel': 'said-against',
  'acknowledged-refund': 'context',
  'mentioned-bank': 'context',
};

/** One meaning per state, or one for the whole type. */
export const MEANING: Readonly<Record<EvidenceType, Meaning | Meanings>> = {
  delivery: {
    delivered: 'helps',
    'delivered-date-unknown': 'checklist',
    'delivered-address-mismatch': 'person',
    'delivered-address-unverified': 'checklist',
    'in-transit': 'checklist',
    'returned-to-sender': 'checklist',
    lost: 'checklist',
  },
  'delivery-signature': {
    signed: 'helps',
    'signed-date-unknown': 'checklist',
    'signature-name-mismatch': 'person',
    'signed-name-unverified': 'checklist',
  },
  'product-description': { 'matches-delivered': 'helps', 'matches-date-unknown': 'checklist', 'differs-from-delivered': 'checklist' },
  'customer-message': { ...WORDS, 'no-complaint': 'nothing-against', 'no-longer-readable': 'person', 'not-searched': 'person' },
  // Listed only where the same words from the customer would count against us.
  'unattributed-message': 'person',
  // Only the refunds of the disputed charge can help. One on another charge has a state of its own.
  refund: {
    none: 'nothing-against',
    'declined-per-policy': 'nothing-against',
    'completed-before-dispute': 'helps',
    'approved-not-completed': 'customer-right',
    'partial-approved-not-completed': 'person',
    initiated: 'person',
    requested: 'person',
    'completed-after-dispute': 'person',
    'completed-date-unknown': 'person',
    'voided-replaced-by-proactive-refund': 'person',
    'voided-settled-by-dispute': 'person',
    'voided-cancelled': 'person',
    'voided-nothing-owed': 'over',
    'open-on-another-charge': 'person',
    'closed-on-another-charge': 'over',
  },
  'processor-refund': {
    // Whether it was in time is asked of the refund it confirms (credit-unconfirmed).
    settled: 'context',
    'not-settled': 'customer-right',
    'partially-settled': 'person',
    'settlement-unclear': 'person',
    'credited-unmatched': 'person',
    'charge-not-found': 'person',
    'charge-unknown': 'person',
    'charge-on-another-order': 'person',
    'charge-currency-differs': 'person',
    'charge-smaller-than-dispute': 'person',
    'unpaid-on-another-charge': 'person',
  },
  'order-pair': {
    'only-charge': 'nothing-against',
    distinct: 'nothing-against',
    'duplicate-refunded': 'helps-in-time',
    duplicate: 'customer-right',
    'duplicate-refund-unclear': 'checklist',
    'possible-duplicate': 'checklist',
    'other-charge-on-order': 'checklist',
  },
  incident: {
    none: 'nothing-against',
    unrelated: 'context',
    'dropped-refund-repaired': 'context',
    'duplicate-charge-repaired': 'context',
    'duplicate-charge-repaired-late': 'person',
    'duplicate-charge-unclear': 'person',
    'caused-duplicate-charge': 'customer-right',
    'caused-dropped-refund': 'customer-right',
    'caused-partial-refund': 'person',
    'caused-charge-problem': 'customer-right',
    // Recorded against us, and nobody here can say what it did (D-52).
    'linked-effect-unknown': 'person',
    // Charged twice asks about the customer's other charges and any incident near them, so there they count (D-40).
    'linked-to-another-charge': 'checklist',
    'linked-through-ticket': 'checklist',
  },
  deploy: 'context',
  // Another proof can stand in for a failed check, so only the checklist can say what its absence means.
  '3ds': { authenticated: 'helps', attempted: 'checklist', 'not-attempted': 'checklist', failed: 'checklist', unavailable: 'checklist' },
  avs: { match: 'helps', mismatch: 'context', unavailable: 'context' },
  cvv: { match: 'helps', mismatch: 'context', unavailable: 'context' },
  'prior-orders': { 'ce30-eligible': 'helps', 'ce30-candidate': 'checklist', 'not-eligible': 'checklist' },
  cancellation: { 'none-before-charge': 'helps', 'cancelled-before-charge': 'customer-right', 'none-recorded': 'checklist' },
  // Whether that version was in force at purchase is asked by the challenge (policy-not-in-force).
  policy: { 'accepted-at-checkout': 'helps' },
};

export function meaningOf(e: Pick<EvidenceItem, 'type' | 'state'>): Meaning {
  const ofType = MEANING[e.type];
  return (typeof ofType === 'string' ? ofType : ofType?.[e.state]) ?? 'person';
}

/** Proof of something that happened only after the dispute arrived. Never true of an item whose date does not count. */
export const provedLate = (e: EvidenceItem, receivedAt: string | undefined): boolean =>
  ['helps', 'helps-in-time'].includes(meaningOf(e)) && receivedAt !== undefined && Date.parse(e.at) > Date.parse(receivedAt);
