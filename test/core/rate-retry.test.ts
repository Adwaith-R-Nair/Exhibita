import { describe, expect, it } from 'vitest';
import { retryDelayMs, withRateRetry } from '../../src/core/rate-retry';

const res = (status: number, retryAfter: string | null = null) => ({
  status,
  headers: { get: (name: string) => (name.toLowerCase() === 'retry-after' ? retryAfter : null) },
});

describe('withRateRetry', () => {
  // Found on a fresh site: demo setup wrote 63 dispute records at once, Jira answered 429 to 45 of the
  // writes, and 35 disputes were left half collected with the wrong recommendation.
  it('retries a rate-limited request until it goes through', async () => {
    const answers = [res(429), res(429), res(200)];
    const waits: number[] = [];
    const out = await withRateRetry(async () => answers.shift()!, async (ms) => void waits.push(ms), () => 0);
    expect(out.status).toBe(200);
    expect(waits).toHaveLength(2);
  });

  it('retries brief server errors too, but not client errors', async () => {
    const answers = [res(503), res(204)];
    expect((await withRateRetry(async () => answers.shift()!, async () => undefined, () => 0)).status).toBe(204);
    let calls = 0;
    const out = await withRateRetry(async () => (calls++, res(404)), async () => undefined, () => 0);
    expect(out.status).toBe(404);
    expect(calls).toBe(1);
  });

  it('gives up after the last attempt and returns the last answer', async () => {
    let calls = 0;
    const out = await withRateRetry(async () => (calls++, res(429)), async () => undefined, () => 0, 4);
    expect(out.status).toBe(429);
    expect(calls).toBe(4);
  });
});

describe('retryDelayMs', () => {
  it('honours Retry-After in seconds, capped so a function cannot stall', () => {
    expect(retryDelayMs(0, '3', () => 0)).toBe(3000);
    expect(retryDelayMs(0, '600', () => 0)).toBe(10_000);
  });

  it('backs off exponentially with jitter when Retry-After is missing or unreadable', () => {
    expect(retryDelayMs(0, null, () => 0)).toBe(1000);
    expect(retryDelayMs(2, 'soon', () => 0)).toBe(4000);
    // Jitter spreads retries, so many functions limited at once do not all come back together.
    expect(retryDelayMs(0, null, () => 0.999)).toBeGreaterThan(1900);
    expect(retryDelayMs(0, null, () => 0.999)).toBeLessThan(2000);
  });
});
