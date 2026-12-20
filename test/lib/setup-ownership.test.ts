// Setup owns a thing only when it can prove it made it: by the id Jira or Confluence returned, or, when that
// answer was lost, by the mark of this run that setup wrote into it. A key or a name proves nothing.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import type { SeedState } from '../../src/lib/seed';
import { admin, drain, installFullSite, loseCreate, NO_DSP, resetSite, runRemoval, runSetup, site, snap } from '../support/fullsite';
import { addIssue, addProject, httpHooks, issues, kvHooks, pages, projects, reply, requests, reset, store } from '../support/forge';

beforeEach(() => {
  reset();
  resetSite();
  installFullSite();
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

const state = () => store.get('demo:seed:v1') as SeedState;
const isProjectCreate = (q: { method: string; path: string }) => q.method === 'POST' && q.path === '/rest/api/3/project';

describe('bounds on service project creation', () => {
  async function createUntil(key: string) {
    await admin('seedStart');
    for (let i = 0; i < 50; i++) {
      const from = requests.length;
      await admin('seedStep');
      const sent = requests.slice(from);
      if (sent.some(q => isProjectCreate(q) && (q.body as { key: string }).key === key)) return sent;
    }
    throw new Error('Missing create for ' + key);
  }

  it.each(['DSP', 'SUP'])('reserves a separate invocation for %s role setup', async (key) => {
    const sent = await createUntil(key);
    expect(state().refs[`project:${key}`]).toBe(projects.get(key));
    const roles = `/rest/api/3/project/${key}/role`;
    expect(sent.some(q => q.path === roles)).toBe(false);
    const from = requests.length;
    await admin('seedStep');
    expect(requests.slice(from).some(q => q.path === roles)).toBe(true);
    expect(requests.slice(from).some(isProjectCreate)).toBe(false);
    expect((await runSetup()).status).toBe('done');
    expect(site.counts.projectCreates).toBe(4);
  });

  it('never assigns roles to a replacement project during the pause', async () => {
    await createUntil('SUP');
    projects.set('SUP', '99989');
    const from = requests.length;
    expect((await admin('seedStep')).status).toBe('failed');
    expect(requests.slice(from).some(q => q.path.includes('/project/SUP/role'))).toBe(false);
    expect(state().refs['project:SUP']).not.toBe('99989');
  });
});

describe('a create that was refused leaves no claim behind', () => {
  it('disputes project refused because the key is in the trash, then restored as the message says: it stays the user\'s', async () => {
    site.trashed.add('DSP');
    expect((await runSetup()).error).toMatch(/Restore it/);
    expect(state().pendingCreate).toBeNull();
    site.trashed.delete('DSP');
    addProject('DSP');
    const mine = addIssue('DSP', { summary: 'user work' }).key;
    expect((await runSetup()).status).toBe('done');
    expect(state().createdProjects).not.toContain('DSP');
    await drain();
    await runRemoval();
    expect(issues.has(mine)).toBe(true);
  });

  it.each([['DSP'], ['SUP'], ['INC'], ['DEP']])('%s refused with 403, then made by hand: it is not claimed', async (key) => {
    let on = true;
    httpHooks.unshift((q) => (on && isProjectCreate(q) && (q.body as { key: string }).key === key ? reply(403, { errorMessages: ['no'] }) : undefined));
    expect((await runSetup()).status).toBe('failed');
    expect(state().pendingCreate).toBeNull();
    on = false;
    addProject(key);
    const mine = addIssue(key, { summary: 'user work' }).key;
    expect((await runSetup()).status).toBe('done');
    expect(state().createdProjects).not.toContain(key);
    await drain();
    await runRemoval();
    expect(issues.has(mine)).toBe(true);
  });

  it('a project that appears between the lookup and the create is not claimed', async () => {
    let made = false;
    httpHooks.unshift((q) => {
      if (!made && isProjectCreate(q) && (q.body as { key: string }).key === 'SUP') {
        made = true;
        addProject('SUP');
        site.names.set('SUP', 'Theirs');
      }
      return undefined;
    });
    expect((await runSetup()).status).toBe('done');
    expect(state().createdProjects).toEqual(['DSP', 'SUP2', 'INC', 'DEP']);
  });

  it('a claim left by the version before this one is not trusted without proof', async () => {
    site.trashed.add('DSP');
    await runSetup();
    store.set('demo:seed:v1', { ...state(), pendingCreate: 'DSP' });
    site.trashed.delete('DSP');
    addProject('DSP');
    expect((await runSetup()).status).toBe('done');
    expect(state().createdProjects).not.toContain('DSP');
    await drain();
    expect((await runRemoval()).message).toContain('Left project DSP alone');
    expect(snap().projects).toEqual(['DSP']);
  });

  it('a space that was refused, and can be seen later, stays the user\'s, with its pages as they were', async () => {
    let hide = true;
    httpHooks.unshift((q) => (hide && q.product === 'confluence' && q.method === 'GET' && q.path.includes('spaces?keys=EXHPOL') ? reply(200, { results: [] }) : undefined));
    site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Theirs' });
    pages.set('1', { title: 'Shipping Policy', property: { kind: 'theirs' } });
    site.pageSpace.set('1', '777');
    const refused = await runSetup();
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatch(/EXHPOL already exists.*cannot see/);
    expect(state().pendingSpace ?? null).toBeNull();
    hide = false;
    expect((await runSetup()).status).toBe('done');
    expect(pages.get('1')!.property).toEqual({ kind: 'theirs' });
    await runRemoval();
    expect(site.spaces.has('EXHPOL')).toBe(true);
    expect(pages.has('1')).toBe(true);
  });

  it('a page that was refused, then made by hand, is not written to', async () => {
    site.spaces.set('EXHPOL', { id: '777', key: 'EXHPOL', name: 'Theirs' });
    let on = true;
    httpHooks.unshift((q) => (on && q.method === 'POST' && q.path === '/wiki/api/v2/pages' ? reply(403, {}) : undefined));
    expect((await runSetup()).status).toBe('failed');
    expect(state().pendingPage ?? null).toBeNull();
    on = false;
    pages.set('1', { title: 'Shipping Policy', property: { kind: 'theirs' }, body: 'theirs' });
    site.pageSpace.set('1', '777');
    expect((await runSetup()).status).toBe('done');
    expect(pages.get('1')).toEqual({ title: 'Shipping Policy', property: { kind: 'theirs' }, body: 'theirs' });
  });
});

describe('a create whose answer was lost is recognised by the mark of this run', () => {
  it.each([['DSP'], ['SUP'], ['INC'], ['DEP']])('project %s: resume takes it as its own, makes no second one, and removal deletes it', async (key) => {
    loseCreate((q) => isProjectCreate(q) && (q.body as { key: string }).key === key);
    expect((await runSetup()).status).toBe('failed');
    expect((await runSetup()).status).toBe('done');
    expect(snap().projects).toEqual(['DEP', 'DSP', 'INC', 'SUP']);
    expect(state().refs[`project:${key}`]).toBe(projects.get(key));
    await drain();
    await runRemoval();
    expect(snap().projects).toEqual([]);
  });

  it('the id is saved as soon as the create answers, even when reading the project back fails', async () => {
    let created = false;
    let failed = false;
    httpHooks.unshift((q) => {
      if (isProjectCreate(q)) created = true;
      else if (created && !failed && q.method === 'GET' && /\/project\/DSP$/.test(q.path)) {
        failed = true;
        return reply(500, {});
      }
      return undefined;
    });
    expect((await runSetup()).status).toBe('failed');
    expect(state().createdProjects).toEqual(['DSP']);
    expect(state().refs['project:DSP']).toBe(projects.get('DSP'));
    expect((await runSetup()).status).toBe('done');
  });
});

describe('choosing another disputes key', () => {
  it('then resuming works, as the message about a trashed key says', async () => {
    site.trashed.add('DSP');
    expect((await runSetup()).error).toMatch(/choose another key on the setup page, then resume/);
    await admin('saveSetup', { projectKey: 'PAY' });
    const again = await runSetup();
    expect([again.status, again.error]).toEqual(['done', null]);
    expect(state().disputesKey).toBe('PAY');
    expect(state().createdProjects).toEqual(['PAY', 'SUP', 'INC', 'DEP']);
  });

  it('after the answer for the first key was lost: the new key is used, and removal still finds the first project', async () => {
    loseCreate(isProjectCreate);
    expect((await runSetup()).status).toBe('failed');
    await admin('saveSetup', { projectKey: 'PAY' });
    expect((await runSetup()).status).toBe('done');
    expect(snap().projects).toEqual(['DEP', 'DSP', 'INC', 'PAY', 'SUP']);
    await drain();
    expect(snap().byProject.PAY).toBe(63);
    await runRemoval();
    expect(snap().projects).toEqual([]);
  });

  it('once the disputes project is settled, resuming keeps it', async () => {
    let on = true;
    httpHooks.unshift((q) => (on && isProjectCreate(q) && (q.body as { key: string }).key === 'SUP' ? reply(403, {}) : undefined));
    expect((await runSetup()).status).toBe('failed');
    on = false;
    await admin('saveSetup', { projectKey: 'PAY' });
    expect((await runSetup()).status).toBe('done');
    expect(state().disputesKey).toBe('DSP');
  });

  it('a key that holds the demo\'s own tickets, incidents or deploys is refused, and any other is saved', async () => {
    await runSetup();
    for (const key of ['SUP', 'INC', 'DEP']) {
      const r = await admin<{ __exhibitaError?: string }>('saveSetup', { projectKey: key });
      expect(r.__exhibitaError, key).toMatch(/demo/);
    }
    expect((await admin<{ config: { projectKey: string } }>('saveSetup', { projectKey: 'SUP2' })).config.projectKey).toBe('SUP2');
  });

  it('demo disputes still go to the demo\'s own project when the key changes while the queue drains', async () => {
    await runSetup();
    addProject('PAY');
    await admin('saveSetup', { projectKey: 'PAY' });
    await drain();
    await admin('sendTestDispute');
    await drain();
    expect(snap().byProject.PAY).toBeUndefined();
    expect(snap().byProject.DSP).toBe(64);
  });
});

describe('the workflow scheme', () => {
  /** A scheme with a live version and at most one draft, as Jira keeps them. */
  function scheme(draft: Record<string, string> | null) {
    const s = { live: {} as Record<string, string>, draft, publishes: 0, createDraftFails: false };
    httpHooks.unshift((q) => {
      if (q.path.endsWith('/createdraft')) {
        if (s.draft) return reply(400, { errorMessages: ['The workflow scheme already has a draft.'] });
        s.draft = { ...s.live };
        return reply(201, {});
      }
      if (q.method === 'GET' && q.path.endsWith('/draft')) return s.draft ? reply(200, { id: 7, draft: true, defaultWorkflow: 'jira', issueTypeMappings: s.draft }) : reply(404, {});
      if (q.path.includes('/draft/issuetype/')) s.draft![q.path.split('/').pop()!] = (q.body as { workflow: string }).workflow;
      if (q.path.endsWith('/draft/publish')) {
        s.publishes++;
        s.live = { ...s.draft! };
        s.draft = null;
      }
      return undefined;
    });
    return s;
  }

  // An installed workflow has a global New status Jira can map to.
  beforeEach(() => { site.statuses.push({ id: '1000', name: 'New', statusCategory: 'TODO' }); });
  const sharedName = 'Exhibita dispute workflow';
  const isolated = sharedName + ' (env-id)';
  const check = (env: string) => ({
    ruleKey: 'forge:expression-validator',
    parameters: { key: 'ari:cloud:ecosystem::extension/app-id/' + env + '/static/exhibita-submit-validator' },
  });
  const flow = (name: string, validators: unknown[]) => ({ name, transitions: [{ name: 'Submit to network', validators }] });

  it.each(['other environment', 'missing check', 'both environments'])('keeps the original workflow and maps only this installation’s check (%s)', async (which) => {
    const rules = which === 'missing check' ? [] : [check('other')];
    if (which === 'both environments') rules.push(check('env-id'));
    const original = flow(sharedName, rules);
    site.workflows.push(structuredClone(original));
    const s = scheme(null);
    expect((await runSetup()).status).toBe('done');
    expect(Object.values(s.live)).toEqual([isolated]);
    expect(site.workflows[0]).toEqual(original);
    expect(site.workflows).toHaveLength(2);
    expect(site.workflows[1]).toMatchObject({ name: isolated, transitions: expect.arrayContaining([
      expect.objectContaining({ name: 'Submit to network', validators: [expect.objectContaining({ parameters: expect.objectContaining(check('env-id').parameters) })] }),
    ]) });
  });

  it('resumes its own draft without changing the other installation or creating a third workflow', async () => {
    site.workflows.push(flow(sharedName, [check('production')]), flow(isolated, [check('env-id')]));
    const s = scheme(null);
    let offline = true;
    httpHooks.unshift((q) => (offline && q.path.endsWith('/draft/publish') ? reply(500, {}) : undefined));
    expect((await runSetup()).status).toBe('failed');
    expect(Object.values(s.draft!)).toEqual([isolated]);
    offline = false;
    expect((await runSetup()).status).toBe('done');
    expect(s.publishes).toBe(1);
    expect(site.workflows).toHaveLength(2);
  });

  it('never publishes if neither workflow has this installation’s validator', async () => {
    site.workflows.push(flow(sharedName, [check('other')]), flow(isolated, []));
    const s = scheme(null);
    const r = await runSetup();
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/submit check/i);
    expect(s.publishes).toBe(0);
  });

  it('does not map a newly created workflow if Jira did not keep its submit check', async () => {
    const s = scheme(null);
    httpHooks.unshift((q) => q.path.endsWith('/workflows') && site.workflows.length > 0
      ? reply(200, { workflows: [flow(sharedName, [])] }) : undefined);
    expect((await runSetup()).status).toBe('failed');
    expect(s.publishes).toBe(0);
  });

  it('an admin\'s own unfinished draft is never published or edited: setup stops and says what to do', async () => {
    addProject('DSP');
    const s = scheme({ '1': 'Half-finished workflow' });
    const r = await runSetup();
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/unpublished changes.*[Pp]ublish or discard/);
    expect(s.draft).toEqual({ '1': 'Half-finished workflow' });
    expect(s.publishes).toBe(0);
    s.draft = null; // the admin discards it
    expect((await runSetup()).status).toBe('done');
  });

  it('a draft an interrupted setup left is used', async () => {
    const s = scheme(null);
    let on = true;
    httpHooks.unshift((q) => (on && q.path.endsWith('/draft/publish') ? reply(500, {}) : undefined));
    expect((await runSetup()).status).toBe('failed');
    expect(Object.values(s.draft!)).toEqual(['Exhibita dispute workflow']);
    on = false;
    expect((await runSetup()).status).toBe('done');
    expect(s.publishes).toBe(1);
  });

  it.each([
    ['ended FAILED', () => reply(200, { status: 'FAILED', message: 'x' })],
    ['ended DEAD', () => reply(200, { status: 'DEAD' })],
    ['is one Jira has forgotten', () => reply(404, {})],
  ])('a publish task that %s is forgotten, so resume starts a new one', async (_what, taskAnswer) => {
    let fail = true;
    httpHooks.unshift((q) => {
      if (q.path.endsWith('/draft/publish') && !fail) return reply(200, { self: 'https://x/rest/api/3/task/78' });
      return q.path.endsWith('/task/77') ? taskAnswer() : undefined;
    });
    expect((await runSetup()).status).toBe('failed');
    expect(state().refs['task:publish']).toBeUndefined();
    fail = false;
    site.mapped = false;
    const r = await runSetup();
    expect([r.status, r.error, requests.filter((q) => q.path.includes('draft/publish')).length]).toEqual(['done', null, 2]);
  });

  it('a publish task Jira could not answer for just now is kept and asked about again', async () => {
    let fail = true;
    httpHooks.unshift((q) => (fail && q.path.endsWith('/task/77') ? reply(503, {}) : undefined));
    expect((await runSetup()).status).toBe('failed');
    expect(state().refs['task:publish']).toBe('77');
    fail = false;
    expect((await runSetup()).status).toBe('done');
    expect(requests.filter((q) => q.path.includes('draft/publish'))).toHaveLength(1);
  });
});

it('a save lost at any point of setup is survived by resuming, and removal still takes everything away', async () => {
  const run = async (failAt: number) => {
    reset();
    resetSite();
    installFullSite();
    let n = 0;
    kvHooks.push((op, key) => {
      if (op === 'set' && key === 'demo:seed:v1' && ++n === failAt) throw new Error('storage blip');
    });
    for (let i = 0; i < 4; i++) if ((await runSetup().catch(() => null))?.status === 'done') break;
    expect(state().status, `failure at ${failAt}`).toBe('done');
    expect(snap().projects, `failure at ${failAt}`).toEqual(['DEP', 'DSP', 'INC', 'SUP']);
    expect(site.spaces.size, `failure at ${failAt}`).toBe(1);
    const done = await runRemoval();
    expect([done.message, snap().projects, pages.size], `failure at ${failAt}`).toEqual([`Removed DSP, SUP, INC, DEP, space EXHPOL and the demo records.${NO_DSP}`, [], 0]);
    return n;
  };
  const total = await run(0);
  expect(total).toBeGreaterThan(20);
  for (let at = 1; at <= Math.min(total, 60); at += 1) await run(at);
}, 120_000);
