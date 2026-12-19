// Backend for the issue panel: evaluates the dispute on the current work item, and re-collects evidence.

import { createResolver } from '../lib/resolver';
import { appUrls } from '../core/app-urls';
import { collectAndSave, newRun, readProgress, signalOf } from '../lib/collect';
import { COLLECT_SOURCES, type CollectSource } from '../core/sources/types';
import { getConfig } from '../lib/config';
import { evaluateRecord } from '../lib/evaluate-issue';
import type { IssueInfo } from '../lib/jira';
import { buildPackFor, packStillMatches, readPack } from '../lib/pack';
import { canWorkOn, issueForUser, NotAllowedError, requireWorkOn } from '../lib/permissions';
import { notOpen, untitled, whatToShow } from '../core/shown';
import { causingIncident } from '../core/cluster/cluster';
import { evaluateForReader } from '../lib/redact';
import { loadRecord, readStoredRecord } from '../lib/records';

type Ctx = { extension?: { issue?: { key?: string; id?: string | number } }; localId?: string };

/** The Exhibita page's address, from this module's extension id: .../extension/{app}/{env}/static/{module}. */
const pageUrlOf = (context: unknown): string | null => appUrls((context as Ctx).localId)?.page ?? null;

const keyOf = (context: unknown): string | undefined => (context as Ctx).extension?.issue?.key;

async function view(issue: IssueInfo, pageUrl: string | null, at?: { run: string; stage: CollectSource }) {
  const { key: issueKey, id: issueId } = issue;
  const asOf = at ? await readProgress(issueId, at.run, at.stage) : null;
  // Titles of incidents, deploys, tickets and pages this user cannot open stay out of what is sent.
  const loaded = await evaluateForReader(issueKey, issueId, asOf);
  if (loaded.trust === 'unverified') return { state: 'unverified' as const, issueKey };
  if (!loaded.record) return { state: 'not-a-dispute' as const, issueKey };
  return {
    state: 'ready' as const,
    issueKey,
    issueId,
    // What this dispute's live events carry. Sent here only, after the check that this person can see the dispute.
    signal: await signalOf(issueId),
    copyChanged: loaded.trust === 'copy-changed',
    dispute: loaded.record.dispute,
    evidence: loaded.record.evidence,
    collectedAt: loaded.record.collectedAt,
    evaluation: loaded.evaluation,
    findings: loaded.challenge.findings,
    verdict: loaded.verdict,
    notice: whatToShow(loaded).notice,
    // Set once the dispute was submitted or closed: then nothing here is about submitting it any more.
    over: notOpen(issue.status, issue.done),
    // An incident explicitly linked as the cause: the panel points to the cluster it belongs to.
    linkedIncident: causingIncident(loaded.record.evidence),
    pageUrl,
    pack: await (async () => {
      const p = await readPack(issueId);
      // Part of the evidence never matches a pack built from all of it, so then nothing can be said (null).
      return p ? { url: p.url, title: p.title ?? null, builtAt: p.builtAt, matches: loaded.verdict.incomplete ? null : packStillMatches(p, loaded.asStored, loaded.stored) } : null;
    })(),
  };
}

const resolver = createResolver();

/**
 * The panel's context names the work item Jira rendered it on, but module visibility is not authorisation:
 * every call checks the user can see the work item before the app reads its record (review round 2).
 */
async function requireBrowse(issueKey: string): Promise<IssueInfo> {
  const issue = await issueForUser(issueKey);
  if (!issue) throw new NotAllowedError(`You cannot see ${issueKey}.`);
  return issue;
}

/** A run and stage named by a realtime event, if the payload carries a valid one. */
const stageOf = (payload: unknown): { run: string; stage: CollectSource } | undefined => {
  const p = (payload ?? {}) as { run?: unknown; stage?: unknown };
  return typeof p.run === 'string' && typeof p.stage === 'string' && (COLLECT_SOURCES as readonly string[]).includes(p.stage)
    ? { run: p.run, stage: p.stage as CollectSource }
    : undefined;
};

/** The panel's view. With a run and stage from a realtime event, it shows the evidence as it stood then. */
resolver.define('getEvaluation', async ({ context, payload }) => {
  const key = keyOf(context);
  if (!key) return { state: 'no-issue' as const };
  const issue = await requireBrowse(key);
  const [shown, canWork] = await Promise.all([view(issue, pageUrlOf(context), stageOf(payload)), canWorkOn(key)]);
  // Missing means allowed: a failed check is left to the server, which decides again on every button.
  return shown.state === 'ready' && canWork !== null ? { ...shown, canWork } : shown;
});

/**
 * Only what the checklist and Exhibita said after one stage of a collection run, for the panel's header
 * while evidence arrives. Kept to the reads it needs so the answer arrives while the run is still going;
 * the full view follows from getEvaluation.
 */
resolver.define('stageAnswer', async ({ context, payload }) => {
  const key = keyOf(context);
  if (!key) return null;
  // Checked before anything else, so a work item the user cannot see is refused like every other call.
  const { id } = await requireBrowse(key);
  const at = stageOf(payload);
  if (!at) return null;
  const [evidence, stored] = await Promise.all([readProgress(id, at.run, at.stage), readStoredRecord(id)]);
  if (!evidence || !stored) return null;
  // Written without titles, so this answer does not wait for a check of which ones the reader may see.
  const { evaluation, verdict } = await evaluateRecord({ ...stored, evidence: untitled(evidence), collectedAt: null });
  return {
    run: at.run,
    stage: at.stage,
    checklist: evaluation.recommendation,
    supported: evaluation.supported,
    coverage: evaluation.coverage,
    recommendation: verdict.recommendation,
    why: verdict.why,
    changed: verdict.changed,
  };
});

/**
 * Collect the evidence again from the sources. Only works on a record Exhibita itself stored. The answer names
 * the run it made, because the events a panel heard meanwhile may be a newer run's.
 */
resolver.define('collectAgain', async ({ context }) => {
  const key = keyOf(context);
  if (!key) return { state: 'no-issue' as const };
  const issue = await requireBrowse(key);
  // This changes what the submit gate rests on, so a view-only user cannot press it.
  await requireWorkOn(key);
  const loaded = await loadRecord(issue.key, issue.id);
  if (!loaded.record) return view(issue, pageUrlOf(context));
  const run = newRun();
  await collectAndSave({ id: issue.id, key: issue.key }, loaded.record, (await getConfig()).projectKey, run);
  return { ...(await view(issue, pageUrlOf(context))), run };
});

/** Build the defense pack: a confirmed button, only offered while the dispute is open and the verdict allows submission. */
resolver.define('buildPack', async ({ context }) => {
  const key = keyOf(context);
  if (!key) return { state: 'no-issue' as const };
  const issue = await requireBrowse(key);
  // This changes what the submit gate rests on, so a view-only user cannot press it.
  await requireWorkOn(key);
  const result = await buildPackFor({ id: issue.id, key: issue.key }, (context as { accountId?: string }).accountId ?? 'unknown');
  // The pack's own outcome must reach the person even if the panel cannot be read again just now.
  const shown = await view(issue, pageUrlOf(context)).catch((e: unknown) => {
    console.warn(`Could not read ${key} again after building its pack`, e);
    return null;
  });
  return { result, view: shown };
});

export const panelHandler = resolver.getDefinitions();
