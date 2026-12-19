// The small copy of a dispute record on its work item, and how far the two together can be trusted (D-11). Apart
// from record.ts because fingerprinting needs Node, and the panel, which runs in a browser, imports that file.

import { createHash } from 'node:crypto';
import { canonicalJson, RECORD_SCHEMA_VERSION, type DisputeRecord } from './record';
import type { Dispute } from './types';

/** The copy of a record on its work item. It keeps the shape of a record, so an earlier version can still read it. */
export interface RecordCopy {
  schemaVersion: typeof RECORD_SCHEMA_VERSION;
  dispute: Pick<Dispute, 'externalId' | 'customer'>;
  evidence: [];
  raw: null;
  collectedAt: string | null;
  /** Of the whole stored record, so any difference between the two still shows. */
  sha256: string;
}

const hashOf = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

/**
 * What goes on the work item: the two ids searches use, when the evidence was collected, and a fingerprint of
 * the stored record. Anyone who can open the work item can read it, and the record quotes titles of incidents
 * and pages they may not be allowed to see, so the evidence and the original payload stay in app storage. It
 * also never outgrows a Jira property, however large the webhook (D-26).
 */
export function mirrorOf(record: DisputeRecord): RecordCopy {
  return {
    schemaVersion: RECORD_SCHEMA_VERSION,
    dispute: { externalId: record.dispute.externalId, customer: record.dispute.customer },
    evidence: [],
    raw: null,
    collectedAt: record.collectedAt,
    sha256: hashOf(record),
  };
}

/** The size above which earlier versions left parts of the record out of the copy. */
const OLDER_COPY_LIMIT = 30_000;

/** The smaller copy an earlier version made of a record too large for a Jira property. */
function smallerCopy(record: DisputeRecord): DisputeRecord {
  const fits = (r: DisputeRecord) => new TextEncoder().encode(JSON.stringify(r)).length <= OLDER_COPY_LIMIT;
  if (fits(record)) return record;
  const small = { ...record, raw: null };
  return fits(small) ? small : { ...small, evidence: [] };
}

/** Whether a copy is one an earlier version made of exactly this record: the whole of it, or the smaller form. */
export const isOlderCopy = (stored: DisputeRecord, copy: unknown): boolean => {
  const found = canonicalJson(copy);
  return found === canonicalJson(stored) || found === canonicalJson(smallerCopy(stored));
};

/**
 * What to put in place of a copy that is not in the small form, or null when there is nothing to replace. Every
 * such copy goes, whether or not it matches: one that differs may be an edit, or an earlier version's save that
 * never reached the work item, and quotes titles either way. It then leaves its own hash behind, which cannot
 * match the stored record, so the panel still says the two differ.
 */
export function replacementFor(stored: DisputeRecord, copy: unknown): RecordCopy | null {
  if (copy === null || copy === undefined) return null;
  const c = copy as Partial<RecordCopy>;
  if (typeof c.sha256 === 'string' && c.raw === null && Array.isArray(c.evidence) && c.evidence.length === 0) return null;
  const small = mirrorOf(stored);
  return isOlderCopy(stored, copy) ? small : { ...small, sha256: hashOf(copy) };
}

/**
 * How far a record can be trusted:
 * - verified: Exhibita's stored copy, and the work item copy matches it.
 * - copy-changed: Exhibita's stored copy is used, but the work item copy differs: edited or removed outside Exhibita, or a save did not reach it.
 * - unverified: only a work item copy exists; Exhibita did not write it, so it is not used.
 * - none: no record at all.
 */
export type RecordTrust = 'verified' | 'copy-changed' | 'unverified' | 'none';

export type ReconciledRecord =
  | { trust: 'verified' | 'copy-changed'; record: DisputeRecord }
  | { trust: 'unverified' | 'none'; record: null };

/** Decide which copy of a record to use. Only the stored copy is ever returned. */
export function reconcileRecord(stored: DisputeRecord | null, copy: DisputeRecord | null): ReconciledRecord {
  if (stored) {
    const same = copy !== null && (canonicalJson(copy) === canonicalJson(mirrorOf(stored)) || isOlderCopy(stored, copy));
    return { trust: same ? 'verified' : 'copy-changed', record: stored };
  }
  return copy ? { trust: 'unverified', record: null } : { trust: 'none', record: null };
}

/**
 * How long to wait before reading both copies again when they differ. A save writes app storage and then the
 * work item copy, so a read between the two writes sees them differ for a moment; that is not an edit.
 */
export const RECORD_RECHECK_MS = 1500;

/**
 * Reconcile, but confirm a mismatch with a second read before calling the copy changed. `read` returns the
 * stored copy and the work item copy; `wait` pauses. Only the stored copy is ever returned.
 */
export async function reconcileSettled(
  read: () => Promise<[DisputeRecord | null, DisputeRecord | null]>,
  wait: (ms: number) => Promise<void>,
): Promise<ReconciledRecord> {
  const first = reconcileRecord(...(await read()));
  if (first.trust !== 'copy-changed') return first;
  await wait(RECORD_RECHECK_MS);
  return reconcileRecord(...(await read()));
}
