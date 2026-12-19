// Maps a processor dispute event in a Stripe-compatible JSON shape to Exhibita's dispute record.
// Pure and defensive: the payload comes from outside, so every field is checked, never trusted.

import { checklistFor } from '../rubric/reasons';
import { minor, type CardNetwork, type Dispute } from '../types';

export type NormalizeResult =
  | { ok: true; dispute: Dispute }
  | { ok: false; error: 'not-an-object' | 'ignored-event-type' | 'malformed-dispute'; detail?: string };

/** Processor reason → our reason key. Anything unmapped goes to a person as 'unknown'. */
const REASON_MAP = new Map<string, Dispute['reasonCode']>(Object.entries({
  product_not_received: 'visa-13.1',
  product_unacceptable: 'visa-13.3',
  duplicate: 'visa-12.6.1',
  fraudulent: 'visa-10.4',
  subscription_canceled: 'visa-13.2',
  credit_not_processed: 'visa-13.6',
}));

/** What a missing processor reason is stored as. It says nothing, so it never counts as a known reason. */
export const NO_REASON = 'general';

/**
 * The checklist a dispute belongs to. The processor's reason can cover several network codes, and one the
 * checklist was not written for has no checklist. Also used when a stored dispute learns more (withMissingFrom).
 */
export function reasonCodeFor(d: Pick<Dispute, 'processorReason' | 'network' | 'networkReasonCode'>): Dispute['reasonCode'] {
  const mapped = REASON_MAP.get(d.processorReason) ?? 'unknown';
  return checklistFor({ reasonCode: mapped, network: d.network, networkReasonCode: d.networkReasonCode }) ? mapped : 'unknown';
}

/** Longest card brand kept: it is shown in the work item and the panel. */
const MAX_BRAND_LENGTH = 32;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
/** Times outside these years are garbled, not real: a 1970 deadline or a year 3000 receipt would be shown as fact. */
const MIN_UNIX_SECONDS = Date.UTC(2000, 0, 1) / 1000;
const MAX_UNIX_SECONDS = Date.UTC(2100, 0, 1) / 1000;
/**
 * Longest id taken in. The ledger columns for the dispute id, order id and customer id hold 64 characters
 * (migration v014 widened the last two from 32, because a UUID order id is 36); anything longer cannot be
 * stored, so it is refused here instead of failing in the database and being retried for ever.
 */
export const MAX_ID_LENGTH = 64;
/** Largest dispute accepted, in minor units: far beyond any card payment, and far inside the safe integers. */
const MAX_AMOUNT_MINOR = 1e12;

/**
 * Unix seconds → ISO 8601. Absent (undefined or null) is null; present but not a usable time is an error,
 * so a garbled timestamp is rejected as malformed instead of throwing or being silently replaced.
 */
function unixField(v: unknown): { ok: true; iso: string | null } | { ok: false } {
  if (v === undefined || v === null) return { ok: true, iso: null };
  if (typeof v !== 'number' || !Number.isFinite(v) || v < MIN_UNIX_SECONDS || v > MAX_UNIX_SECONDS) return { ok: false };
  return { ok: true, iso: new Date(v * 1000).toISOString() };
}
/** An ISO date or time in a sane year, else unknown. A bare number such as "1" parses as a date, so the shape is checked first. */
const isoOrNull = (v: unknown): string | null => {
  const s = str(v);
  if (!s || !/^\d{4}-\d{2}-\d{2}/.test(s)) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) || t < MIN_UNIX_SECONDS * 1000 || t > MAX_UNIX_SECONDS * 1000 ? null : new Date(t).toISOString();
};
/** An optional id: absent is null, present must be a string that fits the ledger. */
function idField(v: unknown): { ok: true; id: string | null } | { ok: false } {
  if (v === undefined || v === null || v === '') return { ok: true, id: null };
  const s = str(v);
  return s !== null && s.length <= MAX_ID_LENGTH ? { ok: true, id: s } : { ok: false };
}

const disputeIn = (payload: unknown): Obj | null => {
  const data = isObj(payload) && isObj(payload.data) ? payload.data : null;
  return data && isObj(data.object) ? data.object : null;
};
const cardOf = (d: Obj): Obj => {
  const pmd = isObj(d.payment_method_details) ? d.payment_method_details : {};
  return isObj(pmd.card) ? pmd.card : {};
};

/**
 * The card network an event names, or 'unknown'. Any brand given is kept, so one the app does not cover is named
 * instead of being called unknown (D-18). Also read again from a stored event (see withKnownNetwork).
 */
export function networkOf(payload: unknown): CardNetwork {
  const d = disputeIn(payload);
  if (!d) return 'unknown';
  const brand = [cardOf(d).brand, d.network, isObj(d.metadata) ? d.metadata.network : null]
    .map((v) => (str(v) ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_').slice(0, MAX_BRAND_LENGTH))
    .find((v) => v !== '' && v !== 'unknown');
  return brand === 'american_express' ? 'amex' : (brand ?? 'unknown');
}

export function normalizeDisputeEvent(payload: unknown, now: () => Date = () => new Date()): NormalizeResult {
  if (!isObj(payload)) return { ok: false, error: 'not-an-object' };
  if (payload.type !== 'charge.dispute.created') return { ok: false, error: 'ignored-event-type' };

  const d = disputeIn(payload);
  if (!d) return { ok: false, error: 'malformed-dispute', detail: 'data.object is missing' };

  const id = str(d.id);
  if (!id) return { ok: false, error: 'malformed-dispute', detail: 'id is missing' };
  if (id.length > MAX_ID_LENGTH) return { ok: false, error: 'malformed-dispute', detail: `id is longer than ${MAX_ID_LENGTH} characters` };

  const amount = d.amount;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_AMOUNT_MINOR) {
    return { ok: false, error: 'malformed-dispute', detail: 'amount must be a positive whole number in minor units' };
  }

  // No currency is no answer: guessing USD would label the wrong money.
  const currency = typeof d.currency === 'string' ? d.currency.toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(currency)) return { ok: false, error: 'malformed-dispute', detail: 'currency must be a 3-letter code' };

  const metadata = isObj(d.metadata) ? d.metadata : {};
  const orderId = idField(metadata.order_id);
  const customer = idField(metadata.customer);
  const chargeId = idField(d.charge);
  if (!orderId.ok || !customer.ok || !chargeId.ok) {
    return { ok: false, error: 'malformed-dispute', detail: `order, customer and charge ids must be text of at most ${MAX_ID_LENGTH} characters` };
  }
  const evidenceDetails = isObj(d.evidence_details) ? d.evidence_details : {};
  // Kept short: the reason goes in the work item's title, which Jira limits to 255 characters.
  const processorReason = (str(d.reason) ?? NO_REASON).slice(0, MAX_ID_LENGTH);

  const created = unixField(payload.created);
  if (!created.ok) return { ok: false, error: 'malformed-dispute', detail: 'created must be a unix time in seconds' };
  const dueBy = unixField(evidenceDetails.due_by);
  if (!dueBy.ok) return { ok: false, error: 'malformed-dispute', detail: 'evidence_details.due_by must be a unix time in seconds' };

  // Stripe disputes carry the card brand and the network's own reason code on payment_method_details.card.
  const card = cardOf(d);
  const network = networkOf(payload);
  const networkReasonCode = (str(card.network_reason_code) ?? str(d.network_reason_code))?.slice(0, MAX_ID_LENGTH) ?? null;

  return {
    ok: true,
    dispute: {
      externalId: id,
      chargeId: chargeId.id,
      orderId: orderId.id,
      customer: customer.id,
      amount: minor(amount),
      currency,
      processorReason,
      reasonCode: reasonCodeFor({ processorReason, network, networkReasonCode }),
      respondBy: dueBy.iso,
      receivedAt: created.iso ?? now().toISOString(),
      purchasedAt: isoOrNull(metadata.purchased_at),
      network,
      networkReasonCode,
    },
  };
}
