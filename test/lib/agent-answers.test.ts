// What the agent and MCP tools answer: never more than the panel would say about the same dispute.

import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import * as actions from '../../src/actions';
import { minor } from '../../src/core/types';
import type { DisputeRecord } from '../../src/core/record';
import { panelHandler } from '../../src/resolvers/panel';
import { systemicHandler } from '../../src/resolvers/systemic';
import { INCIDENT_PROPERTY } from '../../src/lib/collect-input';
import { demoSite, intake, issueFor, newDispute } from '../support/demo-site';
import { addIssue, addProject, apiModule, hidden, httpHooks, invoke, issues, kvHooks, moveIssue, reply, runSql, store } from '../support/forge';

const keyOf = (order: string) => issueFor(order).key;
const recordOf = (order: string) => store.get(`record:${issueFor(order).id}`) as DisputeRecord;
const ask = (tool: (p: never) => Promise<unknown>, order: string) => tool({ issueKey: keyOf(order) } as never) as Promise<any>;
const queue = (filter: Record<string, unknown> = {}) => actions.queueSummary(filter as never) as Promise<any>;

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });

/** The policy pages answer 503, so the next collection stops part way. */
async function partRead(order: string) {
  const t = issueFor(order);
  httpHooks.push((r) => (/\/wiki\/api\/v2\/pages\//.test(r.path) ? reply(503, 'down') : undefined));
  await invoke(panelHandler, 'collectAgain', {}, { extension: { issue: { key: t.key, id: t.id } } });
  httpHooks.length = 0;
  expect(recordOf(order).collectedAt).toBeNull();
}

describe('PAGES-1: a dispute whose evidence was not all read has no answer in any tool', () => {
  const NOT_READ = /has not all been read/;
  beforeEach(async () => {
    await demoSite(['ORD-10003', 'ORD-10252']);
    expect((await ask(actions.evaluateRubric, 'ORD-10003')).recommendation).toBe('accept');
    await partRead('ORD-10003');
  });

  it('evaluate-rubric and get-case-against say so in a sentence, and give no recommendation, coverage or reason', async () => {
    for (const tool of [actions.evaluateRubric, actions.getCaseAgainst]) {
      const r = await ask(tool, 'ORD-10003');
      expect(r).toMatchObject({ issueKey: keyOf('ORD-10003'), evidenceIncomplete: true });
      expect(r.notice).toMatch(NOT_READ);
      expect(JSON.stringify(r)).not.toMatch(/fight|strong|required items|backed by evidence/i);
      for (const field of ['recommendation', 'checklistRecommendation', 'finalRecommendation', 'why', 'coverage', 'requirements', 'caseAgainst', 'against', 'for']) expect(r, field).not.toHaveProperty(field);
    }
  });

  it('get-dispute-context keeps the exhibits read so far and says they are not all', async () => {
    const r = await ask(actions.getDisputeContext, 'ORD-10003');
    expect(r.evidenceIncomplete).toBe(true);
    expect(r.notice).toMatch(NOT_READ);
    expect(r.evidence.length).toBe(recordOf('ORD-10003').evidence.length);
  });

  it('queue-summary lists it without a recommendation or coverage, and counts it apart', async () => {
    const q = await queue();
    expect(q.counts).toMatchObject({ total: 2, fight: 1, accept: 0, investigate: 0, notAllRead: 1 });
    const row = q.disputes.find((d: any) => d.issueKey === keyOf('ORD-10003'));
    expect(row).toMatchObject({ recommendation: null, coverage: null, readyToSubmit: false });
    expect(row.notice).toMatch(NOT_READ);
    expect((await queue({ recommendation: 'fight' })).disputes.map((d: any) => d.issueKey)).toEqual([keyOf('ORD-10252')]);
  });

  it('a dispute that was read in full carries no notice', async () => {
    for (const tool of [actions.evaluateRubric, actions.getCaseAgainst, actions.getDisputeContext]) {
      const r = await ask(tool, 'ORD-10252');
      expect(r).not.toHaveProperty('evidenceIncomplete');
      expect(r).not.toHaveProperty('notice');
    }
    expect((await queue()).disputes.find((d: any) => d.issueKey === keyOf('ORD-10252'))).not.toHaveProperty('notice');
  });
});

describe('PAGES-3: a submitted dispute waits for the network', () => {
  it('is never overdue or due this week, on the page or in the tool', async () => {
    await demoSite(['ORD-10001', 'ORD-10252', 'ORD-10253']);
    for (const o of ['ORD-10252', 'ORD-10253']) issueFor(o).status = 'Submitted';
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T12:00:00Z') });
    try {
      const all = await queue();
      expect(all.counts).toMatchObject({ overdue: 0, awaitingOutcome: 2 });
      expect(all.disputes[0].issueKey).toBe(keyOf('ORD-10001'));
      for (const d of all.disputes.slice(1)) expect(d).toMatchObject({ awaitingOutcome: true, overdue: false, daysLeft: null });
      expect((await queue({ dueWithinDays: 7 })).disputes.map((d: any) => d.issueKey)).toEqual([keyOf('ORD-10001')]);
      const page = (await invoke(systemicHandler, 'getQueue', {}, {})) as { dueThisWeek: number; dueThisWeekAtStake: string };
      expect(page).toMatchObject({ dueThisWeek: 1, dueThisWeekAtStake: '$249.00' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PAGES-6: get-dispute-context returns what the panel shows of an exhibit', () => {
  it('the customer\'s words, the comparison and the policy version, and no internal details', async () => {
    await demoSite(['ORD-10001', 'ORD-10273']);
    for (const order of ['ORD-10001', 'ORD-10273']) {
      const given = (await ask(actions.getDisputeContext, order)).evidence;
      recordOf(order).evidence.forEach((e, i) => {
        expect(given[i].quote).toBe(e.meta?.quote);
        expect(given[i].version).toBe(e.meta?.version);
        expect(given[i].criteria).toEqual(e.meta?.criteria);
        for (const internal of ['meta', 'chargeId', 'refundId', 'linkedIncident']) expect(given[i]).not.toHaveProperty(internal);
      });
    }
    expect(recordOf('ORD-10001').evidence.some((e) => e.meta?.quote)).toBe(true);
    expect(recordOf('ORD-10273').evidence.some((e) => e.meta?.criteria)).toBe(true);
  });

  it("SURF-7: a quote stays the customer's exact words when its ticket is hidden, as the guide says", async () => {
    await demoSite(['ORD-10001']);
    const before = (await ask(actions.getDisputeContext, 'ORD-10001')).evidence.filter((e: any) => e.quote);
    expect(before.length).toBeGreaterThan(0);
    for (const e of before) hidden.add(e.source.key);
    const after = (await ask(actions.getDisputeContext, 'ORD-10001')).evidence.filter((e: any) => e.quote);
    expect(after.map((e: any) => e.quote)).toEqual(before.map((e: any) => e.quote));
    const guide = readFileSync('mcp/skill.md', 'utf8');
    expect(guide).not.toContain('A client sees only what that person can see in Jira');
    expect(guide).toMatch(/can quote a phrase from a ticket the person cannot open/);
  });
});

describe('PAGES-8: dueWithinDays', () => {
  it('splits deadline totals at the exact cutoff and agrees with the page for this week', async () => {
    await demoSite([]);
    const rows = [
      ['ORD-10039', '2026-12-21T09:00:00Z', 3200],
      ['ORD-10040', '2026-12-21T10:00:00Z', 3900],
      ['ORD-10041', '2026-12-28T23:59:59Z', 8900],
      ['ORD-10042', '2026-12-29T00:00:00Z', 1700],
    ] as const;
    for (const [order, respondBy, amount] of rows) await intake(newDispute(order, `dp_${order}`, { respondBy, amount: minor(amount) }));
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-21T10:00:00Z') });
    try {
      const page = await invoke(systemicHandler, 'getQueue') as any;
      expect(page).toMatchObject({ dueThisWeek: 2, dueThisWeekAtStake: '$128.00' });
      const result = await queue({ dueWithinDays: '7' });
      expect(result).toMatchObject({
        counts: { total: 3, overdue: 1 }, moneyAtStake: '$160.00',
        deadlineTotals: {
          days: 7,
          upcoming: { count: page.dueThisWeek, moneyAtStake: page.dueThisWeekAtStake },
          overdue: { count: 1, moneyAtStake: '$32.00' },
          unknown: { count: 0 },
        },
        guidance: expect.stringMatching(/upcoming.*overdue/i),
      });
      expect((await queue({ dueWithinDays: 0 })).deadlineTotals.upcoming).toEqual({ count: 1, moneyAtStake: '$39.00' });
      expect(await queue()).not.toHaveProperty('deadlineTotals');
    } finally {
      vi.useRealTimers();
    }
  });

  it('filters only on a number of days, and reads anything else as not given', async () => {
    await demoSite(['ORD-10253', 'ORD-10252']);
    const total = async (dueWithinDays: unknown) => (await queue({ dueWithinDays })).counts.total;
    for (const none of [undefined, null, '', ' ', false, true, [], [0], {}, 'soon', -1, '-1', Number.NaN]) expect(await total(none), JSON.stringify(none)).toBe(2);
    for (const zero of [0, '0', ' 0 ']) expect(await total(zero), JSON.stringify(zero)).toBe(0);
    for (const year of [365, '365']) expect(await total(year)).toBe(2);
  });
});

describe('what find-related-disputes says about an incident', () => {
  const FEW = ['ORD-10001', 'ORD-10002', 'ORD-10003'];
  const related = (order: string) => ask(actions.findRelatedDisputes, order);
  const card = async () => ((await invoke(systemicHandler, 'getView')) as any).clusters.find((c: any) => c.cluster.incidentKey === 'INC-1');

  it('counts other disputes by status separately from the whole incident and withholds hidden totals', async () => {
    await demoSite(FEW);
    issueFor('ORD-10001').status = 'Accepted';
    issueFor('ORD-10002').status = 'Accepted';
    const answer = await related('ORD-10001');
    expect(answer.blastRadius.disputesSoFar).toBe(3);
    expect(answer.otherDisputesByStatus).toEqual(expect.arrayContaining([{ status: 'Accepted', count: 1 }, { status: 'New', count: 1 }]));
    expect((await related('ORD-10003')).otherDisputesByStatus).toEqual([{ status: 'Accepted', count: 2 }]);
    hidden.add(keyOf('ORD-10002'));
    const restricted = await related('ORD-10001');
    expect(restricted.otherDisputesByStatus).toMatch(/Withheld/);
    expect(JSON.stringify(restricted)).not.toContain(keyOf('ORD-10002'));
  });

  it('SURF-2: withholds its totals whenever the Incidents page does, a held refund\'s dispute included', async () => {
    await demoSite(FEW);
    await invoke(systemicHandler, 'queueRefunds', { incidentKey: 'INC-1', token: (await card()).tokens.refunds });
    await intake(newDispute('ORD-10039', 'dp_other'));
    await partRead('ORD-10039');
    const open = await related('ORD-10001');
    expect(open).toMatchObject({ hiddenFromYou: 0, blastRadius: { disputesSoFar: 3 } });
    hidden.add(keyOf('ORD-10039'));
    expect(await card()).toMatchObject({ totalsWithheld: true, hiddenFromYou: 1 });
    const r = await related('ORD-10001');
    expect(r.hiddenFromYou).toBe(1);
    expect(r.blastRadius).toMatch(/Withheld/);
    expect(r.actionsTaken.refundsQueued.count).toBeNull();
    expect(JSON.stringify(r)).not.toContain(keyOf('ORD-10039'));
  });

  it('SURF-3: says there is no answer yet for a dispute whose evidence was not all read, never that no incident is linked', async () => {
    await demoSite(FEW);
    expect((await related('ORD-10001')).related).toBe(true);
    await partRead('ORD-10001');
    const r = await related('ORD-10001');
    expect(r).toMatchObject({ evidenceIncomplete: true, notice: expect.stringMatching(/has not all been read/) });
    expect(r).not.toHaveProperty('related');
    expect(r).not.toHaveProperty('message');
  });

  it('SURF-3: says how many disputes were left out because theirs was not all read, without naming them', async () => {
    await demoSite(['ORD-10001', 'ORD-10002', 'ORD-10003']);
    expect(await related('ORD-10001')).not.toHaveProperty('notice');
    await partRead('ORD-10002');
    const some = await related('ORD-10001');
    expect(some).toMatchObject({ related: true, notice: expect.stringMatching(/^1 dispute is not counted here.*not all been read/) });
    expect(JSON.stringify(some)).not.toContain(keyOf('ORD-10002'));
    await partRead('ORD-10003');
    const none = await related('ORD-10001');
    expect(none).toMatchObject({ related: false, notice: expect.stringMatching(/^2 disputes are not counted here/) });
    expect(JSON.stringify(none)).not.toContain(keyOf('ORD-10002'));
  });

  it('SAY-A2: a closed dispute whose evidence was not all read is said to be left out too, since closed ones count', async () => {
    await demoSite(FEW);
    issueFor('ORD-10002').status = 'Accepted';
    const all = await related('ORD-10001');
    expect(all).toMatchObject({ blastRadius: { disputesSoFar: 3 } });
    expect(all).not.toHaveProperty('notice');
    await partRead('ORD-10002');
    expect(await related('ORD-10001')).toMatchObject({ blastRadius: { disputesSoFar: 2 }, notice: expect.stringMatching(/^1 dispute is not counted here/) });
  });

  it('SURF-9: knows a dispute that was moved by its old key, and answers with the new one', async () => {
    await demoSite(FEW);
    const issue = issueFor('ORD-10001');
    const old = issue.key;
    issue.key = 'PAY-7';
    for (const issueKey of [old, 'PAY-7']) expect(await actions.findRelatedDisputes({ issueKey }), issueKey).toMatchObject({ issueKey: 'PAY-7', related: true });
  });
});

describe('what queue-summary says of a filter and of a dispute that is stopped', () => {
  const patch = (order: string, change: object) => store.set(`record:${issueFor(order).id}`, { ...recordOf(order), ...change });
  const rowOf = (q: any, order: string) => (q.disputes ?? q.items).find((d: any) => d.issueKey === keyOf(order));

  it('SHOWN-6: evidence collected under earlier rules is given as the reason, here and in the Command center', async () => {
    await demoSite(['ORD-10252', 'ORD-10253']);
    patch('ORD-10252', { collectedWith: 2 });
    const reason = 'the evidence must be collected again';
    expect(rowOf(await queue(), 'ORD-10252')).toMatchObject({ readyToSubmit: false, stoppedBy: reason });
    expect(rowOf(await invoke(systemicHandler, 'getQueue'), 'ORD-10252')).toMatchObject({ canSubmit: false, stoppedBy: reason });
    expect(rowOf(await queue(), 'ORD-10253')).not.toHaveProperty('stoppedBy');
    issueFor('ORD-10252').status = 'Submitted';
    expect(rowOf(await queue(), 'ORD-10252')).not.toHaveProperty('stoppedBy');
  });

  it('SHOWN-6: so is a network that is not confirmed', async () => {
    await demoSite(['ORD-10252']);
    patch('ORD-10252', { dispute: { ...recordOf('ORD-10252').dispute, network: 'unknown' } });
    expect(rowOf(await queue(), 'ORD-10252')).toMatchObject({ readyToSubmit: false, stoppedBy: 'the card network is not confirmed' });
  });

  it('SEEN-1: nothing stops a dispute whose answer is to accept, although the challenge changed it', async () => {
    await demoSite(['ORD-10001', 'ORD-10252']);
    const row = rowOf(await queue(), 'ORD-10001');
    expect(row).toMatchObject({ recommendation: 'accept', coverage: 'Strong', readyToSubmit: false });
    expect(row).not.toHaveProperty('stoppedBy');
    expect(rowOf(await invoke(systemicHandler, 'getQueue'), 'ORD-10001').stoppedBy).toBeNull();
  });

  it('SHOWN-7: a dispute that was not all read is said to be left out by a filter, never hidden by it', async () => {
    await demoSite(['ORD-10252', 'ORD-10253']);
    await partRead('ORD-10253');
    for (const filter of [{ weakOnly: true }, { recommendation: 'accept' }]) {
      expect(await queue(filter)).toMatchObject({ counts: { total: 0, notAllRead: 1 }, notice: expect.stringMatching(/^1 dispute is left out.*not all been read/) });
    }
    // Listed in its own row, so nothing is left out.
    expect(await queue()).not.toHaveProperty('notice');
  });

  it('SHOWN-8: a filter is read as the page writes it, and one that is not understood is refused', async () => {
    await demoSite(['ORD-10001', 'ORD-10252']);
    const accept = await queue({ recommendation: 'accept' });
    expect(accept).toMatchObject({ counts: { total: 1 }, moneyAtStake: '$249.00' });
    for (const same of ['Accept', ' ACCEPT ']) expect(await queue({ recommendation: same }), same).toEqual(accept);
    for (const none of [undefined, null, '', ' ']) expect((await queue({ recommendation: none })).counts.total, String(none)).toBe(2);
    for (const odd of ['acept', 'win', '__proto__', 5, {}]) expect(await queue({ recommendation: odd }), String(odd)).toEqual({ error: 'recommendation must be fight, accept or investigate.' });
    expect((await queue({ weakOnly: 'True' })).counts.total).toBe((await queue({ weakOnly: true })).counts.total);
  });
});

describe('SURF-4: whether it can be submitted depends on where the dispute stands', () => {
  it.each([
    ['Submitted', { awaitingOutcome: true, submitNote: expect.stringMatching(/already submitted/) }],
    ['Submitted (dispute)', { awaitingOutcome: true }],
    ['Won', { closed: true, submitNote: expect.stringMatching(/closed \(Won\)/) }],
    ['Lost', { closed: true }],
    ['Accepted', { closed: true }],
  ])('%s', async (status, said) => {
    await demoSite(['ORD-10252']);
    const open = await ask(actions.evaluateRubric, 'ORD-10252');
    expect(open).toMatchObject({ canSubmit: true });
    for (const f of ['awaitingOutcome', 'closed', 'submitNote']) expect(open).not.toHaveProperty(f);
    issueFor('ORD-10252').status = status;
    expect(await ask(actions.evaluateRubric, 'ORD-10252')).toMatchObject({ canSubmit: false, recommendation: 'fight', ...said });
    expect((await queue()).disputes.filter((d: any) => d.readyToSubmit)).toEqual([]);
  });
});

describe('PAGES-8: a deadline reads the same in the tool as on the page', () => {
  it('one missed earlier today is overdue today, not by a day', async () => {
    await demoSite([]);
    await intake(newDispute('ORD-10252', 'dp_a', { respondBy: '2026-12-21T09:00:00.000Z' }));
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-21T10:00:00Z') });
    try {
      expect((await queue()).disputes[0]).toMatchObject({ daysLeft: 0, overdue: true, deadline: '2026-12-21 (overdue today)' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GATE-1: an incident recorded against several disputes that can no longer be read', () => {
  const FEW = ['ORD-10001', 'ORD-10002', 'ORD-10003'];
  const related = (order: string) => ask(actions.findRelatedDisputes, order);
  const again = (order: string) => invoke(panelHandler, 'collectAgain', {}, { extension: { issue: { key: keyOf(order), id: issueFor(order).id } } });
  const card = async () => ((await invoke(systemicHandler, 'getView')) as any).clusters.find((c: any) => c.cluster.incidentKey === 'INC-1');
  const DENIED = /no incident|does not group/i;

  const GONE: [string, () => void][] = [
    ['was deleted', () => { issues.delete('INC-1'); }],
    ['lost its details', () => { delete issues.get('INC-1')!.properties[INCIDENT_PROPERTY]; }],
    ['left its key to somebody\'s own work item', () => { issues.delete('INC-1'); addIssue('INC', { key: 'INC-1', summary: 'Our own work' }); }],
  ];
  describe.each(GONE)('that %s', (_how, change) => {
    it.each(['before', 'after'])('is said to be one %s the evidence is collected again, with no figures and no cause', async (when) => {
      await demoSite(FEW);
      change();
      if (when === 'after') for (const o of FEW) await again(o);
      const r = await related('ORD-10001');
      expect(r).toMatchObject({ related: true, hiddenFromYou: 0 });
      expect([...r.otherDisputes].sort()).toEqual([keyOf('ORD-10002'), keyOf('ORD-10003')].sort());
      expect(r.message).toMatch(/at least one other dispute.*what it did is not known.*not named as the cause/);
      expect(r.message).not.toMatch(DENIED);
      for (const field of ['causedBy', 'blastRadius', 'actionsTaken', 'linkBasis', 'incident']) expect(r, field).not.toHaveProperty(field);
      expect(JSON.stringify(r)).not.toMatch(/INC-1|Our own work|\$\d/);
    });
  });

  it('names no incident and no dispute that the person cannot open, and counts the disputes', async () => {
    await demoSite(FEW);
    delete issues.get('INC-1')!.properties[INCIDENT_PROPERTY];
    hidden.add('INC-1');
    hidden.add(keyOf('ORD-10002'));
    const r = await related('ORD-10001');
    expect(r).toMatchObject({ related: true, otherDisputes: [keyOf('ORD-10003')], hiddenFromYou: 1 });
    expect(JSON.stringify(r)).not.toMatch(new RegExp(`INC-1|${keyOf('ORD-10002')}\\b`));
  });

  it('is said as well when refunds it has on hold keep its card', async () => {
    await demoSite(FEW);
    await invoke(systemicHandler, 'queueRefunds', { incidentKey: 'INC-1', token: (await card()).tokens.refunds });
    await intake(newDispute('ORD-10039', 'dp_held'));
    issues.delete('INC-1');
    expect(await card()).toMatchObject({ incidentGone: true });
    expect(await related('ORD-10001')).toMatchObject({ related: true, message: expect.stringMatching(/what it did is not known/) });
  });

  it('is said as well when it charged twice, and only the collected evidence still names it', async () => {
    await demoSite([]);
    const [first] = runSql("SELECT DISTINCT c.order_id FROM incident_impacts i JOIN charges c ON c.id = i.charge_id WHERE i.incident_key = 'INC-3'").map((r) => String(r.order_id));
    const orders = [first!, 'ORD-10252'];
    runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) SELECT 'INC-3', NULL, id FROM charges WHERE order_id = 'ORD-10252'");
    for (const o of orders) await intake(newDispute(o, `dp_${o}`, { reasonCode: 'visa-12.6.1', networkReasonCode: '12.6.1', processorReason: 'duplicate' }), false);
    issues.delete('INC-3');
    for (const o of orders) await again(o);
    expect(await related(orders[0]!)).toMatchObject({ related: true, otherDisputes: [keyOf(orders[1]!)] });
  });

  it('stands beside an incident that can be read', async () => {
    await demoSite(FEW);
    const alsoIn = (order: string) => {
      const r = recordOf(order);
      store.set(`record:${issueFor(order).id}`, { ...r, evidence: [...r.evidence, { id: 'ev-x', type: 'incident', state: 'linked-effect-unknown', kind: 'fact', source: { kind: 'jira', key: 'INC-77' }, at: r.evidence[0]!.at }] });
    };
    alsoIn('ORD-10001');
    expect(await related('ORD-10001')).not.toHaveProperty('notice');
    alsoIn('ORD-10002');
    const r = await related('ORD-10001');
    expect(r).toMatchObject({ related: true, incident: { key: 'INC-1' }, blastRadius: { disputesSoFar: 3 }, notice: expect.stringMatching(/what it did is not known/) });
    expect(JSON.stringify(r)).not.toContain('INC-77');
  });

  it('DOORS-4: names the same disputes beside an incident that can be read, and counts a hidden one apart from its card', async () => {
    await demoSite([...FEW, 'ORD-10252', 'ORD-10253']);
    for (const order of ['ORD-10001', 'ORD-10252', 'ORD-10253']) {
      const r = recordOf(order);
      store.set(`record:${issueFor(order).id}`, { ...r, evidence: [...r.evidence, { id: 'ev-x', type: 'incident', state: 'linked-effect-unknown', kind: 'fact', source: { kind: 'jira', key: 'INC-77' }, at: r.evidence[0]!.at }] });
    }
    const all = await related('ORD-10001');
    expect([...all.unreadIncident.otherDisputes].sort()).toEqual([keyOf('ORD-10252'), keyOf('ORD-10253')].sort());
    expect(all.unreadIncident.hiddenFromYou).toBe(0);
    hidden.add(keyOf('ORD-10252'));
    const beside = await related('ORD-10001');
    expect(beside).toMatchObject({ incident: { key: 'INC-1' }, unreadIncident: { otherDisputes: [keyOf('ORD-10253')], hiddenFromYou: 1 }, hiddenFromYou: 0, blastRadius: { disputesSoFar: 3 } });
    expect(JSON.stringify(beside)).not.toMatch(new RegExp(`${keyOf('ORD-10252')}\\b`));
    // With no card the same is said.
    const alone = await related('ORD-10253');
    expect(alone).toMatchObject({ otherDisputes: [keyOf('ORD-10001')], hiddenFromYou: 1 });
  });

  /** Three disputes charged twice by INC-3, the last of them read while the incident had lost its details. */
  async function readWhileLost(): Promise<string[]> {
    await demoSite([]);
    const [first] = runSql("SELECT DISTINCT c.order_id FROM incident_impacts i JOIN charges c ON c.id = i.charge_id WHERE i.incident_key = 'INC-3'").map((r) => String(r.order_id));
    const orders = [first!, 'ORD-10252', 'ORD-10253'];
    for (const o of orders.slice(1)) runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) SELECT 'INC-3', NULL, id FROM charges WHERE order_id = ?", o);
    for (const o of orders) await intake(newDispute(o, `dp_${o}`, { reasonCode: 'visa-12.6.1', networkReasonCode: '12.6.1', processorReason: 'duplicate' }), false);
    const { properties } = issues.get('INC-3')!;
    const details = properties[INCIDENT_PROPERTY];
    delete properties[INCIDENT_PROPERTY];
    await again(orders[2]!);
    properties[INCIDENT_PROPERTY] = details;
    return orders;
  }

  it('DOORS-3: a dispute read while the incident could not be is said to be missing from its answer, on both sides', async () => {
    const [first, second, third] = await readWhileLost() as [string, string, string];
    expect([...(await related(third)).otherDisputes].sort()).toEqual([keyOf(first), keyOf(second)].sort());
    const r = await related(first);
    expect(r).toMatchObject({ incident: { key: 'INC-3' }, blastRadius: { disputesSoFar: 2 } });
    expect(r.disputes).toHaveLength(2);
    expect(r.notice).toBe('1 more dispute is linked to this incident on record, but is not counted here until its evidence is collected again.');
    const view = (await invoke(systemicHandler, 'getView')) as any;
    expect(view.linkUnknown).toBe(1);
    expect(view.clusters.find((c: any) => c.cluster.incidentKey === 'INC-3')).toMatchObject({ unread: [{ issueKey: keyOf(third), done: false }], unreadOpen: true });
    // Nobody is told of one they cannot see.
    hidden.add(keyOf(third));
    expect((await related(first)).notice ?? '').not.toMatch(/more dispute/);
    expect(((await invoke(systemicHandler, 'getView')) as any).linkUnknown).toBe(0);
    hidden.clear();
    await again(third);
    const whole = await related(first);
    expect(whole).toMatchObject({ blastRadius: { disputesSoFar: 3 } });
    expect(whole).not.toHaveProperty('notice');
    expect(((await invoke(systemicHandler, 'getView')) as any).linkUnknown).toBe(0);
  });

  it.each(['before', 'after'])('the Incidents page counts the disputes of one that was deleted, %s their evidence is collected again', async (when) => {
    await demoSite(FEW);
    expect(((await invoke(systemicHandler, 'getView')) as any).linkUnknown).toBe(0);
    issues.delete('INC-1');
    if (when === 'after') for (const o of FEW) await again(o);
    expect((await invoke(systemicHandler, 'getView')) as any).toMatchObject({ clusters: [], linkUnknown: 3 });
    hidden.add(keyOf('ORD-10002'));
    expect(((await invoke(systemicHandler, 'getView')) as any).linkUnknown).toBe(2);
  });

  it('DOORS-5: a button for one that was deleted does not say that no dispute is linked to it', async () => {
    await demoSite(FEW);
    const c = await card();
    issues.delete('INC-1');
    const said = JSON.stringify(await invoke(systemicHandler, 'fileCostBug', { incidentKey: 'INC-1', token: c.tokens.bug }));
    expect((await related('ORD-10001')).related).toBe(true);
    expect(said).not.toMatch(/no cluster|no card|linked/i);
    expect(said).toContain('This action is not open to you for INC-1 now. Reload the page.');
  });

  it('a dispute on two incidents that can be read is said to have a second card', async () => {
    await demoSite(FEW);
    addIssue('INC', { key: 'INC-88', summary: 'Another incident', properties: { [INCIDENT_PROPERTY]: structuredClone(issues.get('INC-1')!.properties[INCIDENT_PROPERTY]) } });
    for (const order of FEW.slice(0, 2)) {
      const r = recordOf(order);
      store.set(`record:${issueFor(order).id}`, { ...r, evidence: [...r.evidence, { id: 'ev-x', type: 'incident', state: 'caused-dropped-refund', kind: 'fact', source: { kind: 'jira', key: 'INC-88' }, at: r.evidence[0]!.at }] });
    }
    const r = await related('ORD-10001');
    expect(r).toMatchObject({ incident: { key: 'INC-1' }, notice: expect.stringMatching(/is linked to 1 other incident together with other disputes.*leaves out/) });
    expect(await related('ORD-10003')).not.toHaveProperty('notice');
  });

  it('a dispute that shares none is still told so, in words that hold when others are unread or hidden', async () => {
    await demoSite(['ORD-10001', 'ORD-10252']);
    const r = await related('ORD-10252');
    expect(r).toMatchObject({ related: false, message: expect.stringMatching(/^Exhibita does not group .* Among the disputes whose evidence it has read and whose work items it can open/) });
    expect(await related('ORD-10001')).toMatchObject({ related: false });
  });
});

describe('GATE-2: an open dispute whose record was not saved', () => {
  const both = async (filter: Record<string, unknown> = {}) => [await queue(filter), await invoke(systemicHandler, 'getQueue')] as [any, any];
  /** Storage refuses records while the dispute arrives. */
  async function arriveUnsaved(order = 'ORD-10039') {
    kvHooks.push((op, key) => { if (op === 'set' && key.startsWith('record:')) throw new Error('storage is down'); });
    await intake(newDispute(order, 'dp_new')).catch(() => undefined);
    kvHooks.length = 0;
    expect(store.has(`record:${issueFor(order).id}`)).toBe(false);
  }

  it('is listed by its due date, counted as not all read, and left out of the money in so many words', async () => {
    await demoSite(['ORD-10252']);
    const [before] = await both();
    await arriveUnsaved();
    const [tool, page] = await both();
    for (const { counts } of [tool, page]) expect(counts).toMatchObject({ total: 2, notAllRead: 1, readyToSubmit: 1 });
    for (const said of [tool.moneyAtStake, page.atStake]) expect(said).toBe(`${before.moneyAtStake}, and 1 amount not known`);
    expect(tool.notice).toMatch(/^The amount of 1 dispute is not known.*not in the money at stake/);
    expect(page.amountsNotKnown).toBe(1);
    const row = tool.disputes.find((d: any) => d.issueKey === keyOf('ORD-10039'));
    expect(row).toMatchObject({ due: '2027-01-01', amount: 'Not known', recommendation: null, coverage: null, readyToSubmit: false, notice: expect.stringMatching(/record has not been saved.*send its dispute event again/i) });
    expect(page.items.find((d: any) => d.issueKey === keyOf('ORD-10039'))).toMatchObject({ amountLabel: 'Not known', canSubmit: false });
    expect((await queue({ recommendation: 'fight' }))).toMatchObject({ counts: { total: 1, notAllRead: 1 }, notice: expect.stringMatching(/^1 dispute is left out/) });

    await intake(newDispute('ORD-10039', 'dp_new'));
    const [healed] = await both();
    expect(healed.counts).toMatchObject({ total: 2, notAllRead: 0 });
    expect(healed).not.toHaveProperty('notice');
  });

  it('keeps an unknown deadline out of both deadline totals without losing the dispute', async () => {
    await demoSite([]);
    await arriveUnsaved();
    issueFor('ORD-10039').duedate = null as never;
    const result = await queue({ dueWithinDays: 7 });
    expect(result.counts.total).toBe(1);
    expect(result.deadlineTotals).toMatchObject({
      upcoming: { count: 0 }, overdue: { count: 0 }, unknown: { count: 1, moneyAtStake: 'Not known' },
    });
  });

  it('DOORS-1: no figure says that nothing is at stake, whether it is the only one open or the only one due this week', async () => {
    for (const others of [0, 2]) {
      await demoSite([]);
      for (const order of ['ORD-10252', 'ORD-10253'].slice(0, others)) await intake(newDispute(order, `dp_${order}`, { respondBy: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
      expect((await invoke(systemicHandler, 'getQueue') as any).dueThisWeekAtStake).toBe('nothing');
      await arriveUnsaved();
      issueFor('ORD-10039').duedate = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
      const [tool, page] = await both();
      expect(page).toMatchObject({ dueThisWeek: 1, dueThisWeekAtStake: 'Not known' });
      expect((await queue({ dueWithinDays: 7 })).moneyAtStake).toBe('Not known');
      for (const said of [tool.moneyAtStake, page.atStake]) expect(said).toMatch(others > 0 ? /^\$[\d.]+, and 1 amount not known$/ : /^Not known$/);
    }
  });

  it('with no due date on its work item, the deadline is said to be not known, and the page says what its figures leave out', async () => {
    await demoSite(['ORD-10252']);
    expect((await invoke(systemicHandler, 'getQueue') as any).deadlinesNotKnown).toBe(0);
    await arriveUnsaved();
    issueFor('ORD-10039').duedate = null as never;
    const [tool, page] = await both();
    expect(tool.disputes.find((d: any) => d.issueKey === keyOf('ORD-10039'))).toMatchObject({ due: null, deadline: 'Not known' });
    expect(page.deadlinesNotKnown).toBe(1);
  });

  it('DOORS-2: is listed when its project was made again and an old row has the same key, whatever its copy says', async () => {
    await demoSite(['ORD-10252']);
    await (apiModule.default.asUser() as any).requestJira('/rest/api/3/project/DSP', { method: 'DELETE' });
    addProject('DSP');
    await arriveUnsaved();
    expect(issueFor('ORD-10039')).toMatchObject({ key: 'DSP-1', properties: { exhibita: { dispute: { externalId: 'dp_new' } } } });
    expect(runSql("SELECT external_id FROM disputes WHERE issue_key = 'DSP-1'")).toHaveLength(2);
    const [tool, page] = await both();
    for (const { counts } of [tool, page]) expect(counts).toMatchObject({ total: 1, notAllRead: 1 });
    expect(((await invoke(systemicHandler, 'getView')) as any).unread).toBe(1);
    issueFor('ORD-10039').properties = {};
    expect((await queue()).counts).toMatchObject({ total: 1, notAllRead: 1 });
  });

  it('is listed after a move as well, and not once it is closed', async () => {
    await demoSite(['ORD-10252']);
    await arriveUnsaved();
    const issue = issueFor('ORD-10039');
    moveIssue(issue.key, 'OPS');
    expect((await queue()).disputes.map((d: any) => d.issueKey)).toContain(issue.key);
    issue.status = 'Accepted';
    expect((await queue()).counts).toMatchObject({ total: 1, notAllRead: 0 });
  });

  it('is not told to somebody who cannot see it', async () => {
    await demoSite(['ORD-10252']);
    const before = await both();
    await arriveUnsaved();
    hidden.add(keyOf('ORD-10039'));
    expect(await both()).toEqual(before);
  });

  it("somebody's own work item on the key of a deleted dispute is not listed", async () => {
    await demoSite(['ORD-10252', 'ORD-10253']);
    const { key } = issueFor('ORD-10253');
    issues.delete(key);
    const before = await both();
    addIssue('DSP', { key, summary: 'Our own work' });
    expect(await both()).toEqual(before);
  });

  it('the tools about one dispute say what to do', async () => {
    await demoSite([]);
    await arriveUnsaved();
    expect((await ask(actions.evaluateRubric, 'ORD-10039')).error).toMatch(/has no stored record.*was not saved.*Resend the dispute webhook/);
  });
});

describe('why-we-lose with nothing to show', () => {
  it('does not say that no dispute was lost', async () => {
    await demoSite(['ORD-10252']);
    runSql('UPDATE outcomes SET loss_reason = NULL');
    issueFor('ORD-10252').status = 'Lost';
    const r = (await actions.whyWeLoseDisputes({} as never)) as any;
    expect(r.message).toMatch(/payment records.*with a reason/);
    expect(r.message).not.toMatch(/no lost disputes/i);
  });
});
