// F-01 to F-05, F-12, F-16, F-31 and F-32: the confirmed bulk actions do exactly what the person reviewed,
// never pay anyone twice, and never show or act on disputes the person cannot see.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { readStoredRecord } from '../../src/lib/records';
import { findRelatedDisputes } from '../../src/actions';
import { collectAndSave } from '../../src/lib/collect';
import { evaluateIssue } from '../../src/lib/evaluate-issue';
import { INSERT_BATCH, owedRefundIds, settledRefundIds } from '../../src/lib/store';
import { systemicHandler } from '../../src/resolvers/systemic';
import { CLUSTER_SIZE, demoSite, disputeFor, intake, issueFor, newDispute, world } from '../support/demo-site';
import { gate, hidden, httpHooks, invoke, issues, kvHooks, reply, runSql, sqlHooks, store, transitionsDone } from '../support/forge';

interface Card {
  cluster: { incidentKey: string };
  plan: { review: { issueKey: string; why: string }[]; accept: { issueKey: string; token: string; refundIds: string[] }[]; costBug: { summary: string } | null };
  blast: { disputesSoFar: number | null; customersNotYetDisputed: number | null };
  labels: { owed: string; cost: string };
  tokens: { refunds: string; bug: string } | null;
  openToAccept: number;
  refundsToCancel: number;
  pendingRepairs: number;
  queuedRefunds: number | null;
  heldRefunds: number | null;
  totalsWithheld: boolean;
  actions: { refundsQueued?: { count: number | null; trackingKey: string | null }; costBug?: { key: string }; accepted?: { count: number } };
}
interface Step { accepted: string[]; skipped: { issueKey: string; why: string }[]; unreviewed: string[]; remaining: number }

const act = async <T>(fn: string, payload: unknown = {}): Promise<T> => {
  const r = (await invoke(systemicHandler, fn, payload)) as unknown;
  const failure = JSON.stringify(r) ?? '';
  if (/"__exhibitaError"|"exhibitaError"|"failed":true/.test(failure)) throw new Error(failure);
  return r as T;
};
const card = async () => (await act<{ clusters: Card[] }>('getView')).clusters[0]!;
const INC = 'INC-1';
const reviewOf = (c: Card) => c.plan.accept.map(({ issueKey, token }) => ({ issueKey, token }));
const acceptAll = async (c: Card) => {
  const all: Step = { accepted: [], skipped: [], unreviewed: [], remaining: 1 };
  for (let i = 0; all.remaining > 0 && i < 50; i++) {
    const s = await act<Step>('acceptStep', { incidentKey: INC, reviewed: reviewOf(c) });
    all.accepted.push(...s.accepted);
    all.skipped = s.skipped;
    all.unreviewed = s.unreviewed;
    all.remaining = s.remaining;
  }
  return all;
};
const queueRefunds = (c: Card) => act<{ count: number; trackingKey: string }>('queueRefunds', { incidentKey: INC, token: c.tokens?.refunds });
const fileBug = (c: Card) => act<{ key: string }>('fileCostBug', { incidentKey: INC, token: c.tokens?.bug });
const row = (orderId: string) => runSql('SELECT * FROM refund_queue WHERE order_id = ?', orderId)[0];
const bugs = () => [...issues.values()].filter((i) => i.labels.includes('dispute-cost'));
const commentsOn = (key: string) => JSON.stringify(issues.get(key)!.comments);
const LATE = 'ORD-10039'; // affected by INC-1, not disputed yet

// Most cases need only a few of the cluster's disputes.
const FEW = ['ORD-10001', 'ORD-10002', 'ORD-10003'];
beforeEach(() => demoSite(FEW));

describe('the whole judge path', () => {
  it('queues 212, takes a new dispute in, and accepts 39 for $6,166.00', async () => {
    await demoSite();
    const first = await card();
    expect(first).toMatchObject({ openToAccept: CLUSTER_SIZE, blast: { disputesSoFar: 38, customersNotYetDisputed: 212 }, refundsToCancel: 38 });
    expect((await queueRefunds(first)).count).toBe(212);
    expect(await card()).toMatchObject({ queuedRefunds: 212, heldRefunds: 0 });
    await intake(newDispute(LATE));
    const second = await card();
    expect(second).toMatchObject({ openToAccept: 39, labels: { cost: '$6,166.00' }, blast: { customersNotYetDisputed: 211 }, queuedRefunds: 211, heldRefunds: 1 });
    const done = await acceptAll(second);
    expect(done).toMatchObject({ skipped: [], unreviewed: [], remaining: 0 });
    expect(done.accepted).toHaveLength(39);
    const bug = await fileBug(await card());
    expect(issues.get(bug.key)!.summary).toContain('$6,166.00');
    expect(await card()).toMatchObject({ openToAccept: 0, pendingRepairs: 0, refundsToCancel: 0, queuedRefunds: 211, heldRefunds: 0, actions: { accepted: { count: 39 } } });
  });
});

it('never tells an accepted dispute that another one settled its refund', async () => {
  await acceptAll(await card());
  const target = issueFor(FEW[0]!);
  await collectAndSave(target, (await readStoredRecord(target.id))!, 'DSP');
  const about = (await evaluateIssue(target.key, target.id)).challenge!.findings.filter((f) => f.evidence.some((e) => e.state === 'voided-settled-by-dispute'));
  expect(about.map((f) => f.title)).toEqual(['A chargeback already settled a refund on this charge']);
  expect(about[0]!.detail).toContain('Settled by accepting the chargeback');
  expect(about[0]!.detail).not.toContain(target.key);
  expect(about[0]!.detail).not.toMatch(/another dispute|asked for twice/i);
});

describe('F-01: only what was reviewed is accepted', () => {
  it('leaves a dispute that arrived after the review, and says so', async () => {
    const reviewed = await card();
    await intake(newDispute(LATE));
    const done = await acceptAll(reviewed);
    expect(done.accepted).toHaveLength(3);
    expect(done.unreviewed).toEqual([issueFor(LATE).key]);
    expect(issueFor(LATE).status).not.toBe('Accepted');
  });

  it('leaves a dispute whose amount changed after the review', async () => {
    const reviewed = await card();
    const target = issueFor(FEW[1]!);
    const record = (await readStoredRecord(target.id))!;
    await collectAndSave(target, { ...record, dispute: { ...record.dispute, amount: 999_00 as never } }, 'DSP');
    const done = await acceptAll(reviewed);
    expect(done.accepted).not.toContain(target.key);
    expect(done.skipped).toEqual([{ issueKey: target.key, why: expect.stringMatching(/changed since/i) }]);
  });

  it.each([undefined, 'all', [{ issueKey: 'DSP-1' }]])('refuses a review of %j', async (reviewed) => {
    await expect(act('acceptStep', { incidentKey: INC, reviewed })).rejects.toThrow(/review/i);
    expect(transitionsDone).toEqual([]);
  });

  it('refuses to queue refunds or file the bug when the figures changed', async () => {
    const reviewed = await card();
    await intake(newDispute(LATE));
    await expect(queueRefunds(reviewed)).rejects.toThrow(/changed/i);
    await expect(fileBug(reviewed)).rejects.toThrow(/changed/i);
    await expect(act('queueRefunds', { incidentKey: INC })).rejects.toThrow(/changed|review/i);
    expect(runSql('SELECT * FROM refund_queue')).toEqual([]);
    expect(bugs()).toEqual([]);
  });

  it('offers only disputes Exhibita itself says to accept, on complete evidence', async () => {
    const mc = issueFor(FEW[0]!);
    const r1 = (await readStoredRecord(mc.id))!;
    await collectAndSave(mc, { ...r1, dispute: { ...r1.dispute, network: 'mastercard' } }, 'DSP');
    const half = issueFor(FEW[1]!);
    httpHooks.push((r) => (r.product === 'confluence' ? reply(503, {}) : undefined));
    await expect(collectAndSave(half, (await readStoredRecord(half.id))!, 'DSP')).rejects.toThrow();
    httpHooks.length = 0;
    const c = await card();
    expect(c.plan.accept.map((a) => a.issueKey)).toEqual([issueFor(FEW[2]!).key]);
    expect(c.openToAccept).toBe(1);
  });
});

describe('F-02: the replaced refund, the held one and the accepted chargeback are told apart', () => {
  it('names the proactive refund as the reason, then cancels the held row on acceptance', async () => {
    await queueRefunds(await card());
    await intake(newDispute(LATE));
    const late = issueFor(LATE);
    expect(late.status).toBe('New');
    expect((await readStoredRecord(late.id))!.evidence.find((e) => e.type === 'refund')!.state).toBe('voided-replaced-by-proactive-refund');
    expect(row(LATE)!.status).toBe('held');
    await acceptAll(await card());
    expect(late.status).toBe('Accepted');
    expect(row(LATE)!.status).toBe('cancelled');
    expect(commentsOn(late.key)).not.toContain('No refund was owed');
    expect(commentsOn(late.key)).toMatch(/proactive refund.*cancelled/i);
    const other = issueFor(FEW[2]!);
    await collectAndSave(other, (await readStoredRecord(other.id))!, 'DSP');
    expect((await readStoredRecord(other.id))!.evidence.find((e) => e.type === 'refund')!.state).toBe('voided-settled-by-dispute');
  });
});

describe('F-03, F-04: money already returned is never returned again', () => {
  const credit = (orderId: string, cents: number) => runSql('UPDATE charges SET amount_refunded = ? WHERE order_id = ?', cents, orderId);

  it('queues only what is still owed', async () => {
    credit(LATE, 5_000);
    await queueRefunds(await card());
    expect(row(LATE)).toMatchObject({ amount: 3_900, status: 'queued' });
  });

  it('does not take an earlier refund on the same charge off what is owed', async () => {
    const r = world.refunds.find((x) => x.orderId === LATE)!;
    runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at, completed_at) VALUES ('REF-OLD', ?, ?, 2000, 'USD', 'completed', '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000')", LATE, r.chargeId);
    runSql('UPDATE charges SET amount = amount + 2000 WHERE id = ?', r.chargeId); // room for both refunds
    credit(LATE, 2_000);
    await queueRefunds(await card());
    expect(row(LATE)).toMatchObject({ amount: r.amount });
  });

  it('never counts a credit towards a refund that was not sent before one that was', async () => {
    const r = world.refunds.find((x) => x.orderId === LATE)!;
    runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at, completed_at) VALUES ('REF-SENT', ?, ?, 10000, 'USD', 'completed', '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000', '2026-01-01 00:00:00.000')", LATE, r.chargeId);
    runSql("UPDATE refunds SET status = 'approved', completed_at = NULL WHERE id = ?", r.id);
    runSql('UPDATE charges SET amount = amount + 10000 WHERE id = ?', r.chargeId); // room for both refunds
    credit(LATE, r.amount + 500);
    await queueRefunds(await card());
    expect(row(LATE)).toMatchObject({ amount: r.amount });
  });

  it('keeps a refund owed when the processor has no record of its charge', async () => {
    const r = world.refunds.find((x) => x.orderId === LATE)!;
    runSql('DELETE FROM charges WHERE id = ?', r.chargeId);
    expect((await card()).blast.customersNotYetDisputed).toBe(247);
    expect([...(await owedRefundIds([r.id]))]).toEqual([r.id]);
    expect([...(await settledRefundIds([r.id]))]).toEqual([]);
  });

  it('does not offer a dispute whose evidence rests on a refund the records no longer show as owed on its charge', async () => {
    const r = world.refunds.find((x) => x.orderId === FEW[0])!;
    runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, charged_at, amount_refunded) VALUES ('ch_other', ?, 'cus_x', ?, 'USD', '2026-01-01 00:00:00.000', 0)", FEW[0]!, r.amount);
    runSql("UPDATE refunds SET charge_id = 'ch_other' WHERE id = ?", r.id);
    const target = issueFor(FEW[0]!);
    const c = await card();
    expect(c.plan.accept.map((a) => a.issueKey)).not.toContain(target.key);
    expect(c.plan.review.find((x) => x.issueKey === target.key)!.why).toContain(r.id);
    await acceptAll(c);
    expect(target.status).not.toBe('Accepted');
  });

  it('does not send a dispute back to a person once accepting it has settled its refund', async () => {
    await acceptAll(await card());
    expect(issueFor(FEW[0]!).status).toBe('Accepted');
    // Still listed with what was reviewed, so a step that failed half way can be run again.
    expect((await card()).plan.accept.map((a) => a.issueKey)).toContain(issueFor(FEW[0]!).key);
  });

  it.each([100, 1_000_000])('skips a dispute whose charge was credited %i after its evidence was read', async (cents) => {
    const c = await card();
    credit(FEW[0]!, cents);
    const done = await acceptAll(c);
    const key = issueFor(FEW[0]!).key;
    expect(done.accepted).toHaveLength(2);
    expect(done.skipped).toEqual([{ issueKey: key, why: expect.stringMatching(/refunded/) }]);
    expect(issueFor(FEW[0]!).status).not.toBe('Accepted');
  });

  it('sees that credit even after the stuck refund was replaced', async () => {
    await queueRefunds(await card());
    await intake(newDispute(LATE));
    const c = await card();
    credit(LATE, 8_900);
    const done = await acceptAll(c);
    expect(done.accepted).not.toContain(issueFor(LATE).key);
  });
});

describe('F-05: a disputed order never keeps a payable proactive refund', () => {
  it('retries a hold that failed, and still collects the evidence', async () => {
    await queueRefunds(await card());
    sqlHooks.push((text) => { if (/SET status = 'held'/.test(text)) throw new Error('sql is down'); });
    const first = await Promise.resolve(intake(newDispute(LATE))).then((r) => r as unknown, (e: unknown) => e);
    expect(first, 'the queue must be asked to deliver the event again').toBeTruthy();
    expect((await readStoredRecord(issueFor(LATE).id))!.collectedAt).not.toBeNull();
    sqlHooks.length = 0;
    await intake(newDispute(LATE));
    expect(row(LATE)!.status).toBe('held');
    expect(commentsOn(issueFor(LATE).key)).toContain('on hold');
    expect([...issues.values()].filter((i) => i.summary.includes(LATE))).toHaveLength(1);
  });

  it('rebuilds a missing record even while the hold keeps failing', async () => {
    await queueRefunds(await card());
    await intake(newDispute(LATE));
    const late = issueFor(LATE);
    store.delete(`record:${late.id}`);
    sqlHooks.push((text) => { if (/FROM refund_queue WHERE order_id/.test(text)) throw new Error('sql is down'); });
    expect(await intake(newDispute(LATE))).toBeTruthy();
    expect((await readStoredRecord(late.id))!.collectedAt).not.toBeNull();
  });

  it('explains the hold on a dispute whose work item did not exist yet when its refund was queued', async () => {
    const c = await card();
    const g = gate();
    httpHooks.push(async (r) => { if (r.method === 'POST' && r.path === '/rest/api/3/issue') await g.hold(); });
    const arriving = intake(newDispute(LATE));
    await g.arrived;
    httpHooks.length = 0;
    await queueRefunds(c);
    expect(row(LATE)!.status).toBe('held');
    g.open();
    await arriving;
    expect(commentsOn(issueFor(LATE).key)).toContain('on hold');
  });

  it('holds a refund queued while its dispute was arriving', async () => {
    const c = await card();
    const g = gate();
    httpHooks.push(async (r) => { if (r.method === 'POST' && r.path.endsWith('/issue/bulk')) await g.hold(); });
    const queueing = queueRefunds(c);
    await g.arrived;
    await intake(newDispute(LATE));
    g.open();
    await queueing;
    expect(row(LATE)!.status).toBe('held');
    expect(commentsOn(issueFor(LATE).key)).toContain('on hold');
  });

  it('never writes it as payable, also when the run stops right after queueing it', async () => {
    const c = await card();
    let stopped = false;
    sqlHooks.push(async (text) => {
      if (stopped) throw new Error('the run was stopped');
      if (!/INSERT IGNORE INTO refund_queue/.test(text)) return;
      // The dispute arrives after the last look at who is affected, and finds nothing to hold yet.
      const [mine] = sqlHooks.splice(0);
      await intake(newDispute(LATE));
      sqlHooks.push(mine!);
      stopped = true;
    });
    await expect(queueRefunds(c)).rejects.toThrow();
    sqlHooks.length = 0;
    expect(row(LATE)!.status).toBe('held');
    // Refunds are queued in batches, and the run stopped after the first one.
    expect(runSql("SELECT COUNT(*) AS n FROM refund_queue WHERE status = 'queued'")[0]!.n).toBe(INSERT_BATCH - 1);
    // The next run says why, once the stopped one's lock is no longer in its way.
    runSql('DELETE FROM action_claims');
    await queueRefunds(await card());
    expect(row(LATE)!.status).toBe('held');
    expect(commentsOn(issueFor(LATE).key).match(/on hold/g)).toHaveLength(1);
  });
});

describe('F-12: nothing about hidden disputes is shown or acted on', () => {
  beforeEach(() => { hidden.add(issueFor(FEW[0]!).key); });

  it('withholds every total, and never shows an unknown count as zero', async () => {
    const full = JSON.stringify(await card());
    const c = await card();
    expect(c.totalsWithheld).toBe(true);
    expect(c.plan.costBug).toEqual({ summary: '' });
    expect(c.tokens).toBeNull();
    expect(c.blast.customersNotYetDisputed).toBeNull();
    expect(c.queuedRefunds).toBeNull();
    expect(full).not.toMatch(/\$\d/);
    expect(full).not.toContain(`"${issueFor(FEW[0]!).key}"`);
  });

  it('UPG-4: a page left open from the released version can still draw the card, and learns nothing from it', async () => {
    for (const withheld of [true, false]) {
      hidden.clear();
      if (withheld) hidden.add(issueFor(FEW[0]!).key);
      const c = await card();
      expect(c.totalsWithheld).toBe(withheld);
      // What that page reads a property of without looking first: a missing one leaves the whole page blank.
      const { cluster, blast, plan, labels, actions } = c as unknown as Record<string, Record<string, unknown>>;
      for (const part of [cluster, blast, labels, actions]) expect(part).toBeTypeOf('object');
      expect(plan).toMatchObject({ accept: expect.any(Array), voidRefunds: [], costBug: { summary: expect.any(String) } });
      expect(c).toMatchObject({ disputes: expect.any(Array), openToAccept: expect.any(Number), pendingRepairs: expect.any(Number), hiddenFromYou: expect.any(Number) });
    }
  });

  it('refuses the actions that cover the whole incident', async () => {
    hidden.clear();
    const seenAll = await card();
    hidden.add(issueFor(FEW[0]!).key);
    await expect(queueRefunds(seenAll)).rejects.toThrow(/cannot see|do not have access/i);
    await expect(fileBug(seenAll)).rejects.toThrow(/cannot see|do not have access/i);
    hidden.clear();
    httpHooks.push((r) => (r.path.endsWith('/issue/bulkfetch') && r.as === 'user' ? reply(503, {}) : undefined));
    await expect(queueRefunds(seenAll)).rejects.toThrow(/could not check.*try again/i);
    expect(runSql('SELECT * FROM refund_queue')).toEqual([]);
    expect(bugs()).toEqual([]);
  });

  it('accepts only the visible ones and never names the hidden one', async () => {
    const done = await acceptAll(await card());
    expect(done.accepted).toHaveLength(2);
    expect(JSON.stringify(done)).not.toContain(`"${issueFor(FEW[0]!).key}"`);
  });

  it('keeps the counts from the agent tool too, and whether any were accepted', async () => {
    hidden.clear();
    await queueRefunds(await card());
    await acceptAll(await card());
    hidden.add(issueFor(FEW[0]!).key);
    const answer = (await findRelatedDisputes({ issueKey: issueFor(FEW[1]!).key })) as { actionsTaken: { accepted: unknown; refundsQueued: { count: number | null } } };
    expect(answer.actionsTaken.refundsQueued.count).toBeNull();
    expect(answer.actionsTaken.accepted).toMatch(/^Withheld: /);
  });
});

describe('F-16: two different actions at once keep both results', () => {
  it('files one bug when refunds are being queued at the same time', async () => {
    const c = await card();
    const g = gate();
    let held = false;
    kvHooks.push(async (op, key) => { if (!held && op === 'set' && key.startsWith('cluster:')) { held = true; await g.hold(); } });
    const queueing = queueRefunds(c);
    await g.arrived;
    const bug = await fileBug(c);
    g.open();
    await queueing;
    const after = await card();
    expect(after.actions).toMatchObject({ costBug: { key: bug.key }, refundsQueued: { trackingKey: expect.any(String) } });
    expect((await fileBug(after)).key).toBe(bug.key);
    expect(bugs()).toHaveLength(1);
  });

  it('still reads what was done before this change', async () => {
    const { kvs } = (await import('../support/forge')).kvsModule;
    await kvs.set(`cluster:${issues.get(INC)!.id}`, { costBug: { at: '2026-12-08T00:00:00.000Z', by: 'x', key: 'DEP-9' } });
    expect((await card()).actions.costBug!.key).toBe('DEP-9');
    expect((await fileBug(await card())).key).toBe('DEP-9');
    expect(bugs()).toEqual([]);
  });
});

describe('F-31: a dispute someone else just accepted is not an error', () => {
  it('settles it quietly, with no raw Jira text', async () => {
    const target = issueFor(FEW[0]!);
    httpHooks.push((r) => {
      if (r.method !== 'POST' || r.path !== `/rest/api/3/issue/${target.id}/transitions`) return undefined;
      target.status = 'Accepted';
      return reply(400, { errorMessages: ['It seems that you have tried to perform an illegal workflow operation.'] });
    });
    const done = await acceptAll(await card());
    expect(done.accepted).toHaveLength(2);
    expect(done.skipped).toEqual([]);
    expect(runSql("SELECT status FROM refunds WHERE order_id = ?", FEW[0]!)[0]!.status).toBe('voided');
  });

  it('explains a refusal in plain words and carries on', async () => {
    const target = issueFor(FEW[0]!);
    httpHooks.push((r) => (r.method === 'POST' && r.path === `/rest/api/3/issue/${target.id}/transitions` ? reply(400, { errorMessages: ['Field X is required.'] }) : undefined));
    const done = await acceptAll(await card());
    expect(done.accepted).toHaveLength(2);
    expect(done.skipped).toHaveLength(1);
    expect(JSON.stringify(done.skipped)).not.toMatch(/errorMessages|\{\\"/);
  });
});

describe('F-32: the confirmation counts only what is left to cancel', () => {
  it('drops refunds already cancelled with an accepted dispute', async () => {
    const before = await card();
    expect(before.refundsToCancel).toBe(3);
    await act('acceptStep', { incidentKey: INC, reviewed: reviewOf(before).slice(0, 1) });
    expect(await card()).toMatchObject({ openToAccept: 2, refundsToCancel: 2 });
  });

  it('counts a refund still owed on a dispute accepted by hand, and cancels it', async () => {
    issueFor(FEW[0]!).status = 'Accepted';
    const c = await card();
    expect(c).toMatchObject({ openToAccept: 2, pendingRepairs: 1, refundsToCancel: 3 });
    await acceptAll(c);
    expect(await card()).toMatchObject({ pendingRepairs: 0, refundsToCancel: 0 });
    expect(disputeFor(FEW[0]!).orderId).toBe(FEW[0]);
  });
});
