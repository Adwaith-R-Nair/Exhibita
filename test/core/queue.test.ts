import { describe, expect, it } from 'vitest';
import { amountText, deadlineText, deadlineTotals, moneyAtStake, summarizeQueue, type QueueItem } from '../../src/core/queue';
import { minor } from '../../src/core/types';

const NOW = '2026-12-01T00:00:00Z';
const item = (key: string, due: string | null, cents: number, recommendation: QueueItem['recommendation'], coverage: QueueItem['coverage'], extra: Partial<QueueItem> = {}): QueueItem => ({
  issueKey: key, dueDate: due, amount: minor(cents), currency: 'USD', recommendation, coverage, reasonLabel: 'Item not received', canSubmit: false, submitted: false, ...extra,
});

const items = [
  item('DSP-1', '2026-12-03', 24900, 'fight', 'Strong', { canSubmit: true }),
  item('DSP-2', '2026-12-02', 8900, 'investigate', 'Weak'),
  item('DSP-3', '2026-12-20', 4900, 'accept', 'Weak'),
  item('DSP-4', null, 1000, 'investigate', 'Insufficient evidence'),
  item('DSP-5', '2026-11-29', 3000, 'fight', 'Partial'),
];

describe('summarizeQueue', () => {
  it('plans a refresh only for a date that can still change a counter or label', () => {
    const now = '2027-01-31T23:59:55Z';
    const due = (date: string | null, submitted = false) => item('DSP-1', date, 100, 'fight', 'Strong', { submitted });
    const next = (...rows: QueueItem[]) => summarizeQueue(rows, {}, now).refreshAfterMs;
    expect(next()).toBeNull();
    expect(next(due(null), due('unreadable'), due(now, true))).toBeNull();
    expect(next(due(now))).toBe(1);
    expect(next(due('2027-01-31T23:59:57Z'))).toBe(2001);
    expect(next(due('2027-01-31'))).toBe(5000);
    expect(next(due('2027-01-30'))).toBe(5000);
    expect(next(due('2027-02-03'))).toBe(5000);
  });

  it('splits the five weak disputes in the week query and ignores other coverage and submitted items', () => {
    const rows = [
      item('DSP-29', '2026-11-25', 3200, 'investigate', 'Weak'),
      item('DSP-19', '2026-12-02', 3900, 'accept', 'Weak'),
      item('DSP-64', '2026-12-02', 8900, 'accept', 'Weak'),
      item('DSP-10', '2026-12-03', 16900, 'investigate', 'Weak'),
      item('DSP-11', '2026-12-04', 27900, 'investigate', 'Weak'),
      item('DSP-12', '2026-12-01', 1000, 'investigate', 'Partial'),
      item('DSP-13', '2026-12-01', 1000, 'fight', 'Weak', { submitted: true }),
    ];
    const q = summarizeQueue(rows, { dueWithinDays: 7, weakOnly: true }, NOW);
    expect(moneyAtStake(q.items)).toBe('$608.00');
    expect(deadlineTotals(q.items, 7)).toEqual({
      days: 7,
      upcoming: { count: 4, moneyAtStake: '$576.00' },
      overdue: { count: 1, moneyAtStake: '$32.00' },
      unknown: { count: 0, moneyAtStake: 'nothing' },
    });
  });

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
    expect(q.counts).toEqual({ total: 2, fight: 2, accept: 0, investigate: 0, notAllRead: 0, readyToSubmit: 1, awaitingOutcome: 0, overdue: 1 });
  });
});

describe('summarizeQueue ordering by the exact deadline', () => {
  it('lists a dispute due earlier first, even when both have the same whole days left', () => {
    const base = { amount: 100 as never, currency: 'USD', recommendation: 'fight' as const, coverage: 'Strong' as const, reasonLabel: 'x', canSubmit: false, submitted: false };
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
    const base = { amount: 100 as never, currency: 'USD', recommendation: 'fight' as const, coverage: 'Strong' as const, reasonLabel: 'x', canSubmit: false, submitted: false };
    const q = summarizeQueue([{ ...base, issueKey: 'DSP-X', dueDate: '2026/12/05' }], { dueWithinDays: 7 }, '2026-11-29T12:00:00Z');
    expect(q.items.map((i) => i.issueKey)).toEqual(['DSP-X']);
  });
});

describe('a date-only deadline runs to the end of that day (UTC)', () => {
  const item = { issueKey: 'DSP-1', dueDate: '2026-12-20', amount: minor(1000), currency: 'USD', recommendation: 'fight' as const, coverage: 'Strong' as const, reasonLabel: null, canSubmit: true, submitted: false };
  const at = (now: string) => summarizeQueue([item], {}, now).items[0]!;
  it('is not overdue at the last second of the day, and is a second later', () => {
    expect(at('2026-12-20T23:59:59.000Z')).toMatchObject({ overdue: false, daysLeft: 0 });
    expect(at('2026-12-21T00:00:00.000Z')).toMatchObject({ overdue: true, daysLeft: -1 });
  });
  it('has a whole day left from the start of the day before', () => {
    expect(at('2026-12-19T23:59:59.000Z').daysLeft).toBe(1);
  });
});

describe('summarizeQueue with submitted disputes (F-17)', () => {
  const submitted = [
    item('DSP-1', '2026-12-03', 24900, 'fight', 'Strong', { canSubmit: true }),
    item('DSP-2', '2026-12-04', 8900, 'fight', 'Strong', { canSubmit: false, submitted: true }),
    item('DSP-3', '2026-12-05', 1000, 'investigate', 'Weak', { submitted: true }),
  ];

  it('does not count a submitted dispute as ready, and counts it as waiting for the outcome', () => {
    expect(summarizeQueue(submitted, {}, NOW).counts).toMatchObject({ total: 3, readyToSubmit: 1, awaitingOutcome: 2 });
  });

  it('never counts an item as ready when it is marked submitted, whatever canSubmit says', () => {
    const q = summarizeQueue([item('DSP-9', '2026-12-05', 100, 'fight', 'Strong', { canSubmit: true, submitted: true })], {}, NOW);
    expect(q.counts).toMatchObject({ readyToSubmit: 0, awaitingOutcome: 1 });
  });
});

describe('a submitted dispute waits for the network (PAGES-3)', () => {
  const rows = [
    item('DSP-1', '2026-11-25', 100, 'fight', 'Strong', { submitted: true }),
    item('DSP-2', '2026-12-02', 100, 'fight', 'Strong'),
    item('DSP-3', null, 100, 'investigate', 'Weak'),
    item('DSP-4', 'not a date', 100, 'fight', 'Strong', { submitted: true }),
  ];

  it('is never overdue and has no days left, whatever its date says', () => {
    const q = summarizeQueue(rows, {}, NOW);
    expect(q.counts).toMatchObject({ overdue: 0, awaitingOutcome: 2 });
    expect(q.items.filter((i) => i.submitted).map((i) => [i.daysLeft, i.overdue, i.deadlineUnreadable])).toEqual([[null, false, false], [null, false, false]]);
  });

  it('sorts after every dispute that still needs an answer, undated ones too', () => {
    expect(summarizeQueue(rows, {}, NOW).items.map((i) => i.issueKey)).toEqual(['DSP-2', 'DSP-3', 'DSP-1', 'DSP-4']);
  });

  it('is not due soon', () => {
    expect(summarizeQueue(rows, { dueWithinDays: 7 }, NOW).items.map((i) => i.issueKey)).toEqual(['DSP-2']);
  });
});

describe('a dispute whose evidence was not all read (PAGES-1)', () => {
  const rows = [item('DSP-1', '2026-12-02', 100, null, null), item('DSP-2', '2026-11-29', 200, null, null), item('DSP-3', '2026-12-03', 300, 'fight', 'Weak')];

  it('is in the total, the money and the deadlines, but under no recommendation', () => {
    const q = summarizeQueue(rows, {}, NOW);
    expect(q.counts).toEqual({ total: 3, fight: 1, accept: 0, investigate: 0, notAllRead: 2, readyToSubmit: 0, awaitingOutcome: 0, overdue: 1 });
    expect(q.atStake).toEqual([{ currency: 'USD', amount: 600 }]);
  });

  it('matches no recommendation and is not called weak', () => {
    expect(summarizeQueue(rows, { weakOnly: true }, NOW).items.map((i) => i.issueKey)).toEqual(['DSP-3']);
    for (const recommendation of ['fight', 'accept', 'investigate'] as const) {
      expect(summarizeQueue(rows, { recommendation }, NOW).items.map((i) => i.issueKey)).toEqual(recommendation === 'fight' ? ['DSP-3'] : []);
    }
  });

  it('SHOWN-7: is still counted when a filter leaves it out, unless it is not due in the days asked about', () => {
    const counts = (filter: Parameters<typeof summarizeQueue>[1]) => summarizeQueue([...rows, item('DSP-4', '2027-03-01', 100, null, null)], filter, NOW).counts;
    expect(counts({ weakOnly: true })).toMatchObject({ total: 1, notAllRead: 3 });
    expect(counts({ recommendation: 'accept' })).toMatchObject({ total: 0, notAllRead: 3 });
    expect(counts({ weakOnly: true, dueWithinDays: 7 })).toMatchObject({ total: 1, notAllRead: 2 });
  });
});

describe('how a deadline reads: days are counted between UTC dates, lateness to the moment (PAGES-8)', () => {
  const row = (dueDate: string | null, now: string, extra: Partial<QueueItem> = {}) => summarizeQueue([item('DSP-1', dueDate, 100, 'fight', 'Strong', extra)], {}, now).items[0]!;
  const EXACT = '2026-12-21T09:00:00.000Z';
  it.each([
    // An exact time, on both sides of it and of midnight.
    [EXACT, '2026-12-19T23:59:59.999Z', 2, false, '2026-12-21 (2 days)'],
    [EXACT, '2026-12-20T00:00:00.000Z', 1, false, '2026-12-21 (1 day)'],
    [EXACT, '2026-12-20T23:59:59.999Z', 1, false, '2026-12-21 (1 day)'],
    [EXACT, '2026-12-21T00:00:00.000Z', 0, false, '2026-12-21 (due today)'],
    [EXACT, EXACT, 0, false, '2026-12-21 (due today)'],
    [EXACT, '2026-12-21T09:00:00.001Z', 0, true, '2026-12-21 (overdue today)'],
    [EXACT, '2026-12-21T23:59:59.999Z', 0, true, '2026-12-21 (overdue today)'],
    [EXACT, '2026-12-22T00:00:00.000Z', -1, true, '2026-12-21 (1 day overdue)'],
    [EXACT, '2026-12-22T10:00:00.000Z', -1, true, '2026-12-21 (1 day overdue)'],
    [EXACT, '2026-12-23T00:00:00.000Z', -2, true, '2026-12-21 (2 days overdue)'],
    // Midnight itself is the start of its own day.
    ['2026-12-21T00:00:00.000Z', '2026-12-20T23:00:00.000Z', 1, false, '2026-12-21 (1 day)'],
    // A date with no time runs to the very end of that day.
    ['2026-12-21', '2026-12-21T00:00:00.000Z', 0, false, '2026-12-21 (due today)'],
    ['2026-12-21', '2026-12-21T23:59:59.999Z', 0, false, '2026-12-21 (due today)'],
    ['2026-12-21', '2026-12-22T00:00:00.000Z', -1, true, '2026-12-21 (1 day overdue)'],
  ] as const)('%s seen at %s', (due, now, daysLeft, overdue, text) => {
    const r = row(due, now);
    expect(r).toMatchObject({ daysLeft, overdue });
    expect(deadlineText(r)).toBe(text);
  });

  it('says no more than the date when there is nothing to count to, and no date when there is none', () => {
    expect(deadlineText(row(null, NOW))).toBe('No date');
    expect(deadlineText(row('2026/12/05', NOW))).toBe('2026/12/05');
    expect(deadlineText(row(EXACT, '2027-01-01T00:00:00Z', { submitted: true }))).toBe('2026-12-21');
  });
});

describe('a dispute whose record was not saved (GATE-2)', () => {
  const unsaved = (key: string, due: string | null, extra: Partial<QueueItem> = {}): QueueItem => ({ ...item(key, due, 0, null, null), amount: null, currency: null, reasonLabel: null, ...extra });
  const rows = [item('DSP-1', '2026-12-03', 100, 'fight', 'Strong'), unsaved('DSP-2', '2026-12-02')];

  it('keeps its place by deadline, and the money says that it is not in it', () => {
    const q = summarizeQueue(rows, {}, NOW);
    expect(q.items.map((i) => i.issueKey)).toEqual(['DSP-2', 'DSP-1']);
    expect(q.counts).toMatchObject({ total: 2, notAllRead: 1 });
    expect([q.atStake, q.amountsNotKnown]).toEqual([[{ amount: 100, currency: 'USD' }], 1]);
    expect(amountText(rows[1]!)).toBe('Not known');
    expect(summarizeQueue(rows, { recommendation: 'fight' }, NOW).amountsNotKnown).toBe(0);
  });

  it('DOORS-1: money that is not known is never nothing', () => {
    expect(moneyAtStake([])).toBe('nothing');
    expect(moneyAtStake([rows[0]!])).toBe('$1.00');
    expect(moneyAtStake([rows[1]!])).toBe('Not known');
    expect(moneyAtStake(rows)).toBe('$1.00, and 1 amount not known');
    expect(moneyAtStake([...rows, unsaved('DSP-3', null)])).toBe('$1.00, and 2 amounts not known');
  });

  it('with no date on its work item, is not left out of those due soon: its deadline is not known either', () => {
    expect(summarizeQueue([unsaved('DSP-2', null)], { dueWithinDays: 7 }, NOW).items).toHaveLength(1);
    expect(summarizeQueue([unsaved('DSP-2', null, { submitted: true })], { dueWithinDays: 7 }, NOW).items).toHaveLength(0);
  });
});
