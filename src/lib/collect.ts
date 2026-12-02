// Collect a dispute's evidence and save it to the record, one source at a time. After each source the
// record is saved and an event is published, so an open panel shows the evidence arriving (spec 5.3).
// Used on intake and by "Collect evidence again".

import { kvs } from '@forge/kvs';
import { publishGlobal } from '@forge/realtime';
import { collectEvidence } from '../core/collect';
import type { DisputeRecord } from '../core/record';
import type { CollectSource } from '../core/sources/types';
import type { EvidenceItem } from '../core/types';
import { buildCollectInput } from './collect-input';
import { saveRecord } from './records';

export const EVIDENCE_CHANNEL = 'exhibita-evidence';

/** What the panel hears: which work item changed, the source just read, and whether collection is done. */
export interface EvidenceEvent {
  issueId: string;
  stage: CollectSource | 'done';
  /** Which collection run this is, so the panel can ask for the evidence as it stood after this stage. */
  run: string;
}

/**
 * The evidence as it stood after each stage of the latest run. The record itself only holds the newest
 * state, and a panel's request can arrive after later stages were saved; this lets it show what was
 * known at the stage it heard about, so no stage's answer is skipped or misreported.
 */
export interface CollectProgress {
  run: string;
  stages: Partial<Record<CollectSource, EvidenceItem[]>>;
}
export const progressKey = (issueId: string) => `progress:${issueId}`;

export async function readProgress(issueId: string, run: string, stage: CollectSource): Promise<EvidenceItem[] | null> {
  const progress = await kvs.get<CollectProgress>(progressKey(issueId));
  return progress?.run === run ? (progress.stages[stage] ?? null) : null;
}

async function announce(event: EvidenceEvent): Promise<void> {
  // A missed message only means the panel refreshes on its next load, so never fail collection over it.
  await publishGlobal(EVIDENCE_CHANNEL, JSON.stringify(event)).catch((e: unknown) => console.warn('Realtime publish failed', e));
}

export async function collectAndSave(issue: { id: string; key: string }, record: DisputeRecord, disputesProjectKey: string): Promise<DisputeRecord> {
  const run = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const progress: CollectProgress = { run, stages: {} };
  const input = await buildCollectInput(record.dispute, disputesProjectKey, async (partial, stage) => {
    const evidence = collectEvidence(partial);
    progress.stages[stage] = evidence;
    await kvs.set(progressKey(issue.id), progress);
    await saveRecord(issue, { ...record, evidence, collectedAt: null });
    await announce({ issueId: issue.id, stage, run });
  });
  const next: DisputeRecord = { ...record, evidence: collectEvidence(input), collectedAt: new Date().toISOString() };
  await saveRecord(issue, next);
  await announce({ issueId: issue.id, stage: 'done', run });
  return next;
}
