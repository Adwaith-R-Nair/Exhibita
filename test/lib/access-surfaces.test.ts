// Agent tools, the panel's permission to work a dispute, the submit validator and the defense pack
// (stress findings N4, F-17, F-21, F-30 and the hidden-title and view-only reports).

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);
vi.mock('../../src/lib/queue', async (orig) => {
  const real = await orig<typeof import('../../src/lib/queue')>();
  return { ...real, loadOpenQueue: async () => (queueOverride ? queueOverride() : real.loadOpenQueue()) };
});

import * as actions from '../../src/actions';
import { saveConfig } from '../../src/lib/config';
import { readStoredRecord } from '../../src/lib/records';
import { packStillMatches, packToStorage } from '../../src/lib/pack';
import { packFingerprint } from '../../src/core/pack';
import { panelHandler } from '../../src/resolvers/panel';
import { validateSubmit } from '../../src/validator/submit';
import { demoSite, intake, issueFor, newDispute } from '../support/demo-site';
import { hidden, httpHooks, invoke, issues, reply, requests, store } from '../support/forge';

let queueOverride: (() => Promise<unknown>) | null = null;
const FEW = ['ORD-10001', 'ORD-10252', 'ORD-10283'];
const ctxOf = (orderId: string) => ({ extension: { issue: { key: issueFor(orderId).key, id: issueFor(orderId).id } } });
const failed = (r: unknown) => JSON.stringify(r).includes('__exhibitaError');
const deny = (...names: string[]) => httpHooks.push((r) => {
  if (!r.path.startsWith('/rest/api/3/mypermissions')) return;
  const wanted = (new URL(r.path, 'https://x').searchParams.get('permissions') ?? '').split(',');
  return reply(200, { permissions: Object.fromEntries(wanted.map((p) => [p, { havePermission: !names.includes(p) }])) });
});
beforeEach(async () => { queueOverride = null; await demoSite(FEW); });

describe('N4 a Mastercard dispute is never described with Visa reason data', () => {
  it('names the network code and carries no Visa key or code', async () => {
    const ctx: any = await actions.getDisputeContext({ issueKey: issueFor('ORD-10283').key });
    expect(ctx.reason.code).toBe('4855');
    expect(ctx.reason.label).toMatch(/Mastercard 4855/);
    expect(JSON.stringify(ctx)).not.toMatch(/visa/i);
  });
  it('still gives a Visa dispute its Visa code', async () => {
    const ctx: any = await actions.getDisputeContext({ issueKey: issueFor('ORD-10001').key });
    expect(ctx.reason.code).toBe('Visa 13.6');
  });
});

describe('F-21 an unsupported network is explained in plain words', () => {
  it('the submit gate does not say "0 of 0 required"', async () => {
    const t = issueFor('ORD-10283');
    const v = await validateSubmit({ issue: { key: t.key, id: t.id } });
    expect(v.result).toBe(false);
    expect(v.errorMessage).not.toMatch(/0 of 0/);
    expect(v.errorMessage).toMatch(/by hand/);
  });
  it('an unmapped reason on a Visa dispute reads the same way', async () => {
    await intake(newDispute('ORD-10039', 'dp_odd', { reasonCode: 'unknown', processorReason: 'something_new' }));
    const t = issueFor('ORD-10039');
    const v = await validateSubmit({ issue: { key: t.key, id: t.id } });
    expect(v.errorMessage).not.toMatch(/0 of 0/);
  });
});

describe('G2, SURF-11, SURF-12: a card network that stops a submission is the reason given, on every surface', () => {
  const NOT_KNOWN = { network: 'unknown', networkReasonCode: null, processorReason: 'product_not_received', reasonCode: 'visa-13.1' } as const;
  const gateSays = async (order: string) => {
    const t = issueFor(order);
    const v = await validateSubmit({ issue: { key: t.key, id: t.id } });
    expect(v.result).toBe(false);
    return v.errorMessage!;
  };
  it('not known, with every item met: no count of what is missing, and the way to put it right', async () => {
    await demoSite([]);
    await intake(newDispute('ORD-10252', 'dp_un', NOT_KNOWN));
    const said = await gateSays('ORD-10252');
    expect(said).not.toMatch(/\d of \d|incomplete|Add:/i);
    expect(said).toMatch(/card network is not known.*Resend the dispute event with the card brand/);
    const rubric: any = await actions.evaluateRubric({ issueKey: issueFor('ORD-10252').key });
    expect(rubric).toMatchObject({ canSubmit: false, changedByChallenge: false, submitNote: said });
  });
  it('not known, with an item missing: the count stays and the network is its own sentence', async () => {
    await demoSite([]);
    await intake(newDispute('ORD-10252', 'dp_un', NOT_KNOWN));
    const key = `record:${issueFor('ORD-10252').id}`;
    const record: any = store.get(key);
    store.set(key, { ...record, evidence: record.evidence.filter((e: any) => e.type !== 'delivery') });
    const said = await gateSays('ORD-10252');
    expect(said).toMatch(/^Evidence incomplete \(2 of 3 required\)\. Add: [^.]+\. The card network is not known either.*Resend the dispute event/);
    expect(said).not.toContain('Card network confirmed');
  });
  it('not covered by a checklist: the gate and the agent say the same', async () => {
    const said = await gateSays('ORD-10283');
    expect(((await actions.evaluateRubric({ issueKey: issueFor('ORD-10283').key })) as any).submitNote).toBe(said);
  });
});

describe('the submit gate with a missing or odd event', () => {
  it.each([[undefined], [null], [{}], [{ issue: {} }], [{ issue: { key: 5 } }]])('%j blocks with the existing message', async (event) => {
    const v = await validateSubmit(event as never);
    expect(v).toEqual({ result: false, errorMessage: 'Exhibita could not identify this work item, so submission is blocked.' });
  });
});

describe('agent tools take any payload', () => {
  it.each([[5], [{}], [['DSP-1']], [true]])('issueKey %j is a normal not-found answer', async (v) => {
    for (const f of [actions.getDisputeContext, actions.evaluateRubric, actions.getCaseAgainst, actions.findRelatedDisputes]) {
      const r: any = await f({ issueKey: v as never });
      expect(r.error).toMatch(/can't find/);
    }
  });
});

describe('F-17 the queue tool never calls a submitted dispute ready', () => {
  it('reports awaitingOutcome and keeps them out of readyToSubmit', async () => {
    queueOverride = async () => [
      { issueKey: 'DSP-1', dueDate: null, amount: 1000, currency: 'USD', recommendation: 'fight', coverage: 'Strong', reasonLabel: 'Item not received', canSubmit: true, submitted: false },
      { issueKey: 'DSP-2', dueDate: null, amount: 900, currency: 'USD', recommendation: 'fight', coverage: 'Strong', reasonLabel: 'Item not received', canSubmit: true, submitted: true },
    ];
    const r: any = await actions.queueSummary({});
    const by = (k: string) => r.disputes.find((d: any) => d.issueKey === k);
    expect(by('DSP-1').readyToSubmit).toBe(true);
    expect(by('DSP-2').readyToSubmit).toBe(false);
    expect(by('DSP-2').awaitingOutcome).toBe(true);
  });
});

describe('collectAgain and buildPack need the permission to work the dispute', () => {
  for (const fn of ['collectAgain', 'buildPack']) {
    it(`${fn} is refused for a user who can only view, with a plain message`, async () => {
      deny('TRANSITION_ISSUES', 'ADD_COMMENTS');
      const r: any = await invoke(panelHandler, fn, {}, ctxOf('ORD-10001'));
      expect(failed(r)).toBe(true);
      expect(JSON.stringify(r)).toMatch(/permission to work disputes/);
    });
    it(`${fn} is allowed for an agent or administrator`, async () => {
      const r = await invoke(panelHandler, fn, {}, ctxOf('ORD-10252'));
      // The fake Confluence has no space for packs, so buildPack may stop there: only a permission refusal is wrong.
      expect(JSON.stringify(r)).not.toMatch(/permission to work disputes/);
    });
  }
  it('getEvaluation tells the page whether the buttons apply', async () => {
    expect(((await invoke(panelHandler, 'getEvaluation', {}, ctxOf('ORD-10001'))) as any).canWork).toBe(true);
    deny('TRANSITION_ISSUES');
    expect(((await invoke(panelHandler, 'getEvaluation', {}, ctxOf('ORD-10001'))) as any).canWork).toBe(false);
  });
  it('A7: the work item decides, not the project on the setup page', async () => {
    const { key } = issueFor('ORD-10001');
    const before = JSON.stringify(store.get(`record:${issueFor('ORD-10001').id}`));
    await saveConfig({ projectKey: 'NEWD' });
    // This person works disputes in NEWD and may only browse DSP, where the dispute is.
    const onlyIn = (place: string) => httpHooks.push((r) => {
      if (!r.path.startsWith('/rest/api/3/mypermissions')) return;
      const q = new URL(r.path, 'https://x').searchParams;
      const where = q.get('issueKey')?.split('-')[0] ?? q.get('projectKey');
      return reply(200, { permissions: Object.fromEntries((q.get('permissions') ?? '').split(',').map((p) => [p, { havePermission: p === 'BROWSE_PROJECTS' || where === place }])) });
    });
    onlyIn('NEWD');
    for (const fn of ['collectAgain', 'buildPack']) {
      const r = await invoke(panelHandler, fn, {}, ctxOf('ORD-10001'));
      expect(failed(r), fn).toBe(true);
      expect(JSON.stringify(r)).toMatch(/permission to work disputes/);
    }
    expect(((await invoke(panelHandler, 'getEvaluation', {}, ctxOf('ORD-10001'))) as any).canWork).toBe(false);
    expect(JSON.stringify(store.get(`record:${issueFor('ORD-10001').id}`))).toBe(before);
    // And the other way round: whoever works the old project keeps working its disputes.
    httpHooks.length = 0;
    onlyIn('DSP');
    expect(((await invoke(panelHandler, 'getEvaluation', {}, ctxOf('ORD-10001'))) as any).canWork).toBe(true);
    for (const fn of ['collectAgain', 'buildPack']) expect(JSON.stringify(await invoke(panelHandler, fn, {}, ctxOf('ORD-10001'))), fn).not.toMatch(/You need permission/);
    expect(key).toBe('DSP-1');
  });
  it('a failed permission check leaves the page showing the buttons and the server still decides', async () => {
    httpHooks.push((r) => (r.path.startsWith('/rest/api/3/mypermissions') ? reply(500, 'down') : undefined));
    expect(((await invoke(panelHandler, 'getEvaluation', {}, ctxOf('ORD-10001'))) as any).canWork).not.toBe(false);
  });
});

describe('SHOWN-4: a check Jira could not make is never "you have no access"', () => {
  const tools = [actions.getDisputeContext, actions.evaluateRubric, actions.getCaseAgainst, actions.findRelatedDisputes, actions.queueSummary, actions.whyWeLoseDisputes];
  const answers = async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const all = Promise.all([
        ...tools.map((tool) => tool({ issueKey: issueFor('ORD-10252').key })),
        ...['getEvaluation', 'collectAgain', 'buildPack', 'stageAnswer'].map((fn) => invoke(panelHandler, fn, {}, ctxOf('ORD-10252'))),
      ]);
      await vi.advanceTimersByTimeAsync(20_000);
      return (await all).map((r) => JSON.stringify(r));
    } finally {
      vi.useRealTimers();
    }
  };
  const userGets = (make: () => ReturnType<typeof reply>) => httpHooks.push((r) => (r.as === 'user' && r.product === 'jira' ? make() : undefined));

  it.each([
    ['429', () => reply(429, 'slow down')],
    ['503', () => reply(503, 'down')],
    ['a tenant under maintenance', () => reply(403, 'Tenant is restricted')],
    ['no answer at all', () => { throw new Error('socket hang up'); }],
  ])('%s: every tool and panel call says to try again, and nothing is shown or done', async (_what, make) => {
    userGets(make);
    const before = JSON.stringify([...store.entries()]);
    for (const said of await answers()) {
      expect(said).toMatch(/(error|__exhibitaError)":"[^"]*[Tt]ry again/);
      expect(said).not.toMatch(/access|cannot see|can't find/);
      expect(said).not.toContain('ORD-10252');
    }
    expect(JSON.stringify([...store.entries()])).toBe(before);
    expect(requests.filter((r) => r.as === 'user' && r.method !== 'GET')).toEqual([]);
  });

  it.each([401, 403, 404])('%i is still an answer: they cannot see it', async (status) => {
    userGets(() => reply(status, 'no'));
    for (const said of await answers()) expect(said).toMatch(/you don't have access|You don't have access|You cannot see/);
  });
});

describe('hidden titles never reach the panel, notes or labels', () => {
  const title = 'Refund worker marked refunds as sent without sending them';
  it('are replaced in sources, why, findings and notes but the key stays', async () => {
    hidden.add('INC-1');
    const out = JSON.stringify(await invoke(panelHandler, 'getEvaluation', {}, ctxOf('ORD-10001')));
    expect(out).not.toContain(title);
    expect(out).toContain('INC-1');
  });
  it('stays visible to a user who can see the incident, and the stored record is unchanged', async () => {
    const out = JSON.stringify(await invoke(panelHandler, 'getEvaluation', {}, ctxOf('ORD-10001')));
    expect(out).toContain(title);
    hidden.add('INC-1');
    await invoke(panelHandler, 'getEvaluation', {}, ctxOf('ORD-10001'));
    expect(JSON.stringify(await readStoredRecord(issueFor('ORD-10001').id))).toContain(title);
  });
  it('a title inside a sentence in different case is still hidden', async () => {
    hidden.add('INC-1');
    issues.get('INC-1')!.summary = title;
    const r: any = await actions.evaluateRubric({ issueKey: issueFor('ORD-10001').key });
    expect(JSON.stringify(r).toLowerCase()).not.toContain(title.toLowerCase());
  });
  it('a failed visibility check fails closed', async () => {
    httpHooks.push((r) => (r.path.includes('bulkfetch') ? reply(500, 'down') : undefined));
    const out = JSON.stringify(await actions.getDisputeContext({ issueKey: issueFor('ORD-10001').key }));
    expect(out).not.toContain(title);
  });
  it('a title the user can see costs no extra call beyond one visibility check', async () => {
    let n = 0;
    httpHooks.push((r) => { if (r.path.includes('bulkfetch')) n++; });
    await actions.evaluateRubric({ issueKey: issueFor('ORD-10001').key });
    expect(n).toBeLessThanOrEqual(1);
  });
});

describe('the defense pack', () => {
  const pack: any = { summary: 's', requirements: [], notes: [], fingerprint: 'f', builtAt: 't', issueKey: 'DSP-1', exhibits: [] };
  const ex = (url: string | null) => ({ number: 1, title: 'T', statement: 'S', quote: null, label: 'Record', source: 'SUP-1', url, date: 'd' });
  it.each([['javascript:alert(1)'], ['data:text/html,x'], ['http://example.com/a'], ['//example.com']])('does not link %s', (url) => {
    expect(packToStorage({ ...pack, exhibits: [ex(url)] })).not.toContain('<a ');
  });
  it('links an https address', () => {
    expect(packToStorage({ ...pack, exhibits: [ex('https://example.atlassian.net/browse/SUP-1')] })).toContain('<a href="https://example.atlassian.net/browse/SUP-1">');
  });
  it('is reported out of date when the dispute itself changes, not only the evidence', async () => {
    const r = (await readStoredRecord(issueFor('ORD-10001').id))!;
    const p: any = { fingerprint: packFingerprint(r.dispute, r.evidence) };
    expect(packStillMatches(p, r)).toBe(true);
    expect(packStillMatches(p, { ...r, dispute: { ...r.dispute, amount: (r.dispute.amount + 1) as never } })).toBe(false);
  });
});
