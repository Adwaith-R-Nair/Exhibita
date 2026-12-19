// Two admins can both have the removal warning open when one of them resets the demo.
// Run the buttons, resolvers, queue consumer and persistence together on the simulated site.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/react', async () => (await import('../support/ui')).forgeReactModule);
vi.mock('@forge/bridge', async () => (await import('../support/ui')).bridgeModule);
vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => {
  const m = (await import('../support/forge')).apiModule;
  const wrap = (as: 'asApp' | 'asUser') => () => ({ ...m.default[as](), requestTeamworkGraph: async () => ({ status: 200, json: async () => ({ data: {} }) }) });
  return { ...m, default: { asApp: wrap('asApp'), asUser: wrap('asUser') }, webTrigger: { getUrl: async () => 'https://example.test/hook' } };
});
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { adminHandler } from '../../src/resolvers/admin';
import { panelHandler } from '../../src/resolvers/panel';
import { systemicHandler } from '../../src/resolvers/systemic';
import { validateSubmit } from '../../src/validator/submit';
import { evaluateIssue } from '../../src/lib/evaluate-issue';
import { issueFor } from '../support/demo-site';
import { getSeedState } from '../../src/lib/seed';
import { bridge, loadPage, mount, settle } from '../support/ui';
import { admin, drain, installFullSite, resetSite, runRemoval, runSetup } from '../support/fullsite';
import { invoke, issues, projects, reset } from '../support/forge';

let page: Awaited<ReturnType<typeof loadPage>>;
beforeEach(async () => {
  reset();
  resetSite();
  installFullSite();
  bridge.reset();
  bridge.handler = adminHandler as never;
  bridge.context = { accountId: 'admin', localId: 'ari:cloud:ecosystem::extension/app-id/env-id/static/admin-page' };
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  page ??= await loadPage(() => import('../../src/frontend/admin'));
});

describe('demo removal stays with the setup the user saw', () => {
  it('an old page with no demo identity cannot begin a removal', async () => {
    expect((await runSetup()).status).toBe('done');
    const result = await invoke(adminHandler, 'removeStep', {}, { accountId: 'admin' });
    expect((await getSeedState())?.removing).toBeFalsy();
    expect(result).toMatchObject({ changed: true, message: expect.stringMatching(/reload/i) });
  });

  it.each([0, 1])('keeps the next demo after another admin finishes removal (%i steps already returned)', async (completed) => {
    expect((await runSetup()).status).toBe('done');
    await drain();
    const first = (await getSeedState())!.runId;
    const ui = mount(page);
    await settle();
    await ui.click('Remove demo data');
    expect(ui.text()).toContain('Remove all demo data?');
    let sent = 0;
    let replacement: string | undefined;
    let newProject: string | undefined;
    bridge.hooks.push(async (fn) => {
      if (fn !== 'removeStep' || sent++ !== completed) return;
      // Switch demos after the request left the browser, so a check in the page alone cannot save it.
      expect((await runRemoval()).status).toBe('done');
      expect((await runSetup()).status).toBe('done');
      await drain();
      replacement = (await getSeedState())!.runId;
      newProject = projects.get('DSP');
    });
    await ui.click('Remove demo data');
    await settle();
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe(first);
    expect((await getSeedState())?.runId).toBe(replacement);
    expect((await getSeedState())?.removing).toBeFalsy();
    expect(projects.get('DSP')).toBe(newProject);
    expect(await admin('checkDemo')).toMatchObject({ found: 63, matching: 63 });
    expect(ui.text()).toMatch(/different demo|another demo|set up again/i);
    expect(ui.text()).not.toContain('Removal finished');
    // A fresh confirmation on the reloaded state can still remove this one.
    await ui.click('Remove demo data');
    await ui.click('Remove demo data');
    await settle();
    expect(ui.text()).toContain('Removal finished');
    expect(await getSeedState()).toBeNull();
    await ui.unmount();
  }, 30000);
});

// Mount one surface at a time so that clicks use its real resolver and issue context.
// Only the platform boundary is simulated. The queue is drained where a judge would wait.
describe('the judge walkthrough from setup to a clean second demo', () => {
  let panel: typeof page;
  let command: typeof page;
  const show = async (surface: typeof page, handler: typeof adminHandler, context = {}) => {
    const base = bridge.context;
    bridge.reset();
    bridge.context = { accountId: base.accountId, localId: base.localId, ...context };
    bridge.handler = handler as never;
    const ui = mount(surface);
    await settle();
    return ui;
  };

  afterEach(() => vi.useRealTimers());

  it.each(['2027-01-05T01:00:00Z', '2027-01-31T23:59:57Z', '2027-02-03T23:59:57Z'])('drives the demo on %s', async (stamp) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(stamp) });
    panel ??= await loadPage(() => import('../../src/frontend/panel'));
    command ??= await loadPage(() => import('../../src/frontend/systemic'));
    const setup = await show(page, adminHandler);
    await setup.click('Set up demo data');
    await drain();
    await setup.click('Check the demo disputes');
    expect(setup.text()).toContain('63 of 63');
    await setup.click('Run validation suite');
    expect(setup.text()).toContain('10 of 10');
    const counts = { accept: 0, investigate: 0, fight: 0 };
    for (const key of [...issues.keys()].filter((k) => k.startsWith('DSP-'))) {
      const result = await evaluateIssue(key);
      counts[result.verdict!.recommendation]++;
    }
    expect(counts).toEqual({ accept: 40, investigate: 11, fight: 12 });
    await setup.unmount();

    for (const order of ['ORD-10001', 'ORD-10252']) {
      const { id, key } = issueFor(order);
      const issue = { id, key };
      const evidence = await show(panel, panelHandler, { extension: { issue } });
      await evidence.click('Collect evidence again');
      await settle();
      const eligible = order === 'ORD-10252';
      expect((await validateSubmit({ issue })).result).toBe(eligible);
      if (!eligible) {
        expect(evidence.text()).toContain('Changed from Fight to Accept');
        expect(evidence.button('Build the defense pack')).toBeUndefined();
      } else {
        await evidence.click('Build the defense pack');
        await evidence.click('Build it');
        await settle();
        expect(evidence.text()).toContain('Defense pack ready');
      }
      await evidence.unmount();
    }

    const before = await show(command, systemicHandler);
    await before.click('Incidents', 'Tab');
    await settle();
    for (const label of ['$6,062.00', '$30,859.00', 'Accept 38 disputes', 'Queue 212 refunds']) expect(before.text()).toContain(label);
    await before.click('Accept 38 disputes');
    await before.click('Cancel');
    expect(bridge.calls.filter((c) => c.key === 'acceptStep')).toEqual([]);
    await before.click('Queue 212 refunds');
    await before.click('Queue them');
    await settle();
    await before.unmount();

    const send = await show(page, adminHandler);
    bridge.after.push(async (key) => { if (key === 'sendTestDispute') await drain(); });
    await send.click('Send a test dispute');
    await settle();
    await send.unmount();

    const after = await show(command, systemicHandler);
    await after.click('Incidents', 'Tab');
    await settle();
    expect(after.text()).toContain('$6,166.00');
    await after.click('Accept 39 disputes');
    await after.click('Accept them');
    await settle();
    expect(after.text()).toContain('39 disputes were accepted');
    await after.click('File cost bug');
    await after.click('File it');
    await settle();
    expect([...issues.values()].filter((i) => i.summary.includes('$6,166.00'))).toHaveLength(1);
    await after.unmount();

    const end = await show(page, adminHandler);
    await end.click('Remove demo data');
    await end.click('Remove demo data');
    await settle();
    expect(end.text()).toContain('Removal finished');
    vi.setSystemTime(Date.now() + 60_000);
    await end.click('Set up demo data');
    await drain();
    await end.click('Check the demo disputes');
    expect(end.text()).toContain('63 of 63');
    expect(await admin('checkDemo')).toMatchObject({ found: 63, matching: 63 });
    await end.unmount();
  }, 60_000);
});
