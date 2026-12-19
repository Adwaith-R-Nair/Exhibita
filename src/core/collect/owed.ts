// Which refunds are still owed on a payment, and which of them a dispute covers in full. Accepting a
// dispute returns the disputed amount once, so it may cancel a refund only when the amount covers that
// refund, in the same currency, counting every refund on the order together. Shared by the verdict
// (a dispute for less than the refund goes to a person) and the cluster plan (what gets cancelled), so the
// two always agree.

import { sameCurrency } from '../money';
import type { EvidenceItem } from '../types';

/** Refund evidence that means money is still owed on the disputed charge. One open on another charge has its own state: this dispute never settles it. */
const OWED_REFUND = new Set(['approved-not-completed', 'partial-approved-not-completed', 'initiated', 'requested']);

export interface OwedRefund {
  id: string;
  /** Minor units; null when the record does not say, which is never treated as covered. */
  amount: number | null;
  currency: string | null;
  evidence: EvidenceItem[];
}

/** Whether this item says money is still owed on the disputed charge. */
export const saysOwed = (e: EvidenceItem): boolean =>
  (e.type === 'refund' && OWED_REFUND.has(e.state)) || (e.type === 'processor-refund' && (e.state === 'not-settled' || e.state === 'partially-settled'));

/** The charge a refund belongs to. On records from before the refund's own item named it, the processor's item does. */
export const chargeOfRefund = (refund: EvidenceItem, evidence: readonly EvidenceItem[]): string | undefined =>
  refund.meta?.chargeId ?? (refund.meta?.refundId ? evidence.find((e) => e.type === 'processor-refund' && e.meta?.refundId === refund.meta!.refundId)?.meta?.chargeId : undefined);

/**
 * Every refund still owed on the disputed charge, once each, whichever item (the record or the processor) says
 * so. The states already leave out refunds on another charge, except on older records, where the refund item
 * names no charge: there the processor's item is compared with the disputed charge.
 */
export function owedRefunds(evidence: readonly EvidenceItem[], disputedCharge: string | null = null): OwedRefund[] {
  const elsewhere = new Set(
    evidence
      .filter((e) => e.type === 'refund' && !e.meta?.chargeId && disputedCharge !== null && (chargeOfRefund(e, evidence) ?? disputedCharge) !== disputedCharge)
      .map((e) => e.meta?.refundId),
  );
  const byId = new Map<string, OwedRefund>();
  for (const e of evidence) {
    const id = e.meta?.refundId;
    if (!id || elsewhere.has(id) || !saysOwed(e)) continue;
    const entry = byId.get(id) ?? { id, amount: null, currency: null, evidence: [] };
    entry.amount ??= e.meta?.amount ?? null;
    entry.currency ??= e.meta?.currency ?? null;
    entry.evidence.push(e);
    byId.set(id, entry);
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The refunds a dispute of this size covers in full, taken in id order while they still fit, and the ones
 * it does not: too large for what is left of the amount, in another currency, or with no amount recorded.
 */
export function coverage(owed: readonly OwedRefund[], disputed: number, currency: string): { covered: OwedRefund[]; tooLarge: OwedRefund[]; other: OwedRefund[] } {
  const covered: OwedRefund[] = [];
  const tooLarge: OwedRefund[] = [];
  const other: OwedRefund[] = [];
  let left = disputed;
  for (const r of owed) {
    if (r.amount === null || !sameCurrency(r.currency, currency)) other.push(r);
    else if (r.amount <= left) {
      covered.push(r);
      left -= r.amount;
    } else tooLarge.push(r);
  }
  return { covered, tooLarge, other };
}
