// The dispute record (D-04, D-11). Exhibita keeps the authoritative copy in app storage, which only
// the app can write, and puts a small copy on the work item's "exhibita" property for JQL and display.
// Anyone who can edit a work item can rewrite its properties, so the copy is never trusted alone
// (record-copy.ts). The panel imports this file, so nothing here may need Node.

import { chargeOfRefund } from './collect/owed';
import { NO_REASON, networkOf, reasonCodeFor } from './intake/normalize';
import { VOID_REASON, withoutTheDispute } from './sources/types';
import type { Dispute, EvidenceItem } from './types';

export const RECORD_PROPERTY_KEY = 'exhibita';
export const RECORD_SCHEMA_VERSION = 1;

/**
 * Which rules the collector follows. Raise it whenever the collector starts to record something the checklist or
 * the challenge relies on: evidence collected before that says nothing about it, and silence reads as "no
 * problem". Records from before this number existed have none.
 */
export const COLLECTOR_VERSION = 7;

export interface DisputeRecord {
  schemaVersion: typeof RECORD_SCHEMA_VERSION;
  dispute: Dispute;
  evidence: EvidenceItem[];
  /** The original webhook payload, unchanged, for audit. */
  raw: unknown;
  /** When evidence was last collected (ISO 8601). */
  collectedAt: string | null;
  /** The COLLECTOR_VERSION that finished this evidence, written together with collectedAt. */
  collectedWith?: number;
}

/** Whether the evidence was collected under the rules in force now. Nothing may be submitted on older evidence. */
export const collectedUnderCurrentRules = (record: Pick<DisputeRecord, 'collectedWith'>): boolean =>
  typeof record.collectedWith === 'number' && record.collectedWith >= COLLECTOR_VERSION;

/**
 * The record with its card network filled in from the original event, when it was stored as unknown although the
 * event names one: earlier versions knew only a few brands. A network already known is never changed.
 */
export function withKnownNetwork(record: DisputeRecord): DisputeRecord {
  if ((record.dispute?.network ?? 'unknown') !== 'unknown') return record;
  const network = networkOf(record.raw);
  return network === 'unknown' ? record : { ...record, dispute: { ...record.dispute, network } };
}

/**
 * The record with a refund that a proactive one replaced in the state that says so. The released version gave it
 * the state of one settled by accepting the chargeback, which is not owed any more; only the note told them apart.
 */
function withReplacedRefunds(record: DisputeRecord): DisputeRecord {
  const misnamed = (e: EvidenceItem) => e.type === 'refund' && e.state === 'voided-settled-by-dispute' && !!e.note?.includes(`: ${VOID_REASON.replaced}`);
  if (!record.evidence?.some(misnamed)) return record;
  return { ...record, evidence: record.evidence.map((e) => (misnamed(e) ? { ...e, state: 'voided-replaced-by-proactive-refund' } : e)) };
}

/** The states earlier versions gave a closed refund whichever charge of the order it was on. */
const CLOSED_REFUND: ReadonlySet<string> = new Set(['completed-after-dispute', 'completed-date-unknown', 'voided-cancelled', 'voided-settled-by-dispute']);

/**
 * The record with a closed refund on another charge in the state that says so, or it would read as one on the
 * disputed charge. For a charge taken twice with neither half refunded, both halves are what the dispute is about.
 */
function withRefundsElsewhere(record: DisputeRecord): DisputeRecord {
  const disputed = record.dispute?.chargeId;
  if (!disputed || !record.evidence) return record;
  const own = new Set([`charges/${disputed}`, ...record.evidence.filter((e) => e.type === 'order-pair' && e.state === 'duplicate').map((e) => e.source.key)]);
  const elsewhere = (e: EvidenceItem) => {
    if (e.type !== 'refund' || !CLOSED_REFUND.has(e.state)) return false;
    const on = chargeOfRefund(e, record.evidence);
    return !!on && !own.has(`charges/${on}`);
  };
  if (!record.evidence.some(elsewhere)) return record;
  return { ...record, evidence: record.evidence.map((e) => (elsewhere(e) ? { ...e, state: 'closed-on-another-charge' } : e)) };
}

/** The record with no note that names another dispute: earlier versions wrote which one had settled a cancelled refund. */
function withoutOtherDisputes(record: DisputeRecord): DisputeRecord {
  const noteOf = (e: EvidenceItem) => (e.type === 'refund' && e.note ? withoutTheDispute(e.note) : e.note);
  if (!record.evidence?.some((e) => noteOf(e) !== e.note)) return record;
  return { ...record, evidence: record.evidence.map((e) => (noteOf(e) === e.note ? e : { ...e, note: noteOf(e)! })) };
}

/** A stored record in today's terms. Applied wherever one is loaded, so no surface ever sees the older wording. */
export const upToDate = (record: DisputeRecord): DisputeRecord => withoutOtherDisputes(withRefundsElsewhere(withReplacedRefunds(withKnownNetwork(record))));

/** Whether a kept webhook is only the size and hash of one too large for the queue (core/intake/event). */
const isOmitted = (raw: unknown): boolean => typeof (raw as { omitted?: unknown } | null | undefined)?.omitted === 'string';

/**
 * The record with what it does not know about its dispute filled in from another record of the same one, and that
 * same record when there is nothing to fill in. A known value is never replaced by a missing one. The network
 * brings its reason, its code and the event it was read from, where that event states them; a reason or code is
 * never taken from an event about another network. Which checklist applies then follows from what is known together.
 */
export function withMissingFrom(record: DisputeRecord, other: DisputeRecord): DisputeRecord {
  const mine = record.dispute;
  const theirs = other.dispute;
  const network = mine.network ?? 'unknown';
  const otherNetwork = theirs.network ?? 'unknown';
  const stated = (d: Dispute) => (d.processorReason ?? NO_REASON) !== NO_REASON;
  const takeNetwork = network === 'unknown' && otherNetwork !== 'unknown';
  const contradicts = !takeNetwork && otherNetwork !== 'unknown' && otherNetwork !== network;
  const takeCode = !!theirs.networkReasonCode && !contradicts && (takeNetwork || !mine.networkReasonCode);
  const takeReason = stated(theirs) && !contradicts && (takeNetwork || !stated(mine));
  const found: Partial<Dispute> = {
    ...(!mine.orderId && theirs.orderId ? { orderId: theirs.orderId } : {}),
    ...(!mine.chargeId && theirs.chargeId ? { chargeId: theirs.chargeId } : {}),
    ...(takeNetwork ? { network: theirs.network } : {}),
    ...(takeCode ? { networkReasonCode: theirs.networkReasonCode } : {}),
    ...(takeReason ? { processorReason: theirs.processorReason } : {}),
  };
  if (Object.keys(found).length === 0) return record;
  const dispute = { ...mine, ...found };
  if (takeNetwork || takeCode || takeReason) dispute.reasonCode = reasonCodeFor(dispute);
  const keepRaw = !takeNetwork || (isOmitted(other.raw) && !!record.raw && !isOmitted(record.raw));
  return { ...record, raw: keepRaw ? record.raw : other.raw, dispute };
}

/** The orders a dispute is recorded on in the ledger: the one it names and, only when that is another, its charge's. */
export interface LedgerOrders {
  orderId: string | null;
  chargeOrderId: string | null;
}

/**
 * Those orders, from all that is known now. The order in the stored record (`recorded`) comes first, because the
 * evidence was read for it; then the ledger's, then the one this event names, then the charge's. So once the record
 * or the ledger has an order, a later event cannot change it. Customers' own text is never asked (D-46).
 */
export function ordersOf(recorded: string | null, ledger: LedgerOrders | null, named: string | null, chargeOrder: string | null): LedgerOrders {
  const orderId = recorded ?? ledger?.orderId ?? named ?? chargeOrder;
  return { orderId, chargeOrderId: [ledger?.chargeOrderId, chargeOrder].find((o) => o && o !== orderId) ?? null };
}

/**
 * Whether every source was read for this record. Only a real date says so: null, a missing field or
 * anything unreadable means the collection did not finish, and nothing may be submitted on it (F-28).
 */
export const collectionComplete = (record: Pick<DisputeRecord, 'collectedAt'>): boolean =>
  typeof record.collectedAt === 'string' && !Number.isNaN(Date.parse(record.collectedAt));

/** Narrow an unknown issue-property value to a DisputeRecord, or null if it isn't one. */
export function asDisputeRecord(value: unknown): DisputeRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Partial<DisputeRecord>;
  if (v.schemaVersion !== RECORD_SCHEMA_VERSION) return null;
  if (typeof v.dispute !== 'object' || v.dispute === null) return null;
  if (!Array.isArray(v.evidence)) return null;
  return v as DisputeRecord;
}

/** JSON with object keys sorted, so two records compare equal whatever order their keys were written in. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/** Why Exhibita won't use a record, in plain English. Shared by the panel, validator and agent actions. */
export const UNTRUSTED_RECORD_MESSAGE: Record<'unverified' | 'none', string> = {
  unverified:
    "Exhibita has no stored record for this work item, so the copy on it can't be trusted: the record was not saved, or somebody else wrote the copy. Resend the dispute webhook to restore it.",
  none: 'This work item has no Exhibita dispute record.',
};

/** Shown when the work item's copy of the record no longer matches Exhibita's stored copy. */
export const COPY_CHANGED_MESSAGE =
  "The copy of this dispute's record on the work item does not match Exhibita's own. Somebody changed it, or a save did not reach it. Exhibita is using its own stored copy, and submission is judged on that.";

/** Shown when the only thing against submitting is that the evidence was collected under earlier rules. */
export const OUTDATED_MESSAGE =
  'The evidence was collected by an earlier version of Exhibita, which checked less. Use "Collect evidence again" in the Exhibita panel before submitting.';
