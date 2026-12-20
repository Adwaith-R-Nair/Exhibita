// "Set up demo data" (D-05, D-13). Builds the synthetic demo world on the site, one bounded step per
// call, so each call stays well inside the resolver time limit, runs as the admin who clicked, and
// shows progress. Every step is find-or-create and records what it made as soon as it made it, so a
// failed or timed-out run resumes without duplicates and "Remove demo data" knows exactly what to remove.

import api, { route } from '@forge/api';
import { randomBytes } from 'node:crypto';
import { Queue } from '@forge/events';
import { kvs, WhereConditions } from '@forge/kvs';
import { generateWorld } from '../core/demo';
import { chooseWorkType, type WorkTypeOption } from '../core/intake/issue-type';
import { normalizeDisputeEvent } from '../core/intake/normalize';
import { CHARGES, CUSTOMERS, ORDERS, OUTCOMES, PRODUCTS, REFUNDS, storedImpact, IMPACTS, type TableCodec } from '../core/sources/codec';
import { withMessageHeader } from '../core/sources/ticket-text';
import type { DemoWorld } from '../core/sources/types';
import { isProjectNameTaken, projectNameCandidates } from '../core/setup/project-names';
import { carriesMark, madeSince, nothingWasMade, setupMark } from '../core/setup/ownership';
import { validatorExtensionKey } from '../core/setup/workflow';
import { getSources, INCIDENT_PROPERTY, saveSources, TICKET_PROPERTY, type IncidentProperty, type SourcesConfig, type TicketProperty } from './collect-input';
import { getConfig } from './config';
import { ConfluenceError, createPage, createSpace, findPage, findSpace, POLICY_PROPERTY, type PageInfo, type SpaceInfo, setPageProperty, updatePage, type PolicyPageProperty } from './confluence';
import { DEMO_LABEL, DEMO_STATE_KEY as STATE_KEY } from './demo-label';
import { ensureProjectRoles, findProject, getIssue, JiraError, type ProjectSummary } from './jira';
import {
  addComment,
  adfParagraphs,
  createIssuesBulk,
  createProject,
  ensureCausesLinkType,
  ensureDisputeWorkflow,
  ensureWorkType,
  ensureWorkTypesInProject,
  linkCauses,
  listItems,
  publishTaskStatus,
  readProject,
  setIssueProperty,
  startDisputeWorkflowMapping,
  type ProjectDetails,
  type BulkResult,
} from './jira-setup';
import { runMigrations } from './sql';
import { saveTicketRecord, TICKET_RECORDED } from './ticket-records';
import { claimAction, findExistingRow, deleteImpactsFor, insertRows, newOwner, pendingDisputes, releaseAction, setRefundTicket } from './store';
import { INTAKE_QUEUE } from '../intake/webtrigger';

export { DEMO_LABEL } from './demo-label';
export const DEMO_PROJECTS = { tickets: 'SUP', incidents: 'INC', deploys: 'DEP' } as const;
export const DEMO_SPACE = { key: 'EXHPOL', name: 'Merchant policies (Exhibita demo)' } as const;
/** A step that runs longer than this is assumed dead, so another call may take its claim. */
const LEASE_MS = 60_000;
/**
 * A page driving setup waits two seconds between steps at most. A setup that nobody has moved on for this long, which
 * also leaves room for a slow connection, has nobody driving it.
 */
const DRIVEN_MS = 15_000;
/** Held by whichever call starts or resumes setup, or runs a setup or removal step, so two tabs never do so at once. */
export const STEP_CLAIM = 'demo:seed-step';
/** A page that is not the demo's gets this added to its title when the demo needs a page of the same name. */
const TITLE_VARIANT = ' (Exhibita demo)';

/** Keys the demo's projects may use: SUP, SUP2 to SUP9, and the same for INC and DEP. */
export const isDemoProjectKey = (key: string) => /^(SUP|INC|DEP)[2-9]?$/.test(key);

export interface SeedState {
  seed: number;
  now: string;
  /** The disputes project, fixed when setup starts so later config changes cannot split the demo. */
  disputesKey: string;
  stepIndex: number;
  cursor: number;
  /** World refs and setup items → Jira keys, page ids, work type ids and progress markers. */
  refs: Record<string, string>;
  /**
   * The numeric id of each work item setup made, by its key then. A key can come to lead to somebody's own work item,
   * once the demo's is deleted. Absent on states saved before ids were kept.
   */
  itemIds?: Record<string, string>;
  createdProjects: string[];
  /**
   * The keys setup chose for the demo projects. A removed demo's projects sit in the Jira trash and keep
   * their keys and names, so setting up again picks the next free ones (SUP2 and so on).
   */
  projectKeys: { tickets: string; incidents: string; deploys: string };
  /** A create that was sent and not answered yet. It proves nothing: the id or this run's mark does (D-30). */
  pendingCreate: string | null;
  /** Earlier project creates that were never answered, whose keys setup has moved on from. Removal looks at them too. */
  unanswered?: string[];
  /**
   * Which name the disputes project is being created under (index into projectNameCandidates). Its key is
   * the admin's choice and stays fixed, so a taken name moves to a labelled variant instead.
   */
  disputesNameIndex?: number;
  createdSpace: string | null;
  /** The id Confluence gave that space. Absent on states saved before it was kept. */
  createdSpaceId?: string | null;
  /** The home page Confluence gave it, from the answer to the create. Any other page in the space can be someone's. */
  createdHomepageId?: string | null;
  notes: string[];
  status: 'running' | 'done' | 'failed';
  error: string | null;
  /** Not used any more: the step claim in SQL replaces it. Kept so older saved states still match. */
  lockedUntil: number | null;
  /** Names this run. Demo and test intake messages carry it, so a message from a removed run is dropped (F-18). Absent on states saved before it existed. */
  runId?: string;
  /** Set when removal starts. Setup is stopped and cannot be resumed until the removal finishes. */
  removing?: boolean;
  /** Ids of the Confluence pages setup created, so removal deletes exactly those and no other. */
  createdPages?: string[];
  /** Pages the released version used as a policy without saying whether it made them, replaced by one setup made. */
  replacedPages?: string[];
  /** A space or page whose create was sent and not answered yet. Proves nothing, like pendingCreate. */
  pendingSpace?: string | null;
  pendingPage?: string | null;
  /** The evidence sources the site had before setup replaced them: undefined until read, null when there were none. */
  previousSources?: SourcesConfig | null;
  /** Which group of work items is being created now, so resume can find ones whose reply was lost. */
  pendingBulk?: 'deploys' | 'incidents' | null;
  startedAt: string;
  /** When setup was last started or finished a step (see isBeingSetUp). Absent on states saved before it was kept. */
  steppedAt?: string;
  finishedAt: string | null;
  /** Test disputes recorded before each had its own key (see recordTestDispute). Read, never written. */
  testDisputes?: string[];
}

export interface SeedContext {
  accountId: string;
  /** The calling module's extension ARI; the validator's is derived from it. */
  localId: string;
}

interface StepResult {
  /** True when the step has finished; false to run it again with the updated cursor. */
  done: boolean;
  message: string;
}

/** Saves the state now, so whatever was just created survives a timeout later in the same call. */
type Checkpoint = () => Promise<void>;

interface Step {
  label: string;
  run(world: DemoWorld, state: SeedState, ctx: SeedContext, checkpoint: Checkpoint): Promise<StepResult>;
}

const asUser = () => api.asUser();

function recordItem(state: SeedState, ref: string, made: { id: string; key: string }): void {
  state.refs[ref] = made.key;
  (state.itemIds ??= {})[made.key] = made.id;
}

/**
 * What to write to a work item setup made by: its numeric id, once it is known to be there still. Setup can be resumed
 * long after it made one. Without an id on record, the key must still be the work item's own.
 */
async function itemMade(state: SeedState, ref: string): Promise<string> {
  const key = state.refs[ref];
  if (!key) throw new Error(`No Jira key for ${ref}`);
  const id = state.itemIds?.[key];
  const now = await getIssue(id ?? key);
  if (!now || (!id && now.key !== key)) throw new Error(`${key}, which setup made, is gone. Remove the demo data, then set it up again.`);
  return now.id;
}

/** Record every created work item from a bulk result, then report any that Jira refused. */
async function recordBulk(result: BulkResult, refs: readonly string[], state: SeedState, checkpoint: Checkpoint): Promise<void> {
  result.created.forEach((made, i) => {
    if (made) recordItem(state, refs[i]!, made);
  });
  await checkpoint();
  if (result.errors.length > 0) throw new Error(`Jira refused ${result.errors.length} work items: ${result.errors[0]}`);
}

// --------------------------------------------------------------------------------------------------
// Steps
// --------------------------------------------------------------------------------------------------

/** Payment tables in insert order. Refunds start without a ticket; a later step fills it in. */
function paymentBatches(world: DemoWorld): { codec: TableCodec<never>; rows: unknown[] }[] {
  const list: [TableCodec<never>, unknown[]][] = [
    [CUSTOMERS as TableCodec<never>, world.customers],
    [PRODUCTS as TableCodec<never>, world.products],
    [ORDERS as TableCodec<never>, world.orders],
    [CHARGES as TableCodec<never>, world.charges],
    [REFUNDS as TableCodec<never>, world.refunds.map((r) => ({ ...r, ticketKey: null }))],
    [OUTCOMES as TableCodec<never>, world.outcomes],
  ];
  return list.map(([codec, rows]) => ({ codec, rows }));
}

const ROWS_PER_CALL = 800;

const storage: Step = {
  label: 'Preparing storage',
  async run() {
    const applied = await runMigrations();
    return { done: true, message: `${applied.length} migrations in place` };
  },
};

const payments: Step = {
  label: 'Writing customers, orders and payments',
  async run(world, state) {
    const batches = paymentBatches(world);
    const total = batches.reduce((n, b) => n + b.rows.length, 0);
    let skip = state.cursor;
    let budget = ROWS_PER_CALL;
    for (const { codec, rows } of batches) {
      if (skip >= rows.length) {
        skip -= rows.length;
        continue;
      }
      const slice = rows.slice(skip, skip + budget);
      // INSERT IGNORE: rows written by a call that died before saving its cursor are skipped, not doubled.
      await insertRows(codec, slice as never[]);
      state.cursor += slice.length;
      budget -= slice.length;
      skip = 0;
      if (budget <= 0) break;
    }
    return { done: state.cursor >= total, message: `${Math.min(state.cursor, total)} of ${total} rows written` };
  },
};

type ProjectRole = 'disputes' | keyof SeedState['projectKeys'];

const PROJECTS: readonly { role: ProjectRole; kind: 'service' | 'software'; name: string; description: string }[] = [
  { role: 'disputes', kind: 'service', name: 'Disputes', description: 'Card disputes, one work item per chargeback. Set up by Exhibita.' },
  { role: 'tickets', kind: 'service', name: 'Customer support', description: 'Demo support tickets from customers. Set up by Exhibita.' },
  { role: 'incidents', kind: 'software', name: 'Incidents', description: 'Demo production incidents. Set up by Exhibita.' },
  { role: 'deploys', kind: 'software', name: 'Deploys', description: 'Demo deploys and changes. Set up by Exhibita.' },
];

const keyOfRole = (state: SeedState, role: ProjectRole) => (role === 'disputes' ? state.disputesKey : state.projectKeys[role]);

/** Jira refuses a key or name that any project holds, including one in the trash. */
const keyOrNameTaken = (e: unknown) => e instanceof JiraError && e.status === 400 && /projectKey|projectName/.test(e.body);

const projects: Step = {
  label: 'Creating projects',
  async run(_world, state, ctx, checkpoint) {
    const p = PROJECTS[state.cursor];
    if (!p) return { done: true, message: 'All projects ready' };
    const key = keyOfRole(state, p.role);
    // The disputes project can be changed until setup has its own: real disputes must not land among the demo's items.
    if (p.role !== 'disputes' && state.pendingCreate !== key && !state.createdProjects.includes(key) && key === (await getConfig()).projectKey) {
      if (!bumpKey(state, p.role)) throw new Error(`The disputes project key ${key} is also used for demo data. Choose another key first.`);
      return { done: false, message: `${key} is the disputes project; trying ${keyOfRole(state, p.role)}` };
    }
    let project = await readProject(key);
    // A previous call created this service project. A key alone cannot prove it is still the same one.
    const savedId = state.refs[`project:${key}`];
    if (p.kind === 'service' && savedId && state.createdProjects.includes(key)) {
      if (!project) throw new Error(`Project ${key} was created, but Jira does not show it yet. Resume setup in a minute.`);
      if (project.id !== savedId) throw new Error(`Project ${key} changed during setup. Check the project before resuming. No roles were assigned to its replacement.`);
    }
    if (project && !madeByThisSetup(state, project)) {
      // Not provably ours, so it is treated as someone's own. If an earlier create for this key was never
      // answered, or recorded without an id, removal names the project instead of passing it over in silence.
      if (state.pendingCreate === key || state.createdProjects.includes(key)) (state.unanswered ??= []).push(key);
      if (state.pendingCreate === key) state.pendingCreate = null;
      state.createdProjects = state.createdProjects.filter((k) => k !== key);
      if (p.role !== 'disputes') {
        // Never write demo data into it (review C). Try the next key instead.
        if (!bumpKey(state, p.role)) throw new Error(`Keys ${key} and its alternatives are taken by projects Exhibita did not make.`);
        await checkpoint();
        return { done: false, message: `${key} is taken; trying ${keyOfRole(state, p.role)}` };
      }
      // The disputes go in it, as the admin chose, but it stays theirs.
    }
    if (!project) {
      const asked = state.pendingCreate === key;
      state.pendingCreate = key;
      await checkpoint();
      const attempt = keyOfRole(state, p.role) === PROJECT_BASE[p.role as keyof typeof PROJECT_BASE] || p.role === 'disputes' ? '' : ` ${keyOfRole(state, p.role).slice(-1)}`;
      const names = projectNameCandidates(p.name, key);
      const name = p.role === 'disputes' ? (names[state.disputesNameIndex ?? 0] ?? p.name) : `${p.name}${attempt}`;
      let id: string;
      try {
        id = await createProject(p.kind, key, name, `${p.description} ${setupMark(runOf(state))}.`);
      } catch (e) {
        if (!(e instanceof JiraError && nothingWasMade(e.status))) throw e;
        // Refused, so Jira made nothing and the key is not ours to claim. If an earlier create was never
        // answered, the project in the way may be that one: removal looks there for this run's mark.
        state.pendingCreate = null;
        if (asked) (state.unanswered ??= []).push(key);
        await checkpoint();
        if (p.role === 'disputes') {
          if (e.status === 400 && /projectKey/.test(e.body)) {
            throw new Error(`The disputes project key ${key} is held by a project in the Jira trash, or by one this account cannot see. Restore it, or delete it permanently from the Jira trash (Jira settings, Projects, Trash), or choose another key on the setup page, then resume setup.`);
          }
          // A taken name moves to the next labelled name, one try per step.
          const next = (state.disputesNameIndex ?? 0) + 1;
          if (!isProjectNameTaken(e.status, e.body) || next >= names.length) throw e;
          state.disputesNameIndex = next;
          return { done: false, message: `A project named "${name}" already exists; trying "${names[next]}"` };
        }
        // A trashed project still holds its key and name; move on to the next free key.
        if (!keyOrNameTaken(e) || !bumpKey(state, p.role)) throw e;
        return { done: false, message: `${key} is still held by a project in the trash; trying ${keyOfRole(state, p.role)}` };
      }
      claimProject(state, key, id);
      await checkpoint();
      // Leave the cursor here so role assignment gets a fresh invocation budget.
      if (p.kind === 'service') return { done: false, message: `Created ${name} (${key}). Checking project roles next.` };
      project = await readProject(key);
      if (!project) throw new Error(`Project ${key} was created, but Jira does not show it yet. Resume setup in a minute.`);
    } else if (madeByThisSetup(state, project) && state.refs[`project:${key}`] !== project.id) {
      claimProject(state, key, project.id);
      await checkpoint();
    }
    if (p.kind === 'service') await ensureProjectRoles(project.key, ctx.accountId);
    state.refs[`project:${key}`] = project.id;
    state.cursor += 1;
    const made = state.createdProjects.includes(key);
    return { done: state.cursor >= PROJECTS.length, message: `${made ? 'Created' : 'Using existing'} ${project.name} (${project.key})` };
  },
};

/** Proof that this run made the project Jira shows: the id its create answered with, or this run's mark in it. */
const madeByThisSetup = (state: SeedState, project: ProjectDetails) =>
  (state.createdProjects.includes(project.key) && state.refs[`project:${project.key}`] === project.id) || carriesMark(project.description, runOf(state));

/** Record a project as setup's own, with the id that proves it. */
function claimProject(state: SeedState, key: string, id: string): void {
  if (!state.createdProjects.includes(key)) state.createdProjects.push(key);
  state.refs[`project:${key}`] = id;
  if (state.pendingCreate === key) state.pendingCreate = null;
}

const PROJECT_BASE = { tickets: DEMO_PROJECTS.tickets, incidents: DEMO_PROJECTS.incidents, deploys: DEMO_PROJECTS.deploys } as const;

/** Move a demo project to its next candidate key (SUP, SUP2 ... SUP9). False when none are left. */
function bumpKey(state: SeedState, role: ProjectRole): boolean {
  if (role === 'disputes') return false;
  const base = PROJECT_BASE[role];
  const current = state.projectKeys[role];
  const n = current === base ? 1 : Number(current.slice(base.length));
  if (n >= 9) return false;
  state.projectKeys[role] = `${base}${n + 1}`;
  return true;
}

/** A project setup chose, by the id it had then: the same key can be somebody else's project by now. */
async function projectOf(state: SeedState, key: string): Promise<ProjectSummary> {
  const project = await findProject(projectId(state, key), asUser());
  if (!project) throw new Error(`Project ${key}, which setup used, is gone. Remove the demo data, then set it up again.`);
  return project;
}

/** Every project is recorded with its id in the first steps, before anything is put in it. */
const projectId = (state: SeedState, key: string) => state.refs[`project:${key}`] ?? key;

const workTypes: Step = {
  label: 'Setting up work types',
  async run(_world, state, _ctx, checkpoint) {
    const plan = [
      { name: 'Dispute', description: 'A card chargeback, one per processor dispute. Created by Exhibita.', project: state.disputesKey },
      { name: 'Incident', description: 'A production incident.', project: state.projectKeys.incidents },
      { name: 'Deploy', description: 'A deploy or production change.', project: state.projectKeys.deploys },
    ];
    for (const t of plan) {
      const id = await ensureWorkType(t.name, t.description, asUser());
      state.refs[`type:${t.name}`] = id;
      await checkpoint();
      await ensureWorkTypesInProject(await projectOf(state, t.project), [id], asUser());
    }
    return { done: true, message: 'Dispute, Incident and Deploy work types ready' };
  },
};

const workflow: Step = {
  label: 'Setting up the dispute workflow and the submit check',
  async run(_world, state, ctx, checkpoint) {
    // A publish started by an earlier call: poll it instead of starting another (review C).
    const task = state.refs['task:publish'];
    if (task) {
      const status = await publishTaskStatus(task, asUser());
      if (status === 'running') return { done: false, message: 'Jira is still publishing the workflow scheme' };
      // Finished either way. A failed task never changes, so resume must start a new publish, not read it again.
      delete state.refs['task:publish'];
      if (status !== 'complete') {
        await checkpoint();
        throw new Error(`Publishing the workflow scheme failed: ${status.failed}`);
      }
      return { done: true, message: 'Dispute work items now use the dispute workflow' };
    }
    const validatorKey = validatorExtensionKey(ctx.localId, 'exhibita-submit-validator');
    const result = await ensureDisputeWorkflow(validatorKey, asUser());
    const typeId = state.refs['type:Dispute'];
    if (!typeId) throw new Error('The Dispute work type is missing; resume setup');
    const mapping = await startDisputeWorkflowMapping(await projectOf(state, state.disputesKey), typeId, result.name, asUser());
    if (mapping === 'already') return { done: true, message: `Workflow ${result.created ? 'created' : 'found'} and already used by Dispute; submit check present` };
    state.refs['task:publish'] = mapping.taskId;
    await checkpoint();
    return { done: false, message: `Workflow ${result.created ? 'created' : 'found'}; publishing it for the Dispute work type` };
  },
};

const policies: Step = {
  label: 'Writing policies in Confluence',
  async run(world, state, _ctx, checkpoint) {
    state.createdPages ??= [];
    const space = await ourSpace(state, checkpoint);
    const policy = world.policies[state.cursor];
    if (!policy) return { done: true, message: 'Policies written' };
    const first = policy.versions[0];
    if (!first) throw new Error(`Policy ${policy.title} has no versions`);
    // Only a page setup made is ever written to. A page of the same name that someone else made stays as
    // it is, and the demo's page gets a labelled title instead. The released version also recorded pages it found,
    // so one it recorded counts only in a space setup made, where there was none to find.
    const before = state.refs[policy.ref];
    const owned = (p: PageInfo) => state.createdPages!.includes(p.id) || (!!state.createdSpace && before === p.id) || madePage(state, p);
    let title = policy.title;
    let page = await findPage(space.id, title, asUser());
    if (page && !owned(page)) {
      title = `${policy.title}${TITLE_VARIANT}`;
      page = await findPage(space.id, title, asUser());
      if (page && !owned(page)) throw new Error(`The space ${space.key} already has pages called "${policy.title}" and "${title}" that this setup did not make. Rename, move or delete them, then resume.`);
    }
    if (!page) {
      state.pendingPage = title;
      await checkpoint();
      page = await createPage(space.id, title, `${first.body}<p>${setupMark(runOf(state))}</p>`, asUser()).catch(async (e: unknown) => {
        if (e instanceof ConfluenceError && nothingWasMade(e.status)) {
          state.pendingPage = null;
          await checkpoint();
        }
        throw e;
      });
    }
    if (!state.createdPages.includes(page.id)) state.createdPages.push(page.id);
    state.pendingPage = null;
    // Kept for removal, which asks for it to be checked: nothing else would name it.
    if (before && before !== page.id && !state.createdPages.includes(before)) state.replacedPages = [...(state.replacedPages ?? []), before];
    state.refs[policy.ref] = page.id;
    await checkpoint();
    // Page version n holds policy version n. Pages can't be backdated, so dates live in the property.
    for (let i = page.version.number; i < policy.versions.length; i++) {
      const v = policy.versions[i]!;
      page = await updatePage(page, v.body, `Policy ${v.version}, in force from ${v.effectiveFrom.slice(0, 10)}`, asUser());
    }
    const prop: PolicyPageProperty = {
      kind: policy.kind,
      versions: policy.versions.map((v, i) => ({ version: v.version, pageVersion: i + 1, effectiveFrom: v.effectiveFrom, effectiveTo: v.effectiveTo })),
    };
    await setPageProperty(page.id, POLICY_PROPERTY, prop, asUser());
    state.cursor += 1;
    return { done: state.cursor >= world.policies.length, message: `${policy.title}: ${policy.versions.length} version(s)` };
  },
};

/** Whether this run's mark is on a page or space, which proves a create whose answer was lost. */
export const madePage = (state: SeedState, page: PageInfo) => carriesMark(page.body?.storage?.value, runOf(state));
export const madeSpace = (state: SeedState, space: SpaceInfo) => carriesMark(space.description?.plain?.value, runOf(state));

/**
 * The demo's space. One that setup did not make is used but stays its owner's: only the pages setup makes in it
 * are the demo's.
 */
async function ourSpace(state: SeedState, checkpoint: Checkpoint): Promise<SpaceInfo> {
  // Only the answer to the create says which home page Confluence made. One found later can have been replaced.
  const claim = async (space: SpaceInfo | null, homepageId: string | null = null) => {
    state.createdSpace = space?.key ?? null;
    state.createdSpaceId = space?.id ?? null;
    state.createdHomepageId = homepageId;
    state.pendingSpace = null;
    await checkpoint();
  };
  const existing = await findSpace(DEMO_SPACE.key, asUser());
  if (existing) {
    if (madeSpace(state, existing)) {
      if (state.createdSpaceId !== existing.id) await claim(existing);
    } else if (state.pendingSpace || (state.createdSpaceId && state.createdSpaceId !== existing.id)) await claim(null);
    return existing;
  }
  state.pendingSpace = DEMO_SPACE.key;
  await checkpoint();
  try {
    const space = await createSpace(DEMO_SPACE.key, DEMO_SPACE.name, `Refund, shipping and cancellation policies for the Exhibita demo. Synthetic. ${setupMark(runOf(state))}.`, asUser());
    await claim(space, space.homepageId ?? null);
    return space;
  } catch (e) {
    if (!(e instanceof ConfluenceError && nothingWasMade(e.status))) throw e;
    // A refused create made nothing. A space that turns up under this key later is someone else's, unless it
    // carries this run's mark.
    await claim(null);
    if (/exist/i.test(e.body)) throw new Error(`A Confluence space with the key ${DEMO_SPACE.key} already exists, and this account cannot see it. Ask its owner for access, or to delete it, then resume setup.`);
    throw e;
  }
}

const text = (s: string) => adfParagraphs(s);

/**
 * If an earlier call created these work items but its reply was lost, record them instead of creating them
 * again. A work item is taken only when its title is unique among the demo's items and among the demo-labelled
 * items found, so nothing is guessed. Support tickets are not covered: many share a title, so they cannot be
 * told apart reliably. Comments and links are not covered either. Jira's search can lag a moment behind a
 * create, so an item created just before the failure may still be missed.
 */
async function adoptEarlier(kind: NonNullable<SeedState['pendingBulk']>, projectKey: string, items: { ref: string; summary: string }[], state: SeedState, checkpoint: Checkpoint): Promise<void> {
  if (state.pendingBulk !== kind) return;
  const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jql: `project = ${projectId(state, projectKey)} AND labels = "${DEMO_LABEL}"`, fields: ['summary', 'labels'], maxResults: 100 }),
  });
  if (!res.ok) throw new JiraError(`Looking for earlier ${kind}`, res.status, await res.text());
  const found = ((await res.json()) as { issues: { id: string; key: string; fields: { summary?: string; labels?: string[] } }[] }).issues.filter((i) => i.fields.labels?.includes(DEMO_LABEL));
  const used = new Set(Object.values(state.refs));
  for (const item of items) {
    if (state.refs[item.ref]) continue;
    const same = found.filter((f) => f.fields.summary === item.summary && !used.has(f.key));
    if (same.length === 1 && items.filter((i) => i.summary === item.summary).length === 1) recordItem(state, item.ref, same[0]!);
  }
  await checkpoint();
}

const operations: Step = {
  label: 'Recording deploys and incidents',
  async run(world, state, _ctx, checkpoint) {
    const linkType = await ensureCausesLinkType(asUser());
    const deployType = state.refs['type:Deploy'];
    const incidentType = state.refs['type:Incident'];
    if (!deployType || !incidentType) throw new Error('Work types are missing; resume setup');

    const [deploys, incidents] = [await projectOf(state, state.projectKeys.deploys), await projectOf(state, state.projectKeys.incidents)];
    await adoptEarlier('deploys', state.projectKeys.deploys, world.deploys.map((d) => ({ ref: d.ref, summary: d.title })), state, checkpoint);
    const newDeploys = world.deploys.filter((d) => !state.refs[d.ref]);
    if (newDeploys.length > 0) {
      state.pendingBulk = 'deploys';
      await checkpoint();
      const result = await createIssuesBulk(newDeploys.map((d) => ({
        fields: { project: { id: deploys.id }, issuetype: { id: deployType }, summary: d.title, description: text(`${d.description}\nDeployed at ${d.at}.`), labels: [DEMO_LABEL] },
      })));
      await recordBulk(result, newDeploys.map((d) => d.ref), state, checkpoint);
      state.pendingBulk = null;
    }
    await adoptEarlier('incidents', state.projectKeys.incidents, world.incidents.map((i) => ({ ref: i.ref, summary: i.title })), state, checkpoint);
    const newIncidents = world.incidents.filter((i) => !state.refs[i.ref]);
    if (newIncidents.length > 0) {
      state.pendingBulk = 'incidents';
      await checkpoint();
      const result = await createIssuesBulk(newIncidents.map((i) => ({
        fields: { project: { id: incidents.id }, issuetype: { id: incidentType }, summary: i.title, description: text(i.description), labels: [DEMO_LABEL] },
      })));
      await recordBulk(result, newIncidents.map((i) => i.ref), state, checkpoint);
      state.pendingBulk = null;
    }
    for (const incident of world.incidents) {
      if (state.refs[`${incident.ref}:done`]) continue;
      const id = await itemMade(state, incident.ref);
      const prop: IncidentProperty = { effect: incident.effect, windowStart: incident.windowStart, windowEnd: incident.windowEnd };
      await setIssueProperty(id, INCIDENT_PROPERTY, prop);
      if (incident.causedByDeployRef) await linkCauses(linkType, await itemMade(state, incident.causedByDeployRef), id);
      state.refs[`${incident.ref}:done`] = '1';
      await checkpoint();
    }
    return { done: true, message: `${world.deploys.length} deploys and ${world.incidents.length} incidents recorded` };
  },
};

const TICKETS_PER_CALL = 6;

async function ticketWorkType(project: ProjectSummary): Promise<WorkTypeOption> {
  const res = await api.asApp().requestJira(route`/rest/api/3/issuetype/project?projectId=${project.id}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new JiraError(`Reading work types of ${project.key}`, res.status, await res.text());
  const types = (await res.json()) as WorkTypeOption[];
  const chosen = types.find((t) => t.name === 'Emailed request') ?? chooseWorkType(types);
  if (!chosen) throw new Error(`Project ${project.key} has no usable work type for tickets`);
  return chosen;
}

const tickets: Step = {
  label: 'Writing support tickets',
  async run(world, state, _ctx, checkpoint) {
    const linkType = await ensureCausesLinkType(asUser());
    const chunk = world.tickets.slice(state.cursor, state.cursor + TICKETS_PER_CALL);
    if (chunk.length === 0) return { done: true, message: 'Tickets written' };
    const project = await projectOf(state, state.projectKeys.tickets);
    const type = await ticketWorkType(project);
    const missing = chunk.filter((t) => !state.refs[t.ref]);
    if (missing.length > 0) {
      const result = await createIssuesBulk(missing.map((t) => ({
        fields: {
          project: { id: project.id },
          issuetype: { id: type.id },
          summary: t.summary,
          description: text(t.messages[0]?.text ?? ''),
          labels: [DEMO_LABEL],
        },
      })));
      await recordBulk(result, missing.map((t) => t.ref), state, checkpoint);
    }
    for (const t of chunk) {
      if (state.refs[`${t.ref}:done`]) continue;
      const issueId = await itemMade(state, t.ref);
      const meta: TicketProperty['messages'] = [];
      for (const [i, m] of t.messages.entries()) {
        // Each comment is recorded the moment it exists, so a resumed run never posts it twice.
        const marker = `${t.ref}:m${i}`;
        let commentId: string | null = null;
        if (i > 0) {
          commentId = state.refs[marker] ?? (await addComment(issueId, withMessageHeader(m), 'public'));
          state.refs[marker] = commentId;
          await checkpoint();
        }
        meta.push({ commentId, author: m.author, at: m.at });
      }
      const prop: TicketProperty = { customerId: t.customerId, orderId: t.orderId, refundId: t.refundId, messages: meta };
      // The record evidence is read from goes first; the issue property is only a copy of it (D-31).
      await saveTicketRecord({ issueId, ...prop });
      await setIssueProperty(issueId, TICKET_PROPERTY, prop);
      if (t.linkedIncidentRef) await linkCauses(linkType, await itemMade(state, t.linkedIncidentRef), issueId);
      state.refs[`${t.ref}:done`] = TICKET_RECORDED;
      await checkpoint();
    }
    state.cursor += chunk.length;
    return { done: state.cursor >= world.tickets.length, message: `${Math.min(state.cursor, world.tickets.length)} of ${world.tickets.length} tickets` };
  },
};

const impacts: Step = {
  label: 'Linking incidents to the refunds and charges they affected',
  async run(world, state) {
    const keyOf = (ref: string) => {
      const key = state.refs[ref];
      if (!key) throw new Error(`No Jira key for ${ref}`);
      return key;
    };
    // Rows with a NULL column slip past the unique key, so clear this world's rows before writing them.
    await deleteImpactsFor(
      world.impacts.flatMap((i) => (i.refundId ? [i.refundId] : [])),
      world.impacts.flatMap((i) => (i.chargeId ? [i.chargeId] : [])),
    );
    await insertRows(IMPACTS, world.impacts.map((i) => storedImpact(i, keyOf)));
    // A refund's ticket is the first ticket about it, as the reference observer reads it.
    const firstTicket = new Map<string, string>();
    for (const t of world.tickets) if (t.refundId && !firstTicket.has(t.refundId)) firstTicket.set(t.refundId, t.ref);
    for (const [refundId, ref] of firstTicket) await setRefundTicket(refundId, keyOf(ref));
    return { done: true, message: `${world.impacts.length} impact records` };
  },
};

const sources: Step = {
  label: 'Recording where evidence lives',
  async run(world, state, _ctx, checkpoint) {
    // What the site pointed at before is kept, so removal can put it back instead of leaving it pointing at nothing.
    if (state.previousSources === undefined) {
      const had = await getSources();
      state.previousSources = Object.values(had).some((v) => (Array.isArray(v) ? v.length > 0 : v !== null)) ? had : null;
      await checkpoint();
    }
    await saveSources({
      ticketProjectKey: state.projectKeys.tickets,
      incidentProjectKey: state.projectKeys.incidents,
      deployProjectKey: state.projectKeys.deploys,
      policyPageIds: world.policies.map((p) => state.refs[p.ref]).filter((id): id is string => !!id),
    });
    return { done: true, message: 'Evidence sources saved' };
  },
};

const DISPUTES_PER_CALL = 50;

/**
 * Work items an earlier demo left in the disputes project, when the app was uninstalled with the demo still set up.
 * They are not this demo's, so removal leaves them too: nothing but this note would say what they are.
 */
async function noteEarlierDisputes(world: DemoWorld, state: SeedState): Promise<void> {
  if (state.createdProjects.includes(state.disputesKey)) return;
  const ids = new Set(worldDisputeIds(world));
  const { items } = await listItems(`project = ${projectId(state, state.disputesKey)} AND labels = "${DEMO_LABEL}"`);
  const earlier = items.filter((i) => i.disputeId !== null && ids.has(i.disputeId) && !madeSince(i.createdAt, state.startedAt));
  if (earlier.length === 0) return;
  const one = earlier.length === 1;
  state.notes.push(`${state.disputesKey} still holds ${earlier.length} work item${one ? '' : 's'} of an earlier demo, such as ${earlier[0]!.key}. ${one ? 'It is' : 'They are'} not part of this one, and removing the demo data leaves ${one ? 'it' : 'them'}. Delete ${one ? 'it' : 'them'} in Jira if you do not need ${one ? 'it' : 'them'}.`);
}

const disputes: Step = {
  label: 'Sending disputes through the webhook queue',
  async run(world, state) {
    if (state.cursor === 0) await noteEarlierDisputes(world, state);
    const chunk = world.disputes.slice(state.cursor, state.cursor + DISPUTES_PER_CALL);
    const events = chunk.flatMap((d) => {
      const n = normalizeDisputeEvent(d.payload);
      return n.ok ? [{ body: { dispute: n.dispute, raw: d.payload, demo: true, ...(state.runId ? { demoRun: state.runId } : {}) } }] : [];
    });
    // If this call dies after pushing, the resumed push repeats these events; intake's atomic claim
    // (review A4) makes the repeats harmless.
    if (events.length > 0) await new Queue({ key: INTAKE_QUEUE }).push(events);
    state.cursor += chunk.length;
    return { done: state.cursor >= world.disputes.length, message: `${Math.min(state.cursor, world.disputes.length)} of ${world.disputes.length} disputes queued` };
  },
};

export const STEPS: readonly Step[] = [storage, payments, projects, workTypes, workflow, policies, operations, tickets, impacts, sources, disputes];

// --------------------------------------------------------------------------------------------------
// Running
// --------------------------------------------------------------------------------------------------

export interface SeedProgress {
  /** The setup shown to this admin, including the start time for demos saved before run ids. */
  run: string | null;
  creatingProjects: boolean;
  status: SeedState['status'] | 'idle';
  step: number;
  steps: string[];
  label: string;
  message: string;
  notes: string[];
  error: string | null;
  /** A removal was started and has not finished. Only finishing it is possible. */
  removing: boolean;
}

const progress = (state: SeedState | null, message = ''): SeedProgress => ({
  run: state ? runOf(state) : null,
  creatingProjects: !!state && STEPS[state.stepIndex] === projects,
  status: state?.status ?? 'idle',
  step: state?.stepIndex ?? 0,
  steps: STEPS.map((s) => s.label),
  label: state ? (STEPS[state.stepIndex]?.label ?? 'Done') : '',
  message,
  notes: state?.notes ?? [],
  error: state?.error ?? null,
  removing: !!state?.removing,
});

export async function getSeedState(): Promise<SeedState | null> {
  const state = (await kvs.get<SeedState>(STATE_KEY)) ?? null;
  // A state saved before projectKeys existed used the fixed keys, so it resumes with them.
  if (state && !state.projectKeys) state.projectKeys = { ...DEMO_PROJECTS };
  return state;
}

export const saveSeedState = (state: SeedState) => kvs.set(STATE_KEY, state);

/** Whether a page is still driving this setup. Between two steps it holds no claim, so the claim alone cannot say. */
export const isBeingSetUp = (state: SeedState) =>
  state.status === 'running' && !state.removing && !!state.steppedAt && Date.now() - Date.parse(state.steppedAt) < DRIVEN_MS;

/** The id removal ties its own progress to. States saved before run ids existed fall back to their start time. */
export const runOf = (state: SeedState) => state.runId ?? state.startedAt;

/**
 * Whether a demo or test intake message belongs to the demo as it is set up now. A message with no run id
 * (a real webhook, or one queued by a version that did not send it) is never dropped. One from a run that was
 * removed, replaced, or is being removed is stale (F-18).
 */
export async function isCurrentDemoRun(run: string | undefined): Promise<boolean> {
  if (run === undefined) return true;
  const state = await getSeedState();
  return !!state && !state.removing && state.runId === run;
}

/**
 * Where a demo or test dispute goes: the project the demo was set up with, even if the disputes project was
 * changed on the setup page since. Anything else goes where the settings say. `since` is when that demo was set up:
 * a work item made before then is an earlier demo's.
 */
export async function demoTarget(run: string | undefined): Promise<{ projectKey?: string; since?: string }> {
  const state = run === undefined ? null : await getSeedState();
  if (!state || state.runId !== run) return {};
  return { since: state.startedAt, ...(state.disputesKey ? { projectKey: state.disputesKey } : {}) };
}

/**
 * Take the right to run one step. Atomic in SQL, so two tabs cannot both win; a claim left by a call that
 * died is taken over after the lease. The first step creates the tables; until then the claim itself does (execSql).
 * Answers with the owner to give it back with, or null if another call holds it.
 */
export async function takeStepClaim(): Promise<string | null> {
  const owner = newOwner();
  try {
    return (await claimAction(STEP_CLAIM, LEASE_MS, owner)) ? owner : null;
  } catch {
    // The claim may have been made with its answer lost; give it up, or the next try would wait for the lease.
    await releaseStepClaim(owner);
    return (await claimAction(STEP_CLAIM, LEASE_MS, owner)) ? owner : null;
  }
}

export const releaseStepClaim = (owner: string) => releaseAction(STEP_CLAIM, owner).catch(() => undefined);

const TEST_DISPUTE_KEY = 'demo:test-dispute:';

/**
 * Remember a test dispute sent from the setup page, so "Remove demo data" removes it too. Each has its own
 * key: two sent at once would otherwise overwrite each other in a shared list, and one would stay behind.
 */
export async function recordTestDispute(externalId: string): Promise<void> {
  await kvs.set(`${TEST_DISPUTE_KEY}${externalId}`, { at: new Date().toISOString() });
}

/** Every test dispute recorded by the setup page since the demo was set up. */
export async function testDisputeIds(): Promise<string[]> {
  const ids = [...((await getSeedState())?.testDisputes ?? [])];
  let cursor: string | undefined;
  do {
    let query = kvs.query().where('key', WhereConditions.beginsWith(TEST_DISPUTE_KEY)).limit(100);
    if (cursor) query = query.cursor(cursor);
    const page = await query.getMany();
    ids.push(...page.results.map((r) => r.key.slice(TEST_DISPUTE_KEY.length)));
    cursor = page.nextCursor;
  } while (cursor);
  return ids;
}

export const worldDisputeIds = (world: DemoWorld): string[] =>
  world.disputes.flatMap((d) => {
    const n = normalizeDisputeEvent(d.payload);
    return n.ok ? [n.dispute.externalId] : [];
  });

/** The queue waits at most 15 minutes before each try (core/intake/retry), so after an hour without one it gave up. */
const GAVE_UP_AFTER_MS = 3600_000;

/**
 * Disputes that were accepted and still have no work item, which nothing else would tell of: all of them while there
 * is no disputes project, and otherwise those the queue gave up on. The demo's own are left out.
 */
export async function waitingDisputes(noProject: boolean): Promise<string[]> {
  const waiting = (await pendingDisputes()).filter((d) => noProject || Date.now() - d.at > GAVE_UP_AFTER_MS);
  const state = waiting.length > 0 ? await getSeedState() : undefined;
  const demo = new Set(state ? [...worldDisputeIds(generateWorld({ seed: state.seed, now: state.now })), ...(await testDisputeIds())] : []);
  return waiting.map((d) => d.externalId).filter((id) => !demo.has(id));
}

/** Forget test disputes once they are removed. */
export async function forgetTestDisputes(externalIds: readonly string[]): Promise<void> {
  await Promise.all(externalIds.map((id) => kvs.delete(`${TEST_DISPUTE_KEY}${id}`)));
}

export async function seedProgress(): Promise<SeedProgress> {
  return progress(await getSeedState());
}

/**
 * Resume with the disputes key the admin has chosen since, unless the disputes project is already settled. If
 * the create for the old key was never answered, removal looks there for this run's mark later.
 */
async function switchDisputesKey(state: SeedState, disputesKey: string): Promise<void> {
  const old = state.disputesKey;
  if (!old || state.refs[`project:${old}`] || state.createdProjects.includes(old)) return;
  if (state.pendingCreate === old) {
    (state.unanswered ??= []).push(old);
    state.pendingCreate = null;
  }
  state.disputesKey = disputesKey;
  delete state.disputesNameIndex;
}

/** The answer when there is nothing to start: the run goes on or is finished. Null when one may start or resume. */
function alreadyStarted(state: SeedState | null): SeedProgress | null {
  if (state?.removing) throw new Error('Removal of the demo data is still in progress. Finish removing it, then set up again.');
  return state?.status === 'running' || state?.status === 'done' ? progress(state, 'Already set up or in progress') : null;
}

/**
 * Start a run, or resume one that failed part way. A finished run is left alone. Writes the state only while
 * holding the claim that steps and removal take, so it cannot undo what another tab did since it was read.
 */
export async function startSeed(seed = 20261126): Promise<SeedProgress> {
  // A run that is going on is joined, even while one of its steps holds the claim.
  const joined = alreadyStarted(await getSeedState());
  if (joined) return joined;
  const claim = await takeStepClaim();
  if (!claim) throw new Error('Demo setup or removal may be running in another tab. If the previous request was interrupted, wait a minute and try again.');
  try {
    return await startHoldingClaim(seed);
  } finally {
    await releaseStepClaim(claim);
  }
}

async function startHoldingClaim(seed: number): Promise<SeedProgress> {
  const existing = await getSeedState();
  const joined = alreadyStarted(existing);
  if (joined) return joined;
  const disputesKey = (await getConfig()).projectKey;
  // SUP2 to SUP9 count too: when SUP is taken, demo tickets move to SUP2 and would land in the disputes project.
  if (isDemoProjectKey(disputesKey)) {
    throw new Error(`The disputes project key ${disputesKey} is also used for demo tickets, incidents or deploys. Choose another key first.`);
  }
  if (existing && existing.disputesKey !== disputesKey) await switchDisputesKey(existing, disputesKey);
  const now = new Date().toISOString();
  if (!existing) {
    const world = generateWorld({ seed, now });
    const taken = await findExistingRow({
      customers: world.customers.map((c) => c.id),
      products: world.products.map((p) => p.sku),
      orders: world.orders.map((o) => o.id),
      charges: world.charges.map((c) => c.id),
      refunds: world.refunds.map((r) => r.id),
      outcomes: world.outcomes.map((o) => o.disputeId),
    });
    if (taken) {
      throw new Error(`Exhibita already holds a record with an id the demo uses (${taken}). Nothing was set up, because removing the demo later would delete that record too.`);
    }
  }
  const state: SeedState = existing
    ? { ...existing, status: 'running', error: null, lockedUntil: null, steppedAt: now }
    : {
        seed,
        now,
        runId: `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
        disputesKey,
        stepIndex: 0,
        cursor: 0,
        refs: {},
        createdProjects: [],
        projectKeys: { ...DEMO_PROJECTS },
        pendingCreate: null,
        createdSpace: null,
        notes: [],
        status: 'running',
        error: null,
        lockedUntil: null,
        startedAt: now,
        steppedAt: now,
        finishedAt: null,
      };
  await kvs.set(STATE_KEY, state);
  return progress(state, 'Starting');
}

/** Run one bounded piece of the current step and save where it got to. */
export async function runSeedStep(ctx: SeedContext, expectedRun?: string): Promise<SeedProgress> {
  // Older open pages omit the run. A delayed step from a newer page must never join a replacement demo.
  const checkRun = (state: SeedState | null) => {
    if (state && expectedRun !== undefined && runOf(state) !== expectedRun) {
      throw new Error('The demo changed while setup was running. Check its current progress before continuing.');
    }
  };
  const peek = await getSeedState();
  checkRun(peek);
  if (!peek || peek.status !== 'running') return progress(peek, peek?.status === 'done' ? 'Done' : 'Not running');
  const claim = await takeStepClaim();
  if (!claim) return progress(peek, 'Setup could be waiting on a request already running in another tab. An interrupted request can keep this step busy for up to a minute. Retrying automatically.');
  try {
    // Read again now that the claim is ours: another call may have moved the state on, or removal may have stopped it.
    const state = await getSeedState();
    checkRun(state);
    if (!state || state.status !== 'running') return progress(state, state?.status === 'done' ? 'Done' : 'Not running');
    return await runStepHoldingClaim(state, ctx);
  } finally {
    await releaseStepClaim(claim);
  }
}

async function runStepHoldingClaim(state: SeedState, ctx: SeedContext): Promise<SeedProgress> {
  const checkpoint: Checkpoint = () => saveSeedState(state);
  const step = STEPS[state.stepIndex];
  if (!step) {
    state.status = 'done';
    state.finishedAt = new Date().toISOString();
    await saveSeedState(state);
    return progress(state, 'Done');
  }
  const world = generateWorld({ seed: state.seed, now: state.now });
  try {
    const result = await step.run(world, state, ctx, checkpoint);
    if (result.done) {
      state.stepIndex += 1;
      state.cursor = 0;
      if (state.stepIndex >= STEPS.length) {
        state.status = 'done';
        state.finishedAt = new Date().toISOString();
      }
    }
    state.steppedAt = new Date().toISOString();
    await saveSeedState(state);
    return progress(state, result.message);
  } catch (error) {
    // Keep everything recorded so far; starting again resumes this step.
    state.status = 'failed';
    const message = error instanceof Error ? error.message : String(error);
    state.error = /tenant is restricted/i.test(message)
      ? `${step.label}: Atlassian is doing maintenance on this site and refused a change for now. Everything so far is kept; resume in a few minutes.`
      : `${step.label}: ${message}`;
    await saveSeedState(state);
    console.error('Demo setup step failed', error instanceof JiraError ? error.message : error);
    return progress(state, 'Failed');
  }
}

/** Forget the run record (after removal). */
export async function clearSeedState(): Promise<void> {
  await kvs.delete(STATE_KEY);
}
