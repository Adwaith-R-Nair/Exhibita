// The dispute queue as an analyst works it: soonest deadline first, filtered the way people ask
// ("due this week and weak"), with the money at stake. Shared by the agent's queue tool and the
// command center. Coverage labels, never a win percentage (D-08).

import { totalsByCurrency, type Money } from './cluster/cluster';
import type { Currency, MinorUnits, Recommendation, StrengthLabel } from './types';

export interface QueueItem {
  issueKey: string;
  /** The processor's respond-by date (YYYY-MM-DD or ISO), or null when the processor gave none. */
  dueDate: string | null;
  amount: MinorUnits;
  currency: Currency;
  recommendation: Recommendation;
  coverage: StrengthLabel;
  reasonLabel: string | null;
  canSubmit: boolean;
}

export interface QueueFilter {
  /** Only disputes due within this many days from now (overdue ones included). */
  dueWithinDays?: number;
  recommendation?: Recommendation;
  /** Only disputes whose evidence coverage is Weak or Insufficient evidence. */
  weakOnly?: boolean;
}

export interface QueueSummary {
  items: (QueueItem & { daysLeft: number | null; overdue: boolean; deadlineUnreadable: boolean })[];
  atStake: Money[];
  counts: { total: number; fight: number; accept: number; investigate: number; readyToSubmit: number; overdue: number };
}

const DAY = 86_400_000;
const WEAK: readonly StrengthLabel[] = ['Weak', 'Insufficient evidence'];

/** The deadline as a time; a date alone means the end of that day (UTC). Undated or unreadable sort last. */
function dueAt(due: string | null): number {
  if (!due) return Number.POSITIVE_INFINITY;
  const t = Date.parse(due.length === 10 ? `${due}T23:59:59Z` : due);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/** Whole days from now to the end of the due date (UTC); negative when overdue. */
function daysLeft(due: string | null, now: number): number | null {
  if (!due) return null;
  const end = dueAt(due);
  if (end === Number.POSITIVE_INFINITY) return null;
  return Math.floor((end - now) / DAY);
}

export function summarizeQueue(items: readonly QueueItem[], filter: QueueFilter, nowIso: string): QueueSummary {
  const now = Date.parse(nowIso);
  const rows = items
    .map((i) => {
      const left = daysLeft(i.dueDate, now);
      return { ...i, daysLeft: left, overdue: left !== null && left < 0, deadlineUnreadable: i.dueDate !== null && left === null };
    })
    // A deadline that is given but cannot be read is kept in "due soon" lists rather than silently dropped.
    .filter((i) => filter.dueWithinDays === undefined || (i.daysLeft !== null ? i.daysLeft <= filter.dueWithinDays : i.deadlineUnreadable))
    .filter((i) => !filter.recommendation || i.recommendation === filter.recommendation)
    .filter((i) => !filter.weakOnly || WEAK.includes(i.coverage))
    // By the exact deadline, not whole days left, so a dispute due earlier is never listed below a later one.
    .sort((a, b) => dueAt(a.dueDate) - dueAt(b.dueDate) || b.amount - a.amount || a.issueKey.localeCompare(b.issueKey));
  return {
    items: rows,
    atStake: totalsByCurrency(rows),
    counts: {
      total: rows.length,
      fight: rows.filter((r) => r.recommendation === 'fight').length,
      accept: rows.filter((r) => r.recommendation === 'accept').length,
      investigate: rows.filter((r) => r.recommendation === 'investigate').length,
      readyToSubmit: rows.filter((r) => r.canSubmit).length,
      overdue: rows.filter((r) => r.overdue).length,
    },
  };
}
