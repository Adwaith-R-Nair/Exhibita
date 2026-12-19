// Reports the Atlassian account ids Exhibita stores and erases closed accounts' ids (D-19). Runs weekly
// from a scheduled trigger, Atlassian's default reporting cycle, and once from Run checks.

import { privacy } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import {
  accountsToReport,
  CLOSED_ACCOUNT,
  eraseClusterActions,
  erasePack,
  refsFromClusterActions,
  refsFromPack,
  type AccountRef,
  type ClusterActionsLike,
  type PackLike,
} from '../core/privacy';
import { replaceOlderCopies } from './records';
import { execSql } from './sql';

/** The KVS prefixes whose records hold an account id. Keys are defined in lib/pack and lib/systemic. */
const PACKS = 'pack:';
const CLUSTERS = 'cluster:';

async function* entries<T>(prefix: string): AsyncGenerator<{ key: string; value: T }> {
  let cursor: string | undefined;
  do {
    let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) query = query.cursor(cursor);
    const page = await query.getMany<T>();
    yield* page.results;
    cursor = page.nextCursor;
  } while (cursor);
}

async function storedAccounts(): Promise<AccountRef[]> {
  const refs: AccountRef[] = [];
  const audit = await execSql<{ actor: string; at: unknown }>('SELECT actor, MAX(at) AS at FROM audit_log GROUP BY actor');
  refs.push(...audit.rows.map((r) => ({ accountId: r.actor, at: String(r.at) })));
  const queue = await execSql<{ queued_by: string; at: unknown }>('SELECT queued_by, MAX(queued_at) AS at FROM refund_queue GROUP BY queued_by');
  refs.push(...queue.rows.map((r) => ({ accountId: r.queued_by, at: String(r.at) })));
  for await (const e of entries<PackLike>(PACKS)) refs.push(...refsFromPack(e.value));
  for await (const e of entries<ClusterActionsLike>(CLUSTERS)) refs.push(...refsFromClusterActions(e.value));
  return refs;
}

async function erase(closed: ReadonlySet<string>): Promise<void> {
  for (const id of closed) {
    await execSql('UPDATE audit_log SET actor = ? WHERE actor = ?', CLOSED_ACCOUNT, id);
    await execSql('UPDATE refund_queue SET queued_by = ? WHERE queued_by = ?', CLOSED_ACCOUNT, id);
  }
  for await (const e of entries<PackLike>(PACKS)) {
    const erased = erasePack(e.value, closed);
    if (erased) await kvs.set(e.key, erased);
  }
  for await (const e of entries<ClusterActionsLike>(CLUSTERS)) {
    const erased = eraseClusterActions(e.value, closed);
    if (erased) await kvs.set(e.key, erased);
  }
}

export interface PrivacyReport {
  reported: number;
  closed: number;
}

export async function reportPersonalData(): Promise<PrivacyReport> {
  const accounts = accountsToReport(await storedAccounts());
  // Accounts with no change are left out of the reply; "updated" needs nothing, as no profile data is stored.
  const updates = await privacy.reportPersonalData(accounts).catch(async (failure: unknown) => {
    // The library rejects with the HTTP response itself, not an Error.
    if (failure instanceof Error) throw failure;
    const res = failure as { status?: number; text?: () => Promise<string> };
    const body = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    throw new Error(`Atlassian's personal data reporting API answered HTTP ${res.status ?? '?'}: ${body.slice(0, 300)}`);
  });
  const closed = new Set(updates.filter((u) => u.status === 'closed').map((u) => u.accountId));
  if (closed.size > 0) await erase(closed);
  return { reported: accounts.length, closed: closed.size };
}

/** How long the weekly job may spend replacing older copies. It has 120 seconds in all (manifest.yml). */
const COPIES_MS = 60_000;

/** Scheduled trigger handler. A failure in one half never stops the other. */
export async function reportAccounts(): Promise<void> {
  try {
    const result = await reportPersonalData();
    console.log(`Personal data reporting: ${result.reported} accounts reported, ${result.closed} closed and erased`);
  } finally {
    const replaced = await replaceOlderCopies(COPIES_MS).catch((error: unknown) => console.error('Could not replace older copies of dispute records', error));
    if (replaced) console.log(`Replaced the older copy of the record on ${replaced} work items`);
  }
}
