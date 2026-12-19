// Writes a defense pack to Confluence and remembers its fingerprint, so the panel can tell whether the
// evidence has changed since the pack was built. Building is a confirmed button in the panel (D-06).

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { buildDefensePack, packFingerprint, packIntegrityNote, type DefensePack } from '../core/pack';
import type { DisputeRecord } from '../core/record';
import { notOpen } from '../core/shown';
import { getSources } from './collect-input';
import { isTemporary } from '../core/setup/ownership';
import { ConfluenceError, createPage, findPage, findSpace, getPage } from './confluence';
import { JiraError } from './jira';
import { addComment } from './jira-setup';
import { readStoredRecord, recordUnchanged } from './records';
import { issueForUser } from './permissions';
import { evaluateForReader } from './redact';
import { DEMO_SPACE } from './seed';
import { claimAction, newOwner, releaseAction } from './store';

export interface PackRecord {
  pageId: string;
  /** Null until it could be read. Building again for the same evidence reads it, and makes no second page. */
  url: string | null;
  /** What the page is called, so it can be found without its address. Packs from before this was kept have none. */
  title?: string;
  fingerprint: string;
  builtAt: string;
  builtBy: string;
  /** Pages of packs built before this one, so "Remove demo data" can account for every page. */
  earlier?: string[];
}

const packKey = (issueId: string) => `pack:${issueId}`;
/** The page last sent to Confluence, and the pages made before it. Kept until the pack is on record. */
interface SentPage {
  title: string;
  earlier: string[];
}
const sentKey = (issueId: string) => `${packKey(issueId)}:sent`;

/** What is kept about this dispute's packs: the latest, a page still being made, and every page either names. */
export async function packsOnRecord(issueId: string): Promise<{ pack: PackRecord | null; sent: SentPage | null; pages: string[] }> {
  const [pack, sent] = await Promise.all([readPack(issueId), kvs.get<SentPage>(sentKey(issueId))]);
  const pages = [...new Set([...(pack ? [...(pack.earlier ?? []), pack.pageId] : []), ...(sent?.earlier ?? [])])];
  return { pack, sent: sent ?? null, pages };
}

/** Delete everything kept about this dispute's packs. Its pages stay in Confluence. */
export async function forgetPack(issueId: string): Promise<void> {
  await Promise.all([kvs.delete(packKey(issueId)), kvs.delete(sentKey(issueId))]);
}

/** Longer than a panel call can run, so an older claim belongs to a build that died. */
const BUILD_LEASE_MS = 60_000;

/** `note` says in words what could not be done after the page was made. */
export type PackResult = { ok: true; pack: PackRecord; note?: string } | { ok: false; reason: string };

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Only an https address becomes a link: an exhibit's address can come from text a customer or a source wrote. */
const isWebLink = (url: string | null | undefined): url is string => typeof url === 'string' && /^https:\/\/[^\s]/i.test(url);

/** Confluence storage format. Every value is escaped: exhibits can carry customer text. */
export function packToStorage(pack: Extract<DefensePack, { ok: true }>): string {
  const rows = pack.exhibits
    .map(
      (e) =>
        `<tr><td>${e.number}</td><td><strong>${esc(e.title)}</strong><br/>${esc(e.statement)}${e.quote ? `<br/><em>"${esc(e.quote)}"</em>` : ''}</td><td>${esc(e.label)}</td><td>${
          isWebLink(e.url) ? `<a href="${esc(e.url)}">${esc(e.source)}</a>` : esc(e.source)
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
    `<h2>Integrity</h2><p>SHA-256 of the evidence snapshot: <code>${pack.fingerprint}</code>. Built ${esc(pack.builtAt)} by Exhibita. ${esc(packIntegrityNote(pack.issueKey))}</p>`,
    `<p><em>Exhibita prepares the evidence; submitting it to the processor stays with your team. No win percentage is given or implied.</em></p>`,
  ].join('');
}

export async function readPack(issueId: string): Promise<PackRecord | null> {
  return (await kvs.get<PackRecord>(packKey(issueId))) ?? null;
}

/**
 * Whether the evidence still matches the pack, in any of the forms it is given in: as stored, or as read today. A
 * pack can come from either, and only the wording differs between them (D-46).
 */
export const packStillMatches = (pack: Pick<PackRecord, 'fingerprint'>, ...forms: readonly DisputeRecord[]): boolean =>
  forms.some((r) => packFingerprint(r.dispute, r.evidence) === pack.fingerprint);

export async function buildPackFor(issue: { id: string; key: string }, accountId: string): Promise<PackResult> {
  // Where the dispute stands now, not when the panel was opened. One that cannot be read stops the build.
  const now = await issueForUser(issue.key);
  if (!now || now.id !== issue.id) return { ok: false, reason: `You cannot see ${issue.key}.` };
  const over = notOpen(now.status, now.done);
  if (over) return { ok: false, reason: `${over.text} A defense pack is built only for a dispute that can be submitted.` };
  // The page is written as the person who pressed the button, so it carries only titles they can open.
  const loaded = await evaluateForReader(issue.key, issue.id);
  if (!loaded.record) return { ok: false, reason: 'This work item has no trusted Exhibita record.' };
  const built = buildDefensePack({
    issueKey: issue.key,
    dispute: loaded.record.dispute,
    evidence: loaded.record.evidence,
    evaluation: loaded.evaluation,
    challenge: loaded.challenge,
    verdict: loaded.verdict,
    builtAt: new Date().toISOString(),
  });
  if (!built.ok) return built;
  // Of the evidence as it is stored: neither what one reader may not see, nor a later version's wording, must make
  // the pack look out of date.
  const pack = { ...built, fingerprint: packFingerprint(loaded.asStored.dispute, loaded.asStored.evidence) };
  const isCurrent = (p: PackRecord) => packStillMatches(p, loaded.asStored, loaded.stored);

  // Packs go in the space the demo setup made; a merchant would point this at their own space.
  const sources = await getSources();
  const space = await findSpace(DEMO_SPACE.key, api.asUser());
  if (!space || sources.policyPageIds.length === 0) return { ok: false, reason: 'No Confluence space for defense packs is set up yet. Run Set up demo data on the Exhibita setup page first: packs go in the space it creates.' };
  const owner = newOwner();
  const claimKey = `pack:${issue.id}`;
  try {
    if (!(await claimAction(claimKey, BUILD_LEASE_MS, owner))) return { ok: false, reason: 'A defense pack for this dispute is already being built. Reload the page in a minute to see it.' };
    return await writePack(issue, pack, loaded.asStored, isCurrent, space.id, accountId);
  } finally {
    // Also when the claim itself threw: it may have been made with its answer lost.
    await releaseAction(claimKey, owner).catch(() => undefined);
  }
}

/**
 * What is known of the page of a pack built before. A failed read proves nothing, and must not lead to a second page.
 * Confluence answers 404 both for a deleted page and for one this account may not open, so the app is asked too. When
 * neither finds it, it is gone if the person asking built it, and otherwise nothing tells which it is.
 */
async function standing(pack: PackRecord, accountId: string): Promise<'there' | 'closed to you' | 'gone' | 'unknown'> {
  try {
    const page = await getPage(pack.pageId, api.asUser());
    if (page) return page.status === 'trashed' ? 'gone' : 'there';
    const asApp = await getPage(pack.pageId, api.asApp()).catch((e: unknown) => {
      if (e instanceof ConfluenceError && !isTemporary(e.status)) return null;
      throw e;
    });
    if (asApp) return asApp.status === 'trashed' ? 'gone' : 'closed to you';
    return pack.builtBy === accountId ? 'gone' : 'unknown';
  } catch (e) {
    console.warn(`Could not look up pack page ${pack.pageId}`, e);
    return 'there';
  }
}

/** Runs while holding the claim. Nothing that can fail sits between having the page and saving that it exists. */
async function writePack(issue: { id: string; key: string }, pack: Extract<DefensePack, { ok: true }>, original: DisputeRecord, isCurrent: (p: PackRecord) => boolean, spaceId: string, accountId: string): Promise<PackResult> {
  const { pack: before, sent, pages: earlier } = await packsOnRecord(issue.id);
  // A create whose answer was lost may have made its page. Found by the title it was sent under and by what the
  // text says of itself, it is used if it holds today's evidence, and otherwise kept on record as an earlier one.
  const found = sent ? await findPage(spaceId, sent.title, api.asUser()) : null;
  const says = found?.body?.storage?.value ?? '';
  const lost = found && !earlier.includes(found.id) && says.includes(packIntegrityNote(issue.key)) ? found : null;
  const usable = lost && says.includes(pack.fingerprint) ? lost : null;
  if (lost && !usable) earlier.push(lost.id);
  // Pressed again for evidence that already has a pack, because its address is missing or the person never heard
  // that it was built: that pack is the answer, unless its page has been deleted since.
  const stands = before && isCurrent(before) ? await standing(before, accountId) : null;
  const same = before && (stands === 'there' || stands === 'closed to you') ? before : null;
  // Finding the space or checking earlier pages can take long enough for another analyst to
  // close the dispute or collect new evidence. Verify both before publishing or reusing a page.
  const latest = await issueForUser(issue.key);
  if (!latest || latest.id !== issue.id || notOpen(latest.status, latest.done) || !(await recordUnchanged(issue.id, original))) {
    return { ok: false, reason: 'The dispute or its evidence changed during the build. Review the latest evidence before trying again.' };
  }
  let record: PackRecord;
  if (same) {
    record = same;
  } else {
    const title = usable?.title ?? `${pack.title} (${pack.builtAt.slice(0, 19).replace('T', ' ')} UTC)`;
    if (!usable) await kvs.set(sentKey(issue.id), { title, earlier } satisfies SentPage);
    const page = usable ?? (await createPage(spaceId, title, packToStorage(pack), api.asUser()));
    record = { pageId: page.id, url: null, title, fingerprint: pack.fingerprint, builtAt: pack.builtAt, builtBy: accountId };
  }
  const others = earlier.filter((id) => id !== record.pageId);
  if (others.length > 0) record = { ...record, earlier: others };
  await kvs.set(packKey(issue.id), record);
  const title = record.title ?? pack.title;

  // The pack stands from here on. What fails below is put in words and never makes the build a failure.
  const missed: string[] = [];
  const attempt = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (e) {
      console.warn(`Pack on ${issue.key}: could not ${what}`, e);
      missed.push(what);
    }
  };
  await kvs.delete(sentKey(issue.id)).catch(() => undefined);
  if (!record.url) {
    await attempt('read the address of its page', async () => {
      const links = (await getPage(record.pageId, api.asUser()))?._links;
      if (!links?.webui) throw new Error('Confluence gave no address');
      const withUrl = { ...record, url: `${links.base ?? ''}${links.webui}` };
      await kvs.set(packKey(issue.id), withUrl);
      record = withUrl;
    });
  }
  // Removal may have swept this dispute while the page was being made; nothing would ever clear these again.
  if (await readStoredRecord(issue.id).then((r) => r === null, () => false)) {
    await forgetPack(issue.id);
    return { ok: false, reason: `This dispute was removed while its pack was being built. If the page "${title}" still exists, delete it in Confluence.` };
  }
  const { url } = record;
  if (url) {
    // Safe to repeat: Jira keeps one link for each globalId.
    await attempt('link it on this work item', async () => {
      const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issue.id}/remotelink`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ globalId: `exhibita-pack-${record.pageId}`, object: { url, title: pack.title } }),
      });
      if (!res.ok) throw new JiraError(`Linking the pack on ${issue.key}`, res.status, await res.text());
    });
  }
  // Not repeated for a pack already on record: nothing tells whether the first one was added.
  if (!same) await attempt('add its comment', () => addComment(issue.id, `Defense pack built: ${pack.title}. ${pack.exhibits.length} exhibits. SHA-256 of the evidence: ${pack.fingerprint}.`, 'internal', api.asUser()));

  const notes = [
    ...(stands === 'closed to you' ? ['Someone else already built the pack for this evidence, and you are not allowed to open its page. Ask them for access.'] : []),
    ...(stands === 'unknown' ? ['Someone else built a pack for this evidence before. Its page was deleted, or you cannot open it, so this one was made.'] : []),
    ...(missed.length > 0 ? [`The pack is built, but Exhibita could not ${missed.join(', or ')}. Its page in Confluence is called "${title}".`] : []),
  ];
  return { ok: true, pack: record, ...(notes.length > 0 ? { note: notes.join(' ') } : {}) };
}
