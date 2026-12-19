// Counts what a call asks of the platform without a clock. Every request waits until nothing else can run, and
// then all that are waiting are answered together: one wave. The number of waves is how many requests had to
// follow one another, which is what takes time on a real site, whatever one request takes there.

import { httpHooks, kvHooks, requests, sqlHooks, type FakeRequest } from './forge';

export interface Waves {
  waves: number;
  /** The text of each SQL request. */
  sql: string[];
  kv: number;
  jira: FakeRequest[];
  /** The most requests of one kind in one wave. */
  peak: { sql: number; kv: number; jira: number };
}

export async function inWaves<T>(run: () => Promise<T>): Promise<Waves & { result: T }> {
  const seen: Waves = { waves: 0, sql: [], kv: 0, jira: [], peak: { sql: 0, kv: 0, jira: 0 } };
  let waiting: (() => void)[] = [];
  let now = { sql: 0, kv: 0, jira: 0 };
  const wait = (kind: keyof typeof now) => new Promise<void>((go) => {
    if (waiting.push(go) === 1) {
      setImmediate(() => {
        for (const k of ['sql', 'kv', 'jira'] as const) seen.peak[k] = Math.max(seen.peak[k], now[k]);
        seen.waves += 1;
        now = { sql: 0, kv: 0, jira: 0 };
        const released = waiting;
        waiting = [];
        for (const g of released) g();
      });
    }
    now[kind] += 1;
  });
  const onSql = (text: string) => { seen.sql.push(text); return wait('sql'); };
  const onKv = () => { seen.kv += 1; return wait('kv'); };
  const onHttp = () => wait('jira');
  const from = requests.length;
  sqlHooks.unshift(onSql); kvHooks.unshift(onKv); httpHooks.unshift(onHttp);
  try {
    const result = await run();
    seen.jira = requests.slice(from);
    return { ...seen, result };
  } finally {
    for (const [hooks, hook] of [[sqlHooks, onSql], [kvHooks, onKv], [httpHooks, onHttp]] as const) (hooks as unknown[]).splice((hooks as unknown[]).indexOf(hook), 1);
  }
}
