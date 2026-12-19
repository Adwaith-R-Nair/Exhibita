// Collect a dispute's evidence and save it to the record, one source at a time. After each source the
// record is saved and an event is published, so an open panel shows the evidence arriving (spec 5.3).
// Used on intake and by "Collect evidence again".

import { kvs, WhereConditions } from '@forge/kvs';
import { publishGlobal } from '@forge/realtime';
import { randomUUID } from 'node:crypto';
import { collectEvidence } from '../core/collect';
import { COLLECTOR_VERSION, ordersOf, withMissingFrom, type DisputeRecord } from '../core/record';
import { COLLECT_SOURCES, type CollectSource } from '../core/sources/types';
import type { EvidenceItem } from '../core/types';
import { buildCollectInput } from './collect-input';
import { holdRefundsFor } from './held-refund';
import { getIssue } from './jira';
import { readStoredRecord, saveRecord, storedRecordKey } from './records';
import { changeDisputeOrders, chargeFacts, getDisputeClaim } from './store';

export const EVIDENCE_CHANNEL = 'exhibita-evidence';

/**
 * What the panel hears: the source just read, or how the run ended. Everyone with a panel open hears it, so it names
 * no work item. `signal` is the dispute's own random value, which only its readers are given (signalOf).
 */
export interface EvidenceEvent {
  signal: string;
  stage: CollectSource | 'done' | 'failed';
  /** Which collection run this is, so the panel can ask for the evidence as it stood after this stage. */
  run: string;
}

/**
 * What app storage keeps about the latest run, in separate entries so that none can outgrow the 240 KiB a
 * Forge storage value may hold (D-32):
 *   progress:<issue>              which run is the latest. Every run rests on this one; only a run that starts writes it.
 *   progress:<issue>:<stage>      the evidence as it stood after that stage. The record only holds the newest
 *                                 state, and a panel's request can arrive after later stages were saved, so this
 *                                 lets it show what was known at the stage it heard about. Display only.
 *   progress:<issue>:final:<run>  the record that run finished with, so a run it overtook can put it back.
 *                                 The run is in the key, so no other run can ever replace it.
 *   progress:<issue>:signal       the random value its live events carry. Made once, and not part of the record, so
 *                                 the record still matches its copy and any pack built from it.
 */
export interface CollectProgress {
  run: string;
}
/**
 * The whole record, because the run may have found the order as well. One kept by an earlier version holds only the
 * evidence, and no collectedWith: then the record it is put back on must not have one either.
 */
type FinalRecord = { run: string } & Pick<DisputeRecord, 'evidence' | 'collectedAt'> & Partial<DisputeRecord>;

export const progressKey = (issueId: string) => `progress:${issueId}`;
const stageKey = (issueId: string, stage: CollectSource) => `${progressKey(issueId)}:${stage}`;
const finalPrefix = (issueId: string) => `${progressKey(issueId)}:final:`;
const finalKey = (issueId: string, run: string) => `${finalPrefix(issueId)}${run}`;

const signalKey = (issueId: string) => `${progressKey(issueId)}:signal`;

/** The value this dispute's live events carry, made if there is none yet. Null when storage fails: then nothing is announced. */
export async function signalOf(issueId: string): Promise<string | null> {
  try {
    const kept = await kvs.get<string>(signalKey(issueId));
    if (kept) return kept;
    // Of two callers at once the first one's value stays, and the other reads it.
    await kvs.set(signalKey(issueId), randomUUID(), { keyPolicy: 'FAIL_IF_EXISTS' }).catch(() => undefined);
    return (await kvs.get<string>(signalKey(issueId))) ?? null;
  } catch (e) {
    console.warn('Could not read what the live evidence events are known by', e);
    return null;
  }
}

/** The work item a progress entry belongs to, whichever of its entries it is. */
export const issueOfProgressKey = (key: string): string => key.split(':')[1] ?? '';

/** Delete everything kept about an issue's collection runs. The marker goes first, which stops a run still going on. */
export async function forgetProgress(issueId: string): Promise<void> {
  await kvs.delete(progressKey(issueId));
  await Promise.all([signalKey(issueId), ...COLLECT_SOURCES.map((stage) => stageKey(issueId, stage))].map((key) => kvs.delete(key)));
  for (;;) {
    // Read from the start each time: what was listed has just been deleted.
    const page = await kvs.query().where('key', WhereConditions.beginsWith(finalPrefix(issueId))).limit(20).getMany();
    await Promise.all(page.results.map((r) => kvs.delete(r.key)));
    if (!page.nextCursor || page.results.length === 0) return;
  }
}

export async function readProgress(issueId: string, run: string, stage: CollectSource): Promise<EvidenceItem[] | null> {
  const at = await kvs.get<{ run: string; evidence: EvidenceItem[] }>(stageKey(issueId, stage));
  return at?.run === run ? at.evidence : null;
}

/** Change one of the entries a run can do without. The record itself is saved separately, so a failure never stops the run. */
async function bestEffort(what: string, change: () => Promise<void>): Promise<void> {
  try {
    await change();
  } catch (e) {
    console.warn(`Could not ${what}`, e);
  }
}

async function announce(signal: string | null, about: Omit<EvidenceEvent, 'signal'>): Promise<void> {
  // A missed message only means the panel refreshes on its next load, so never fail collection over it.
  if (signal === null) return;
  const event: EvidenceEvent = { signal, ...about };
  await publishGlobal(EVIDENCE_CHANNEL, JSON.stringify(event)).catch((e: unknown) => console.warn('Realtime publish failed', e));
}

/** A new run's id. It begins with the time the run started, so a panel can tell which of two runs is newer. */
export const newRun = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/** Thrown inside a run when a newer one has started, or the dispute was removed: this one stops, and neither saves nor announces. */
class SupersededError extends Error {}

/** How often the ledger's orders are tried again when another run changes them at the same moment. */
const LEDGER_TRIES = 5;

/**
 * Bring the ledger and the stored record to the same orders, from everything that is known now: the record, the
 * ledger, the event being delivered (`sent`) and the processor's charge. The ledger is written here, and what it
 * says afterwards is what the record gets, so two deliveries naming different orders settle on one. The caller
 * stores the record. `orders` are all the orders the dispute is recorded on, whose refunds must wait.
 * The one place this is decided, for every delivery and every collection a person starts.
 */
export async function withKnownOrders(stored: DisputeRecord, sent: DisputeRecord = stored): Promise<{ record: DisputeRecord; orders: string[] }> {
  const { externalId, orderId: recorded } = stored.dispute;
  const record = withMissingFrom(stored, sent);
  const chargeOrder = await orderOfCharge(record.dispute.chargeId);
  for (let n = 0; n < LEDGER_TRIES; n += 1) {
    const ledger = await getDisputeClaim(externalId);
    const known = ordersOf(recorded, ledger, record.dispute.orderId, chargeOrder);
    if (!ledger || (known.orderId === ledger.orderId && known.chargeOrderId === ledger.chargeOrderId)) {
      return {
        record: known.orderId === record.dispute.orderId ? record : { ...record, dispute: { ...record.dispute, orderId: known.orderId } },
        orders: [known.orderId, known.chargeOrderId].filter((o): o is string => !!o),
      };
    }
    await changeDisputeOrders(externalId, ledger, known);
  }
  throw new Error(`The orders of dispute ${externalId} kept changing while they were being recorded`);
}

/** The order the processor has this charge on, or null when there is no charge or no record of it. */
export const orderOfCharge = async (chargeId: string | null): Promise<string | null> => (chargeId ? ((await chargeFacts([chargeId])).get(chargeId)?.orderId ?? null) : null);

/** The same for a collection: the refunds are held before any evidence is read, so a run that fails here is tried again whole. */
async function settleOrders(issueId: string, given: DisputeRecord): Promise<DisputeRecord> {
  const { record, orders } = await withKnownOrders(given);
  const issue = orders.length > 0 ? await getIssue(issueId) : null;
  // A note that could not be posted does not stop the collection; collecting again, or the next delivery, posts it.
  if (issue) await holdRefundsFor(issue, record.dispute.externalId, orders);
  return record;
}

/**
 * Read every source again and save the result. The record is marked incomplete before anything is read, so a
 * source that fails, or a read still going on, leaves submission blocked rather than resting on the last
 * run's evidence (F-06). When two runs overlap, only the one that started last may write (F-06).
 * Intake has settled the orders itself just before (`ordersSettled`), so a refund it could not hold does not stop
 * the evidence being read.
 */
export async function collectAndSave(issue: { id: string; key: string }, given: DisputeRecord, disputesProjectKey: string, run = newRun(), ordersSettled = false): Promise<DisputeRecord> {
  let record = given;
  const latestRun = async () => (await kvs.get<CollectProgress>(progressKey(issue.id)))?.run;
  const finalOf = async (of: string | undefined) => (of ? await kvs.get<FinalRecord>(finalKey(issue.id, of)) : undefined);
  const dropFinal = (of: string) => bestEffort(`delete the finished evidence of run ${of}`, () => kvs.delete(finalKey(issue.id, of)));
  const previous = await latestRun();
  await kvs.set(progressKey(issue.id), { run } satisfies CollectProgress);
  const signal = await signalOf(issue.id);
  // From here the earlier run is no longer the latest, so nothing will ask for what it finished with.
  if (previous) await dropFinal(previous);
  /**
   * Stop if a newer run has started, or finished. This run's last write may have landed on top of the newer
   * one's, so the record is set to what that run has reached: its finished evidence, or incomplete while it is
   * still reading (T7). That write can itself be overtaken, so it is repeated until nothing changed meanwhile.
   */
  const yieldIfOvertaken = async (next: DisputeRecord) => {
    let latest = await latestRun();
    if (latest === run) return;
    let final = await finalOf(latest);
    for (;;) {
      // No latest run at all: the dispute was removed, so there is nothing to put back.
      if (latest === undefined) throw new SupersededError();
      const { run: _run, ...finished } = final ?? { run: '', ...next, collectedAt: null };
      await saveRecord(issue, { ...record, collectedWith: undefined, ...finished });
      const now = await latestRun();
      const finalNow = await finalOf(now);
      if (now === latest && !final === !finalNow) break;
      latest = now;
      final = finalNow;
    }
    await dropFinal(run);
    throw new SupersededError();
  };
  /** Save a record as this run: checked before, because a newer run may have started, and after, because the write may have landed late. */
  const save = async (next: DisputeRecord) => {
    if ((await latestRun()) !== run) throw new SupersededError();
    // A save that fails may have written the stored copy already, so it looks too.
    await saveRecord(issue, next).catch(async (e: unknown) => {
      await yieldIfOvertaken(next);
      throw e;
    });
    await yieldIfOvertaken(next);
  };
  try {
    // Every caller stored the record first, so without one it was removed as this run started.
    const stored = await readStoredRecord(issue.id);
    if (!stored) throw new SupersededError();
    // The caller may have read the record before another delivery filled in what it lacked.
    record = withMissingFrom(record, stored);
    await save({ ...record, collectedAt: null });
    if (!ordersSettled) record = await settleOrders(issue.id, record);
    return await readAndSave(issue, record, disputesProjectKey, run, signal, { save, yieldIfOvertaken, latestRun });
  } catch (error) {
    if (!(error instanceof SupersededError)) {
      // A panel watching this run would otherwise wait for an end that never comes. A newer run speaks for itself.
      await bestEffort(`say that run ${run} failed`, async () => {
        if ((await latestRun()) === run) await announce(signal, { stage: 'failed', run });
      });
      throw error;
    }
    console.log(`Collection ${run} on ${issue.key} stopped: a newer one took over, or the record was removed`);
    const stored = await readStoredRecord(issue.id);
    if (stored && (await latestRun()) !== undefined) return stored;
    // Only removal deletes the marker or the record. What this run wrote after that would never be cleared.
    await kvs.delete(storedRecordKey(issue.id));
    await forgetProgress(issue.id);
    return { ...record, collectedAt: null };
  }
}

async function readAndSave(
  issue: { id: string; key: string },
  record: DisputeRecord,
  disputesProjectKey: string,
  run: string,
  signal: string | null,
  { save, yieldIfOvertaken, latestRun }: {
    save: (next: DisputeRecord) => Promise<void>;
    yieldIfOvertaken: (next: DisputeRecord) => Promise<void>;
    latestRun: () => Promise<string | undefined>;
  },
): Promise<DisputeRecord> {
  const input = await buildCollectInput(record.dispute, disputesProjectKey, async (partial, stage) => {
    const evidence = collectEvidence(partial);
    if ((await latestRun()) !== run) throw new SupersededError();
    await bestEffort(`keep the ${stage} evidence of run ${run} for display`, () => kvs.set(stageKey(issue.id, stage), { run, evidence }));
    await save({ ...record, evidence, collectedAt: null });
    await announce(signal, { stage, run });
  });
  const next: DisputeRecord = { ...record, evidence: collectEvidence(input), collectedAt: new Date().toISOString(), collectedWith: COLLECTOR_VERSION };
  await save(next);
  // Keep the finished evidence, which also tells an older run that this one finished, then look again: the older
  // run's write may have landed after ours while it could not know that yet, and left the record incomplete.
  const final: FinalRecord = { run, ...next };
  await bestEffort(`keep the finished evidence of run ${run}`, () => kvs.set(finalKey(issue.id, run), final));
  await yieldIfOvertaken(next);
  if ((await readStoredRecord(issue.id))?.collectedAt === null) await save(next);
  await announce(signal, { stage: 'done', run });
  return next;
}
