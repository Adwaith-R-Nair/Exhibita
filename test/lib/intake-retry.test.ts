// What intake does when the evidence could not be read: the queue is asked for the event again until it can,
// and is left alone when asking cannot help. Also what intake sends out: a one-line summary and a bare signal.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import type { DisputeRecord } from '../../src/core/record';
import type { Dispute } from '../../src/core/types';
import { DISPUTE_CREATED_CHANNEL, processIntake } from '../../src/intake/consumer';
import { collectAndSave } from '../../src/lib/collect';
import { createIssue } from '../../src/lib/jira';
import { demoSite, intake, issueFor, newDispute } from '../support/demo-site';
import { addProject, issues, kvHooks, projects, published, requests, runSql, sqlHooks, store } from '../support/forge';

const ORDER = 'ORD-10039';
interface Retry { retryOptions: { retryAfter: number; retryData?: unknown } }

/** Deliver the event as Forge does again after `retry`, for the `count`th time. */
const redeliver = (d: Dispute, retry: Retry, count = 1, body: Record<string, unknown> = {}) =>
  processIntake({ body: { dispute: d, raw: {}, ...body }, retryContext: { retryCount: count, retryReason: 'FUNCTION_RETRY_REQUEST', retryData: retry.retryOptions.retryData } } as never) as Promise<Retry | undefined>;
const first = (d: Dispute) => intake(d, false) as unknown as Promise<Retry | undefined>;
const record = () => store.get(`record:${issueFor(ORDER).id}`) as DisputeRecord;
const collecting = (text: string) => /FROM support_tickets/.test(text);
/** Evidence cannot be read until the returned function is called. */
function breakCollection(error: () => Error = () => new Error('SQL rate limit')): () => void {
  sqlHooks.push((text) => { if (collecting(text)) throw error(); });
  return () => { sqlHooks.length = 0; };
}
/** While the next collection reads the tickets, a person presses "Collect evidence again", and that newer run fails. */
function overtakeAndFail(): { newer: () => unknown } {
  let reads = 0;
  let newer: unknown;
  sqlHooks.push(async (text) => {
    if (!collecting(text)) return;
    if (++reads === 2) throw new Error('SQL rate limit');
    if (reads > 1) return;
    const { id, key } = issueFor(ORDER);
    newer = await collectAndSave({ id, key }, record(), 'DSP').catch((e: unknown) => e);
  });
  return { newer: () => newer };
}
const writes = () => requests.filter((r) => r.method !== 'GET' && !/search|bulkfetch/.test(r.path)).length;

beforeEach(async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await demoSite([]);
  published.length = 0;
});

describe('evidence that could not be read', () => {
  it('is asked for again, later each time, until it is read', async () => {
    const d = newDispute(ORDER);
    const heal = breakCollection();
    let answer = await first(d);
    expect(record().collectedAt).toBeNull();
    const waits: number[] = [];
    for (let n = 1; n <= 7; n++) {
      expect(answer).toBeDefined();
      waits.push(answer!.retryOptions.retryAfter);
      answer = await redeliver(d, answer!, n);
    }
    expect(waits[0]).toBeGreaterThanOrEqual(30);
    expect(waits[0]).toBeLessThanOrEqual(60);
    expect(waits[3]).toBeGreaterThanOrEqual(240);
    expect(waits.at(-1)).toBe(900);
    heal();
    expect(await redeliver(d, answer!, 8)).toBeUndefined();
    expect(record().collectedAt).not.toBeNull();
    expect([...issues.keys()].filter((k) => k.startsWith('DSP-'))).toHaveLength(1);
  });

  it('is asked for after the refund was held and the pages were told', async () => {
    runSql("INSERT INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES ('INC-1', ?, 'c', 100, 'USD', 'queued', '2026-12-01 00:00:00.000', 'a', NULL)", ORDER);
    breakCollection();
    expect(await first(newDispute(ORDER))).toBeDefined();
    expect(runSql('SELECT status FROM refund_queue WHERE order_id = ?', ORDER)).toEqual([{ status: 'held' }]);
    expect(published.filter((p) => p.channel === DISPUTE_CREATED_CHANNEL)).toHaveLength(1);
  });

  it('is read again when the storage quota ran out part way', async () => {
    const d = newDispute(ORDER);
    let n = 0;
    kvHooks.push((op, key) => { if (key.startsWith('progress:') && ++n > 2) throw Object.assign(new Error('Too many requests'), { code: 'RATE_LIMIT_EXCEEDED' }); });
    const answer = await first(d);
    expect(answer).toBeDefined();
    kvHooks.length = 0;
    expect(await redeliver(d, answer!)).toBeUndefined();
    expect(record().collectedAt).not.toBeNull();
  });
});

describe('a collection overtaken by a newer one that failed', () => {
  it('is asked for again on a new dispute', async () => {
    const d = newDispute(ORDER);
    const { newer } = overtakeAndFail();
    const answer = await first(d);
    expect(newer()).toEqual(new Error('SQL rate limit'));
    expect(record().collectedAt).toBeNull();
    expect(answer?.retryOptions.retryData).toEqual({ collectOnly: true });
    sqlHooks.length = 0;
    expect(await redeliver(d, answer!)).toBeUndefined();
    expect(record().collectedAt).not.toBeNull();
  });

  it.each([['New', true], ['Accepted', false]])('is asked for again on a later delivery unless the work item is finished (%s)', async (status, asks) => {
    const d = newDispute(ORDER);
    const heal = breakCollection();
    const answer = (await first(d))!;
    heal();
    if (status !== 'New') issueFor(ORDER).status = status;
    overtakeAndFail();
    const next = await redeliver(d, answer);
    expect(record().collectedAt).toBeNull();
    expect(next !== undefined).toBe(asks);
  });

  it('is not asked for again when the newer one finished', async () => {
    const d = newDispute(ORDER);
    let reads = 0;
    sqlHooks.push(async (text) => {
      if (!collecting(text) || ++reads > 1) return;
      const { id, key } = issueFor(ORDER);
      await collectAndSave({ id, key }, record(), 'DSP');
    });
    expect(await first(d)).toBeUndefined();
    expect(record().collectedAt).not.toBeNull();
  });
});

describe('asking again stops', () => {
  it('when the evidence is too large to store: it would be every time', async () => {
    const d = newDispute(ORDER);
    breakCollection(() => Object.assign(new Error('Value too large'), { code: 'MAX_SIZE' }));
    expect(await first(d)).toBeUndefined();
    expect(await first(d)).toBeUndefined(); // and the same when the dispute is delivered again
    expect(record().collectedAt).toBeNull();
  });

  it('when a person collected it meanwhile: nothing is read or written again', async () => {
    const d = newDispute(ORDER);
    const heal = breakCollection();
    const answer = (await first(d))!;
    heal();
    expect(await first(d)).toBeUndefined();
    const before = JSON.stringify(record());
    const n = writes();
    expect(await redeliver(d, answer)).toBeUndefined();
    expect(JSON.stringify(record())).toBe(before);
    expect(writes()).toBe(n);
  });

  it.each(['Accepted', 'Lost', 'Won'])('when the work item is finished (%s)', async (status) => {
    const d = newDispute(ORDER);
    breakCollection();
    const answer = (await first(d))!;
    issueFor(ORDER).status = status;
    expect(await redeliver(d, answer)).toBeUndefined();
  });

  it('when the work item was deleted: the retry does not bring it back, but a new webhook does', async () => {
    const d = newDispute(ORDER);
    const heal = breakCollection();
    const answer = (await first(d))!;
    heal();
    issues.delete(issueFor(ORDER).key);
    expect(await redeliver(d, answer)).toBeUndefined();
    expect([...issues.keys()].filter((k) => k.startsWith('DSP-'))).toEqual([]);
    expect(await first(d)).toBeUndefined();
    expect([...issues.keys()].filter((k) => k.startsWith('DSP-'))).toHaveLength(1);
  });

  it('when the demo it belongs to was removed', async () => {
    store.set('demo:seed:v1', { runId: 'run-1', disputesKey: 'DSP', status: 'done' });
    const d = newDispute(ORDER);
    breakCollection();
    const answer = (await processIntake({ body: { dispute: d, raw: {}, demo: true, demoRun: 'run-1' } } as never)) as unknown as Retry;
    expect(answer).toBeDefined();
    store.delete('demo:seed:v1');
    expect(await redeliver(d, answer, 1, { demo: true, demoRun: 'run-1' })).toBeUndefined();
  });
});

describe('a refund that could not be held', () => {
  it('is asked for again even when the work item was deleted meanwhile', async () => {
    runSql("INSERT INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES ('INC-1', ?, 'c', 100, 'USD', 'queued', '2026-12-01 00:00:00.000', 'a', NULL)", ORDER);
    const d = newDispute(ORDER);
    sqlHooks.push((text) => { if (/UPDATE refund_queue/.test(text)) throw new Error('SQL is down'); });
    const answer = (await first(d))!;
    expect(answer).toBeDefined();
    sqlHooks.length = 0;
    issues.delete(issueFor(ORDER).key);
    expect(await redeliver(d, answer)).toBeUndefined();
    expect(runSql('SELECT status FROM refund_queue WHERE order_id = ?', ORDER)).toEqual([{ status: 'held' }]);
  });
});

describe('what intake sends out', () => {
  it.each([
    ['the order id', { orderId: 'ORD\r\n77' }, 'on ORD 77'],
    ['an unmapped reason', { reasonCode: null, processorReason: 'odd\nreason\u2028here' }, 'dispute: odd reason here'],
  ])('takes in a dispute with a line break in %s', async (_label, patch, expected) => {
    expect(await first(newDispute(ORDER, 'dp_lines', patch as Partial<Dispute>))).toBeUndefined();
    const made = [...issues.values()].filter((i) => i.key.startsWith('DSP-'));
    expect(made).toHaveLength(1);
    expect(made[0]!.summary).toContain(expected);
    // The id itself is kept as sent: it is matched against the ledger and the processor's records.
    if ('orderId' in patch) expect(runSql("SELECT order_id FROM disputes WHERE external_id = 'dp_lines'")[0]!.order_id).toBe('ORD\r\n77');
  });

  it('keeps every summary to one line of at most 255 characters', async () => {
    addProject('ANY');
    const made = async (summary: string) => issues.get((await createIssue({ projectId: projects.get('ANY')!, issueTypeId: '1', summary, description: 'x' })).key)!.summary;
    expect(await made('  a\tb\u0000\n\n c ')).toBe('a b c');
    expect(await made('x'.repeat(300))).toHaveLength(255);
    expect(await made(`${'x'.repeat(254)}\u{1F600}`)).toBe('x'.repeat(254)); // never half a character
  });

  it('tells every page only that a dispute arrived', async () => {
    const d = newDispute(ORDER);
    await first(d);
    const sent = published.filter((p) => p.channel === DISPUTE_CREATED_CHANNEL);
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0]!.message as object)).toEqual(['at']);
    expect(JSON.stringify(sent)).not.toMatch(new RegExp(`DSP-\\d|${d.externalId}|${issueFor(ORDER).id}`));
  });
});
