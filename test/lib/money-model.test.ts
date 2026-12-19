// Random stories about one order, checked against a separate and much simpler count of the money: what was
// agreed, less what the processor credited, less what accepted and lost disputes gave back. Whatever the order
// of events, and whichever database writes fail on the way, the customer gets each amount owed once, and
// anything the app cannot settle is put in front of a person.
//
// MODEL_SEEDS=800 runs a long sweep, MODEL_FROM=1234 MODEL_SEEDS=1 replays one story.

import { describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { collectAndSave } from '../../src/lib/collect';
import { readStoredRecord } from '../../src/lib/records';
import { orderAccounts } from '../../src/lib/store';
import { demoSite, intake, newDispute, world } from '../support/demo-site';
import { issues, runSql, sqlHooks } from '../support/forge';
import { accounted, call, cardOf, cents, random, secondIncident, type Owed } from '../support/money';

const SEEDS = Number(process.env.MODEL_SEEDS ?? 12);
const FROM = Number(process.env.MODEL_FROM ?? 0);

const ORDER = 'ORD-10039'; // affected by INC-1, not disputed in the demo
const base = world.refunds.find((r) => r.orderId === ORDER)!;
const FIRST = base.chargeId;
const SECOND = 'ch_second';
const FULL: number = base.amount;
const OTHERS = ['ORD-10001', 'ORD-10002', 'ORD-10004', 'ORD-10005']; // keep both incidents on the page
const CLOSED = ['Accepted', 'Lost', 'Won'];
const GAVE_BACK = ['Accepted', 'Lost'];

type Outcome = 'Accepted' | 'Lost' | 'Won';
/** 'refunds': up to two unrelated payments with agreed refunds. 'duplicate': the same payment taken twice, so one of them is owed back once. */
type Shape = 'refunds' | 'duplicate';

const rowsNow = () =>
  runSql('SELECT incident_key, amount, status FROM refund_queue WHERE order_id = ? ORDER BY incident_key', ORDER).map((r) => ({
    incident: String(r.incident_key),
    amount: Number(r.amount),
    status: String(r.status),
  }));
/** The charges one queued row pays back. */
const chargesOf = (incident: string) =>
  runSql('SELECT DISTINCT r.charge_id AS c FROM queue_replaces q JOIN refunds r ON r.id = q.refund_id WHERE q.order_id = ? AND q.incident_key = ?', ORDER, incident).map((r) => String(r.c));

/** One random story. Returns what went wrong, with the steps that led there; empty when the money adds up. */
async function story(seed: number, shape: Shape, failing: boolean): Promise<string[]> {
  const r = random(seed * 7919 + 13);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const log: string[] = [];
  const wrong: string[] = [];

  // Two incidents that dropped refunds, and one order that starts with none.
  await demoSite(['ORD-10001', 'ORD-10002']);
  const incidents = ['INC-1', await secondIncident(['ORD-10004', 'ORD-10005'])];
  runSql(`DELETE FROM incident_impacts WHERE refund_id NOT IN (SELECT id FROM refunds WHERE order_id IN (${OTHERS.map(() => '?').join(', ')}))`, ...OTHERS);
  runSql('DELETE FROM refunds WHERE id = ?', base.id);

  const charges = shape === 'duplicate' || r() < 0.4 ? [FIRST, SECOND] : [FIRST];
  const currencyOf = new Map([[FIRST, 'USD'], [SECOND, shape === 'refunds' && r() < 0.3 ? 'EUR' : 'USD']]);
  if (charges.length === 2) {
    runSql(
      "INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) VALUES (?, ?, 'cus_demo_0039', ?, ?, '2026-11-01 00:00:00.000', 0)",
      SECOND, ORDER, shape === 'duplicate' ? FULL : FULL + 700, currencyOf.get(SECOND)!,
    );
  }
  if (shape === 'duplicate') {
    runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES ('INC-3', NULL, ?)", SECOND);
    incidents.push('INC-3');
  }

  // The model: the only things it knows are the agreed refunds, the processor's credits and how disputes ended.
  const agreed = new Map(charges.map((c) => [c, 0]));
  const credited = new Map(charges.map((c) => [c, 0]));
  const disputes: { id: string; charge: string; amount: number }[] = [];
  const paid = new Set<string>();
  /** Refunds nobody has approved: the refund service cannot have sent one, so a credit is never for it. */
  const onlyAsked = new Map<string, { charge: string; amount: number }>();
  let refunds = 0;
  /** Held refunds a person asked to cancel. A press that failed halfway may be finished later. */
  const toldToCancel = new Set<string>();
  const statusOf = (id: string) => issues.get(String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', id)[0]!.issue_key))!;
  const gaveBack = (charge?: string) =>
    disputes.filter((d) => (!charge || d.charge === charge) && GAVE_BACK.includes(statusOf(d.id).status)).reduce((s, d) => s + d.amount, 0);
  const owed = () =>
    shape === 'duplicate'
      ? Math.max(0, FULL - [...credited.values()].reduce((a, b) => a + b, 0) - gaveBack())
      : charges.reduce((s, c) => s + Math.max(0, agreed.get(c)! - credited.get(c)! - gaveBack(c)), 0);

  /** The same for each payment, for the check that runs after every step. */
  const owedOnEach = (): Owed[] => {
    const standing = (charge?: string) => disputes.filter((d) => (!charge || d.charge === charge) && !CLOSED.includes(statusOf(d.id).status)).reduce((s, d) => s + d.amount, 0);
    if (shape === 'duplicate') return refunds === 0 ? [] : [{ charges, least: owed(), most: owed(), open: standing() }];
    return charges.map((c) => {
      const left = Math.max(0, agreed.get(c)! - credited.get(c)! - gaveBack(c));
      return { charges: [c], least: left, most: left, open: standing(c) };
    });
  };

  const agreeRefund = () => {
    const charge = pick(charges);
    const amount = shape === 'duplicate' ? FULL : Math.min(pick([FULL, FULL / 2, FULL / 4, 1000]), FULL - agreed.get(charge)!);
    if (amount <= 0) return;
    const id = `REF-M${++refunds}`;
    const status = pick(['completed', 'completed', 'approved', 'initiated', 'requested']);
    runSql(
      "INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000', ?)",
      id, ORDER, charge, amount, currencyOf.get(charge)!, status, status === 'completed' ? '2026-01-01 00:00:00.000' : null,
    );
    agreed.set(charge, agreed.get(charge)! + amount);
    if (status === 'requested') onlyAsked.set(id, { charge, amount });
    const causes = incidents.slice(0, 2).filter(() => r() < (shape === 'duplicate' ? 0 : 0.6));
    for (const i of causes.length ? causes : [pick(incidents.slice(0, 2))]) runSql('INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES (?, ?, NULL)', i, id);
    log.push(`agreed ${id} ${amount} ${status} on ${charge}`);
  };
  const deliver = (d: { id: string; charge: string; amount: number; duplicate?: boolean }) =>
    intake(
      newDispute(ORDER, d.id, {
        chargeId: d.charge,
        amount: d.amount as never,
        currency: currencyOf.get(d.charge)!,
        ...(d.duplicate ? { reasonCode: 'visa-12.6.1', processorReason: 'duplicate', networkReasonCode: '12.6.1' } : {}),
      }),
    );
  const openDisputes = () => disputes.filter((d) => !CLOSED.includes(statusOf(d.id).status));
  const close = (outcome: Outcome) => {
    const open = openDisputes();
    if (!open.length) return;
    const d = pick(open);
    statusOf(d.id).status = outcome;
    log.push(`${d.id} ${outcome}`);
  };

  const queue = async (i: string) => {
    const c = await cardOf(i);
    if (!c) return;
    await call('queueRefunds', { incidentKey: i, token: c.tokens.refunds });
    log.push(`queue ${i}: ${JSON.stringify(rowsNow())}`);
  };
  const accept = async (i: string) => {
    const c = await cardOf(i);
    if (!c) return;
    const before = owed();
    const step = await call<{ accepted: string[] }>('acceptStep', {
      incidentKey: i,
      reviewed: [...c.plan.accept.map(({ issueKey, token }) => ({ issueKey, token })), ...c.repairs.map((issueKey) => ({ issueKey, token: '' }))],
    });
    const mine = disputes.filter((d) => step.accepted.includes(statusOf(d.id).key));
    const returned = mine.reduce((s, d) => s + d.amount, 0);
    // A lone dispute is a person's call. With several on the order, the bulk accept may not give back more than is owed.
    if (returned > before && disputes.length > 1) wrong.push(`accepting ${i} gave back ${returned} when ${before} was owed`);
    log.push(`accept ${i}: ${JSON.stringify(step)}`);
  };
  const settle = async (i: string) => {
    const c = await cardOf(i);
    if (!c) return;
    log.push(`settle ${i}: ${JSON.stringify(await call('settleHeld', { incidentKey: i, token: c.tokens.held }))}`);
  };
  const byHand = async (i: string, preferRelease: boolean) => {
    const item = (await cardOf(i))?.byHand.find((b) => b.orderId === ORDER);
    if (!item) return;
    const choice = item.release && (preferRelease || r() < 0.67) ? 'release' : 'cancel';
    const most = owed();
    if (item.release && cents(item.release) > most) wrong.push(`offers to release ${item.release} when ${most} is owed (${item.why})`);
    if (choice === 'cancel') toldToCancel.add(i);
    await call('settleByHand', { incidentKey: i, orderId: ORDER, choice, token: item.token });
    log.push(`by hand ${i}: ${choice} ${item.release} (${item.why})`);
  };
  /** Refunds a queued one stands in for now, or stood in for when a credit came. */
  const standIns = new Set<string>();
  const noteStandIns = () => {
    for (const q of runSql("SELECT r.refund_id AS id FROM queue_replaces r JOIN refund_queue q ON q.order_id = r.order_id AND q.incident_key = r.incident_key WHERE r.order_id = ? AND q.status IN ('queued', 'held')", ORDER)) standIns.add(String(q.id));
  };
  /** The processor pays one queued refund. */
  const pay = () => {
    const rows = rowsNow().filter((x) => x.status === 'queued' && !paid.has(x.incident) && chargesOf(x.incident).length === 1);
    if (!rows.length) return;
    const row = pick(rows);
    const [charge] = chargesOf(row.incident);
    paid.add(row.incident);
    noteStandIns();
    credited.set(charge!, credited.get(charge!)! + row.amount);
    runSql('UPDATE charges SET amount_refunded = amount_refunded + ? WHERE id = ?', row.amount, charge!);
    log.push(`paid ${row.incident} ${row.amount} on ${charge}`);
  };

  const steps: [string, () => unknown][] = [
    ['queue', () => queue(pick(incidents))],
    ['queue', () => queue(pick(incidents))],
    ['dispute', async () => {
      if (disputes.length >= (shape === 'duplicate' ? 2 : 3)) return;
      const d = { id: `dp_m${disputes.length}`, charge: pick(charges), amount: shape === 'duplicate' ? FULL : pick([FULL, FULL, FULL / 2, FULL / 4, 1000]), duplicate: shape === 'duplicate' && r() < 0.8 };
      await deliver(d);
      disputes.push(d);
      log.push(`dispute ${d.id} ${d.amount} on ${d.charge}`);
    }],
    ['close', () => close(pick(['Won', 'Lost', 'Accepted'] as const))],
    ['accept', () => accept(pick(incidents))],
    ['settle', () => settle(pick(incidents))],
    ['by hand', () => byHand(pick(incidents), false)],
    ['pay', () => { if (r() < 0.8) pay(); }],
    ['collect again', async () => {
      if (!disputes.length) return;
      const issue = statusOf(pick(disputes).id);
      await collectAndSave(issue, (await readStoredRecord(issue.id))!, 'DSP');
    }],
    ['late refund', () => { if (shape === 'refunds' ? refunds < 4 && r() < 0.6 : refunds === 0) agreeRefund(); }],
    ['deliver again', () => (disputes.length ? deliver(pick(disputes)) : undefined)],
  ];
  const run = async (name: string, f: () => unknown, writeFails = 0) => {
    if (writeFails) {
      let n = writeFails;
      sqlHooks.push((sql) => {
        if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql) && !/action_claims|audit/.test(sql) && --n === 0) throw new Error('database down');
      });
    }
    try {
      await f();
    } catch (e) {
      log.push(`${name} failed${writeFails ? ` (write ${writeFails})` : ''}: ${(e as Error).message.slice(0, 120)}`);
    }
    sqlHooks.length = 0;
  };

  if (shape === 'refunds') for (let i = 1 + Math.floor(r() * 3); i > 0; i--) agreeRefund();
  else if (r() < 0.85) agreeRefund();
  for (let n = 4 + Math.floor(r() * 10); n > 0 && !wrong.length; n--) {
    const [name, f] = pick(steps);
    const breaks = failing && ['queue', 'accept', 'settle', 'by hand', 'collect again'].includes(name) && r() < 0.4;
    await run(name, f, breaks ? 1 + Math.floor(r() * 4) : 0);
    for (const what of await accounted(ORDER, owedOnEach())) wrong.push(`after ${name}, ${what}`);
  }
  if (wrong.length) return [...wrong, ...log];

  // Every dispute ends, the processor's events arrive once more, and a person presses every button there is.
  for (const d of disputes) await deliver(d);
  while (openDisputes().length) close(pick(['Won', 'Lost', 'Accepted'] as const));
  log.push('--- the end');
  for (let round = 0; round < 2; round++) {
    for (const i of incidents) await run('queue', () => queue(i));
    for (const i of incidents) await run('accept', () => accept(i));
    for (const i of incidents) await run('settle', () => settle(i));
    for (const i of incidents) await run('by hand', () => byHand(i, true));
  }

  const rows = rowsNow();
  const account = (await orderAccounts([ORDER])).get(ORDER)!;
  const queued = rows.filter((x) => x.status === 'queued' && !paid.has(x.incident)).reduce((s, x) => s + x.amount, 0);
  const cancelledByPerson = rows.filter((x) => x.status === 'cancelled' && toldToCancel.has(x.incident)).reduce((s, x) => s + x.amount, 0);
  const open = account.refunds.reduce((s, x) => s + x.amount, 0);
  log.push(`rows ${JSON.stringify(rows)}, still open ${JSON.stringify(account.refunds)}, credited ${JSON.stringify([...credited])}`);
  if (rows.some((x) => x.status === 'held')) wrong.push('a refund is still on hold with nothing left to press');
  if (account.unfinished.length) wrong.push('a replacement is still unfinished');
  if (queued > owed()) wrong.push(`the queue pays ${queued} when ${owed()} is owed`);
  if (shape === 'duplicate' && open > owed()) wrong.push(`${open} is still open to be paid when ${owed()} is owed`);
  // A refund nobody can settle here, such as one a dispute paid in part, is in front of a person, for no more than is owed.
  const listed = (await Promise.all(incidents.map(cardOf))).map((c) => (c?.notQueued ?? []).filter((o) => o.orderId === ORDER));
  if (account.refunds.length > 0 && listed.flat().length === 0) wrong.push(`${open} is still open to be paid, and no incident lists it`);
  for (const lines of listed) {
    const sure = lines.filter((o) => !o.why?.includes('do not show which refund')).reduce((s, o) => s + cents(o.amount), 0);
    if (sure > owed()) wrong.push(`lists ${JSON.stringify(lines)} to be paid by hand when ${owed()} is owed`);
  }
  if ((shape === 'refunds' || refunds > 0) && queued + open + cancelledByPerson < owed()) wrong.push(`${owed()} is owed, and only ${queued + open} can still be paid`);
  // A queued refund the processor paid may stay only for what can still be owed on its charge, whichever refund
  // the credit was for. One that was only asked for counts if a queued refund, here or on the other incident, stands
  // in for it, or did when the credit came: the credit may have been for that one, also if a person cancelled it since.
  noteStandIns();
  for (const x of rows.filter((y) => y.status === 'queued' && paid.has(y.incident))) {
    const replaced = runSql('SELECT DISTINCT r.charge_id AS c FROM queue_replaces q JOIN refunds r ON r.id = q.refund_id WHERE q.order_id = ? AND q.incident_key = ?', ORDER, x.incident);
    const most = replaced.map((q) => String(q.c)).reduce((sum, c) => {
      const asked = [...onlyAsked].filter(([id, a]) => a.charge === c && !standIns.has(id)).reduce((n, [, a]) => n + a.amount, 0);
      return sum + Math.max(0, (shape === 'duplicate' ? FULL : agreed.get(c)! - asked) - credited.get(c)!);
    }, 0);
    if (x.amount > most) wrong.push(`${x.incident} was paid and can still pay ${x.amount}, when at most ${most} can be owed`);
  }
  return wrong.length ? [...wrong, ...log] : [];
}

describe.each<[Shape, boolean]>([['refunds', false], ['refunds', true], ['duplicate', false], ['duplicate', true]])('random stories about money: %s, failing writes %s', (shape, failing) => {
  it('pays each customer what is owed exactly once', async () => {
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    const failures: string[] = [];
    for (let seed = FROM; seed < FROM + SEEDS; seed++) {
      const wrong = await story(seed, shape, failing);
      if (wrong.length) failures.push(`story ${seed}:\n  ${wrong.join('\n  ')}`);
      await new Promise(setImmediate); // a long sweep must leave the test runner time to answer
    }
    expect(failures.length, `${failures.length} of ${SEEDS} stories went wrong\n${failures.slice(0, 3).join('\n\n')}`).toBe(0);
  }, 600_000);
});
