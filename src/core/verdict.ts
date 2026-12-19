// The single verdict every surface shows and the validator enforces (D-12): the rubric's result, then
// the challenge. The challenge can block a submission, never unblock one.

import type { ChallengeResult } from './challenge/challenge';
import type { Evaluation, Recommendation } from './types';

export interface Verdict {
  recommendation: Recommendation;
  why: string;
  /** Every required item met, and the final recommendation is still Fight. */
  canSubmit: boolean;
  /** True when the challenge changed the rubric's recommendation (for example Fight to Accept). */
  changed: boolean;
  /** True while some sources are unread or failed: nothing may be submitted on a partial record (review A1). */
  incomplete: boolean;
  /** True when only the age of the rules the evidence was collected under stops a submission. Nothing else changes. */
  outdated: boolean;
}

export function finalVerdict(evaluation: Evaluation, challenge: ChallengeResult, options: { collectionComplete?: boolean; currentRules?: boolean } = {}): Verdict {
  const complete = options.collectionComplete ?? true;
  const ready = complete && evaluation.canSubmit && challenge.recommendation === 'fight';
  const current = options.currentRules ?? true;
  return {
    recommendation: challenge.recommendation,
    why: challenge.why,
    canSubmit: ready && current,
    changed: challenge.changed,
    incomplete: !complete,
    outdated: ready && !current,
  };
}
