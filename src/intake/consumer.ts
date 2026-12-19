// Queue consumer: turns a normalised dispute into a JSM work item with the dispute record attached.
// Idempotent on the processor's dispute id, because queues retry and processors redeliver.

import { InvocationError, InvocationErrorCode, type AsyncEvent } from '@forge/events';
import { kvs } from '@forge/kvs';
import { publishGlobal } from '@forge/realtime';
import { intakeKey } from '../core/intake/event';
import { canHeal, refusedForGood, retryDelaySeconds } from '../core/intake/retry';
import { plainAmount } from '../core/money';
import { collectionComplete, ordersOf, RECORD_PROPERTY_KEY, RECORD_SCHEMA_VERSION, withMissingFrom, type DisputeRecord } from '../core/record';
import { mirrorOf } from '../core/record-copy';
import { describeReason, findReason } from '../core/rubric/reasons';
import { nothingWasMade } from '../core/setup/ownership';
import { isSubmittedStatus } from '../core/setup/workflow';
import type { Dispute } from '../core/types';
import { getConfig } from '../lib/config';
import { findItemOf, isItemOf, type MadeItem } from '../lib/dispute-item';
import { createIssue, deleteIssue, getIssue, JiraError, findProject, pickIssueType, type IssueInfo } from '../lib/jira';
import { collectAndSave, newRun, orderOfCharge, withKnownOrders } from '../lib/collect';
import { holdRefundsFor } from '../lib/held-refund';
import { readStoredRecord, repairCopy, saveFirstRecord, storedRecordKey } from '../lib/records';
import { advanceClaim, claimDispute, creatingMarker, getDisputeClaim, parseMarker, pendingMarker, releaseDisputeClaim } from '../lib/store';
import { DEMO_LABEL } from '../lib/demo-label';
import { demoTarget, isCurrentDemoRun } from '../lib/seed';

export const DISPUTE_CREATED_CHANNEL = 'exhibita-dispute-created';

interface IntakeMessage {
  dispute: Dispute;
  raw: unknown;
  /** Set by the demo setup wizard, so "Remove demo data" can find these work items. */
  demo?: boolean;
  /** The setup run that sent a demo or test message. A real webhook message never has one (F-18). */
  demoRun?: string;
}

const money = (d: Dispute) => plainAmount(d.amount, d.currency);

/**
 * How long another delivery waits before taking over a claim (D-26). A claim that never reached the create
 * request is safe to take over soon: its worker must win a compare-and-set before it creates anything, and
 * loses it once someone has taken over. A claim past that point may have made a work item whose answer was
 * lost, and Jira's search index can trail a new work item, so it waits longer before searching and, only if
 * nothing is found, creating.
 */
export const CLAIMED_WAIT_MS = 60_000;
export const CREATING_WAIT_MS = 3 * 60_000;

/** Ask the queue to deliver this event again. Intake is idempotent, so a repeat only does what is missing. */
const retryLater = (seconds: number, retryData?: RetryData) =>
  new InvocationError({ retryAfter: Math.min(900, Math.max(5, Math.ceil(seconds))), retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST, ...(retryData ? { retryData } : {}) });

/**
 * Comes back with the event when only something on the work item is missing: its evidence, its copy of the record or
 * the note on a held refund. If the work item is deleted meanwhile, that retry must not make another.
 */
interface CollectOnly { collectOnly: true }

/**
 * Comes back with the event when this worker made a work item, another delivery took over meanwhile, and whether the
 * dispute now has another one could not be read, or this one could not be deleted. Nothing else leads to it.
 */
interface SecondItem { second: { id: string; key: string } }

type RetryData = CollectOnly | SecondItem;

/**
 * What to answer once everything else is done. A refund that could not be held comes first: it is asked for
 * whatever happened to the work item.
 */
function askAgain(retries: number | undefined, failed: { hold: boolean; item: boolean }): void | InvocationError {
  if (failed.hold) return retryLater(retryDelaySeconds(retries));
  if (failed.item) return retryLater(retryDelaySeconds(retries), { collectOnly: true });
}

/**
 * Read the evidence, and say whether a later delivery should. A run that a newer one overtook does not fail: it
 * returns the record as that one left it, which is incomplete while it is still reading, or if it failed. It may
 * also lack the order or card network this event came to fill in, and then its evidence was read without it, so the
 * next delivery fills that in and reads again. If nothing is missing by then, that delivery does nothing.
 */
async function collectNow(issue: { id: string; key: string }, record: DisputeRecord, projectKey: string): Promise<{ evidenceCount: number; askAgain: boolean }> {
  try {
    const left = await collectAndSave(issue, record, projectKey, newRun(), true);
    return { evidenceCount: left.evidence.length, askAgain: !collectionComplete(left) || withMissingFrom(left, record) !== left };
  } catch (error) {
    console.error(`Evidence collection failed for ${issue.key}`, error);
    return { evidenceCount: 0, askAgain: canHeal(error) };
  }
}

/**
 * Store a dispute's first record and return what is stored now, which another delivery may have put there. Null when
 * the demo it came from was removed meanwhile, and then no record is left: removal may already have swept the
 * records, or finished, and nothing would ever clear this one.
 */
async function saveUnlessRemoved(issue: { id: string; key: string }, fresh: DisputeRecord, demoRun: string | undefined): Promise<DisputeRecord | null> {
  // Removal deletes the work item too, so a failed save may only mean that.
  const saved = await saveFirstRecord(issue, fresh).then((stored) => ({ stored }), (error: unknown) => ({ error }));
  if (!(await isCurrentDemoRun(demoRun))) {
    await kvs.delete(storedRecordKey(issue.id));
    console.log(`Dropped dispute ${fresh.dispute.externalId}: its demo was removed while it was being taken in`);
    return null;
  }
  if ('error' in saved) throw saved.error;
  return saved.stored;
}

/**
 * The end of every delivery, whether it made the work item or found it. The ledger row, the stored record and the
 * copy on the work item must say the same, and the refunds of the orders the dispute is recorded on must wait. What
 * is missing from any of them is filled in from the others and from this event, the evidence is read again if that
 * changed the record or it was never read to the end, and the event is used up only when nothing is left to do.
 * A dispute that has been decided or sent to the network keeps the record it was decided on.
 */
async function finish(issue: Pick<IssueInfo, 'id' | 'key' | 'status' | 'done'>, stored: DisputeRecord, sent: DisputeRecord, projectKey: string, retry: AsyncEvent['retryContext']): Promise<void | InvocationError> {
  const { externalId } = stored.dispute;
  const failed = { hold: false, item: false };
  let record = withMissingFrom(stored, sent);
  try {
    const known = await withKnownOrders(stored, sent);
    record = known.record;
    failed.item = !(await holdRefundsFor(issue, externalId, known.orders));
  } catch (error) {
    // This must not stop the evidence being read; the event is asked for again at the end instead.
    failed.hold = true;
    console.error(`Could not settle the orders and queued refunds of ${externalId}; asking for the event again`, error);
  }
  const decided = issue.done || isSubmittedStatus(issue.status);
  if (!collectionComplete(stored) || (record !== stored && !decided)) {
    // If a source fails, the record stays incomplete, submission stays blocked (review A1), and the event is asked
    // for again unless that cannot help. The panel's "Collect evidence again" does the same by hand.
    const collected = await collectNow(issue, record, projectKey);
    // Once the work item is finished nothing waits for the evidence, so it is not asked for again.
    if (!issue.done && collected.askAgain) failed.item = true;
    console.log(`Recorded ${externalId} on ${issue.key} with ${collected.evidenceCount} evidence items`);
  } else if ((retry?.retryCount ?? 0) > 0) {
    // An earlier try failed, perhaps at the very last write. Not done for a webhook sent again, which would hide that
    // somebody changed the copy.
    await repairCopy(issue).catch((error: unknown) => {
      failed.item = true;
      console.error(`Could not write the copy of the record on ${issue.key}; asking for the event again`, error);
    });
  } else {
    console.log(`Dispute ${externalId} already recorded on ${issue.key}; nothing to rebuild`);
  }
  return askAgain(retry?.retryCount, failed);
}

/**
 * True when the ledger leads to this work item: how a worker tells "someone else took over" from "my own answer was
 * lost", or from another delivery having found this very work item. That one may have been moved since.
 */
async function ledgerLeadsTo(externalId: string, issue: { id: string; key: string }): Promise<boolean> {
  const at = (await getDisputeClaim(externalId))?.issueKey;
  if (!at || parseMarker(at)) return false;
  return at === issue.key || (await getIssue(at))?.id === issue.id;
}

/**
 * What becomes of a work item this worker made when the ledger row was no longer its to write. It stays if the ledger
 * leads to it all the same, and is deleted if the dispute has another. On a failure that may pass, the answer asks for
 * the event again with it: deleting it without knowing could take the dispute's only one.
 */
async function settleSecond(externalId: string, made: SecondItem['second'], retries: number | undefined, obsolete = false): Promise<'kept' | 'not kept' | 'recover' | InvocationError> {
  try {
    const at = (await getDisputeClaim(externalId))?.issueKey;
    if (at && !parseMarker(at)) {
      const winner = await getIssue(at);
      if (winner?.id === made.id) return 'kept';
      // A key can outlive its work item or be reused. Let intake claim the surviving one by id.
      if (!obsolete && (!winner || !(await isItemOf(winner, externalId)))) return 'recover';
    }
    await deleteIssue(made.id);
    console.warn(`Deleted ${made.key}: another delivery took over dispute ${externalId} and made its own work item`);
  } catch (error) {
    console.error(`Could not settle whether ${made.key} is a second work item of dispute ${externalId}`, error);
    if (!refusedForGood(error)) return retryLater(retryDelaySeconds(retries), { second: made });
  }
  return 'not kept';
}

export async function processIntake(event: AsyncEvent): Promise<void | InvocationError> {
  const { dispute: sent, raw, demo, demoRun } = event.body as unknown as IntakeMessage;
  const retries = event.retryContext?.retryCount;
  const retryData = event.retryContext?.retryData as RetryData | undefined;
  const obsolete = demoRun !== undefined && !(await isCurrentDemoRun(demoRun));
  let survivor: MadeItem | undefined;
  // Also when the demo it was made for is gone by now.
  if (retryData && 'second' in retryData) {
    const settled = await settleSecond(sent.externalId, retryData.second, retries, obsolete);
    if (typeof settled !== 'string') return settled;
    if (settled === 'recover') survivor = { issueId: retryData.second.id, issueKey: retryData.second.key };
  }
  // A demo message from a run that was removed, or replaced by a newer one, is dropped before anything is
  // claimed or written, and not retried: the demo it belonged to is gone (F-18).
  if (obsolete) {
    console.log(`Dropped dispute ${sent.externalId}: it belongs to a demo run that is no longer set up`);
    return;
  }
  if (retryData && 'collectOnly' in retryData) {
    // Only something on the work item is missing. If it was deleted meanwhile, the retry must not bring it back.
    const at = (await getDisputeClaim(sent.externalId))?.issueKey;
    const issue = at && !parseMarker(at) ? await getIssue(at) : null;
    if (!issue || !(await isItemOf(issue, sent.externalId))) {
      console.log(`Stopped asking for the event of ${sent.externalId} again: its work item is gone`);
      return;
    }
  }
  // A dispute may name only its charge. The order comes from the charge before anything is recorded, so its
  // queued refund is held and its customer is not offered another. A failed read asks for the event again.
  const chargeOrder = await orderOfCharge(sent.chargeId);
  const { since, ...target } = await demoTarget(demoRun);
  const config = { ...(await getConfig()), ...target };
  const recordOf = (dispute: Dispute): DisputeRecord => ({ schemaVersion: RECORD_SCHEMA_VERSION, dispute, evidence: [], raw, collectedAt: null });
  // This dispute already has a work item. If its stored record is missing (deleted, or created before D-11), rebuild
  // it from the authenticated webhook.
  const restore = async (issueId: string, fresh: DisputeRecord) => {
    const issue = await getIssue(issueId);
    // Deleted since it was found. Success would use the event up with no work item; the next delivery makes one.
    if (!issue) return retryLater(retryDelaySeconds(retries));
    const stored = (await readStoredRecord(issue.id)) ?? (await saveUnlessRemoved(issue, fresh, demoRun));
    if (stored) return finish(issue, stored, recordOf(sent), config.projectKey, event.retryContext);
  };

  // Only needed to make a work item. One made already is the dispute's, whichever project the settings name now.
  const project = await findProject(config.projectKey);
  const noProject = () => new Error(`Project ${config.projectKey} not found. Set the project on the Exhibita setup page.`);

  // A demo's project may have been removed with the ledger. Do not claim a new demo row.
  if (!project && demoRun !== undefined) throw noProject();

  // 1. Claim the dispute id atomically (review A4). Only one delivery can win the insert.
  let mine = pendingMarker();
  let creating: string | null = null;
  let requestSent = false;
  let recordedKey = false;
  /** What the ledger row had when this delivery took it over from an earlier one. */
  let takenFrom: string | null = null;
  let orders = ordersOf(null, null, sent.orderId, chargeOrder);
  const claimRow = { externalId: sent.externalId, ...orders, customerId: sent.customer, receivedAt: sent.receivedAt };
  // A row taken over may name an order this event does not, so it goes back to what it was and the next delivery can
  // take it over at once. Only one this delivery added is deleted.
  const giveUp = async () => {
    const markers = creating ? [mine, creating] : [mine];
    try {
      if (takenFrom === null) await releaseDisputeClaim(sent.externalId, markers);
      else for (const marker of markers) await advanceClaim(sent.externalId, marker, takenFrom);
    } catch (error) {
      console.error(`Could not give up the claim on ${sent.externalId}; the next delivery waits it out`, error);
    }
  };
  let claimed: boolean;
  try {
    claimed = await claimDispute(claimRow, mine);
  } catch (error) {
    // The insert may have taken effect with its answer lost. Nothing was created, so the claim must not block the retry.
    await giveUp();
    throw error;
  }
  if (!claimed) {
    const claim = await getDisputeClaim(sent.externalId);
    if (!claim) return retryLater(5); // released between the insert and the read
    // An earlier delivery may have known an order this one does not name.
    orders = ordersOf(null, claim, sent.orderId, chargeOrder);
    const marker = parseMarker(claim.issueKey);
    if (!marker && claim.issueKey) {
      const issue = await getIssue(claim.issueKey);
      if (issue && (await isItemOf(issue, sent.externalId, since))) {
        // It may have moved since: keep the row current.
        if (issue.key !== claim.issueKey) await advanceClaim(sent.externalId, claim.issueKey, issue.key);
        return restore(issue.id, recordOf({ ...sent, orderId: orders.orderId }));
      }
      // The work item was deleted, or is another dispute's that an earlier version filed this one on; take the row
      // over and create a new one.
    } else if (marker) {
      // Still pending: ask for the event again rather than reporting success, which would drop the dispute
      // if the worker holding it has died.
      const wait = (marker.creating ? CREATING_WAIT_MS : CLAIMED_WAIT_MS) - (Date.now() - marker.at);
      if (wait > 0) {
        console.log(`Dispute ${sent.externalId} is being created by another delivery; asking for it again`);
        return retryLater(wait / 1000 + 5);
      }
    }
    // Take over by compare-and-set on exactly the marker just read, so two deliveries cannot both take it.
    takenFrom = claim.issueKey ?? '';
    if (!(await advanceClaim(sent.externalId, takenFrom, mine))) return retryLater(5);
  }

  const fresh = recordOf({ ...sent, orderId: orders.orderId });
  const { dispute } = fresh;
  try {
    // 2. Before creating anything, look for a work item already made for this dispute: one from before the
    //    ledger existed, or one a worker made whose answer was lost. Reaching here after a takeover means
    //    the wait above has passed, which is what lets Jira's search index catch up. It stays in the project it
    //    is in, which the settings may have named when it was made.
    const seenKey = intakeKey(dispute.externalId);
    const previous = parseMarker(takenFrom);
    const existing = await findItemOf(dispute.externalId, survivor ?? await kvs.get<MadeItem>(seenKey), since, previous?.creating ? previous.at : undefined);
    if (existing) {
      if (!(await advanceClaim(dispute.externalId, mine, existing.key)) && !(await ledgerLeadsTo(dispute.externalId, existing))) return retryLater(5);
      return restore(existing.id, fresh);
    }

    // 3. Create the work item. First move the claim to its "creating" marker: it fails if another delivery
    //    took the claim over, in which case nothing is created. From the request on, the claim is never given up.
    if (!project) {
      // With the old item gone, its key would hide the retry from the setup page.
      // Keep this pending claim, including the original order, until a project is available.
      if (takenFrom !== null && !parseMarker(takenFrom)) takenFrom = null;
      throw noProject();
    }
    const reason = findReason(dispute.reasonCode);
    const issueType = await pickIssueType(project.id);
    creating = creatingMarker(mine);
    if (!(await advanceClaim(dispute.externalId, mine, creating))) {
      creating = null;
      return retryLater(5);
    }
    requestSent = true;
    const issue = await createIssue({
      projectId: project.id,
      issueTypeId: issueType.id,
      summary: `${money(dispute)} dispute: ${reason?.label ?? dispute.processorReason}${dispute.orderId ? ` on ${dispute.orderId}` : ''}`,
      description: [
        `Reason: ${describeReason(dispute)}`,
        `Amount: ${money(dispute)}`,
        `Respond by: ${dispute.respondBy ?? 'not given'}`,
        `Order: ${dispute.orderId ?? 'unknown'} · Customer: ${dispute.customer ?? 'unknown'}`,
        `Processor dispute: ${dispute.externalId}`,
      ].join('\n'),
      labels: ['exhibita', 'dispute', ...(demo ? [DEMO_LABEL] : [])],
      // The processor's respond-by date drives the queue: Jira's due date sorts and filters on it.
      ...(dispute.respondBy ? { duedate: dispute.respondBy.slice(0, 10) } : {}),
      // The dispute id is on the work item from creation, so a search can find it after a lost answer.
      properties: [{ key: RECORD_PROPERTY_KEY, value: mirrorOf(fresh) }],
    });
    // Record its key at once so nothing can create a second one. If the claim is no longer ours, another
    // delivery took over while this one was slow, and this work item is the duplicate.
    if (!(await advanceClaim(dispute.externalId, creating, issue.key).catch(() => false))) {
      const settled = await settleSecond(dispute.externalId, { id: issue.id, key: issue.key }, retries);
      if (settled === 'recover') return retryLater(5, { second: { id: issue.id, key: issue.key } });
      if (settled !== 'kept') return settled === 'not kept' ? retryLater(30) : settled;
    }
    recordedKey = true;
    await kvs.set(seenKey, { issueKey: issue.key, issueId: issue.id } satisfies MadeItem);
    const stored = await saveUnlessRemoved(issue, fresh, demoRun);
    if (!stored) {
      // Removal may be past the point where it would have found this one. The ledger row goes last, and only if it
      // is ours: a removal still going on finds the work item by it, and a newer demo may have the same dispute.
      await kvs.delete(seenKey);
      await deleteIssue(issue.id);
      await releaseDisputeClaim(dispute.externalId, [issue.key]);
      return;
    }

    // 4. Hold its refunds and collect its evidence straight away.
    const answer = await finish({ ...issue, status: '', done: false }, stored, recordOf(sent), config.projectKey, event.retryContext);
    // Everyone with the page open hears this, whatever they may see in Jira, so it names nothing: the page only
    // reloads on it. A missed one only means the page shows the dispute on its next load.
    await publishGlobal(DISPUTE_CREATED_CHANNEL, JSON.stringify({ at: Date.now() })).catch((e: unknown) => console.warn('Realtime publish failed', e));
    console.log(`Created ${issue.key} for dispute ${dispute.externalId}`);
    return answer;
  } catch (error) {
    // Give the claim up only if no work item can exist: no create request was sent, or Jira refused it (including
    // "slow down"). After anything else the work item may exist, and the retry must find it.
    // A pending real dispute without a project must remain visible to the admin.
    if ((project || takenFrom !== null) && (!requestSent || (error instanceof JiraError && nothingWasMade(error.status) && !recordedKey))) await giveUp();
    throw error;
  }
}
