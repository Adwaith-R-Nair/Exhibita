// Who a processor credit belongs to. The processor reports one refunded total per charge; the merchant's
// records hold one or more refunds on it. Shared by the evidence (reconciliation) and the refund queue, so
// both always agree on what is still owed (F-03).

import { VOID_REASON, type QueuedInPlace, type RefundRow } from '../sources/types';

/**
 * How much of each refund the credit covers, in minor units. Whole refunds are covered first, in the order
 * given; what is left over is part of the first one still short, never nothing.
 */
export function allocateCredit(refunds: readonly { id: string; amount: number }[], credited: number): Map<string, number> {
  const out = new Map<string, number>();
  let left = credited;
  for (const r of refunds) {
    const whole = left >= r.amount;
    out.set(r.id, whole ? r.amount : 0);
    if (whole) left -= r.amount;
  }
  const short = refunds.find((r) => out.get(r.id)! < r.amount);
  if (short && left > 0) out.set(short.id, left);
  return out;
}

/** Refunds in the order they completed, then the ones that never did. */
export const byCompletion = (a: { id: string; completedAt: string | null }, b: { id: string; completedAt: string | null }): number => {
  const at = (r: { completedAt: string | null }) => {
    const t = r.completedAt ? Date.parse(r.completedAt) : NaN;
    return Number.isNaN(t) ? Number.MAX_SAFE_INTEGER : t;
  };
  return at(a) - at(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
};

export type SharedRefund = Pick<RefundRow, 'id' | 'amount' | 'completedAt' | 'status' | 'declineReason'> & {
  queued?: QueuedInPlace | null;
  /** What disputes settled of this refund itself, once that is written down. The credit had paid the rest. */
  settled?: number | null;
  /**
   * The part of that which does not count any more, because its dispute is won now or returned less. A person pays it
   * by hand, so credit can go there again. `credited` is the processor's total when the refund was settled, if it was kept.
   */
  reopened?: { amount: number; credited: number | null };
};

/** What the processor's credit paid of one refund, in minor units. */
export interface Share {
  /** Its part when every part is counted once. For the sums on a charge, never as proof that this refund was paid. */
  credit: number;
  /** The least and the most it can have been paid. They differ when the records do not say which refund a credit paid. */
  least: number;
  most: number;
  /** Refunds that one queued refund replaced are paid together: their common name, and the most still owed on all of them. */
  unit: { id: string; atMost: number };
}

export const isUnclear = (s: Share): boolean => s.least < s.most;

/** The credit a refund was counted as paid when something was decided on it and written down, or null: then it is worked out. */
const storedShare = (r: SharedRefund): number | null => {
  const stored = r.queued?.share ?? (r.settled != null ? r.amount - r.settled : null);
  return stored === null ? null : Math.max(0, Math.min(r.amount, stored));
};

/**
 * Share what the processor refunded on one charge between that charge's refunds. A part that a queued amount or a
 * settlement rests on was written down with it and stays as it is: working it out again could move it to another
 * refund once this one is cancelled, or once one is agreed later. The rest goes to refunds recorded as sent first, so
 * a credit never hides one that was not sent. One nobody approved yet, and then a cancelled one that nothing replaced,
 * come last: the processor is not expected to have paid those. That holds for credit from before a refund was queued
 * in place of one of them. Credit since then may have paid the queued refund, or been a replay of any other refund
 * still short, so a refund's own part is certain only where every way to share it out agrees (D-43). What a dispute
 * already settled of a refund is not paid by the processor, so no credit goes there, unless that settlement does not
 * count any more: that part was named for a person to pay by hand, so credit since then is counted there first.
 */
export function shareCredit(refunds: readonly SharedRefund[], credited: number): Map<string, Share> {
  const all = refunds.filter((r) => r.status !== 'declined').sort(byCompletion);
  const stored = new Map(all.flatMap((r) => { const s = storedShare(r); return s === null ? [] : [[r.id, s] as const]; }));
  const open = all.filter((r) => !stored.has(r.id));
  const sent = open.filter((r) => r.status === 'completed');
  const gone = open.filter((r) => r.status === 'voided' && !r.declineReason?.startsWith(VOID_REASON.replaced));
  const asked = open.filter((r) => r.status === 'requested' && !r.queued);
  const order = [sent, open.filter((r) => ![...sent, ...gone, ...asked].includes(r)), asked, gone];
  const known = [...stored.values()].reduce((a, b) => a + b, 0);
  /** The processor's total when something was decided on a refund: only credit since then can be for what was decided. */
  const decidedAt = (r: SharedRefund) => r.queued?.credited ?? r.reopened?.credited ?? null;
  const before = Math.max(0, Math.min(credited, ...all.flatMap((r) => decidedAt(r) ?? [])) - known);
  const since = Math.max(0, credited - known - before);

  const units = new Map<string, SharedRefund[]>();
  for (const r of all) {
    const id = r.queued ? `queued ${r.queued.incidentKey}` : r.id;
    units.set(id, [...(units.get(id) ?? []), r]);
  }
  const credit = new Map(all.map((r) => [r.id, stored.get(r.id) ?? 0]));
  const payable = new Map<string, number>(all.map((r) => [r.id, r.settled == null ? r.amount : Math.max(credit.get(r.id)!, r.amount - r.settled + (r.reopened?.amount ?? 0))]));
  for (const members of units.values()) {
    // Off the last ones first: the earlier ones are where credit from before the queue went.
    let settled = members[0]!.queued?.byDisputes ?? 0;
    for (const r of [...members].reverse()) {
      const part = Math.min(settled, payable.get(r.id)! - credit.get(r.id)!);
      payable.set(r.id, payable.get(r.id)! - part);
      settled -= part;
    }
  }
  const room = (r: SharedRefund) => payable.get(r.id)! - credit.get(r.id)!;
  /** What a person was asked to pay by hand. */
  const byHand = all.filter((r) => r.reopened && !r.queued);
  const give = (groups: readonly SharedRefund[][], amount: number, space: (r: SharedRefund) => number): number => {
    let left = amount;
    for (const group of groups) {
      for (const [id, part] of allocateCredit(group.map((r) => ({ id: r.id, amount: space(r) })), left)) {
        credit.set(id, credit.get(id)! + part);
        left -= part;
      }
    }
    return left;
  };
  const reopened = (r: SharedRefund) => Math.min(room(r), r.reopened!.amount - (credit.get(r.id)! - (stored.get(r.id) ?? 0)));
  const rest = give([sent], before, room);
  give(order.slice(1), give([byHand.filter((r) => decidedAt(r) === null)], rest, reopened), room);

  // Credit the charge had when something was decided was shared out then, so only what came later can be for that.
  const spaces = new Map(all.map((r) => [r.id, stored.has(r.id) && decidedAt(r) !== null ? Math.min(room(r), Math.max(0, credited - decidedAt(r)!)) : room(r)]));
  const toPay = new Map(byHand.map((r) => [r.id, Math.min(spaces.get(r.id)!, reopened(r))]));
  const paid = new Map(credit);
  give([all.filter((r) => r.queued), ...order], give([byHand], since, (r) => toPay.get(r.id)!), (r) => spaces.get(r.id)! - (credit.get(r.id)! - paid.get(r.id)!));
  const spaceOf = (members: readonly SharedRefund[]) => members.reduce((sum, r) => sum + spaces.get(r.id)!, 0);
  const total = spaceOf(all.filter((r) => !gone.includes(r) && !asked.includes(r))) + gone.reduce((sum, r) => sum + (toPay.get(r.id) ?? 0), 0);
  const bounds = (space: number) => { const most = Math.min(space, since); return { least: Math.min(most, Math.max(0, since - (total - space))), most }; };
  const out = new Map<string, Share>();
  for (const [id, members] of units) {
    const unit = bounds(spaceOf(members));
    const clear = gone.includes(members[0]!) || asked.includes(members[0]!) || unit.least === unit.most;
    const atMost = members.reduce((sum, r) => sum + r.amount - (clear ? credit : paid).get(r.id)!, 0) - (clear ? 0 : unit.least);
    for (const r of members) {
      const own = clear ? { least: 0, most: 0 } : bounds(spaces.get(r.id)!);
      const from = (clear ? credit : paid).get(r.id)!;
      out.set(r.id, { credit: credit.get(r.id)!, least: from + own.least, most: from + own.most, unit: { id, atMost } });
    }
  }
  return out;
}
