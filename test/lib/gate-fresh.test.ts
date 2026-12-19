// What the submit gate rests on (EV-7, EV-8, EV-9, UPG-2, A3), the copy of the record on the work item
// (A2, UPG-5), the card network every surface reads (UPG-6) and a customer with very many charges (SCALE-8).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => {
  const m = await import('../support/forge');
  return { ...m.apiModule, privacy: { reportPersonalData: async () => [] } };
});
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { kvs } from '@forge/kvs';
import * as actions from '../../src/actions';
import { normalizeDisputeEvent } from '../../src/core/intake/normalize';
import type { DisputeRecord } from '../../src/core/record';
import { REFUNDS } from '../../src/core/sources/codec';
import type { Dispute } from '../../src/core/types';
import { processIntake } from '../../src/intake/consumer';
import { collectAndSave } from '../../src/lib/collect';
import { evaluateIssue } from '../../src/lib/evaluate-issue';
import { reportAccounts } from '../../src/lib/privacy';
import { loadOpenQueue } from '../../src/lib/queue';
import { readStoredRecord, replaceOlderCopies } from '../../src/lib/records';
import { insertRows } from '../../src/lib/store';
import { saveTicketRecord } from '../../src/lib/ticket-records';
import { panelHandler } from '../../src/resolvers/panel';
import { systemicHandler } from '../../src/resolvers/systemic';
import { validateSubmit } from '../../src/validator/submit';
import { demoSite, intake, issueFor, newDispute, world } from '../support/demo-site';
import { addIssue, gate, httpHooks, invoke, issues, kvHooks, reply, requests, runSql, sqlHooks, store, type FakeIssue } from '../support/forge';

const FIGHT = 'ORD-10252'; // Item not received, every item met
const TWICE = 'ORD-10271'; // Charged twice, every item met
const portal = { accountId: 'portal-customer', accountType: 'customer' };
const gateFor = (i: FakeIssue) => validateSubmit({ issue: { key: i.key, id: i.id } });
const submit = (orderId: string) => gateFor(issueFor(orderId));
const collect = async (orderId: string) => collectAndSave(issueFor(orderId), (await readStoredRecord(issueFor(orderId).id))!, 'DSP');
const rawRecord = (i: FakeIssue) => store.get(`record:${i.id}`) as Record<string, unknown> & DisputeRecord;
const panel = (i: FakeIssue, fn = 'getEvaluation') => invoke(panelHandler, fn, {}, { extension: { issue: { key: i.key, id: i.id } } }) as Promise<any>;
const view = () => invoke(systemicHandler, 'getView') as Promise<any>;

/** Leave a record and its copy as the version before this one did: no rules version, and the whole record on the work item. */
function asEarlierVersion(i: FakeIssue, change: (r: any) => void = () => {}): void {
  const r = structuredClone(rawRecord(i)) as any;
  delete r.collectedWith;
  change(r);
  store.set(`record:${i.id}`, r);
  i.properties.exhibita = structuredClone(r);
}

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); });

describe('EV-8: the gate looks at the sources again', () => {
  beforeEach(async () => {
    await demoSite([FIGHT]);
    expect(await submit(FIGHT)).toEqual({ result: true });
  });
  const deny = () => addIssue('SUP', { summary: `Order ${FIGHT}`, description: 'I never received the package.', reporter: portal });

  it('blocks when the customer wrote in after the evidence was collected, until it is collected again', async () => {
    const ticket = deny();
    const blocked = await submit(FIGHT);
    expect(blocked.result).toBe(false);
    expect(blocked.errorMessage).toMatch(/changed since the evidence was collected.*Collect evidence again/);
    issues.delete(ticket.key);
    expect(await submit(FIGHT)).toEqual({ result: true });
  });

  it('blocks when a refund was approved after the evidence was collected', async () => {
    const c = world.charges.find((x) => x.orderId === FIGHT)!;
    await insertRows(REFUNDS, [{ ...world.refunds[0]!, id: 'REF-new', orderId: FIGHT, chargeId: c.id, amount: c.amount, currency: c.currency, status: 'approved', requestedAt: '2026-12-18T02:00:00.000Z', completedAt: null, ticketKey: null } as never]);
    expect((await submit(FIGHT)).errorMessage).toMatch(/Collect evidence again/);
  });

  it('blocks when the processor has refunded the charge since', async () => {
    runSql('UPDATE charges SET amount_refunded = amount WHERE order_id = ?', FIGHT);
    expect((await submit(FIGHT)).result).toBe(false);
  });

  it('writes nothing: not the record, not the work item, not the progress of a run', async () => {
    deny();
    const before = structuredClone([...store]);
    const written: string[] = [];
    kvHooks.push((op, key) => { if (op !== 'get') written.push(`${op} ${key}`); });
    sqlHooks.push((text) => { if (!/^\s*SELECT/i.test(text)) written.push(text); });
    requests.length = 0;
    await submit(FIGHT);
    expect(written).toEqual([]);
    expect([...store]).toEqual(before);
    expect(requests.filter((r) => r.method !== 'GET' && !/\/(search\/jql|bulkfetch)$/.test(r.path))).toEqual([]);
  });

  it.each([
    ['the tickets', () => httpHooks.push((r) => (JSON.stringify(r.body ?? '').includes('text ~') ? reply(500, {}) : undefined))],
    ['the policies', () => httpHooks.push((r) => (r.product === 'confluence' ? reply(503, {}) : undefined))],
    ['the refunds', () => sqlHooks.push((text) => { if (/FROM refunds/.test(text)) throw new Error('sql is down'); })],
  ])('fails closed when %s cannot be read', async (_what, breakIt) => {
    breakIt();
    const v = await submit(FIGHT);
    expect(v.result).toBe(false);
    expect(v.errorMessage).toMatch(/could not check the evidence/);
  });

  it('answers before Forge would stop it when a source does not answer', async () => {
    const g = gate();
    httpHooks.push(async (r) => { if (r.product === 'confluence') await g.hold(); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const asked = submit(FIGHT);
    await g.arrived;
    await vi.advanceTimersByTimeAsync(24_000);
    const v = await asked;
    expect(v.result).toBe(false);
    expect(v.errorMessage).toMatch(/took too long/);
    g.open();
  });

  it('reads the sources side by side, so one slow source does not hold back the rest', async () => {
    const g = gate();
    const asked: string[] = [];
    sqlHooks.push((text) => { for (const t of ['refunds', 'charges']) if (text.includes(`FROM ${t}`)) asked.push(t); });
    httpHooks.push(async (r) => { if (JSON.stringify(r.body ?? '').includes('text ~')) await g.hold(); });
    const waiting = submit(FIGHT);
    await g.arrived;
    await vi.waitFor(() => { expect(asked).toContain('refunds'); expect(asked).toContain('charges'); });
    g.open();
    expect(await waiting).toEqual({ result: true });
  });
});

describe('EV-9, UPG-2: evidence collected under earlier rules', () => {
  it('cannot be submitted, and one new collection puts it right', async () => {
    await demoSite([FIGHT]);
    const i = issueFor(FIGHT);
    asEarlierVersion(i);
    const v = await gateFor(i);
    expect(v.result).toBe(false);
    expect(v.errorMessage).toMatch(/earlier version of Exhibita.*Collect evidence again/);
    const shown = await panel(i);
    // Only submitting is taken away: the answer stands and the evidence still counts as read.
    expect(shown.verdict).toMatchObject({ recommendation: 'fight', canSubmit: false, incomplete: false, outdated: true });
    expect(shown.copyChanged).toBe(false);
    const built = await panel(i, 'buildPack');
    expect(built.result).toMatchObject({ ok: false, reason: expect.stringMatching(/earlier version of Exhibita/) });
    const told = await actions.evaluateRubric({ issueKey: i.key }) as any;
    expect(JSON.stringify(told)).toMatch(/earlier version of Exhibita/);
    await panel(i, 'collectAgain');
    expect((await panel(i)).verdict).toMatchObject({ canSubmit: true, outdated: false });
    expect(await gateFor(i)).toEqual({ result: true });
  });

  it('a charge refunded before the earlier version read it no longer passes the gate', async () => {
    await demoSite([FIGHT]);
    const i = issueFor(FIGHT);
    runSql('UPDATE charges SET amount_refunded = amount WHERE order_id = ?', FIGHT);
    await collect(FIGHT);
    asEarlierVersion(i, (r) => { r.evidence = r.evidence.filter((e: any) => e.state !== 'credited-unmatched'); });
    expect((await evaluateIssue(i.key, i.id)).verdict!.recommendation).toBe('fight');
    expect((await gateFor(i)).result).toBe(false);
  });

  it('every upgraded demo dispute keeps its answer, its cluster and bulk accept', async () => {
    await demoSite();
    const before = (await view()).clusters;
    const disputes = [...issues.values()].filter((i) => i.key.startsWith('DSP-'));
    for (const i of disputes) asEarlierVersion(i);
    const after = (await view()).clusters;
    expect(after).toEqual(before);
    expect(after[0].plan.accept).toHaveLength(38);
    const queue = await loadOpenQueue();
    const count = (r: string) => queue.filter((q) => q.recommendation === r).length;
    expect([count('accept'), count('fight'), count('investigate')]).toEqual([40, 12, 11]);
    expect(queue.filter((q) => q.canSubmit)).toEqual([]);
  });

  it('a run that overtook an older one leaves its rules version behind too', async () => {
    await demoSite([FIGHT]);
    const i = issueFor(FIGHT);
    asEarlierVersion(i);
    const g = gate();
    let held = false;
    // The older run's last save lands after the newer run has finished.
    kvHooks.push(async (op, key, value) => {
      if (!held && op === 'set' && key === `record:${i.id}` && (value as DisputeRecord).evidence.length > 0 && (value as DisputeRecord).collectedAt === null) { held = true; await g.hold(); }
    });
    const older = collect(FIGHT);
    await g.arrived;
    await collect(FIGHT);
    g.open();
    await older;
    expect(await gateFor(i)).toEqual({ result: true });
  });
});

describe('A3: what the gate says never carries a title', () => {
  it('names the linked incident by its key only', async () => {
    await demoSite(['ORD-10001']);
    const v = await submit('ORD-10001');
    const titles = [...issues.values()].filter((i) => /^(INC|DEP)-/.test(i.key)).map((i) => i.summary);
    expect(v.result).toBe(false);
    expect(v.errorMessage).toContain('INC-1 is explicitly linked');
    expect(titles.filter((t) => v.errorMessage!.includes(t))).toEqual([]);
    expect(v.errorMessage).toMatch(/See the Exhibita panel\.$/);
  });

  it.each(['Refund service', 'INC-1', 'The refund (sent) INC-1'])('keeps its own words when an incident is called "%s"', async (title) => {
    await demoSite(['ORD-10001']);
    const before = (await submit('ORD-10001')).errorMessage;
    issues.get('INC-1')!.summary = title;
    await collect('ORD-10001');
    expect(JSON.stringify(rawRecord(issueFor('ORD-10001')).evidence)).toContain(`"title":"${title}"`);
    expect((await submit('ORD-10001')).errorMessage).toBe(before);
  });

  it('names the missing item in full when an incident is called "Duplicate charges"', async () => {
    await demoSite([TWICE]);
    issues.get('INC-3')!.summary = 'Duplicate charges';
    addIssue('SUP', { summary: `Question about ${TWICE}`, description: 'See the incident.', reporter: portal, causedBy: ['INC-3'] });
    await collect(TWICE);
    expect((await submit(TWICE)).errorMessage).toMatch(/Add: No linked incident caused duplicate charges$/);
  });
});

describe('A2, UPG-5: the copy on the work item', () => {
  const TITLE = 'Refund worker marked refunds as sent without sending them';
  const big = async (pad: number) => {
    await demoSite([]);
    await processIntake({ body: { dispute: newDispute('ORD-10039'), raw: { pad: 'x'.repeat(pad) } } } as never);
    return issueFor('ORD-10039');
  };

  it('holds the dispute id and customer for searches, and no evidence, title or payload', async () => {
    await demoSite(['ORD-10001']);
    const i = issueFor('ORD-10001');
    const copy = i.properties.exhibita as any;
    expect(JSON.stringify(rawRecord(i))).toContain(TITLE);
    expect(JSON.stringify(copy)).not.toContain(TITLE);
    expect(copy).toEqual({ schemaVersion: 1, dispute: { externalId: rawRecord(i).dispute.externalId, customer: rawRecord(i).dispute.customer }, evidence: [], raw: null, collectedAt: rawRecord(i).collectedAt, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await panel(i)).copyChanged).toBe(false);
  });

  it.each([
    ['evidence added', (c: any) => { c.evidence = [{ id: 'x', type: 'delivery', state: 'delivered' }]; }],
    ['another customer', (c: any) => { c.dispute.customer = 'cus_other'; }],
    ['another hash', (c: any) => { c.sha256 = '0'.repeat(64); }],
  ])('still shows an edit: %s', async (_what, edit) => {
    await demoSite(['ORD-10001']);
    const i = issueFor('ORD-10001');
    edit(i.properties.exhibita);
    expect((await panel(i)).copyChanged).toBe(true);
  });

  it.each([10, 27_500])('a whole record left by an earlier version counts as matching, with %i characters of padding, and goes at the next save', async (pad) => {
    const i = await big(pad);
    asEarlierVersion(i);
    const chars = JSON.stringify(i.properties.exhibita).length;
    expect(chars).toBeLessThan(32_768);
    if (pad > 10) expect(chars).toBeGreaterThan(30_000);
    expect((await panel(i)).copyChanged).toBe(false);
    await panel(i, 'collectAgain');
    expect(JSON.stringify(i.properties.exhibita)).not.toContain('xxxx');
    expect((await panel(i)).copyChanged).toBe(false);
  });

  it('the smaller copy an earlier version left of a large record counts too, but not on a small one', async () => {
    const i = await big(40_000);
    asEarlierVersion(i);
    (i.properties.exhibita as any).raw = null;
    expect((await panel(i)).copyChanged).toBe(false);
    const small = await big(10);
    asEarlierVersion(small);
    (small.properties.exhibita as any).evidence = [];
    expect((await panel(small)).copyChanged).toBe(true);
  });

  it('the weekly job replaces the old copies once, still reports an edited one, and then stops looking', async () => {
    await demoSite(['ORD-10001', 'ORD-10002', FIGHT]);
    const [a, b, edited] = ['ORD-10001', 'ORD-10002', FIGHT].map(issueFor) as [FakeIssue, FakeIssue, FakeIssue];
    for (const i of [a, b, edited]) asEarlierVersion(i);
    (edited.properties.exhibita as any).evidence = [];
    const records = [a, b, edited].map((i) => structuredClone(rawRecord(i)));
    // One write fails: the job carries on, and the next run finishes it.
    let failed = false;
    httpHooks.push((r) => { if (!failed && r.method === 'PUT' && r.path.includes('/properties/exhibita')) { failed = true; return reply(500, {}); } return undefined; });
    await reportAccounts();
    expect([a, b].filter((i) => JSON.stringify(i.properties.exhibita).includes(TITLE))).toHaveLength(1);
    await reportAccounts();
    for (const i of [a, b]) {
      expect(JSON.stringify(i.properties.exhibita)).not.toContain(TITLE);
      expect((await panel(i)).copyChanged).toBe(false);
    }
    expect(edited.properties.exhibita).toMatchObject({ evidence: [], raw: null, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await panel(edited)).copyChanged).toBe(true);
    expect([a, b, edited].map(rawRecord)).toEqual(records);
    requests.length = 0;
    await reportAccounts();
    expect(requests.filter((r) => r.path.includes('/properties/'))).toEqual([]);
  });

  it.each([
    ['left by a write that failed', (c: any) => { c.collectedAt = null; }],
    ['somebody edited', (c: any) => { c.evidence[0].state = 'edited'; }],
    ['that no longer reads as a record', (c: any) => { c.schemaVersion = 'x'; }],
  ])('the weekly job takes the titles out of an old copy %s, and the panel still says it differs', async (_what, change) => {
    await demoSite(['ORD-10001']);
    const i = issueFor('ORD-10001');
    asEarlierVersion(i);
    change(i.properties.exhibita);
    const record = structuredClone(rawRecord(i));
    expect(JSON.stringify(i.properties.exhibita)).toContain(TITLE);
    await reportAccounts();
    expect(JSON.stringify(i.properties.exhibita)).not.toContain(TITLE);
    // Searches go by the two ids, so those come from the stored record.
    expect(i.properties.exhibita).toMatchObject({ dispute: { externalId: record.dispute.externalId, customer: record.dispute.customer }, evidence: [], raw: null });
    expect(rawRecord(i)).toEqual(record);
    expect((await panel(i)).copyChanged).toBe(true);
    await panel(i, 'collectAgain');
    expect((await panel(i)).copyChanged).toBe(false);
  });

  it('the weekly job goes on where the last run stopped, and starts again when that place is gone', async () => {
    await demoSite(world.orders.slice(0, 23).map((o) => o.id));
    const all = [...issues.values()].filter((i) => i.key.startsWith('DSP-'));
    expect(all.length).toBeGreaterThan(20);
    for (const i of all) asEarlierVersion(i);
    const old = () => all.filter((i) => !('sha256' in (i.properties.exhibita as object))).length;
    // No time at all still does one page, and a run never repeats the pages before it.
    const first = await replaceOlderCopies(0);
    expect(first).toBeGreaterThan(0);
    expect(old()).toBe(all.length - first);
    expect(await replaceOlderCopies(0)).toBe(first);
    vi.spyOn(kvs, 'query').mockImplementationOnce(() => { throw new Error('the cursor is no longer valid'); });
    await expect(replaceOlderCopies(0)).rejects.toThrow();
    for (let run = 0; run < 5; run++) await replaceOlderCopies(0);
    expect(old()).toBe(0);
  });

  it('the weekly job never leaves an older copy over a save made meanwhile', async () => {
    await demoSite(['ORD-10001']);
    const i = issueFor('ORD-10001');
    asEarlierVersion(i);
    const g = gate();
    let held = false;
    httpHooks.push(async (r) => { if (!held && r.method === 'PUT' && r.path.includes('/properties/exhibita')) { held = true; await g.hold(); } });
    const job = reportAccounts();
    await g.arrived;
    await collect('ORD-10001');
    g.open();
    await job;
    expect((await panel(i)).copyChanged).toBe(false);
  });
});

describe('UPG-6: a brand the earlier version did not know', () => {
  const ACCEPTED = 'ORD-10001';
  beforeEach(async () => {
    await demoSite([]);
    for (const [orderId, brand] of [[ACCEPTED, 'jcb'], [FIGHT, 'jcb'], ['ORD-10002', null]] as const) {
      const payload = structuredClone(world.disputes.find((d) => JSON.stringify(d.payload).includes(`"${orderId}"`))!.payload) as any;
      const n = normalizeDisputeEvent(payload);
      if (!n.ok) throw new Error(n.error);
      const card = payload.data.object.payment_method_details?.card;
      if (brand) { card.brand = brand; delete card.network_reason_code; } else delete payload.data.object.payment_method_details;
      const dispute: Dispute = { ...n.dispute, network: 'unknown', networkReasonCode: null };
      await processIntake({ body: { dispute, raw: payload } } as never);
      // Intake reads the stored record back, so put the network as the earlier version stored it.
      asEarlierVersion(issueFor(orderId), (r) => { r.dispute.network = 'unknown'; });
    }
  });

  it('is named on every surface without a new collection, and never offered for bulk accept', async () => {
    const i = issueFor(ACCEPTED);
    const shown = await panel(i);
    expect(shown.dispute.network).toBe('jcb');
    expect(shown.copyChanged).toBe(false);
    expect(shown.verdict).toMatchObject({ recommendation: 'investigate', why: expect.stringContaining('JCB') });
    expect((await submit(ACCEPTED)).errorMessage).toContain('JCB');
    expect((await actions.getDisputeContext({ issueKey: i.key }) as any).dispute.network).toBe('jcb');
    expect((await loadOpenQueue()).find((q) => q.issueKey === i.key)!.reasonLabel).toMatch(/JCB/);
    const offered = (await view()).clusters.flatMap((c: any) => c.plan.accept.map((a: any) => a.issueKey));
    expect(offered).not.toContain(i.key);
    // Nothing names the third one's network, so it stays unknown and is judged as before.
    expect((await panel(issueFor('ORD-10002'))).dispute.network).toBe('unknown');
  });

  it('is stored once the evidence is collected again', async () => {
    const i = issueFor(FIGHT);
    await panel(i, 'collectAgain');
    expect(rawRecord(i).dispute.network).toBe('jcb');
    expect((await panel(i)).copyChanged).toBe(false);
  });
});

describe('EV-7: an incident linked only through a ticket', () => {
  const incidentOf = async () => (await collect(TWICE)).evidence.filter((e) => e.type === 'incident');
  beforeEach(async () => {
    await demoSite([TWICE]);
    expect(await submit(TWICE)).toEqual({ result: true });
  });
  const recordAs = (ticket: FakeIssue, orderId: string | null) =>
    saveTicketRecord({ issueId: ticket.id, customerId: world.orders.find((x) => x.id === TWICE)!.customerId, orderId, refundId: null, messages: [{ commentId: null, author: 'customer', at: '2026-12-01T00:00:00.000Z' }] });

  it.each([
    ['found by the order it names', async () => { addIssue('SUP', { summary: `Question about ${TWICE}`, description: 'See the incident.', reporter: portal, causedBy: ['INC-3'] }); }],
    ['recorded for the order', async () => { await recordAs(addIssue('SUP', { summary: 'A question', description: 'See the incident.', reporter: portal, causedBy: ['INC-3'] }), TWICE); }],
    ['recorded for no order, but naming it', async () => { await recordAs(addIssue('SUP', { summary: `About ${TWICE}`, description: 'See the incident.', reporter: portal, causedBy: ['INC-3'] }), null); }],
  ])('on a ticket %s goes to a person, and concedes nothing', async (_how, open) => {
    await open();
    const found = await incidentOf();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ state: 'linked-through-ticket', source: { kind: 'jira', key: 'INC-3' } });
    expect(found[0]!.note).not.toMatch(/No incident is linked|not linked to this order/);
    expect(found[0]!.meta?.linkedDeploy).toBeUndefined();
    const { verdict, challenge } = await evaluateIssue(issueFor(TWICE).key, issueFor(TWICE).id);
    expect(verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false });
    expect(challenge!.findings.filter((f) => f.severity === 'decisive')).toEqual([]);
    expect((await submit(TWICE)).result).toBe(false);
    expect((await view()).clusters.flatMap((c: any) => c.cluster.disputes)).toEqual([]);
  });

  it('an incident Exhibita has no record of is listed by its key', async () => {
    const other = addIssue('INC', { summary: 'Payments team incident' });
    addIssue('SUP', { summary: `Question about ${TWICE}`, description: 'See the incident.', reporter: portal, causedBy: [other.key] });
    const found = await incidentOf();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ state: 'linked-through-ticket', source: { key: other.key } });
    expect(found[0]!.source.title).toBeUndefined();
    expect(found[0]!.meta?.windowStart).toBeUndefined();
    expect(Number.isNaN(Date.parse(found[0]!.at))).toBe(false);
  });

  it('a ticket about another order changes nothing', async () => {
    await recordAs(addIssue('SUP', { summary: 'A question', description: 'See the incident.', reporter: portal, causedBy: ['INC-3'] }), 'ORD-10001');
    expect((await incidentOf()).map((e) => e.state)).toEqual(['none']);
    expect(await submit(TWICE)).toEqual({ result: true });
  });
});

describe('SCALE-8: a customer with very many charges of one amount', () => {
  it.each([[900, 20 * 60_000], [700, 50]])('%i charges, one every %i ms, still collect', async (n, apart) => {
    await demoSite([]);
    const o = world.orders[0]!.id;
    const d = newDispute(o, 'dp_many', { reasonCode: 'visa-12.6.1', processorReason: 'duplicate', networkReasonCode: '12.6.1' });
    await intake(d, false);
    const ch = runSql('SELECT * FROM charges WHERE id = ?', d.chargeId)[0]!;
    for (let i = 0; i < n; i++) {
      const at = new Date(Date.parse(`${String(ch.charged_at).replace(' ', 'T')}Z`) + (i - n / 2) * apart);
      const row: Record<string, unknown> = { ...ch, id: `ch_many_${i}`, order_id: `ORD-M${i}`, charged_at: at.toISOString().slice(0, 23).replace('T', ' ') };
      runSql(`INSERT INTO charges (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`, ...Object.values(row));
    }
    const { collectedAt, evidence } = await collect(o);
    expect(collectedAt).not.toBeNull();
    const pairs = evidence.filter((e) => e.type === 'order-pair');
    expect(pairs.length).toBeLessThanOrEqual(20);
    expect(pairs.map((e) => e.state)).toContain('possible-duplicate');
    expect(pairs.some((e) => /\d+ more charges/.test(e.note ?? ''))).toBe(true);
  });
});
