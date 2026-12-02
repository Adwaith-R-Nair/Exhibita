// Backend for the Exhibita setup page: configuration, webhook secret, and platform checks.

import api, { route, webTrigger } from '@forge/api';
import { kvs } from '@forge/kvs';
import { publishGlobal } from '@forge/realtime';
import { createResolver } from '../lib/resolver';
import { explainConfluenceFailure } from '../core/setup/confluence-access';
import { isProjectNameTaken, projectNameCandidates } from '../core/setup/project-names';
import { getConfig, getWebhookSecret, rotateWebhookSecret, saveConfig, type AppConfig } from '../lib/config';
import type { WebTriggerRequest } from '@forge/api';
import { signPayload } from '../core/intake/signature';
import { buildTestDisputeEvent } from '../core/intake/test-event';
import { handleIntake } from '../intake/webtrigger';
import { getDisputeClaim, pendingAge, queuedRefundIncident, testDisputeCandidate } from '../lib/store';
import { createServiceProject, ensureProjectRoles, findProject, JiraError } from '../lib/jira';
import { runValidationSuite } from '../core/validation/suite';
import { checkDemo } from '../lib/demo-check';
import { removeDemoStep } from '../lib/remove-demo';
import { requireSiteAdmin } from '../lib/permissions';
import { getSeedState, recordTestDispute, runSeedStep, seedProgress, startSeed } from '../lib/seed';
import { reportPersonalData } from '../lib/privacy';
import { audit, recentAudit, runMigrations } from '../lib/sql';

export const SPIKE_CHANNEL = 'exhibita-platform-check';

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

async function check(name: string, fn: () => Promise<string>): Promise<CheckResult> {
  try {
    return { name, ok: true, detail: await fn() };
  } catch (error) {
    return { name, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

const resolver = createResolver();

resolver.define('getSetup', async () => {
  await requireSiteAdmin();
  return {
    config: await getConfig(),
    webhookUrl: await webTrigger.getUrl('exhibita-dispute-intake').catch(() => null),
  };
});

resolver.define('saveSetup', async ({ payload }: { payload: Partial<AppConfig> }) => {
  await requireSiteAdmin();
  return { config: await saveConfig(payload) };
});

resolver.define('rotateSecret', async ({ context }) => {
  await requireSiteAdmin();
  const secret = await rotateWebhookSecret();
  await audit(context.accountId ?? 'unknown', 'rotate-webhook-secret', null).catch(() => undefined);
  return { secret };
});

resolver.define('createProject', async ({ context }) => {
  await requireSiteAdmin();
  const config = await getConfig();
  const existing = await findProject(config.projectKey);
  let project = existing;
  // A site may already have a project named "Disputes"; Jira needs unique names, so use labelled ones.
  for (const name of projectNameCandidates('Disputes', config.projectKey)) {
    if (project) break;
    try {
      project = await createServiceProject(config.projectKey, name);
    } catch (e) {
      if (!(e instanceof JiraError && isProjectNameTaken(e.status, e.body))) throw e;
    }
  }
  if (!project) throw new Error(`Projects named Disputes, "Disputes (Exhibita)" and "Disputes (${config.projectKey})" all exist. Rename one, then try again.`);
  const rolesAdded = context.accountId ? await ensureProjectRoles(project.key, context.accountId) : [];
  await audit(context.accountId ?? 'unknown', existing ? 'set-up-project' : 'create-project', null).catch(() => undefined);
  return { project, created: !existing, rolesAdded };
});

resolver.define('runChecks', async ({ context }) => {
  await requireSiteAdmin();
  const config = await getConfig();
  const results = await Promise.all([
    check('Key-value storage', async () => {
      const key = 'platform-check';
      const value = { at: Date.now() };
      await kvs.set(key, value);
      const back = await kvs.get<{ at: number }>(key);
      if (back?.at !== value.at) throw new Error('Read back a different value');
      return 'write and read back OK';
    }),
    check('Forge SQL', async () => {
      const applied = await runMigrations();
      await audit(context.accountId ?? 'unknown', 'platform-check', null);
      const rows = await recentAudit(1);
      return `migrations: ${applied.join(', ')}; audit rows readable: ${rows.length}`;
    }),
    check(`Jira project ${config.projectKey}`, async () => {
      const project = await findProject(config.projectKey);
      if (!project) throw new Error(`No project with key ${config.projectKey}`);
      return `${project.name} (${project.projectTypeKey})`;
    }),
    check('Web trigger', async () => webTrigger.getUrl('exhibita-dispute-intake')),
    check('Realtime', async () => {
      await publishGlobal(SPIKE_CHANNEL, JSON.stringify({ at: Date.now() }));
      return 'published; the page shows whether it arrived';
    }),
    check('Confluence', async () => {
      // Read as the app and as the admin: policy pages are written as the admin, read back as the app.
      const asApp = await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?limit=1`);
      const asUser = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?limit=1`);
      if (!asApp.ok || !asUser.ok) {
        const failed = asApp.ok ? asUser : asApp;
        throw new Error(explainConfluenceFailure(failed.status, await failed.text()));
      }
      return 'spaces readable as the app and as you';
    }),
    check('Personal data reporting', async () => {
      const r = await reportPersonalData();
      return `${r.reported} account ${r.reported === 1 ? 'id' : 'ids'} reported to Atlassian; ${r.closed} closed and erased`;
    }),
    check('Teamwork Graph', async () => {
      const res = await api.asUser().requestTeamworkGraph('query exhibita_platformCheck { __typename }');
      const body = (await res.json()) as { errors?: { message: string }[] };
      if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join('; '));
      return `HTTP ${res.status}`;
    }),
  ]);
  return { results };
});

resolver.define('runValidation', async () => {
  await requireSiteAdmin();
  return runValidationSuite();
});

/**
 * Send a test dispute through the real webhook code: a synthetic event for a demo order, signed with this
 * site's webhook secret and handed to the same handler a processor's request reaches. It runs inside the
 * app, not over the network, so nothing leaves Atlassian (Runs on Atlassian). What follows is the real
 * path: signature check, validation, queue, work item, evidence collection, and any Automation rule.
 */
resolver.define('sendTestDispute', async ({ context }) => {
  await requireSiteAdmin();
  const state = await getSeedState();
  if (state?.status !== 'done') throw new Error('Set up demo data first: the test dispute is for one of its orders.');
  const order = await testDisputeCandidate();
  if (!order) throw new Error('Every demo order hit by an incident already has a dispute. Remove demo data and set it up again for a fresh one.');
  // Read before intake runs, since intake puts a queued refund on hold.
  const queuedAfter = await queuedRefundIncident(order.orderId);
  const secret = (await getWebhookSecret()) ?? (await rotateWebhookSecret());
  const now = Math.floor(Date.now() / 1000);
  const { externalId, payload } = buildTestDisputeEvent(order, now, `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`);
  const body = JSON.stringify(payload);
  const request = { method: 'POST', headers: { 'x-exhibita-signature': [signPayload(body, secret, now)], 'content-type': ['application/json'] }, body } as unknown as WebTriggerRequest;
  const { outputKey } = await handleIntake(request);
  if (outputKey !== 'queued') throw new Error(`The webhook refused the test dispute (${outputKey}).`);
  await recordTestDispute(externalId);
  await audit(context.accountId ?? 'unknown', 'test-dispute', null, { externalId, orderId: order.orderId }).catch(() => undefined);
  return { externalId, orderId: order.orderId, amount: order.amount, currency: order.currency, queuedAfter };
});

/** The work item a test dispute became, once intake has created it. */
resolver.define('testDisputeStatus', async ({ payload }) => {
  await requireSiteAdmin();
  const externalId = (payload as { externalId?: unknown } | undefined)?.externalId;
  if (typeof externalId !== 'string' || !externalId.startsWith('dp_test_')) throw new Error('Unknown test dispute.');
  const claim = await getDisputeClaim(externalId);
  const issueKey = claim?.issueKey && pendingAge(claim.issueKey) === null ? claim.issueKey : null;
  return { issueKey };
});

resolver.define('seedStatus', async () => {
  await requireSiteAdmin();
  return seedProgress();
});

resolver.define('seedStart', async ({ context }) => {
  await requireSiteAdmin();
  // Check Confluence before creating anything, so a Jira-only install gets a plain answer, not a half-built demo.
  const confluence = await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?limit=1`);
  if (!confluence.ok) throw new Error(explainConfluenceFailure(confluence.status, await confluence.text()));
  await audit(context.accountId ?? 'unknown', 'demo-setup-start', null).catch(() => undefined);
  return startSeed();
});

resolver.define('seedStep', async ({ context }) => {
  await requireSiteAdmin();
  const localId = (context as { localId?: string }).localId;
  if (!context.accountId || !localId) throw new Error('Run demo setup from the Exhibita setup page as a site admin.');
  return runSeedStep({ accountId: context.accountId, localId });
});

resolver.define('checkDemo', async () => {
  await requireSiteAdmin();
  return checkDemo();
});

resolver.define('removeStep', async ({ context }) => {
  await requireSiteAdmin();
  const result = await removeDemoStep();
  if (result.status === 'done') await audit(context.accountId ?? 'unknown', 'demo-remove', null).catch(() => undefined);
  return result;
});

export const adminHandler = resolver.getDefinitions();
