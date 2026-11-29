// Personal data reporting (D-19). About Atlassian users, Exhibita stores only account ids, never names or
// emails: who acted in the audit log and refund queue, who built a defense pack, and who ran a cluster
// action. Atlassian requires apps that store account ids to report them and erase closed accounts' ids.
// The merchant's own customer records (names, emails, order details) are a separate matter: they live in
// the app's Forge SQL tables inside the merchant's site, like the rest of its dispute evidence.

/** What an erased account id is replaced with, so the record of what happened stays but not who did it. */
export const CLOSED_ACCOUNT = 'closed-account';

export interface AccountRef {
  accountId: string;
  /** When the app last stored this id: an ISO time, or a SQL DATETIME as Forge SQL returns it. */
  at: string;
}

export interface ReportedAccount {
  accountId: string;
  updatedAt: string;
}

// Atlassian account ids: 24 hex characters, or a prefix and a uuid such as 712020:3f9c....
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{5,127}$/;

/** Placeholders the app writes when no user is known, and erased ids, are not accounts. */
export const isAccountId = (value: unknown): value is string =>
  typeof value === 'string' && value !== 'unknown' && value !== CLOSED_ACCOUNT && ACCOUNT_ID.test(value);

/** Forge SQL gives DATETIME as "2026-11-29 10:00:00.000" in UTC; KVS records hold ISO strings. */
function toIso(at: string): string | null {
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/.test(at.trim());
  const sqlTime = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(at) && !zoned ? `${at.trim().replace(' ', 'T')}Z` : at.trim().replace(' ', 'T');
  const ms = Date.parse(sqlTime);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** One entry per account, with the latest time it was stored, in a stable order. */
export function accountsToReport(refs: readonly AccountRef[]): ReportedAccount[] {
  const latest = new Map<string, string>();
  for (const ref of refs) {
    if (!isAccountId(ref.accountId)) continue;
    const at = toIso(ref.at);
    if (!at) continue;
    const seen = latest.get(ref.accountId);
    if (!seen || at > seen) latest.set(ref.accountId, at);
  }
  return [...latest.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([accountId, updatedAt]) => ({ accountId, updatedAt }));
}

/** The KVS records that hold an account id under a known field. */
export interface PackLike {
  builtAt?: string;
  builtBy?: string;
}
export type ClusterActionsLike = Record<string, { at?: string; by?: string } | undefined>;

export function refsFromPack(pack: PackLike | null | undefined): AccountRef[] {
  return pack?.builtBy && pack.builtAt ? [{ accountId: pack.builtBy, at: pack.builtAt }] : [];
}

export function refsFromClusterActions(actions: ClusterActionsLike | null | undefined): AccountRef[] {
  return Object.values(actions ?? {}).flatMap((a) => (a?.by && a.at ? [{ accountId: a.by, at: a.at }] : []));
}

/** The pack with a closed account's id erased, or null when nothing changes. */
export function erasePack<T extends PackLike>(pack: T, closed: ReadonlySet<string>): T | null {
  return pack.builtBy && closed.has(pack.builtBy) ? { ...pack, builtBy: CLOSED_ACCOUNT } : null;
}

/** The cluster actions with closed accounts' ids erased, or null when nothing changes. */
export function eraseClusterActions<T extends ClusterActionsLike>(actions: T, closed: ReadonlySet<string>): T | null {
  let changed = false;
  const out: ClusterActionsLike = {};
  for (const [name, action] of Object.entries(actions)) {
    if (action?.by && closed.has(action.by)) {
      out[name] = { ...action, by: CLOSED_ACCOUNT };
      changed = true;
    } else out[name] = action;
  }
  return changed ? (out as T) : null;
}
