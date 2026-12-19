// What a surface may say about a dispute. The agent tools, the queue and the pages all ask here, so a record
// that cannot carry an answer has none anywhere, only a plain sentence that says why.

import { ALSO_AT_GATE, type ChallengeResult, type Finding } from './challenge/challenge';
import { OUTDATED_MESSAGE } from './record';
import { NETWORK_UNCONFIRMED } from './rubric/evaluate';
import { isSubmittedStatus } from './setup/workflow';
import { isOwnSearch } from './sources/item-key';
import type { Dispute, Evaluation, EvidenceItem, Source } from './types';
import type { Verdict } from './verdict';

/** Something a reader must know about the evidence: a few words for a table, and the full sentence. */
export interface Notice {
  label: string;
  text: string;
}

export const NO_ANSWER = 'No answer yet';

export const NOT_ALL_READ: Notice = { label: 'Not all read', text: 'The evidence has not all been read, so there is no answer yet.' };

interface Judged {
  evaluation: Evaluation;
  challenge: ChallengeResult;
  verdict: Verdict;
}

/**
 * The judgement as it may be shown. `answer` is null when there is none to give: a recommendation, coverage or
 * reason made from part of the evidence can be the opposite of the real one. A notice can also stand beside an
 * answer, when the answer holds but something about it must be said.
 */
export function whatToShow({ evaluation, challenge, verdict }: Judged): { answer: Judged; notice: Notice | null } | { answer: null; notice: Notice } {
  if (verdict.incomplete) return { answer: null, notice: NOT_ALL_READ };
  return { answer: { evaluation, challenge, verdict }, notice: null };
}

/** Where a dispute stands: still to be answered, sent and waiting for the network, or over. */
export type Standing = 'open' | 'submitted' | 'closed';

export const standingOf = (status: string, done: boolean): Standing => (done ? 'closed' : isSubmittedStatus(status) ? 'submitted' : 'open');

/** What is said of a dispute that is no longer open, in the same words everywhere. Null while it is open. */
export function notOpen(status: string, done: boolean): Notice | null {
  const standing = standingOf(status, done);
  if (standing === 'open') return null;
  return standing === 'submitted'
    ? { label: 'Already submitted', text: "This dispute was already submitted and waits for the network's answer." }
    : { label: 'Closed', text: `This dispute is closed (${status}), so there is nothing left to submit.` };
}

/** Ready to submit now. The evidence can still allow it after the dispute was submitted or closed (F-17). */
export const readyNow = (verdict: Pick<Verdict, 'canSubmit'>, standing: Standing): boolean => verdict.canSubmit && standing === 'open';

interface Blocked {
  dispute: Pick<Dispute, 'network'>;
  evaluation: Evaluation;
  findings: readonly Finding[];
  verdict: Pick<Verdict, 'recommendation' | 'canSubmit' | 'outdated' | 'why' | 'changed'>;
}

const networkUnknown = (dispute: Pick<Dispute, 'network'>) => (dispute.network ?? 'unknown') === 'unknown';
/** Only the sender can name the card network, so it is never listed among the items to add. */
const toAdd = (evaluation: Evaluation) => evaluation.blockers.filter((b) => b !== NETWORK_UNCONFIRMED);
const CONFIRM_NETWORK = 'Exhibita applies Visa rules, so submission is blocked until the network is confirmed as Visa. Resend the dispute event with the card brand.';

/**
 * Why the evidence does not allow submitting, for a dispute that has an answer other than Accept. Null when it
 * does. A network that cannot be judged comes before any finding, because resolving findings would not help.
 */
export function whyBlocked({ dispute, evaluation, findings, verdict }: Blocked): string | null {
  if (verdict.canSubmit) return null;
  if (verdict.outdated) return OUTDATED_MESSAGE;
  // A network or reason with no checklist has no required items to count, so never "0 of 0".
  if (!evaluation.supported) return `Exhibita cannot judge this dispute: ${evaluation.why} Submission is blocked until a person has reviewed it by hand.`;
  const missing = toAdd(evaluation);
  if (missing.length > 0) {
    const also = findings.flatMap((f) => (ALSO_AT_GATE[f.title] ? [`. ${f.title}, ${ALSO_AT_GATE[f.title]}`] : [])).join('');
    const add = `Evidence incomplete (${evaluation.coverage.met} of ${evaluation.coverage.total} required). Add: ${missing.join('; ')}${also}`;
    return networkUnknown(dispute) ? `${add}. The card network is not known either. ${CONFIRM_NETWORK}` : add;
  }
  const problems = findings.filter((f) => f.severity !== 'note').map((f) => f.title);
  const found = `Challenge found a problem to resolve before submitting: ${problems.join('; ') || verdict.why}`;
  if (!networkUnknown(dispute)) return found;
  return `Every required item is met, but the card network is not known. ${CONFIRM_NETWORK}${problems.length > 0 ? ` ${found}` : ''}`;
}

/**
 * The same in a few words for a table, where every item is met and something else stands in the way. Nothing does
 * when the answer is to accept.
 */
export function whatStopsIt({ dispute, evaluation, verdict }: Omit<Blocked, 'findings'>): string | null {
  if (verdict.canSubmit || verdict.recommendation === 'accept' || !evaluation.supported || toAdd(evaluation).length > 0) return null;
  if (verdict.outdated) return 'the evidence must be collected again';
  if (networkUnknown(dispute)) return 'the card network is not confirmed';
  return verdict.changed ? 'the challenge found a problem' : null;
}

/** The work items behind an incident's card: its own, unless it was deleted, and every dispute that moves a figure on it. */
interface Behind {
  incidentKey: string | null;
  movedBy: readonly string[];
}

/**
 * How many disputes behind an incident's figures a person cannot see. With any at all, every total, list and action
 * that covers the whole incident is withheld, because it would give them away.
 */
export const hiddenBehind = (incident: Pick<Behind, 'movedBy'>, seen: ReadonlySet<string>): number =>
  new Set(incident.movedBy.filter((key) => !seen.has(key))).size;

/**
 * Whether a person may know of this incident: they see its work item, or a dispute behind it. Anybody else is told
 * what they would be told if it did not exist. One whose work items were all deleted has nothing to hide, and its
 * refunds still have to be settled by somebody.
 */
export const knownTo = ({ incidentKey, movedBy }: Behind, seen: ReadonlySet<string>): boolean => {
  const about = [...(incidentKey === null ? [] : [incidentKey]), ...movedBy];
  return about.length === 0 || about.some((key) => seen.has(key));
};

const HIDDEN_TITLE = 'a title you cannot see';

/** Whether a source's title was written by somebody else, so that a reader may not be allowed to see it. */
export const hasOutsideTitle = (source: Source): boolean => !!source.title && ['jira', 'jsm', 'confluence'].includes(source.kind) && !isOwnSearch(source);

/**
 * A source whose address does not give its title away. Confluence ends a page's address with the title, so only the
 * part up to the page's id and the page version are kept. Any other form of address is dropped, not guessed at.
 */
function plainAddress(full: Source): Source {
  const { url, ...source } = full;
  if (!url || source.kind !== 'confluence') return full;
  const page = /^https:\/\/[^/?#]+\/wiki(?:\/spaces\/[^/?#]+)?\/pages\/(\d+)(?=[/?#]|$)/.exec(url);
  const version = /[?&]pageVersion=\d+/.exec(url)?.[0].slice(1);
  return page?.[1] === source.key ? { ...source, url: `${page[0]}${version ? `?${version}` : ''}` } : source;
}

/**
 * The evidence for one reader. Titles are changed here, before anything is judged or written from the evidence, so
 * finished text is never searched for one: a page called "Refund Policy" must not damage Exhibita's own words. No
 * rule reads a title (D-39), so the answer is the same.
 */
export const hideTitles = (evidence: readonly EvidenceItem[], maySee: (source: Source) => boolean): EvidenceItem[] =>
  evidence.map((e) => (hasOutsideTitle(e.source) && !maySee(e.source) ? { ...e, source: { ...plainAddress(e.source), title: HIDDEN_TITLE } } : e));

/** Evidence with no source titles at all, for text whose reader is not known or that cannot wait for a check. */
export const untitled = (evidence: readonly EvidenceItem[]): EvidenceItem[] =>
  evidence.map((e) => {
    const { title: _title, ...source } = plainAddress(e.source);
    return { ...e, source };
  });
