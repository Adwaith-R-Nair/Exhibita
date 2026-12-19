// Stress findings on the webhook: an id the database cannot hold, a missing or mistyped currency, a zero or
// unsafe amount and an absurd time must be refused up front, not stored or shown as money or time.

import { describe, expect, it } from 'vitest';
import { normalizeDisputeEvent } from '../../src/core/intake/normalize';

const event = (object: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
  type: 'charge.dispute.created',
  created: 1764000000,
  data: { object: { id: 'dp_1', amount: 1000, currency: 'usd', reason: 'fraudulent', metadata: { order_id: 'ORD-1', customer: 'cus_1' }, ...object } },
  ...top,
});
const refused = (object: Record<string, unknown>, top: Record<string, unknown> = {}) => normalizeDisputeEvent(event(object, top));

describe('ids are kept to what the ledger can hold', () => {
  it('takes in a 36 character order id (a UUID)', () => {
    const r = normalizeDisputeEvent(event({ metadata: { order_id: '123e4567-e89b-12d3-a456-426614174000', customer: 'cus_1' } }));
    expect(r.ok && r.dispute.orderId).toBe('123e4567-e89b-12d3-a456-426614174000');
  });
  it('takes in ids of exactly 64 characters', () => {
    expect(refused({ id: 'd'.repeat(64) }).ok).toBe(true);
    expect(refused({ metadata: { order_id: 'o'.repeat(64) } }).ok).toBe(true);
  });
  it.each([
    ['dispute id', { id: 'd'.repeat(65) }],
    ['order id', { metadata: { order_id: 'o'.repeat(65) } }],
    ['customer id', { metadata: { customer: 'c'.repeat(65) } }],
    ['charge id', { charge: 'c'.repeat(65) }],
  ])('refuses a %s over 64 characters', (_label, object) => {
    expect(refused(object)).toMatchObject({ ok: false, error: 'malformed-dispute' });
  });
});

describe('money and time that would be mislabelled are refused', () => {
  it.each([
    ['a zero amount', { amount: 0 }],
    ['an amount above the safe integer range', { amount: 2 ** 60 }],
    ['an amount of 1e300', { amount: 1e300 }],
    ['an absurd amount', { amount: 1e13 }],
    ['a missing currency', { currency: undefined }],
    ['a numeric currency', { currency: 123 }],
    ['an object currency', { currency: {} }],
    ['an empty currency', { currency: '' }],
  ])('refuses %s', (_label, object) => {
    expect(refused(object)).toMatchObject({ ok: false, error: 'malformed-dispute' });
  });

  it.each([
    ['a created time in 1970', { created: 5 }],
    ['a created time in year 3000', { created: 32503680000 }],
    ['a negative created time', { created: -86400 }],
    ['a due date in 1970', {}, { evidence_details: { due_by: 1 } }],
  ] as [string, Record<string, unknown>, Record<string, unknown>?][])('refuses %s', (_label, top, object = {}) => {
    expect(refused(object, top)).toMatchObject({ ok: false, error: 'malformed-dispute' });
  });

  it('keeps an unreadable or absurd purchase date as unknown, never as a date', () => {
    for (const purchased_at of ['1', '0', '0001-01-01', '9999-12-31', 'yesterday', 12]) {
      const r = refused({ metadata: { order_id: 'ORD-1', purchased_at } });
      expect(r.ok && r.dispute.purchasedAt).toBeNull();
    }
  });

  it('still takes in what the docs show', () => {
    const r = refused({ amount: 24900, currency: 'USD', evidence_details: { due_by: 1766000000 }, metadata: { order_id: 'ORD-10001', customer: 'cus_9', purchased_at: '2026-10-02T09:30:00Z' } });
    expect(r.ok && r.dispute).toMatchObject({ amount: 24900, currency: 'USD', purchasedAt: '2026-10-02T09:30:00.000Z' });
  });
});
