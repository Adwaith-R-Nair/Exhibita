// Loads the open dispute queue for the agent's queue tool and the command center. The list comes from the
// app's dispute ledger, read as the asking user, so Jira itself leaves out disputes they cannot see; the
// verdict for each comes from Exhibita's stored record (D-11).

import api, { route } from '@forge/api';
import type { QueueItem } from '../core/queue';
import { evaluateIssue } from './evaluate-issue';
import { JiraError } from './jira';
import { allLedgerIssues } from './store';

/**
 * Open disputes from Exhibita's own ledger, read live as the user. Not a label search: anyone who can edit
 * a work item can remove a label, and a dispute must never drop out of the queue that way (review round 2).
 */
export async function loadOpenQueue(max = 200): Promise<QueueItem[]> {
  const ledger = await allLedgerIssues();
  const found: { id: string; key: string; due: string | null }[] = [];
  for (let i = 0; i < ledger.length && found.length < max; i += 100) {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ issueIdsOrKeys: ledger.slice(i, i + 100).map((l) => l.issueKey), fields: ['duedate', 'status'] }),
    });
    const text = await res.text();
    if (!res.ok) throw new JiraError('Reading the dispute queue', res.status, text);
    // Work items the user cannot see, or that were deleted, are simply not returned.
    const body = JSON.parse(text) as { issues?: { id: string; key: string; fields: { duedate?: string | null; status?: { statusCategory?: { key: string } } } }[] };
    for (const issue of body.issues ?? []) {
      if (issue.fields.status?.statusCategory?.key === 'done') continue;
      found.push({ id: issue.id, key: issue.key, due: issue.fields.duedate ?? null });
    }
  }
  found.splice(max);

  const items: QueueItem[] = [];
  for (let i = 0; i < found.length; i += 10) {
    const batch = await Promise.all(
      found.slice(i, i + 10).map(async (f): Promise<QueueItem | null> => {
        const e = await evaluateIssue(f.key, f.id);
        if (!e.record) return null;
        return {
          issueKey: f.key,
          // The processor's exact respond-by time; Jira's due date keeps only the day, which can read up to a day late.
          dueDate: e.record.dispute.respondBy ?? f.due,
          amount: e.record.dispute.amount,
          currency: e.record.dispute.currency,
          recommendation: e.verdict.recommendation,
          coverage: e.evaluation.coverage.label,
          // Unsupported networks have no Visa reason label; say why instead of leaving it blank.
          reasonLabel:
            e.evaluation.reasonLabel ??
            (e.record.dispute.network && !['visa', 'unknown'].includes(e.record.dispute.network)
              ? `${e.record.dispute.network.charAt(0).toUpperCase()}${e.record.dispute.network.slice(1)} dispute (not supported yet)`
              : e.record.dispute.processorReason),
          canSubmit: e.verdict.canSubmit,
        };
      }),
    );
    items.push(...batch.filter((b): b is QueueItem => b !== null));
  }
  return items;
}
