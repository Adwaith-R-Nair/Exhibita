// "Remove demo data" deletes only what it can prove the demo made. A project or space that holds anything
// else is kept, with the demo's own items taken out of it one by one, and the closing message says what was
// kept and why. Nothing Jira or Confluence refuses for good can stop it; a temporary error is tried again.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { processIntake } from '../../src/intake/consumer';
import { saveConfig } from '../../src/lib/config';
import { buildPackFor, type PackRecord } from '../../src/lib/pack';
import type { SeedState } from '../../src/lib/seed';
import { generateWorld } from '../../src/core/demo';
import { setupMark } from '../../src/core/setup/ownership';
import { systemicHandler } from '../../src/resolvers/systemic';
import { intake, newDispute } from '../support/demo-site';
import { addIssue, addProject, findIssue, httpHooks, invoke, issues, kvHooks, moveIssue, pages, projects, queued, reply, requests, reset, runSql, sqlHooks, store } from '../support/forge';
import { admin, drain, installFullSite, kvKeys, kvPrefix, loseCreate, NO_DSP, resetSite, runRemoval, runSetup, site, snap, type Progress } from '../support/fullsite';

beforeEach(() => {
  reset();
  resetSite();
  installFullSite();
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

const state = () => store.get('demo:seed:v1') as SeedState;
const ledgerKey = (id: string) => String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', id)[0]!.issue_key);
const keysIn = (project: string) => [...issues.keys()].filter((k) => k.startsWith(`${project}-`));
const ledgerIds = () => runSql('SELECT external_id FROM disputes').map((r) => r.external_id);
const realDispute = async (id = 'dp_real') => {
  await intake({ ...newDispute('ORD-10039', id), orderId: 'REAL-O9' }, false);
  return ledgerKey(id);
};
const ready = async () => {
  expect((await runSetup()).status).toBe('done');
  await drain();
};
/** A demo dispute a pack can be built for, with the pack built. */
async function buildDemoPack() {
  for (const id of kvPrefix('record:').map((k) => k.slice('record:'.length))) {
    const key = [...issues.values()].find((i) => i.id === id)!.key;
    const built = await buildPackFor({ id, key }, 'analyst');
    if (built.ok) return { id, key, pageId: built.pack.pageId };
  }
  throw new Error('no demo dispute can have a pack');
}
/** A dispute for a demo order in the user's own project, sent by hand: not the demo's, but it can have a pack. */
async function keptDisputeWithPack() {
  const { id } = await buildDemoPack();
  const { dispute } = store.get(`record:${id}`) as { dispute: Parameters<typeof intake>[0] };
  await intake({ ...dispute, externalId: 'dp_by_hand' }, false);
  const key = ledgerKey('dp_by_hand');
  const built = await buildPackFor({ id: issues.get(key)!.id, key }, 'analyst');
  if (!built.ok) throw new Error(built.reason);
  return { key, pageId: built.pack.pageId };
}

describe('a project is deleted only when it is the one setup made and holds nothing else', () => {
  it('the normal demo goes in full, and the message says what went', async () => {
    await ready();
    const done = await runRemoval();
    expect(done.message).toBe(`Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records.${NO_DSP}`);
    expect(snap()).toMatchObject({ byProject: {}, projects: [], spaces: [], pages: 0 });
    expect(requests.filter((q) => q.method === 'DELETE' && /\/rest\/api\/3\/project\//.test(q.path)).every((q) => /\/project\/\d+\?/.test(q.path))).toBe(true);
  });

  it('PAGES-10: the closing message outlives the answer that carried it, until a setup or another removal', async () => {
    await ready();
    const status = () => admin('seedStatus') as Promise<{ status: string; removed?: string | null }>;
    expect((await status()).removed).toBeUndefined();
    const done = await runRemoval();
    expect(await status()).toMatchObject({ status: 'idle', removed: done.message });
    await ready();
    expect((await status()).removed).toBeUndefined();
  });

  it('PAGES-10: a crash while the state is being cleared keeps the message for the next try', async () => {
    await ready();
    let failed = false;
    kvHooks.push((op, key) => { if (op === 'delete' && key === 'demo:seed:v1' && !failed) { failed = true; throw new Error('storage is down'); } });
    const done = await runRemoval(); // which calls again after the failure, as the page's Continue button does
    expect(failed).toBe(true);
    expect(done.message).toBe(`Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records.${NO_DSP}`);
    expect(await admin('seedStatus')).toMatchObject({ status: 'idle', removed: done.message });
  });

  it('leaves nothing behind in storage or in the tables, whatever was done with the demo', async () => {
    await ready();
    const view = (await invoke(systemicHandler, 'getView')) as { clusters: { cluster: { incidentKey: string }; plan: { accept: { issueKey: string; token: string }[] } }[] };
    const card = view.clusters.find((c) => c.plan.accept.length > 0)!;
    await invoke(systemicHandler, 'acceptStep', { incidentKey: card.cluster.incidentKey, reviewed: card.plan.accept.map(({ issueKey, token }) => ({ issueKey, token })) });
    const TABLES = ['support_tickets', 'queue_replaces', 'dispute_settlements', 'refund_queue', 'disputes', 'action_claims', 'orders', 'charges', 'refunds', 'incident_impacts'];
    const left = () => Object.fromEntries(TABLES.map((t) => [t, Number(runSql(`SELECT COUNT(*) AS n FROM ${t}`)[0]!.n)]).filter(([, n]) => n !== 0));
    expect(left()).toMatchObject({ support_tickets: expect.any(Number), dispute_settlements: expect.any(Number) });
    expect(kvPrefix('progress:').some((k) => k.split(':').length > 2)).toBe(true);
    await runRemoval();
    expect(left()).toEqual({});
    for (const prefix of ['record:', 'progress:', 'pack:', 'intake:', 'cluster:', 'demo:']) expect(kvPrefix(prefix), prefix).toEqual([]);
  });

  it('keeps every stored entry of a real dispute, and its progress', async () => {
    await ready();
    const key = await realDispute();
    const { id } = issues.get(key)!;
    const own = () => kvPrefix('progress:').filter((k) => k.split(':')[1] === id).sort();
    const before = own();
    expect(before.length).toBeGreaterThan(1);
    await runRemoval();
    expect(own()).toEqual(before);
    expect(store.has(`record:${id}`)).toBe(true);
  });

  it('a project the user made later under the key SUP is left alone, and named', async () => {
    await ready();
    projects.delete('SUP');
    for (const k of keysIn('SUP')) issues.delete(k);
    addProject('SUP');
    const mine = addIssue('SUP', { summary: 'a real customer ticket', key: 'SUP-1' }).key;
    const done = await runRemoval();
    expect(issues.has(mine)).toBe(true);
    expect(done.message).toMatch(/Left project SUP .*not the one setup made/);
    expect(snap().projects).toEqual(['SUP']);
  });

  it('the disputes project deleted and made again by hand: nothing in the new one is touched', async () => {
    await ready();
    projects.delete('DSP');
    for (const k of keysIn('DSP')) issues.delete(k);
    addProject('DSP');
    for (let n = 1; n <= 5; n++) addIssue('DSP', { summary: `theirs ${n}`, key: `DSP-${n}` });
    await runRemoval();
    expect(keysIn('DSP')).toHaveLength(5);
    expect(ledgerIds()).toEqual([]);
  });

  it('a state with no saved id for a project: it is kept and named, never deleted on its key alone', async () => {
    await ready();
    const refs = { ...state().refs };
    delete refs['project:INC'];
    store.set('demo:seed:v1', { ...state(), refs });
    site.descriptions.clear(); // nor a mark: made by the version before this one
    const done = await runRemoval();
    expect(snap().projects).toEqual(['INC']);
    expect(done.message).toMatch(/Left project INC/);
  });

  it('a real dispute in SUP keeps SUP, as one in DSP keeps DSP, and the demo\'s tickets in it go', async () => {
    await ready();
    await saveConfig({ projectKey: 'SUP' }); // saved by a version that allowed it
    const key = await realDispute();
    expect(key).toMatch(/^SUP-/);
    const done = await runRemoval();
    expect(done.message).toMatch(/Kept project SUP because it holds 1 dispute that is not part of the demo/);
    expect(keysIn('SUP')).toEqual([key]);
    expect(snap().projects).toEqual(['SUP']);
    expect(ledgerIds()).toEqual(['dp_real']);
  });

  it.each([['DSP'], ['SUP'], ['INC'], ['DEP']])('a work item someone made by hand in %s keeps it, without the demo\'s own items', async (project) => {
    await ready();
    const mine = addIssue(project, { summary: 'filed by hand' }).key;
    const done = await runRemoval();
    expect(snap().projects).toEqual([project]);
    expect(keysIn(project)).toEqual([mine]);
    expect(done.message).toContain(`because it holds 1 work item that is not part of the demo (${mine})`);
    expect(ledgerIds()).toEqual([]);
    expect(kvPrefix('record:')).toEqual([]);
  });

  type Cards = { clusters: { cluster: { incidentKey: string }; tokens: { refunds: string; bug: string } }[] };
  /** Queue the first incident's refunds and file its cost bug, as the incidents page does. */
  const actOnIncident = async () => {
    const c = ((await invoke(systemicHandler, 'getView')) as Cards).clusters[0]!;
    await invoke(systemicHandler, 'queueRefunds', { incidentKey: c.cluster.incidentKey, token: c.tokens.refunds });
    const bug = ((await invoke(systemicHandler, 'getView')) as Cards).clusters[0]!.tokens.bug;
    await invoke(systemicHandler, 'fileCostBug', { incidentKey: c.cluster.incidentKey, token: bug });
  };

  it('the tracking work item and cost bug made from the incidents page are the demo\'s', async () => {
    await ready();
    await actOnIncident();
    expect(snap().byProject).toEqual({ DSP: 63, SUP: 28, INC: 3, DEP: 4 });
    await runRemoval();
    expect(snap().projects).toEqual([]);
    expect(kvPrefix('cluster:')).toEqual([]);
  });

  it.each([[['INC']], [['DSP', 'SUP', 'INC']], [['DSP', 'SUP', 'INC', 'DEP']]])('UPG-3: they are still the demo\'s when %s went before this removal began', async (gone) => {
    await ready();
    await actOnIncident();
    gone.forEach(dropProject);
    const done = await runRemoval();
    expect(snap().projects).toEqual([]);
    expect(kvPrefix('cluster:')).toEqual([]);
    expect(done.message).not.toContain('Kept');
  });

  it.each([[':refundsTracking', 'never finished'], [':refundsQueued', 'never finished'], [':refundsQueued', 'finished by another call']])('SCR-1: a tracking work item is still the demo\'s when the run that made it stopped after saving %s and was %s', async (name, then) => {
    await ready();
    // The answer to the save is lost, so the run stops straight after it.
    kvHooks.push((op, key, value) => { if (op === 'set' && String(key).endsWith(name)) { store.set(String(key), value); throw new Error('storage down'); } });
    const press = async () => {
      const c = ((await invoke(systemicHandler, 'getView')) as Cards).clusters[0]!;
      await invoke(systemicHandler, 'queueRefunds', { incidentKey: c.cluster.incidentKey, token: c.tokens.refunds });
    };
    await press();
    kvHooks.length = 0;
    if (then !== 'never finished') await press();
    expect(snap().byProject.SUP).toBe(28);
    dropProject('INC');
    const done = await runRemoval();
    expect(snap().projects).toEqual([]);
    expect(done.message).not.toContain('Kept');
  });

  it('CARD-A4: a cost bug filed again, because the first was deleted before it was saved, is the demo\'s too', async () => {
    await ready();
    vi.useFakeTimers({ toFake: ['Date'] });
    const file = async () => {
      const c = ((await invoke(systemicHandler, 'getView')) as { clusters: { cluster: { incidentKey: string }; tokens: { bug: string } }[] }).clusters[0]!;
      return invoke(systemicHandler, 'fileCostBug', { incidentKey: c.cluster.incidentKey, token: c.tokens.bug });
    };
    kvHooks.push((op, key) => { if (op === 'set' && String(key).endsWith(':costBug')) throw new Error('storage down'); });
    await file();
    kvHooks.length = 0;
    issues.delete([...issues.values()].find((i) => i.labels.includes('dispute-cost'))!.key);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect(await file()).toMatchObject({ key: expect.stringMatching(/^DEP-/) });
    vi.useRealTimers();
    dropProject('INC');
    const done = await runRemoval();
    expect(snap().projects).toEqual([]);
    expect(done.message).not.toContain('Kept');
  });

  it('UPG-3: the actions on an incident that is not the demo\'s, and what they made in a demo project, stay', async () => {
    await ready();
    await actOnIncident();
    addProject('OPS');
    const real = addIssue('OPS', { summary: 'A real incident' });
    const bug = addIssue('DEP', { summary: 'A real cost bug' }).key;
    const at = '2026-12-18T00:00:00.000Z';
    store.set(`cluster:${real.id}:costBug`, { costBug: { at, by: 'admin', key: bug } });
    store.set('cluster:424242:costBug', { costBug: { at, by: 'admin', key: bug } }); // its incident was deleted
    const logBug = (incidentKey: string, key: string) => runSql("INSERT INTO audit_log (at, actor, action, issue_key, detail) VALUES ('2026-12-18 00:00:00', 'admin', 'cluster-cost-bug', NULL, ?)", JSON.stringify({ incidentKey, key }));
    logBug(real.key, bug);
    dropProject('INC');
    // Someone made a project under the demo's key, and acted on an incident of theirs there.
    const theirs = addIssue('INC', { key: 'INC-1', summary: 'Theirs' });
    const other = addIssue('DEP', { summary: 'Their cost bug' }).key;
    store.set(`cluster:${theirs.id}:costBug`, { costBug: { at, by: 'admin', key: other } });
    logBug(theirs.key, other);
    const done = await runRemoval();
    expect(snap().byProject).toEqual({ DEP: 2, INC: 1, OPS: 1 });
    expect(done.message).toContain(bug);
    expect(done.message).toContain(other);
    expect(kvPrefix('cluster:')).toEqual(['cluster:424242:costBug', `cluster:${real.id}:costBug`, `cluster:${theirs.id}:costBug`].sort());
  });

  describe('STORED-R2: an entry that only says who accepted an incident\'s disputes, whose incident is gone', () => {
    const accepted = (incidentId: string, at: string, by = 'admin') => store.set(`cluster:${incidentId}`, { accepted: { at, by, count: 38 } });
    const logAccept = (incidentKey: string, at: string, by = 'admin') =>
      runSql("INSERT INTO audit_log (at, actor, action, issue_key, detail) VALUES (?, ?, 'cluster-accept', NULL, ?)", at, by, JSON.stringify({ incidentKey, accepted: ['DSP-1'] }));

    it('goes when the audit log says that person accepted a demo incident at that moment', async () => {
      await ready();
      accepted(issues.get('INC-1')!.id, '2026-12-18T10:00:00.000Z');
      logAccept('INC-1', '2026-12-18 10:00:00.700');
      dropProject('INC');
      await runRemoval();
      expect(kvPrefix('cluster:')).toEqual([]);
    });

    it('stays when the log does not say so, or says the same of another incident', async () => {
      await ready();
      dropProject('INC');
      accepted('424241', '2026-12-18T10:00:00.000Z', 'someone else');
      accepted('424242', '2026-12-18T11:00:00.000Z');
      accepted('424243', '2026-12-18T12:00:00.000Z');
      logAccept('INC-1', '2026-12-18 10:00:00.700');
      logAccept('INC-1', '2026-12-18 12:00:00.700');
      logAccept('OPS-7', '2026-12-18 12:00:01.000');
      await runRemoval();
      expect(kvPrefix('cluster:')).toEqual(['cluster:424241', 'cluster:424242', 'cluster:424243']);
    });

    it('stays while its incident still exists', async () => {
      await ready();
      addProject('OPS');
      const real = addIssue('OPS', { summary: 'A real incident' });
      accepted(real.id, '2026-12-18T10:00:00.000Z');
      logAccept('INC-1', '2026-12-18 10:00:00.700');
      dropProject('INC');
      await runRemoval();
      expect(kvPrefix('cluster:')).toEqual([`cluster:${real.id}`]);
    });
  });

  it('tickets made twice because a reply was lost are the demo\'s too', async () => {
    let fired = false;
    httpHooks.unshift((q) => {
      const b = q.body as { issueUpdates?: { fields: { project: { id: string }; summary: string; labels: string[] } }[] };
      if (fired || q.path !== '/rest/api/3/issue/bulk' || b.issueUpdates![0]!.fields.project.id !== projects.get('SUP')) return undefined;
      fired = true;
      for (const u of b.issueUpdates!) addIssue('SUP', { summary: u.fields.summary, labels: u.fields.labels, creator: { accountId: 'app' } });
      return reply(502, {});
    });
    expect((await runSetup()).status).toBe('failed');
    await ready();
    expect(snap().byProject.SUP).toBeGreaterThan(27);
    await runRemoval();
    expect(snap().projects).toEqual([]);
  });

  it('when Jira will not say what a project holds, it is kept; when it cannot say just now, removal waits', async () => {
    await ready();
    const sup = projects.get('SUP')!;
    let status = 503;
    httpHooks.unshift((q) => (q.path === '/rest/api/3/search/jql' && (q.body as { jql: string }).jql.includes(`project = ${sup}`) ? reply(status, {}) : undefined));
    let last: { status?: string; __exhibitaError?: string } = {};
    for (let i = 0; i < 60 && !last.__exhibitaError; i++) last = await admin('removeStep');
    expect(last.__exhibitaError).toMatch(/503/);
    expect(projects.has('SUP')).toBe(true);
    status = 400;
    const done = await runRemoval();
    expect(snap().projects).toEqual(['SUP']);
    expect(done.message).toMatch(/Kept project SUP because Jira would not show what else it holds/);
  });

  it('a project Jira will not let this account delete is emptied of the demo, kept and named', async () => {
    await ready();
    const sup = projects.get('SUP')!;
    httpHooks.unshift((q) => (q.method === 'DELETE' && q.path.includes(`/project/${sup}`) ? reply(403, {}) : undefined));
    const done = await runRemoval();
    expect(snap().projects).toEqual(['SUP']);
    expect(keysIn('SUP')).toEqual([]);
    expect(done.message).toMatch(/Kept project SUP because Jira would not delete it/);
  });

  it('a project Jira answers 404 for when asked to delete it, but still shows, is not called removed', async () => {
    await ready();
    const sup = projects.get('SUP')!;
    httpHooks.unshift((q) => (q.method === 'DELETE' && q.path.includes(`/project/${sup}`) ? reply(404, {}) : undefined));
    const done = await runRemoval();
    expect(snap().projects).toEqual(['SUP']);
    expect(done.message).toMatch(/^Removed DSP, INC, DEP, space EXHPOL .*Kept project SUP because Jira would not delete it/);
  });

  it('a demo item with a subtask someone added is left, with the subtask, and named', async () => {
    await ready();
    addIssue('SUP', { summary: 'filed by hand' });
    httpHooks.unshift((q) => (q.method === 'DELETE' && findIssue(q.path.split('/').pop()!)?.key === 'SUP-1' && !q.path.includes('deleteSubtasks=true') ? reply(400, { errorMessages: ['has subtasks'] }) : undefined));
    const done = await runRemoval();
    expect(issues.has('SUP-1')).toBe(true);
    expect(done.message).toMatch(/could not delete.*SUP-1/i);
  });
});

describe('demo disputes outside the projects setup made', () => {
  it('ones that landed in the user\'s project are deleted there, and nothing else in it', async () => {
    await runSetup();
    addProject('PAY');
    const mine = addIssue('PAY', { summary: 'user work' }).key;
    await admin('saveSetup', { projectKey: 'PAY' });
    // Sent by a version that put them wherever the settings pointed.
    for (const q of queued.splice(0)) await processIntake({ body: { ...(q.body as object), demoRun: undefined } } as never);
    expect(keysIn('PAY')).toHaveLength(64);
    await runRemoval();
    expect(keysIn('PAY')).toEqual([mine]);
    expect(ledgerIds()).toEqual([]);
  });

  it('a work item that no longer holds the demo dispute is left alone', async () => {
    addProject('DSP');
    await ready();
    const key = keysIn('DSP')[0]!;
    issues.delete(key);
    addIssue('DSP', { key, summary: 'something else now' });
    const done = await runRemoval();
    expect(keysIn('DSP')).toEqual([key]);
    expect(done.status).toBe('done');
  });

  it.each([['deleted'], ['deleted and made again by someone else']])('one sent by hand for a demo order goes too when the disputes project was %s', async (how) => {
    await ready();
    await intake(newDispute('ORD-10039', 'dp_curl'), false);
    const key = ledgerKey('dp_curl');
    projects.delete('DSP');
    for (const k of keysIn('DSP')) issues.delete(k);
    if (how !== 'deleted') addIssue('DSP', { key, summary: 'theirs' });
    const done = await runRemoval();
    expect(ledgerIds()).toEqual([]);
    expect(kvPrefix('record:')).toEqual([]);
    expect(done.message).not.toMatch(/Removed DSP/);
    expect(keysIn('DSP')).toEqual(how === 'deleted' ? [] : [key]);
  });

  it('one sent by hand for a demo order stays when it is held in a project someone made again under the key', async () => {
    await ready();
    projects.delete('DSP');
    for (const k of keysIn('DSP')) issues.delete(k);
    addProject('DSP');
    await intake(newDispute('ORD-10039', 'dp_curl'), false);
    const key = ledgerKey('dp_curl');
    await runRemoval();
    expect(ledgerIds()).toEqual(['dp_curl']);
    expect(keysIn('DSP')).toEqual([key]);
  });

  it('a real dispute that arrives in the middle of the removal keeps the project, with only that dispute in it', async () => {
    await ready();
    for (let i = 0; i < 100 && !store.has('demo:remove-phase'); i++) await admin('removeStep');
    const key = await realDispute();
    const done = await runRemoval();
    expect(done.message).toMatch(/Kept the Disputes project DSP/);
    expect(ledgerIds()).toEqual(['dp_real']);
    expect(keysIn('DSP')).toEqual([key]);
  });

  it.each(['records', 'leftovers', 'pages', 'rows'])('JF-2: one sent by hand for a demo order that arrives when removal has got as far as the %s leaves nothing behind', async (phase) => {
    await runSetup();
    queued.splice(0);
    const mine = addIssue('DSP', { summary: 'a note of ours' }).key;
    for (let i = 0; i < 200 && (store.get('demo:remove-phase') as { at?: string } | undefined)?.at !== phase; i++) await admin('removeStep');
    await intake(newDispute('ORD-10039', 'dp_late'), false);
    expect(ledgerIds()).toEqual(['dp_late']);
    await runRemoval();
    expect([keysIn('DSP'), ledgerIds(), kvPrefix('record:'), kvPrefix('intake:')]).toEqual([[mine], [], [], []]);
  });

  it('JF-2: one that arrives while the last step runs keeps its ledger row with its work item', async () => {
    await runSetup();
    queued.splice(0);
    addIssue('DSP', { summary: 'a note of ours' });
    let sent = false;
    sqlHooks.push(async (text) => {
      if (sent || !text.startsWith('DELETE FROM incident_impacts') || (store.get('demo:remove-phase') as { at?: string } | undefined)?.at !== 'rows') return;
      sent = true;
      await intake(newDispute('ORD-10039', 'dp_late'), false);
    });
    await runRemoval();
    expect(sent).toBe(true);
    expect(issues.has(ledgerKey('dp_late'))).toBe(true);
  });

  it('JF-2: what could not be looked at is told once, though the records are swept again for a late dispute', async () => {
    await runSetup();
    queued.splice(0);
    addIssue('DSP', { summary: 'a note of ours' });
    httpHooks.unshift((q) => (q.product === 'confluence' ? reply(403, {}) : undefined));
    for (let i = 0; i < 200 && (store.get('demo:remove-phase') as { at?: string } | undefined)?.at !== 'rows'; i++) await admin('removeStep');
    await intake(newDispute('ORD-10039', 'dp_late'), false);
    expect((await runRemoval()).message.split('Could not look in the space')).toHaveLength(2);
  });
});

describe('a create whose answer was lost, then removal instead of resume', () => {
  it.each([['DSP'], ['SUP']])('project %s is found by its mark and removed', async (key) => {
    loseCreate((q) => q.path === '/rest/api/3/project' && (q.body as { key: string }).key === key);
    expect((await runSetup()).status).toBe('failed');
    const done = await runRemoval();
    expect(snap().projects).toEqual([]);
    expect(done.message).toContain(key);
  });

  it('the space is found by its mark and removed', async () => {
    loseCreate((q) => q.path === '/wiki/api/v2/spaces');
    expect((await runSetup()).status).toBe('failed');
    const done = await runRemoval();
    expect(snap().spaces).toEqual([]);
    expect(done.message).toContain('EXHPOL');
  });

  it('a page in the user\'s space is found by its mark', async () => {
    site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Theirs' });
    site.canDeletePages = true;
    loseCreate((q) => q.path === '/wiki/api/v2/pages');
    expect((await runSetup()).status).toBe('failed');
    await runRemoval();
    expect(pages.size).toBe(0);
  });

  it('a page without the mark is named once, and left', async () => {
    site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Theirs' });
    loseCreate((q) => q.path === '/wiki/api/v2/pages');
    expect((await runSetup()).status).toBe('failed');
    for (const p of pages.values()) p.body = 'theirs';
    const done = await runRemoval();
    expect(pages.size).toBe(1);
    expect(done.message.match(/Left the page/g)).toHaveLength(1);
  });

  it('without the mark it is not deleted, and the message names it', async () => {
    loseCreate((q) => q.path === '/rest/api/3/project');
    expect((await runSetup()).status).toBe('failed');
    site.descriptions.set(projects.get('DSP')!, 'made by someone');
    const done = await runRemoval();
    expect(snap().projects).toEqual(['DSP']);
    expect(done.message).toMatch(/Left project DSP/);
  });
});

describe('pages and the space', () => {
  it('removal finishes when Confluence will not let the app delete single pages, and names them', async () => {
    site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Their space' });
    await ready();
    const done = await runRemoval();
    expect(done.status).toBe('done');
    expect(done.message).toMatch(/Delete .*by hand.*"Refund & Returns Policy".*"Shipping Policy".*"Cancellation Policy"/);
    expect(snap().sqlRows.orders).toBe(0);
    expect(store.has('demo:seed:v1')).toBe(false);
  });

  it.each([[401], [403], [404]])('removal finishes when Confluence answers %i to everything, says so, and set-up works again', async (status) => {
    await ready();
    let away = true;
    httpHooks.unshift((q) => (away && q.product === 'confluence' ? reply(status, { message: 'The app is not installed on this instance' }) : undefined));
    const done = await runRemoval(80);
    expect(done.message).toMatch(/^Removed DSP, SUP, INC, DEP and the demo records\./);
    expect(done.message).toMatch(/Could not (look in|find) the space EXHPOL/);
    expect(snap().sqlRows.orders).toBe(0);
    away = false;
    expect((await admin('seedStart')).status).toBe('running');
  });

  it('a temporary error looking up the space is tried again', async () => {
    await ready();
    let down = true;
    httpHooks.unshift((q) => (down && q.product === 'confluence' ? reply(503, {}) : undefined));
    let last: { __exhibitaError?: string } = {};
    for (let i = 0; i < 60 && !last.__exhibitaError; i++) last = await admin('removeStep');
    expect(last.__exhibitaError).toContain('503');
    down = false;
    expect((await runRemoval()).message).toBe(`Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records.${NO_DSP}`);
  });

  it('a space this account may not delete (Confluence answers 404) is kept, and its pages are listed', async () => {
    await ready();
    httpHooks.unshift((q) => (q.method === 'DELETE' && q.path.startsWith('/wiki/rest/api/space/') ? reply(404, { message: 'no permission' }) : undefined));
    const done = await runRemoval();
    expect(snap().spaces).toEqual(['EXHPOL']);
    expect(done.message).toMatch(/^Removed DSP, SUP, INC, DEP and the demo records\. Kept the space EXHPOL because Confluence would not let this account delete it\. Delete these pages by hand.*"Shipping Policy"/);
  });

  it('a space delete that took effect although its answer was an error counts as removed', async () => {
    await ready();
    httpHooks.unshift((q) => {
      if (q.method !== 'DELETE' || !q.path.startsWith('/wiki/rest/api/space/')) return undefined;
      site.spaces.clear();
      return reply(404, {});
    });
    expect((await runRemoval()).message).toContain('space EXHPOL and the demo records.');
  });

  it.each([['only the app can see', 'user'], ['nobody can see', 'any']])('a space %s is mentioned, never passed over in silence', async (_what, who) => {
    await ready();
    httpHooks.unshift((q) => {
      if (q.product !== 'confluence' || (who === 'user' && q.as !== 'user')) return undefined;
      return q.method === 'GET' && q.path.startsWith('/wiki/api/v2/spaces?') ? reply(200, { results: [] }) : reply(404, {});
    });
    const done = await runRemoval();
    expect(snap().spaces).toEqual(['EXHPOL']);
    if (who === 'user') {
      expect(done.message).toMatch(/Kept the space EXHPOL because Confluence would not show what else it holds/);
      // Named by id: the admin cannot open them, so the title is not theirs to see.
      expect(done.message).toMatch(/Delete these pages by hand.*"page 90000\d"/);
      expect(done.message).not.toContain('Shipping Policy');
    } else expect(done.message).toMatch(/Could not find the space EXHPOL: it is gone, or this account cannot see it/);
  });

  describe('MEET-3: a pack page whose create answer was lost, in a space that stays', () => {
    const packPages = () => [...pages.values()].filter((p) => p.title.startsWith('Defense pack'));
    const isCreate = (q: { method: string; path: string }) => q.method === 'POST' && q.path === '/wiki/api/v2/pages';
    /** The answer is lost whether or not Confluence made the page. Returns the title it was sent under. */
    const losePack = async (made = true) => {
      site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Their space' });
      await ready();
      if (made) loseCreate(isCreate);
      else httpHooks.unshift((q) => (isCreate(q) ? reply(502, {}) : undefined));
      await expect(buildDemoPack()).rejects.toThrow('502');
      const [sent] = kvPrefix('pack:').filter((k) => k.endsWith(':sent'));
      expect(packPages()).toHaveLength(made ? 1 : 0);
      return (store.get(sent!) as { title: string }).title;
    };

    it('is named with the pages to delete by hand, or deleted where the app may', async () => {
      const title = await losePack();
      expect((await runRemoval()).message).toMatch(new RegExp(`Delete these pages by hand.*"${title.replace(/[.()]/g, '\\$&')}"`));
      reset(); resetSite(); installFullSite();
      site.canDeletePages = true;
      await losePack();
      await runRemoval();
      expect(pages.size).toBe(0);
    });

    it('is neither deleted nor named when its text does not say it is that pack, or there is no page', async () => {
      const title = await losePack();
      site.canDeletePages = true;
      packPages()[0]!.body = '<p>Somebody else wrote this.</p>';
      expect((await runRemoval()).message).not.toContain(title);
      expect(packPages()).toHaveLength(1);
      reset(); resetSite(); installFullSite();
      const never = await losePack(false);
      expect((await runRemoval()).message).not.toContain(never);
    });

    it('is looked for again after a temporary error, and mentioned when Confluence refuses to look', async () => {
      const title = await losePack();
      const answer = { status: 503 };
      httpHooks.unshift((q) => (q.method === 'GET' && q.path.includes(encodeURIComponent('Defense pack: ')) ? reply(answer.status, {}) : undefined));
      let last: { __exhibitaError?: string } = {};
      for (let i = 0; i < 80 && !last.__exhibitaError; i++) last = await admin('removeStep');
      expect(last.__exhibitaError).toContain('503');
      answer.status = 403;
      const { message } = await runRemoval();
      expect(message).toContain(`"${title}"`);
      expect(message).toContain('may still be');
    });
  });

  it('a page already deleted by hand is not listed', async () => {
    site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Their space' });
    await ready();
    for (const [id, p] of [...pages]) if (p.title === 'Shipping Policy') pages.delete(id);
    const done = await runRemoval();
    expect(done.message).not.toContain('Shipping Policy');
    expect(done.message).toContain('Cancellation Policy');
  });

  it.each([[429], [500], [503]])('a temporary error (%i) deleting a page is tried again, not written off', async (status) => {
    site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Their space' });
    site.canDeletePages = true;
    await ready();
    let down = true;
    httpHooks.unshift((q) => (down && q.method === 'DELETE' && q.path.startsWith('/wiki/api/v2/pages/') ? reply(status, {}) : undefined));
    let last: { __exhibitaError?: string } = {};
    for (let i = 0; i < 60 && !last.__exhibitaError; i++) last = await admin('removeStep');
    expect(last.__exhibitaError).toContain(String(status));
    down = false;
    const done = await runRemoval();
    expect(pages.size).toBe(0);
    expect(done.message).not.toMatch(/by hand/);
  });

  it('the pack of a dispute that is kept keeps the space, and the message says why', async () => {
    addProject('DSP');
    site.canDeletePages = true;
    await ready();
    const kept = await keptDisputeWithPack();
    const done = await runRemoval();
    expect(issues.has(kept.key)).toBe(true);
    expect(pages.has(kept.pageId)).toBe(true);
    expect(done.message).toMatch(/Kept the space EXHPOL because it holds 1 page that is not part of the demo \("Defense pack/);
    // The policies and the demo disputes' own packs are gone; the space's home page stays with the space.
    expect([...pages.keys()].filter((id) => !id.startsWith('home'))).toEqual([kept.pageId]);
  });

  it.each(['page', 'blog post'])('a %s people added to the demo\'s space keeps the space', async (what) => {
    await ready();
    const { id } = site.spaces.get('EXHPOL')!;
    if (what === 'page') {
      pages.set('55', { title: 'Our notes', property: undefined });
      site.pageSpace.set('55', id);
    } else site.blogPosts.set('55', { title: 'Our notes', spaceId: id });
    const done = await runRemoval();
    expect(site.spaces.has('EXHPOL')).toBe(true);
    expect(done.message).toContain(`it holds 1 ${what} that is not part of the demo ("Our notes")`);
  });

  it('every pack built for a demo dispute goes with the space, earlier ones included', async () => {
    await ready();
    const first = await buildDemoPack();
    const again = await buildPackFor({ id: first.id, key: first.key }, 'analyst');
    expect(again.ok).toBe(true);
    await runRemoval();
    expect(snap().spaces).toEqual([]);
    expect(pages.size).toBe(0);
  });

  it('a pack page whose record is gone is still the demo\'s, and a page that only looks like one is not', async () => {
    await ready();
    const { id, key, pageId } = await buildDemoPack();
    store.delete(`pack:${id}`);
    const { id: spaceId } = site.spaces.get('EXHPOL')!;
    pages.set('55', { title: `Defense pack: ${key}, my notes`, property: undefined, body: '<p>call the customer</p>' });
    site.pageSpace.set('55', spaceId);
    site.canDeletePages = true;
    const done = await runRemoval();
    expect(pages.has('55')).toBe(true);
    expect(pages.has(pageId)).toBe(false);
    expect(done.message).toContain(`it holds 1 page that is not part of the demo ("Defense pack: ${key}, my notes")`);
  });

  it('a space made later under the same key is left alone', async () => {
    await ready();
    site.spaces.clear();
    pages.clear();
    site.spaces.set('EXHPOL', { id: '888', key: 'EXHPOL', name: 'Ours' });
    const done = await runRemoval();
    expect(site.spaces.has('EXHPOL')).toBe(true);
    expect(done.message.match(/Left the space EXHPOL alone: it is not the one setup made/g)).toHaveLength(1);
  });
});

describe('a demo set up by the version before this one', () => {
  /** What that version saved: no space id, no marks anywhere. */
  const asBefore = () => {
    const { createdSpaceId: _gone, ...old } = state() as SeedState & { createdSpaceId?: string };
    store.set('demo:seed:v1', old);
    site.descriptions.clear();
    for (const s of site.spaces.values()) delete s.description;
    for (const p of pages.values()) p.body = p.body?.replaceAll(setupMark(state().runId!), '');
    // Nor did it remember the pages of packs built before the latest one.
    for (const k of kvPrefix('pack:')) {
      const { earlier: _lost, ...pack } = store.get(k) as PackRecord;
      store.set(k, pack);
    }
  };

  it('is removed in full', async () => {
    await ready();
    asBefore();
    const done = await runRemoval();
    expect(done.message).toBe(`Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records.${NO_DSP}`);
    expect(snap()).toMatchObject({ byProject: {}, projects: [], spaces: [], pages: 0 });
    expect(kvKeys().filter((k) => !k.startsWith('config'))).toEqual([]);
  });

  it('is removed in full when a defense pack was built twice', async () => {
    await ready();
    const first = await buildDemoPack();
    expect((await buildPackFor({ id: first.id, key: first.key }, 'analyst')).ok).toBe(true);
    asBefore();
    expect((await runRemoval()).message).toBe(`Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records.${NO_DSP}`);
    expect(pages.size).toBe(0);
  });

  it.each([['its records', false], ['its records and the disputes project', true]])('is removed in full when that version had already removed %s', async (_what, projectToo) => {
    await ready();
    await buildDemoPack();
    asBefore();
    for (const k of [...kvPrefix('record:'), ...kvPrefix('pack:'), ...kvPrefix('progress:')]) store.delete(k);
    if (projectToo) {
      projects.delete('DSP');
      for (const k of keysIn('DSP')) issues.delete(k);
    }
    store.set('demo:seed:v1', { ...state(), removing: true });
    store.set('demo:remove-phase', { run: state().runId, at: 'projects', done: projectToo ? ['DSP'] : [] });
    await runRemoval();
    expect(snap()).toMatchObject({ projects: [], spaces: [], pages: 0 });
  });

  it('a pack whose dispute that version had already forgotten is kept, and called what it is', async () => {
    addProject('DSP');
    await ready();
    const { key, id } = await buildDemoPack();
    asBefore();
    // In a project of the user's, it deleted the work item, the ledger row and the records first.
    issues.delete(key);
    runSql('DELETE FROM disputes WHERE issue_key = ?', key);
    for (const p of ['record', 'pack', 'progress']) store.delete(`${p}:${id}`);
    const done = await runRemoval();
    expect(done.message).toContain(`it holds 1 defense pack that setup cannot match to a dispute ("Defense pack: ${key}`);
    expect(done.message).not.toMatch(/not part of the demo/);
  });

  it('a space with no id saved and none of its pages left cannot be proven, so it stays and is named', async () => {
    await ready();
    asBefore();
    for (const id of [...pages.keys()]) pages.delete(id);
    const done = await runRemoval();
    expect(site.spaces.has('EXHPOL')).toBe(true);
    expect(done.message).toMatch(/Left the space EXHPOL/);
  });

  it('a removal that version had half finished carries on to the end', async () => {
    await ready();
    store.set('demo:seed:v1', { ...state(), removing: true });
    store.set('demo:remove-phase', { run: state().runId, at: 'pages', done: [] });
    store.set('demo:remove-cursor', 'x');
    await runRemoval();
    expect(snap().projects).toEqual([]);
    expect(kvKeys().filter((k) => !k.startsWith('config'))).toEqual([]);
  });

  it('one from before the dispute ledger: its project with a hand-made item is kept, the rest goes', async () => {
    await ready();
    const { disputesKey: _none, ...old } = state();
    store.set('demo:seed:v1', old);
    runSql('DELETE FROM disputes');
    const mine = addIssue('DSP', { summary: 'filed by hand' }).key;
    const done = await runRemoval();
    expect(keysIn('DSP')).toEqual([mine]);
    expect(snap().projects).toEqual(['DSP']);
    expect(done.message).toMatch(/Kept project DSP/);
    expect(kvPrefix('record:')).toEqual([]);
  });

  it('one from before the dispute ledger finishes when the project in the settings is gone', async () => {
    await ready();
    const { disputesKey: _none, ...old } = state();
    store.set('demo:seed:v1', old);
    runSql('DELETE FROM disputes');
    projects.delete('DSP');
    for (const k of keysIn('DSP')) issues.delete(k);
    // Jira refuses a search that names a project it does not have.
    httpHooks.unshift((q) => (q.path === '/rest/api/3/search/jql' && /project = "DSP"/.test((q.body as { jql: string }).jql) ? reply(400, {}) : undefined));
    expect((await runRemoval()).status).toBe('done');
  });
});

describe('an interrupted removal', () => {
  it.each([['the state', 'demo:seed:v1'], ['the log', 'demo:remove-phase']])('clearing %s fails once at the very end: the message is still the whole one', async (_what, failing) => {
    await ready();
    const pack = await buildDemoPack();
    pages.set('55', { title: 'My page', property: undefined });
    site.pageSpace.set('55', site.spaces.get('EXHPOL')!.id);
    let armed = true;
    kvHooks.push((op, key) => {
      if (armed && op === 'delete' && key === failing) {
        armed = false;
        throw new Error('storage blip');
      }
    });
    const done = await runRemoval();
    expect(armed).toBe(false);
    expect(done.message).toMatch(/^Removed DSP, SUP, INC, DEP and the demo records\./);
    expect(done.message).toContain('it holds 1 page that is not part of the demo ("My page")');
    expect(done.message.split('by hand')[1]).toContain(pages.get(pack.pageId)!.title);
    expect((await admin('seedStart')).status).toBe('running');
  });

  it('a site with many real disputes: no single call reads them all', async () => {
    await ready();
    for (let i = 0; i < 300; i++) {
      store.set(`record:${70_000 + i}`, { dispute: { externalId: `dp_r${i}` } });
      store.set(`progress:${70_000 + i}`, { done: true });
    }
    let reads = 0;
    let most = 0;
    kvHooks.push((op) => void (op === 'get' && reads++));
    for (let i = 0; i < 400; i++) {
      reads = 0;
      const r = await admin('removeStep');
      most = Math.max(most, reads);
      if (r.status === 'done') break;
    }
    expect(store.has('demo:seed:v1')).toBe(false);
    expect(kvPrefix('progress:')).toHaveLength(300);
    expect(most).toBeLessThan(60);
  });

  it('is reported as unfinished by the status the page reads', async () => {
    await ready();
    expect(await admin<Progress>('seedStatus')).toMatchObject({ status: 'done', removing: false });
    await admin('removeStep');
    expect(await admin<Progress>('seedStatus')).toMatchObject({ removing: true });
    await runRemoval();
    expect(await admin<Progress>('seedStatus')).toMatchObject({ status: 'idle', removing: false });
  });

  it('survives any one write to storage or delete being lost, and ends the same', async () => {
    const isWrite = (q: { method: string }) => q.method === 'DELETE';
    const run = async (failAt: number) => {
      reset();
      resetSite();
      installFullSite();
      await ready();
      addIssue('SUP', { summary: 'filed by hand' });
      let n = 0;
      let armed = true;
      const hit = () => armed && ++n === failAt;
      // The delete or save takes effect, then the caller is told it failed.
      httpHooks.unshift((q) => {
        if (!isWrite(q) || !hit()) return undefined;
        armed = false;
        const key = /\/issue\/([A-Z]+-\d+)/.exec(q.path)?.[1];
        if (key) issues.delete(key);
        return reply(500, {});
      });
      kvHooks.push((op, key) => {
        if (op !== 'get' && (key.startsWith('demo:') || key === 'last-demo-removal') && hit()) {
          armed = false;
          throw new Error('storage blip');
        }
      });
      for (let i = 0; i < 400; i++) {
        const r = await admin<{ status?: string }>('removeStep');
        if (r.status === 'done' || r.status === 'idle') break;
      }
      expect(snap().projects, `failure at ${failAt}`).toEqual(['SUP']);
      expect(keysIn('SUP'), `failure at ${failAt}`).toHaveLength(1);
      // A log that could not be deleted belongs to a finished run, so the next removal ignores it.
      expect(kvKeys().filter((k) => !k.startsWith('config') && k !== 'demo:remove-phase'), `failure at ${failAt}`).toEqual([]);
      return n;
    };
    const total = await run(0);
    expect(total).toBeGreaterThan(20);
    for (let at = 1; at <= total; at += 7) await run(at);
  }, 120_000);
});

const addPage = (id: string, title: string, spaceId: string) => { pages.set(id, { title, property: undefined, body: '<p>ours</p>' }); site.pageSpace.set(id, spaceId); };
const ourSpace = () => site.spaces.get('EXHPOL')!;
const CLEAN = `Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records.${NO_DSP}`;
/** Jira as one account, without these work items: in its search, by key and in bulk. */
const hideFrom = (as: 'app' | 'user' | 'both', ...keys: string[]) => httpHooks.unshift((q) => {
  if (as !== 'both' && q.as !== as) return undefined;
  if (keys.some((k) => new RegExp(`/issue/${k}(?![0-9])`).test(q.path))) return reply(404, {});
  const bulk = q.path.endsWith('/issue/bulkfetch') ? (q.body as { issueIdsOrKeys: string[] }) : null;
  if (bulk) bulk.issueIdsOrKeys = bulk.issueIdsOrKeys.filter((k) => !keys.includes(k));
  const id = q.path === '/rest/api/3/search/jql' && /^project = (\d+)$/.exec((q.body as { jql: string }).jql)?.[1];
  if (!id) return undefined;
  const project = [...projects].find(([, p]) => p === id)![0];
  return reply(200, { issues: keysIn(project).filter((k) => !keys.includes(k)).map((k) => issues.get(k)!).map((i) => ({ id: i.id, key: i.key, fields: { summary: i.summary, creator: i.creator, labels: i.labels, created: i.created }, properties: i.properties })) });
});
/** Refuse one account the listing of a project. */
const refuseListing = (as: 'app' | 'user', project: string) => {
  const jql = `project = ${projects.get(project)}`;
  httpHooks.unshift((q) => (q.as === as && q.path === '/rest/api/3/search/jql' && (q.body as { jql: string }).jql === jql ? reply(400, {}) : undefined));
};
type Card = { cluster: { incidentKey: string }; tokens: { refunds: string; bug: string } };
const card = async () => ((await invoke(systemicHandler, 'getView')) as { clusters: Card[] }).clusters[0]!;
const queueRefunds = async () => { const c = await card(); await invoke(systemicHandler, 'queueRefunds', { incidentKey: c.cluster.incidentKey, token: c.tokens.refunds }); };
const fileBug = async () => { const c = await card(); await invoke(systemicHandler, 'fileCostBug', { incidentKey: c.cluster.incidentKey, token: c.tokens.bug }); };
const projectDeletes = () => requests.filter((q) => q.method === 'DELETE' && /\/rest\/api\/3\/project\//.test(q.path)).map((q) => q.path);

describe('a home page is only left out when it is the one Confluence made', () => {
  it('RM-1: a person\'s page that took its place keeps the space', async () => {
    await ready();
    const s = ourSpace();
    pages.delete(s.homepageId!);
    addPage('777', 'Our real refund rules', s.id);
    s.homepageId = '777';
    const done = await runRemoval();
    expect(pages.has('777'), done.message).toBe(true);
    expect(done.message).toContain('it holds 1 page that is not part of the demo ("Our real refund rules")');
  });

  it('RM-1: the one it made is left out even when it is no longer the home page', async () => {
    await ready();
    const s = ourSpace();
    const made = s.homepageId!;
    addPage('777', 'Our real refund rules', s.id);
    s.homepageId = '777';
    const done = await runRemoval();
    expect(done.message).not.toContain(pages.get(made)!.title);
  });

  it.each([['never written to since the space was made', 0, true], ['written later', 3_600_000, false]])('RM-1: with no id on record, the home page of now is left out only if it was %s', async (_what, later, goes) => {
    await ready();
    const { createdHomepageId: _none, ...old } = state();
    store.set('demo:seed:v1', old);
    const s = ourSpace();
    site.pageWritten.set(s.homepageId!, new Date(Date.parse(s.createdAt!) + later).toISOString());
    const done = await runRemoval();
    expect(site.spaces.has('EXHPOL'), done.message).toBe(!goes);
  });
});

describe('what a project or a space holds is what the app and the admin see together', () => {
  it.each(['app', 'user'] as const)('RM-2: a work item hidden from the %s keeps its project', async (as) => {
    await ready();
    const secret = addIssue('SUP', { summary: 'Legal hold, staff only' }).key;
    hideFrom(as, secret);
    const done = await runRemoval();
    expect(issues.has(secret), done.message).toBe(true);
    expect(done.message).toContain(`Kept project SUP because it holds 1 work item that is not part of the demo (${secret})`);
  });

  it.each(['app', 'user'] as const)('RM-2: when the %s is refused the listing, the project goes to the trash, not for good, and the message says so', async (as) => {
    await ready();
    const sup = projects.get('SUP')!;
    refuseListing(as, 'SUP');
    const done = await runRemoval();
    expect(snap().projects).toEqual([]);
    expect(projectDeletes().filter((p) => p.endsWith('enableUndo=true'))).toEqual([`/rest/api/3/project/${sup}?enableUndo=true`]);
    expect(done.message).toContain('Project SUP is in the Jira trash, because Jira would not show what it holds to both you and Exhibita.');
  });

  it('RM-2: a project that can hide work items from both accounts goes to the trash, even if the answer to its delete is lost', async () => {
    await ready();
    const sup = projects.get('SUP')!;
    site.securitySchemes.add(sup);
    const secret = addIssue('SUP', { summary: 'Legal hold' }).key;
    hideFrom('both', secret);
    let lost = false;
    httpHooks.unshift((q) => {
      if (lost || q.method !== 'DELETE' || !q.path.includes(`/project/${sup}`)) return undefined;
      lost = true;
      dropProject('SUP');
      return reply(502, {});
    });
    const done = await runRemoval();
    expect(projectDeletes().find((p) => p.includes(sup))).toContain('enableUndo=true');
    expect(done.message).toMatch(/Project SUP is in the Jira trash, because it has an issue security scheme/);
  });

  it.each([401, 403])('RM-2: a project goes to the trash when Jira refuses to say whether it can hide work items (%i)', async (status) => {
    await ready();
    const sup = projects.get('SUP')!;
    httpHooks.unshift((q) => (q.path === `/rest/api/3/project/${sup}/issuesecuritylevelscheme` ? reply(status, {}) : undefined));
    const done = await runRemoval();
    expect(projectDeletes().filter((x) => x.endsWith('enableUndo=true'))).toEqual([`/rest/api/3/project/${sup}?enableUndo=true`]);
    expect(done.message).toContain('Project SUP is in the Jira trash, because Jira would not say whether it can hold work items hidden from both you and Exhibita.');
  });

  it.each(['app', 'user'] as const)('RM-2: a listing cut short for the %s keeps the project', async (as) => {
    await ready();
    const jql = `project = ${projects.get('SUP')}`;
    httpHooks.unshift((q) => (q.as === as && q.path === '/rest/api/3/search/jql' && (q.body as { jql: string }).jql === jql ? reply(200, { issues: [], nextPageToken: 'more' }) : undefined));
    const done = await runRemoval();
    expect(snap().projects).toEqual(['SUP']);
    expect(done.message).toContain('Kept project SUP because Jira would not show what else it holds');
  });

  const hidePage = (as: 'app' | 'user', id: string) => httpHooks.unshift((q) => {
    if (q.as !== as) return undefined;
    if (q.path.includes(`/pages/${id}`)) return reply(404, {});
    if (!q.path.includes('/pages?limit=250')) return undefined;
    return reply(200, { results: [...pages].filter(([p]) => site.pageSpace.get(p) === ourSpace().id && p !== id).map(([p, { title }]) => ({ id: p, title })), _links: {} });
  });

  it('RM-4: a page only the app may open keeps the space, and is named by its id', async () => {
    await ready();
    addPage('777', 'Private notes', ourSpace().id);
    hidePage('user', '777');
    const done = await runRemoval();
    expect(pages.has('777')).toBe(true);
    expect(done.message).toContain('it holds 1 page that is not part of the demo ("page 777")');
    expect(done.message).not.toContain('Private notes');
  });

  it('RM-4: the app being refused the listing does not stop the space going, and the message says what was checked', async () => {
    await ready();
    httpHooks.unshift((q) => (q.as === 'app' && q.path.includes('?limit=250') ? reply(403, {}) : undefined));
    const done = await runRemoval();
    expect(snap().spaces).toEqual([]);
    expect(done.message).toContain('only what you can open in it was checked');
  });

  it('RM-4: a listing of pages cut short keeps the space', async () => {
    await ready();
    httpHooks.unshift((q) => (q.path.includes('/pages?limit=250') ? reply(200, { results: [], _links: { next: '/wiki/api/v2/x?cursor=1' } }) : undefined));
    const done = await runRemoval();
    expect(snap().spaces).toEqual(['EXHPOL']);
    expect(done.message).toContain('Kept the space EXHPOL because it holds more pages than Exhibita could check');
  });
});

describe('RM-5: a demo dispute whose create was never answered, in the user\'s own project', () => {
  /** Jira makes the first dispute or not, and does not answer. Returns the dispute's id. */
  const loseDispute = async (made: boolean, creator = 'app') => {
    addProject('DSP');
    expect((await runSetup()).status).toBe('done');
    let fired = false;
    httpHooks.unshift((q) => {
      if (fired || q.method !== 'POST' || q.path !== '/rest/api/3/issue') return undefined;
      fired = true;
      const b = q.body as { fields: { summary: string; labels: string[] }; properties: { key: string; value: unknown }[] };
      if (made) addIssue('DSP', { summary: b.fields.summary, labels: b.fields.labels, created: new Date().toISOString(), creator: { accountId: creator }, properties: Object.fromEntries(b.properties.map((p) => [p.key, p.value])) });
      return reply(502, {});
    });
    const first = queued.shift()!;
    await processIntake(first as never).catch(() => undefined);
    await drain();
    const id = (first.body as { dispute: { externalId: string } }).dispute.externalId;
    expect(ledgerKey(id)).toMatch(/^pending:.*:c$/);
    return id;
  };

  it('is found and deleted', async () => {
    const id = await loseDispute(true);
    const done = await runRemoval();
    expect(keysIn('DSP'), done.message).toEqual([]);
    expect(done.message).not.toContain(id);
  });

  it('is named while the search may not list it yet', async () => {
    const id = await loseDispute(false);
    const done = await runRemoval();
    expect(done.message).toContain(`Jira may still have made a work item for demo dispute ${id}. If it appears in project DSP, delete it.`);
  });

  it('is not mentioned once the search can be believed', async () => {
    const id = await loseDispute(false);
    runSql('UPDATE disputes SET issue_key = ? WHERE external_id = ?', `pending:${Date.now() - 600_000}:abc:c`, id);
    expect((await runRemoval()).message).not.toContain(id);
  });

  it('a person\'s work item that carries its id is left, and the dispute is named', async () => {
    const id = await loseDispute(true, 'someone');
    const done = await runRemoval();
    expect(keysIn('DSP')).toHaveLength(1);
    expect(done.message).toContain(id);
  });
});

describe('RM-6: a tracking work item and a cost bug whose create was never answered', () => {
  /** `change` is how the work item Jira made differs from what was asked for; null when it made none. */
  const loseBoth = async (change: Partial<Parameters<typeof addIssue>[1]> | null = {}) => {
    const fired = new Set<string>();
    httpHooks.unshift((q) => {
      const f = (q.body as { issueUpdates?: { fields: { project: { key: string }; summary: string; labels: string[] } }[] } | undefined)?.issueUpdates?.[0]?.fields;
      if (q.path !== '/rest/api/3/issue/bulk' || !f || fired.has(f.project.key)) return undefined;
      fired.add(f.project.key);
      if (change) addIssue(f.project.key, { summary: f.summary, labels: f.labels, created: new Date().toISOString(), ...change });
      return reply(502, {});
    });
    await queueRefunds();
    await fileBug();
    expect([...fired].sort()).toEqual(['DEP', 'SUP']);
    expect(kvPrefix('cluster:').filter((k) => /Intent$/.test(k))).toHaveLength(2);
  };

  it('are the demo\'s', async () => {
    await ready();
    await loseBoth();
    expect((await runRemoval()).message).toBe(CLEAN);
  });

  it.each([['made before the attempt', { created: '2026-12-01T00:00:00.000Z' }], ['with another title', { summary: 'Copied from the demo' }]])('one %s is a person\'s, whatever its label says', async (_what, change) => {
    await ready();
    await loseBoth(change);
    await runRemoval();
    expect(snap().projects).toEqual(['DEP', 'SUP']);
    expect([keysIn('SUP').length, keysIn('DEP').length]).toEqual([1, 1]);
  });

  it('are the demo\'s, and their entries go, also when the incident was deleted first', async () => {
    await ready();
    await loseBoth();
    issues.delete('INC-1');
    const { message } = await runRemoval();
    expect({ message, left: kvPrefix('cluster:') }).toEqual({ message: CLEAN, left: [] });
  });

  it('are named when they may still appear, also when the incident was deleted first', async () => {
    await ready();
    await loseBoth(null);
    issues.delete('INC-1');
    addIssue('SUP', { summary: 'filed by hand' });
    expect((await runRemoval()).message).toContain('Jira may still have made a work item called "Proactive refunds for INC-1".');
    expect(kvPrefix('cluster:')).toEqual([]);
  });

  it('a create Jira refused leaves no entry, whatever becomes of the incident', async () => {
    await ready();
    httpHooks.unshift((q) => (q.path === '/rest/api/3/issue/bulk' ? reply(400, {}) : undefined));
    await queueRefunds();
    await fileBug();
    issues.delete('INC-1');
    expect((await runRemoval()).message).toBe(CLEAN);
    expect(kvPrefix('cluster:')).toEqual([]);
  });

  it('are named when they may still appear in a project that stays', async () => {
    await ready();
    await loseBoth(null);
    addIssue('SUP', { summary: 'filed by hand' });
    const { message } = await runRemoval();
    expect(message).toContain('Jira may still have made a work item called "Proactive refunds for INC-1". If it appears in project SUP, delete it.');
    expect(message).not.toContain('has cost');
  });
});

describe('what was moved out of where the demo made it', () => {
  it.each([['DSP-5'], ['SUP-3'], ['INC-2']])('RM-7: %s is deleted where it is now', async (key) => {
    await ready();
    const mine = addIssue('OPS', { summary: 'ours' }).key;
    moveIssue(key, 'OPS');
    const done = await runRemoval();
    expect(keysIn('OPS'), done.message).toEqual([mine]);
    expect(done.message).toBe(CLEAN);
  });

  it('RM-7: also when the project it came from was deleted by hand', async () => {
    await ready();
    moveIssue('SUP-3', 'OPS');
    dropProject('SUP');
    await runRemoval();
    expect(keysIn('OPS')).toEqual([]);
  });

  it('RM-7: one that can no longer be proven the demo\'s is left and named, also when its project is kept', async () => {
    await ready();
    const now = moveIssue('SUP-3', 'OPS');
    issues.get(now)!.summary = 'We use this one now';
    addIssue('SUP', { summary: 'filed by hand' });
    const done = await runRemoval();
    expect(keysIn('OPS')).toEqual([now]);
    expect(done.message).toContain(`Left ${now} alone: it was moved out of a demo project`);
  });

  it('RM-7: one Jira will not show to either account is named', async () => {
    await ready();
    moveIssue('SUP-3', 'OPS');
    httpHooks.unshift((q) => (q.method === 'GET' && q.path.includes('/issue/SUP-3?') ? reply(403, {}) : undefined));
    expect((await runRemoval()).message).toContain('Jira would not show Exhibita what became of SUP-3, which setup made.');
  });

  it('RM-7: many at once, and a lost answer in the middle, end the same', async () => {
    await ready();
    const moved = keysIn('SUP').slice(0, 25).map((k) => moveIssue(k, 'OPS'));
    let n = 0;
    httpHooks.unshift((q) => (q.method === 'DELETE' && findIssue(q.path.split('/').pop()!)?.key === moved[7] && n++ === 0 ? (issues.delete(moved[7]!), reply(500, {})) : undefined));
    expect((await runRemoval()).message).toBe(CLEAN);
    expect(n).toBeGreaterThan(0);
    expect(keysIn('OPS')).toEqual([]);
  });

  it.each(['known to the ledger by its old key', 'known by its new one', 'and the save after the ledger was put right is lost'])('RM-7: a dispute sent by hand for a demo order and moved out is left there, and the ledger follows it (%s)', async (how) => {
    await ready();
    await intake(newDispute('ORD-10039', 'dp_hand'), false);
    const now = moveIssue(ledgerKey('dp_hand'), 'OPS');
    if (how.includes('new one')) runSql('UPDATE disputes SET issue_key = ? WHERE external_id = ?', now, 'dp_hand');
    let lose = how.includes('lost');
    kvHooks.push((op, key) => { if (lose && op === 'set' && key === 'demo:remove-phase' && ledgerKey('dp_hand') === now) { lose = false; throw new Error('storage blip'); } });
    const { message } = await runRemoval();
    expect(lose).toBe(false);
    expect(issues.has(now), message).toBe(true);
    expect(message).toBe(CLEAN);
    expect(ledgerKey('dp_hand')).toBe(now);
    expect(store.has(`record:${issues.get(now)!.id}`)).toBe(true);
  });

  it('RM-7: one whose stored record is gone is left there too, on what the work item says it holds', async () => {
    await ready();
    await intake(newDispute('ORD-10039', 'dp_hand'), false);
    const now = moveIssue(ledgerKey('dp_hand'), 'OPS');
    store.delete(`record:${issues.get(now)!.id}`);
    const { message } = await runRemoval();
    expect(issues.has(now), message).toBe(true);
  });

  it.each([['SUP-3', 'INC'], ['DSP-5', 'SUP'], ['INC-2', 'DEP']])('RM-7: %s moved into %s, another project setup made, is still the demo\'s there, whatever its title', async (key, project) => {
    await ready();
    issues.get(moveIssue(key, project))!.summary = 'edited';
    expect((await runRemoval()).message).toBe(CLEAN);
  });

  it('RM-7: the same for a tracking work item, and a person\'s work item beside it stays', async () => {
    await ready();
    await queueRefunds();
    moveIssue(keysIn('SUP').at(-1)!, 'DEP');
    const mine = addIssue('DEP', { summary: 'filed by hand' }).key;
    const { message } = await runRemoval();
    expect(keysIn('DEP')).toEqual([mine]);
    expect(message).toContain(`Kept project DEP because it holds 1 work item that is not part of the demo (${mine})`);
  });

  it('RM-7: where the project it came from is no longer setup\'s, its old key proves nothing', async () => {
    await ready();
    dropProject('SUP');
    addProject('SUP');
    const now = moveIssue(addIssue('SUP', { key: 'SUP-3', summary: 'A real ticket' }).key, 'INC');
    const { message } = await runRemoval();
    expect(issues.has(now), message).toBe(true);
  });

  it('RM-9: a policy page is deleted where it is now, or named', async () => {
    await ready();
    const id = state().createdPages![0]!;
    const { title } = pages.get(id)!;
    site.spaces.set('REAL', { id: '999', key: 'REAL', name: 'Real' });
    site.pageSpace.set(id, '999');
    const done = await runRemoval();
    expect(done.message).toBe(CLEAN.replace(NO_DSP, ` Delete this page by hand, because Confluence did not let the app do it: "${title}".${NO_DSP}`));
  });

  it('RM-12: a real dispute moved out does not keep the project, and the ledger follows it', async () => {
    await ready();
    const now = moveIssue(await realDispute(), 'OPS');
    const done = await runRemoval();
    expect(issues.has(now)).toBe(true);
    expect(ledgerKey('dp_real')).toBe(now);
    expect(done.message).toBe(CLEAN);
  });
});

it('what was moved, never answered or may be hidden is dealt with and told the same, whichever delete or save is lost', async () => {
  const run = async (failAt: number) => {
    reset();
    resetSite();
    installFullSite();
    addProject('DSP');
    expect((await runSetup()).status).toBe('done');
    let unanswered = true;
    httpHooks.unshift((q) => {
      if (!unanswered || q.method !== 'POST' || q.path !== '/rest/api/3/issue') return undefined;
      unanswered = false;
      const b = q.body as { fields: { summary: string }; properties: { key: string; value: unknown }[] };
      addIssue('DSP', { summary: b.fields.summary, created: new Date().toISOString(), creator: { accountId: 'app' }, properties: Object.fromEntries(b.properties.map((x) => [x.key, x.value])) });
      return reply(502, {});
    });
    await processIntake(queued.shift()! as never).catch(() => undefined);
    await drain();
    moveIssue('SUP-3', 'OPS');
    issues.get(moveIssue('SUP-4', 'DEP'))!.summary = 'edited';
    const page = state().createdPages![0]!;
    site.pageSpace.set(page, '999');
    site.securitySchemes.add(projects.get('INC')!);
    let n = 0;
    const hit = () => ++n === failAt;
    // The delete takes effect and its answer is lost; a save fails before it takes effect.
    httpHooks.unshift((q) => {
      if (q.method !== 'DELETE' || !hit()) return undefined;
      const key = /\/issue\/([A-Z]+-\d+)/.exec(q.path)?.[1];
      const project = /\/project\/(\d+)/.exec(q.path)?.[1];
      if (key) issues.delete(key);
      if (project) dropProject([...projects].find(([, id]) => id === project)![0]);
      if (q.path.includes('/space/')) { for (const [id, s] of site.pageSpace) if (s === ourSpace().id) pages.delete(id); site.spaces.clear(); }
      return reply(500, {});
    });
    kvHooks.push((op, key) => { if (op !== 'get' && key === 'demo:remove-phase' && hit()) throw new Error('storage blip'); });
    const { message } = await runRemoval();
    expect(snap().byProject, `failure at ${failAt}`).toEqual({});
    expect(message, `failure at ${failAt}`).toContain('Removed SUP, INC, DEP, space EXHPOL and the demo records. Project INC is in the Jira trash');
    expect(message, `failure at ${failAt}`).toContain(`Delete this page by hand, because Confluence did not let the app do it: "${pages.get(page)!.title}".`);
    return n;
  };
  const total = await run(0);
  expect(total).toBeGreaterThan(20);
  for (let at = 1; at <= total; at += at > 64 ? 2 : 13) await run(at);
}, 120_000);

describe('what an earlier version left', () => {
  it('RM-8: pages it may have found rather than made are not called the demo\'s', async () => {
    await ready();
    const { createdPages: _p, createdSpaceId: _i, ...old } = state();
    store.set('demo:seed:v1', { ...old, createdSpace: null });
    site.canDeletePages = true;
    const before = pages.size;
    const { message } = await runRemoval();
    expect(pages.size).toBe(before);
    expect(message).not.toMatch(/Delete (this|these) pages? by hand/);
    expect(message).toMatch(/may have been there before setup, so check them before you delete any: "Refund & Returns Policy", "Shipping Policy", "Cancellation Policy"\./);
  });

  it('RM-10: the entries of a demo removed before are cleared, and the work items they name are not taken for this demo\'s', async () => {
    await ready();
    const c = ((await invoke(systemicHandler, 'getView')) as { clusters: { cluster: { incidentKey: string }; tokens: { refunds: string } }[] }).clusters[0]!;
    await invoke(systemicHandler, 'queueRefunds', { incidentKey: c.cluster.incidentKey, token: c.tokens.refunds });
    const old = kvPrefix('cluster:').map((k) => [k, store.get(k)] as const);
    const tracking = keysIn('SUP').at(-1)!;
    await runRemoval();
    for (const [k, v] of old) store.set(k, v); // that version had no code to delete them
    runSql("UPDATE audit_log SET at = '2026-12-01 00:00:00'");
    await ready();
    expect(issues.has('INC-1')).toBe(true);
    addIssue('SUP', { key: tracking, summary: 'Somebody\'s own' });
    const done = await runRemoval();
    expect(kvPrefix('cluster:')).toEqual([]);
    expect(keysIn('SUP'), done.message).toEqual([tracking]);
  });

  it('RM-10: nor the other work items such an entry names, when one of its keys was made again', async () => {
    await ready();
    await queueRefunds();
    await fileBug();
    const old = kvPrefix('cluster:').map((k) => [k, store.get(k)] as const);
    const bug = keysIn('DEP').at(-1)!;
    await runRemoval();
    for (const [k, v] of old) store.set(k, v);
    runSql("UPDATE audit_log SET at = '2026-12-01 00:00:00'");
    await ready();
    await queueRefunds();
    expect(addIssue('DEP', { summary: 'Somebody\'s own' }).key).toBe(bug);
    const { message } = await runRemoval();
    expect(keysIn('DEP'), message).toEqual([bug]);
    expect(snap().projects).toEqual(['DEP']);
    expect(kvPrefix('cluster:')).toEqual([]);
  });

  it('RM-8: a page it found is not written to when its setup is resumed, and removal asks for it to be checked', async () => {
    site.spaces.set('EXHPOL', { id: '4242', key: 'EXHPOL', name: 'Our policies', homepageId: 'h1', createdAt: '2026-11-01T00:00:00Z' });
    const theirs = { title: 'Refund & Returns Policy', property: undefined, body: '<p>our real rules</p>' };
    pages.set('555', { ...theirs });
    site.pageSpace.set('555', '4242');
    await admin('seedStart');
    while (state().stepIndex < 5) await admin('seedStep');
    const { createdPages: _p, createdSpaceId: _i, createdHomepageId: _h, ...old } = state();
    const policy = generateWorld({ seed: old.seed, now: old.now }).policies.find((p) => p.title === theirs.title)!;
    store.set('demo:seed:v1', { ...old, createdSpace: null, status: 'failed', error: 'x', refs: { ...old.refs, [policy.ref]: '555' } });
    expect((await runSetup()).status).toBe('done');
    expect(pages.get('555')).toEqual(theirs);
    const { message } = await runRemoval();
    expect(message).toContain('may have been there before setup, so check them before you delete any: "Refund & Returns Policy".');
    expect(message).toMatch(/Delete these pages by hand[^.]*: "Refund & Returns Policy \(Exhibita demo\)", "Shipping Policy", "Cancellation Policy"\./);
  });
});

function dropProject(key: string) {
  projects.delete(key);
  for (const k of keysIn(key)) issues.delete(k);
}
