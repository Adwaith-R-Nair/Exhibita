// Exhibita's own record of the support tickets it created (D-31): whose ticket it is, which order and refund
// it is about, and who wrote each recorded message and when. It lives in app storage, which only the app can
// write. The issue property on the ticket is a copy for people to look at, and is never read as evidence.

import api from '@forge/api';
import { kvs } from '@forge/kvs';
import { generateWorld } from '../core/demo';
import { chunks, mapPool } from '../core/pool';
import { TICKETS, type TicketRow } from '../core/sources/codec';
import type { DemoTicket } from '../core/sources/types';
import { DEMO_STATE_KEY } from './demo-label';
import { myAccountId, readItem } from './jira-setup';
import { execSql } from './sql';
import { insertRows } from './store';

/** What setup puts under "<ticket>:done" once the ticket is written and recorded here. Earlier versions wrote "1". */
export const TICKET_RECORDED = 'recorded';

/** Safe to repeat: the same ticket is written once, however often setup resumes. */
export async function saveTicketRecord(row: TicketRow): Promise<void> {
  await insertRows(TICKETS, [row]);
}

/** Every recorded ticket of one customer. */
export async function getTicketRecords(customerId: string): Promise<TicketRow[]> {
  const { rows } = await execSql<Record<string, unknown>>(`SELECT ${TICKETS.columns.join(', ')} FROM support_tickets WHERE customer_id = ? ORDER BY issue_id`, customerId);
  return [...rows.map((r) => TICKETS.fromDb(r)), ...(await earlierDemoTickets(customerId))];
}

/** The customer each of these tickets was recorded for, by issue id. Tickets Exhibita did not record are left out. */
export async function ownersOfTickets(issues: readonly { id: string; key: string; fields: Record<string, unknown> }[]): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  for (const batch of chunks(issues, 100)) {
    const { rows } = await execSql<Record<string, unknown>>(`SELECT issue_id, customer_id FROM support_tickets WHERE issue_id IN (${batch.map(() => '?').join(', ')})`, ...batch.map((i) => i.id));
    for (const r of rows) owners.set(String(r.issue_id), String(r.customer_id));
  }
  // Only a ticket with the key or the title of one of these can be one of them, so only those are looked up.
  const { refs, tickets } = await earlierDemo();
  const keys = new Set(issues.map((i) => i.key));
  const titles = new Set(issues.map((i) => i.fields.summary));
  const maybe = tickets.filter((t) => keys.has(refs[t.ref]!) || titles.has(t.summary));
  const ids = await itemsOf(maybe, refs);
  for (const [i, t] of maybe.entries()) if (issues.some((issue) => issue.id === ids[i])) owners.set(ids[i]!, t.customerId);
  return owners;
}

/**
 * A demo set up by an earlier version has no rows here, but its setup state, also in app storage, holds the
 * key of every ticket and comment it created, and the seed its content came from. That is the same record in
 * another form, so it is read from there each time and nothing needs to be converted.
 */
async function earlierDemo(): Promise<{ refs: Record<string, string>; tickets: DemoTicket[] }> {
  const state = await kvs.get<{ seed: number; now: string; refs?: Record<string, string> }>(DEMO_STATE_KEY);
  const refs = state?.refs ?? {};
  if (!state || !Object.entries(refs).some(([ref, value]) => isEarlierTicket(ref, value))) return { refs, tickets: [] };
  return { refs, tickets: generateWorld({ seed: state.seed, now: state.now }).tickets.filter((t) => isEarlierTicket(`${t.ref}:done`, refs[`${t.ref}:done`])) };
}

/** Tickets looked up at once. */
const TICKET_READS = 6;

/**
 * The id of each of these tickets' work items, or null where it is gone. Only its key was kept, and that can lead to
 * anybody's by now (D-52). It is the ticket if the app made it, which nobody can edit, it is no dispute, and it still
 * has that key or, after a move, that title.
 */
async function itemsOf(tickets: readonly DemoTicket[], refs: Record<string, string>): Promise<(string | null)[]> {
  if (tickets.length === 0) return [];
  const appAccountId = await myAccountId(api.asApp());
  return mapPool(tickets, TICKET_READS, async (t) => {
    const now = await readItem(refs[t.ref]!);
    return now?.creatorId === appAccountId && now.disputeId === null && (now.key === refs[t.ref] || now.summary === t.summary) ? now.id : null;
  });
}

async function earlierDemoTickets(customerId: string): Promise<TicketRow[]> {
  const { refs, tickets } = await earlierDemo();
  const theirs = tickets.filter((t) => t.customerId === customerId);
  const ids = await itemsOf(theirs, refs);
  return theirs.map((t, n) => ({
    // A ticket deleted since keeps its key here: it is still known that the customer wrote in.
    issueId: ids[n] ?? refs[t.ref]!,
    customerId: t.customerId,
    orderId: t.orderId,
    refundId: t.refundId,
    messages: t.messages.map((m, i) => ({ commentId: i === 0 ? null : (refs[`${t.ref}:m${i}`] ?? ''), author: m.author, at: m.at })),
  }));
}

const isEarlierTicket = (ref: string, value: string | undefined) => value === '1' && /^ticket\b.*:done$/.test(ref);
