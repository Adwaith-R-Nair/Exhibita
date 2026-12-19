// Nothing a customer or the processor sends may be too big or too odd for Forge to store or queue (D-32):
// values over 240 KiB, events over 100 KB, and characters a storage key may not have.

import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { COLLECT_SOURCES } from '../../src/core/sources/types';
import { handleIntake } from '../../src/intake/webtrigger';
import { processIntake } from '../../src/intake/consumer';
import { collectAndSave, forgetProgress, readProgress } from '../../src/lib/collect';
import { readStoredRecord } from '../../src/lib/records';
import { validateSubmit } from '../../src/validator/submit';
import { demoSite, intake, issueFor, newDispute, world } from '../support/demo-site';
import { addCommentTo, gate, httpHooks, issues, kvHooks, published, queued, reply, runSql, store } from '../support/forge';

const ORDER = 'ORD-10252';
const TICKETED = world.tickets.find((t) => t.orderId && world.disputes.some((d) => JSON.stringify(d.payload).includes(`"${t.orderId}"`)))!.orderId!;
const MANY = 'Thanks for the refund. I never received my refund. It arrived, thank you. It never arrived. I want a refund. Please cancel my subscription. I did not make this purchase. I was charged twice. It is broken.';
const collect = async (order: string) => {
  const t = issueFor(order);
  return collectAndSave(t, (await readStoredRecord(t.id))!, 'DSP');
};

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });

describe('PF-3: no amount of customer text stops a collection', () => {
  const ticketOf = (order: string) => [...issues.values()].find((i) => (i.properties['exhibita-ticket'] as { orderId?: string } | undefined)?.orderId === order)!;

  it.each([[60, MANY], [600, 'I never received my refund'], [40, MANY.repeat(40)]])('%i comments', async (n, text) => {
    await demoSite([TICKETED]);
    // Only an account that named the order is taken for the customer (T10).
    addCommentTo(ticketOf(TICKETED).key, `This is about ${TICKETED}.`);
    for (let i = 0; i < n; i++) addCommentTo(ticketOf(TICKETED).key, text);
    const record = await collect(TICKETED);
    expect(record.collectedAt).not.toBeNull();
    const states = record.evidence.filter((e) => e.type === 'customer-message').map((e) => e.state);
    expect(states).toContain('refund-not-received');
    // The earliest and the latest of each kind are kept, and the record says what was left out.
    expect(states.filter((s) => s === 'refund-not-received')).toHaveLength(10);
    expect(record.evidence.some((e) => /more messages say the same/.test(e.note ?? ''))).toBe(true);
  });

  it('a stage that cannot be kept for display does not stop the run', async () => {
    await demoSite([ORDER]);
    const id = issueFor(ORDER).id;
    kvHooks.push((op, key) => { if (op === 'set' && key.startsWith(`progress:${id}:`)) throw new Error('storage is slow'); });
    expect((await collect(ORDER)).collectedAt).not.toBeNull();
    const t = issueFor(ORDER);
    expect((await validateSubmit({ issue: { key: t.key, id: t.id } })).result).toBe(true);
  });

  it('the panel can still ask for the evidence as it stood after each stage', async () => {
    await demoSite([ORDER]);
    published.length = 0;
    await collect(ORDER);
    const heard = published.map((p) => p.message as { stage: string; run: string }).filter((m) => m.stage !== 'done');
    expect(heard.map((m) => m.stage)).toEqual(COLLECT_SOURCES.slice(0, -1));
    const sizes = await Promise.all(heard.map(async (m) => (await readProgress(issueFor(ORDER).id, m.run, m.stage as never))!.length));
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
    expect(await readProgress(issueFor(ORDER).id, 'another-run', 'order')).toBeNull();
  });
});

describe('F1-5: an overtaken run never costs the newer one its evidence', () => {
  /** Hold the first storage write the test picks, let a whole newer run finish, then let the older one go on. */
  async function overtake(pick: (key: string, value: unknown) => boolean) {
    await demoSite([ORDER]);
    const t = issueFor(ORDER);
    const g = gate();
    let first = true;
    kvHooks.push(async (op, key, value) => { if (op === 'set' && first && pick(key, value)) { first = false; await g.hold(); } });
    const older = collect(ORDER);
    await g.arrived;
    const newer = await collect(ORDER);
    g.open();
    await older;
    return { newer, stored: (await readStoredRecord(t.id))!, id: t.id };
  }
  const finished = (value: unknown) => !!(value as { collectedAt?: string } | null)?.collectedAt;

  it.each<[string, (key: string, value: unknown) => boolean]>([
    ['its finished copy', (key, value) => key.startsWith('progress:') && finished(value)],
    ['its finished record', (key, value) => key.startsWith('record:') && finished(value)],
    ['an unfinished record', (key, value) => key.startsWith('record:') && !finished(value)],
    ['a stage', (key) => /^progress:\d+:tickets/.test(key)],
  ])('when the older run is slow to write %s', async (_what, pick) => {
    const { newer, stored } = await overtake(pick);
    expect(stored.collectedAt).not.toBeNull();
    expect(stored.evidence).toEqual(newer.evidence);
  });

  it('evidence put back for a run that has itself been overtaken does not open the gate', async () => {
    await demoSite([ORDER]);
    const t = issueFor(ORDER);
    const [late, back] = [gate(), gate()];
    let writes = 0;
    kvHooks.push(async (op, key, value) => {
      if (op !== 'set' || !key.startsWith('record:') || !finished(value)) return;
      writes++;
      if (writes === 1) await late.hold(); // the first run's finished record
      if (writes === 3) await back.hold(); // the second run's evidence, put back by the first
    });
    const first = collect(ORDER);
    await late.arrived;
    await collect(ORDER);
    late.open();
    await back.arrived;
    httpHooks.push((r) => (r.path.includes('/search/jql') ? reply(500, {}) : undefined));
    await expect(collect(ORDER)).rejects.toThrow();
    back.open();
    await first;
    expect((await readStoredRecord(t.id))!.collectedAt).toBeNull();
    expect((await validateSubmit({ issue: { key: t.key, id: t.id } })).result).toBe(false);
  });

  it('only the latest finished copy is kept, and removal leaves none', async () => {
    const { id } = await overtake((key, value) => key.startsWith('progress:') && finished(value));
    await collect(ORDER);
    expect([...store.keys()].filter((k) => k.startsWith(`progress:${id}:final`))).toHaveLength(1);
    await forgetProgress(id);
    expect([...store.keys()].filter((k) => k.startsWith('progress:'))).toEqual([]);
  });
});

describe('PAGES-2: a run that fails says so, once, and only while it is the latest', () => {
  const events = () => published.map((p) => p.message as { stage: string; run: string }).filter((e) => e.stage);

  it('announces "failed" last, with its run id, and still fails', async () => {
    await demoSite([ORDER]);
    published.length = 0;
    httpHooks.push((r) => (/project\/INC/.test(r.path) ? reply(500, {}) : undefined));
    await expect(collect(ORDER)).rejects.toThrow();
    expect(events().at(-1)!.stage).toBe('failed');
    expect(events().filter((e) => e.stage === 'failed')).toHaveLength(1);
    expect(new Set(events().map((e) => e.run)).size).toBe(1);
  });

  it('a run that fails after a newer one took over stays quiet', async () => {
    await demoSite([ORDER]);
    const held = gate();
    let first = true;
    httpHooks.push(async (r) => {
      if (!/project\/INC/.test(r.path) || !first) return undefined;
      first = false;
      await held.hold();
      return reply(500, {});
    });
    published.length = 0;
    const old = collect(ORDER).catch((e: unknown) => e);
    await held.arrived;
    await collect(ORDER);
    held.open();
    await old;
    expect(events().map((e) => e.stage)).not.toContain('failed');
    expect(events().at(-1)!.stage).toBe('done');
  });

  it('reports why the run failed even when storage cannot say which run is the latest', async () => {
    await demoSite([ORDER]);
    let down = false;
    httpHooks.push((r) => { if (/project\/INC/.test(r.path)) { down = true; return reply(500, {}); } return undefined; });
    kvHooks.push((op, key) => { if (down && op === 'get' && key.startsWith('progress:')) throw new Error('storage is down'); });
    await expect(collect(ORDER)).rejects.toThrow(/INC/);
  });
});

describe('PF-6: any dispute id the processor sends can be taken in', () => {
  it.each(['case/2026+12=', 'dp_é', '   ', 'a'.repeat(80)])('%j makes one work item, however often it is delivered', async (id) => {
    await demoSite([]);
    for (let i = 0; i < 3; i++) await intake(newDispute('ORD-10039', id), false);
    expect([...issues.keys()].filter((k) => k.startsWith('DSP-'))).toHaveLength(1);
  });

  it('two odd ids never share a marker', async () => {
    await demoSite([]);
    await intake(newDispute('ORD-10039', 'case/1'), false);
    await intake(newDispute('ORD-10040', 'case+1'), false);
    expect([...issues.keys()].filter((k) => k.startsWith('DSP-'))).toHaveLength(2);
  });

  it('an ordinary id keeps the marker earlier versions wrote', async () => {
    await demoSite([]);
    await intake(newDispute('ORD-10039', 'dp_test-1'), false);
    expect(store.has('intake:dp_test-1')).toBe(true);
  });
});

describe('PF-7: a large webhook is still taken in', () => {
  const send = async (padding: string) => {
    await demoSite([]);
    store.set('secret:webhook-secret', 'whsec_x');
    const config = await import('../../src/lib/config');
    vi.spyOn(config, 'getWebhookSecret').mockResolvedValue('whsec_x');
    const payload = structuredClone(world.disputes[0]!.payload) as { data: { object: Record<string, unknown> } };
    payload.data.object.evidence = { uncategorized_text: padding };
    const body = JSON.stringify(payload);
    const t = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', 'whsec_x').update(`${t}.${body}`).digest('hex');
    return { body, out: await handleIntake({ method: 'POST', body, headers: { 'x-exhibita-signature': [`t=${t},v1=${signature}`] } } as never) };
  };

  it.each([['plain text', 'x'.repeat(150 * 1024)], ['text of several bytes a letter', 'é'.repeat(60 * 1024)]])('%s over the event limit is queued without the original', async (_what, padding) => {
    const { body, out } = await send(padding);
    expect(out.outputKey).toBe('queued');
    const event = queued[0]!.body as { raw: { bytes: number; sha256: string } };
    expect(Buffer.byteLength(JSON.stringify(queued[0]))).toBeLessThan(100_000);
    expect(event.raw.bytes).toBe(Buffer.byteLength(body));
    expect(event.raw.sha256).toMatch(/^[0-9a-f]{64}$/);
    await processIntake(queued[0] as never);
    expect(runSql('SELECT COUNT(*) AS n FROM disputes')[0]!.n).toBe(1);
  });

  it('one that fits keeps its original for audit', async () => {
    const { body } = await send('short');
    expect((queued[0]!.body as { raw: unknown }).raw).toEqual(JSON.parse(body));
  });
});
