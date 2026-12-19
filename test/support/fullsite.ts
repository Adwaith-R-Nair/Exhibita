// Lets the real setup (seedStart and seedStep) and the real removal run end to end on the in-memory site.
// The base fake answers issues, comments and SQL; this adds the rest of what setup calls: project create
// and delete, work types, the dispute workflow, link types, and Confluence spaces, pages and properties.
//
// Every answer here is a guess at how Jira or Confluence behaves, kept as simple as the code under test
// needs. A live run is the only proof that the guesses are right:
// - POST /project answers 400 with errors.projectKey or errors.projectName when the key or name is held
//   by a live project, or by a trashed one (only when `site.trashOnDelete` is set).
// - Work types, the workflow, statuses, the workflow scheme draft and its publish task answer in the
//   shapes the code reads, and publishing completes at once.
// - Confluence space, page and page-property answers follow the v2 shapes the code reads.
// - Deleting one page needs the delete:page:confluence scope, as Atlassian documents. The manifest does not
//   ask for it, so the answer is 401 before the page is even looked up, unless `site.canDeletePages` is set.
// - Deleting a space (v1) is permanent and takes every page in it.
// - A space says when it was made, and a page when its present version was written (v2 `createdAt`).
// - A project without an issue security scheme answers 404 when asked for it.

import { readFileSync } from 'node:fs';
import { processIntake } from '../../src/intake/consumer';
import { DEMO_STATE_KEY } from '../../src/lib/demo-label';
import { runOf, type SeedState } from '../../src/lib/seed';
import { adminHandler } from '../../src/resolvers/admin';
import { addProject, findIssue, httpHooks, invoke, issues, pages, projectKeyOf, projects, queued, reply, runSql, store, webuiOf, type FakeRequest, type FakeResponse } from './forge';

interface Body {
  [key: string]: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const manifestAllowsPageDelete = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8').includes('delete:page:confluence');

export const site = {
  types: [{ id: '1', name: 'Task', subtask: false, hierarchyLevel: 0 }] as { id: string; name: string; subtask: boolean; hierarchyLevel: number }[],
  /** Keys and names that stay held after a project is deleted, when `trashOnDelete` is on. */
  trashed: new Set<string>(),
  trashedNames: new Set<string>(),
  trashOnDelete: false,
  names: new Map<string, string>(),
  /** Project descriptions, by project id. */
  descriptions: new Map<string, string>(),
  workflows: [] as { name: string; transitions: unknown[] }[],
  links: [] as string[],
  linkTypes: [{ name: 'Causes', inward: 'is caused by', outward: 'causes' }],
  spaces: new Map<string, { id: string; key: string; name: string; description?: string; homepageId?: string; createdAt?: string }>(),
  /** Blog posts, by id, with the space each is in. */
  blogPosts: new Map<string, { title: string; spaceId: string }>(),
  canDeletePages: manifestAllowsPageDelete,
  pageSpace: new Map<string, string>(),
  pageVersions: new Map<string, number>(),
  /** When each page was last written. One a test adds by hand has none. */
  pageWritten: new Map<string, string>(),
  /** Archived pages. Confluence lists them with the others unless it is asked for one status only (v2 `status`). */
  archivedPages: new Set<string>(),
  /** Projects, by id, that were given an issue security scheme. */
  securitySchemes: new Set<string>(),
  mapped: false,
  statuses: [] as { id: string; name: string; statusCategory: string }[],
  nextPage: 900_000,
  nextSpace: 300,
  counts: { projectCreates: 0, bulk: 0, comments: 0 },
};

export function resetSite(): void {
  site.types = [{ id: '1', name: 'Task', subtask: false, hierarchyLevel: 0 }];
  site.trashed.clear();
  site.trashedNames.clear();
  site.trashOnDelete = false;
  site.names.clear();
  site.descriptions.clear();
  site.blogPosts.clear();
  site.canDeletePages = manifestAllowsPageDelete;
  site.nextSpace = 300;
  site.workflows = [];
  site.links = [];
  site.linkTypes = [{ name: 'Causes', inward: 'is caused by', outward: 'causes' }];
  site.spaces.clear();
  site.pageSpace.clear();
  site.pageVersions.clear();
  site.pageWritten.clear();
  site.archivedPages.clear();
  site.securitySchemes.clear();
  site.mapped = false;
  site.statuses = [];
  site.nextPage = 900_000;
  site.counts = { projectCreates: 0, bulk: 0, comments: 0 };
}

function jiraAnswer(req: FakeRequest, url: URL, b: Body): FakeResponse | undefined {
  const rest = url.pathname.replace('/rest/api/3/', '');
  const parts = rest.split('/');
  if (rest === 'project' && req.method === 'POST') {
    const key = b.key as string;
    const name = b.name as string;
    if (projects.has(key) || site.trashed.has(key)) return reply(400, { errors: { projectKey: 'Project keys must be unique.' } });
    if ([...site.names.values()].includes(name) || site.trashedNames.has(name)) return reply(400, { errors: { projectName: 'A project with that name already exists.' } });
    site.counts.projectCreates++;
    addProject(key);
    site.names.set(key, name);
    site.descriptions.set(projects.get(key)!, b.description ?? '');
    return reply(201, { id: Number(projects.get(key)), key });
  }
  if (parts[0] === 'project' && parts[1] && req.method === 'DELETE') {
    const key = projectKeyOf(decodeURIComponent(parts[1]));
    if (!key) return reply(404, {});
    if ((site.trashOnDelete || url.searchParams.get('enableUndo') === 'true') && projects.has(key)) {
      site.trashed.add(key);
      if (site.names.get(key)) site.trashedNames.add(site.names.get(key)!);
    }
    site.names.delete(key);
    return undefined; // the base fake removes the project and its work items
  }
  if (parts[0] === 'project' && parts[2] === 'role') return reply(200, {});
  if (parts[0] === 'project' && parts[2] === 'issuesecuritylevelscheme') return site.securitySchemes.has(parts[1]!) ? reply(200, { id: 10000, name: 'Staff only' }) : reply(404, {});
  if (parts[0] === 'project' && parts[1] && !parts[2]) {
    const key = projectKeyOf(decodeURIComponent(parts[1]));
    const id = key && projects.get(key);
    return key && id ? reply(200, { id, key, name: site.names.get(key) ?? key, description: site.descriptions.get(id) ?? '', projectTypeKey: 'service_desk' }) : reply(404, {});
  }
  if (rest === 'issuetype' && req.method === 'GET') return reply(200, site.types);
  if (rest === 'issuetype' && req.method === 'POST') {
    const type = { id: String(100 + site.types.length), name: b.name, subtask: false, hierarchyLevel: 0 };
    site.types.push(type);
    return reply(201, type);
  }
  if (rest === 'issuetype/project') return reply(200, site.types);
  if (rest === 'issuetypescheme/project' && req.method === 'GET') return reply(200, { values: [{ issueTypeScheme: { id: '10500', name: 'S', isDefault: false }, projectIds: [url.searchParams.get('projectId')] }] });
  if (parts[0] === 'issuetypescheme' && parts[1] === 'mapping') return reply(200, { values: site.types.map((t) => ({ issueTypeId: t.id })) });
  if (parts[0] === 'issuetypescheme') return reply(200, {});
  if (rest === 'workflows' && req.method === 'POST') return reply(200, { workflows: site.workflows });
  if (rest === 'workflows/create') {
    site.workflows.push({ ...b.workflows[0], transitions: b.workflows[0].transitions });
    for (const st of b.statuses) if (!st.id && !site.statuses.some((x) => x.name === st.name)) site.statuses.push({ id: String(200 + site.statuses.length), name: st.name, statusCategory: st.statusCategory });
    return reply(201, { workflows: [{ id: 'wf1' }] });
  }
  if (parts[0] === 'statuses') {
    const q = (url.searchParams.get('searchString') ?? '').toLowerCase();
    return reply(200, { values: site.statuses.filter((x) => x.name.toLowerCase().includes(q)) });
  }
  if (rest === 'workflow/search') return reply(200, { values: [{ statuses: [] }] });
  if (rest === 'workflowscheme/project') {
    const mappings = site.mapped ? Object.fromEntries(site.types.map((t) => [t.id, 'Exhibita dispute workflow'])) : {};
    return reply(200, { values: [{ workflowScheme: { id: 7, name: 'ws', defaultWorkflow: 'jira', issueTypeMappings: mappings }, projectIds: [url.searchParams.get('projectId')] }] });
  }
  if (parts[0] === 'workflowscheme') {
    if (parts[2] === 'draft' && parts[3] === 'publish') {
      site.mapped = true;
      return reply(200, { self: 'https://x/rest/api/3/task/77' });
    }
    return reply(200, {});
  }
  if (parts[0] === 'task') return reply(200, { status: 'COMPLETE' });
  if (rest === 'search/approximate-count') return reply(200, { count: 0 });
  if (rest === 'issueLinkType' && req.method === 'GET') return reply(200, { issueLinkTypes: site.linkTypes });
  if (rest === 'issueLinkType') return reply(201, {});
  if (rest === 'issueLink') {
    const [cause, effect] = [b.inwardIssue, b.outwardIssue].map((x: { id?: string; key?: string }) => findIssue((x.id ?? x.key)!));
    if (!cause || !effect) return reply(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
    site.links.push(`${cause.key}>${effect.key}`);
    // Setup's "Causes" link is sent with the cause as the inward issue (see linkCauses).
    if (b.type.name === 'Causes') effect.causedBy.push(cause.id);
    return reply(201);
  }
  if (rest === 'issue/bulk') {
    site.counts.bulk++;
    for (const u of b.issueUpdates) if (!projectKeyOf(u.fields.project.id ?? u.fields.project.key ?? '')) return reply(400, { errors: [{ failedElementNumber: 0, elementErrors: 'no project' }], issues: [] });
  }
  if (parts[0] === 'issue' && parts[2] === 'comment' && req.method === 'POST') site.counts.comments++;
  return undefined;
}

function confluenceAnswer(req: FakeRequest, url: URL, b: Body): FakeResponse | undefined {
  const p = url.pathname;
  const method = req.method;
  if (p === '/wiki/api/v2/spaces' && method === 'GET') {
    const keys = url.searchParams.get('keys');
    const all = [...site.spaces.values()];
    return reply(200, { results: (keys ? all.filter((s) => s.key === keys) : all.slice(0, 1)).map((s) => ({ ...s, description: { plain: { value: s.description ?? '' } } })) });
  }
  if (p === '/wiki/api/v2/spaces' && method === 'POST') {
    if (site.spaces.has(b.key)) return reply(400, { errors: [{ title: `A space already exists with key ${b.key}` }] });
    // Confluence gives every new space a home page.
    const homepageId = `home${site.nextSpace}`;
    const space = { id: String(site.nextSpace++), key: b.key, name: b.name, description: b.description?.value, homepageId, createdAt: new Date().toISOString() };
    site.spaces.set(b.key, space);
    pages.set(homepageId, { title: `${b.name} Home`, property: undefined });
    site.pageSpace.set(homepageId, space.id);
    site.pageWritten.set(homepageId, space.createdAt);
    return reply(200, { id: space.id, key: space.key, name: space.name, homepageId, createdAt: space.createdAt });
  }
  let m = /^\/wiki\/rest\/api\/space\/(\w+)$/.exec(p);
  if (m && method === 'DELETE') {
    const space = site.spaces.get(m[1]!);
    if (!space) return reply(404, {});
    site.spaces.delete(m[1]!);
    for (const [id, spaceId] of [...site.pageSpace]) {
      if (spaceId === space.id) {
        pages.delete(id);
        site.pageSpace.delete(id);
      }
    }
    return reply(202, {});
  }
  m = /^\/wiki\/api\/v2\/spaces\/(\w+)\/pages$/.exec(p);
  if (m) {
    const title = url.searchParams.get('title');
    const from = Number(url.searchParams.get('cursor') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 25);
    const wanted = url.searchParams.getAll('status');
    const hits = [...pages].filter(([id]) => wanted.length === 0 || wanted.includes(site.archivedPages.has(id) ? 'archived' : 'current')).filter(([id, page]) => site.pageSpace.get(id) === m![1] && (title === null || page.title === title));
    const next = hits.length > from + limit ? `${p}?limit=${limit}&cursor=${from + limit}` : undefined;
    const withBody = url.searchParams.get('body-format') === 'storage';
    return reply(200, {
      results: hits.slice(from, from + limit).map(([id, page]) => ({ id, title: page.title, spaceId: m![1], version: { number: site.pageVersions.get(id) ?? 1 }, ...(withBody ? { body: { storage: { value: page.body ?? '' } } } : {}) })),
      _links: next ? { next } : {},
    });
  }
  m = /^\/wiki\/api\/v2\/spaces\/(\w+)\/blogposts$/.exec(p);
  if (m) return reply(200, { results: [...site.blogPosts].filter(([, b2]) => b2.spaceId === m![1]).map(([id, b2]) => ({ id, title: b2.title })), _links: {} });
  if (p === '/wiki/api/v2/pages' && method === 'POST') {
    const id = String(site.nextPage++);
    pages.set(id, { title: b.title, property: undefined, body: b.body.value });
    site.pageSpace.set(id, b.spaceId);
    site.pageVersions.set(id, 1);
    site.pageWritten.set(id, new Date().toISOString());
    return reply(200, { id, title: b.title, version: { number: 1 } });
  }
  m = /^\/wiki\/api\/v2\/pages\/(\w+)$/.exec(p);
  if (m && method === 'PUT') {
    const page = pages.get(m[1]!);
    if (!page) return reply(404, {});
    site.pageVersions.set(m[1]!, b.version.number);
    site.pageWritten.set(m[1]!, new Date().toISOString());
    page.body = b.body.value;
    return reply(200, { id: m[1], title: page.title, version: { number: b.version.number } });
  }
  if (m && method === 'DELETE') {
    if (!site.canDeletePages) return reply(401, { message: 'Unauthorized; scope does not match' });
    if (!pages.has(m[1]!)) return reply(404, {});
    pages.delete(m[1]!);
    site.pageSpace.delete(m[1]!);
    return reply(204);
  }
  if (m && method === 'GET') {
    const page = pages.get(m[1]!);
    if (!page) return reply(404, {});
    return reply(200, { id: m[1], title: page.title, spaceId: site.pageSpace.get(m[1]!), version: { number: site.pageVersions.get(m[1]!) ?? 1, createdAt: site.pageWritten.get(m[1]!) }, ...(url.searchParams.get('body-format') === 'storage' ? { body: { storage: { value: page.body ?? '' } } } : {}), _links: { webui: webuiOf(m[1]!, page.title) } });
  }
  m = /^\/wiki\/api\/v2\/pages\/(\w+)\/properties(?:\/(\w+))?$/.exec(p);
  if (m) {
    const page = pages.get(m[1]!);
    if (!page) return reply(404, {});
    if (method === 'GET') return reply(200, { results: page.property === undefined ? [] : [{ id: '1', key: 'exhibita-policy', value: page.property, version: { number: 1 } }] });
    page.property = b.value;
    return reply(200, {});
  }
  return undefined;
}

function answer(req: FakeRequest): FakeResponse | undefined {
  const url = new URL(req.path, 'https://x.atlassian.net');
  const body = (req.body ?? {}) as Body;
  return req.product === 'jira' ? jiraAnswer(req, url, body) : confluenceAnswer(req, url, body);
}

export function installFullSite(): void {
  httpHooks.push(async (req): Promise<FakeResponse | void> => answer(req));
}

/** The first create this matches takes effect, but its answer never arrives: the caller sees a 502. */
export function loseCreate(match: (req: FakeRequest) => boolean): void {
  let fired = false;
  httpHooks.unshift((req) => {
    if (fired || req.method !== 'POST' || !match(req)) return undefined;
    fired = true;
    answer(req);
    return reply(502, { message: 'reply lost' });
  });
}

/** Run each queued intake event through the real consumer, as the queue would. */
export async function drain(): Promise<number> {
  let n = 0;
  while (queued.length) {
    await processIntake(queued.shift()! as never);
    n++;
  }
  return n;
}

export interface Progress {
  status: string;
  message: string;
  error: string | null;
  step: number;
  [key: string]: unknown;
}

// Stand in for the setup page's last read without adding a KVS call to the fault sweep.
function removalConfirmation() {
  const state = store.get(DEMO_STATE_KEY) as SeedState | undefined;
  return { run: state ? runOf(state) : null };
}

/** Call an admin resolver as a site admin on the setup page. */
export const admin = <T = Progress>(fn: string, payload: unknown = fn === 'removeStep' ? removalConfirmation() : {}, context: Record<string, unknown> = {}) =>
  invoke(adminHandler, fn, payload, { accountId: 'admin', localId: 'ari:cloud:ecosystem::extension/app-id/env-id/static/admin-page', ...context }) as Promise<T>;

/** Start setup and step it to the end, or until it fails. */
export async function runSetup(max = 400): Promise<Progress> {
  await admin('seedStart');
  let last!: Progress;
  for (let i = 0; i < max; i++) {
    last = await admin('seedStep');
    if (last.status === 'done' || last.status === 'failed') return last;
  }
  throw new Error('setup never finished');
}

/** How the closing message ends when the disputes project in the settings, DSP, is not there any more (LIFE-4). */
export const NO_DSP = ' When this finished, there was no project DSP that Exhibita could find, and the settings name it for disputes. New disputes are refused until you create or choose a disputes project on the setup page.';

/** Step removal until it reports done. */
export async function runRemoval(max = 400): Promise<{ status: string; message: string }> {
  const confirmed = removalConfirmation();
  let last!: { status: string; message: string };
  for (let i = 0; i < max; i++) {
    last = await admin('removeStep', confirmed);
    // Another tab may have finished it first, which reads as nothing left to remove.
    if (last.status === 'done' || /No demo data/.test(last.message)) return last;
  }
  throw new Error(`removal never finished: ${JSON.stringify(last)}`);
}

/** What is on the site and in storage right now, for before and after comparisons. */
export function snap() {
  const byProject: Record<string, number> = {};
  for (const k of issues.keys()) {
    const project = k.split('-')[0]!;
    byProject[project] = (byProject[project] ?? 0) + 1;
  }
  const count = (table: string) => Number(runSql(`SELECT COUNT(*) n FROM ${table}`)[0]!.n);
  const sqlRows: Record<string, number> = {};
  for (const t of ['customers', 'products', 'orders', 'charges', 'refunds', 'outcomes', 'incident_impacts', 'disputes', 'refund_queue']) sqlRows[t] = count(t);
  return { byProject, links: site.links.length, projects: [...projects.keys()].sort(), spaces: [...site.spaces.keys()], pages: pages.size, sqlRows };
}

/** What is in app storage, apart from the webhook secret and the last removal's closing message: neither is the demo's. */
export const kvKeys = () => [...store.keys()].filter((k) => !k.startsWith('secret:') && k !== 'last-demo-removal').sort();
export const kvPrefix = (prefix: string) => kvKeys().filter((k) => k.startsWith(prefix));
