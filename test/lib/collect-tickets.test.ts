// Where ticket evidence comes from (D-31): Exhibita's own record of the tickets it made, plus any other
// ticket that names the order, read to the end. Nothing editable on the work item decides whose words count.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { collectAndSave } from '../../src/lib/collect';
import { saveTicketRecord } from '../../src/lib/ticket-records';
import { readStoredRecord } from '../../src/lib/records';
import { queueProactiveRefunds } from '../../src/lib/store';
import { validateSubmit } from '../../src/validator/submit';
import { demoSite, issueFor, world } from '../support/demo-site';
import { addCommentTo, addIssue, httpHooks, issues, pages, reply, requests, runSql, searchPage, store, type FakeIssue } from '../support/forge';

const disputeOrder = (scenario: string) => (world.disputes.find((d) => d.scenario.includes(scenario))!.payload as { data: { object: { metadata: { order_id: string } } } }).data.object.metadata.order_id;
/** Fights on "credit not processed": ready to submit while nothing the customer wrote speaks against it. */
const ORDER = 'ORD-10252';
/** Fights on "not as described", which rests on the customer never having complained. */
const NO_COMPLAINT = disputeOrder('never contacted us');
const ordered = (id: string) => world.orders.find((o) => o.id === id)!;
const portal = { accountId: 'portal-customer', accountType: 'customer' };
const agent = { accountId: 'agent-7', accountType: 'atlassian' };
const at = '2026-12-01T00:00:00.000Z';
const COMPLAINT = 'I never received the package.';

let dispute: FakeIssue;
const collect = async () => collectAndSave(dispute, (await readStoredRecord(dispute.id))!, 'DSP');
const canSubmit = async () => {
  await collect();
  return (await validateSubmit({ issue: { key: dispute.key, id: dispute.id } })).result;
};
const said = async () => (await readStoredRecord(dispute.id))!.evidence.filter((e) => e.type === 'customer-message').map((e) => `${e.source.key}: ${e.state}`);

beforeEach(async () => {
  for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await demoSite([ORDER]);
  dispute = issueFor(ORDER);
  expect(await canSubmit()).toBe(true);
});

describe('S2: editing the ticket property changes nothing', () => {
  let ticket: FakeIssue;
  let complaint: string;
  type Property = { customerId: string; orderId: string | null; messages: { commentId: string | null; author: string; at: string }[] };
  const property = () => ticket.properties['exhibita-ticket'] as Property;

  /** A ticket as setup writes it: recorded in app storage, with the copy on the work item. */
  async function recorded(author: 'customer' | 'agent') {
    ticket = addIssue('SUP', { summary: 'parcel', description: 'Hello, a question about my order.' });
    complaint = addCommentTo(ticket.key, COMPLAINT, { created: at, author: { accountId: 'app', accountType: 'app' } }).id;
    const record = { customerId: ordered(ORDER).customerId, orderId: ORDER, refundId: null, messages: [{ commentId: null, author: 'customer' as const, at }, { commentId: complaint, author, at }] };
    ticket.properties['exhibita-ticket'] = structuredClone(record);
    await saveTicketRecord({ issueId: ticket.id, ...record });
  }

  it.each<[string, () => void]>([
    ['a message relabelled as support', () => { property().messages[1]!.author = 'agent'; }],
    ['a message left out', () => { property().messages.pop(); }],
    ['the ticket moved to another order', () => { property().orderId = 'ORD-99999'; }],
    ['the ticket moved to another customer', () => { property().customerId = 'cus_other'; }],
    ['the property removed', () => { delete ticket.properties['exhibita-ticket']; }],
  ])('a real complaint still blocks with %s', async (_what, edit) => {
    await recorded('customer');
    expect(await canSubmit()).toBe(false);
    edit();
    expect(await canSubmit()).toBe(false);
    expect(await said()).toContain(`${ticket.key}: denied-receipt`);
  });

  it("support's words cannot be turned into the customer's", async () => {
    await recorded('agent');
    expect(await canSubmit()).toBe(true);
    property().messages[1]!.author = 'customer';
    expect(await canSubmit()).toBe(true);
    expect(await said()).not.toContain(`${ticket.key}: denied-receipt`);
  });

  it('a property on a ticket Exhibita never recorded counts for nothing', async () => {
    await recorded('agent');
    const other = addIssue('SUP', { summary: 'parcel', description: 'Got it, thanks!' });
    other.properties['exhibita-ticket'] = { customerId: ordered(ORDER).customerId, orderId: ORDER, refundId: null, messages: [{ commentId: null, author: 'customer', at }] };
    await collect();
    expect((await said()).filter((s) => s.startsWith(other.key))).toEqual([]);
  });

  it('says so in the log when the copy differs, and stays quiet when it does not', async () => {
    await recorded('customer');
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    await collect();
    expect(warn).not.toHaveBeenCalled();
    property().orderId = 'ORD-99999';
    await collect();
    expect(String(warn.mock.calls[0])).toContain(`${ticket.key} differs`);
  });

  it('a recorded ticket that moved to another project is still read', async () => {
    await recorded('customer');
    issues.delete(ticket.key);
    ticket.key = 'ARC-1';
    issues.set('ARC-1', ticket);
    expect(await canSubmit()).toBe(false);
  });
});

describe('a ticket that was deleted still happened', () => {
  it('never turns into "the customer never complained"', async () => {
    await demoSite([NO_COMPLAINT]);
    dispute = issueFor(NO_COMPLAINT);
    await collect();
    expect((await said()).join()).toContain('no-complaint');
    await saveTicketRecord({ issueId: '999999', customerId: ordered(NO_COMPLAINT).customerId, orderId: NO_COMPLAINT, refundId: null, messages: [{ commentId: null, author: 'customer', at }] });
    expect(await canSubmit()).toBe(false);
    expect((await said()).join()).not.toContain('no-complaint');
  });
});

describe('ACC-07: a ticket opened after setup is read when it names the order', () => {
  const open = (text: string, fields: Partial<FakeIssue> = {}) => addIssue('SUP', { summary: 'Help please', description: text, reporter: portal, ...fields });

  it('a complaint in the description blocks submitting', async () => {
    const t = open(`Order ${ORDER}: ${COMPLAINT}`);
    expect(await canSubmit()).toBe(false);
    expect(await said()).toContain(`${t.key}: denied-receipt`);
  });

  it('so does one in a public comment, with the order named elsewhere on the ticket', async () => {
    const t = open(`About ${ORDER.toLowerCase()}.`);
    addCommentTo(t.key, COMPLAINT);
    expect(await canSubmit()).toBe(false);
  });

  it('"the customer never complained" is not claimed once there is such a ticket, whoever wrote on it', async () => {
    await demoSite([NO_COMPLAINT]);
    dispute = issueFor(NO_COMPLAINT);
    expect(await canSubmit()).toBe(true);
    open(`The customer rang about ${NO_COMPLAINT}.`, { reporter: agent });
    expect(await canSubmit()).toBe(false);
    expect((await said()).join()).not.toContain('no-complaint');
  });

  it.each<[string, () => unknown]>([
    ['an agent', () => open(`${ORDER}: ${COMPLAINT}`, { reporter: agent })],
    ['an agent who then named a customer as the reporter', () => open(`${ORDER}: ${COMPLAINT}`, { creator: agent })],
    ['an internal note', () => addCommentTo(open(`About ${ORDER}`).key, COMPLAINT, { jsdPublic: false })],
    ['an agent in a public reply', () => addCommentTo(open(`About ${ORDER}`).key, COMPLAINT, { author: agent })],
  ])('never reads the words of %s as the customer\'s', async (_who, write) => {
    write();
    await collect();
    expect((await said()).join()).not.toContain('denied-receipt');
  });

  it.each([`${ORDER}9`, `${ORDER}-B`, 'ORD 10252', 'X-ORD-10252'])('a ticket naming %s is not about this order', async (other) => {
    open(`Order ${other}: ${COMPLAINT}`);
    expect(await canSubmit()).toBe(true);
  });

  it("Exhibita's own work items that list the order are left out, but a customer's words never are", async () => {
    await demoSite([NO_COMPLAINT]);
    dispute = issueFor(NO_COMPLAINT);
    const own = addIssue('SUP', { summary: 'Proactive refunds', description: `Orders: ${NO_COMPLAINT}`, labels: ['exhibita', 'proactive-refund'], reporter: { accountId: 'admin', accountType: 'atlassian' } });
    await queueProactiveRefunds('INC-99', [{ orderId: NO_COMPLAINT, customer: 'c', amount: 1, currency: 'USD' }], 'admin', own.key);
    runSql("UPDATE refund_queue SET status = 'cancelled'");
    expect(await canSubmit()).toBe(true);
    addCommentTo(own.key, 'It is broken and I want a refund.');
    expect(await canSubmit()).toBe(false);
  });

  it('adding a label does not hide a ticket the customer wrote', async () => {
    open(`Order ${ORDER}: ${COMPLAINT}`, { labels: ['exhibita', 'exhibita-demo'] });
    expect(await canSubmit()).toBe(false);
  });
});

describe('who wrote a text is never decided by something another person can change (F1-1, F1-2)', () => {
  const doubts = async () => (await readStoredRecord(dispute.id))!.evidence.filter((e) => e.type === 'unattributed-message').map((e) => `${e.source.key}: ${e.state}`);
  const recorded = async (customerId: string, orderId: string | null, author = 'customer' as 'customer' | 'agent') => {
    const t = addIssue('SUP', { summary: 'Question', description: 'Hello, a question about my order.', labels: ['exhibita-demo'], reporter: { accountId: 'app', accountType: 'app' } });
    await saveTicketRecord({ issueId: t.id, customerId, orderId, refundId: null, messages: [{ commentId: null, author, at }] });
    return t;
  };
  const mine = () => recorded(ordered(ORDER).customerId, ORDER);
  const other = world.orders.find((o) => o.customerId !== ordered(ORDER).customerId && o.customerId !== ordered(NO_COMPLAINT).customerId)!;

  it("changing the reporter never turns an agent's words into the customer's", async () => {
    const t = await mine();
    const c = addCommentTo(t.key, 'Got it, thanks, the package arrived.', { author: agent });
    for (const reporter of [portal, agent]) {
      t.reporter = reporter;
      await collect();
      expect((await said()).filter((s) => s.startsWith(t.key))).toEqual([]);
    }
    c.body = COMPLAINT;
    await collect();
    expect((await said()).filter((s) => s.startsWith(t.key))).toEqual([]);
  });

  it('a complaint from an Atlassian account goes to a person, whoever the reporter is', async () => {
    const t = await mine();
    const staff = { accountId: 'staff', accountType: 'atlassian' };
    addCommentTo(t.key, COMPLAINT, { author: staff });
    for (const reporter of [staff, agent, portal]) {
      t.reporter = reporter;
      expect(await canSubmit()).toBe(false);
      expect(await doubts()).toEqual([`${t.key}: denied-receipt`]);
    }
  });

  it('an ordinary public reply from support changes nothing, and neither does an internal note', async () => {
    const t = await mine();
    const before = (await collect()).evidence;
    addCommentTo(t.key, 'Thanks for writing in. We are looking into it.', { author: agent });
    addCommentTo(t.key, COMPLAINT, { author: agent, jsdPublic: false });
    expect((await collect()).evidence).toEqual(before);
    expect(await canSubmit()).toBe(true);
  });

  it("marking a portal customer's complaint as internal does not hide it", async () => {
    const t = await mine();
    const c = addCommentTo(t.key, COMPLAINT);
    expect(await canSubmit()).toBe(false);
    c.jsdPublic = false;
    expect(await canSubmit()).toBe(false);
  });

  it.each<[string, () => unknown]>([['an internal note', () => ({ author: agent, jsdPublic: false })], ['a public reply', () => ({ author: agent })]])("%s naming the order does not make another customer's ticket evidence", async (_what, how) => {
    const t = await recorded(other.customerId, other.id);
    addCommentTo(t.key, COMPLAINT, { author: { accountId: 'other-cust', accountType: 'customer' } });
    addCommentTo(t.key, `Might be like ${ORDER}`, how() as never);
    expect(await canSubmit()).toBe(true);
    expect((await said()).filter((s) => s.startsWith(t.key))).toEqual([]);
    expect(await doubts()).toEqual([]);
  });

  it('a later note never makes an unknown customer confirm receipt, and their complaint goes to a person', async () => {
    const t = addIssue('SUP', { summary: 'Parcel', description: 'Got it, thanks, the package arrived.', reporter: portal });
    addCommentTo(t.key, `see ${ORDER}`, { author: agent, jsdPublic: false });
    expect(await canSubmit()).toBe(true);
    expect((await said()).filter((s) => s.startsWith(t.key))).toEqual([]);
    addCommentTo(t.key, COMPLAINT);
    expect(await canSubmit()).toBe(false);
    expect((await said()).filter((s) => s.startsWith(t.key))).toEqual([]);
    expect(await doubts()).toEqual([`${t.key}: denied-receipt`]);
  });

  it('only the account that named the order is taken to be the customer', async () => {
    const t = addIssue('SUP', { summary: 'Parcel', description: `About ${ORDER}`, reporter: portal });
    addCommentTo(t.key, COMPLAINT, { author: { accountId: 'somebody-else', accountType: 'customer' } });
    expect(await canSubmit()).toBe(false);
    expect((await said()).filter((s) => s.startsWith(t.key))).toEqual([]);
    expect(await doubts()).toEqual([`${t.key}: denied-receipt`]);
  });

  it("a ticket recorded for another customer is never this customer's, even when its writer names the order", async () => {
    const t = await recorded(other.customerId, other.id);
    addCommentTo(t.key, `${ORDER}: ${COMPLAINT}`);
    expect(await canSubmit()).toBe(false);
    expect((await said()).filter((s) => s.startsWith(t.key))).toEqual([]);
  });

  it('a ticket that another app created is read by a person', async () => {
    const t = addIssue('SUP', { summary: 'From email', description: `${ORDER}: ${COMPLAINT}`, reporter: { accountId: 'mail-app', accountType: 'app' } });
    expect(await canSubmit()).toBe(false);
    expect(await doubts()).toEqual([`${t.key}: denied-receipt`]);
  });

  it('a label cannot hide that somebody else opened a ticket about the order', async () => {
    await demoSite([NO_COMPLAINT]);
    dispute = issueFor(NO_COMPLAINT);
    addIssue('SUP', { summary: 'Call', description: `The customer rang about ${NO_COMPLAINT}.`, reporter: agent, labels: ['exhibita', 'proactive-refund'] });
    expect(await canSubmit()).toBe(false);
  });
});

describe('F1-3: a recorded message that Jira no longer returns goes to a person', () => {
  let t: FakeIssue;
  const gone = async () => (await readStoredRecord(dispute.id))!.evidence.filter((e) => e.state === 'no-longer-readable');
  beforeEach(async () => {
    t = addIssue('SUP', { summary: 'parcel', description: 'Hello, a question about my order.' });
    const complaint = addCommentTo(t.key, COMPLAINT, { created: at, author: { accountId: 'app', accountType: 'app' } });
    await saveTicketRecord({ issueId: t.id, customerId: ordered(ORDER).customerId, orderId: ORDER, refundId: null, messages: [{ commentId: null, author: 'customer', at }, { commentId: complaint.id, author: 'customer', at }] });
    expect(await canSubmit()).toBe(false);
    expect(await gone()).toEqual([]);
  });

  it.each<[string, () => void, number]>([
    ['the comment was deleted', () => { t.comments = []; }, 1],
    ['the comment was emptied', () => { t.comments[0]!.body = ''; }, 1],
    ['the ticket was deleted', () => { issues.delete(t.key); }, 2],
  ])('when %s', async (_what, remove, messages) => {
    remove();
    expect(await canSubmit()).toBe(false);
    expect((await readStoredRecord(dispute.id))!.collectedAt).not.toBeNull();
    const items = await gone();
    expect(items).toHaveLength(messages);
    expect(items[0]).toMatchObject({ type: 'customer-message', kind: 'fact', at });
    expect((await validateSubmit({ issue: { key: dispute.key, id: dispute.id } })).errorMessage).toMatch(/no longer be read/);
  });

  it("a missing reply from support is not the customer's", async () => {
    const reply = addCommentTo(t.key, 'We will look into it.', { author: { accountId: 'app', accountType: 'app' } });
    const u = addIssue('SUP', { summary: 'other', description: 'Hello there.' });
    await saveTicketRecord({ issueId: u.id, customerId: ordered(ORDER).customerId, orderId: ORDER, refundId: null, messages: [{ commentId: null, author: 'customer', at }, { commentId: `${reply.id}9`, author: 'agent', at }] });
    await collect();
    expect(await gone()).toEqual([]);
  });
});

describe('F1-4: a ticket that names the order in a form field', () => {
  const inField = (value: unknown, description: string, order: string) => addIssue('SUP', { summary: 'Broken item', description, reporter: portal, custom: { customfield_10050: typeof value === 'string' ? value.replace('#', order) : value } });

  it.each<[string, unknown]>([['as plain text', '#'], ['as a document', { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: NO_COMPLAINT }] }] }]])('stops "never complained", %s', async (_how, value) => {
    await demoSite([NO_COMPLAINT]);
    dispute = issueFor(NO_COMPLAINT);
    inField(value, 'It is broken and I want a refund.', NO_COMPLAINT);
    expect(await canSubmit()).toBe(false);
    expect((await said()).join()).not.toContain('no-complaint');
  });

  it('and its complaint goes to a person', async () => {
    inField('#', COMPLAINT, ORDER);
    expect(await canSubmit()).toBe(false);
  });

  it('a match Exhibita cannot see in the ticket still stops "never complained"', async () => {
    await demoSite([NO_COMPLAINT]);
    dispute = issueFor(NO_COMPLAINT);
    const t = inField('#', 'It is broken.', NO_COMPLAINT);
    httpHooks.push((r) => (JSON.stringify(r.body ?? '').includes('text ~')
      ? reply(200, { issues: [{ id: t.id, key: t.key, fields: { summary: t.summary, description: t.description, created: t.created, creator: portal, comment: { comments: [], total: 0 } } }], isLast: true })
      : undefined));
    expect(await canSubmit()).toBe(false);
    expect((await said()).join()).not.toContain('no-complaint');
  });
});

describe('S1, PF-2: a search is read to its end', () => {
  const overlapping = () => {
    const t = Date.parse(ordered(ORDER).purchasedAt);
    return { effect: 'refunds-dropped', windowStart: new Date(t - 3600_000).toISOString(), windowEnd: new Date(t + 3600_000).toISOString() };
  };
  const incidentsSeen = async () => (await readStoredRecord(dispute.id))!.evidence.filter((e) => e.type === 'incident').map((e) => e.source.key);

  it('an incident after the first hundred is found', async () => {
    for (let i = 0; i < 130; i++) addIssue('INC', { summary: 'Routine' });
    const late = addIssue('INC', { summary: 'Refunds stuck again', properties: { 'exhibita-incident': overlapping() } });
    await collect();
    expect(await incidentsSeen()).toContain(late.key);
  });

  it('a short page is not the last page', async () => {
    searchPage.max = 2;
    const late = addIssue('INC', { summary: 'Refunds stuck again', properties: { 'exhibita-incident': overlapping() } });
    await collect();
    expect(await incidentsSeen()).toContain(late.key);
  });

  it("the customer's newest ticket is found behind many others", async () => {
    for (let i = 0; i < 105; i++) addIssue('SUP', { summary: `Asked about ${ORDER}`, reporter: agent });
    addIssue('SUP', { summary: 'Help', description: `${ORDER}: ${COMPLAINT}`, reporter: portal });
    expect(await canSubmit()).toBe(false);
  });

  it.each<[string, object]>([
    ['the same page token for ever', { issues: [], isLast: false, nextPageToken: 'again' }],
    ['no token though more is left', { issues: [], isLast: false }],
  ])('a search that cannot be finished fails the run and blocks submitting: %s', async (_what, answer) => {
    let calls = 0;
    httpHooks.push((r) => (r.path.includes('/search/jql') ? (calls++, reply(200, answer)) : undefined));
    await expect(collect()).rejects.toThrow(/did not return the whole result/);
    expect(calls).toBeLessThan(5);
    httpHooks.length = 0;
    expect((await readStoredRecord(dispute.id))!.collectedAt).toBeNull();
    expect((await validateSubmit({ issue: { key: dispute.key, id: dispute.id } })).result).toBe(false);
    expect(await canSubmit()).toBe(true);
  });

  it('a search that never stops handing out new pages is given up on', async () => {
    let n = 0;
    httpHooks.push((r) => (r.path.includes('/search/jql') ? reply(200, { issues: [], nextPageToken: `t${n++}` }) : undefined));
    await expect(collect()).rejects.toThrow(/did not return the whole result/);
    expect(n).toBeLessThanOrEqual(50);
  });
});

describe('a demo set up by the previous version', () => {
  const SUBJECT = world.tickets.find((t) => t.orderId && t.messages.length > 1)!;
  const ticketIssue = () => [...issues.values()].find((i) => (i.properties['exhibita-ticket'] as { orderId?: string } | undefined)?.orderId === SUBJECT.orderId && i.summary === SUBJECT.summary)!;

  /** What that version left: no stored rows, but the keys of every ticket and comment in its setup state. */
  function asEarlierVersion() {
    const refs: Record<string, string> = {};
    for (const t of world.tickets) {
      const issue = [...issues.values()].find((i) => i.summary === t.summary && JSON.stringify(i.description) === JSON.stringify(t.messages[0]?.text ?? '') && !Object.values(refs).includes(i.key))!;
      refs[t.ref] = issue.key;
      (issue.properties['exhibita-ticket'] as { messages: { commentId: string | null }[] }).messages.forEach((m, i) => { if (m.commentId) refs[`${t.ref}:m${i}`] = m.commentId; });
      refs[`${t.ref}:done`] = '1';
    }
    store.set('demo:seed:v1', { seed: world.seed, now: world.now, refs, status: 'done' });
    runSql('DELETE FROM support_tickets');
  }

  beforeEach(async () => {
    await demoSite([SUBJECT.orderId!]);
    dispute = issueFor(SUBJECT.orderId!);
  });

  it('gives the same evidence as one with stored tickets', async () => {
    const before = (await collect()).evidence;
    expect(before.some((e) => e.source.key === ticketIssue().key)).toBe(true);
    asEarlierVersion();
    expect((await collect()).evidence).toEqual(before);
  });

  it("still knows which tickets are another customer's", async () => {
    asEarlierVersion();
    const before = (await collect()).evidence;
    const refs = (store.get('demo:seed:v1') as { refs: Record<string, string> }).refs;
    const theirs = refs[world.tickets.find((t) => t.customerId !== SUBJECT.customerId)!.ref]!;
    addCommentTo(theirs, `${COMPLAINT} It is broken and I want a refund.`);
    addCommentTo(theirs, `Might be like ${SUBJECT.orderId}`, { author: agent, jsdPublic: false });
    expect((await collect()).evidence).toEqual(before);
  });

  it('does not trust its ticket property either', async () => {
    const before = (await collect()).evidence;
    asEarlierVersion();
    for (const i of issues.values()) delete i.properties['exhibita-ticket'];
    expect((await collect()).evidence).toEqual(before);
  });
});

it('reads the tickets with a few requests', async () => {
  requests.length = 0;
  await collect();
  expect(requests.filter((r) => /search|bulkfetch|comment/.test(r.path)).length).toBeLessThanOrEqual(4);
  expect(pages.size).toBeGreaterThan(0);
});
