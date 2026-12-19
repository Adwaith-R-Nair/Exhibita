// Random stories about a small site: three orders, up to four incidents, several charges in two currencies, or
// payments taken twice. Whatever is pressed and whatever arrives, in any order, nothing payable is more than what is
// owed, nothing owed is out of sight, and nothing the app does to a refund changes what is left on its charge.
// What is owed is counted here by its own sums: agreed, less credited, less what accepted and lost disputes returned.
// money-model.test.ts tells longer stories about one order.
//
// MODEL_SEEDS=400 runs a long sweep, MODEL_FROM=1234 MODEL_SEEDS=1 replays one story, and -t picks one kind.

import { describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { leftOn } from '../../src/core/account';
import { collectAndSave } from '../../src/lib/collect';
import { readStoredRecord } from '../../src/lib/records';
import { orderAccounts } from '../../src/lib/store';
import { demoSite, intake, newDispute, world } from '../support/demo-site';
import { issues, runSql, sqlHooks, store } from '../support/forge';
import { accounted, call, cardOf, cards, cents, random, secondIncident, type Card } from '../support/money';

const SEEDS = Number(process.env.MODEL_SEEDS ?? 4);
const FROM = Number(process.env.MODEL_FROM ?? 0);

/** What can happen in a kind of story, besides what always can. */
interface Kind {
  /** Payments taken twice: the two halves are owed back once, and refunds and disputes can be on either. */
  pairs?: boolean;
  /** Disputes that name no charge, another order or another currency. */
  odd?: boolean;
  /** Database writes fail. */
  failing?: boolean;
  /** The released version filled the queue before. */
  released?: boolean;
  /** How a dispute ended is corrected later. */
  corrected?: boolean;
  /** One order only (two when disputes name the other), and its disputes end, are acted on, and are corrected before the random part: left to chance, that is rare. */
  oneOrder?: boolean;
  /** Two people press at once. */
  together?: boolean;
  /** The processor pays part of a charge with several refunds, also after one was queued; some refunds were only asked for. */
  credits?: boolean;
  /** Every order has a second charge in the same currency, so that one queued refund is on both. */
  several?: boolean;
  /** The processor returns more than was agreed on a charge, up to all of it, and its total also goes down again. */
  totals?: boolean;
  /** Refunds are recorded on a charge, or on both halves of a payment, for more than it was, such as one that is recorded again. */
  again?: boolean;
  /** Most disputes name another order than the one their charge is for. */
  names?: boolean;
  /** The released version accepted disputes too, and cancelled what it then took for settled. */
  acceptedBefore?: boolean;
}
const KINDS: [string, Kind][] = [
  ['several charges and currencies', {}],
  ['disputes that name the wrong thing', { odd: true }],
  ['failing writes and corrected outcomes', { failing: true, corrected: true }],
  ['a queue the released version filled', { released: true }],
  ['corrected outcomes, and credits nobody can place', { corrected: true, credits: true, oneOrder: true }],
  ['corrected outcomes of disputes that name the wrong thing', { corrected: true, odd: true, oneOrder: true }],
  ['a queue the released version filled, and corrected outcomes', { released: true, corrected: true, oneOrder: true }],
  ['two presses at once', { together: true }],
  ['credits nobody can place', { credits: true }],
  ['payments taken twice, failing writes and corrected outcomes', { pairs: true, failing: true, corrected: true }],
  ['payments taken twice, with credits on either half', { pairs: true, credits: true }],
  ['one queued refund over two charges, and corrected outcomes', { several: true, corrected: true, oneOrder: true }],
  ['one queued refund over two charges, and totals that go up and down', { several: true, totals: true, credits: true }],
  ['one queued refund over two charges, totals and corrected outcomes', { several: true, totals: true, corrected: true, oneOrder: true }],
  ['payments taken twice, corrected and released', { pairs: true, corrected: true, oneOrder: true }],
  ['refunds recorded again', { again: true }],
  ['refunds recorded again, totals and corrected outcomes', { again: true, totals: true, corrected: true, oneOrder: true }],
  ['disputes that name another order, and corrected outcomes', { names: true, corrected: true, oneOrder: true }],
  ['disputes the released version accepted', { released: true, acceptedBefore: true, corrected: true }],
  ['disputes the released version accepted on payments taken twice', { released: true, acceptedBefore: true, pairs: true, corrected: true }],
  ['refunds recorded again after the released version', { released: true, acceptedBefore: true, again: true }],
  ['one queued refund over two charges, credits nobody can place and corrected outcomes', { several: true, credits: true, corrected: true, oneOrder: true }],
  ['payments taken twice, and disputes that name another order', { pairs: true, names: true, corrected: true, oneOrder: true }],
  ['payments taken twice, with refunds recorded on both halves', { pairs: true, again: true }],
  ['payments taken twice, with refunds on both halves, credits and corrected outcomes', { pairs: true, again: true, credits: true, corrected: true, oneOrder: true }],
];

/** Orders whose disputes keep each incident on the page, two for each. */
const OTHERS = ['ORD-10001', 'ORD-10002', 'ORD-10004', 'ORD-10005', 'ORD-10006', 'ORD-10007'];
/** Orders with a dropped refund and no dispute: the stories are about these. */
const ORDERS = [...new Set(world.refunds.filter((r) => !world.disputes.some((d) => JSON.stringify(d.payload).includes(r.orderId))).map((r) => r.orderId))].slice(0, 3);
const CURRENCIES = ['USD', 'EUR'];
const ENDED = ['Won', 'Lost', 'Accepted'];
const RETURNED = ['Lost', 'Accepted'];

interface Dispute { id: string; order: string; /** The other order it names. */ names: string | null; charge: string; amount: number; currency: string; /** Its record shows which charge and how much. */ known: boolean }
/** A payment: one charge, or both halves of one taken twice. */
interface Payment { charge: string; half: string | null; order: string; currency: string; size: number; agreed: number; credited: number; /** The processor's total on each charge. */ totals: Map<string, number> }
interface Row { incident: string; order: string; amount: number; currency: string; status: string }

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const currencyOf = (amount: string) => (amount.includes('€') ? 'EUR' : 'USD');
const count = (sql: string, ...params: unknown[]) => Number(runSql(sql, ...(params as never[]))[0]!.n);
const queueRows = (): Row[] =>
  runSql(`SELECT incident_key, order_id, amount, currency, status FROM refund_queue WHERE order_id IN (${ORDERS.map(() => '?').join(', ')}) ORDER BY order_id, incident_key`, ...ORDERS)
    .map((r) => ({ incident: String(r.incident_key), order: String(r.order_id), amount: Number(r.amount), currency: String(r.currency), status: String(r.status) }));
/** What the app counts as left on each order's charges, before what a dispute returned is written down. */
const leftNow = async () => [...(await orderAccounts(ORDERS)).values()].map((a) => [a.orderId, sum(a.balances.map((b) => leftOn({ ...a, disputes: [] }, b)))]);

/** One random story. Returns what went wrong, with the steps that led there; empty when the money adds up. */
async function story(seed: number, kind: Kind): Promise<string[]> {
  const r = random(seed * 7919 + 13);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const log: string[] = [];
  const wrong: string[] = [];

  // The site: three incidents that dropped refunds, each with two disputed orders, and three orders to tell about.
  await demoSite(OTHERS.slice(0, 2));
  const incidents = ['INC-1', await secondIncident(OTHERS.slice(2, 4)), await secondIncident(OTHERS.slice(4, 6))];
  runSql(`DELETE FROM incident_impacts WHERE refund_id IS NOT NULL AND refund_id NOT IN (SELECT id FROM refunds WHERE order_id IN (${OTHERS.map(() => '?').join(', ')}))`, ...OTHERS);
  for (const o of ORDERS) runSql('DELETE FROM refunds WHERE order_id = ?', o);
  runSql('UPDATE orders SET customer_id = (SELECT customer_id FROM orders WHERE id = ?) WHERE id = ?', ORDERS[0]!, ORDERS[1]!);
  const payments: Payment[] = [];
  const addCharge = (id: string, like: string, amount: number, currency: string) =>
    runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) SELECT ?, order_id, customer_id, ?, ?, '2026-11-01 00:00:00.000', 0 FROM charges WHERE id = ?", id, amount, currency, like);
  for (const order of kind.oneOrder ? ORDERS.slice(0, kind.names ? 2 : 1) : ORDERS) {
    const { id: charge, amount: size } = world.charges.find((c) => c.orderId === order)!;
    const second = `${charge}_b`;
    const first = { charge, half: kind.pairs ? second : null, order, currency: 'USD', size, agreed: 0, credited: 0, totals: new Map<string, number>() };
    payments.push(first);
    if (kind.pairs) {
      addCharge(second, charge, size, 'USD');
      runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES ('INC-3', NULL, ?)", second);
    } else if (kind.several || r() < 0.5) {
      const currency = kind.several ? 'USD' : pick(CURRENCIES);
      addCharge(second, charge, size + 700, currency);
      payments.push({ ...first, charge: second, currency, size: size + 700, totals: new Map() });
    }
  }

  // The model: what was agreed, what the processor credited, and how disputes ended.
  const disputes: Dispute[] = [];
  const issueOf = (d: Dispute) => issues.get(String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', d.id)[0]!.issue_key))!;
  const against = (p: Payment) => disputes.filter((d) => d.charge === p.charge || d.charge === p.half);
  /** The least and the most that can be owed on a payment. They differ only when a dispute's record does not show what it returned. */
  const owedOn = (p: Payment): [number, number] => {
    const back = against(p).filter((d) => RETURNED.includes(issueOf(d).status));
    const left = Math.max(0, p.agreed - p.credited - sum(back.filter((d) => d.known).map((d) => d.amount)));
    return [back.some((d) => !d.known) ? 0 : left, left];
  };
  const owed = (order: string, currency: string): [number, number] => {
    const on = payments.filter((p) => p.order === order && p.currency === currency).map(owedOn);
    return [sum(on.map(([least]) => least)), sum(on.map(([, most]) => most))];
  };
  /** Queued refunds the processor paid, and the ones a person asked to cancel, as incident and order. */
  const paid = new Set<string>();
  const toldToCancel = new Set<string>();
  const name = (x: { incident: string; order: string }) => `${x.incident} ${x.order}`;
  let refunds = 0;

  const agree = () => {
    const p = pick(payments);
    const amount = kind.pairs ? (p.agreed && !kind.again ? 0 : p.size) : Math.min(pick([p.size, p.size, 3000, 1500, 1000]), kind.again ? p.size : p.size - p.agreed);
    if (amount <= 0) return;
    const id = `REF-${pick(['A', 'Z'])}${++refunds}`;
    const charge = pick([p.charge, p.half ?? p.charge]);
    const status = pick(kind.credits ? ['completed', 'completed', 'approved', 'initiated', 'requested'] : ['completed', 'approved', 'initiated']);
    runSql(
      "INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000', ?)",
      id, p.order, charge, amount, p.currency, status, status === 'completed' ? '2026-01-01 00:00:00.000' : null,
    );
    // Whatever is recorded, nobody is owed more than the charge.
    p.agreed = Math.min(p.size, p.agreed + amount);
    const by = incidents.filter(() => r() < 0.4);
    for (const i of by.length ? by : [pick(incidents)]) runSql('INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES (?, ?, NULL)', i, id);
    log.push(`agreed ${id} ${amount} ${p.currency} ${status} on ${charge} (${p.order}) by ${by}`);
  };
  const dispute = async () => {
    const p = pick(payments);
    if (disputes.length >= 5 || (kind.pairs && (!p.agreed || against(p).length > 1))) return;
    const how = kind.names ? pick(['another order', 'another order', '']) : kind.odd ? pick(['no charge', 'another order', 'another currency', ...Array<string>(7).fill('')]) : '';
    const d: Dispute = {
      id: `dp_s${disputes.length}`, order: p.order, names: how === 'another order' ? ORDERS[(ORDERS.indexOf(p.order) + 1) % ORDERS.length]! : null, charge: pick([p.charge, p.half ?? p.charge]), amount: pick([p.size, p.size, p.size, 3000, 1500, 1000]),
      currency: how === 'another currency' ? CURRENCIES.find((c) => c !== p.currency)! : p.currency, known: how === '' || how === 'another order',
    };
    await intake(newDispute(d.names ?? d.order, d.id, {
      chargeId: how === 'no charge' ? null : d.charge, amount: d.amount as never, currency: d.currency,
      ...(kind.pairs ? { reasonCode: 'visa-12.6.1', processorReason: 'duplicate', networkReasonCode: '12.6.1' } : {}),
    }));
    disputes.push(d);
    log.push(`dispute ${JSON.stringify(d)} ${how}`);
  };
  const isOpen = (d: Dispute) => !ENDED.includes(issueOf(d).status);
  const move = (from: Dispute[], to: readonly string[]) => {
    if (from.length === 0) return;
    const d = pick(from);
    issueOf(d).status = pick(to);
    log.push(`${d.id} is ${issueOf(d).status}`);
  };

  const credit = (p: Payment, amount: number, charge: string) => {
    p.credited += amount;
    p.totals.set(charge, (p.totals.get(charge) ?? 0) + amount);
    runSql('UPDATE charges SET amount_refunded = amount_refunded + ? WHERE id = ?', amount, charge);
    log.push(`the processor returned ${amount} on ${charge}`);
  };
  const chargesOf = (x: Row) => runSql('SELECT DISTINCT r.charge_id AS c FROM queue_replaces q JOIN refunds r ON r.id = q.refund_id WHERE q.order_id = ? AND q.incident_key = ?', x.order, x.incident).map((c) => String(c.c));
  /** The processor pays one queued refund that is for one charge. */
  const pay = () => {
    const payable = queueRows().filter((x) => x.status === 'queued' && !paid.has(name(x)) && chargesOf(x).length === 1);
    if (payable.length === 0) return;
    const x = pick(payable);
    const [charge] = chargesOf(x);
    paid.add(name(x));
    credit(payments.find((p) => p.charge === charge || p.half === charge)!, x.amount, charge!);
  };
  /** A credit that says nothing about which refund it was for. */
  const partCredit = () => {
    const p = pick(payments);
    const most = kind.totals ? p.size - p.credited : owedOn(p)[1];
    if (most <= 0) return;
    const onIt = count('SELECT COUNT(*) AS n FROM refunds WHERE charge_id IN (?, ?)', p.charge, p.half ?? p.charge);
    const queued = queueRows().some((x) => x.order === p.order);
    if (!kind.credits && !kind.totals && (onIt > 1 || queued)) return;
    credit(p, Math.min(most, pick([500, 1000, 2500, most])), pick([p.charge, p.half ?? p.charge]));
  };
  /** The processor shows less refunded than before, for example because a refund failed at the bank. */
  const creditFell = () => {
    const on = payments.flatMap((p) => [...p.totals].filter(([, total]) => total > 0).map(([charge, total]) => ({ p, charge, total })));
    if (on.length === 0) return;
    const { p, charge, total } = pick(on);
    credit(p, -pick([total, total, Math.min(total, 1000)]), charge);
  };

  /** A person pays by hand what a card lists as certain. Then it must not be asked for again. */
  const payLine = async () => {
    const lines = (await cards()).flatMap((c) => c.cancelledUnpaid).filter((l) => !l.unsure && ORDERS.includes(l.orderId));
    if (lines.length === 0) return;
    const line = pick(lines);
    const [order, currency, amount] = [line.orderId, currencyOf(line.amount), cents(line.amount)];
    // The line does not say which charge it is for, so only where there is one.
    const [p, another] = payments.filter((x) => x.order === order && x.currency === currency);
    if (!p || another || owedOn(p)[1] < amount) return;
    const asked = async () => {
      const perCard = (await cards()).map((c) => sum(c.cancelledUnpaid.filter((l) => l.orderId === order && currencyOf(l.amount) === currency && !l.unsure).map((l) => cents(l.amount))));
      return Math.max(...perCard, 0) + sum(queueRows().filter((x) => x.order === order && x.currency === currency && x.status === 'queued' && !paid.has(name(x))).map((x) => x.amount));
    };
    const fits = (await asked()) <= owed(order, currency)[1];
    credit(p, amount, p.charge);
    const [now, most] = [await asked(), owed(order, currency)[1]];
    if (fits && now > most) wrong.push(`a person paid ${line.amount} on ${order} by hand, and ${now} is asked for when ${most} is owed`);
  };

  const queue = async (incident: string) => {
    const c = await cardOf(incident);
    if (!c) return;
    log.push(`queue ${incident}: ${JSON.stringify(await call('queueRefunds', { incidentKey: incident, token: c.tokens.refunds }))}`);
  };
  const settle = async (incident: string) => {
    const c = await cardOf(incident);
    if (!c) return;
    log.push(`settle ${incident}: ${JSON.stringify(await call('settleHeld', { incidentKey: incident, token: c.tokens.held }))}`);
  };
  const accept = async (incident: string) => {
    const c = await cardOf(incident);
    if (!c) return;
    const before = payments.map((p) => owedOn(p)[1]);
    const ours = new Set(disputes.map((d) => issueOf(d).key));
    const reviewed = [...c.plan.accept.map(({ issueKey, token }) => ({ issueKey, token })), ...c.repairs.map((issueKey) => ({ issueKey, token: '' }))].filter((x) => ours.has(x.issueKey));
    if (reviewed.length === 0) return;
    const step = await call<{ accepted: string[] }>('acceptStep', { incidentKey: incident, reviewed });
    log.push(`accept ${incident}: ${JSON.stringify(step)}`);
    payments.forEach((p, n) => {
      const returned = sum(against(p).filter((d) => step.accepted.includes(issueOf(d).key)).map((d) => d.amount));
      if (returned > before[n]!) wrong.push(`accepting returned ${returned} on ${p.charge} when ${before[n]} was owed`);
    });
  };
  /** The disputes that returned money on another order's charge and name this order, and the ones a person knew of when releasing. */
  const returnedNaming = (order: string) => disputes.filter((d) => d.names === order && RETURNED.includes(issueOf(d).status));
  const releasedKnowing = new Set<string>();
  const byHand = async (incident: string, finishing: boolean) => {
    const waiting = ((await cardOf(incident))?.byHand ?? []).filter((b) => ORDERS.includes(b.orderId));
    if (waiting.length === 0) return;
    const x = pick(waiting);
    const most = owed(x.orderId, currencyOf(x.amount))[1];
    if (x.release && cents(x.release) > most) wrong.push(`${incident} offers to release ${x.release} on ${x.orderId} when ${most} is owed (${x.why})`);
    const choice = x.release && (finishing || r() < 0.7) ? 'release' : 'cancel';
    if (!finishing && !x.release && r() < 0.6) return;
    if (choice === 'cancel') toldToCancel.add(name({ incident, order: x.orderId }));
    await call('settleByHand', { incidentKey: incident, orderId: x.orderId, choice, token: x.token });
    if (choice === 'release') for (const d of returnedNaming(x.orderId)) releasedKnowing.add(`${x.orderId} ${d.id}`);
    log.push(`by hand ${incident} ${x.orderId}: ${choice} ${x.release} (${x.why})`);
  };
  /** The released version queued whole refunds, in one row per order, and kept no record of which ones it replaced. */
  const releasedVersionQueued = (incident: string) => {
    const stuck = runSql(
      `SELECT r.id, r.order_id, r.amount, r.currency, c.customer_id FROM incident_impacts i JOIN refunds r ON r.id = i.refund_id JOIN charges c ON c.id = r.charge_id
       WHERE i.incident_key = ? AND r.status NOT IN ('declined', 'voided') AND c.amount_refunded < r.amount ORDER BY r.order_id, r.id`, incident,
    ).filter((x) => ORDERS.includes(String(x.order_id)));
    const groups = new Map<string, typeof stuck>();
    for (const x of stuck) groups.set(`${x.order_id} ${x.currency}`, [...(groups.get(`${x.order_id} ${x.currency}`) ?? []), x]);
    const stopped = r() < 0.2;
    for (const of of groups.values()) {
      runSql(
        "INSERT OR IGNORE INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES (?, ?, ?, ?, ?, 'queued', '2026-12-01 00:00:00.000', 'x', 'SUP-9')",
        incident, of[0]!.order_id!, of[0]!.customer_id!, sum(of.map((x) => Number(x.amount))), of[0]!.currency!,
      );
      if (!stopped) for (const x of of) runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = ?", `Replaced by a proactive refund (${incident}, tracked in SUP-9)`, x.id!);
    }
    if (r() < 0.7) store.set(`cluster:${issues.get(incident)!.id}`, { refundsQueued: { at: '2026-12-01T00:00:00.000Z', by: 'x', count: groups.size, trackingKey: 'SUP-9' } });
    log.push(`the released version queued ${incident}: ${JSON.stringify(queueRows())}`);
  };

  /** It accepted a dispute, cancelled the refunds on its charge and everything in the queue for its order, and wrote down neither which dispute paid nor how much. */
  const releasedVersionAccepted = () => {
    const open = disputes.filter(isOpen);
    if (open.length === 0) return;
    const d = pick(open);
    const issue = issueOf(d);
    issue.status = 'Accepted';
    for (const x of runSql("SELECT r.id FROM refunds r JOIN charges c ON c.id = r.charge_id WHERE r.charge_id = ? AND r.currency = ? AND r.status NOT IN ('declined', 'voided') AND c.amount_refunded < r.amount", d.charge, d.currency)) {
      runSql("UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id = ?", `Settled by accepting the chargeback on ${issue.key}`, x.id!);
    }
    runSql("UPDATE refund_queue SET status = 'cancelled' WHERE order_id = ? AND status IN ('queued', 'held')", d.order);
    log.push(`the released version accepted ${d.id}: ${JSON.stringify(queueRows())}`);
  };

  const presses = { queue, settle, accept, 'by hand': (i: string) => byHand(i, false) };
  const press = (what: keyof typeof presses): [string, () => unknown] => [what, () => presses[what](pick(incidents))];
  const steps: [string, () => unknown][] = [
    press('queue'), press('queue'), press('queue'), press('settle'), press('accept'), press('by hand'),
    ['dispute', dispute], ['agree', agree], ['pay', pay], ['credit', partCredit], ['pay by hand', payLine],
    ['close', () => move(disputes.filter(isOpen), ENDED)], ['close', () => move(disputes.filter(isOpen), ENDED)],
    ['collect again', async () => {
      if (disputes.length === 0) return;
      const issue = issueOf(pick(disputes));
      await collectAndSave(issue, (await readStoredRecord(issue.id))!, 'DSP');
    }],
    ...(kind.corrected ? [['correct', () => move(disputes.filter((d) => !isOpen(d)), [...ENDED, 'Submitted'])] as [string, () => unknown]] : []),
    ...(kind.totals ? [['total down', creditFell], ['total down', creditFell]] as [string, () => unknown][] : []),
    ...(kind.together ? [['two at once', () => Promise.allSettled([pick([queue, accept, settle])(pick(incidents)), pick([queue, accept, settle])(pick(incidents))])] as [string, () => unknown]] : []),
  ];
  const attempt = async (what: string, f: () => unknown) => {
    const before = what === 'queue' ? await leftNow() : null;
    if (kind.failing && (what in presses || what === 'collect again') && r() < 0.4) {
      let writes = 1 + Math.floor(r() * 6);
      sqlHooks.push((sql) => { if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql) && !/action_claims/.test(sql) && --writes <= 0) throw new Error('database down'); });
    }
    try { await f(); } catch (e) { log.push(`${what} failed: ${(e as Error).message.slice(0, 140)}`); }
    sqlHooks.length = 0;
    const after = before && (await leftNow());
    if (JSON.stringify(after) !== JSON.stringify(before)) wrong.push(`queueing changed what is left from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
  };
  /** Money surely owed is in a refund that can still be paid, in the queue, or was cancelled by a person. */
  const nothingLost = (when: string) => {
    for (const order of ORDERS) for (const currency of CURRENCIES) {
      const least = owed(order, currency)[0];
      const queued = sum(queueRows().filter((x) => x.order === order && x.currency === currency && ((x.status === 'queued' && !paid.has(name(x))) || x.status === 'held' || toldToCancel.has(name(x)))).map((x) => x.amount));
      const open = count("SELECT COALESCE(SUM(amount), 0) AS n FROM refunds WHERE order_id = ? AND currency = ? AND status <> 'voided'", order, currency);
      if (queued + open < least) wrong.push(`after ${when}, ${least} ${currency} is owed on ${order}, and only ${queued + open} can be paid`);
    }
  };

  /** Each payment, by the story's own count, against the app's account of its charge. */
  const balanced = async (when: string) => {
    const standing = (p: Payment) => against(p).filter(isOpen);
    for (const order of new Set(payments.map((p) => p.order))) {
      const on = payments.filter((p) => p.order === order).map((p) => ({ charges: [p.charge, ...(p.half ? [p.half] : [])], least: owedOn(p)[0], most: owedOn(p)[1], open: standing(p).some((d) => !d.known) ? Infinity : sum(standing(p).map((d) => d.amount)) }));
      for (const what of await accounted(order, on)) wrong.push(`after ${when}, ${what}`);
    }
  };

  for (let n = 3 + Math.floor(r() * 4); n > 0; n--) agree();
  if (kind.released) {
    if (r() < 0.3) partCredit();
    for (const i of incidents) if (r() < 0.6) releasedVersionQueued(i);
    if (kind.acceptedBefore) for (let n = 1 + Math.floor(r() * 3); n > 0; n--) { await dispute(); if (r() < 0.8) releasedVersionAccepted(); }
    if (r() < 0.3) partCredit();
  }
  const plot: [string, () => unknown][] = [];
  if (kind.oneOrder) {
    const some = (...which: (keyof typeof presses)[]) => incidents.flatMap((i) => which.filter(() => r() < 0.75).map((what): [string, () => unknown] => [what, () => presses[what](i)]));
    const correct: [string, () => unknown] = ['correct', () => move(disputes.filter((d) => !isOpen(d)), ENDED)];
    const end: [string, () => unknown] = ['close', () => move(disputes.filter(isOpen), ENDED)];
    plot.push(...some('queue'), ['dispute', dispute], end, ...(r() < 0.3 ? [['dispute', dispute] as [string, () => unknown], end] : []), ...some('queue', 'settle', 'accept', 'by hand'), correct, ...some('queue', 'settle', 'by hand'));
    const after = [correct, ['pay', pay], ['pay by hand', payLine], ['credit', partCredit], ['agree', agree], press('queue'), press('settle'), press('by hand'), press('accept'), ...(kind.totals ? [['total down', creditFell]] : [])] as [string, () => unknown][];
    for (let n = 4 + Math.floor(r() * 6); n > 0; n--) plot.push(pick(after));
  }
  for (let n = kind.oneOrder ? plot.length : 6 + Math.floor(r() * 14); n > 0 && wrong.length === 0; n--) {
    const [what, f] = plot.shift() ?? pick(steps);
    await attempt(what, f);
    // What an earlier version cancelled, or a corrected dispute had settled, is only listed for a person: checked at the end.
    if (!kind.released && !kind.corrected && !kind.totals) nothingLost(what);
    if (wrong.length === 0) await balanced(what);
  }
  if (wrong.length) return [...wrong, `payments ${JSON.stringify(payments.map((p) => [p, owedOn(p)]))}`, ...log];

  // Every dispute ends, and people press every button there is until nothing changes.
  while (disputes.some(isOpen)) move(disputes.filter(isOpen), ENDED);
  log.push('--- the end');
  for (let round = 0; round < 3; round++) {
    for (const f of [queue, accept, settle]) for (const i of incidents) await attempt('the last presses', () => f(i));
    for (const i of incidents) for (let n = 0; n < ORDERS.length; n++) await attempt('the last presses', () => byHand(i, true));
  }
  await balanced('the last presses');
  const all = await cards();
  for (const x of queueRows().filter((q) => q.status === 'queued')) for (const d of returnedNaming(x.order)) if (!releasedKnowing.has(`${x.order} ${d.id}`)) wrong.push(`a refund on ${x.order} is payable next to ${d.id}, which names it and returned money, and nobody was asked`);
  // What was returned and cannot be counted may have paid the refund, so only a person can have it paid.
  for (const p of payments) if (against(p).some((d) => !d.known && RETURNED.includes(issueOf(d).status)) && queueRows().some((x) => x.status === 'queued' && chargesOf(x).includes(p.charge))) wrong.push(`a refund on ${p.charge} is payable next to a returned dispute that cannot be counted`);
  log.push(`rows ${JSON.stringify(queueRows())}`, `payments ${JSON.stringify(payments.map((p) => [p, owedOn(p)]))}`, `disputes ${JSON.stringify(disputes.map((d) => [d.id, issueOf(d).status]))}`);
  if (all.some((c) => c.untold || c.unfinished)) wrong.push('a change is still untold, or a replacement unfinished');
  for (const order of ORDERS) for (const currency of CURRENCIES) {
    const [least, most] = owed(order, currency);
    const rows = queueRows().filter((x) => x.order === order && x.currency === currency);
    const of = (keep: (x: Row) => boolean) => sum(rows.filter(keep).map((x) => x.amount));
    const queued = of((x) => x.status === 'queued' && !paid.has(name(x)));
    // One the processor paid already and that was not lowered: the credit may have been for another refund.
    const paidAgain = of((x) => x.status === 'queued' && paid.has(name(x)));
    const where = `${order} ${currency}: ${most} is owed`;
    if (queued + paidAgain > most) wrong.push(`${where}, and the queue pays ${queued + paidAgain}`);
    if (rows.some((x) => x.status === 'held')) wrong.push(`${where}, and a refund is still on hold with nothing left to press`);
    const perCard = all.map((c) => linesOn(c, order, currency));
    // On a payment taken twice, money back on one half may have been for something else, so a person is told of the whole refund.
    for (const line of perCard.flat()) if (cents(line.amount) > most && !(kind.pairs && line.why)) wrong.push(`${where}, and a card lists ${JSON.stringify(line)}`);
    for (const lines of perCard) {
      const sure = sum(lines.filter((l) => !inDoubt(l)).map((l) => cents(l.amount)));
      if (sure > 0 && sure + queued > most) wrong.push(`${where}, the queue pays ${queued} and a card lists ${sure} more`);
    }
    const shown = queued + paidAgain + sum(perCard.flat().map((l) => cents(l.amount))) + of((x) => x.status === 'cancelled' && toldToCancel.has(name(x)));
    if (shown < least) wrong.push(`${where}, and only ${shown} of it is anywhere to be seen`);
  }
  return wrong.length ? [...wrong, ...log] : [];
}

const linesOn = (c: Card, order: string, currency: string) => [...c.notQueued, ...c.cancelledUnpaid].filter((l) => l.orderId === order && currencyOf(l.amount) === currency);
/** These say why a refund was cancelled; its amount is certain. */
const CERTAIN = ['won', 'returned-less', 'less-credit'];
const inDoubt = (l: Card['notQueued'][number]) => l.unsure === true || (l.why !== undefined && !CERTAIN.includes(l.why));

describe.each(KINDS)('random stories about a site: %s', (_name, kind) => {
  it('pays what is owed once, and shows a person the rest', async () => {
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    const failures: string[] = [];
    for (let seed = FROM; seed < FROM + SEEDS; seed++) {
      const wrong = await story(seed, kind);
      if (wrong.length) failures.push(`story ${seed}:\n  ${wrong.join('\n  ')}`);
      await new Promise(setImmediate); // a long sweep must leave the test runner time to answer
    }
    expect(failures.length, `${failures.length} of ${SEEDS} stories went wrong\n${failures.slice(0, 3).join('\n\n')}`).toBe(0);
  }, 600_000);
});

it.each<[number, Kind]>([
  [1630821, { released: true, corrected: true, oneOrder: true }],
  [1644069, { released: true, corrected: true, oneOrder: true }],
  [1714474, { released: true, acceptedBefore: true, corrected: true }],
  [1300026, { released: true, acceptedBefore: true, again: true }],
  [1300088, { released: true, acceptedBefore: true, again: true }],
  [2422001, { several: true, totals: true, again: true, corrected: true, failing: true, oneOrder: true }],
  [2422005, { several: true, totals: true, again: true, corrected: true, failing: true, oneOrder: true }],
  [1200037, { again: true, totals: true, corrected: true, oneOrder: true }],
  [1447001, { pairs: true, again: true, credits: true, corrected: true, oneOrder: true }],
])('keeps each charge balanced through corrected outcomes in story %i', async (seed, kind) => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  expect(await story(seed, kind)).toEqual([]);
});
