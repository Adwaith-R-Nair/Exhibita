// The dispute queue as an analyst works it: soonest deadline first, filtered the way people ask
// ("due this week and weak"), with the money at stake. Shared by the agent's queue tool and the
// command center. Coverage labels, never a win percentage (D-08).

import { formatMoney, totalsByCurrency, type Money } from './cluster/cluster';
import { byCount, plural } from './cluster/words';
import { formatAmount } from './money';
import type { Notice } from './shown';
import type { Currency, MinorUnits, Recommendation, StrengthLabel } from './types';

export interface QueueItem {
  issueKey: string;
  /** The processor's respond-by date (YYYY-MM-DD or ISO), or null when the processor gave none. */
  dueDate: string | null;
  /** Null, with the currency and the reason, when the dispute's record was not saved, as only that holds them. */
  amount: MinorUnits | null;
  currency: Currency | null;
  /** Null, with the coverage, when there is no answer to give because the evidence was not all read. */
  recommendation: Recommendation | null;
  coverage: StrengthLabel | null;
  /** What a reader must know about this dispute's evidence, if anything. */
  notice?: Notice | null;
  reasonLabel: string | null;
  /** Ready to submit now: false once the dispute has been submitted, whatever its evidence says (F-17). */
  canSubmit: boolean;
  /** Already sent to the network and waiting for the outcome. */
  submitted: boolean;
  /** What stands in the way although every item is met, in a few words. Null when nothing does, or with no answer. */
  stoppedBy?: string | null;
}

export interface QueueFilter {
  /** Only disputes due within this many days from now (overdue ones included). */
  dueWithinDays?: number;
  recommendation?: Recommendation;
  /** Only disputes whose evidence coverage is Weak or Insufficient evidence. */
  weakOnly?: boolean;
}

export interface QueueSummary {
  /** daysLeft is null when there is no deadline to count to: none given, unreadable, or already submitted. One missed earlier today is overdue with 0 days left. */
  items: (QueueItem & { daysLeft: number | null; overdue: boolean; deadlineUnreadable: boolean })[];
  /** Time until a deadline or UTC date changes the figures, measured on the same clock as the queue. */
  refreshAfterMs: number | null;
  atStake: Money[];
  /** Of the rows listed, the ones whose amount is not known and so is not in atStake. */
  amountsNotKnown: number;
  /** Of the rows listed, but notAllRead also counts the disputes due in time that another filter left out, as they match none. */
  counts: { total: number; fight: number; accept: number; investigate: number; notAllRead: number; readyToSubmit: number; awaitingOutcome: number; overdue: number };
}

/** What a reader must know of a dispute that has a work item and no record. */
export const NOT_SAVED: Notice = {
  label: 'Not saved',
  text: "This dispute's record has not been saved yet, so its amount, reason, evidence and exact deadline are not known here. If this stays, send its dispute event again.",
};

/** The amounts that are known, which are the ones that can be added up. */
export const knownAmounts = (items: readonly Pick<QueueItem, 'amount' | 'currency'>[]): Money[] =>
  items.flatMap(({ amount, currency }) => (amount === null || currency === null ? [] : [{ amount, currency }]));

export const amountText = ({ amount, currency }: Pick<QueueItem, 'amount' | 'currency'>): string => (amount === null || currency === null ? 'Not known' : formatAmount(amount, currency));

/** The total of these disputes as it is written everywhere. An amount that is not known is said to be just that, never nothing. */
export function moneyAtStake(items: readonly Pick<QueueItem, 'amount' | 'currency'>[]): string {
  const known = knownAmounts(items);
  const missing = items.length - known.length;
  if (missing === 0) return formatMoney(totalsByCurrency(known));
  return known.length === 0 ? 'Not known' : `${formatMoney(totalsByCurrency(known))}, and ${plural(missing, 'amount')} not known`;
}

/** The page and the queue tool use the same UTC dates and exact cutoff for overdue answers (D-55). */
export const upcoming = (items: QueueSummary['items'], days: number) =>
  items.filter((i) => i.daysLeft !== null && i.daysLeft <= days && !i.overdue);

/** The deadline filter also keeps late and unreadable items in view. Count each group before limiting the list. */
export function deadlineTotals(items: QueueSummary['items'], days: number) {
  const total = (rows: QueueSummary['items']) => ({ count: rows.length, moneyAtStake: moneyAtStake(rows) });
  return {
    days,
    upcoming: total(upcoming(items, days)),
    overdue: total(items.filter((i) => i.overdue)),
    unknown: total(items.filter((i) => i.deadlineUnreadable)),
  };
}

/** Said wherever a total is given that leaves some out. */
export const notInTheMoney = (n: number): string =>
  `The ${byCount(n, 'amount', 'amounts')} of ${plural(n, 'dispute')} ${byCount(n, 'is', 'are')} not known, because ${byCount(n, 'its record has', 'their records have')} not been saved yet, so ${byCount(n, 'it is', 'they are')} not in the money at stake.`;

const DAY = 86_400_000;
const WEAK: readonly StrengthLabel[] = ['Weak', 'Insufficient evidence'];

/** The deadline as a time; a date alone means the end of that day (UTC). Undated or unreadable sort last. */
function dueAt(due: string | null): number {
  if (!due) return Number.POSITIVE_INFINITY;
  const t = Date.parse(due.length === 10 ? `${due}T23:59:59.999Z` : due);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/** Days from today's date to the deadline's (UTC), so the count always agrees with the date printed beside it. */
function daysLeft(due: string | null, now: number): number | null {
  const end = dueAt(due);
  if (end === Number.POSITIVE_INFINITY) return null;
  return Math.floor(end / DAY) - Math.floor(now / DAY);
}

/** How a deadline reads wherever one is shown. Late by less than a day is never called a day. Only a stored record can say that there is none. */
export function deadlineText({ dueDate, daysLeft: days, overdue, amount }: Pick<QueueSummary['items'][number], 'dueDate' | 'daysLeft' | 'overdue'> & { amount?: number | null }): string {
  if (!dueDate) return amount === null ? 'Not known' : 'No date';
  const date = dueDate.slice(0, 10);
  if (days === null) return date;
  if (days === 0) return `${date} (${overdue ? 'overdue today' : 'due today'})`;
  return `${date} (${overdue ? `${plural(-days, 'day')} overdue` : plural(days, 'day')})`;
}

export function summarizeQueue(items: readonly QueueItem[], filter: QueueFilter, nowIso: string): QueueSummary {
  const now = Date.parse(nowIso);
  const due = items
    .map((i) => {
      // The deadline is for answering. A submitted dispute was answered, so nothing is left to be late for.
      const left = i.submitted ? null : daysLeft(i.dueDate, now);
      return { ...i, daysLeft: left, overdue: left !== null && dueAt(i.dueDate) < now, deadlineUnreadable: !i.submitted && left === null && (i.dueDate !== null || i.amount === null) };
    })
    // A deadline that is given but cannot be read, or that only the missing record would tell, is kept in "due soon"
    // lists rather than silently dropped.
    .filter((i) => filter.dueWithinDays === undefined || (i.daysLeft !== null ? i.daysLeft <= filter.dueWithinDays : i.deadlineUnreadable));
  const rows = due
    .filter((i) => !filter.recommendation || i.recommendation === filter.recommendation)
    .filter((i) => !filter.weakOnly || (i.coverage !== null && WEAK.includes(i.coverage)))
    // Those that still need an answer first, so the ones waiting for the network never push them off a list. Then by
    // the exact deadline, not whole days left, so a dispute due earlier is never listed below a later one.
    .sort((a, b) => Number(a.submitted) - Number(b.submitted) || dueAt(a.dueDate) - dueAt(b.dueDate) || (b.amount ?? 0) - (a.amount ?? 0) || a.issueKey.localeCompare(b.issueKey));
  // At midnight the week moves forward and every dated row changes its day count. A precise
  // deadline becomes overdue one millisecond after its cutoff, even outside the displayed rows.
  const midnight = (Math.floor(now / DAY) + 1) * DAY;
  let next = Infinity;
  for (const row of rows) {
    if (row.daysLeft === null) continue;
    next = Math.min(next, midnight, row.overdue ? Infinity : dueAt(row.dueDate) + 1);
  }
  return {
    items: rows,
    refreshAfterMs: Number.isFinite(next) ? next - now : null,
    atStake: totalsByCurrency(knownAmounts(rows)),
    amountsNotKnown: rows.length - knownAmounts(rows).length,
    counts: {
      total: rows.length,
      fight: rows.filter((r) => r.recommendation === 'fight').length,
      accept: rows.filter((r) => r.recommendation === 'accept').length,
      investigate: rows.filter((r) => r.recommendation === 'investigate').length,
      notAllRead: due.filter((r) => r.recommendation === null).length,
      readyToSubmit: rows.filter((r) => r.canSubmit && !r.submitted).length,
      awaitingOutcome: rows.filter((r) => r.submitted).length,
      overdue: rows.filter((r) => r.overdue).length,
    },
  };
}
