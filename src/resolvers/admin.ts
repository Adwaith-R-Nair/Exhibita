// Backend for the Exhibita setup page: configuration, webhook secret, and platform checks.

import api, { route, webTrigger } from '@forge/api';
import { kvs } from '@forge/kvs';
import { publishGlobal } from '@forge/realtime';
import { createResolver } from '../lib/resolver';
import { explainConfluenceFailure } from '../core/setup/confluence-access';
import { isProjectNameTaken, projectNameCandidates } from '../core/setup/project-names';
import { ensureWebhookSecret, getConfig, rotateWebhookSecret, saveConfig } from '../lib/config';
import type { WebTriggerRequest } from '@forge/api';
import { signPayload } from '../core/intake/signature';
import { buildTestDisputeEvent } from '../core/intake/test-event';
import { handleTestIntake, NoQueueAnswerError } from '../intake/webtrigger';
import { claimAction, getDisputeClaim, newOwner, pendingAge, queuedRefundIncident, releaseAction, testDisputeCandidate } from '../lib/store';
import { createServiceProject, ensureProjectRoles, findProject, JiraError, projectExists } from '../lib/jira';
import { runValidationSuite } from '../core/validation/suite';
import { checkDemo } from '../lib/demo-check';
import { lastRemoval, removeDemoStep } from '../lib/remove-demo';
import { requireSiteAdmin } from '../lib/permissions';
import { forgetTestDisputes, getSeedState, isCurrentDemoRun, isDemoProjectKey, recordTestDispute, runSeedStep, seedProgress, startSeed, waitingDisputes } from '../lib/seed';
import { TEST_ORDER_CLAIM } from '../lib/remove-demo';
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

/** Whether disputes can be taken in, and which accepted ones are not in Jira yet. */
async function intakeState(projectKey: string) {
  // False while the project the settings name is not in Jira; null when Jira would not say.
  const exists = await projectExists(projectKey);
  return { projectExists: exists, waiting: await waitingDisputes(exists === false) };
}

resolver.define('getSetup', async () => {
  await requireSiteAdmin();
  const config = await getConfig();
  return {
    config,
    ...(await intakeState(config.projectKey)),
    webhookUrl: await webTrigger.getUrl('exhibita-dispute-intake').catch(() => null),
  };
});

resolver.define('saveSetup', async ({ payload, context }) => {
  await requireSiteAdmin();
  // Real disputes must never land among the demo's tickets, incidents or deploys.
  const key = (payload as { projectKey?: unknown } | null | undefined)?.projectKey;
  const demo = await getSeedState();
  if (demo && Object.values(demo.projectKeys).some((k) => k === key)) {
    throw new Error(`Project ${String(key)} is set aside for the demo's tickets, incidents or deploys. Choose another project, or remove the demo data first.`);
  }
  const from = await getConfig();
  // Until setup is done it can still move to another of its keys, such as SUP2 when SUP is taken.
  if (demo && demo.status !== 'done' && !demo.removing && typeof key === 'string' && key !== from.projectKey && isDemoProjectKey(key)) {
    throw new Error(`Demo setup is not finished and may still use project ${key}. Choose another project, or wait until setup is done.`);
  }
  const to = await saveConfig(payload);
  // Saved by now, so a log that cannot be written must not read as a setup that was not.
  if (from.projectKey !== to.projectKey || from.signatureThresholdMinor !== to.signatureThresholdMinor) await audit(context.accountId ?? 'unknown', 'save-setup', null, { from, to }).catch(() => undefined);
  return { config: to, ...(await intakeState(to.projectKey)) };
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
  if (state?.status !== 'done' || state.removing) throw new Error('Set up demo data first: the test dispute is for one of its orders.');
  const owner = newOwner();
  const order = await reserveTestOrder(owner);
  if (!order) throw new Error('Every demo order hit by an incident already has a dispute. Remove demo data and set it up again for a fresh one.');
  const reservation = `${TEST_ORDER_CLAIM}${order.orderId}`;
  let recorded: string | null = null;
  try {
    // Read before intake runs, since intake puts a queued refund on hold.
    const queuedAfter = await queuedRefundIncident(order.orderId);
    const secret = await ensureWebhookSecret();
    const now = Math.floor(Date.now() / 1000);
    const { externalId, payload } = buildTestDisputeEvent(order, now, `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`);
    const body = JSON.stringify(payload);
    const request = { method: 'POST', headers: { 'x-exhibita-signature': [signPayload(body, secret, now)], 'content-type': ['application/json'] }, body } as unknown as WebTriggerRequest;
    // Recorded just before it is sent, so "Remove demo data" knows every test dispute that was queued (F-13).
    recorded = externalId;
    await recordTestDispute(externalId);
    // No answer is not a refusal: the queue may have taken it, so it stays on record and its order stays held (D-26).
    // Any other failure came before the hand-over, so nothing was sent.
    const outputKey = await handleTestIntake(request, state.runId).then((r) => r.outputKey, (e: unknown) => {
      if (!(e instanceof NoQueueAnswerError)) throw e;
      console.warn(`No answer on whether test dispute ${externalId} was queued`, e);
      return null;
    });
    if (outputKey !== null && outputKey !== 'queued') throw new Error(`The webhook refused the test dispute (${outputKey}).`);
    // Intake drops a dispute whose demo was removed meanwhile, and no later removal would clear its record.
    // A failed look proves nothing, so the dispute then stays on record.
    if (!(await isCurrentDemoRun(state.runId).catch(() => true))) throw new Error('The demo data was removed while the test dispute was being sent.');
    await audit(context.accountId ?? 'unknown', 'test-dispute', null, { externalId, orderId: order.orderId }).catch(() => undefined);
    return { externalId, orderId: order.orderId, amount: order.amount, currency: order.currency, queuedAfter, confirmed: outputKey !== null };
  } catch (error) {
    // Nothing was queued, or intake will drop it: give the order back and forget the dispute, so nothing unsent is on record (F-15).
    await Promise.all([releaseAction(reservation, owner).catch(() => undefined), recorded ? forgetTestDisputes([recorded]).catch(() => undefined) : undefined]);
    throw error;
  }
});

/** How long an order stays reserved for a test dispute that has been sent but not yet taken in. */
const RESERVATION_MS = 60 * 60 * 1000;

/**
 * Pick an order for a test dispute and hold it with an atomic claim, so two sends at once never take the same
 * one. Orders already held are skipped. The hold is kept until removal, or released if sending fails.
 */
async function reserveTestOrder(owner: string) {
  const skip: string[] = [];
  for (let i = 0; i < 25; i++) {
    const order = await testDisputeCandidate(skip);
    if (!order) return null;
    if (await claimAction(`${TEST_ORDER_CLAIM}${order.orderId}`, RESERVATION_MS, owner)) return order;
    skip.push(order.orderId);
  }
  return null;
}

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
  const progress = await seedProgress();
  // With no demo on the site, how the last removal ended: the answer that said so may never have arrived.
  return progress.status === 'idle' ? { ...progress, removed: await lastRemoval() } : progress;
});

resolver.define('seedStart', async ({ context }) => {
  await requireSiteAdmin();
  // Check Confluence before creating anything, so a Jira-only install gets a plain answer, not a half-built demo.
  const confluence = await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?limit=1`);
  if (!confluence.ok) throw new Error(explainConfluenceFailure(confluence.status, await confluence.text()));
  await audit(context.accountId ?? 'unknown', 'demo-setup-start', null).catch(() => undefined);
  return startSeed();
});

resolver.define('seedStep', async ({ context, payload }) => {
  await requireSiteAdmin();
  const localId = (context as { localId?: string }).localId;
  if (!context.accountId || !localId) throw new Error('Run demo setup from the Exhibita setup page as a site admin.');
  return runSeedStep({ accountId: context.accountId, localId }, payload?.run);
});

resolver.define('checkDemo', async () => {
  await requireSiteAdmin();
  return checkDemo();
});

resolver.define('removeStep', async ({ context, payload }) => {
  await requireSiteAdmin();
  const result = await removeDemoStep(payload?.run);
  // With what was kept or left to delete by hand.
  if (result.status === 'done') await audit(context.accountId ?? 'unknown', 'demo-remove', null, { message: result.message }).catch(() => undefined);
  return result;
});

export const adminHandler = resolver.getDefinitions();
