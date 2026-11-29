// The systemic view (M3): disputes grouped under the incident behind them, the blast radius, and the
// three confirmed actions. Decisions come from src/core (clusterDisputes, blastRadius,
// planClusterActions); this file only reads the inputs and carries out a confirmed plan (D-06).

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { blastRadius, clusterDisputes, type BlastRadius, type Cluster, type DisputeCase } from '../core/cluster/cluster';
import { formatMoney, planClusterActions, type ClusterPlan } from '../core/cluster/plan';
import { whyWeLose, type LossInsight } from '../core/insights';
import { isAcceptedStatus } from '../core/setup/workflow';
import { chooseWorkType, type WorkTypeOption } from '../core/intake/issue-type';
import { minor } from '../core/types';
import { getSources } from './collect-input';
import { getConfig } from './config';
import { JiraError } from './jira';
import { addComment, adfParagraphs, createIssuesBulk } from './jira-setup';
import { readStoredRecord } from './records';
import { affectedOrdersFor, allLedgerIssues, cancelQueuedRefunds, claimAction, releaseAction, getOutcomes, owedRefundIds, queueProactiveRefunds, queuedRefundCount, settledRefundIds, voidRefunds } from './store';

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };
/** Per your processor agreement; shown as an assumption on the page. */
export const DISPUTE_FEE_MINOR = 1500;
export const ANALYST_MINUTES_PER_DISPUTE = 25;
const ACCEPT_BATCH = 6;

/** What has been done to a cluster, so each action runs once and the page can show it. */
interface ClusterActions {
  accepted?: { at: string; by: string; count: number };
  refundsQueued?: { at: string; by: string; count: number; trackingKey: string | null };
  costBug?: { at: string; by: string; key: string };
  /** The tracking work item, saved as soon as it exists, so a retry after a later failure reuses it. */
  refundsTracking?: string;
}

/** One call at a time per cluster action, claimed atomically in SQL; a crashed call's claim expires. */
const CLAIM_STALE_MS = 90_000;
async function withActionLock<T>(incidentId: string, action: string, fn: () => Promise<T>): Promise<T> {
  const key = `cluster:${incidentId}:${action}`;
  if (!(await claimAction(key, CLAIM_STALE_MS))) throw new Error('This is already being done, perhaps by someone else. Reload the page in a minute to see the result.');
  try {
    return await fn();
  } finally {
    await releaseAction(key).catch(() => undefined);
  }
}

/**
 * Keyed by the incident's issue id, not its key: a rebuilt demo can reuse the key INC-1 for a new issue,
 * and its cluster must not inherit the old one's actions (found live, 27 Nov).
 */
const actionsKey = (incidentId: string) => `cluster:${incidentId}`;

interface IssueInfo {
  id: string;
  key: string;
  summary: string;
  done: boolean;
  status: string;
}

type FetchedIssue = { id: string; key: string; fields: { summary?: string; status?: { name: string; statusCategory?: { key: string } } } };

/**
 * Read work items by key, live. Unlike a JQL "key in (...)" search, a deleted key is reported on its own
 * instead of failing the whole request, and nothing depends on the search index catching up.
 */
async function bulkFetch(keys: readonly string[], as: 'app' | 'user'): Promise<Map<string, IssueInfo>> {
  const out = new Map<string, IssueInfo>();
  for (let i = 0; i < keys.length; i += 100) {
    const batch = keys.slice(i, i + 100);
    const requester = as === 'user' ? api.asUser() : api.asApp();
    const res = await requester.requestJira(route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ issueIdsOrKeys: batch, fields: ['summary', 'status'] }),
    });
    const text = await res.text();
    if (!res.ok) throw new JiraError('Reading work items', res.status, text);
    for (const issue of (JSON.parse(text) as { issues?: FetchedIssue[] }).issues ?? []) {
      out.set(issue.key, {
        id: issue.id,
        key: issue.key,
        summary: issue.fields.summary ?? issue.key,
        done: issue.fields.status?.statusCategory?.key === 'done',
        status: issue.fields.status?.name ?? '',
      });
    }
  }
  return out;
}

/** Every dispute in the ledger with its stored (authoritative) evidence. Issue properties are never read. */
async function loadCases(): Promise<{ cases: DisputeCase[]; issues: Map<string, IssueInfo>; disputedOrders: Set<string> }> {
  const ledger = await allLedgerIssues();
  const issues = await bulkFetch(ledger.map((l) => l.issueKey), 'app');
  const cases: DisputeCase[] = [];
  // In batches, so a large ledger does not fire hundreds of storage reads at once.
  for (let i = 0; i < ledger.length; i += 20) {
    const batch = await Promise.all(
      ledger.slice(i, i + 20).map(async (l): Promise<DisputeCase | null> => {
        const info = issues.get(l.issueKey);
        if (!info) return null;
        const record = await readStoredRecord(info.id);
        if (!record) return null;
        return { issueKey: l.issueKey, orderId: record.dispute.orderId, customer: record.dispute.customer, amount: record.dispute.amount, currency: record.dispute.currency, evidence: record.evidence };
      }),
    );
    cases.push(...batch.filter((c): c is DisputeCase => c !== null));
  }
  // Every disputed order, including disputes whose evidence could not be loaded and so are in no cluster.
  const disputedOrders = new Set(ledger.map((l) => l.orderId).filter((o): o is string => o !== null));
  return { cases, issues, disputedOrders };
}

/**
 * Id and title of each issue, read directly rather than through search: the search index can lag behind
 * issues created moments ago, which left the page without titles right after a rebuild.
 */
async function issuesByKey(keys: readonly string[]): Promise<Map<string, { id: string; summary: string }>> {
  const found = await Promise.all(
    keys.map(async (key) => {
      const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=summary`, { headers: JSON_HEADERS });
      if (!res.ok) return null;
      const body = (await res.json()) as { id: string; fields: { summary?: string } };
      return [key, { id: body.id, summary: body.fields.summary ?? key }] as const;
    }),
  );
  return new Map(found.filter((f): f is NonNullable<typeof f> => f !== null));
}

export interface ClusterView {
  cluster: Cluster;
  incidentId: string;
  blast: BlastRadius;
  plan: ClusterPlan;
  incidentTitle: string | null;
  deployTitle: string | null;
  disputes: { issueKey: string; amount: number; currency: string; status: string; done: boolean }[];
  openToAccept: number;
  /** Refunds still owed on disputes already accepted (here or by hand in Jira), which accepting must cancel. */
  pendingRepairs: number;
  actions: ClusterActions;
  queuedRefunds: number;
  labels: { disputed: string; cost: string; owed: string };
}

export interface SystemicView {
  clusters: ClusterView[];
  insights: LossInsight[];
  assumptions: { disputeFee: string; analystMinutesPerDispute: number };
}

async function buildClusters(): Promise<{ views: ClusterView[]; cases: DisputeCase[] }> {
  const { cases, issues, disputedOrders } = await loadCases();
  const clusters = clusterDisputes(cases);
  const linked = await issuesByKey([...new Set(clusters.flatMap((c) => [c.incidentKey, ...(c.deployKey ? [c.deployKey] : [])]))]);
  const views = await Promise.all(
    clusters.map(async (cluster): Promise<ClusterView> => {
      const affected = (await affectedOrdersFor(cluster.incidentKey)).map((o) => ({ ...o, amount: minor(o.amount) }));
      const blast = blastRadius(cluster, affected, { disputeFee: minor(DISPUTE_FEE_MINOR), analystMinutesPerDispute: ANALYST_MINUTES_PER_DISPUTE, disputedOrders });
      const incident = linked.get(cluster.incidentKey);
      const incidentId = incident?.id ?? cluster.incidentKey;
      const incidentTitle = incident?.summary ?? null;
      const deployTitle = cluster.deployKey ? (linked.get(cluster.deployKey)?.summary ?? null) : null;
      const plan = planClusterActions(cluster, cases, blast, { ...(incidentTitle ? { incidentTitle } : {}), ...(deployTitle ? { deployTitle } : {}) });
      const disputes = cluster.disputes.map((d) => {
        const info = issues.get(d.issueKey);
        return { issueKey: d.issueKey, amount: d.amount, currency: d.currency, status: info?.status ?? '', done: info?.done ?? false };
      });
      return {
        cluster,
        incidentId,
        blast,
        plan,
        incidentTitle,
        deployTitle,
        disputes,
        openToAccept: disputes.filter((d) => !d.done).length,
        pendingRepairs: (await owedRefundIds(plan.accept.filter((a) => isAcceptedStatus(issues.get(a.issueKey)?.status ?? '')).flatMap((a) => a.refundIds))).size,
        actions: (await kvs.get<ClusterActions>(actionsKey(incidentId))) ?? {},
        queuedRefunds: await queuedRefundCount(cluster.incidentKey),
        labels: { disputed: formatMoney(cluster.totals), cost: formatMoney(blast.disputeCostSoFar), owed: formatMoney(blast.proactiveRefundTotals) },
      };
    }),
  );
  return { views, cases };
}

export async function systemicView(): Promise<SystemicView> {
  const [{ views }, outcomes] = await Promise.all([buildClusters(), getOutcomes()]);
  return {
    clusters: views,
    insights: whyWeLose(outcomes),
    assumptions: { disputeFee: formatMoney({ amount: minor(DISPUTE_FEE_MINOR), currency: 'USD' }), analystMinutesPerDispute: ANALYST_MINUTES_PER_DISPUTE },
  };
}

async function clusterView(incidentKey: string): Promise<ClusterView> {
  const { views } = await buildClusters();
  const view = views.find((v) => v.cluster.incidentKey === incidentKey);
  if (!view) throw new Error(`No cluster of disputes is linked to ${incidentKey} any more.`);
  return view;
}

export interface AcceptStepResult {
  accepted: string[];
  /** Disputes left alone this time, with the reason; the rest of the cluster carries on. */
  skipped: { issueKey: string; why: string }[];
  /** Stuck refunds cancelled on disputes accepted earlier, here or by hand in Jira. */
  repaired: number;
  remaining: number;
}

/**
 * Accept the next few open disputes in the cluster as the user, comment on each, and cancel their stuck
 * refunds. Called repeatedly until nothing is left, so each call stays inside the time limit. Statuses are
 * read live, so a dispute accepted a moment ago is never tried again.
 */
export async function acceptClusterStep(incidentKey: string, accountId: string): Promise<AcceptStepResult> {
  const view = await clusterView(incidentKey);
  const statusOf = (key: string) => view.disputes.find((d) => d.issueKey === key);

  // Settle first what was accepted but not cancelled: by an earlier call that failed half way, or by
  // someone accepting in Jira directly. Cancelling is idempotent, and skipping it could pay twice.
  const alreadyAccepted = view.plan.accept.filter((a) => isAcceptedStatus(statusOf(a.issueKey)?.status ?? ''));
  const repaired = await voidRefunds(alreadyAccepted.flatMap((a) => a.refundIds), `Settled by accepting the chargeback (${incidentKey} cluster)`);
  await cancelQueuedRefunds(alreadyAccepted.flatMap((a) => (a.orderId ? [a.orderId] : [])));

  const open = view.plan.accept.filter((a) => statusOf(a.issueKey) && !statusOf(a.issueKey)!.done);
  const accepted: string[] = [];
  const skipped: AcceptStepResult['skipped'] = [];
  let examined = 0;
  for (const item of open) {
    if (accepted.length >= ACCEPT_BATCH) break;
    examined += 1;
    // The stored evidence can be older than the refund ledger. If a refund reached the card since, the
    // customer already has the money and accepting would pay them twice.
    const settled = [...(await settledRefundIds(item.refundIds))];
    if (settled.length > 0) {
      skipped.push({ issueKey: item.issueKey, why: `refund ${settled.join(', ')} has reached the card since the evidence was collected. Collect the evidence again and decide this one by hand.` });
      continue;
    }
    const tr = await api.asUser().requestJira(route`/rest/api/3/issue/${item.issueKey}/transitions`, { headers: JSON_HEADERS });
    if (!tr.ok) {
      skipped.push({ issueKey: item.issueKey, why: `Jira would not show its transitions to you (HTTP ${tr.status}), so it was left alone.` });
      continue;
    }
    const transition = ((await tr.json()) as { transitions: { id: string; name: string }[] }).transitions.find((t) => t.name === 'Accept dispute');
    if (!transition) {
      skipped.push({ issueKey: item.issueKey, why: `it cannot be accepted from its status "${statusOf(item.issueKey)?.status ?? 'unknown'}" (for example, it was already submitted to the network).` });
      continue;
    }
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${item.issueKey}/transitions`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ transition: { id: transition.id } }),
    });
    if (!res.ok) throw new JiraError(`Accepting ${item.issueKey}`, res.status, await res.text());
    // Only once the chargeback is accepted does it settle the amount, so only then is the stuck refund
    // cancelled, and the order taken out of the proactive queue. A failure here is repaired next time.
    await voidRefunds(item.refundIds, `Settled by accepting the chargeback on ${item.issueKey}`);
    if (item.orderId) await cancelQueuedRefunds([item.orderId]);
    await addComment(item.issueKey, item.comment, api.asUser());
    accepted.push(item.issueKey);
  }
  const remaining = open.length - examined;
  if (remaining === 0) {
    const actions = (await kvs.get<ClusterActions>(actionsKey(view.incidentId))) ?? {};
    actions.accepted = { at: new Date().toISOString(), by: accountId, count: alreadyAccepted.length + accepted.length };
    await kvs.set(actionsKey(view.incidentId), actions);
  }
  return { accepted, skipped, repaired: repaired.length, remaining };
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

async function relate(fromKey: string, toKey: string): Promise<void> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issueLink`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ type: { name: 'Relates' }, inwardIssue: { key: fromKey }, outwardIssue: { key: toKey } }),
  });
  if (!res.ok) console.warn(`Could not link ${fromKey} to ${toKey}`, res.status);
}

/** Queue refunds for the affected customers who have not disputed, with one tracking work item. */
export async function queueClusterRefunds(incidentKey: string, accountId: string): Promise<{ count: number; trackingKey: string | null }> {
  const view = await clusterView(incidentKey);
  if (view.actions.refundsQueued) return { count: view.actions.refundsQueued.count, trackingKey: view.actions.refundsQueued.trackingKey };
  return withActionLock(view.incidentId, 'refunds', () => queueRefundsLocked(view, incidentKey, accountId));
}

async function queueRefundsLocked(view: ClusterView, incidentKey: string, accountId: string): Promise<{ count: number; trackingKey: string | null }> {
  const actions = (await kvs.get<ClusterActions>(actionsKey(view.incidentId))) ?? {};
  if (actions.refundsQueued) return { count: actions.refundsQueued.count, trackingKey: actions.refundsQueued.trackingKey };
  const orders = view.plan.proactive;
  // A retry after a later step failed reuses the tracking work item instead of opening a second one.
  const trackingKey = actions.refundsTracking ?? (await createRefundTracking(view, incidentKey, orders));
  if (!actions.refundsTracking) {
    actions.refundsTracking = trackingKey;
    await kvs.set(actionsKey(view.incidentId), actions);
    await relate(incidentKey, trackingKey);
  }
  await queueProactiveRefunds(incidentKey, orders, accountId, trackingKey);
  // The queued refund replaces the stuck one: left owed, a replay of the refund worker would pay again.
  await voidRefunds(
    orders.flatMap((o) => (o.refundId ? [o.refundId] : [])),
    `Replaced by a proactive refund (${incidentKey}, tracked in ${trackingKey})`,
  );
  actions.refundsQueued = { at: new Date().toISOString(), by: accountId, count: orders.length, trackingKey };
  await kvs.set(actionsKey(view.incidentId), actions);
  return { count: orders.length, trackingKey };
}

async function createRefundTracking(view: ClusterView, incidentKey: string, orders: ClusterPlan['proactive']): Promise<string> {
  const sources = await getSources();
  const projectKey = sources.ticketProjectKey ?? (await getConfig()).projectKey;
  const type = await workTypeFor(projectKey, 'Task');
  const lines = orders.slice(0, 25).map((o) => `${o.orderId} · ${o.customer} · ${formatMoney({ amount: o.amount, currency: o.currency })}`);
  const result = await createIssuesBulk(
    [
      {
        fields: {
          project: { key: projectKey },
          issuetype: { id: type.id },
          summary: `Proactive refunds for ${incidentKey}: ${orders.length} customers, ${view.labels.owed}`,
          description: adfParagraphs(
            [
              `${orders.length} customers were affected by ${incidentKey}${view.incidentTitle ? ` (${view.incidentTitle})` : ''} and have not disputed. Refunding them now avoids ${orders.length} possible disputes and their fees.`,
              'Each queued refund replaces the customer\'s stuck refund, which Exhibita has cancelled so a replay of the refund worker cannot pay twice.',
              'The full list is in the Exhibita refund queue. First orders:',
              ...lines,
              orders.length > lines.length ? `and ${orders.length - lines.length} more.` : '',
            ].join('\n'),
          ),
          labels: ['exhibita', 'proactive-refund'],
        },
      },
    ],
    api.asUser(),
  );
  const created = result.created[0]?.key;
  if (!created) throw new Error(`Jira refused the tracking work item: ${result.errors[0] ?? 'unknown error'}`);
  return created;
}

/** File the cost bug on the deploy (or the incident when no deploy is linked). */
export async function fileCostBug(incidentKey: string, accountId: string): Promise<{ key: string }> {
  const view = await clusterView(incidentKey);
  if (view.actions.costBug) return { key: view.actions.costBug.key };
  return withActionLock(view.incidentId, 'bug', () => fileCostBugLocked(view, incidentKey, accountId));
}

async function fileCostBugLocked(view: ClusterView, incidentKey: string, accountId: string): Promise<{ key: string }> {
  const actions = (await kvs.get<ClusterActions>(actionsKey(view.incidentId))) ?? {};
  if (actions.costBug) return { key: actions.costBug.key };
  const sources = await getSources();
  const culprit = view.cluster.deployKey ?? incidentKey;
  const projectKey = (view.cluster.deployKey ? sources.deployProjectKey : sources.incidentProjectKey) ?? culprit.split('-')[0]!;
  const type = await workTypeFor(projectKey, 'Bug');
  const result = await createIssuesBulk(
    [{ fields: { project: { key: projectKey }, issuetype: { id: type.id }, summary: view.plan.costBug.summary, description: adfParagraphs(view.plan.costBug.description), labels: ['exhibita', 'dispute-cost'] } }],
    api.asUser(),
  );
  const key = result.created[0]?.key;
  if (!key) throw new Error(`Jira refused the cost bug: ${result.errors[0] ?? 'unknown error'}`);
  // Saved before linking, so a failure after this point never files a second bug.
  actions.costBug = { at: new Date().toISOString(), by: accountId, key };
  await kvs.set(actionsKey(view.incidentId), actions);
  await relate(culprit, key);
  if (culprit !== incidentKey) await relate(incidentKey, key);
  return { key };
}

/** The cluster a dispute belongs to, if an incident is explicitly linked to it and to others. */
export async function clusterForIssue(issueKey: string): Promise<ClusterView | null> {
  const { views } = await buildClusters();
  return views.find((v) => v.cluster.disputes.some((d) => d.issueKey === issueKey)) ?? null;
}

/** Of these work items, the ones the asking user can see, as Jira itself decides. Fails closed. */
export async function visibleToUser(keys: readonly string[]): Promise<Set<string>> {
  try {
    return new Set((await bulkFetch(keys, 'user')).keys());
  } catch (error) {
    console.warn('Could not check which disputes the user can see', error);
    return new Set();
  }
}
