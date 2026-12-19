// Puts the synthetic demo world on the in-memory site the way setup does, then takes disputes in through
// the real queue consumer, so tests exercise the code a site runs.

import { generateWorld } from '../../src/core/demo';
import { normalizeDisputeEvent } from '../../src/core/intake/normalize';
import { CHARGES, CUSTOMERS, IMPACTS, ORDERS, OUTCOMES, PRODUCTS, REFUNDS, storedImpact } from '../../src/core/sources/codec';
import { withMessageHeader } from '../../src/core/sources/ticket-text';
import type { Dispute } from '../../src/core/types';
import { processIntake } from '../../src/intake/consumer';
import { INCIDENT_PROPERTY, saveSources, TICKET_PROPERTY } from '../../src/lib/collect-input';
import { runMigrations } from '../../src/lib/sql';
import { insertRows } from '../../src/lib/store';
import { saveTicketRecord } from '../../src/lib/ticket-records';
import { addCommentTo, addIssue, addProject, issues, pages, reset, runSql, type FakeIssue } from './forge';

export const world = generateWorld({ seed: 20261126, now: '2026-12-18T00:00:00.000Z' });
export const CLUSTER_SIZE = 38;

const normalised = world.disputes.map((d) => {
  const n = normalizeDisputeEvent(d.payload);
  if (!n.ok) throw new Error(n.error);
  return { dispute: n.dispute, raw: d.payload };
});
export const disputeFor = (orderId: string): Dispute => structuredClone(normalised.find((n) => n.dispute.orderId === orderId)!.dispute);

export const intake = (dispute: Dispute, demo = true) => processIntake({ body: { dispute, raw: {}, demo } } as never);
export const issueFor = (orderId: string): FakeIssue => {
  const [row] = runSql("SELECT issue_key FROM disputes WHERE order_id = ? ORDER BY received_at", orderId);
  return issues.get(String(row!.issue_key))!;
};

/** A dispute on an affected customer who has not disputed, like the setup page's test dispute. */
export function newDispute(orderId: string, id = `dp_test_${orderId}`, patch: Partial<Dispute> = {}): Dispute {
  const charge = world.charges.find((c) => c.orderId === orderId)!;
  const order = world.orders.find((o) => o.id === orderId)!;
  return {
    externalId: id, chargeId: charge.id, orderId, customer: order.customerId, amount: charge.amount, currency: charge.currency,
    processorReason: 'credit_not_processed', reasonCode: 'visa-13.6', respondBy: '2027-01-01T00:00:00.000Z', receivedAt: '2026-12-18T01:00:00.000Z',
    purchasedAt: order.purchasedAt, network: 'visa', networkReasonCode: '13.6', ...patch,
  };
}

/** Build the site. `orders` limits which demo disputes are taken in; leave it out for all 63. */
export async function demoSite(orders?: readonly string[]): Promise<void> {
  reset();
  await runMigrations();
  await insertRows(CUSTOMERS, world.customers);
  await insertRows(PRODUCTS, world.products);
  await insertRows(ORDERS, world.orders);
  await insertRows(CHARGES, world.charges);
  await insertRows(REFUNDS, world.refunds.map((r) => ({ ...r, ticketKey: null })));
  await insertRows(OUTCOMES, world.outcomes);

  const refs = new Map<string, string>();
  // Setup makes these as the app.
  const creator = { accountId: 'app' };
  for (const p of ['DSP', 'SUP', 'INC', 'DEP']) addProject(p);
  for (const d of world.deploys) refs.set(d.ref, addIssue('DEP', { creator, summary: d.title }).key);
  for (const i of world.incidents) {
    const issue = addIssue('INC', { creator, summary: i.title, causedBy: i.causedByDeployRef ? [refs.get(i.causedByDeployRef)!] : [] });
    issue.properties[INCIDENT_PROPERTY] = { effect: i.effect, windowStart: i.windowStart, windowEnd: i.windowEnd };
    refs.set(i.ref, issue.key);
  }
  for (const t of world.tickets) {
    const issue = addIssue('SUP', { creator, summary: t.summary, description: t.messages[0]?.text ?? '', labels: ['exhibita-demo'], reporter: { accountId: 'app', accountType: 'app' }, causedBy: t.linkedIncidentRef ? [refs.get(t.linkedIncidentRef)!] : [] });
    const messages = t.messages.map((m, n) => ({
      commentId: n === 0 ? null : addCommentTo(issue.key, withMessageHeader(m), { author: { accountId: 'app', accountType: 'app' } }).id, author: m.author, at: m.at,
    }));
    const record = { customerId: t.customerId, orderId: t.orderId, refundId: t.refundId, messages };
    issue.properties[TICKET_PROPERTY] = record;
    await saveTicketRecord({ issueId: issue.id, ...record });
    refs.set(t.ref, issue.key);
  }
  world.policies.forEach((p, n) => {
    const id = String(500_001 + n);
    pages.set(id, { title: p.title, property: { kind: p.kind, versions: p.versions.map((v, i) => ({ version: v.version, pageVersion: i + 1, effectiveFrom: v.effectiveFrom, effectiveTo: v.effectiveTo })) } });
    refs.set(p.ref, id);
  });
  await insertRows(IMPACTS, world.impacts.map((i) => storedImpact(i, (ref) => refs.get(ref)!)));
  await saveSources({ ticketProjectKey: 'SUP', incidentProjectKey: 'INC', deployProjectKey: 'DEP', policyPageIds: [...pages.keys()] });
  for (const n of normalised) if (!orders || orders.includes(n.dispute.orderId!)) await intake(n.dispute);
}
