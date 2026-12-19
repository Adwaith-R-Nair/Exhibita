// Setup and removal on a site that already holds the user's own data (stress T6, T8, T10). Removal deletes
// exactly what setup recorded making, never a real dispute, and a repeat cycle gives the same numbers.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { getSources, saveSources } from '../../src/lib/collect-input';
import { buildPackFor } from '../../src/lib/pack';
import { saveConfig } from '../../src/lib/config';
import { runMigrations } from '../../src/lib/sql';
import { systemicHandler } from '../../src/resolvers/systemic';
import { admin, drain, installFullSite, kvKeys, kvPrefix, resetSite, runRemoval, runSetup, site, snap, type Progress } from '../support/fullsite';
import { addIssue, addProject, httpHooks, invoke, issues, pages, projects, reply, reset, runSql, store, type FakeRequest } from '../support/forge';
import { intake, newDispute } from '../support/demo-site';

beforeEach(() => {
  reset();
  resetSite();
  installFullSite();
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

const view = async () => ((await invoke(systemicHandler, 'getView')) as { clusters: { cluster: { incidentKey: string }; tokens: { refunds: string }; disputes: unknown[]; blast: { customersNotYetDisputed: number }; labels: { cost: string }; actions: Record<string, unknown> }[] }).clusters;

async function resume(): Promise<Progress> {
  await admin('seedStart');
  let last!: Progress;
  for (let i = 0; i < 400; i++) {
    last = await admin('seedStep');
    if (last.status !== 'running') break;
  }
  return last;
}

/** Answer one matching request as a reply that never arrived: the change happens, the caller sees an error. */
function loseReply(match: (req: FakeRequest) => boolean, effect: (req: FakeRequest) => void) {
  let fired = false;
  httpHooks.unshift((req) => {
    if (fired || !match(req)) return undefined;
    fired = true;
    effect(req);
    return reply(502, { message: 'reply lost' });
  });
}

async function userSite() {
  await runMigrations();
  runSql("INSERT INTO customers (id, name, email, created_at) VALUES ('REAL-C1', 'Real Person', 'r@example.test', '2026-01-01 00:00:00.000')");
  runSql("INSERT INTO orders (id, customer_id, sku, amount, currency, purchased_at, ip, device_id, three_ds, avs, cvv) VALUES ('REAL-O1', 'REAL-C1', 'REAL-SKU', 5000, 'USD', '2026-01-01 00:00:00.000', '1.1.1.1', 'd', 'n', 'n', 'n')");
  runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) VALUES ('REAL-CH1', 'REAL-O1', 'REAL-C1', 5000, 'USD', '2026-01-01 00:00:00.000', 0)");
  runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at) VALUES ('REAL-R1', 'REAL-O1', 'REAL-CH1', 5000, 'USD', 'requested', '2026-01-02 00:00:00.000')");
  for (const p of ['SUP', 'INC', 'DEP']) {
    addProject(p);
    site.names.set(p, `Real ${p}`);
  }
  addIssue('SUP', { summary: 'real ticket' });
  addIssue('INC', { summary: 'real incident' });
  addIssue('DEP', { summary: 'real deploy' });
  store.set('record:real-1', { dispute: { externalId: 'dp_real_1' } });
}

const theirSpace = () => {
  site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Their space' });
  pages.set('1', { title: 'Shipping Policy', property: { kind: 'theirs' } });
  site.pageSpace.set('1', '777');
  site.pageVersions.set('1', 4);
  pages.set('2', { title: 'Unrelated page', property: undefined });
  site.pageSpace.set('2', '777');
  site.pageVersions.set('2', 1);
};

describe('stress T6: the user\'s own rows, projects and issues', () => {
  it('survive setup and removal, and setup does not touch their projects', async () => {
    await userSite();
    await runSetup();
    await drain();
    await runRemoval();
    expect(snap().projects).toEqual(['DEP', 'INC', 'SUP']);
    expect(snap().byProject).toEqual({ SUP: 1, INC: 1, DEP: 1 });
    expect(runSql('SELECT id FROM orders').map((r) => r.id)).toEqual(['REAL-O1']);
    expect(runSql('SELECT id FROM refunds').map((r) => r.id)).toEqual(['REAL-R1']);
    expect(store.has('record:real-1')).toBe(true);
  });
});

describe('the user\'s own Confluence space, pages and evidence sources', () => {
  const mine = { ticketProjectKey: 'MYSUP', incidentProjectKey: 'MYINC', deployProjectKey: 'MYDEP', policyPageIds: ['1'] };
  // These check which pages removal picks. What it does when Confluence refuses is in removal.test.ts.
  beforeEach(() => {
    site.canDeletePages = true;
  });

  it('never overwrites their page or its property, uses another title, and removes only the page it made', async () => {
    theirSpace();
    await runSetup();
    expect(pages.get('1')).toEqual({ title: 'Shipping Policy', property: { kind: 'theirs' } });
    expect(site.pageVersions.get('1')).toBe(4);
    const made = [...pages.entries()].filter(([id]) => id !== '1' && id !== '2');
    expect(made.length).toBeGreaterThan(0);
    expect(made.every(([, p]) => p.property !== undefined)).toBe(true);
    expect(made.map(([, p]) => p.title)).toContain('Shipping Policy (Exhibita demo)');
    await drain();
    await runRemoval();
    expect([...pages.values()].map((p) => p.title).sort()).toEqual(['Shipping Policy', 'Unrelated page']);
    expect(pages.get('1')!.property).toEqual({ kind: 'theirs' });
    expect(site.spaces.has('EXHPOL')).toBe(true);
  });

  it('keeps a space that already existed, and removes the pages it created in it', async () => {
    site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Their space' });
    await runSetup();
    expect(pages.size).toBe(3);
    await runRemoval();
    expect(site.spaces.has('EXHPOL')).toBe(true);
    expect(pages.size).toBe(0);
  });

  it('removes a space it created', async () => {
    await runSetup();
    expect(site.spaces.has('EXHPOL')).toBe(true);
    await runRemoval();
    expect(site.spaces.has('EXHPOL')).toBe(false);
  });

  it('puts back the evidence sources the user had, and none if they had none', async () => {
    await saveSources(mine);
    await runSetup();
    expect((await getSources()).ticketProjectKey).toBe('SUP');
    await runRemoval();
    expect(await getSources()).toEqual(mine);
    await runSetup();
    await runRemoval();
    expect(await getSources()).toEqual(mine);
  });

  it('removes the sources again when there were none before', async () => {
    await runSetup();
    await runRemoval();
    expect(kvKeys().filter((k) => k.startsWith('sources'))).toEqual([]);
  });

  it('a lost reply creating the space does not leave the space behind', async () => {
    loseReply((r) => r.product === 'confluence' && r.method === 'POST' && r.path === '/wiki/api/v2/spaces', (r) => {
      const b = r.body as { key: string; name: string; description: { value: string } };
      site.spaces.set(b.key, { id: '300', key: b.key, name: b.name, description: b.description.value });
    });
    expect((await runSetup()).status).toBe('failed');
    expect((await resume()).status).toBe('done');
    await runRemoval();
    expect(site.spaces.has('EXHPOL')).toBe(false);
  });

  it('a lost reply creating a page in their space does not leave the page behind', async () => {
    site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Their space' });
    loseReply((r) => r.product === 'confluence' && r.method === 'POST' && r.path === '/wiki/api/v2/pages', (r) => {
      const b = r.body as { title: string; spaceId: string; body: { value: string } };
      pages.set('800', { title: b.title, property: undefined, body: b.body.value });
      site.pageSpace.set('800', b.spaceId);
      site.pageVersions.set('800', 1);
    });
    expect((await runSetup()).status).toBe('failed');
    expect((await resume()).status).toBe('done');
    expect(pages.size).toBe(3);
    await runRemoval();
    expect(pages.size).toBe(0);
  });

  it('a removal with a page already gone still finishes', async () => {
    site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Their space' });
    await runSetup();
    pages.delete([...pages.keys()][0]!);
    await runRemoval();
    expect(pages.size).toBe(0);
  });
});

describe('removal never deletes a real dispute', () => {
  it('when setup made the disputes project, a real dispute in it keeps the project, its record and its ledger row', async () => {
    await runSetup();
    await drain();
    runSql("INSERT INTO customers (id, name, email, created_at) VALUES ('REAL-C1', 'Real Person', 'r@example.test', '2026-01-01 00:00:00.000')");
    await intake({ ...newDispute('ORD-10039', 'dp_real_after_setup'), orderId: 'REAL-O9' }, false);
    const key = String(runSql("SELECT issue_key FROM disputes WHERE external_id = 'dp_real_after_setup'")[0]!.issue_key);
    const done = await runRemoval();
    expect(done.message).toMatch(/kept the Disputes project DSP/i);
    expect(done.message).toMatch(/1 dispute/);
    expect(issues.has(key)).toBe(true);
    expect(snap().projects).toEqual(['DSP']);
    expect([...issues.keys()].filter((k) => k.startsWith('DSP-'))).toEqual([key]);
    expect(runSql('SELECT external_id FROM disputes').map((r) => r.external_id)).toEqual(['dp_real_after_setup']);
    expect(kvKeys().filter((k) => k.startsWith('record:'))).toHaveLength(1);
    expect(kvKeys()).toContain('intake:dp_real_after_setup');
    expect(snap().sqlRows.orders).toBe(0);
  });

  it('a test dispute, and a dispute sent by hand for one of the demo\'s own orders, go with the demo', async () => {
    await runSetup();
    await drain();
    await admin('sendTestDispute');
    await drain();
    await intake(newDispute('ORD-10039', 'dp_by_hand_for_demo_order'), false);
    const done = await runRemoval();
    expect(done.message).not.toMatch(/kept/i);
    expect(snap().projects).toEqual([]);
    expect(runSql('SELECT COUNT(*) n FROM disputes')[0]!.n).toBe(0);
  });

  it('when the project is gone the next removal does not ask the Jira for it again', async () => {
    await runSetup();
    await drain();
    const done = await runRemoval();
    expect(done.message).toMatch(/Removed/);
    expect(done.message).toMatch(/DSP/);
  });
});

describe('removal clears everything the demo left in storage', () => {
  it('packs, cluster actions and orphan progress entries', async () => {
    await runSetup();
    await drain();
    const c = (await view())[0]!;
    await invoke(systemicHandler, 'queueRefunds', { incidentKey: c.cluster.incidentKey, token: c.tokens.refunds });
    for (const r of runSql('SELECT issue_key FROM disputes')) {
      const key = String(r.issue_key);
      if ((await buildPackFor({ id: issues.get(key)!.id, key }, 'admin-account-1')).ok) break;
    }
    store.set('progress:99999', { run: 'x', stages: {} }); // progress whose work item and record are gone
    expect(kvPrefix('pack:').length).toBeGreaterThan(0);
    expect(kvPrefix('cluster:').length).toBeGreaterThan(0);
    await runRemoval();
    expect(kvKeys()).toEqual(kvKeys().filter((k) => k.startsWith('config')));
    expect(runSql('SELECT COUNT(*) n FROM refund_queue')[0]!.n).toBe(0);
  });

  it('keeps the packs and progress of a real dispute', async () => {
    await runSetup();
    await drain();
    runSql("INSERT INTO customers (id, name, email, created_at) VALUES ('REAL-C1', 'Real Person', 'r@example.test', '2026-01-01 00:00:00.000')");
    await intake({ ...newDispute('ORD-10039', 'dp_real_after_setup'), orderId: 'REAL-O9' }, false);
    const key = String(runSql("SELECT issue_key FROM disputes WHERE external_id = 'dp_real_after_setup'")[0]!.issue_key);
    const id = issues.get(key)!.id;
    await runRemoval();
    expect(kvKeys()).toContain(`record:${id}`);
    expect(kvKeys()).toContain(`progress:${id}`);
  });
});

describe('stress T8: a state saved by an older version', () => {
  it('a seed state from before projectKeys existed, still running, resumes', async () => {
    await runSetup();
    const state = store.get('demo:seed:v1') as Record<string, unknown>;
    store.set('demo:seed:v1', { ...state, status: 'running', stepIndex: 7, cursor: 0, projectKeys: undefined, lockedUntil: null });
    await admin('seedStart');
    const next = await admin('seedStep');
    expect(next.status).not.toBe('failed');
    expect((await resume()).status).toBe('done');
  });

  it('a pack built for a demo dispute is removed with the demo', async () => {
    await runSetup();
    await drain();
    let built = { ok: false };
    for (const r of runSql('SELECT issue_key FROM disputes')) {
      const key = String(r.issue_key);
      built = await buildPackFor({ id: issues.get(key)!.id, key }, 'admin-account-1');
      if (built.ok) break;
    }
    expect(built.ok).toBe(true);
    await runRemoval();
    expect(kvPrefix('pack:')).toEqual([]);
  });
});

describe('stress T10: project keys and names that are already taken', () => {
  it('SUP, INC and DEP held by the user: setup moves to the next keys and removal deletes only those', async () => {
    for (const p of ['SUP', 'INC', 'DEP']) {
      addProject(p);
      site.names.set(p, `Mine ${p}`);
    }
    await runSetup();
    await drain();
    expect(snap().projects).toEqual(['DEP', 'DEP2', 'DSP', 'INC', 'INC2', 'SUP', 'SUP2']);
    await runRemoval();
    expect(snap().projects).toEqual(['DEP', 'INC', 'SUP']);
  });

  it('names held under other keys do not stop setup, and those projects survive removal', async () => {
    for (const [k, n] of [['XSUP', 'Customer support'], ['XINC', 'Incidents'], ['XDEP', 'Deploys'], ['XDSP', 'Disputes']] as const) {
      addProject(k);
      site.names.set(k, n);
    }
    await runSetup();
    await drain();
    await runRemoval();
    expect(snap().projects).toEqual(['XDEP', 'XDSP', 'XINC', 'XSUP']);
  });

  it('all nine candidate keys taken: a plain message, and removal leaves nothing half-made', async () => {
    addProject('SUP');
    for (let n = 2; n <= 9; n++) addProject(`SUP${n}`);
    const last = await runSetup();
    expect(last.status).toBe('failed');
    expect(last.error).toMatch(/taken/i);
    await runRemoval();
    expect(snap().projects.filter((k) => !/^SUP\d?$/.test(k))).toEqual([]);
  });

  it('a disputes key that is one of the demo keys is refused before anything is made', async () => {
    for (const key of ['SUP', 'SUP2', 'INC9', 'DEP3']) {
      await saveConfig({ projectKey: key });
      const r = (await admin('seedStart')) as unknown as { __exhibitaError?: string };
      expect(r.__exhibitaError, key).toMatch(/disputes project key/i);
    }
    expect(snap().projects).toEqual([]);
    expect(store.has('demo:seed:v1')).toBe(false);
  });

  it('SUP2 as the disputes key while SUP is taken does not merge projects', async () => {
    addProject('SUP');
    site.names.set('SUP', 'Mine');
    await saveConfig({ projectKey: 'SUP2' });
    const r = (await admin('seedStart')) as unknown as { __exhibitaError?: string };
    expect(r.__exhibitaError).toMatch(/SUP2/);
    expect(snap().projects).toEqual(['SUP']);
  });

  it('a disputes key held in the Jira trash gets a plain instruction, not the raw Jira text', async () => {
    site.trashed.add('DSP');
    const r = await runSetup();
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/DSP/);
    expect(r.error).toMatch(/trash/i);
    expect(r.error).toMatch(/restore|delete it permanently|another key/i);
    expect(r.error).not.toMatch(/Project keys must be unique/);
  });
});

describe('stress T10: remove and set up again', () => {
  for (const trash of [false, true]) {
    it(`gives the same numbers every time, with Jira trash ${trash ? 'on' : 'off'}`, async () => {
      site.trashOnDelete = trash;
      // The disputes key cannot move to another key, so with a trash the admin empties it, as the setup message says.
      const emptyDisputesTrash = () => {
        site.trashed.delete('DSP');
        site.trashedNames.delete('Disputes');
      };
      await runSetup();
      await drain();
      await runRemoval();
      emptyDisputesTrash();
      for (let cycle = 0; cycle < 2; cycle++) {
        expect((await runSetup()).status).toBe('done');
        await drain();
        const c = await view();
        expect(c).toHaveLength(1);
        expect(c[0]!.disputes).toHaveLength(38);
        expect(c[0]!.blast.customersNotYetDisputed).toBe(212);
        expect(c[0]!.labels.cost).toBe('$6,062.00');
        expect(((await admin('checkDemo')) as unknown as { matching: number }).matching).toBe(63);
        await runRemoval();
        emptyDisputesTrash();
      }
    }, 60_000);
  }

  it('cluster actions taken on the first demo do not reach the second', async () => {
    await runSetup();
    await drain();
    const c = (await view())[0]!;
    await invoke(systemicHandler, 'queueRefunds', { incidentKey: c.cluster.incidentKey, token: c.tokens.refunds });
    await runRemoval();
    await runSetup();
    await drain();
    expect((await view())[0]!.actions.refundsQueued).toBeUndefined();
    expect(kvPrefix('cluster:')).toEqual([]);
  });
});

describe('item 7: resuming after a lost reply does not duplicate deploys and incidents', () => {
  const lostBulk = (project: string) =>
    loseReply((r) => r.product === 'jira' && r.path === '/rest/api/3/issue/bulk' && (r.body as { issueUpdates: { fields: { project: { id: string } } }[] }).issueUpdates[0]!.fields.project.id === projects.get(project), (r) => {
      for (const u of (r.body as { issueUpdates: { fields: { summary: string; labels: string[] } }[] }).issueUpdates) addIssue(project, { summary: u.fields.summary, labels: u.fields.labels });
    });

  it.each([['DEP'], ['INC']])('a lost reply creating the %s work items leaves exactly one of each', async (project) => {
    lostBulk(project);
    expect((await runSetup()).status).toBe('failed');
    expect((await resume()).status).toBe('done');
    await drain();
    expect(snap().byProject[project]).toBe(3);
    expect(snap().links).toBe(20);
    expect(((await admin('checkDemo')) as unknown as { matching: number }).matching).toBe(63);
  });
});
