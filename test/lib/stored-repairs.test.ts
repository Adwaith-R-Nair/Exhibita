// Records stored by an earlier version, or before something about the dispute was known, are put right where they
// are read, collected or delivered again, so that every surface agrees and nobody has to delete a work item.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { heldRefundNote } from '../../src/core/cluster/plan';
import { normalizeDisputeEvent } from '../../src/core/intake/normalize';
import type { DisputeRecord } from '../../src/core/record';
import type { Dispute, Evaluation } from '../../src/core/types';
import type { Verdict } from '../../src/core/verdict';
import { processIntake } from '../../src/intake/consumer';
import { collectAndSave } from '../../src/lib/collect';
import { readStoredRecord, readStoredRecords } from '../../src/lib/records';
import { panelHandler } from '../../src/resolvers/panel';
import { systemicHandler } from '../../src/resolvers/systemic';
import { validateSubmit } from '../../src/validator/submit';
import { demoSite, intake, issueFor, newDispute, world } from '../support/demo-site';
import { gate, httpHooks, invoke, issues, kvHooks, reply, runSql, sqlHooks, store, type FakeIssue } from '../support/forge';

const ORDER = 'ORD-10039';
const FEW = ['ORD-10001', 'ORD-10002', 'ORD-10003'];
interface Retry { retryOptions: { retryAfter: number; retryData?: unknown } }
interface PanelView { state: string; copyChanged: boolean; dispute: Dispute; evidence: { type: string; state: string }[]; evaluation: Evaluation; verdict: Verdict }

const deliver = (dispute: Dispute, raw: unknown = {}, retry?: Retry) =>
  processIntake({ body: { dispute, raw }, ...(retry ? { retryContext: { retryCount: 1, retryReason: 'FUNCTION_RETRY_REQUEST', retryData: retry.retryOptions.retryData } } : {}) } as never) as Promise<Retry | undefined>;
const panel = async (fn: string, i: FakeIssue) => {
  const shown = (await invoke(panelHandler, fn, {}, { extension: { issue: { key: i.key, id: i.id } } })) as unknown as PanelView;
  if (shown.state !== 'ready') throw new Error(JSON.stringify(shown));
  return shown;
};
const rowOf = (id: string) => runSql('SELECT issue_key, order_id, charge_order_id FROM disputes WHERE external_id = ?', id)[0]!;
const issueOf = (id: string) => issues.get(String(rowOf(id).issue_key))!;
const recordOf = (i: FakeIssue) => store.get(`record:${i.id}`) as DisputeRecord;
const notesOn = (i: FakeIssue, orderId = ORDER, incidentKey = 'INC-1') => i.comments.filter((c) => JSON.stringify(c.body).includes(heldRefundNote(orderId, incidentKey))).length;
const queueRow = (d: Dispute, status: string) =>
  runSql("INSERT INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, tracking_key, queued_at, queued_by) VALUES ('INC-1', ?, ?, ?, ?, ?, 'SUP-1', '2026-12-18 00:00:00', 'admin')", ORDER, d.customer ?? 'x', d.amount, d.currency, status);
const queueStatus = () => runSql('SELECT status FROM refund_queue WHERE order_id = ?', ORDER)[0]!.status;

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });

describe('UPG-1: a refund replaced by a proactive one, as the released version worded it', () => {
  it('reads the same on every surface before and after collecting again, and the work item still matches', async () => {
    await demoSite(FEW);
    const cluster = async () => ((await invoke(systemicHandler, 'getView')) as { clusters: { cluster: { incidentKey: string }; tokens: { refunds: string }; plan: { accept: { issueKey: string }[] } }[] }).clusters.find((c) => c.cluster.incidentKey === 'INC-1')!;
    await invoke(systemicHandler, 'queueRefunds', { incidentKey: 'INC-1', token: (await cluster()).tokens.refunds });
    await intake(newDispute(ORDER));
    const i = issueFor(ORDER);
    const old = structuredClone(recordOf(i));
    delete old.collectedWith;
    const refund = old.evidence.find((e) => e.state === 'voided-replaced-by-proactive-refund')!;
    refund.state = 'voided-settled-by-dispute';
    refund.note = refund.note!.replace('Cancelled: ', 'Declined: ');
    delete refund.meta!.currency;
    delete refund.meta!.chargeId;
    store.set(`record:${i.id}`, old);
    i.properties.exhibita = structuredClone(old); // the released version put the whole record there

    const shown = await panel('getEvaluation', i);
    expect(shown.verdict.recommendation).toBe('accept');
    expect(shown.copyChanged).toBe(false);
    expect(shown.evidence.map((e) => e.state)).toContain('voided-replaced-by-proactive-refund');
    expect((await cluster()).plan.accept.map((a) => a.issueKey)).toContain(i.key);
    expect((await readStoredRecords([i.id])).get(i.id)).toEqual(await readStoredRecord(i.id));
    expect((await panel('collectAgain', i)).verdict.recommendation).toBe('accept');
  });
});

describe('UPG-2 and MEET-2: a dispute stored with no order although its charge names one', () => {
  const ID = 'dp_late';
  const bare = () => newDispute(ORDER, ID, { orderId: null, customer: null });
  const shape = (p: PanelView) => [p.dispute.orderId, p.evidence.length, p.verdict.recommendation];
  let fresh: ReturnType<typeof shape>;
  /** As the earlier version left it: no order on the record or in the ledger, and a collection that read nothing but finished. */
  const storedWithout = async () => {
    await deliver(bare());
    const i = issueOf(ID);
    fresh = shape(await panel('getEvaluation', i));
    store.set(`record:${i.id}`, { schemaVersion: 1, dispute: bare(), evidence: [], raw: {}, collectedAt: '2026-12-12T00:00:00.000Z' });
    runSql('UPDATE disputes SET order_id = NULL WHERE external_id = ?', ID);
    return i;
  };
  beforeEach(() => demoSite([]));

  it('collecting again finds the order, and the record, the ledger and the queued refund all see it', async () => {
    const i = await storedWithout();
    expect(fresh[0]).toBe(ORDER);
    expect(fresh[1]).toBeGreaterThan(0);
    queueRow(bare(), 'queued');
    expect(shape(await panel('collectAgain', i))).toEqual(fresh);
    expect(recordOf(i).dispute.orderId).toBe(ORDER);
    expect(rowOf(ID).order_id).toBe(ORDER);
    expect(queueStatus()).toBe('held');
    expect(notesOn(i)).toBe(1);
  });

  it('a delivery of the same event repairs the complete record by itself', async () => {
    const i = await storedWithout();
    expect(await deliver(bare())).toBeUndefined();
    expect(shape(await panel('getEvaluation', i))).toEqual(fresh);
    expect(rowOf(ID).order_id).toBe(ORDER);
  });

  it('a delivery leaves the record of a finished or submitted dispute as it was decided', async () => {
    const i = await storedWithout();
    for (const status of ['Submitted', 'Accepted']) {
      i.status = status;
      const before = structuredClone(recordOf(i));
      expect(await deliver(bare())).toBeUndefined();
      expect(recordOf(i)).toEqual(before);
    }
  });

  it.each([
    ['the charge', /FROM charges WHERE id IN/],
    ['the ledger', /UPDATE disputes SET order_id/],
    ['the refund queue', /FROM refund_queue WHERE order_id/],
  ])('a failure at %s fails the collection, and the next one does all of it', async (_what, text) => {
    const i = await storedWithout();
    queueRow(bare(), 'queued');
    let down = true;
    sqlHooks.push((t) => { if (down && text.test(t)) throw new Error('sql is down'); });
    await expect(collectAndSave(i, (await readStoredRecord(i.id))!, 'DSP')).rejects.toThrow('sql is down');
    expect(recordOf(i).collectedAt).toBeNull();
    down = false;
    expect(shape(await panel('collectAgain', i))).toEqual(fresh);
    expect(rowOf(ID).order_id).toBe(ORDER);
    expect(queueStatus()).toBe('held');
    expect(notesOn(i)).toBe(1);
  });

  it('a refund is not held again for a dispute that was won', async () => {
    const i = await storedWithout();
    queueRow(bare(), 'queued');
    i.status = 'Won';
    await panel('collectAgain', i);
    expect(queueStatus()).toBe('queued');
  });

  it('an order the dispute names is never replaced by the one its charge is for', async () => {
    const d = newDispute(ORDER, ID, { orderId: 'ORD-10252' });
    await deliver(d);
    await panel('collectAgain', issueOf(ID));
    expect(recordOf(issueOf(ID)).dispute.orderId).toBe('ORD-10252');
    expect(rowOf(ID)).toMatchObject({ order_id: 'ORD-10252', charge_order_id: ORDER });
  });

  it('an older run that stops puts back the order as well as the evidence of the run that overtook it', async () => {
    const i = await storedWithout();
    const stale = (await readStoredRecord(i.id))!;
    const held = gate();
    let first = true;
    kvHooks.push(async (op, key) => { if (first && op === 'set' && key === `record:${i.id}`) { first = false; await held.hold(); } });
    const older = collectAndSave(i, stale, 'DSP');
    await held.arrived;
    await panel('collectAgain', i);
    held.open(); // the older run's write, with no order, lands on the finished record
    await older;
    expect(shape(await panel('getEvaluation', i))).toEqual(fresh);
  });
});

describe('G2: the card network is taken from an event that names it', () => {
  const FIGHT = 'ORD-10252';
  const event = (brand?: string) => {
    const raw = structuredClone(world.disputes.find((d) => JSON.stringify(d.payload).includes(`"${FIGHT}"`))!.payload) as { data: { object: { payment_method_details?: { card: Record<string, string> }; network?: string; metadata: Record<string, string> } } };
    const o = raw.data.object;
    delete o.network;
    delete o.metadata.network;
    if (brand) o.payment_method_details!.card.brand = brand;
    else delete o.payment_method_details;
    const n = normalizeDisputeEvent(raw);
    if (!n.ok) throw new Error(n.error);
    return { raw, dispute: n.dispute };
  };
  const send = (brand?: string, retry?: Retry) => { const e = event(brand); return deliver(e.dispute, e.raw, retry); };
  const submit = () => validateSubmit({ issue: { key: issueFor(FIGHT).key, id: issueFor(FIGHT).id } });
  beforeEach(async () => { await demoSite([]); await send(); });

  it('a delivery that names Visa makes the dispute one that can be submitted', async () => {
    expect((await submit()).result).toBe(false);
    expect(await send('visa')).toBeUndefined();
    const { dispute, raw } = event('visa');
    expect(recordOf(issueFor(FIGHT))).toMatchObject({ dispute, raw });
    expect((await submit()).result).toBe(true);
  });

  it('takes the reason code that goes with the network, not the old one', async () => {
    const { dispute, raw } = event('visa');
    const other = { ...dispute, networkReasonCode: '13.9', reasonCode: 'unknown' };
    await deliver(other, raw);
    expect(recordOf(issueFor(FIGHT)).dispute).toMatchObject({ network: 'visa', networkReasonCode: '13.9', reasonCode: 'unknown' });
  });

  it('never changes a network that is known, or one on a dispute already submitted', async () => {
    issueFor(FIGHT).status = 'Submitted';
    await send('visa');
    expect(recordOf(issueFor(FIGHT)).dispute.network).toBe('unknown');
    issueFor(FIGHT).status = 'New';
    await send('visa');
    await send('mastercard');
    await send();
    expect(recordOf(issueFor(FIGHT)).dispute.network).toBe('visa');
    expect(recordOf(issueFor(FIGHT)).raw).toEqual(event('visa').raw);
  });

  it('stays blocked when the sources cannot be read, and the next delivery finishes it', async () => {
    let down = true;
    sqlHooks.push((t) => { if (down && /FROM support_tickets/.test(t)) throw new Error('sql is down'); });
    const retry = await send('visa');
    expect(retry).toBeDefined();
    expect((await submit()).result).toBe(false);
    down = false;
    expect(await send('visa', retry)).toBeUndefined();
    expect((await submit()).result).toBe(true);
  });

  it('a person collecting from the record as it was before does not lose it', async () => {
    const i = issueFor(FIGHT);
    const before = (await readStoredRecord(i.id))!;
    await send('visa');
    await collectAndSave(i, before, 'DSP');
    expect(recordOf(i)).toMatchObject({ dispute: { network: 'visa' }, raw: event('visa').raw });
  });
});

describe('a delivery that comes to fill a gap, overtaken by a person collecting at the same moment', () => {
  const ID = 'dp_gap';
  // The processor's records have no such charge, so only the event can say which order it is.
  const full = () => newDispute(ORDER, ID, { chargeId: 'ch_unknown' });
  const gaps: [string, Partial<Dispute>][] = [['card network', { network: 'unknown' }], ['order', { orderId: null }]];
  const stored = async (gap: Partial<Dispute>) => {
    await demoSite([]);
    await deliver({ ...full(), ...gap });
    const i = issueOf(ID);
    expect(recordOf(i)).toMatchObject({ dispute: gap, collectedAt: expect.any(String) });
    return { i, record: (await readStoredRecord(i.id))! };
  };
  /** The delivery is not used up: it asks for the event again, and the next one fills the gap and reads the evidence with it. */
  const filledByTheNext = async (i: FakeIssue, answer: Retry | undefined) => {
    expect(answer).toBeDefined();
    expect(await deliver(full(), {}, answer)).toBeUndefined();
    expect(recordOf(i)).toMatchObject({ dispute: full(), collectedAt: expect.any(String) });
  };

  it.each(gaps)('is used up only if the other run knew the %s, when its first save lands after that one finished', async (what, gap) => {
    const { i, record } = await stored(gap);
    const late = gate();
    let first = true;
    kvHooks.push(async (op, key) => { if (first && op === 'set' && key === `record:${i.id}`) { first = false; await late.hold(); } });
    const delivery = deliver(full());
    await late.arrived;
    const finished = await collectAndSave(i, record, 'DSP');
    late.open();
    const answer = await delivery;
    // Never a complete record with the gap filled in: its evidence was read without knowing that.
    expect(recordOf(i)).toEqual(finished);
    // The delivery had already told the ledger the order, so the other run read its evidence with it (INT-1).
    if (what === 'order') expect([answer, finished.dispute]).toEqual([undefined, full()]);
    else await filledByTheNext(i, answer);
  });

  it.each(gaps)('asks again for the %s when the other run starts before it has saved anything', async (_what, gap) => {
    const { i, record } = await stored(gap);
    const run = () => (store.get(`progress:${i.id}`) as { run: string }).run;
    const before = run();
    const saving = gate();
    let saves = 0;
    let person: Promise<unknown> | undefined;
    kvHooks.push(async (op, key) => { if (op === 'set' && key === `record:${i.id}` && ++saves === 1) await saving.hold(); });
    kvHooks.push(async (op, key) => {
      if (person || op !== 'get' || key !== `record:${i.id}` || run() === before) return;
      person = collectAndSave(i, record, 'DSP');
      await saving.arrived;
    });
    const answer = await deliver(full());
    saving.open();
    await person;
    await filledByTheNext(i, answer);
  });
});

describe('MEET-4: the note that a refund is on hold', () => {
  const d = () => newDispute(ORDER);
  beforeEach(async () => { await demoSite([]); queueRow(d(), 'held'); });

  it('is posted on a new work item when queueing held the refund first, and not again', async () => {
    await deliver(d());
    await deliver(d());
    expect(notesOn(issueFor(ORDER))).toBe(1);
  });

  it('is posted by the delivery that finally holds it, once', async () => {
    let down = true;
    sqlHooks.push((t) => { if (down && /FROM refund_queue WHERE order_id/.test(t)) { down = false; throw new Error('sql is down'); } });
    const retry = await deliver(d());
    expect(retry).toBeDefined();
    expect(notesOn(issueFor(ORDER))).toBe(0);
    expect(await deliver(d(), {}, retry)).toBeUndefined();
    await deliver(d());
    expect(notesOn(issueFor(ORDER))).toBe(1);
  });

  it('is posted when the first delivery died before it got to the refund', async () => {
    let dies = true;
    kvHooks.push((op, key) => { if (dies && op === 'set' && key.startsWith('record:')) { dies = false; throw new Error('storage is down'); } });
    await expect(deliver(d())).rejects.toThrow('storage is down');
    expect(await deliver(d())).toBeUndefined();
    expect(notesOn(issueFor(ORDER))).toBe(1);
  });

  it('is tried again when Jira refused the comment, and the dispute is taken in either way', async () => {
    let down = true;
    httpHooks.push((r) => { if (down && r.method === 'POST' && r.path.endsWith('/comment')) return reply(500, {}); return undefined; });
    const again = await deliver(d());
    expect(again).toBeDefined();
    expect(recordOf(issueFor(ORDER)).collectedAt).not.toBeNull();
    down = false;
    expect(await deliver(d(), {}, again)).toBeUndefined();
    expect(notesOn(issueFor(ORDER))).toBe(1);
  });
});
