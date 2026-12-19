// What a confirmed "accept this cluster" does, decided in tested code before anything changes (D-06,
// D-17). Accepting the chargebacks settles each disputed amount, so every stuck refund for those payments
// must be cancelled at the same time: otherwise fixing and replaying the refund worker pays the customer
// a second time. Customers who have not disputed, or whose dispute was won, are refunded proactively instead.

import { fingerprint } from '../fingerprint';
import { coverage, owedRefunds } from '../collect/owed';
import { restsOnPair, whyExtraNotOwed, type ReturningDispute } from '../collect/pairs';
import type { DisputeOutcome, QueueFix } from '../account';
import type { ChargeRow } from '../sources/types';
import type { Evaluation } from '../types';
import type { Verdict } from '../verdict';
import { formatMoney, totalsByCurrency, type AffectedOrder, type BlastRadius, type Cluster, type DisputeCase, type Money } from './cluster';
import { plural } from './words';

export { formatMoney };

/** A dispute with what the plan needs beyond grouping. */
export interface PlanCase extends DisputeCase {
  /** The disputed charge, read again at the processor just before accepting (F-04). */
  chargeId: string | null;
  /** Why a person must decide this one, or null when it may be accepted with the rest (F-01). */
  blocked: string | null;
  /** True when accepting cancels a proactive refund queued or on hold for this order (F-02). */
  hasQueuedRefund: boolean;
  /**
   * The stuck refunds accepting settles, from the order's account (core/account), which knows the other
   * disputes on it and what was settled before. Left out, they are worked out from this dispute's evidence alone.
   */
  refundIds?: readonly string[];
  /** How the dispute stands now. Missing: still open. */
  outcome?: DisputeOutcome;
}

/**
 * A charge taken twice is owed back once, so disputes on both halves are not both offered: one that was lost,
 * accepted or is already offered returns its half, and the next one goes to a person. `charges` holds, by
 * disputed charge, what the processor shows for it and the charges it could be a double of.
 */
export function offerEachPairOnce(cases: readonly PlanCase[], charges: ReadonlyMap<string, readonly ChargeRow[]>): PlanCase[] {
  const open = (c: PlanCase) => (c.outcome ?? 'open') === 'open';
  const choose = (c: PlanCase) => open(c) && c.blocked === null && c.chargeId !== null && restsOnPair(c.evidence);
  const returning: ReturningDispute[] = cases.filter((c) => (!open(c) && c.outcome !== 'won') || (open(c) && c.blocked === null && !choose(c)));
  const blocked = new Map<string, string>();
  for (const c of cases.filter(choose).sort((a, b) => a.issueKey.localeCompare(b.issueKey, 'en', { numeric: true }))) {
    const why = whyExtraNotOwed(c.chargeId!, charges.get(c.chargeId!) ?? [], returning);
    if (why) blocked.set(c.issueKey, why);
    else returning.push(c);
  }
  return cases.map((c) => (blocked.has(c.issueKey) ? { ...c, blocked: blocked.get(c.issueKey)! } : c));
}

/** Accepting together is offered only where Exhibita itself says Accept, on a covered reason and complete evidence. */
export function bulkAcceptBlock(evaluation: Pick<Evaluation, 'supported'>, verdict: Pick<Verdict, 'incomplete' | 'recommendation'>): string | null {
  if (!evaluation.supported) return 'its card network or reason is not covered by a checklist';
  if (verdict.incomplete) return 'its evidence has not all been read';
  return verdict.recommendation === 'accept' ? null : `Exhibita says ${verdict.recommendation === 'fight' ? 'Fight' : 'Investigate'}, not Accept`;
}

export interface PlannedAccept {
  issueKey: string;
  orderId: string | null;
  chargeId: string | null;
  /** Identifies what was reviewed. If any of it changes, the confirmation no longer covers it (F-01). */
  token: string;
  amount: Money['amount'];
  currency: Money['currency'];
  /** Stuck refunds on this payment that accepting must cancel. */
  refundIds: string[];
  /** The ones among them that this incident stuck. */
  fromIncident: string[];
  /** Accepted because the charge was taken twice, so the other half is checked again first. */
  restsOnPair: boolean;
  /** What the work item would say if accepted now; the accept step writes what was really settled. */
  comment: string;
}

export interface ClusterPlan {
  incidentKey: string;
  deployKey: string | null;
  accept: PlannedAccept[];
  /** Disputes in the cluster a person must decide one by one, with the reason. */
  review: { issueKey: string; why: string }[];
  /** Refunds still owed on every dispute in the cluster, including those not offered for accepting. */
  stuck: { issueKey: string; orderId: string | null; amount: Money['amount']; currency: Money['currency']; refundIds: string[] }[];
  voidRefunds: { refundId: string; issueKey: string }[];
  /** Refunds to queue, at most one per order: the queue holds one refund for an order and incident. */
  proactive: AffectedOrder[];
  /**
   * Refunds owed that the queue does not cover: a second one on an order, in another currency, or one on an order
   * with a refund in doubt, or one that can no longer be added to the order's queued refund. Never queued, never cancelled.
   */
  notQueued: AffectedOrder[];
  /** Refunds a credit may have paid already, with the most that may be owed: to be checked, and never queued. */
  toCheck: AffectedOrder[];
  costBug: { summary: string; description: string };
  /** Identify the refund list and the cost figures a person reviewed (F-01). */
  tokens: { refunds: string; bug: string };
}

/** Posted on a dispute whose order has a proactive refund, when that refund is put on hold. */
export const heldRefundNote = (orderId: string, incidentKey: string) =>
  `This customer's queued refund is on hold to prevent a duplicate payment. It was queued for ${orderId} as a proactive refund after ${incidentKey}. If a dispute that is accepted or lost returns the same money, on the charge it refunds or on the other half of a payment taken twice, the refund is no longer owed. Otherwise it still is.`;

/** The stuck refunds accepting this dispute settles, and the ones among them its evidence links to the incident. */
function stuckRefunds(c: PlanCase | undefined, incidentKey: string): { ids: string[]; fromIncident: string[] } {
  if (!c) return { ids: [], fromIncident: [] };
  const ids = c.refundIds ? [...c.refundIds] : coverage(owedRefunds(c.evidence, c.chargeId), c.amount, c.currency).covered.map((r) => r.id);
  const linked = new Set(c.evidence.flatMap((e) => (e.meta?.linkedIncident === incidentKey && e.meta.refundId ? [e.meta.refundId] : [])));
  return { ids, fromIncident: ids.filter((id) => linked.has(id)) };
}

/**
 * Posted on an accepted dispute: exactly what accepting it settled. Keys only, never the incident's title: the
 * person accepting, or anyone who reads the dispute later, may not be allowed to open the incident.
 */
export function acceptNote(incidentKey: string, settled: { orderId: string | null; refundIds: readonly string[]; fromIncident: readonly string[]; queued: boolean }): string {
  const fromIncident = settled.refundIds.filter((id) => settled.fromIncident.includes(id));
  const other = settled.refundIds.filter((id) => !settled.fromIncident.includes(id));
  const queued = settled.queued && settled.orderId !== null;
  const list = (ids: string[]) => `${ids.length === 1 ? 'Refund' : 'Refunds'} ${ids.join(', ')}`;
  return [
    `Accepted with the ${incidentKey} cluster.`,
    ...(fromIncident.length > 0
      ? [`${list(fromIncident)} ${fromIncident.length === 1 ? 'was' : 'were'} recorded but the money never reached the card. Cancelled, so the customer is not paid twice when stuck refunds are replayed.`]
      : []),
    ...(other.length > 0 ? [`${list(other)} ${other.length === 1 ? 'was' : 'were'} still owed on this payment. Cancelled, because accepting the dispute already returns the money.`] : []),
    ...(queued ? [`The proactive refund queued for ${settled.orderId} was cancelled, because accepting the dispute already returns the money.`] : []),
    ...(settled.refundIds.length === 0 && !queued ? ['No refund was owed on this payment.'] : []),
  ].join(' ');
}

/** Posted on a dispute accepted earlier, here or by hand in Jira, or lost, when what it settles is cancelled afterwards. */
export function repairNote(settled: { orderId: string; refundIds: readonly string[]; queued: boolean }, outcomes: readonly ('accepted' | 'lost')[]): string {
  const what = [
    ...(settled.refundIds.length > 0 ? [`${settled.refundIds.length === 1 ? 'Refund' : 'Refunds'} ${settled.refundIds.join(', ')} still owed on this payment`] : []),
    ...(settled.queued ? [`the proactive refund queued for ${settled.orderId}`] : []),
  ].join(' and ');
  const how = outcomes.join(' or ');
  return `This dispute was ${how}, which already returns the money, so Exhibita cancelled this: ${what}.`;
}

/** Posted when a dispute was accepted but the step stopped before it was sure what it cancelled for it. */
export const unsettledNote = (incidentKey: string) =>
  `Accepted with the ${incidentKey} cluster. Exhibita could not confirm that every refund still owed on this payment was cancelled. Check the incident on the Exhibita page, which offers to cancel any that are left.`;

/**
 * One refund per order for the queue, in the order given, and the rest. An order with a refund that may have been
 * paid already is left to a person whole: what it has in the queue may not cover what is owed now. So is what can
 * no longer be added to the order's queued refund, but not that refund itself. A second refund of a payment taken twice is
 * in doubt by itself: the one that comes first is owed either way.
 */
export function onePerOrder(orders: readonly AffectedOrder[]): { queue: AffectedOrder[]; rest: AffectedOrder[] } {
  const seen = new Set(orders.filter((o) => o.unclear && o.otherHalf !== 'owed').map((o) => o.orderId));
  const queue: AffectedOrder[] = [];
  const rest: AffectedOrder[] = [];
  for (const o of orders.filter((x) => !x.unclear)) {
    const byHand = o.decided || seen.has(o.orderId);
    (byHand ? rest : queue).push(o);
    if (!byHand) seen.add(o.orderId);
  }
  return { queue, rest };
}

/** What queueing these refunds means, as the confirmation and the tracking work item both say it: one refund per order. */
export interface QueueFigures {
  refunds: number;
  customers: number;
  total: string;
}
export const queueFigures = (orders: readonly AffectedOrder[]): QueueFigures => ({
  refunds: orders.length,
  customers: new Set(orders.map((o) => o.customer)).size,
  total: formatMoney(totalsByCurrency(orders)),
});

/** What the customers who have not disputed are owed: the sure part, and the most of what must be checked first. */
export function owedText({ proactiveRefundTotals: sure, unclearRefundTotals: unclear = [] }: Pick<BlastRadius, 'proactiveRefundTotals' | 'unclearRefundTotals'>): string {
  if (unclear.length === 0) return formatMoney(sure);
  return `${sure.length > 0 ? `${formatMoney(sure)}, and ` : ''}up to ${formatMoney(unclear)} to be checked`;
}

/**
 * Identifies what correcting the queue would do: the queued refunds to hold or lower, and the replaced refunds to
 * cancel. A confirmation covers exactly these, and what is left of them after each call.
 */
export const correctionsToken = (fixes: readonly (QueueFix & { orderId: string })[], replaced: readonly string[]): string =>
  fingerprint([fixes.map((f) => [f.orderId, f.fix, f.row.amount, f.row.currency, f.owed, ...[...f.issueKeys].sort()].join()).sort(), [...replaced].sort()]);

export function planClusterActions(
  cluster: Cluster,
  cases: readonly PlanCase[],
  blast: BlastRadius,
): ClusterPlan {
  const byKey = new Map(cases.map((c) => [c.issueKey, c]));
  const stuckOn = (issueKey: string) => stuckRefunds(byKey.get(issueKey), cluster.incidentKey);
  const blockedBy = (issueKey: string) => {
    const c = byKey.get(issueKey);
    return c ? c.blocked : 'its evidence could not be loaded';
  };
  const accept: PlannedAccept[] = cluster.disputes.filter((d) => blockedBy(d.issueKey) === null).map((d) => {
    const { ids: refundIds, fromIncident } = stuckOn(d.issueKey);
    const chargeId = byKey.get(d.issueKey)?.chargeId ?? null;
    const queued = byKey.get(d.issueKey)?.hasQueuedRefund === true && d.orderId !== null;
    return {
      issueKey: d.issueKey,
      orderId: d.orderId,
      chargeId,
      token: fingerprint([d.issueKey, d.orderId, chargeId, d.amount, d.currency, [...refundIds].sort(), queued]),
      amount: d.amount,
      currency: d.currency,
      refundIds,
      fromIncident,
      restsOnPair: restsOnPair(byKey.get(d.issueKey)?.evidence ?? []),
      comment: acceptNote(cluster.incidentKey, { orderId: d.orderId, refundIds, fromIncident, queued }),
    };
  });
  const voidRefunds = accept.flatMap((a) => a.refundIds.map((refundId) => ({ refundId, issueKey: a.issueKey })));

  const culprit = cluster.deployKey ?? cluster.incidentKey;
  const owed = [...blast.notYetDisputed, ...blast.owedAfterWin];
  const { queue, rest } = onePerOrder(owed);
  // Keys only: the bug is read by people who may not be allowed to open the incident or the deploy.
  const description = [
    cluster.deployKey
      ? `${cluster.deployKey} is linked as the cause of ${cluster.incidentKey}.`
      : `No deploy is linked as the cause of ${cluster.incidentKey}; link one to file this against the change that caused it.`,
    '',
    `Cost so far: ${plural(blast.disputesSoFar, 'dispute')}, ${formatMoney(cluster.totals)} disputed, ${formatMoney(blast.disputeCostSoFar)} including dispute fees.`,
    `Still exposed: ${plural(blast.customersNotYetDisputed, 'customer has', 'customers have')} not disputed yet, owed ${owedText(blast)}${blast.unclearRefundTotals?.length ? '' : ' in refunds'}.`,
    `Analyst time: about ${plural(blast.analystHoursSavedByBulkAccept, 'hour')} of manual dispute work.`,
    '',
    'Causation comes from explicit links (incident impact records and Jira links), not from timing.',
  ].join('\n');

  const costBug = { summary: `${culprit} has cost ${formatMoney(blast.disputeCostSoFar)} in disputes so far`, description };
  return {
    incidentKey: cluster.incidentKey,
    deployKey: cluster.deployKey,
    accept,
    review: cluster.disputes.flatMap((d) => {
      const why = blockedBy(d.issueKey);
      return why === null ? [] : [{ issueKey: d.issueKey, why }];
    }),
    stuck: cluster.disputes.map((d) => ({ issueKey: d.issueKey, orderId: d.orderId, amount: d.amount, currency: d.currency, refundIds: stuckOn(d.issueKey).ids })),
    voidRefunds,
    proactive: queue,
    notQueued: rest,
    toCheck: owed.filter((o) => o.unclear),
    costBug,
    tokens: {
      refunds: fingerprint([...queue, ...rest].map((o) => [o.orderId, o.amount, o.currency]).sort()),
      bug: fingerprint(costBug),
    },
  };
}
