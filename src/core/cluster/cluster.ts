// One incident, many disputes. Groups disputes by an explicit link to the incident behind them and
// measures the blast radius: who else was affected but hasn't disputed yet, and what it has cost.
// Clustering uses links only, never timing (AGENTS.md invariant 7), and only while the harm is still
// there: a dropped refund that was later paid and settled leaves the cluster (review B5).
// Money in different currencies is never added together (review B12).

import type { OtherHalf } from '../account';
import { saysOwed } from '../collect/owed';
import { formatAmount } from '../money';
import type { Currency, EvidenceItem, MinorUnits } from '../types';

export interface DisputeCase {
  issueKey: string;
  /** The disputed order. The blast radius de-duplicates by order, not by customer (review B12). */
  orderId: string | null;
  customer: string | null;
  amount: MinorUnits;
  currency: Currency;
  evidence: readonly EvidenceItem[];
}

export interface Money {
  currency: Currency;
  amount: MinorUnits;
}

export interface Cluster {
  incidentKey: string;
  deployKey: string | null;
  disputes: { issueKey: string; orderId: string | null; customer: string | null; amount: MinorUnits; currency: Currency }[];
  /** Disputed amounts, one total per currency, sorted by currency code. */
  totals: Money[];
}

/** Whether an exhibit carrying an incident link still shows harm from it. */
const stillHarmed = (e: EvidenceItem): boolean => (e.type === 'refund' || e.type === 'processor-refund' ? saysOwed(e) : true);

/** The incidents a dispute is explicitly linked to, with any deploy named on the same link. */
export function linksOf(c: Pick<DisputeCase, 'evidence'>): Map<string, string | null> {
  const links = new Map<string, string | null>();
  for (const e of c.evidence) {
    if (e.type === 'incident' && e.state.startsWith('caused-')) {
      // By the key the impact and queue tables hold, whatever key the work item has now.
      const key = e.meta?.recordedIncident ?? e.source.key;
      links.set(key, links.get(key) ?? e.meta?.linkedDeploy ?? null);
    }
    if (e.meta?.linkedIncident && stillHarmed(e)) {
      links.set(e.meta.linkedIncident, links.get(e.meta.linkedIncident) ?? e.meta.linkedDeploy ?? null);
    }
  }
  return links;
}

/** The incidents on record for a dispute that could not be read when its evidence was collected, so nobody knows what they did (D-56). */
export const unknownLinks = (c: Pick<DisputeCase, 'evidence'>): string[] =>
  c.evidence.filter((e) => e.type === 'incident' && e.state === 'linked-effect-unknown').map((e) => e.meta?.recordedIncident ?? e.source.key);

/** Every incident on record for a dispute. */
const onRecord = (c: Pick<DisputeCase, 'evidence'>): Set<string> => new Set([...linksOf(c).keys(), ...unknownLinks(c)]);

/**
 * The disputes that share an incident on record with this one, where no card shows both because the incident's work
 * item cannot be read. "Not linked" would not be true of them, and nor would a cause. `shown`: the incidents whose
 * card has this dispute, by their recorded keys.
 */
export function sharedUnread(cases: readonly Pick<DisputeCase, 'issueKey' | 'evidence'>[], issueKey: string, shown: ReadonlySet<string>): string[] {
  const asked = cases.find((c) => c.issueKey === issueKey);
  const links = asked ? [...onRecord(asked)].filter((incidentKey) => !shown.has(incidentKey)) : [];
  return cases.filter((c) => c !== asked && links.some((incidentKey) => onRecord(c).has(incidentKey))).map((c) => c.issueKey);
}

/**
 * The incident this dispute's evidence names as its cause, or null. A repaired incident is not a cause (F-19):
 * its refund was paid and reached the card, so only an incident still showing harm counts. The incident's own
 * record comes first, then a refund or processor record that still shows money owed because of it. One whose work
 * item cannot be read any more is named as the cause of nothing (D-52).
 */
export function causingIncident(evidence: readonly EvidenceItem[]): string | null {
  const direct = evidence.find((e) => e.type === 'incident' && e.state.startsWith('caused-'));
  if (direct) return direct.source.key;
  for (const key of linksOf({ evidence }).keys()) {
    const own = evidence.find((e) => e.type === 'incident' && (e.meta?.recordedIncident ?? e.source.key) === key);
    if (own?.state !== 'linked-effect-unknown') return own?.source.key ?? key;
  }
  return null;
}

/** One total per currency, sorted by currency code. */
export function totalsByCurrency(items: readonly { amount: MinorUnits; currency: Currency }[]): Money[] {
  const sums = new Map<string, number>();
  for (const x of items) sums.set(x.currency, (sums.get(x.currency) ?? 0) + x.amount);
  return [...sums.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, amount]) => ({ currency, amount: amount as MinorUnits }));
}

export function formatMoney(money: Money | readonly Money[]): string {
  const list = Array.isArray(money) ? money : [money as Money];
  if (list.length === 0) return 'nothing';
  return list.map((m) => formatAmount(m.amount, m.currency)).join(' + ');
}

/** `keep`: incidents with refunds still to settle, which stay listed however few disputes are left on them. */
export function clusterDisputes(cases: readonly DisputeCase[], options: { minSize?: number; keep?: ReadonlySet<string> } = {}): Cluster[] {
  const minSize = options.minSize ?? 2;
  const byIncident = new Map<string, { deployKey: string | null; cases: DisputeCase[] }>();
  // In dispute order, so the deploy named for a cluster does not depend on the order the disputes arrived in.
  const ordered = [...cases].sort((a, b) => a.issueKey.localeCompare(b.issueKey, 'en', { numeric: true }));
  for (const c of ordered) {
    for (const [incidentKey, deployKey] of linksOf(c)) {
      const entry = byIncident.get(incidentKey) ?? { deployKey: null, cases: [] };
      entry.deployKey ??= deployKey;
      entry.cases.push(c);
      byIncident.set(incidentKey, entry);
    }
  }

  for (const incidentKey of options.keep ?? []) if (!byIncident.has(incidentKey)) byIncident.set(incidentKey, { deployKey: null, cases: [] });

  const clusters: Cluster[] = [];
  for (const [incidentKey, { deployKey, cases: members }] of byIncident) {
    if (members.length < minSize && !options.keep?.has(incidentKey)) continue;
    const sorted = [...members].sort((a, b) => a.issueKey.localeCompare(b.issueKey, 'en', { numeric: true }));
    clusters.push({
      incidentKey,
      deployKey,
      disputes: sorted.map((c) => ({ issueKey: c.issueKey, orderId: c.orderId, customer: c.customer, amount: c.amount, currency: c.currency })),
      totals: totalsByCurrency(sorted),
    });
  }
  return largestFirst(clusters, (c) => c);
}

/**
 * Largest first: by money when every cluster is in the same single currency, otherwise by the number of disputes.
 * Decided once for the whole list: deciding it per pair is not a consistent order, so the result would change with
 * the order the disputes arrived in. Money in different currencies is never compared. `seen` gives what the reader
 * may see of each, because the place of a card would otherwise tell of a dispute they cannot.
 */
export function largestFirst<T>(items: readonly T[], seen: (item: T) => { incidentKey: string; disputes: readonly { amount: number; currency: string }[] }): T[] {
  const sized = items.map((item) => {
    const { incidentKey, disputes } = seen(item);
    return { item, incidentKey, count: disputes.length, total: disputes.reduce((sum, d) => sum + d.amount, 0), currencies: disputes.map((d) => d.currency) };
  });
  const comparable = new Set(sized.flatMap((c) => c.currencies)).size === 1;
  return sized
    .sort((a, b) => (comparable ? b.total - a.total : 0) || b.count - a.count || (a.incidentKey < b.incidentKey ? -1 : a.incidentKey > b.incidentKey ? 1 : 0))
    .map((c) => c.item);
}

export interface AffectedOrder {
  orderId: string;
  customer: string;
  amount: MinorUnits;
  currency: Currency;
  /** The stuck refunds a proactive refund replaces. */
  refundIds?: string[];
  /** A credit may have paid this one already, or another refund on its charge. Never queued: a person looks first. */
  unclear?: boolean;
  /** In doubt because of the other half of a payment taken twice (core/account). */
  otherHalf?: OtherHalf;
  /**
   * The order has a queued refund from this incident that nothing can be added to, for example because it is on hold,
   * was released or cancelled, or may have been paid in part. This is what it does not cover, which a person pays.
   */
  decided?: boolean;
}

export interface BlastRadiusOptions {
  /** What the processor charges per dispute, per your agreement. */
  disputeFee: MinorUnits;
  /** Currency of the dispute fee. Default: USD. */
  feeCurrency?: Currency;
  /** Analyst time to work one dispute by hand; an assumption the admin can change. */
  analystMinutesPerDispute: number;
  /**
   * Orders disputed anywhere, not only in this cluster. A dispute whose evidence could not be loaded is
   * missing from the cluster, and its customer must not be refunded proactively as well.
   */
  disputedOrders?: ReadonlySet<string>;
  /** The ones among them with a dispute that is not won, so it returned the money or still may. Left out: all of them. */
  unsettledOrders?: ReadonlySet<string>;
}

export interface BlastRadius {
  incidentKey: string;
  deployKey: string | null;
  disputesSoFar: number;
  /** Disputed amounts plus a fee per dispute, one total per currency. */
  disputeCostSoFar: Money[];
  /** Affected orders that have not been disputed. */
  notYetDisputed: AffectedOrder[];
  /** Affected orders whose every dispute was won: not in the count above, and still owed their refund. */
  owedAfterWin: AffectedOrder[];
  customersNotYetDisputed: number;
  /** What refunding every not-yet-disputed order now would cost, one total per currency. */
  proactiveRefundTotals: Money[];
  /** The most that may still be owed on the refunds a credit may have paid already, which the totals above leave out. */
  unclearRefundTotals?: Money[];
  analystHoursSavedByBulkAccept: number;
}

export function blastRadius(cluster: Cluster, affected: readonly AffectedOrder[], options: BlastRadiusOptions): BlastRadius {
  const disputedOrders = new Set(cluster.disputes.map((d) => d.orderId).filter((o): o is string => o !== null));
  const disputed = (o: AffectedOrder) => disputedOrders.has(o.orderId) || options.disputedOrders?.has(o.orderId) === true;
  const notYetDisputed = affected.filter((o) => !disputed(o));
  const unsettled = options.unsettledOrders;
  const fees = { currency: options.feeCurrency ?? 'USD', amount: (cluster.disputes.length * options.disputeFee) as MinorUnits };
  return {
    incidentKey: cluster.incidentKey,
    deployKey: cluster.deployKey,
    disputesSoFar: cluster.disputes.length,
    disputeCostSoFar: totalsByCurrency([...cluster.disputes, fees]),
    notYetDisputed,
    owedAfterWin: unsettled ? affected.filter((o) => disputed(o) && !unsettled.has(o.orderId)) : [],
    customersNotYetDisputed: new Set(notYetDisputed.map((o) => o.customer)).size,
    proactiveRefundTotals: totalsByCurrency(notYetDisputed.filter((o) => !o.unclear)),
    unclearRefundTotals: totalsByCurrency(notYetDisputed.filter((o) => o.unclear)),
    analystHoursSavedByBulkAccept: Math.round(((cluster.disputes.length * options.analystMinutesPerDispute) / 60) * 10) / 10,
  };
}
