// What the proof rests on, through the real queue, panel and submit gate: a refund of one part of a charge (EV-1),
// what a customer writes after disputing (EV-2), times in Jira's own zone (EV-4), an address that could not be read
// (EV-5) and a pack from before stored records were read in today's terms (EV-6).

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => {
  const m = await import('../support/forge');
  return { ...m.apiModule, privacy: { reportPersonalData: async () => [] } };
});
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { packFingerprint } from '../../src/core/pack';
import type { DisputeRecord } from '../../src/core/record';
import type { Finding } from '../../src/core/challenge/challenge';
import type { EvidenceItem } from '../../src/core/types';
import { panelHandler } from '../../src/resolvers/panel';
import { validateSubmit } from '../../src/validator/submit';
import { demoSite, intake, issueFor, newDispute, world } from '../support/demo-site';
import { addCommentTo, addIssue, httpHooks, invoke, issues, pages, reply, runSql, store, type FakeIssue } from '../support/forge';

const FIGHT = 'ORD-10252'; // Item not received, every item met
const RECEIPT = 'I received the parcel, thank you. Sorry for the dispute.';
const NOT_RECEIVED = { processorReason: 'product_not_received', reasonCode: 'visa-13.1', networkReasonCode: '13.1' };
const customer = { accountId: 'portal-customer', accountType: 'customer' };
const submit = (i: FakeIssue) => validateSubmit({ issue: { key: i.key, id: i.id } });
const panel = (i: FakeIssue, fn = 'getEvaluation') => invoke(panelHandler, fn, {}, { extension: { issue: { key: i.key, id: i.id } } }) as Promise<any>;
const recordOf = (i: FakeIssue) => store.get(`record:${i.id}`) as DisputeRecord;

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });

describe('EV-5: the site address', () => {
  it('fails the run when it cannot be read, like every other source', async () => {
    await demoSite([]);
    httpHooks.push((r) => (r.path.includes('serverInfo') ? reply(503, {}) : undefined));
    await intake(newDispute(FIGHT, 'dp_x', NOT_RECEIVED)).catch(() => undefined);
    const i = issueFor(FIGHT);
    expect((await panel(i)).verdict).toMatchObject({ incomplete: true, canSubmit: false });
    expect((await submit(i)).result).toBe(false);

    httpHooks.length = 0;
    const v = await panel(i, 'collectAgain');
    expect(v.verdict).toMatchObject({ incomplete: false, canSubmit: true });
    expect(v.evidence.find((e: EvidenceItem) => e.type === 'policy').source.url).toMatch(/^https:/);
  });
});

describe('evidence in a reused process', () => {
  it('builds links for the site of each collection, even when work item keys repeat', async () => {
    const origins: string[][] = [];
    for (const host of ['first.example', 'second.example']) {
      await demoSite([]);
      httpHooks.push((r) => r.path.endsWith('/serverInfo') ? reply(200, { baseUrl: `https://${host}` }) : undefined);
      await intake(newDispute(FIGHT, 'dp_site', NOT_RECEIVED));
      await intake(newDispute('ORD-10001', 'dp_refund'));
      const items = [FIGHT, 'ORD-10001'].flatMap((order) => recordOf(issueFor(order)).evidence);
      const links = items.flatMap((e) => e.source.url ? [new URL(e.source.url)] : []);
      expect(links.some((u) => u.pathname.startsWith('/wiki/'))).toBe(true);
      expect(links.some((u) => u.pathname.startsWith('/browse/'))).toBe(true);
      origins.push([...new Set(links.map((u) => u.host))]);
    }
    expect(origins).toEqual([['first.example'], ['second.example']]);
  });

  it('keeps the page version but never sends an old cached address to the panel', async () => {
    await demoSite([FIGHT]);
    const issue = issueFor(FIGHT);
    const old = structuredClone(recordOf(issue));
    delete old.collectedWith;
    const source = old.evidence.find((e) => e.type === 'policy')!.source;
    const page = new URL(source.url!);
    source.url = 'https://earlier.example' + page.pathname + page.search;
    store.set(`record:${issue.id}`, old);
    const shown = await panel(issue);
    expect(JSON.stringify(shown)).not.toContain('earlier.example');
    expect(shown.evidence.find((e: EvidenceItem) => e.type === 'policy').source.url).toBe(page.pathname + page.search);
    expect(recordOf(issue)).toEqual(old);
  });

  it('blocks submission when Jira succeeds without giving a site address', async () => {
    await demoSite([FIGHT]);
    httpHooks.push((r) => r.path.endsWith('/serverInfo') ? reply(200, {}) : undefined);
    expect((await submit(issueFor(FIGHT))).result).toBe(false);
  });

  it('blocks submission if the current address cannot be read after an earlier success', async () => {
    await demoSite([FIGHT]);
    const issue = issueFor(FIGHT);
    expect((await submit(issue)).result).toBe(true);
    httpHooks.push((r) => r.path.endsWith('/serverInfo') ? reply(503, {}) : undefined);
    expect((await submit(issue)).result).toBe(false);
  });
});

describe('EV-1: a refund of part of a charge, and a dispute of part of it', () => {
  /** The parcel was lost and `refunded` of the charge went back before the dispute. One dispute for each amount. */
  const partly = async (refunded: number, ...disputed: number[]) => {
    await demoSite([]);
    const c = world.charges.find((x) => x.orderId === FIGHT)!;
    const of = (share: number) => Math.floor(c.amount * share);
    runSql("UPDATE orders SET ship_status = 'lost', delivered_at = NULL, signed_by = NULL WHERE id = ?", FIGHT);
    runSql("UPDATE charges SET amount_refunded = ?, refunded_at = '2026-12-10 00:00:00.000' WHERE id = ?", of(refunded), c.id);
    runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, approved_at, completed_at) VALUES ('REF-H', ?, ?, ?, ?, 'completed', '2026-12-09 00:00:00.000', '2026-12-09 00:00:00.000', '2026-12-10 00:00:00.000')", FIGHT, c.id, of(refunded), c.currency);
    const out = [];
    for (const [n, share] of disputed.entries()) {
      await intake(newDispute(FIGHT, `dp_${n}`, { ...NOT_RECEIVED, amount: of(share) as never }));
      const [row] = runSql('SELECT issue_key FROM disputes WHERE external_id = ?', `dp_${n}`);
      const i = issues.get(String(row!.issue_key))!;
      out.push([(await panel(i)).verdict.recommendation, (await submit(i)).result]);
    }
    return out;
  };

  it('does not let the refund of one half answer a dispute of the other', async () => {
    expect(await partly(0.5, 0.5)).toEqual([['investigate', false]]);
  });
  it('nor when both halves are disputed, each as large as the refund', async () => {
    expect(await partly(0.5, 0.5, 0.5)).toEqual([['investigate', false], ['investigate', false]]);
  });
  it('still answers a dispute of any part once the whole charge is back', async () => {
    expect(await partly(1, 0.5)).toEqual([['fight', true]]);
  });
});

describe('EV-2: what arrives after the dispute and only helps', () => {
  it('a customer confirming receipt does not block a proven Fight, and the panel says it came late', async () => {
    await demoSite([FIGHT]);
    const i = issueFor(FIGHT);
    expect(await submit(i)).toEqual({ result: true });
    addIssue('SUP', { summary: `Order ${FIGHT}`, description: RECEIPT, created: '2026-12-18T05:00:00.000Z', reporter: customer });
    expect(await submit(i)).toEqual({ result: true });
    const v = await panel(i, 'collectAgain');
    expect(v.verdict).toMatchObject({ recommendation: 'fight', canSubmit: true });
    expect(v.findings.map((f: Finding) => [f.rule, f.severity])).toEqual([['evidence-after-dispute', 'note']]);
    expect(await submit(i)).toEqual({ result: true });
  });

  it('a refund declined after the dispute is the proof, not an old one on another charge of the order (PA-1)', async () => {
    await demoSite([]);
    const c = world.charges.find((x) => x.orderId === FIGHT)!;
    runSql("INSERT INTO charges (id, order_id, customer_id, amount, currency, amount_refunded, charged_at) VALUES ('ch_b', ?, ?, 3000, 'USD', 0, '2026-11-20 00:00:00.000')", FIGHT, c.customerId);
    runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, decline_reason) VALUES ('REF-OTHER', ?, 'ch_b', 3000, 'USD', 'voided', '2026-12-09 00:00:00.000', 'Asked us to stop')", FIGHT);
    runSql("INSERT INTO refunds (id, order_id, charge_id, amount, currency, status, requested_at, decline_reason) VALUES ('REF-OWN', ?, ?, ?, 'USD', 'declined', '2026-12-18 05:00:00.000', 'Outside window')", FIGHT, c.id, c.amount);
    await intake(newDispute(FIGHT, 'dp_x')); // Credit not processed
    const i = issueFor(FIGHT);
    const v = await panel(i);
    expect(v.evaluation.checks[0]).toMatchObject({ id: 'credit-processed', evidence: { source: { key: 'refunds/REF-OWN' } } });
    expect(await submit(i)).toEqual({ result: true });
  });
});

describe("EV-4: Jira's times", () => {
  it('are put in UTC, for a ticket and for a comment, so every exhibit shows the same kind of day', async () => {
    await demoSite([FIGHT]);
    const i = issueFor(FIGHT);
    const t = addIssue('SUP', { summary: `Order ${FIGHT}`, description: 'I received the parcel, thank you.', created: '2026-12-01T20:00:00.000Z', reporter: customer });
    addCommentTo(t.key, 'I received the parcel, thank you.', { created: '2026-12-03T21:00:00.000Z' });
    const v = await panel(i, 'collectAgain');
    expect(v.evidence.filter((e: EvidenceItem) => e.source.key === t.key).map((e: EvidenceItem) => e.at)).toEqual(['2026-12-01T20:00:00.000Z', '2026-12-03T21:00:00.000Z']);
    for (const e of v.evidence as EvidenceItem[]) expect(e.at).toMatch(/Z$/);
  });

  it('and so are the dates on a policy page that somebody typed with an offset', async () => {
    await demoSite([FIGHT]);
    for (const p of pages.values()) for (const ver of (p.property as { versions: { effectiveFrom: string }[] }).versions) ver.effectiveFrom = new Date(Date.parse(ver.effectiveFrom) + 330 * 60_000).toISOString().replace('Z', '+0530');
    const v = await panel(issueFor(FIGHT), 'collectAgain');
    expect(v.evidence.find((e: EvidenceItem) => e.type === 'policy').meta.effectiveFrom).toMatch(/Z$/);
    expect(v.verdict.canSubmit).toBe(true);
  });
});

describe('EV-6: a pack built before stored records were read in today’s terms', () => {
  const pack = (i: FakeIssue, fingerprint: string) => store.set(`pack:${i.id}`, { pageId: '1', url: 'https://x/1', title: 't', builtAt: '2026-12-15T00:00:00.000Z', builtBy: 'analyst', fingerprint });
  /** A refund on another charge of the order under the state earlier versions gave it, on a dispute already sent. */
  const earlier = async () => {
    await demoSite([FIGHT]);
    const i = issueFor(FIGHT);
    const r = structuredClone(recordOf(i));
    r.evidence.push({ id: 'ev-refund-REF-o', type: 'refund', state: 'completed-after-dispute', kind: 'fact', source: { kind: 'sql', key: 'refunds/REF-o' }, at: '2026-12-17T00:00:00.000Z', meta: { refundId: 'REF-o', amount: 3000, currency: 'USD', chargeId: 'ch_other' } });
    store.set(`record:${i.id}`, r);
    i.status = 'Submitted';
    return { i, r };
  };

  it('still matches the record it was built from, as stored or as it is read now', async () => {
    const { i, r } = await earlier();
    const v = await panel(i);
    expect(v.evidence.at(-1).state).toBe('closed-on-another-charge');
    pack(i, packFingerprint(r.dispute, r.evidence));
    expect((await panel(i)).pack.matches).toBe(true);
    pack(i, packFingerprint(r.dispute, [...r.evidence.slice(0, -1), { ...r.evidence.at(-1)!, state: 'closed-on-another-charge' }]));
    expect((await panel(i)).pack.matches).toBe(true);
  });

  it('and no longer matches once the evidence really changes', async () => {
    const { i, r } = await earlier();
    pack(i, packFingerprint(r.dispute, r.evidence));
    store.set(`record:${i.id}`, { ...r, evidence: r.evidence.slice(1) });
    expect((await panel(i)).pack.matches).toBe(false);
  });
});
