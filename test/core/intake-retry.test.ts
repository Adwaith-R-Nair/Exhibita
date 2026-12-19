import { describe, expect, it } from 'vitest';
import { canHeal, refusedForGood, retryDelaySeconds, RETRY_FIRST_SECONDS, RETRY_MAX_SECONDS } from '../../src/core/intake/retry';

describe('how long to wait before an event is delivered again', () => {
  it('doubles from half a minute and never passes the 15 minutes Forge allows', () => {
    const least = Array.from({ length: 8 }, (_, n) => retryDelaySeconds(n, () => 0));
    expect(least).toEqual([30, 60, 120, 240, 480, 900, 900, 900]);
    for (let n = 0; n < 200; n++) for (const r of [0, 0.5, 0.999]) {
      const s = retryDelaySeconds(n, () => r);
      expect(Number.isInteger(s) && s >= RETRY_FIRST_SECONDS && s <= RETRY_MAX_SECONDS).toBe(true);
    }
  });

  it('spreads events that failed together, so they do not all come back together', () => {
    expect(retryDelaySeconds(0, () => 0.5)).toBe(45);
    expect(retryDelaySeconds(2, () => 0.5)).toBe(180);
  });

  it('takes a missing or unreadable count as the first try', () => {
    for (const n of [undefined, NaN, -1]) expect(retryDelaySeconds(n as number, () => 0)).toBe(30);
  });

  it('asks about a hundred times at most in the 24 hours Forge keeps an event', () => {
    let seconds = 0;
    let tries = 0;
    while (seconds < 24 * 3600) seconds += retryDelaySeconds(tries++, () => 0);
    expect(tries).toBeLessThan(110);
  });
});

describe('a failure that the same event would meet every time', () => {
  it.each(['MAX_SIZE', 'MAX_DEPTH'])('%s cannot heal, even inside another error', (code) => {
    const error = Object.assign(new Error('refused'), { code });
    expect(canHeal(error)).toBe(false);
    expect(canHeal(new Error('Saving the record', { cause: error }))).toBe(false);
  });
  it('everything else may', () => {
    const loop = new Error('loop') as Error & { cause?: unknown };
    loop.cause = loop;
    for (const e of [new Error('timeout'), Object.assign(new Error('x'), { code: 'RATE_LIMIT_EXCEEDED' }), null, undefined, 'text', loop]) expect(canHeal(e)).toBe(true);
  });
});

describe('what Jira refuses for good', () => {
  it.each([[400, true], [403, true], [404, true], [408, false], [429, false], [500, false], [503, false]])('HTTP %i: %s', (status, forGood) => {
    expect(refusedForGood(Object.assign(new Error('x'), { status }))).toBe(forGood);
  });
  it('an error with no status, such as a timeout, may pass', () => {
    expect(refusedForGood(new Error('timeout'))).toBe(false);
    expect(refusedForGood(undefined)).toBe(false);
  });
});
