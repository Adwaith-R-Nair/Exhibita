import { describe, expect, it } from 'vitest';
import { normalizeDisputeEvent } from '../../src/core/intake/normalize';
import { signPayload, verifySignature } from '../../src/core/intake/signature';
import { buildTestDisputeEvent, TEST_DISPUTE_PREFIX } from '../../src/core/intake/test-event';

const order = { orderId: 'ORD-10123', customerId: 'cus_demo_0123', purchasedAt: '2026-11-02T10:00:00.000Z', chargeId: 'ch_demo_0123', amount: 6400, currency: 'USD' };
const now = Math.floor(Date.parse('2026-11-29T12:00:00Z') / 1000);

describe('buildTestDisputeEvent', () => {
  const { externalId, payload } = buildTestDisputeEvent(order, now, 'abc123');

  it('is accepted by the same validation a processor webhook goes through', () => {
    const n = normalizeDisputeEvent(payload);
    expect(n.ok).toBe(true);
    if (!n.ok) return;
    expect(n.dispute).toMatchObject({
      externalId,
      orderId: 'ORD-10123',
      customer: 'cus_demo_0123',
      chargeId: 'ch_demo_0123',
      amount: 6400,
      currency: 'USD',
      reasonCode: 'visa-13.6',
      network: 'visa',
    });
    expect(n.dispute.respondBy).toBe('2026-12-13T12:00:00.000Z');
  });

  it('marks its id as a test, so it cannot collide with a processor dispute', () => {
    expect(externalId).toBe(`${TEST_DISPUTE_PREFIX}abc123`);
  });

  it('signs and verifies like a real delivery', () => {
    const body = JSON.stringify(payload);
    expect(verifySignature(signPayload(body, 'whsec_test', now), body, 'whsec_test', now)).toEqual({ ok: true });
  });
});
