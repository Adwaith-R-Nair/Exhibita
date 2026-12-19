// Reads a dispute's evidence sources from Forge SQL, Jira and Confluence into a CollectInput, which the
// pure collectors (src/core/collect) turn into evidence. Must produce exactly what the reference
// observer (src/core/demo/observe.ts) produces from the generated world.
//
// Causes come only from explicit records: impact rows in SQL and "Causes" links in Jira (invariant 7).

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { adfToMarkedText, adfToText } from '../core/sources/adf';
import { foundTicketMessages, namesOrder, stripMessageHeader, withLaterReplies, type TicketComment } from '../core/sources/ticket-text';
import type { StoredImpact, TicketRow } from '../core/sources/codec';
import {
  COLLECT_SOURCES,
  type ChargeRow,
  type CollectInput,
  type CollectSource,
  type IncidentEffect,
  type ObservedIncident,
  type ObservedMessage,
  type ObservedRefund,
  type ObservedTicket,
  type OrderRow,
  type PriorOrder,
  type ProductRow,
} from '../core/sources/types';
import { isWonStatus } from '../core/setup/workflow';
import type { Dispute } from '../core/types';
import { chunks, mapPool } from '../core/pool';
import { isTemporary } from '../core/setup/ownership';
import { inUtc } from '../core/utc';
import { readPolicyVersions } from './confluence';
import { isItemOf } from './dispute-item';
import { getIssue, JiraError } from './jira';
import { getCharge, getChargesFor, getImpacts, getOrder, getPriorOrders, getProduct, getRefundsFor, ledgerIssues, refundListsNaming } from './store';
import { getTicketRecords, ownersOfTickets } from './ticket-records';

/** Where a site's evidence lives. Written by the setup wizard; an admin could point it elsewhere. */
export interface SourcesConfig {
  ticketProjectKey: string | null;
  incidentProjectKey: string | null;
  deployProjectKey: string | null;
  policyPageIds: string[];
}

const SOURCES_KEY = 'sources:v1';
export const TICKET_PROPERTY = 'exhibita-ticket';
export const INCIDENT_PROPERTY = 'exhibita-incident';

export async function getSources(): Promise<SourcesConfig> {
  return (await kvs.get<SourcesConfig>(SOURCES_KEY)) ?? { ticketProjectKey: null, incidentProjectKey: null, deployProjectKey: null, policyPageIds: [] };
}

export async function saveSources(sources: SourcesConfig): Promise<void> {
  await kvs.set(SOURCES_KEY, sources);
}

export async function clearSources(): Promise<void> {
  await kvs.delete(SOURCES_KEY);
}

/** The copy of a ticket's record that setup puts on the ticket. Never read as evidence (D-31). */
export type TicketProperty = Omit<TicketRow, 'issueId'>;

export interface IncidentProperty {
  effect: IncidentEffect;
  windowStart: string;
  windowEnd: string | null;
}

/** Read once per collection. A reused Forge process can serve a different site on its next invocation. */
async function siteUrl(): Promise<string> {
  const res = await api.asApp().requestJira(route`/rest/api/3/serverInfo`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new JiraError('Reading the site address', res.status, await res.text());
  const { baseUrl } = (await res.json()) as { baseUrl?: string };
  if (!baseUrl || !URL.canParse(baseUrl) || new URL(baseUrl).protocol !== 'https:') {
    throw new Error('Jira did not return a usable site address. Try collecting evidence again.');
  }
  return baseUrl.replace(/\/$/, '');
}

const browse = (base: string | null, key: string) => (base ? `${base}/browse/${key}` : undefined);
const quote = (v: string) => `"${v.replace(/[\\"]/g, (c) => `\\${c}`)}"`;

interface SearchIssue {
  id: string;
  key: string;
  fields: Record<string, unknown>;
  properties?: Record<string, unknown>;
}

async function postJira<T>(path: ReturnType<typeof route>, body: unknown, what: string): Promise<T> {
  const res = await api.asApp().requestJira(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new JiraError(what, res.status, text);
  return JSON.parse(text) as T;
}

/** Work items per search page, and the most pages read before the search counts as unreadable. */
const SEARCH_PAGE = 100;
const MAX_PAGES = 50;

/**
 * Every work item a search finds. Jira may return short pages, so only a missing next-page token ends it. A
 * search that cannot be read to its end fails the run: a part of the evidence must not pass for all of it (D-25).
 */
async function searchProject(key: string, condition: string, fields: string[], properties: string[] = []) {
  const project = await readProject(key);
  if (!project) return null;
  const jql = `${project.clause}${condition} ORDER BY created ASC`;
  const what = `Searching: ${jql}`;
  const found = new Map<string, SearchIssue>();
  const tokens = new Set<string>();
  let nextPageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await postJira<{ issues: SearchIssue[]; nextPageToken?: string | null; isLast?: boolean }>(
      route`/rest/api/3/search/jql`,
      { jql, fields, properties, maxResults: SEARCH_PAGE, ...(nextPageToken ? { nextPageToken } : {}) },
      what,
    );
    // An item that moves between pages while they are read is kept once.
    for (const issue of result.issues) found.set(issue.id, issue);
    if (!result.nextPageToken) {
      if (result.isLast === false) break;
      // Jira can end a search with an empty page when the project disappears, even after earlier
      // matches. Recheck the id before trusting that page or a result assembled across calls (D-56).
      if ((!result.issues.length || page > 0) && (await readProject(key))?.clause !== project.clause) return null;
      return { key: project.key, issues: [...found.values()] };
    }
    if (tokens.has(result.nextPageToken)) break;
    tokens.add(result.nextPageToken);
    nextPageToken = result.nextPageToken;
  }
  throw new Error(`${what}: Jira did not return the whole result, so the evidence would be incomplete. Collect the evidence again.`);
}

/** Work items by id, wherever they have been moved to. Ones that no longer exist are left out. */
async function fetchIssues(ids: readonly string[], fields: string[], properties: string[]): Promise<SearchIssue[]> {
  const out: SearchIssue[] = [];
  for (const batch of chunks(ids, 100)) {
    const result = await postJira<{ issues: SearchIssue[]; issueErrors?: unknown[] }>(route`/rest/api/3/issue/bulkfetch`, { issueIdsOrKeys: batch, fields, properties }, "Reading the customer's tickets");
    if (result.issueErrors?.length) throw new Error(`Reading the customer's tickets: Jira could not return ${result.issueErrors.length} of them. Collect the evidence again.`);
    out.push(...result.issues);
  }
  return out;
}

interface LinkField {
  type: { name: string; inward: string; outward: string };
  inwardIssue?: { id: string; key: string };
  outwardIssue?: { id: string; key: string };
}

/**
 * The issues that cause this one, as their links say now. On a fetched issue, a link carrying an
 * inwardIssue reads "this issue <inward verb> inwardIssue", so for the Causes type that is "this issue is
 * caused by inwardIssue". Links the other way (this issue causes something) are not causes of it.
 */
export const causesOf = (issue: Pick<SearchIssue, 'fields'>): { id: string; key: string }[] =>
  ((issue.fields.issuelinks as LinkField[] | undefined) ?? []).flatMap((l) => (l.type.outward.toLowerCase() === 'causes' && l.inwardIssue ? [l.inwardIssue] : []));

/** Whether a key is one of the given project's. With no project set up, any work item can be the one meant. */
const inProject = (key: string, projectKey: string | null) => !projectKey || key.startsWith(`${projectKey}-`);

const byTimeThenKey = <T>(at: (x: T) => string, key: (x: T) => string) => (a: T, b: T) =>
  Date.parse(at(a)) - Date.parse(at(b)) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

/**
 * The JQL clause for a source project, by its current id. A key can still resolve to a deleted project that
 * once held it: after the demo was removed and set up again, the app's search read "SUP" as the old,
 * deleted project and found no tickets, while the same search as a user found them. Null without a usable identity or when Jira says there is
 * no such project (404): it was deleted or is closed to the app, and a search by its key is refused or reads the
 * wrong one. A rate limit or server error is an error, because it must not look like that.
 */
async function readProject(key: string): Promise<{ clause: string; key: string } | null> {
  const res = await api.asApp().requestJira(route`/rest/api/3/project/${key}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new JiraError(`Reading project ${key}`, res.status, await res.text());
  const { id, key: now } = (await res.json()) as { id?: string; key?: string };
  // An admin can change a project's key. The old one still answers, with the project and the key it has now.
  // A search by key cannot prove we still have the same project after a reset.
  if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) return null;
  return { clause: `project = ${id}`, key: now ?? key };
}

interface JiraComment {
  id: string;
  body: unknown;
  created: string;
  jsdPublic?: boolean;
  author?: { accountId?: string; accountType?: string };
}

/** Every comment on a ticket. Search returns only the first few of a long thread, so read the rest (F-10). */
async function readComments(issue: SearchIssue): Promise<JiraComment[]> {
  const field = issue.fields.comment as { comments?: JiraComment[]; total?: number } | undefined;
  if (field?.comments && (field.total ?? 0) <= field.comments.length) return field.comments;
  const all: JiraComment[] = [];
  for (;;) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issue.key}/comment?startAt=${all.length}&maxResults=100`, { headers: { Accept: 'application/json' } });
    const text = await res.text();
    if (!res.ok) throw new JiraError(`Reading comments on ${issue.key}`, res.status, text);
    const page = JSON.parse(text) as { comments: JiraComment[]; total: number };
    all.push(...page.comments);
    if (all.length >= page.total) return all;
    if (page.comments.length === 0) throw new Error(`Jira did not return all the comments on ${issue.key}. Collect the evidence again.`);
  }
}

const asTicketComment = (c: JiraComment): TicketComment => ({
  id: c.id,
  text: adfToMarkedText(c.body),
  at: inUtc(c.created),
  // Unknown visibility counts as internal: only text the customer could have written is theirs.
  isPublic: c.jsdPublic === true,
  authorId: c.author?.accountId ?? null,
  authorType: c.author?.accountType ?? null,
});

const TICKET_FIELDS = ['summary', 'description', 'comment', 'created', 'issuelinks', 'creator'];

/** The text in a ticket's other fields that Jira's text search also looks in, such as the answers on a request form. */
function otherFieldTexts(fields: Record<string, unknown>): string[] {
  const texts = (value: unknown): string[] => {
    if (typeof value === 'string') return [value];
    if (!value || typeof value !== 'object') return [];
    return (value as { type?: unknown }).type === 'doc' ? [adfToText(value)] : Object.values(value).flatMap(texts);
  };
  return Object.entries(fields).flatMap(([name, value]) => (name === 'environment' || name.startsWith('customfield_') ? texts(value) : []));
}

/** Property order differs between Jira and the record, so compare the parts. */
const sameRecord = (record: TicketRow, copy: TicketProperty): boolean =>
  (['customerId', 'orderId', 'refundId'] as const).every((k) => record[k] === copy[k]) &&
  record.messages.length === copy.messages?.length &&
  record.messages.every((m, i) => m.commentId === copy.messages[i]?.commentId && m.author === copy.messages[i]?.author && m.at === copy.messages[i]?.at);

/** Tickets whose comments are read at once: a long history must fit the time a validator or a panel call has. */
const COMMENT_READS = 6;

interface TicketLink {
  /** The work item the ticket says it was caused by. Whether that is an incident is settled in followLinks. */
  cause: { id: string; key: string };
  ticket: { key: string; createdAt: string };
  /** The refund the ticket was recorded for. */
  refundId: string | null;
  /** Whether the ticket is about this order. One for a refund of the order is as well, whatever it says. */
  about: boolean;
}

interface TicketData {
  tickets: ObservedTicket[];
  links: TicketLink[];
  /** The ticket project could not be searched, because it was deleted or is closed to the app. */
  closed?: boolean;
}

/**
 * The customer's recorded tickets, any other ticket that names the order, and the incidents linked to them.
 * Whose a recorded ticket is, and who wrote what, comes from app storage; Jira supplies the text, the links and
 * what was written since, by accounts nobody can change (D-31).
 */
async function readTickets(sources: SourcesConfig, customerId: string, orderId: string, base: string | null): Promise<TicketData> {
  const links: TicketLink[] = [];
  const noteLinks = (issue: SearchIssue, createdAt: string, about: boolean, refundId: string | null = null) => {
    for (const cause of causesOf(issue)) links.push({ cause, ticket: { key: issue.key, createdAt }, refundId, about });
  };
  const tickets: ObservedTicket[] = [];
  const readForThisOrder = new Set<string>();

  const records = await getTicketRecords(customerId);
  const issues = new Map((await fetchIssues(records.map((r) => r.issueId), TICKET_FIELDS, [TICKET_PROPERTY])).map((i) => [i.id, i]));
  const commentsOf = new Map(await mapPool([...issues.values()], COMMENT_READS, async (i) => [i.id, await readComments(i)] as const));
  for (const record of records) {
    const createdAt = record.messages[0]?.at ?? '';
    const issue = issues.get(record.issueId);
    if (!issue) {
      // Deleted since, or out of the app's reach. Its words are gone, but the customer did write in.
      tickets.push({ key: `work item ${record.issueId}`, orderId: record.orderId, createdAt, messages: record.messages.map((m) => ({ author: m.author, at: m.at, text: null })) });
      continue;
    }
    const copy = issue.properties?.[TICKET_PROPERTY] as TicketProperty | undefined;
    if (copy && !sameRecord(record, copy)) console.warn(`The issue property on ${issue.key} differs from Exhibita's own record of the ticket and was ignored`);
    if (record.orderId === orderId || record.orderId === null) readForThisOrder.add(issue.id);
    const comments = commentsOf.get(issue.id)!;
    // Every recorded message had words, so one without any has been deleted or emptied.
    const textOf = (commentId: string | null) =>
      (commentId === null ? adfToMarkedText(issue.fields.description) : stripMessageHeader(adfToMarkedText(comments.find((c) => c.id === commentId)?.body))).trim() || null;
    const recorded: ObservedMessage[] = record.messages.map((m) => ({ author: m.author, at: m.at, text: textOf(m.commentId) }));
    const messages = withLaterReplies(
      recorded,
      new Set(record.messages.flatMap((m) => (m.commentId ? [m.commentId] : []))),
      comments.map(asTicketComment),
      orderId,
    );
    // With no order recorded, the ticket is about this one only if it says so.
    const about = record.orderId === orderId || (record.orderId === null && [String(issue.fields.summary ?? ''), ...messages.map((m) => m.text ?? '')].some((text) => namesOrder(text, orderId)));
    noteLinks(issue, createdAt || inUtc(String(issue.fields.created)), about, record.refundId);
    const url = browse(base, issue.key);
    tickets.push({ key: issue.key, ...(url ? { url } : {}), orderId: record.orderId, createdAt, messages });
  }

  const inOrder = () => ({ tickets: tickets.sort(byTimeThenKey((t) => t.createdAt, (t) => t.key)), links });
  if (!sources.ticketProjectKey) return inOrder();

  // Any other ticket: nothing records that it is about this order, so it is found by the order id in its text.
  const phrase = `"${orderId.replace(/["\\]/g, ' ')}"`;
  const result = await searchProject(sources.ticketProjectKey, ` AND text ~ ${quote(phrase)}`, [...TICKET_FIELDS, '*all']);
  if (!result) return { ...inOrder(), closed: true };
  const others = result.issues.filter((i) => !readForThisOrder.has(i.id));
  const [owners, ownLists] = others.length > 0 ? await Promise.all([ownersOfTickets(others), refundListsNaming(orderId)]) : [new Map<string, string>(), new Set<string>()];
  const othersComments = new Map(await mapPool(others, COMMENT_READS, async (i) => [i.id, await readComments(i)] as const));
  for (const issue of others) {
    const comments = othersComments.get(issue.id)!.map(asTicketComment);
    const createdAt = inUtc(String(issue.fields.created));
    const creator = issue.fields.creator as { accountId?: string; accountType?: string } | null | undefined;
    const owner = owners.get(issue.id);
    const fields = otherFieldTexts(issue.fields);
    // The list is known by its key alone, which may be another work item's by now. Exhibita never writes as a customer.
    const ownList = ownLists.has(issue.key) && creator?.accountType !== 'customer';
    const messages = foundTicketMessages(
      {
        opening: {
          id: issue.id,
          text: [String(issue.fields.summary ?? ''), adfToMarkedText(issue.fields.description)].filter(Boolean).join('\n'),
          at: createdAt,
          isPublic: true,
          authorId: creator?.accountId ?? null,
          authorType: creator?.accountType ?? null,
        },
        comments,
        fields,
        ownList,
        recorded: owner === undefined ? null : { sameCustomer: owner === customerId },
      },
      orderId,
    );
    if (!messages) continue;
    // Jira's search is fuzzy and reads staff notes too: whoever wrote it, the ticket must name exactly this order.
    const texts = [String(issue.fields.summary ?? ''), adfToText(issue.fields.description), ...comments.map((c) => c.text), ...fields];
    if (!ownList && texts.some((text) => namesOrder(text, orderId))) noteLinks(issue, createdAt, true);
    const url = browse(base, issue.key);
    tickets.push({ key: issue.key, ...(url ? { url } : {}), orderId, createdAt, messages });
  }
  return inOrder();
}

/** An incident as its work item says it is now, with every work item its links name as its cause. */
interface Incident extends Omit<ObservedIncident, 'link' | 'linkedDeploy'> {
  causes: string[];
}

const EFFECTS: readonly IncidentEffect[] = ['dropped-refunds', 'duplicate-charges', 'other'];

/** An incident is the work item that carries an incident's details, never just a key (D-52). Null for any other. */
function asIncident(issue: SearchIssue, base: string | null): Incident | null {
  const prop = issue.properties?.[INCIDENT_PROPERTY] as Partial<IncidentProperty> | undefined;
  const readable = (at: unknown): at is string => typeof at === 'string' && !Number.isNaN(Date.parse(at));
  if (!prop?.effect || !readable(prop.windowStart) || (prop.windowEnd && !readable(prop.windowEnd))) return null;
  const url = browse(base, issue.key);
  return {
    key: issue.key,
    ...(url ? { url } : {}),
    title: String(issue.fields.summary || issue.key),
    // One nobody here knows is not guessed at.
    effect: EFFECTS.includes(prop.effect) ? prop.effect : 'unknown',
    windowStart: inUtc(prop.windowStart),
    windowEnd: prop.windowEnd ? inUtc(prop.windowEnd) : null,
    causes: causesOf(issue).map((i) => i.key),
  };
}

interface IncidentList {
  /** The key the incidents project has now. Null when there is none to list: then every link is followed by itself. */
  projectKey: string | null;
  found: Incident[];
  /** It was deleted or is closed to the app. */
  closed?: boolean;
}

/** Every incident in the incidents project. */
async function readIncidents(sources: SourcesConfig, base: string | null): Promise<IncidentList> {
  if (!sources.incidentProjectKey) return { projectKey: null, found: [] };
  const result = await searchProject(sources.incidentProjectKey, '', ['summary', 'issuelinks'], [INCIDENT_PROPERTY]);
  if (!result) return { projectKey: null, found: [], closed: true };
  return { projectKey: result.key, found: result.issues.flatMap((issue) => asIncident(issue, base) ?? []) };
}

/**
 * The work item a stored key or a link leads to, wherever it was moved. Null when it was deleted or is closed to the
 * app. A failure that may pass is an error: it must not read as "gone" (D-25).
 */
async function readLinked(idOrKey: string): Promise<SearchIssue | null> {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${idOrKey}?fields=summary,issuelinks&properties=${INCIDENT_PROPERTY}`, { headers: { Accept: 'application/json' } });
  const text = await res.text();
  if (res.ok) return JSON.parse(text) as SearchIssue;
  if (isTemporary(res.status)) throw new JiraError(`Reading the linked incident ${idOrKey}`, res.status, text);
  return null;
}

/** Linked work items read at once. Only one that is missing from the list is read by itself. */
const LINK_READS = 4;

const overlaps = (purchasedAt: string, start: string, end: string | null) => {
  const t = Date.parse(purchasedAt);
  return t >= Date.parse(start) && (end === null || t <= Date.parse(end));
};

/** Of these disputes, the ones that are won now, whatever was settled with them while they were lost. */
const wonDisputes = async (disputeIds: readonly string[]): Promise<Set<string>> => {
  const found = await mapPool(await ledgerIssues(disputeIds), 4, async ({ externalId, issueKey }) => ({ externalId, info: await getIssue(issueKey) }));
  const won = found.filter(({ info }) => info?.done && isWonStatus(info.status));
  // The key of a deleted dispute can be another work item's by now, and that one being won says nothing about it (D-52).
  const own = await mapPool(won, 4, ({ externalId, info }) => isItemOf(info!, externalId));
  return new Set(won.filter((_, i) => own[i]).map(({ externalId }) => externalId));
};

/** Called after each source is read, with everything read so far and the sources still to come. */
export type OnStage = (input: CollectInput, stage: CollectSource) => Promise<void>;

/**
 * Read the dispute's sources one at a time, in COLLECT_SOURCES order. After each, the input is rebuilt
 * from everything read so far, with the rest marked pending, so a caller can show evidence arriving
 * without ever treating an unread source as empty. With nobody to show a stage to, everything after the order
 * is read side by side, which is how the submit gate's look fits the time it has.
 */
export async function buildCollectInput(dispute: Dispute, disputesProjectKey: string, onStage?: OnStage): Promise<CollectInput> {
  const sources = await getSources();
  const base = await siteUrl();
  const order = dispute.orderId ? await getOrder(dispute.orderId) : null;

  // Everything read so far.
  let product: ProductRow | null = null;
  let charges: ChargeRow[] = [];
  let priorOrders: PriorOrder[] = [];
  let ticketData: TicketData = { tickets: [], links: [] };
  let refundRows: Awaited<ReturnType<typeof getRefundsFor>> = [];
  let impacts: StoredImpact[] = [];
  let incidentProject: string | null = null;
  let incidentsClosed = false;
  let allIncidents: Incident[] = [];
  /** What the keys and links that are not in the list lead to, by the key or id they were looked up with. */
  const followed = new Map<string, SearchIssue | null>();
  let deployProject = sources.deployProjectKey;
  let policies: CollectInput['policies'] = [];
  let around: { amount: number; at: string } | null = null;

  // The disputed charge is read even when it is on another order than the one named, so that can be said.
  // Doubles are found by the charge's own amount: a dispute can be for part of it.
  const readCharges = async (named: OrderRow, like: { amount: number; at: string }): Promise<ChargeRow[]> => {
    const found = await getChargesFor(named, like.amount, like.at);
    if (!dispute.chargeId || found.some((c) => c.id === dispute.chargeId)) return found;
    const disputed = await getCharge(dispute.chargeId);
    return disputed ? [...found, disputed] : found;
  };

  const assemble = (done: number): CollectInput => {
    const pending = COLLECT_SOURCES.slice(done + 1);
    const incidentByKey = new Map(allIncidents.map((i) => [i.key, i]));
    // The impact table holds the key an incident had when setup wrote it. What is said of it goes by the key it has now.
    const recordedKeys = [...new Set(impacts.map((i) => i.incidentKey))].sort();
    const keyNow = (stored: string) => followed.get(stored)?.key ?? stored;
    const knownAs = new Map<string, string>();
    for (const stored of recordedKeys) if (incidentByKey.has(keyNow(stored)) && !knownAs.has(keyNow(stored))) knownAs.set(keyNow(stored), stored);
    const recordedAs = (key: string) => knownAs.get(key) ?? key;
    const deployOf = (i: Incident | undefined) => i?.causes.find((key) => inProject(key, deployProject)) ?? null;

    // A link on a ticket counts when it leads to an incident. One to a work item in the incidents project, or to one
    // that cannot be opened, counts by its key: "no incident is linked" would not be true.
    const byTicket = ticketData.links.flatMap((l) => {
      const now = followed.get(l.cause.id);
      const key = now?.key ?? l.cause.key;
      return incidentByKey.has(key) || now === null || inProject(key, incidentProject) ? [{ ...l, key }] : [];
    });
    const refunds: ObservedRefund[] = refundRows.map((r) => {
      const fromImpact = impacts.find((i) => i.refundId === r.id)?.incidentKey;
      const key = fromImpact ? keyNow(fromImpact) : byTicket.find((l) => l.refundId === r.id && followed.get(l.cause.id) !== null)?.key;
      const ticketUrl = r.ticketKey ? browse(base, r.ticketKey) : undefined;
      return {
        ...r,
        linkedIncident: fromImpact && !incidentByKey.has(key!) ? fromImpact : key ? recordedAs(key) : null,
        linkedDeploy: key ? deployOf(incidentByKey.get(key)) : null,
        ticketKey: r.ticketKey,
        ...(ticketUrl ? { ticketUrl } : {}),
      };
    });
    const linkedRefunds = new Set(refunds.flatMap((r) => r.linkedIncident ?? []));
    const refundIds = new Set(refundRows.map((r) => r.id));
    const linkedByTicket = new Map<string, TicketLink['ticket'][]>();
    for (const l of byTicket) if (l.about || (l.refundId && refundIds.has(l.refundId))) linkedByTicket.set(l.key, [...(linkedByTicket.get(l.key) ?? []), l.ticket]);

    const asObserved = (incident: Incident): Omit<ObservedIncident, 'link'> => {
      const { causes: _, ...i } = incident;
      return { ...i, linkedDeploy: deployOf(incident) };
    };
    const chargesOf = (recorded: (key: string) => boolean) => {
      const chargeIds = impacts.flatMap((x) => (recorded(x.incidentKey) && x.chargeId ? [x.chargeId] : [])).sort();
      const linked = impacts.flatMap((x) => (recorded(x.incidentKey) && x.refundId && refundIds.has(x.refundId) ? [x.refundId] : [])).sort();
      return { ...(chargeIds.length ? { chargeIds } : {}), ...(linked.length ? { refundIds: linked } : {}) };
    };
    const at = (key: string) => { const url = browse(base, key); return { key, ...(url ? { url } : {}), title: '', linkedDeploy: null }; };
    // Recorded against us, and nothing shows any more what it did. Nothing dates it either, so the dispute's date stands in.
    const unread = recordedKeys
      .filter((stored) => !incidentByKey.has(keyNow(stored)))
      .map((stored): ObservedIncident => ({ ...at(stored), effect: 'unknown', windowStart: dispute.receivedAt, windowEnd: dispute.receivedAt, link: 'explicit', ...chargesOf((key) => key === stored) }));
    // A link on a ticket is enough to say so, and to ask a person, but never to call the incident a cause (D-31).
    const unrecorded = [...linkedByTicket]
      .filter(([key]) => !incidentByKey.has(key) && !unread.some((i) => i.key === key))
      .map(([key, from]): ObservedIncident => {
        const opened = from.map((t) => t.createdAt).sort()[0]!;
        return { ...at(key), effect: 'other', windowStart: opened, windowEnd: opened, link: 'ticket', tickets: from.map((t) => t.key).sort() };
      });
    // Until the incidents are read, nothing can be said about any of them.
    const incidents: ObservedIncident[] = order && !pending.includes('incidents')
      ? [
          ...unread,
          ...unrecorded,
          ...allIncidents.flatMap((i): ObservedIncident[] => {
            const from = linkedByTicket.get(i.key);
            const recordedKey = recordedAs(i.key);
            if (knownAs.has(i.key) || linkedRefunds.has(i.key)) {
              return [{ ...asObserved(i), link: 'explicit', ...(recordedKey === i.key ? {} : { recordedKey }), ...chargesOf((key) => keyNow(key) === i.key) }];
            }
            if (from) return [{ ...asObserved(i), link: 'ticket', tickets: from.map((t) => t.key).sort() }];
            return overlaps(order.purchasedAt, i.windowStart, i.windowEnd) ? [{ ...asObserved(i), link: 'none' }] : [];
          }),
        ].sort(byTimeThenKey((i) => i.windowStart, (i) => i.key))
      : [];
    const closedProjects = {
      ...(ticketData.closed ? { tickets: sources.ticketProjectKey! } : {}),
      ...(incidentsClosed ? { incidents: sources.incidentProjectKey! } : {}),
    };
    return {
      ...(Object.keys(closedProjects).length > 0 ? { closedProjects } : {}),
      dispute,
      order,
      product,
      charges,
      refunds,
      priorOrders,
      tickets: ticketData.tickets,
      incidents,
      policies,
      ...(pending.length > 0 ? { pending } : {}),
    };
  };

  const readers: Record<CollectSource, () => Promise<void>> = {
    async order() {
      if (!order) return;
      const disputedCharge = dispute.chargeId ? await getCharge(dispute.chargeId) : null;
      around = { amount: disputedCharge?.amount ?? dispute.amount, at: disputedCharge?.chargedAt ?? order.purchasedAt };
      const [p, c, prior] = await Promise.all([
        getProduct(order.sku),
        readCharges(order, around),
        getPriorOrders(order),
      ]);
      product = p;
      charges = c;
      priorOrders = prior;
    },
    async tickets() {
      if (order) ticketData = await readTickets(sources, order.customerId, order.id, base);
    },
    async refunds() {
      if (!order) return;
      // This order's refunds and charges count, and the disputed charge whichever order it is on. A look-alike charge
      // on another order is not this dispute.
      const ours = charges.filter((c) => c.orderId === order.id || c.id === dispute.chargeId);
      const elsewhere = ours.find((c) => c.orderId !== order.id);
      const [own, others] = await Promise.all([getRefundsFor(order.id, wonDisputes), elsewhere ? getRefundsFor(elsewhere.orderId, wonDisputes) : []]);
      refundRows = [...own, ...others.filter((r) => r.chargeId === elsewhere!.id)];
      impacts = await getImpacts(refundRows.map((r) => r.id), ours.map((c) => c.id));
    },
    // The processor's view of the charges, read again now rather than reused from the order stage, so the
    // reconciliation runs against what the processor says at the moment of the check.
    async settlements() {
      if (order && around) charges = await readCharges(order, around);
    },
    async incidents() {
      if (order) ({ projectKey: incidentProject, found: allIncidents, closed: incidentsClosed = false } = await readIncidents(sources, base));
    },
    // A page that was deleted has no versions. A page that could not be read is not the same as no policy,
    // so that failure is left to stop the collection (N-1).
    async policies() {
      policies = (await Promise.all(sources.policyPageIds.map((id) => readPolicyVersions(id, base)))).flat();
    },
  };

  /**
   * Look up by itself whatever the records link to this order and the list of incidents does not have: its work item
   * was moved, closed to the app or deleted, or its project has another key now. What our own tables record against us
   * is never dropped without a word. Nothing is asked while every key is in the list.
   */
  const followLinks = async (): Promise<void> => {
    const listed = new Set(allIncidents.map((i) => i.key));
    const ours = new Set(refundRows.map((r) => r.id));
    const missing = new Set(impacts.map((i) => i.incidentKey).filter((key) => !listed.has(key)));
    for (const { cause, about, refundId } of ticketData.links) {
      // The list covers its own project: a work item there that is not on it is no incident Exhibita has a record of.
      const covered = listed.has(cause.key) || (incidentProject !== null && inProject(cause.key, incidentProject));
      if (!covered && (about || (refundId && ours.has(refundId)))) missing.add(cause.id);
    }
    for (const [key, issue] of await mapPool([...missing], LINK_READS, async (key) => [key, await readLinked(key)] as const)) {
      followed.set(key, issue);
      const incident = issue && !listed.has(issue.key) ? asIncident(issue, base) : null;
      if (!incident) continue;
      listed.add(incident.key);
      allIncidents.push(incident);
    }
    // The same for the deploys: the key their project had at setup says nothing once an admin has changed it.
    const linked = new Set([...impacts.map((i) => followed.get(i.incidentKey)?.key ?? i.incidentKey), ...ticketData.links.map((l) => followed.get(l.cause.id)?.key ?? l.cause.key)]);
    const noDeploy = allIncidents.some((i) => linked.has(i.key) && i.causes.length > 0 && !i.causes.some((key) => inProject(key, deployProject)));
    if (noDeploy && deployProject) deployProject = (await readProject(deployProject))?.key ?? deployProject;
  };

  if (!onStage) {
    const [first, ...rest] = COLLECT_SOURCES;
    await readers[first]();
    await Promise.all(rest.map((stage) => readers[stage]()));
    await followLinks();
    return assemble(COLLECT_SOURCES.length - 1);
  }
  for (const [i, stage] of COLLECT_SOURCES.entries()) {
    await readers[stage]();
    if (i < COLLECT_SOURCES.length - 1) await onStage(assemble(i), stage);
  }
  await followLinks();
  return assemble(COLLECT_SOURCES.length - 1);
}
