// An in-memory Forge for tests of the platform code (src/lib, src/intake, src/validator, src/resolvers):
// app storage, SQL on SQLite, Jira and Confluence, enough of each for the calls the app makes. Hooks can
// pause or fail any one call, which is how the timing and failure tests work. Nothing leaves the process.
//
// Use from a test file, before importing app code:
//   vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);   (and so on)

import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

// --- App storage ------------------------------------------------------------------------------------

export const store = new Map<string, unknown>();
type KvHook = (op: 'get' | 'set' | 'delete', key: string, value?: unknown) => Promise<void> | void;
export const kvHooks: KvHook[] = [];
const kvHook = async (op: 'get' | 'set' | 'delete', key: string, value?: unknown) => {
  for (const h of [...kvHooks]) await h(op, key, value);
};

/** Forge's own rules for a stored value: the characters a key may have, and 240 KiB per value. */
function accepts(key: string, value: unknown): void {
  if (!/^(?!\s+$)[a-zA-Z0-9:._\s\-#]+$/.test(key)) throw Object.assign(new Error(`Invalid key: ${key}`), { code: 'INVALID_KEY' });
  if (Buffer.byteLength(JSON.stringify(value ?? null)) > 240 * 1024) throw Object.assign(new Error(`Value too large: ${key}`), { code: 'MAX_SIZE' });
}

class Query {
  private prefix = '';
  private max = 10;
  private after = '';
  where(_field: string, c: { prefix: string }) { this.prefix = c.prefix; return this; }
  limit(n: number) { this.max = n; return this; }
  cursor(c: string) { this.after = c; return this; }
  async getMany() {
    const keys = [...store.keys()].filter((k) => k.startsWith(this.prefix) && (!this.after || k > this.after)).sort();
    const page = keys.slice(0, this.max);
    return { results: page.map((key) => ({ key, value: clone(store.get(key)) })), nextCursor: keys.length > this.max ? page[page.length - 1] : undefined };
  }
}

/** The size in bytes of what each read request returned: Forge counts reads by request, in steps of 10 KB. */
export const kvReads: number[] = [];
const counted = <T>(answer: T): T => { kvReads.push(Buffer.byteLength(JSON.stringify(answer ?? null))); return answer; };

const kvs = {
  async get(key: string) { await kvHook('get', key); return counted(clone(store.get(key))); },
  /** At most 25 different keys. One that cannot be read, or does not exist, is reported on its own and fails nothing else. */
  async batchGet(items: { key: string }[]) {
    const keys = items.map((i) => i.key);
    if (keys.length === 0 || keys.length > 25 || new Set(keys).size !== keys.length) throw new Error(`A batch of ${keys.length} keys is refused`);
    const successfulKeys: { key: string; value: unknown }[] = [];
    const failedKeys: { key: string; error: { code: string; message: string } }[] = [];
    await Promise.all(keys.map(async (key) => {
      try {
        await kvHook('get', key);
        if (store.has(key)) successfulKeys.push({ key, value: clone(store.get(key)) });
        else failedKeys.push({ key, error: { code: 'KEY_NOT_FOUND', message: 'Key not found' } });
      } catch (e) {
        failedKeys.push({ key, error: { code: (e as { code?: string }).code ?? 'UNKNOWN_ERROR', message: (e as Error).message } });
      }
    }));
    return counted({ successfulKeys, failedKeys });
  },
  async set(key: string, value: unknown, options?: { keyPolicy?: string }) {
    await kvHook('set', key, value);
    accepts(key, value);
    if (options?.keyPolicy === 'FAIL_IF_EXISTS' && store.has(key)) throw Object.assign(new Error(`Key exists: ${key}`), { code: 'KEY_ALREADY_EXISTS' });
    store.set(key, clone(value));
  },
  async delete(key: string) { await kvHook('delete', key); store.delete(key); },
  async getSecret(key: string) { return clone(store.get(`secret:${key}`)); },
  async setSecret(key: string, value: unknown) { store.set(`secret:${key}`, clone(value)); },
  query: () => new Query(),
};
export const kvsModule = { kvs, WhereConditions: { beginsWith: (prefix: string) => ({ prefix }) } };

// --- SQL --------------------------------------------------------------------------------------------

let db = new DatabaseSync(':memory:');
/** `ddl` is true for a request to the endpoint for schema changes, which Forge limits to 25 a minute. */
type SqlHook = (text: string, params: readonly unknown[], ddl: boolean) => Promise<void> | void;
export const sqlHooks: SqlHook[] = [];

/** The few MySQL forms the app uses, as SQLite. */
function toSqlite(text: string): string[] {
  let t = text.replace(/INSERT IGNORE/g, 'INSERT OR IGNORE').replace(/\bLEFT\((\w+), \?\)/g, 'substr($1, 1, ?)');
  t = t.replace(/DATE_(SUB|ADD)\(\?, INTERVAL (\d+) DAY\)/g, (_m, op: string, n: string) => `strftime('%Y-%m-%d %H:%M:%f', ?, '${op === 'SUB' ? '-' : '+'}${n} days')`);
  if (/^\s*CREATE TABLE/.test(t)) {
    t = t.replace(/BIGINT (AUTO_INCREMENT PRIMARY KEY|PRIMARY KEY AUTO_INCREMENT)/g, 'INTEGER PRIMARY KEY').replace(/UNIQUE KEY \w+/g, 'UNIQUE');
    // The indexes are kept, as statements of their own: without them a lookup the real database answers at once reads the whole table here.
    const table = /CREATE TABLE IF NOT EXISTS (\w+)/.exec(t)![1];
    const indexes = [...t.matchAll(/,\s*INDEX (\w+) (\([^)]*\))/g)].map((m) => `CREATE INDEX IF NOT EXISTS ${m[1]} ON ${table} ${m[2]}`);
    return [t.replace(/,\s*INDEX \w+ \([^)]*\)/g, ''), ...indexes];
  }
  if (/^\s*ALTER TABLE/.test(t)) {
    const table = /ALTER TABLE (\w+)/.exec(t)![1];
    // SQLite has no ADD COLUMN IF NOT EXISTS, so an existing column is looked up here and skipped.
    const has = (column: string) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => (c as { name: string }).name === column);
    return [...t.matchAll(/ADD COLUMN (IF NOT EXISTS )?((\w+)[^,]*)/g)].filter((m) => !(m[1] && has(m[3]!))).map((m) => `ALTER TABLE ${table} ADD COLUMN ${m[2]}`);
  }
  return [t];
}

export function runSql(text: string, ...params: unknown[]): Record<string, unknown>[] {
  return db.prepare(toSqlite(text)[0]!).all(...(params as never[])).map((r) => ({ ...r }));
}

const sql = {
  prepare(text: string, ddl = false) {
    let bound: unknown[] = [];
    const statement = {
      bindParams(...p: unknown[]) { bound = p; return statement; },
      async execute() {
        for (const h of [...sqlHooks]) await h(text, bound, ddl);
        try {
          if (/^\s*SELECT/i.test(text)) return { rows: db.prepare(toSqlite(text)[0]!).all(...(bound as never[])).map((r) => ({ ...r })) };
          if (ddl) { for (const s of toSqlite(text)) db.exec(s); return { rows: [] }; }
          return { rows: { affectedRows: Number(db.prepare(toSqlite(text)[0]!).run(...(bound as never[])).changes) } };
        } catch (e) {
          const m = /no such table: (\w+)/.exec(String((e as Error).message));
          if (m) throw Object.assign(new Error(`Table 'db.${m[1]}' doesn't exist`), { context: { debug: { code: 'ER_NO_SUCH_TABLE', errno: 1146 } } });
          throw e;
        }
      },
    };
    return statement;
  },
  executeDDL: (text: string) => sql.prepare(text, true).execute(),
};

// Forge's own runner, so a test sees the requests a site makes: each change and its checkpoint apart.
const { MigrationRunner } = createRequire(import.meta.url)('../../node_modules/@forge/sql/out/migration.js') as {
  MigrationRunner: new (client: unknown) => { enqueue(name: string, ddl: string): unknown; run(): Promise<string[]>; list(): Promise<{ name: string }[]> };
};
const migrationRunner = new MigrationRunner(sql);
export const sqlModule = { sql, migrationRunner };

// --- Jira and Confluence ----------------------------------------------------------------------------

export interface FakeComment { id: string; body: unknown; created: string; jsdPublic: boolean; author: { accountId: string; accountType: string } }
export interface FakeIssue {
  id: string;
  key: string;
  summary: string;
  description: unknown;
  status: string;
  duedate: string | null;
  created: string;
  labels: string[];
  reporter: { accountId: string; accountType: string };
  /** Who made it. Unlike the reporter, nobody can edit this. */
  creator: { accountId: string; accountType?: string };
  comments: FakeComment[];
  properties: Record<string, unknown>;
  /** Issues this one is caused by, by id. One that is not there when the link is made stays as it was given. */
  causedBy: string[];
  /** Custom fields, such as the answers on a portal request form. A search looks in them too. */
  custom?: Record<string, unknown>;
}

export const issues = new Map<string, FakeIssue>();
export const projects = new Map<string, string>();
/** The most work items one search page returns. Jira may return fewer than a request asks for. */
export const searchPage = { max: 100 };
/** Work items the calling user cannot see. The app still can. */
export const hidden = new Set<string>();
/**
 * Ids of archived work items. Jira leaves them out of every search, and still answers with them by id or key, alone or
 * in bulk: "Archive a work item" in its help, and softArchived in the REST reference.
 */
export const archived = new Set<string>();
/** Work items Jira has but cannot return just now, by key, and how many more times. A bulk answer lists them under issueErrors, and a read of one fails. */
export const notJustNow = new Map<string, number>();
export const pages = new Map<string, { title: string; property: unknown; body?: string }>();
export const transitionsDone: { key: string; name: string }[] = [];
export const deletedProjects: string[] = [];

const CATEGORY: Record<string, string> = { New: 'new', Won: 'done', Lost: 'done', Accepted: 'done' };
const TRANSITIONS: Record<string, [string, string][]> = {
  New: [['Start collecting evidence', 'Collecting evidence'], ['Accept dispute', 'Accepted']],
  'Collecting evidence': [['Submit to network', 'Submitted'], ['Accept dispute', 'Accepted']],
  'Ready to submit': [['Submit to network', 'Submitted'], ['Accept dispute', 'Accepted']],
  Submitted: [['Record win', 'Won'], ['Record loss', 'Lost']],
};

let nextId = 10_000;
const counters = new Map<string, number>();
export function addProject(key: string): void {
  if (!projects.has(key)) projects.set(key, String(nextId++));
}
export function addIssue(project: string, fields: Partial<FakeIssue> & { key?: string }): FakeIssue {
  addProject(project);
  const n = (counters.get(project) ?? 0) + 1;
  const key = fields.key ?? `${project}-${n}`;
  counters.set(project, Math.max(n, Number(key.split('-')[1])));
  const issue: FakeIssue = {
    id: String(nextId++), summary: key, description: null, status: 'New', duedate: null, created: '2026-12-01T00:00:00.000Z', labels: [],
    reporter: { accountId: 'admin', accountType: 'atlassian' }, creator: fields.reporter ?? { accountId: 'admin', accountType: 'atlassian' }, comments: [], properties: {}, ...fields, key,
    causedBy: (fields.causedBy ?? []).map((c) => issues.get(c)?.id ?? c),
  };
  issues.set(key, issue);
  return issue;
}
/** Old keys of moved work items, with the id each leads to. Jira answers one until another work item is given that key. */
const formerKeys = new Map<string, string>();
/** Jira's move: a new key in the other project, the same id, and the old key still answers. Returns the new key. */
export function moveIssue(from: string, project: string): string {
  const issue = issues.get(from)!;
  const { key } = addIssue(project, {});
  issues.delete(from);
  issue.key = key;
  issues.set(key, issue);
  formerKeys.set(from, issue.id);
  return key;
}
/** An admin changes a project's key. Ids and numbers stay, and Jira goes on answering the old work item keys. */
export function renameProject(from: string, to: string): void {
  projects.set(to, projects.get(from)!);
  projects.delete(from);
  counters.set(to, counters.get(from) ?? 0);
  for (const issue of [...issues.values()].filter((i) => i.key.startsWith(`${from}-`))) {
    issues.delete(issue.key);
    formerKeys.set(issue.key, issue.id);
    issue.key = `${to}${issue.key.slice(from.length)}`;
    issues.set(issue.key, issue);
  }
}
export function addCommentTo(key: string, text: string, opts: Partial<FakeComment> = {}): FakeComment {
  const c: FakeComment = {
    id: String(nextId++), body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    created: new Date().toISOString(), jsdPublic: true, author: { accountId: 'portal-customer', accountType: 'customer' }, ...opts,
  };
  issues.get(key)!.comments.push(c);
  return c;
}

export interface FakeRequest { as: 'app' | 'user'; product: 'jira' | 'confluence'; method: string; path: string; body: unknown }
export const requests: FakeRequest[] = [];
type HttpHook = (req: FakeRequest) => Promise<FakeResponse | void> | FakeResponse | void;
export const httpHooks: HttpHook[] = [];

export interface FakeResponse { ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string>; json(): Promise<unknown> }
export const reply = (status: number, body: unknown = null): FakeResponse => ({
  ok: status >= 200 && status < 300, status, headers: { get: () => null },
  text: async () => (body === null ? '' : JSON.stringify(body)), json: async () => clone(body),
});

/** A time as Jira writes it: in the time zone of the account that reads it, here one 5 and a half hours ahead of UTC. */
const jiraTime = (iso: string): string => (Number.isNaN(Date.parse(iso)) ? iso : new Date(Date.parse(iso) + 330 * 60_000).toISOString().replace('Z', '+0530'));
const commentsOf = (i: FakeIssue) => i.comments.map((c) => ({ ...c, created: jiraTime(c.created) }));
const fieldsOf = (i: FakeIssue, asked: readonly string[] = []) => ({
  ...Object.fromEntries(Object.entries(i.custom ?? {}).filter(([name]) => asked.includes('*all') || asked.includes(name))),
  summary: i.summary, description: i.description, created: jiraTime(i.created), duedate: i.duedate, labels: i.labels, reporter: i.reporter, creator: i.creator,
  status: { name: i.status, statusCategory: { key: CATEGORY[i.status] ?? 'indeterminate' } },
  comment: { comments: commentsOf(i), total: i.comments.length, maxResults: i.comments.length },
  // A link goes with the work item it leads to: it follows a move, and is gone once that one is deleted.
  issuelinks: i.causedBy.flatMap((c) => {
    const cause = findIssue(c);
    if (!cause && /^\d+$/.test(c)) return [];
    return [{ type: { name: 'Causes', inward: 'is caused by', outward: 'causes' }, inwardIssue: { id: cause?.id, key: cause?.key ?? c } }];
  }),
});
/** The key of the project with this id or key. */
export const projectKeyOf = (idOrKey: string): string | undefined => (projects.has(idOrKey) ? idOrKey : [...projects].find(([, id]) => id === idOrKey)?.[0]);
/** The work item Jira answers with for this id or key. A key is whoever has it now, and otherwise whoever had it last. */
export const findIssue = (idOrKey: string): FakeIssue | undefined => {
  const id = formerKeys.get(idOrKey);
  return issues.get(idOrKey) ?? [...issues.values()].find((i) => i.id === idOrKey || i.key === idOrKey) ?? (id === undefined ? undefined : [...issues.values()].find((i) => i.id === id));
};

function jira(req: FakeRequest): FakeResponse {
  const url = new URL(req.path, 'https://example.atlassian.net');
  const parts = url.pathname.replace('/rest/api/3/', '').split('/').map(decodeURIComponent);
  const body = (req.body ?? {}) as Record<string, never>;
  const sees = (i: FakeIssue | undefined): i is FakeIssue => !!i && (req.as === 'app' || !hidden.has(i.key));

  if (parts[0] === 'serverInfo') return reply(200, { baseUrl: 'https://example.atlassian.net' });
  if (parts[0] === 'myself') return reply(200, { accountId: req.as === 'app' ? 'app' : 'admin' });
  if (parts[0] === 'mypermissions') {
    const asked = url.searchParams.get('projectKey');
    if (asked && !projectKeyOf(asked)) return reply(404, { errorMessages: [`No project could be found with key '${asked}'.`] });
    const wanted = (url.searchParams.get('permissions') ?? '').split(',');
    return reply(200, { permissions: Object.fromEntries(wanted.map((p) => [p, { havePermission: true }])) });
  }
  if (parts[0] === 'project') {
    const key = projectKeyOf(parts[1]!);
    if (!key) return reply(404, {});
    if (req.method === 'DELETE') {
      deletedProjects.push(key);
      projects.delete(key);
      counters.delete(key); // a new project under the key starts at 1 again
      for (const k of [...issues.keys()]) if (k.startsWith(`${key}-`)) issues.delete(k);
      return reply(204);
    }
    return reply(200, { id: projects.get(key), key, name: key, projectTypeKey: 'service_desk' });
  }
  if (parts[0] === 'issuetype') return reply(200, [{ id: '1', name: 'Task', subtask: false, hierarchyLevel: 0 }, { id: '2', name: 'Bug', subtask: false, hierarchyLevel: 0 }]);
  if (parts[0] === 'issueLink') return reply(201);
  if (parts[0] === 'search') {
    const { jql, maxResults = 50, nextPageToken, fields } = body as unknown as { jql: string; maxResults?: number; nextPageToken?: string; fields?: string[] };
    const from = Number(nextPageToken ?? 0);
    // Without a project clause a search covers every project.
    const projectRef = /project = "?(\w+)"?/.exec(jql)?.[1];
    const key = projectRef === undefined ? '' : projectKeyOf(projectRef);
    // Model a refused search here. The recorded-links tests also simulate HTTP 200 with no issues for a missing project.
    if (key === undefined) return reply(400, { errorMessages: [`The value '${projectRef}' does not exist for the field 'project'.`], errors: {} });
    const within = key === '' ? '' : `${key}-`;
    const customer = /customerId = "([^"]+)"/.exec(jql)?.[1];
    const external = /externalId = "([^"]+)"/.exec(jql)?.[1];
    const label = /labels = "([^"]+)"/.exec(jql)?.[1];
    // A phrase search, as JQL writes it: text ~ "\"ORD-1\"". Like Jira's it ignores case and punctuation, so it
    // finds more than the exact words: the caller must check.
    const words = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
    const phrase = /text ~ "\\"(.+?)\\""/.exec(jql)?.[1];
    const hits = [...issues.values()].filter((i) => i.key.startsWith(within) && sees(i) && !archived.has(i.id)).filter((i) => {
      if (phrase) return words(JSON.stringify([i.summary, i.description, i.comments.map((c) => c.body), i.custom ?? {}])).includes(words(phrase));
      if (customer) return (i.properties['exhibita-ticket'] as { customerId?: string } | undefined)?.customerId === customer;
      if (label) return i.labels.includes(label);
      if (external) return (i.properties.exhibita as { dispute?: { externalId?: string } } | undefined)?.dispute?.externalId === external;
      return true;
    });
    const to = from + Math.min(maxResults, searchPage.max);
    const more = to < hits.length;
    return reply(200, { issues: hits.slice(from, to).map((i) => ({ id: i.id, key: i.key, fields: fieldsOf(i, fields), properties: i.properties })), isLast: !more, ...(more ? { nextPageToken: String(to) } : {}) });
  }
  if (parts[0] === 'issue') {
    if (parts[1] === 'bulkfetch') {
      const wanted = (body as unknown as { issueIdsOrKeys: string[] }).issueIdsOrKeys;
      if (wanted.length > 100) return reply(400, { errorMessages: ['at most 100'] });
      const late = wanted.map(findIssue).filter(sees).filter((i) => (notJustNow.get(i.key) ?? 0) > 0);
      for (const i of late) notJustNow.set(i.key, notJustNow.get(i.key)! - 1);
      return reply(200, {
        issues: wanted.map(findIssue).filter(sees).filter((i) => !late.includes(i)).map((i) => ({ id: i.id, key: i.key, fields: fieldsOf(i), properties: i.properties })),
        issueErrors: late.map((i) => ({ id: i.id, errorMessage: 'The work item could not be returned. Try again.' })),
      });
    }
    const refused = (summary: string) => (/[\r\n]/.test(summary) ? reply(400, { errorMessages: [], errors: { summary: 'The summary is invalid because it contains newline characters.' } }) : null);
    const create = (f: { project: { id?: string; key?: string }; summary: string; description?: unknown; labels?: string[]; duedate?: string }, properties: { key: string; value: unknown }[] = []) => {
      const key = f.project.key ?? [...projects].find(([, id]) => id === f.project.id)![0];
      return addIssue(key, { summary: f.summary, description: f.description ?? null, labels: f.labels ?? [], duedate: f.duedate ?? null, created: new Date().toISOString(), creator: req.as === 'app' ? { accountId: 'app', accountType: 'app' } : { accountId: 'admin', accountType: 'atlassian' }, properties: Object.fromEntries(properties.map((p) => [p.key, clone(p.value)])) });
    };
    if (parts[1] === 'bulk') {
      const no = (body as unknown as { issueUpdates: { fields: { summary: string } }[] }).issueUpdates.map((u) => refused(u.fields.summary)).find(Boolean);
      if (no) return no;
      const made = (body as unknown as { issueUpdates: { fields: never; properties?: { key: string; value: unknown }[] }[] }).issueUpdates.map((u) => create(u.fields, u.properties));
      return reply(201, { issues: made.map((i) => ({ id: i.id, key: i.key })), errors: [] });
    }
    if (parts.length === 1 && req.method === 'POST') {
      const no = refused((body as unknown as { fields: { summary: string } }).fields.summary);
      if (no) return no;
      const i = create((body as unknown as { fields: never }).fields, (body as unknown as { properties?: { key: string; value: unknown }[] }).properties);
      return reply(201, { id: i.id, key: i.key });
    }
    const issue = findIssue(parts[1]!);
    if (!sees(issue)) return reply(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
    if (parts[2] === 'properties') {
      if (req.method === 'PUT') { issue.properties[parts[3]!] = clone(req.body); return reply(200); }
      return parts[3]! in issue.properties ? reply(200, { key: parts[3], value: issue.properties[parts[3]!] }) : reply(404, {});
    }
    if (parts[2] === 'comment') {
      if (req.method === 'POST') {
        const b = req.body as { body: unknown; properties?: unknown[] };
        const c: FakeComment = { id: String(nextId++), body: b.body, created: new Date().toISOString(), jsdPublic: !b.properties?.length, author: { accountId: req.as === 'app' ? 'app' : 'admin', accountType: req.as === 'app' ? 'app' : 'atlassian' } };
        issue.comments.push(c);
        return reply(201, { id: c.id });
      }
      const at = Number(url.searchParams.get('startAt') ?? 0);
      const max = Number(url.searchParams.get('maxResults') ?? 50);
      return reply(200, { comments: commentsOf(issue).slice(at, at + max), total: issue.comments.length, startAt: at });
    }
    if (parts[2] === 'transitions') {
      const open = TRANSITIONS[issue.status] ?? [];
      if (req.method === 'GET') return reply(200, { transitions: open.map(([name], n) => ({ id: String(n + 1), name })) });
      const chosen = open[Number((body as unknown as { transition: { id: string } }).transition.id) - 1];
      if (!chosen) return reply(400, { errorMessages: ['It seems that you have tried to perform an illegal workflow operation.'] });
      issue.status = chosen[1];
      transitionsDone.push({ key: issue.key, name: chosen[0] });
      return reply(204);
    }
    if (req.method === 'DELETE') { issues.delete(issue.key); return reply(204); }
    const notYet = notJustNow.get(issue.key) ?? 0;
    if (notYet > 0) { notJustNow.set(issue.key, notYet - 1); return reply(503, { errorMessages: ['The work item could not be returned. Try again.'] }); }
    return reply(200, { id: issue.id, key: issue.key, fields: fieldsOf(issue), properties: issue.properties });
  }
  throw new Error(`The fake Jira has no answer for ${req.method} ${req.path}`);
}

/** A page's address as Confluence gives it: it ends in the title. */
export const webuiOf = (id: string, title: string) => `/spaces/EX/pages/${id}/${encodeURIComponent(title).replaceAll('%20', '+')}`;

function confluence(req: FakeRequest): FakeResponse {
  const m = /\/wiki\/api\/v2\/pages\/(\w+)(\/properties)?/.exec(req.path);
  if (m) {
    const page = pages.get(m[1]!);
    if (!page) return reply(404, {});
    if (m[2]) return reply(200, { results: [{ id: '1', key: 'exhibita-policy', value: page.property, version: { number: 1 } }] });
    return reply(200, { id: m[1], title: page.title, version: { number: 1 }, _links: { webui: webuiOf(m[1]!, page.title) } });
  }
  if (req.path.startsWith('/wiki/rest/api/space/')) return reply(204);
  throw new Error(`The fake Confluence has no answer for ${req.method} ${req.path}`);
}

async function send(as: 'app' | 'user', product: 'jira' | 'confluence', path: string, init?: { method?: string; body?: string }): Promise<FakeResponse> {
  const req: FakeRequest = { as, product, method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(init.body) : undefined };
  requests.push(req);
  for (const h of [...httpHooks]) {
    const answer = await h(req);
    if (answer) return answer;
  }
  return product === 'jira' ? jira(req) : confluence(req);
}
const requester = (as: 'app' | 'user') => ({
  requestJira: (path: string, init?: never) => send(as, 'jira', path, init),
  requestConfluence: (path: string, init?: never) => send(as, 'confluence', path, init),
});
export const apiModule = {
  default: { asApp: () => requester('app'), asUser: () => requester('user') },
  webTrigger: { getUrl: async () => 'https://example.test/trigger' },
  privacy: { reportPersonalData: async () => [] as { accountId: string; status: string }[] },
  route: (s: TemplateStringsArray, ...v: unknown[]) => s.reduce((out, part, i) => out + part + (i < v.length ? encodeURIComponent(String(v[i])) : ''), ''),
};

// --- Events, realtime and resolvers -----------------------------------------------------------------

export const published: { channel: string; message: unknown }[] = [];
export const realtimeModule = { publishGlobal: async (channel: string, message: string) => void published.push({ channel, message: JSON.parse(message) }) };

export const queued: { body: unknown }[] = [];
class FakeInvocationError { constructor(readonly retryOptions: unknown) {} }
export const eventsModule = {
  InvocationError: FakeInvocationError, InvocationErrorCode: { FUNCTION_RETRY_REQUEST: 'FUNCTION_RETRY_REQUEST' },
  Queue: class { async push(e: { body: unknown } | { body: unknown }[]) {
      for (const one of [e].flat()) if (Buffer.byteLength(JSON.stringify(one)) > 100 * 1024) throw new Error('The event is over the 100 KB limit');
      queued.push(...[e].flat());
    } } };

type Handler = (req: { payload: unknown; context: unknown }) => Promise<unknown>;
class FakeResolver {
  private handlers: Record<string, Handler> = {};
  define(key: string, h: Handler) { this.handlers[key] = h; }
  getDefinitions() { return (req: { call: { functionKey: string; payload?: unknown }; context: unknown }) => this.handlers[req.call.functionKey]!({ payload: req.call.payload ?? {}, context: req.context }); }
}
export const resolverModule = { default: FakeResolver };

/** Call a resolver function as the page does. Failures come back as data, as they do in the app. */
export const invoke = (definitions: unknown, functionKey: string, payload: unknown = {}, context: Record<string, unknown> = {}): Promise<never> =>
  (definitions as (r: unknown) => Promise<never>)({ call: { functionKey, payload }, context: { accountId: 'analyst', ...context } });

/** A gate a test can hold a call at, then open. */
export function gate() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const arrived = new Promise<void>((r) => (reached = r));
  return { open, arrived, hold: async () => { reached(); await opened; } };
}

export function reset(): void {
  store.clear(); kvHooks.length = 0; sqlHooks.length = 0; httpHooks.length = 0; requests.length = 0;
  issues.clear(); formerKeys.clear(); projects.clear(); hidden.clear(); archived.clear(); notJustNow.clear(); pages.clear(); transitionsDone.length = 0; deletedProjects.length = 0;
  published.length = 0; queued.length = 0; counters.clear(); nextId = 10_000; searchPage.max = 100;
  db.close(); db = new DatabaseSync(':memory:'); kvReads.length = 0;
}
