// What intake puts in the queue and in storage for one webhook, kept inside Forge's limits.

import { createHash } from 'node:crypto';
import { fingerprint } from '../fingerprint';

/** Forge allows 100 KB per event for a consumer that may run longer than 55 seconds; this leaves room for its wrapping. */
export const MAX_EVENT_BYTES = 90_000;

const bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * The event for one webhook. The original payload travels with it for audit, unless it would push the event
 * over the limit: then its size and SHA-256 go instead, so the dispute still arrives and the payload can be
 * matched with the processor's copy. Decisions only ever use the normalised dispute.
 */
export function eventBody<T extends object>(fields: T, payload: unknown, received: string): T & { raw: unknown } {
  const whole = { ...fields, raw: payload };
  if (bytes(JSON.stringify(whole)) <= MAX_EVENT_BYTES) return whole;
  return { ...fields, raw: { omitted: 'The webhook was too large to keep', bytes: bytes(received), sha256: createHash('sha256').update(received).digest('hex') } };
}

/**
 * The storage key that marks a dispute id as taken in. Forge refuses a key with any other character, and the
 * id comes from the processor, so an id that has one is stored by its fingerprint.
 */
export const intakeKey = (externalId: string): string =>
  `intake:${/^[A-Za-z0-9:._# -]+$/.test(externalId) ? externalId : `h:${fingerprint(externalId)}`}`;
