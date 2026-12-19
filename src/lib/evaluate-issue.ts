// Load a work item's dispute record and evaluate it. Shared by the panel, validator and agent actions,
// so every surface reaches the same verdict from the same data (D-04, D-11).

import { collectEvidence } from '../core/collect';
import { COLLECTOR_VERSION, collectedUnderCurrentRules, collectionComplete, type DisputeRecord } from '../core/record';
import type { RecordTrust } from '../core/record-copy';
export { COPY_CHANGED_MESSAGE, OUTDATED_MESSAGE, UNTRUSTED_RECORD_MESSAGE } from '../core/record';
import { challengeDispute, type ChallengeResult } from '../core/challenge/challenge';
import { evaluateDispute } from '../core/rubric/evaluate';
import { minor, type Evaluation, type EvidenceItem } from '../core/types';
import { finalVerdict, type Verdict } from '../core/verdict';
import { buildCollectInput } from './collect-input';
import { getConfig, type AppConfig } from './config';
import { loadRecord } from './records';

export type IssueEvaluation =
  | {
      issueKey: string;
      trust: Extract<RecordTrust, 'verified' | 'copy-changed'>;
      record: DisputeRecord;
      /** The record before it was put in today's terms. */
      asStored: DisputeRecord;
      evaluation: Evaluation;
      challenge: ChallengeResult;
      verdict: Verdict;
    }
  | { issueKey: string; trust: Extract<RecordTrust, 'unverified' | 'none'>; record: null; evaluation: null; challenge: null; verdict: null };

/**
 * Evaluate a work item's record. `asOf` replaces the stored evidence with the evidence as it stood part way
 * through a collection run (always treated as incomplete), so the panel can show each stage truthfully.
 */
export async function evaluateIssue(issueKey: string, issueId?: string, asOf?: EvidenceItem[] | null): Promise<IssueEvaluation> {
  const loaded = await loadRecord(issueKey, issueId);
  if (!loaded.record) return { issueKey, trust: loaded.trust, record: null, evaluation: null, challenge: null, verdict: null };
  const record = asOf ? { ...loaded.record, evidence: asOf, collectedAt: null } : loaded.record;
  return { issueKey, trust: loaded.trust, record, asStored: loaded.asStored ?? loaded.record, ...(await evaluateRecord(record)) };
}

/** The checklist, the challenge and the final verdict for one record. */
export async function evaluateRecord(record: DisputeRecord, loadedConfig?: AppConfig): Promise<{ evaluation: Evaluation; challenge: ChallengeResult; verdict: Verdict }> {
  const config = loadedConfig ?? (await getConfig());
  const evaluation = evaluateDispute(record.dispute, record.evidence, {
    signatureThreshold: minor(config.signatureThresholdMinor),
  });
  const challenge = challengeDispute(record.dispute, record.evidence, evaluation);
  // A record saved part way through collection, or left that way by a failed source, has collectedAt null.
  const verdict = finalVerdict(evaluation, challenge, { collectionComplete: collectionComplete(record), currentRules: collectedUnderCurrentRules(record) });
  return { evaluation, challenge, verdict };
}

/**
 * The verdict on what the sources say at this moment, for the submit gate (EV-8). The same reads and the same
 * collector as a collection, so the two can never follow different rules, but nothing is written: a validator
 * must not change the record somebody is looking at. Throws when any source cannot be read.
 */
export async function verdictNow(record: DisputeRecord): Promise<Verdict> {
  const config = await getConfig();
  const evidence = collectEvidence(await buildCollectInput(record.dispute, config.projectKey));
  return (await evaluateRecord({ ...record, evidence, collectedAt: new Date().toISOString(), collectedWith: COLLECTOR_VERSION }, config)).verdict;
}
