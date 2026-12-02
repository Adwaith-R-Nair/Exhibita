// Backend for the issue panel: evaluates the dispute on the current work item, and re-collects evidence.

import { createResolver } from '../lib/resolver';
import { appUrls } from '../core/app-urls';
import { collectAndSave, readProgress } from '../lib/collect';
import { COLLECT_SOURCES, type CollectSource } from '../core/sources/types';
import { getConfig } from '../lib/config';
import { evaluateIssue, evaluateRecord } from '../lib/evaluate-issue';
import { getIssueId } from '../lib/jira';
import { buildPackFor, packStillMatches, readPack } from '../lib/pack';
import { NotAllowedError, userCanBrowse } from '../lib/permissions';
import { loadRecord, readStoredRecord } from '../lib/records';

type Ctx = { extension?: { issue?: { key?: string; id?: string | number } }; localId?: string };

/** The Exhibita page's address, from this module's extension id: .../extension/{app}/{env}/static/{module}. */
const pageUrlOf = (context: unknown): string | null => appUrls((context as Ctx).localId)?.page ?? null;

const issueOf = (context: unknown) => {
  const issue = (context as Ctx).extension?.issue;
  return { key: issue?.key, id: issue?.id !== undefined ? String(issue.id) : undefined };
};

async function view(issueKey: string, givenId?: string, pageUrl: string | null = null, at?: { run: string; stage: CollectSource }) {
  const issueId = givenId ?? (await getIssueId(issueKey)) ?? undefined;
  const asOf = at && issueId ? await readProgress(issueId, at.run, at.stage) : null;
  const loaded = await evaluateIssue(issueKey, issueId, asOf);
  if (loaded.trust === 'unverified') return { state: 'unverified' as const, issueKey };
  if (!loaded.record) return { state: 'not-a-dispute' as const, issueKey };
  return {
    state: 'ready' as const,
    issueKey,
    issueId: issueId ?? null,
    copyChanged: loaded.trust === 'copy-changed',
    dispute: loaded.record.dispute,
    evidence: loaded.record.evidence,
    collectedAt: loaded.record.collectedAt,
    evaluation: loaded.evaluation,
    findings: loaded.challenge.findings,
    verdict: loaded.verdict,
    // An incident explicitly linked as the cause: the panel points to the cluster it belongs to.
    linkedIncident:
      loaded.record.evidence.find((e) => e.type === 'incident' && e.state.startsWith('caused-'))?.source.key ??
      loaded.record.evidence.find((e) => e.meta?.linkedIncident)?.meta?.linkedIncident ??
      null,
    pageUrl,
    pack: await (async () => {
      const p = issueId ? await readPack(issueId) : null;
      return p ? { url: p.url, builtAt: p.builtAt, matches: packStillMatches(p, loaded.record) } : null;
    })(),
  };
}

const resolver = createResolver();

/**
 * The panel's context names the work item Jira rendered it on, but module visibility is not authorisation:
 * every call checks the user can see the work item before the app reads its record (review round 2).
 */
async function requireBrowse(issueKey: string): Promise<void> {
  if (!(await userCanBrowse(issueKey))) throw new NotAllowedError(`You cannot see ${issueKey}.`);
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
  const { key, id } = issueOf(context);
  if (!key) return { state: 'no-issue' as const };
  await requireBrowse(key);
  return view(key, id, pageUrlOf(context), stageOf(payload));
});

/**
 * Only what the checklist and Exhibita said after one stage of a collection run, for the panel's header
 * while evidence arrives. Kept to the reads it needs so the answer arrives while the run is still going;
 * the full view follows from getEvaluation.
 */
resolver.define('stageAnswer', async ({ context, payload }) => {
  const { key, id: givenId } = issueOf(context);
  const at = stageOf(payload);
  if (!key || !at) return null;
  await requireBrowse(key);
  const id = givenId ?? (await getIssueId(key));
  if (!id) return null;
  const [evidence, stored] = await Promise.all([readProgress(id, at.run, at.stage), readStoredRecord(id)]);
  if (!evidence || !stored) return null;
  const { evaluation, verdict } = await evaluateRecord({ ...stored, evidence, collectedAt: null });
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

/** Collect the evidence again from the sources. Only works on a record Exhibita itself stored. */
resolver.define('collectAgain', async ({ context }) => {
  const { key, id: givenId } = issueOf(context);
  if (!key) return { state: 'no-issue' as const };
  await requireBrowse(key);
  const id = givenId ?? (await getIssueId(key));
  if (!id) return { state: 'not-a-dispute' as const, issueKey: key };
  const loaded = await loadRecord(key, id);
  if (!loaded.record) return view(key, id, pageUrlOf(context));
  await collectAndSave({ id, key }, loaded.record, (await getConfig()).projectKey);
  return view(key, id, pageUrlOf(context));
});

/** Build the defense pack: a confirmed button, only offered when the verdict allows submission. */
resolver.define('buildPack', async ({ context }) => {
  const { key, id: givenId } = issueOf(context);
  if (!key) return { state: 'no-issue' as const };
  await requireBrowse(key);
  const id = givenId ?? (await getIssueId(key));
  if (!id) return { state: 'not-a-dispute' as const, issueKey: key };
  const result = await buildPackFor({ id, key }, (context as { accountId?: string }).accountId ?? 'unknown');
  return { result, view: await view(key, id, pageUrlOf(context)) };
});

export const panelHandler = resolver.getDefinitions();
