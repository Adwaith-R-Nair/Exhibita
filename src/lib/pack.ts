// Writes a defense pack to Confluence and remembers its fingerprint, so the panel can tell whether the
// evidence has changed since the pack was built. Building is a confirmed button in the panel (D-06).

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { buildDefensePack, packFingerprint, type DefensePack } from '../core/pack';
import type { DisputeRecord } from '../core/record';
import { getSources } from './collect-input';
import { createPage, findSpace, getPage } from './confluence';
import { evaluateIssue } from './evaluate-issue';
import { addComment } from './jira-setup';
import { DEMO_SPACE } from './seed';

export interface PackRecord {
  pageId: string;
  url: string | null;
  fingerprint: string;
  builtAt: string;
  builtBy: string;
}

const packKey = (issueId: string) => `pack:${issueId}`;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Confluence storage format. Every value is escaped: exhibits can carry customer text. */
export function packToStorage(pack: Extract<DefensePack, { ok: true }>): string {
  const rows = pack.exhibits
    .map(
      (e) =>
        `<tr><td>${e.number}</td><td><strong>${esc(e.title)}</strong><br/>${esc(e.statement)}${e.quote ? `<br/><em>"${esc(e.quote)}"</em>` : ''}</td><td>${esc(e.label)}</td><td>${
          e.url ? `<a href="${esc(e.url)}">${esc(e.source)}</a>` : esc(e.source)
        }</td><td>${esc(e.date)}</td></tr>`,
    )
    .join('');
  const reqs = pack.requirements.map((r) => `<li><strong>${esc(r.label)}</strong>: Exhibit ${r.exhibits.join(', ')}. <em>${esc(r.rule)}</em></li>`).join('');
  const notes = pack.notes.length ? `<h2>Notes</h2><ul>${pack.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : '';
  return [
    `<p>${esc(pack.summary)}</p>`,
    `<h2>Requirements and the exhibits that meet them</h2><ul>${reqs}</ul>`,
    `<h2>Exhibits</h2><table><tbody><tr><th>#</th><th>Exhibit</th><th>Record or Inference</th><th>Source</th><th>Date</th></tr>${rows}</tbody></table>`,
    notes,
    `<h2>Integrity</h2><p>SHA-256 of the evidence snapshot: <code>${pack.fingerprint}</code>. Built ${esc(pack.builtAt)} by Exhibita. If the evidence on ${esc(pack.issueKey)} changes, the Exhibita panel reports that this pack no longer matches.</p>`,
    `<p><em>Exhibita prepares the evidence; submitting it to the processor stays with your team. No win percentage is given or implied.</em></p>`,
  ].join('');
}

export async function readPack(issueId: string): Promise<PackRecord | null> {
  return (await kvs.get<PackRecord>(packKey(issueId))) ?? null;
}

/** Whether the evidence still matches the pack: the fingerprint of today's record against the pack's. */
export const packStillMatches = (pack: PackRecord, record: DisputeRecord) => packFingerprint(record.dispute, record.evidence) === pack.fingerprint;

export async function buildPackFor(issue: { id: string; key: string }, accountId: string): Promise<{ ok: true; pack: PackRecord } | { ok: false; reason: string }> {
  const loaded = await evaluateIssue(issue.key, issue.id);
  if (!loaded.record) return { ok: false, reason: 'This work item has no trusted Exhibita record.' };
  const pack = buildDefensePack({
    issueKey: issue.key,
    dispute: loaded.record.dispute,
    evidence: loaded.record.evidence,
    evaluation: loaded.evaluation,
    challenge: loaded.challenge,
    verdict: loaded.verdict,
    builtAt: new Date().toISOString(),
  });
  if (!pack.ok) return pack;

  // Packs go in the space the demo setup made; a merchant would point this at their own space.
  const sources = await getSources();
  const space = await findSpace(DEMO_SPACE.key, api.asUser());
  if (!space || sources.policyPageIds.length === 0) return { ok: false, reason: 'No Confluence space for defense packs is set up yet. Run Set up demo data on the Exhibita setup page first: packs go in the space it creates.' };
  const page = await createPage(space.id, `${pack.title} (${pack.builtAt.slice(0, 16).replace('T', ' ')} UTC)`, packToStorage(pack), api.asUser());
  const full = await getPage(page.id, api.asUser());
  const webui = full?._links?.webui;
  const base = full?._links?.base;
  const url = webui ? `${base ?? ''}${webui}` : null;
  // Saved as soon as the page exists: if linking or commenting fails, the panel still finds this pack
  // and a retry does not create a second page.
  const record: PackRecord = { pageId: page.id, url, fingerprint: pack.fingerprint, builtAt: pack.builtAt, builtBy: accountId };
  await kvs.set(packKey(issue.id), record);

  if (url) {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issue.key}/remotelink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ globalId: `exhibita-pack-${page.id}`, object: { url, title: pack.title } }),
    });
    if (!res.ok) console.warn(`Could not link the pack on ${issue.key}`, res.status, await res.text());
  }
  await addComment(issue.key, `Defense pack built: ${pack.title}. ${pack.exhibits.length} exhibits. SHA-256 of the evidence: ${pack.fingerprint}.`, 'internal', api.asUser());

  return { ok: true, pack: record };
}
