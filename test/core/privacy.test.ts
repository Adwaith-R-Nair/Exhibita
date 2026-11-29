import { describe, expect, it } from 'vitest';
import {
  accountsToReport,
  CLOSED_ACCOUNT,
  eraseClusterActions,
  erasePack,
  isAccountId,
  refsFromClusterActions,
  refsFromPack,
} from '../../src/core/privacy';

// Atlassian's published closed test account, and two ordinary-looking ids.
const CLOSED = '5be24ba3f91c106033269289';
const A = '5b10a2844c20165700ede21g';
const B = '712020:3f9c1d2e-0b7a-4c1e-9d2f-1a2b3c4d5e6f';

describe('isAccountId', () => {
  it('accepts both account id shapes', () => {
    expect(isAccountId(A)).toBe(true);
    expect(isAccountId(B)).toBe(true);
  });

  it('rejects placeholders, erased ids and junk', () => {
    for (const v of ['unknown', CLOSED_ACCOUNT, '', 'a b c d e f', null, 42]) expect(isAccountId(v)).toBe(false);
  });
});

describe('accountsToReport', () => {
  it('reports each account once, with the latest time it was stored', () => {
    expect(
      accountsToReport([
        { accountId: B, at: '2026-11-20T10:00:00.000Z' },
        { accountId: A, at: '2026-11-21 09:30:00.000' },
        { accountId: B, at: '2026-11-28T08:00:00.000Z' },
        { accountId: A, at: '2026-11-01T00:00:00.000Z' },
      ]),
    ).toEqual([
      { accountId: A, updatedAt: '2026-11-21T09:30:00.000Z' },
      { accountId: B, updatedAt: '2026-11-28T08:00:00.000Z' },
    ]);
  });

  it('reads Forge SQL DATETIME values as UTC', () => {
    expect(accountsToReport([{ accountId: A, at: '2026-11-29 23:59:59.123' }])[0]?.updatedAt).toBe('2026-11-29T23:59:59.123Z');
  });

  it('skips placeholders and unreadable times', () => {
    expect(
      accountsToReport([
        { accountId: 'unknown', at: '2026-11-20T10:00:00.000Z' },
        { accountId: CLOSED_ACCOUNT, at: '2026-11-20T10:00:00.000Z' },
        { accountId: A, at: 'not a time' },
      ]),
    ).toEqual([]);
  });
});

describe('KVS records', () => {
  const pack = { pageId: '1', builtAt: '2026-11-29T10:00:00.000Z', builtBy: CLOSED };
  const actions = {
    accepted: { at: '2026-11-28T10:00:00.000Z', by: A, count: 6 },
    costBug: { at: '2026-11-29T10:00:00.000Z', by: CLOSED, key: 'PAY-9' },
  };

  it('finds the account ids they hold', () => {
    expect(refsFromPack(pack)).toEqual([{ accountId: CLOSED, at: pack.builtAt }]);
    expect(refsFromPack(null)).toEqual([]);
    expect(refsFromClusterActions(actions).map((r) => r.accountId)).toEqual([A, CLOSED]);
    expect(refsFromClusterActions({})).toEqual([]);
  });

  it('erases only closed accounts and keeps what happened', () => {
    const closed = new Set([CLOSED]);
    expect(erasePack(pack, closed)).toEqual({ ...pack, builtBy: CLOSED_ACCOUNT });
    expect(eraseClusterActions(actions, closed)).toEqual({ accepted: actions.accepted, costBug: { ...actions.costBug, by: CLOSED_ACCOUNT } });
  });

  it('returns null when nothing changes, so nothing is rewritten', () => {
    const closed = new Set(['someone-else-entirely']);
    expect(erasePack(pack, closed)).toBeNull();
    expect(eraseClusterActions(actions, closed)).toBeNull();
  });
});

describe('accountsToReport: times that already carry a zone', () => {
  it('reads SQL-style times with a zone instead of dropping the account', () => {
    expect(accountsToReport([{ accountId: A, at: '2026-11-29 10:00:00+00:00' }])[0]?.updatedAt).toBe('2026-11-29T10:00:00.000Z');
    expect(accountsToReport([{ accountId: A, at: '2026-11-29 10:00:00.000Z' }])[0]?.updatedAt).toBe('2026-11-29T10:00:00.000Z');
  });
});
