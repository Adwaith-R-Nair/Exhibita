// From the event to a finished record: at the end of every delivery the ledger row, the stored record and the copy
// on the work item say the same, whatever was known when, in whatever order it arrived, and whichever call failed.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { holdRefundsFor } from '../../src/lib/held-refund';
import { adfParagraphs } from '../../src/lib/jira-setup';
import { heldRefundNote } from '../../src/core/cluster/plan';
import { eventBody } from '../../src/core/intake/event';
import { normalizeDisputeEvent } from '../../src/core/intake/normalize';
import type { DisputeRecord } from '../../src/core/record';
import { CHARGES } from '../../src/core/sources/codec';
import type { Dispute, EvidenceItem } from '../../src/core/types';
import type { Verdict } from '../../src/core/verdict';
import { processIntake } from '../../src/intake/consumer';
import { insertRows } from '../../src/lib/store';
import { panelHandler } from '../../src/resolvers/panel';
import { demoSite, newDispute, world } from '../support/demo-site';
import { call, card, FEW } from '../support/faults';
import { addIssue, gate, httpHooks, invoke, issues, kvHooks, reply, requests, runSql, searchPage, sqlHooks, store } from '../support/forge';

const ORDER = 'ORD-10039';
const CHARGE = world.charges.find((c) => c.orderId === ORDER)!;
interface Retry { retryOptions: { retryData?: unknown } }
interface View { copyChanged: boolean; evidence: EvidenceItem[]; verdict: Verdict }

const deliver = (dispute: Dispute, raw: unknown = {}, retry?: Retry) =>
  processIntake({ body: { dispute, raw }, ...(retry ? { retryContext: { retryCount: 1, retryReason: 'FUNCTION_RETRY_REQUEST', retryData: retry.retryOptions.retryData } } : {}) } as never) as Promise<Retry | undefined>;
const row = (id = 'dp') => runSql('SELECT issue_key, order_id, charge_order_id FROM disputes WHERE external_id = ?', id)[0]!;
const itemOf = (id = 'dp') => issues.get(String(row(id).issue_key))!;
const recordOf = (id = 'dp') => store.get(`record:${itemOf(id).id}`) as DisputeRecord;
const panel = async (id = 'dp', fn = 'getEvaluation') => (await invoke(panelHandler, fn, {}, { extension: { issue: { key: itemOf(id).key, id: itemOf(id).id } } })) as unknown as View;
/** What the ledger and the record each say the order is. */
const bothOrders = () => [row().order_id, recordOf().dispute.orderId];
const bare = () => newDispute(ORDER, 'dp', { orderId: null, chargeId: null });
const queueRow = (orderId: string, status = 'queued') =>
  runSql("INSERT INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, tracking_key, queued_at, queued_by) VALUES ('INC-1', ?, 'c', 3200, 'USD', ?, 'SUP-1', '2026-12-18 00:00:00', 'admin')", orderId, status);
const queueOf = (orderId: string) => runSql('SELECT status FROM refund_queue WHERE order_id = ?', orderId).map((r) => r.status);
const notes = (orderId = ORDER) => itemOf().comments.filter((c) => JSON.stringify(c.body).includes(heldRefundNote(orderId, 'INC-1'))).length;
const forgetCharge = () => runSql('DELETE FROM charges WHERE id = ?', CHARGE.id);
const disputeItems = () => [...issues.keys()].filter((k) => k.startsWith('DSP-')).length;

beforeEach(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await demoSite([]);
});

it('keeps one internal hold note when a retry finds the previous release wording', async () => {
  queueRow(ORDER);
  await deliver(newDispute(ORDER, 'dp'));
  const issue = itemOf();
  const note = issue.comments.find(c => JSON.stringify(c.body).includes('on hold'))!;
  note.body = adfParagraphs(`This customer's queued refund is on hold to prevent a duplicate payment. It was queued for ${ORDER} as a proactive refund after INC-1. If a dispute that is accepted or lost returns the same money, on the charge it refunds or on the other half of a payment taken twice, the refund is no longer owed. Otherwise it still is.`);
  const before = issue.comments.length;
  await holdRefundsFor({ ...issue, done: false }, 'dp', [ORDER]);
  expect(issue.comments).toHaveLength(before);
});

it('puts an explicit payment stop on the held refund after intake and its retry', async () => {
  queueRow(ORDER);
  const dispute = newDispute(ORDER, 'dp');
  await deliver(dispute);
  await deliver(dispute);
  expect([queueOf(ORDER), notes()]).toEqual([['held'], 1]);
  const text = JSON.stringify(itemOf().comments);
  expect(text).toContain('Do not send or request this refund while it is on hold');
  expect(text).toContain('Never refund an amount already returned by the bank');
});

describe('INT-1: the ledger and the record name the same order', () => {
  it('when a work item is made again by an event that now names it', async () => {
    await deliver(bare());
    issues.delete(itemOf().key);
    expect(await deliver(newDispute(ORDER, 'dp'))).toBeUndefined();
    expect(bothOrders()).toEqual([ORDER, ORDER]);
  });

  it('when the very same event comes again and its charge has arrived since', async () => {
    forgetCharge();
    const d = newDispute(ORDER, 'dp', { orderId: null });
    await deliver(d);
    issues.delete(itemOf().key);
    await insertRows(CHARGES, [CHARGE]);
    await deliver(d);
    expect(bothOrders()).toEqual([ORDER, ORDER]);
  });

  it('when a work item is made again by an event that does not name it', async () => {
    await deliver(newDispute(ORDER, 'dp'));
    issues.delete(itemOf().key);
    await deliver(bare());
    expect(bothOrders()).toEqual([ORDER, ORDER]);
    expect(itemOf().summary).toContain(ORDER);
    expect(recordOf().evidence.length).toBeGreaterThan(0);
  });

  it.each([
    ['the ledger', () => runSql("UPDATE disputes SET order_id = NULL WHERE external_id = 'dp'")],
    ['the record', () => { store.set(`record:${itemOf().id}`, { ...recordOf(), dispute: { ...recordOf().dispute, orderId: null, chargeId: null } }); }],
  ])('when an earlier version left %s without it: a person collecting again, or a delivery, fills it in', async (_what, lose) => {
    await deliver(newDispute(ORDER, 'dp', { chargeId: null }));
    lose();
    await panel('dp', 'collectAgain');
    expect(bothOrders()).toEqual([ORDER, ORDER]);
    lose();
    expect(await deliver(bare())).toBeUndefined();
    expect(bothOrders()).toEqual([ORDER, ORDER]);
  });

  it('so an earlier dispute still counts against Compelling Evidence 3.0', async () => {
    const late = world.orders.find((o) => o.id === 'ORD-10273')!;
    const earlier = world.orders.filter((o) => o.id !== late.id && o.customerId === late.customerId && o.purchasedAt < late.purchasedAt).slice(0, 2);
    const shown = async (recreated: boolean) => {
      await demoSite([]);
      for (const [n, o] of earlier.entries()) {
        const d = newDispute(o.id, `prior_${n}`);
        if (n === 0 && recreated) {
          await deliver({ ...d, orderId: null, chargeId: null });
          issues.delete(itemOf(d.externalId).key);
        }
        await deliver(d);
      }
      await deliver(newDispute(late.id, 'dp', { processorReason: 'fraudulent', reasonCode: 'visa-10.4', networkReasonCode: '10.4' }));
      const p = await panel();
      return [p.evidence.find((e) => e.type === 'prior-orders')?.state, p.verdict.recommendation, p.verdict.canSubmit];
    };
    expect(await shown(true)).toEqual(await shown(false));
    expect((await shown(true))[2]).toBe(false);
  });
});

describe('ARR-1: one dispute, two orders, and the ledger heard of one first', () => {
  const NAMED = 'ORD-10004';
  const queueRefunds = async () => call('queueRefunds', { incidentKey: 'INC-1', token: (await card()).tokens!.refunds });
  const byHand = async () => ((await card()) as unknown as { plan: { byHand: { orderId: string }[] } }).plan.byHand.map((b) => b.orderId);
  /** The record's order is the ledger's, and every order in the ledger is one whose refund waits. */
  const agree = () => {
    expect(recordOf().dispute.orderId).toBe(row().order_id);
    for (const o of [row().order_id, row().charge_order_id]) if (o !== null) expect(queueOf(String(o))).not.toContain('queued');
  };

  it.each([['before', true], ['after', false]])('refunds queued on the Incidents page %s the event that names the other', async (_when, first) => {
    await demoSite(FEW);
    forgetCharge();
    await deliver(newDispute(ORDER, 'dp', { orderId: null }));
    await insertRows(CHARGES, [CHARGE]);
    if (first) await queueRefunds();
    expect(await deliver(newDispute(ORDER, 'dp', { orderId: NAMED }))).toBeUndefined();
    if (!first) await queueRefunds();
    agree();
    // Never on hold for this dispute while the page says that no dispute names the order.
    expect(queueOf(NAMED).includes('held') && (await byHand()).includes(NAMED)).toBe(false);
    await panel('dp', 'collectAgain');
    agree();
  });

  it('a delivery that wrote the ledger and then failed', async () => {
    await deliver(bare());
    let down = true;
    kvHooks.push((op, key) => { if (down && op === 'set' && key.startsWith('progress:')) throw new Error('storage is down'); });
    await deliver(newDispute(ORDER, 'dp', { chargeId: null }));
    expect(bothOrders()).toEqual([ORDER, null]);
    down = false;
    expect(await deliver(newDispute(ORDER, 'dp', { orderId: NAMED, chargeId: null }))).toBeUndefined();
    expect(bothOrders()).toEqual([ORDER, ORDER]);
  });

  it('two deliveries that name different orders at the same moment', async () => {
    await deliver(bare());
    const late = gate();
    let first = true;
    sqlHooks.push(async (t) => { if (first && /UPDATE disputes SET order_id/.test(t)) { first = false; await late.hold(); } });
    const slow = deliver(newDispute(ORDER, 'dp', { chargeId: null }));
    await late.arrived;
    expect(await deliver(newDispute(ORDER, 'dp', { orderId: NAMED, chargeId: null }))).toBeUndefined();
    late.open();
    expect(await slow).toBeUndefined();
    expect(bothOrders()).toEqual([NAMED, NAMED]);
  });

  it.each([
    ['a delivery', () => deliver(newDispute(ORDER, 'dp', { orderId: null }))],
    ['a person collecting again', () => panel('dp', 'collectAgain')],
  ])('%s puts right a ledger that was left with only the charge\'s order', async (_what, act) => {
    queueRow(NAMED);
    await deliver(newDispute(ORDER, 'dp', { orderId: NAMED }));
    runSql("UPDATE disputes SET order_id = ?, charge_order_id = NULL WHERE external_id = 'dp'", ORDER);
    await act();
    expect(row()).toMatchObject({ order_id: NAMED, charge_order_id: ORDER });
    expect(recordOf().dispute.orderId).toBe(NAMED);
  });
});

describe('INT-2: the first write of a record never replaces another delivery\'s', () => {
  it('when it lands after the other one finished', async () => {
    const late = gate();
    let first = true;
    kvHooks.push(async (op, key) => { if (first && op === 'set' && key.startsWith('record:')) { first = false; await late.hold(); } });
    const slow = deliver(bare());
    await late.arrived;
    expect(await deliver(newDispute(ORDER, 'dp'))).toBeUndefined();
    const finished = structuredClone(recordOf());
    late.open();
    expect(await slow).toBeUndefined();
    expect(recordOf()).toEqual(finished);
    expect(bothOrders()).toEqual([ORDER, ORDER]);
    expect((await panel()).copyChanged).toBe(false);
  });
});

describe('INT-3: a value the event leaves out never replaces a known one', () => {
  interface Sent { payment_method_details: { card: Record<string, string> }; reason?: string; network?: string; metadata: Record<string, string>; padding?: string }
  const event = (change: (o: Sent) => void = () => {}) => {
    const raw = structuredClone(world.disputes.find((d) => JSON.stringify(d.payload).includes('"ORD-10252"'))!.payload) as { data: { object: Sent } };
    const o = raw.data.object;
    delete o.network;
    delete o.metadata.network;
    change(o);
    const n = normalizeDisputeEvent(raw);
    if (!n.ok) throw new Error(n.error);
    return eventBody({ dispute: n.dispute }, raw, JSON.stringify(raw));
  };
  const send = async (change?: (o: Sent) => void) => { const e = event(change); await deliver(e.dispute, e.raw); return e.dispute.externalId; };
  const noBrand = (o: Sent) => { delete o.payment_method_details.card.brand; };

  it('keeps the reason and the code when the event with the brand has neither', async () => {
    const id = await send(noBrand);
    expect(recordOf(id).dispute).toMatchObject({ network: 'unknown', networkReasonCode: '13.1', processorReason: 'product_not_received' });
    await send((o) => { o.payment_method_details.card = { brand: 'visa' }; delete o.reason; });
    expect(recordOf(id).dispute).toMatchObject({ network: 'visa', networkReasonCode: '13.1', reasonCode: 'visa-13.1', processorReason: 'product_not_received' });
  });

  it('keeps a code that no checklist answers, so the dispute is not shown as one to fight', async () => {
    const id = await send((o) => { noBrand(o); o.payment_method_details.card.network_reason_code = '4853'; });
    await send((o) => { o.payment_method_details.card = { brand: 'visa' }; });
    expect(recordOf(id).dispute).toMatchObject({ networkReasonCode: '4853', reasonCode: 'unknown' });
    expect((await panel(id)).verdict.recommendation).toBe('investigate');
  });

  it('keeps the whole original event, not the size and hash of one too large', async () => {
    const id = await send(noBrand);
    await send((o) => { o.padding = 'x'.repeat(95_000); });
    expect(recordOf(id).dispute.network).toBe('visa');
    expect(recordOf(id).raw).toEqual(event(noBrand).raw);
  });

  it('a complete event repairs a dispute that an earlier version left without its reason', async () => {
    const id = await send((o) => { o.payment_method_details.card = { brand: 'visa' }; delete o.reason; });
    expect(recordOf(id).dispute.reasonCode).toBe('unknown');
    await send();
    expect(recordOf(id).dispute).toMatchObject({ networkReasonCode: '13.1', reasonCode: 'visa-13.1', processorReason: 'product_not_received' });
  });
});

describe('INT-4: a dispute stored without its charge takes it from the event that names it', () => {
  it.each([['the order alone', { chargeId: null }], ['neither', { orderId: null, chargeId: null }]])('stored with %s', async (_what, known) => {
    await deliver(newDispute(ORDER, 'dp', known));
    await deliver(newDispute(ORDER, 'dp', { orderId: null }));
    expect(recordOf().dispute).toMatchObject({ orderId: ORDER, chargeId: CHARGE.id });
    expect((await panel()).verdict.recommendation).toBe('accept');
  });

  it('but not once the dispute was decided', async () => {
    await deliver(newDispute(ORDER, 'dp', { chargeId: null }));
    itemOf().status = 'Accepted';
    const decided = structuredClone(recordOf());
    expect(await deliver(newDispute(ORDER, 'dp'))).toBeUndefined();
    expect(recordOf()).toEqual(decided);
  });
});

describe('INT-5 and RM-3: a dispute is filed only on a work item proven to be its own', () => {
  const OTHER = 'ORD-10001';
  const rename = (id: string, to: string) => { (itemOf(id).properties.exhibita as { dispute: { externalId: string } }).dispute.externalId = to; };
  const apart = () => {
    expect(itemOf('dp_2').key).not.toBe(itemOf('dp_1').key);
    expect([recordOf('dp_1').dispute.externalId, recordOf('dp_2').dispute.externalId]).toEqual(['dp_1', 'dp_2']);
  };

  it('not on another dispute\'s whose property was edited', async () => {
    await deliver(newDispute(ORDER, 'dp_1'));
    rename('dp_1', 'dp_2');
    expect(await deliver(newDispute(OTHER, 'dp_2'))).toBeUndefined();
    apart();
  });

  it('not on one the app is still taking in, which has no record yet', async () => {
    await deliver(newDispute(ORDER, 'dp_1'));
    store.delete(`record:${itemOf('dp_1').id}`);
    rename('dp_1', 'dp_2');
    await deliver(newDispute(OTHER, 'dp_2'));
    expect(itemOf('dp_2').key).not.toBe(itemOf('dp_1').key);
  });

  it('one filed there by an earlier version gets its own when the event is sent again', async () => {
    await deliver(newDispute(ORDER, 'dp_1'));
    runSql("INSERT INTO disputes (external_id, order_id, customer_id, issue_key, received_at) VALUES ('dp_2', ?, 'c', ?, '2026-12-18 01:00:00.000')", OTHER, itemOf('dp_1').key);
    expect(await deliver(newDispute(OTHER, 'dp_2'))).toBeUndefined();
    apart();
  });

  it('not on a person\'s own, even with a demo dispute\'s id, which demo removal would then delete', async () => {
    const theirs = addIssue('DSP', { summary: 'Contract renewal', properties: { exhibita: { dispute: { externalId: 'dp_2' } } } });
    await deliver(newDispute(OTHER, 'dp_2'));
    expect(itemOf('dp_2').key).not.toBe(theirs.key);
    expect(store.has(`record:${theirs.id}`)).toBe(false);
    expect(theirs.properties.exhibita).toEqual({ dispute: { externalId: 'dp_2' } });
  });

  it('forged ones do not hide the real one, however many pages the search has', async () => {
    searchPage.max = 2;
    for (let n = 0; n < 5; n++) addIssue('DSP', { properties: { exhibita: { dispute: { externalId: 'dp' } } } });
    await deliver(newDispute(ORDER, 'dp'));
    const real = itemOf().key;
    runSql("DELETE FROM disputes WHERE external_id = 'dp'");
    store.delete('intake:dp');
    const before = disputeItems();
    expect(await deliver(newDispute(ORDER, 'dp'))).toBeUndefined();
    expect([itemOf().key, disputeItems()]).toEqual([real, before]);
  });

  it('its own is still found when the stored record is gone', async () => {
    await deliver(newDispute(ORDER, 'dp'));
    const real = itemOf();
    store.delete(`record:${real.id}`);
    expect(await deliver(newDispute(ORDER, 'dp'))).toBeUndefined();
    expect(itemOf().key).toBe(real.key);
    expect(recordOf().collectedAt).not.toBeNull();
  });
});

describe('INT-6: only refunds of the orders the dispute is recorded on are held', () => {
  it('an event that names another order leaves that order\'s refund alone', async () => {
    queueRow('ORD-10004');
    queueRow(ORDER);
    await deliver(newDispute(ORDER, 'dp'));
    await deliver(newDispute(ORDER, 'dp', { orderId: 'ORD-10004', chargeId: null }));
    expect(row()).toMatchObject({ order_id: ORDER, charge_order_id: null });
    expect([queueOf(ORDER), queueOf('ORD-10004')]).toEqual([['held'], ['queued']]);
  });
});

describe('INT-7: the note that a refund is on hold', () => {
  const refuse = (status: number, times = Infinity) => {
    let left = times;
    httpHooks.push((r) => (r.method === 'POST' && r.path.endsWith('/comment') && left-- > 0 ? reply(status, {}) : undefined));
  };
  beforeEach(() => { queueRow(ORDER); });

  it.each([500, 503, 429])('is asked for again after one %i, and posted once', async (status) => {
    refuse(status, 1);
    const again = await deliver(newDispute(ORDER, 'dp'));
    expect(again).toBeDefined();
    expect(recordOf().collectedAt).not.toBeNull();
    expect(await deliver(newDispute(ORDER, 'dp'), {}, again)).toBeUndefined();
    expect([queueOf(ORDER), notes()]).toEqual([['held'], 1]);
  });

  it.each([400, 403, 404])('is not asked for again when Jira refuses it for good (%i)', async (status) => {
    refuse(status);
    expect(await deliver(newDispute(ORDER, 'dp'))).toBeUndefined();
    expect(queueOf(ORDER)).toEqual(['held']);
  });

  it('never brings back a work item deleted meanwhile', async () => {
    refuse(500, 1);
    const again = await deliver(newDispute(ORDER, 'dp'));
    issues.delete(itemOf().key);
    expect(await deliver(newDispute(ORDER, 'dp'), {}, again)).toBeUndefined();
    expect(disputeItems()).toBe(0);
  });

  it('does not fail a collection a person starts, and the next one posts it', async () => {
    refuse(500, 2);
    await deliver(newDispute(ORDER, 'dp'));
    expect((await panel('dp', 'collectAgain')).verdict.recommendation).toBe('accept');
    expect(notes()).toBe(0);
    await panel('dp', 'collectAgain');
    await panel('dp', 'collectAgain');
    expect(notes()).toBe(1);
  });

  it('a hold that fails for one order does not leave the other payable', async () => {
    queueRow('ORD-10252');
    sqlHooks.push((t, params) => { if (/UPDATE refund_queue/.test(t) && params.includes('ORD-10252')) throw new Error('sql is down'); });
    expect(await deliver(newDispute(ORDER, 'dp', { orderId: 'ORD-10252' }))).toBeDefined();
    expect([queueOf('ORD-10252'), queueOf(ORDER)]).toEqual([['queued'], ['held']]);
    expect(recordOf().collectedAt).not.toBeNull();
  });
});

describe('INT-8: the copy on the work item', () => {
  const failLastWrite = () => {
    let down = true;
    httpHooks.push((r) => { if (down && r.method === 'PUT' && (r.body as { collectedAt?: string } | undefined)?.collectedAt) { down = false; return reply(500, {}); } return undefined; });
  };

  it('is put right by the delivery asked for after the last write failed', async () => {
    failLastWrite();
    const d = newDispute(ORDER, 'dp');
    const again = await deliver(d);
    expect(again).toBeDefined();
    expect((await panel()).copyChanged).toBe(true);
    const stored = structuredClone(recordOf());
    expect(await deliver(d, {}, again)).toBeUndefined();
    expect((await panel()).copyChanged).toBe(false);
    expect(recordOf()).toEqual(stored);
  });

  it('is asked for once more when that write fails too', async () => {
    failLastWrite();
    const d = newDispute(ORDER, 'dp');
    const again = await deliver(d);
    failLastWrite();
    const third = await deliver(d, {}, again);
    expect(third).toBeDefined();
    expect(await deliver(d, {}, third)).toBeUndefined();
    expect((await panel()).copyChanged).toBe(false);
  });

  it('that somebody edited is not written over by a webhook sent again', async () => {
    const d = newDispute(ORDER, 'dp');
    await deliver(d);
    itemOf().properties.exhibita = { edited: true };
    const puts = () => requests.filter((r) => r.method === 'PUT').length;
    const before = puts();
    expect(await deliver(d)).toBeUndefined();
    expect(puts()).toBe(before);
    expect((await panel()).copyChanged).toBe(true);
  });
});

describe('INT-9: the order the charge is for, learned after the dispute arrived', () => {
  it('collecting again records it and holds its refund, and the order the dispute names stays', async () => {
    queueRow(ORDER);
    forgetCharge();
    await deliver(newDispute(ORDER, 'dp', { orderId: 'ORD-10252' }));
    expect(queueOf(ORDER)).toEqual(['queued']);
    await insertRows(CHARGES, [CHARGE]);
    expect((await panel('dp', 'collectAgain')).evidence.map((e) => e.state)).toContain('charge-on-another-order');
    expect(row()).toMatchObject({ order_id: 'ORD-10252', charge_order_id: ORDER });
    expect(recordOf().dispute.orderId).toBe('ORD-10252');
    expect([queueOf(ORDER), notes()]).toEqual([['held'], 1]);
  });
});
