// Support ticket comments are written by the app on the customer's or agent's behalf, so each carries
// a readable header saying who wrote it and when. The header is not the customer's words: it is
// stripped before classification, so quotes and labels come only from what the customer wrote.

import { quotedLines } from '../classify/tokens';
import type { ObservedMessage, TicketMessage } from './types';

export function withMessageHeader(m: TicketMessage): string {
  return `${m.author === 'customer' ? 'Customer' : 'Support'} (${m.at.slice(0, 16).replace('T', ' ')} UTC):\n${m.text}`;
}

/** A ticket comment as Jira returns it, already turned into plain text. */
export interface TicketComment {
  id: string;
  text: string;
  at: string;
  /** Jira's own flag. Only an explicit true is public: an internal note must never count as the customer's. */
  isPublic: boolean;
  authorId: string | null;
  /** Jira's account type: "customer" for someone who only uses the portal. */
  authorType: string | null;
}

/**
 * Who wrote a text, judged only by what Jira never lets anyone change: the account that wrote it. (The reporter
 * of a ticket can be changed, so it decides nothing.) `isCustomer` says whether a portal account is this
 * dispute's customer. Anything else the customer may have written is "unconfirmed": never their words, but a
 * person has to read it if it speaks against us. Null: an internal note, which only staff and apps write. One
 * under a portal account's name was public once, so it is not a note.
 */
function authorOf(c: TicketComment, isCustomer: (c: TicketComment) => boolean): 'customer' | 'unconfirmed' | null {
  if (!fromPortal(c) && !c.isPublic) return null;
  return fromPortal(c) && c.isPublic && isCustomer(c) ? 'customer' : 'unconfirmed';
}

const fromPortal = (by: { authorType: string | null }) => by.authorType === 'customer';

const attribute = (texts: readonly TicketComment[], isCustomer: (c: TicketComment) => boolean): ObservedMessage[] =>
  texts.flatMap((c) => {
    const author = authorOf(c, isCustomer);
    return author && c.text ? [{ author, at: c.at, text: c.text }] : [];
  });

const oldestFirst = (comments: readonly TicketComment[]): TicketComment[] =>
  [...comments].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || Number(a.id) - Number(b.id));

/**
 * Whether a portal account is this order's customer: only one that named the order itself, in public. A colleague or
 * anybody else added to the ticket may be writing about their own parcel.
 */
function namedBy(texts: readonly TicketComment[], orderId: string): (c: TicketComment) => boolean {
  const wroteOrder = (c: TicketComment): boolean => {
    const quotes = quotedLines(c.text);
    let next = 0;
    return namesOrderAt(c.text, orderId).some(({ from, to }) => {
      while (next < quotes.length && quotes[next]!.to <= from) next++;
      return next === quotes.length || quotes[next]!.from >= to;
    });
  };
  const speakers = new Set(texts.filter((c) => fromPortal(c) && c.isPublic && wroteOrder(c)).map((c) => c.authorId));
  return (c) => fromPortal(c) && c.authorId !== null && speakers.has(c.authorId);
}

/**
 * The messages recorded when the ticket was set up, then anything written since (F-10). The recorded ones keep
 * their positions. Apps are left out: Exhibita itself posts the recorded messages, so no account is known to be
 * the customer's until it names the order.
 */
export function withLaterReplies(recorded: readonly ObservedMessage[], recordedIds: ReadonlySet<string>, comments: readonly TicketComment[], orderId: string): ObservedMessage[] {
  const later = comments.filter((c) => !recordedIds.has(c.id) && c.authorType !== 'app');
  return [...recorded, ...attribute(oldestFirst(later), namedBy(later, orderId))];
}

/** Where the text names exactly this order: "ORD-1025" is not named by "ORD-10252" or by "ORD-1025-B". */
export function namesOrderAt(text: string, orderId: string): { from: number; to: number }[] {
  const id = orderId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}]|[\\p{L}\\p{N}][-_])${id}(?![\\p{L}\\p{N}]|[-_][\\p{L}\\p{N}])`, 'giu'))].map((m) => ({ from: m.index, to: m.index + m[0].length }));
}

export const namesOrder = (text: string, orderId: string): boolean => namesOrderAt(text, orderId).length > 0;

/** A ticket found by searching for the order, rather than one recorded as being about it. */
export interface FoundTicket {
  /** The title and description, written by whoever created the ticket. */
  opening: TicketComment;
  comments: readonly TicketComment[];
  /** Other fields that may name an order, such as a form answer. Staff can edit them, so nobody is taken to have written them. */
  fields: readonly string[];
  /** Exhibita's own list of refunds it queued, this order's among them, by its own records. */
  ownList: boolean;
  /** When Exhibita recorded this ticket as being about something else: whether it is at least the same customer's. */
  recorded: { sameCustomer: boolean } | null;
}

/**
 * What was written on a ticket that Jira found by the order id, or null when the ticket is only Exhibita's own
 * list. An empty answer still means that such a ticket exists. Jira's search is fuzzy, so nothing is read unless
 * the exact order is named. Then only an account that named the order itself, in public, is taken to be its
 * customer; a note by somebody else does not make a stranger's words the customer's. On a ticket recorded as
 * being about something else, only what such an account wrote can concern this dispute at all.
 */
export function foundTicketMessages({ opening, comments, fields, ownList, recorded }: FoundTicket, orderId: string): ObservedMessage[] | null {
  const names = (c: { text: string }) => namesOrder(c.text, orderId);
  if (ownList && !comments.some((c) => fromPortal(c) || names(c))) return null;
  const written = [...(ownList ? [] : [opening]), ...oldestFirst(comments)];
  if (!ownList && !written.some(names) && !fields.some((text) => namesOrder(text, orderId))) return [];
  const spoke = namedBy(written, orderId);
  return attribute(recorded ? written.filter(spoke) : written, (c) => spoke(c) && recorded?.sameCustomer !== false);
}

const HEADER = /^(Customer|Support) \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\):\n/;

export function stripMessageHeader(text: string): string {
  return text.replace(HEADER, '');
}
