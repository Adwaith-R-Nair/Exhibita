// What the demo's setup and removal meet on a site people use: archived work items, an upgrade in the middle of a
// removal, a removed disputes project, a reinstalled app, and settings saved while setup runs.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import * as actions from '../../src/actions/index';
import { signPayload } from '../../src/core/intake/signature';
import { handleIntake } from '../../src/intake/webtrigger';
import { processIntake } from '../../src/intake/consumer';
import { loadOpenQueue } from '../../src/lib/queue';
import type { SeedState } from '../../src/lib/seed';
import { systemicHandler } from '../../src/resolvers/systemic';
import { intake, newDispute } from '../support/demo-site';
import { addIssue, addProject, archived, hidden, findIssue, httpHooks, invoke, issues, kvHooks, moveIssue, pages, projects, queued, renameProject, reply, requests, reset, runSql, sqlHooks, store } from '../support/forge';
import { admin, drain, installFullSite, NO_DSP, resetSite, runRemoval, runSetup, site, type Progress } from '../support/fullsite';

beforeEach(() => {
  reset();
  resetSite();
  installFullSite();
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

const state = () => store.get('demo:seed:v1') as SeedState;
const itemOf = (id: string) => { const row = runSql('SELECT issue_key FROM disputes WHERE external_id = ?', id)[0]; return row && findIssue(String(row.issue_key)); };
const realDispute = async (id: string) => { await intake({ ...newDispute('ORD-10039', id), orderId: 'REAL-O9' }, false); return itemOf(id)!; };
/** Set up without the disputes, which take the longest and matter to few of these tests. */
const setUpOnly = async () => { expect((await runSetup()).status).toBe('done'); queued.length = 0; };
const archive = (project: string, fields: Parameters<typeof addIssue>[1] = { summary: 'my own work' }) => { const item = addIssue(project, fields); archived.add(item.id); return item; };
const isBulk = (path: string) => path.endsWith('/issue/bulkfetch');

describe('LIFE-2: a project goes for good only when everything in it is accounted for', () => {
  it.each(['DSP', 'SUP', 'INC', 'DEP'])('an archived work item somebody added to %s keeps it, and is named', async (project) => {
    await setUpOnly();
    const mine = archive(project);
    const { message } = await runRemoval();
    expect(findIssue(mine.id)?.key).toBe(mine.key);
    expect(message).toMatch(new RegExp(`Kept (the Disputes )?project ${project} because it holds 1 work item that is not part of the demo \\(${mine.key}\\)`));
    expect([...issues.values()].filter((i) => i.key.startsWith(`${project}-`)).map((i) => i.key)).toEqual([mine.key]);
  });

  it.each(['app', 'user'] as const)('also one only the other account may open (hidden from the %s)', async (as) => {
    await setUpOnly();
    const mine = archive('SUP');
    if (as === 'user') hidden.add(mine.key);
    else httpHooks.unshift((q) => (q.as === 'app' && isBulk(q.path) && JSON.stringify(q.body).includes(`"${mine.key}"`) ? reply(200, { issues: [] }) : undefined));
    const { message } = await runRemoval();
    expect(findIssue(mine.id)).toBeDefined();
    expect(message).toContain(mine.key);
  });

  it('also one far past the last number a search shows, behind deleted ones', async () => {
    await setUpOnly();
    const added = Array.from({ length: 320 }, () => addIssue('SUP', { summary: 'a trial import' }));
    const mine = added.pop()!;
    archived.add(mine.id);
    for (const i of added) issues.delete(i.key);
    await runRemoval();
    expect(findIssue(mine.id)).toBeDefined();
  });

  it('the demo\'s own archived work items keep nothing', async () => {
    await setUpOnly();
    await drain();
    for (const i of issues.values()) if (Number(i.key.split('-')[1]) % 2) archived.add(i.id);
    const { message } = await runRemoval();
    expect(message).toMatch(/^Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records\./);
    expect(issues.size).toBe(0);
  });

  it('in a project that stays, the demo\'s archived work items are deleted too', async () => {
    await setUpOnly();
    const mine = addIssue('SUP', { summary: 'mine' });
    for (const i of issues.values()) if (i.key.startsWith('SUP-') && i !== mine) archived.add(i.id);
    await runRemoval();
    expect([...issues.values()].map((i) => i.key)).toEqual([mine.key]);
  });

  it('a number whose work item was moved away is nothing of this project\'s', async () => {
    await setUpOnly();
    const mine = addIssue('SUP', { summary: 'mine' });
    addProject('OPS');
    const to = moveIssue(mine.key, 'OPS');
    archived.add(mine.id);
    const { message } = await runRemoval();
    expect(message).toMatch(/^Removed DSP, SUP, INC, DEP, /);
    expect(issues.has(to)).toBe(true);
  });

  it.each(['app', 'user'] as const)('when Jira will not let the %s read by number, the projects go to the trash, and the message says why', async (as) => {
    await setUpOnly();
    httpHooks.unshift((q) => (q.as === as && isBulk(q.path) && JSON.stringify(q.body).includes('SUP-') ? reply(403, {}) : undefined));
    const { message } = await runRemoval();
    expect([...site.trashed]).toContain('SUP');
    expect(message).toMatch(/Project SUP is in the Jira trash, because Jira would not show what it holds to both you and Exhibita\./);
  });

  it('a temporary error reading by number is tried again', async () => {
    await setUpOnly();
    const mine = archive('SUP');
    let left = 3;
    httpHooks.unshift((q) => (isBulk(q.path) && JSON.stringify(q.body).includes('SUP-') && left-- > 0 ? reply(503, {}) : undefined));
    await runRemoval();
    expect(left).toBeLessThan(0);
    expect(findIssue(mine.id)).toBeDefined();
  });

  it('one archived between the search and the delete is found, because the numbers are read after the search', async () => {
    await setUpOnly();
    const mine = addIssue('SUP', { summary: 'mine' });
    let searched = false;
    httpHooks.push((q) => { if (q.path.endsWith('/search/jql') && JSON.stringify(q.body).includes(projects.get('SUP') ?? 'none') && !searched) { searched = true; archived.add(mine.id); } return undefined; });
    await runRemoval();
    expect(findIssue(mine.id)).toBeDefined();
  });

  it('with thousands of numbers missing it reads a bounded part in one call, and the project goes to the trash', async () => {
    await setUpOnly();
    addIssue('SUP', { key: 'SUP-9000', summary: 'the last of many' });
    moveIssue('SUP-9000', 'OPS');
    addIssue('DEP', { key: 'DEP-9001', summary: 'x' });
    issues.delete('DEP-9001');
    // The demo's own highest number is what says how far the numbers went.
    const last = [...issues.values()].filter((i) => i.key.startsWith('SUP-')).pop()!;
    issues.delete(last.key);
    const ref = Object.entries(state().refs).find(([, key]) => key === last.key)![0];
    const now = state();
    now.refs[ref] = 'SUP-9002';
    now.itemIds = { ...now.itemIds, 'SUP-9002': last.id };
    last.key = 'SUP-9002';
    issues.set(last.key, last);
    store.set('demo:seed:v1', now);
    let most = 0;
    for (let i = 0; i < 400; i++) {
      const before = requests.length;
      const at = await admin<{ status: string; message: string }>('removeStep');
      most = Math.max(most, requests.slice(before).filter((q) => isBulk(q.path)).length);
      if (at.status !== 'done') continue;
      expect(at.message).toMatch(/Project SUP is in the Jira trash, because .*archived/);
      break;
    }
    expect([...site.trashed]).toEqual(['SUP']);
    expect(most).toBeGreaterThan(20);
    expect(most).toBeLessThanOrEqual(80);
  });

  // The removal notes each project's key when it starts, and can be continued much later.
  it.each([['after the removal started', 'DEP'], ['when another project is gone already', 'DSP']])('a project whose key is changed %s keeps its archived work item', async (_, until) => {
    await setUpOnly();
    const mine = archive('DEP');
    do await admin('removeStep'); while (until !== 'DEP' && projects.has(until));
    renameProject('DEP', 'HELP');
    const { message } = await runRemoval();
    expect(findIssue(mine.id)?.key).toBe(`HELP-${mine.key.split('-')[1]}`);
    expect(message).toContain(`Kept project HELP because it holds 1 work item that is not part of the demo (${mine.key})`);
    expect([...issues.values()].map((i) => i.id)).toEqual([mine.id]);
  });

  it('also when the key changes while the project is being read, and when it changes twice', async () => {
    await setUpOnly();
    const mine = archive('SUP');
    await admin('removeStep');
    renameProject('SUP', 'HELP');
    let left = 1;
    httpHooks.push((q) => { if (isBulk(q.path) && JSON.stringify(q.body).includes('"HELP-') && left-- > 0) renameProject('HELP', 'DESK'); return undefined; });
    const { message } = await runRemoval();
    expect(left).toBeLessThan(1);
    expect(findIssue(mine.id)).toBeDefined();
    expect(message).toContain(`Kept project DESK because it holds 1 work item that is not part of the demo (${findIssue(mine.id)!.key})`);
    expect(issues.size).toBe(1);
  });

  it('a project whose key changed and that holds only the demo still goes', async () => {
    await setUpOnly();
    await admin('removeStep');
    renameProject('SUP', 'HELP');
    expect((await runRemoval()).message).toMatch(/^Removed DSP, HELP, INC, DEP, space EXHPOL and the demo records\./);
    expect(projects.size).toBe(0);
  });

  it('the ordinary demo costs a few more requests for each project', async () => {
    await setUpOnly();
    requests.length = 0;
    await runRemoval();
    expect(requests.filter((q) => isBulk(q.path)).length).toBeLessThanOrEqual(4 * 8 + 4);
  });

  it('an archived page somebody wrote keeps the space', async () => {
    await setUpOnly();
    const space = [...site.spaces.values()][0]!;
    pages.set('77001', { title: 'Our old notes', property: undefined, body: '<p>ours</p>' });
    site.pageSpace.set('77001', space.id);
    site.archivedPages.add('77001');
    const { message } = await runRemoval();
    expect(pages.has('77001')).toBe(true);
    expect(message).toMatch(/Kept the space EXHPOL because it holds 1 page that is not part of the demo \("Our old notes"\)/);
  });
});

describe('LIFE-3: what the closing message says of the disputes that keep a project', () => {
  it('one whose stored record is gone is named, and nothing says that its record stays', async () => {
    await setUpOnly();
    const item = await realDispute('dp_real_A');
    store.delete(`record:${item.id}`); // As the released version's first removal step did, before an upgrade.
    const { message } = await runRemoval();
    expect(message).toContain('holds 1 dispute that is not part of the demo');
    expect(message).not.toMatch(/records? stays?/);
    expect(message).toMatch(new RegExp(`no stored record of ${item.key}\\b.*send its dispute webhook again`));
  });

  it('with some gone and some there, it says which is which', async () => {
    await setUpOnly();
    const [gone] = [await realDispute('dp_real_A'), await realDispute('dp_real_B'), await realDispute('dp_real_C')];
    store.delete(`record:${gone!.id}`);
    const { message } = await runRemoval();
    expect(message).toContain('holds 3 disputes that are not part of the demo; the records of 2 of the disputes stay.');
    expect(message).toContain(`no stored record of ${gone!.key}.`);
  });

  it('a demo dispute made while it runs, when Jira will not say who the app is, is not called a real one', async () => {
    expect((await runSetup()).status).toBe('done');
    const [late] = queued.splice(0);
    const id = (late!.body as { dispute: { externalId: string } }).dispute.externalId;
    httpHooks.unshift((q) => (q.as === 'app' && q.path.endsWith('/myself') ? reply(403, {}) : undefined));
    // The worker that made it died there, so nothing but its own property says what it is.
    const made = addIssue('DSP', { summary: 'made late', creator: { accountId: 'app' }, properties: { exhibita: { dispute: { externalId: id } } } });
    const { message } = await runRemoval();
    expect(findIssue(made.id)).toBeDefined();
    expect(message).not.toMatch(/dispute that is not part of the demo|records? stays?|webhook again/);
    expect(message).toMatch(new RegExp(`1 work item that may be the demo's, though setup cannot prove it \\(${made.key}\\)`));
  });

  it('a dispute the same removal deletes later on is not said to keep the project', async () => {
    await setUpOnly();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Sent by hand for a demo order, so the demo's in a project setup made (D-23). The worker dies after the create.
      let dead = false;
      httpHooks.unshift((q) => (dead ? reply(503, {}) : q.method === 'POST' && q.path.endsWith('/rest/api/3/issue') ? void (dead = true) : undefined));
      const event = { body: { dispute: newDispute('ORD-10039', 'dp_hand_1'), raw: {} } } as never;
      sqlHooks.push(() => { if (dead) throw new Error('gone'); });
      await processIntake(event).catch(() => undefined);
      sqlHooks.length = 0;
      dead = false;
      httpHooks.shift();
      expect(String(runSql("SELECT issue_key FROM disputes WHERE external_id = 'dp_hand_1'")[0]!.issue_key)).toMatch(/^pending:.*:c$/);
      let at: Progress;
      do at = await admin('removeStep'); while (!at.message.startsWith('Kept the Disputes project'));
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await processIntake(event);
      const { message } = await runRemoval();
      expect([...issues.values()]).toEqual([]);
      expect(message).toBe(`Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records.${NO_DSP}`);
    } finally {
      sqlHooks.length = 0;
      vi.useRealTimers();
    }
  });

  it('a dispute left alone for want of proof is judged again once its record is stored, and not stripped of it', async () => {
    await setUpOnly();
    // The worker dies before it stores the record, and Jira will not say who the app is.
    let dies = true;
    kvHooks.push((op, k) => { if (dies && op === 'set' && k.startsWith('intake:')) { dies = false; throw new Error('storage down'); } });
    const event = { body: { dispute: newDispute('ORD-10039', 'dp_hand_1'), raw: {} } } as never;
    await expect(processIntake(event)).rejects.toThrow('storage down');
    const refuse = (q: { as: string; path: string }) => (q.as === 'app' && q.path.endsWith('/myself') ? reply(403, {}) : undefined);
    httpHooks.unshift(refuse);
    let at: Progress;
    do at = await admin('removeStep'); while (at.message !== 'Deleted 0 demo disputes');
    httpHooks.splice(httpHooks.indexOf(refuse), 1);
    await processIntake(event);
    const { message } = await runRemoval();
    expect([...issues.values()]).toEqual([]);
    expect(message).toBe(`Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records.${NO_DSP}`);
  });

  it('a dispute whose record is stored before the end is not said to have none', async () => {
    await setUpOnly();
    const item = await realDispute('dp_real_A');
    const record = store.get(`record:${item.id}`);
    store.delete(`record:${item.id}`);
    let at: Progress;
    do at = await admin('removeStep'); while (!at.message.startsWith('Kept the Disputes project'));
    store.set(`record:${item.id}`, record);
    const { message } = await runRemoval();
    expect(message).toContain('holds 1 dispute that is not part of the demo; its records stay.');
    expect(message).not.toContain('no stored record');
  });

  it('with a real dispute and an unclear work item in one project, the records are said to be the dispute\'s', async () => {
    expect((await runSetup()).status).toBe('done');
    const id = (queued.splice(0)[0]!.body as { dispute: { externalId: string } }).dispute.externalId;
    await realDispute('dp_real_A');
    const made = addIssue('DSP', { summary: 'made late', creator: { accountId: 'app' }, properties: { exhibita: { dispute: { externalId: id } } } });
    httpHooks.unshift((q) => (q.as === 'app' && q.path.endsWith('/myself') ? reply(403, {}) : undefined));
    const { message } = await runRemoval();
    expect(message).toContain(`holds 1 dispute that is not part of the demo, and 1 work item that may be the demo's, though setup cannot prove it (${made.key}); the records of the dispute stay. Delete ${made.key} in Jira if you do not need it.`);
  });

  it('a person\'s work item that says it holds a dispute is a work item, not a dispute', async () => {
    await setUpOnly();
    const mine = addIssue('DSP', { summary: 'mine', properties: { exhibita: { dispute: { externalId: 'dp_whatever' } } } });
    const { message } = await runRemoval();
    expect(message).toContain(`holds 1 work item that is not part of the demo (${mine.key}).`);
  });
});

describe('LIFE-4: the disputes project in the settings is gone', () => {
  const setup = () => admin<{ config: { projectKey: string }; projectExists: boolean | null }>('getSetup');
  const send = async (externalId: string) => {
    const secret = store.get('secret:webhook-secret:v1') as string;
    const body = JSON.stringify({ id: 'evt_1', type: 'charge.dispute.created', created: 1_799_000_000, data: { object: { id: externalId, amount: 5000, currency: 'usd', reason: 'general', charge: 'ch_x', payment_method_details: { card: { brand: 'visa' } }, evidence_details: { due_by: 1_800_000_000 }, metadata: {} } } });
    return (await handleIntake({ method: 'POST', headers: { 'x-exhibita-signature': [signPayload(body, secret, Math.floor(Date.now() / 1000))] }, body } as never)).outputKey;
  };

  it('removal says so, and the setup page goes on saying so until there is one again', async () => {
    await setUpOnly();
    expect((await setup()).projectExists).toBe(true);
    const { message } = await runRemoval();
    expect(message).toMatch(/no project DSP.*New disputes are refused until you create or choose a disputes project on the setup page\./);
    expect((await setup()).projectExists).toBe(false);
    expect((await setup()).projectExists).toBe(false);
    await admin('createProject');
    expect((await setup()).projectExists).toBe(true);
    expect(await admin('saveSetup', { projectKey: 'PAY' })).toMatchObject({ projectExists: false });
    addProject('PAY');
    expect(await admin('saveSetup', { projectKey: 'PAY' })).toMatchObject({ projectExists: true });
  });

  it('says nothing of it when the settings name a project that is there, or Jira would not say', async () => {
    await setUpOnly();
    addProject('PAY');
    await admin('saveSetup', { projectKey: 'PAY' });
    expect((await runRemoval()).message).toBe('Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records.');
    httpHooks.unshift((q) => (q.path.endsWith('/project/PAY') ? reply(403, {}) : undefined));
    expect((await setup()).projectExists).toBeNull();
  });

  it('the webhook refuses a dispute, so the processor sends it again, and takes it once there is a project', async () => {
    await setUpOnly();
    await admin('rotateSecret');
    await runRemoval();
    expect(await send('dp_real_A')).toBe('not-configured');
    expect(queued).toEqual([]);
    await admin('createProject');
    expect(await send('dp_real_A')).toBe('queued');
    await drain();
    expect(itemOf('dp_real_A')).toBeDefined();
  });

  it('a project Jira cannot look up just now refuses nothing: the queue tries again by itself', async () => {
    await setUpOnly();
    await admin('rotateSecret');
    httpHooks.unshift((q) => (q.path.endsWith('/project/DSP') ? reply(503, {}) : undefined));
    expect(await send('dp_real_A')).toBe('queued');
  });

  describe('a dispute the webhook had accepted before the project went', () => {
    const accepted = async () => {
      await setUpOnly();
      await admin('rotateSecret');
      expect(await send('dp_real_A')).toBe('queued');
      return queued.splice(0)[0] as never;
    };
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const waiting = async () => (await admin<{ waiting: string[] }>('getSetup')).waiting;
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); return () => { vi.useRealTimers(); }; });

    it('is named by the closing message when its work item was not made yet, and is taken in once there is a project', async () => {
      const event = await accepted();
      let left = 1;
      httpHooks.unshift((q) => (q.method === 'POST' && q.path.endsWith('/rest/api/3/issue') && left-- > 0 ? reply(503, {}) : undefined));
      await processIntake(event).catch(() => undefined);
      const { message } = await runRemoval();
      expect(message).toContain('Exhibita had already accepted dp_real_A, and has no work item for it yet.');
      expect(await waiting()).toEqual(['dp_real_A']);
      later(10 * 60_000);
      await expect(processIntake(event)).rejects.toThrow('Project DSP not found');
      await admin('createProject');
      later(10 * 60_000);
      await processIntake(event);
      expect(itemOf('dp_real_A')).toBeDefined();
      expect(await waiting()).toEqual([]);
    });

    it('is named on the setup page when its first delivery came after the removal, also long after', async () => {
      const event = await accepted();
      expect((await runRemoval()).message).not.toContain('dp_real_A'); // Nothing but the queue knew of it.
      for (let i = 0; i < 3; i++) { await expect(processIntake(event)).rejects.toThrow('Project DSP not found'); later(2 * 60_000); }
      expect(await waiting()).toEqual(['dp_real_A']);
      // The queue has given up by the time there is a project: somebody has to send it again.
      later(25 * 3600_000);
      await admin('createProject');
      expect(await waiting()).toEqual(['dp_real_A']);
      expect(await send('dp_real_A')).toBe('queued');
      await drain();
      expect(itemOf('dp_real_A')).toBeDefined();
      expect(await waiting()).toEqual([]);
    });

    it('one on its way into a project that is there is not called waiting, nor are the demo\'s own', async () => {
      expect((await runSetup()).status).toBe('done');
      const [demo] = queued.splice(0);
      projects.delete('DSP');
      await processIntake(demo as never).catch(() => undefined);
      expect(await waiting()).toEqual([]);
      addProject('DSP');
      runSql("INSERT INTO disputes (external_id, issue_key, received_at) VALUES ('dp_real_B', ?, '2026-12-18 00:00:00.000')", `pending:${Date.now()}:abc`);
      expect(await waiting()).toEqual([]);
    });

    it('another event of a dispute that has a work item elsewhere needs no project', async () => {
      await setUpOnly();
      const item = await realDispute('dp_real_A');
      moveIssue(item.key, 'OPS');
      projects.delete('DSP');
      await processIntake({ body: { dispute: { ...newDispute('ORD-10039', 'dp_real_A'), orderId: 'REAL-O9' }, raw: {} } } as never);
      expect(itemOf('dp_real_A')?.id).toBe(item.id);
    });
  });

  it('the incidents page, its queue and the agent say what is missing and where to fix it', async () => {
    await setUpOnly();
    await runRemoval();
    const want = 'There is no project DSP in Jira, where Exhibita keeps disputes. A Jira administrator can create it or choose another on the Exhibita setup page.';
    for (const fn of ['getQueue', 'getView']) expect(await invoke(systemicHandler, fn, {})).toEqual({ __exhibitaError: want });
    expect(await actions.queueSummary({} as never)).toEqual({ error: want });
  });

  it('somebody who may not see the project is told that, not that it is gone', async () => {
    await setUpOnly();
    httpHooks.unshift((q) => (q.as === 'user' && q.path.includes('mypermissions?projectKey=DSP') ? reply(404, {}) : undefined));
    expect(await invoke(systemicHandler, 'getQueue', {})).toEqual({ __exhibitaError: 'You need permission to see disputes in DSP.' });
  });
});

describe('LIFE-5: a demo set up after the app was reinstalled', () => {
  const reinstall = () => {
    store.clear();
    for (const t of runSql("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) runSql(`DROP TABLE "${String(t.name)}"`);
  };
  const inDSP = () => [...issues.values()].filter((i) => i.key.startsWith('DSP-'));

  it('makes its own work items, leaves the old ones alone and says they are there', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-12-01T10:00:00.000Z');
      await setUpOnlyAndDrain();
      const old = inDSP().map((i) => i.id);
      for (const i of inDSP()) i.status = 'Accepted';
      reinstall();
      vi.setSystemTime('2026-12-18T10:00:00.000Z');
      const done = await runSetup();
      expect(done.notes).toEqual([expect.stringMatching(/^DSP still holds 63 work items of an earlier demo/)]);
      await drain();
      expect((await loadOpenQueue()).length).toBe(63);
      expect(inDSP()).toHaveLength(126);
      const { message } = await runRemoval();
      expect(inDSP().map((i) => i.id).sort()).toEqual(old.sort());
      expect(message).not.toContain('Kept');
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('a retry after a lost answer still finds the work item this run made', async () => {
    expect((await runSetup()).status).toBe('done');
    const [one] = queued.splice(0);
    const { externalId } = (one!.body as { dispute: { externalId: string } }).dispute;
    let lost = false;
    httpHooks.unshift((q) => {
      if (lost || q.method !== 'POST' || !q.path.endsWith('/rest/api/3/issue')) return undefined;
      lost = true;
      const { fields, properties } = q.body as { fields: { summary: string; description: unknown }; properties: { key: string; value: unknown }[] };
      addIssue('DSP', { ...fields, project: undefined, created: new Date().toISOString(), creator: { accountId: 'app' }, properties: Object.fromEntries(properties.map((p) => [p.key, p.value])) } as never);
      return reply(502, {});
    });
    await processIntake(one as never).catch(() => undefined);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await processIntake(one as never);
    } finally {
      vi.useRealTimers();
    }
    expect(itemOf(externalId)).toBeDefined();
    expect(inDSP()).toHaveLength(1);
  });

  const setUpOnlyAndDrain = async () => { expect((await runSetup()).status).toBe('done'); await drain(); };
});

describe('LIFE-6: the disputes project is changed while setup is choosing its own', () => {
  const toTheEnd = async () => { let last!: Progress; for (let i = 0; i < 400 && last?.status !== 'done' && last?.status !== 'failed'; i++) last = await admin('seedStep'); return last; };

  it('a key setup may still move to is refused, and the rest of the settings can be saved', async () => {
    addProject('SUP');
    await admin('seedStart');
    expect(await admin('saveSetup', { projectKey: 'SUP2' })).toMatchObject({ __exhibitaError: expect.stringContaining('SUP2') });
    expect(await admin('saveSetup', { projectKey: 'DSP', signatureThresholdMinor: 1 })).toMatchObject({ config: { signatureThresholdMinor: 1 } });
    expect((await toTheEnd()).status).toBe('done');
    expect(state().projectKeys.tickets).toBe('SUP2');
    // The keys are fixed now, so a merchant's own INC5 is theirs to choose.
    expect(await admin('saveSetup', { projectKey: 'INC5' })).toMatchObject({ config: { projectKey: 'INC5' } });
  });

  // A save that read the state just before setup started writes after it.
  it.each([['SUP', [], 'SUP2'], ['SUP2', ['SUP'], 'SUP3']])('%s saved just as setup started is never used for the demo\'s tickets', async (chosen, taken, tickets) => {
    for (const key of taken) addProject(key);
    await admin('seedStart');
    store.set('config:v1', { projectKey: chosen, signatureThresholdMinor: 15_000 });
    expect((await toTheEnd()).status).toBe('done');
    expect(state().projectKeys.tickets).toBe(tickets);
  });
});
