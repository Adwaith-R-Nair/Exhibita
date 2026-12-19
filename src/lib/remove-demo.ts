// "Remove demo data" (D-05, D-13, D-30), one bounded step per call.
//
// It deletes only what the demo can be proven to have made, and looks each thing up before deleting it:
// - a project or space is setup's by the id its create returned, or by this run's mark when that answer was
//   lost; never by its key. One that holds anything else is kept, and the demo's own items in it go one by one;
// - what it holds is what the app and the admin see together. A listing cut short keeps it. Jira's search leaves out
//   archived work items, so a project's numbers that it does not list are read one by one. A project that could still
//   hold something neither was shown goes to the Jira trash, where it can be restored;
// - something recorded that is no longer where it was made is looked up where it is now, and deleted there only
//   with proof that does not rest on its key. Otherwise it is named;
// - a key is no proof of what it names: an old one leads to the work item that was moved away from it, and a project
//   made again uses the same numbers. So every delete looks the key up, goes by id, and checks that id afterwards;
// - demo disputes are found through the app's own ledger, and the work item must still hold that dispute;
// - SQL rows are deleted by the demo world's own ids, never by emptying tables.
// A refusal that is final is written down for the admin and passed over, so removal always finishes. Only a
// temporary error stops it, and the next call carries on from the saved log.

import api from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { generateWorld } from '../core/demo';
import { intakeKey } from '../core/intake/event';
import { packIntegrityNote, packTitleKey } from '../core/pack';
import { mapPool } from '../core/pool';
import type { DisputeRecord } from '../core/record';
import { forgetProgress, issueOfProgressKey, progressKey } from './collect';
import { acceptedForDemo, answers, carriesMark, isDemoItem, isTemporary, isUntouchedHome, keepsInWords, keptAs, mayStillAppear, plural, seenByEither, some, type ActedAt, type DemoItems, type FoundItem, type Keeps, type Unanswered } from '../core/setup/ownership';
import { fromSqlTime } from '../core/sources/codec';
import { clearSources, saveSources } from './collect-input';
import { getConfig } from './config';
import { ConfluenceError, deletePage, deleteSpace, findPage, findSpace, getPage, listSpaceContent, readPageBody, type SpaceInfo } from './confluence';
import { DEMO_LABEL } from './demo-label';
import { findItemOf, itemsNaming } from './dispute-item';
import { deleteIssue, fetchIssues, getIssueId, JiraError, projectExists } from './jira';
import { canHideItems, deleteProject, listItems, myAccountId, readItem, readItems, readProject } from './jira-setup';
import { forgetPack, packsOnRecord } from './pack';
import { readStoredRecord, readStoredRecords } from './records';
import { execSql } from './sql';
import { clearSeedState, DEMO_SPACE, forgetTestDisputes, getSeedState, isBeingSetUp, madePage, madeSpace, releaseStepClaim, runOf, saveSeedState, takeStepClaim, testDisputeIds, worldDisputeIds, type SeedState } from './seed';
import { advanceClaim, allLedgerIssues, clearLegacyDemoTables, deleteDemoRows, pendingDisputes, releaseActionsWithPrefix } from './store';
import { bugLabel, refundsLabel } from './systemic';

const DELETES_PER_CALL = 20;
const AT_ONCE = 5;
/** How many work item numbers in a row must lead to nothing before the ones after them count as never used. */
const UNUSED_IN_A_ROW = 400;
/** Numbers read in one call before giving up: 40 requests for each account, 4 at a time. */
const MOST_NUMBERS = 4_000;
/** Stored entries that can outlive the dispute they belong to. */
const LEFTOVERS = ['progress:', 'pack:'];
/** The parts that come after the projects: stored records are being swept, or have been. */
const SWEPT: ReadonlySet<RemovalLog['at']> = new Set(['records', 'leftovers', 'pages', 'rows']);
/** Where the version before this one kept its place. Only ever deleted. */
const OLD_CURSOR_KEYS = ['demo:remove-cursor', 'demo:remove-orphan-cursor'];
const LOG_KEY = 'demo:remove-phase';
/** How the last finished removal ended, in words. Not demo data: it outlives the demo, until the next removal. */
const RESULT_KEY = 'last-demo-removal';
/** Test disputes hold their order under this key until the dispute exists (see sendTestDispute). */
export const TEST_ORDER_CLAIM = 'test-order:';

/** A project proven to be setup's. */
interface OwnedProject {
  id: string;
  /** Its key now, and the one setup gave it: an admin can change a project's key, and its items follow. */
  key: string;
  was: string;
  /** Keys it had in between, while the removal was waiting to be continued. */
  former?: string[];
  state: 'todo' | 'removed' | 'kept';
  /** Why it was kept: what it holds, or a sentence. Put into words at the end, because more can change until then. */
  kept?: Keeps | string;
  /** Jira would not delete it, so it is being emptied of the demo instead. */
  refused?: boolean;
  /** Why it goes to the trash instead of for good. Saved before it is deleted, so the message always says so. */
  trash?: string;
}

/** A work item Jira may have made without answering, and where it would be. */
interface MayAppear {
  what: string;
  /** A project's key. Nothing is said about one that is removed. */
  project: string;
}

/**
 * How far the removal has got and what it has to tell the admin at the end. Tied to its run, so one left by an
 * earlier removal never makes a later one skip work. Everything before 'rows' can be repeated safely. What is
 * optional here is absent from a log saved before it was kept.
 */
interface RemovalLog {
  run: string;
  at: 'unanswered' | 'moved' | 'projects' | 'records' | 'leftovers' | 'pages' | 'rows';
  projects: OwnedProject[];
  /** The app's own account, which made the demo's work items. Null when Jira would not say. */
  appAccountId: string | null;
  /** Disputes sent by hand for a demo order whose work item went with a project setup made, before removal began. */
  lostDisputes: string[];
  /** Work items the incidents page made for the demo's clusters, and those clusters' incident ids. */
  clusterItems: string[];
  incidentIds: string[];
  /** What the incidents page asked Jira to make for those clusters, with no answer. */
  unanswered?: (Unanswered & { project: string })[];
  mayAppear?: MayAppear[];
  /** Work item keys, and ids of disputes with no known work item, already dealt with: deleted, or left with a note. */
  handled: string[];
  /** Recorded keys that were not where they were made, and have been looked up. */
  lookedFor?: string[];
  /** The keys now of those that are in another project setup made. */
  movedWithin?: string[];
  /** Demo work items Jira would not delete. */
  stuck: string[];
  /** The place in the records, then in the leftovers: which prefix is being swept, and where in it. */
  cursor?: string;
  sweeping: number;
  /** Pages the demo made, and those already dealt with. */
  pages: string[];
  pagesHandled: string[];
  /** Titles of pack pages sent to Confluence whose answer never came, until each has been looked for. */
  sentPacks?: string[];
  /** Titles of demo pages a person has to delete. */
  byHand: string[];
  /** Setup's own space, null when there is none, and absent until it has been looked for. */
  space?: { id: string; key: string; state: 'todo' | 'removed' | 'kept'; adminOnly?: boolean } | null;
  /** Demo pages that were not in that space just before it was deleted. The others went with it. */
  elsewhere?: string[];
  /**
   * Work items a demo dispute's ledger row leads to that nothing proved to be the demo's. One with no stored record then
   * is judged again when it gets one: until then its record must not be swept, which would leave a dispute without it.
   */
  alone?: { row: string; key: string; id: string | null; recorded: boolean }[];
  /** What was kept or left alone, and why, in plain sentences. */
  notes: string[];
}

export interface RemoveProgress {
  status: 'idle' | 'running' | 'done';
  message: string;
  /** Another tab holds the step claim, so nothing was done: wait before calling again. */
  busy?: true;
  /** What holds it up is a setup still at work, which is never overtaken. Waiting would only remove what it finishes. */
  settingUp?: true;
  /** The confirmation is for another setup, or came from a page that sent no identity. */
  changed?: true;
}

type Step = { message: string };

/** Which disputes are the demo's, and where the ledger says they are. */
interface DemoDisputes {
  isDemo: (externalId: string) => boolean;
  /** The demo's by its id alone. The others count only while they are in a project setup made (D-23). */
  isDemoAnywhere: (externalId: string) => boolean;
  /** Ids to clear from the ledger and the intake markers. */
  ids: string[];
  testIds: string[];
  demoRows: { externalId: string; issueKey: string }[];
  realRows: { externalId: string; issueKey: string }[];
}

const asUser = () => api.asUser();
const projectOf = (issueKey: string) => issueKey.slice(0, issueKey.lastIndexOf('-'));
const numberOf = (issueKey: string) => Number(issueKey.slice(issueKey.lastIndexOf('-') + 1));
const isFinal = (e: unknown): e is JiraError | ConfluenceError => (e instanceof JiraError || e instanceof ConfluenceError) && !isTemporary(e.status);
/** For a read that may be refused: null then, while a temporary error still stops the step. */
const nullIfFinal = (e: unknown): null => {
  if (!isFinal(e)) throw e;
  return null;
};
/** Every key a project had: what was recorded under one of them is still in it. */
const keysOf = (p: OwnedProject) => [p.key, p.was, ...(p.former ?? [])];
const nameOf = (p: OwnedProject, state: SeedState) => (p.was === state.disputesKey ? `the Disputes project ${p.key}` : `project ${p.key}`);

const SETTING_UP: RemoveProgress = { status: 'running', busy: true, settingUp: true, message: 'Demo setup is still running.' };

const CHANGED: RemoveProgress = {
  status: 'idle', changed: true,
  message: 'This page could not confirm that it is still the same demo. A different demo may have been set up. Reload the page and review the demo before removing it.',
};

/** Each bounded step belongs to the setup the admin saw when confirming removal. */
export async function removeDemoStep(confirmed: unknown): Promise<RemoveProgress> {
  const peek = await getSeedState();
  if (!peek) return { status: 'idle', message: 'No demo data was set up from this app.' };
  if (typeof confirmed !== 'string' || !confirmed || confirmed !== runOf(peek)) return CHANGED;
  // The same claim a setup step takes: removal never runs beside a step that is still in flight, nor beside
  // another removal call.
  const claim = await takeStepClaim();
  if (!claim && peek.status === 'running' && !peek.removing) return SETTING_UP;
  if (!claim) return { status: 'running', busy: true, message: 'Waiting for demo setup or removal in another tab to finish its step.' };
  try {
    return await removeHoldingClaim(confirmed);
  } finally {
    await releaseStepClaim(claim);
  }
}

async function removeHoldingClaim(confirmed: string): Promise<RemoveProgress> {
  const state = await getSeedState();
  if (!state) return { status: 'idle', message: 'No demo data was set up from this app.' };
  // The earlier read was outside the claim. Another admin could have reset the demo since then.
  if (confirmed !== runOf(state)) return CHANGED;
  if (isBeingSetUp(state)) return SETTING_UP;
  if (!state.removing) {
    // Stop setup for good: nobody is driving it, and it must not be resumed while this runs.
    state.removing = true;
    if (state.status === 'running') {
      state.status = 'failed';
      state.error = 'Setup was stopped so the demo data could be removed.';
    }
    await saveSeedState(state);
  }
  // A log of another run, or one the version before this wrote (it lists no projects this way), is not ours to
  // continue: start again, which repeats nothing harmful.
  const stored = await kvs.get<RemovalLog>(LOG_KEY);
  if (stored?.run !== runOf(state) || !Array.isArray(stored.projects)) {
    await kvs.set(LOG_KEY, await begin(state));
    return { status: 'running', message: 'Checked what the demo made' };
  }
  const log = stored;
  await followKeys(log);
  const disputes = await demoDisputes(state, log);
  const stray = await strayDisputesStep(state, log, disputes);
  // With the disputes just checked: one that arrives from here on keeps its ledger row with its work item.
  if (!stray && log.at === 'rows') return finish(state, log, disputes);
  // One that arrived after the records were swept left its own there, and a project kept because of it is judged
  // again. Each is dealt with once, so this ends.
  if (stray && SWEPT.has(log.at)) {
    log.at = 'projects';
    log.sweeping = 0;
    delete log.cursor;
  }
  const step = stray ?? (await nextStep(state, log));
  await kvs.set(LOG_KEY, log);
  return { status: 'running', ...step };
}

/**
 * A removal can be continued much later, and an admin can change a project's key meanwhile. Everything in it is then
 * under the new one, and would look as if it had been moved out.
 */
async function followKeys(log: RemovalLog): Promise<void> {
  await Promise.all(
    log.projects.filter((p) => p.state === 'todo').map(async (p) => {
      const now = await findAnywhere(p.id);
      if (!now || now.key === p.key) return;
      p.former = [...new Set([...(p.former ?? []), p.key])];
      p.key = now.key;
    }),
  );
}

function nextStep(state: SeedState, log: RemovalLog): Promise<Step> {
  if (log.at === 'unanswered') return unansweredStep(state, log);
  if (log.at === 'moved') return movedStep(state, log);
  if (log.at === 'projects') return projectStep(state, log);
  if (log.at === 'records') return recordsStep(state, log);
  if (log.at === 'leftovers') return leftoversStep(log);
  return pagesStep(state, log);
}

/** Decide once, before anything is deleted, which projects are setup's, and note what the incidents page made. */
async function begin(state: SeedState): Promise<RemovalLog> {
  const run = runOf(state);
  const notes: string[] = [];
  const projects: OwnedProject[] = [];
  const own = (key: string, p: { id: string; key: string }) => projects.push({ id: p.id, key: p.key, was: key, state: 'todo' });
  for (const key of state.createdProjects) {
    const id = state.refs[`project:${key}`];
    const made = id ? await findAnywhere(id) : null;
    if (made) {
      own(key, made);
      continue;
    }
    const holder = await findAnywhere(key);
    if (!holder) continue; // Already deleted.
    if (!id && carriesMark(holder.description, run)) own(key, holder);
    else notes.push(id ? `Left project ${key} alone: it is not the one setup made.` : `Left project ${key} alone: setup has no record that proves it made it.`);
  }
  for (const key of new Set([...(state.pendingCreate ? [state.pendingCreate] : []), ...(state.unanswered ?? [])])) {
    if (state.createdProjects.includes(key)) continue;
    const found = await findAnywhere(key);
    if (found && carriesMark(found.description, run)) own(key, found);
    else if (found) notes.push(`Left project ${key} alone: setup cannot prove it made it.`);
  }

  const incidentIds: string[] = [];
  const clusterItems: string[] = [];
  const unanswered: NonNullable<RemovalLog['unanswered']> = [];
  const demoIncidents = new Set<string>();
  const { incidents } = generateWorld({ seed: state.seed, now: state.now });
  for (const incident of incidents) {
    const key = state.refs[incident.ref];
    if (!key) continue;
    if (state.createdProjects.includes(projectOf(key))) demoIncidents.add(key);
    // In a project that is not setup's, the same key can be someone else's incident.
    const item = projects.some((p) => p.was === projectOf(key)) ? await lookUp(key) : null;
    if (item === null || item === 'refused' || isAnother(state, key, item)) continue;
    // With no id on record, one whose key changed is known by its title.
    if (!state.itemIds?.[key] && item.key !== key && item.summary !== incident.title) continue;
    const { id } = item;
    incidentIds.push(id);
    const made: MadeByActions = Object.assign({}, ...(await clusterEntries(id)).map((e) => e.value));
    clusterItems.push(...itemsMade(made));
    unanswered.push(...neverAnswered(state, id, key, made));
  }
  for (const { id, made, key, ofThisSetup } of await actionsOnGone(demoIncidents, state.startedAt)) {
    incidentIds.push(id);
    // A demo set up again uses the same keys, so what an earlier one's entries name can be someone's own work here.
    if (!ofThisSetup) continue;
    clusterItems.push(...itemsMade(made));
    if (key) unanswered.push(...neverAnswered(state, id, key, made));
  }
  const appAccountId = await myAccountId(api.asApp()).catch((e: unknown) => {
    if (isFinal(e)) return null;
    throw e;
  });
  const lostDisputes = await findLostDisputes(state, projects);
  return { run, at: 'unanswered', projects, appAccountId, lostDisputes, clusterItems, incidentIds, unanswered, handled: [], stuck: [], sweeping: 0, pages: [], pagesHandled: [], byHand: [], notes };
}

/**
 * Disputes for a demo order whose work item went when someone deleted a project setup had made. Nothing else
 * would ever clear them, and they would turn up in the next demo. One whose work item still holds it stays.
 */
async function findLostDisputes(state: SeedState, projects: readonly OwnedProject[]): Promise<string[]> {
  const gone = new Set(state.createdProjects.filter((k) => state.refs[`project:${k}`] && !projects.some((p) => p.was === k)));
  if (gone.size === 0) return [];
  const orders = new Set(generateWorld({ seed: state.seed, now: state.now }).orders.map((o) => o.id));
  const rows = (await allLedgerIssues()).filter((r) => r.orderId && orders.has(r.orderId) && gone.has(projectOf(r.issueKey)));
  const lost = await mapPool(rows, AT_ONCE, async (r) => {
    const item = await readItem(r.issueKey);
    return !item || (await heldDispute(item)) !== r.externalId;
  });
  return rows.filter((_, i) => lost[i]).map((r) => r.externalId);
}

/** The dispute a work item holds: by its stored record, which nobody can edit, or else by its own property. */
const heldDispute = async (item: FoundItem) => (await readStoredRecord(item.id))?.dispute.externalId ?? item.disputeId;

/** A project by id or key, as the admin sees it or, if they cannot, as the app does. */
const findAnywhere = async (idOrKey: string) => (await readProject(idOrKey, asUser())) ?? (await readProject(idOrKey, api.asApp()));

/** What the incidents page's actions stored, as far as removal needs it: the work items they made, and who accepted. */
interface MadeByActions {
  accepted?: ActedAt;
  refundsTracking?: string;
  refundsQueued?: { at?: string; trackingKey?: string | null };
  costBug?: { at?: string; key?: string };
  refundsIntent?: { at?: string; incidentKey?: string };
  costBugIntent?: { at?: string; incidentKey?: string };
}

/** The work items an incident's entries name. */
function itemsMade(made: MadeByActions): string[] {
  return [made.refundsTracking, made.refundsQueued?.trackingKey, made.costBug?.key].filter((k): k is string => typeof k === 'string');
}

/** The work items an incident's actions asked Jira for and never heard about. */
function neverAnswered(state: SeedState, id: string, key: string, made: MadeByActions): NonNullable<RemovalLog['unanswered']> {
  const sent: NonNullable<RemovalLog['unanswered']> = [];
  const { tickets, deploys, incidents } = state.projectKeys;
  if (made.refundsIntent?.at && !made.refundsTracking && !made.refundsQueued?.trackingKey) {
    sent.push({ label: refundsLabel(id), titles: [`Proactive refunds for ${key}:`], at: made.refundsIntent.at, project: tickets });
  }
  if (made.costBugIntent?.at && !made.costBug) {
    const incident = generateWorld({ seed: state.seed, now: state.now }).incidents.find((i) => state.refs[i.ref] === key);
    const deploy = incident?.causedByDeployRef ? state.refs[incident.causedByDeployRef] : undefined;
    sent.push({ label: bugLabel(id), titles: [...(deploy ? [deploy] : []), key].map((k) => `${k} has cost `), at: made.costBugIntent.at, project: deploy ? deploys : incidents });
  }
  return sent;
}

/** What was done to an incident that is deleted. */
interface GoneIncident {
  id: string;
  made: MadeByActions;
  /** Its key, when an attempt to make a work item recorded it. */
  key: string | undefined;
  /** Whether it was an incident of the demo being removed, not of one set up before it. */
  ofThisSetup: boolean;
}

/**
 * What was done to demo incidents that are already deleted: by hand, or by a removal of the version before this one,
 * which left these entries. Their entries are kept by issue id, which nothing can look up any more. An attempt to
 * make a work item names its incident. For the rest the audit log does: for each tracking work item and cost bug,
 * and, for an entry that only says who accepted the disputes, by that person and moment. An id is never used twice,
 * so when its entries were written says which setup it belongs to; the keys in them do not, and are only compared
 * with the log of the same setup. An entry whose incident still exists, or that nothing ties to a demo incident, is
 * never touched.
 */
async function actionsOnGone(incidentKeys: ReadonlySet<string>, setUpAt: string): Promise<GoneIncident[]> {
  if (incidentKeys.size === 0) return [];
  const isNow = (at: string | undefined) => !!at && Date.parse(at) >= Date.parse(setUpAt);
  const { rows } = await execSql<{ action: string; actor: string; at: unknown; detail: string }>(
    "SELECT action, actor, at, CAST(detail AS CHAR) AS detail FROM audit_log WHERE action IN ('cluster-tracking-item', 'cluster-queue-refunds', 'cluster-cost-bug', 'cluster-accept')",
  );
  const log = rows.map((r) => {
    const { incidentKey, key, trackingKey } = (JSON.parse(r.detail) ?? {}) as { incidentKey?: string; key?: string; trackingKey?: string | null };
    const at = fromSqlTime(r.at) ?? '';
    return { action: r.action, by: r.actor, at, demo: !!incidentKey && incidentKeys.has(incidentKey), items: [key, trackingKey] };
  });
  const accepts = log.filter((l) => l.action === 'cluster-accept');
  const entries = new Map<string, MadeByActions>();
  let cursor: string | undefined;
  do {
    let query = kvs.query().where('key', WhereConditions.beginsWith('cluster:')).limit(50);
    if (cursor) query = query.cursor(cursor);
    const page = await query.getMany();
    for (const { key, value } of page.results) {
      const id = key.split(':')[1] ?? '';
      entries.set(id, { ...entries.get(id), ...(value as MadeByActions | null) });
    }
    cursor = page.nextCursor;
  } while (cursor);
  const found: GoneIncident[] = [];
  for (const [id, made] of entries) {
    const items = itemsMade(made);
    const intents = [made.refundsIntent, made.costBugIntent];
    const key = intents.map((i) => i?.incidentKey).find((k) => !!k);
    const ofThisSetup = [made.accepted, made.refundsQueued, made.costBug, ...intents].some((a) => isNow(a?.at));
    const logged = () => (items.length > 0 ? log.some((l) => l.demo && isNow(l.at) === ofThisSetup && items.some((k) => l.items.includes(k))) : !!made.accepted && acceptedForDemo(made.accepted, accepts));
    const theirs = key ? incidentKeys.has(key) : logged();
    if (theirs && !(await getIssueId(id))) found.push({ id, made, key, ofThisSetup });
  }
  return found;
}

/** Actions taken on one of the demo's incident clusters. */
async function clusterEntries(incidentId: string): Promise<{ key: string; value: unknown }[]> {
  const page = await kvs.query().where('key', WhereConditions.beginsWith(`cluster:${incidentId}`)).limit(50).getMany();
  return page.results.filter((r) => r.key === `cluster:${incidentId}` || r.key.startsWith(`cluster:${incidentId}:`));
}

/**
 * The demo's disputes: the world's own, and the test disputes the setup page recorded sending. An id that merely
 * looks like a test one came from somewhere else and is not ours to delete (F-13). One sent by hand for a demo
 * order counts too, but only if its project is one setup made (D-23).
 */
async function demoDisputes(state: SeedState, log: RemovalLog): Promise<DemoDisputes> {
  const testIds = await testDisputeIds();
  const world = generateWorld({ seed: state.seed, now: state.now });
  const rows = await allLedgerIssues();
  const anywhere = new Set([
    ...testIds,
    ...worldDisputeIds(world),
    // A run from before the dispute ledger used an older generator, whose ids all began this way.
    ...(state.disputesKey ? [] : rows.filter((r) => r.externalId.startsWith('dp_demo_')).map((r) => r.externalId)),
  ]);
  const recorded = new Set([...anywhere, ...log.lostDisputes]);
  const demoOrders = new Set(world.orders.map((o) => o.id));
  const owned = new Set(log.projects.flatMap(keysOf));
  const isDemoRow = (r: (typeof rows)[number]) => recorded.has(r.externalId) || (!!r.orderId && demoOrders.has(r.orderId) && owned.has(projectOf(r.issueKey)));
  const demoRows = rows.filter(isDemoRow);
  const ids = new Set([...recorded, ...demoRows.map((r) => r.externalId)]);
  const isOld = (id: string) => !state.disputesKey && id.startsWith('dp_demo_');
  return {
    isDemo: (id) => ids.has(id) || isOld(id),
    isDemoAnywhere: (id) => anywhere.has(id) || isOld(id),
    ids: [...ids],
    testIds,
    demoRows,
    realRows: rows.filter((r) => !isDemoRow(r)),
  };
}

/**
 * Demo disputes outside the projects that will be deleted whole: in the user's own project, or wherever the
 * settings pointed when they arrived. Checked on every call, because one can still be on its way in.
 */
async function strayDisputesStep(state: SeedState, log: RemovalLog, disputes: DemoDisputes): Promise<Step | null> {
  const unproven = noRecordYet(log);
  const records = await readStoredRecords([...unproven]);
  const again = (log.alone ?? []).filter((a) => a.id !== null && unproven.has(a.id) && records.get(a.id)).map((a) => a.row);
  if (again.length > 0) {
    log.alone = log.alone!.filter((a) => !again.includes(a.row));
    log.handled = log.handled.filter((k) => !again.includes(k));
  }
  const own = new Set(log.projects.filter((p) => p.state !== 'kept').flatMap(keysOf));
  const handled = new Set(log.handled);
  const strays = new Set(disputes.demoRows.filter((r) => !own.has(projectOf(r.issueKey))).map((r) => r.issueKey));
  if (!state.disputesKey) {
    // Made before there was a ledger. The label only says where to look; the stored record is the proof.
    const { projectKey } = await getConfig();
    if (!own.has(projectKey) && (await findAnywhere(projectKey))) for (const i of (await listItems(`project = "${projectKey}" AND labels = "${DEMO_LABEL}"`)).items) strays.add(i.key);
  }
  const batch = [...strays].filter((k) => !handled.has(k)).slice(0, DELETES_PER_CALL);
  if (batch.length === 0) return null;
  const left: NonNullable<RemovalLog['alone']> = [];
  await mapPool(batch, AT_ONCE, async (row) => {
    const item = await lookUp(row);
    if (item === null) return;
    if (item === 'refused') {
      if (state.disputesKey) left.push({ row, key: row, id: null, recorded: false });
      return;
    }
    // Before it is judged, so that a record stored meanwhile has it judged again.
    const recorded = (await readStoredRecord(item.id)) !== null;
    if (await isForDemo(item, log, disputes.isDemo)) await deleteItem(item, log);
    else if (state.disputesKey && !isSomebodys(item, await heldDispute(item), log, disputes)) left.push({ row, key: item.key, id: item.id, recorded });
  });
  if (left.length > 0) log.alone = [...(log.alone ?? []), ...left];
  log.handled.push(...batch);
  for (const p of log.projects) {
    if (p.state !== 'kept' || !batch.some((k) => !left.some((l) => l.row === k) && keysOf(p).includes(projectOf(k)))) continue;
    p.state = 'todo';
    delete p.kept;
  }
  return { message: `Deleted ${plural(batch.length - left.length, 'demo dispute')}` };
}

const noRecordYet = (log: RemovalLog) => new Set((log.alone ?? []).flatMap((a) => (a.id !== null && !a.recorded ? [a.id] : [])));

/** A work item by a key it has or had, as the app sees it or, if it cannot, as the admin does. Null when neither finds it. */
async function lookUp(key: string): Promise<FoundItem | 'refused' | null> {
  let refused = false;
  for (const as of [api.asApp(), asUser()]) {
    try {
      const item = await readItem(key, as);
      if (item) return item;
    } catch (e) {
      if (!isFinal(e)) throw e;
      refused = true;
    }
  }
  return refused ? 'refused' : null;
}

/**
 * Whether the work item a recorded key leads to is known not to be the one setup made under it: that one is gone, and
 * the key leads to what was once moved away from it. A state saved before ids were kept cannot tell.
 */
const isAnother = (state: SeedState, key: string, item: FoundItem) => item.id !== (state.itemIds?.[key] ?? item.id);

/** Whether the app made it, as it makes every dispute's work item. Null when Jira would not say who the app is. */
const madeByApp = (item: FoundItem, log: RemovalLog) => (log.appAccountId === null ? null : item.creatorId === log.appAccountId);

/**
 * Whether a work item is the one made for a demo dispute. Its stored record says so, which nobody can edit. What it
 * says of itself counts only if the app made it, because anyone can write that into their own.
 */
async function isForDemo(item: FoundItem, log: RemovalLog, isDemo: (externalId: string) => boolean): Promise<boolean> {
  const held = (await readStoredRecord(item.id))?.dispute.externalId;
  if (held) return isDemo(held) && madeByApp(item, log) !== false;
  return madeByApp(item, log) === true && item.disputeId !== null && isDemo(item.disputeId);
}

/**
 * Whether the work item a key of setup or of a demo dispute leads to is somebody's own, so the recorded one is gone:
 * it holds a dispute that is not the demo's, or none and the app, which makes all of those, did not make it.
 */
const isSomebodys = (item: FoundItem, holds: string | null, log: RemovalLog, disputes: DemoDisputes) =>
  holds ? disputes.realRows.some((r) => r.externalId === holds) : madeByApp(item, log) === false;

const forDispute = (externalId: string) => `a work item for demo dispute ${externalId}`;

/**
 * Demo disputes whose work item Jira was asked for and never confirmed. A delivery still at work clears up after
 * itself (see the consumer); this is for one that died. What a search finds is the demo's only if the app made it
 * for that dispute. While nothing can be proven and one may exist, the message names the dispute.
 */
async function unansweredStep(state: SeedState, log: RemovalLog): Promise<Step> {
  const disputes = await demoDisputes(state, log);
  const batch = (await pendingDisputes()).filter((r) => r.creating && disputes.isDemo(r.externalId) && !log.handled.includes(r.externalId)).slice(0, DELETES_PER_CALL);
  if (batch.length === 0) {
    log.at = 'moved';
    return { message: 'Checked disputes that were on their way in' };
  }
  // Messages from before run ids went wherever the settings pointed.
  const where = [...new Set([state.disputesKey, ...(state.runId ? [] : [(await getConfig()).projectKey])].filter(Boolean))];
  const moved: string[] = [];
  await mapPool(batch, AT_ONCE, async ({ externalId, at }) => {
    let unsure = mayStillAppear(at, Date.now());
    try {
      // Without knowing who the app is nothing can be proven, so one that was moved is named where it is now.
      if (log.appAccountId === null) moved.push(...(await itemsNaming(externalId)).map((i) => i.key).filter((key) => !where.includes(projectOf(key))));
      const found = await findItemOf(externalId, undefined, state.startedAt);
      const item = found && (await lookUp(found.key));
      if (item && item !== 'refused' && item.disputeId === externalId && madeByApp(item, log)) {
        await deleteItem(item, log);
        return;
      }
      unsure ||= item !== null;
    } catch (e) {
      if (!isFinal(e)) throw e;
      unsure = true;
    }
    // It can only appear in a project that is there. One nobody may read may be.
    const isThere = (project: string) => findAnywhere(project).catch((e: unknown) => { if (!isFinal(e)) throw e; return true; });
    for (const project of unsure ? where : []) if (await isThere(project)) (log.mayAppear ??= []).push({ what: forDispute(externalId), project });
  });
  if (moved.length > 0) log.notes.push(`Left ${some(moved)} alone: setup cannot prove ${moved.length === 1 ? 'it is the work item made for a demo dispute' : 'they are the work items made for demo disputes'}.`);
  log.handled.push(...batch.map((r) => r.externalId));
  return { message: 'Looking for demo disputes Jira never confirmed' };
}

/** A key as it is now, if an admin has changed the key of the project it was recorded in. */
const keyNow = (log: RemovalLog, issueKey: string) => `${log.projects.find((p) => keysOf(p).includes(projectOf(issueKey)))?.key ?? projectOf(issueKey)}${issueKey.slice(issueKey.lastIndexOf('-'))}`;

/** The work items setup and the incidents page recorded making, each in a project that was setup's then. */
const keysMade = (state: SeedState, log: RemovalLog) => [...Object.values(state.refs), ...log.clusterItems, ...(log.movedWithin ?? [])].filter((k) => /-\d+$/.test(k));
/** Those, and the demo's disputes. */
const recordedKeys = (state: SeedState, log: RemovalLog, disputes: DemoDisputes) => [...new Set([...keysMade(state, log), ...disputes.demoRows.map((r) => r.issueKey)])];

/** What tells a demo work item, by what it is. The keys that also do are only good inside a project setup made. */
function demoItems(state: SeedState, log: RemovalLog, disputes: DemoDisputes): DemoItems {
  const world = generateWorld({ seed: state.seed, now: state.now });
  return {
    recorded: new Set(),
    real: new Set(),
    titles: new Set([...world.deploys.map((d) => d.title), ...world.incidents.map((i) => i.title), ...world.tickets.map((t) => t.summary)]),
    isDemoDispute: disputes.isDemo,
    appAccountId: log.appAccountId,
    unanswered: log.unanswered ?? [],
  };
}

/**
 * Demo work items someone moved to another project, before the project they came from goes and takes the record of
 * them with it. Jira answers an old key with the work item's new one. It is deleted there if what it is proves it
 * the demo's, and otherwise named. A dispute that was the demo's only for being in its project is not any more: it
 * stays, and its ledger row follows it.
 */
async function movedStep(state: SeedState, log: RemovalLog): Promise<Step> {
  const disputes = await demoDisputes(state, log);
  const made = new Set([...state.createdProjects, ...log.projects.flatMap(keysOf)]);
  const done = new Set([...log.handled, ...(log.lookedFor ?? [])]);
  const keys = recordedKeys(state, log, disputes).filter((k) => made.has(projectOf(k)) && !done.has(k));
  // All at once first: nearly every one is still where it was made.
  const found = await fetchIssues(keys.map((k) => keyNow(log, k))).catch((e: unknown) => {
    if (!isFinal(e)) throw e;
    return new Map<string, unknown>();
  });
  const batch = keys.filter((k) => !found.has(keyNow(log, k))).slice(0, DELETES_PER_CALL);
  if (batch.length === 0) {
    log.at = 'projects';
    return { message: 'Checked where the demo work items are' };
  }
  const demo = { ...demoItems(state, log, disputes), isDemoDispute: disputes.isDemoAnywhere };
  const left: string[] = [];
  const unseen: string[] = [];
  let deleted = 0;
  await mapPool(batch, AT_ONCE, async (key) => {
    const item = await lookUp(key);
    if (item === null) return;
    const holds = item === 'refused' ? null : await heldDispute(item);
    // The one recorded is gone, and its key leads to somebody's own. What the incidents page made was made as the
    // person who pressed the button, so there the creator says nothing.
    const isGone = (i: FoundItem) => (state.itemIds?.[key] ? isAnother(state, key, i) : !(holds === null && log.clusterItems.includes(key)) && isSomebodys(i, holds, log, disputes));
    if (item !== 'refused' && isGone(item)) return;
    if (item !== 'refused' && log.projects.some((p) => p.key === projectOf(item.key))) {
      // The next part deals with it there, and needs to be told when its title no longer shows that it is the demo's.
      const { labels } = item;
      const isMade = state.itemIds?.[key] === item.id || (holds ? await isForDemo(item, log, disputes.isDemo) : isDemoItem(item, demo)) || log.incidentIds.some((id) => labels.includes(refundsLabel(id)) || labels.includes(bugLabel(id)));
      if (isMade) log.movedWithin = [...new Set([...(log.movedWithin ?? []), item.key])];
      return;
    }
    const row = disputes.demoRows.find((r) => r.issueKey === key && r.externalId === holds);
    if (item !== 'refused' && row && !disputes.isDemoAnywhere(row.externalId)) {
      await advanceClaim(row.externalId, key, item.key);
      return;
    }
    log.handled.push(key, keyNow(log, key));
    if (item === 'refused') {
      unseen.push(key);
      return;
    }
    const held = (await readStoredRecord(item.id))?.dispute.externalId;
    if (held ? disputes.isDemoAnywhere(held) && madeByApp(item, log) !== false : isDemoItem(item, demo)) {
      await deleteItem(item, log);
      deleted += 1;
    } else left.push(item.key);
  });
  log.lookedFor = [...(log.lookedFor ?? []), ...batch];
  if (left.length > 0) {
    const one = left.length === 1;
    log.notes.push(`Left ${left.join(', ')} alone: ${one ? 'it was' : 'they were'} moved out of a demo project, and setup cannot prove ${one ? 'it is' : 'they are'} still the demo's. If you do not need ${one ? 'it, delete it' : 'them, delete them'} in Jira.`);
  }
  if (unseen.length > 0) log.notes.push(`Jira would not show Exhibita what became of ${unseen.join(', ')}, which setup made. Delete ${unseen.length === 1 ? 'it' : 'them'} by hand if still there.`);
  return { message: deleted > 0 ? `Deleted ${plural(deleted, 'demo work item')} moved to another project` : 'Looking for demo work items that were moved' };
}

/**
 * What a project holds, as the app and the admin see it together: Jira leaves out, without a word, what an account
 * may not see. `refused` when one of them may not list it at all; the other's list then has to do.
 */
async function listAsBoth(projectId: string): Promise<{ items: FoundItem[]; complete: boolean; refused: boolean }> {
  const lists = await Promise.all(
    [asUser(), api.asApp()].map((as) =>
      listItems(`project = ${projectId}`, as).catch(nullIfFinal),
    ),
  );
  const seen = lists.filter((l) => l !== null);
  return { items: seenByEither(seen[0]?.items ?? [], seen[1]?.items ?? []), complete: seen.length > 0 && seen.every((l) => l.complete), refused: seen.length < lists.length };
}

/**
 * What a project holds that a search does not list: archived work items, which Jira still shows by their number. Jira
 * numbers them from 1 and never uses a number twice, so every number the search did not list is read, as both
 * accounts, up to the highest one known and on until a long stretch leads to nothing. Read after the search, so one
 * archived in between is found. `complete` is false when there are too many to read in one call.
 */
async function readUnlisted(projectKey: string, listed: readonly string[], known: Iterable<string>): Promise<{ items: FoundItem[]; complete: boolean; refused: boolean }> {
  const seen = new Set(listed.map(numberOf));
  const highest = [...seen, ...[...known].map(numberOf)].reduce((a, b) => Math.max(a, b), 0);
  const items: FoundItem[] = [];
  let left = MOST_NUMBERS;
  for (let from = 1, to = highest + UNUSED_IN_A_ROW; ; from = to + 1, to += UNUSED_IN_A_ROW) {
    const keys: string[] = [];
    let n = from;
    for (; n <= to && keys.length < left; n++) if (!seen.has(n)) keys.push(`${projectKey}-${n}`);
    left -= keys.length;
    const [admin, app] = await Promise.all([asUser(), api.asApp()].map((as) => readItems(keys, as).catch(nullIfFinal)));
    const found = seenByEither(admin ?? [], app ?? []);
    // One that was moved away answers too. It is not here, but it shows that the numbers went this far.
    items.push(...found.filter((i) => projectOf(i.key) === projectKey));
    const refused = !admin || !app;
    if (refused || n <= to || found.length === 0) return { items, complete: n > to, refused };
  }
}

/**
 * Delete one demo work item, by id. Never with its subtasks: those are people's, and Jira refuses instead. The app is
 * asked when the admin is not allowed to, or cannot see it. A final refusal is noted and passed over.
 */
async function deleteItem({ id, key }: Pick<FoundItem, 'id' | 'key'>, log: RemovalLog): Promise<void> {
  const asked = async (as: Parameters<typeof deleteIssue>[1]) => {
    try {
      await deleteIssue(id, as);
      return true;
    } catch (e) {
      if (isFinal(e)) return false;
      throw e;
    }
  };
  const gone = (await asked(asUser())) && (await getIssueId(id)) === null;
  if (!gone && !(await asked(api.asApp()))) log.stuck.push(key);
}

/**
 * Whether a work item in a project setup made is that of a demo dispute the ledger has under its key. A row can be
 * older than the project: one made again under its key gives the same numbers to other work items. One that holds no
 * dispute any more must be known to be the app's: when Jira will not say who the app is, it counts as somebody's own.
 */
async function holdsDemoDispute(item: FoundItem, log: RemovalLog, disputes: DemoDisputes): Promise<boolean> {
  if (await isForDemo(item, log, disputes.isDemo)) return true;
  return madeByApp(item, log) === true && (await heldDispute(item)) === null && !disputes.realRows.some((r) => r.issueKey === item.key);
}

/** What a kept project holds besides the demo. One nobody may read has only its key, and counts as a dispute. */
async function whatKeepsIt(items: readonly (FoundItem | { key: string })[], real: ReadonlyMap<string, { externalId: string }>, demo: DemoItems): Promise<Keeps> {
  const records = await readStoredRecords(items.flatMap((i) => ('id' in i ? [i.id] : [])));
  const keeps: Keeps = { disputes: 0, recorded: 0, unrecorded: [], others: [], unclear: [] };
  for (const i of items) {
    const record = 'id' in i ? (records.get(i.id) ?? null) : null;
    const kind = 'id' in i ? keptAs(i, record?.dispute.externalId ?? null, real.get(i.key)?.externalId ?? null, demo) : 'dispute';
    if (kind === 'work item') keeps.others.push(i.key);
    else if (kind === 'unclear') keeps.unclear.push(i.key);
    else {
      keeps.disputes += 1;
      if (record) keeps.recorded += 1;
      else if ('id' in i) keeps.unrecorded.push({ id: i.id, key: i.key });
    }
  }
  return keeps;
}

/** One project: deleted whole when it holds only the demo, otherwise emptied of the demo and kept. */
async function projectStep(state: SeedState, log: RemovalLog): Promise<Step> {
  const p = log.projects.find((x) => x.state === 'todo');
  if (!p) {
    log.at = 'records';
    return { message: 'Finished with the demo projects' };
  }
  const name = nameOf(p, state);
  if (!(await findAnywhere(p.id))) {
    p.state = 'removed';
    return { message: `Removed ${name}` };
  }

  // Read now, not at the start: a real dispute can arrive, or someone can add a work item, at any moment.
  const disputes = await demoDisputes(state, log);
  const here = (issueKey: string) => keysOf(p).includes(projectOf(issueKey));
  const real = new Map(disputes.realRows.filter((r) => here(r.issueKey)).map((r) => [keyNow(log, r.issueKey), r]));
  const recorded = new Set(recordedKeys(state, log, disputes).filter(here).map((k) => keyNow(log, k)));
  const listed = await listAsBoth(p.id);
  // One whose search was cut short stays anyway.
  const unlistedNumbers = listed.complete ? await readUnlisted(p.key, listed.items.map((i) => i.key), [...recorded, ...real.keys()]) : null;
  if (unlistedNumbers) listed.items = seenByEither(listed.items, unlistedNumbers.items);
  // Known only from the ledger, so what is there now is checked. What a work item the app made says it holds will do,
  // unless the ledger has a dispute that is not the demo's under the same key.
  const made = new Set(keysMade(state, log).map((k) => keyNow(log, k)));
  const unsure = (i: FoundItem) => recorded.has(i.key) && !made.has(i.key) && (real.has(i.key) || madeByApp(i, log) !== true || i.disputeId === null || !disputes.isDemo(i.disputeId));
  await mapPool(listed.items.filter(unsure), AT_ONCE, async (i) => {
    if (!(await holdsDemoDispute(i, log, disputes))) recorded.delete(i.key);
  });
  const demo: DemoItems = { ...demoItems(state, log, disputes), recorded, real: new Set(real.keys()) };
  const others = listed.items.filter((i) => !isDemoItem(i, demo));
  // The search can be a moment behind, so a real dispute only the ledger knows is looked up.
  const listedKeys = new Set(listed.items.map((i) => i.key));
  const unlisted = await mapPool([...real].filter(([k]) => !listedKeys.has(k)), AT_ONCE, async ([, row]) => {
    const item = await lookUp(row.issueKey);
    // Nobody may read it, so it may be here.
    if (item === 'refused') return { key: row.issueKey };
    if (!item || projectOf(item.key) === p.key) return item;
    // Moved out: its ledger row follows it, so it is still found when this project is gone.
    if ((await heldDispute(item)) === row.externalId) await advanceClaim(row.externalId, row.issueKey, item.key);
    return null;
  });
  const keepIt = [...others, ...unlisted.filter((i) => i !== null)];

  if (keepIt.length === 0 && listed.complete && !p.refused) {
    const refused = listed.refused || unlistedNumbers?.refused;
    const hides = refused ? null : await canHideItems(p.id);
    const trash = refused
      ? 'Jira would not show what it holds to both you and Exhibita'
      : hides === null
        ? 'Jira would not say whether it can hold work items hidden from both you and Exhibita'
        : hides
          ? 'it has an issue security scheme, which can hide work items from both you and Exhibita'
          : unlistedNumbers?.complete
            ? undefined
            : 'so many of its work item numbers are unused that Exhibita could not check each of them for an archived work item';
    if (trash !== p.trash) {
      if (trash) p.trash = trash;
      else delete p.trash;
      await kvs.set(LOG_KEY, log);
    }
    // What was read went by its key, so it must still have it. The next call reads it again under the new one.
    const now = await findAnywhere(p.id);
    if (now && now.key !== p.key) return { message: `Checking ${name} again` };
    try {
      await deleteProject(p.id, trash ? 'trash' : 'nothing', asUser());
      p.state = 'removed';
      return { message: `Removed ${name}` };
    } catch (e) {
      if (!isFinal(e)) throw e;
      // Jira answers 404 both for a project that is gone and for one this account may not delete.
      if (e.status === 404 && !(await findAnywhere(p.id))) {
        p.state = 'removed';
        return { message: `Removed ${name}` };
      }
      p.refused = true;
    }
  }

  const handled = new Set(log.handled);
  const demoKeys = [...new Set([...recorded, ...listed.items.filter((i) => isDemoItem(i, demo)).map((i) => i.key)])].filter((k) => !handled.has(k));
  // Found, and deleted below, so there is nothing left to say about it. One that cannot be proven the demo's stays named.
  log.unanswered = log.unanswered?.filter((sent) => !listed.items.some((i) => answers(i, sent)));
  log.mayAppear = log.mayAppear?.filter((m) => !listed.items.some((i) => i.disputeId !== null && m.what === forDispute(i.disputeId) && isDemoItem(i, demo)));
  if (demoKeys.length > 0) {
    const batch = demoKeys.slice(0, DELETES_PER_CALL);
    await mapPool(batch, AT_ONCE, async (key) => {
      const item = await lookUp(key);
      if (item === 'refused') log.stuck.push(key);
      // Gone already, or moved away, or the key leads to something else now: what it leads to is not ours to delete.
      else if (item?.key === key && (made.has(key) || listed.items.some((i) => i.id === item.id) || (await holdsDemoDispute(item, log, disputes)))) await deleteItem(item, log);
    });
    log.handled.push(...batch);
    return { message: `Deleted ${plural(batch.length, 'demo work item')} from ${name}` };
  }
  p.state = 'kept';
  for (const sent of log.unanswered ?? []) {
    if (sent.project === p.was && mayStillAppear(Date.parse(sent.at), Date.now())) (log.mayAppear ??= []).push({ what: `a work item called "${sent.titles[0]!.replace(/:?\s*$/, '')}"`, project: p.key });
  }
  p.kept = keepIt.length > 0 ? await whatKeepsIt(keepIt, real, demo) : p.refused ? 'Jira would not delete it.' : 'Jira would not show what else it holds.';
  return { message: `Kept ${name}` };
}

/**
 * Stored records live in app storage, not in Jira, so they are swept page by page by dispute id. Each demo
 * record takes its progress entry and its defense pack with it; the pack's pages are noted for the next part
 * and saved before the entry that names them goes.
 */
async function recordsStep(state: SeedState, log: RemovalLog): Promise<Step> {
  const disputes = await demoDisputes(state, log);
  let query = kvs.query().where('key', WhereConditions.beginsWith('record:')).limit(DELETES_PER_CALL);
  if (log.cursor) query = query.cursor(log.cursor);
  const page = await query.getMany<DisputeRecord>();
  const unproven = noRecordYet(log);
  const mine = page.results.filter((r) => disputes.isDemo(r.value?.dispute?.externalId) && !unproven.has(r.key.slice('record:'.length)));
  const packs = await Promise.all(mine.map((r) => packsOnRecord(r.key.slice('record:'.length))));
  const found = packs.flatMap((p) => p.pages).filter((id) => id && !log.pages.includes(id));
  const sent = packs.flatMap((p) => (p.sent ? [p.sent.title] : [])).filter((title) => !log.sentPacks?.includes(title));
  if (found.length + sent.length > 0) {
    log.pages.push(...found);
    log.sentPacks = [...(log.sentPacks ?? []), ...sent];
    await kvs.set(LOG_KEY, log);
  }
  // In parallel within the page: deletes one after another can outlast one request.
  await Promise.all(
    mine.flatMap((r) => {
      const id = r.key.slice('record:'.length);
      return [forgetProgress(id), forgetPack(id), kvs.delete(intakeKey(r.value.dispute.externalId))];
    }),
  );
  // The record last: it is what finds the others, should this call stop here.
  await Promise.all(mine.map((r) => kvs.delete(r.key)));
  // Again, for a collection that started between the two: it looks for this, finds it gone and clears up after itself.
  await Promise.all(mine.map((r) => kvs.delete(progressKey(r.key.slice('record:'.length)))));
  if (page.nextCursor) {
    log.cursor = page.nextCursor;
    return { message: 'Removing stored demo records' };
  }
  // Intake markers, so the same demo disputes can be taken in again later.
  await Promise.all(disputes.ids.map((id) => kvs.delete(intakeKey(id))));
  for (const id of log.incidentIds) await Promise.all((await clusterEntries(id)).map((r) => kvs.delete(r.key)));
  delete log.cursor;
  log.at = 'leftovers';
  return { message: 'Removed stored demo records' };
}

/**
 * Progress entries and packs whose record and work item are both gone: nothing else will ever clear them. One
 * page per call, because a site can hold thousands of entries for real disputes.
 */
async function leftoversStep(log: RemovalLog): Promise<Step> {
  const prefix = LEFTOVERS[log.sweeping];
  if (!prefix) {
    log.at = 'pages';
    return { message: 'Finished with leftover entries' };
  }
  let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(DELETES_PER_CALL);
  if (log.cursor) query = query.cursor(log.cursor);
  const page = await query.getMany();
  await mapPool(page.results, AT_ONCE, async (r) => {
    // Pack entries are named the same way: pack:<issue>, and pack:<issue>:sent while one is being made.
    const id = issueOfProgressKey(r.key);
    if ((await readStoredRecord(id)) || (await getIssueId(id))) return;
    await kvs.delete(r.key);
  });
  if (page.nextCursor) log.cursor = page.nextCursor;
  else {
    delete log.cursor;
    log.sweeping += 1;
  }
  return { message: 'Removing leftover demo entries' };
}

/** The space, deleted whole when it holds only the demo, and otherwise the demo's pages one by one. */
async function pagesStep(state: SeedState, log: RemovalLog): Promise<Step> {
  try {
    if (log.space === undefined) {
      log.space = await resolveSpace(state, log);
      return { message: 'Checked the demo pages' };
    }
    if (log.space?.state === 'todo') return await spaceStep(state, log, log.space);
  } catch (e) {
    // The app may have been taken out of Confluence, or this admin may have no access to it. Asking again would
    // never end, and nothing here has been deleted yet, so say so and finish the rest.
    if (!isFinal(e)) throw e;
    log.notes.push(`Could not look in the space ${usedSpaceKey(state)} (Confluence answered HTTP ${e.status}), so nothing in it was removed. If what setup made there still exists, delete it in Confluence.`);
    log.at = 'rows';
    return { message: 'Could not look at the demo pages' };
  }

  const title = log.space?.state === 'removed' ? undefined : log.sentPacks?.[0];
  if (title !== undefined) {
    await findSentPack(title, log);
    log.sentPacks!.shift();
    return { message: 'Looking for a defense pack page' };
  }
  const left = log.space?.state === 'removed' ? (log.elsewhere ?? []) : log.pages;
  const batch = left.filter((id) => !log.pagesHandled.includes(id)).slice(0, DELETES_PER_CALL);
  if (batch.length > 0) {
    await mapPool(batch, AT_ONCE, async (id) => {
      try {
        await deletePage(id, asUser());
      } catch (e) {
        if (!isFinal(e)) throw e;
        const name = await nameIfThere(id);
        if (name !== null) log.byHand.push(name);
      }
    });
    log.pagesHandled.push(...batch);
    return { message: 'Removing the demo pages' };
  }
  log.at = 'rows';
  return { message: 'Finished with the demo pages' };
}

/**
 * Look for a pack page whose create was never answered, by the title it was sent under, in the one space packs
 * go in. It is the demo's only if its text says which work item it is about, as for any pack (see sortPages).
 */
async function findSentPack(title: string, log: RemovalLog): Promise<void> {
  const key = packTitleKey(title);
  if (!key) return;
  let refused = false;
  for (const as of [asUser(), api.asApp()]) {
    try {
      const space = await findSpace(DEMO_SPACE.key, as);
      const page = space && (await findPage(space.id, title, as));
      if (!page) continue;
      if (page.body?.storage?.value?.includes(packIntegrityNote(key)) && !log.pages.includes(page.id)) log.pages.push(page.id);
      return;
    } catch (e) {
      if (!isFinal(e)) throw e;
      refused = true;
    }
  }
  if (refused) log.notes.push(`A defense pack page called "${title}" may still be in the space ${DEMO_SPACE.key}, where Confluence would not let Exhibita look. If it is there, delete it by hand.`);
}

/**
 * What to call a page that could not be deleted, or null when it is gone. One only the app can see, or that
 * nobody may read, goes by its id: its title is not this admin's to see.
 */
async function nameIfThere(id: string): Promise<string | null> {
  let refused = false;
  for (const who of ['admin', 'app'] as const) {
    try {
      const page = await getPage(id, who === 'admin' ? asUser() : api.asApp());
      if (page?.status === 'trashed') return null;
      if (page) return who === 'admin' ? page.title : `page ${id}`;
    } catch (e) {
      if (!isFinal(e)) throw e;
      refused = true;
    }
  }
  return refused ? `page ${id}` : null;
}

const usedSpaceKey = (state: SeedState) => state.createdSpace ?? state.pendingSpace ?? DEMO_SPACE.key;

/** A space as the admin sees it or, if they cannot, as the app does. */
const findSpaceAnywhere = async (key: string) => (await findSpace(key, asUser())) ?? (await findSpace(key, api.asApp()));

/** Note the pages setup made, and find the space if it is setup's own. */
async function resolveSpace(state: SeedState, log: RemovalLog): Promise<RemovalLog['space']> {
  const world = generateWorld({ seed: state.seed, now: state.now });
  const used = [...world.policies.map((p) => state.refs[p.ref]), ...(state.replacedPages ?? [])].filter((id): id is string => !!id);
  const created = state.createdPages ?? [];
  // The released version used a page that was already there if its title fitted, and did not say so. In a space setup
  // made there was none.
  const policyPages = state.createdSpace ? [...created, ...used] : created;
  log.pages = [...new Set([...log.pages, ...policyPages])];
  const unproven = (await mapPool(used.filter((id) => !policyPages.includes(id)), AT_ONCE, nameIfThere)).filter((name) => name !== null);
  if (unproven.length > 0) log.notes.push(`These pages were used as demo policies but may have been there before setup, so check them before you delete any: ${unproven.map((t) => `"${t}"`).join(', ')}.`);
  if (!state.createdSpace && !state.pendingSpace && !state.pendingPage) return null;

  const found = await findSpaceAnywhere(usedSpaceKey(state));
  if (!found) {
    if (state.createdSpace) log.notes.push(`Could not find the space ${state.createdSpace}: it is gone, or this account cannot see it. If it still exists, delete it in Confluence.`);
    return null;
  }
  if (state.pendingPage) {
    const page = await findPage(found.id, state.pendingPage, asUser());
    if (page && madePage(state, page)) log.pages = [...new Set([...log.pages, page.id])];
    else if (page && !log.pages.includes(page.id)) log.notes.push(`Left the page "${page.title}" alone: setup cannot prove it made it.`);
  }
  if (!state.createdSpace && !state.pendingSpace) return null;
  if (madeSpace(state, found) || (state.createdSpace && (await isRecordedSpace(state, found, policyPages)))) return { id: found.id, key: found.key, state: 'todo' };
  log.notes.push(`Left the space ${found.key} alone: ${state.createdSpaceId ? 'it is not the one setup made' : 'setup cannot prove it made it'}.`);
  return null;
}

/** The id setup saved, or, for a demo set up before it was saved, one of the policy pages setup made being in it. */
async function isRecordedSpace(state: SeedState, space: SpaceInfo, policyPages: readonly string[]): Promise<boolean> {
  if (state.createdSpaceId) return state.createdSpaceId === space.id;
  for (const id of policyPages) {
    if ((await getPage(id, asUser()))?.spaceId === space.id) return true;
  }
  return false;
}

interface Titled {
  id: string;
  title: string;
}

/**
 * Sort the pages no stored record accounts for. A defense pack says which work item it is about, in its title
 * and its text, so one for a demo dispute is the demo's even when its record is gone: the version before this
 * one remembered only the latest pack of a dispute. `unmatched` names a work item that no dispute is recorded for.
 */
async function sortPages(state: SeedState, log: RemovalLog, pages: readonly Titled[]): Promise<{ demo: Titled[]; unmatched: Titled[]; others: Titled[] }> {
  const disputes = await demoDisputes(state, log);
  const demoKeys = new Set(disputes.demoRows.map((r) => r.issueKey));
  const realKeys = new Set(disputes.realRows.map((r) => r.issueKey));
  const emptied = new Set(log.projects.filter((p) => p.state === 'removed').flatMap(keysOf));
  const kinds = await mapPool(pages, AT_ONCE, async (page) => {
    const key = packTitleKey(page.title);
    // Its title was kept when it was sent for a demo dispute, and has the second in it, so no other page has it.
    const wasSent = log.sentPacks?.includes(page.title) === true;
    if (!key || (realKeys.has(key) && !wasSent) || !(await readPageBody(page.id, asUser()))?.includes(packIntegrityNote(key))) return 'other';
    if (wasSent) return 'demo';
    if (!demoKeys.has(key) && !emptied.has(projectOf(key))) return 'unmatched';
    // The demo's work items are gone by now. A dispute that was moved out kept the page with its old key in it. A
    // work item that holds no dispute never had a pack, so the page is not about that one.
    const item = await lookUp(key);
    if (item === 'refused') return 'other';
    const holds = item && (await heldDispute(item));
    return !holds || disputes.isDemo(holds) ? 'demo' : 'other';
  });
  const of = (kind: (typeof kinds)[number]) => pages.filter((_, i) => kinds[i] === kind);
  return { demo: of('demo'), unmatched: of('unmatched'), others: of('other') };
}

/**
 * What a space holds, as the admin and the app see it together: Confluence leaves out, without a word, the pages an
 * account may not open. One only the app sees goes by its id, as its title is not this admin's to see. The app may
 * be refused the listing, and then only what the admin sees was checked; a refusal to the admin is thrown.
 */
async function spaceAsBoth(spaceId: string): Promise<{ pages: Titled[]; posts: Titled[]; complete: boolean; adminOnly: boolean }> {
  const both = async (kind: 'pages' | 'blogposts', one: string) => {
    const [admin, app] = await Promise.all([
      listSpaceContent(spaceId, kind, asUser()),
      listSpaceContent(spaceId, kind, api.asApp()).catch((e: unknown) => {
        if (!isFinal(e)) throw e;
        return null;
      }),
    ]);
    return { items: seenByEither(admin.items, (app?.items ?? []).map(({ id }) => ({ id, title: `${one} ${id}` }))), complete: admin.complete && app?.complete !== false, adminOnly: app === null };
  };
  const [pages, posts] = await Promise.all([both('pages', 'page'), both('blogposts', 'blog post')]);
  return { pages: pages.items, posts: posts.items, complete: pages.complete && posts.complete, adminOnly: pages.adminOnly || posts.adminOnly };
}

/**
 * The home page Confluence made with the space, or null when nothing proves there is one: someone can have made
 * their own page the home page. It is the one the create answered with or, if that is not on record, the home page
 * of now while nobody has written to it.
 */
async function madeHomePage(state: SeedState, space: SpaceInfo): Promise<string | null> {
  if (state.createdHomepageId && state.createdSpaceId === space.id) return state.createdHomepageId;
  const home = space.homepageId ? await getPage(space.homepageId, asUser()) : null;
  return home && isUntouchedHome(space.createdAt, home.version.createdAt) ? home.id : null;
}

async function spaceStep(state: SeedState, log: RemovalLog, space: NonNullable<RemovalLog['space']>): Promise<Step> {
  // Deleting goes by key, so make sure the key still names the space that was checked.
  const now = await findSpaceAnywhere(space.key);
  if (now?.id !== space.id) {
    space.state = 'removed';
    return { message: `Removed the space ${space.key}` };
  }
  const keep = (why: string) => {
    space.state = 'kept';
    log.notes.push(`Kept the space ${space.key} because ${why}.`);
    return { message: `Kept the space ${space.key}` };
  };
  let held: Awaited<ReturnType<typeof spaceAsBoth>>;
  let pages: Awaited<ReturnType<typeof sortPages>>;
  try {
    held = await spaceAsBoth(space.id);
    if (!held.complete) return keep('it holds more pages than Exhibita could check');
    const home = await madeHomePage(state, now);
    pages = await sortPages(state, log, held.pages.filter((p) => !log.pages.includes(p.id) && p.id !== home));
  } catch (e) {
    if (!isFinal(e)) throw e;
    return keep('Confluence would not show what else it holds');
  }
  const { posts } = held;
  log.pages.push(...pages.demo.map((p) => p.id));
  const others = [...pages.others, ...posts];
  const named = (list: readonly Titled[]) => `(${some(list.map((p) => `"${p.title}"`))})`;
  const counts = [...(pages.others.length ? [plural(pages.others.length, 'page')] : []), ...(posts.length ? [plural(posts.length, 'blog post')] : [])].join(' and ');
  const holds = [
    ...(others.length ? [`${counts} that ${others.length === 1 ? 'is' : 'are'} not part of the demo ${named(others)}`] : []),
    ...(pages.unmatched.length ? [`${plural(pages.unmatched.length, 'defense pack')} that setup cannot match to a dispute ${named(pages.unmatched)}`] : []),
  ];
  if (holds.length > 0) return keep(`it holds ${holds.join(', and ')}`);
  // What is true only before the delete is saved before it, because its answer can be lost.
  const inIt = new Set(held.pages.map((p) => p.id));
  log.elsewhere = log.pages.filter((id) => !inIt.has(id));
  if (held.adminOnly) space.adminOnly = true;
  else delete space.adminOnly;
  if (log.elsewhere.length > 0 || space.adminOnly) await kvs.set(LOG_KEY, log);
  try {
    await deleteSpace(space.key, asUser());
  } catch (e) {
    if (!isFinal(e)) throw e;
    // Confluence answers 404 both for a space that is gone and for one this account may not delete.
    if (e.status !== 404 || (await findSpaceAnywhere(space.key))?.id === space.id) return keep('Confluence would not let this account delete it');
  }
  space.state = 'removed';
  return { message: `Removed the space ${space.key}` };
}

/** The demo's own SQL rows, by id, and then the state itself. */
async function finish(state: SeedState, log: RemovalLog, disputes: DemoDisputes): Promise<RemoveProgress> {
  const world = generateWorld({ seed: state.seed, now: state.now });
  await deleteDemoRows({
    customers: world.customers.map((c) => c.id),
    products: world.products.map((p) => p.sku),
    orders: world.orders.map((o) => o.id),
    charges: world.charges.map((c) => c.id),
    refunds: world.refunds.map((r) => r.id),
    outcomes: world.outcomes.map((o) => o.disputeId),
    disputes: disputes.ids,
  });
  // Tables from before the dispute ledger held only demo rows, with ids this generator does not know.
  if (!state.disputesKey) await clearLegacyDemoTables();
  await forgetTestDisputes(disputes.testIds);
  await releaseActionsWithPrefix(TEST_ORDER_CLAIM);
  // The sources go back to what the site had before setup, or are cleared if it had none.
  if (state.previousSources) await saveSources(state.previousSources);
  else await clearSources();
  for (const key of OLD_CURSOR_KEYS) await kvs.delete(key);
  // The message is kept before the state goes: the answer that carries it can be lost, and nothing else names
  // what was kept or must be deleted by hand.
  const { projectKey } = await getConfig();
  const gone = (await projectExists(projectKey)) === false;
  const waiting = gone ? (await pendingDisputes()).map((d) => d.externalId).filter((id) => !disputes.isDemo(id)) : [];
  const message = [
    await closingMessage(state, log),
    ...(gone ? [`When this finished, there was no project ${projectKey} that Exhibita could find, and the settings name it for disputes. New disputes are refused until you create or choose a disputes project on the setup page.`] : []),
    ...(waiting.length ? [`Exhibita had already accepted ${waiting.join(', ')}, and has no work item for ${waiting.length === 1 ? 'it' : 'them'} yet. It tries for 24 hours after a dispute arrived, so create or choose the project soon. After that, send ${waiting.length === 1 ? 'it' : 'them'} again from the processor.`] : []),
  ].join(' ');
  await kvs.set(RESULT_KEY, message);
  // The state first: if it cannot be cleared, the next call repeats this with the whole log, which holds the
  // closing message. A log left behind belongs to a finished run, so no later removal reads it.
  await clearSeedState();
  await kvs.delete(LOG_KEY).catch(() => undefined);
  return { status: 'done', message };
}

/** The closing message of the last removal that finished, or null. Only true of the site while no demo is set up. */
export const lastRemoval = async (): Promise<string | null> => (await kvs.get<string>(RESULT_KEY)) ?? null;

/** Why each project was kept, as it is now: a dispute that had no record then can have got one since. */
async function keptProjects(state: SeedState, log: RemovalLog): Promise<string[]> {
  const kept = log.projects.flatMap((p) => (p.state === 'kept' && p.kept !== undefined ? [{ name: nameOf(p, state), why: p.kept }] : []));
  const ids = kept.flatMap(({ why }) => (typeof why === 'string' ? [] : why.unrecorded.map((d) => d.id)));
  const records = await readStoredRecords(ids);
  const none = new Set(ids.filter((id) => !records.get(id)));
  return kept.map(({ name, why }) => `Kept ${name} because ${typeof why === 'string' ? why : keepsInWords(why, none)}`);
}

async function closingMessage(state: SeedState, log: RemovalLog): Promise<string> {
  const gone = log.projects.filter((p) => p.state === 'removed');
  const removed = [...gone.map((p) => p.key), ...(log.space?.state === 'removed' ? [`space ${log.space.key}`] : [])];
  const alone = (log.alone ?? []).map((a) => a.key);
  const stuck = [...new Set(log.stuck.map((k) => keyNow(log, k)))];
  const mayAppear = (log.mayAppear ?? []).filter((m) => !gone.some((p) => keysOf(p).includes(m.project)));
  return [
    removed.length ? `Removed ${removed.join(', ')} and the demo records.` : 'Removed the demo records.',
    ...gone.filter((p) => p.trash).map((p) => `Project ${p.key} is in the Jira trash, because ${p.trash}. Restore it there if it held anything of yours, or delete it there to free its key and name.`),
    ...(log.space?.state === 'removed' && log.space.adminOnly ? [`Confluence would not show Exhibita's own account what the space ${log.space.key} held, so only what you can open in it was checked.`] : []),
    ...(await keptProjects(state, log)),
    ...(alone.length ? [`Left ${some(alone)} alone: setup cannot prove ${alone.length === 1 ? 'it is the work item made for a demo dispute' : 'they are the work items made for demo disputes'}.`] : []),
    ...new Set(log.notes),
    ...new Set(mayAppear.map((m) => `Jira may still have made ${m.what}. If it appears in project ${m.project}, delete it.`)),
    ...(stuck.length ? [`Could not delete ${stuck.join(', ')}. Delete ${stuck.length === 1 ? 'it' : 'them'} in Jira, with any subtasks people added.`] : []),
    ...(log.byHand.length ? [`Delete ${log.byHand.length === 1 ? 'this page' : 'these pages'} by hand, because Confluence did not let the app do it: ${log.byHand.map((t) => `"${t}"`).join(', ')}.`] : []),
  ].join(' ');
}
