// Random lives of a whole site, with failures, overlapping work and the demo removed and set up again. Whatever the
// order, every surface says the same of a dispute, the submit gate agrees with the sources, and removal deletes
// nothing that is somebody's own (see test/support/life.ts).
//
// LIVES=500 runs a long sweep, LIFE_FROM=1234 LIVES=1 replays one life, LIFE_STEPS sets how long each is.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/faulty')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/faulty')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/faulty')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { disarm } from '../support/faulty';
import { Life, random } from '../support/life';

const LIVES = Number(process.env.LIVES ?? 10);
const FROM = Number(process.env.LIFE_FROM ?? 1);
const STEPS = Number(process.env.LIFE_STEPS ?? 40);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Pauses in the app cost no time, and no clock decides what runs first: a life must replay the same. The app's own
  // time limits are long ones, and never fire.
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0) => setImmediate(ms >= 20_000 ? () => undefined : run)) as never);
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { disarm(); vi.restoreAllMocks(); vi.useRealTimers(); });

/** The app remembers the site's address for as long as it runs. Asked for once here, so that the first life is like any other. */
let asked: Promise<unknown> | undefined;

it.each(Array.from({ length: LIVES }, (_, i) => FROM + i))('life %i', async (seed) => {
  await (asked ??= new Life(0).run(0));
  vi.spyOn(Math, 'random').mockImplementation(random(seed + 7777));
  const life = new Life(seed);
  expect((await life.run(STEPS)).join('\n\n')).toBe('');
  expect(life.seen.judged).toBeGreaterThan(0);
}, 60_000);
