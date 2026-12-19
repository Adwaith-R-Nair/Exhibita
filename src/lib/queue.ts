// Loads the open dispute queue for the agent's queue tool and the command center. The list comes from the
// app's dispute ledger, read as the asking user, so Jira itself leaves out disputes they cannot see; the
// verdict for each comes from Exhibita's stored record (D-11).

import api from '@forge/api';
import { NOT_SAVED, type QueueItem } from '../core/queue';
import { mapPool } from '../core/pool';
import { readyNow, standingOf, whatStopsIt, whatToShow } from '../core/shown';
import { describeReason } from '../core/rubric/reasons';
import { getConfig } from './config';
import { evaluateRecord } from './evaluate-issue';
import { bulkFetch } from './jira';
import { myAccountId } from './jira-setup';
import { readStoredRecords } from './records';
import { allLedgerIssues } from './store';

/** Disputes judged at once. */
const RECORD_READS = 40;

/**
 * Every open dispute from Exhibita's own ledger, read live as the user. Not a label search: anyone who can edit
 * a work item can remove a label, and a dispute must never drop out of the queue that way (review round 2).
 * None is left out: the ledger is in no useful order, so stopping early could hide the most urgent dispute
 * and make every count wrong (F-14). One whose record was not saved is listed with what Jira knows of it. Callers
 * limit what they show only after ranking.
 */
export async function loadOpenQueue(): Promise<QueueItem[]> {
  const [ledger, config] = await Promise.all([allLedgerIssues(), getConfig()]);
  // Work items the user cannot see, or that were deleted, are simply not returned. One Jira could not return just now is an error.
  type Fields = { duedate?: string | null; creator?: { accountId?: string } | null; status?: { name?: string; statusCategory?: { key: string } } };
  const read = await bulkFetch<Fields>(ledger.map((l) => l.issueKey), ['duedate', 'status', 'creator'], 'Reading the dispute queue', api.asUser());
  // Two rows can lead to one work item: the row of a deleted one stays, and its key can be another's now. It counts once.
  const found = [...new Map(read.map((issue) => [issue.id, issue])).values()]
    .filter((issue) => issue.fields.status?.statusCategory?.key !== 'done')
    .map((issue) => ({ id: issue.id, key: issue.key, due: issue.fields.duedate ?? null, status: issue.fields.status?.name ?? '', creatorId: issue.fields.creator?.accountId ?? null }));

  const records = await readStoredRecords(found.map((f) => f.id));
  // The key of a deleted dispute can lead to somebody's own work item (D-52). One the app made, which nobody can edit, is
  // a dispute's all the same when it has no record: that could not be saved. Which dispute's makes no difference here.
  const appAccountId = found.some((f) => !records.get(f.id)) ? await myAccountId(api.asApp()) : null;
  const items = await mapPool(found, RECORD_READS, async (f): Promise<QueueItem | null> => {
    const record = records.get(f.id);
    // Already sent to the network: the answer now comes from the network, so it is not ready to submit again (F-17).
    const standing = standingOf(f.status, false);
    if (!record) {
      if (f.creatorId !== appAccountId) return null;
      return { issueKey: f.key, dueDate: f.due, amount: null, currency: null, recommendation: null, coverage: null, notice: NOT_SAVED, reasonLabel: null, canSubmit: false, submitted: standing === 'submitted', stoppedBy: null };
    }
    const { dispute } = record;
    const judged = await evaluateRecord(record, config);
    const { answer, notice } = whatToShow(judged);
    return {
      issueKey: f.key,
      // The processor's exact respond-by time; Jira's due date keeps only the day, which can read up to a day late.
      dueDate: dispute.respondBy ?? f.due,
      amount: dispute.amount,
      currency: dispute.currency,
      recommendation: answer?.verdict.recommendation ?? null,
      coverage: answer?.evaluation.coverage.label ?? null,
      notice,
      // With no checklist for it, the reason and why, in the panel's words, never the processor's bare code.
      reasonLabel: (judged.evaluation.supported && judged.evaluation.reasonLabel) || describeReason(dispute),
      canSubmit: readyNow(judged.verdict, standing),
      submitted: standing === 'submitted',
      stoppedBy: answer && whatStopsIt({ dispute, ...answer }),
    };
  });
  return items.filter((i): i is QueueItem => i !== null);
}
