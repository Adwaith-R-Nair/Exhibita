// What the customer wrote, from the ticket in Jira to the submit gate (review T1 to T12): a written denial stops a
// submission, and only the customer's own plain words about this order are called an acknowledgement.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { unanswered, incomplete, mailReply, received } from '../support/said';
import { collectAndSave } from '../../src/lib/collect';
import { readStoredRecord } from '../../src/lib/records';
import { saveTicketRecord } from '../../src/lib/ticket-records';
import { validateSubmit } from '../../src/validator/submit';
import { demoSite, issueFor, world } from '../support/demo-site';
import { addCommentTo, addIssue, pages } from '../support/forge';

const ORDER = 'ORD-10252'; // a Fight with every item met, on "item not received"
const BY_V2 = 'ORD-10258'; // cites policy v2, which was not in force at purchase
const portal = { accountId: 'portal-customer', accountType: 'customer' };
const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });

async function look(order: string) {
  const issue = issueFor(order);
  const record = await collectAndSave(issue, (await readStoredRecord(issue.id))!, 'DSP');
  const answer = (await validateSubmit({ issue: { key: issue.key, id: issue.id } })) as { result: boolean };
  return { submit: answer.result, said: record.evidence.filter((e) => /message/.test(e.type)).map((e) => `${e.type} ${e.state}`) };
}

describe('a ticket about a dispute that is ready to submit', () => {
  beforeEach(async () => {
    await demoSite([ORDER]);
  });

  it.each([
    'I never received my order.', 'Tracking says it arrived. It did not.', 'I have not, as of today, received my order.', 'I haven\u00b4t received my order.', 'I have not received it despite your message.', 'I have received no parcel.', 'No my order is missing',
    'I was promised a refund, where is it?',
  ])('stops the submission: %s', async (text) => {
    expect((await look(ORDER)).submit).toBe(true);
    addIssue('SUP', { summary: 'Help please', description: `${ORDER}: ${text}`, reporter: portal });
    expect((await look(ORDER)).submit).toBe(false);
  });

  it.each([
    ['a quoted block', doc(p('That is wrong, I was in all day.'), { type: 'blockquote', content: [p('My parcel arrived on Tuesday.')] })],
    ['a line quoted as in plain mail', doc(p('That is wrong, I was in all day.'), p('> My parcel arrived on Tuesday.'))],
  ])('never takes %s for the customer\'s own words (T6)', async (_what, body) => {
    const t = addIssue('SUP', { summary: 'Help please', description: `About ${ORDER}`, reporter: portal });
    addCommentTo(t.key, '', { body });
    expect((await look(ORDER)).said.join()).not.toContain('acknowledged-receipt');
  });

  it('does not count the arrival of another order (T9)', async () => {
    addIssue('SUP', { summary: 'Help please', description: `ORD-99999 arrived, thanks. When will ${ORDER} be here?`, reporter: portal });
    expect((await look(ORDER)).said.join()).not.toContain('acknowledged-receipt');
  });

  it.each([
    'I did not receive ORD-99999.',
    'ORD-99999 never arrived.',
    'I never received my previous order.',
    'My previous order never arrived.',
  ])('keeps a denial about a different order off this one: %s', async (other) => {
    addIssue('SUP', { summary: 'Delivery', description: `${ORDER} arrived today. ${other}`, reporter: portal });
    const result = await look(ORDER);
    expect(result.said.join()).not.toContain('denied-receipt');
    expect(result.submit).toBe(true);
  });

  it.each([
    'ORD-99999 and ORD-10252 never arrived.',
    'I never received ORD-10252 or ORD-99999.',
    'I never received ORD-10252. ORD-99999 arrived.',
    'ORD-10252 is my previous order. My previous order never arrived.',
    'I never received the other half of ORD-10252.',
    'ORD-10252 arrived today. My previous order never arrived. Actually this one did not arrive either.',
  ])('keeps a denial that can still be about the disputed order: %s', async (text) => {
    addIssue('SUP', { summary: 'Delivery', description: text, reporter: portal });
    expect((await look(ORDER)).submit).toBe(false);
  });

  it('still reads a plain confirmation', async () => {
    addIssue('SUP', { summary: 'Thank you', description: `${ORDER} arrived this morning, thanks.`, reporter: portal });
    expect(await look(ORDER)).toEqual({ submit: true, said: ['customer-message acknowledged-receipt'] });
  });

  it('on a recorded ticket, a colleague confirms nothing, and what they say against us reaches a person (T10)', async () => {
    const t = addIssue('SUP', { summary: 'parcel', description: 'Hello, a question about my order.' });
    const customerId = world.orders.find((o) => o.id === ORDER)!.customerId;
    await saveTicketRecord({ issueId: t.id, customerId, orderId: ORDER, refundId: null, messages: [{ commentId: null, author: 'customer', at: '2026-12-01T00:00:00.000Z' }] });
    const colleague = { author: { accountId: 'colleague', accountType: 'customer' } };
    addCommentTo(t.key, 'Got my parcel, thanks', colleague);
    expect(await look(ORDER)).toEqual({ submit: true, said: [] });
    addCommentTo(t.key, 'It never arrived here', colleague);
    expect(await look(ORDER)).toEqual({ submit: false, said: ['unattributed-message denied-receipt'] });
  });
});

it.each<[string, (v: Record<string, unknown>) => void]>([
  ['is missing', (v) => void delete v.effectiveFrom],
  ['cannot be read', (v) => void (v.effectiveFrom = 'soon')],
])('a policy version whose date %s does not become submittable (T11)', async (_what, change) => {
  await demoSite([BY_V2]);
  expect((await look(BY_V2)).submit).toBe(false);
  for (const page of pages.values()) for (const v of (page.property as { versions?: Record<string, unknown>[] } | undefined)?.versions ?? []) if (v.version === 'v2') change(v);
  expect((await look(BY_V2)).submit).toBe(false);
});

describe('what the submit gate does with replies about delivery', () => {
  beforeEach(async () => {
    await demoSite([ORDER]);
  });

  it.each([...unanswered, ...incomplete])('holds a ready Fight on %s', async (text) => {
    addIssue('SUP', { summary: 'Help please', description: 'About ' + ORDER + '.\n' + text, reporter: portal });
    const result = await look(ORDER);
    expect(result.submit).toBe(false);
    expect(result.said.join()).toMatch(/customer-message (denied-receipt|received-incomplete)/);
    expect(result.said.join()).not.toContain('acknowledged-receipt');
  });

  it.each(received)('allows a ready Fight on %s', async (text) => {
    addIssue('SUP', { summary: 'Help please', description: text.includes('ORD-') ? text.replace('ORD-10001', ORDER) : ORDER + '.\n' + text, reporter: portal });
    expect(await look(ORDER)).toEqual({ submit: true, said: ['customer-message acknowledged-receipt'] });
  });

  it.each(['blockquote', '> ', '&gt; ', 'On Tue, Support wrote:\n', '-----Original Message-----\n'])('ignores an order named only in quoted mail (%s)', async (quote) => {
    const t = addIssue('SUP', { summary: 'parcel', description: 'Hello, a question about my order.' });
    const customerId = world.orders.find((o) => o.id === ORDER)!.customerId;
    await saveTicketRecord({ issueId: t.id, customerId, orderId: ORDER, refundId: null, messages: [{ commentId: null, author: 'customer', at: '2026-12-01T00:00:00.000Z' }] });
    const block = quote === 'blockquote';
    const [reply, original] = mailReply(ORDER, block ? '' : quote);
    const body = doc(p(reply!), block ? { type: 'blockquote', content: [p(original!)] } : p(original!));
    addCommentTo(t.key, '', { author: { accountId: 'colleague', accountType: 'customer' }, body });
    expect(await look(ORDER)).toEqual({ submit: true, said: [] });
  });
});
