// Wraps the in-memory Forge so one call, counted across storage, SQL and HTTP, can fail either before it
// takes effect or after it did (the answer is lost).
import * as f from './forge';

export type Mode = 'before' | 'after';
export type Err = 'throw' | 429 | 500 | 403 | 404 | 'timeout';
export const fault = {
  count: 0,
  kinds: [] as string[],
  hit: null as null | { at: number | string; mode: Mode; err: Err },
  fired: false,
  firedKind: '',
};
/** Set `want` and the call that fails is the last one to get through, as when Forge stops a function at its time limit. */
export const dead = { want: false, on: false };
export function resetFault() { fault.count = 0; fault.kinds = []; fault.hit = null; fault.fired = false; fault.firedKind = ''; }
export function arm(at: number | string, mode: Mode, err: Err) { fault.count = 0; fault.hit = { at, mode, err }; fault.fired = false; }
export function disarm() { fault.hit = null; dead.want = false; dead.on = false; }

async function around<T>(kind: string, run: () => Promise<T>, onErr: (e: Err) => T): Promise<T> {
  if (dead.on) return onErr('timeout');
  const n = ++fault.count;
  fault.kinds[n] = kind;
  const h = fault.hit;
  if (!h || fault.fired || (typeof h.at === 'string' ? (h.at.endsWith('$') ? kind !== h.at.slice(0, -1) : !kind.startsWith(h.at)) : h.at !== n)) return run();
  fault.fired = true; fault.firedKind = kind;
  if (h.mode === 'after') await run();
  dead.on = dead.want;
  return onErr(h.err);
}
const thrower = (what: string) => (e: Err): never => { throw new Error(`injected ${what} ${e}`); };

const baseKvs = f.kvsModule.kvs;
export const kvsModule = {
  ...f.kvsModule,
  kvs: {
    ...baseKvs,
    get: (key: string) => around(`kv.get ${key}`, () => baseKvs.get(key), thrower('kv')),
    batchGet: (items: { key: string }[]) => around(`kv.batchGet ${items.length} keys`, () => baseKvs.batchGet(items), thrower('kv')),
    getSecret: (key: string) => around(`kv.getSecret ${key}`, () => baseKvs.getSecret(key), thrower('kv')),
    setSecret: (key: string, value: unknown) => around(`kv.setSecret ${key}`, () => baseKvs.setSecret(key, value), thrower('kv')),
    set: (key: string, value: unknown, options?: { keyPolicy?: string }) => around(`kv.set ${key}`, () => baseKvs.set(key, value, options), thrower('kv')),
    delete: (key: string) => around(`kv.delete ${key}`, () => baseKvs.delete(key), thrower('kv')),
  },
};

const baseSql = f.sqlModule.sql;
export const sqlModule = {
  ...f.sqlModule,
  sql: {
    prepare(text: string) {
      const inner = baseSql.prepare(text);
      const w = { bindParams(...p: unknown[]) { inner.bindParams(...p); return w; }, execute: () => around(`sql ${text.replace(/\s+/g, ' ').slice(0, 60)}`, () => inner.execute(), thrower('sql')) };
      return w;
    },
  },
};

const httpErr = (e: Err): f.FakeResponse => {
  if (e === 'timeout' || e === 'throw') throw new Error('injected http timeout');
  return f.reply(e, { errorMessages: [`injected ${e}`] });
};
const wrapReq = (r: ReturnType<typeof f.apiModule.default.asApp>) => ({
  requestJira: (path: string, init?: never) => around(`http jira ${(init as { method?: string } | undefined)?.method ?? 'GET'} ${path.slice(0, 50)}`, () => r.requestJira(path, init) as Promise<f.FakeResponse>, httpErr),
  requestConfluence: (path: string, init?: never) => around(`http conf ${path.slice(0, 50)}`, () => r.requestConfluence(path, init) as Promise<f.FakeResponse>, httpErr),
});
export const apiModule = {
  ...f.apiModule,
  default: { asApp: () => wrapReq(f.apiModule.default.asApp()), asUser: () => wrapReq(f.apiModule.default.asUser()) },
};
export const rest = f;
