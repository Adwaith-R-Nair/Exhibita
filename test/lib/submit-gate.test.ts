// F-06, F-10, F-28 and N-1: nothing may be submitted on evidence that is being read again, was only partly
// read, or was read by an older run, and a source that fails must never look like a source with nothing in it.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import type { DisputeRecord } from '../../src/core/record';
import { collectAndSave } from '../../src/lib/collect';
import { evaluateIssue } from '../../src/lib/evaluate-issue';
import { readStoredRecord, saveRecord } from '../../src/lib/records';
import { panelHandler } from '../../src/resolvers/panel';
import { validateSubmit } from '../../src/validator/submit';
import { demoSite, issueFor, world } from '../support/demo-site';
import { addCommentTo, addIssue, gate, httpHooks, invoke, issues, kvHooks, published, reply, sqlHooks, type FakeIssue } from '../support/forge';

const ORDER = 'ORD-10252'; // a Fight with every item met
let issue: FakeIssue;
const submit = () => validateSubmit({ issue: { key: issue.key, id: issue.id } });
const stored = async () => (await readStoredRecord(issue.id)) as DisputeRecord;
const collect = async () => collectAndSave(issue, await stored(), 'DSP');
const isTicketSearch = (r: { path: string; body: unknown }) => r.path.startsWith('/rest/api/3/search') && JSON.stringify(r.body).includes('text ~');
const isRecordedTicketRead = (r: { path: string; body: unknown }) => r.path.endsWith('/issue/bulkfetch') && JSON.stringify(r.body).includes('exhibita-ticket');

beforeEach(async () => {
  await demoSite([ORDER]);
  issue = issueFor(ORDER);
  expect(await submit()).toEqual({ result: true });
});

describe('F-06, F-28: collecting again closes the gate until every source is read', () => {
  it('blocks submission while the first source is still being read', async () => {
    const g = gate();
    sqlHooks.push(async (text) => { if (/FROM orders WHERE id/.test(text)) await g.hold(); });
    const run = collect();
    await g.arrived;
    expect((await submit()).result).toBe(false);
    g.open();
    await run;
    expect(await submit()).toEqual({ result: true });
  });

  it.each([
    ['the source settings', () => kvHooks.push((op, key) => { if (op === 'get' && key === 'sources:v1') throw new Error('storage is down'); })],
    ['the order', () => sqlHooks.push((text) => { if (/FROM orders WHERE id/.test(text)) throw new Error('sql is down'); })],
    ['the tickets', () => httpHooks.push((r) => (isTicketSearch(r) ? reply(500, {}) : undefined))],
  ])('stays blocked when reading %s fails', async (_what, breakIt) => {
    breakIt();
    await expect(collect()).rejects.toThrow();
    kvHooks.length = sqlHooks.length = httpHooks.length = 0;
    expect((await submit()).result).toBe(false);
    await collect();
    expect(await submit()).toEqual({ result: true });
  });

  it('blocks while Jira reports a comment it could not return, then recovers', async () => {
    const ticket = addIssue('SUP', { summary: ORDER, description: 'Order question', reporter: { accountId: 'customer-1', accountType: 'customer' } });
    expect(await submit()).toEqual({ result: true });
    httpHooks.push((r) => {
      if (isTicketSearch(r)) return reply(200, { issues: [{
        id: ticket.id, key: ticket.key,
        fields: { summary: ORDER, created: ticket.created, description: ticket.description, reporter: ticket.reporter, comment: { comments: [], total: 1 } },
      }], isLast: true });
      if (r.path.includes(`/issue/${ticket.key}/comment?`)) return reply(200, { startAt: 0, comments: [], total: 1 });
    });
    expect((await submit()).result).toBe(false);
    httpHooks.pop();
    expect(await submit()).toEqual({ result: true });
  });

  it.each(['fails', 'finds a denial'])('rejects an in-flight submission when a newer collection %s', async (change) => {
    // The validator already asked for tickets. Jira takes a while to deliver the earlier answer.
    const waiting = gate();
    let first = true;
    httpHooks.push(async (r) => {
      if (!first || !isTicketSearch(r)) return;
      first = false;
      await waiting.hold();
      return reply(200, { issues: [], isLast: true });
    });
    const pending = submit();
    await waiting.arrived;
    try {
      if (change === 'fails') {
        httpHooks.push((r) => isTicketSearch(r) ? reply(503, {}) : undefined);
        await expect(collect()).rejects.toThrow();
        httpHooks.pop();
      } else {
        addIssue('SUP', { summary: ORDER, description: 'The parcel never arrived.', reporter: { accountId: 'customer-1', accountType: 'customer' } });
        await collect();
      }
      expect((await evaluateIssue(issue.key, issue.id)).verdict?.canSubmit).toBe(false);
    } finally {
      waiting.open();
    }
    expect((await pending).result).toBe(false);
    expect((await submit()).result).toBe(false);
  });

  it('never lets an older run replace a newer one', async () => {
    const g = gate();
    let first = true;
    httpHooks.push(async (r) => { if (isTicketSearch(r) && first) { first = false; await g.hold(); } });
    const older = collect();
    await g.arrived;
    const newer = await collect();
    const heard = published.length;
    g.open();
    await older;
    expect(await stored()).toEqual(newer);
    expect(published.length).toBe(heard);
  });

  it.each([undefined, '', 'yesterday-ish', 0])('treats a collection date of %j as not collected', async (collectedAt) => {
    await saveRecord(issue, { ...(await stored()), collectedAt } as DisputeRecord);
    expect((await evaluateIssue(issue.key, issue.id)).verdict!.incomplete).toBe(true);
    expect((await submit()).result).toBe(false);
  });

  it('tells the panel about the failure and leaves an incomplete view to retry from', async () => {
    httpHooks.push((r) => (isTicketSearch(r) ? reply(500, {}) : undefined));
    const context = { extension: { issue: { key: issue.key, id: issue.id } } };
    const failed = await invoke(panelHandler, 'collectAgain', {}, context);
    expect(JSON.stringify(failed)).toMatch(/Searching/);
    const view = await invoke(panelHandler, 'getEvaluation', {}, context) as { state: string; collectedAt: string | null; verdict: { canSubmit: boolean } };
    expect(view).toMatchObject({ state: 'ready', collectedAt: null, verdict: { canSubmit: false } });
  });
});

describe('N-1: a failed policy read is not "no policy"', () => {
  // Investigate, because the policy the customer accepted was not in force. With no policies it looks like a Fight.
  beforeEach(async () => {
    await demoSite(['ORD-10258']);
    issue = issueFor('ORD-10258');
    expect((await evaluateIssue(issue.key, issue.id)).verdict).toMatchObject({ recommendation: 'investigate', canSubmit: false });
  });

  it('blocks submission when Confluence cannot be read', async () => {
    httpHooks.push((r) => (r.product === 'confluence' ? reply(503, {}) : undefined));
    await expect(collect()).rejects.toThrow();
    httpHooks.length = 0;
    expect((await submit()).result).toBe(false);
  });

  it('still collects when a policy page was deleted', async () => {
    httpHooks.push((r) => (r.product === 'confluence' ? reply(404, {}) : undefined));
    await expect(collect()).resolves.toMatchObject({ collectedAt: expect.any(String) });
  });
});

describe('the project lookup behind the ticket search', () => {
  const lookup = (r: { path: string }) => /^\/rest\/api\/3\/project\/SUP/.test(r.path);

  it.each([429, 500, 503])('fails the run on an HTTP %i instead of searching by a stale key', async (status) => {
    httpHooks.push((r) => (lookup(r) ? reply(status, {}) : undefined));
    await expect(collect()).rejects.toThrow(/Reading project SUP/);
    httpHooks.length = 0;
    expect((await submit()).result).toBe(false);
  });

  it('still collects when Jira has no such project (404)', async () => {
    httpHooks.push((r) => (lookup(r) ? reply(404, {}) : undefined));
    await expect(collect()).resolves.toMatchObject({ collectedAt: expect.any(String) });
  });
});

describe('F-10: what the customer wrote later counts too', () => {
  const ticketFor = (orderId: string) =>
    [...issues.values()].find((i) => (i.properties['exhibita-ticket'] as { orderId?: string } | undefined)?.orderId === orderId)!;
  const subject = world.disputes
    .map((d) => (d.payload as { data: { object: { metadata?: { order_id?: string } } } }).data.object.metadata?.order_id)
    .find((o) => o && world.tickets.some((t) => t.orderId === o))!;
  const heard = async () => (await stored()).evidence.filter((e) => e.type === 'customer-message').map((e) => `${e.state}: ${e.meta?.quote}`).join(' | ');
  const LATER = `About ${subject}: my refund has not arrived and I still want my money back.`;

  beforeEach(async () => {
    await demoSite([subject]);
    issue = issueFor(subject);
  });

  it('reads a public reply from the customer', async () => {
    expect(await heard()).not.toContain('refund-not-received');
    addCommentTo(ticketFor(subject).key, LATER);
    await collect();
    expect(await heard()).toContain('refund-not-received: arrived');
  });

  it('keeps a reply from an account that never named the order for a person, not as the customer\'s words (T10)', async () => {
    addCommentTo(ticketFor(subject).key, 'My refund has not arrived.', { author: { accountId: 'colleague', accountType: 'customer' } });
    await collect();
    expect(await heard()).not.toContain('refund-not-received');
    expect((await stored()).evidence.filter((e) => e.type === 'unattributed-message').map((e) => e.state)).toContain('refund-not-received');
  });

  it('never reads an internal note, an agent reply or a comment of unknown visibility as the customer', async () => {
    const before = await heard();
    const key = ticketFor(subject).key;
    addCommentTo(key, LATER, { jsdPublic: false });
    addCommentTo(key, LATER, { author: { accountId: 'agent-7', accountType: 'atlassian' } });
    addCommentTo(key, LATER, { jsdPublic: undefined as never });
    await collect();
    expect(await heard()).toBe(before);
  });

  it('reads the rest when Jira returns only the first comments', async () => {
    const key = ticketFor(subject).key;
    for (let i = 0; i < 60; i++) addCommentTo(key, 'Automatic status update.', { author: { accountId: 'agent-7', accountType: 'atlassian' } });
    addCommentTo(key, LATER);
    httpHooks.push(async (r) => {
      if (!isRecordedTicketRead(r)) return undefined;
      const hit = issues.get(key)!;
      const fields = { description: hit.description, created: hit.created, issuelinks: [], reporter: hit.reporter, comment: { comments: hit.comments.slice(0, 20), total: hit.comments.length, maxResults: 20 } };
      return reply(200, { issues: [{ id: hit.id, key, fields, properties: hit.properties }] });
    });
    await collect();
    expect(await heard()).toContain('refund-not-received: arrived');
  });
});
