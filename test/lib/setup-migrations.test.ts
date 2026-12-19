// The real migration runner from @forge/sql: a change and its checkpoint are two requests, and a site can stop
// between any two of them, or have several runs going at once.

import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);

import { SETUP_UNFINISHED_MESSAGE } from '../../src/core/schema-retry';
import { takeStepClaim } from '../../src/lib/seed';
import { execSql, MIGRATIONS, MIGRATION_RUN_STALE_MS, runMigrations } from '../../src/lib/sql';
import { kvHooks, reset, runSql, sqlHooks, store } from '../support/forge';

beforeEach(() => reset());
afterEach(() => vi.useRealTimers());

it.each([['v009_orders_payer_identity'], ['v010_charges_amount_refunded'], ['v014_disputes_longer_ids'], ['v015_action_claims_owner']])('%s can be repeated when its checkpoint was lost', async (lost) => {
  const { MigrationRunner } = createRequire(import.meta.url)('../../node_modules/@forge/sql/out/migration.js');
  const done: string[] = [];
  const columns = new Set<string>();
  let failed = false;
  const client = {
    async executeDDL(q: string) {
      if (/^SELECT/.test(q)) return { rows: done.map((name, id) => ({ id, name, migratedAt: 0 })) };
      const table = /ALTER TABLE (\w+)/.exec(q)?.[1];
      for (const m of table ? q.matchAll(/ADD COLUMN (IF NOT EXISTS )?(\w+)/g) : []) {
        const column = `${table}.${m[2]}`;
        if (columns.has(column) && !m[1]) throw new Error(`Duplicate column name '${m[2]}'`);
        columns.add(column);
      }
      return { rows: [] };
    },
    prepare() {
      let name: string;
      const s = {
        bindParams: (x: string) => { name = x; return s; },
        execute: async () => {
          if (name === lost && !failed) { failed = true; throw new Error('timeout'); }
          done.push(name);
        },
      };
      return s;
    },
  };
  const results: string[] = [];
  for (let i = 0; i < 2; i++) {
    const runner = new MigrationRunner(client);
    for (const [name, ddl] of MIGRATIONS) runner.enqueue(name, ddl);
    results.push(await runner.run().then(() => 'ok', () => 'failed'));
  }
  expect(results).toEqual(['failed', 'ok']);
});

it('the owner column is there after the migrations', async () => {
  await runMigrations();
  expect(runSql('SELECT owner FROM action_claims')).toEqual([]);
});

const NAMES = MIGRATIONS.map(([name]) => name).sort();
const recorded = () => [...new Set(runSql('SELECT name FROM __migrations').map((r) => String(r.name)))].sort();
const schema = () => runSql("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").flatMap(({ name }) => runSql(`SELECT name FROM pragma_table_info('${String(name)}') ORDER BY name`).map((c) => `${String(name)}.${String(c.name)}`));
/** Count the requests, let other work run between them, and refuse the 26th schema change, as Forge does in one minute. */
function site(limit = 25) {
  const seen = { all: 0, ddl: 0 };
  sqlHooks.push(async (_text, _params, ddl) => {
    seen.all++;
    await new Promise((r) => setImmediate(r));
    if (ddl && ++seen.ddl > limit) throw new Error('Rate limit exceeded: DDL');
  });
  return seen;
}

/** Start a run and stop its function at this request: nothing after it ran, not even a clean-up. */
async function killRun(at: number): Promise<void> {
  let n = 0;
  await new Promise<void>((stopped) => {
    sqlHooks.push(() => {
      if (++n !== at) return;
      stopped();
      return new Promise<void>(() => undefined);
    });
    void runMigrations().catch(() => undefined);
  });
  sqlHooks.length = 0;
}
const runEntries = () => [...store.keys()].filter((k) => k.startsWith('migrations:run'));

describe('a run that stops part way', () => {
  it.each(['refused', 'killed'])('is finished by the next one, whichever request it stopped at (%s)', async (how) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const seen = site();
    await runMigrations();
    const whole = schema();
    const total = seen.all;
    expect(total).toBeGreaterThan(2 * MIGRATIONS.length);
    for (let at = 1; at <= total; at++) {
      reset();
      let n = 0;
      let stopped!: () => void;
      const stop = new Promise<void>((r) => (stopped = r));
      sqlHooks.push(() => {
        if (++n !== at) return;
        stopped();
        if (how === 'refused') throw new Error('timeout');
        return new Promise<void>(() => undefined); // the function was stopped: nothing after this request ran, not even a clean-up
      });
      const run = runMigrations().catch(() => undefined);
      await (how === 'refused' ? run : stop);
      sqlHooks.length = 0;
      if (how === 'killed') vi.setSystemTime(Date.now() + MIGRATION_RUN_STALE_MS);
      await runMigrations();
      expect([at, recorded()]).toEqual([at, NAMES]);
      expect(schema()).toEqual(whole);
    }
  });
});

describe('runs at once', () => {
  it.each([[2], [4]])('%i runs on a fresh install all end well inside the limit of 25 schema changes', async (runs) => {
    site();
    const results = await Promise.all(Array.from({ length: runs }, () => runMigrations()));
    for (const names of results) expect([...names].sort()).toEqual(NAMES);
    expect(recorded()).toEqual(NAMES);
  });

  it.each(['fresh', 'upgrade'])('a delayed caller does not start another schema run after the first finishes (%s)', async (kind) => {
    if (kind === 'upgrade') {
      await runMigrations();
      runSql('DELETE FROM __migrations WHERE name = ?', MIGRATIONS.at(-1)![0]);
    }
    const seen = site();
    let firstRun: number | undefined;
    let delayed = false;
    kvHooks.push(async (op, key) => {
      if (delayed || op !== 'set' || key !== 'migrations:run') return;
      // The page has read the old list. The install event finishes before the page gets the lock.
      delayed = true;
      await runMigrations();
      firstRun = seen.ddl;
    });
    const completed = await runMigrations();
    expect(firstRun).toBeGreaterThan(0);
    expect(seen.ddl).toBe(firstRun);
    expect([...completed].sort()).toEqual(NAMES);
    expect(runEntries()).toEqual([]);
  });

  it('the queries one page load starts together all work when the install event has not arrived', async () => {
    site();
    expect(await Promise.all([execSql('SELECT * FROM disputes'), execSql('SELECT * FROM outcomes'), execSql('SELECT * FROM refund_queue')])).toEqual([{ rows: [] }, { rows: [] }, { rows: [] }]);
  });

  it('another run takes over when the first one fails', async () => {
    let n = 0;
    sqlHooks.push(async () => {
      await new Promise((r) => setImmediate(r));
      if (++n === 12) throw new Error('timeout');
    });
    const results = await Promise.allSettled([runMigrations(), runMigrations()]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(recorded()).toEqual(NAMES);
  });

  it('a failed lock read does not erase another run when SQL also fails', async () => {
    const owner = { owner: 'installer', at: Date.now() };
    store.set('migrations:run', owner);
    kvHooks.push((op) => {
      if (op === 'get') throw new Error('temporary read failure');
    });
    site(0);
    await expect(runMigrations()).rejects.toThrow();
    expect(store.get('migrations:run')).toEqual(owner);
  });

  it('one missed lock read keeps overlapping calls within the schema limit', async () => {
    const seen = site();
    let missed = false;
    kvHooks.push((op) => {
      if (op === 'get' && !missed) {
        missed = true;
        throw new Error('temporary read failure');
      }
    });
    const answers = await Promise.all([runMigrations(), runMigrations()]);
    expect(missed).toBe(true);
    expect(seen.ddl).toBeLessThanOrEqual(25);
    for (const answer of answers) expect([...answer].sort()).toEqual(NAMES);
    expect(runEntries()).toEqual([]);
  });

  it('works without app storage, which only keeps the runs apart', async () => {
    kvHooks.push(() => { throw new Error('storage is down'); });
    expect([...(await runMigrations())].sort()).toEqual(NAMES);
  });
});

describe('after a killed run', () => {
  const QUERIES = ['SELECT * FROM disputes', 'SELECT * FROM outcomes', 'SELECT * FROM refund_queue'];
  const pageLoad = () => Promise.all(QUERIES.map((q) => execSql(q)));

  // 500 ms short: the queries are already waiting when the entry gets old enough.
  it.each([[1, 0], [1, -500], [3, 0]])('one of the queries of a page load takes over, and the others wait for it (%i killed, %i ms)', async (killed, early) => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    for (let i = 0; i < killed; i++) {
      if (i > 0) vi.setSystemTime(Date.now() + MIGRATION_RUN_STALE_MS);
      await killRun(5);
    }
    vi.setSystemTime(Date.now() + MIGRATION_RUN_STALE_MS + early);
    const seen = site();
    kvHooks.push(() => new Promise((r) => setTimeout(r, 2)));
    expect(await pageLoad()).toEqual([{ rows: [] }, { rows: [] }, { rows: [] }]);
    expect(recorded()).toEqual(NAMES);
    expect(seen.ddl).toBeLessThanOrEqual(25);
    expect(runEntries()).toEqual([]);
  });

  it('a take-over that fails leaves the next one to a single run too', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await killRun(5);
    vi.setSystemTime(Date.now() + MIGRATION_RUN_STALE_MS);
    site(3);
    await expect(runMigrations()).rejects.toThrow();
    sqlHooks.length = 0;
    site();
    expect(await pageLoad()).toEqual([{ rows: [] }, { rows: [] }, { rows: [] }]);
    expect(runEntries()).toEqual([]);
  });

  it('a press that has to wait for it ends inside the 25 seconds a page request has, in plain words', async () => {
    vi.useFakeTimers();
    await killRun(5);
    const from = Date.now();
    let ended: { message: string; after: number } | undefined;
    const press = takeStepClaim().then(() => 'claimed', (e: Error) => e.message).then((message) => { ended = { message, after: Date.now() - from }; });
    for (let i = 0; i < 400 && !ended; i++) await vi.advanceTimersByTimeAsync(250);
    await press;
    expect(ended!.after).toBeLessThanOrEqual(20_000);
    expect(ended!.message).toBe(SETUP_UNFINISHED_MESSAGE);
    // Once the dead run's entry is old enough, the same press works.
    vi.setSystemTime(from + MIGRATION_RUN_STALE_MS);
    expect(await takeStepClaim()).toEqual(expect.any(String));
  });

  it('a direct run that gives up waiting says so in plain words too', async () => {
    vi.useFakeTimers();
    await killRun(5);
    const answer = runMigrations().catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await answer).toBe(SETUP_UNFINISHED_MESSAGE);
  });
});

describe('an install that is up to date', () => {
  it('makes no schema change request, even when a query names a table that does not exist', async () => {
    await runMigrations();
    const seen = site(0);
    expect([...(await runMigrations())].sort()).toEqual(NAMES);
    await expect(execSql('SELECT * FROM no_such_table')).rejects.toThrow(/doesn't exist/);
    expect(seen.ddl).toBe(0);
  });

  it('does not take a failed read of the list for a fresh install', async () => {
    await runMigrations();
    const seen = site();
    sqlHooks.push((text) => { if (/__migrations/.test(text)) throw new Error('Rate limit exceeded'); });
    await expect(runMigrations()).rejects.toThrow('Rate limit');
    expect(seen.ddl).toBe(0);
  });
});

describe('a query while the tables cannot be made yet', () => {
  it('says so in plain words', async () => {
    site(3);
    await expect(execSql('SELECT * FROM disputes')).rejects.toThrow('Exhibita is still setting up its tables on this site. Try again in a minute.');
  });

  it('still answers when its own table was made before the run failed', async () => {
    site(12);
    expect(await execSql('SELECT * FROM orders')).toEqual({ rows: [] });
  });
});
