// What Exhibita's own tables record against the merchant is never dropped without a word (LIFE-1). Every key stored
// there is matched against what Jira lists now, and a work item that was moved, renamed with its project, closed to
// the app or deleted is missing from that list. Moved, it keeps its full effect; gone, a person decides.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { findRelatedDisputes } from '../../src/actions';
import type { EvidenceItem } from '../../src/core/types';
import { collectAndSave } from '../../src/lib/collect';
import { buildCollectInput, getSources, INCIDENT_PROPERTY, saveSources } from '../../src/lib/collect-input';
import { evaluateIssue } from '../../src/lib/evaluate-issue';
import { buildPackFor } from '../../src/lib/pack';
import { readStoredRecord } from '../../src/lib/records';
import { refundItem } from '../../src/core/account';
import { VOID_REASON } from '../../src/core/sources/types';
import { queueProactiveRefunds } from '../../src/lib/store';
import { saveTicketRecord } from '../../src/lib/ticket-records';
import { panelHandler } from '../../src/resolvers/panel';
import { systemicHandler } from '../../src/resolvers/systemic';
import { validateSubmit } from '../../src/validator/submit';
import { demoSite, intake, issueFor, newDispute } from '../support/demo-site';
import { addIssue, addProject, findIssue, httpHooks, invoke, issues, moveIssue, projects, reply, requests, runSql, type FakeIssue } from '../support/forge';

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });

const TWICE = 'ORD-10271'; // Charged twice, every item met
const REASONS = { 'visa-10.4': '10.4', 'visa-13.1': '13.1', 'visa-13.6': '13.6' } as const;
const itemOf = (id: string): FakeIssue => findIssue(String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', id)[0]!.issue_key))!;
const panel = (i: FakeIssue, fn = 'getEvaluation') => invoke(panelHandler, fn, {}, { extension: { issue: { key: i.key, id: i.id } } }) as Promise<any>;
const gate = (i: FakeIssue) => validateSubmit({ issue: { key: i.key, id: i.id } });
const collect = async (i: FakeIssue): Promise<EvidenceItem[]> => [...(await collectAndSave(i, (await readStoredRecord(i.id))!, 'DSP')).evidence];
const incidentsOf = (evidence: readonly EvidenceItem[]) => evidence.filter((e) => e.type === 'incident');
const clusters = async () => ((await invoke(systemicHandler, 'getView')) as any).clusters as any[];
const reads = (key: string) => requests.filter((q) => q.method === 'GET' && q.path.includes(`/issue/${key}?`));

/** An order INC-3 charged twice, by the app's own impact row, disputed under each reason by the merchant's webhook. */
async function disputed(reasonCode: keyof typeof REASONS = 'visa-13.1'): Promise<FakeIssue> {
  const orderId = String(runSql("SELECT c.order_id FROM incident_impacts i JOIN charges c ON c.id = i.charge_id WHERE i.incident_key = 'INC-3' ORDER BY c.id")[0]!.order_id);
  const id = `dp_${reasonCode}`;
  const row = runSql("SELECT c.id, c.amount FROM incident_impacts i JOIN charges c ON c.id = i.charge_id WHERE i.incident_key = 'INC-3' ORDER BY c.id")[0]!;
  await intake(newDispute(orderId, id, { reasonCode, networkReasonCode: REASONS[reasonCode], chargeId: String(row.id), amount: Number(row.amount) as never }), false);
  return itemOf(id);
}

/** An admin gives a project another key: its id stays, and the old key and the old keys of its items still answer. */
function renameProject(from: string, to: string): void {
  const id = projects.get(from)!;
  projects.delete(from);
  addProject(to);
  projects.set(to, id);
  for (const key of [...issues.keys()].filter((k) => k.startsWith(`${from}-`))) moveIssue(key, to);
  httpHooks.unshift((q) => (q.path.endsWith(`/project/${from}`) ? reply(200, { id, key: to, name: to, projectTypeKey: 'software' }) : undefined));
}

const MOVED: [string, () => void][] = [
  ['was moved to another project', () => { addProject('OPS'); moveIssue('INC-3', 'OPS'); }],
  ['is in a project whose key was changed', () => renameProject('INC', 'OPS')],
];
const GONE: [string, () => void][] = [
  ['was deleted', () => { issues.delete('INC-3'); }],
  ['is closed to Exhibita', () => { httpHooks.unshift((q) => (q.path.includes('/issue/INC-3') ? reply(403, {}) : undefined)); issues.get('INC-3')!.properties = {}; }],
  ['no longer carries its details', () => { issues.get('INC-3')!.properties = {}; }],
  ['carries details nobody can read', () => { issues.get('INC-3')!.properties[INCIDENT_PROPERTY] = { effect: 'something', windowStart: 'soon' }; }],
  ['left its key to somebody\'s own work item', () => { issues.delete('INC-3'); addIssue('INC', { key: 'INC-3', summary: 'Our own work' }); }],
];

describe('LIFE-1: an incident the impact table links to the disputed charge', () => {
  beforeEach(() => demoSite([]));

  describe.each(MOVED)('that %s', (_how, change) => {
    it.each(Object.keys(REASONS) as (keyof typeof REASONS)[])('keeps its full effect under %s, by its current key', async (reason) => {
      const i = await disputed(reason);
      const [before] = incidentsOf((await readStoredRecord(i.id))!.evidence);
      expect(before).toMatchObject({ state: 'caused-duplicate-charge', source: { key: 'INC-3' } });
      const was = (await evaluateIssue(i.key, i.id)).verdict!;
      expect(was).toMatchObject({ recommendation: 'accept', canSubmit: false });
      change();
      const now = findIssue('INC-3')!.key;
      expect(now).not.toBe('INC-3');
      expect((await gate(i)).result).toBe(false);
      const found = incidentsOf(await collect(i));
      expect(found.filter((e) => e.state !== 'unrelated')).toHaveLength(1);
      const link = found.find((e) => e.state !== 'unrelated')!;
      expect(link).toMatchObject({ state: before!.state, at: before!.at, note: before!.note, source: { key: now, title: before!.source.title } });
      expect(link.source.url).toMatch(new RegExp(`/browse/${now}$`));
      expect(link.meta).toMatchObject(before!.meta!);
      expect((await evaluateIssue(i.key, i.id)).verdict).toMatchObject({ recommendation: 'accept', canSubmit: false });
      expect((await panel(i)).linkedIncident).toBe(now);
      expect((await gate(i)).result).toBe(false);
    });
  });

  describe.each(GONE)('that %s', (_how, change) => {
    it.each(Object.keys(REASONS) as (keyof typeof REASONS)[])('sends %s to a person, and neither denies nor blames it', async (reason) => {
      const i = await disputed(reason);
      change();
      expect((await gate(i)).result).toBe(false);
      const found = incidentsOf(await collect(i)).filter((e) => e.state !== 'unrelated');
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ state: 'linked-effect-unknown', source: { kind: 'jira', key: 'INC-3' } });
      expect(found[0]!.source.title).toBeUndefined();
      expect(found[0]!.meta?.windowStart).toBeUndefined();
      expect(Number.isNaN(Date.parse(found[0]!.at))).toBe(false);
      const { verdict, challenge } = await evaluateIssue(i.key, i.id);
      expect(verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false });
      expect(challenge!.findings.filter((f) => f.severity === 'decisive')).toEqual([]);
      const finding = challenge!.findings.find((f) => f.evidence.some((e) => e.state === 'linked-effect-unknown'))!;
      expect(finding.title).toBe('A linked incident can no longer be read');
      expect(finding.detail).toMatch(/INC-3.*give Exhibita access.*collect the evidence again.*accept/i);
      const all = JSON.stringify({ found, challenge, verdict });
      expect(all).not.toMatch(/No incident is linked|not linked to this order/);
      expect(all).not.toMatch(/INC-3[^.]*(was caused by|caused (this|the|duplicate))/);
      expect((await panel(i)).linkedIncident).toBeNull();
      const refused = await gate(i);
      expect(refused.result).toBe(false);
      expect(refused.errorMessage).toMatch(/linked incident can no longer be read/i);
    });
  });

  it('says so too on a charge disputed as taken twice, where no incident would meet the checklist', async () => {
    await demoSite([TWICE]);
    const i = issueFor(TWICE);
    expect(await gate(i)).toEqual({ result: true });
    runSql('INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES (?, NULL, ?)', 'INC-77', (await readStoredRecord(i.id))!.dispute.chargeId);
    expect(incidentsOf(await collect(i)).map((e) => [e.source.key, e.state])).toEqual([['INC-77', 'linked-effect-unknown']]);
    expect((await evaluateIssue(i.key, i.id)).verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false });
    expect(await gate(i)).toMatchObject({ result: false, errorMessage: expect.stringMatching(/linked incident can no longer be read/i) });
  });

  it.each([429, 503])('a look that fails for the moment (HTTP %i) fails the collection', async (status) => {
    const i = await disputed();
    addProject('OPS');
    moveIssue('INC-3', 'OPS');
    const kept = await readStoredRecord(i.id);
    httpHooks.unshift((q) => (q.method === 'GET' && q.path.includes('/issue/INC-3') ? reply(status, {}) : undefined));
    await expect(buildCollectInput(kept!.dispute, 'DSP')).rejects.toThrow(/INC-3/);
    await collectAndSave(i, kept!, 'DSP').catch(() => {});
    expect(await gate(i)).toMatchObject({ result: false });
  });

  it('asks for nothing more while every stored key is in the list', async () => {
    const i = await disputed();
    requests.length = 0;
    await collect(i);
    expect(requests.filter((q) => /\/issue\/INC-/.test(q.path))).toEqual([]);
    issues.delete('INC-3');
    requests.length = 0;
    await collect(i);
    expect(reads('INC-3')).toHaveLength(1);
  });

  it('is looked up even when no incident project is set up', async () => {
    const i = await disputed();
    await saveSources({ ...(await getSources()), incidentProjectKey: null });
    expect(incidentsOf(await collect(i)).map((e) => [e.source.key, e.state])).toEqual([['INC-3', 'caused-duplicate-charge']]);
  });
});

describe('LIFE-1: an incident that dropped a refund', () => {
  const ORDERS = ['ORD-10001', 'ORD-10002'];
  beforeEach(() => demoSite(ORDERS));

  it.each([
    ['moved', () => { addProject('OPS'); moveIssue('INC-1', 'OPS'); }],
    ['in a project whose key was changed', () => renameProject('INC', 'OPS')],
  ])('%s keeps its window, its deploy, the sentence and its card', async (_how, change) => {
    const i = issueFor('ORD-10001');
    const before = { evidence: await collect(i), card: (await clusters())[0] };
    const about = async () => { const { challenge } = await evaluateIssue(i.key, i.id); return challenge!.findings.map((f) => `${f.severity} ${f.title}: ${f.detail}`); };
    const said = await about();
    expect(said.join()).toMatch(/INC-1 \(.+\) is explicitly linked to this refund, and was caused by DEP-/);
    change();
    const now = findIssue('INC-1')!.key;
    for (const o of ORDERS) await collect(issueFor(o));
    const evidence = [...(await readStoredRecord(i.id))!.evidence];
    const named = (e: EvidenceItem[]) => e.map((x) => [x.type, x.state, x.at, x.note, x.meta?.windowStart, x.meta?.windowEnd, x.meta?.linkedDeploy, x.meta?.linkedIncident]);
    expect(named(evidence)).toEqual(named(before.evidence));
    expect(incidentsOf(evidence).map((e) => [e.source.key, e.meta?.recordedIncident])).toEqual([[now, 'INC-1']]);
    expect(await about()).toEqual(said.map((s) => s.replaceAll('INC-1', now)));
    expect((await panel(i)).linkedIncident).toBe(now);
    expect(JSON.stringify(await buildPackFor({ key: i.key, id: i.id }, 'analyst'))).toContain(now);
    // The Incidents page knows it by the key the impact and queue tables hold.
    const card = (await clusters()).find((c) => c.cluster.incidentKey === 'INC-1');
    expect(card.disputes).toHaveLength(ORDERS.length);
    for (const figure of ['cluster', 'disputes', 'blast', 'labels', 'plan', 'toQueue', 'incidentTitle', 'deployTitle']) expect(card[figure], figure).toEqual(before.card[figure]);
    expect(await clusters()).toHaveLength(1);
  });

  it('deleted: the refund is still owed, and the incident is not named as the cause of anything', async () => {
    issues.delete('INC-1');
    const i = issueFor('ORD-10001');
    const evidence = await collect(i);
    expect(incidentsOf(evidence).map((e) => [e.source.key, e.state])).toEqual([['INC-1', 'linked-effect-unknown']]);
    const { challenge, verdict } = await evaluateIssue(i.key, i.id);
    expect(verdict).toMatchObject({ recommendation: 'accept', canSubmit: false });
    expect(challenge!.findings.map((f) => f.detail).join(' ')).not.toMatch(/explicitly linked to this refund|was caused by/);
    expect(challenge!.findings.map((f) => f.title)).toContain('A linked incident can no longer be read');
    expect((await panel(i)).linkedIncident).toBeNull();
  });
});

describe('GONE-A1: a project the evidence is read from is gone', () => {
  /** In the trash, or with the app's access taken away: Jira answers the same for the project and everything in it. */
  const trash = (key: string) => { for (const k of [...issues.keys()]) if (k.startsWith(`${key}-`)) issues.delete(k); projects.delete(key); };
  const close = (key: string) => {
    const [id, inside] = [projects.get(key)!, new Set([...issues.values()].filter((i) => i.key.startsWith(`${key}-`)).flatMap((i) => [i.key, i.id]))];
    httpHooks.unshift((q) => {
      if (q.as !== 'app' || q.product !== 'jira') return undefined;
      const jql = String((q.body as { jql?: string } | null)?.jql ?? '');
      if (jql.includes(`project = "${key}"`) || jql.includes(`project = ${id}`)) return reply(400, { errorMessages: [`The value '${key}' does not exist for the field 'project'.`] });
      const asked = /\/(project|issue)\/([^/?]+)/.exec(q.path)?.[2];
      return asked && (asked === key || asked === id || inside.has(asked)) ? reply(404, {}) : undefined;
    });
  };
  const WAYS: [string, (key: string) => void][] = [['deleted', trash], ['closed to Exhibita', close]];
  beforeEach(() => demoSite([TWICE]));

  // Jira can answer a search for a missing project with HTTP 200 and no issues.
  const disappearOnSearch = (key: string, reuse = false) => {
    const id = projects.get(key)!;
    httpHooks.unshift((q) => {
      const jql = (q.body as { jql?: string } | null)?.jql;
      if (!jql?.startsWith(`project = ${id} `)) return;
      trash(key);
      if (reuse) addProject(key);
      return reply(200, { issues: [], isLast: true });
    });
  };

  it.each(['SUP', 'INC'])('detects loss of %s on an empty last page after a match', async (key) => {
    const id = projects.get(key)!;
    const i = issueFor(TWICE);
    const first = {
      id: '99881', key: `${key}-92`,
      fields: { summary: 'Unrelated delivery', created: '2026-12-01T01:00:00Z', comment: { comments: [], total: 0 } },
    };
    httpHooks.unshift((q) => {
      const body = q.body as { jql?: string; nextPageToken?: string } | null;
      if (!body?.jql?.startsWith(`project = ${id} `)) return;
      if (!body.nextPageToken) return reply(200, { issues: [first], nextPageToken: 'more', isLast: false });
      trash(key);
      return reply(200, { issues: [], isLast: true });
    });
    if (key === 'SUP') expect((await gate(i)).result).toBe(false);
    else expect(incidentsOf(await collect(i))[0]!.note).toMatch(/INC.*could not/);
  });

  it.each([429, 503])('blocks submission when the project recheck fails with HTTP %i, then recovers', async (status) => {
    const i = issueFor(TWICE);
    let reads = 0;
    httpHooks.unshift((q) => q.path.endsWith('/project/SUP') && ++reads === 2 ? reply(status, {}) : undefined);
    expect((await gate(i)).result).toBe(false);
    expect(reads).toBe(2);
    expect(await gate(i)).toEqual({ result: true });
  });

  it.each([{}, { id: 'unknown' }])('cannot verify empty support results from a project without a numeric identity (%j)', async (fields) => {
    httpHooks.unshift((q) => q.path.endsWith('/project/SUP') ? reply(200, { key: 'SUP', ...fields }) : undefined);
    expect((await gate(issueFor(TWICE))).result).toBe(false);
  });

  it.each([false, true])('blocks a fresh submission when support disappears during an empty search (key reused %s)', async (reuse) => {
    const i = issueFor(TWICE);
    expect(await gate(i)).toEqual({ result: true });
    disappearOnSearch('SUP', reuse);
    expect((await gate(i)).result).toBe(false);
  });

  it('never claims no complaint when support disappears during an empty search', async () => {
    const i = issueFor(TWICE);
    disappearOnSearch('SUP');
    const messages = (await collect(i)).filter((e) => e.type === 'customer-message');
    expect(messages.map((e) => e.state)).toContain('not-searched');
    expect(messages.map((e) => e.state)).not.toContain('no-complaint');
    expect((await evaluateIssue(i.key, i.id)).verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false });
  });

  it('qualifies the incident result when the project disappears during an empty search', async () => {
    disappearOnSearch('INC');
    const [none] = incidentsOf(await collect(issueFor(TWICE)));
    expect(none!.note).toMatch(/INC.*could not/);
  });

  it.each(WAYS)('incidents, %s: the linked dispute goes to a person, and every other one is judged as before', async (_how, change) => {
    const i = await disputed('visa-13.1');
    const other = issueFor(TWICE);
    expect(await gate(other)).toEqual({ result: true });
    change('INC');
    expect(incidentsOf(await collect(i)).map((e) => [e.source.key, e.state])).toEqual([['INC-3', 'linked-effect-unknown']]);
    expect((await evaluateIssue(i.key, i.id)).verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false, incomplete: false });
    expect(await gate(i)).toMatchObject({ result: false, errorMessage: expect.stringMatching(/linked incident can no longer be read/i) });
    const [none, ...rest] = incidentsOf(await collect(other));
    expect(rest).toEqual([]);
    expect(none!.note).toMatch(/INC.*could not/);
    expect(none!.note).not.toContain('none overlapped');
    expect(await gate(other)).toEqual({ result: true });
    expect(JSON.stringify(await panel(i, 'collectAgain'))).not.toContain('HTTP 400');
  });

  it('incidents: one that was moved out first keeps its full effect', async () => {
    const i = await disputed('visa-13.1');
    addProject('OPS');
    const now = moveIssue('INC-3', 'OPS');
    trash('INC');
    expect(incidentsOf(await collect(i)).map((e) => [e.source.key, e.state])).toEqual([[now, 'caused-duplicate-charge']]);
  });

  it.each(WAYS)('support, %s: a person has to look, no complaint is not claimed, and the gate says why', async (_how, change) => {
    const i = issueFor(TWICE);
    change('SUP');
    const said = (await collect(i)).filter((e) => e.type === 'customer-message');
    expect(said.map((e) => e.state)).toContain('not-searched');
    expect(said.map((e) => e.state)).not.toContain('no-complaint');
    const { verdict, challenge } = await evaluateIssue(i.key, i.id);
    expect(verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false, incomplete: false });
    expect(challenge!.findings.find((f) => f.title === 'Support tickets could not be searched')!.detail).toMatch(/SUP.*give Exhibita access.*trash.*collect the evidence again.*accept/i);
    expect(await gate(i)).toMatchObject({ result: false, errorMessage: expect.stringMatching(/support tickets could not be searched/i) });
  });

  it('support: what the customer is right about is still an Accept', async () => {
    await demoSite(['ORD-10001']);
    trash('SUP');
    const i = issueFor('ORD-10001');
    await collect(i);
    expect((await evaluateIssue(i.key, i.id)).verdict).toMatchObject({ recommendation: 'accept' });
  });

  it.each([['INC', 429], ['INC', 503], ['SUP', 429], ['SUP', 503]])('%s: an answer that may pass (HTTP %i) still fails the collection', async (key, status) => {
    const { dispute } = (await readStoredRecord(issueFor(TWICE).id))!;
    httpHooks.unshift((q) => (q.path.endsWith(`/project/${key}`) ? reply(status, {}) : undefined));
    await expect(buildCollectInput(dispute, 'DSP')).rejects.toThrow(`Reading project ${key}`);
  });
});

it('the agent does not say that no incident is linked when the linked one can no longer be read', async () => {
  await demoSite([]);
  const i = await disputed('visa-13.1');
  issues.delete('INC-3');
  await collect(i);
  const said = (await findRelatedDisputes({ issueKey: i.key })) as { related?: boolean; message?: string };
  expect(said.related).toBe(false);
  expect(said.message).toMatch(/can no longer be read/);
  expect(said.message).not.toContain('No incident is explicitly linked');
});

describe('GONE-A2: the disputed charge is on another order than the dispute names', () => {
  /** The charge INC-3 took twice, disputed under an order it is not on. */
  async function elsewhere(reasonCode: string): Promise<{ i: FakeIssue; chargeId: string; orderId: string }> {
    const row = runSql("SELECT c.id, c.amount, c.order_id FROM incident_impacts i JOIN charges c ON c.id = i.charge_id WHERE i.incident_key = 'INC-3' ORDER BY c.id")[0]!;
    await intake(newDispute(String(row.order_id), 'dp_x', { orderId: TWICE, reasonCode, networkReasonCode: reasonCode.slice(5), chargeId: String(row.id), amount: Number(row.amount) as never }), false);
    return { i: itemOf('dp_x'), chargeId: String(row.id), orderId: String(row.order_id) };
  }
  beforeEach(() => demoSite([]));

  it.each(['visa-12.6.1', 'visa-13.1'])('%s: the incident on record for the charge is listed, and a person still decides', async (reason) => {
    const { i } = await elsewhere(reason);
    const evidence = await collect(i);
    expect(incidentsOf(evidence).filter((e) => e.state !== 'unrelated').map((e) => [e.source.key, e.state])).toEqual([['INC-3', 'caused-duplicate-charge']]);
    expect(JSON.stringify(evidence)).not.toContain('No incident is linked');
    expect(evidence.map((e) => e.state)).toContain('charge-on-another-order');
    expect((await evaluateIssue(i.key, i.id)).verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false });
    expect((await gate(i)).result).toBe(false);
  });

  it('a refund on record for the charge is listed, and only that one of the other order', async () => {
    const { i, chargeId, orderId } = await elsewhere('visa-13.6');
    const add = (id: string, charge: string) => runSql("INSERT INTO refunds (id, charge_id, order_id, amount, currency, status, requested_at, approved_at) VALUES (?, ?, ?, 100, 'USD', 'approved', '2026-11-01 00:00:00', '2026-11-02 00:00:00')", id, charge, orderId);
    add('REF-OURS', chargeId);
    add('REF-OTHER', 'ch_somebody_else');
    runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES ('INC-1', 'REF-OURS', NULL)");
    const refunds = (await collect(i)).filter((e) => e.type === 'refund');
    expect(refunds.map((e) => [e.meta?.refundId, e.meta?.linkedIncident])).toEqual([['REF-OURS', 'INC-1']]);
    expect((await evaluateIssue(i.key, i.id)).verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false });
  });
});

describe('the other keys and ids matched against a list', () => {
  const own = (ticket: FakeIssue) =>
    saveTicketRecord({ issueId: ticket.id, customerId: String(runSql('SELECT customer_id FROM orders WHERE id = ?', TWICE)[0]!.customer_id), orderId: TWICE, refundId: null, messages: [{ commentId: null, author: 'customer', at: '2026-12-01T00:00:00.000Z' }] });

  it.each(MOVED)('a ticket still leads to an incident that %s', async (_how, change) => {
    await demoSite([TWICE]);
    const ticket = addIssue('SUP', { summary: 'A question', description: 'See the incident.', causedBy: ['INC-3'] });
    await own(ticket);
    change();
    const now = findIssue('INC-3')!.key;
    ticket.causedBy = [now];
    const [found] = incidentsOf(await collect(issueFor(TWICE))).filter((e) => e.state !== 'unrelated');
    expect(found).toMatchObject({ state: 'linked-through-ticket', source: { key: now, title: expect.any(String) } });
    expect((await gate(issueFor(TWICE))).result).toBe(false);
  });

  it('a ticket caused by somebody\'s work elsewhere that is no incident says nothing', async () => {
    await demoSite([TWICE]);
    addProject('OPS');
    const other = addIssue('OPS', { summary: 'A bug' });
    await own(addIssue('SUP', { summary: 'A question', description: 'See the bug.', causedBy: [other.key] }));
    expect(incidentsOf(await collect(issueFor(TWICE))).map((e) => e.state)).toEqual(['none']);
  });

  it('a recorded ticket is read when no ticket project is set up', async () => {
    await demoSite([TWICE]);
    await own(addIssue('SUP', { summary: 'A question', description: 'I was charged two times, please refund me.' }));
    const before = (await buildCollectInput((await readStoredRecord(issueFor(TWICE).id))!.dispute, 'DSP')).tickets;
    expect(before.length).toBeGreaterThan(0);
    await saveSources({ ...(await getSources()), ticketProjectKey: null });
    expect((await buildCollectInput((await readStoredRecord(issueFor(TWICE).id))!.dispute, 'DSP')).tickets).toEqual(before);
  });

  it('a ticket recorded for a refund of this order counts, even when it does not name the order', async () => {
    await demoSite(['ORD-10001']);
    addProject('OPS');
    const other = addIssue('OPS', { summary: 'A payments incident', properties: { [INCIDENT_PROPERTY]: { effect: 'other', windowStart: '2026-10-01T00:00:00.000Z', windowEnd: null } } });
    const { orderId, customer } = (await readStoredRecord(issueFor('ORD-10001').id))!.dispute;
    const refundId = String(runSql('SELECT id FROM refunds WHERE order_id = ?', orderId)[0]!.id);
    const ticket = addIssue('SUP', { summary: 'A question', description: 'Where is my money?', causedBy: [other.key] });
    await saveTicketRecord({ issueId: ticket.id, customerId: customer!, orderId: null, refundId, messages: [{ commentId: null, author: 'customer', at: '2026-12-01T00:00:00.000Z' }] });
    expect(incidentsOf(await collect(issueFor('ORD-10001'))).map((e) => [e.source.key, e.state])).toContainEqual([other.key, 'linked-through-ticket']);
  });

  it('a ticket caused by a work item closed to Exhibita goes to a person, and no refund is laid at its door', async () => {
    await demoSite(['ORD-10252']);
    const i = issueFor('ORD-10252');
    expect(await gate(i)).toEqual({ result: true });
    addProject('OPS');
    const other = addIssue('OPS', { summary: 'Nobody here may read this' });
    const { orderId, customer, chargeId } = (await readStoredRecord(i.id))!.dispute;
    runSql("INSERT INTO refunds (id, charge_id, order_id, amount, currency, status, requested_at) VALUES ('REF-X', ?, ?, 100, 'USD', 'requested', '2026-11-01 00:00:00')", chargeId, orderId);
    const ticket = addIssue('SUP', { summary: 'A question', description: 'Thanks.', causedBy: [other.key] });
    await saveTicketRecord({ issueId: ticket.id, customerId: customer!, orderId, refundId: 'REF-X', messages: [{ commentId: null, author: 'customer', at: '2026-12-01T00:00:00.000Z' }] });
    httpHooks.unshift((q) => (q.path.includes(`/issue/${other.id}`) ? reply(404, {}) : undefined));
    const evidence = await collect(i);
    expect(incidentsOf(evidence).map((e) => [e.source.key, e.state])).toContainEqual([other.key, 'linked-through-ticket']);
    expect(evidence.filter((e) => e.meta?.linkedIncident)).toEqual([]);
    expect((await gate(i)).result).toBe(false);
  });

  it("somebody's own won work item under a deleted dispute's key does not win that dispute", async () => {
    await demoSite(['ORD-10001']);
    const i = issueFor('ORD-10001');
    const { dispute } = (await readStoredRecord(i.id))!;
    const refund = runSql('SELECT id, amount, currency FROM refunds WHERE order_id = ?', dispute.orderId)[0]!;
    runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = ?", VOID_REASON.lost, refund.id);
    runSql('INSERT INTO dispute_settlements (dispute_id, item, order_id, amount, currency, settled_at) VALUES (?, ?, ?, ?, ?, ?)', dispute.externalId, refundItem(String(refund.id)), dispute.orderId, refund.amount, refund.currency, '2026-12-18 02:00:00');
    const reopened = async () => (await buildCollectInput(dispute, 'DSP')).refunds.some((r) => r.reopened !== undefined);
    expect(await reopened()).toBe(false);
    i.status = 'Won';
    expect(await reopened()).toBe(true);
    issues.delete(i.key);
    addIssue('DSP', { key: i.key, summary: 'Our own work', status: 'Won', creator: { accountId: 'admin', accountType: 'atlassian' } });
    expect(await reopened()).toBe(false);
  });

  it("a customer's ticket under the key an earlier refund list had keeps their words", async () => {
    await demoSite([TWICE]);
    const mine = addIssue('SUP', { summary: `About ${TWICE}`, description: 'I was charged two times, please refund me.', reporter: { accountId: 'portal-customer', accountType: 'customer' }, creator: { accountId: 'portal-customer', accountType: 'customer' } });
    const said = async () => (await buildCollectInput((await readStoredRecord(issueFor(TWICE).id))!.dispute, 'DSP')).tickets.filter((t) => t.key === mine.key).flatMap((t) => t.messages.map((m) => m.text));
    const before = await said();
    expect(before.join()).toContain('please refund me');
    await queueProactiveRefunds('INC-99', [{ orderId: TWICE, customer: 'c', amount: 1, currency: 'USD' }], 'admin', mine.key);
    expect(await said()).toEqual(before);
  });

  it('a deploy in a project whose key was changed is still the cause', async () => {
    await demoSite(['ORD-10001']);
    renameProject('DEP', 'REL');
    const deploy = issues.get('INC-1')!.causedBy![0]!;
    const now = findIssue(deploy)!.key;
    issues.get('INC-1')!.causedBy = [now];
    expect(incidentsOf(await collect(issueFor('ORD-10001')))[0]!.meta?.linkedDeploy).toBe(now);
  });
});
