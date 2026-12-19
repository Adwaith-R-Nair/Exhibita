// Reads and writes the merchant's records in Forge SQL (D-03). Statement shapes and row conversion
// live in src/core/sources/codec.ts; this file only runs them.

import { execSql } from './sql';
import {
  CHARGES,
  CUSTOMERS,
  DISPUTES,
  fromSqlTime,
  toSqlTime,
  IMPACTS,
  insertStatement,
  ORDERS,
  OUTCOMES,
  PRODUCTS,
  REFUNDS,
  type StoredImpact,
  type TableCodec,
} from '../core/sources/codec';
import { BY_PERSON, BY_PROCESSOR, creditItem, knownReturnItem, refundItem, releaseItem, rowItem, settledNow, totalItem, type AccountDispute, type AccountRefund, type ChargeBalance, type OnCharge, type OrderAccount, type OtherHalf, type RowPart, type SettledBefore, type Settlement } from '../core/account';
import { isUnclear, shareCredit } from '../core/collect/allocate';
import { otherHalfOwed, otherHalfReturned, twinsOf, type RefundedHalf } from '../core/collect/pairs';
import { chunks, mapPool } from '../core/pool';
import type { LedgerOrders } from '../core/record';
import { VOID_REASON } from '../core/sources/types';
import type { ChargeRow, OrderRow, OutcomeRow, PriorOrder, ProductRow, QueuedInPlace, RefundRow } from '../core/sources/types';
import { minor } from '../core/types';

type DbRow = Record<string, unknown>;

async function query(text: string, ...params: unknown[]): Promise<DbRow[]> {
  const { rows } = await execSql<DbRow>(text, ...params);
  return rows;
}

/** Rows per INSERT. Keeps each statement well under Forge SQL's request size limit. */
export const INSERT_BATCH = 100;

export async function insertRows<Row>(codec: TableCodec<Row>, rows: readonly Row[]): Promise<number> {
  for (let i = 0; i < rows.length; i += INSERT_BATCH) {
    const { query: text, params } = insertStatement(codec, rows.slice(i, i + INSERT_BATCH));
    await execSql(text, ...params);
  }
  return rows.length;
}

export async function setRefundTicket(refundId: string, ticketKey: string): Promise<void> {
  await execSql('UPDATE refunds SET ticket_key = ? WHERE id = ?', ticketKey, refundId);
}

export async function getOrder(orderId: string): Promise<OrderRow | null> {
  const [row] = await query(`SELECT ${ORDERS.columns.join(', ')} FROM orders WHERE id = ?`, orderId);
  return row ? ORDERS.fromDb(row) : null;
}

export async function getProduct(sku: string): Promise<ProductRow | null> {
  const [row] = await query(`SELECT ${PRODUCTS.columns.join(', ')} FROM products WHERE sku = ?`, sku);
  return row ? PRODUCTS.fromDb(row) : null;
}

export async function getCharge(chargeId: string): Promise<ChargeRow | null> {
  const [row] = await query(`SELECT ${CHARGES.columns.join(', ')} FROM charges WHERE id = ?`, chargeId);
  return row ? CHARGES.fromDb(row) : null;
}

/**
 * Every charge on the order, plus the customer's other charges of the same amount within 7 days of
 * the disputed charge (falling back to the purchase time), so duplicates can be recognised.
 */
export async function getChargesFor(order: Pick<OrderRow, 'id' | 'customerId'>, chargeAmount: number, anchorIso: string): Promise<ChargeRow[]> {
  const anchor = toSqlTime(anchorIso);
  const rows = await query(
    `SELECT ${CHARGES.columns.join(', ')} FROM charges
     WHERE order_id = ?
        OR (customer_id = ? AND amount = ? AND charged_at BETWEEN DATE_SUB(?, INTERVAL 7 DAY) AND DATE_ADD(?, INTERVAL 7 DAY))
     ORDER BY charged_at, id`,
    order.id, order.customerId, chargeAmount, anchor, anchor,
  );
  return rows.map((r) => CHARGES.fromDb(r));
}

/** `wonOf` says which of these disputes are won now. It is asked only when a dispute settled something on the order. */
export async function getRefundsFor(orderId: string, wonOf: (disputeIds: string[]) => Promise<ReadonlySet<string>>): Promise<(RefundRow & { ticketKey: string | null } & Decided)[]> {
  const [rows, written] = await Promise.all([
    query(`SELECT ${REFUNDS.columns.map((c) => `r.${c}`).join(', ')}, ${QUEUED.columns} FROM refunds r ${QUEUED.join} WHERE r.order_id = ? ORDER BY r.id`, orderId),
    settlementsOn([orderId]),
  ]);
  const payers = [...new Set((written.get(orderId) ?? []).filter(byDispute).map((s) => s.by!))];
  const won = payers.length > 0 ? await wonOf(payers) : new Set<string>();
  const disputes = [...won].map((id): AccountDispute => ({ id, issueKey: null, amount: null, currency: null, outcome: 'won', charges: [] }));
  const decided = decidedOn(rows, written, new Map([[orderId, disputes]]), false);
  return rows.map((r) => ({ ...REFUNDS.fromDb(r), ...decided.get(String(r.id))! }));
}

/** The disputes on each order, from a caller that has read how they ended: what a won one settled does not count. */
export type DisputesOn = ReadonlyMap<string, readonly AccountDispute[]>;

/** What was decided on a refund and written down, as the sharing of the processor's credit needs it. */
type Decided = { queued?: QueuedInPlace; settled?: number; reopened?: { amount: number; credited: number | null } };

/** Everything written down as settled on these orders. */
async function settlementsOn(orderIds: readonly string[]): Promise<Map<string, Settlement[]>> {
  return settlementsFrom((await mapPool(chunks([...new Set(orderIds)], ID_BATCH), 4, (batch) => query(`${SETTLEMENTS} (${placeholders(batch.length)})`, ...batch))).flat());
}
const SETTLEMENTS = 'SELECT dispute_id, item, order_id, amount, currency FROM dispute_settlements WHERE order_id IN';
/** How much of a settled item was for one charge: written with the settlement, where the item is on several. */
const partItem = (chargeId: string, item: string) => `part:${chargeId}:${item}`;
function settlementsFrom(rows: readonly DbRow[]): Map<string, Settlement[]> {
  const out = new Map<string, Settlement[]>();
  const parts = new Map<string, OnCharge[]>();
  const limits = new Map<string, number>();
  const of = (r: DbRow, item: string) => `${r.order_id}\u0000${r.dispute_id}\u0000${item}`;
  for (const r of rows) {
    const limit = /^limit:(queue:.+)$/.exec(String(r.item));
    if (limit) limits.set(of(r, limit[1]!), Number(r.amount));
    const part = /^part:(.+?):(queue:.+)$/.exec(String(r.item));
    if (part) parts.set(of(r, part[2]!), [...(parts.get(of(r, part[2]!)) ?? []), { chargeId: part[1]!, amount: Number(r.amount) }]);
  }
  for (const r of rows) {
    const item = String(r.item);
    if (item.startsWith('part:') || item.startsWith('limit:')) continue;
    const remaining = limits.get(of(r, item));
    const on = parts.get(of(r, item));
    out.set(String(r.order_id), [...(out.get(String(r.order_id)) ?? []), { by: String(r.dispute_id), item, amount: Number(r.amount), currency: String(r.currency), ...(on ? { on } : {}), ...(remaining === undefined ? {} : { remaining }) }]);
  }
  return out;
}
const byDispute = (s: Settlement) => s.by !== null && s.by !== BY_PROCESSOR && s.by !== BY_PERSON;
/** Cancelled because a dispute settled it, whether or not it was written down which one. */
const cancelledForDispute = (status: unknown, reason: unknown) => status === 'voided' && [VOID_REASON.accepted, VOID_REASON.lost].some((why) => String(reason ?? '').startsWith(why));

/**
 * For each of these refund rows: the queued refund that took its place, with the processor's total and this refund's
 * part of it at the time, what disputes settled of that one, or of this refund itself, and how much of the latter does
 * not count any more. Without `disputesOn` every settlement counts. `all` is false when not every dispute is given:
 * then a refund settled before the payer was written down cannot be held against them, and counts as settled too.
 */
function decidedOn(rows: readonly DbRow[], written: ReadonlyMap<string, readonly Settlement[]>, disputesOn: DisputesOn | undefined, all = disputesOn !== undefined): Map<string, Decided> {
  const out = new Map<string, Decided>();
  const byOrder = new Map<string, DbRow[]>();
  for (const r of rows) byOrder.set(String(r.order_id), [...(byOrder.get(String(r.order_id)) ?? []), r]);
  for (const [orderId, refunds] of byOrder) {
    const settled = written.get(orderId) ?? [];
    const paid = settled.filter(byDispute);
    const of = (item: string) => paid.filter((s) => s.item === item);
    const kept = (item: string) => settled.find((s) => s.by === BY_PROCESSOR && s.item === item)?.amount;
    const disputes = disputesOn?.get(orderId) ?? [];
    const before = !all ? [] : refunds
      .filter((r) => cancelledForDispute(r.status, r.decline_reason) && of(refundItem(String(r.id))).length === 0)
      .map((r): SettledBefore => ({ id: String(r.id), amount: Number(r.amount), currency: String(r.currency), chargeId: String(r.charge_id) }));
    const counts = settledNow(paid, disputes, before);
    for (const r of refunds) {
      const id = String(r.id);
      const mine = of(refundItem(id));
      const queued = QUEUED.fromDb(r);
      // Cancelled for a queued refund that was never queued (leftUnpaid 'dropped'): all of it is a person's to pay.
      const dropped = queued === null && r.status === 'voided' && replacedBy(r.decline_reason) !== null && !Number(r.named_queued);
      const total = dropped || before.some((b) => b.id === id) ? Number(r.amount) : mine.reduce((sum, s) => sum + s.amount, 0);
      const reopened = total - counts(refundItem(id), String(r.charge_id));
      const share = kept(creditItem(id));
      // Older entries predate queue_replaces. The cancellation text names their incident.
      // Credit cannot pay a part of that queue that a dispute already settled.
      const incident = queued?.incidentKey ?? (r.queued_for != null ? String(r.queued_for) : Number(r.named_queued) ? replacedBy(r.decline_reason) : null);
      const byDisputes = incident ? counts(rowItem(incident, orderId), String(r.charge_id)) : 0;
      const placement = queued ?? (incident && byDisputes > 0 ? { incidentKey: incident, credited: null } : null);
      out.set(id, {
        ...(placement ? { queued: { ...placement, ...(share === undefined ? {} : { share }), ...(byDisputes > 0 ? { byDisputes } : {}) } } : {}),
        // One settled for nothing, because a credit may have paid it, is as before once that dispute is won.
        ...(total > 0 && mine.length > 0 || mine.some((s) => !disputes.some((d) => d.id === s.by && d.outcome === 'won')) ? { settled: total } : {}),
        ...(reopened > 0 ? { reopened: { amount: reopened, credited: kept(totalItem(id)) ?? null } } : {}),
      });
    }
  }
  return out;
}

/** The queued refund that took the place of a refund (r). A link to no queued refund counts for nothing. */
const QUEUED = {
  columns: `q.incident_key AS queued_for, q.status AS queue_status, m.credited AS queued_credited,
    EXISTS (SELECT 1 FROM refund_queue x WHERE x.order_id = r.order_id AND x.currency = r.currency AND r.decline_reason LIKE CONCAT('${VOID_REASON.replaced} (', x.incident_key, ',%')) AS named_queued`,
  join: `LEFT JOIN queue_replaces m ON m.refund_id = r.id
    LEFT JOIN refund_queue q ON q.incident_key = m.incident_key AND q.order_id = m.order_id AND q.currency = r.currency`,
  fromDb: (r: DbRow): QueuedInPlace | null =>
    r.queued_for == null || r.queued_credited == null
      ? null
      : { incidentKey: String(r.queued_for), credited: Number(r.queued_credited) },
};

/** Impact rows naming any of these refunds or charges. */
export async function getImpacts(refundIds: readonly string[], chargeIds: readonly string[]): Promise<StoredImpact[]> {
  if (refundIds.length === 0 && chargeIds.length === 0) return [];
  const inList = (n: number) => (n === 0 ? '(NULL)' : `(${Array.from({ length: n }, () => '?').join(', ')})`);
  const rows = await query(
    `SELECT incident_key, refund_id, charge_id FROM incident_impacts
     WHERE refund_id IN ${inList(refundIds.length)} OR charge_id IN ${inList(chargeIds.length)}`,
    ...refundIds, ...chargeIds,
  );
  return rows.map((r) => IMPACTS.fromDb(r));
}

/**
 * Orders bought before this one by the same customer or on the same card, flagged when disputed. Visa
 * Compelling Evidence 3.0 is about the card, not the account, so same-card orders count too.
 */
export async function getPriorOrders(order: OrderRow): Promise<PriorOrder[]> {
  const rows = await query(
    `SELECT id, purchased_at, ip, device_id, card_fingerprint, account_id, ship_address_hash, fraud_reported FROM orders
     WHERE id <> ? AND purchased_at < ? AND (customer_id = ? OR (? IS NOT NULL AND card_fingerprint = ?))
     ORDER BY purchased_at, id`,
    order.id, toSqlTime(order.purchasedAt), order.customerId, order.cardFingerprint, order.cardFingerprint,
  );
  // Disputed means any dispute in the app's own ledger names that order, whoever the customer was.
  const ids = rows.map((r) => String(r.id));
  const disputedOrderIds = new Set<string>();
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200);
    if (batch.length === 0) continue;
    for (const row of await ledgerRows(batch)) for (const o of [row.orderId, row.chargeOrderId]) if (o !== null) disputedOrderIds.add(o);
  }
  return rows.map((r) => ({
    id: String(r.id),
    purchasedAt: fromSqlTime(r.purchased_at) ?? '',
    ip: String(r.ip),
    deviceId: String(r.device_id),
    disputed: disputedOrderIds.has(String(r.id)),
    cardFingerprint: r.card_fingerprint == null ? null : String(r.card_fingerprint),
    accountId: r.account_id == null ? null : String(r.account_id),
    shippingAddressHash: r.ship_address_hash == null ? null : String(r.ship_address_hash),
    fraudReported: Number(r.fraud_reported) === 1,
  }));
}

export async function getOutcomes(): Promise<OutcomeRow[]> {
  const rows = await query(`SELECT ${OUTCOMES.columns.join(', ')} FROM outcomes ORDER BY closed_at`);
  return rows.map((r) => OUTCOMES.fromDb(r));
}

export const TABLES = { CUSTOMERS, PRODUCTS, ORDERS, CHARGES, REFUNDS, IMPACTS, OUTCOMES };

/**
 * Who holds a dispute's ledger row while its work item is being made. The marker is the row's issue_key, so
 * every change to it is a compare-and-set on the marker the worker last saw (D-26):
 *   pending:<ms>:<nonce>      claimed; no create request has been sent yet
 *   pending:<ms>:<nonce>:c    a create request is about to be, or has been, sent; the item may exist
 * The first form is also accepted without a nonce, as older versions wrote it.
 */
export interface ClaimMarker {
  at: number;
  nonce: string;
  /** True once a create request may have been sent: the work item may exist even if the answer was lost. */
  creating: boolean;
}
export const pendingMarker = (at = Date.now(), nonce = Math.random().toString(36).slice(2, 8)) => `pending:${at}:${nonce}`;
export const creatingMarker = (marker: string, at = Date.now()) => {
  const parsed = parseMarker(marker);
  return `pending:${at}:${parsed?.nonce || Math.random().toString(36).slice(2, 8)}:c`;
};
export function parseMarker(issueKey: string | null): ClaimMarker | null {
  const m = /^pending:(\d+)(?::([a-z0-9]*?))?(:c)?$/.exec(issueKey ?? '');
  return m ? { at: Number(m[1]), nonce: m[2] ?? '', creating: m[3] !== undefined } : null;
}

/** Age in milliseconds of a pending claim, or null if the claim names a real work item. */
export function pendingAge(issueKey: string | null, now = Date.now()): number | null {
  const m = parseMarker(issueKey);
  return m ? now - m.at : null;
}

/**
 * Claim a dispute id for intake with this marker. Returns true only for the first caller: INSERT IGNORE on
 * the primary key is atomic, so two simultaneous deliveries cannot both create a work item (review A4).
 */
export async function claimDispute(row: { externalId: string; orderId: string | null; chargeOrderId: string | null; customerId: string | null; receivedAt: string }, marker: string): Promise<boolean> {
  const { query: text, params } = insertStatement(DISPUTES, [{ ...row, issueKey: marker }]);
  const res = (await execSql(text, ...params)) as unknown as { rows?: { affectedRows?: number } };
  return (res.rows?.affectedRows ?? 0) > 0;
}

export async function getDisputeClaim(externalId: string): Promise<({ issueKey: string | null } & LedgerOrders) | null> {
  const text = (v: unknown) => (v == null ? null : String(v));
  const [row] = await query('SELECT issue_key, order_id, charge_order_id FROM disputes WHERE external_id = ?', externalId);
  return row ? { issueKey: text(row.issue_key), orderId: text(row.order_id), chargeOrderId: text(row.charge_order_id) } : null;
}

/** The disputes the ledger has this key down for. More than one when a project was deleted and made again: it gives out the same keys. */
export async function disputesAt(issueKey: string): Promise<string[]> {
  return (await query('SELECT external_id FROM disputes WHERE issue_key = ?', issueKey)).map((r) => String(r.external_id));
}

/**
 * Change the ledger row from the value the caller last saw to a new one. False means the row was no longer
 * as the caller saw it, which is how a worker learns another one took over. A lost answer also reads as
 * false on a repeat, so a caller that needs to know re-reads the row (see the consumer).
 */
export async function advanceClaim(externalId: string, from: string, to: string): Promise<boolean> {
  const res = (await execSql('UPDATE disputes SET issue_key = ? WHERE external_id = ? AND issue_key = ?', to, externalId, from)) as unknown as { rows?: { affectedRows?: number } };
  return (res.rows?.affectedRows ?? 0) > 0;
}

/**
 * Give up a claim, only while it still has one of these markers. Callers use it only when no create request
 * was sent; once one was, the claim stays so the work item is found, not made twice.
 */
export async function releaseDisputeClaim(externalId: string, markers: readonly string[]): Promise<void> {
  await execSql(`DELETE FROM disputes WHERE external_id = ? AND issue_key IN (${markers.map(() => '?').join(', ')})`, externalId, ...markers);
}

/** Orders this customer has disputed, from the app's own ledger (never from editable issue properties). */
export async function getDisputedOrders(customerId: string): Promise<Set<string>> {
  const rows = await query("SELECT order_id FROM disputes WHERE customer_id = ? AND order_id IS NOT NULL", customerId);
  return new Set(rows.map((r) => String(r.order_id)));
}

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(', ');
/** Ids per IN list: one short column, so a long list stays far inside the request size limit. */
const ID_BATCH = 500;

/** Delete rows whose key column is one of these ids, in batches. */
async function deleteWhereIn(table: string, column: string, ids: readonly string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += ID_BATCH) {
    const batch = ids.slice(i, i + ID_BATCH);
    if (batch.length > 0) await execSql(`DELETE FROM ${table} WHERE ${column} IN (${placeholders(batch.length)})`, ...batch);
  }
}

/** Impact rows naming these refunds or charges (so a re-run step can rewrite them without duplicates). */
export async function deleteImpactsFor(refundIds: readonly string[], chargeIds: readonly string[]): Promise<void> {
  await deleteWhereIn('incident_impacts', 'refund_id', refundIds);
  await deleteWhereIn('incident_impacts', 'charge_id', chargeIds);
}

/** The demo world's rows, by id. Removal deletes exactly these, never whole tables (review C). */
export interface DemoRowIds {
  customers: string[];
  products: string[];
  orders: string[];
  charges: string[];
  refunds: string[];
  outcomes: string[];
  disputes: string[];
}

export async function deleteDemoRows(ids: DemoRowIds): Promise<void> {
  await deleteImpactsFor(ids.refunds, ids.charges);
  await deleteWhereIn('refunds', 'id', ids.refunds);
  await deleteWhereIn('charges', 'id', ids.charges);
  await deleteWhereIn('orders', 'id', ids.orders);
  await deleteWhereIn('products', 'sku', ids.products);
  await deleteWhereIn('customers', 'id', ids.customers);
  await deleteWhereIn('outcomes', 'dispute_id', ids.outcomes);
  await deleteWhereIn('disputes', 'external_id', ids.disputes);
  await deleteWhereIn('refund_queue', 'order_id', ids.orders);
  // Left behind, these would make a rebuilt demo's refunds look replaced or settled already.
  await deleteWhereIn('queue_replaces', 'order_id', ids.orders);
  await deleteWhereIn('dispute_settlements', 'order_id', ids.orders);
  await deleteWhereIn('support_tickets', 'customer_id', ids.customers);
}

/**
 * The first of these ids that already has a row, or null. Setup checks before its first run, because it would
 * leave such a row as it is and "Remove demo data" would later delete it (F-13). Disputes are left out on
 * purpose: one redelivered after a removal would otherwise block setup for good.
 */
export async function findExistingRow(ids: Omit<DemoRowIds, 'disputes'>): Promise<string | null> {
  const tables = [
    ['customers', 'id', ids.customers],
    ['products', 'sku', ids.products],
    ['orders', 'id', ids.orders],
    ['charges', 'id', ids.charges],
    ['refunds', 'id', ids.refunds],
    ['outcomes', 'dispute_id', ids.outcomes],
  ] as const;
  for (const [table, column, wanted] of tables) {
    for (let i = 0; i < wanted.length; i += ID_BATCH) {
      const batch = wanted.slice(i, i + ID_BATCH);
      const [row] = await query(`SELECT ${column} AS id FROM ${table} WHERE ${column} IN (${placeholders(batch.length)}) LIMIT 1`, ...batch);
      if (row) return `${table}: ${String(row.id)}`;
    }
  }
  return null;
}

/** Work items intake created for these dispute ids, from the app's own ledger. */
export async function ledgerIssues(externalIds: readonly string[]): Promise<{ externalId: string; issueKey: string }[]> {
  const out: { externalId: string; issueKey: string }[] = [];
  for (let i = 0; i < externalIds.length; i += ID_BATCH) {
    const batch = externalIds.slice(i, i + ID_BATCH);
    if (batch.length === 0) continue;
    const rows = await query(`SELECT external_id, issue_key FROM disputes WHERE external_id IN (${placeholders(batch.length)}) AND issue_key IS NOT NULL AND issue_key NOT LIKE 'pending:%'`, ...batch);
    for (const r of rows) out.push({ externalId: String(r.external_id), issueKey: String(r.issue_key) });
  }
  return out;
}

/** Ledger dispute ids whose work item key starts with a prefix, such as every dispute in one project. */
export async function ledgerIdsForIssuePrefix(prefix: string): Promise<string[]> {
  const rows = await query(`SELECT external_id FROM disputes WHERE LEFT(issue_key, ?) = ?`, prefix.length, prefix);
  return rows.map((r) => String(r.external_id));
}

/** Drop ledger entries for disputes whose work items were deleted. */
export async function forgetDisputes(externalIds: readonly string[]): Promise<void> {
  await deleteWhereIn('disputes', 'external_id', externalIds);
}

/**
 * Only for removing a demo set up before review round 1, whose tables held nothing but demo rows. New
 * removals delete by id (deleteDemoRows) and never empty a table.
 */
export async function clearLegacyDemoTables(): Promise<void> {
  for (const table of ['incident_impacts', 'refunds', 'charges', 'orders', 'products', 'customers', 'outcomes', 'support_tickets']) {
    await execSql(`DELETE FROM ${table}`);
  }
}

/** Every dispute intake has recorded against a work item. */
export async function allLedgerIssues(): Promise<{ externalId: string; issueKey: string; orderId: string | null; customerId: string | null }[]> {
  const rows = await query("SELECT external_id, issue_key, order_id, customer_id FROM disputes WHERE issue_key IS NOT NULL AND issue_key NOT LIKE 'pending:%'");
  return rows.map((r) => ({
    externalId: String(r.external_id),
    issueKey: String(r.issue_key),
    orderId: r.order_id == null ? null : String(r.order_id),
    customerId: r.customer_id == null ? null : String(r.customer_id),
  }));
}

/**
 * Disputes that were accepted and have no work item on record yet, and when that was last tried. While `creating`, one
 * was asked for and never confirmed: it may exist, or be about to.
 */
export async function pendingDisputes(): Promise<{ externalId: string; at: number; creating: boolean }[]> {
  const rows = await query("SELECT external_id, issue_key FROM disputes WHERE issue_key LIKE 'pending:%'");
  return rows.flatMap((r) => {
    const marker = parseMarker(String(r.issue_key));
    return marker ? [{ externalId: String(r.external_id), at: marker.at, creating: marker.creating }] : [];
  });
}

/**
 * Every claimed dispute, or only those on these orders: the order a dispute names, or the one its charge is
 * for. issueKey is the ledger's text: a key, or a pending marker.
 */
export async function ledgerRows(orderIds?: readonly string[]): Promise<{ externalId: string; issueKey: string; orderId: string | null; chargeOrderId: string | null; missingSince: string | null }[]> {
  const text = (v: unknown) => (v == null ? null : String(v));
  const select = 'SELECT external_id, issue_key, order_id, charge_order_id, missing_since FROM disputes WHERE issue_key IS NOT NULL';
  const found = orderIds
    ? await mapPool(chunks(orderIds, ID_BATCH), 4, (batch) => query(`${select} AND (order_id IN (${placeholders(batch.length)}) OR charge_order_id IN (${placeholders(batch.length)}))`, ...batch, ...batch))
    : [await query(select)];
  const rows = found.flat().map((r) => ({ externalId: String(r.external_id), issueKey: String(r.issue_key), orderId: text(r.order_id), chargeOrderId: text(r.charge_order_id), missingSince: fromSqlTime(r.missing_since) }));
  return [...new Map(rows.map((r) => [r.externalId, r])).values()];
}

/** Ledger rows per statement that gives each its own value. */
const ROWS_PER_UPDATE = 200;
const whenEach = (rows: readonly unknown[]) => `CASE external_id ${rows.map(() => 'WHEN ? THEN ?').join(' ')}`;

/** Follow work items whose key changed, many at once. Like advanceClaim, a row that no longer has the key the caller saw is left alone. */
export async function moveClaims(moved: readonly { externalId: string; from: string; to: string }[]): Promise<void> {
  for (const batch of chunks(moved, ROWS_PER_UPDATE)) {
    await execSql(
      `UPDATE disputes SET issue_key = ${whenEach(batch)} ELSE issue_key END WHERE ${batch.map(() => '(external_id = ? AND issue_key = ?)').join(' OR ')}`,
      ...batch.flatMap((m) => [m.externalId, m.to]), ...batch.flatMap((m) => [m.externalId, m.from]),
    );
  }
}

/** Complete ledger rows written before their orders were known. What they already say is left alone. */
export async function fillDisputeOrders(rows: readonly { externalId: string; orderId: string; chargeOrderId: string | null }[]): Promise<void> {
  for (const batch of chunks(rows, ROWS_PER_UPDATE)) {
    await execSql(
      `UPDATE disputes SET order_id = COALESCE(order_id, ${whenEach(batch)} END), charge_order_id = COALESCE(charge_order_id, ${whenEach(batch)} END) WHERE external_id IN (${placeholders(batch.length)})`,
      ...batch.flatMap((r) => [r.externalId, r.orderId]), ...batch.flatMap((r) => [r.externalId, r.chargeOrderId]), ...batch.map((r) => r.externalId),
    );
  }
}

/**
 * Change a ledger row's orders from what the caller last saw to these. Nothing happens if they were changed
 * meanwhile, so the caller reads the row again.
 */
export async function changeDisputeOrders(externalId: string, from: LedgerOrders, to: LedgerOrders): Promise<void> {
  await execSql("UPDATE disputes SET order_id = ?, charge_order_id = ? WHERE external_id = ? AND COALESCE(order_id, '') = ? AND COALESCE(charge_order_id, '') = ?", to.orderId, to.chargeOrderId, externalId, from.orderId ?? '', from.chargeOrderId ?? '');
}

/** Remember which disputes' work items Jira does not find, or forget it for ones that answer again. The rows stay either way. */
export async function markMissing(externalIds: readonly string[], missing: boolean): Promise<void> {
  for (const batch of chunks(externalIds, ID_BATCH)) {
    await execSql(`UPDATE disputes SET missing_since = ? WHERE external_id IN (${placeholders(batch.length)})`, missing ? toSqlTime(new Date().toISOString()) : null, ...batch);
  }
}

/** What the processor holds on each of these charges now: its order and the total refunded. Unknown charges are left out. */
export async function chargeFacts(chargeIds: readonly string[]): Promise<Map<string, { orderId: string; credited: number }>> {
  const rows = await mapPool(chunks([...new Set(chargeIds)], ID_BATCH), 4, (batch) => query(`SELECT id, order_id, amount_refunded FROM charges WHERE id IN (${placeholders(batch.length)})`, ...batch));
  return new Map(rows.flat().map((r) => [String(r.id), { orderId: String(r.order_id), credited: Number(r.amount_refunded) }]));
}

interface RefundBalance {
  orderId: string;
  chargeId: string;
  amount: number;
  currency: string;
  status: RefundRow['status'];
  reason: string | null;
  /** False when the processor has no record of the charge. */
  checked: boolean;
  /** What the processor has not returned of this refund yet, counting each part of its credit once. */
  owed: number;
  /** The most that may still be owed. */
  atMost: number;
  /** A credit may have paid this refund or another on its charge, and nothing says which. */
  unclear: boolean;
  /** The refunds paid together with it, and the most that may still be owed on all of them. */
  unit: { id: string; atMost: number };
  /** What the processor refunded on the charge in all. */
  credited: number;
  /** Its part of that, counting each part once. */
  share: number;
  /** A dispute settled it: it is to be cancelled, whatever is owed. */
  settled: boolean;
  /** How much of it disputes settled, as far as that still counts. */
  byDisputes: number;
  /** Owed to the customer by what is recorded, paid or not: false for one cancelled for another reason than Exhibita's own. */
  agreed: boolean;
  /** Why the other half of a payment taken twice puts what is left on the charge in doubt. */
  half?: OtherHalf;
  /** The same, where something may still be owed on this refund. */
  otherHalf?: OtherHalf;
  /** The charge's doubles on its order (ChargeBalance). */
  twins?: ChargeBalance['twins'];
  /** What the charge was for, or null when the processor has no record of it in this currency. */
  chargeAmount: number | null;
}

/** The most that may still be owed on these refunds together. */
const atMostOn = (balances: readonly RefundBalance[]): number => [...new Map(balances.map((b) => [`${b.chargeId}\u0000${b.unit.id}`, b.unit.atMost])).values()].reduce((a, b) => a + b, 0);

/** The reason kept on a refund that a queued one replaced, and the incident named in it. */
export const replacedReason = (incidentKey: string, trackingKey: string | null) => `${VOID_REASON.replaced} (${incidentKey}, tracked in ${trackingKey})`;
function replacedBy(reason: unknown): string | null {
  const text = String(reason ?? '');
  return text.startsWith(VOID_REASON.replaced) ? (/^ \(([^,)]+)/.exec(text.slice(VOID_REASON.replaced.length))?.[1] ?? '') : null;
}

/** How much of a refund disputes settled, as far as that still counts. */
const settledOf = ({ settled, reopened }: Decided): number => (settled === undefined ? 0 : settled - (reopened?.amount ?? 0));
/** One cancelled for another reason than Exhibita's own is not owed to anyone. */
const isAgreed = (r: DbRow, decided: Decided): boolean =>
  r.status !== 'voided' || cancelledForDispute(r.status, r.decline_reason) || decided.settled === 0 || settledOf(decided) > 0 || replacedBy(r.decline_reason) !== null;

/** What the refunds recorded on one charge come to, and how far they went. */
function refundedHalf(rows: readonly DbRow[], decided: ReadonlyMap<string, Decided>): RefundedHalf {
  const agreed = rows.filter((r) => isAgreed(r, decided.get(String(r.id))!));
  // One queued before its replaced refunds were recorded is known only from the reason kept on the refund.
  const queued = (r: DbRow) => (r.queue_status == null ? Number(r.named_queued) === 1 : r.queue_status === 'queued');
  const byDispute = (r: DbRow) => { const of = decided.get(String(r.id))!; return settledOf(of) > 0 || (of.queued?.byDisputes ?? 0) > 0; };
  const rank = Number(rows[0]!.amount_refunded ?? 0) > 0 || agreed.some(byDispute) ? 0 : agreed.some(queued) ? 1 : agreed.some((r) => r.status === 'voided' || r.queue_status != null) ? 2 : 3;
  return { amount: Math.min(Number(rows[0]!.charge_amount ?? Infinity), agreed.reduce((sum, r) => sum + Number(r.amount), 0)), rank };
}

/**
 * What is still owed on each of these refunds, by the processor's own total for the charge. Every refund on
 * the charge shares that total, so an earlier refund that was paid is not mistaken for a part payment of
 * this one (F-03). core/collect/allocate shares it out, for the evidence too. With no charge on record there is
 * no proof of any credit, so the whole refund is still owed. One whose other half was refunded, or has a refund that comes
 * first, is in doubt as well.
 * Without `disputesOn` every settlement counts, which is enough to say whether a refund is still to be cancelled.
 */
const refundBalances = async (ids: readonly string[], disputesOn?: DisputesOn) => (await readBalances(ids, 'id', disputesOn)).balances;

/** The same for refunds or for whole orders, with everything written down as settled on those orders, so it is read once. */
async function readBalances(ids: readonly string[], by: 'id' | 'order_id', disputesOn?: DisputesOn): Promise<{ balances: Map<string, RefundBalance>; settlements: Map<string, Settlement[]> }> {
  const wanted = new Set(ids);
  const out = new Map<string, RefundBalance>();
  const written = new Map<string, Settlement[]>();
  // Reads only, and each batch names every refund on its charges, so batches can run side by side.
  await mapPool(chunks(ids, ID_BATCH), 4, async (batch) => {
    const onSameCharges = `SELECT charge_id FROM refunds WHERE ${by} IN (${placeholders(batch.length)})`;
    const onSameOrders = `SELECT order_id FROM refunds WHERE charge_id IN (${onSameCharges})`;
    // With every refund of those orders, because one on the other half of a payment taken twice counts as well.
    const onTheirCharges = `SELECT charge_id FROM refunds WHERE order_id IN (${onSameOrders})`;
    const [rows, onOrders, settlements] = await Promise.all([
      query(
        `SELECT r.id, r.order_id, r.charge_id, r.amount, r.currency, r.status, r.completed_at, r.decline_reason, c.id AS known_charge, c.amount AS charge_amount, c.currency AS charge_currency, c.amount_refunded, ${QUEUED.columns}
         FROM refunds r LEFT JOIN charges c ON c.id = r.charge_id
         ${QUEUED.join}
         WHERE r.status <> 'declined' AND r.charge_id IN (${onTheirCharges})`,
        ...batch,
      ),
      // Every charge of those orders, and whether an incident names it as taken twice.
      query(
        `SELECT ${CHARGES.columns.join(', ')}, EXISTS (SELECT 1 FROM incident_impacts i WHERE i.charge_id = charges.id) AS taken_twice
         FROM charges WHERE order_id IN (${onSameOrders})`,
        ...batch,
      ),
      // An order may have settlements and no refund of its own. Two selects, so that both use the index on the order.
      by === 'id'
        ? query(`${SETTLEMENTS} (${onSameOrders})`, ...batch)
        : query(`${SETTLEMENTS} (${onSameOrders}) UNION ${SETTLEMENTS} (${placeholders(batch.length)})`, ...batch, ...batch),
    ]);
    const charges = onOrders.map((r) => CHARGES.fromDb(r));
    const takenTwice = new Set(onOrders.filter((r) => Number(r.taken_twice) === 1).map((r) => String(r.id)));
    const onThese = settlementsFrom(settlements);
    for (const [orderId, settled] of onThese) written.set(orderId, settled);
    const decided = decidedOn(rows, onThese, disputesOn);
    const byCharge = new Map<string, DbRow[]>();
    for (const r of rows) byCharge.set(String(r.charge_id), [...(byCharge.get(String(r.charge_id)) ?? []), r]);
    const refunded = new Map([...byCharge].map(([id, on]) => [id, refundedHalf(on, decided)]));
    const halves = new Map(charges.map((c) => {
      const ids = twinsOf(c, charges).map((t) => t.id);
      const half: OtherHalf | null = otherHalfReturned(c, charges, takenTwice) ? true : otherHalfOwed(c, charges, takenTwice, refunded) ? 'owed' : null;
      return [c.id, { ...(half ? { half } : {}), ...(ids.length > 0 ? { twins: { ids, takenTwice: [c.id, ...ids].some((id) => takenTwice.has(id)) } } : {}) }] as const;
    }));
    for (const onCharge of byCharge.values()) {
      const refunds = onCharge.map((row) => ({
        id: String(row.id), amount: minor(Number(row.amount)), completedAt: fromSqlTime(row.completed_at), status: String(row.status) as RefundRow['status'],
        declineReason: row.decline_reason == null ? null : String(row.decline_reason), ...decided.get(String(row.id))!, row,
      }));
      const credited = Number(onCharge[0]!.amount_refunded ?? 0);
      const shares = shareCredit(refunds, credited);
      for (const { id, amount, status, declineReason, settled, reopened, row } of refunds) {
        if (!wanted.has(by === 'id' ? id : String(row.order_id))) continue;
        const share = shares.get(id)!;
        const atMost = amount - share.least;
        const half = halves.get(String(row.charge_id));
        const otherHalf = atMost > 0 ? half?.half : undefined;
        const byDisputes = settledOf({ settled, reopened });
        out.set(id, {
          orderId: String(row.order_id), chargeId: String(row.charge_id), amount, currency: String(row.currency), status,
          reason: declineReason, checked: row.known_charge != null, owed: amount - share.credit, atMost, unclear: isUnclear(share) || otherHalf !== undefined, unit: share.unit, credited, share: share.credit,
          settled: settled === 0 || byDisputes > 0, byDisputes, agreed: isAgreed(row, { settled, reopened }), ...half, ...(otherHalf ? { otherHalf } : {}),
          chargeAmount: row.known_charge != null && String(row.charge_currency).toUpperCase() === String(row.currency).toUpperCase() ? Number(row.charge_amount) : null,
        });
      }
    }
  });
  return { balances: out, settlements: written };
}

/**
 * Orders an incident affected whose refund is still owed, and how much of it: the impact record names the
 * refund, the processor has not returned all of it (its view, not the refund service's), and the refund is
 * either still pending or was replaced by this incident's own queued refund (those customers are still owed,
 * through the queue). One another incident's queued refund replaced is that incident's to pay. A refund that may
 * have been paid already has an entry of its own, marked unclear, for the most that may be owed. Read for many
 * incidents at once: reads for each of them would pass the database's limit on requests per second.
 */
export async function affectedOrdersAll(incidentKeys: readonly string[], disputesOn: DisputesOn): Promise<Map<string, OwedOrder[]>> {
  const impacted = (await mapPool(chunks([...new Set(incidentKeys)], ID_BATCH), 4, (batch) => query(
    `SELECT DISTINCT i.incident_key, r.id AS refund_id, r.order_id, r.status, r.decline_reason, o.customer_id, q.incident_key AS replaced_for
     FROM incident_impacts i
     JOIN refunds r ON r.id = i.refund_id
     JOIN orders o ON o.id = r.order_id
     LEFT JOIN queue_replaces m ON m.refund_id = r.id
     LEFT JOIN refund_queue q ON q.incident_key = m.incident_key AND q.order_id = m.order_id AND q.currency = r.currency
     WHERE i.incident_key IN (${placeholders(batch.length)})
     ORDER BY r.order_id, r.id`,
    ...batch,
  ))).flat();
  const rows = impacted.filter((r) => {
    const replaced = r.replaced_for == null ? replacedBy(r.decline_reason) : String(r.replaced_for);
    return replaced === null ? r.status !== 'voided' : replaced === String(r.incident_key);
  });
  const balances = await refundBalances([...new Set(rows.map((r) => String(r.refund_id)))], disputesOn);
  // One entry per order and currency (and for what is unclear), so the page's totals, the tracking item and the queue all agree
  // when an order has more than one stuck refund (review round 2).
  const byOrder = new Map<string, OwedOrder>();
  const out = new Map<string, OwedOrder[]>(incidentKeys.map((key) => [key, []]));
  const inDoubt = new Map<string, RefundBalance[]>();
  for (const r of rows) {
    const balance = balances.get(String(r.refund_id));
    if (!balance || balance.atMost <= 0) continue;
    const key = `${String(r.incident_key)}\u0000${balance.orderId}\u0000${balance.currency}\u0000${balance.unclear}\u0000${balance.otherHalf}`;
    const known = byOrder.get(key);
    const o: OwedOrder = known ?? { orderId: balance.orderId, customer: String(r.customer_id), amount: 0, currency: balance.currency, refundIds: [], onCharges: new Map(), ...(balance.unclear ? { unclear: true } : {}), ...(balance.otherHalf ? { otherHalf: balance.otherHalf } : {}) };
    if (balance.unclear) inDoubt.set(key, [...(inDoubt.get(key) ?? []), balance]);
    const { chargeId } = balance;
    o.onCharges.set(chargeId, balance.unclear ? atMostOn(inDoubt.get(key)!.filter((b) => b.chargeId === chargeId)) : (o.onCharges.get(chargeId) ?? 0) + balance.owed);
    o.amount = [...o.onCharges.values()].reduce((sum, amount) => sum + amount, 0);
    o.refundIds.push(String(r.refund_id));
    if (known) continue;
    byOrder.set(key, o);
    out.get(String(r.incident_key))!.push(o);
  }
  return out;
}

interface OwedOrder {
  orderId: string;
  customer: string;
  amount: number;
  currency: string;
  refundIds: string[];
  /** How much of the amount is on each charge. */
  onCharges: Map<string, number>;
  unclear?: true;
  otherHalf?: OtherHalf;
}

const OWED_STATUSES = "('requested', 'approved', 'initiated', 'completed')";

const idsWhere = async (refundIds: readonly string[], keep: (b: RefundBalance) => boolean) =>
  new Set([...(await refundBalances(refundIds))].filter(([, b]) => keep(b)).map(([id]) => id));

/** Of these refunds, the ones that can still be paid: not cancelled, and not surely returned in full by the processor. */
export const owedRefundIds = (refundIds: readonly string[]) => idsWhere(refundIds, (b) => b.status !== 'voided' && (b.atMost > 0 || b.settled));

/** The incidents whose impact records name each of these refunds. */
export async function incidentsNaming(refundIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const batch of chunks([...new Set(refundIds)], ID_BATCH)) {
    for (const r of await query(`SELECT DISTINCT refund_id, incident_key FROM incident_impacts WHERE refund_id IN (${placeholders(batch.length)})`, ...batch)) {
      out.set(String(r.refund_id), [...(out.get(String(r.refund_id)) ?? []), String(r.incident_key)]);
    }
  }
  return out;
}

/** The incidents whose impact records name a refund or a charge on each of these orders. */
export async function incidentsOnOrders(orderIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const batch of chunks([...new Set(orderIds)], ID_BATCH)) {
    const rows = await query(
      `SELECT DISTINCT i.incident_key, r.order_id FROM incident_impacts i JOIN refunds r ON r.id = i.refund_id WHERE r.order_id IN (${placeholders(batch.length)})
       UNION SELECT DISTINCT i.incident_key, c.order_id FROM incident_impacts i JOIN charges c ON c.id = i.charge_id WHERE c.order_id IN (${placeholders(batch.length)})`,
      ...batch, ...batch,
    );
    for (const r of rows) out.set(String(r.order_id), [...(out.get(String(r.order_id)) ?? []), String(r.incident_key)]);
  }
  return out;
}

/** Of these refunds, the ones the processor shows as refunded: the money reached the card. */
export const settledRefundIds = (refundIds: readonly string[]) => idsWhere(refundIds, (b) => b.atMost <= 0 && !b.settled);

const WEEK_MS = 7 * 86_400_000;

/**
 * Each of these charges with every charge it could be a double of, as the processor shows them now. The rule is
 * getChargesFor's: the same order, or the customer's charges of the same amount within 7 days. Read in batches,
 * because one read per dispute could pass the database's limit on requests per second. A charge the processor has
 * no record of is left out.
 */
export async function chargesLikeAll(chargeIds: readonly string[]): Promise<Map<string, ChargeRow[]>> {
  const select = `SELECT ${CHARGES.columns.join(', ')} FROM charges WHERE`;
  const read = async (where: string, ...params: unknown[]) => (await query(`${select} ${where}`, ...params)).map((r) => CHARGES.fromDb(r));
  const found = await mapPool(chunks([...new Set(chargeIds)], ID_BATCH), 4, (batch) => read(`id IN (${placeholders(batch.length)})`, ...batch));
  const at = (c: ChargeRow) => Date.parse(c.chargedAt);
  // In time order, so each batch asks for a short range and a shared customer id does not bring in its whole history.
  const wanted = found.flat().sort((a, b) => at(a) - at(b));
  const out = new Map<string, ChargeRow[]>();
  await mapPool(chunks(wanted, ID_BATCH), 4, async (batch) => {
    const of = (value: (c: ChargeRow) => string | number) => [...new Set(batch.map(value))];
    const [orders, customers, amounts] = [of((c) => c.orderId), of((c) => c.customerId), of((c) => c.amount)];
    const near = await read(
      `order_id IN (${placeholders(orders.length)})
        OR (customer_id IN (${placeholders(customers.length)}) AND amount IN (${placeholders(amounts.length)}) AND charged_at BETWEEN ? AND ?)`,
      ...orders, ...customers, ...amounts, toSqlTime(new Date(at(batch[0]!) - WEEK_MS).toISOString()), toSqlTime(new Date(at(batch.at(-1)!) + WEEK_MS).toISOString()),
    );
    near.sort((a, b) => at(a) - at(b) || (a.id < b.id ? -1 : 1));
    const index = (key: (c: ChargeRow) => string) => {
      const groups = new Map<string, ChargeRow[]>();
      for (const c of near) groups.set(key(c), [...(groups.get(key(c)) ?? []), c]);
      return groups;
    };
    const onOrder = index((c) => c.orderId);
    const alike = (c: ChargeRow) => `${c.customerId}\u0000${c.amount}`;
    const byAlike = index(alike);
    for (const c of batch) {
      const same = new Set([...(onOrder.get(c.orderId) ?? []), ...(byAlike.get(alike(c)) ?? []).filter((x) => Math.abs(at(x) - at(c)) <= WEEK_MS)]);
      out.set(c.id, near.filter((x) => same.has(x)));
    }
  });
  return out;
}

/** The same for one charge. Empty when the processor has no record of it. */
export const chargesLike = async (chargeId: string): Promise<ChargeRow[]> => (await chargesLikeAll([chargeId])).get(chargeId) ?? [];

/**
 * Cancel stuck refunds settled by an accepted chargeback, or superseded by a proactive refund, so a replay
 * of the refund worker cannot pay the customer twice (D-17). Only refunds still owed change: a refund the
 * processor shows as refunded is left alone, so the ledger never hides money that was really paid.
 */
export async function voidRefunds(refundIds: readonly string[], reason: string): Promise<string[]> {
  const owed = [...(await owedRefundIds(refundIds))];
  for (let i = 0; i < owed.length; i += ID_BATCH) {
    const batch = owed.slice(i, i + ID_BATCH);
    await execSql(`UPDATE refunds SET status = 'voided', decline_reason = ? WHERE id IN (${placeholders(batch.length)}) AND status IN ${OWED_STATUSES}`, reason, ...batch);
  }
  return owed;
}

/** A stuck refund a queued one replaced that can still be paid: the run that queued it stopped before cancelling it. */
export interface Unfinished {
  refundId: string;
  incidentKey: string;
  orderId: string;
}

/** A refund cancelled as replaced although nothing was queued in its place, with what is still owed on it. An earlier version did this to a second currency. */
export interface Dropped extends AccountRefund {
  incidentKey: string;
  orderId: string;
}

export type StoredAccount = Omit<OrderAccount, 'disputes'> & { balances: ChargeBalance[]; unfinished: Unfinished[]; dropped: Dropped[] };

/**
 * Both sides of these orders' accounts as SQL holds them now, without the disputes, whose outcomes live in
 * Jira: refunds still owed that nothing replaced, every queued refund, and what was settled before. A caller that has
 * read those outcomes passes them, so that credit can go to what a dispute that is won now had settled.
 */
export async function orderAccounts(orderIds: readonly string[], disputesOn?: DisputesOn): Promise<Map<string, StoredAccount>> {
  const ids = [...new Set(orderIds)];
  const out = new Map(ids.map((orderId) => [orderId, { orderId, balances: [], refunds: [], rows: [], settled: [], unfinished: [], dropped: [] } as StoredAccount]));
  const read = async (select: string) => (await mapPool(chunks(ids, ID_BATCH), 4, (batch) => query(`${select} IN (${placeholders(batch.length)})`, ...batch))).flat();
  const [{ balances, settlements }, queue, replaces] = await Promise.all([
    readBalances(ids, 'order_id', disputesOn),
    read('SELECT incident_key, order_id, amount, currency, status FROM refund_queue WHERE order_id'),
    read('SELECT refund_id, incident_key, order_id FROM queue_replaces WHERE order_id'),
  ]);
  const known = new Map(replaces.map((r) => [String(r.refund_id), String(r.incident_key)]));
  // A queued refund written before its replaced refunds were recorded: the refunds say so themselves, or, if
  // that run stopped before cancelling them, the impact record does.
  const recorded = new Set([...balances].flatMap(([id, b]) => { const k = known.get(id) ?? replacedBy(b.reason); return k ? [`${k}\u0000${b.orderId}`] : []; }));
  const older = queue.filter((q) => !recorded.has(`${q.incident_key}\u0000${q.order_id}`));
  const impacted = new Map<string, Set<string>>();
  for (const batch of chunks([...new Set(older.map((q) => String(q.order_id)))], ID_BATCH)) {
    for (const r of await query(`SELECT i.refund_id, i.incident_key FROM incident_impacts i JOIN refunds r ON r.id = i.refund_id WHERE r.order_id IN (${placeholders(batch.length)})`, ...batch)) {
      impacted.set(String(r.refund_id), (impacted.get(String(r.refund_id)) ?? new Set()).add(String(r.incident_key)));
    }
  }
  const room = new Map(older.map((q) => [q, Number(q.amount)]));
  const replacer = (id: string, b: RefundBalance): string | null => {
    const rows = queue.filter((q) => q.order_id === b.orderId && q.currency === b.currency);
    const named = known.get(id) ?? replacedBy(b.reason);
    if (named !== null) return rows.some((q) => q.incident_key === named) ? named : null;
    if (b.status === 'voided') return null;
    // Only what its amount still has room for: a refund recorded after it was queued is not in it.
    const row = rows.find((q) => older.includes(q) && impacted.get(id)?.has(String(q.incident_key)) && b.owed <= room.get(q)!);
    if (!row) return null;
    room.set(row, room.get(row)! - b.owed);
    return String(row.incident_key);
  };
  /**
   * The cancelled queued refunds with nothing recorded that were for this refund too, by the records of their incident:
   * an earlier version could queue one refund for two incidents, or cancel it and the queued one for one dispute.
   */
  const alsoFor = (id: string, b: RefundBalance): string[] =>
    older.filter((q) => q.status === 'cancelled' && q.order_id === b.orderId && q.currency === b.currency && impacted.get(id)?.has(String(q.incident_key))).map((q) => rowItem(String(q.incident_key), b.orderId));
  const rowOf = new Map<string, OrderAccount['rows'][number]>();
  const replacedOf = new Map<OrderAccount['rows'][number], RefundBalance[]>();
  for (const q of queue) {
    if (q.status !== 'queued' && q.status !== 'held') continue;
    const row = { incidentKey: String(q.incident_key), amount: Number(q.amount), currency: String(q.currency), status: q.status, owed: 0, checked: true, refundIds: [] as string[], chargeId: null } as OrderAccount['rows'][number];
    rowOf.set(`${row.incidentKey}\u0000${q.order_id}`, row);
    out.get(String(q.order_id))!.rows.push(row);
  }
  // Another order can share a charge with these: what was settled there only counts towards the balances.
  for (const [orderId, settled] of settlements) out.get(orderId)?.settled.push(...settled);
  // Refunds and queued refunds an accepted dispute settled before that was recorded: counted, payer unknown.
  const earlier = (orderId: string, s: Omit<Settlement, 'by'>) => {
    const { settled } = out.get(orderId)!;
    if (!settled.some((x) => x.item === s.item)) settled.push({ by: null, ...s });
  };
  for (const q of queue) if (q.status === 'cancelled') earlier(String(q.order_id), { item: rowItem(String(q.incident_key), String(q.order_id)), amount: Number(q.amount), currency: String(q.currency) });
  const onCharges = new Map<string, OnBalance[]>();
  // In id order, so every read matches the same refunds to a queued one.
  for (const [id, b] of [...balances].sort(([a], [c]) => (a < c ? -1 : 1))) {
    const account = out.get(b.orderId)!;
    const settledAlone = cancelledForDispute(b.status, b.reason);
    // Queued after a dispute settled it, so that dispute was won by then: the queued refund took it over all the same.
    const by = settledAlone || (b.settled && !known.has(id)) ? null : replacer(id, b);
    onCharges.set(b.orderId, [...(onCharges.get(b.orderId) ?? []), { b, items: !b.agreed ? [] : [refundItem(id), ...(by === null ? [] : [rowItem(by, b.orderId)]), ...alsoFor(id, b)], queuedFor: Math.max(0, b.amount - b.byDisputes - (account.settled.find((s) => s.by === BY_PROCESSOR && s.item === creditItem(id))?.amount ?? 0)) }]);
    if (settledAlone) {
      earlier(b.orderId, { item: refundItem(id), amount: b.owed, currency: b.currency });
      continue;
    }
    if (by !== null) {
      // Whatever became of the queued refund since, it took this one over, so this one must never be paid.
      if (b.status !== 'voided' && (b.atMost > 0 || b.settled)) account.unfinished.push({ refundId: id, incidentKey: by, orderId: b.orderId });
      const row = rowOf.get(`${by}\u0000${b.orderId}`);
      if (!row) continue;
      row.refundIds.push(id);
      replacedOf.set(row, [...(replacedOf.get(row) ?? []), b]);
      row.owed += Math.max(0, b.owed - b.byDisputes);
      row.checked &&= b.checked;
    } else if (b.status !== 'voided' && (b.atMost > 0 || b.settled)) account.refunds.push({ id, amount: b.owed, currency: b.currency, chargeId: b.chargeId, ...(b.checked ? { credited: b.credited } : {}), ...(b.unclear ? { unclear: b.atMost } : {}), ...(b.otherHalf ? { otherHalf: b.otherHalf } : {}) });
    else if (b.status === 'voided' && b.owed > 0) {
      const named = known.get(id) ?? replacedBy(b.reason);
      if (named) account.dropped.push({ id, incidentKey: named, orderId: b.orderId, chargeId: b.chargeId, amount: b.owed, currency: b.currency });
    }
  }
  // Nothing says which refunds it replaced: what is owed cannot be checked, so a person decides.
  for (const row of rowOf.values()) if (row.refundIds.length === 0) Object.assign(row, { owed: row.amount, checked: false });
  const partOn = (chargeId: string, replaced: readonly RefundBalance[]): RowPart => ({
    chargeId,
    owed: replaced.reduce((sum, b) => sum + Math.max(0, b.owed - b.byDisputes), 0),
    ...(replaced.some((b) => b.unclear) ? { unclear: Math.max(0, atMostOn(replaced) - replaced.reduce((sum, b) => sum + b.byDisputes, 0)) } : {}),
  });
  for (const [row, replaced] of replacedOf) {
    const parts = [...new Set(replaced.map((b) => b.chargeId))].map((chargeId) => partOn(chargeId, replaced.filter((b) => b.chargeId === chargeId)));
    if (parts.length === 1) row.chargeId = parts[0]!.chargeId;
    else row.parts = parts;
    if (parts.some((p) => p.unclear !== undefined)) row.unclear = parts.reduce((sum, p) => sum + (p.unclear ?? p.owed), 0);
    const half = replaced.flatMap((b) => b.otherHalf ?? []);
    if (half.length > 0) row.otherHalf = half.includes(true) ? true : 'owed';
  }
  for (const [orderId, refunds] of onCharges) out.get(orderId)!.balances = chargeBalances(refunds);
  return out;
}

/** A refund on its charge, with the items that stand for it there and what it was queued for. `items` is empty for a refund nobody owes. */
interface OnBalance {
  b: RefundBalance;
  items: string[];
  queuedFor: number;
}

/** The balance of each charge these refunds are on, each on its own, whatever one queued refund pays back. */
function chargeBalances(refunds: readonly OnBalance[]): ChargeBalance[] {
  const owed = refunds.filter(({ items }) => items.length > 0);
  const keyOf = ({ b }: OnBalance) => `${b.chargeId}\u0000${b.currency}`;
  const several = (item: string) => new Set(owed.filter((r) => r.items.includes(item)).map(keyOf)).size > 1;
  return [...new Set(owed.map(keyOf))].map((key) => {
    const on = owed.filter((r) => keyOf(r) === key);
    const { chargeId, currency, credited, chargeAmount, half, twins } = on[0]!.b;
    // What the processor returned there, less the part that went to refunds that are not counted here.
    const others = refunds.filter((r) => r.b.chargeId === chargeId && !on.includes(r)).reduce((sum, { b }) => sum + b.share, 0);
    const recorded = on.reduce((sum, { b }) => sum + b.amount, 0);
    const agreed = Math.min(recorded, Math.max(0, (chargeAmount ?? Infinity) - others));
    const items = new Set(on.flatMap((r) => r.items));
    const queuedFor = new Map([...items].filter(several).map((item) => [item, on.filter((r) => r.items.includes(item)).reduce((sum, r) => sum + r.queuedFor, 0)]));
    return {
      chargeId, currency, agreed, credited: Math.max(0, Math.min(agreed, credited - others)), items,
      ...(recorded > agreed ? { over: recorded - agreed } : {}), ...(queuedFor.size > 0 ? { queuedFor } : {}), ...(half ? { otherHalf: half } : {}), ...(twins ? { twins } : {}),
    };
  });
}

/**
 * Record what is about to be settled, before anything is cancelled for it. Repeating it changes nothing. `untold` is
 * what is still to be told about the cancelling, as on a queued refund: it is kept with the last item to be cancelled,
 * and counts only once that one is.
 */
export async function recordSettlements(orderId: string, settlements: readonly Settlement[], untold?: { item: string; text: string }): Promise<void> {
  const now = toSqlTime(new Date().toISOString());
  // In one statement with the settlement, so one is never there without its charges.
  const written = settlements.flatMap((s) => [
    s,
    ...(s.on ?? []).map((o): Settlement => ({ ...s, item: partItem(o.chargeId, s.item), amount: o.amount })),
    ...(s.remaining === undefined ? [] : [{ ...s, item: 'limit:' + s.item, amount: s.remaining }]),
  ]);
  if (written.length > 0) {
    await execSql(
      `INSERT IGNORE INTO dispute_settlements (dispute_id, item, order_id, amount, currency, settled_at, untold) VALUES ${written.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
      ...written.flatMap((s) => [s.by ?? '', s.item, orderId, s.amount, s.currency, now, s.item === untold?.item ? untold.text : null]),
    );
  }
  // Settled by an earlier run that stopped before cancelling: what that one was to tell stays.
  if (untold && !settlements.some((s) => s.item === untold.item)) {
    await execSql('UPDATE dispute_settlements SET untold = ? WHERE order_id = ? AND item = ? AND untold IS NULL', untold.text, orderId, untold.item);
  }
}

/**
 * A change to a queued refund can carry what is still to be told about it: its audit entry and its notes, as
 * text. It is stored in the same statement, so there is never a change without it, and cleared when that is done.
 * Left out, what is stored stays; null clears it.
 */
const telling = (untold: string | null | undefined): [string, (string | null)[]] => (untold === undefined ? ['', []] : [', untold = ?', [untold]]);

/** A change that is made, with what is still to be told about it. `item` is set when that is kept with a settlement. */
export interface UntoldChange {
  incidentKey: string;
  orderId: string;
  untold: string;
  item?: string;
}

const settlementChange = (r: DbRow): UntoldChange => {
  const untold = String(r.untold);
  const { detail } = JSON.parse(untold) as { detail: { incidentKey: string } };
  return { incidentKey: detail.incidentKey, orderId: String(r.order_id), untold, item: String(r.item) };
};

export async function untoldChanges(): Promise<UntoldChange[]> {
  const [queue, settled] = await Promise.all([
    query('SELECT incident_key, order_id, untold FROM refund_queue WHERE untold IS NOT NULL ORDER BY incident_key, order_id'),
    query(
      `SELECT DISTINCT s.order_id, s.item, s.untold FROM dispute_settlements s WHERE s.untold IS NOT NULL AND (
         EXISTS (SELECT 1 FROM refunds r WHERE r.order_id = s.order_id AND CONCAT('refund:', r.id) = s.item AND r.status = 'voided' AND r.decline_reason NOT LIKE CONCAT(?, '%'))
         OR EXISTS (SELECT 1 FROM refund_queue q WHERE q.order_id = s.order_id AND CONCAT('queue:', q.incident_key, ':', q.order_id) = s.item AND q.status = 'cancelled'))
       ORDER BY s.order_id, s.item`,
      VOID_REASON.replaced,
    ),
  ]);
  return [...queue.map((r) => ({ incidentKey: String(r.incident_key), orderId: String(r.order_id), untold: String(r.untold) })), ...settled.map(settlementChange)];
}

/** What is to be told once this settled item is cancelled, as the run that settled it wrote it. */
export async function untoldSettlement(orderId: string, item: string): Promise<UntoldChange | null> {
  const [row] = await query('SELECT order_id, item, untold FROM dispute_settlements WHERE order_id = ? AND item = ? AND untold IS NOT NULL', orderId, item);
  return row ? settlementChange(row) : null;
}

export async function clearUntold({ incidentKey, orderId, item }: UntoldChange): Promise<void> {
  if (item === undefined) await execSql('UPDATE refund_queue SET untold = NULL WHERE incident_key = ? AND order_id = ?', incidentKey, orderId);
  else await execSql('UPDATE dispute_settlements SET untold = NULL WHERE order_id = ? AND item = ?', orderId, item);
}

/** Take one refund out of the queue, payable or on hold, after cancelling what it replaced: nothing points to that once it is gone. */
export async function cancelQueueRow(incidentKey: string, orderId: string, untold?: string): Promise<boolean> {
  await cancelReplaced(await unfinishedReplacements([orderId]));
  const [set, text] = telling(untold);
  return affected(await execSql(`UPDATE refund_queue SET status = 'cancelled'${set} WHERE incident_key = ? AND order_id = ? AND status IN ('queued', 'held')`, ...text, incidentKey, orderId)) > 0;
}

/**
 * Put one held refund back in the queue for this amount, unless the order has a dispute other than the ones
 * decided on. False when it was no longer on hold, or such a dispute exists. What it replaced is cancelled
 * first, so the two are never payable together, and the disputes decided on are written down, so a late
 * delivery of one does not put the refund back on hold. `elsewhere`: those that returned money on another order's charge.
 */
export async function releaseQueueRow(incidentKey: string, orderId: string, amount: number, currency: string, decided: readonly string[], untold: string, elsewhere: readonly string[] = []): Promise<boolean> {
  await cancelReplaced(await unfinishedReplacements([orderId]));
  const weighed = (by: string, item: string): Settlement => ({ by, item, amount: 0, currency });
  await recordSettlements(orderId, [...decided.map((by) => weighed(by, releaseItem(incidentKey, orderId))), ...elsewhere.map((by) => weighed(by, knownReturnItem(incidentKey, orderId)))]);
  const res = await execSql(
    `UPDATE refund_queue SET amount = ?, status = 'queued', untold = ? WHERE incident_key = ? AND order_id = ? AND status = 'held'
     AND NOT EXISTS (SELECT 1 FROM disputes d WHERE (d.order_id = ? OR d.charge_order_id = ?)${decided.length > 0 ? ` AND d.external_id NOT IN (${placeholders(decided.length)})` : ''})`,
    amount, untold, incidentKey, orderId, orderId, orderId, ...decided,
  );
  return affected(res) > 0;
}

/** Lower a queued refund to the most that can still be owed. */
export async function setQueuedAmount(incidentKey: string, orderId: string, amount: number, untold: string): Promise<boolean> {
  return affected(await execSql("UPDATE refund_queue SET amount = ?, untold = ? WHERE incident_key = ? AND order_id = ? AND status = 'queued' AND amount > ?", amount, untold, incidentKey, orderId, amount)) > 0;
}

/** The incident this order's proactive refund is queued for, if one is queued. Read only. */
export async function queuedRefundIncident(orderId: string): Promise<string | null> {
  const [row] = await query("SELECT incident_key FROM refund_queue WHERE order_id = ? AND status = 'queued'", orderId);
  return row ? String(row.incident_key) : null;
}

/**
 * Hold this order's queued proactive refund, if it has one: its customer has disputed, and paying it as well
 * as losing or accepting the dispute would pay twice. `closedDispute` names a dispute that has ended: a refund
 * released after weighing it stays released. Returns the incident it was queued for, and whether this call is
 * what put it on hold.
 */
export async function holdQueuedRefund(orderId: string, closedDispute: string | null = null): Promise<{ incidentKey: string; newly: boolean } | null> {
  const rows = await query("SELECT incident_key, status FROM refund_queue WHERE order_id = ? AND status IN ('queued', 'held')", orderId);
  // Read after the queue: a release writes this down first, so one seen as released is always found here.
  const weighed = closedDispute === null ? [] : await query('SELECT item FROM dispute_settlements WHERE dispute_id = ? AND order_id = ?', closedDispute, orderId);
  const toHold = rows.filter((r) => r.status === 'queued' && !weighed.some((w) => w.item === releaseItem(String(r.incident_key), orderId)));
  for (const r of toHold) await holdQueueRow(String(r.incident_key), orderId);
  const of = toHold[0] ?? rows.find((r) => r.status === 'held');
  return of ? { incidentKey: String(of.incident_key), newly: toHold.length > 0 } : null;
}

/** A name for one caller of claimAction, so it can only ever give up its own claim. */
export const newOwner = () => Math.random().toString(36).slice(2, 10);

/**
 * Claim an action atomically for this owner. A claim older than staleMs belongs to a call that crashed or
 * timed out and may be taken over; otherwise only one caller wins. The owner lets a caller give up exactly
 * the claim it made, even when the answer to the claim was lost.
 */
export async function claimAction(claimKey: string, staleMs: number, owner: string): Promise<boolean> {
  const now = new Date();
  const inserted = (await execSql('INSERT IGNORE INTO action_claims (claim_key, claimed_at, owner) VALUES (?, ?, ?)', claimKey, toSqlTime(now.toISOString()), owner)) as unknown as { rows?: { affectedRows?: number } };
  if ((inserted.rows?.affectedRows ?? 0) > 0) return true;
  const cutoff = toSqlTime(new Date(now.getTime() - staleMs).toISOString());
  const taken = (await execSql('UPDATE action_claims SET claimed_at = ?, owner = ? WHERE claim_key = ? AND claimed_at < ?', toSqlTime(now.toISOString()), owner, claimKey, cutoff)) as unknown as { rows?: { affectedRows?: number } };
  return (taken.rows?.affectedRows ?? 0) > 0;
}

/** Give up a claim, only if this owner still holds it: a call that was taken over must not free its successor's. */
export async function releaseAction(claimKey: string, owner: string): Promise<void> {
  await execSql('DELETE FROM action_claims WHERE claim_key = ? AND owner = ?', claimKey, owner);
}

/** Give back every claim whose key starts with this prefix, such as all the test dispute reservations. */
export async function releaseActionsWithPrefix(prefix: string): Promise<void> {
  await execSql('DELETE FROM action_claims WHERE LEFT(claim_key, ?) = ?', prefix.length, prefix);
}

/**
 * An order for the setup page's test dispute: one an incident stopped a refund on, whose customer has not
 * disputed yet. A dispute on it is what the incidents page predicts, so the judge sees it land in the
 * cluster with Accept as the recommendation.
 */
export async function testDisputeCandidate(skip: readonly string[] = []): Promise<{ orderId: string; customerId: string; purchasedAt: string; chargeId: string; amount: number; currency: string } | null> {
  const [row] = await query(
    `SELECT o.id AS order_id, o.customer_id, o.purchased_at, c.id AS charge_id, c.amount, c.currency
     FROM incident_impacts i
     JOIN refunds r ON r.id = i.refund_id
     JOIN orders o ON o.id = r.order_id
     JOIN charges c ON c.id = r.charge_id
     WHERE r.status <> 'declined' AND c.amount_refunded < r.amount
       AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.order_id = o.id OR d.charge_order_id = o.id)
       ${skip.length > 0 ? `AND o.id NOT IN (${placeholders(skip.length)})` : ''}
     ORDER BY o.id
     LIMIT 1`,
    ...skip,
  );
  if (!row) return null;
  return {
    orderId: String(row.order_id),
    customerId: String(row.customer_id),
    purchasedAt: fromSqlTime(row.purchased_at) ?? new Date().toISOString(),
    chargeId: String(row.charge_id),
    amount: Number(row.amount),
    currency: String(row.currency),
  };
}

/** Record which stuck refunds this incident's queued refunds replace. One already replaced stays as it is. */
async function linkReplaced(incidentKey: string, links: readonly { refundId: string; orderId: string; credited: number | null }[]): Promise<void> {
  for (const batch of chunks(links, INSERT_BATCH)) {
    await execSql(
      `INSERT IGNORE INTO queue_replaces (refund_id, incident_key, order_id, credited) VALUES ${batch.map(() => '(?, ?, ?, ?)').join(', ')}`,
      ...batch.flatMap((l) => [l.refundId, incidentKey, l.orderId, l.credited]),
    );
  }
}

/**
 * Write down what the processor had paid of each of these refunds when it was queued (core/account creditItem). Before
 * the link, so a link always has one: one whose link was never made counts for nothing and is cleared first.
 */
async function recordShares(balances: readonly (readonly [string, RefundBalance])[]): Promise<void> {
  await execSql(`DELETE FROM dispute_settlements WHERE dispute_id = '${BY_PROCESSOR}' AND item LIKE 'credit:%' AND NOT EXISTS (SELECT 1 FROM queue_replaces m WHERE CONCAT('credit:', m.refund_id) = dispute_settlements.item)`);
  const now = toSqlTime(new Date().toISOString());
  for (const batch of chunks(balances, INSERT_BATCH)) {
    await execSql(
      `INSERT IGNORE INTO dispute_settlements (dispute_id, item, order_id, amount, currency, settled_at) VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`,
      ...batch.flatMap(([id, b]) => [BY_PROCESSOR, creditItem(id), b.orderId, b.share, b.currency, now]),
    );
  }
}

/** This incident's queued refund for an order, whatever became of it. */
export interface QueuedRefund {
  amount: number;
  currency: string;
  /** It was queued and nobody decided on it since, so it is still paid as part of this incident's queue. */
  undecided: boolean;
  /**
   * More can still be added to it. Not on hold, released or cancelled, when it was decided on as it stood, nor once
   * the processor refunded anything on its charges: it may have been paid, so nobody would pay it again.
   */
  open: boolean;
}

/** Each incident's queued refunds by order. The page and the queue run both ask this which of them can be raised. */
export async function queuedRefundsAll(incidentKeys: readonly string[]): Promise<Map<string, Map<string, QueuedRefund>>> {
  const rows = (await mapPool(chunks([...new Set(incidentKeys)], ID_BATCH), 4, (batch) => query(
    `SELECT q.incident_key, q.order_id, q.amount, q.currency, q.status, s.item AS released,
       EXISTS (SELECT 1 FROM queue_replaces m JOIN refunds r ON r.id = m.refund_id JOIN charges c ON c.id = r.charge_id
         WHERE m.incident_key = q.incident_key AND m.order_id = q.order_id AND c.amount_refunded > m.credited) AS credited_since
     FROM refund_queue q
     LEFT JOIN dispute_settlements s ON s.order_id = q.order_id AND s.item = CONCAT('released:', q.incident_key, ':', q.order_id)
     WHERE q.incident_key IN (${placeholders(batch.length)})`,
    ...batch,
  ))).flat();
  const out = new Map<string, Map<string, QueuedRefund>>(incidentKeys.map((key) => [key, new Map()]));
  for (const r of rows) {
    const undecided = r.status === 'queued' && r.released == null;
    out.get(String(r.incident_key))!.set(String(r.order_id), { amount: Number(r.amount), currency: String(r.currency), undecided, open: undecided && Number(r.credited_since) === 0 });
  }
  return out;
}

/** Whether a refund in this currency can still be added to the order's queued one. */
export const canJoin = (row: QueuedRefund, currency: string): boolean => row.open && row.currency === currency;

/**
 * An earlier run may have queued some of these and stopped, and more have become owed on the order since. Raise its
 * refund to the amount confirmed now, and leave out the orders whose refund cannot be raised. Their new refunds stay
 * owed, and the page lists them. Raised before anything is linked to it or cancelled: stopping here leaves a refund
 * that is lowered to what it replaced.
 */
async function joinQueued<T extends { orderId: string; amount: number; currency: string }>(incidentKey: string, orders: readonly T[]): Promise<{ joined: T[]; raised: number }> {
  const queued = (await queuedRefundsAll([incidentKey])).get(incidentKey)!;
  const out: T[] = [];
  let raised = 0;
  for (const o of orders) {
    const row = queued.get(o.orderId);
    if (row) {
      if (!canJoin(row, o.currency)) continue;
      const raise = () => execSql("UPDATE refund_queue SET amount = ? WHERE incident_key = ? AND order_id = ? AND status = 'queued' AND amount < ?", o.amount, incidentKey, o.orderId, o.amount);
      if (row.amount < o.amount) {
        if (affected(await raise()) === 0) continue;
        raised += 1;
      }
    }
    out.push(o);
  }
  return { joined: out, raised };
}

/** The tracking work items of the proactive refunds queued for an order, whatever became of those refunds. */
export async function refundListsNaming(orderId: string): Promise<Set<string>> {
  const rows = await query('SELECT DISTINCT tracking_key FROM refund_queue WHERE order_id = ? AND tracking_key IS NOT NULL', orderId);
  return new Set(rows.map((r) => String(r.tracking_key)));
}

/**
 * Queue one refund per order and record which stuck refunds each replaces. The link is written first: a run
 * that stops in between leaves a link to no queued refund, which counts for nothing and is cleared here. Returns
 * how many refunds it added, and how many an earlier run had queued that it raised to the confirmed amount.
 * One whose order has a dispute by now is written as held, with what `untoldFor` says is still to be told about it: a
 * run may stop before holdDisputedRefunds, and intake may have looked for refunds to hold before this one was there.
 */
export async function queueProactiveRefunds(
  incidentKey: string,
  orders: readonly { orderId: string; customer: string; amount: number; currency: string; refundIds?: readonly string[] }[],
  queuedBy: string,
  trackingKey: string | null,
  disputesOn?: DisputesOn,
  untoldFor: (orderId: string, issueKeys: string[]) => string | null = () => null,
): Promise<{ added: number; raised: number }> {
  await execSql('DELETE FROM queue_replaces WHERE NOT EXISTS (SELECT 1 FROM refund_queue q WHERE q.incident_key = queue_replaces.incident_key AND q.order_id = queue_replaces.order_id)');
  // What the processor has refunded on the charge so far, and each refund's part of it, go with the link: the queued
  // amount rests on them, whatever becomes of these refunds later. In doubt since the orders were read: not queued.
  const balances = await refundBalances(orders.flatMap((o) => o.refundIds ?? []), disputesOn);
  const { joined, raised } = await joinQueued(incidentKey, orders.filter((o) => (o.refundIds ?? []).every((id) => balances.get(id)?.unclear !== true)));
  const linked = joined.flatMap((o) => o.refundIds ?? []).flatMap((id) => { const b = balances.get(id); return b ? [[id, b] as const] : []; });
  await recordShares(linked.filter(([, b]) => b.checked));
  await linkReplaced(incidentKey, linked.map(([refundId, b]) => ({ refundId, orderId: b.orderId, credited: b.checked ? b.credited : null })));
  // A refund another incident's queued refund already replaces is that incident's to pay.
  const mine = new Set((await query('SELECT refund_id FROM queue_replaces WHERE incident_key = ?', incidentKey)).map((r) => String(r.refund_id)));
  const queueable = joined.filter((o) => (o.refundIds ?? []).every((id) => mine.has(id)));
  const now = toSqlTime(new Date().toISOString());
  const ifDisputed = (then: string, otherwise: string) => `CASE WHEN EXISTS (SELECT 1 FROM disputes d WHERE d.order_id = ? OR d.charge_order_id = ?) THEN ${then} ELSE ${otherwise} END`;
  const values = `(?, ?, ?, ?, ?, ${ifDisputed("'held'", "'queued'")}, ?, ?, ?, ${ifDisputed('?', 'NULL')})`;
  let added = 0;
  for (const batch of chunks(queueable, INSERT_BATCH)) {
    added += affected(await execSql(
      `INSERT IGNORE INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key, untold) VALUES ${batch.map(() => values).join(', ')}`,
      ...batch.flatMap((o) => [incidentKey, o.orderId, o.customer, o.amount, o.currency, o.orderId, o.orderId, now, queuedBy, trackingKey, o.orderId, o.orderId, untoldFor(o.orderId, [])]),
    ));
  }
  return { added, raised };
}

/**
 * Stuck refunds that a queued refund replaced and that can still be paid, on these orders or anywhere. Worked
 * out from what was stored, whatever became of the queued refund or its order's disputes since.
 */
export async function unfinishedReplacements(orderIds?: readonly string[]): Promise<Unfinished[]> {
  // Normally none: only orders in the queue that still have a payable refund are looked at closely.
  const candidates = await query(
    `SELECT DISTINCT q.order_id FROM refund_queue q JOIN refunds r ON r.order_id = q.order_id AND r.currency = q.currency
     WHERE r.status IN ${OWED_STATUSES}${orderIds ? ` AND q.order_id IN (${placeholders(orderIds.length)})` : ''}`,
    ...(orderIds ?? []),
  );
  return [...(await orderAccounts(candidates.map((r) => String(r.order_id)))).values()].flatMap((a) => a.unfinished);
}

/**
 * Cancel them, so a replay of the refund worker cannot pay again. The links are written first, all of them: a
 * refund queued by an earlier version has none, and once one refund is cancelled the others would not be found.
 */
export async function cancelReplaced(unfinished: readonly Unfinished[]): Promise<string[]> {
  const cancelled: string[] = [];
  for (const incidentKey of new Set(unfinished.map((u) => u.incidentKey))) {
    const mine = unfinished.filter((u) => u.incidentKey === incidentKey);
    await linkReplaced(incidentKey, mine.map((u) => ({ refundId: u.refundId, orderId: u.orderId, credited: null })));
    const [row] = await query('SELECT tracking_key FROM refund_queue WHERE incident_key = ? AND order_id = ?', incidentKey, mine[0]!.orderId);
    cancelled.push(...(await voidRefunds(mine.map((u) => u.refundId), replacedReason(incidentKey, row?.tracking_key == null ? null : String(row.tracking_key)))));
  }
  return cancelled;
}

/** The orders with a refund in the queue, payable or on hold, for any incident. */
export const ordersInQueue = async (): Promise<string[]> => (await query("SELECT DISTINCT order_id FROM refund_queue WHERE status IN ('queued', 'held')")).map((r) => String(r.order_id));

/** The orders with a payable refund that this incident queued. */
export const queuedOrders = async (incidentKey: string): Promise<string[]> =>
  (await query("SELECT order_id FROM refund_queue WHERE status = 'queued' AND incident_key = ?", incidentKey)).map((r) => String(r.order_id));

/** Put refunds back on hold that were released a moment ago, or that should never have been payable. */
export async function holdQueueRow(incidentKey: string, orderId: string, untold?: string | null): Promise<boolean> {
  const [set, text] = telling(untold);
  return affected(await execSql(`UPDATE refund_queue SET status = 'held'${set} WHERE incident_key = ? AND order_id = ? AND status = 'queued'`, ...text, incidentKey, orderId)) > 0;
}

/**
 * The orders with a refund that was cancelled and may still be owed, whether or not a dispute is on them: cancelled as
 * replaced although the incident named in it queued none in its currency, or taken out of the queue for what the
 * processor had returned, where it shows less now than was agreed.
 */
export async function cancelledOwingOrders(): Promise<string[]> {
  const rows = await query(
    `SELECT DISTINCT r.order_id FROM refunds r WHERE r.status = 'voided' AND r.decline_reason LIKE CONCAT(?, '%')
     AND NOT EXISTS (SELECT 1 FROM refund_queue q WHERE q.order_id = r.order_id AND q.currency = r.currency AND r.decline_reason LIKE CONCAT(?, ' (', q.incident_key, ',%'))
     UNION SELECT s.order_id FROM dispute_settlements s JOIN refunds r ON r.order_id = s.order_id JOIN charges c ON c.id = r.charge_id
     WHERE s.dispute_id = '${BY_PROCESSOR}' AND s.item LIKE 'queue:%' AND r.status <> 'declined'
     GROUP BY s.order_id, c.id, c.amount, c.amount_refunded HAVING c.amount_refunded < c.amount AND c.amount_refunded < SUM(r.amount)`,
    VOID_REASON.replaced, VOID_REASON.replaced,
  );
  return rows.map((r) => String(r.order_id));
}

/**
 * Hold every queued refund for this incident whose order has a dispute, except one released after that dispute
 * was decided. Run straight after queueing: a dispute can arrive between reading who is affected and writing
 * the queue, when intake finds no row to hold (F-05). Intake records the dispute before it looks, so one of the
 * two always sees the other. `untoldFor` gives what is still to be told about each, stored with the hold; a dispute
 * intake is still creating the work item for is left out, as intake will find its refund on hold. One that was
 * written as held already (queueProactiveRefunds) gets the same, now with the work items to tell.
 */
export async function holdDisputedRefunds(incidentKey: string, untoldFor: (orderId: string, issueKeys: string[]) => string): Promise<{ incidentKey: string; orderId: string; untold: string }[]> {
  const rows = await query(
    `SELECT q.order_id, q.status, d.issue_key FROM refund_queue q
     JOIN disputes d ON d.order_id = q.order_id OR d.charge_order_id = q.order_id
     LEFT JOIN dispute_settlements s ON s.dispute_id = d.external_id AND s.item = CONCAT('released:', q.incident_key, ':', q.order_id)
     WHERE q.incident_key = ? AND (q.status = 'queued' OR (q.status = 'held' AND q.untold IS NOT NULL)) AND s.item IS NULL`,
    incidentKey,
  );
  const held: { incidentKey: string; orderId: string; untold: string }[] = [];
  for (const orderId of new Set(rows.map((r) => String(r.order_id)))) {
    const issueKeys = rows.filter((r) => r.order_id === orderId && r.issue_key != null && pendingAge(String(r.issue_key)) === null).map((r) => String(r.issue_key));
    const untold = untoldFor(orderId, [...new Set(issueKeys)]);
    if (rows.some((r) => r.order_id === orderId && r.status === 'held')) await execSql("UPDATE refund_queue SET untold = ? WHERE incident_key = ? AND order_id = ? AND status = 'held'", untold, incidentKey, orderId);
    else if (!(await holdQueueRow(incidentKey, orderId, untold))) continue;
    held.push({ incidentKey, orderId, untold });
  }
  return held;
}

/** How many of each incident's proactive refunds are payable now, and how many are on hold. */
export async function queuedRefundCountsAll(incidentKeys: readonly string[]): Promise<Map<string, { queued: number; held: number }>> {
  const out = new Map(incidentKeys.map((key) => [key, { queued: 0, held: 0 }]));
  await mapPool(chunks([...out.keys()], ID_BATCH), 4, async (batch) => {
    for (const r of await query(`SELECT incident_key, status, COUNT(*) AS n FROM refund_queue WHERE incident_key IN (${placeholders(batch.length)}) GROUP BY incident_key, status`, ...batch)) {
      if (r.status === 'queued' || r.status === 'held') out.get(String(r.incident_key))![r.status] = Number(r.n);
    }
  });
  return out;
}

/** The same for one incident. */
export const queuedRefundCounts = async (incidentKey: string) => (await queuedRefundCountsAll([incidentKey])).get(incidentKey)!;

const affected = (res: unknown) => (res as { rows?: { affectedRows?: number } }).rows?.affectedRows ?? 0;
