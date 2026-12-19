// The systemic view (M3): disputes grouped under the incident behind them, the blast radius, and the
// three confirmed actions. Decisions come from src/core (clusterDisputes, blastRadius,
// planClusterActions); this file only reads the inputs and carries out a confirmed plan (D-06).

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { BY_PROCESSOR, cancelledByPerson, leftAfterDisputes, leftUnpaid, offerAccept, partsOf, queueFixes, releaseItem, roomOn, rowItem, settleAccount, refundItem, returned, totalItem, withinLeft, type AccountDispute, type AccountRow, type DisputeOutcome, type LeftOpen, type OrderAccount, type OtherHalf, type QueueFix, type Settlement, type Unpaid } from '../core/account';
import { blastRadius, clusterDisputes, linksOf, sharedUnread, unknownLinks, type AffectedOrder, type BlastRadius, type Cluster } from '../core/cluster/cluster';
import { acceptNote, bulkAcceptBlock, correctionsToken, formatMoney, heldRefundNote, offerEachPairOnce, owedText, planClusterActions, queueFigures, repairNote, unsettledNote, type ClusterPlan, type PlanCase, type PlannedAccept, type QueueFigures } from '../core/cluster/plan';
import { byCount, plural, wasOrWere } from '../core/cluster/words';
import { fingerprint } from '../core/fingerprint';
import { whyWeLose, type LossInsight } from '../core/insights';
import { byHandNote, decideHeld, heldCounts, heldToken, LEFT_OPEN, settledNote, inDoubtBecause, type HeldCounts, type HeldDecision, type HeldRefund } from '../core/held';
import { chargeOfRefund, owedRefunds } from '../core/collect/owed';
import { paysExtraCharge, restsOnPair, whyExtraNotOwed } from '../core/collect/pairs';
import { chunks, mapPool } from '../core/pool';
import { isRetryable } from '../core/rate-retry';
import { hiddenBehind, knownTo } from '../core/shown';
import { collectionComplete, type DisputeRecord } from '../core/record';
import { isAcceptedStatus, isLostStatus, isSubmittedStatus, isWonStatus } from '../core/setup/workflow';
import { chooseWorkType, type WorkTypeOption } from '../core/intake/issue-type';
import { adfToText } from '../core/sources/adf';
import { toSqlTime } from '../core/sources/codec';
import { VOID_REASON } from '../core/sources/types';
import { minor } from '../core/types';
import { causesOf, getSources, INCIDENT_PROPERTY } from './collect-input';
import { getConfig } from './config';
import { onlyTheirOwn } from './dispute-item';
import { evaluateRecord } from './evaluate-issue';
import { bulkFetch, fetchIssues, findIssueByLabel, getIssue, JiraError, type IssueInfo } from './jira';
import { addComment, adfParagraphs, createIssuesBulk } from './jira-setup';
import { NotAllowedError } from './permissions';
import { NO_SUCH_KEY, readStoredRecords } from './records';
import { audit, execSql } from './sql';
import {
  affectedOrdersAll,
  cancelReplaced,
  cancelQueueRow,
  canJoin,
  chargeFacts,
  chargesLike,
  chargesLikeAll,
  claimAction,
  clearUntold,
  cancelledOwingOrders,
  fillDisputeOrders,
  getOutcomes,
  holdDisputedRefunds,
  holdQueueRow,
  incidentsNaming,
  incidentsOnOrders,
  ledgerRows,
  markMissing,
  moveClaims,
  newOwner,
  orderAccounts,
  parseMarker,
  queuedRefundCounts,
  queuedRefundCountsAll,
  queuedRefundsAll,
  ordersInQueue,
  queuedOrders,
  queueProactiveRefunds,
  recordSettlements,
  releaseAction,
  releaseQueueRow,
  setQueuedAmount,
  settledRefundIds,
  unfinishedReplacements,
  untoldChanges,
  untoldSettlement,
  type UntoldChange,
  voidRefunds,
  type DisputesOn,
  type StoredAccount,
  type Unfinished,
} from './store';

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };
/** Per your processor agreement; shown as an assumption on the page. */
export const DISPUTE_FEE_MINOR = 1500;
export const ANALYST_MINUTES_PER_DISPUTE = 25;
/** Disputes looked at, or refunds settled or put right, in one call, so each stays inside the time limit. The page calls again. */
const ACCEPT_BATCH = 6;
const REFUND_BATCH = 6;
/** How long a work item Jira did not find is left out of the single reads. It is still in every bulk read. */
const ASK_AGAIN_MS = 7 * 86_400_000;
/** Disputes judged at once, and single work items read at once when a bulk read left them out. */
const RECORD_READS = 40;
const SINGLE_READS = 8;
/** Ledger rows whose work item is looked up singly in one call. After many were deleted, each call would run out of time otherwise. */
const SINGLE_LOOKUPS = 100;
/** Keys in one read of app storage, the most Forge takes, and such reads in flight at once. */
const ACTION_KEYS = 25;
const ACTION_READS = 10;
/** Notes posted at once, each on a different work item. */
const NOTES = 4;

/** An attempt to create a work item. Removal reads the incident's key from it, as nothing else says it once the incident is deleted. */
interface Intent {
  at: string;
  incidentKey: string;
}

/** What has been done to a cluster, so each action runs once and the page can show it. */
interface ClusterActions {
  accepted?: { at: string; by: string; count: number };
  refundsQueued?: { at: string; by: string; count: number; trackingKey: string | null };
  /** `unlinked`: work items Jira has not linked to it yet. Saved before linking, so a run that stops still shows them. One filed by an earlier version has no id. */
  costBug?: { at: string; by: string; key: string; id?: string; unlinked?: string[] };
  /** The tracking work item, saved as soon as it exists, so a retry after a later failure reuses it. Its id is in the same record. */
  refundsTracking?: string;
  refundsTrackingId?: string;
  /** Work items Jira has not linked to the tracking work item yet. */
  refundsUnlinked?: string[];
  /** Written before the tracking work item or the cost bug is created, so a retry knows an attempt may have made one. */
  refundsIntent?: Intent;
  costBugIntent?: Intent;
}

/** One call at a time per key, claimed atomically in SQL; a crashed call's claim expires. Tries again this many times if it is taken. */
const CLAIM_STALE_MS = 90_000;
async function withLock<T>(key: string, tries: number, fn: () => Promise<T>): Promise<T> {
  const owner = newOwner();
  let won = false;
  try {
    for (let n = 0; n < tries && !won; n += 1) {
      if (n > 0) await new Promise((done) => setTimeout(done, LOCK_WAIT_MS));
      won = await claimAction(key, CLAIM_STALE_MS, owner);
    }
  } catch (error) {
    // The claim may have been made with its answer lost. Give up this owner's claim at once, so the retry is
    // not told "already being done" for the next 90 seconds by a call that never started.
    await releaseAction(key, owner).catch(() => undefined);
    throw error;
  }
  if (!won) throw new Error('This is already being done, perhaps by someone else. Reload the page in a minute to see the result.');
  try {
    return await fn();
  } finally {
    await releaseAction(key, owner).catch(() => undefined);
  }
}

/**
 * Accepting, queueing and settling all change the same orders' accounts, and one order can belong to several
 * incidents, so they share one lock whatever the incident. Everything they act on is read again inside it.
 * Each call is short, so a second one waits a moment before giving up.
 */
const LOCK_WAIT_MS = 250;
const withMoneyLock = <T>(fn: () => Promise<T>): Promise<T> => withLock('cluster:money', 16, fn);

/**
 * Keyed by the incident's issue id, not its key: a rebuilt demo can reuse the key INC-1 for a new issue,
 * and its cluster must not inherit the old one's actions (found live, 27 Nov).
 */
const actionsKey = (incidentId: string) => `cluster:${incidentId}`;
const ACTION_NAMES = ['accepted', 'refundsQueued', 'costBug', 'refundsTracking', 'refundsUnlinked', 'refundsIntent', 'costBugIntent'] as const satisfies readonly (keyof ClusterActions)[];

/**
 * Each action has its own record, so two different actions finishing at once cannot overwrite each other
 * (F-16). The shared record written before that change is still read. Every record has the same shape, which
 * is what the account id report in lib/privacy scans for.
 */
async function readActionsAll(incidentIds: readonly string[]): Promise<Map<string, ClusterActions>> {
  const keysOf = (incidentId: string) => [actionsKey(incidentId), ...ACTION_NAMES.map((n) => `${actionsKey(incidentId)}:${n}`)];
  const stored = new Map<string, ClusterActions>();
  await mapPool(chunks([...new Set(incidentIds)].flatMap(keysOf), ACTION_KEYS), ACTION_READS, async (keys) => {
    const { successfulKeys, failedKeys } = await kvs.batchGet<ClusterActions>(keys.map((key) => ({ key })));
    for (const { key, value } of successfulKeys) stored.set(key, value);
    // An action that could not be read is an error, never one that was not done: it would be offered again.
    const failed = failedKeys.find((f) => !NO_SUCH_KEY.has(f.error.code));
    if (failed) throw new Error(`Could not read what was done to an incident from storage (${failed.key}, ${failed.error.code}): ${failed.error.message}`);
  });
  return new Map(incidentIds.map((id) => [id, Object.assign({}, ...keysOf(id).map((key) => stored.get(key) ?? {})) as ClusterActions]));
}
const readActions = async (incidentId: string): Promise<ClusterActions> => (await readActionsAll([incidentId])).get(incidentId)!;

const saveAction = <K extends (typeof ACTION_NAMES)[number]>(incidentId: string, name: K, value: ClusterActions[K], more: Pick<ClusterActions, 'refundsTrackingId'> = {}) =>
  kvs.set(`${actionsKey(incidentId)}:${name}`, { [name]: value, ...more });

/** One dispute in the ledger, with its work item and stored record as they are now. */
interface LedgerDispute {
  externalId: string;
  /** The ledger's text: a key, perhaps an old one, or a pending marker. */
  ledgerKey: string;
  ledgerOrder: string | null;
  ledgerChargeOrder: string | null;
  /** Since when Jira has not found its work item, or null. */
  missingSince: string | null;
  /** Jira was asked for this one on its own just now, and its work item is not there. */
  gone: boolean;
  info: IssueInfo | null;
  record: DisputeRecord | null;
  /** The order its charge is for: the money it returns. */
  orderId: string | null;
  /** A different order named in the dispute itself. Its refunds must wait for this dispute as well. */
  alsoNames: string | null;
}

type LedgerRow = Awaited<ReturnType<typeof ledgerRows>>[number];

/**
 * Find each ledger row's work item and record. A work item that moved, or whose project was renamed, answers
 * under its new key; the dispute id in its record says which row it is for. A key can also lead to another work item
 * once the dispute's own is deleted (D-52): then the row has no work item. One still missing is asked for by
 * its old key, so only a work item that is really gone counts as gone; one already found to be gone is asked for
 * that way again only after a while. Only so many are asked for singly in one call, the ones never found to be gone
 * first. The rest have no work item in this answer and count as unknown, so a person decides, as for one that is gone.
 * Nothing is written here: the page and the agent can reach this, and they may only read (D-06). saveFound writes,
 * from confirmed actions, so each of those leaves fewer to ask about.
 */
async function loadDisputes(rows: readonly LedgerRow[]): Promise<LedgerDispute[]> {
  const withKey = rows.filter((r) => !parseMarker(r.issueKey));
  const asked = new Set(withKey.map((r) => r.issueKey));
  const found = withKey.length > 0 ? await fetchIssues([...asked]) : new Map<string, IssueInfo>();
  const records = new Map<string, DisputeRecord | null>();
  const readRecords = async (infos: readonly IssueInfo[]) => {
    for (const [id, record] of await readStoredRecords(infos.map((i) => i.id))) records.set(id, record);
  };
  await readRecords([...found.values()]);
  const named = new Map([...found.values()].map((i) => [records.get(i.id)?.dispute.externalId, i]));
  const leadsTo = new Map<string, IssueInfo>();
  for (const r of withKey) {
    const info = named.get(r.externalId) ?? found.get(r.issueKey);
    if (info) leadsTo.set(r.externalId, info);
  }
  const unfound = withKey.filter((r) => !leadsTo.has(r.externalId) && askSingly(r));
  const toAsk = [...unfound.filter((r) => r.missingSince === null), ...unfound.filter((r) => r.missingSince !== null)].slice(0, SINGLE_LOOKUPS);
  const late = await mapPool(toAsk, SINGLE_READS, async (r) => [r.externalId, await getIssue(r.issueKey)] as const);
  for (const [externalId, info] of late) if (info) leadsTo.set(externalId, info);
  await readRecords(late.flatMap(([, info]) => (info && !records.has(info.id) ? [info] : [])));
  const infos = await onlyTheirOwn(leadsTo, records);
  const gone = new Set(late.flatMap(([externalId]) => (infos.has(externalId) ? [] : [externalId])));

  const recordOf = (r: LedgerRow) => records.get(infos.get(r.externalId)?.id ?? '') ?? null;
  const charges = await chargeFacts(rows.flatMap((r) => recordOf(r)?.dispute.chargeId ?? []));
  return rows.map((r) => {
    const record = recordOf(r);
    const named = r.orderId ?? record?.dispute.orderId ?? null;
    const orderId = charges.get(record?.dispute.chargeId ?? '')?.orderId ?? r.chargeOrderId ?? named;
    return { externalId: r.externalId, ledgerKey: r.issueKey, ledgerOrder: r.orderId, ledgerChargeOrder: r.chargeOrderId, missingSince: r.missingSince, gone: gone.has(r.externalId), info: infos.get(r.externalId) ?? null, record, orderId, alsoNames: named === orderId ? null : named };
  });
}

const askSingly = (r: Pick<LedgerRow, 'missingSince'>) => r.missingSince === null || Date.now() - Date.parse(r.missingSince) > ASK_AGAIN_MS;

/** Keep the ledger's key and orders current, so intake and the next read find them directly, and which work items are gone. */
async function saveFound(disputes: readonly LedgerDispute[]): Promise<void> {
  await markMissing(disputes.filter((d) => d.gone).map((d) => d.externalId), true);
  await markMissing(disputes.filter((d) => d.info && d.missingSince !== null).map((d) => d.externalId), false);
  await moveClaims(disputes.flatMap((d) => (d.info && d.info.key !== d.ledgerKey ? [{ externalId: d.externalId, from: d.ledgerKey, to: d.info.key }] : [])));
  await fillDisputeOrders(disputes.flatMap((d) => (d.orderId !== null && (d.ledgerOrder === null || (d.alsoNames !== null && d.ledgerChargeOrder === null)) ? [{ externalId: d.externalId, orderId: d.alsoNames ?? d.orderId, chargeOrderId: d.alsoNames === null ? null : d.orderId }] : [])));
}

/** How a dispute stands. A closed status that is not won, lost or accepted is unknown, never assumed. */
function outcomeOf(d: LedgerDispute): DisputeOutcome {
  if (!d.info) return parseMarker(d.ledgerKey) ? 'open' : 'unknown';
  if (!d.info.done) return 'open';
  if (isWonStatus(d.info.status)) return 'won';
  if (isAcceptedStatus(d.info.status)) return 'accepted';
  return isLostStatus(d.info.status) ? 'lost' : 'unknown';
}

/** The charges whose refunds this dispute pays back: its own, and those its evidence says are owed through it. */
function chargesPaidBy(record: DisputeRecord | null): string[] {
  const own = record?.dispute.chargeId ?? null;
  if (own === null) return [];
  const evidence = record!.evidence;
  return [...new Set([own, ...owedRefunds(evidence, own).flatMap((r) => r.evidence).flatMap((e) => chargeOfRefund(e, evidence) ?? [])])];
}

type LoadedAccount = OrderAccount & StoredAccount;

/** The whole account of each of these orders: what SQL holds now, and every dispute on it. */
async function loadAccounts(orderIds: readonly string[], disputes: readonly LedgerDispute[]): Promise<Map<string, LoadedAccount>> {
  const on = new Map(orderIds.map((id): [string, AccountDispute[]] => [id, []]));
  for (const d of disputes) {
    const of = { id: d.externalId, issueKey: d.info?.key ?? null };
    const outcome = outcomeOf(d);
    on.get(d.orderId ?? '')?.push({ ...of, outcome, amount: d.record?.dispute.amount ?? null, currency: d.record?.dispute.currency ?? null, charges: chargesPaidBy(d.record) });
    // On the order it only names, it returned no money that Exhibita can count: unless won, a person decides.
    on.get(d.alsoNames ?? '')?.push({ ...of, outcome: outcome === 'open' || outcome === 'won' ? outcome : 'unknown', amount: null, currency: null, charges: [], ...(returned({ outcome }) ? { returnedElsewhere: true as const } : {}) });
  }
  const accounts = new Map<string, LoadedAccount>([...(await orderAccounts(orderIds, on))].map(([id, a]) => [id, { ...a, disputes: on.get(id)! }]));
  addOtherHalves(accounts, disputes);
  return accounts;
}

const disputesIn = (accounts: ReadonlyMap<string, OrderAccount>): DisputesOn => new Map([...accounts].map(([id, a]) => [id, a.disputes]));

/**
 * A dispute that pays back the extra one of a charge taken twice also pays back the other half, where a refund is, or
 * was, owed there: one settled by another dispute is owed again once that one is won. From the records as they are now:
 * the refund may have been agreed after the evidence was collected, and that of a dispute naming another order is about
 * that order.
 */
function addOtherHalves(accounts: ReadonlyMap<string, LoadedAccount>, disputes: readonly LedgerDispute[]): void {
  for (const d of disputes) {
    const account = accounts.get(d.orderId ?? '');
    const own = d.record?.dispute.chargeId ?? null;
    if (!account || own === null) continue;
    const settledOn = account.balances.filter((b) => account.settled.some((s) => b.items.has(s.item)));
    const owedOn = new Set([...account.refunds, ...account.rows.flatMap(partsOf), ...account.dropped, ...settledOn].map((x) => x.chargeId));
    const halves = account.balances.filter((b) => owedOn.has(b.chargeId) && b.twins?.ids.includes(own) && paysExtraCharge(d.record!.dispute, d.record!.evidence, b.twins.takenTwice)).map((b) => b.chargeId);
    if (halves.length === 0) continue;
    const dispute = account.disputes.find((x) => x.id === d.externalId)!;
    dispute.charges = [...new Set([...dispute.charges, ...halves])];
  }
}

const ordersOf = (disputes: readonly LedgerDispute[]) => disputes.flatMap((d) => [d.orderId, d.alsoNames]).filter((o): o is string => o !== null);

/** What accepting this dispute would settle, or, once accepted or lost, what it still has to settle. */
function settlesFor(account: OrderAccount, d: AccountDispute): { blocked: string | null; items: string[] } {
  if (d.outcome === 'open') {
    const offer = offerAccept(account, d.id);
    return { blocked: offer.blocked, items: offer.settles };
  }
  if (!returned(d)) return { blocked: null, items: [] };
  const settling = settleAccount(account);
  return { blocked: null, items: itemsSettledBy(account, settling, new Set([d.id])) };
}

/** The items these disputes pay for, in full or in part, that are still to be cancelled. */
const itemsSettledBy = (account: OrderAccount, settling: ReturnType<typeof settleAccount>, ids: ReadonlySet<string>): string[] => [
  ...new Set([
    ...settling.unfinished.filter((item) => account.settled.some((s) => s.item === item && s.by !== null && ids.has(s.by))),
    ...settling.spent.filter((s) => s.by !== null && ids.has(s.by)).map((s) => s.item),
  ]),
];

const refundsIn = (account: OrderAccount, items: readonly string[]) => account.refunds.map((r) => r.id).filter((id) => items.includes(refundItem(id)));
/** The queued refunds that what this dispute returned settles. */
const settledRows = (account: OrderAccount, issueKey: string) => rowsIn(account, settlesFor(account, account.disputes.find((d) => d.issueKey === issueKey)!).items);
/** Whose a cancelled refund is: the incident that queued it, or the refund itself, which the impact records name. */
function namedIn(account: LoadedAccount, item: string): { incidentKey: string | null; refundId: string | null } {
  const queued = /^queue:(.+)$/.exec(item)?.[1];
  if (queued) return { incidentKey: queued.slice(0, -(account.orderId.length + 1)), refundId: null };
  const refundId = item.replace(/^refund:/, '');
  return { incidentKey: account.dropped.find((d) => d.id === refundId)?.incidentKey ?? null, refundId };
}
const rowsIn = (account: OrderAccount, items: readonly string[]) => account.rows.filter((r) => items.includes(rowItem(r.incidentKey, account.orderId)));

/** The stored evidence says refunds are owed through this dispute that the records no longer show as owed on its charge. */
function evidenceBehind(account: OrderAccount | undefined, record: DisputeRecord, charges: readonly string[]): string | null {
  const chargeOf = (id: string) => account?.balances?.find((b) => b.items.has(refundItem(id)))?.chargeId ?? null;
  const owed = new Set([...(account?.refunds ?? []), ...(account?.rows ?? []).flatMap((r) => r.refundIds.map((id) => ({ id, chargeId: chargeOf(id) })))].filter((r) => r.chargeId === null || charges.includes(r.chargeId)).map((r) => r.id));
  const gone = owedRefunds(record.evidence, record.dispute.chargeId).map((r) => r.id).filter((id) => !owed.has(id));
  return gone.length > 0 ? `its evidence rests on ${gone.join(', ')}, which the records no longer show as owed on its charge. Collect the evidence again` : null;
}

/** Every dispute in the ledger with its stored (authoritative) evidence. Issue properties are never read. */
async function loadCases(disputes: readonly LedgerDispute[], accounts: ReadonlyMap<string, OrderAccount>): Promise<PlanCase[]> {
  const config = await getConfig();
  const cases = await mapPool(disputes, RECORD_READS, async (d): Promise<PlanCase | null> => {
    if (!d.info || !d.record) return null;
    const { dispute, evidence } = d.record;
    const { evaluation, verdict } = await evaluateRecord(d.record, config);
    const account = accounts.get(d.orderId ?? '');
    const mine = account?.disputes.find((x) => x.id === d.externalId);
    const settles = account && mine ? settlesFor(account, mine) : { blocked: null, items: [] };
    return {
      issueKey: d.info.key,
      orderId: d.orderId,
      customer: dispute.customer,
      amount: dispute.amount,
      currency: dispute.currency,
      evidence,
      chargeId: dispute.chargeId,
      blocked: bulkAcceptBlock(evaluation, verdict) ?? (d.alsoNames !== null ? 'the order it names is not the one its charge is for' : ((outcomeOf(d) === 'open' ? evidenceBehind(account, d.record, mine?.charges ?? chargesPaidBy(d.record)) : null) ?? settles.blocked)),
      hasQueuedRefund: account !== undefined && rowsIn(account, settles.items).length > 0,
      refundIds: account ? refundsIn(account, settles.items) : [],
      outcome: outcomeOf(d),
    };
  });
  const loaded = cases.filter((c): c is PlanCase => c !== null);
  const pairs = [...new Set(loaded.filter((c) => c.blocked === null && c.outcome === 'open' && restsOnPair(c.evidence)).flatMap((c) => c.chargeId ?? []))];
  return offerEachPairOnce(loaded, await chargesLikeAll(pairs));
}

/** The work item a cluster's key leads to now. */
interface LinkedItem {
  id: string;
  summary: string;
  /** Whether it is an incident whose harm Exhibita reads. Only then is it the incident the key was recorded for (D-52). */
  isIncident: boolean;
  /** The ids of what Jira says caused it, such as a deploy, which stay the same when that is moved. */
  causeIds: string[];
}

/** An incident and what can be linked on its behalf. */
interface IncidentRef {
  id: string;
  key: string;
  causeIds: readonly string[];
}

/**
 * The work item each key leads to, read directly rather than through search: the search index can lag behind
 * issues created moments ago, which left the page without titles right after a rebuild. A key Jira does not
 * know (404) is left out of the answer. Any other failure is an error, never an absent work item: the
 * incident's id names every stored action, so a lookup that quietly failed once would file them under a
 * different name (stress T5). A brief 429 or 5xx is asked again once first. All are read in bulk, and only one
 * missing from that answer, because it is gone or has a new key, is asked for on its own.
 */
async function issuesByKey(keys: readonly string[]): Promise<Map<string, LinkedItem>> {
  type Found = Awaited<ReturnType<typeof bulkFetch<Record<string, unknown>>>>[number];
  const fields = ['summary', 'issuelinks'];
  const asLinked = (i: Found): LinkedItem => ({ id: i.id, summary: String(i.fields.summary ?? i.key), isIncident: !!i.properties?.[INCIDENT_PROPERTY], causeIds: causesOf(i).map((c) => c.id) });
  const read = async (key: string) => api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=${fields.join(',')}&properties=${INCIDENT_PROPERTY}`, { headers: JSON_HEADERS });
  const bulk = async () => new Map((await bulkFetch<Found['fields']>(keys, fields, 'Reading work items', api.asApp(), [INCIDENT_PROPERTY])).map((i) => [i.key, asLinked(i)]));
  const known = await bulk().catch((e: unknown) => {
    if (e instanceof JiraError && (e.status === 429 || e.status >= 500)) return bulk();
    throw e;
  });
  const found = await mapPool(
    keys.filter((key) => !known.has(key)),
    SINGLE_READS,
    async (key) => {
      let res = await read(key);
      if (res.status === 429 || res.status >= 500) res = await read(key);
      if (res.status === 404) return null;
      const text = await res.text();
      if (!res.ok) throw new JiraError(`Reading ${key}`, res.status, text);
      return [key, asLinked(JSON.parse(text) as Found)] as const;
    },
  );
  return new Map([...known, ...found.filter((f): f is NonNullable<typeof f> => f !== null)]);
}

/** The refunds one incident holds back, and what each order's account says should happen to them. */
function heldState(accounts: ReadonlyMap<string, OrderAccount>, incidentKey: string): { rows: HeldRefund[]; decisions: HeldDecision[] } {
  const rows: HeldRefund[] = [];
  const decisions: HeldDecision[] = [];
  for (const account of [...accounts.values()].sort((a, b) => (a.orderId < b.orderId ? -1 : 1))) {
    const held = account.rows.filter((r) => r.incidentKey === incidentKey && r.status === 'held');
    if (held.length === 0) continue;
    rows.push(...held.map((r) => ({ orderId: account.orderId, amount: r.amount, currency: r.currency })));
    decisions.push(...decideHeld(account, incidentKey));
  }
  return { rows, decisions };
}

/** A held refund only a person can finish, with the most that may still be paid. */
export interface ByHandRefund {
  orderId: string;
  issueKeys: string[];
  why: string;
  amount: string;
  /** What releasing it would pay, or null when nothing is left to pay or it cannot be worked out. */
  release: string | null;
  /** Set when a credit may have paid it or another refund: the most that can be owed, to be checked and paid by hand. */
  most?: string;
  token: string;
}

export interface ClusterView {
  cluster: Cluster;
  /** Null when the incident's work item no longer exists: then only its held refunds are left to settle. */
  incidentId: string | null;
  /** The ids of what Jira says caused the incident. */
  causeIds: readonly string[];
  blast: BlastRadius;
  plan: ClusterPlan;
  incidentTitle: string | null;
  deployTitle: string | null;
  disputes: { issueKey: string; amount: number; currency: string; status: string; done: boolean }[];
  openToAccept: number;
  /** Refunds still owed on disputes already accepted (here or by hand in Jira) or lost, to be cancelled. */
  repairs: { issueKey: string; orderId: string | null; refundIds: string[]; /** The incidents whose refund for this order was released from hold, and is to be cancelled too. */ released?: string[] }[];
  /** Refunds still owed on the disputes offered for accepting (F-32). */
  toCancel: { issueKey: string; refundIds: string[] }[];
  actions: ClusterActions;
  queuedRefunds: number;
  heldRefunds: number;
  /** What settling the held refunds would do now, by how each order's disputes ended (D-27). */
  held: HeldCounts;
  heldToken: string;
  /**
   * Every dispute that moves a figure, list or action of this card, whatever state it is in and whether or not it is in
   * the cluster. Somebody who cannot see one of them gets no total, and cannot act on the whole incident.
   */
  movedBy: string[];
  /** Payable refunds in the queue that must be held, or lowered to what is owed, before they are paid. */
  queueFixes: { hold: number; reduce: number; unclear?: number; credit?: number; otherHalf?: number; bothHalves?: number };
  /** Refunds changed by a call that stopped before it wrote their audit entry and notes. */
  untold: number;
  /** Stuck refunds the queue replaced that can still be paid, because a queue run stopped half way. */
  unfinished: number;
  /** The held refunds waiting for a person, each finished on its own. */
  byHand: ByHandRefund[];
  /**
   * Affected customers' refunds that the queue does not cover, such as a second one in another currency. With
   * `why`, a person must look before paying it, and the amount is the most that may be owed: a queued one too, or
   * one that the disputes on its order ended without settling.
   */
  notQueued: { orderId: string; amount: string; why?: string }[];
  /**
   * Refunds that were cancelled although money is still owed on them, for a person to pay. `unsure`: a dispute may have
   * paid part. Without `why`, an earlier version cancelled it without queueing one in its place. 'won': for a dispute
   * that is won now. 'returned-less': an earlier version cancelled it for a dispute that returned less.
   * 'less-credit': the processor shows less refunded than when it was cancelled or lowered. `otherHalf`: unsure, because
   * the processor returned money on the other half of a payment taken twice. `credit`: unsure, because what it returned
   * on the charge may have been this.
   */
  cancelledUnpaid: { orderId: string; amount: string; unsure?: true; otherHalf?: OtherHalf; credit?: true; why?: 'won' | 'returned-less' | 'less-credit' }[];
  /**
   * What queueing refunds would put in the queue now: one refund per order. `already`: the ones among them that a
   * run which stopped queued. `holdFirst`: the orders whose refund goes on hold first, because a dispute was won.
   */
  toQueue: QueueFigures & { already?: number; holdFirst?: string[] };
  /** Covers what queueing, or correcting what is queued, would do now. */
  queueToken: string;
  /**
   * Disputes that are in none of its figures although they may belong there: on an order this incident affected, with
   * evidence that was not all read, or linked to it on record and read while the incident itself could not be.
   */
  unread: { issueKey: string; done: boolean }[];
  /** Whether one of those is open, or a dispute on such an order has no work item yet and so no key to list. */
  unreadOpen: boolean;
  labels: { disputed: string; cost: string; owed: string };
}

/** What decides who may know of a card, and of its figures. */
export const behind = (view: ClusterView) => ({ incidentKey: view.incidentId === null ? null : view.cluster.incidentKey, movedBy: view.movedBy });

export interface SystemicView {
  clusters: ClusterView[];
  /** Disputes whose evidence was not all read, and that no cluster lists. */
  unread: string[];
  /** Disputes linked on record to an incident that cannot be read now, or could not be when their evidence was collected. */
  linkUnknown: string[];
  insights: LossInsight[];
  assumptions: { disputeFee: string; analystMinutesPerDispute: number };
}

interface Built {
  views: ClusterView[];
  cases: PlanCase[];
  disputes: LedgerDispute[];
  accounts: Map<string, LoadedAccount>;
  untold: UntoldChange[];
  unfinished: Unfinished[];
  unread: string[];
  linkUnknown: string[];
}

/** Its evidence was not all read, so what it says about an incident is not known yet. */
const notAllRead = (d: LedgerDispute) => d.info !== null && !(d.record && collectionComplete(d.record));

async function buildClusters(wanted: (c: Cluster, ledger: readonly LedgerDispute[]) => boolean = () => true): Promise<Built> {
  const ledger = await loadDisputes(await ledgerRows());
  /** Work items by their current key. */
  const issues = new Map(ledger.flatMap((d) => (d.info ? [[d.info.key, d.info] as const] : [])));
  const [inQueue, untold] = await Promise.all([Promise.all([ordersInQueue(), cancelledOwingOrders()]), untoldChanges()]);
  const accounts = await loadAccounts([...new Set([...ordersOf(ledger), ...inQueue.flat()])], ledger);
  const disputesOn = disputesIn(accounts);
  const cases = await loadCases(ledger, accounts);
  // Every disputed order, including disputes whose evidence could not be loaded and so are in no cluster.
  // One still being taken in is left to the hold after queueing, as it would be if it arrived a moment later.
  const disputedOrders = new Set(ordersOf(ledger.filter((d) => !parseMarker(d.ledgerKey))));
  const unsettledOrders = new Set(ordersOf(ledger.filter((d) => outcomeOf(d) !== 'won')));
  // One accept step, action or question of the agent needs one cluster; every cluster is still found, but only that one is worked out in full.
  // An incident with refunds still to settle is listed however few disputes are left on it: there is no other
  // place to settle them.
  const unfinished = await unfinishedReplacements();
  const fixes = allFixes(accounts);
  const cancelledOwing = [...accounts.values()].flatMap((a) => perItem(leftUnpaid(a, a.dropped)).map((u) => ({ ...u, orderId: a.orderId, ...namedIn(a, u.item) })));
  // What an accepted or lost dispute settles can be on any incident it links to, or that dropped the refund: one
  // agreed after the evidence was collected is named only in the impact records.
  // A released refund is settled the same way when its dispute is lost after all; one on hold has a button of its own.
  const released = (c: PlanCase) => (c.hasQueuedRefund && c.orderId !== null ? settledRows(accounts.get(c.orderId)!, c.issueKey).filter((r) => r.status === 'queued').map((r) => r.incidentKey) : []);
  const toSettle = cases.filter((c) => returned({ outcome: c.outcome ?? 'open' })).map((c) => ({ ...c, refundIds: c.refundIds ?? [], released: released(c) })).filter((c) => c.refundIds.length + c.released.length > 0);
  const open = [...accounts.values()].flatMap((a) => leftAfterDisputes(a).map((l) => ({ ...l, orderId: a.orderId, issueKeys: a.disputes.flatMap((d) => d.issueKey ?? []) })));
  const named = await incidentsNaming([...toSettle.flatMap((c) => c.refundIds), ...open.map((l) => l.refundId), ...cancelledOwing.flatMap((u) => u.refundId ?? [])]);
  const repairs = toSettle.flatMap((c) => [...new Set([...linksOf(c).keys(), ...c.released, ...c.refundIds.flatMap((id) => named.get(id) ?? [])])].map((incidentKey) => ({ incidentKey, issueKey: c.issueKey, orderId: c.orderId, refundIds: [...c.refundIds], released: c.released })));
  // On the card of the incident that cancelled it, or of every one that names the refund, or that its disputes link to.
  const linkedOn = (orderId: string) => cases.filter((c) => c.orderId === orderId).flatMap((c) => [...linksOf(c).keys()]);
  const unpaid = cancelledOwing.flatMap((u) => [...new Set(u.incidentKey !== null ? [u.incidentKey] : (named.get(u.refundId!) ?? linkedOn(u.orderId)))].map((incidentKey) => ({ ...u, incidentKey })));
  const leftOpen = open.flatMap((l) => (named.get(l.refundId) ?? []).map((incidentKey) => ({ ...l, incidentKey })));
  const keep = new Set([...repairs, ...leftOpen, ...[...[...accounts.values()].flatMap((a) => a.rows.filter((r) => r.status === 'held')), ...fixes.map((f) => f.row), ...unfinished, ...untold, ...unpaid]].map((r) => r.incidentKey));
  const clusters = clusterDisputes(cases, { keep }).filter((c) => wanted(c, ledger));
  const linked = await issuesByKey([...new Set(clusters.flatMap((c) => [c.incidentKey, ...(c.deployKey ? [c.deployKey] : [])]))]);
  // After a delete the key can lead to somebody's own work item, so one that is no incident counts as deleted as well.
  const incidentOf = (c: Cluster): LinkedItem | undefined => [linked.get(c.incidentKey)].find((i) => i?.isIncident);
  // A cluster whose incident was deleted cannot be acted on, so its disputes are left to the dispute queue and
  // it is shown only for the refunds it still has to settle.
  const present = clusters.flatMap((c): Cluster[] => {
    if (incidentOf(c)) return [c];
    console.warn(`${c.incidentKey} can no longer be read as an incident; its disputes are not shown as a cluster`);
    return keep.has(c.incidentKey) ? [{ incidentKey: c.incidentKey, deployKey: null, disputes: [], totals: [] }] : [];
  });
  const inCluster = new Set(present.flatMap((c) => c.disputes.map((d) => d.issueKey)));
  const unread = ledger.filter(notAllRead);
  const unreadKeys = new Set(unread.map((d) => d.info!.key));
  const lost = clusters.filter((c) => !incidentOf(c)).flatMap((c) => c.disputes.map((d) => d.issueKey));
  const linkUnknown = [...new Set([...lost, ...cases.filter((c) => unknownLinks(c).length > 0).map((c) => c.issueKey)])].filter((key) => !unreadKeys.has(key));
  // Its work item is still to be made, so there is nothing to name or to check access to, but it is an open dispute.
  const arriving = ledger.filter((d) => !d.info && parseMarker(d.ledgerKey));
  // Everything kept per incident is read once for all of them: hundreds of incidents must cost no more requests than one.
  const stillThere = present.filter(incidentOf);
  const live = new Set(stillThere.map((c) => c.incidentKey));
  const [incidentsOn, reads, countsOf, actionsOf] = await Promise.all([
    incidentsOnOrders(ordersOf(ledger)),
    readAffected(stillThere.map((c) => c.incidentKey), disputesOn),
    queuedRefundCountsAll(present.map((c) => c.incidentKey)),
    readActionsAll(stillThere.map((c) => incidentOf(c)!.id)),
  ]);
  // Every figure of a card is worked out from orders, so a dispute can only move one through an order. This is the one
  // place that knows them all: the orders the incident's impact records name, which move nothing any more once its work
  // item is gone, the orders of its own disputes, and every order it has money on. The orders of a list added to the
  // card later belong here too; test/lib/hidden-dispute.test.ts fails for one that gives a dispute away.
  const itsMoney = [...[...accounts.values()].flatMap((a) => [...a.rows, ...a.dropped].map((r) => ({ incidentKey: r.incidentKey, orderId: a.orderId }))), ...unpaid, ...leftOpen, ...repairs, ...unfinished, ...untold];
  const ordersBehind = setsBy([...[...incidentsOn].flatMap(([orderId, keys]) => keys.filter((key) => live.has(key)).map((key) => [key, orderId] as const)), ...itsMoney.flatMap((m) => (m.orderId === null ? [] : [[m.incidentKey, m.orderId] as const]))]);
  const withItem = ledger.flatMap((d) => (d.info ? [{ key: d.info.key, orders: ordersOf([d]) }] : []));
  const keysOn = setsBy(withItem.flatMap((d) => d.orders.map((orderId) => [orderId, d.key] as const)));
  const ordersFor = setsBy(withItem.flatMap((d) => d.orders.map((orderId) => [d.key, orderId] as const)));
  const movers = ({ incidentKey, disputes }: Cluster): string[] => {
    const own = disputes.map((d) => d.issueKey);
    const orders = [...(ordersBehind.get(incidentKey) ?? []), ...own.flatMap((key) => [...(ordersFor.get(key) ?? [])])];
    return [...new Set([...own, ...orders.flatMap((orderId) => [...(keysOn.get(orderId) ?? [])])])];
  };
  const views = present.map(
    (cluster): ClusterView => {
      const incident = incidentOf(cluster);
      const { orders: affected, unqueued } = incident ? affectedIn(cluster.incidentKey, reads) : { orders: [], unqueued: new Map<string, number>() };
      const blast = blastRadius(cluster, affected, { disputeFee: minor(DISPUTE_FEE_MINOR), analystMinutesPerDispute: ANALYST_MINUTES_PER_DISPUTE, disputedOrders, unsettledOrders });
      const incidentId = incident?.id ?? null;
      const incidentTitle = incident?.summary ?? null;
      const causeIds = incident?.causeIds ?? [];
      const deploy = cluster.deployKey ? linked.get(cluster.deployKey) : undefined;
      const deployTitle = deploy && causeIds.includes(deploy.id) ? deploy.summary : null;
      const plan = planClusterActions(cluster, cases, blast);
      const disputes = cluster.disputes.map((d) => {
        const info = issues.get(d.issueKey);
        return { issueKey: d.issueKey, amount: d.amount, currency: d.currency, status: info?.status ?? '', done: info?.done ?? false };
      });
      const withRefunds = (items: readonly { issueKey: string; refundIds: string[] }[]) =>
        items.filter((i) => i.refundIds.length > 0).map(({ issueKey, refundIds }) => ({ issueKey, refundIds }));
      const statusOf = (issueKey: string) => issues.get(issueKey)?.status ?? '';
      // One already sent to the network is open, but waits for the network's answer: there is nothing to accept.
      const openAccepts = plan.accept.filter((a) => !(issues.get(a.issueKey)?.done ?? false) && !isSubmittedStatus(statusOf(a.issueKey)));
      const heldNow = heldState(accounts, cluster.incidentKey);
      const mine = <T extends { incidentKey: string }>(items: readonly T[]) => items.filter((i) => i.incidentKey === cluster.incidentKey);
      const fixesHere = fixes.filter((f) => f.row.incidentKey === cluster.incidentKey);
      const fixCount = (fix: QueueFix['fix']) => fixesHere.filter((f) => f.fix === fix).length;
      const listed = (o: { orderId: string; amount: number; currency: string }) => ({ orderId: o.orderId, amount: formatMoney({ amount: minor(o.amount), currency: o.currency }) });
      const owed = [...blast.notYetDisputed, ...blast.owedAfterWin];
      // Once queued, everything the queue left out, and only what it left out: part of an order may be in it.
      const leftOut = owed.filter((o) => !o.unclear).map((o) => ({ ...o, amount: (o.refundIds ?? []).reduce((sum, id) => sum + (unqueued.get(id) ?? 0), 0) })).filter((o) => o.amount > 0);
      // One on hold is listed there, with the same reason.
      const unclear = owed.filter((o) => o.unclear && !heldNow.rows.some((r) => r.orderId === o.orderId));
      const replaced = mine(unfinished);
      const wonOn = new Set(blast.owedAfterWin.map((o) => o.orderId));
      const holdFirst = plan.proactive.map((o) => o.orderId).filter((id) => wonOn.has(id));
      const already = plan.proactive.filter((o) => accounts.get(o.orderId)?.rows.some((r) => r.incidentKey === cluster.incidentKey)).length;
      const goingIn = new Set(plan.proactive.map((o) => o.orderId));
      const onItsOrders = (d: LedgerDispute) => ordersOf([d]).some((id) => incidentsOn.get(id)?.includes(cluster.incidentKey));
      const readWithoutIt = new Set(incident ? cases.filter((c) => unknownLinks(c).includes(cluster.incidentKey)).map((c) => c.issueKey) : []);
      const unreadHere = ledger.flatMap((d) => (d.info && !cluster.disputes.some((x) => x.issueKey === d.info!.key) && (readWithoutIt.has(d.info.key) || (unreadKeys.has(d.info.key) && onItsOrders(d))) ? [{ issueKey: d.info.key, done: d.info.done }] : []));
      const counts = countsOf.get(cluster.incidentKey)!;
      const actions = actionsOf.get(incidentId ?? '') ?? {};
      return {
        cluster,
        incidentId,
        causeIds,
        blast,
        plan,
        incidentTitle,
        deployTitle,
        disputes,
        openToAccept: openAccepts.length,
        repairs: mine(repairs).map(({ issueKey, orderId, refundIds, released: queued }) => ({ issueKey, orderId, refundIds, ...(queued.length > 0 ? { released: queued } : {}) })),
        toCancel: withRefunds(openAccepts),
        actions,
        queuedRefunds: counts.queued,
        heldRefunds: counts.held,
        held: heldCounts(heldNow.decisions),
        heldToken: heldToken(heldNow.rows, heldNow.decisions),
        movedBy: movers(cluster),
        queueFixes: { hold: fixCount('hold'), reduce: fixCount('reduce'), ...(fixCount('unclear') > 0 ? { unclear: fixCount('unclear') } : {}), ...(fixCount('credit') > 0 ? { credit: fixCount('credit') } : {}), ...(fixCount('other-half') > 0 ? { otherHalf: fixCount('other-half') } : {}), ...(fixCount('both-halves') > 0 ? { bothHalves: fixCount('both-halves') } : {}) },
        untold: mine(untold).length,
        unfinished: replaced.length,
        byHand: heldNow.decisions.flatMap((d) => (d.action === 'wait' && d.byHand ? [byHandRefund(heldNow.rows.find((r) => r.orderId === d.orderId)!, d)] : [])),
        // Before queueing, what the queue would leave out; afterwards, everything it did leave out.
        notQueued: [...(actions.refundsQueued ? leftOut : plan.notQueued).map(listed), ...unclear.map((o) => ({ ...listed(o), why: inDoubtBecause(o) })), ...perReason(mine(leftOpen)).map((l) => ({ ...listed(l), why: LEFT_OPEN[l.why] }))],
        cancelledUnpaid: mine(unpaid).map((r) => ({ ...listed(r), ...(r.unsure ? { unsure: true as const } : {}), ...(r.otherHalf ? { otherHalf: r.otherHalf } : {}), ...(r.credit ? { credit: true as const } : {}), ...(r.why === 'dropped' ? {} : { why: r.why }) })),
        toQueue: { ...queueFigures(plan.proactive), ...(already > 0 ? { already } : {}), ...(holdFirst.length > 0 ? { holdFirst } : {}) },
        // A first run cancels the refunds replaced on the orders it queues anyway: only others are a correction.
        queueToken: actions.refundsQueued || incidentId === null
          ? correctionsToken(fixesHere, replaced.map((u) => u.refundId))
          : fingerprint([plan.tokens.refunds, holdFirst, correctionsToken(fixesHere, replaced.filter((u) => !goingIn.has(u.orderId)).map((u) => u.refundId))]),
        unread: unreadHere,
        unreadOpen: unreadHere.some((d) => !d.done) || arriving.some(onItsOrders),
        labels: { disputed: formatMoney(cluster.totals), cost: formatMoney(blast.disputeCostSoFar), owed: owedText(blast) },
      };
    },
  );
  return { views, cases, disputes: ledger, accounts, untold, unfinished, unread: [...unreadKeys].filter((key) => !inCluster.has(key)), linkUnknown };
}

/** The second of each pair, gathered by the first. */
function setsBy(pairs: readonly (readonly [string, string])[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [by, value] of pairs) out.set(by, (out.get(by) ?? new Set()).add(value));
  return out;
}

const only = (incidentKey: string) => (c: Cluster) => c.incidentKey === incidentKey;

/** Every queued refund on these accounts that must not be paid as it stands. */
const allFixes = (accounts: ReadonlyMap<string, OrderAccount>): (QueueFix & { orderId: string })[] =>
  [...accounts.values()].flatMap((a) => queueFixes(a).map((f) => ({ ...f, orderId: a.orderId })));

/** One line for a queued refund that is on several charges, unless what is said about them differs. */
function perItem(items: readonly Unpaid[]): Unpaid[] {
  const out = new Map<string, Unpaid>();
  for (const i of items) {
    const key = [i.item, i.why, i.unsure, i.otherHalf, i.credit].join('\u0000');
    out.set(key, { ...i, amount: i.amount + (out.get(key)?.amount ?? 0) });
  }
  return [...out.values()];
}

/** The lines of one card: one per order, currency and reason. */
function perReason(items: readonly (LeftOpen & { orderId: string })[]): (LeftOpen & { orderId: string })[] {
  const out = new Map<string, LeftOpen & { orderId: string }>();
  for (const i of withinLeft(items)) {
    const key = [i.orderId, i.currency, i.why].join('\u0000');
    out.set(key, { ...i, amount: i.amount + (out.get(key)?.amount ?? 0) });
  }
  return [...out.values()];
}

/** What affectedIn needs to know, read once for all of these incidents. */
async function readAffected(incidentKeys: readonly string[], disputesOn: DisputesOn) {
  const affected = await affectedOrdersAll(incidentKeys, disputesOn);
  const [accounts, queued] = await Promise.all([orderAccounts([...affected.values()].flatMap((orders) => orders.map((o) => o.orderId)), disputesOn), queuedRefundsAll(incidentKeys)]);
  return { affected, accounts, queued, disputesOn };
}
const affectedBy = async (incidentKey: string, disputesOn: DisputesOn) => affectedIn(incidentKey, await readAffected([incidentKey], disputesOn));

/**
 * The orders an incident affected that it may still refund, and what is owed on each of their refunds that nothing
 * in the queue replaces yet. One another incident's queued refund replaces is left to that incident, and one that
 * was cancelled with nothing queued in its place is a person's to pay (leftUnpaid), so it is never queued as well.
 * When nothing can be added to its own queued refund for an order any more, that refund and what it does not cover are
 * listed apart, and one that is on hold, released or cancelled is left out: it was decided on.
 */
function affectedIn(incidentKey: string, reads: Awaited<ReturnType<typeof readAffected>>): { orders: AffectedOrder[]; unqueued: Map<string, number> } {
  const { accounts, disputesOn } = reads;
  const found = reads.affected.get(incidentKey)!;
  const queued = reads.queued.get(incidentKey)!;
  const elsewhere = (o: (typeof found)[number]) => accounts.get(o.orderId)!.rows.some((r) => r.incidentKey !== incidentKey && r.refundIds.some((id) => o.refundIds.includes(id)));
  // An unclear one whose queued refund is no longer in the queue was decided on already.
  const decided = (o: (typeof found)[number]) => {
    const { refunds, rows } = accounts.get(o.orderId)!;
    return o.unclear === true && ![...refunds.map((r) => r.id), ...rows.flatMap((r) => r.refundIds)].some((id) => o.refundIds.includes(id));
  };
  const total = (refunds: readonly { amount: number }[]) => refunds.reduce((sum, r) => sum + r.amount, 0);
  const accountOf = (orderId: string): OrderAccount => ({ ...accounts.get(orderId)!, disputes: [...(disputesOn.get(orderId) ?? [])] });
  // Never more than is left on each charge, whatever is recorded there: what is surely owed comes before what is in doubt.
  const droppedOf = (o: (typeof found)[number]) => accounts.get(o.orderId)!.dropped.filter((r) => o.refundIds.includes(r.id));
  /** Without what was dropped: that is listed by itself. */
  const owedOn = (o: (typeof found)[number], chargeId: string) => Math.max(0, (o.onCharges.get(chargeId) ?? 0) - total(droppedOf(o).filter((r) => r.chargeId === chargeId)));
  const capped = (o: (typeof found)[number]) => {
    const sure = o.unclear ? found.filter((x) => x.orderId === o.orderId && x.currency === o.currency && !x.unclear) : [];
    const account = accountOf(o.orderId);
    const over = (chargeId: string) => account.balances!.some((b) => b.chargeId === chargeId && b.over);
    const before = (chargeId: string) => (over(chargeId) ? sure.reduce((sum, x) => sum + owedOn(x, chargeId), 0) : 0);
    return { ...o, amount: [...o.onCharges.keys()].reduce((sum, chargeId) => sum + Math.max(0, Math.min(owedOn(o, chargeId), roomOn(account, chargeId, o.currency, incidentKey) - before(chargeId))), 0) };
  };
  /** What is owed on each refund that is not in the queue, as far as its charge has room for it next to what is queued. */
  const notInQueue = (orderId: string) => {
    const account = accountOf(orderId);
    const room = new Map<string, number>();
    return account.refunds.map((r) => {
      const left = room.get(r.chargeId) ?? roomOn(account, r.chargeId, r.currency);
      const amount = Math.min(r.amount, left);
      room.set(r.chargeId, left - amount);
      return { ...r, amount };
    });
  };
  const queueable = (o: (typeof found)[number]): AffectedOrder[] => {
    const { onCharges, ...shown } = o;
    const refunds = notInQueue(o.orderId);
    const dropped = droppedOf(o);
    const owed = { ...shown, refundIds: o.refundIds.filter((id) => !dropped.some((r) => r.id === id)) };
    const row = queued.get(o.orderId);
    if (!row || canJoin(row, o.currency) || o.unclear) return [{ ...owed, amount: minor(owed.amount) }];
    const since = refunds.filter((r) => owed.refundIds.includes(r.id));
    const replaced = Math.max(0, owed.amount - total(since));
    const inQueue = row.undecided && row.currency === o.currency ? Math.min(row.amount, replaced) : 0;
    return [
      { ...owed, amount: minor(inQueue), refundIds: owed.refundIds.filter((id) => !since.some((r) => r.id === id)) },
      { ...owed, amount: minor(owed.amount - (inQueue || replaced)), refundIds: since.map((r) => r.id), decided: true },
    ];
  };
  return {
    orders: found.filter((o) => !elsewhere(o) && !decided(o)).map(capped).flatMap(queueable).filter((o) => o.amount > 0),
    unqueued: new Map(found.flatMap((o) => notInQueue(o.orderId).map((r) => [r.id, r.amount]))),
  };
}

function byHandRefund(row: HeldRefund, d: Extract<HeldDecision, { action: 'wait' }>): ByHandRefund {
  const currency = row.currency;
  return {
    orderId: d.orderId,
    issueKeys: d.issueKeys,
    why: d.why,
    amount: formatMoney({ amount: minor(row.amount), currency }),
    release: d.release ? formatMoney({ amount: minor(d.release), currency }) : null,
    ...(d.most ? { most: formatMoney({ amount: minor(d.most), currency }) } : {}),
    token: heldToken([row], [d]),
  };
}

export async function systemicView(): Promise<SystemicView> {
  const [{ views, unread, linkUnknown }, outcomes] = await Promise.all([buildClusters(), getOutcomes()]);
  return {
    clusters: views,
    unread,
    linkUnknown,
    insights: whyWeLose(outcomes),
    assumptions: { disputeFee: formatMoney({ amount: minor(DISPUTE_FEE_MINOR), currency: 'USD' }), analystMinutesPerDispute: ANALYST_MINUTES_PER_DISPUTE },
  };
}

/**
 * What every action answers for an incident with no card, or no card for this action, and for one this person may not
 * know of. The same words for all of them give nothing away, so they must be true of each: disputes can still be linked
 * to it on record.
 */
const notOffered = (incidentKey: string) => new Error(`This action is not open to you for ${incidentKey} now. Reload the page.`);

/** One cluster with everything behind it, for an action. Only called under a lock, so it also keeps the ledger current. */
async function clusterFor(incidentKey: string): Promise<Built & { view: ClusterView }> {
  const built = await buildClusters(only(incidentKey));
  const view = built.views.find((v) => v.cluster.incidentKey === incidentKey);
  if (!view) throw notOffered(incidentKey);
  await saveFound(built.disputes);
  return { ...built, view };
}

/** A dispute as the person confirming saw it: its key, and the token the page was given for it. */
export interface ReviewedDispute {
  issueKey: string;
  token: string;
}

export interface AcceptStepResult {
  accepted: string[];
  /** Disputes left alone this time, with the reason; the rest of the cluster carries on. */
  skipped: { issueKey: string; why: string }[];
  /** Disputes that could be accepted but were not in the list that was reviewed (F-01). */
  unreviewed: string[];
  /** Accepted, but Jira would not take the note that says why, even when asked again. */
  notesMissing: string[];
  /** Stuck refunds cancelled on the disputes accepted now. */
  cancelled: number;
  /** Stuck refunds cancelled on disputes accepted earlier, here or by hand in Jira, or lost. */
  repaired: number;
  /** Queued refunds taken out of the queue, for either kind. */
  dequeued: number;
  remaining: number;
}

const CHANGED = 'changed since you reviewed it';

/** What one order's disputes settled now, or an earlier run settled and this one finished, and what is to be told about it. */
interface SettledOrder {
  refundIds: string[];
  queued: boolean;
  dequeued: number;
  change: { told: UntoldChange; again: boolean } | null;
}

/**
 * Carry out what these disputes settle on one order: write it down first, with what is to be told about it, then
 * cancel it. A run that stops in between is finished by the next one, from what was written, without spending the
 * dispute's amount again or leaving its audit entry and note out.
 */
async function settleOrder(account: OrderAccount, ids: ReadonlySet<string>, incidentKey: string, noteFor: (settled: { refundIds: string[]; queued: boolean }) => string): Promise<SettledOrder> {
  const settling = settleAccount(account);
  const items = itemsSettledBy(account, settling, ids);
  const spent = settling.spent.filter((s) => items.includes(s.item));
  const refundIds = refundsIn(account, items);
  const rows = rowsIn(account, items);
  // Kept with the last one cancelled below, so once that is done everything it tells is.
  const last = rows.length > 0 ? rowItem(rows.at(-1)!.incidentKey, account.orderId) : refundIds.length > 0 ? refundItem(refundIds.at(-1)!) : null;
  if (last === null) return { refundIds: [], queued: false, dequeued: 0, change: null };
  const planned = { refundIds, queued: rows.length > 0 };
  const issueKeys = account.disputes.flatMap((d) => (ids.has(d.id) && d.issueKey ? [d.issueKey] : []));
  const text = telling('cluster-cancel-refunds', { incidentKey, orderId: account.orderId, ...planned, ...(issueKeys.length > 1 ? { issueKeys } : {}) }, noteFor(planned), issueKeys, issueKeys.length === 1 ? issueKeys[0] : undefined);
  // With the processor's total, so that credit since then can be told apart should the dispute be won after all.
  const totals = account.refunds.filter((r) => spent.some((s) => s.item === refundItem(r.id)) && r.credited !== undefined).map((r): Settlement => ({ by: BY_PROCESSOR, item: totalItem(r.id), amount: r.credited!, currency: r.currency }));
  await recordSettlements(account.orderId, [...spent, ...totals], { item: last, text });
  const told = await untoldSettlement(account.orderId, last);
  const cancelled: string[] = [];
  for (const id of refundIds) {
    const payer = [...spent, ...account.settled].find((s) => s.item === refundItem(id) && s.by !== null)?.by;
    const dispute = account.disputes.find((d) => d.id === payer);
    cancelled.push(...(await voidRefunds([id], `${dispute?.outcome === 'lost' ? VOID_REASON.lost : VOID_REASON.accepted} on ${dispute?.issueKey ?? payer}`)));
  }
  let dequeued = 0;
  for (const row of rows) if (await cancelQueueRow(row.incidentKey, account.orderId)) dequeued += 1;
  return { refundIds: cancelled, queued: rows.length > 0, dequeued, change: told && { told, again: told.untold !== text } };
}

/**
 * The order's account as it stands just before a dispute on it is accepted. Another dispute may have arrived,
 * or ended, since the page was read: only then are work items read again.
 */
export async function accountNow(orderId: string, known: readonly LedgerDispute[] = []): Promise<LoadedAccount> {
  const loaded = known.filter((d) => d.orderId === orderId || d.alsoNames === orderId);
  const ids = new Set(loaded.map((d) => d.externalId));
  const now = await ledgerRows([orderId]);
  const rows = [...now, ...loaded.filter((d) => !now.some((r) => r.externalId === d.externalId)).map((d): LedgerRow => ({ externalId: d.externalId, issueKey: d.info?.key ?? d.ledgerKey, orderId: d.ledgerOrder, chargeOrderId: d.ledgerChargeOrder, missingSince: d.missingSince }))];
  const disputes = rows.length === 1 && ids.has(rows[0]!.externalId) ? loaded : await loadDisputes(rows);
  return (await loadAccounts([orderId], disputes)).get(orderId)!;
}

/**
 * Why this dispute must not be accepted now, or null. The stored evidence can be older than the processor's
 * records: if any money went back on the charge since, accepting would return it twice (F-04).
 */
export async function moneyAlreadyReturned(item: Pick<PlannedAccept, 'issueKey' | 'chargeId' | 'currency' | 'refundIds' | 'restsOnPair'>): Promise<string | null> {
  const [why] = await creditedAlready([item]);
  if (why || !item.restsOnPair || !item.chargeId) return why ?? null;
  // A refund of, or a chargeback on, the other half of a charge taken twice settles this one as well.
  const charges = await chargesLike(item.chargeId);
  const others = (await loadDisputes(await ledgerRows([...new Set(charges.map((c) => c.orderId))]))).filter((d) => d.info?.key !== item.issueKey);
  const returning = others.flatMap((d) => {
    const outcome = outcomeOf(d);
    const back = returned({ outcome }) || outcome === 'unknown';
    return back ? [{ orderId: d.orderId, chargeId: d.record?.dispute.chargeId ?? null, amount: d.record?.dispute.amount ?? null }] : [];
  });
  const extra = whyExtraNotOwed(item.chargeId, charges, returning);
  return extra ? `${extra}. Collect the evidence again and decide this one by hand.` : null;
}

/** For each of these, why the processor's own records rule accepting it out, or null. Read once for all of them. */
async function creditedAlready(items: readonly Pick<PlannedAccept, 'chargeId' | 'currency' | 'refundIds'>[]): Promise<(string | null)[]> {
  const [facts, returnedIds] = await Promise.all([chargeFacts(items.flatMap((i) => i.chargeId ?? [])), settledRefundIds([...new Set(items.flatMap((i) => i.refundIds))])]);
  return items.map((i) => whyCredited(i, i.chargeId ? facts.get(i.chargeId)?.credited : undefined, returnedIds));
}

function whyCredited(item: Pick<PlannedAccept, 'currency' | 'refundIds'>, credited: number | undefined, returnedIds: ReadonlySet<string>): string | null {
  if (credited === undefined) return 'the processor has no record of its charge, so Exhibita cannot check whether it was already refunded. Decide this one by hand.';
  if (credited > 0) {
    return `the processor already refunded ${formatMoney({ amount: minor(credited), currency: item.currency })} on its charge. Collect the evidence again and decide this one by hand.`;
  }
  const settled = item.refundIds.filter((id) => returnedIds.has(id));
  return settled.length > 0 ? `refund ${settled.join(', ')} was already refunded to the card since the evidence was collected. Collect the evidence again and decide this one by hand.` : null;
}

/** Move one dispute to Accepted as the user. "settled" means someone else accepted it first (F-31). By id, as every write is (D-52). */
async function transitionToAccepted({ id, key, status }: IssueInfo): Promise<{ as: 'accepted' | 'settled' } | { why: string }> {
  const acceptedMeanwhile = async () => isAcceptedStatus((await getIssue(id))?.status ?? '');
  const tr = await api.asUser().requestJira(route`/rest/api/3/issue/${id}/transitions`, { headers: JSON_HEADERS });
  if (!tr.ok) return { why: `Jira would not show its transitions to you (HTTP ${tr.status}), so it was left alone.` };
  const transition = ((await tr.json()) as { transitions: { id: string; name: string }[] }).transitions.find((t) => t.name === 'Accept dispute');
  if (!transition) {
    if (await acceptedMeanwhile()) return { as: 'settled' };
    return { why: `it cannot be accepted from its status "${status || 'unknown'}" (for example, it was already submitted to the network).` };
  }
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${id}/transitions`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ transition: { id: transition.id } }),
  });
  if (res.ok) return { as: 'accepted' };
  // Jira's own text is for the log; the page gets a sentence a person can act on.
  console.warn(`Accepting ${key} failed`, res.status, await res.text());
  if (await acceptedMeanwhile()) return { as: 'settled' };
  if (res.status === 429 || res.status >= 500) throw new Error(`Jira could not accept ${key} just now (HTTP ${res.status}). Wait a minute, then run it again.`);
  return { why: `Jira refused to accept it (HTTP ${res.status}). Open it in Jira to see what it needs.` };
}

/** Post the note that explains a change, once more as the app if the first try fails. The change is already made, so this never throws. */
async function noteOn({ id, key }: Pick<IssueInfo, 'id' | 'key'>, text: string): Promise<boolean> {
  const from = new Date().toISOString();
  for (const [i, as] of [api.asUser(), api.asApp()].entries()) {
    // The first try may have posted it and only its answer was lost.
    if (i > 0 && (await noteThere(id, text, from))) return true;
    try {
      await addComment(id, text, 'internal', as);
      return true;
    } catch (error) {
      console.warn(`Could not post the note on ${key}`, error);
    }
  }
  return false;
}

/**
 * Accept the next few reviewed disputes in the cluster as the user, cancel the refunds each settles, and say
 * so on it. Called repeatedly until nothing is left, so each call stays inside the time limit. Only disputes
 * the person reviewed, unchanged since, are accepted; anything new or different is reported instead (F-01).
 * Statuses are read live, so a dispute accepted a moment ago is never tried again.
 */
export async function acceptClusterStep(incidentKey: string, accountId: string, reviewed: readonly ReviewedDispute[]): Promise<AcceptStepResult> {
  return withMoneyLock(() => acceptStepLocked(incidentKey, accountId, reviewed));
}

async function acceptStepLocked(incidentKey: string, accountId: string, reviewed: readonly ReviewedDispute[]): Promise<AcceptStepResult> {
  const { view, cases, disputes, accounts } = await clusterFor(incidentKey);
  // Every reviewed dispute is one this person can see, so with one of them behind the card there is nothing to ask Jira.
  if (!reviewed.some((r) => view.movedBy.includes(r.issueKey))) requireKnown(view, await seenBehind(view));
  const idOf = new Map(disputes.flatMap((d) => (d.info ? [[d.info.key, d.externalId] as const] : [])));
  const tokens = new Map(reviewed.map((r) => [r.issueKey, r.token]));
  const infoOf = new Map(view.disputes.map((d) => [d.issueKey, d]));
  const isAccepted = (issueKey: string) => isAcceptedStatus(infoOf.get(issueKey)?.status ?? '');
  const isOpen = (issueKey: string) => infoOf.has(issueKey) && !infoOf.get(issueKey)!.done;

  // Settle first what was returned but not cancelled: by an earlier call that failed half way, by someone
  // accepting in Jira directly, or by the network deciding for the customer. Cancelling is idempotent, and
  // skipping it could pay twice.
  const toRepair = new Map<string, Set<string>>();
  const caseOf = new Map(cases.map((c) => [c.issueKey, c]));
  const owes = (issueKey: string) => (caseOf.get(issueKey)?.refundIds?.length ?? 0) > 0 || caseOf.get(issueKey)?.hasQueuedRefund === true;
  const closedByBank = (issueKey: string) => returned({ outcome: caseOf.get(issueKey)?.outcome ?? 'open' });
  for (const { issueKey, orderId } of [...view.plan.stuck, ...view.repairs]) {
    if (orderId !== null && tokens.has(issueKey) && closedByBank(issueKey) && owes(issueKey)) toRepair.set(orderId, (toRepair.get(orderId) ?? new Set()).add(idOf.get(issueKey)!));
  }
  // One sent to the network is open, but there is nothing to accept until the network answers.
  const isSubmitted = (issueKey: string) => isSubmittedStatus(infoOf.get(issueKey)?.status ?? '');
  const open = view.plan.accept.filter((a) => isOpen(a.issueKey) && !isSubmitted(a.issueKey));
  const reviewedNow = open.filter((a) => tokens.get(a.issueKey) === a.token);
  // Disputes on one order are accepted in id order, the order their refunds were shared out in.
  const todo = reviewedNow.map((a) => a);
  for (const orderId of new Set(reviewedNow.map((a) => a.orderId))) {
    const at = reviewedNow.flatMap((a, i) => (orderId !== null && a.orderId === orderId ? [i] : []));
    const sorted = at.map((i) => reviewedNow[i]!).sort((a, b) => (idOf.get(a.issueKey)! < idOf.get(b.issueKey)! ? -1 : 1));
    at.forEach((i, n) => (todo[i] = sorted[n]!));
  }
  const inTodo = new Set(todo.map((a) => a.issueKey));
  const blockedBy = new Map(view.plan.review.map((r) => [r.issueKey, r.why]));
  const skipped: AcceptStepResult['skipped'] = reviewed
    .filter((r) => !inTodo.has(r.issueKey) && (infoOf.has(r.issueKey) ? isOpen(r.issueKey) : !closedByBank(r.issueKey)))
    .map(({ issueKey }) => {
      if (isSubmitted(issueKey)) return { issueKey, why: 'it was submitted to the network, so there is nothing to accept until the network answers.' };
      const why = !infoOf.has(issueKey) ? `it is no longer linked to ${incidentKey}` : blockedBy.get(issueKey);
      return { issueKey, why: `it ${CHANGED}${why ? `: ${why}` : ''}. Review it again before accepting.` };
    });
  // What changed is usually that the processor paid: say so, naming the refund its evidence still shows as owed.
  const recheck = skipped.flatMap((s) => {
    const c = isOpen(s.issueKey) && !isSubmitted(s.issueKey) ? caseOf.get(s.issueKey) : undefined;
    return c ? [{ s, item: { chargeId: c.chargeId, currency: c.currency, refundIds: owedRefunds(c.evidence, c.chargeId).map((r) => r.id) } }] : [];
  });
  if (recheck.length > 0) (await creditedAlready(recheck.map((r) => r.item))).forEach((paid, i) => { if (paid !== null) recheck[i]!.s.why = paid; });

  const accepted: string[] = [];
  const notesMissing: string[] = [];
  let settledByOthers = 0;
  let cancelled = 0;
  let repaired = 0;
  let dequeued = 0;
  let repairedOrders = 0;
  let examined = 0;
  let changed = false;
  const explain = async (on: IssueInfo, text: string) => {
    if (!(await noteOn(on, text))) notesMissing.push(on.key);
  };
  /** What cannot be told now stays listed on the page, to be written by the next press: the money is settled. */
  const tellSettled = async ({ change }: SettledOrder) => {
    if (!change) return;
    try {
      notesMissing.push(...(await tell(change.told, accountId, disputes, change.again)));
    } catch (error) {
      console.error(`Could not record what was cancelled on ${change.told.orderId}`, error);
    }
  };
  /** Cancel what disputes accepted earlier, or by someone else, or lost, settle on this order, and say so on them and in the audit log. */
  const repair = async (account: OrderAccount, ids: ReadonlySet<string>) => {
    const outcomes = [...new Set(account.disputes.flatMap((d) => (ids.has(d.id) ? [d.outcome === 'lost' ? 'lost' as const : 'accepted' as const] : [])))].sort();
    const settled = await settleOrder(account, ids, incidentKey, (what) => repairNote({ orderId: account.orderId, ...what }, outcomes));
    if (settled.refundIds.length === 0 && !settled.queued) return;
    changed = true;
    repaired += settled.refundIds.length;
    dequeued += settled.dequeued;
    await tellSettled(settled);
  };
  const acceptOne = async (item: PlannedAccept) => {
    const id = idOf.get(item.issueKey)!;
    const info = disputes.find((d) => d.externalId === id)!.info!;
    const returned = await moneyAlreadyReturned(item);
    const account = returned === null && item.orderId !== null ? await accountNow(item.orderId, disputes) : null;
    const why = returned ?? (account ? changedSince(account, id, item) : null);
    if (why !== null) {
      skipped.push({ issueKey: item.issueKey, why });
      return;
    }
    const outcome = await transitionToAccepted(info);
    if ('why' in outcome) {
      skipped.push({ issueKey: item.issueKey, why: outcome.why });
      return;
    }
    if (account) account.disputes.find((d) => d.id === id)!.outcome = 'accepted';
    if (outcome.as === 'settled') {
      settledByOthers += 1;
      if (account) await repair(account, new Set([id]));
      return;
    }
    // Counted and recorded as it happens, so nothing that fails later can hide what was accepted.
    changed = true;
    accepted.push(item.issueKey);
    await audit(accountId, 'cluster-accept', item.issueKey, { incidentKey, accepted: [item.issueKey] }).catch(() => undefined);
    // Only once the chargeback is accepted does it settle the amount, so only then is the stuck refund
    // cancelled, and the order taken out of the proactive queue. A failure here is repaired next time.
    const noteFor = (what: { refundIds: string[]; queued: boolean }) => acceptNote(incidentKey, { orderId: item.orderId, fromIncident: item.fromIncident, ...what });
    let settled: SettledOrder = { refundIds: [], queued: false, dequeued: 0, change: null };
    try {
      if (account) settled = await settleOrder(account, new Set([id]), incidentKey, noteFor);
    } catch (error) {
      await explain(info, unsettledNote(incidentKey));
      throw error;
    }
    cancelled += settled.refundIds.length;
    dequeued += settled.dequeued;
    if (settled.change) await tellSettled(settled);
    else await explain(info, noteFor(settled));
  };

  let stopped = false;
  try {
    for (const [orderId, ids] of [...toRepair].slice(0, ACCEPT_BATCH)) {
      await repair(accounts.get(orderId)!, ids);
      repairedOrders += 1;
    }
    // Counted by the disputes looked at: a run of ones that cannot be accepted must not fill the whole call.
    for (const item of todo.slice(0, ACCEPT_BATCH)) {
      await acceptOne(item);
      examined += 1;
    }
    const total = view.disputes.filter((d) => isAccepted(d.issueKey)).length + accepted.length + settledByOthers;
    if (examined === todo.length && total > 0 && view.incidentId !== null) await saveAction(view.incidentId, 'accepted', { at: new Date().toISOString(), by: accountId, count: total });
  } catch (error) {
    // Report what this call did. The next one carries on from there, and fails if the cause is still there.
    if (!changed) throw error;
    console.error(`Accepting the ${incidentKey} cluster stopped part way`, error);
    stopped = true;
  }
  const remaining = Math.max(todo.length - examined + toRepair.size - repairedOrders, stopped ? 1 : 0);
  return { accepted, skipped, unreviewed: open.map((a) => a.issueKey).filter((key) => !tokens.has(key)), notesMissing, cancelled, repaired, dequeued, remaining };
}

/** Why a dispute may no longer be accepted as reviewed, from its order's account read a moment ago, or null. */
function changedSince(account: OrderAccount, id: string, item: PlannedAccept): string | null {
  const mine = account.disputes.find((d) => d.id === id);
  // Someone else closed it meanwhile: Jira decides what happens next (F-31).
  if (!mine || mine.outcome !== 'open') return null;
  const { blocked, items } = settlesFor(account, mine);
  const same = refundsIn(account, items).sort().join() === [...item.refundIds].sort().join();
  if (blocked === null && same) return null;
  return `it ${CHANGED}: ${blocked ?? 'what is still owed on its order is different now'}. Review it again before accepting.`;
}

async function workTypeFor(projectKey: string, preferred: string): Promise<WorkTypeOption> {
  const p = await api.asApp().requestJira(route`/rest/api/3/project/${projectKey}`, { headers: JSON_HEADERS });
  if (!p.ok) throw new JiraError(`Reading project ${projectKey}`, p.status, await p.text());
  const project = (await p.json()) as { id: string };
  const res = await api.asApp().requestJira(route`/rest/api/3/issuetype/project?projectId=${project.id}`, { headers: JSON_HEADERS });
  const types = (await res.json()) as WorkTypeOption[];
  const chosen = types.find((t) => t.name === preferred) ?? chooseWorkType(types);
  if (!chosen) throw new Error(`Project ${projectKey} has no usable work type`);
  return chosen;
}

/** Link two work items. False when Jira did not, even when asked again after a brief failure. Linking twice changes nothing. */
async function relate(fromId: string, toId: string): Promise<boolean> {
  const send = () =>
    api.asUser().requestJira(route`/rest/api/3/issueLink`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ type: { name: 'Relates' }, inwardIssue: { id: fromId }, outwardIssue: { id: toId } }),
    });
  try {
    let res = await send();
    if (isRetryable(res.status) || res.status >= 500) res = await send();
    if (!res.ok) console.warn(`Could not link work item ${fromId} to ${toId}`, res.status);
    return res.ok;
  } catch (error) {
    console.warn(`Could not link work item ${fromId} to ${toId}`, error);
    return false;
  }
}

/**
 * Link these, the incident or what caused it, to a work item Exhibita made, and return the ones still missing. A link
 * to one that was deleted is given up, and so is one to a key that leads to anything else by now (D-52). One that was
 * moved is still linked.
 */
async function linkMissing(toId: string, fromKeys: readonly string[], incident: IncidentRef): Promise<string[]> {
  const idOf = async (key: string): Promise<string | null> => {
    if (key === incident.key) return incident.id;
    const now = await getIssue(key);
    return now && incident.causeIds.includes(now.id) ? now.id : null;
  };
  const gone = (id: string) => getIssue(id).then((i) => i === null, () => false);
  const left: string[] = [];
  for (const key of fromKeys) {
    const id = await idOf(key).catch(() => 'unknown' as const);
    if (id === 'unknown' || (id !== null && !(await relate(id, toId)) && !(await gone(id)) && !(await gone(toId)))) left.push(key);
  }
  return left;
}
const named = (unlinked: readonly string[]) => (unlinked.length > 0 ? { unlinked: [...unlinked] } : {});

const cannotCheck = (message: string) => (error: unknown): never => {
  console.warn('Could not check which disputes the user can see', error);
  throw new Error(message);
};

/** The work items behind a card that this person can see. Not visibleToUser: a failed check must refuse as well, but not by claiming the person lacks access. */
const seenBehind = (view: ClusterView): Promise<ReadonlySet<string>> =>
  seenAsAsked([view.cluster.incidentKey, ...view.movedBy], 'Jira could not check which of these disputes you can see just now, so nothing was changed. Try again in a minute.');

/** Somebody who may not know of this incident is answered as if it had no card (SPEC 5.5). */
function requireKnown(view: ClusterView, seen: ReadonlySet<string>): void {
  if (!knownTo(behind(view), seen)) throw notOffered(view.cluster.incidentKey);
}

/** These actions cover the whole incident, so only someone who can see all of it may run them (F-12). */
async function requireWholeCluster(view: ClusterView): Promise<void> {
  const visible = await seenBehind(view);
  requireKnown(view, visible);
  if (hiddenBehind(view, visible) > 0) {
    throw new NotAllowedError('This incident includes disputes you do not have access to in Jira. Ask someone who can see all of them to do this.');
  }
}

/** The person confirmed the figures this token stands for. If they are different now, ask again (F-01). */
function requireReviewed(given: string | null, current: string): void {
  if (given !== current) throw new Error('The figures for this incident changed since you reviewed them. Review the updated figures, then confirm again.');
}

/** What a call that works through a list reports: what is left for the next one, and whether it stopped early. */
interface Progress {
  /** Left for the next call. */
  remaining?: number;
  /** Something failed after part was done. */
  stopped?: true;
  /** Records an earlier press left unwritten, written now. */
  recorded?: number;
  /** Changes this press made and did not get to tell about. The page sends them back, so the next call knows them as its own. */
  pending?: string[];
  /** Disputes Jira would not take the note on. */
  notesMissing?: string[];
}

/** The text stored with such a change. `note` goes on each of the disputes named. */
interface Telling {
  id: string;
  at: string;
  action: string;
  detail: Record<string, unknown>;
  note: string | null;
  issueKeys: string[];
  /** The dispute the audit entry is about, when it is about one. */
  about?: string;
}
const telling = (action: string, detail: Record<string, unknown>, note: string | null = null, issueKeys: string[] = [], about?: string): string =>
  JSON.stringify({ id: `${Date.now().toString(36)}${newOwner()}`, at: new Date().toISOString(), action, detail, note, issueKeys, ...(about === undefined ? {} : { about }) } satisfies Telling);

/**
 * Write the audit entry and the notes of one change, then forget it. `again` is for one an earlier call left
 * behind: it may have written some of them, so each is looked for first. `own`: that call was part of the same press.
 * `known` is the ledger as this call read it.
 * Returns the disputes Jira would not take the note on; those are named to the person, not tried for ever.
 */
async function tell(change: UntoldChange, accountId: string, known: readonly LedgerDispute[], again = false, own = false): Promise<string[]> {
  const t = JSON.parse(change.untold) as Telling;
  const written = again && (await isRecorded(t.action, t.id, t.at));
  // Whoever pressed the button first is not stored with the change, so an entry written later says it is one.
  if (!written) await audit(accountId, t.action, t.about ?? null, { ...t.detail, change: t.id, ...(again && !own ? { changedAt: t.at, recordedLater: true } : {}) });
  const missing: string[] = [];
  // A run that stopped right after queueing did not know the work items yet, so those on the order now are told.
  const onOrder = () => known.filter((d) => ordersOf([d]).includes(change.orderId)).flatMap((d) => (d.info ? [d.info.key] : []));
  const toTell = again && t.issueKeys.length === 0 ? onOrder() : t.issueKeys;
  await mapPool(t.note === null ? [] : toTell, NOTES, async (key) => {
    const on = await disputeAt(key, change.orderId, known);
    if (on && again && (await noteThere(on.id, t.note!, t.at))) return;
    if (!on || !(await noteOn(on, t.note!))) missing.push(key);
  });
  await clearUntold(change);
  return missing;
}

/**
 * The work item of the dispute on this order that has, or had, this key. The key may have been stored long ago and
 * lead to another work item by now (D-52). Only one the call's own read does not know is looked up. Null when it is
 * gone, or when Jira cannot say.
 */
async function disputeAt(key: string, orderId: string, known: readonly LedgerDispute[]): Promise<IssueInfo | null> {
  const here = known.find((d) => d.info?.key === key && ordersOf([d]).includes(orderId));
  if (here) return here.info;
  try {
    const [now, onOrder] = await Promise.all([getIssue(key), ledgerRows([orderId]).then(loadDisputes)]);
    return onOrder.find((d) => d.info && d.info.id === now?.id)?.info ?? null;
  } catch (error) {
    console.warn(`Could not look up ${key} for its note`, error);
    return null;
  }
}

const changeId = (change: UntoldChange): string => (JSON.parse(change.untold) as Telling).id;

/** Whether the audit log has this entry, written since then (with a minute to spare for the clock). */
const isRecorded = async (action: string, id: string, since: string): Promise<boolean> =>
  (await execSql('SELECT id FROM audit_log WHERE action = ? AND at >= ? AND CAST(detail AS CHAR) LIKE ? LIMIT 1', action, toSqlTime(new Date(Date.parse(since) - 60_000).toISOString()), `%"${id}"%`)).rows.length > 0;

/** Write an audit entry that a retry must not write again. `id` names what was done, and goes in the entry. */
async function recordOnce(accountId: string, action: string, id: string, since: string, detail: Record<string, unknown>): Promise<void> {
  if (!(await isRecorded(action, id, since))) await audit(accountId, action, null, { ...detail, change: id });
}

/** Whether this note was already posted since then. When that cannot be read it is posted: twice is better than never. */
async function noteThere(issueId: string, note: string, since: string): Promise<boolean> {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueId}/comment?orderBy=-created&maxResults=100`, { headers: JSON_HEADERS });
    if (!res.ok) return false;
    const { comments = [] } = (await res.json()) as { comments?: { created?: string; body?: unknown }[] };
    return comments.some((c) => Date.parse(c.created ?? '') >= Date.parse(since) - 60_000 && adfToText(c.body).includes(note));
  } catch {
    return false;
  }
}

/**
 * Work through refunds one at a time, a bounded number per call: first what an earlier call left untold, then
 * these. A failure after something was done is reported and not thrown, so the page can say what was done. `pending`:
 * the changes among the untold ones that an earlier call of the same press made, which it has counted already.
 */
async function workThrough(
  untold: readonly UntoldChange[],
  jobs: readonly ((tell: (change: UntoldChange) => Promise<void>) => Promise<void>)[],
  accountId: string,
  known: readonly LedgerDispute[],
  changed: () => boolean,
  pending: readonly string[] = [],
): Promise<Progress> {
  const notesMissing: string[] = [];
  let recorded = 0;
  let told = 0;
  const all = [
    ...untold.map((u) => async () => {
      const own = pending.includes(changeId(u));
      notesMissing.push(...(await tell(u, accountId, known, true, own)));
      told += 1;
      if (!own) recorded += 1;
    }),
    ...jobs.map((job) => () => job(async (change) => void notesMissing.push(...(await tell(change, accountId, known))))),
  ];
  let done = 0;
  let stopped = false;
  try {
    for (const job of all.slice(0, REFUND_BATCH)) {
      await job();
      done += 1;
    }
  } catch (error) {
    if (told === 0 && !changed()) throw error;
    console.error('Working through the refund queue stopped part way', error);
    stopped = true;
  }
  return {
    ...(all.length > done ? { remaining: all.length - done } : {}),
    ...(stopped ? { stopped } : {}),
    ...(recorded > 0 ? { recorded } : {}),
    ...(notesMissing.length > 0 ? { notesMissing } : {}),
  };
}

export interface QueueResult extends Progress {
  /** Refunds in the queue when it was filled, whoever queued them. */
  count: number;
  trackingKey: string | null;
  /** Set only by the run that filled the queue: refunds it added, and ones an earlier run queued that it raised. */
  queued?: number;
  raised?: number;
  /** Refunds put on hold, or lowered to what is owed or taken out, now. */
  held?: number;
  reduced?: number;
  /** Stuck refunds that a queued one replaced, cancelled now. */
  cancelled?: number;
  /** Covers what is left of what the person reviewed, for the next call. */
  token?: string;
  /** Work items Jira did not link to the tracking work item. */
  unlinked?: string[];
}

/**
 * Queue refunds for the affected customers who have not disputed, or whose disputes were won, with one tracking work
 * item. Once that is done, the same call only puts right what is queued. Either way it does what the token covers and
 * nothing more: what changed since, also between two calls, is left for a confirmation that names it. With nothing
 * to change no token is needed, so a retry after a lost answer gets the same answer. `pending` is what the call before
 * this one in the same press gave back.
 */
export async function queueClusterRefunds(incidentKey: string, accountId: string, token: string | null, pending: readonly string[] = []): Promise<QueueResult> {
  return withMoneyLock(async () => {
    const { view, accounts, disputes, untold, unfinished } = await clusterFor(incidentKey);
    await requireWholeCluster(view);
    const { incidentId } = view;
    const mine = <T extends { incidentKey: string }>(items: readonly T[]) => items.filter((i) => i.incidentKey === incidentKey);
    const fixes = allFixes(accounts).filter((f) => f.row.incidentKey === incidentKey);
    const { refundsQueued, refundsTracking, refundsTrackingId, refundsUnlinked } = view.actions;
    if (refundsQueued || incidentId === null) {
      // Nothing more to queue, but what an earlier run, or an earlier version, queued may still need putting right.
      if (fixes.length > 0 || view.unfinished > 0) requireReviewed(token, view.queueToken);
      const fixed = await putQueueRight(incidentKey, accountId, accounts, disputes, fixes, mine(unfinished), mine(untold), pending);
      return { count: refundsQueued?.count ?? 0, trackingKey: refundsQueued?.trackingKey ?? null, ...fixed };
    }
    requireReviewed(token, view.queueToken);
    // What an earlier run left untold is told first: a hold below would take its place.
    const earlier = await workThrough(mine(untold), [], accountId, disputes, () => false);
    if (earlier.remaining) return { count: view.queuedRefunds + view.heldRefunds, trackingKey: refundsTracking ?? null, ...earlier };
    const notesMissing = [...(earlier.notesMissing ?? [])];
    const orders = view.plan.proactive;
    const disputesOn = disputesIn(accounts);
    // A retry after a later step failed reuses the tracking work item instead of opening a second one, and one
    // with nobody left to queue only finishes what the earlier try began.
    const made = !refundsTracking && orders.length > 0 ? await createRefundTracking(view, incidentId, incidentKey, orders) : null;
    const trackingKey = refundsTracking ?? made?.key ?? null;
    let toLink = refundsUnlinked;
    if (made) {
      // Recorded as soon as it exists: wherever this run stops, the log says which incident the item was made for.
      // Named by its key as well: one made again, because the first was deleted, gets an entry of its own.
      await recordOnce(accountId, 'cluster-tracking-item', `${refundsLabel(incidentId)}:${made.key}`, EVER, { incidentKey, trackingKey });
      toLink = [incidentKey];
      // Both before linking, and the missing link first, so a stop at any point leaves it to be made.
      await saveAction(incidentId, 'refundsUnlinked', toLink);
      await saveAction(incidentId, 'refundsTracking', made.key, { refundsTrackingId: made.id });
    }
    const linked = await linkTracking({ id: incidentId, key: incidentKey, causeIds: view.causeIds }, made?.id ?? refundsTrackingId, toLink);
    // Creating the work item takes a while, and the processor's records can change under it. Read once more.
    const owedNow = new Set((await affectedBy(incidentKey, disputesOn)).orders.map(sameRefund));
    if (orders.some((o) => !owedNow.has(sameRefund(o)))) requireReviewed(token, 'changed');
    await auditStart(accountId, 'cluster-queue-refunds', { incidentKey, trackingKey, ...view.toQueue });
    const toTell = (orderId: string, issueKeys: string[]) => holdTelling(incidentKey, orderId, 'hold', issueKeys);
    const { added, raised } = await queueProactiveRefunds(incidentKey, orders, accountId, trackingKey, disputesOn, toTell);
    // Anyone who disputed while this was being queued must not be paid twice (F-05).
    const held = await holdDisputedRefunds(incidentKey, toTell);
    // The queued refund replaces the stuck one: left owed, a replay of the refund worker would pay again.
    const cancelled = await cancelReplaced(mine(await unfinishedReplacements()));
    // An earlier try may have queued a refund that the processor paid some or all of since, or that nothing stands
    // behind. Only as confirmed: one that changed since then stays on the page for the next confirmation.
    const confirmed = new Set(fixes.map((f) => correctionsToken([{ ...f, issueKeys: [] }], [])));
    const done = { held: held.length, reduced: 0 };
    for (const stored of (await orderAccounts(await queuedOrders(incidentKey), disputesOn)).values()) {
      // Whatever a dispute asks for was held just now; the won ones say which settlements do not count any more.
      const account = { ...stored, disputes: (disputesOn.get(stored.orderId) ?? []).filter((d) => d.outcome === 'won') };
      for (const f of queueFixes(account).filter((x) => x.row.incidentKey === incidentKey && confirmed.has(correctionsToken([{ ...x, orderId: account.orderId }], [])))) {
        const tellNow = async (change: UntoldChange) => {
          done[f.fix === 'reduce' ? 'reduced' : 'held'] += 1;
          notesMissing.push(...(await tell(change, accountId, disputes)));
        };
        await (f.fix === 'reduce' ? lowerToOwed(account, f.row, f.owed, tellNow) : holdForFix(account.orderId, f, tellNow));
      }
    }
    const counts = await queuedRefundCounts(incidentKey);
    const count = counts.queued + counts.held;
    const result = { count, trackingKey, queued: added, ...(raised > 0 ? { raised } : {}), ...done, cancelled: cancelled.length, ...linked };
    // Before it is marked as done: until then the page offers to finish it, so the entry is never missing for good.
    // A run that changed nothing only finishes one that stopped, which may have written its entry already.
    const id = refundsLabel(incidentId);
    const changedNothing = added + raised + done.held + done.reduced + cancelled.length === 0;
    if (!(changedNothing && (await isRecorded('cluster-queue-refunds', id, EVER)))) await audit(accountId, 'cluster-queue-refunds', null, { incidentKey, ...result, change: id });
    await saveAction(incidentId, 'refundsQueued', { at: new Date().toISOString(), by: accountId, count, trackingKey });
    const { notesMissing: late = [], ...progress } = await workThrough([], held.map((h) => (tellNow: (c: UntoldChange) => Promise<void>) => tellNow(h)), accountId, disputes, () => true);
    notesMissing.push(...late);
    return {
      ...result,
      ...(earlier.recorded ? { recorded: earlier.recorded } : {}),
      ...progress,
      ...(progress.remaining ? { pending: held.slice(-progress.remaining).map(changeId) } : {}),
      ...(notesMissing.length > 0 ? { notesMissing } : {}),
    };
  });
}

/** The labels these entries are found by hold the incident's id, which is never used again. */
const EVER = new Date(60_000).toISOString();

/**
 * Written before many refunds are changed in one go, as what is about to be done and by whom. The entry for what was
 * done follows, made from the result. Where a run stops in between, this one is what the log has.
 */
const auditStart = (accountId: string, action: string, detail: Record<string, unknown>) => audit(accountId, `${action}-started`, null, detail);

/** What is told about a queued refund put on hold: an audit entry, and a note on each dispute it waits for. */
const holdTelling = (incidentKey: string, orderId: string, fix: QueueFix['fix'], issueKeys: string[]): string =>
  telling('cluster-fix-queue', { incidentKey, orderId, fix }, heldRefundNote(orderId, incidentKey), issueKeys);

/** Make the links the tracking work item still misses, and keep the ones Jira would not make. */
async function linkTracking(incident: IncidentRef, trackingId: string | undefined, missing: readonly string[] = []): Promise<{ unlinked?: string[] }> {
  if (trackingId === undefined || missing.length === 0) return named(missing);
  const left = await linkMissing(trackingId, missing, incident);
  await saveAction(incident.id, 'refundsUnlinked', left);
  return named(left);
}

const sameRefund = (o: AffectedOrder) => fingerprint([o.orderId, o.amount, o.currency, [...(o.refundIds ?? [])].sort()]);

/**
 * Bring refunds that are already in the queue under the rule that each amount owed is paid once, whoever queued
 * them (core/account queueFixes): cancel what they replaced, hold the ones that are disputed or that nothing stands
 * behind, then lower the others to what is owed. Each with its own audit entry and note, a few per call. All of it is
 * this incident's own, as confirmed.
 */
async function putQueueRight(incidentKey: string, accountId: string, accounts: ReadonlyMap<string, LoadedAccount>, known: readonly LedgerDispute[], fixes: readonly (QueueFix & { orderId: string })[], replaced: readonly Unfinished[], untold: readonly UntoldChange[], pending: readonly string[]): Promise<Progress & { held: number; reduced: number; cancelled: number; token?: string }> {
  const result = { held: 0, reduced: 0, cancelled: 0 };
  if (replaced.length > 0) {
    const what = { incidentKey, fix: 'cancel-replaced' };
    await auditStart(accountId, 'cluster-fix-queue', { ...what, refundIds: replaced.map((u) => u.refundId).sort() });
    const refundIds = (await cancelReplaced(replaced)).sort();
    result.cancelled = refundIds.length;
    // They are cancelled by now, so the person is told so even when this entry cannot be written: the one above names them.
    if (refundIds.length > 0) await audit(accountId, 'cluster-fix-queue', null, { ...what, refundIds }).catch((error: unknown) => console.error(`Could not record the cancelled refunds of ${incidentKey}`, error));
  }
  const tried = new Set<QueueFix>();
  const ordered = [...fixes.filter((f) => f.fix !== 'reduce'), ...fixes.filter((f) => f.fix === 'reduce')];
  const jobs = ordered.map((f) => async (tellNow: (c: UntoldChange) => Promise<void>) => {
    const counted = (change: UntoldChange) => {
      result[f.fix === 'reduce' ? 'reduced' : 'held'] += 1;
      return tellNow(change);
    };
    await (f.fix === 'reduce' ? lowerToOwed(accounts.get(f.orderId)!, f.row, f.owed, counted) : holdForFix(f.orderId, f, counted));
    tried.add(f);
  });
  const progress = await workThrough(untold, jobs, accountId, known, () => result.held + result.reduced + result.cancelled > 0, pending);
  return { ...result, ...progress, ...(progress.remaining ? { token: correctionsToken(fixes.filter((f) => !tried.has(f)), []) } : {}) };
}

/** Put a queued refund on hold that must not be paid as it stands, with a note on each dispute it waits for. */
async function holdForFix(orderId: string, { row: { incidentKey }, fix, issueKeys }: QueueFix, tellNow: (change: UntoldChange) => Promise<unknown>): Promise<void> {
  const untold = holdTelling(incidentKey, orderId, fix, issueKeys);
  if (await holdQueueRow(incidentKey, orderId, untold)) await tellNow({ incidentKey, orderId, untold });
}

/** A queued refund never pays more than is still owed on the refunds it replaced: lower it, or take it out when nothing is. */
async function lowerToOwed(account: OrderAccount, row: AccountRow, owed: number, tellNow: (change: UntoldChange) => Promise<unknown>): Promise<void> {
  const { orderId } = account;
  const { incidentKey } = row;
  const untold = telling('cluster-fix-queue', { incidentKey, orderId, fix: 'reduce', from: row.amount, to: owed, currency: row.currency });
  const changed = owed > 0 ? await setQueuedAmount(incidentKey, orderId, owed, untold) : await cancelPaid(orderId, row, untold);
  if (changed) await tellNow({ incidentKey, orderId, untold });
}

/** Take a refund the processor already returned out of the queue, recorded so it never counts against a dispute. */
async function cancelPaid(orderId: string, row: AccountRow, untold: string): Promise<boolean> {
  await recordSettlements(orderId, [{ by: BY_PROCESSOR, item: rowItem(row.incidentKey, orderId), amount: row.amount, currency: row.currency }]);
  return cancelQueueRow(row.incidentKey, orderId, untold);
}

/** A work item an action made. */
type MadeByAction = Pick<IssueInfo, 'id' | 'key'>;

/** How long after an attempt that may have created a work item a search that finds nothing is still not believed. */
const INDEX_WAIT_MS = 2 * 60_000;

/**
 * Create a work item at most once for this incident and action, even when an attempt's answer is lost. The
 * attempt is written down first ("intent") and the work item carries a label for this incident, so a retry
 * looks for the label before creating. Jira's search can trail a new work item, so while the last attempt is
 * recent a search that finds nothing makes the retry stop and ask for a little time, never create (D-26).
 */
async function createOnce(incidentId: string, incidentKey: string, intent: 'refundsIntent' | 'costBugIntent', projectKey: string, label: string, create: () => Promise<MadeByAction>): Promise<MadeByAction> {
  const earlier = (await readActions(incidentId))[intent];
  if (earlier) {
    const found = await findIssueByLabel(projectKey, label);
    if (found) return found;
    if (Date.now() - Date.parse(earlier.at) < INDEX_WAIT_MS) {
      throw new Error('An earlier attempt may already have created this work item, and Jira has not listed it yet. Try again in a couple of minutes.');
    }
  }
  await saveAction(incidentId, intent, { at: new Date().toISOString(), incidentKey });
  try {
    return await create();
  } catch (error) {
    // Jira refused it with a 4xx: nothing was created, so the next try need not wait.
    if (error instanceof JiraError && error.status >= 400 && error.status < 500) await kvs.delete(`${actionsKey(incidentId)}:${intent}`);
    throw error;
  }
}

/** Removal looks for these too: an attempt whose answer was lost may have made the work item. */
export const refundsLabel = (incidentId: string) => `exhibita-refunds-${incidentId}`;
export const bugLabel = (incidentId: string) => `exhibita-bug-${incidentId}`;

async function createRefundTracking(view: ClusterView, incidentId: string, incidentKey: string, orders: ClusterPlan['proactive']): Promise<MadeByAction> {
  const { refunds, customers, total } = queueFigures(orders);
  const sources = await getSources();
  const projectKey = sources.ticketProjectKey ?? (await getConfig()).projectKey;
  const type = await workTypeFor(projectKey, 'Task');
  const listed = (o: AffectedOrder) => `${o.orderId} · ${o.customer} · ${formatMoney({ amount: o.amount, currency: o.currency })}`;
  const lines = orders.slice(0, 25).map(listed);
  const holdFirst = view.toQueue.holdFirst?.length ?? 0;
  return createOnce(incidentId, incidentKey, 'refundsIntent', projectKey, refundsLabel(incidentId), async () => {
    const result = await createIssuesBulk(
      [
        {
          fields: {
            project: { key: projectKey },
            issuetype: { id: type.id },
            summary: `Proactive refunds for ${incidentKey}: ${refunds === customers ? '' : `${plural(refunds, 'refund')} for `}${plural(customers, 'customer')}, ${total}`,
            description: adfParagraphs(
              [
                holdFirst === 0
                  ? `${plural(customers, 'customer')} ${wasOrWere(customers)} affected by ${incidentKey} and ${byCount(customers, 'has', 'have')} not disputed. Refunding them now avoids ${plural(refunds, 'possible dispute')} and ${byCount(refunds, 'its fee', 'their fees')}.`
                  : `${plural(customers, 'customer')} ${wasOrWere(customers)} affected by ${incidentKey} and ${byCount(customers, 'is', 'are')} still owed a refund. ${plural(holdFirst, 'refund')} ${byCount(holdFirst, 'goes', 'go')} on hold first, because the dispute was won, and ${byCount(holdFirst, 'is', 'are')} released with the held refunds on the Exhibita page.`,
                'Each queued refund replaces the customer\'s stuck refund, which Exhibita has cancelled so a replay of the refund worker cannot pay twice.',
                'The full list is in the Exhibita refund queue. First orders:',
                ...lines,
                orders.length > lines.length ? `and ${orders.length - lines.length} more.` : '',
                ...(view.plan.notQueued.length > 0
                  ? ['The refund queue does not cover these. Pay these by hand:', ...view.plan.notQueued.map(listed)]
                  : []),
                ...(view.plan.toCheck.length > 0
                  ? ['Check at the processor before paying, because a credit may have paid these already:', ...view.plan.toCheck.map((o) => `${o.orderId} · ${o.customer} · up to ${formatMoney({ amount: o.amount, currency: o.currency })}`)]
                  : []),
              ].join('\n'),
            ),
            labels: ['exhibita', 'proactive-refund', refundsLabel(incidentId)],
          },
        },
      ],
      api.asUser(),
    );
    const created = result.created[0];
    if (!created) {
      await kvs.delete(`${actionsKey(incidentId)}:refundsIntent`);
      throw new Error(`Jira refused the tracking work item: ${result.errors[0] ?? 'unknown error'}`);
    }
    return created;
  });
}

/** File the cost bug on the deploy (or the incident when no deploy is linked). */
export async function fileCostBug(incidentKey: string, accountId: string, token: string | null): Promise<{ key: string; unlinked?: string[] }> {
  const view = (await buildClusters(only(incidentKey))).views[0];
  const incidentId = view?.incidentId ?? null;
  // A card kept only for its held refunds has no cost to report.
  if (!view) throw notOffered(incidentKey);
  await requireWholeCluster(view);
  if (incidentId === null || view.disputes.length === 0) throw notOffered(incidentKey);
  if (view.actions.costBug && !view.actions.costBug.unlinked?.length) return { key: view.actions.costBug.key };
  if (!view.actions.costBug) requireReviewed(token, view.plan.tokens.bug);
  return withLock(`cluster:${incidentId}:bug`, 1, () => fileCostBugLocked(view, incidentId, incidentKey, accountId));
}

async function fileCostBugLocked(view: ClusterView, incidentId: string, incidentKey: string, accountId: string): Promise<{ key: string; unlinked?: string[] }> {
  const actions = await readActions(incidentId);
  const incident = { id: incidentId, key: incidentKey, causeIds: view.causeIds };
  if (actions.costBug) return linkBug(incident, actions.costBug);
  const sources = await getSources();
  const culprit = view.cluster.deployKey ?? incidentKey;
  const projectKey = (view.cluster.deployKey ? sources.deployProjectKey : sources.incidentProjectKey) ?? culprit.split('-')[0]!;
  const type = await workTypeFor(projectKey, 'Bug');
  const { id, key } = await createOnce(incidentId, incidentKey, 'costBugIntent', projectKey, bugLabel(incidentId), async () => {
    const result = await createIssuesBulk(
      [{ fields: { project: { key: projectKey }, issuetype: { id: type.id }, summary: view.plan.costBug.summary, description: adfParagraphs(view.plan.costBug.description), labels: ['exhibita', 'dispute-cost', bugLabel(incidentId)] } }],
      api.asUser(),
    );
    const created = result.created[0];
    if (!created) {
      await kvs.delete(`${actionsKey(incidentId)}:costBugIntent`);
      throw new Error(`Jira refused the cost bug: ${result.errors[0] ?? 'unknown error'}`);
    }
    return created;
  });
  // Before it is saved: until then the page offers to file it, and the retry finds this bug by its label.
  await recordOnce(accountId, 'cluster-cost-bug', `${bugLabel(incidentId)}:${key}`, EVER, { incidentKey, key });
  // Saved before linking, so a failure after this point never files a second bug.
  const filed = { at: new Date().toISOString(), by: accountId, key, id, unlinked: [...new Set([culprit, incidentKey])] };
  await saveAction(incidentId, 'costBug', filed);
  return linkBug(incident, filed);
}

/**
 * Ask Jira again for the links it did not make, to the cost bug and to the refund tracking work item, and change
 * nothing else. Each is tried whatever became of the other, and whether or not the incident still has disputes.
 */
export async function addMissingLinks(incidentKey: string): Promise<{ unlinked?: string[] }> {
  const view = (await buildClusters(only(incidentKey))).views[0];
  const incidentId = view?.incidentId ?? null;
  if (!view || incidentId === null) throw notOffered(incidentKey);
  await requireWholeCluster(view);
  const incident = { id: incidentId, key: incidentKey, causeIds: view.causeIds };
  // Each under the lock of the action that writes its record, and read again inside it.
  const tries = await Promise.allSettled([
    withLock(`cluster:${incidentId}:bug`, 1, async () => {
      const { costBug } = await readActions(incidentId);
      return costBug ? linkBug(incident, costBug) : {};
    }),
    withMoneyLock(async () => {
      const { refundsTrackingId, refundsUnlinked } = await readActions(incidentId);
      return linkTracking(incident, refundsTrackingId, refundsUnlinked);
    }),
  ]);
  const failed = tries.find((t) => t.status === 'rejected');
  if (failed) throw failed.reason;
  return named([...new Set(tries.flatMap((t) => (t.status === 'fulfilled' ? ((t.value as { unlinked?: string[] }).unlinked ?? []) : [])))]);
}

/** Make the links the cost bug still misses, and keep the ones Jira would not make, so the page can name them. */
async function linkBug(incident: IncidentRef, bug: NonNullable<ClusterActions['costBug']>): Promise<{ key: string; unlinked?: string[] }> {
  const { unlinked = [], ...filed } = bug;
  if (unlinked.length === 0 || !bug.id) return { key: bug.key, ...named(unlinked) };
  const left = await linkMissing(bug.id, unlinked, incident);
  await saveAction(incident.id, 'costBug', { ...filed, ...named(left) });
  return { key: bug.key, ...named(left) };
}

export interface SettleResult extends Progress {
  released: number;
  cancelled: number;
  /** Covers what is left of what the person reviewed, for the next call. */
  token?: string;
}

/**
 * Settle the held refunds of an incident whose disputes have ended (D-27): release those whose disputes were
 * all won, cancel those the chargeback already paid, leave the rest. Only on confirmation, only for someone who
 * can see the whole cluster, and checked against what Jira, storage and the processor's records say now, so a
 * dispute that changed, or a credit that arrived, since the page was drawn stops it. One refund at a time, each
 * with its audit entry and note straight after it, a few per call: the token returned is for the reviewed
 * refunds not settled yet, so anything that changes between two calls still stops the next one.
 */
export async function settleHeld(incidentKey: string, accountId: string, token: string | null): Promise<SettleResult> {
  return withMoneyLock(async () => {
    const { view, accounts, disputes, untold } = await clusterFor(incidentKey);
    await requireWholeCluster(view);
    requireReviewed(token, view.heldToken);
    const { rows, decisions } = heldState(accounts, incidentKey);
    const settled = new Set<string>();
    const result = { released: 0, cancelled: 0 };
    const jobs = decisions.filter((d) => d.action !== 'wait').map((d) => async (tellNow: (c: UntoldChange) => Promise<void>) => {
      const change = await settleOne(accounts.get(d.orderId)!, d, incidentKey);
      if (!change) return;
      settled.add(d.orderId);
      result[d.action === 'release' ? 'released' : 'cancelled'] += 1;
      await tellNow({ incidentKey, orderId: d.orderId, untold: change });
    });
    const progress = await workThrough(untold.filter((u) => u.incidentKey === incidentKey), jobs, accountId, disputes, () => settled.size > 0);
    const left = <T extends { orderId: string }>(items: readonly T[]) => items.filter((i) => !settled.has(i.orderId));
    return { ...result, ...progress, ...(progress.remaining ? { token: heldToken(left(rows), left(decisions)) } : {}) };
  });
}

/** Carry out one decision. Returns what is to be told about it, or null when the refund could not be changed after all. */
async function settleOne(account: OrderAccount, d: Exclude<HeldDecision, { action: 'wait' }>, incidentKey: string): Promise<string | null> {
  const { orderId } = d;
  const row = account.rows.find((r) => r.incidentKey === incidentKey)!;
  const note = settledNote(d, incidentKey);
  if (d.action === 'release') {
    const change = telling('cluster-settle-held', { incidentKey, orderId, released: 1, cancelled: 0 }, note, d.issueKeys);
    return (await releaseRefund(account, incidentKey, row.amount, row.currency, change)) ? change : null;
  }
  // What a person decided is recorded as that, also when a later call finishes it.
  const change = d.why === 'person'
    ? telling('cluster-settle-by-hand', { incidentKey, orderId, choice: 'cancel', released: null }, note, d.issueKeys)
    : telling('cluster-settle-held', { incidentKey, orderId, released: 0, cancelled: 1, why: d.why }, note, d.issueKeys);
  if (d.settles.length > 0) await recordSettlements(orderId, d.settles);
  const recorded = d.settles.length > 0 || account.settled.some((s) => s.item === rowItem(incidentKey, orderId));
  return (recorded ? await cancelQueueRow(incidentKey, orderId, change) : await cancelPaid(orderId, row, change)) ? change : null;
}

/**
 * Put one held refund back in the queue, unless a dispute this decision did not know about is on the order.
 * The database checks as it writes, and the ledger is read again after: intake records a dispute before it
 * looks for a refund to hold, so one of the two always sees the other.
 */
async function releaseRefund(account: OrderAccount, incidentKey: string, amount: number, currency: string, untold: string): Promise<boolean> {
  const decided = account.disputes.map((d) => d.id);
  const elsewhere = account.disputes.flatMap((d) => (d.returnedElsewhere ? [d.id] : []));
  if (!(await releaseQueueRow(incidentKey, account.orderId, amount, currency, decided, untold, elsewhere))) return false;
  if ((await ledgerRows([account.orderId])).every((r) => decided.includes(r.externalId))) return true;
  await holdQueueRow(incidentKey, account.orderId, null);
  return false;
}

/**
 * Finish one held refund that no rule can decide: a person releases what is still owed, never more, or
 * cancels it. What the disputes already paid of it is written down first, so it is never counted again.
 */
export async function settleByHand(incidentKey: string, accountId: string, orderId: string, choice: 'release' | 'cancel', token: string | null): Promise<{ released: string | null; notesMissing?: string[] }> {
  return withMoneyLock(async () => {
    const { view, accounts, disputes, untold } = await clusterFor(incidentKey);
    await requireWholeCluster(view);
    const shown = view.byHand.find((b) => b.orderId === orderId);
    requireReviewed(token, shown?.token ?? 'changed');
    const account = accounts.get(orderId)!;
    const row = account.rows.find((r) => r.incidentKey === incidentKey)!;
    const decision = heldState(accounts, incidentKey).decisions.find((d) => d.orderId === orderId);
    if (!shown || decision?.action !== 'wait') throw new Error('This refund no longer needs a decision by hand. Reload the page.');
    // This change will take the place of an earlier one on the same refund, so that one is told first.
    for (const u of untold) if (u.incidentKey === incidentKey && u.orderId === orderId) await tell(u, accountId, disputes, true);
    const released = choice === 'release' ? shown.release : null;
    const change = telling('cluster-settle-by-hand', { incidentKey, orderId, choice, released }, byHandNote(orderId, incidentKey, released), decision.issueKeys);
    if (choice === 'release') {
      if (!decision.release) throw new Error('Nothing is left to release on this refund. Cancel it instead.');
      await recordSettlements(orderId, decision.settles);
      if (!(await releaseRefund(account, incidentKey, decision.release, row.currency, change))) throw new Error('A new dispute arrived on this order, so the refund stays on hold. Reload the page to see it.');
    } else {
      await recordSettlements(orderId, [...decision.settles, cancelledByPerson(account, row, decision.settles)]);
      await cancelQueueRow(incidentKey, orderId, change);
    }
    // The refund is settled. What cannot be told now stays listed on the page, to be written by the next press.
    const notesMissing = await tell({ incidentKey, orderId, untold: change }, accountId, disputes).catch((error: unknown) => {
      console.error(`Could not record what was decided on ${orderId}`, error);
      return [];
    });
    return { released, ...(notesMissing.length > 0 ? { notesMissing } : {}) };
  });
}

/**
 * The cluster a dispute belongs to, if an incident is explicitly linked to it and to others. Found by the work
 * item's id, which survives a move. `unread` are the other disputes whose evidence was not all read, closed
 * ones too, as those count in a cluster's totals: they are in no cluster yet, and may belong in this one.
 * `sharing` are the disputes tied to it by an incident that has no card, because it can no longer be read, and
 * `otherCards` counts the incidents beside the one in `view` that have a card with this dispute.
 */
export async function clusterForIssue(issueId: string): Promise<{ view: ClusterView | null; otherCards: number; unread: string[]; sharing: string[] }> {
  const keyIn = (ledger: readonly LedgerDispute[]) => ledger.find((d) => d.info?.id === issueId)?.info?.key;
  // One dispute is no group: such a card is kept only to settle its refunds.
  const groups = (c: Cluster, key: string | undefined) => c.disputes.length > 1 && c.disputes.some((d) => d.issueKey === key);
  const { views, disputes, cases } = await buildClusters((c, ledger) => groups(c, keyIn(ledger)));
  const key = keyIn(disputes);
  const cards = views.filter((v) => groups(v.cluster, key));
  const unread = disputes.filter((d) => notAllRead(d) && d.info!.key !== key).map((d) => d.info!.key);
  const shown = new Set(cards.map((v) => v.cluster.incidentKey));
  return { view: cards[0] ?? null, otherCards: Math.max(0, cards.length - 1), unread, sharing: key === undefined ? [] : sharedUnread(cases, key, shown) };
}

/** Of these work items, the ones the asking user can see, as Jira itself decides and under their current keys. */
const seenByUser = async (keys: readonly string[]): Promise<Set<string>> => new Set((await fetchIssues(keys, api.asUser())).keys());

/**
 * The same under the keys that were asked for. Jira answers for a work item that was moved under its new key, so
 * only when a key nobody asked for comes back are the missing ones asked for one by one. An error, in the words of
 * `failed`, when Jira cannot say: that is not "none".
 */
export async function seenAsAsked(keys: readonly string[], failed = 'Jira could not check which disputes you can see just now. Try again in a minute.'): Promise<Set<string>> {
  const asked = new Set(keys);
  if (asked.size === 0) return asked;
  const seen = await seenByUser([...asked]).catch(cannotCheck(failed));
  if ([...seen].every((key) => asked.has(key))) return seen;
  const missing = [...asked].filter((key) => !seen.has(key));
  const moved = await mapPool(missing, SINGLE_READS, async (key) => ((await getIssue(key, api.asUser())) ? key : null)).catch(cannotCheck(failed));
  return new Set([...asked].filter((key) => seen.has(key) || moved.includes(key)));
}

/** For keys that are simply left out, under their current ones: when Jira cannot say, none can be seen. */
export const visibleToUser = (keys: readonly string[]): Promise<Set<string>> => seenByUser(keys).catch(() => new Set<string>());
