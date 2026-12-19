// What the asking person can see. Evidence is read as the app, so it can hold the title of an incident, deploy,
// ticket or page they are not allowed to open. Such titles are left out of the evidence before anything is judged
// or written from it (D-29): the stored record is untouched, and Exhibita's own words are never searched.

import api from '@forge/api';
import { hasOutsideTitle, hideTitles } from '../core/shown';
import type { DisputeRecord } from '../core/record';
import type { EvidenceItem } from '../core/types';
import { getPage } from './confluence';
import { evaluateIssue, evaluateRecord, type IssueEvaluation } from './evaluate-issue';
import { seenAsAsked } from './systemic';

/** The evidence with the titles this person cannot see left out. One Jira check, and one read of each cited page. */
async function hideUnseenTitles(evidence: readonly EvidenceItem[]): Promise<EvidenceItem[]> {
  const titled = evidence.map((e) => e.source).filter(hasOutsideTitle);
  const pages = new Set(titled.filter((s) => s.kind === 'confluence').map((s) => s.key));
  const [items, open] = await Promise.all([
    // What cannot be checked counts as hidden.
    seenAsAsked(titled.filter((s) => s.kind !== 'confluence').map((s) => s.key)).catch(() => new Set<string>()),
    Promise.all([...pages].map(async (id) => ((await getPage(id, api.asUser()).catch(() => null)) ? id : null))),
  ]);
  const readable = new Set(open);
  return hideTitles(evidence, (s) => (s.kind === 'confluence' ? readable : items).has(s.key));
}

/**
 * The released collector could use the previous site's address in a reused process. Keep the path and
 * policy version on this site, after hiding any restricted title. Leave the stored pack fingerprint alone.
 */
function localLink(item: EvidenceItem): EvidenceItem {
  const { url, ...source } = item.source;
  if (!url || !['jira', 'jsm', 'confluence'].includes(source.kind)) return item;
  const path = /^https:\/\/[^/?#]+(\/(?:wiki|browse)\/.*)$/.exec(url)?.[1];
  return { ...item, source: path ? { ...source, url: path } : source };
}

/** `stored` is the record with every title in it. It and `asStored` are what a pack's fingerprint is compared with. */
export type ReaderEvaluation = (Extract<IssueEvaluation, { record: object }> & { stored: DisputeRecord }) | (Extract<IssueEvaluation, { record: null }> & { stored: null });

/** A dispute's record and judgement as the asking person may read them. See evaluateIssue for `asOf`. */
export async function evaluateForReader(issueKey: string, issueId?: string, asOf?: EvidenceItem[] | null): Promise<ReaderEvaluation> {
  const loaded = await evaluateIssue(issueKey, issueId, asOf);
  if (!loaded.record) return { ...loaded, stored: null };
  const stored = loaded.record;
  const visible = await hideUnseenTitles(stored.evidence);
  const evidence = stored.collectedWith === undefined ? visible.map(localLink) : visible;
  if (evidence.every((e, i) => e === stored.evidence[i])) return { ...loaded, stored };
  const record = { ...stored, evidence };
  return { ...loaded, record, ...(await evaluateRecord(record)), stored };
}
