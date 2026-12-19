// What the tests about money share: the Incidents page as a person uses it, and random numbers that repeat.
// Import after the vi.mock calls for @forge/*, as for support/forge.

import { BY_PERSON, itemsOf, leftUnpaid, partlySettled, settleAccount } from '../../src/core/account';
import { INCIDENT_PROPERTY } from '../../src/lib/collect-input';
import { accountNow } from '../../src/lib/systemic';
import { systemicHandler } from '../../src/resolvers/systemic';
import { intake, newDispute, world } from './demo-site';
import { addIssue, invoke, issues, runSql } from './forge';

interface Line { orderId: string; amount: string; why?: string; unsure?: true; otherHalf?: true | 'owed'; credit?: true }
export interface Card {
  cluster: { incidentKey: string };
  plan: { accept: { issueKey: string; token: string }[] };
  tokens: { refunds: string; held: string };
  byHand: { orderId: string; amount: string; why: string; release: string | null; most?: string; token: string }[];
  repairs: string[];
  openToAccept: number;
  pendingRepairs: number;
  refundsToCancel: number;
  notQueued: Line[];
  cancelledUnpaid: Line[];
  toQueue: { refunds: number };
  queueFixes: Record<string, number>;
  untold: number;
  unfinished: number;
}

/** mulberry32: small, fast and the same on every machine. */
export const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** A press or a page load. An error the person would see is thrown. */
export const call = async <T>(fn: string, payload: unknown = {}): Promise<T> => {
  const r = (await invoke(systemicHandler, fn, payload)) as { __exhibitaError?: string } | null;
  if (r?.__exhibitaError) throw new Error(r.__exhibitaError);
  return r as T;
};
export const cards = async () => (await call<{ clusters: Card[] }>('getView')).clusters;
export const cardOf = async (incidentKey: string) => (await cards()).find((c) => c.cluster.incidentKey === incidentKey);
export const cents = (amount: string) => Math.round(Number(amount.replace(/[^0-9.]/g, '')) * 100);

/** Another incident that dropped refunds, named by the disputes on these orders so that it has a card. */
export async function secondIncident(orders: readonly string[]): Promise<string> {
  const { key, properties } = addIssue('INC', { summary: 'A second refund incident' });
  properties[INCIDENT_PROPERTY] = structuredClone(issues.get('INC-1')!.properties[INCIDENT_PROPERTY]);
  for (const o of orders) {
    runSql('UPDATE incident_impacts SET incident_key = ? WHERE refund_id = ?', key, world.refunds.find((r) => r.orderId === o)!.id);
    await intake(newDispute(o));
  }
  return key;
}

/** What a story knows about one payment: its charge, or both halves of one taken twice, and what is owed there by its own count. */
export interface Owed {
  charges: string[];
  /** They differ where the records do not show what a dispute returned. */
  least: number;
  most: number;
  /** What open disputes may still return: that much of what nothing will pay is named only once they end. */
  open: number;
}

/**
 * The one rule about money, on one order: for each charge, what is owed is what can be paid, what is on hold and what is
 * named for a person, no more and no less. Where the records leave it in doubt, what is certain is no more than the most
 * that is owed, and everything together no less than the least. What the ended disputes returned and nobody has pressed a
 * button for yet is taken off first, as the next press does. What a person gave up stays given up.
 */
export async function accounted(orderId: string, owed: readonly Owed[]): Promise<string[]> {
  const stored = await accountNow(orderId);
  const account = { ...stored, rows: stored.rows.map((r) => ({ ...r, status: 'held' as const })) };
  const settling = settleAccount(account);
  const otherHalf = new Set([...account.refunds.filter((r) => r.otherHalf).map((r) => `refund:${r.id}`), ...account.rows.filter((r) => r.otherHalf).map((r) => `queue:${r.incidentKey}:${orderId}`)]);
  // What the other half of a payment puts in doubt uses up nothing of a dispute: it is not certain either way.
  const inPart = [...partlySettled(account, settling)].flatMap(([item, paid]) => (otherHalf.has(item) ? [] : paid));
  const after = { ...account, settled: [...account.settled, ...settling.spent, ...inPart] };
  const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
  const lines = [
    ...itemsOf(after).map((i) => ({ chargeId: i.chargeId, sure: i.chargeId === null || otherHalf.has(i.item) ? 0 : i.need, most: i.most, what: i.item })),
    ...leftUnpaid(after, stored.dropped).map((u) => ({ chargeId: u.chargeId, sure: u.unsure ? 0 : u.amount, most: u.amount, what: `${u.item} ${u.why}` })),
    ...after.settled.filter((s) => s.by === BY_PERSON).flatMap((s) => (s.on ?? [{ chargeId: after.balances.find((b) => b.items.has(s.item))?.chargeId ?? null, amount: s.amount }]).map((o) => ({ chargeId: o.chargeId, sure: 0, most: o.amount, what: `${s.item} given up` }))),
  ];
  return owed.flatMap(({ charges, least, most, open }) => {
    const here = lines.filter((l) => l.chargeId === null || charges.includes(l.chargeId));
    const told = `on ${charges.join(' and ')}: ${JSON.stringify(here.filter((l) => l.most > 0))}`;
    return [
      ...(sum(here.map((l) => l.sure)) > most ? [`more than the ${most} owed is counted ${told}`] : []),
      ...(sum(here.map((l) => l.most)) < least - open ? [`of the ${least} owed (${open} still disputed) not all is counted ${told}`] : []),
    ];
  });
}
