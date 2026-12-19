// jira:workflowValidator on "Submit to network" (D-07). One rule: the stored evidence allows it, it was
// collected under the current rules, and a fresh look at the same sources, which writes nothing, still allows
// it. Anything else, an error or a source that is too slow included, blocks.

import { untitled, whyBlocked } from '../core/shown';
import { evaluateRecord, UNTRUSTED_RECORD_MESSAGE, verdictNow } from '../lib/evaluate-issue';
import { getIssueId } from '../lib/jira';
import { loadRecord, recordUnchanged } from '../lib/records';

interface ValidatorEvent {
  issue?: { key?: string; id?: string | number };
}

interface ValidatorResult {
  result: boolean;
  errorMessage?: string;
}

/**
 * Forge stops a validator after 25 seconds (the "runtime seconds" limit on its invocation limits page;
 * timeoutSeconds applies only to queues and schedules). This answers first, so the person gets a reason.
 */
const ANSWER_WITHIN_MS = 20_000;

const blocked = (errorMessage: string): ValidatorResult => ({ result: false, errorMessage });

export async function validateSubmit(event: ValidatorEvent | null | undefined): Promise<ValidatorResult> {
  const issueKey = event?.issue?.key;
  if (typeof issueKey !== 'string' || !issueKey) return blocked('Exhibita could not identify this work item, so submission is blocked.');

  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<ValidatorResult>((resolve) => {
    timer = setTimeout(() => resolve(blocked('Reading the evidence sources took too long, so submission is blocked. Try again in a minute.')), ANSWER_WITHIN_MS);
  });
  try {
    return await Promise.race([judge(issueKey, event?.issue?.id !== undefined ? String(event.issue.id) : undefined), tooSlow]);
  } catch (error) {
    console.error('Submit validator failed closed', error);
    return blocked('Exhibita could not check the evidence right now, so submission is blocked. Try again in a minute.');
  } finally {
    clearTimeout(timer);
  }
}

async function judge(issueKey: string, issueId: string | undefined): Promise<ValidatorResult> {
  // Only Exhibita's stored copy counts; the work item copy can be edited by anyone with edit rights (D-11).
  const id = issueId ?? (await getIssueId(issueKey));
  if (!id) return blocked(`${UNTRUSTED_RECORD_MESSAGE.none} Submission is blocked.`);
  const loaded = await loadRecord(issueKey, id);
  if (!loaded.record) return blocked(`${UNTRUSTED_RECORD_MESSAGE[loaded.trust === 'unverified' ? 'unverified' : 'none']} Submission is blocked.`);

  // Jira shows the message to whoever makes the transition, with no check of what they can open (A3). So the
  // reasons are written from evidence without titles: "INC-1", never "INC-1 (DNS)", and no text is searched for one.
  const { record } = loaded;
  const { evaluation, verdict, challenge } = await evaluateRecord({ ...record, evidence: untitled(record.evidence) });
  if (verdict.incomplete) {
    return blocked('Exhibita has not finished reading every evidence source for this dispute, so submission is blocked. Use "Collect evidence again" in the Exhibita panel, then try again.');
  }
  if (verdict.canSubmit) {
    // A customer can write in, or a refund be approved, between the collection and this moment (EV-8).
    if ((await verdictNow(record)).canSubmit) {
      if (loaded.asStored && await recordUnchanged(id, loaded.asStored)) return { result: true };
      return blocked('The evidence changed during this check. Review the latest evidence in the Exhibita panel before trying to submit again.');
    }
    return blocked('The records have changed since the evidence was collected, and they no longer support submitting. Use "Collect evidence again" in the Exhibita panel to see what changed.');
  }
  if (verdict.recommendation === 'accept') return blocked(`Exhibita recommends accepting this dispute: ${verdict.why} See the Exhibita panel.`);
  return blocked(whyBlocked({ dispute: record.dispute, evaluation, findings: challenge.findings, verdict }) ?? verdict.why);
}
