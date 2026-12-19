// Backend for the Exhibita page: the incidents behind disputes and the confirmed cluster actions.

import { createResolver } from '../lib/resolver';
import { appUrls } from '../core/app-urls';
import { getConfig } from '../lib/config';
import { requireDisputeWork, requireProjectPermissions } from '../lib/permissions';
import { audit } from '../lib/sql';
import { largestFirst } from '../core/cluster/cluster';
import { amountText, moneyAtStake, summarizeQueue, upcoming } from '../core/queue';
import { isSubmittedStatus } from '../core/setup/workflow';
import { hiddenBehind, knownTo } from '../core/shown';
import { loadOpenQueue } from '../lib/queue';
import { acceptClusterStep, addMissingLinks, behind, fileCostBug, queueClusterRefunds, seenAsAsked, settleByHand, settleHeld, systemicView, visibleToUser, type ClusterView, type ReviewedDispute } from '../lib/systemic';

const resolver = createResolver();

const incidentOf = (payload: unknown): string => {
  const key = (payload as { incidentKey?: unknown } | undefined)?.incidentKey;
  if (typeof key !== 'string' || !/^[A-Z][A-Z0-9_]+-\d+$/.test(key)) throw new Error('Choose an incident cluster first.');
  return key;
};

/** The disputes the person saw in the confirmation. Without that list nothing is accepted (F-01). */
const reviewedOf = (payload: unknown): ReviewedDispute[] => {
  const list = (payload as { reviewed?: unknown } | undefined)?.reviewed;
  const valid = (r: unknown): r is ReviewedDispute => typeof (r as ReviewedDispute)?.issueKey === 'string' && typeof (r as ReviewedDispute).token === 'string';
  if (!Array.isArray(list) || list.length === 0 || !list.every(valid)) throw new Error('Reload the page and review the disputes before accepting them.');
  return list.map(({ issueKey, token }) => ({ issueKey, token }));
};

const tokenOf = (payload: unknown): string | null => {
  const token = (payload as { token?: unknown } | undefined)?.token;
  return typeof token === 'string' ? token : null;
};

/** What the last call of the same press left to be told about. Only a list this server gave out matches anything. */
const pendingOf = (payload: unknown): string[] => {
  const list = (payload as { pending?: unknown } | undefined)?.pending;
  return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [];
};

/** Every action changes disputes in the disputes project, so the user must be able to work them there. */
const requireWork = async () => requireDisputeWork((await getConfig()).projectKey);

const countRefunds = (items: readonly { refundIds: string[]; orderId?: string | null; released?: string[] }[]) =>
  new Set(items.flatMap((i) => [...i.refundIds, ...(i.released ?? []).map((incidentKey) => `${incidentKey} ${i.orderId}`)])).size;

/**
 * One cluster as this user may see it. Built field by field, so a field added to the plan later is not sent
 * by accident. When some disputes are hidden, every figure that covers them is null, which the page shows as
 * unavailable: never a total that gives them away, and never a zero that reads as a fact (F-12). The
 * customer list always stays in the refund queue.
 */
function forUser(c: ClusterView, visible: ReadonlySet<string>) {
  const seen = (key: string) => visible.has(key);
  const bySeen = <T extends { issueKey: string }>(items: readonly T[]) => items.filter((i) => seen(i.issueKey));
  const disputes = bySeen(c.disputes);
  const hiddenFromYou = hiddenBehind(c, visible);
  const withheld = hiddenFromYou > 0;
  const { incidentKey, deployKey } = c.cluster;
  const open = new Set(disputes.filter((d) => !d.done).map((d) => d.issueKey));
  // Already sent to the network: open, but there is nothing to accept until the network answers.
  const submitted = new Set(disputes.filter((d) => isSubmittedStatus(d.status)).map((d) => d.issueKey));
  const accept = bySeen(c.plan.accept);
  const repairs = bySeen(c.repairs);
  const queued = c.actions.refundsQueued;
  const missingLinks = (keys: readonly string[] | undefined) => (keys?.length && !withheld ? { unlinked: keys } : {});
  return {
    cluster: { incidentKey, deployKey },
    /** The incident's work item was deleted: only its refunds are left to settle. */
    incidentGone: c.incidentId === null,
    incidentTitle: seen(incidentKey) ? c.incidentTitle : null,
    deployTitle: deployKey && seen(deployKey) ? c.deployTitle : null,
    disputes,
    hiddenFromYou,
    totalsWithheld: withheld,
    blast: {
      disputesSoFar: withheld ? null : c.blast.disputesSoFar,
      customersNotYetDisputed: withheld ? null : c.blast.customersNotYetDisputed,
      analystHoursSavedByBulkAccept: withheld ? null : c.blast.analystHoursSavedByBulkAccept,
    },
    labels: withheld ? { disputed: 'withheld', cost: 'withheld', owed: 'withheld' } : c.labels,
    plan: {
      // One already sent to the network has nothing to accept, so it is not offered, or sent back, for accepting.
      accept: accept.filter((a) => !submitted.has(a.issueKey)).map(({ issueKey, token, refundIds }) => ({ issueKey, token, refundIds })),
      review: bySeen(c.plan.review).filter((r) => open.has(r.issueKey) && !submitted.has(r.issueKey)),
      // Never null: a page left open from the released version reads the summary without looking, and goes blank.
      costBug: { summary: withheld ? '' : c.plan.costBug.summary },
      // Nothing reads this now, but that same page takes its length, so it is sent empty. Drop it one release after this one.
      voidRefunds: [],
    },
    tokens: withheld ? null : { refunds: c.queueToken, bug: c.plan.tokens.bug, held: c.heldToken },
    openToAccept: accept.filter((a) => open.has(a.issueKey) && !submitted.has(a.issueKey)).length,
    awaitingNetwork: submitted.size,
    /** Disputes already accepted or lost whose refunds are still owed, so confirming can cancel them. */
    repairs: repairs.map((r) => r.issueKey),
    pendingRepairs: countRefunds(repairs),
    refundsToCancel: countRefunds([...bySeen(c.toCancel), ...repairs]),
    /** The ones among them on the disputes offered for accepting. */
    refundsOnAccept: countRefunds(bySeen(c.toCancel)),
    /** Disputes on an order this incident affected that are in none of its figures, because they were not all read. */
    unread: bySeen(c.unread),
    /** Whether one of those is still open, seen or not: then nothing here may say that all disputes are closed. */
    unreadOpen: c.unreadOpen,
    queuedRefunds: withheld ? null : c.queuedRefunds,
    heldRefunds: withheld ? null : c.heldRefunds,
    /** What settling the held refunds would do now; null when totals are withheld. */
    held: withheld ? null : c.held,
    /** What queueing refunds would add: the figures the confirmation states. */
    toQueue: withheld ? null : c.toQueue,
    /** Refunds in the queue to be held, or lowered to what is owed. */
    queueFixes: withheld ? null : c.queueFixes,
    /** Changed refunds whose audit entry and notes an earlier run did not get to write. */
    untold: withheld ? null : c.untold,
    /** Replaced refunds an earlier queue run did not get to cancel. */
    unfinished: withheld ? null : c.unfinished,
    /** Held refunds a person finishes one by one. */
    byHand: withheld ? [] : c.byHand,
    /** Affected customers' refunds the queue does not cover, to be paid by hand, some only after a check. */
    notQueued: withheld ? [] : c.notQueued,
    /** Refunds cancelled without one queued in their place, to be paid by hand. */
    cancelledUnpaid: withheld ? [] : c.cancelledUnpaid,
    actions: {
      // Not even that some were accepted, or when: it can be the hidden one that was.
      ...(c.actions.accepted && !withheld ? { accepted: { at: c.actions.accepted.at, count: c.actions.accepted.count } } : {}),
      ...(queued ? { refundsQueued: { at: queued.at, count: withheld ? null : queued.count, trackingKey: queued.trackingKey, ...missingLinks(c.actions.refundsUnlinked) } } : {}),
      ...(c.actions.costBug ? { costBug: { at: c.actions.costBug.at, key: c.actions.costBug.key, ...missingLinks(c.actions.costBug.unlinked) } } : {}),
    },
  };
}

resolver.define('getView', async () => {
  const { projectKey } = await getConfig();
  await requireProjectPermissions(projectKey, ['BROWSE_PROJECTS'], 'see disputes');
  const view = await systemicView();
  // The clusters are built as the app; list only the disputes, incidents and deploys this user can see.
  const visible = await seenAsAsked([...view.unread, ...view.linkUnknown, ...view.clusters.flatMap((c) => [...(c.incidentId === null ? [] : [c.cluster.incidentKey]), ...c.movedBy, ...c.unread.map((d) => d.issueKey), ...(c.cluster.deployKey ? [c.cluster.deployKey] : [])])]);
  return {
    ...view,
    /** How many disputes are in no cluster yet because their evidence was not all read. */
    unread: view.unread.filter((key) => visible.has(key)).length,
    /** And how many are linked on record to an incident that could not be read, so they do not count for it. */
    linkUnknown: view.linkUnknown.filter((key) => visible.has(key)).length,
    clusters: largestFirst(view.clusters.filter((c) => knownTo(behind(c), visible)).map((c) => forUser(c, visible)), (c) => ({ incidentKey: c.cluster.incidentKey, disputes: c.disputes })),
  };
});

/** The command center's queue: open disputes the user can see, soonest deadline first. */
resolver.define('getQueue', async ({ context, payload }) => {
  const { projectKey } = await getConfig();
  await requireProjectPermissions(projectKey, ['BROWSE_PROJECTS'], 'see disputes');
  const all = summarizeQueue(await loadOpenQueue(), {}, new Date().toISOString());
  // Submitted disputes have no days left: they wait for the network, not for an answer. Overdue ones have their own figure.
  const week = upcoming(all.items, 7);
  return {
    counts: all.counts,
    // Only a live page needs a delay. A snapshot of the same queue stays the same between changes.
    ...((payload as { watchDeadlines?: boolean } | undefined)?.watchDeadlines === true ? { refreshAfterMs: all.refreshAfterMs } : {}),
    atStake: moneyAtStake(all.items),
    amountsNotKnown: all.amountsNotKnown,
    dueThisWeek: week.length,
    /** Open ones that are in neither of the due figures, as nobody can tell when they are due. */
    deadlinesNotKnown: all.items.filter((i) => i.deadlineUnreadable).length,
    dueThisWeekAtStake: moneyAtStake(week),
    setupUrl: appUrls((context as { localId?: string }).localId)?.setup ?? null,
    items: all.items.slice(0, 15).map((i) => ({ ...i, amountLabel: amountText(i) })),
  };
});

resolver.define('acceptStep', async ({ payload, context }) => {
  await requireWork();
  const incidentKey = incidentOf(payload);
  const reviewed = reviewedOf(payload);
  // Only disputes this user can see now: a key they cannot see is never acted on or named.
  const visible = await visibleToUser(reviewed.map((r) => r.issueKey));
  if (visible.size === 0) throw new Error('Jira would not show you these disputes just now, so none were accepted. Reload the page and try again.');
  const step = await acceptClusterStep(incidentKey, context.accountId ?? 'unknown', reviewed.filter((r) => visible.has(r.issueKey)));
  const others = [...step.unreviewed, ...step.notesMissing].filter((key) => !visible.has(key));
  const seen = new Set([...visible, ...(others.length > 0 ? await visibleToUser(others) : [])]);
  // Each acceptance and cancelled refund is in the audit log already, written as it happened.
  return { ...step, unreviewed: step.unreviewed.filter((key) => seen.has(key)), notesMissing: step.notesMissing.filter((key) => seen.has(key)) };
});

resolver.define('queueRefunds', async ({ payload, context }) => {
  await requireWork();
  const incidentKey = incidentOf(payload);
  // What it really did is in the audit log already, written as it happened.
  return queueClusterRefunds(incidentKey, context.accountId ?? 'unknown', tokenOf(payload), pendingOf(payload));
});

resolver.define('fileCostBug', async ({ payload, context }) => {
  await requireWork();
  const incidentKey = incidentOf(payload);
  return fileCostBug(incidentKey, context.accountId ?? 'unknown', tokenOf(payload));
});

resolver.define('addLinks', async ({ payload, context }) => {
  await requireWork();
  const incidentKey = incidentOf(payload);
  const result = await addMissingLinks(incidentKey);
  await audit(context.accountId ?? 'unknown', 'cluster-add-links', null, { incidentKey, ...result }).catch(() => undefined);
  return result;
});

resolver.define('settleHeld', async ({ payload, context }) => {
  await requireWork();
  const incidentKey = incidentOf(payload);
  // Each refund is in the audit log already, written as it was settled.
  return settleHeld(incidentKey, context.accountId ?? 'unknown', tokenOf(payload));
});

resolver.define('settleByHand', async ({ payload, context }) => {
  await requireWork();
  const incidentKey = incidentOf(payload);
  const { orderId, choice } = (payload ?? {}) as { orderId?: unknown; choice?: unknown };
  if (typeof orderId !== 'string' || (choice !== 'release' && choice !== 'cancel')) throw new Error('Choose whether to release or cancel this refund.');
  return settleByHand(incidentKey, context.accountId ?? 'unknown', orderId, choice, tokenOf(payload));
});

export const systemicHandler = resolver.getDefinitions();
