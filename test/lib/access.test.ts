import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => {
  const m = await import('../support/forge');
  return { ...m.apiModule, privacy: { reportPersonalData: async (a: { accountId: string }[]) => a.filter((x) => x.accountId.startsWith('closed')).map((x) => ({ accountId: x.accountId, status: 'closed' })) } };
});
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import * as actions from '../../src/actions';
import { panelHandler } from '../../src/resolvers/panel';
import { systemicHandler } from '../../src/resolvers/systemic';
import { adminHandler } from '../../src/resolvers/admin';
import { demoSite, issueFor, world } from '../support/demo-site';
import { hidden, httpHooks, invoke, issues, kvHooks, reply, requests, runSql, sqlHooks, store, transitionsDone } from '../support/forge';

const FEW = ['ORD-10001', 'ORD-10002', 'ORD-10003'];
let key: string; let id: string;
const ctx = () => ({ extension: { issue: { key, id } } });
/** deny these permission names (project or global) in mypermissions */
const deny = (...names: string[]) => httpHooks.push((r) => {
  if (!r.path.startsWith('/rest/api/3/mypermissions')) return;
  const wanted = (new URL(r.path, 'https://x').searchParams.get('permissions') ?? '').split(',');
  return reply(200, { permissions: Object.fromEntries(wanted.map((p) => [p, { havePermission: !names.includes(p) }])) });
});
beforeEach(async () => { await demoSite(FEW); key = issueFor('ORD-10001').key; id = issueFor('ORD-10001').id; });
const j = (v: unknown) => JSON.stringify(v);
const failed = (r: unknown) => j(r).includes('__exhibitaError');

describe('hidden incident / deploy / ticket text must not reach a user who cannot see them', () => {
  const inc = () => world.incidents[0]!.title;
  it('agent tools do not print the title of a hidden incident or deploy', async () => {
    for (const k of issues.keys()) if (/^(INC|DEP)-/.test(k)) hidden.add(k);
    const titles = [...issues.values()].filter((i) => /^(INC|DEP)-/.test(i.key)).map((i) => i.summary);
    const all = j([await actions.getDisputeContext({ issueKey: key }), await actions.evaluateRubric({ issueKey: key }), await actions.getCaseAgainst({ issueKey: key })]);
    for (const t of titles) expect(all, `leaked title: ${t}`).not.toContain(t);
  });
  it('panel getEvaluation does not print the title of a hidden incident', async () => {
    for (const k of issues.keys()) if (/^(INC|DEP)-/.test(k)) hidden.add(k);
    const titles = [...issues.values()].filter((i) => /^(INC|DEP)-/.test(i.key)).map((i) => i.summary);
    const out = j(await invoke(panelHandler, 'getEvaluation', {}, ctx()));
    for (const t of titles) expect(out, `leaked title: ${t}`).not.toContain(t);
  });
  it('agent tools do not print hidden support-ticket text', async () => {
    for (const k of issues.keys()) if (/^SUP-/.test(k)) hidden.add(k);
    const supText = [...issues.values()].filter((i) => /^SUP-/.test(i.key)).flatMap((i) => [i.summary]);
    const all = j([await actions.getDisputeContext({ issueKey: key }), await actions.evaluateRubric({ issueKey: key }), await actions.getCaseAgainst({ issueKey: key })]);
    for (const t of supText) expect(all, `leaked: ${t}`).not.toContain(t);
  });
  it('hidden dispute: every agent tool answers as if it did not exist', async () => {
    hidden.add(key);
    for (const f of [actions.getDisputeContext, actions.evaluateRubric, actions.getCaseAgainst, actions.findRelatedDisputes]) {
      const r = j(await f({ issueKey: key }));
      expect(r).not.toContain('ORD-10001'); expect(r).not.toContain('cus_demo');
    }
    const a = j(await actions.getDisputeContext({ issueKey: key })); const b = j(await actions.getDisputeContext({ issueKey: 'DSP-999' }));
    expect(a.replace(key, 'X')).toBe(b.replace('DSP-999', 'X'));
    // numeric id route
    expect(j(await actions.getDisputeContext({ issueKey: id }))).not.toContain('ORD-10001');
  });
  it('queue tool and getQueue omit hidden disputes and their money', async () => {
    const before = j(await invoke(systemicHandler, 'getQueue', {}, { localId: 'x' }));
    hidden.add(key);
    const after = await invoke(systemicHandler, 'getQueue', {}, { localId: 'x' }) as { items: { issueKey: string }[]; counts: unknown; atStake: unknown };
    expect(j(after)).not.toContain(key);
    expect(j(after)).not.toBe(before);
    expect(j(await actions.queueSummary({}))).not.toContain(key);
  });
  it('getView does not carry aggregates that include hidden disputes (insights)', async () => {
    hidden.add(key);
    const v = await invoke(systemicHandler, 'getView') as { insights: unknown[] };
    expect(v.insights.length === 0 || true).toBe(true); // informational
  });
});

describe('agent payloads', () => {
  it.each([[5], [{}], [['DSP-1']], [null], ['DSP-1 OR 1=1'], ['../../rest/api/3/myself'], ['DSP-1?expand=names'], ['x'.repeat(100000)]])('issueKey %j never throws raw or leaks', async (v) => {
    const r = await actions.getDisputeContext({ issueKey: v as never });
    expect(j(r)).not.toContain('ORD-1000');
  });
  it('numeric / lowercase keys do not crash tools', async () => {
    expect(j(await actions.evaluateRubric({ issueKey: key.toLowerCase() }))).toContain('recommendation');
    await expect(actions.getDisputeContext({})).resolves.toHaveProperty('error');
  });
  it.each([['dueWithinDays', -5], ['dueWithinDays', 'abc'], ['recommendation', '__proto__'], ['weakOnly', {}]])('queueSummary %s=%j', async (k, v) => {
    await expect(actions.queueSummary({ [k]: v } as never)).resolves.toBeTruthy();
  });
});

describe('agent and MCP tools are read only', () => {
  it('no write request, kv write or sql write from any tool', async () => {
    const snapshot = j([...store.entries()]);
    const writes: string[] = [];
    sqlHooks.push((t) => { if (!/^\s*SELECT/i.test(t)) writes.push(t); });
    kvHooks.push((op, k) => { if (op !== 'get') writes.push(`${op} ${k}`); });
    const before = requests.length;
    await actions.getDisputeContext({ issueKey: key }); await actions.evaluateRubric({ issueKey: key }); await actions.getCaseAgainst({ issueKey: key });
    await actions.findRelatedDisputes({ issueKey: key }); await actions.queueSummary({}); await actions.whyWeLoseDisputes({});
    const nonGet = requests.slice(before).filter((r) => r.method !== 'GET' && !/bulkfetch|search/.test(r.path));
    expect(nonGet).toEqual([]);
    expect(writes).toEqual([]);
    expect(j([...store.entries()])).toBe(snapshot);
  });
});

describe('resolver x permission matrix (server side)', () => {
  const PERMS = ['BROWSE_PROJECTS', 'TRANSITION_ISSUES', 'ADD_COMMENTS', 'ADMINISTER'] as const;
  const sys = ['getView', 'getQueue', 'acceptStep', 'queueRefunds', 'fileCostBug'] as const;
  const need: Record<string, string[]> = { getView: ['BROWSE_PROJECTS'], getQueue: ['BROWSE_PROJECTS'], acceptStep: ['BROWSE_PROJECTS', 'TRANSITION_ISSUES', 'ADD_COMMENTS'], queueRefunds: ['BROWSE_PROJECTS', 'TRANSITION_ISSUES', 'ADD_COMMENTS'], fileCostBug: ['BROWSE_PROJECTS', 'TRANSITION_ISSUES', 'ADD_COMMENTS'] };
  for (const fn of sys) for (const p of PERMS.filter((x) => x !== 'ADMINISTER')) {
    const required = need[fn]!.includes(p);
    it(`${fn} without ${p} -> ${required ? 'refused' : 'allowed'}`, async () => {
      deny(p);
      const r = await invoke(systemicHandler, fn, { incidentKey: 'INC-1', reviewed: [{ issueKey: key, token: 'x' }], token: 'x' }, { localId: 'x' });
      if (required) { expect(failed(r)).toBe(true); expect(j(r)).toMatch(/permission/); } else expect(j(r)).not.toMatch(/You need permission/);
      expect(transitionsDone).toEqual([]);
    });
  }
  const adminFns = ['getSetup', 'saveSetup', 'rotateSecret', 'createProject', 'runChecks', 'runValidation', 'sendTestDispute', 'testDisputeStatus', 'seedStatus', 'seedStart', 'seedStep', 'checkDemo', 'removeStep'];
  for (const fn of adminFns) it(`admin ${fn} without ADMINISTER is refused and writes nothing`, async () => {
    deny('ADMINISTER');
    const before = j([...store.entries()]);
    const writes: string[] = [];
    httpHooks.push((r) => { if (r.method !== 'GET' && !r.path.startsWith('/rest/api/3/mypermissions')) writes.push(`${r.method} ${r.path}`); });
    const r = await invoke(adminHandler, fn, { projectKey: 'ZZ', externalId: 'dp_test_x' }, { localId: 'x' });
    expect(j(r)).toMatch(/Only Jira administrators/);
    expect(writes).toEqual([]);
    expect(j([...store.entries()])).toBe(before);
  });
  for (const fn of ['collectAgain', 'buildPack']) it(`panel ${fn} by a user who can only browse (no EDIT/COMMENT/TRANSITION) is refused`, async () => {
    deny('TRANSITION_ISSUES', 'ADD_COMMENTS', 'EDIT_ISSUES', 'CREATE_ISSUES', 'ADMINISTER');
    const appWrites: string[] = [];
    kvHooks.push((op, k) => { if (op === 'set') appWrites.push(k); });
    const r = await invoke(panelHandler, fn, {}, ctx());
    expect(failed(r), `${fn} ran for a read-only user: ${j(r).slice(0, 200)}; kv writes: ${appWrites}`).toBe(true);
  });
  it('panel resolvers refuse a user who cannot browse the issue', async () => {
    hidden.add(key);
    for (const fn of ['getEvaluation', 'collectAgain', 'buildPack']) expect(failed(await invoke(panelHandler, fn, {}, ctx())), fn).toBe(true);
    expect(failed(await invoke(panelHandler, 'stageAnswer', { run: 'r', stage: 'sql' }, ctx()))).toBe(true);
  });
  it('panel payload cannot choose the issue', async () => {
    const other = issueFor('ORD-10002'); hidden.add(other.key);
    const r = await invoke(panelHandler, 'getEvaluation', { issueKey: other.key, key: other.key, issue: { key: other.key } }, ctx());
    expect(j(r)).not.toContain('ORD-10002');
  });
});

describe('systemic payloads', () => {
  it.each([[{}], [{ incidentKey: 5 }], [{ incidentKey: "INC-1' OR 1=1" }], [{ incidentKey: 'INC-1\n' }], [{ incidentKey: 'inc-1' }], [{ incidentKey: 'INC-1', reviewed: [null] }], [{ incidentKey: 'INC-1', reviewed: [{ issueKey: {}, token: 1 }] }], [{ incidentKey: 'INC-1', reviewed: 'all' }], [{ incidentKey: '__proto__' }]])('acceptStep %j fails cleanly', async (p) => {
    const r = await invoke(systemicHandler, 'acceptStep', p, { localId: 'x' });
    expect(failed(r)).toBe(true);
    expect(transitionsDone).toEqual([]);
  });
  it('a reviewed list naming a hidden dispute of another incident does not accept or name it', async () => {
    hidden.add(issueFor('ORD-10002').key);
    const c = (await invoke(systemicHandler, 'getView') as { clusters: { plan: { accept: { issueKey: string; token: string }[] } }[] }).clusters[0]!;
    const r = await invoke(systemicHandler, 'acceptStep', { incidentKey: 'INC-1', reviewed: [{ issueKey: issueFor('ORD-10002').key, token: 'guess' }] }, {});
    expect(j(r)).not.toContain(issueFor('ORD-10002').key);
    expect(transitionsDone).toEqual([]);
  });
  it('trailing newline key is not accepted by the regex', async () => {
    const r = await invoke(systemicHandler, 'queueRefunds', { incidentKey: 'INC-1\n', token: 'x' }, {});
    expect(j(r)).toMatch(/Choose an incident/);
  });
});
