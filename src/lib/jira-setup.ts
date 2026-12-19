// Jira configuration the setup wizard needs: work types, schemes, the dispute workflow, projects and
// link types. Every function is find-or-create, so a wizard step can be re-run safely (D-05).
// Runs as the admin who clicked the button: some of these calls are admin-only.

import { commentRequest, type CommentVisibility } from '../core/comment';
import api, { route } from '@forge/api';
import {
  DISPUTE_WORKFLOW_NAME,
  disputeWorkflowCreateBody,
  draftIsOnlyOurs,
  hasSubmitValidator,
  planStatuses,
  STATUS_NAMES_TO_LOOK_UP,
  type ExistingStatus,
  type SchemeMappings,
} from '../core/setup/workflow';
import { RECORD_PROPERTY_KEY } from '../core/record';
import { isTemporary, type FoundItem } from '../core/setup/ownership';
import { bulkFetch, findProject, JiraError, SERVICE_PROJECT_TEMPLATES, type ProjectSummary } from './jira';

// Both requesters share requestJira; asApp lacks only the external-auth helpers we never use.
type Requester = Pick<ReturnType<typeof api.asApp>, 'requestJira'>;

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

async function call<T>(as: Requester, path: ReturnType<typeof route>, what: string, init?: { method: string; body?: unknown }): Promise<T> {
  const res = await as.requestJira(path, init ? { method: init.method, headers: JSON_HEADERS, body: init.body === undefined ? undefined : JSON.stringify(init.body) } : { headers: JSON_HEADERS });
  const text = await res.text();
  if (!res.ok) throw new JiraError(what, res.status, text);
  return (text ? JSON.parse(text) : null) as T;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------------------------------------
// Work types and work type schemes
// ------------------------------------------------------------------------------------------------

interface IssueTypeInfo {
  id: string;
  name: string;
  subtask: boolean;
  scope?: unknown;
}

/** A global, standard work type with this name, created if missing. */
export async function ensureWorkType(name: string, description: string, as: Requester = api.asUser()): Promise<string> {
  const all = await call<IssueTypeInfo[]>(as, route`/rest/api/3/issuetype`, 'Listing work types');
  const hit = all.find((t) => !t.scope && !t.subtask && t.name.toLowerCase() === name.toLowerCase());
  if (hit) return hit.id;
  const created = await call<{ id: string }>(as, route`/rest/api/3/issuetype`, `Creating work type ${name}`, {
    method: 'POST',
    body: { name, description, hierarchyLevel: 0 },
  });
  return created.id;
}

/**
 * Make these work types available in the project. A scheme shared with other projects is never edited:
 * the project gets its own copy, so other projects are untouched.
 */
export async function ensureWorkTypesInProject(project: ProjectSummary, typeIds: readonly string[], as: Requester = api.asUser()): Promise<void> {
  const mapping = await call<{ values: { issueTypeScheme: { id: string; name: string; isDefault?: boolean }; projectIds: string[] }[] }>(
    as, route`/rest/api/3/issuetypescheme/project?projectId=${project.id}`, `Reading the work type scheme of ${project.key}`,
  );
  const entry = mapping.values[0];
  if (!entry) throw new Error(`Project ${project.key} has no work type scheme`);
  const schemeId = entry.issueTypeScheme.id;
  const items = await call<{ values: { issueTypeId: string }[] }>(
    as, route`/rest/api/3/issuetypescheme/mapping?issueTypeSchemeId=${schemeId}&maxResults=100`, 'Reading the scheme work types',
  );
  const current = items.values.map((v) => v.issueTypeId);
  const missing = typeIds.filter((id) => !current.includes(id));
  if (missing.length === 0) return;

  const shared = entry.issueTypeScheme.isDefault || schemeId === '10000' || entry.projectIds.length > 1;
  if (!shared) {
    await call(as, route`/rest/api/3/issuetypescheme/${schemeId}/issuetype`, 'Adding work types to the scheme', {
      method: 'PUT',
      body: { issueTypeIds: missing },
    });
    return;
  }
  const created = await call<{ issueTypeSchemeId: string }>(as, route`/rest/api/3/issuetypescheme`, 'Creating a work type scheme', {
    method: 'POST',
    body: { name: `${project.key}: Exhibita work types`, description: `Work types for ${project.name}, set up by Exhibita.`, issueTypeIds: [...current, ...missing] },
  });
  await call(as, route`/rest/api/3/issuetypescheme/project`, 'Assigning the work type scheme', {
    method: 'PUT',
    body: { issueTypeSchemeId: created.issueTypeSchemeId, projectId: project.id },
  });
}

// ------------------------------------------------------------------------------------------------
// Projects
// ------------------------------------------------------------------------------------------------

export async function myAccountId(as: Requester): Promise<string> {
  return (await call<{ accountId: string }>(as, route`/rest/api/3/myself`, 'Reading the current user')).accountId;
}

/** A project as Jira shows it. The description says which setup run made it, if one did. */
export interface ProjectDetails extends ProjectSummary {
  description?: string;
}

/** The project with this id or key, or null when there is none this account can see. */
export const readProject = (idOrKey: string, as: Requester = api.asUser()): Promise<ProjectDetails | null> => findProject(idOrKey, as);

export const SOFTWARE_PROJECT_TEMPLATES = ['com.pyxis.greenhopper.jira:gh-simplified-kanban-classic'] as const;

const PROJECT_KINDS = {
  /** A company-managed service project (verified: the finance template gives a real service desk). */
  service: { typeKey: 'service_desk', templates: SERVICE_PROJECT_TEMPLATES },
  /** A company-managed software project, for incidents and deploys. */
  software: { typeKey: 'software', templates: SOFTWARE_PROJECT_TEMPLATES },
} as const;

/** Create a project and answer with the id Jira gave it, which is what proves later that setup made it. */
export async function createProject(kind: keyof typeof PROJECT_KINDS, key: string, name: string, description: string, as: Requester = api.asUser()): Promise<string> {
  const { typeKey, templates } = PROJECT_KINDS[kind];
  const lead = await myAccountId(as);
  let last: unknown = null;
  for (const template of templates) {
    try {
      const made = await call<{ id: number | string }>(as, route`/rest/api/3/project`, `Creating project ${key}`, {
        method: 'POST',
        body: { key, name, description, projectTypeKey: typeKey, projectTemplateKey: template, leadAccountId: lead, assigneeType: 'UNASSIGNED' },
      });
      return String(made.id);
    } catch (error) {
      last = error;
      if (!(error instanceof JiraError) || error.status !== 400 || !/template/i.test(error.body)) throw error;
    }
  }
  throw last;
}

/**
 * Delete a project, by id. The caller has proven that setup made it and found nothing else in it. Permanently,
 * because a trashed project keeps its key and name for 60 days, so every remove and set-up cycle would drift to
 * SUP2, SUP3 and so on (found live, 27 Nov); to the trash when the caller could not look at everything in it.
 */
export async function deleteProject(id: string, to: 'nothing' | 'trash', as: Requester = api.asUser()): Promise<void> {
  await call(as, route`/rest/api/3/project/${id}?enableUndo=${String(to === 'trash')}`, 'Deleting a demo project', { method: 'DELETE' });
}

/**
 * Whether work items in a project can be hidden from people who can open the project: it has an issue security
 * scheme. Setup never gives one, so someone added it. Jira leaves hidden work items out of a search without a word.
 * Null when Jira would not say.
 */
export async function canHideItems(projectId: string, as: Requester = api.asUser()): Promise<boolean | null> {
  try {
    return !!(await call<{ id?: number | string } | null>(as, route`/rest/api/3/project/${projectId}/issuesecuritylevelscheme`, 'Reading the issue security scheme'))?.id;
  } catch (e) {
    if (e instanceof JiraError && e.status === 404) return false; // The project is there, so it has no scheme.
    if (e instanceof JiraError && !isTemporary(e.status)) return null;
    throw e;
  }
}

/** Pages of 100 work items read before giving up on seeing a whole project. The demo fills two. */
const LIST_PAGES = 20;

const ITEM_FIELDS = ['summary', 'creator', 'labels', 'created'];

/**
 * The work items a search finds, with what tells whose they are. `complete` is false when there are more than were
 * read. A search leaves out archived work items without a word (see readItems).
 */
export async function listItems(jql: string, as: Requester = api.asApp()): Promise<{ items: FoundItem[]; complete: boolean }> {
  const items: FoundItem[] = [];
  let nextPageToken: string | undefined;
  for (let i = 0; i < LIST_PAGES; i++) {
    const page = await call<{ issues: IssueWithOwner[]; nextPageToken?: string }>(as, route`/rest/api/3/search/jql`, 'Listing work items', {
      method: 'POST',
      body: { jql, fields: ITEM_FIELDS, properties: [RECORD_PROPERTY_KEY], maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) },
    });
    items.push(...page.issues.map(asFoundItem));
    nextPageToken = page.nextPageToken;
    if (!nextPageToken) return { items, complete: true };
  }
  return { items, complete: false };
}

/** Those of these work items that are there, archived ones too. One that was moved answers with its new key. */
export const readItems = async (keys: readonly string[], as: Requester = api.asApp()): Promise<FoundItem[]> =>
  (await bulkFetch<IssueWithOwner['fields']>(keys, ITEM_FIELDS, 'Reading work items', as, [RECORD_PROPERTY_KEY])).map(asFoundItem);

/** One work item, or null when it is gone. */
export async function readItem(key: string, as: Requester = api.asApp()): Promise<FoundItem | null> {
  try {
    return asFoundItem(await call<IssueWithOwner>(as, route`/rest/api/3/issue/${key}?fields=summary,creator,labels,created&properties=${RECORD_PROPERTY_KEY}`, `Reading ${key}`));
  } catch (e) {
    if (e instanceof JiraError && e.status === 404) return null;
    throw e;
  }
}

interface IssueWithOwner {
  id: string;
  key: string;
  fields?: { summary?: string; creator?: { accountId?: string } | null; labels?: string[]; created?: string };
  properties?: Record<string, unknown>;
}

const asFoundItem = (i: IssueWithOwner): FoundItem => ({
  id: i.id,
  key: i.key,
  summary: i.fields?.summary ?? '',
  creatorId: i.fields?.creator?.accountId ?? null,
  disputeId: (i.properties?.[RECORD_PROPERTY_KEY] as { dispute?: { externalId?: string } } | undefined)?.dispute?.externalId ?? null,
  labels: i.fields?.labels ?? [],
  createdAt: i.fields?.created ?? null,
});

// ------------------------------------------------------------------------------------------------
// The dispute workflow
// ------------------------------------------------------------------------------------------------

interface WorkflowRead {
  id: string;
  name: string;
  transitions: { name: string; validators?: { ruleKey: string; parameters?: Record<string, unknown> }[] }[];
}

async function findWorkflow(name: string, as: Requester): Promise<WorkflowRead | null> {
  const res = await call<{ workflows: WorkflowRead[] }>(as, route`/rest/api/3/workflows`, `Reading workflow ${name}`, {
    method: 'POST',
    body: { workflowNames: [name] },
  }).catch((e: unknown) => {
    if (e instanceof JiraError && (e.status === 404 || e.status === 400)) return { workflows: [] };
    throw e;
  });
  return res.workflows.find((w) => w.name === name) ?? null;
}

/** Global and project statuses whose names match the dispute statuses or their variants. */
async function lookUpStatuses(as: Requester): Promise<ExistingStatus[]> {
  const found = await Promise.all(
    STATUS_NAMES_TO_LOOK_UP.map(async (name) => {
      const res = await call<{ values: { id: string; name: string; statusCategory: string; scope?: { type: string } }[] }>(
        as, route`/rest/api/3/statuses/search?searchString=${name}&maxResults=50`, `Looking up status ${name}`,
      );
      return res.values
        .filter((v) => v.name.toLowerCase() === name.toLowerCase())
        .map((v) => ({ id: v.id, name: v.name, category: v.statusCategory, global: !v.scope || v.scope.type === 'GLOBAL' }));
    }),
  );
  const byId = new Map(found.flat().map((s) => [s.id, s]));
  return [...byId.values()];
}

export type WorkflowSetup = { name: string; created: boolean };

/** A global Jira workflow can outlive the demo or belong to a different Forge environment. */
export async function ensureDisputeWorkflow(validatorKey: string, as: Requester = api.asUser()): Promise<WorkflowSetup> {
  let name = DISPUTE_WORKFLOW_NAME;
  let existing = await findWorkflow(name, as);
  if (existing && !hasSubmitValidator(existing.transitions, validatorKey)) {
    // Leave that workflow and its other projects alone. The extension ARI contains the environment id.
    const environment = validatorKey.split('/')[2];
    if (!environment) throw new Error('Cannot identify the environment for the Exhibita submit check.');
    name = `${DISPUTE_WORKFLOW_NAME} (${environment})`;
    existing = await findWorkflow(name, as);
  }
  const missing = () => new Error(`Could not verify the Exhibita submit check for this installation in "${name}". Check the Submit to network transition in Jira, then resume setup.`);
  if (existing) {
    if (!hasSubmitValidator(existing.transitions, validatorKey)) throw missing();
    return { name, created: false };
  }
  const body = disputeWorkflowCreateBody({ name, statuses: planStatuses(await lookUpStatuses(as)), validatorKey, uuid: () => crypto.randomUUID() });
  const created = await call<{ workflows: { id: string }[] }>(as, route`/rest/api/3/workflows/create`, 'Creating the dispute workflow', {
    method: 'POST',
    body,
  });
  const id = created.workflows[0]?.id;
  if (!id) throw new Error('Jira did not return the new workflow');
  const check = await findWorkflow(name, as);
  if (!check || !hasSubmitValidator(check.transitions, validatorKey)) throw missing();
  return { name, created: true };
}

interface WorkflowScheme {
  id: number;
  name: string;
  defaultWorkflow: string;
  issueTypeMappings: Record<string, string>;
  projectIds?: string[];
}

async function statusIdsOfWorkflow(name: string, as: Requester): Promise<string[]> {
  const res = await call<{ values: { statuses?: { id: string }[] }[] }>(
    as, route`/rest/api/3/workflow/search?workflowName=${name}&expand=statuses`, `Reading statuses of ${name}`,
  );
  return (res.values[0]?.statuses ?? []).map((s) => s.id);
}

/** Work items of this type already in the project. Remapping their workflow would move them all to New. */
async function countItemsOfType(project: ProjectSummary, typeId: string, as: Requester): Promise<number> {
  const res = await call<{ count: number }>(as, route`/rest/api/3/search/approximate-count`, 'Counting work items', {
    method: 'POST',
    body: { jql: `project = "${project.key}" AND issuetype = ${typeId}` },
  });
  return res.count;
}

/**
 * Start mapping the work type to the dispute workflow in the project's workflow scheme. Active schemes
 * change through a draft that Jira publishes asynchronously, so this returns the publish task, polled
 * with publishTaskStatus on later calls; each resolver call stays well inside its time limit.
 */
export async function startDisputeWorkflowMapping(project: ProjectSummary, typeId: string, workflowName: string, as: Requester = api.asUser()): Promise<'already' | { taskId: string }> {
  const res = await call<{ values: { workflowScheme: WorkflowScheme; projectIds: string[] }[] }>(
    as, route`/rest/api/3/workflowscheme/project?projectId=${project.id}`, `Reading the workflow scheme of ${project.key}`,
  );
  const entry = res.values[0];
  if (!entry) throw new Error(`Project ${project.key} has no workflow scheme`);
  const scheme = entry.workflowScheme;
  if (scheme.issueTypeMappings[typeId] === workflowName) return 'already';
  if (entry.projectIds.length > 1) {
    throw new Error(`The workflow scheme "${scheme.name}" is shared with other projects. Give ${project.key} its own scheme, then resume setup.`);
  }
  const existingItems = await countItemsOfType(project, typeId, as);
  if (existingItems > 0) {
    throw new Error(`${project.key} already has ${existingItems} work items of type Dispute on another workflow. Switching would move them all to New, so setup stopped. Choose an empty disputes project, or map the workflow by hand.`);
  }

  const oldWorkflow = scheme.issueTypeMappings[typeId] ?? scheme.defaultWorkflow;
  const planned = planStatuses(await lookUpStatuses(as)).new;
  const newStatusId = planned && 'id' in planned ? planned.id : undefined;
  if (!newStatusId) throw new Error('The New status is missing; create the dispute workflow first');
  const oldStatuses = await statusIdsOfWorkflow(oldWorkflow, as).catch(() => [] as string[]);

  await call(as, route`/rest/api/3/workflowscheme/${scheme.id}/createdraft`, 'Drafting the workflow scheme', { method: 'POST' }).catch(async (e: unknown) => {
    // 400 when there is a draft already: one an interrupted setup left, or one someone is still working on.
    if (!(e instanceof JiraError && e.status === 400)) throw e;
    const draft = await call<SchemeMappings>(as, route`/rest/api/3/workflowscheme/${scheme.id}/draft`, 'Reading the workflow scheme draft').catch(() => {
      throw e;
    });
    if (!draftIsOnlyOurs(scheme, draft, typeId, workflowName)) {
      throw new Error(`The workflow scheme "${scheme.name}" of ${project.key} has unpublished changes that setup did not make. Publish or discard that draft in Jira, then resume setup.`);
    }
  });
  await call(as, route`/rest/api/3/workflowscheme/${scheme.id}/draft/issuetype/${typeId}`, 'Mapping the work type in the draft', {
    method: 'PUT',
    body: { issueType: typeId, workflow: workflowName },
  });
  const statusMappings = oldStatuses.filter((id) => id !== newStatusId).map((statusId) => ({ issueTypeId: typeId, statusId, newStatusId }));
  const task = await call<{ self: string }>(as, route`/rest/api/3/workflowscheme/${scheme.id}/draft/publish`, 'Publishing the workflow scheme', {
    method: 'POST',
    body: { statusMappings },
  });
  return { taskId: task.self.split('/').pop() ?? '' };
}

/**
 * Poll a publish task briefly. 'running' means call again later. `failed` is final: the task has ended, or Jira
 * has no record of it, so only a new publish can help. A temporary error is thrown, since the task may still run.
 */
export async function publishTaskStatus(taskId: string, as: Requester = api.asUser()): Promise<'complete' | 'running' | { failed: string }> {
  for (let i = 0; i < 5; i++) {
    let t: { status: string; message?: string };
    try {
      t = await call(as, route`/rest/api/3/task/${taskId}`, 'Checking the publish task');
    } catch (e) {
      if (e instanceof JiraError && !isTemporary(e.status)) return { failed: e.message };
      throw e;
    }
    if (t.status === 'COMPLETE') return 'complete';
    if (['FAILED', 'CANCELLED', 'DEAD'].includes(t.status)) return { failed: t.message ?? t.status };
    await sleep(1000);
  }
  return 'running';
}

// ------------------------------------------------------------------------------------------------
// Links and issues
// ------------------------------------------------------------------------------------------------

export const CAUSES_LINK = { name: 'Causes', outward: 'causes', inward: 'is caused by' } as const;

/** The "Causes" link type that records an explicit cause (invariant 7). JSM sites usually have it. */
export async function ensureCausesLinkType(as: Requester = api.asUser()): Promise<string> {
  const res = await call<{ issueLinkTypes: { name: string; inward: string; outward: string }[] }>(as, route`/rest/api/3/issueLinkType`, 'Listing link types');
  const hit = res.issueLinkTypes.find((t) => t.outward.toLowerCase() === CAUSES_LINK.outward && t.inward.toLowerCase() === CAUSES_LINK.inward);
  if (hit) return hit.name;
  await call(as, route`/rest/api/3/issueLinkType`, 'Creating the Causes link type', { method: 'POST', body: CAUSES_LINK });
  return CAUSES_LINK.name;
}

export interface BulkResult {
  /** One entry per input, in input order: the created work item, or null where Jira refused it. */
  created: ({ id: string; key: string } | null)[];
  /** Why the refused ones failed, for the error message. */
  errors: string[];
}

/**
 * Create up to 50 work items in one call. Jira creates the good ones even when some fail, so the result
 * keeps every success by position; callers record those before reporting the failures, or a resumed run
 * would create them twice (review C).
 */
export async function createIssuesBulk(issueUpdates: readonly { fields: Record<string, unknown> }[], as: Requester = api.asApp()): Promise<BulkResult> {
  if (issueUpdates.length > 50) throw new RangeError('Jira creates at most 50 work items per call');
  const res = await as.requestJira(route`/rest/api/3/issue/bulk`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ issueUpdates }) });
  const text = await res.text();
  if (!res.ok && res.status !== 400) throw new JiraError('Creating work items', res.status, text);
  const body = (text ? JSON.parse(text) : {}) as { issues?: { id: string; key: string }[]; errors?: { failedElementNumber: number; elementErrors: unknown }[] };
  const failed = new Set((body.errors ?? []).map((e) => e.failedElementNumber));
  const ok = [...(body.issues ?? [])];
  const created = issueUpdates.map((_, i) => (failed.has(i) ? null : (ok.shift() ?? null)));
  return { created, errors: (body.errors ?? []).map((e) => JSON.stringify(e.elementErrors).slice(0, 200)) };
}

/** Post a comment. Say who may read it: Exhibita's own notes are internal, customer messages public. */
export async function addComment(issueKey: string, text: string, visibility: CommentVisibility, as: Requester = api.asApp()): Promise<string> {
  const res = await call<{ id: string }>(as, route`/rest/api/3/issue/${issueKey}/comment`, `Commenting on ${issueKey}`, {
    method: 'POST',
    body: commentRequest(adfParagraphs(text), visibility),
  });
  return res.id;
}

/**
 * Record "cause causes effect", e.g. a deploy causes an incident. Jira's create call reads the other way
 * round from its field names: the inwardIssue is the one doing the outward verb ("causes"). Verified
 * live: the reverse shape made INC-1 read "causes DEP-1". By numeric id: a key can lead to another work item.
 */
export async function linkCauses(linkType: string, causeId: string, effectId: string, as: Requester = api.asApp()): Promise<void> {
  await call(as, route`/rest/api/3/issueLink`, `Linking work item ${causeId} to ${effectId}`, {
    method: 'POST',
    body: { type: { name: linkType }, inwardIssue: { id: causeId }, outwardIssue: { id: effectId } },
  });
}

export async function setIssueProperty(issueKey: string, propertyKey: string, value: unknown, as: Requester = api.asApp()): Promise<void> {
  const res = await as.requestJira(route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(value),
  });
  if (!res.ok) throw new JiraError(`Setting ${propertyKey} on ${issueKey}`, res.status, await res.text());
}

/** Plain text to an Atlassian Document Format document, one paragraph per line. */
export function adfParagraphs(text: string) {
  return {
    type: 'doc',
    version: 1,
    content: text.split('\n').map((line) => (line ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph', content: [] })),
  };
}
