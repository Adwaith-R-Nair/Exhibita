// Where dispute records are kept (D-11). The authoritative copy lives in Forge app storage, which only
// this app can write. The work item property is a small copy for JQL and display, and is never trusted on
// its own: anyone who can edit the work item can rewrite it.

import { kvs, WhereConditions } from '@forge/kvs';
import { chunks, mapPool } from '../core/pool';
import { canonicalJson, upToDate, type DisputeRecord } from '../core/record';
import { reconcileRecord, reconcileSettled, replacementFor, type ReconciledRecord } from '../core/record-copy';
import { getIssueId, readDisputeRecord, readRecordCopy, writeDisputeRecord, writeRecordCopy } from './jira';

/** Keyed by issue id, which survives the work item being moved to another project. */
export const storedRecordKey = (issueId: string) => `record:${issueId}`;

/** Exactly what is stored, which is what the work item's copy is compared with. */
const readAsStored = async (issueId: string): Promise<DisputeRecord | null> => (await kvs.get<DisputeRecord>(storedRecordKey(issueId))) ?? null;

// Check the original stored form by immutable work item id after a slow source or page lookup.
// A new collection can change or clear it even if a delayed source response still looks eligible.
export async function recordUnchanged(issueId: string, before: DisputeRecord): Promise<boolean> {
  const now = await readAsStored(issueId);
  return now !== null && canonicalJson(now) === canonicalJson(before);
}

/** Every surface gets its record from here or from loadRecord, so all of them see it in today's terms. */
export async function readStoredRecord(issueId: string): Promise<DisputeRecord | null> {
  const record = await readAsStored(issueId);
  return record && upToDate(record);
}

/**
 * Records per batch, and batches in flight at once. Forge takes 25 keys a batch. It publishes no limit for the
 * answer, only 4 MB for what a batch may write, so a batch stays under that even when every record is at the
 * 240 KiB a value may hold.
 */
const BATCH_KEYS = 16;
const BATCHES = 4;
/** Forge's documentation and its own library name this code differently. */
export const NO_SUCH_KEY = new Set(['NOT_FOUND', 'KEY_NOT_FOUND']);

/**
 * Read many records, by issue id. Forge allows a site 4,000 reads a minute and counts a batch by its combined size,
 * so this costs a fraction of reading them one by one. Null means storage holds no record. One that could not be
 * read is an error, never null: its dispute would silently drop out of the queue or its cluster.
 */
export async function readStoredRecords(issueIds: readonly string[]): Promise<Map<string, DisputeRecord | null>> {
  const batches = await mapPool(chunks([...new Set(issueIds)], BATCH_KEYS), BATCHES, async (ids) => {
    const { successfulKeys, failedKeys } = await kvs.batchGet<DisputeRecord>(ids.map((id) => ({ key: storedRecordKey(id) })));
    const found = new Map(successfulKeys.map((r) => [r.key, upToDate(r.value)]));
    const failed = new Map(failedKeys.map((r) => [r.key, r.error]));
    return mapPool(ids, BATCH_KEYS, async (id): Promise<[string, DisputeRecord | null]> => {
      const key = storedRecordKey(id);
      const error = failed.get(key);
      if (error && !NO_SUCH_KEY.has(error.code)) throw new Error(`Could not read a dispute's record from storage (${key}, ${error.code}): ${error.message}`);
      // A key the answer does not mention is asked for on its own, which says for certain.
      return [id, error ? null : (found.get(key) ?? (await readStoredRecord(id)))];
    });
  });
  return new Map(batches.flat());
}

/**
 * Save the record: app storage first, so a failed write to the work item never leaves an untrusted copy alone. The
 * copy goes by id, here and below: once the work item is deleted, its key can lead to somebody's own (D-52).
 */
export async function saveRecord(issue: { id: string }, record: DisputeRecord): Promise<void> {
  await kvs.set(storedRecordKey(issue.id), record);
  await writeDisputeRecord(issue.id, record);
}

/**
 * Store a dispute's first record and return what is stored now. Create only: two deliveries can reach this at once,
 * and the slower one must not replace what the other stored, which may already say more. A lost answer to this
 * call's own write looks the same, and then the record returned is its own.
 */
export async function saveFirstRecord(issue: { id: string }, record: DisputeRecord): Promise<DisputeRecord> {
  try {
    await kvs.set(storedRecordKey(issue.id), record, { keyPolicy: 'FAIL_IF_EXISTS' });
  } catch (error) {
    const stored = await readStoredRecord(issue.id);
    if (!stored) throw error;
    return stored;
  }
  await writeDisputeRecord(issue.id, record);
  return record;
}

/** Write the work item's copy again if it does not match the stored record: the last save may not have reached it. */
export async function repairCopy(issue: { id: string }): Promise<void> {
  const stored = await readAsStored(issue.id);
  if (!stored || reconcileRecord(stored, await readDisputeRecord(issue.id)).trust !== 'copy-changed') return;
  await writeDisputeRecord(issue.id, stored);
  await followSaves(issue, stored);
}

/** A save made while a copy was written has its own copy, and this one may have landed on top of it: go on until they agree. */
async function followSaves(issue: { id: string }, written: DisputeRecord): Promise<void> {
  for (let now = await readAsStored(issue.id); now && canonicalJson(now) !== canonicalJson(written); now = await readAsStored(issue.id)) {
    await writeDisputeRecord(issue.id, now);
    written = now;
  }
}

/**
 * Load a work item's record and say how far it can be trusted. Only the stored copy is ever returned: in today's
 * terms, and as it is stored, which is what a pack built from it is compared with.
 */
export async function loadRecord(issueKey: string, issueId?: string): Promise<ReconciledRecord & { asStored?: DisputeRecord }> {
  const id = issueId ?? (await getIssueId(issueKey));
  if (!id) return { trust: 'none', record: null };
  const loaded = await reconcileSettled(
    () => Promise.all([readAsStored(id), readDisputeRecord(id)]),
    (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  );
  return loaded.record ? { ...loaded, record: upToDate(loaded.record), asStored: loaded.record } : loaded;
}

/** How far the weekly job has got through the older copies, kept so each run goes on where the last one stopped. */
const COPIES_KEY = 'copies:small';
type CopiesState = { done: true } | { done: false; cursor: string; failed: boolean };
/** Records read per page (each can hold 240 KiB) and how many copies are checked at once. */
const COPY_PAGE = 10;
const COPY_POOL = 4;

/**
 * Replace the full copies earlier versions left on work items, which quote titles and the original event to
 * anyone who can open the work item. One that differs from the stored record goes too, and the panel still reports
 * the difference. Stops when the time is up, and the next run goes on from there; after a failure everything is
 * looked at once more.
 */
export async function replaceOlderCopies(budgetMs: number): Promise<number> {
  const state = await kvs.get<CopiesState>(COPIES_KEY);
  if (state?.done) return 0;
  const until = Date.now() + budgetMs;
  let replaced = 0;
  let failed = state?.failed ?? false;
  let cursor = state?.cursor;
  // Forgotten while this run works, so a cursor that no longer opens a page cannot stop every later run.
  if (state) await kvs.delete(COPIES_KEY);
  do {
    let query = kvs.query().where('key', WhereConditions.beginsWith(storedRecordKey(''))).limit(COPY_PAGE);
    if (cursor) query = query.cursor(cursor);
    const page = await query.getMany<DisputeRecord>();
    await mapPool(page.results, COPY_POOL, async ({ key, value }) => {
      const id = key.slice(storedRecordKey('').length);
      try {
        const small = replacementFor(value, await readRecordCopy(id));
        if (!small) return;
        await writeRecordCopy(id, small);
        await followSaves({ id }, value);
        replaced += 1;
      } catch (error) {
        failed = true;
        console.warn(`Could not replace the older copy of the record on work item ${id}`, error);
      }
    });
    cursor = page.nextCursor;
    if (cursor && Date.now() >= until) {
      await kvs.set(COPIES_KEY, { done: false, cursor, failed } satisfies CopiesState);
      return replaced;
    }
  } while (cursor);
  if (!failed) await kvs.set(COPIES_KEY, { done: true } satisfies CopiesState);
  return replaced;
}
