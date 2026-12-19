import { describe, expect, it } from 'vitest';
import { adfToText } from '../../src/core/sources/adf';
import { foundTicketMessages, namesOrder, stripMessageHeader, withLaterReplies, withMessageHeader, type FoundTicket, type TicketComment } from '../../src/core/sources/ticket-text';

const adf = (text: string) => ({ type: 'doc', version: 1, content: text.split('\n').map((l) => ({ type: 'paragraph', content: l ? [{ type: 'text', text: l }] : [] })) });

describe('ticket message headers', () => {
  it('round-trips through Jira comment text back to exactly what the customer wrote', () => {
    const m = { author: 'customer' as const, at: '2026-10-20T09:15:00.000Z', text: "Still no refund.\nI'll call my bank." };
    const stored = withMessageHeader(m);
    expect(stored.startsWith('Customer (2026-10-20 09:15 UTC):\n')).toBe(true);
    expect(stripMessageHeader(adfToText(adf(stored)))).toBe(m.text);
  });

  it('leaves text without a header alone', () => {
    expect(stripMessageHeader('Customer service was great')).toBe('Customer service was great');
  });
});

describe('a ticket found by the order it names', () => {
  const comment = (id: string, patch: Partial<TicketComment> = {}): TicketComment => ({ id, text: `comment ${id}`, at: '2026-12-02T00:00:00.000Z', isPublic: true, authorId: 'c', authorType: 'customer', ...patch });
  const ticket = (patch: Partial<FoundTicket> = {}): FoundTicket => ({ opening: comment('1', { text: 'About ORD-1', at: '2026-12-01T00:00:00.000Z' }), comments: [], fields: [], ownList: false, recorded: null, ...patch });

  it.each(['ORD-1', 'ord-1', '(ORD-1)', 'ORD-1.', 'order:ORD-1, please', '#ORD-1'])('%s names the order', (text) => expect(namesOrder(text, 'ORD-1')).toBe(true));
  it.each(['ORD-10', 'ORD-1-2', 'XORD-1', 'A-ORD-1', 'ORD 1', 'ORD-1\u00e9'])('%s does not', (text) => expect(namesOrder(text, 'ORD-1')).toBe(false));
  it('treats an odd id as plain text', () => {
    expect(namesOrder('order A.B(1) is late', 'A.B(1)')).toBe(true);
    expect(namesOrder('order AxB(1) is late', 'A.B(1)')).toBe(false);
  });

  it('keeps what customers wrote, oldest first, and nobody else', () => {
    const said = foundTicketMessages(ticket({ comments: [
      comment('3', { at: '2026-12-04T00:00:00.000Z' }), comment('2'), comment('4', { isPublic: false }), comment('5', { authorType: 'atlassian' }), comment('6', { authorType: 'app' }), comment('7', { authorType: null }),
    ] }), 'ORD-1');
    expect(said?.filter((m) => m.author === 'customer').map((m) => m.text)).toEqual(['About ORD-1', 'comment 2', 'comment 3']);
    // An internal note cannot be a portal account's own; a public text by anybody else may still be the customer's.
    expect(said?.filter((m) => m.author === 'unconfirmed').map((m) => m.text)).toEqual(['comment 4', 'comment 5', 'comment 6', 'comment 7']);
  });
  it.each([
    ['Got it.\n> ORD-1 has shipped.', 'unconfirmed'],
    ['Got it.\nOn Tuesday, Support wrote:\nORD-1 has shipped.', 'unconfirmed'],
    ['Got it.\n> Your order\nORD-1 has shipped.', 'unconfirmed'],
    ['> Did it arrive?\nYes, ORD-1 arrived.', 'customer'],
    ['ORD-1 arrived.\n> Did it arrive?', 'customer'],
  ])('checks the order named outside quoted mail on a found ticket (%s)', (text, who) => {
    const rows = foundTicketMessages(ticket({ opening: comment('1', { text }) }), 'ORD-1');
    expect(rows?.[0]?.author).toBe(who);
  });
  it('attributes nothing when the exact order is not named, but the ticket still exists', () => {
    expect(foundTicketMessages(ticket(), 'ORD-2')).toEqual([]);
  });
  it.each<[string, Partial<FoundTicket>]>([
    ['an agent', { opening: comment('1', { text: 'About ORD-1', authorType: 'atlassian', authorId: 'a' }) }],
    ['an internal note', { opening: comment('1', { text: 'Hello' }), comments: [comment('2', { text: 'see ORD-1', authorType: 'atlassian', isPublic: false })] }],
    ['a form field', { opening: comment('1', { text: 'Hello' }), fields: ['ORD-1'] }],
    ['another portal account', { opening: comment('1', { text: 'Hello' }), comments: [comment('2', { text: 'ORD-1', authorId: 'b' })] }],
  ])('%s naming the order does not make the words of others the customer\'s', (_who, patch) => {
    const said = foundTicketMessages(ticket(patch), 'ORD-1')!;
    expect(said[0]!.author).toBe('unconfirmed');
  });
  it('on a ticket recorded as being about something else, reads only an account that names the order', () => {
    const named = [comment('2'), comment('3', { text: 'and ORD-1 too', authorId: 'b' })];
    const said = (sameCustomer: boolean) => foundTicketMessages(ticket({ opening: comment('1', { text: 'Hello' }), comments: named, recorded: { sameCustomer } }), 'ORD-1')!.map((m) => `${m.author}: ${m.text}`);
    expect(said(true)).toEqual(['customer: and ORD-1 too']);
    expect(said(false)).toEqual(['unconfirmed: and ORD-1 too']);
  });
  it("is null for Exhibita's own list, until a customer writes on it or somebody names the order there", () => {
    expect(foundTicketMessages(ticket({ ownList: true, comments: [comment('2', { authorType: 'atlassian' })] }), 'ORD-1')).toBeNull();
    expect(foundTicketMessages(ticket({ ownList: true, comments: [comment('2')] }), 'ORD-1')).toEqual([{ author: 'unconfirmed', at: comment('2').at, text: 'comment 2' }]);
    expect(foundTicketMessages(ticket({ ownList: true, comments: [comment('2', { authorType: 'atlassian', text: 'ORD-1 rang' })] }), 'ORD-1')).toHaveLength(1);
  });
});

it("never counts the app's own comment as a later reply, though the app reports the tickets it creates", () => {
  const own: TicketComment = { id: '9', text: 'Customer: got it', at: '2026-12-02T00:00:00.000Z', isPublic: true, authorId: 'app', authorType: 'app' };
  expect(withLaterReplies([], new Set(), [own], 'ORD-1')).toEqual([]);
});

// T10: a colleague added to the ticket may be writing about their own parcel. What they say still reaches a person.
it('takes a later reply for the customer\'s only from an account that named the order in public', () => {
  const reply = (id: string, text: string, authorId: string, isPublic = true): TicketComment => ({ id, text, at: `2026-12-0${id}T00:00:00.000Z`, isPublic, authorId, authorType: 'customer' });
  const said = withLaterReplies([], new Set(), [reply('2', 'Got my parcel, thanks', 'colleague'), reply('3', 'It is about ORD-1', 'c'), reply('4', 'It never came', 'c'), reply('5', 'ORD-1', 'x', false)], 'ORD-1');
  expect(said.map((m) => `${m.author}: ${m.text}`)).toEqual(['unconfirmed: Got my parcel, thanks', 'customer: It is about ORD-1', 'customer: It never came', 'unconfirmed: ORD-1']);
});
