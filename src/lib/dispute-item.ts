// Which work item belongs to a dispute. A search goes by the "exhibita" property, which anyone who can edit a work
// item can rewrite, so what it finds is only a candidate. Filing a dispute on another one's work item would lose it,
// and filing it on a person's would hand that to demo removal, so a candidate needs proof only the app can write.

import api from '@forge/api';
import { kvs } from '@forge/kvs';
import { intakeKey } from '../core/intake/event';
import { RECORD_PROPERTY_KEY, type DisputeRecord } from '../core/record';
import { madeSince, type FoundItem } from '../core/setup/ownership';
import { DEMO_STATE_KEY } from './demo-label';
import { bulkFetch, getIssue, type IssueInfo } from './jira';
import { listItems, myAccountId, readItem } from './jira-setup';
import { readStoredRecord, readStoredRecords } from './records';
import { disputesAt } from './store';

/** What intake notes under intakeKey once it has made a dispute's work item. An earlier version noted only the key. */
export interface MadeItem {
  issueKey: string;
  issueId?: string;
}

/**
 * With no stored record, the proof is that the app made the work item, which nobody can edit, and that it is no other
 * dispute's. Another ledger row with its key does not settle that: the row may be from before the project was made
 * again (D-52). Where the ledger has both disputes there, the copy the work item was made with says whose it is.
 * Otherwise the other row counts unless the work item made for that dispute is known to be another one. The tickets,
 * incidents and deploys of the demo are the app's too, and setup has their ids on record. Every demo has the same
 * dispute ids, so for a demo's dispute `since` is when its setup began: an older one is an earlier demo's.
 */
async function madeForIt(item: FoundItem, externalId: string, appAccountId: string, since?: string, creatingAt?: number): Promise<boolean> {
  if (item.creatorId !== appAccountId || (since !== undefined && !madeSince(item.createdAt, since))) return false;
  // A remade project's key may already point at the next dispute, even before its create reply
  // arrives. An app-created item naming a different dispute needs our original id as proof.
  if (item.disputeId !== externalId) {
    const made = await kvs.get<MadeItem>(intakeKey(externalId));
    return made?.issueId === item.id;
  }
  const there = await disputesAt(item.key);
  if (there.includes(externalId)) return true;
  const setup = await kvs.get<{ itemIds?: Record<string, string> }>(DEMO_STATE_KEY);
  if (Object.values(setup?.itemIds ?? {}).includes(item.id)) return false;
  const made = await Promise.all(there.filter((id) => id !== externalId).map((id) => kvs.get<MadeItem>(intakeKey(id))));
  // A note made by a version that recorded only a key can belong to a previous project.
  // Only a retry of an actual create may recover a match made since that request began.
  const recent = creatingAt !== undefined && item.createdAt !== null && Date.parse(item.createdAt) >= creatingAt;
  return made.every((m) => m?.issueId !== undefined ? m.issueId !== item.id : recent && m?.issueKey === item.key);
}

/** Whether this work item is the one for this dispute: its stored record names the dispute, or it has none and the app made it. */
export async function isItemOf(issue: { id: string; key: string }, externalId: string, since?: string): Promise<boolean> {
  const stored = await readStoredRecord(issue.id);
  if (stored) return stored.dispute.externalId === externalId;
  const item = await readItem(issue.id);
  return item !== null && madeForIt(item, externalId, await myAccountId(api.asApp()), since);
}

/**
 * The same for many ledger rows at once: `leadsTo` is what each row's key leads to, by dispute id, and `records` the
 * stored records of those work items. What is left out is another work item, so the row's own was deleted. Where several
 * rows lead to one the app made and that has no record, the copy it was made with says whose it is, and with none it is
 * taken for neither. Jira is asked who the app is only when a record is missing, and for copies only in that last case.
 */
export async function onlyTheirOwn(leadsTo: ReadonlyMap<string, IssueInfo>, records: ReadonlyMap<string, DisputeRecord | null>): Promise<Map<string, IssueInfo>> {
  const rowsOn = new Map<string, number>();
  for (const { id } of leadsTo.values()) rowsOn.set(id, (rowsOn.get(id) ?? 0) + 1);
  const appAccountId = [...rowsOn.keys()].some((id) => !records.get(id)) ? await myAccountId(api.asApp()) : null;
  const shared = [...new Set([...leadsTo.values()].filter((i) => !records.get(i.id) && i.creatorId === appAccountId && rowsOn.get(i.id)! > 1).map((i) => i.id))];
  const copies = shared.length > 0 ? await bulkFetch(shared, ['creator'], 'Reading which dispute a work item is for', api.asApp(), [RECORD_PROPERTY_KEY]) : [];
  const madeFor = new Map(copies.map((c) => [c.id, (c.properties?.[RECORD_PROPERTY_KEY] as { dispute?: { externalId?: unknown } } | undefined)?.dispute?.externalId]));
  return new Map([...leadsTo].filter(([externalId, info]) => {
    const record = records.get(info.id);
    if (record) return record.dispute.externalId === externalId;
    return info.creatorId === appAccountId && (rowsOn.get(info.id) === 1 || madeFor.get(info.id) === externalId);
  }));
}

/**
 * The work items that say they hold this dispute, which proves nothing yet. Every project is searched: the settings
 * may have named another one when it was made, and anyone may have moved it.
 */
export async function itemsNaming(externalId: string): Promise<FoundItem[]> {
  const quoted = `"${externalId.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  return (await listItems(`issue.property[${RECORD_PROPERTY_KEY}].dispute.externalId = ${quoted} ORDER BY created ASC`)).items;
}

/**
 * The work item already made for this dispute, or null. `remembered` is what was noted when one was made. Every
 * search hit is looked at, so a forged one cannot hide the real one, and one whose record names the dispute wins. For
 * a demo dispute, `since` is when that demo was set up (see madeForIt).
 */
export async function findItemOf(externalId: string, remembered: MadeItem | undefined, since?: string, creatingAt?: number): Promise<IssueInfo | null> {
  const known = remembered ? await getIssue(remembered.issueId ?? remembered.issueKey) : null;
  if (known && (await isItemOf(known, externalId, since))) return known;

  const items = await itemsNaming(externalId);
  if (items.length === 0) return null;
  const records = await readStoredRecords(items.map((i) => i.id));
  // The search index can still name a work item that has been deleted since.
  for (const item of items.filter((i) => records.get(i.id)?.dispute.externalId === externalId)) {
    const issue = await getIssue(item.id);
    if (issue) return issue;
  }
  const unrecorded = items.filter((i) => !records.get(i.id));
  if (unrecorded.length === 0) return null;
  const appAccountId = await myAccountId(api.asApp());
  for (const item of unrecorded) {
    const issue = (await madeForIt(item, externalId, appAccountId, since, creatingAt)) ? await getIssue(item.id) : null;
    if (issue) return issue;
  }
  return null;
}
