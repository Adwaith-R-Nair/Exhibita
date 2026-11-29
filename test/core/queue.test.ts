import { describe, expect, it } from 'vitest';
import { summarizeQueue, type QueueItem } from '../../src/core/queue';
import { minor } from '../../src/core/types';

const NOW = '2026-12-01T00:00:00Z';
const item = (key: string, due: string | null, cents: number, recommendation: QueueItem['recommendation'], coverage: QueueItem['coverage'], extra: Partial<QueueItem> = {}): QueueItem => ({
  issueKey: key, dueDate: due, amount: minor(cents), currency: 'USD', recommendation, coverage, reasonLabel: 'Item not received', canSubmit: false, ...extra,
});

const items = [
  item('DSP-1', '2026-12-03', 24900, 'fight', 'Strong', { canSubmit: true }),
  item('DSP-2', '2026-12-02', 8900, 'investigate', 'Weak'),
  item('DSP-3', '2026-12-20', 4900, 'accept', 'Weak'),
  item('DSP-4', null, 1000, 'investigate', 'Insufficient evidence'),
  item('DSP-5', '2026-11-29', 3000, 'fight', 'Partial'),
];

describe('summarizeQueue', () => {
  it('orders by deadline, soonest first, with undated disputes last, and flags overdue ones', () => {
    const q = summarizeQueue(items, {}, NOW);
    expect(q.items.map((i) => i.issueKey)).toEqual(['DSP-5', 'DSP-2', 'DSP-1', 'DSP-3', 'DSP-4']);
    expect(q.items[0]).toMatchObject({ daysLeft: -2, overdue: true });
  });

  it('answers "due this week and weak": deadline within 7 days and coverage Weak or worse', () => {
    const q = summarizeQueue(items, { dueWithinDays: 7, weakOnly: true }, NOW);
    expect(q.items.map((i) => i.issueKey)).toEqual(['DSP-2']);
  });

  it('filters by recommendation and totals the money at stake per currency', () => {
    const q = summarizeQueue(items, { recommendation: 'fight' }, NOW);
    expect(q.items.map((i) => i.issueKey)).toEqual(['DSP-5', 'DSP-1']);
    expect(q.atStake).toEqual([{ currency: 'USD', amount: 27900 }]);
    expect(q.counts).toEqual({ total: 2, fight: 2, accept: 0, investigate: 0, readyToSubmit: 1, overdue: 1 });
  });
});

describe('summarizeQueue ordering by the exact deadline', () => {
  it('lists a dispute due earlier first, even when both have the same whole days left', () => {
    const base = { amount: 100 as never, currency: 'USD', recommendation: 'fight' as const, coverage: 'Strong' as const, reasonLabel: 'x', canSubmit: false };
    const q = summarizeQueue(
      [
        { ...base, issueKey: 'DSP-LATE', dueDate: '2026-12-05T02:00:00Z', amount: 900 as never },
        { ...base, issueKey: 'DSP-EARLY', dueDate: '2026-12-04T20:00:00Z' },
      ],
      {},
      '2026-11-29T12:00:00Z',
    );
    expect(q.items.map((i) => i.issueKey)).toEqual(['DSP-EARLY', 'DSP-LATE']);
  });

  it('keeps a given but unreadable deadline in a "due soon" list instead of dropping it', () => {
    const base = { amount: 100 as never, currency: 'USD', recommendation: 'fight' as const, coverage: 'Strong' as const, reasonLabel: 'x', canSubmit: false };
    const q = summarizeQueue([{ ...base, issueKey: 'DSP-X', dueDate: '2026/12/05' }], { dueWithinDays: 7 }, '2026-11-29T12:00:00Z');
    expect(q.items.map((i) => i.issueKey)).toEqual(['DSP-X']);
  });
});
