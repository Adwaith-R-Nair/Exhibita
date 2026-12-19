// Thin, typed wrappers over the Jira REST API. Everything that talks to Jira goes through here.

import api, { route } from '@forge/api';
import { chooseWorkType, type WorkTypeOption } from '../core/intake/issue-type';
import { chunks, mapPool } from '../core/pool';
import { withRateRetry } from '../core/rate-retry';
import { asDisputeRecord, RECORD_PROPERTY_KEY, type DisputeRecord } from '../core/record';
import { mirrorOf, type RecordCopy } from '../core/record-copy';
import { isTemporary } from '../core/setup/ownership';

export class JiraError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`${message} (HTTP ${status}): ${body.slice(0, 300)}`);
  }
}

// asApp and asUser both provide requestJira, which is all these wrappers use.
type Requester = Pick<ReturnType<typeof api.asApp>, 'requestJira'>;

async function json<T>(res: Awaited<ReturnType<Requester['requestJira']>>, what: string): Promise<T> {
  const text = await res.text();
  if (!res.ok) throw new JiraError(what, res.status, text);
  return (text ? JSON.parse(text) : null) as T;
}

export interface ProjectSummary {
  id: string;
  key: string;
  name: string;
  projectTypeKey: string;
}

export async function findProject(key: string, as: Requester = api.asApp()): Promise<ProjectSummary | null> {
  const res = await as.requestJira(route`/rest/api/3/project/${key}`);
  if (res.status === 404) return null;
  return json<ProjectSummary>(res, `Reading project ${key}`);
}

/** Whether the app finds this project, or null when Jira would not say. Intake creates disputes as the app. */
export const projectExists = (key: string): Promise<boolean | null> => findProject(key).then((p) => p !== null, () => null);

export async function listProjects(as: Requester = api.asApp()): Promise<ProjectSummary[]> {
  const res = await as.requestJira(route`/rest/api/3/project/search?maxResults=50`);
  const body = await json<{ values: ProjectSummary[] }>(res, 'Listing projects');
  return body.values;
}

/** Service project templates to try, most fitting first. Sites differ in which ones they offer. */
export const SERVICE_PROJECT_TEMPLATES = [
  // Verified live (26 Nov): creates a company-managed service project with a real service desk.
  // 'simplified-general-service-desk' looked accepted but built a shell project with no service desk.
  'com.atlassian.servicedesk:simplified-finance-service-desk',
  'com.atlassian.servicedesk:simplified-it-service-management',
] as const;

/**
 * Create the Jira Service Management project disputes land in. Runs as the admin who clicked the
 * button, who becomes the project lead. Tries each template until the site accepts one.
 */
export async function createServiceProject(
  key: string,
  name: string,
  as: Requester = api.asUser(),
): Promise<ProjectSummary & { template: string }> {
  const me = await json<{ accountId: string }>(await as.requestJira(route`/rest/api/3/myself`), 'Reading the current user');
  let lastError: unknown = null;
  for (const template of SERVICE_PROJECT_TEMPLATES) {
    const res = await as.requestJira(route`/rest/api/3/project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        key,
        name,
        projectTypeKey: 'service_desk',
        projectTemplateKey: template,
        leadAccountId: me.accountId,
        assigneeType: 'UNASSIGNED',
        description: 'Card disputes, one work item per chargeback. Created by Exhibita.',
      }),
    });
    try {
      await json<{ id: number; key: string }>(res, `Creating project ${key} from ${template}`);
      const project = await findProject(key, as);
      if (!project) throw new Error(`Project ${key} was created but cannot be read back`);
      return { ...project, template };
    } catch (error) {
      lastError = error;
      // A 400 that names the template means the site doesn't offer it; try the next one.
      if (!(error instanceof JiraError) || error.status !== 400 || !/template/i.test(error.body)) throw error;
    }
  }
  throw lastError;
}

/**
 * Put a user in the project's admin and agent roles. Creating a service project through the REST
 * API makes the caller the lead but not an agent, and JSM hides app panels from non-agents.
 */
export async function ensureProjectRoles(
  key: string,
  accountId: string,
  roleNames: readonly string[] = ['Administrators', 'Service Desk Team'],
  as: Requester = api.asUser(),
): Promise<string[]> {
  const roles = await json<Record<string, string>>(await as.requestJira(route`/rest/api/3/project/${key}/role`), `Reading roles of ${key}`);
  const added: string[] = [];
  for (const name of roleNames) {
    const url = roles[name];
    const id = url?.split('/').pop();
    if (!id) continue;
    const role = await json<{ actors?: { actorUser?: { accountId: string } }[] }>(
      await as.requestJira(route`/rest/api/3/project/${key}/role/${id}`),
      `Reading role ${name}`,
    );
    if (role.actors?.some((a) => a.actorUser?.accountId === accountId)) continue;
    await json(
      await as.requestJira(route`/rest/api/3/project/${key}/role/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ user: [accountId] }),
      }),
      `Adding the user to ${name}`,
    );
    added.push(name);
  }
  return added;
}

/** The standard work type disputes are created as (see chooseWorkType). */
export async function pickIssueType(projectId: string, as: Requester = api.asApp()): Promise<WorkTypeOption> {
  const res = await as.requestJira(route`/rest/api/3/issuetype/project?projectId=${projectId}`);
  const chosen = chooseWorkType(await json<WorkTypeOption[]>(res, 'Reading issue types'));
  if (!chosen) throw new Error(`Project ${projectId} has no standard work types`);
  return chosen;
}

/**
 * Jira refuses a summary with a line break, and one over 255 characters. Ids and reasons in it come from outside,
 * so it is made one line here, for every caller; the ids themselves are kept as sent.
 */
const oneLine = (summary: string) => summary.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 255).replace(/[\uD800-\uDBFF]$/, '');

export async function createIssue(
  fields: { projectId: string; issueTypeId: string; summary: string; description: string; labels?: string[]; duedate?: string; properties?: { key: string; value: unknown }[] },
  as: Requester = api.asApp(),
): Promise<{ id: string; key: string }> {
  const res = await as.requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      // Properties set here exist from the moment the work item does, so a search by them never has to wait for a second write.
      ...(fields.properties?.length ? { properties: fields.properties } : {}),
      fields: {
        project: { id: fields.projectId },
        issuetype: { id: fields.issueTypeId },
        summary: oneLine(fields.summary),
        labels: fields.labels ?? [],
        ...(fields.duedate ? { duedate: fields.duedate } : {}),
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: fields.description }] }],
        },
      },
    }),
  });
  return json<{ id: string; key: string }>(res, 'Creating issue');
}

/** The copy on the work item exactly as it is, readable as a record or not; null when there is none. */
export async function readRecordCopy(issueId: string, as: Requester = api.asApp()): Promise<unknown> {
  const res = await as.requestJira(route`/rest/api/3/issue/${issueId}/properties/${RECORD_PROPERTY_KEY}`);
  if (res.status === 404) return null;
  return (await json<{ value: unknown }>(res, `Reading dispute record on work item ${issueId}`)).value;
}

export const readDisputeRecord = async (issueId: string, as?: Requester): Promise<DisputeRecord | null> => asDisputeRecord(await readRecordCopy(issueId, as));

export const writeDisputeRecord = (issueId: string, record: DisputeRecord, as?: Requester): Promise<void> => writeRecordCopy(issueId, mirrorOf(record), as);

export async function writeRecordCopy(issueId: string, copy: RecordCopy, as: Requester = api.asApp()): Promise<void> {
  // Collection writes the record after every source, so a burst of disputes (demo setup, a processor
  // backlog) can be rate limited. The PUT is safe to repeat; retry instead of leaving a half-read record.
  const body = JSON.stringify(copy);
  const res = await withRateRetry(
    () => as.requestJira(route`/rest/api/3/issue/${issueId}/properties/${RECORD_PROPERTY_KEY}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body }),
    (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  );
  if (!res.ok) throw new JiraError(`Writing dispute record on work item ${issueId}`, res.status, await res.text());
}

/**
 * Delete a work item this app made, for example a duplicate it lost the race to. A missing one counts as done, and so
 * does one whose key now answers with another: after a move the old key leads to the work item that was moved, so the
 * delete always goes by id.
 */
export async function deleteIssue(idOrKey: string, as: Requester = api.asApp()): Promise<void> {
  let id = idOrKey;
  if (!/^\d+$/.test(idOrKey)) {
    const now = await getIssue(idOrKey, as);
    if (now?.key !== idOrKey) return;
    id = now.id;
  }
  const res = await as.requestJira(route`/rest/api/3/issue/${id}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404) throw new JiraError(`Deleting ${idOrKey}`, res.status, await res.text());
}

/**
 * The numeric id of the work item this id or key leads to, or null if there is none. An old key leads to the work item
 * that was moved away from it, so for a key this does not say that the work item is still the one recorded under it.
 */
export async function getIssueId(issueKey: string, as: Requester = api.asApp()): Promise<string | null> {
  const res = await as.requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary`);
  if (res.status === 404) return null;
  return (await json<{ id: string }>(res, `Reading ${issueKey}`)).id;
}

/** A work item's identity and status now. */
export interface IssueInfo {
  id: string;
  /** The current key: a work item that was moved, or whose project was renamed, answers with its new one. */
  key: string;
  summary: string;
  status: string;
  done: boolean;
  /** The account that made it, which nobody can edit. */
  creatorId: string | null;
}

type FetchedIssue = { id: string; key: string; fields: { summary?: string; creator?: { accountId?: string } | null; status?: { name: string; statusCategory?: { key: string } } } };
const infoOf = (issue: FetchedIssue): IssueInfo => ({
  id: issue.id,
  key: issue.key,
  summary: issue.fields.summary ?? issue.key,
  status: issue.fields.status?.name ?? '',
  done: issue.fields.status?.statusCategory?.key === 'done',
  creatorId: issue.fields.creator?.accountId ?? null,
});

/** One work item now, under its current key, or null if it doesn't exist. An old key still finds a moved one. */
export async function getIssue(issueKey: string, as: Requester = api.asApp()): Promise<IssueInfo | null> {
  const res = await as.requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,status,creator`);
  return res.status === 404 ? null : infoOf(await json<FetchedIssue>(res, `Reading ${issueKey}`));
}

/** Bulk and single reads of work items in flight at once. Jira limits writes, not reads, but stay modest. */
const BULK_READS = 4;
const SINGLE_READS = 8;
/** Work items a bulk read could not return that are asked for one by one. When it is more, Jira is busy, and asking for each would not help it. */
const ASK_ONCE_MORE = 50;

/**
 * Read work items by key or id in bulk. Jira leaves out one that does not exist or that the caller may not see, but
 * lists under `issueErrors` one that it has and could not return just now. That one is asked for once more, on its
 * own, which says for certain. If Jira still cannot say, this is an error: such a work item is never left out as if
 * it were deleted or hidden.
 */
export async function bulkFetch<F>(keys: readonly string[], fields: readonly string[], what: string, as: Requester, properties: readonly string[] = []): Promise<{ id: string; key: string; fields: F; properties?: Record<string, unknown> }[]> {
  type Found = { id: string; key: string; fields: F; properties?: Record<string, unknown> };
  const pages = await mapPool(chunks(keys, 100), BULK_READS, async (batch) => {
    const res = await as.requestJira(route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ issueIdsOrKeys: batch, fields, ...(properties.length > 0 ? { properties } : {}) }),
    });
    return json<{ issues?: Found[]; issueErrors?: { id?: string }[] }>(res, what);
  });
  const notYet = pages.flatMap((page) => page.issueErrors ?? []);
  const ids = notYet.flatMap((e) => e.id ?? []);
  if (ids.length < notYet.length || ids.length > ASK_ONCE_MORE) throw new JiraError(what, 503, `Jira could not return ${notYet.length} of the work items just now. Try again in a minute.`);
  const late = await mapPool(ids, SINGLE_READS, async (id): Promise<Found[]> => {
    const asked = fields.join(',');
    const res = await as.requestJira(properties.length > 0 ? route`/rest/api/3/issue/${id}?fields=${asked}&properties=${properties.join(',')}` : route`/rest/api/3/issue/${id}?fields=${asked}`);
    if (res.status === 404) return [];
    if (isTemporary(res.status)) throw new JiraError(what, res.status, 'Jira could not return one of the work items just now. Try again in a minute.');
    return [await json<Found>(res, what)];
  });
  return [...pages.flatMap((page) => page.issues ?? []), ...late.flat()];
}

/**
 * Read work items by key, live, indexed by their current key. Unlike a JQL "key in (...)" search, a deleted key
 * is left out on its own instead of failing the whole request, and nothing depends on the search index catching
 * up. One that moved is found by its old key but answers with its new one, so a caller holding old keys must
 * match it up (see lib/systemic).
 */
export async function fetchIssues(keys: readonly string[], as: Requester = api.asApp()): Promise<Map<string, IssueInfo>> {
  const found = await bulkFetch<FetchedIssue['fields']>(keys, ['summary', 'status', 'creator'], 'Reading work items', as);
  return new Map(found.map((issue) => [issue.key, infoOf(issue)]));
}

/**
 * The work item in a project that carries this label, if any. Used to find what an earlier attempt created
 * before its answer was lost. Jira's search index can trail a new work item by seconds, so a miss right after
 * an attempt proves nothing (see lib/systemic).
 */
export async function findIssueByLabel(projectKey: string, label: string, as: Requester = api.asApp()): Promise<{ id: string; key: string } | null> {
  const quoted = (v: string) => `"${v.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  const res = await as.requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jql: `project = ${quoted(projectKey)} AND labels = ${quoted(label)} ORDER BY created ASC`, maxResults: 1, fields: ['key'] }),
  });
  const [found] = (await json<{ issues: { id: string; key: string }[] }>(res, 'Searching for an earlier work item')).issues;
  return found ? { id: found.id, key: found.key } : null;
}
