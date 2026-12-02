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
import type { ChargeRow, OrderRow, OutcomeRow, PriorOrder, ProductRow, RefundRow } from '../core/sources/types';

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
 * Every charge on the order, plus the customer's other charges of the disputed amount within 7 days of
 * the disputed charge (falling back to the purchase time), so duplicates can be recognised.
 */
export async function getChargesFor(order: OrderRow, disputedAmount: number, anchorIso: string): Promise<ChargeRow[]> {
  const anchor = toSqlTime(anchorIso);
  const rows = await query(
    `SELECT ${CHARGES.columns.join(', ')} FROM charges
     WHERE order_id = ?
        OR (customer_id = ? AND amount = ? AND charged_at BETWEEN DATE_SUB(?, INTERVAL 7 DAY) AND DATE_ADD(?, INTERVAL 7 DAY))
     ORDER BY charged_at, id`,
    order.id, order.customerId, disputedAmount, anchor, anchor,
  );
  return rows.map((r) => CHARGES.fromDb(r));
}

export async function getRefundsFor(orderId: string): Promise<(RefundRow & { ticketKey: string | null })[]> {
  const rows = await query(`SELECT ${REFUNDS.columns.join(', ')} FROM refunds WHERE order_id = ? ORDER BY id`, orderId);
  return rows.map((r) => REFUNDS.fromDb(r));
}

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
    const hits = await query(`SELECT order_id FROM disputes WHERE order_id IN (${batch.map(() => '?').join(', ')})`, ...batch);
    for (const h of hits) disputedOrderIds.add(String(h.order_id));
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
 * Claim a dispute id for intake. Returns true only for the first caller: INSERT IGNORE on the primary
 * key is atomic, so two simultaneous deliveries cannot both create a work item (review A4).
 */
export async function claimDispute(row: { externalId: string; orderId: string | null; customerId: string | null; receivedAt: string }): Promise<boolean> {
  // The issue key starts as a dated "pending" marker, so a claim abandoned by a crash can be taken over.
  const { query: text, params } = insertStatement(DISPUTES, [{ ...row, issueKey: pendingMarker() }]);
  const res = (await execSql(text, ...params)) as unknown as { rows?: { affectedRows?: number } };
  return (res.rows?.affectedRows ?? 0) > 0;
}

export async function getDisputeClaim(externalId: string): Promise<{ issueKey: string | null } | null> {
  const [row] = await query('SELECT issue_key FROM disputes WHERE external_id = ?', externalId);
  return row ? { issueKey: row.issue_key == null ? null : String(row.issue_key) } : null;
}

export async function setDisputeIssue(externalId: string, issueKey: string | null): Promise<void> {
  await execSql('UPDATE disputes SET issue_key = ? WHERE external_id = ?', issueKey, externalId);
}

export const pendingMarker = (at = Date.now()) => `pending:${at}`;

/** Age in milliseconds of a pending claim, or null if the claim names a real work item. */
export function pendingAge(issueKey: string | null, now = Date.now()): number | null {
  const m = /^pending:(\d+)$/.exec(issueKey ?? '');
  return m ? now - Number(m[1]) : null;
}

/** Give up a claim that never got a work item, so a retry can take it. */
export async function releaseDisputeClaim(externalId: string): Promise<void> {
  await execSql("DELETE FROM disputes WHERE external_id = ? AND issue_key LIKE 'pending:%'", externalId);
}

/** Orders this customer has disputed, from the app's own ledger (never from editable issue properties). */
export async function getDisputedOrders(customerId: string): Promise<Set<string>> {
  const rows = await query("SELECT order_id FROM disputes WHERE customer_id = ? AND order_id IS NOT NULL", customerId);
  return new Set(rows.map((r) => String(r.order_id)));
}

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(', ');
const ID_BATCH = 200;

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

/** Ledger dispute ids that start with a prefix, such as the setup page's test disputes. */
export async function ledgerIdsWithPrefix(prefix: string): Promise<string[]> {
  // An exact prefix comparison: LIKE escapes depend on the SQL mode, and "_" is a LIKE wildcard.
  const rows = await query(`SELECT external_id FROM disputes WHERE LEFT(external_id, ?) = ?`, prefix.length, prefix);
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
  for (const table of ['incident_impacts', 'refunds', 'charges', 'orders', 'products', 'customers', 'outcomes']) {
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
 * Orders an incident affected whose refund is still owed: the impact record names the refund, the processor
 * has not refunded the charge (its view, not the refund service's), and the refund is either still pending
 * or was cancelled because a proactive refund for this incident replaced it (those customers are still
 * owed, through the queue).
 */
export async function affectedOrdersFor(incidentKey: string): Promise<{ orderId: string; customer: string; amount: number; currency: string; refundIds: string[] }[]> {
  const rows = await query(
    `SELECT r.id AS refund_id, r.order_id, o.customer_id, r.amount, r.currency
     FROM incident_impacts i
     JOIN refunds r ON r.id = i.refund_id
     JOIN orders o ON o.id = r.order_id
     JOIN charges c ON c.id = r.charge_id
     WHERE i.incident_key = ? AND r.status <> 'declined' AND c.amount_refunded < r.amount
       AND (r.status <> 'voided' OR EXISTS (SELECT 1 FROM refund_queue q WHERE q.order_id = r.order_id AND q.incident_key = i.incident_key))
     ORDER BY r.order_id`,
    incidentKey,
  );
  // One entry per order and currency, so the page's totals, the tracking item and the queue (one row per
  // order) all agree when an order has more than one stuck refund (review round 2).
  const byOrder = new Map<string, { orderId: string; customer: string; amount: number; currency: string; refundIds: string[] }>();
  for (const r of rows) {
    const key = `${String(r.order_id)}\u0000${String(r.currency)}`;
    const o = byOrder.get(key) ?? { orderId: String(r.order_id), customer: String(r.customer_id), amount: 0, currency: String(r.currency), refundIds: [] };
    o.amount += Number(r.amount);
    o.refundIds.push(String(r.refund_id));
    byOrder.set(key, o);
  }
  return [...byOrder.values()];
}

const OWED_STATUSES = "('requested', 'approved', 'initiated', 'completed')";

async function refundIdsWhere(refundIds: readonly string[], condition: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < refundIds.length; i += ID_BATCH) {
    const batch = refundIds.slice(i, i + ID_BATCH);
    if (batch.length === 0) continue;
    const rows = await query(`SELECT r.id FROM refunds r JOIN charges c ON c.id = r.charge_id WHERE r.id IN (${placeholders(batch.length)}) AND ${condition}`, ...batch);
    for (const r of rows) out.add(String(r.id));
  }
  return out;
}

/** Of these refunds, the ones still owed: not cancelled, and the processor has not refunded the charge. */
export const owedRefundIds = (refundIds: readonly string[]) => refundIdsWhere(refundIds, `r.status IN ${OWED_STATUSES} AND c.amount_refunded < r.amount`);

/** Of these refunds, the ones the processor shows as refunded: the money reached the card. */
export const settledRefundIds = (refundIds: readonly string[]) => refundIdsWhere(refundIds, 'c.amount_refunded >= r.amount');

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

/** Take these orders out of the proactive refund queue: their dispute was accepted, which returns the money. */
export async function cancelQueuedRefunds(orderIds: readonly string[]): Promise<void> {
  for (let i = 0; i < orderIds.length; i += ID_BATCH) {
    const batch = orderIds.slice(i, i + ID_BATCH);
    if (batch.length === 0) continue;
    await execSql(`UPDATE refund_queue SET status = 'cancelled' WHERE order_id IN (${placeholders(batch.length)}) AND status = 'queued'`, ...batch);
  }
}

/**
 * Hold a queued proactive refund when its customer disputes after all: paying it and losing or accepting
 * the dispute would pay twice. Returns true when a queued refund was held.
 */
/** The incident this order's proactive refund is queued for, if one is queued. Read only. */
export async function queuedRefundIncident(orderId: string): Promise<string | null> {
  const [row] = await query("SELECT incident_key FROM refund_queue WHERE order_id = ? AND status = 'queued'", orderId);
  return row ? String(row.incident_key) : null;
}

/** Hold this order's queued proactive refund, if it has one. Returns the incident it was queued for. */
export async function holdQueuedRefund(orderId: string): Promise<{ incidentKey: string } | null> {
  const held = await query("SELECT incident_key FROM refund_queue WHERE order_id = ? AND status = 'queued'", orderId);
  if (held.length === 0) return null;
  await execSql("UPDATE refund_queue SET status = 'held' WHERE order_id = ? AND status = 'queued'", orderId);
  return { incidentKey: String(held[0]!.incident_key) };
}

/**
 * Claim an action atomically. A claim older than staleMs belongs to a call that crashed or timed out and
 * may be taken over; otherwise only one caller wins.
 */
export async function claimAction(claimKey: string, staleMs: number): Promise<boolean> {
  const now = new Date();
  const inserted = (await execSql('INSERT IGNORE INTO action_claims (claim_key, claimed_at) VALUES (?, ?)', claimKey, toSqlTime(now.toISOString()))) as unknown as { rows?: { affectedRows?: number } };
  if ((inserted.rows?.affectedRows ?? 0) > 0) return true;
  const cutoff = toSqlTime(new Date(now.getTime() - staleMs).toISOString());
  const taken = (await execSql('UPDATE action_claims SET claimed_at = ? WHERE claim_key = ? AND claimed_at < ?', toSqlTime(now.toISOString()), claimKey, cutoff)) as unknown as { rows?: { affectedRows?: number } };
  return (taken.rows?.affectedRows ?? 0) > 0;
}

export async function releaseAction(claimKey: string): Promise<void> {
  await execSql('DELETE FROM action_claims WHERE claim_key = ?', claimKey);
}

/**
 * An order for the setup page's test dispute: one an incident stopped a refund on, whose customer has not
 * disputed yet. A dispute on it is what the incidents page predicts, so the judge sees it land in the
 * cluster with Accept as the recommendation.
 */
export async function testDisputeCandidate(): Promise<{ orderId: string; customerId: string; purchasedAt: string; chargeId: string; amount: number; currency: string } | null> {
  const [row] = await query(
    `SELECT o.id AS order_id, o.customer_id, o.purchased_at, c.id AS charge_id, c.amount, c.currency
     FROM incident_impacts i
     JOIN refunds r ON r.id = i.refund_id
     JOIN orders o ON o.id = r.order_id
     JOIN charges c ON c.id = r.charge_id
     WHERE r.status <> 'declined' AND c.amount_refunded < r.amount
       AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.order_id = o.id)
     ORDER BY o.id
     LIMIT 1`,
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

/** Orders with a dispute in the ledger, whatever cluster, if any, it is in. */
export async function disputedOrderIds(): Promise<Set<string>> {
  const rows = await query('SELECT DISTINCT order_id FROM disputes WHERE order_id IS NOT NULL');
  return new Set(rows.map((r) => String(r.order_id)));
}

export async function queueProactiveRefunds(
  incidentKey: string,
  orders: readonly { orderId: string; customer: string; amount: number; currency: string }[],
  queuedBy: string,
  trackingKey: string | null,
): Promise<void> {
  const now = toSqlTime(new Date().toISOString());
  for (let i = 0; i < orders.length; i += INSERT_BATCH) {
    const batch = orders.slice(i, i + INSERT_BATCH);
    await execSql(
      `INSERT IGNORE INTO refund_queue (incident_key, order_id, customer_id, amount, currency, status, queued_at, queued_by, tracking_key) VALUES ${batch.map(() => "(?, ?, ?, ?, ?, 'queued', ?, ?, ?)").join(', ')}`,
      ...batch.flatMap((o) => [incidentKey, o.orderId, o.customer, o.amount, o.currency, now, queuedBy, trackingKey]),
    );
  }
}

export async function queuedRefundCount(incidentKey: string): Promise<number> {
  const [row] = await query('SELECT COUNT(*) AS n FROM refund_queue WHERE incident_key = ?', incidentKey);
  return Number(row?.n ?? 0);
}
