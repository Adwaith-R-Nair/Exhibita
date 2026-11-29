// Backend for the Exhibita page: the incidents behind disputes and the confirmed cluster actions.

import { createResolver } from '../lib/resolver';
import { appUrls } from '../core/app-urls';
import { getConfig } from '../lib/config';
import { requireProjectPermissions } from '../lib/permissions';
import { audit } from '../lib/sql';
import { totalsByCurrency } from '../core/cluster/cluster';
import { formatMoney } from '../core/cluster/plan';
import { summarizeQueue } from '../core/queue';
import { loadOpenQueue } from '../lib/queue';
import { acceptClusterStep, fileCostBug, queueClusterRefunds, systemicView, visibleToUser } from '../lib/systemic';

const resolver = createResolver();

const incidentOf = (payload: unknown): string => {
  const key = (payload as { incidentKey?: unknown } | undefined)?.incidentKey;
  if (typeof key !== 'string' || !/^[A-Z][A-Z0-9_]+-\d+$/.test(key)) throw new Error('Choose an incident cluster first.');
  return key;
};

/** Every action changes disputes in the disputes project, so the user must be able to work them there. */
async function requireDisputeWork(): Promise<string> {
  const { projectKey } = await getConfig();
  await requireProjectPermissions(projectKey, ['BROWSE_PROJECTS', 'TRANSITION_ISSUES', 'ADD_COMMENTS'], 'work disputes');
  return projectKey;
}

resolver.define('getView', async () => {
  const { projectKey } = await getConfig();
  await requireProjectPermissions(projectKey, ['BROWSE_PROJECTS'], 'see disputes');
  const view = await systemicView();
  // The clusters are built as the app; list only the disputes, incidents and deploys this user can see.
  const keys = view.clusters.flatMap((c) => [...c.disputes.map((d) => d.issueKey), c.cluster.incidentKey, ...(c.cluster.deployKey ? [c.cluster.deployKey] : [])]);
  const visible = await visibleToUser([...new Set(keys)]);
  return {
    ...view,
    clusters: view.clusters.map((c) => ({
      ...c,
      disputes: c.disputes.filter((d) => visible.has(d.issueKey)),
      hiddenFromYou: c.disputes.filter((d) => !visible.has(d.issueKey)).length,
      incidentTitle: visible.has(c.cluster.incidentKey) ? c.incidentTitle : null,
      deployTitle: c.cluster.deployKey && visible.has(c.cluster.deployKey) ? c.deployTitle : null,
    })),
  };
});

/** The command center's queue: open disputes the user can see, soonest deadline first. */
resolver.define('getQueue', async ({ context }) => {
  const { projectKey } = await getConfig();
  await requireProjectPermissions(projectKey, ['BROWSE_PROJECTS'], 'see disputes');
  const all = summarizeQueue(await loadOpenQueue(), {}, new Date().toISOString());
  const week = all.items.filter((i) => i.daysLeft !== null && i.daysLeft <= 7);
  return {
    counts: all.counts,
    atStake: formatMoney(all.atStake),
    dueThisWeek: week.length,
    dueThisWeekAtStake: formatMoney(totalsByCurrency(week)),
    setupUrl: appUrls((context as { localId?: string }).localId)?.setup ?? null,
    items: all.items.slice(0, 15).map((i) => ({ ...i, amountLabel: formatMoney({ amount: i.amount, currency: i.currency }) })),
  };
});

resolver.define('acceptStep', async ({ payload, context }) => {
  await requireDisputeWork();
  const incidentKey = incidentOf(payload);
  const result = await acceptClusterStep(incidentKey, context.accountId ?? 'unknown');
  await audit(context.accountId ?? 'unknown', 'cluster-accept', null, { incidentKey, accepted: result.accepted }).catch(() => undefined);
  return result;
});

resolver.define('queueRefunds', async ({ payload, context }) => {
  await requireDisputeWork();
  const incidentKey = incidentOf(payload);
  const result = await queueClusterRefunds(incidentKey, context.accountId ?? 'unknown');
  await audit(context.accountId ?? 'unknown', 'cluster-queue-refunds', null, { incidentKey, ...result }).catch(() => undefined);
  return result;
});

resolver.define('fileCostBug', async ({ payload, context }) => {
  await requireDisputeWork();
  const incidentKey = incidentOf(payload);
  const result = await fileCostBug(incidentKey, context.accountId ?? 'unknown');
  await audit(context.accountId ?? 'unknown', 'cluster-cost-bug', null, { incidentKey, ...result }).catch(() => undefined);
  return result;
});

export const systemicHandler = resolver.getDefinitions();
