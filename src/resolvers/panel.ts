// Backend for the issue panel: evaluates the dispute on the current work item, and re-collects evidence.

import { createResolver } from '../lib/resolver';
import { appUrls } from '../core/app-urls';
import { collectAndSave } from '../lib/collect';
import { getConfig } from '../lib/config';
import { evaluateIssue } from '../lib/evaluate-issue';
import { getIssueId } from '../lib/jira';
import { buildPackFor, packStillMatches, readPack } from '../lib/pack';
import { NotAllowedError, userCanBrowse } from '../lib/permissions';
import { loadRecord } from '../lib/records';

type Ctx = { extension?: { issue?: { key?: string; id?: string | number } }; localId?: string };

/** The Exhibita page's address, from this module's extension id: .../extension/{app}/{env}/static/{module}. */
const pageUrlOf = (context: unknown): string | null => appUrls((context as Ctx).localId)?.page ?? null;

const issueOf = (context: unknown) => {
  const issue = (context as Ctx).extension?.issue;
  return { key: issue?.key, id: issue?.id !== undefined ? String(issue.id) : undefined };
};

async function view(issueKey: string, givenId?: string, pageUrl: string | null = null) {
  const issueId = givenId ?? (await getIssueId(issueKey)) ?? undefined;
  const loaded = await evaluateIssue(issueKey, issueId);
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

resolver.define('getEvaluation', async ({ context }) => {
  const { key, id } = issueOf(context);
  if (!key) return { state: 'no-issue' as const };
  await requireBrowse(key);
  return view(key, id, pageUrlOf(context));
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
