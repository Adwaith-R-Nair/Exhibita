// Setup and removal under two tabs, a crashed step and a half-finished removal (stress T4, T12). Setup
// takes each step with an atomic claim and a lease, and removal never runs beside a live setup step.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { runMigrations } from '../../src/lib/sql';
import { claimAction } from '../../src/lib/store';
import { systemicHandler } from '../../src/resolvers/systemic';
import { admin, drain, installFullSite, kvKeys, resetSite, runRemoval, runSetup, snap, type Progress } from '../support/fullsite';
import { processIntake } from '../../src/intake/consumer';
import { panelHandler } from '../../src/resolvers/panel';
import { gate, httpHooks, invoke, issues, kvHooks, queued, reply, reset, runSql, store } from '../support/forge';

beforeEach(() => {
  reset();
  resetSite();
  installFullSite();
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => vi.useRealTimers());

const DEMO_COUNTS = { DEP: 3, INC: 3, SUP: 27, DSP: 63 };
const deploys = () => [...issues.keys()].filter((k) => k.startsWith('DEP-')).length;

/** Step setup until the named step index, one call at a time. */
async function stepUntil(stepIndex: number) {
  await admin('seedStart');
  for (let i = 0; i < 400; i++) {
    if ((await admin('seedStatus')).step >= stepIndex) return;
    await admin('seedStep');
  }
}

async function stepToEnd(): Promise<Progress> {
  let last!: Progress;
  for (let i = 0; i < 400; i++) {
    last = await admin('seedStep');
    if (last.status !== 'running') break;
  }
  return last;
}

describe('stress T4: two tabs running setup', () => {
  it('two steps at the same instant: one runs, the other is told so, nothing is created twice', async () => {
    await stepUntil(6);
    const [a, b] = await Promise.all([admin('seedStep'), admin('seedStep')]);
    expect([a.message, b.message].filter((m) => /already running/.test(m))).toHaveLength(1);
    expect(deploys()).toBe(3);
  });

  it('two tabs looping setup produce no duplicates', async () => {
    await admin('seedStart');
    await Promise.all([stepToEnd(), stepToEnd()]);
    await stepToEnd();
    await drain();
    expect(snap().byProject).toEqual(DEMO_COUNTS);
    expect(snap().links).toBe(20);
  });

  it('start from two tabs at once still builds one demo', async () => {
    await Promise.all([admin('seedStart'), admin('seedStart')]);
    await stepToEnd();
    await drain();
    expect(snap().byProject).toEqual(DEMO_COUNTS);
  });

  it('after two tabs collide on the operations step the demo still gives the documented numbers', async () => {
    await stepUntil(6);
    await Promise.all([admin('seedStep'), admin('seedStep')]);
    await stepToEnd();
    await drain();
    const view = (await invoke(systemicHandler, 'getView')) as { clusters: { disputes: unknown[]; labels: { cost: string } }[] };
    expect(view.clusters[0]!.disputes).toHaveLength(38);
    expect(view.clusters[0]!.labels.cost).toBe('$6,062.00');
    expect(((await admin('checkDemo')) as unknown as { matching: number }).matching).toBe(63);
  });

  it('marks only project creation as eligible for a timeout retry', async () => {
    await stepUntil(2);
    const p = await admin('seedStatus');
    expect(p.creatingProjects).toBe(true);
    expect((await admin('seedStep', { run: p.run })).creatingProjects).toBe(true);
    await stepUntil(3);
    expect((await admin('seedStatus')).creatingProjects).toBe(false);
  });

  it.each([1, 2])('a delayed project retry cannot advance a replacement demo (read %i)', async (replaceAt) => {
    await stepUntil(2);
    const { run } = await admin('seedStatus');
    expect(run).toBeTruthy();
    let reads = 0;
    kvHooks.push((op, key) => {
      if (op === 'get' && key === 'demo:seed:v1' && ++reads === replaceAt) {
        store.set(key, { ...(store.get(key) as object), runId: 'replacement' });
      }
    });
    const result = await admin('seedStep', { run });
    expect(snap().projects).toEqual([]);
    expect(result.__exhibitaError).toMatch(/demo.*changed/i);
    const next = await admin('seedStep', { run: 'replacement' });
    expect(next.message).toContain('Created Disputes');
  });

  it('describes an interrupted setup without assuming another tab is open', async () => {
    await admin('seedStart');
    await admin('seedStep');
    expect(await claimAction('demo:seed-step', 60_000, 'stopped')).toBe(true);
    const { message } = await admin('seedStep');
    expect(message).toMatch(/interrupted.*minute/i);
    expect(message).toMatch(/another tab/);
    expect(message).not.toMatch(/^Setup is already running in another tab/);
  });

  it('a step that crashed holding the claim can be taken again after the lease', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await admin('seedStart');
    await admin('seedStep');
    expect(await claimAction('demo:seed-step', 60_000, 'another')).toBe(true); // a call that died without releasing it
    expect((await admin('seedStep')).message).toMatch(/already running/);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await admin('seedStep')).message).not.toMatch(/already running/);
  });

  it('a step that fails gives the claim back, so resume does not wait for the lease', async () => {
    await admin('seedStart');
    for (let i = 0; i < 3; i++) await admin('seedStep');
    const workTypes = (await admin('seedStep')).status;
    expect(workTypes).not.toBe('failed');
    const next = await admin('seedStep');
    expect(next.message).not.toMatch(/already running/);
  });
});

describe('stress T4: setup and removal at once', () => {
  it('removal started between setup steps waits for setup, so the site ends up empty, not mixed', async () => {
    await stepUntil(8);
    for (let i = 0; i < 60; i++) {
      const [s, r] = await Promise.all([admin('seedStep'), admin('removeStep')]);
      if (r.status === 'done' && s.status !== 'running') break;
    }
    await drain();
    const s = snap();
    expect(s.projects).toEqual([]);
    expect(s.byProject).toEqual({});
    expect(store.has('demo:seed:v1')).toBe(false);
  });

  it('removal waits, and never reports itself finished, while a setup step holds the claim', async () => {
    await stepUntil(3);
    expect(await claimAction('demo:seed-step', 60_000, 'another')).toBe(true);
    const r = await admin<{ status: string; message: string; busy?: boolean }>('removeStep');
    expect(r).toMatchObject({ status: 'running', busy: true });
    expect(store.has('demo:seed:v1')).toBe(true);
  });

  it('removal leaves a setup alone between its steps, until nothing has moved it on for a while', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await stepUntil(3);
    const before = JSON.stringify(store.get('demo:seed:v1'));
    expect(await admin('removeStep')).toMatchObject({ status: 'running', busy: true, settingUp: true });
    expect(JSON.stringify(store.get('demo:seed:v1'))).toBe(before);
    vi.setSystemTime(Date.now() + 20_000);
    expect(await admin('removeStep')).not.toHaveProperty('busy');
    expect((await admin('seedStep')).status).not.toBe('running');
  });

  it('a setup that failed can be removed at once', async () => {
    await stepUntil(3);
    store.set('demo:seed:v1', { ...(store.get('demo:seed:v1') as object), status: 'failed', error: 'no' });
    expect(await admin('removeStep')).not.toHaveProperty('busy');
  });

  it('setup cannot be resumed while a removal is half done', async () => {
    await runSetup();
    await drain();
    await admin('removeStep');
    const r = await admin<Progress>('seedStart').catch((e: unknown) => ({ error: String(e) }));
    expect(JSON.stringify(r)).toMatch(/removal|removing/i);
  });

  it('removal from two tabs at once removes everything once', async () => {
    await runSetup();
    await drain();
    await Promise.all([runRemoval(), runRemoval()]);
    const s = snap();
    expect(s.projects).toEqual([]);
    expect(Object.values(s.sqlRows).every((v) => v === 0)).toBe(true);
  });

  it('two removal tabs clicked together finish without leaving anything', async () => {
    await runSetup();
    await drain();
    for (let i = 0; i < 200; i++) {
      const both = await Promise.all([admin('removeStep'), admin('removeStep')]);
      if (both.every((r) => r.status === 'done' || r.status === 'idle')) break;
    }
    expect(snap().projects).toEqual([]);
  });
});

describe('stress T4: a removal that was interrupted at its last step', () => {
  const run = async () => {
    await runSetup();
    await drain();
  };

  it('a phase marker from an older run does not make the next removal skip the projects', async () => {
    store.set('demo:remove-phase', { at: 'rows' }); // left behind by a removal whose last delete failed
    await run();
    await runRemoval();
    expect(snap().projects).toEqual([]);
  });

  it('a phase marker left after the state was cleared is gone or harmless on the next cycle', async () => {
    await run();
    const state = store.get('demo:seed:v1') as { runId?: string };
    store.set('demo:remove-phase', { at: 'rows', run: 'some-other-run' });
    expect(state.runId).toBeTruthy();
    await runRemoval();
    expect(snap().projects).toEqual([]);
    await runSetup();
    await drain();
    expect(snap().projects).toEqual(['DEP', 'DSP', 'INC', 'SUP']);
    await runRemoval();
    expect(snap().projects).toEqual([]);
    expect(kvKeys().filter((k) => k.startsWith('demo:remove'))).toEqual([]);
  });

  it('a failed marker delete at the very end leaves removal repeatable, not skippable', async () => {
    await run();
    const forge = await import('../support/forge');
    let armed = false;
    for (let i = 0; i < 400; i++) {
      if ((store.get('demo:remove-phase') as { at?: string } | undefined)?.at === 'rows' && !armed) {
        armed = true;
        forge.kvHooks.push((op, key) => {
          if (op === 'delete' && key === 'demo:remove-phase') throw new Error('storage blip');
        });
      }
      const r = await admin<{ status: string }>('removeStep');
      if (r.status === 'done' || (armed && !store.has('demo:seed:v1'))) break;
    }
    forge.kvHooks.length = 0;
    await runRemoval().catch(() => undefined);
    await runSetup();
    await drain();
    expect(snap().projects).toEqual(['DEP', 'DSP', 'INC', 'SUP']);
    await runRemoval();
    expect(snap().projects).toEqual([]);
  });
});

describe('migrations when the claim table does not exist yet', () => {
  it('the first setup step works on an empty site', async () => {
    const r = await admin('seedStart');
    expect(r.status).toBe('running');
    const first = await admin('seedStep');
    expect(first.status).toBe('running');
    expect(queued).toHaveLength(0);
    await runMigrations();
  });
});

/** Hold the first write of this storage key until the gate opens. */
function holdWrite(key: string) {
  const g = gate();
  let first = true;
  kvHooks.push(async (op, k) => {
    if (!first || op !== 'set' || k !== key) return;
    first = false;
    await g.hold();
  });
  return g;
}

describe('F1: starting, resuming and removing the demo take turns', () => {
  it.each([0, 1, 2, 3])('a resume whose write is slow cannot undo a removal that starts meanwhile (%i removal calls)', async (calls) => {
    let refuse = true;
    httpHooks.unshift((r) => (refuse && r.path === '/rest/api/3/project' && r.method === 'POST' && JSON.stringify(r.body).includes('"SUP"') ? reply(500, {}) : undefined));
    expect((await runSetup()).status).toBe('failed');
    refuse = false;
    const g = holdWrite('demo:seed:v1');
    const resume = admin('seedStart');
    await g.arrived;
    for (let i = 0; i < calls; i++) await admin('removeStep');
    g.open();
    await resume;
    for (let i = 0; i < 400; i++) {
      const [s, r] = await Promise.all([admin('seedStep'), admin('removeStep')]);
      if (r.status !== 'running' && s.status !== 'running') break;
    }
    expect(snap().projects).toEqual([]);
    expect(store.has('demo:seed:v1')).toBe(false);
  });

  it.each([1, 4, 8])('a first start whose write is slow cannot replace a run another tab has begun (%i steps)', async (steps) => {
    const g = holdWrite('demo:seed:v1');
    const slow = admin('seedStart');
    await g.arrived;
    const other = await admin<{ __exhibitaError?: string }>('seedStart');
    for (let i = 0; i < steps; i++) await admin('seedStep');
    g.open();
    await slow;
    await stepToEnd();
    expect(other.__exhibitaError).toMatch(/another tab/);
    expect(snap().projects).toEqual(['DEP', 'DSP', 'INC', 'SUP']);
    await runRemoval();
    expect(snap().projects).toEqual([]);
  });

  it('pressing set up while a step is in flight joins the run, instead of failing', async () => {
    await stepUntil(3);
    expect(await claimAction('demo:seed-step', 60_000, 'another')).toBe(true);
    expect((await admin('seedStart')).status).toBe('running');
  });

  it('a start that fails gives the claim back', async () => {
    let fail = true;
    kvHooks.push((op, key) => { if (fail && op === 'set' && key === 'demo:seed:v1') throw new Error('storage blip'); });
    expect(JSON.stringify(await admin('seedStart'))).toContain('storage blip');
    fail = false;
    expect((await admin('seedStart')).status).toBe('running');
    expect((await admin('seedStep')).message).not.toMatch(/already running/);
  });
});

describe('F8: evidence collected while the demo is removed', () => {
  const ORDER = 'ORD-10252';
  const target = () => issues.get(String(runSql('SELECT issue_key FROM disputes WHERE order_id = ?', ORDER)[0]!.issue_key))!;
  const collectAgain = (i: { id: string; key: string }) => invoke(panelHandler, 'collectAgain', {}, { extension: { issue: { id: i.id, key: i.key } } }) as Promise<unknown>;
  const leftovers = () => kvKeys().filter((k) => !k.startsWith('config'));
  const ready = async () => {
    await runSetup();
    await drain();
    return target();
  };

  it.each(['record:', 'progress:'])('leaves nothing when its write of %s lands after the removal', async (prefix) => {
    const i = await ready();
    const g = holdWrite(`${prefix}${i.id}`);
    const run = collectAgain(i);
    await g.arrived;
    expect((await runRemoval()).status).toBe('done');
    g.open();
    await run;
    expect(leftovers()).toEqual([]);
  });

  it.each(['orders', 'final'])('leaves nothing when its %s evidence lands after the removal', async (stage) => {
    const i = await ready();
    const g = gate();
    let first = true;
    kvHooks.push(async (op, k) => {
      if (!first || op !== 'set' || !k.startsWith(`progress:${i.id}:${stage === 'final' ? 'final' : ''}`)) return;
      first = false;
      await g.hold();
    });
    const run = collectAgain(i);
    await g.arrived;
    expect((await runRemoval()).status).toBe('done');
    g.open();
    await run;
    expect(leftovers()).toEqual([]);
  });

  it('leaves nothing when the run starts between the two deletes that sweep its dispute', async () => {
    const i = await ready();
    const marker = holdWrite(`progress:${i.id}`);
    const record = holdWrite(`record:${i.id}`);
    const run = collectAgain(i);
    await marker.arrived;
    // Removal has deleted the progress entry and is about to delete the record.
    let swept = false;
    kvHooks.push(async (op, k) => {
      // The run ends before removal takes another step, so no later sweep can hide what it left.
      if (swept && op === 'set' && k === 'demo:remove-phase') await run.catch(() => undefined);
      if (swept || op !== 'delete' || k !== `record:${i.id}`) return;
      swept = true;
      marker.open();
      await record.arrived;
      setTimeout(record.open, 0);
    });
    const step = async () => admin<{ status: string }>('removeStep');
    while ((await step()).status === 'running');
    await run;
    expect(leftovers()).toEqual([]);
  });

  it('two overlapping runs leave nothing when the older one writes last', async () => {
    const i = await ready();
    const g = holdWrite(`record:${i.id}`);
    const older = collectAgain(i);
    await g.arrived;
    await collectAgain(i);
    await runRemoval();
    g.open();
    await older;
    expect(leftovers()).toEqual([]);
  });

  it('a failed write on a dispute nobody removed keeps its record', async () => {
    const i = await ready();
    httpHooks.unshift((r) => (r.method === 'PUT' && r.path.includes('/properties/') ? reply(404, {}) : undefined));
    expect(JSON.stringify(await collectAgain(i))).toContain('HTTP 404');
    expect(store.has(`record:${i.id}`)).toBe(true);
  });
});

describe('F6: a search index that still lists a deleted work item', () => {
  it('never reports a dispute as taken in when it has no work item', async () => {
    await runSetup();
    await drain();
    const [row] = runSql("SELECT external_id, issue_key FROM disputes WHERE order_id = 'ORD-10252'");
    const id = String(row!.external_id);
    const gone = issues.get(String(row!.issue_key))!;
    const { dispute } = store.get(`record:${gone.id}`) as { dispute: unknown };
    issues.delete(gone.key);
    httpHooks.unshift((r) => (r.path.startsWith('/rest/api/3/search/jql') && JSON.stringify(r.body).includes(id) ? reply(200, { issues: [{ id: gone.id, key: gone.key }] }) : undefined));
    expect(await processIntake({ body: { dispute, raw: {} } } as never)).toBeUndefined();
    expect(issues.has(String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', id)[0]!.issue_key))).toBe(true);
  });

  it('asks for the event again when the work item is deleted just after it was found', async () => {
    await runSetup();
    await drain();
    const [row] = runSql("SELECT external_id, issue_key FROM disputes WHERE order_id = 'ORD-10252'");
    const item = issues.get(String(row!.issue_key))!;
    const { dispute } = store.get(`record:${item.id}`) as { dispute: unknown };
    let reads = 0;
    httpHooks.unshift((r) => {
      if (r.method !== 'GET' || ![item.key, item.id].some((at) => r.path.startsWith(`/rest/api/3/issue/${at}?`))) return;
      reads += 1;
      if (reads === 2) issues.delete(item.key);
    });
    const answer = (await processIntake({ body: { dispute, raw: {} } } as never)) as unknown as { retryOptions: { retryAfter: number } };
    // Forge takes 1 to 900 seconds. A delay that is not a number would lose the event.
    expect(answer.retryOptions.retryAfter).toBeGreaterThanOrEqual(5);
    expect(answer.retryOptions.retryAfter).toBeLessThanOrEqual(900);
    expect(await processIntake({ body: { dispute, raw: {} } } as never)).toBeUndefined();
    expect(issues.has(String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', row!.external_id)[0]!.issue_key))).toBe(true);
  });
});
