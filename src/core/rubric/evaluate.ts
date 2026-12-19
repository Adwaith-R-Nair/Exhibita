// Deterministic rubric evaluation and triage (D-01).
// Given a dispute and its evidence, decide for each requirement whether it is met, and
// recommend fight, accept or investigate. Reports coverage, never a win percentage (D-08).

import {
  minor,
  type CheckResult,
  type Coverage,
  type Dispute,
  type Evaluation,
  type EvidenceItem,
  type MinorUnits,
  type Reason,
  type Recommendation,
  type Requirement,
  type RubricContext,
  type StateMatch,
} from '../types';
import { chargeOfRefund } from '../collect/owed';
import { sameCurrency } from '../money';
import { meaningOf, provedLate } from './meaning';
import { chargedAmount, surelyIncludes } from './part';
import { checklistFor, networkName, visaCode } from './reasons';
import { describeState } from './states';

export interface EvaluateOptions {
  /** Orders at or above this amount need a signed proof of delivery, however little of them is disputed. Default $150. */
  signatureThreshold?: MinorUnits;
}

const DEFAULT_SIGNATURE_THRESHOLD = minor(15_000);

const matches = (e: EvidenceItem, sets: readonly StateMatch[] | undefined): boolean =>
  (sets ?? []).some((m) => m.type === e.type && m.states.includes(e.state));

/**
 * Types whose states are independent facets rather than mutually exclusive (review B3). A customer can
 * say "got it" and mention their bank in the same breath; only states a requirement lists in `opposes`
 * count against it.
 */
const FACET_TYPES: ReadonlySet<string> = new Set(['customer-message']);

/** A refund that is over is the same as no record of one, so it meets a requirement that having none meets. */
const sameAsNone = (e: EvidenceItem, req: Requirement): boolean => meaningOf(e) === 'over' && req.accepts.some((m) => m.type === e.type && m.states.includes('none'));

const relevantTypes = (req: Requirement): Set<string> =>
  new Set([...req.accepts, ...(req.concedes ?? []), ...(req.opposes ?? [])].map((m) => m.type));

export function checkRequirement(req: Requirement, evidence: readonly EvidenceItem[], ctx: RubricContext): CheckResult {
  const required = typeof req.required === 'function' ? req.required(ctx) : req.required;
  const types = relevantTypes(req);
  const candidates = evidence.filter((e) => types.has(e.type));

  const conceding = candidates.filter((e) => matches(e, req.concedes));
  // The first one is cited: what is on record for this charge before a refund on another one, then what still says
  // something before what is over, then proof from before the dispute before proof from after it.
  const elsewhere = (e: EvidenceItem) => e.type === 'refund' && !!ctx.chargeId && (chargeOfRefund(e, evidence) ?? ctx.chargeId) !== ctx.chargeId;
  const rank = (e: EvidenceItem) => (elsewhere(e) ? 4 : 0) + (meaningOf(e) === 'over' ? 2 : 0) + (provedLate(e, ctx.receivedAt) ? 1 : 0);
  const satisfying = candidates.filter((e) => matches(e, req.accepts) || sameAsNone(e, req)).sort((a, b) => rank(a) - rank(b));
  const satisfiedTypes = new Set(satisfying.map((e) => e.type));
  // Listed opposition always counts. For exclusive types, any other state of the type counts too, but it
  // only contradicts within a type that also has satisfying evidence: for alternatives, "3-D Secure not
  // attempted" does not contradict a requirement met by CE3.0 history.
  const listed = candidates.filter((e) => matches(e, req.opposes));
  const implicit = candidates.filter(
    (e) => !FACET_TYPES.has(e.type) && meaningOf(e) !== 'over' && !matches(e, req.accepts) && !matches(e, req.concedes) && !matches(e, req.opposes),
  );
  const opposing = [...listed, ...implicit];
  const contradicting = [...listed, ...implicit.filter((e) => satisfiedTypes.has(e.type))];

  let status: CheckResult['status'];
  let contradictions: EvidenceItem[];
  if (conceding.length > 0) {
    status = 'conceded';
    contradictions = [...conceding, ...opposing];
  } else if (satisfying.length > 0) {
    status = contradicting.length > 0 ? 'contradicted' : 'met';
    contradictions = contradicting;
  } else if (opposing.length > 0) {
    status = 'failed';
    contradictions = opposing;
  } else {
    status = 'missing';
    contradictions = [];
  }

  return {
    id: req.id,
    label: req.label,
    rule: req.rule,
    required,
    status,
    evidence: satisfying[0] ?? null,
    contradictions,
  };
}

function coverageOf(checks: readonly CheckResult[]): Coverage {
  const required = checks.filter((c) => c.required);
  const met = required.filter((c) => c.status === 'met').length;
  const total = required.length;
  let label: Coverage['label'];
  if (total === 0) label = 'Not assessed';
  else if (required.every((c) => c.status === 'missing')) label = 'Insufficient evidence';
  else if (met === total) label = 'Strong';
  else if (met / total >= 0.5) label = 'Partial';
  else label = 'Weak';
  return { met, total, label };
}

const cite = (e: EvidenceItem | undefined): string => (e ? ` (${e.source.key})` : '');

/** The fact that concedes a dispute, as the start of a sentence. */
function concession(e: EvidenceItem): string {
  switch (e.type) {
    case 'refund':
      return `Refund ${describeState(e.state)}`;
    case 'cancellation':
      return e.state === 'cancelled-before-charge' ? 'The customer cancelled before the charge' : `Cancellation: ${describeState(e.state)}`;
    case 'order-pair':
      return `This charge is ${describeState(e.state)}`;
    case 'incident':
      return `An incident is ${describeState(e.state)}`;
    default:
      return `${e.type.replaceAll('-', ' ').replace(/^./, (c) => c.toUpperCase())}: ${describeState(e.state)}`;
  }
}
/** Labels read in the middle of a sentence: "The promised credit" becomes "the promised credit", "3-D Secure" stays. */
const inSentence = (label: string): string => (/^[A-Z][a-z]/.test(label) ? label[0]!.toLowerCase() + label.slice(1) : label);
const list = (checks: readonly CheckResult[]): string => checks.map((c) => c.label).join('; ');

export function triage(checks: readonly CheckResult[], reason: Reason): { recommendation: Recommendation; why: string } {
  // Accept beats fight: if the evidence says the customer is right, no amount of other evidence matters.
  const conceded = checks.find((c) => c.status === 'conceded');
  if (conceded) {
    const e = conceded.contradictions[0];
    const what = e ? `${concession(e)}${cite(e)}` : conceded.label;
    return {
      recommendation: 'accept',
      why: `${what}. The customer is right on this point, so fighting would only add the dispute fee.`,
    };
  }

  const required = checks.filter((c) => c.required);
  const unmet = required.filter((c) => c.status !== 'met');
  if (unmet.length === 0) {
    return { recommendation: 'fight', why: `Every required item for "${reason.label}" is backed by evidence (${required.length} of ${required.length}).` };
  }
  if (unmet.length === required.length && unmet.every((c) => c.status === 'missing')) {
    return { recommendation: 'investigate', why: `Insufficient evidence: nothing found yet for ${unmet.map((c) => inSentence(c.label)).join('; ')}.` };
  }
  const conflicting = unmet.filter((c) => c.status === 'contradicted');
  if (conflicting.length > 0) {
    return { recommendation: 'investigate', why: `Evidence conflicts on: ${list(conflicting)}.` };
  }
  const against = unmet.filter((c) => c.status === 'failed');
  if (against.length > 0) {
    return { recommendation: 'investigate', why: `Evidence is against us on: ${list(against)}.` };
  }
  return { recommendation: 'investigate', why: `Still missing: ${list(unmet)}.` };
}

const day = (iso: string) => iso.slice(0, 10);

/** Blocks submission until the card network is known: Visa rules are only safe for Visa disputes. */
export const NETWORK_UNCONFIRMED = 'Card network confirmed as Visa';

export const CREDIT_DEFENSE_LABEL = 'Credit issued before the dispute';
const CREDIT_DEFENSE_ID = 'credit-issued';

/** The processor settled this refund on the disputed charge, by its own date, before the dispute arrived. */
export function settledInTime(dispute: Dispute, e: EvidenceItem): boolean {
  if (e.type !== 'processor-refund' || e.state !== 'settled' || e.meta?.settledAt === null) return false;
  return dispute.chargeId !== null && e.meta?.chargeId === dispute.chargeId && Date.parse(e.at) <= Date.parse(dispute.receivedAt);
}

interface Credit {
  id: string;
  refund: EvidenceItem;
  settled: EvidenceItem;
}

/**
 * A full credit, paid by the refund service before the dispute arrived and confirmed by the processor
 * (review B6): on the disputed charge itself, and settled there before the dispute, by the processor's own
 * date (F-08). In one refund or several, it must include the disputed money (part.ts): a refund of one part of
 * the charge is no answer to a dispute of another. Empty when there is none.
 */
function creditBeforeDispute(dispute: Dispute, evidence: readonly EvidenceItem[]): Credit[] {
  let paid = 0;
  const credits = evidence.flatMap((refund): Credit[] => {
    if (refund.type !== 'refund' || refund.state !== 'completed-before-dispute') return [];
    const id = refund.meta?.refundId;
    const amount = refund.meta?.amount;
    if (!id || amount === undefined) return [];
    const settled = evidence.find((e) => e.meta?.refundId === id && settledInTime(dispute, e));
    // Money in another currency, by either record, is not a credit for this dispute, whatever its number says.
    if (!settled || ![refund, settled].every((e) => sameCurrency(e.meta?.currency, dispute.currency))) return [];
    paid += amount;
    return [{ id, refund, settled }];
  });
  return surelyIncludes(chargedAmount(dispute, evidence), paid, dispute.amount) ? credits : [];
}

function notSupported(why: string, reasonCode: string | null = null, reasonLabel: string | null = null): Evaluation {
  return {
    supported: false,
    reasonKey: null,
    reasonCode,
    reasonLabel,
    checks: [],
    coverage: { met: 0, total: 0, label: 'Not assessed' },
    recommendation: 'investigate',
    why,
    canSubmit: false,
    blockers: [],
  };
}

export function evaluateDispute(
  dispute: Dispute,
  evidence: readonly EvidenceItem[],
  options: EvaluateOptions = {},
): Evaluation {
  // The rubrics are Visa rules. Other networks are not judged by them (review B9).
  const network = dispute.network ?? 'unknown';
  // Anything that is not Visa, rather than a list of names, so a new network cannot slip through.
  if (network !== 'visa' && network !== 'unknown') {
    // A plain label and the network's own code: its reason is never shown under a Visa code.
    const plain = checklistFor(dispute)?.label ?? dispute.processorReason;
    return notSupported(`${networkName(network)} disputes are not supported yet; review by hand.`, dispute.networkReasonCode ?? null, `${plain} (${networkName(network)}, not supported yet)`);
  }

  const reason = checklistFor(dispute);
  if (!reason) {
    const code = network === 'visa' ? visaCode(dispute.networkReasonCode) : null;
    return notSupported(code ? `${code} is not covered by a checklist yet, so a person should review it.` : 'This reason is not covered yet, so a person should review it.', code);
  }

  const ctx: RubricContext = {
    amount: minor(Math.max(dispute.amount, ...evidence.map((e) => e.meta?.orderAmount ?? 0))),
    signatureThreshold: options.signatureThreshold ?? DEFAULT_SIGNATURE_THRESHOLD,
    receivedAt: dispute.receivedAt,
    chargeId: dispute.chargeId,
  };
  let checks = reason.requirements.map((req) => checkRequirement(req, evidence, ctx));
  let { recommendation, why } = triage(checks, reason);

  // A full credit settled before the dispute answers it on its own: the other items are no longer needed, met or not.
  // A concession still wins.
  const credits = reason.creditDefense && recommendation !== 'accept' ? creditBeforeDispute(dispute, evidence) : [];
  const last = credits.at(-1);
  if (last) {
    const defense: CheckResult = {
      id: CREDIT_DEFENSE_ID,
      label: CREDIT_DEFENSE_LABEL,
      rule: 'A full refund paid before the dispute, and confirmed by the processor, means the customer already has their money back. That answers the dispute on its own.',
      required: true,
      status: 'met',
      // Of several refunds none is the full credit, but what the processor shows on the charge is.
      evidence: credits.length === 1 ? last.refund : last.settled,
      contradictions: [],
    };
    checks = [defense, ...checks.map((c) => ({ ...c, required: false }))];
    recommendation = 'fight';
    const chargeId = last.settled.meta?.chargeId;
    const paid =
      credits.length === 1
        ? `refund ${last.id} paid the full amount on ${day(last.refund.at)}`
        : `refunds ${credits.map((c) => c.id).join(', ')} paid the full amount, the last on ${day(credits.map((c) => c.refund.at).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1)!)}`;
    why = `${CREDIT_DEFENSE_LABEL}: ${paid}, and the processor confirms it${chargeId ? ` on charge ${chargeId}` : ''}.`;
  }

  const coverage = coverageOf(checks);
  const blockers = checks.filter((c) => c.required && c.status !== 'met').map((c) => c.label);
  const notes =
    network === 'visa'
      ? ['Judged against Visa dispute rules.']
      : ['The card network is unknown, so Visa dispute rules were applied. Check the network before submitting.'];
  // Visa rules can say what the evidence supports, but fighting under them is only safe once the network is
  // known to be Visa (review round 2). Accepting is safe whatever the network, so it stands.
  if (network !== 'visa' && recommendation === 'fight') {
    recommendation = 'investigate';
    why = `Under Visa rules the evidence supports fighting, but the card network is not confirmed. Confirm it is Visa before fighting. ${why}`;
    blockers.push(NETWORK_UNCONFIRMED);
  }

  return {
    supported: true,
    reasonKey: reason.key,
    // Visa's code only on a dispute known to be Visa; with the network unknown the label stands alone.
    reasonCode: network === 'visa' ? reason.code : null,
    reasonLabel: reason.label,
    checks,
    coverage,
    recommendation,
    why,
    canSubmit: recommendation === 'fight' && blockers.length === 0,
    blockers,
    notes,
  };
}
