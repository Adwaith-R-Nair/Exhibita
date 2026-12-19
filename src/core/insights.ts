// "Why are we losing?" from the merchant's past outcomes. Counts only, from closed disputes: never a
// rate presented as a chance of winning, and never a prediction (D-08).

import { totalsByCurrency, type Money } from './cluster/cluster';
import { findReason } from './rubric/reasons';
import type { OutcomeRow } from './sources/types';
import type { ReasonKey } from './types';

export interface LossInsight {
  reasonCode: ReasonKey;
  lossReason: string;
  /** Lost disputes with this reason code and this loss reason. */
  count: number;
  /** All lost disputes with this reason code, also those with no loss reason on record. */
  lostForReason: number;
  /** Money lost on them, one total per currency: amounts in different currencies are never added. */
  amounts: Money[];
  sentence: string;
}

export function whyWeLose(outcomes: readonly OutcomeRow[], limit = 3): LossInsight[] {
  const lost = outcomes.filter((o) => o.result === 'lost');
  const perReason = new Map<string, number>();
  for (const o of lost) perReason.set(o.reasonCode, (perReason.get(o.reasonCode) ?? 0) + 1);
  const groups = new Map<string, { reasonCode: ReasonKey; lossReason: string; rows: OutcomeRow[] }>();
  for (const o of lost.filter((o) => o.lossReason)) {
    const key = `${o.reasonCode}\u0000${o.lossReason}`;
    const g = groups.get(key) ?? { reasonCode: o.reasonCode, lossReason: o.lossReason!, rows: [] };
    g.rows.push(o);
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort((a, b) => b.rows.length - a.rows.length || a.lossReason.localeCompare(b.lossReason))
    .slice(0, limit)
    .map(({ reasonCode, lossReason, rows }) => {
      const count = rows.length;
      const lostForReason = perReason.get(reasonCode) ?? count;
      const label = findReason(reasonCode)?.label ?? reasonCode;
      return { reasonCode, lossReason, count, lostForReason, amounts: totalsByCurrency(rows), sentence: `${count} of ${lostForReason} lost ${label} disputes: ${lossReason}.` };
    });
}
