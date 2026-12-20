// Puts the queued refund of a disputed order on hold, and says so on the dispute. Shared by intake and by a
// person's collection, because either may be the first to find out which orders a dispute is for.

import api, { route } from '@forge/api';
import { heldRefundNote } from '../core/cluster/plan';
import { refusedForGood } from '../core/intake/retry';
import { isWonStatus } from '../core/setup/workflow';
import { adfToText } from '../core/sources/adf';
import { addComment } from './jira-setup';
import { holdQueuedRefund } from './store';

// A retry can arrive after an upgrade. Recognise the complete previous wording for this order and incident.
const earlierHoldNote = (orderId: string, incidentKey: string) =>
  `This customer's queued refund is on hold to prevent a duplicate payment. It was queued for ${orderId} as a proactive refund after ${incidentKey}. If a dispute that is accepted or lost returns the same money, on the charge it refunds or on the other half of a payment taken twice, the refund is no longer owed. Otherwise it still is.`;

/**
 * Whether the dispute already carries this note. The comment itself is the record that it was posted, so a lost
 * answer or a crash cannot leave the two disagreeing. When that cannot be read it is posted: twice is better than never.
 */
async function noteThere(issueId: string, note: string, earlier: string): Promise<boolean> {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueId}/comment?orderBy=-created&maxResults=100`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return false;
    const { comments = [] } = (await res.json()) as { comments?: { body?: unknown }[] };
    return comments.some((c) => {
      const text = adfToText(c.body);
      return text.includes(note) || text.includes(earlier);
    });
  } catch {
    return false;
  }
}

/**
 * A customer refunded proactively who disputes anyway would be paid twice: hold the queued refund of each of
 * these orders. The dispute says so even if an earlier delivery, or queueing the refunds, held it first. Not once
 * the dispute is won, or the refund was released after it ended: a late call must not stop that one again.
 * Every order is tried before a failed hold is thrown, so the caller can try again (F-05). A failed note never
 * throws: the answer is false when asking again could still post it, and one Jira refuses for good is only logged.
 * It goes by id: the work item may be deleted by then, and its key lead to somebody's own (D-52).
 */
export async function holdRefundsFor(issue: { id: string; key: string; status: string; done: boolean }, disputeId: string, orderIds: readonly string[]): Promise<boolean> {
  if (isWonStatus(issue.status)) return true;
  const failures: unknown[] = [];
  let noted = true;
  for (const orderId of orderIds) {
    const held = await holdQueuedRefund(orderId, issue.done ? disputeId : null).catch((error: unknown) => void failures.push(error));
    if (!held) continue;
    const note = heldRefundNote(orderId, held.incidentKey);
    if (!held.newly && (await noteThere(issue.id, note, earlierHoldNote(orderId, held.incidentKey)))) continue;
    await addComment(issue.id, note, 'internal').catch((error: unknown) => {
      if (!refusedForGood(error)) noted = false;
      console.warn(`Could not note the held refund on ${issue.key}`, error);
    });
  }
  if (failures.length > 0) throw failures[0];
  return noted;
}
