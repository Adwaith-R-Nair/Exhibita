import { describe, expect, it } from 'vitest';
import { chunks, mapPool } from '../../src/core/pool';

describe('mapPool', () => {
  it('keeps results in input order and never exceeds the limit', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapPool([5, 1, 4, 2, 3, 6, 7], 3, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, n));
      inFlight--;
      return n * 2;
    });
    expect(out).toEqual([10, 2, 8, 4, 6, 12, 14]);
    expect(peak).toBe(3);
  });
  it('handles no items, and a limit above the item count', async () => {
    expect(await mapPool([], 4, async (n: number) => n)).toEqual([]);
    expect(await mapPool([1, 2], 50, async (n) => n + 1)).toEqual([2, 3]);
  });
  it('rejects with the first failure and starts no more work', async () => {
    const started: number[] = [];
    await expect(mapPool([1, 2, 3, 4, 5, 6], 1, async (n) => { started.push(n); if (n === 2) throw new Error('boom'); return n; })).rejects.toThrow('boom');
    expect(started).toEqual([1, 2]);
  });
});

describe('chunks', () => {
  it('splits in order', () => {
    expect(chunks([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunks([], 3)).toEqual([]);
  });
});
