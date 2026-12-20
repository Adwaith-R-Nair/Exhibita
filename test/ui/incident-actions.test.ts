// What a person confirms on an incident, what is then done, and what is then said and recorded must be the same
// thing. Each test presses the buttons of the real page against the real resolvers.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/react', async () => (await import('../support/ui')).forgeReactModule);
vi.mock('@forge/bridge', async () => (await import('../support/ui')).bridgeModule);
vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { findRelatedDisputes } from '../../src/actions';
import { collectAndSave } from '../../src/lib/collect';
import { INCIDENT_PROPERTY } from '../../src/lib/collect-input';
import { readStoredRecord } from '../../src/lib/records';
import { systemicHandler } from '../../src/resolvers/systemic';
import { demoSite, intake, issueFor, newDispute, world } from '../support/demo-site';
import { addIssue, hidden, httpHooks, invoke, issues, kvHooks, reply, runSql, sqlHooks, type FakeIssue } from '../support/forge';
import { bridge, loadPage, mount, settle, uiOptions, type Ui } from '../support/ui';

/* eslint-disable @typescript-eslint/no-explicit-any */
const INC = 'INC-1';
const FEW = ['ORD-10001', 'ORD-10002', 'ORD-10003'];
const LATE = 'ORD-10039';
const R = world.refunds.find((r) => r.orderId === LATE)!;
const HALF = R.amount / 2;

let page: Awaited<ReturnType<typeof loadPage>>;
const call = async (fn: string, payload: unknown = {}, who = {}): Promise<any> => {
  const r = (await invoke(systemicHandler, fn, payload, who)) as any;
  if (r?.__exhibitaError) throw new Error(r.__exhibitaError);
  return r;
};
const card = async (i = INC) => (await call('getView')).clusters.find((c: any) => c.cluster.incidentKey === i);
const queue = async (i = INC) => call('queueRefunds', { incidentKey: i, token: (await card(i)).tokens.refunds });
const open = async () => { const ui = mount(page); await settle(); await ui.click('Incidents', 'Tab'); await settle(); return ui; };
const press = async (ui: Ui, button: string | RegExp, go: string) => { await ui.click(button); const said = dialog(ui); await ui.click(go); await settle(); return said; };
const dialog = (ui: Ui) => { const t = (n: any): string => (typeof n === 'string' ? n : n.children.map(t).join(' ')); return ui.find('Modal').map(t).join(''); };
const audits = (action?: string) => runSql('SELECT actor, action, detail FROM audit_log ORDER BY id').map((a) => ({ actor: a.actor, action: a.action, ...JSON.parse(String(a.detail)) })).filter((a) => !action || a.action === action);
const row = (orderId: string) => runSql('SELECT amount, status, untold FROM refund_queue WHERE order_id = ?', orderId)[0];
const gone = () => runSql("SELECT order_id FROM refund_queue WHERE status = 'cancelled' ORDER BY order_id").map((r) => r.order_id);
const credit = (orders: string[], amount?: number) => { for (const o of orders) runSql(`UPDATE charges SET amount_refunded = ${amount ?? 'amount'} WHERE order_id = ?`, o); };
const notesOn = (i: FakeIssue, text: string) => i.comments.filter((c) => JSON.stringify(c.body).includes(text)).length;
const refuseNotes = () => httpHooks.push((r) => (r.method === 'POST' && /\/comment/.test(r.path) ? reply(403, {}) : undefined));
const failSave = (name: string) => kvHooks.push((op, key) => { if (op === 'set' && String(key).endsWith(name)) throw new Error('storage down'); });
const failSql = (pattern: RegExp) => { let n = 0; sqlHooks.push((t) => { if (pattern.test(t) && n++ === 0) throw new Error('database down'); }); };
const works = () => { httpHooks.length = kvHooks.length = sqlHooks.length = 0; };
/** Make these replaced refunds payable again, as if the run that replaced them had not cancelled them. */
const back = (...orders: string[]) => { for (const o of orders) runSql("UPDATE refunds SET status = 'completed', decline_reason = NULL WHERE order_id = ?", o); };
/** A dispute in the ledger whose work item Jira would not make yet. */
const arriving = async (orderId: string) => {
  httpHooks.push((r) => (r.method === 'POST' && /\/issue(\/bulk)?$/.test(r.path) ? reply(503, {}) : undefined));
  await intake(newDispute(orderId)).catch(() => undefined);
  works();
};
const textOf = (n: any): string => (n?.text ?? '') + (n?.content ?? []).map(textOf).join(' ');
const agree = (id: string, orderId: string, chargeId: string, amount: number, incident = INC) => {
  runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at, completed_at) VALUES (?, ?, ?, ?, 'USD', 'completed', '2026-12-01 00:00:00.000', '2026-12-01 00:00:00.000', '2026-12-01 00:00:00.000')", id, orderId, chargeId, amount);
  runSql('INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES (?, ?, NULL)', incident, id);
};
/** A second charge on the late order, with nothing refunded on it. */
const secondCharge = () => runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) SELECT 'ch_2', order_id, customer_id, amount, currency, charged_at, 0 FROM charges WHERE id = ?", R.chargeId);
/** Leave only these orders among the ones the incident affected. */
const onlyOrders = (...orders: string[]) => runSql(`DELETE FROM incident_impacts WHERE incident_key = 'INC-1' AND refund_id NOT IN (SELECT id FROM refunds WHERE order_id IN (${orders.map(() => '?').join(',')}))`, ...orders);

beforeEach(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  bridge.reset();
  works();
  uiOptions.unmountHiddenTabs = false;
  bridge.handler = systemicHandler as never;
  page ??= await loadPage(() => import('../../src/frontend/systemic'));
});

describe('SCR-2: correcting the queue does only what was confirmed', () => {
  beforeEach(() => demoSite(FEW));

  it('a refund that needs correcting only since the confirmation opened is left alone', async () => {
    await queue();
    const before = row('ORD-10110');
    credit(['ORD-10110'], 1000);
    const ui = await open();
    await ui.click('Correct 1 queued refund');
    credit(['ORD-10111', 'ORD-10112', 'ORD-10113']);
    await ui.click('Correct them');
    await settle();
    expect(gone()).toEqual([]);
    expect(row('ORD-10110')).toEqual(before);
    expect(ui.text()).toContain('changed since you reviewed');
    // What is true now is offered, and can be confirmed.
    await press(ui, 'Correct 4 queued refunds', 'Correct them');
    expect(gone()).toHaveLength(3);
  });

  it('a "Queue" confirmation left open while somebody else queued corrects nothing', async () => {
    const ui = await open();
    await ui.click(/^Queue 247/);
    await queue();
    credit(['ORD-10111', 'ORD-10112']);
    await ui.click('Queue them');
    await settle();
    expect(gone()).toEqual([]);
  });

  it('a credit that arrives between two calls of one run stops the next one', async () => {
    await queue();
    const orders = runSql('SELECT order_id FROM refund_queue ORDER BY order_id').map((r) => String(r.order_id));
    credit(orders.slice(0, 8));
    let calls = 0;
    bridge.hooks.push((key) => { if (key === 'queueRefunds' && ++calls === 2) credit(orders.slice(20, 23)); });
    const ui = await open();
    await press(ui, 'Correct 8 queued refunds', 'Correct them');
    expect(gone()).toEqual(orders.slice(0, 6));
    expect(ui.text()).toContain('6 refunds were lowered to what is owed or taken out');
    expect(ui.text()).toContain('changed since you reviewed');
  });

  it('a long list is finished under one confirmation, with a token for what is left', async () => {
    await queue();
    const orders = runSql('SELECT order_id FROM refund_queue ORDER BY order_id').map((r) => String(r.order_id));
    credit(orders.slice(0, 14));
    const ui = await open();
    await press(ui, 'Correct 14 queued refunds', 'Correct them');
    expect(gone()).toEqual(orders.slice(0, 14));
    expect(new Set(bridge.calls.filter((c) => c.key === 'queueRefunds').map((c) => (c.payload as any).token)).size).toBe(3);
    expect(ui.text()).toContain('14 refunds were lowered to what is owed or taken out');
    expect(ui.text()).not.toContain('did not finish');
  });

  it('replaced refunds that can be paid again are covered by the token as well', async () => {
    await queue();
    const back = (orderId: string) => runSql("UPDATE refunds SET status = 'completed', decline_reason = NULL WHERE order_id = ?", orderId);
    back('ORD-10110');
    const { tokens } = await card();
    back('ORD-10111');
    await expect(call('queueRefunds', { incidentKey: INC, token: tokens.refunds })).rejects.toThrow('changed since you reviewed');
    expect((await card()).unfinished).toBe(2);
  });

  it('the first queue run refuses when a correction its confirmation did not name is needed', async () => {
    failSave(':refundsQueued');
    await queue().catch(() => undefined);
    works();
    const { tokens } = await card();
    runSql('UPDATE refund_queue SET amount = amount + 500 WHERE order_id = ?', LATE);
    await expect(call('queueRefunds', { incidentKey: INC, token: tokens.refunds })).rejects.toThrow('changed since you reviewed');
    await queue();
    expect(row(LATE)).toMatchObject({ amount: R.amount, status: 'queued' });
  });

  it('a retry after a lost answer finishes, whatever was confirmed', async () => {
    const first = (await card()).tokens.refunds;
    const done = await call('queueRefunds', { incidentKey: INC, token: first });
    expect(await call('queueRefunds', { incidentKey: INC, token: first })).toMatchObject({ count: done.count, trackingKey: done.trackingKey });
    credit(['ORD-10110'], 1000);
    const { tokens } = await card();
    await call('queueRefunds', { incidentKey: INC, token: tokens.refunds });
    expect(await call('queueRefunds', { incidentKey: INC, token: tokens.refunds })).toMatchObject({ count: done.count, reduced: 0 });
  });

  it('the tracking ticket can exist before a single refund has been queued or replaced', async () => {
    failSave(':refundsTracking');
    await expect(queue()).rejects.toThrow();
    works();
    expect(row(LATE)).toBeUndefined();
    const ticket = [...issues.values()].find((i) => i.labels.includes('proactive-refund'))!;
    expect(textOf(ticket.description)).not.toContain('Exhibita has cancelled');
    expect(textOf(ticket.description)).toContain('does not confirm that refunds were queued or cancelled');
  });

  it.each([':refundsTracking', ':refundsUnlinked', ':refundsQueued'])('a first run that stopped at saving %s is finished by the same confirmation', async (name) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { tokens } = await card();
    failSave(name);
    await expect(call('queueRefunds', { incidentKey: INC, token: tokens.refunds })).rejects.toThrow();
    works();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect(await call('queueRefunds', { incidentKey: INC, token: tokens.refunds })).toMatchObject({ count: 247 });
    vi.useRealTimers();
    expect([...issues.values()].filter((i) => i.labels.includes('proactive-refund'))).toHaveLength(1);
  });
});

describe('SCR-1: the audit log and the page say what a press really did', () => {
  beforeEach(() => demoSite(FEW));

  it('cancelling replaced refunds is recorded with the refunds cancelled, and never as queueing', async () => {
    await queue();
    back('ORD-10110', 'ORD-10111');
    const before = audits().length;
    const ui = await open();
    await press(ui, 'Cancel 2 replaced refunds', 'Cancel them');
    const refundIds = ['ORD-10110', 'ORD-10111'].map((o) => world.refunds.find((r) => r.orderId === o)!.id);
    expect(audits().slice(before)).toMatchObject([{ action: 'cluster-fix-queue-started', incidentKey: INC, refundIds }, { action: 'cluster-fix-queue', incidentKey: INC, refundIds }]);
    expect(ui.text()).toContain('2 replaced refunds were cancelled.');
  });

  it('and leaves the replaced refunds of another incident to that incident', async () => {
    await queue();
    const other = addIssue('INC', { summary: 'Another incident' }).key;
    const r = world.refunds.find((x) => x.orderId === 'ORD-10111')!;
    runSql('UPDATE refund_queue SET incident_key = ? WHERE order_id = ?', other, r.orderId);
    runSql('UPDATE queue_replaces SET incident_key = ? WHERE order_id = ?', other, r.orderId);
    back('ORD-10110', 'ORD-10111');
    await queue();
    expect([(await card()).unfinished, (await card(other)).unfinished]).toEqual([0, 1]);
  });

  it.each(['before', 'after'])('a failure %s the cancelling loses no record of it, and writes it once', async (when) => {
    await queue();
    back('ORD-10110');
    failSql(when === 'before' ? /INSERT INTO audit_log/ : /UPDATE refunds SET status = 'voided'/);
    await expect(queue()).rejects.toThrow();
    works();
    await queue();
    expect((await card()).unfinished).toBe(0);
    expect(audits('cluster-fix-queue')).toHaveLength(1);
  });

  it('a second person whose press found everything queued is told so, and is not recorded as having queued', async () => {
    const ui = await open();
    await ui.click(/^Queue 247/);
    await call('queueRefunds', { incidentKey: INC, token: (await card()).tokens.refunds }, { accountId: 'ann' });
    bridge.context = { accountId: 'bob' };
    await ui.click('Queue them');
    await settle();
    expect(audits().filter((a) => a.action === 'cluster-queue-refunds').map((a) => a.actor)).toEqual(['ann']);
    expect(ui.text()).toContain('already queued');
  });

  it('correcting a long list adds no queue entry', async () => {
    await queue();
    credit(runSql('SELECT order_id FROM refund_queue ORDER BY order_id LIMIT 8').map((r) => String(r.order_id)), 1000);
    await press(await open(), 'Correct 8 queued refunds', 'Correct them');
    expect(audits('cluster-queue-refunds')).toHaveLength(1);
    expect(audits('cluster-fix-queue')).toHaveLength(8);
  });

  it('queueing says how many refunds it added', async () => {
    const ui = await open();
    await press(ui, 'Queue 247 refunds', 'Queue them');
    expect(ui.text()).toContain('247 refunds were added to the refund queue.');
    expect(audits('cluster-queue-refunds')).toMatchObject([{ incidentKey: INC, count: 247, queued: 247, trackingKey: (await card()).actions.refundsQueued.trackingKey }]);
  });

  it.each<[string, () => void]>([
    ['saving the last step', () => failSave(':refundsQueued')],
    ['cancelling what was replaced', () => failSql(/UPDATE refunds SET status = 'voided'/)],
    ['the audit entry', () => failSql(/INSERT INTO audit_log/)],
    ['writing the queue', () => failSql(/INSERT IGNORE INTO refund_queue/)],
  ])('a run that stopped at %s and was finished by another call is recorded once, with its tracking work item', async (_, stop) => {
    stop();
    await queue().catch(() => undefined);
    works();
    await queue();
    expect(audits('cluster-queue-refunds')).toMatchObject([{ incidentKey: INC, trackingKey: (await card()).actions.refundsQueued.trackingKey }]);
  });

  it('an incident whose id is the start of another one\'s gets an entry of its own', async () => {
    runSql("INSERT INTO audit_log (at, actor, action, issue_key, detail) VALUES ('2026-12-01 00:00:00.000', 'ann', 'cluster-queue-refunds', NULL, ?)", JSON.stringify({ incidentKey: 'INC-9', change: `exhibita-refunds-${issues.get(INC)!.id}0` }));
    await queue();
    expect(audits('cluster-queue-refunds').map((a) => a.incidentKey)).toEqual(['INC-9', INC]);
  });

  it('a second person who files a cost bug that exists is not recorded as having filed it', async () => {
    const file = async (accountId: string, token: string) => call('fileCostBug', { incidentKey: INC, token }, { accountId });
    const { tokens } = await card();
    const { key } = await file('ann', tokens.bug);
    expect(await file('bob', tokens.bug)).toMatchObject({ key });
    expect(audits('cluster-cost-bug')).toMatchObject([{ actor: 'ann', incidentKey: INC, key }]);
  });

  it('a cost bug whose audit entry could not be written is still offered, and the next press records it without a second bug', async () => {
    failSql(/INSERT INTO audit_log/);
    await call('fileCostBug', { incidentKey: INC, token: (await card()).tokens.bug }).catch(() => undefined);
    works();
    expect((await card()).actions).not.toHaveProperty('costBug'); // still offered, so it can be finished
    const { key } = await call('fileCostBug', { incidentKey: INC, token: (await card()).tokens.bug });
    expect(audits('cluster-cost-bug')).toMatchObject([{ incidentKey: INC, key }]);
    expect([...issues.values()].filter((i) => i.labels.includes('dispute-cost'))).toHaveLength(1);
  });

  const by = (accountId: string) => async () => call('queueRefunds', { incidentKey: INC, token: (await card()).tokens.refunds }, { accountId });

  it('CARD-A1: what the run that finishes a stopped one queued itself is recorded too, under who queued it', async () => {
    failSave(':refundsQueued');
    await by('ann')().catch(() => undefined);
    works();
    agree('REF-NEW', 'ORD-10252', world.charges.find((c) => c.orderId === 'ORD-10252')!.id, 500);
    expect(await by('bob')()).toMatchObject({ count: 248, queued: 1 });
    expect(audits('cluster-queue-refunds')).toMatchObject([{ actor: 'ann', queued: 247 }, { actor: 'bob', queued: 1, count: 248 }]);
  });

  it('CARD-A1: who filled the queue is in the log also when that run stopped before its result was written', async () => {
    failSql(/UPDATE refunds SET status = 'voided'/);
    await by('ann')().catch(() => undefined);
    works();
    await by('bob')();
    expect(audits('cluster-queue-refunds-started')).toMatchObject([{ actor: 'ann', incidentKey: INC, refunds: 247 }, { actor: 'bob', refunds: 247, already: 247 }]);
    expect(audits('cluster-queue-refunds')).toMatchObject([{ actor: 'bob', queued: 0, cancelled: 247, count: 247 }]);
  });

  it('CARD-A4: a cost bug or tracking work item made again, because the first was deleted, has an entry of its own', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const twice = async (save: string, label: string, act: () => Promise<any>) => {
      failSave(save);
      await act().catch(() => undefined);
      works();
      const first = [...issues.values()].find((i) => i.labels.includes(label))!.key;
      issues.delete(first);
      vi.setSystemTime(Date.now() + 5 * 60_000);
      const done = await act();
      return [first, done.key ?? done.trackingKey];
    };
    const bugs = await twice(':costBug', 'dispute-cost', async () => call('fileCostBug', { incidentKey: INC, token: (await card()).tokens.bug }));
    const items = await twice(':refundsUnlinked', 'proactive-refund', queue);
    vi.useRealTimers();
    expect(new Set([...bugs, ...items]).size).toBe(4);
    expect([audits('cluster-cost-bug').map((a) => a.key), audits('cluster-tracking-item').map((a) => a.trackingKey)]).toEqual([bugs, items]);
  });

  it('CARD-A5: refunds are recorded as cancelled only once they are, under the person whose press did it', async () => {
    await queue();
    back('ORD-10110', 'ORD-10111');
    const refundIds = ['ORD-10110', 'ORD-10111'].map((o) => world.refunds.find((r) => r.orderId === o)!.id);
    failSql(/UPDATE refunds SET status = 'voided'/);
    await by('ann')().catch(() => undefined);
    works();
    expect((await card()).unfinished).toBe(2);
    expect(audits('cluster-fix-queue')).toEqual([]);
    expect(audits('cluster-fix-queue-started')).toMatchObject([{ actor: 'ann', incidentKey: INC, fix: 'cancel-replaced', refundIds }]);
    await by('bob')();
    expect(audits('cluster-fix-queue')).toMatchObject([{ actor: 'bob', incidentKey: INC, fix: 'cancel-replaced', refundIds }]);
  });
});

describe('SCR-3: refunds that go on hold as they are queued', () => {
  const O = 'ORD-10110';
  beforeEach(async () => {
    await demoSite(FEW);
    await intake(newDispute(O));
    issueFor(O).status = 'Won';
  });

  it('are named in the confirmation, counted in the result, and noted and recorded once', async () => {
    const ui = await open();
    const said = await press(ui, /^Queue 247/, 'Queue them');
    expect(said).toContain(`${O} goes on hold first, because its dispute was won`);
    expect(row(O)).toMatchObject({ status: 'held', untold: null });
    expect(notesOn(issueFor(O), 'on hold')).toBe(1);
    expect(audits('cluster-fix-queue')).toMatchObject([{ incidentKey: INC, orderId: O, fix: 'hold' }]);
    expect(ui.text()).toContain('1 refund was put on hold.');
    const ticket = [...issues.values()].find((i) => i.labels.includes('proactive-refund'))!;
    expect(textOf(ticket.description)).toContain('1 refund was marked for an initial hold');
  });

  it('a note Jira refuses is named on the page', async () => {
    const ui = await open();
    refuseNotes();
    await press(ui, /^Queue 247/, 'Queue them');
    expect(row(O)).toMatchObject({ status: 'held', untold: null });
    expect(ui.text()).toContain(`${issueFor(O).key}: its refund was put on hold, but Jira would not take the note`);
  });

  it('a stop before the note is written leaves it to the next press', async () => {
    failSave(':refundsQueued');
    await queue().catch(() => undefined);
    works();
    expect(row(O)!.status).toBe('held');
    expect(await card()).toMatchObject({ untold: 1 });
    await queue();
    await settle();
    expect(await card()).toMatchObject({ untold: 0 });
    expect(notesOn(issueFor(O), 'on hold')).toBe(1);
  });

  it('more than one call can hold is finished by the next ones', async () => {
    const more = ['ORD-10111', 'ORD-10112', 'ORD-10113', 'ORD-10114', 'ORD-10115', 'ORD-10116', 'ORD-10117'];
    for (const o of more) { await intake(newDispute(o)); issueFor(o).status = 'Won'; }
    const ui = await open();
    const said = await press(ui, /^Queue 247/, 'Queue them');
    expect(said).toContain('go on hold first, because their disputes were won');
    for (const o of [O, ...more]) expect([o, row(o)!.status, notesOn(issueFor(o), 'on hold')]).toEqual([o, 'held', 1]);
    expect(ui.text()).toContain('8 refunds were put on hold.');
    const ticket = [...issues.values()].find((i) => i.labels.includes('proactive-refund'))!;
    expect(textOf(ticket.description)).toContain('8 refunds were marked for an initial hold');
    expect(audits('cluster-queue-refunds')).toHaveLength(1);
    // CARD-A6: nothing was missing, so nothing is said or marked as left behind by an earlier run.
    expect(ui.text()).not.toContain('missing audit entry');
    expect(audits('cluster-fix-queue').map((a) => a.recordedLater)).toEqual(Array(8).fill(undefined));
  });

  it('CARD-A6: what another press left unwritten is still said to have been missing', async () => {
    for (const o of ['ORD-10111', 'ORD-10112', 'ORD-10113', 'ORD-10114', 'ORD-10115', 'ORD-10116', 'ORD-10117']) { await intake(newDispute(o)); issueFor(o).status = 'Won'; }
    await queue(); // one call, and the page that made it was closed
    expect(await card()).toMatchObject({ untold: 2 });
    const ui = await open();
    await press(ui, 'Settle held refunds', 'Settle them');
    expect(ui.text()).toContain('The missing audit entry and notes for 2 refunds were written.');
    expect(audits('cluster-fix-queue').filter((a) => a.recordedLater)).toHaveLength(2);
  });
});

describe('SCR-4: a refund already decided on is not offered for queueing again', () => {
  beforeEach(async () => { await demoSite(FEW); onlyOrders(...FEW, LATE); });
  const stopped = async () => { failSave(':refundsQueued'); await queue().catch(() => undefined); works(); };
  const heldInPart = async () => {
    await stopped();
    await intake(newDispute(LATE));
    issueFor(LATE).status = 'Won';
    credit([LATE], 1000);
  };

  it('when a person cancelled it', async () => {
    await heldInPart();
    const ui = await open();
    expect(ui.has('Queue 1 refund')).toBe(false); // it is on hold, and listed there
    await press(ui, 'Cancel this refund', 'Cancel it');
    expect(ui.text()).toContain(`The refund for ${LATE} was cancelled.`);
    expect(ui.has('Queue 1 refund')).toBe(false);
    expect((await card()).toQueue).toMatchObject({ refunds: 0 });
  });

  it('when a person released it', async () => {
    await heldInPart();
    const ui = await open();
    await press(ui, 'Release $79.00', 'Release it');
    expect(row(LATE)).toMatchObject({ amount: 7900, status: 'queued' });
    expect(ui.has('Queue 1 refund')).toBe(false);
  });

  it('but a refund agreed since is listed to be paid by hand, not offered to a queue that cannot take it', async () => {
    await heldInPart();
    await press(await open(), 'Cancel this refund', 'Cancel it');
    secondCharge();
    agree('REF-LATE', LATE, 'ch_2', 1500);
    expect(await card()).toMatchObject({ toQueue: { refunds: 0 }, notQueued: [{ orderId: LATE, amount: '$15.00' }] });
  });

  it('and one an earlier run queued is said to be in the queue already', async () => {
    await stopped();
    const ui = await open();
    const said = await press(ui, 'Queue 1 refund', 'Queue them');
    expect(said).not.toContain('Adds 1 customer');
    expect(said).toContain('an earlier run already queued');
    expect(ui.text()).toContain('1 refund queued');
    expect(ui.text()).not.toContain('added to the refund queue');
  });

  it('CARD-A3: one that cannot be raised any more is counted for what it will hold, and the later refund is listed by hand first', async () => {
    await stopped();
    credit([LATE], 1000);
    secondCharge();
    agree('REF-LATE', LATE, 'ch_2', 1500);
    const before = await card();
    expect(before).toMatchObject({ toQueue: { refunds: 1, customers: 1, total: '$79.00', already: 1 }, notQueued: [{ orderId: LATE, amount: '$15.00' }], labels: { owed: '$94.00' } });
    const ui = await open();
    const said = await press(ui, 'Queue 1 refund', 'Queue them');
    expect(said).toContain('$79.00');
    expect(said).not.toContain('$94.00');
    expect(row(LATE)).toMatchObject({ amount: 7900, status: 'queued' });
    expect((await card()).notQueued).toEqual(before.notQueued);
  });

  it('CARD-A3: nor is a later refund in another currency counted, whichever comes first', async () => {
    await stopped();
    for (const id of ['A-FIRST', 'Z-LAST']) {
      agree(id, LATE, R.chargeId, 1500);
      runSql("UPDATE refunds SET currency = 'EUR' WHERE id = ?", id);
      expect(await card(), id).toMatchObject({ toQueue: { refunds: 1, total: '$89.00', already: 1 }, notQueued: [{ orderId: LATE, amount: '€15.00' }] });
      runSql('DELETE FROM refunds WHERE id = ?', id);
      runSql('DELETE FROM incident_impacts WHERE refund_id = ?', id);
    }
  });

  it('CARD-A3: while one nothing was credited on is raised, and its whole amount is confirmed', async () => {
    await stopped();
    secondCharge();
    agree('REF-LATE', LATE, 'ch_2', 1500);
    const said = await press(await open(), 'Queue 1 refund', 'Queue them');
    expect(said).toContain('$104.00');
    expect(row(LATE)).toMatchObject({ amount: 10400 });
    expect((await card()).notQueued).toEqual([]);
  });
});

describe('SCR-5: a dispute whose evidence was not read', () => {
  const unread = async (orderId = LATE) => {
    httpHooks.push((r) => (/wiki/.test(r.path) ? reply(503, {}) : undefined));
    await intake(newDispute(orderId)).catch(() => undefined);
    works();
  };
  /** Every dispute accepted, and nothing left to cancel on them. */
  const closeAll = async () => {
    const reviewed = (await card()).plan.accept.map(({ issueKey, token }: any) => ({ issueKey, token }));
    expect(await call('acceptStep', { incidentKey: INC, reviewed })).toMatchObject({ remaining: 0, skipped: [] });
  };
  beforeEach(() => demoSite(FEW));

  it('is said on the page, and keeps its incident from looking closed', async () => {
    await unread();
    const ui = await open();
    expect(ui.text()).toContain('1 dispute is not counted here, because the evidence has not all been read.');
    await press(ui, /^Accept 3/, 'Accept them');
    expect(issueFor(LATE).status).toBe('New');
    expect(ui.text()).not.toContain('All disputes closed');
    expect(ui.text()).toContain('1 open dispute not read yet');
    await ui.click('File cost bug');
    expect(dialog(ui)).toContain('1 dispute on an order this incident affected is not counted');
  });

  it('says nothing on an incident it has nothing to do with', async () => {
    await closeAll();
    runSql('DELETE FROM incident_impacts WHERE refund_id = ?', R.id);
    await unread();
    const ui = await open();
    expect(ui.text()).toContain('All disputes closed');
    expect(ui.text()).toContain('1 dispute is not counted here');
  });

  it('is not counted for someone who cannot see it, and nothing suggests to them that everything is closed', async () => {
    await closeAll();
    await unread();
    hidden.add(issueFor(LATE).key);
    const ui = await open();
    expect(ui.text()).not.toContain('not counted here');
    expect(ui.text()).not.toContain('All disputes closed');
    expect(ui.text()).not.toContain('Every dispute you can see is closed');
    expect(ui.text()).toContain('No dispute left to accept together');
    expect(JSON.stringify(await call('getView'))).not.toContain(issueFor(LATE).key);
  });

  it('CARD-A2: nor does its incident look closed while Jira has not made the work item yet', async () => {
    await closeAll();
    await arriving(LATE);
    expect(runSql('SELECT issue_key FROM disputes WHERE order_id = ?', LATE)[0]!.issue_key).toMatch(/^pending/);
    const ui = await open();
    expect(ui.text()).not.toContain('All disputes closed');
    expect(ui.text()).toContain('No dispute left to accept together');
    expect((await card()).unread).toEqual([]); // it has no work item to name
    runSql('DELETE FROM incident_impacts WHERE refund_id = ?', R.id);
    expect((await open()).text()).toContain('All disputes closed');
  });

  it('a closed one is left out of the count, but leaves nothing open', async () => {
    await closeAll();
    await unread();
    issueFor(LATE).status = 'Won';
    const ui = await open();
    expect(ui.text()).toContain('1 dispute is not counted here');
    expect(ui.text()).toContain('All disputes closed');
  });
});

describe('SCR-6 and SCR-8: what accepting and cancelling did', () => {
  it('is said when the card is gone', async () => {
    await demoSite(['ORD-10001']);
    issueFor('ORD-10001').status = 'Lost';
    const ui = await open();
    await press(ui, /^Cancel 1 refund still owed/, 'Cancel them');
    expect(ui.text()).toMatch(/The last action on it: \| .*1 refund still owed on closed disputes was cancelled/);
  });

  it('is said on a card that stays, in both numbers', async () => {
    await demoSite(FEW);
    issueFor('ORD-10003').status = 'Lost';
    const ui = await open();
    await press(ui, /^Accept 2/, 'Accept them');
    expect(ui.text()).toContain('2 disputes were accepted, and 2 refunds still owed on them were cancelled.');
    expect(ui.text()).toContain('1 refund still owed on closed disputes was cancelled.');
  });

  it('a tracking ticket cannot direct a second refund after a later dispute settles the order', async () => {
    await demoSite(FEW);
    onlyOrders(...FEW, LATE);
    const { trackingKey } = await queue();
    expect(row(LATE)!.status).toBe('queued');
    await intake(newDispute(LATE));
    expect(row(LATE)!.status).toBe('held');
    const ui = await open();
    await press(ui, /^Accept 4/, 'Accept them');
    expect(row(LATE)!.status).toBe('cancelled');

    const ticket = issues.get(trackingKey)!;
    const body = textOf(ticket.description);
    expect(body).not.toMatch(/Refunding them now|has not disputed|First orders|Exhibita has cancelled/);
    expect(body).not.toContain(LATE);
    expect(ticket.summary).toContain('at review');
    expect(body).toContain('Do not pay from this ticket');
    expect(body).toMatch(/current refund queue.*disputes.*processor/i);
  });

  it('counts a queued refund that was taken out', async () => {
    await demoSite(FEW);
    await queue();
    await intake(newDispute(LATE));
    const ui = await open();
    await press(ui, /^Accept 4/, 'Accept them');
    expect(row(LATE)!.status).toBe('cancelled');
    expect(ui.text()).toContain('1 refund was taken out of the refund queue.');
  });

  it('says so when somebody else did it first', async () => {
    await demoSite(FEW);
    for (const o of FEW) issueFor(o).status = 'Lost';
    const ui = await open();
    await ui.click(/^Cancel 3 refunds still owed/);
    await call('acceptStep', { incidentKey: INC, reviewed: FEW.map((o) => ({ issueKey: issueFor(o).key, token: '' })) });
    await ui.click('Cancel them');
    await settle();
    expect(ui.text()).toContain('Nothing left to do');
  });

  it('PAGES-10: a filed bug is named although the incident left the list', async () => {
    await demoSite(FEW);
    const view = await call('getView');
    const ui = await open();
    bridge.hooks.push((key) => (key === 'getView' ? { result: { ...view, clusters: [] } } : undefined));
    await press(ui, 'File cost bug', 'File it');
    expect(ui.text()).toContain('No incident clusters');
    expect(ui.text()).toMatch(/The last action on it: .*Cost bug filed \| [^|]*DEP-\d+/);
  });

  it('SCR-8: a lost dispute whose note failed is not called accepted, and an accepted one is', async () => {
    await demoSite(FEW);
    issueFor('ORD-10003').status = 'Lost';
    const ui = await open();
    refuseNotes();
    await press(ui, /^Accept 2/, 'Accept them');
    const [a, b, lost] = FEW.map((o) => issueFor(o).key);
    const said = ui.text().match(/DSP-\d+(, DSP-\d+)*: [^|]*the note/g)!.join('\n');
    expect(said).toContain(`${lost}: what was still owed on it was cancelled`);
    expect(said).toContain(`${[a, b].sort().join(', ')}: accepted, and the refunds were settled`);
  });
});

describe('SCR-7, SCR-9 and SCR-12: what the card and the confirmation count', () => {
  it('SCR-7: refunds on disputes already closed are counted apart from those on the disputes to accept', async () => {
    await demoSite(FEW);
    issueFor('ORD-10003').status = 'Lost';
    const ui = await open();
    const { key } = issueFor('ORD-10003');
    expect(ui.text()).toContain(`1 refund is still owed on a dispute already accepted or lost (${key}).`);
    await ui.click(/^Accept 2/);
    expect(dialog(ui)).toContain('cancels the 2 stuck refunds on those payments');
    expect(dialog(ui)).toContain(`also cancels 1 refund still owed on a dispute already accepted or lost (${key}), and posts a note there`);
  });

  it('SCR-9: a dispute waiting for the network is not listed for a decision', async () => {
    await demoSite(FEW);
    await intake(newDispute('ORD-10252', 'dp_f', { networkReasonCode: '13.1', processorReason: 'product_not_received', reasonCode: 'visa-13.1' }));
    const issue = issueFor('ORD-10252');
    issue.status = 'Submitted';
    agree('REF-N', 'ORD-10252', world.charges.find((c) => c.orderId === 'ORD-10252')!.id, 500);
    await collectAndSave({ id: issue.id, key: issue.key }, (await readStoredRecord(issue.id))!, 'DSP');
    const ui = await open();
    expect(ui.text()).toContain('1 dispute already submitted');
    expect(ui.text()).not.toContain('separate decision');
  });

  it('SCR-12: one customer is written in the singular, on the card and in the tracking work item', async () => {
    await demoSite(FEW);
    onlyOrders(...FEW, LATE);
    const ui = await open();
    expect(ui.text()).toContain('has not disputed yet');
    await press(ui, 'Queue 1 refund', 'Queue them');
    const item = [...issues.values()].find((i) => /^Proactive refunds/.test(i.summary))!;
    expect(item.summary).toBe('Proactive refunds for INC-1: 1 customer, $89.00 at review');
    expect(textOf(item.description)).toContain('1 customer was affected by INC-1 at the time of review.');
  });
});

describe('SCR-10 and SCR-11: a refund that may have been paid already', () => {
  /** The second incident's only customer left has a refund that a credit may or may not have paid. */
  const seam = async () => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    runSql('UPDATE refunds SET amount = ? WHERE id = ?', HALF, R.id);
    const other = addIssue('INC', { summary: 'A second refund incident' });
    other.properties[INCIDENT_PROPERTY] = structuredClone(issues.get(INC)!.properties[INCIDENT_PROPERTY]);
    for (const o of ['ORD-10004', 'ORD-10005']) {
      runSql('UPDATE incident_impacts SET incident_key = ? WHERE refund_id = ?', other.key, world.refunds.find((x) => x.orderId === o)!.id);
      await intake(newDispute(o));
    }
    agree('REF-B', LATE, R.chargeId, HALF, other.key);
    await queue();
    credit([LATE], HALF);
    return other.key;
  };

  it('SCR-10: is never called nothing, on the card, the banner, the cost bug or in the agent\'s answer', async () => {
    const other = await seam();
    const c = await card(other);
    expect(c).toMatchObject({ blast: { customersNotYetDisputed: 1 }, labels: { owed: 'up to $44.50 to be checked' } });
    const ui = await open();
    expect(ui.text()).toContain('owed up to $44.50 to be checked');
    expect(ui.text()).not.toContain('owed nothing');
    const { key } = await call('fileCostBug', { incidentKey: other, token: c.tokens.bug });
    expect(textOf(issues.get(key)!.description)).toContain('1 customer has not disputed yet, owed up to $44.50 to be checked');
    expect(JSON.stringify(await findRelatedDisputes({ issueKey: issueFor('ORD-10004').key } as never))).toContain('up to $44.50 to be checked');
  });

  it('SCR-11: the tracking work item gives a reason that is true, and names the one to check', async () => {
    const other = await seam();
    secondCharge();
    agree('REF-C', LATE, 'ch_2', 1200, other);
    const charge = world.charges.find((c) => c.orderId === 'ORD-10110')!.id;
    runSql('UPDATE charges SET amount = amount + 500 WHERE id = ?', charge); // room for both refunds
    agree('REF-D', 'ORD-10110', charge, 500, other);
    expect((await card(other)).labels.owed).toBe('$17.00, and up to $44.50 to be checked');
    const { trackingKey } = await queue(other);
    const text = textOf(issues.get(trackingKey)!.description);
    expect(text).not.toContain('another currency');
    expect(text).not.toContain('Pay these by hand');
    expect(text).toMatch(/These refunds were outside the queue at review\. Check each balance before any manual payment\..*ORD-10039.*\$12\.00/);
    expect(text).toMatch(/Check at the processor before paying.*ORD-10039.*up to \$44\.50/);
  });
});

describe('whatever the state, a card agrees with itself and with Jira', () => {
  /** A count and its noun, or its verb, in different numbers. */
  const WRONG_NUMBER = [
    /(?<![-\w.,$:/])1 (?!of )(?:(?!dispute\b|refund\b|customer\b|hour\b|day\b)[a-z]+ ){0,3}(?:disputes|refunds|customers|hours|days)\b/,
    /(?<![-\w.,$:/])(?:0|[2-9]|\d{2,}) (?!of |the )(?:(?!disputes\b|refunds\b|customers\b)[a-z]+ ){0,2}(?:dispute|refund|customer|hour|day)\b/,
    // "Refunds held for 1 won dispute go back" is right: the refunds go.
    /(?<![-\w.,$:/]|held for )1 (?:[a-z]+ ){0,2}(?:dispute|refund|customer) (?:have|are|were|go|need)\b/,
    /(?<![-\w.,$:/])(?:0|[2-9]|\d{2,}) (?:[a-z]+ ){0,2}(?:disputes|refunds|customers) (?:has|is|was|goes|needs)\b/,
    /(?<![-\w.,$:/])1 customer \| owed [^|]*\| have\b/,
    /(?<![-\w.,$:/])(?:0|[2-9]|\d{2,}) customers \| owed [^|]*\| has\b/,
  ];
  const sound = (text: string, state: string) => {
    for (const wrong of WRONG_NUMBER) expect(text.match(wrong)?.[0] ?? null, `${state}: ${text}`).toBeNull();
    if (/owed nothing/.test(text)) expect(text, state).not.toContain('Check before paying');
    if (/All disputes closed|Every dispute you can see is closed/.test(text)) expect(text, state).not.toMatch(/not read yet|already submitted|separate decision|Accept \d/);
    expect(text, state).not.toMatch(/undefined|NaN|\[object|The last action on it: \| (?:No incident|Assumptions|$)/);
  };
  /** The page, then each confirmation it offers, opened and closed again. */
  const readAll = async (ui: Ui, state: string) => {
    sound(ui.text(), state);
    for (const b of ui.find('Button').filter((x) => !x.props.isDisabled)) {
      const label = [b.props.children].flat().join('');
      if (/^(See the incident|Try again)/.test(label)) continue;
      await ui.click(label);
      expect(dialog(ui), `${state}, ${label}`).not.toBe('');
      sound(dialog(ui), `${state}, ${label}`);
      await ui.click('Cancel');
    }
  };
  /** What Jira and the records say, not what the page was sent: disputes on this incident's orders that are not closed, or have no work item yet. */
  const stillOpen = () =>
    runSql("SELECT DISTINCT d.issue_key FROM disputes d JOIN refunds r ON r.order_id = d.order_id JOIN incident_impacts i ON i.refund_id = r.id WHERE i.incident_key = 'INC-1'")
      .map((r) => String(r.issue_key)).filter((key) => !/^(Won|Lost|Accepted)$/.test(issues.get(key)?.status ?? 'arriving'));

  const unread = async (orderId: string) => {
    httpHooks.push((r) => (/wiki/.test(r.path) ? reply(503, {}) : undefined));
    await intake(newDispute(orderId)).catch(() => undefined);
    works();
  };
  const submitted = async () => {
    await intake(newDispute('ORD-10252', 'dp_f', { networkReasonCode: '13.1', processorReason: 'product_not_received', reasonCode: 'visa-13.1' }));
    const issue = issueFor('ORD-10252');
    agree('REF-N', 'ORD-10252', world.charges.find((c) => c.orderId === 'ORD-10252')!.id, 500);
    await collectAndSave({ id: issue.id, key: issue.key }, (await readStoredRecord(issue.id))!, 'DSP');
    return issue;
  };
  const accept = async () => {
    const c = await card();
    await call('acceptStep', { incidentKey: INC, reviewed: [...c.plan.accept, ...c.repairs.map((issueKey: string) => ({ issueKey, token: '' }))].map(({ issueKey, token }: any) => ({ issueKey, token })) });
  };
  const status = (orderId: string, to: string) => { issueFor(orderId).status = to; };

  it.each<[string, () => Promise<unknown>]>([
    ['new', async () => undefined],
    ['one customer left', async () => onlyOrders(...FEW, LATE)],
    ['one customer left, whose refund may have been paid', async () => { onlyOrders(...FEW, LATE); agree('REF-B', LATE, R.chargeId, R.amount, 'INC-9'); await queue(); credit([LATE]); }],
    ['queued', queue],
    ['queued, one to lower', async () => { await queue(); credit(['ORD-10110'], 1000); }],
    ['queued, one replaced refund back', async () => { await queue(); runSql("UPDATE refunds SET status = 'completed' WHERE order_id = 'ORD-10110'"); }],
    ['queue run stopped', async () => { failSave(':refundsQueued'); await queue().catch(() => undefined); works(); }],
    ['queue run stopped after a hold', async () => { await intake(newDispute(LATE)); status(LATE, 'Won'); failSave(':refundsQueued'); await queue().catch(() => undefined); works(); }],
    ['one won before queueing', async () => { await intake(newDispute(LATE)); status(LATE, 'Won'); }],
    ['one on hold and open', async () => { await queue(); await intake(newDispute(LATE)); }],
    ['one on hold and won', async () => { await queue(); await intake(newDispute(LATE)); status(LATE, 'Won'); }],
    ['one on hold, won and partly paid', async () => { await queue(); await intake(newDispute(LATE)); status(LATE, 'Won'); credit([LATE], 1000); }],
    ['one lost', async () => status('ORD-10003', 'Lost')],
    ['all lost', async () => FEW.forEach((o) => status(o, 'Lost'))],
    ['all accepted', accept],
    ['all accepted, one unread', async () => { await accept(); await unread(LATE); }],
    ['all accepted, one unread and hidden', async () => { await accept(); await unread(LATE); hidden.add(issueFor(LATE).key); }],
    ['all accepted, one still arriving', async () => { await accept(); await arriving(LATE); }],
    ['one hidden, the rest accepted, one still arriving', async () => { await accept(); hidden.add(issueFor('ORD-10001').key); await arriving(LATE); }],
    ['queue run stopped, then a credit and another refund', async () => { failSave(':refundsQueued'); await queue().catch(() => undefined); works(); credit([LATE], 1000); secondCharge(); agree('REF-LATE', LATE, 'ch_2', 1500); }],
    ['two unread', async () => { await unread(LATE); await unread('ORD-10110'); }],
    ['one to decide', submitted],
    ['one submitted', async () => { (await submitted()).status = 'Submitted'; }],
    ['all accepted, one submitted', async () => { (await submitted()).status = 'Submitted'; await accept(); }],
    ['one hidden', async () => hidden.add(issueFor('ORD-10001').key)],
    ['one hidden, the rest accepted', async () => { hidden.add(issueFor('ORD-10001').key); status('ORD-10002', 'Accepted'); status('ORD-10003', 'Accepted'); }],
  ])('%s', async (state, arrange) => {
    await demoSite(FEW);
    await arrange();
    const ui = await open();
    await readAll(ui, state);
    if (stillOpen().length > 0) expect(ui.text(), state).not.toMatch(/All disputes closed|is closed/);
    for (const c of (await call('getView')).clusters) {
      const waiting = c.disputes.filter((d: any) => /^Submitted/.test(d.status)).map((d: any) => d.issueKey);
      expect(c.plan.review.map((r: any) => r.issueKey).filter((k: string) => waiting.includes(k)), state).toEqual([]);
    }
  });

  it('every count on it is written in the right number, for one and for two', async () => {
    await demoSite(FEW);
    const view = await call('getView');
    const [base] = view.clusters;
    const keys = (n: number, from = 900) => Array.from({ length: n }, (_, i) => `DSP-${from + i}`);
    const orders = (n: number) => keys(n).map((k) => k.replace('DSP', 'ORD'));
    const made = (n: number, queuedNow: boolean, toAccept: boolean) => ({
      ...base,
      disputes: base.disputes.slice(0, 2),
      blast: { disputesSoFar: n, customersNotYetDisputed: n, analystHoursSavedByBulkAccept: n },
      plan: { ...base.plan, review: keys(n).map((issueKey) => ({ issueKey, why: 'a reason' })) },
      openToAccept: toAccept ? n : 0,
      repairs: keys(n), pendingRepairs: n, refundsOnAccept: n, refundsToCancel: 2 * n, awaitingNetwork: n,
      toQueue: { refunds: 2 * n, customers: n, total: '$1.00', already: n, holdFirst: orders(n) },
      queueFixes: { hold: n, unclear: n, reduce: n }, unfinished: n, untold: n, queuedRefunds: n, heldRefunds: n,
      held: { open: n, won: n, lost: n, credited: n, person: n, byHand: n },
      byHand: orders(n).map((orderId) => ({ orderId, issueKeys: ['DSP-1'], why: 'a reason', amount: '$2.00', release: '$1.00', token: 't' })),
      notQueued: orders(n).flatMap((orderId) => [{ orderId, amount: '$1.00' }, { orderId, amount: '$1.00', why: 'a reason' }]),
      cancelledUnpaid: orders(n).map((orderId) => ({ orderId, amount: '$1.00', unsure: true })),
      unread: keys(n, 950).map((issueKey) => ({ issueKey, done: false })), unreadOpen: true,
      actions: queuedNow ? { refundsQueued: { at: '', count: n, trackingKey: 'SUP-1', unlinked: keys(n) } } : {},
    });
    for (const n of [1, 2, 7]) for (const queuedNow of [false, true]) for (const toAccept of [false, true]) {
      bridge.hooks.length = 0;
      bridge.hooks.push((key) => (key === 'getView' ? { result: { ...view, unread: n, clusters: [made(n, queuedNow, toAccept)] } } : undefined));
      const ui = await open();
      await readAll(ui, `${n}, ${queuedNow ? 'queued' : 'not queued'}, ${toAccept ? 'to accept' : 'none to accept'}`);
    }
  });
});
