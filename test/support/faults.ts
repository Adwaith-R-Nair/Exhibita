import { vi } from 'vitest';
import { systemicHandler } from '../../src/resolvers/systemic';
import { BY_PERSON } from '../../src/core/account';
import { owedRefundIds } from '../../src/lib/store';
import { demoSite, intake, newDispute } from './demo-site';
import { arm, disarm, fault, resetFault, type Err, type Mode } from './faulty';
import { invoke, issues, runSql } from './forge';

export const LATE = 'ORD-10039';
export const FEW = ['ORD-10001', 'ORD-10002', 'ORD-10003'];
export const INC = 'INC-1';

export interface Card { cluster: { incidentKey: string }; plan: { accept: { issueKey: string; token: string }[] }; tokens: { refunds: string; bug: string } | null; actions: Record<string, unknown> }
export const call = async <T>(fn: string, payload: unknown = {}): Promise<T> => {
  const r = (await invoke(systemicHandler, fn, payload)) as unknown;
  const s = JSON.stringify(r) ?? '';
  if (/"__exhibitaError"|"exhibitaError"|"failed":true/.test(s)) throw new Error(s);
  return r as T;
};
export const card = async () => (await call<{ clusters: Card[] }>('getView')).clusters[0]!;
export const reviewOf = (c: Card) => c.plan.accept.map(({ issueKey, token }) => ({ issueKey, token }));

/** Time passes between a user's clicks and the queue's redeliveries; claims and intents wait for it (D-26). */
export const later = (minutes = 4) => vi.setSystemTime(new Date(Date.now() + minutes * 60_000));

/**
 * Every kind of failure the full sweep tries. The compact one tries only a lost answer on each write: the call
 * took effect and the caller was told it failed, which leaves the same state as a failure before the next call.
 */
export const variants = (kind: string, full = false): [Mode, Err][] =>
  kind.startsWith('http')
    ? full ? [['before', 429], ['before', 500], ['before', 403], ['before', 404], ['before', 'timeout'], ['after', 'timeout'], ['after', 500]] : [['after', 'timeout']]
    : full ? [['before', 'throw'], ['after', 'throw']] : [['after', 'throw']];

export async function money(): Promise<string[]> {
  const bad: string[] = [];
  // A person may decide that a refund is not to be paid at all; nothing is then left to queue for that order.
  const decided = new Set(runSql('SELECT order_id FROM dispute_settlements WHERE dispute_id = ?', BY_PERSON).map((r) => r.order_id));
  const ledger = runSql('SELECT external_id, order_id, issue_key FROM disputes');
  const refunds = runSql('SELECT id, order_id, status, decline_reason FROM refunds');
  const queue = runSql('SELECT order_id, status FROM refund_queue');
  for (const d of ledger) {
    const i = issues.get(String(d.issue_key));
    if (!i) { bad.push(`ledger ${d.external_id} -> missing issue ${d.issue_key}`); continue; }
    const order = String(d.order_id);
    const accepted = i.status === 'Accepted';
    const closed = accepted || i.status === 'Won' || i.status === 'Lost';
    const q = queue.filter((r) => r.order_id === order);
    if (q.some((r) => r.status === 'queued') && !(i.status === 'Won' || i.status === 'Lost')) bad.push(`${order}: payable queued refund while dispute ${i.key} is ${i.status}`);
    const rs = refunds.filter((r) => r.order_id === order);
    if (accepted) {
      const owed = await owedRefundIds(rs.map((r) => String(r.id)));
      if (owed.size) bad.push(`${order}: accepted ${i.key} but refund(s) ${[...owed]} still payable (paid twice)`);
    }
    if (rs.some((r) => r.status === 'voided') && !accepted && !decided.has(order) && !q.some((r) => r.status === 'queued' || r.status === 'held')) bad.push(`${order}: refund voided but dispute ${i.key} is ${i.status} and nothing queued (customer owed nowhere)`);
    void closed;
  }
  // voided refund of an order with no dispute must have a queue row
  for (const r of refunds.filter((r) => r.status === 'voided')) {
    const hasDispute = ledger.some((d) => d.order_id === r.order_id);
    if (!hasDispute && !queue.some((q) => q.order_id === r.order_id && q.status !== 'cancelled')) bad.push(`${r.order_id}: refund ${r.id} voided, no dispute, no queue row`);
  }
  const track = [...issues.values()].filter((i) => i.labels.includes('proactive-refund'));
  if (track.length > 1) bad.push(`tracking items: ${track.map((t) => t.key)}`);
  const bugs = [...issues.values()].filter((i) => i.labels.includes('dispute-cost'));
  if (bugs.length > 1) bad.push(`cost bugs: ${bugs.map((t) => t.key)}`);
  for (const d of ledger) {
    const n = [...issues.values()].filter((i) => JSON.stringify(i.description).includes(`Processor dispute: ${d.external_id}`)).length;
    if (n !== 1) bad.push(`work items for ${d.external_id}: ${n}`);
  }
  return bad;
}

/** Sweep: `setup` builds state, `action` is the flow (may call several resolver calls), `retry` converges. */
/** A call that changes something: the only ones the compact sweep fails, since a failed read changes nothing to repair. */
const isWrite = (kind: string) => /^(kv\.(set|delete)|sql (INSERT|UPDATE|DELETE)|http (jira|conf) (POST|PUT|DELETE))/.test(kind);

export async function sweep(name: string, setup: () => Promise<void>, action: () => Promise<unknown>, retry: () => Promise<unknown>, extra: () => Promise<string[]> = async () => [], full = false) {
  const results: string[] = [];
  const realNow = Date.now();
  await setup();
  resetFault(); arm(1e9, 'before', 'throw');
  await action().catch(() => undefined);
  const total = fault.count; const kinds = [...fault.kinds]; disarm();
  let runs = 0;
  for (let at = 1; at <= total; at++) {
    if (!full && !isWrite(kinds[at]!)) continue;
    for (const [m, e] of variants(kinds[at]!, full)) {
      runs++;
      vi.setSystemTime(realNow);
      await setup();
      arm(at, m, e);
      let threw = false;
      try { await action(); } catch { threw = true; }
      const kind = fault.firedKind; const fired = fault.fired; disarm();
      const mid = await money();
      let converged = false;
      for (let t = 0; t < 4 && !converged; t++) { later(); try { await retry(); converged = true; } catch { /* user clicks again */ } }
      const bad = [...(converged ? [] : ['retry never converged']), ...(await money()), ...(await extra())];
      const midNew = mid.filter((b) => !/work items/.test(b));
      // Between the failure and the retry some states are expected (a refund not yet held, a refund not yet cancelled);
      // only where the retry leaves things is a defect, so the middle is shown in the log and not failed on.
      if (bad.length || (midNew.length && process.env.SWEEP_LOG)) results.push(`#${at} ${m} ${e} [${kind}] fired=${fired} threw=${threw}${midNew.length ? ` MID: ${midNew.join(' | ')}` : ''}${bad.length ? ` END: ${bad.join(' | ')}` : ''}`);
    }
  }
  if (process.env.SWEEP_LOG) console.log(`${name}: calls=${total} runs=${runs}\n${results.join('\n')}`);
  return { total, runs, results };
}
export { demoSite, intake, newDispute };
