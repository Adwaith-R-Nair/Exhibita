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
  items: (QueueItem & { daysLeft: number | null; overdue: boolean })[];
  atStake: Money[];
  counts: { total: number; fight: number; accept: number; investigate: number; readyToSubmit: number; overdue: number };
}

const DAY = 86_400_000;
const WEAK: readonly StrengthLabel[] = ['Weak', 'Insufficient evidence'];

/** Whole days from now to the end of the due date (UTC); negative when overdue. */
function daysLeft(due: string | null, now: number): number | null {
  if (!due) return null;
  const end = Date.parse(due.length === 10 ? `${due}T23:59:59Z` : due);
  if (Number.isNaN(end)) return null;
  return Math.floor((end - now) / DAY);
}

export function summarizeQueue(items: readonly QueueItem[], filter: QueueFilter, nowIso: string): QueueSummary {
  const now = Date.parse(nowIso);
  const rows = items
    .map((i) => {
      const left = daysLeft(i.dueDate, now);
      return { ...i, daysLeft: left, overdue: left !== null && left < 0 };
    })
    .filter((i) => filter.dueWithinDays === undefined || (i.daysLeft !== null && i.daysLeft <= filter.dueWithinDays))
    .filter((i) => !filter.recommendation || i.recommendation === filter.recommendation)
    .filter((i) => !filter.weakOnly || WEAK.includes(i.coverage))
    .sort((a, b) => (a.daysLeft ?? Number.POSITIVE_INFINITY) - (b.daysLeft ?? Number.POSITIVE_INFINITY) || b.amount - a.amount || a.issueKey.localeCompare(b.issueKey));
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
