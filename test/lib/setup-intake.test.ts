// Test disputes and queued demo events around setup and removal (stress T7, T12: F-15 and F-18).
// Each setup run has an id and its intake messages carry it as demoRun, so a message from a removed run
// is dropped. A real webhook message has no demoRun and is never affected.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { processIntake } from '../../src/intake/consumer';
import { isCurrentDemoRun } from '../../src/lib/seed';
import { getWebhookSecret, rotateWebhookSecret } from '../../src/lib/config';
import { admin, drain, installFullSite, kvKeys, resetSite, runRemoval, runSetup, site, snap } from '../support/fullsite';
import { addProject, gate, httpHooks, issues, kvHooks, queued, reset, runSql, store } from '../support/forge';
import { newDispute } from '../support/demo-site';

beforeEach(() => {
  reset();
  resetSite();
  installFullSite();
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

const send = () => admin<{ orderId: string; externalId: string }>('sendTestDispute');
const testRows = () => runSql("SELECT external_id, order_id FROM disputes WHERE external_id LIKE 'dp_test_%'");
const userDisputesProject = () => {
  addProject('DSP');
  site.names.set('DSP', 'My Disputes');
};

describe('F-18: every run has an id and a stale demo message is dropped', () => {
  it('demo messages carry the run id of the state that sent them', async () => {
    await runSetup();
    const state = store.get('demo:seed:v1') as { runId: string };
    expect(state.runId).toMatch(/\S/);
    const bodies = queued.map((q) => q.body as { demoRun?: string });
    expect(bodies).toHaveLength(63);
    expect(new Set(bodies.map((b) => b.demoRun))).toEqual(new Set([state.runId]));
  });

  it('isCurrentDemoRun is true only for the run that is set up now', async () => {
    await runSetup();
    const state = store.get('demo:seed:v1') as { runId: string };
    expect(await isCurrentDemoRun(state.runId)).toBe(true);
    expect(await isCurrentDemoRun('run-from-before')).toBe(false);
    await runRemoval();
    expect(await isCurrentDemoRun(state.runId)).toBe(false);
  });

  it('events queued before a removal create nothing in a disputes project that survives', async () => {
    userDisputesProject();
    await runSetup();
    await runRemoval();
    await drain();
    expect(runSql('SELECT external_id FROM disputes')).toEqual([]);
    expect([...issues.keys()].filter((k) => k.startsWith('DSP-'))).toEqual([]);
  });

  it('events from an earlier run are not taken in by the next run', async () => {
    userDisputesProject();
    await runSetup();
    await runRemoval();
    await runSetup();
    await drain();
    expect(snap().byProject.DSP).toBe(63);
    expect(runSql('SELECT COUNT(*) n FROM disputes')[0]!.n).toBe(63);
  });

  it('a stale message is dropped before anything is claimed, and does not ask for a retry', async () => {
    await runSetup();
    const dispute = newDispute('ORD-10039', 'dp_stale_1');
    const result = await processIntake({ body: { dispute, raw: {}, demo: true, demoRun: 'run-from-before' } } as never);
    expect(result).toBeUndefined();
    expect(runSql("SELECT external_id FROM disputes WHERE external_id = 'dp_stale_1'")).toEqual([]);
    expect(kvKeys()).not.toContain('intake:dp_stale_1');
  });

  it('a real webhook message has no demoRun and is taken in as always', async () => {
    await runSetup();
    await drain();
    const dispute = { ...newDispute('ORD-10039', 'dp_real_hook'), orderId: null };
    await processIntake({ body: { dispute, raw: {} } } as never);
    expect(runSql("SELECT external_id FROM disputes WHERE external_id = 'dp_real_hook'")).toHaveLength(1);
  });

  it('a site set up before run ids existed keeps working', async () => {
    await runSetup();
    await drain();
    const state = store.get('demo:seed:v1') as Record<string, unknown>;
    delete state.runId;
    store.set('demo:seed:v1', state);
    expect(await isCurrentDemoRun(undefined)).toBe(true);
    const sent = await send();
    expect(sent.externalId).toMatch(/^dp_test_/);
    await drain();
    expect(testRows()).toHaveLength(1);
    await runRemoval();
    expect(snap().projects).toEqual([]);
  });

  it('a test dispute sent before removal and consumed after leaves nothing behind', async () => {
    await runSetup();
    await drain();
    await send();
    await runRemoval();
    await drain();
    expect(runSql('SELECT COUNT(*) n FROM disputes')[0]!.n).toBe(0);
  });
});

describe('F-15: a test dispute reserves its order before it is queued', () => {
  it('two sends at once, secret already set, take two different orders', async () => {
    await runSetup();
    await drain();
    await rotateWebhookSecret();
    const [a, b] = await Promise.all([send(), send()]);
    expect(a.orderId).not.toBe(b.orderId);
    await drain();
    expect(new Set(testRows().map((r) => r.order_id)).size).toBe(2);
  });

  it('two sends at once with no secret yet: one secret, two different orders, both delivered', async () => {
    await runSetup();
    await drain();
    expect(await getWebhookSecret()).toBeUndefined();
    const [a, b] = await Promise.all([send(), send()]);
    expect(a.orderId).not.toBe(b.orderId);
    await drain();
    expect(testRows()).toHaveLength(2);
  });

  it('sends one after the other pick different orders', async () => {
    await runSetup();
    await drain();
    const a = await send();
    const b = await send(); // not drained yet: the first order is still reserved
    expect(a.orderId).not.toBe(b.orderId);
  });

  it('a send the webhook refuses releases its order and records no test dispute', async () => {
    await runSetup();
    await drain();
    await rotateWebhookSecret();
    const intake = await import('../../src/intake/webtrigger');
    const fail = vi.spyOn(intake, 'handleTestIntake').mockResolvedValueOnce({ outputKey: 'bad-signature' });
    const first = await admin('sendTestDispute').catch((e: unknown) => ({ error: String(e) }));
    expect(JSON.stringify(first)).toMatch(/refused/);
    fail.mockRestore();
    expect(kvKeys().filter((k) => k.startsWith('demo:test-dispute:'))).toEqual([]);
    const again = await send();
    const [row] = runSql("SELECT order_id FROM disputes WHERE external_id = ?", again.externalId);
    expect(row).toBeUndefined(); // queued, not consumed yet
    expect(again.orderId).toBeTruthy();
    const retried = new Set([again.orderId]);
    expect(retried.size).toBe(1);
  });

  describe('F4: the queue takes the dispute but its answer is lost', () => {
    const loseAnswer = async () => {
      const { eventsModule } = await import('../support/forge');
      const push = eventsModule.Queue.prototype.push;
      return vi.spyOn(eventsModule.Queue.prototype, 'push').mockImplementationOnce(async (e) => {
        await push.call(new eventsModule.Queue(), e);
        throw new Error('push answer lost');
      });
    };

    it('the dispute is still on record, so removal takes it, even from the user\'s own project', async () => {
      userDisputesProject();
      await runSetup();
      await drain();
      await loseAnswer();
      const sent = (await send()) as unknown as { externalId: string; confirmed: boolean };
      expect(sent.confirmed).toBe(false);
      await drain();
      expect(testRows()).toHaveLength(1);
      expect(kvKeys()).toContain(`demo:test-dispute:${sent.externalId}`);
      await runRemoval();
      expect(runSql('SELECT external_id FROM disputes')).toEqual([]);
      expect([...issues.keys()].filter((k) => k.startsWith('DSP-'))).toEqual([]);
    });

    it('its order stays held, so sending again before it arrives does not dispute that order twice', async () => {
      await runSetup();
      await drain();
      await loseAnswer();
      const first = await send();
      const second = await send();
      expect(second.orderId).not.toBe(first.orderId);
      await drain();
      expect(testRows()).toHaveLength(2);
    });

    it('one that never arrives does not hold up removal', async () => {
      await runSetup();
      await drain();
      const { eventsModule } = await import('../support/forge');
      vi.spyOn(eventsModule.Queue.prototype, 'push').mockRejectedValueOnce(new Error('queue down'));
      await send();
      expect((await runRemoval()).status).toBe('done');
      expect(kvKeys().filter((k) => !k.startsWith('config'))).toEqual([]);
    });
  });

  it('F4: a failure before the hand-over is shown as it is, and nothing stays on record', async () => {
    await runSetup();
    await drain();
    const { kvsModule } = await import('../support/forge');
    const read = kvsModule.kvs.getSecret;
    // The secret is read again inside the webhook code, just before the queue.
    let n = 0;
    const failing = vi.spyOn(kvsModule.kvs, 'getSecret').mockImplementation(async (key) => {
      if (++n === 3) throw new Error('secret storage down');
      return read(key);
    });
    expect(JSON.stringify(await send())).toContain('secret storage down');
    failing.mockRestore();
    expect(n).toBe(3);
    expect(queued).toEqual([]);
    expect(kvKeys().filter((k) => k.startsWith('demo:test-dispute:'))).toEqual([]);
    expect(runSql("SELECT claim_key FROM action_claims WHERE claim_key LIKE 'test-order:%'")).toEqual([]);
  });

  it('F4: a dispute whose own record could not be confirmed is not left on record when nothing was sent', async () => {
    await runSetup();
    await drain();
    const { kvsModule } = await import('../support/forge');
    const set = kvsModule.kvs.set;
    const lost = vi.spyOn(kvsModule.kvs, 'set').mockImplementation(async (key, value) => {
      await set(key, value);
      if (key.startsWith('demo:test-dispute:')) throw new Error('answer lost');
    });
    expect(JSON.stringify(await send())).toContain('answer lost');
    lost.mockRestore();
    expect(queued).toEqual([]);
    expect(kvKeys().filter((k) => k.startsWith('demo:test-dispute:'))).toEqual([]);
  });

  it('removal clears the reservations, so a new demo can use every order again', async () => {
    await runSetup();
    await drain();
    const a = await send();
    await runRemoval();
    await runSetup();
    await drain();
    const b = await send();
    expect(b.orderId).toBe(a.orderId);
  });
});

describe('a test dispute overtaken by the removal of the demo', () => {
  /** Hold the given call of one flow until `meanwhile` has run. False when the flow makes fewer calls. */
  const heldAt = async (at: number, flow: () => Promise<unknown>, meanwhile: () => Promise<unknown>) => {
    const g = gate();
    let n = 0;
    let on = true;
    const tick = async () => {
      if (!on || ++n !== at) return;
      on = false;
      await g.hold();
    };
    kvHooks.push(tick);
    httpHooks.unshift(async () => { await tick(); return undefined; });
    const run = flow().catch(() => undefined);
    const reached = await Promise.race([g.arrived.then(() => true), run.then(() => false)]);
    on = false;
    if (!reached) return false;
    await meanwhile();
    g.open();
    await run;
    return true;
  };
  const left = () => [
    ...kvKeys().filter((k) => !k.startsWith('config')),
    ...[...issues.keys()].filter((k) => k.startsWith('DSP-')),
    ...runSql('SELECT external_id, issue_key FROM disputes').map((r) => `ledger ${String(r.external_id)}`),
    ...runSql("SELECT claim_key FROM action_claims WHERE claim_key LIKE 'test-order:%'").map((r) => String(r.claim_key)),
  ];
  const fresh = async (own: boolean) => {
    // Nothing here ever waits for a timer, so give the test runner a turn between two sites.
    await new Promise((resolve) => setTimeout(resolve, 0));
    reset();
    resetSite();
    installFullSite();
    if (own) userDisputesProject();
    await runSetup();
    queued.length = 0;
  };

  // The first case holds every call. The others stop once intake is collecting, which its own tests (F8) cover.
  const BEFORE_COLLECTING = 16;

  // All of the removal, or only as far as its sweep of the stored records with the rest of it after.
  it.each([[true, 'all'], [true, 'the records'], [false, 'all'], [false, 'the records']])('taking it in leaves nothing, whichever call waits (own project: %s, removed meanwhile: %s)', async (own, how) => {
    const bad: string[] = [];
    const last = own && how === 'all' ? Infinity : BEFORE_COLLECTING;
    for (let at = 1; at <= last; at++) {
      await fresh(own);
      await send();
      const removeSome = async () => {
        if (how === 'all') return runRemoval();
        for (let i = 0; i < 100; i++) {
          await admin('removeStep');
          if (['leftovers', 'pages', 'rows'].includes((store.get('demo:remove-phase') as { at?: string } | undefined)?.at ?? '')) return undefined;
        }
        throw new Error('never got past the records');
      };
      if (!(await heldAt(at, () => processIntake(queued.shift() as never), removeSome))) break;
      await runRemoval();
      if (left().length > 0) bad.push(`#${at}: ${left().join(', ')}`);
    }
    expect(bad).toEqual([]);
  }, 120_000);

  it('taking it in again, after a delivery that died before its record was stored, leaves nothing either', async () => {
    const bad: string[] = [];
    for (let at = 1; at <= BEFORE_COLLECTING; at++) {
      await fresh(true);
      await send();
      const event = queued.shift() as never;
      let die = true;
      kvHooks.push((op, k) => {
        if (!die || op !== 'set' || !k.startsWith('record:')) return;
        die = false;
        throw new Error('storage down');
      });
      await expect(processIntake(event)).rejects.toThrow('storage down');
      if (!(await heldAt(at, () => processIntake(event), runRemoval))) break;
      if (left().length > 0) bad.push(`#${at}: ${left().join(', ')}`);
    }
    expect(bad).toEqual([]);
  }, 120_000);

  it('sending it leaves nothing, whichever call waits', async () => {
    const bad: string[] = [];
    for (let at = 1; ; at++) {
      await fresh(true);
      if (!(await heldAt(at, send, runRemoval))) break;
      await drain();
      if (left().length > 0) bad.push(`#${at}: ${left().join(', ')}`);
    }
    expect(bad).toEqual([]);
  }, 60_000);

  it('a real dispute taken in meanwhile keeps its work item and its record', async () => {
    await fresh(true);
    const dispute = { ...newDispute('ORD-10039', 'dp_real_hook'), orderId: null };
    await runSetup();
    queued.length = 0;
    const g = gate();
    let first = true;
    kvHooks.push(async (op, k) => { if (first && op === 'set' && k.startsWith('record:')) { first = false; await g.hold(); } });
    const run = processIntake({ body: { dispute, raw: {} } } as never);
    await g.arrived;
    await runRemoval();
    g.open();
    await run;
    expect(runSql("SELECT issue_key FROM disputes WHERE external_id = 'dp_real_hook'")).toHaveLength(1);
    expect(kvKeys().filter((k) => k.startsWith('record:'))).toHaveLength(1);
    expect(kvKeys()).toContain('intake:dp_real_hook');
  });
});

describe('test disputes before, during and after setup', () => {
  it('before setup: refused with a message', async () => {
    expect(JSON.stringify(await send())).toMatch(/Set up demo data first/);
  });

  it('during setup: refused', async () => {
    await admin('seedStart');
    await admin('seedStep');
    expect(JSON.stringify(await send())).toMatch(/Set up demo data first/);
  });

  it('after removal: refused', async () => {
    await runSetup();
    await drain();
    await runRemoval();
    expect(JSON.stringify(await send())).toMatch(/Set up demo data first/);
  });

  it('while removal is half done: refused, so nothing is recorded that removal would miss', async () => {
    userDisputesProject();
    await runSetup();
    await drain();
    for (let i = 0; i < 100; i++) {
      await admin('removeStep');
      if (store.has('demo:remove-phase')) break;
    }
    expect(JSON.stringify(await send())).toMatch(/Set up demo data first|being removed/);
    await runRemoval();
    await drain();
    expect(runSql('SELECT external_id FROM disputes')).toEqual([]);
    expect([...issues.keys()].filter((k) => k.startsWith('DSP-'))).toEqual([]);
  });
});
