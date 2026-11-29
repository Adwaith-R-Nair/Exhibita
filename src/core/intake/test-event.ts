// A test dispute a judge or admin can send from the setup page: a synthetic Stripe-compatible
// "charge.dispute.created" event for a real order in the demo data, so it goes through the same signature
// check, validation, queue, evidence collection and Automation as a processor's webhook would.

export interface TestDisputeOrder {
  orderId: string;
  customerId: string;
  purchasedAt: string;
  chargeId: string;
  /** Minor units, as the processor sends them. */
  amount: number;
  currency: string;
}

/** Ids marked as tests, so they can never be mistaken for a processor's own. */
export const TEST_DISPUTE_PREFIX = 'dp_test_';

export function buildTestDisputeEvent(order: TestDisputeOrder, nowSeconds: number, suffix: string): { externalId: string; payload: Record<string, unknown> } {
  const externalId = `${TEST_DISPUTE_PREFIX}${suffix}`;
  return {
    externalId,
    payload: {
      id: `evt_test_${suffix}`,
      object: 'event',
      type: 'charge.dispute.created',
      created: nowSeconds,
      data: {
        object: {
          id: externalId,
          object: 'dispute',
          amount: order.amount,
          currency: order.currency.toLowerCase(),
          // The customer says a refund never arrived: Visa 13.6, credit not processed.
          reason: 'credit_not_processed',
          status: 'needs_response',
          charge: order.chargeId,
          created: nowSeconds,
          evidence_details: { due_by: nowSeconds + 14 * 86_400 },
          payment_method_details: { type: 'card', card: { brand: 'visa', network_reason_code: '13.6' } },
          metadata: { order_id: order.orderId, customer: order.customerId, purchased_at: order.purchasedAt, test: 'true' },
        },
      },
    },
  };
}
