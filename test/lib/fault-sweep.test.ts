// A compact version of the fault sweep: for every call a flow makes, make that one call fail before it takes
// effect, or after it did (its answer lost), then retry as a person or the queue would. No dispute may be
// lost, no work item made twice, no one paid twice. The full sweep tries every kind of failure on every call.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/faulty')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/faulty')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/faulty')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { call, card, demoSite, FEW, INC, intake, LATE, newDispute, reviewOf, sweep, type Card } from '../support/faults';
import { issueFor } from '../support/demo-site';
import { arm, disarm, fault, resetFault, type Err, type Mode } from '../support/faulty';
import { installFullSite, admin, drain, kvKeys, resetSite, runSetup } from '../support/fullsite';
import { issues, reset, runSql } from '../support/forge';

const FULL = process.env.FULL_SWEEP === '1';
/** A full sweep breaks every call in turn, hundreds of runs for one action. */
const LIMIT = FULL ? 900_000 : 120_000;
afterEach(() => vi.useRealTimers());

const queue = async () => call('queueRefunds', { incidentKey: INC, token: (await card()).tokens?.refunds });
const bug = async () => call('fileCostBug', { incidentKey: INC, token: (await card()).tokens?.bug });

describe('fault sweep', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));

  it('intake: a dispute arriving after refunds were queued, one failed call at a time', async () => {
    const d = newDispute(LATE);
    const { total, results } = await sweep(
      'INTAKE',
      async () => { await demoSite(FEW); await queue(); },
      async () => { await intake(d); },
      // The queue redelivers until the event is accepted as done.
      async () => { const r = await intake(d); if (r) throw new Error('asked for the event again'); },
      async () => {
        const bad: string[] = [];
        if (runSql('SELECT * FROM disputes WHERE external_id = ?', d.externalId).length !== 1) bad.push('no ledger row');
        if (runSql("SELECT * FROM refund_queue WHERE order_id = ? AND status = 'queued'", LATE).length > 0) bad.push('payable refund with an open dispute');
        return bad;
      },
      FULL,
    );
    expect(total).toBeGreaterThan(20);
    expect(results).toEqual([]);
  }, LIMIT);

  it('queue refunds, then file the cost bug: no second tracking item or bug', async () => {
    const { total, results } = await sweep('QUEUE+BUG', () => demoSite(FEW), async () => { await queue(); await bug(); }, async () => { await queue(); await bug(); }, async () => [], FULL);
    expect(total).toBeGreaterThan(20);
    expect(results).toEqual([]);
    void issues;
  }, LIMIT);

  it('accepting the cluster, one failed call at a time', async () => {
    const accept = async () => {
      for (let i = 0; i < 10; i++) {
        const c = await card();
        const r = await call<{ remaining: number }>('acceptStep', { incidentKey: INC, reviewed: reviewOf(c) });
        if (r.remaining === 0) return;
      }
    };
    const { results } = await sweep('ACCEPT', () => demoSite(FEW), accept, accept, async () => [], FULL);
    expect(results).toEqual([]);
  }, LIMIT);

  /** What each change to a held or queued refund leaves behind, however it was interrupted: one audit entry and one note. */
  const toldOnce = (action: string, note: string, status: string) => async () => {
    const bad: string[] = [];
    const audits = runSql('SELECT detail FROM audit_log WHERE action = ?', action).length;
    if (audits !== 1) bad.push(`${audits} audit entries`);
    const notes = issueFor(LATE).comments.filter((c) => JSON.stringify(c.body).includes(note)).length;
    if (notes !== 1) bad.push(`${notes} notes`);
    const [row] = runSql('SELECT status, untold FROM refund_queue WHERE order_id = ?', LATE);
    if (row!.status !== status || row!.untold !== null) bad.push(`row ${JSON.stringify(row)}`);
    return bad;
  };
  type Held = Card & { tokens: { held: string }; untold: number; held: { won: number; person?: number }; byHand: { orderId: string; token: string }[]; queueFixes: { hold: number } };
  const heldCard = async () => (await card()) as Held;
  /** As a person would: press the button while the page offers it. */
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      const c = await heldCard();
      if (c.untold + c.held.won + (c.held.person ?? 0) === 0) return;
      const r = await call<{ stopped?: boolean }>('settleHeld', { incidentKey: INC, token: c.tokens.held });
      if (r.stopped) throw new Error('stopped part way');
    }
  };
  const disputed = async (status: string, amount?: number) => {
    await demoSite(FEW);
    await queue();
    await intake(newDispute(LATE, 'dp_late', amount === undefined ? {} : { amount: amount as never }));
    issueFor(LATE).status = status;
    issueFor(LATE).comments = [];
  };

  it('settling a held refund: released once, with one audit entry and one note', async () => {
    const { results } = await sweep('SETTLE', () => disputed('Won'), settle, settle, toldOnce('cluster-settle-held', 'was released to the payments queue', 'queued'), FULL);
    expect(results).toEqual([]);
  }, LIMIT);

  it('a cancel by a person: cancelled once, and told as that person\'s decision', async () => {
    const cancel = async () => {
      const item = (await heldCard()).byHand.find((b) => b.orderId === LATE);
      if (item) await call('settleByHand', { incidentKey: INC, orderId: LATE, choice: 'cancel', token: item.token });
      await settle();
    };
    const { results } = await sweep('BY HAND', () => disputed('Lost', 1000), cancel, cancel, toldOnce('cluster-settle-by-hand', 'was cancelled by a person', 'cancelled'), FULL);
    expect(results).toEqual([]);
  }, LIMIT);

  it('putting on hold a refund an earlier version left payable', async () => {
    const fix = async () => {
      if ((await heldCard()).queueFixes.hold > 0) await queue();
      await settle();
    };
    const setup = async () => { await disputed('Lost', 1000); runSql("UPDATE refund_queue SET status = 'queued' WHERE order_id = ?", LATE); };
    const { results } = await sweep('FIX QUEUE', setup, fix, fix, toldOnce('cluster-fix-queue', 'is on hold', 'held'), FULL);
    expect(results).toEqual([]);
  }, LIMIT);
});

describe('sending a test dispute, one failed call at a time', () => {
  it('every one that arrives is on record for removal, and no order is disputed twice', async () => {
    reset();
    resetSite();
    installFullSite();
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
    await runSetup();
    await drain();
    const ledger = () => runSql("SELECT external_id, order_id FROM disputes WHERE external_id LIKE 'dp_test_%'");
    resetFault();
    arm(1e9, 'before', 'throw');
    await admin('sendTestDispute');
    const kinds = [...fault.kinds];
    disarm();
    await drain();
    expect(kinds.length).toBeGreaterThan(8);
    const bad: string[] = [];
    for (let at = 1; at < kinds.length; at++) {
      for (const [mode, err] of [['before', 500], ['after', 'timeout']] as [Mode, Err][]) {
        arm(at, mode, err);
        await admin('sendTestDispute');
        disarm();
        await drain();
        const known = kvKeys().filter((k) => k.startsWith('demo:test-dispute:'));
        const rows = ledger();
        if (rows.some((r) => !known.includes(`demo:test-dispute:${String(r.external_id)}`))) bad.push(`#${at} ${mode} ${fault.firedKind}: arrived, not on record`);
        if (new Set(rows.map((r) => r.order_id)).size !== rows.length) bad.push(`#${at} ${mode} ${fault.firedKind}: one order disputed twice`);
        if (known.length > rows.length) bad.push(`#${at} ${mode} ${fault.firedKind}: on record, never sent`);
        // Start the next one from a clean slate, so the demo does not run out of orders.
        runSql("DELETE FROM disputes WHERE external_id LIKE 'dp_test_%'");
        runSql("DELETE FROM action_claims WHERE claim_key LIKE 'test-order:%'");
        for (const k of known) (await import('../support/forge')).store.delete(k);
      }
    }
    expect(bad).toEqual([]);
  }, LIMIT);
});
