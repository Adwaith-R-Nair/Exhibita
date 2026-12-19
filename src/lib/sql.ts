// Forge SQL schema and migrations (D-03). Migrations are append-only: never edit one that has shipped, except to
// make it repeatable with the same result, which a site that has already recorded it never notices. Each must be
// safe to repeat: the change and its checkpoint are two requests, and a stop between them must not block every later run.

import { kvs } from '@forge/kvs';
import { migrationRunner, sql } from '@forge/sql';
import { isSchemaBehindError, SETUP_UNFINISHED_MESSAGE, withSchema } from '../core/schema-retry';

export const MIGRATIONS: ReadonlyArray<readonly [name: string, ddl: string]> = [
  [
    'v001_create_audit_log',
    `CREATE TABLE IF NOT EXISTS audit_log (
       id BIGINT AUTO_INCREMENT PRIMARY KEY,
       at DATETIME(3) NOT NULL,
       actor VARCHAR(128) NOT NULL,
       action VARCHAR(64) NOT NULL,
       issue_key VARCHAR(32) NULL,
       detail JSON NULL,
       INDEX idx_audit_issue (issue_key)
     )`,
  ],
  // The merchant's payment and fulfilment records (D-03). Columns match src/core/sources/codec.ts.
  [
    'v002_create_customers',
    `CREATE TABLE IF NOT EXISTS customers (
       id VARCHAR(32) PRIMARY KEY,
       name VARCHAR(128) NOT NULL,
       email VARCHAR(160) NOT NULL,
       created_at DATETIME(3) NOT NULL
     )`,
  ],
  [
    'v003_create_products',
    `CREATE TABLE IF NOT EXISTS products (
       sku VARCHAR(32) PRIMARY KEY,
       name VARCHAR(128) NOT NULL,
       description TEXT NOT NULL,
       kind VARCHAR(16) NOT NULL
     )`,
  ],
  [
    'v004_create_orders',
    `CREATE TABLE IF NOT EXISTS orders (
       id VARCHAR(32) PRIMARY KEY,
       customer_id VARCHAR(32) NOT NULL,
       sku VARCHAR(32) NOT NULL,
       amount BIGINT NOT NULL,
       currency CHAR(3) NOT NULL,
       purchased_at DATETIME(3) NOT NULL,
       ip VARCHAR(45) NOT NULL,
       device_id VARCHAR(64) NOT NULL,
       terms_version VARCHAR(16) NULL,
       carrier VARCHAR(64) NULL,
       tracking VARCHAR(64) NULL,
       ship_status VARCHAR(24) NULL,
       delivered_at DATETIME(3) NULL,
       address_match TINYINT NULL,
       signed_by VARCHAR(128) NULL,
       signature_name_match TINYINT NULL,
       description_matches TINYINT NULL,
       three_ds VARCHAR(16) NOT NULL,
       avs VARCHAR(16) NOT NULL,
       cvv VARCHAR(16) NOT NULL,
       subscription_cancelled_at DATETIME(3) NULL,
       INDEX idx_orders_customer (customer_id)
     )`,
  ],
  [
    'v005_create_charges',
    `CREATE TABLE IF NOT EXISTS charges (
       id VARCHAR(40) PRIMARY KEY,
       order_id VARCHAR(32) NOT NULL,
       customer_id VARCHAR(32) NOT NULL,
       amount BIGINT NOT NULL,
       currency CHAR(3) NOT NULL,
       charged_at DATETIME(3) NOT NULL,
       refunded_at DATETIME(3) NULL,
       INDEX idx_charges_order (order_id),
       INDEX idx_charges_customer (customer_id)
     )`,
  ],
  [
    'v006_create_refunds',
    `CREATE TABLE IF NOT EXISTS refunds (
       id VARCHAR(32) PRIMARY KEY,
       order_id VARCHAR(32) NOT NULL,
       charge_id VARCHAR(40) NOT NULL,
       amount BIGINT NOT NULL,
       currency CHAR(3) NOT NULL,
       status VARCHAR(16) NOT NULL,
       requested_at DATETIME(3) NOT NULL,
       approved_at DATETIME(3) NULL,
       completed_at DATETIME(3) NULL,
       decline_reason VARCHAR(255) NULL,
       ticket_key VARCHAR(32) NULL,
       INDEX idx_refunds_order (order_id)
     )`,
  ],
  [
    'v007_create_incident_impacts',
    `CREATE TABLE IF NOT EXISTS incident_impacts (
       id BIGINT AUTO_INCREMENT PRIMARY KEY,
       incident_key VARCHAR(32) NOT NULL,
       refund_id VARCHAR(32) NULL,
       charge_id VARCHAR(40) NULL,
       UNIQUE KEY uq_impact (incident_key, refund_id, charge_id),
       INDEX idx_impacts_refund (refund_id),
       INDEX idx_impacts_charge (charge_id)
     )`,
  ],
  [
    'v008_create_outcomes',
    `CREATE TABLE IF NOT EXISTS outcomes (
       dispute_id VARCHAR(40) PRIMARY KEY,
       reason_code VARCHAR(24) NOT NULL,
       amount BIGINT NOT NULL,
       currency CHAR(3) NOT NULL,
       decision VARCHAR(16) NOT NULL,
       result VARCHAR(16) NOT NULL,
       closed_at DATETIME(3) NOT NULL,
       loss_reason VARCHAR(255) NULL
     )`,
  ],
  // Review round 1: payer identity for Compelling Evidence 3.0, the processor's refunded amount for
  // reconciliation, and the app's own dispute ledger (atomic intake claim, trusted disputed orders).
  [
    'v009_orders_payer_identity',
    `ALTER TABLE orders
       ADD COLUMN IF NOT EXISTS card_fingerprint VARCHAR(64) NULL,
       ADD COLUMN IF NOT EXISTS card_network VARCHAR(16) NOT NULL DEFAULT 'unknown',
       ADD COLUMN IF NOT EXISTS account_id VARCHAR(64) NULL,
       ADD COLUMN IF NOT EXISTS ship_address_hash VARCHAR(64) NULL,
       ADD COLUMN IF NOT EXISTS fraud_reported TINYINT NOT NULL DEFAULT 0`,
  ],
  ['v010_charges_amount_refunded', 'ALTER TABLE charges ADD COLUMN IF NOT EXISTS amount_refunded BIGINT NOT NULL DEFAULT 0'],
  [
    'v011_create_disputes',
    `CREATE TABLE IF NOT EXISTS disputes (
       external_id VARCHAR(64) PRIMARY KEY,
       order_id VARCHAR(32) NULL,
       customer_id VARCHAR(32) NULL,
       issue_key VARCHAR(32) NULL,
       received_at DATETIME(3) NOT NULL,
       INDEX idx_disputes_customer (customer_id)
     )`,
  ],
  // M3: refunds queued for customers an incident affected who have not disputed. Exhibita never moves
  // money; the payments team works this queue.
  [
    'v012_create_refund_queue',
    `CREATE TABLE IF NOT EXISTS refund_queue (
       incident_key VARCHAR(32) NOT NULL,
       order_id VARCHAR(32) NOT NULL,
       customer_id VARCHAR(32) NOT NULL,
       amount BIGINT NOT NULL,
       currency CHAR(3) NOT NULL,
       status VARCHAR(16) NOT NULL,
       queued_at DATETIME(3) NOT NULL,
       queued_by VARCHAR(128) NOT NULL,
       tracking_key VARCHAR(32) NULL,
       PRIMARY KEY (incident_key, order_id)
     )`,
  ],
  // One in-flight cluster action at a time (review round 2): an atomic claim, so a double click or a
  // second admin cannot create the same tracking work item or cost bug twice.
  [
    'v013_create_action_claims',
    `CREATE TABLE IF NOT EXISTS action_claims (
       claim_key VARCHAR(96) NOT NULL PRIMARY KEY,
       claimed_at DATETIME(3) NOT NULL
     )`,
  ],
  // A dispute's own order and customer ids come from the merchant's webhook, and a UUID order id is 36
  // characters. Only these two columns hold a dispute's incoming ids, so only they widen, to the 64 the
  // dispute id column already holds; the demo's own records keep their 32. Joins across the two widths are
  // fine, and the webhook refuses anything longer (core/intake/normalize).
  [
    'v014_disputes_longer_ids',
    'ALTER TABLE disputes MODIFY COLUMN order_id VARCHAR(64) NULL, MODIFY COLUMN customer_id VARCHAR(64) NULL',
  ],
  // Who holds an action claim, so a call can give up its own claim even when the answer to making it was lost.
  ['v015_action_claims_owner', 'ALTER TABLE action_claims ADD COLUMN IF NOT EXISTS owner VARCHAR(32) NULL'],
  // What each dispute has already settled, by the processor's dispute id, so its amount is never spent twice
  // (core/account). dispute_id also holds 'processor' or 'person' when that is why a queued refund was cancelled.
  [
    'v016_create_dispute_settlements',
    `CREATE TABLE IF NOT EXISTS dispute_settlements (
       dispute_id VARCHAR(64) NOT NULL,
       item VARCHAR(128) NOT NULL,
       order_id VARCHAR(64) NOT NULL,
       amount BIGINT NOT NULL,
       currency CHAR(3) NOT NULL,
       settled_at DATETIME(3) NOT NULL,
       PRIMARY KEY (dispute_id, item),
       INDEX idx_settlements_order (order_id)
     )`,
  ],
  // Which stuck refunds each queued refund replaces. The primary key lets one refund be replaced only once,
  // whatever incidents it is recorded against.
  [
    'v017_create_queue_replaces',
    `CREATE TABLE IF NOT EXISTS queue_replaces (
       refund_id VARCHAR(32) NOT NULL PRIMARY KEY,
       incident_key VARCHAR(32) NOT NULL,
       order_id VARCHAR(32) NOT NULL,
       INDEX idx_replaces_order (order_id)
     )`,
  ],
  // The order a dispute's charge is for, kept only when the dispute itself names a different one. The refunds
  // of both orders wait for it.
  ['v018_disputes_charge_order', 'ALTER TABLE disputes ADD COLUMN IF NOT EXISTS charge_order_id VARCHAR(64) NULL'],
  // The support tickets Exhibita created, as it recorded them (D-31). The issue property is only a copy.
  [
    'v020_create_support_tickets',
    `CREATE TABLE IF NOT EXISTS support_tickets (
       issue_id VARCHAR(32) PRIMARY KEY,
       customer_id VARCHAR(64) NOT NULL,
       order_id VARCHAR(64) NULL,
       refund_id VARCHAR(64) NULL,
       messages TEXT NOT NULL,
       INDEX idx_support_tickets_customer (customer_id)
     )`,
  ],
  // The audit entry and notes a change to a queued refund still needs, written in the same statement as the
  // change and cleared once they are: a call that stops in between leaves them to the next one. No account ids.
  ['v021_refund_queue_untold', 'ALTER TABLE refund_queue ADD COLUMN IF NOT EXISTS untold TEXT NULL'],
  // Since when Jira has answered "not found" for a dispute's work item, so it is not asked for singly on every read.
  ['v022_disputes_missing_since', 'ALTER TABLE disputes ADD COLUMN IF NOT EXISTS missing_since DATETIME(3) NULL'],
  // What the processor had refunded on the charge when the refund was queued, so a later credit is not taken for
  // another refund's (core/collect/allocate). Null on rows from before this: nothing says what came later.
  ['v023_queue_replaces_credited', 'ALTER TABLE queue_replaces ADD COLUMN IF NOT EXISTS credited BIGINT NULL'],
  // As untold on refund_queue, for what a settlement cancels: written with it, before anything is cancelled.
  ['v024_settlements_untold', 'ALTER TABLE dispute_settlements ADD COLUMN IF NOT EXISTS untold TEXT NULL'],
];

/** The migrations this site has recorded. An ordinary read, so it does not use up the 25 schema requests a minute. */
async function appliedMigrations(): Promise<string[]> {
  try {
    const { rows } = (await sql.prepare('SELECT name FROM __migrations ORDER BY id').execute()) as unknown as { rows: { name: string }[] };
    return [...new Set(rows.map((r) => r.name))];
  } catch (e) {
    if (isSchemaBehindError(e)) return []; // a fresh install has no list yet
    throw e;
  }
}

/**
 * On a fresh site the runner calls executeDDL twice for its own table (create and list) and once per migration.
 * With 23 migrations that fits the limit of 25 exactly. The install event, the page and its queue can all start
 * a run together. The first to write this entry runs the migrations and the others wait for it.
 * If storage is unavailable the migrations can still run. Every change is safe to repeat.
 */
const RUN_KEY = 'migrations:run';
/** The entry that takes over from a dead run. It is named after that run, so only one caller can write it. */
const takeoverKey = (owner: string) => `${RUN_KEY}:${owner}`;
/** Longer than the page and install functions may take, so a run this old has stopped. */
export const MIGRATION_RUN_STALE_MS = 60_000;
/** How long to wait for another run, inside the 25 seconds a page request has. */
const WAIT_MS = 15_000;
const POLL_MS = 250;

interface RunEntry { owner: string; at: number }
/** The last key is ours, the earlier ones are stale. With no keys we have no lock to release. */
type Turn = { keys: string[] } | { heldBy: string };

async function takeTurn(): Promise<Turn> {
  const mine: RunEntry = { owner: Math.random().toString(36).slice(2), at: Date.now() };
  const keys = [RUN_KEY];
  for (let refused = 0; refused < 3; ) {
    const key = keys.at(-1)!;
    try {
      await kvs.set(key, mine, { keyPolicy: 'FAIL_IF_EXISTS' });
      return { keys };
    } catch {
      let held: RunEntry | undefined;
      try {
        held = await kvs.get<RunEntry>(key);
      } catch {
        // A failed read can hide a live owner. Try the conditional write again before running without a lock.
        refused++;
        continue;
      }
      if (held?.owner === mine.owner) return { keys }; // written, with its answer lost
      if (!held) refused++; // given back since, or storage takes no writes
      else if (mine.at - held.at < MIGRATION_RUN_STALE_MS) return { heldBy: held.owner };
      else keys.push(takeoverKey(held.owner));
    }
  }
  return { keys: [] }; // Storage did not confirm ownership. Never delete a key in this case.
}

/**
 * The run last waited for, and since when. Kept between calls: one press makes several queries, and if each waited
 * its full time for a dead run, the platform would stop the function before it could say anything.
 */
let waiting = { heldBy: '', since: 0 };

const upToDate = (applied: readonly string[]) => MIGRATIONS.every(([name]) => applied.includes(name));

/** Bring the schema up to date and return what is recorded. Changes nothing on a site that already is. */
export async function runMigrations(): Promise<string[]> {
  let keys: string[];
  for (;;) {
    const applied = await appliedMigrations();
    if (upToDate(applied)) return applied;
    const turn = await takeTurn();
    if ('keys' in turn) {
      keys = turn.keys;
      break;
    }
    if (waiting.heldBy !== turn.heldBy) waiting = { heldBy: turn.heldBy, since: Date.now() };
    if (Date.now() - waiting.since >= WAIT_MS) throw new Error(SETUP_UNFINISHED_MESSAGE, { cause: 'Another run of the migrations has not finished yet' });
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  // A run that fails gives back only its own entry: the dead ones before it still lead everyone to the same next key.
  let giveBack = keys.slice(-1);
  try {
    // A slow caller can see an old list, then take the lock after the other run has already released it.
    // Even an empty runner spends two requests on the schema endpoint, so check again under the lock.
    const current = await appliedMigrations();
    if (upToDate(current)) return current;
    let runner = migrationRunner;
    for (const [name, ddl] of MIGRATIONS) runner = runner.enqueue(name, ddl);
    await runner.run();
    giveBack = [...keys].reverse();
    return await appliedMigrations();
  } finally {
    for (const key of giveBack) await kvs.delete(key).catch(() => undefined);
  }
}

/**
 * Every query goes through here. If the install event that runs the migrations has not arrived yet, a
 * missing table runs them and the query is retried once (core/schema-retry).
 */
export async function execSql<Row = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<{ rows: Row[] }> {
  return withSchema(async () => {
    const statement = sql.prepare<Row>(text);
    const result = await (params.length > 0 ? statement.bindParams(...params) : statement).execute();
    return result as unknown as { rows: Row[] };
  }, runMigrations);
}

export async function audit(actor: string, action: string, issueKey: string | null, detail: unknown = null): Promise<void> {
  await execSql(
    'INSERT INTO audit_log (at, actor, action, issue_key, detail) VALUES (?, ?, ?, ?, ?)',
    new Date().toISOString().slice(0, 23).replace('T', ' '),
    actor,
    action,
    issueKey,
    JSON.stringify(detail),
  );
}

export async function recentAudit(limit = 5): Promise<unknown[]> {
  const { rows } = await execSql(`SELECT id, at, actor, action, issue_key FROM audit_log ORDER BY id DESC LIMIT ${Math.max(1, Math.min(limit, 50))}`);
  return rows as unknown[];
}
