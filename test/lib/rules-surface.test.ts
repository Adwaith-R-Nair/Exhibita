// Rules defects seen through the real surfaces: the stored evidence, the agent actions and the bulk accept.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import * as actions from '../../src/actions';
import { collectAndSave } from '../../src/lib/collect';
import { readStoredRecord } from '../../src/lib/records';
import { moneyAlreadyReturned } from '../../src/lib/systemic';
import { systemicHandler } from '../../src/resolvers/systemic';
import { minor } from '../../src/core/types';
import { normalizeDisputeEvent } from '../../src/core/intake/normalize';
import { validateSubmit } from '../../src/validator/submit';
import { demoSite, disputeFor, intake, issueFor, newDispute, world } from '../support/demo-site';
import { invoke, issues, runSql, store } from '../support/forge';

const FREE = ['ORD-10039', 'ORD-10040', 'ORD-10041'];
beforeEach(() => demoSite(['ORD-10001', 'ORD-10002', 'ORD-10003', 'ORD-10252', 'ORD-10283']));

const act = (fn: string, payload: unknown = {}) => invoke(systemicHandler, fn, payload) as Promise<any>;
const notesOf = async (orderId: string) => (await readStoredRecord(issueFor(orderId).id))!.evidence.map((e) => e.note ?? '').join(' | ');

describe('N1 a chargeback smaller than the stuck refund', () => {
  it('is not accepted in bulk, and the $249 refund is not cancelled for a $10 chargeback', async () => {
    runSql("UPDATE refunds SET status='approved', completed_at=NULL WHERE order_id=?", FREE[2]);
    await intake(newDispute(FREE[2]!, 'dp_part', { amount: minor(1000) }));
    const card = (await act('getView')).clusters[0];
    expect(card.plan.accept.map((a: any) => a.issueKey)).not.toContain(issueFor(FREE[2]!).key);
    const r: any = await actions.evaluateRubric({ issueKey: issueFor(FREE[2]!).key });
    expect(r.recommendation).toBe('investigate');
    expect(runSql('SELECT status FROM refunds WHERE order_id=?', FREE[2])[0]!.status).toBe('approved');
  });
});

describe('a search Exhibita ran, in agent answers', () => {
  it('is cited in words, never by its storage key', async () => {
    const searched: string[] = [];
    for (const i of [...issues.values()].filter((x) => x.key.startsWith('DSP-'))) {
      if (!(await readStoredRecord(i.id))!.evidence.some((e) => /^(tickets|incidents)\?/.test(e.source.key))) continue;
      searched.push(i.key);
      const said = JSON.stringify([await actions.getDisputeContext({ issueKey: i.key }), await actions.evaluateRubric({ issueKey: i.key }), await actions.getCaseAgainst({ issueKey: i.key })]);
      expect(said, i.key).not.toMatch(/(tickets|incidents)\?order=/);
    }
    expect(searched.length).toBeGreaterThan(0);
  });
});

describe('N2 a refund voided by something other than Exhibita', () => {
  it('is not described as settled by an accepted chargeback', async () => {
    runSql("UPDATE refunds SET status='voided' WHERE order_id='ORD-10002'");
    const t = issueFor('ORD-10002');
    await collectAndSave(t, (await readStoredRecord(t.id))!, 'DSP');
    expect((await readStoredRecord(t.id))!.evidence.find((e) => e.type === 'refund')!.state).toBe('voided-cancelled');
  });
});

describe('N3 amounts outside USD in evidence text', () => {
  it('shows 5000 JPY as it is', async () => {
    runSql("UPDATE charges SET currency='JPY', amount=5000 WHERE order_id=?", FREE[0]);
    runSql("UPDATE orders SET currency='JPY', amount=5000 WHERE id=?", FREE[0]);
    runSql("UPDATE refunds SET currency='JPY', amount=5000 WHERE order_id=?", FREE[0]);
    await intake(newDispute(FREE[0]!, 'dp_jpy', { amount: minor(5000), currency: 'JPY' }));
    const notes = await notesOf(FREE[0]!);
    expect(notes).not.toMatch(/\(50\.00\)/);
    expect(notes).toMatch(/5000 JPY/);
  });
  it('shows 12.500 KWD with three decimals', async () => {
    runSql("UPDATE charges SET currency='KWD', amount=12500, amount_refunded=5000 WHERE order_id=?", FREE[1]);
    runSql("UPDATE orders SET currency='KWD', amount=12500 WHERE id=?", FREE[1]);
    runSql("UPDATE refunds SET currency='KWD', amount=12500 WHERE order_id=?", FREE[1]);
    await intake(newDispute(FREE[1]!, 'dp_kwd', { amount: minor(12500), currency: 'KWD' }));
    const e = (await readStoredRecord(issueFor(FREE[1]!).id))!.evidence.find((x) => x.type === 'processor-refund')!;
    expect(e.note).toContain('12.500 KWD');
    expect(e.note).toContain('5.000 KWD');
  });
});

describe('N5 a duplicate whose twin the processor already refunded', () => {
  it('is not Accept just because the processor date column is empty', async () => {
    const o = FREE[0]!;
    const c = runSql('SELECT * FROM charges WHERE order_id=?', o)[0]!;
    runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) VALUES ('ch_twin', ?, ?, ?, ?, ?, ?)", o, c.customer_id, c.amount, c.currency, c.charged_at, c.amount);
    runSql('DELETE FROM refunds WHERE order_id=?', o);
    await intake(newDispute(o, 'dp_twin', { reasonCode: 'visa-12.6.1', processorReason: 'duplicate', networkReasonCode: '12.6.1' }));
    const r: any = await actions.evaluateRubric({ issueKey: issueFor(o).key });
    expect(r.recommendation).not.toBe('accept');
  });
});

describe('N6 a dispute in a currency that differs from the charge', () => {
  it('is not accepted on the strength of a refund in another currency', async () => {
    await intake(newDispute(FREE[0]!, 'dp_gbp', { currency: 'GBP' }));
    const r: any = await actions.evaluateRubric({ issueKey: issueFor(FREE[0]!).key });
    expect(r.recommendation).toBe('investigate');
  });
});

describe('N7 an unknown network is not labelled Visa', () => {
  it('gives no Visa reason code when the network was not given', async () => {
    await intake(newDispute(FREE[0]!, 'dp_nonet', { network: 'unknown', networkReasonCode: null }));
    const ctx: any = await actions.getDisputeContext({ issueKey: issueFor(FREE[0]!).key });
    expect(String(ctx.reason.code)).not.toMatch(/Visa/);
  });
  it('gives an unsupported network its own code and a plain label', async () => {
    const ctx: any = await actions.getDisputeContext({ issueKey: issueFor('ORD-10283').key });
    expect(ctx.reason.code).toBe('4855');
    expect(ctx.reason.label).not.toBeNull();
  });
});

const cardOf = async (incidentKey: string) => (await act('getView')).clusters.find((c: any) => c.cluster.incidentKey === incidentKey);
const acceptFrom = (card: any) => act('acceptStep', { incidentKey: card.cluster.incidentKey, reviewed: card.plan.accept.map((a: any) => ({ issueKey: a.issueKey, token: a.token })) });
const acceptAll = async (incidentKey: string) => acceptFrom(await cardOf(incidentKey));

describe('the evidence is about the disputed charge', () => {
  it('does not accept the whole dispute in bulk for a small dropped refund', async () => {
    runSql('UPDATE refunds SET amount = 1000 WHERE order_id = ?', FREE[0]);
    await intake(newDispute(FREE[0]!, 'dp_small'));
    await acceptAll('INC-1');
    expect(issueFor(FREE[0]!).status).not.toBe('Accepted');
    expect(issueFor('ORD-10001').status).toBe('Accepted');
  });

  it('leaves a refund owed on charge A alone when charge B is disputed', async () => {
    const [a] = runSql('SELECT * FROM charges WHERE order_id = ?', FREE[0]);
    runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) VALUES ('ch_b', ?, ?, ?, 'USD', ?, 0)", FREE[0], a!.customer_id, a!.amount, a!.charged_at);
    runSql("UPDATE orders SET ship_status = 'lost', delivered_at = NULL WHERE id = ?", FREE[0]);
    const status = () => runSql('SELECT status FROM refunds WHERE order_id = ?', FREE[0])[0]!.status;
    const before = status();
    await intake(newDispute(FREE[0]!, 'dp_b', { chargeId: 'ch_b', reasonCode: 'visa-13.1', processorReason: 'product_not_received', networkReasonCode: '13.1' }));
    await acceptAll('INC-1');
    expect(issueFor(FREE[0]!).status).not.toBe('Accepted');
    expect(status()).toBe(before);
  });

  it('does not accept a duplicate whose other half was refunded after the evidence was read', async () => {
    await demoSite(['ORD-10265']);
    await alsoTwice();
    const mine = disputeFor('ORD-10265').chargeId;
    const before = await cardOf('INC-3');
    runSql("UPDATE charges SET amount_refunded = amount, refunded_at = '2026-12-17 00:00:00.000' WHERE order_id = 'ORD-10265' AND id <> ?", mine);
    const step = await acceptFrom(before);
    expect(issueFor('ORD-10265').status).not.toBe('Accepted');
    expect(step.skipped[0].why).toMatch(/already refunded/);
  });

  it('says which order the charge is really on when the dispute names another', async () => {
    const other = world.charges.find((c) => c.orderId === 'ORD-10041')!;
    await intake(newDispute(FREE[0]!, 'dp_wrong', { chargeId: other.id }));
    const notes = await notesOf(FREE[0]!);
    expect(notes).toContain('ORD-10041');
    expect(notes).not.toMatch(/no record of/);
    const r: any = await actions.evaluateRubric({ issueKey: issueFor(FREE[0]!).key });
    expect(r.recommendation).toBe('investigate');
  });
});

describe('a Visa code no checklist covers', () => {
  const take = async (reason: string, code: string) => {
    await demoSite([]);
    const p: any = structuredClone(world.disputes.map((d) => d.payload as any).find((x) => x.data.object.metadata?.order_id === 'ORD-10252'));
    p.data.object.reason = reason;
    p.data.object.payment_method_details = { card: { brand: 'visa', network_reason_code: code } };
    const n = normalizeDisputeEvent(p);
    if (!n.ok) throw new Error(n.error);
    await intake(n.dispute);
    const issue = issueFor('ORD-10252');
    return { text: JSON.stringify(issue.description), gate: await validateSubmit({ issue: { key: issue.key, id: issue.id } }) };
  };
  it.each([['duplicate', '12.6.2'], ['product_unacceptable', '13.5']])('%s %s is shown as it came and cannot be submitted', async (reason, code) => {
    const { text, gate } = await take(reason, code);
    expect(text).toContain(`Visa ${code}`);
    expect(gate.result).toBe(false);
  });
  it.each(['12.6.1', '12.6'])('duplicate %s keeps its checklist', async (code) => {
    const { text, gate } = await take('duplicate', code);
    expect(text).toContain('Charged twice (Visa 12.6.1)');
    expect(gate.result).toBe(true);
  });
});

const addCharge = (id: string, orderId: string, refunded = false) => {
  const [a] = runSql('SELECT * FROM charges WHERE order_id = ? ORDER BY id', orderId);
  runSql('INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) VALUES (?, ?, ?, ?, ?, ?, ?)', id, orderId, a!.customer_id, a!.amount, a!.currency, a!.charged_at, refunded ? a!.amount : 0);
};
/** A second order the gateway incident charged twice, so the incident has a group of disputes to show. */
const alsoTwice = async (orderId = 'ORD-10252') => {
  const extra = `ch_again_${orderId}`;
  addCharge(extra, orderId);
  runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES ('INC-3', '', ?)", extra);
  await intake(newDispute(orderId, `dp_again_${orderId}`, { chargeId: extra, reasonCode: 'visa-12.6.1', processorReason: 'duplicate', networkReasonCode: '12.6.1' }));
};
const recollect = async (orderId: string) => {
  const t = issueFor(orderId);
  await collectAndSave(t, (await readStoredRecord(t.id))!, 'DSP');
};

describe('a charge taken twice is owed back once', () => {
  const PAIR = 'ORD-10265';
  const theOther = () => String(runSql('SELECT id FROM charges WHERE order_id = ? AND id <> ?', PAIR, disputeFor(PAIR).chargeId)[0]!.id);
  const statuses = () => [...issues.values()].filter((i) => i.key.startsWith('DSP-')).map((i) => i.status).sort();
  beforeEach(() => demoSite([PAIR]));

  it('accepts one of two disputes about the two halves, and leaves the other to a person', async () => {
    await intake({ ...disputeFor(PAIR), externalId: 'dp_second', chargeId: theOther() });
    const card = await cardOf('INC-3');
    expect(card.plan.accept).toHaveLength(1);
    expect(card.plan.review[0].why).toMatch(/only one of the two charges/);
    await acceptAll('INC-3');
    expect(statuses()).toEqual(['Accepted', 'New']);
    // Asking again changes nothing, and neither does collecting again.
    for (const i of issues.values()) if (i.key.startsWith('DSP-')) await collectAndSave(i, (await readStoredRecord(i.id))!, 'DSP');
    await acceptAll('INC-3');
    expect(statuses()).toEqual(['Accepted', 'New']);
  });

  it.each(['Accepted', 'Lost'])('offers neither again when the later dispute was already %s by hand', async (status) => {
    await intake({ ...disputeFor(PAIR), externalId: 'dp_second', chargeId: theOther() });
    const keys = [...issues.values()].filter((i) => i.key.startsWith('DSP-'));
    const before = await cardOf('INC-3');
    keys[1]!.status = status;
    expect((await cardOf('INC-3')).plan.accept.filter((a: any) => a.issueKey === keys[0]!.key)).toEqual([]);
    const step = await acceptFrom(before);
    expect(step.accepted).toEqual([]);
    expect(keys[0]!.status).toBe('New');
  });

  it('still accepts the second when the first was won, and both when three were taken', async () => {
    await intake({ ...disputeFor(PAIR), externalId: 'dp_second', chargeId: theOther() });
    const keys = [...issues.values()].filter((i) => i.key.startsWith('DSP-'));
    keys[0]!.status = 'Won';
    expect((await cardOf('INC-3')).plan.accept.map((a: any) => a.issueKey)).toContain(keys[1]!.key);
    keys[0]!.status = 'New';
    addCharge('ch_third', PAIR);
    expect((await cardOf('INC-3')).plan.accept).toHaveLength(2);
  });

  it('does not accept one taken as two orders once the second order was refunded', async () => {
    const other = theOther();
    const cols = Object.keys(runSql('SELECT * FROM orders WHERE id = ?', PAIR)[0]!);
    runSql(`INSERT INTO orders (${cols.join(', ')}) SELECT ${cols.map((c) => (c === 'id' ? "'ORD-20265'" : c)).join(', ')} FROM orders WHERE id = ?`, PAIR);
    runSql("UPDATE charges SET order_id = 'ORD-20265' WHERE id = ?", other);
    runSql('UPDATE incident_impacts SET charge_id = ? WHERE charge_id = ?', disputeFor(PAIR).chargeId, other);
    await recollect(PAIR);
    await alsoTwice();
    const before = await cardOf('INC-3');
    expect(before.plan.accept.length).toBeGreaterThan(0);
    runSql('UPDATE charges SET amount_refunded = amount WHERE id = ?', other);
    // The refund arrived after the review: the stored evidence does not know, the live check does.
    const step = await acceptFrom(before);
    expect(step.accepted).not.toContain(issueFor(PAIR).key);
    expect(step.skipped.find((s: any) => s.issueKey === issueFor(PAIR).key).why).toMatch(/already refunded/);
    await recollect(PAIR);
    const r: any = await actions.evaluateRubric({ issueKey: issueFor(PAIR).key });
    expect(r.recommendation).toBe('investigate');
  });

  it('checks the other half again just before accepting, not only when the plan was made', async () => {
    const item = { issueKey: issueFor(PAIR).key, chargeId: disputeFor(PAIR).chargeId, restsOnPair: true, currency: 'USD', refundIds: [] } as never;
    expect(await moneyAlreadyReturned(item)).toBeNull();
    await intake({ ...disputeFor(PAIR), externalId: 'dp_second', chargeId: theOther() });
    expect(await moneyAlreadyReturned(item)).toBeNull();
    [...issues.values()].filter((i) => i.key.startsWith('DSP-')).at(-1)!.status = 'Accepted';
    expect(await moneyAlreadyReturned(item)).toMatch(/only one of the two charges/);
    runSql('UPDATE charges SET amount_refunded = amount WHERE id = ?', theOther());
    expect(await moneyAlreadyReturned(item)).toMatch(/already refunded/);
  });

  it('does not accept a part dispute of it either', async () => {
    const other = theOther();
    runSql("UPDATE charges SET order_id = 'ORD-20265', amount_refunded = amount WHERE id = ?", other);
    runSql('UPDATE incident_impacts SET charge_id = ? WHERE charge_id = ?', disputeFor(PAIR).chargeId, other);
    await intake({ ...disputeFor(PAIR), externalId: 'dp_part', amount: minor(500) });
    const part = [...issues.values()].filter((i) => i.key.startsWith('DSP-')).at(-1)!;
    const r: any = await actions.evaluateRubric({ issueKey: part.key });
    expect(r.recommendation).toBe('investigate');
  });

  it('goes to a person when the other half has an approved refund in another currency', async () => {
    const other = theOther();
    runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at) VALUES ('REF-GB', ?, ?, 2500, 'GBP', 'approved', '2026-12-01 00:00:00.000', '2026-12-01 00:00:00.000')", PAIR, other);
    await recollect(PAIR);
    await intake({ ...disputeFor(PAIR), externalId: 'dp_second' });
    await acceptAll('INC-3');
    expect(statuses()).toEqual(['New', 'New']);
  });
});

describe('a refund of a same-amount charge says nothing about a dropped refund', () => {
  it('does not stop the bulk accept of a dispute that rests on that dropped refund', async () => {
    addCharge('ch_b', FREE[0]!, true);
    await intake(newDispute(FREE[0]!, 'dp_dropped'));
    const step = await acceptAll('INC-1');
    expect(step.skipped).toEqual([]);
    expect(issueFor(FREE[0]!).status).toBe('Accepted');
  });
});

describe('a refund on charge A while charge B is disputed', () => {
  const refund = () => runSql('SELECT status, decline_reason FROM refunds WHERE order_id = ?', FREE[0])[0]!;
  const queue = () => runSql('SELECT status FROM refund_queue WHERE order_id = ?', FREE[0])[0]!.status;
  const onB = () => newDispute(FREE[0]!, 'dp_b', { chargeId: 'ch_b', reasonCode: 'visa-13.1', processorReason: 'product_not_received', networkReasonCode: '13.1' });
  beforeEach(() => {
    addCharge('ch_b', FREE[0]!);
    runSql("UPDATE orders SET ship_status = 'lost', delivered_at = NULL WHERE id = ?", FREE[0]);
  });

  it('is not cancelled on evidence stored before refunds carried their charge', async () => {
    await intake(onB());
    const t = issueFor(FREE[0]!);
    const record = (await readStoredRecord(t.id))!;
    const A = String(runSql('SELECT charge_id FROM refunds WHERE order_id = ?', FREE[0])[0]!.charge_id);
    const meta = { refundId: 'REF-1039', amount: 8900, currency: 'USD', linkedIncident: 'INC-1', linkedDeploy: 'DEP-1' };
    const old = record.evidence.map((e) => (e.type === 'refund' ? { ...e, state: 'completed-before-dispute', meta: { ...meta, amount: e.meta!.amount, refundId: e.meta!.refundId } }
      : e.type === 'processor-refund' ? { ...e, state: 'not-settled', meta: { ...meta, amount: e.meta!.amount, refundId: e.meta!.refundId, chargeId: A } }
      : e.type === 'incident' && e.source.key === 'INC-1' ? { ...e, state: 'caused-dropped-refund' } : e));
    store.set(`record:${t.id}`, { ...record, evidence: old });
    const before = refund();
    await acceptAll('INC-1');
    expect(issueFor('ORD-10001').status).toBe('Accepted');
    expect(t.status).toBe('New');
    expect(refund()).toEqual(before);
  });

  it('is still owed through the queue after the dispute on B is accepted', async () => {
    await act('queueRefunds', { incidentKey: 'INC-1', token: (await cardOf('INC-1')).tokens.refunds });
    await intake(onB());
    expect(queue()).toBe('held');
    issueFor(FREE[0]!).status = 'Accepted';
    const card = await cardOf('INC-1');
    expect(card.held).toMatchObject({ lost: 0, byHand: 1 });
    await act('settleHeld', { incidentKey: 'INC-1', token: card.tokens.held });
    await acceptAll('INC-1');
    expect(queue()).toBe('held');
  });

  it('is released when the dispute on B is won, even though B itself was refunded', async () => {
    await act('queueRefunds', { incidentKey: 'INC-1', token: (await cardOf('INC-1')).tokens.refunds });
    await intake(onB());
    runSql("UPDATE charges SET amount_refunded = amount WHERE id = 'ch_b'");
    issueFor(FREE[0]!).status = 'Won';
    await act('settleHeld', { incidentKey: 'INC-1', token: (await cardOf('INC-1')).tokens.held });
    expect(queue()).toBe('queued');
  });

  it('is left to a person when the queued refund also covers one on charge B', async () => {
    const [a] = runSql('SELECT * FROM refunds WHERE order_id = ?', FREE[0]);
    runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at) VALUES ('REF-B', ?, 'ch_b', 100, 'USD', 'approved', ?, ?)", FREE[0], a!.requested_at, a!.requested_at);
    runSql("INSERT INTO incident_impacts (incident_key, refund_id) VALUES ('INC-1', 'REF-B')");
    await act('queueRefunds', { incidentKey: 'INC-1', token: (await cardOf('INC-1')).tokens.refunds });
    await intake(newDispute(FREE[0]!, 'dp_a'));
    issueFor(FREE[0]!).status = 'Lost';
    const held = async () => (await cardOf('INC-1')).held;
    expect(await held()).toMatchObject({ lost: 0, byHand: 1 });
    // The same when queueing stopped before the second refund was marked as replaced, whatever the amounts.
    runSql("UPDATE refunds SET status = 'approved', decline_reason = NULL WHERE id = 'REF-B'");
    runSql('UPDATE refund_queue SET amount = 100 WHERE order_id = ?', FREE[0]);
    expect(await held()).toMatchObject({ lost: 0, byHand: 1 });
  });

  it('is cancelled in the queue when the dispute is about A', async () => {
    await act('queueRefunds', { incidentKey: 'INC-1', token: (await cardOf('INC-1')).tokens.refunds });
    await intake(newDispute(FREE[0]!, 'dp_a'));
    await acceptAll('INC-1');
    expect(issueFor(FREE[0]!).status).toBe('Accepted');
    expect(queue()).toBe('cancelled');
  });
});

describe('a dispute filed under the wrong checklist before codes were compared', () => {
  it('cannot be submitted, says so, and shows its own code', async () => {
    await demoSite([]);
    await intake({ ...disputeFor('ORD-10252'), reasonCode: 'visa-12.6.1', processorReason: 'duplicate', networkReasonCode: '12.6.2', network: 'visa' });
    const t = issueFor('ORD-10252');
    const r: any = await actions.evaluateRubric({ issueKey: t.key });
    expect(r.recommendation).toBe('investigate');
    expect((await validateSubmit({ issue: { key: t.key, id: t.id } })).result).toBe(false);
    const ctx: any = await actions.getDisputeContext({ issueKey: t.key });
    expect(ctx.reason).toEqual({ label: expect.stringContaining('Visa 12.6.2'), code: 'Visa 12.6.2' });
    expect(JSON.stringify(ctx)).not.toMatch(/12\.6\.1/);
  });
});
