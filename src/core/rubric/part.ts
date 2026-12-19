// A dispute, or a refund, can be for part of a charge, and nothing on record says which part. This is the one
// rule for when the two are surely about the same money.

import type { Dispute, EvidenceItem } from '../types';

/**
 * Whether `amount` taken from a charge surely includes another amount taken from the same charge. Two parts can
 * always be different parts, however large, so only the whole charge includes every part of it.
 */
export const surelyIncludes = (charge: number, amount: number, part: number): boolean => amount >= charge && amount >= part;

/** What the disputed charge took. The evidence says so only where that is more than is disputed. */
export const chargedAmount = (dispute: Dispute, evidence: readonly EvidenceItem[]): number =>
  Math.max(dispute.amount, ...evidence.map((e) => e.meta?.chargeAmount ?? 0));
