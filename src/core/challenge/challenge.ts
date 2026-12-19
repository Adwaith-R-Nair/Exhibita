// "Challenge this": a deterministic red team that looks for reasons our own case is weaker than the
// rubric alone suggests. It never invents evidence and never claims causation without a link.

import { chargeOfRefund, coverage, owedRefunds } from '../collect/owed';
import { asksForCredit } from '../collect/pairs';
import { formatAmount, sameCurrency } from '../money';
import { settledInTime } from '../rubric/evaluate';
import { meaningOf, provedLate } from '../rubric/meaning';
import { contradictingMessages, refundClaims } from '../rubric/messages';
import { chargedAmount, surelyIncludes } from '../rubric/part';
import { describeState } from '../rubric/states';
import { isOwnSearch } from '../sources/item-key';
import type { Dispute, Evaluation, EvidenceItem, Recommendation } from '../types';

export type ChallengeRule =
  | 'refund-not-settled'
  | 'charge-credited'
  | 'credit-unconfirmed'
  | 'charge-unknown'
  | 'charge-mismatch'
  | 'refund-outstanding'
  | 'refund-on-another-charge'
  | 'refund-exceeds-dispute'
  | 'refund-for-another-part'
  | 'refund-claimed-unrecorded'
  | 'currency-differs'
  | 'incident-linked'
  | 'customer-contradicts'
  | 'message-unconfirmed'
  | 'message-unreadable'
  | 'delivery-mismatch'
  | 'evidence-after-dispute'
  | 'evidence-undated'
  | 'policy-not-in-force'
  | 'incident-overlap-unlinked'
  | 'person-must-check';

/**
 * decisive: the customer is right on this point (the rubric concedes it too).
 * weakens: a fight is no longer safe without a person looking.
 * note: worth knowing, changes nothing.
 */
export type Severity = 'decisive' | 'weakens' | 'note';

export interface Finding {
  rule: ChallengeRule;
  severity: Severity;
  title: string;
  detail: string;
  evidence: EvidenceItem[];
}

export interface SupportItem {
  label: string;
  evidence: EvidenceItem;
}

export interface ChallengeResult {
  /** The case against us, most serious first. */
  findings: Finding[];
  /** The case for us: requirements met, each with the evidence that meets it. */
  support: SupportItem[];
  recommendation: Recommendation;
  why: string;
  /** True when the challenge changed the rubric's recommendation. */
  changed: boolean;
}

const SEVERITY_ORDER: Record<Severity, number> = { decisive: 0, weakens: 1, note: 2 };

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};
const day = (iso: string) => iso.slice(0, 10);
/** Each source once: one order can be the source of several items. */
const keys = (items: readonly EvidenceItem[]) => [...new Set(items.map((e) => e.source.key))];

type Rule = (d: Dispute, evidence: readonly EvidenceItem[], evaluation: Evaluation) => Finding[];

const OUTSTANDING: Record<string, { severity: Severity; title: string; detail: string }> = {
  'approved-not-completed': {
    severity: 'decisive',
    title: 'A refund was approved but never paid',
    detail: 'The customer was promised their money and never got it, so they are right to dispute.',
  },
  'partial-approved-not-completed': {
    severity: 'weakens',
    title: 'Part of the amount is still owed as a refund',
    detail: 'The customer is owed part of what they disputed. A person should decide whether to refund that part and fight the rest.',
  },
  initiated: {
    severity: 'weakens',
    title: 'A refund is in progress',
    detail: 'If it completes, fighting would risk refunding twice.',
  },
  // Never decisive: nobody has agreed to pay it.
  requested: {
    severity: 'weakens',
    title: 'A refund request is waiting for a decision',
    detail: 'Whether the customer is owed this money has not been decided, so a person should decide it before this dispute is answered.',
  },
};

const refundOutstanding: Rule = (_d, evidence) =>
  evidence
    .filter((e) => e.type === 'refund' && OUTSTANDING[e.state])
    .map((e) => {
      const o = OUTSTANDING[e.state]!;
      return {
        rule: 'refund-outstanding',
        severity: o.severity,
        title: o.title,
        detail: `Refund ${describeState(e.state)} (${e.source.key}). ${o.detail}`,
        evidence: [e],
      };
    });

/**
 * Accepting a dispute returns the disputed amount once. When the refunds still owed on the payment come to
 * more than that, accepting would cancel or leave out money the customer is owed, so a person decides.
 */
const refundExceedsDispute: Rule = (d, evidence) => {
  const { tooLarge, covered } = coverage(owedRefunds(evidence, d.chargeId), d.amount, d.currency);
  if (tooLarge.length === 0) return [];
  const owed = [...covered, ...tooLarge].reduce((sum, r) => sum + (r.amount ?? 0), 0);
  return [
    {
      rule: 'refund-exceeds-dispute',
      severity: 'weakens',
      title: 'A refund still owed is larger than the dispute',
      detail: `${tooLarge.map((r) => r.id).join(', ')} ${tooLarge.length === 1 ? 'is' : 'are'} still owed, and the refunds still owed come to ${formatAmount(owed, d.currency)}, more than the disputed ${formatAmount(d.amount, d.currency)}. Accepting would return only ${formatAmount(d.amount, d.currency)}, so a person should decide how to settle the rest.`,
      evidence: tooLarge.flatMap((r) => r.evidence),
    },
  ];
};

/**
 * A dispute of part of a charge, with a refund still owed on it. Accepting returns the disputed part, which may not
 * be the part that is owed, and would then settle a refund the customer should still get. A dispute that asks for a
 * missing credit asks for the one that is owed, so there the two are the same money.
 */
const refundForAnotherPart: Rule = (d, evidence) => {
  const charged = chargedAmount(d, evidence);
  const owed = owedRefunds(evidence, d.chargeId);
  if (charged <= d.amount || asksForCredit(d) || coverage(owed, d.amount, d.currency).tooLarge.length > 0) return [];
  const items = [...owed.flatMap((r) => r.evidence), ...evidence.filter((e) => e.type === 'refund' && e.state === 'voided-replaced-by-proactive-refund')];
  if (items.length === 0) return [];
  const ids = [...new Set(items.map((e) => e.meta?.refundId ?? e.source.key))];
  return [
    {
      rule: 'refund-for-another-part',
      severity: 'weakens',
      title: 'The refund still owed may be for another part of the charge',
      detail: `The dispute is for ${formatAmount(d.amount, d.currency)} of the ${formatAmount(charged, d.currency)} charged, and ${ids.join(', ')} ${ids.length === 1 ? 'is' : 'are'} still owed on the same charge. The records do not show whether both are about the same part, so a person should check before this dispute is accepted or fought.`,
      evidence: items,
    },
  ];
};

const onDisputedCharge = (d: Dispute, e: EvidenceItem) => !d.chargeId || !e.meta?.chargeId || e.meta.chargeId === d.chargeId;

/**
 * The amounts this dispute would be set against that are in another currency: anything on its charge, and
 * every refund that counts as owed here, which for Charged twice can be on the other half of the pair.
 */
function inAnotherCurrency(d: Dispute, evidence: readonly EvidenceItem[]): EvidenceItem[] {
  const owed = new Set(owedRefunds(evidence, d.chargeId).flatMap((r) => r.evidence));
  return evidence.filter((e) => !sameCurrency(e.meta?.currency, d.currency) && (onDisputedCharge(d, e) || owed.has(e)));
}

/** Amounts in different currencies are never compared: the dispute and what it is set against must agree. */
const currencyDiffers: Rule = (d, evidence) => {
  const off = inAnotherCurrency(d, evidence);
  if (off.length === 0) return [];
  const names = [...new Set(off.map((e) => `${e.meta!.refundId ?? e.meta!.chargeId ?? e.source.key} in ${e.meta!.currency!.toUpperCase()}`))];
  return [
    {
      rule: 'currency-differs',
      severity: 'weakens',
      title: 'The currencies do not match',
      detail: `The dispute is in ${d.currency.toUpperCase()} but ${names.join(', ')}, so the amounts cannot be compared and a person should decide.`,
      evidence: off,
    },
  ];
};

/**
 * "No refund on record" is not the same as no refund being owed when the customer wrote that one was
 * promised, or never arrived, so a person reads it, whatever the reason. A recorded decline under the policy
 * is a different state and still defends. What the customer wrote is an inference, never a record.
 */
const refundClaimedUnrecorded: Rule = (d, evidence) => {
  const refunds = evidence.filter((e) => e.type === 'refund');
  if (refunds.length === 0 || !refunds.every((e) => e.state === 'none' || !onDisputedCharge(d, e))) return [];
  const states = refundClaims(d);
  const said = evidence.filter((e) => e.type === 'customer-message' && states.includes(e.state));
  if (said.length === 0) return [];
  const quotes = said.map((e) => `"${e.meta?.quote ?? describeState(e.state)}" (${e.source.key})`);
  return [
    {
      rule: 'refund-claimed-unrecorded',
      severity: 'weakens',
      title: 'The customer wrote about a refund that is not on record',
      detail: `No refund is on record for the disputed charge, but the customer wrote ${quotes.join('; ')}. These are inferences from the customer's own words. A person should read them before fighting.`,
      evidence: said,
    },
  ];
};

/** What one processor item says reached the card. */
const creditOf = (e: EvidenceItem): number => (e.type !== 'processor-refund' ? 0 : e.state === 'settled' ? (e.meta?.amount ?? 0) : (e.meta?.credited ?? 0));

/** What the processor has already refunded on the disputed charge, in minor units. */
const creditedOn = (d: Dispute, evidence: readonly EvidenceItem[]): number => evidence.filter((e) => onDisputedCharge(d, e)).reduce((sum, e) => sum + creditOf(e), 0);

function creditSentence(d: Dispute, evidence: readonly EvidenceItem[]): string {
  const foreign = evidence.find((e) => onDisputedCharge(d, e) && creditOf(e) > 0 && !sameCurrency(e.meta?.currency, d.currency));
  if (foreign) return `The processor already shows money refunded on the disputed charge in ${foreign.meta!.currency!.toUpperCase()}, and the dispute is in ${d.currency.toUpperCase()}. The amounts cannot be compared, so a person should decide.`;
  const credited = creditedOn(d, evidence);
  const shown = formatAmount(credited, d.currency);
  const left = d.amount - credited;
  // The credit can be for one refund and the dispute about another that was not paid, or was sent and never
  // arrived. A refund paid in part is not "another": the credit is its own.
  const open = owedRefunds(evidence, d.chargeId).filter((r) => !r.evidence.some((e) => e.state === 'partially-settled')).map((r) => r.id);
  if (left <= 0 && open.length > 0) {
    return `The processor already shows ${shown} refunded on the disputed charge, and ${open.join(', ')} on the same charge ${open.length === 1 ? 'is' : 'are'} still unpaid. A person should check which of them this dispute is about before accepting or fighting it.`;
  }
  const charged = chargedAmount(d, evidence);
  if (charged > d.amount && !surelyIncludes(charged, credited, d.amount)) {
    return `The processor already shows ${shown} refunded of the ${formatAmount(charged, d.currency)} charged. The records do not show whether the disputed ${formatAmount(d.amount, d.currency)} is part of that, so a person should decide.`;
  }
  return left > 0
    ? `The processor already shows ${shown} of the disputed ${formatAmount(d.amount, d.currency)} refunded, which leaves ${formatAmount(left, d.currency)}. Accepting would return the whole amount again, so a person should decide.`
    : `The processor already shows ${shown} refunded on the disputed charge. Accepting would pay the customer twice, so a person should decide.`;
}

/**
 * Part of the money reached the card, or a credit is there that no refund record explains (F-03, F-04).
 * Neither is "no refund", and neither makes the customer right about the whole amount.
 */
const chargeCredited: Rule = (d, evidence) => {
  const items = evidence.filter((e) => e.type === 'processor-refund' && (e.state === 'partially-settled' || e.state === 'settlement-unclear' || e.state === 'credited-unmatched') && onDisputedCharge(d, e));
  if (items.length === 0) return [];
  return [{ rule: 'charge-credited', severity: 'weakens', title: 'The processor already refunded some or all of this charge', detail: creditSentence(d, evidence), evidence: items }];
};

/**
 * The refund service says the customer was paid before the dispute, but the processor does not bear that out:
 * it has no such charge, settled too late or with no date, or paid another charge or less than the dispute
 * (F-08, F-09). A record only one side holds is not a defense.
 */
const creditUnconfirmed: Rule = (d, evidence, evaluation) => {
  // Where the refund itself is the answer to the dispute, it must be confirmed on this charge, in full.
  const met = evaluation.checks.some((c) => c.id === 'credit-processed' && c.status === 'met');
  const backing = evidence.filter((e) => e.type === 'refund' && ['helps', 'nothing-against', 'over'].includes(meaningOf(e)));
  const own = backing.filter((e) => !d.chargeId || (chargeOfRefund(e, evidence) ?? d.chargeId) === d.chargeId);
  // With nothing recorded for this charge, the defense rests on another one, which says nothing about this dispute.
  const elsewhere = met && own.length === 0;
  const relies = met && own.some((e) => e.state === 'completed-before-dispute');
  const claims = new Set(evidence.filter((e) => e.type === 'refund' && e.state === 'completed-before-dispute').map((e) => e.meta?.refundId));
  // No processor item for a refund means the processor has not been read yet, which is not a finding.
  const answers = evidence.filter((e) => e.type === 'processor-refund' && e.meta?.refundId && claims.has(e.meta.refundId));
  const finding = (items: EvidenceItem[], detail: string, title = 'The processor does not confirm the refund'): Finding => ({ rule: 'credit-unconfirmed', severity: 'weakens', title, detail, evidence: items });

  const found = answers.flatMap((e) => {
    const refundId = e.meta!.refundId!;
    if (e.state === 'charge-not-found') return [finding([e], `The refund service marked ${refundId} as sent, but the processor has no record of the charge ${e.meta?.chargeId}, so nothing confirms the money reached the card.`)];
    // A part refund on the disputed charge has its own finding (chargeCredited); one on another charge does not.
    if ((e.state === 'partially-settled' || e.state === 'unpaid-on-another-charge') && elsewhere && !onDisputedCharge(d, e)) return [finding([e], `${refundId} was not paid in full, and is for charge ${e.meta?.chargeId}, not on the disputed charge ${d.chargeId}.`)];
    if (e.state !== 'settled' || settledInTime(d, e)) return [];
    if (!onDisputedCharge(d, e)) return elsewhere ? [finding([e], `${refundId} was paid on charge ${e.meta?.chargeId}, not on the disputed charge ${d.chargeId}.`)] : [];
    if (!d.chargeId) return relies ? [finding([e], `The dispute does not name a charge, so ${refundId} cannot be matched to it.`)] : [];
    return [finding([e], e.meta?.settledAt === null ? `The processor shows ${refundId} as refunded but gives no date, so it cannot be placed before the dispute.` : `The processor settled ${refundId} on ${day(e.at)}, after the dispute arrived on ${day(d.receivedAt)}.`)];
  });
  if (found.length === 0 && elsewhere) {
    const ids = backing.map((e) => e.meta?.refundId ?? e.source.key).join(', ');
    return [finding(backing, `The only refund on record (${ids}) is for another charge, so it does not answer a dispute about charge ${d.chargeId}.`)];
  }
  const paidHere = answers.filter((e) => onDisputedCharge(d, e));
  if (found.length > 0 || !relies || paidHere.length === 0 || paidHere.some((e) => e.state !== 'settled' || !sameCurrency(e.meta?.currency, d.currency))) return found;
  const paid = paidHere.reduce((sum, e) => sum + creditOf(e), 0);
  const charged = chargedAmount(d, evidence);
  if (paid >= d.amount && !surelyIncludes(charged, paid, d.amount)) {
    return [finding(paidHere, `The refunds paid before the dispute come to ${formatAmount(paid, d.currency)} of the ${formatAmount(charged, d.currency)} charged. The records do not show whether the disputed ${formatAmount(d.amount, d.currency)} is the part that was refunded.`, 'Only part of the charge was refunded')];
  }
  return paid >= d.amount ? [] : [finding(paidHere, `The refunds paid before the dispute come to ${formatAmount(paid, d.currency)}, less than the disputed ${formatAmount(d.amount, d.currency)}.`)];
};

/**
 * The processor has no record of the disputed charge, so whether the customer already has the money back
 * cannot be checked. A fight on that could be wrong, and so could an accept: a person looks first (D-28).
 */
const chargeUnknown: Rule = (_d, evidence) =>
  evidence
    .filter((e) => e.type === 'processor-refund' && e.state === 'charge-unknown')
    .map((e) => ({ rule: 'charge-unknown', severity: 'weakens', title: 'The disputed charge is not in the processor\'s records', detail: `${e.note ?? ''} So Exhibita cannot check whether it was already refunded.`.trim(), evidence: [e] }));

/** The disputed charge is on another order, or took less than is disputed, so the evidence does not fit the dispute. */
const chargeMismatch: Rule = (_d, evidence) =>
  evidence
    .filter((e) => e.type === 'processor-refund' && (e.state === 'charge-on-another-order' || e.state === 'charge-smaller-than-dispute'))
    .map((e) => ({ rule: 'charge-mismatch', severity: 'weakens', title: 'The dispute does not match its charge', detail: `${e.note ?? ''} A person should check what is really disputed.`.trim(), evidence: [e] }));

/**
 * A refund still open on another charge of the order. This dispute neither answers it nor settles it, so a
 * person sees to both: accepting alone would leave the customer short of that refund.
 */
const refundOnAnotherCharge: Rule = (_d, evidence) => {
  const byRefund = new Map<string, EvidenceItem[]>();
  for (const e of evidence) {
    if (e.state !== 'open-on-another-charge' && e.state !== 'unpaid-on-another-charge') continue;
    const id = e.meta?.refundId ?? e.source.key;
    byRefund.set(id, [...(byRefund.get(id) ?? []), e]);
  }
  if (byRefund.size === 0) return [];
  const names = [...byRefund].map(([id, items]) => `${id} on charge ${items[0]!.meta?.chargeId}`);
  return [
    {
      rule: 'refund-on-another-charge',
      severity: 'weakens',
      title: 'A refund on another charge of this order is still open',
      detail: `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} not settled, and this dispute is about another charge. It does not decide this dispute, and accepting this dispute would not pay it, so a person should look at both.`,
      evidence: [...byRefund.values()].flat(),
    },
  ];
};

/** The key a refund's link names an incident by, which stays when the work item gets another one. */
const recordedAs = (incident: EvidenceItem) => incident.meta?.recordedIncident ?? incident.source.key;

/**
 * Reconciliation (review D1): the refund service says a refund was sent, but the processor shows no such
 * refund on the charge. Decisive when the missing money covers the disputed amount; otherwise it only
 * weakens the case. Names the incident and deploy only when they are explicitly linked to the refund.
 */
const refundNotSettled: Rule = (d, evidence) =>
  evidence
    .filter((e) => e.type === 'processor-refund' && e.state === 'not-settled')
    .map((e) => {
      const refundId = e.meta?.refundId ?? 'the refund';
      const chargeId = e.meta?.chargeId ?? e.source.key;
      // A refund missing from another charge says nothing decisive about this one (F-08).
      const comparable = sameCurrency(e.meta?.currency, d.currency);
      const full = comparable && (e.meta?.amount ?? 0) >= d.amount && onDisputedCharge(d, e);
      const incidentKey = e.meta?.linkedIncident;
      const incident = incidentKey ? evidence.find((x) => x.type === 'incident' && recordedAs(x) === incidentKey) : undefined;
      // A repaired incident is no longer a cause, so it is not named as one (F-19). Nor is one that cannot be read any
      // more: it has a finding of its own.
      const unread = incident?.state === 'linked-effect-unknown';
      const cause = incidentKey && !unread && incident?.state !== 'dropped-refund-repaired'
        ? ` ${incident?.source.key ?? incidentKey}${incident?.source.title ? ` (${incident.source.title})` : ''} is explicitly linked to this refund${
            e.meta?.linkedDeploy ? `, and was caused by ${e.meta.linkedDeploy}` : ''
          }.`
        : '';
      return {
        rule: 'refund-not-settled' as const,
        severity: full ? ('decisive' as const) : ('weakens' as const),
        title: 'The refund never reached the card',
        detail: `The refund service marked ${refundId} as sent, but the processor shows no refund on the charge ${chargeId}.${cause}${
          full ? ' The customer never got their money back.' : !onDisputedCharge(d, e) ? ' This dispute is about another charge, so a person should decide.' : comparable ? ' The missing refund is less than the disputed amount, so a person should decide.' : ' It is in another currency than the dispute, so a person should decide.'
        }`,
        evidence: [e, ...(incident && !unread ? [incident] : [])],
      };
    });

/**
 * What an incident that dropped refunds still leaves owed on the disputed charge, in minor units. A refund a
 * proactive one replaced is still owed, through the queue. Use the impact list on each incident. On older
 * evidence a refund names only one incident, so for another every refund on the charge counts. Null when there is none at all (the link came
 * another way) or a record does not say how much in the dispute's currency, so the link stands on its own.
 */
function owedBecauseOf(incident: EvidenceItem, evidence: readonly EvidenceItem[], d: Dispute): number | null {
  const owed = new Set(owedRefunds(evidence, d.chargeId).map((r) => r.id));
  const refunds = evidence.filter((e) => e.type === 'refund');
  const open = refunds.filter((e) => e.state === 'voided-replaced-by-proactive-refund' || owed.has(e.meta?.refundId ?? ''));
  const linked = (e: EvidenceItem) => e.meta?.linkedIncident === recordedAs(incident) ||
    (e.meta?.refundId !== undefined && incident.meta?.linkedRefundIds?.includes(e.meta.refundId));
  const named = refunds.some(linked);
  const counted = named ? open.filter(linked) : open;
  if (!named && counted.length === 0) return null;
  return counted.some((e) => e.meta?.amount === undefined || !sameCurrency(e.meta.currency, d.currency)) ? null : counted.reduce((sum, e) => sum + e.meta!.amount!, 0);
}

const INCIDENT_TITLES: Record<string, string> = {
  'caused-partial-refund': "A linked incident left part of this customer's refund unpaid",
  'caused-dropped-refund': "A linked incident dropped this customer's refund",
  'caused-duplicate-charge': 'A linked incident caused duplicate charges',
};

const incidentLinked: Rule = (d, evidence) =>
  evidence
    .filter((e) => e.type === 'incident' && e.state.startsWith('caused-'))
    .map((e) => {
      const owed = e.state === 'caused-dropped-refund' ? owedBecauseOf(e, evidence, d) : null;
      const short = owed !== null && owed < d.amount;
      return {
        rule: 'incident-linked',
        // With part of the refund paid, or less owed than is disputed, the customer is not right about all of it (F-03).
        severity: e.state === 'caused-partial-refund' || short ? ('weakens' as const) : ('decisive' as const),
        title: INCIDENT_TITLES[e.state] ?? 'A linked incident caused this problem',
        detail: `${e.source.key}${e.source.title ? ` (${e.source.title})` : ''} is ${describeState(e.state)}, recorded by an explicit link to this order.${
          short ? ` It leaves ${formatAmount(owed, d.currency)} owed on this charge, less than the disputed ${formatAmount(d.amount, d.currency)}, so a person should decide.` : ''
        }`,
        evidence: [e],
      };
    });

const customerContradicts: Rule = (d, evidence) => {
  const states = contradictingMessages(d);
  const against = evidence.filter((e) => e.type === 'customer-message' && states.includes(e.state));
  if (against.length === 0) return [];
  const quotes = against.map((e) => (e.meta?.quote ? `"${e.meta.quote}" (${e.source.key})` : `${describeState(e.state)} (${e.source.key})`));
  return [
    {
      rule: 'customer-contradicts',
      severity: 'weakens',
      title: 'The customer said otherwise',
      detail: `Customer messages point the other way: ${quotes.join('; ')}. These are inferences from the customer's own words.`,
      evidence: against,
    },
  ];
};

/** Text the customer may have written. The collector lists it only where it would speak against us (D-31). */
const messageUnconfirmed: Rule = (_d, evidence) => {
  const found = evidence.filter((e) => e.type === 'unattributed-message');
  if (found.length === 0) return [];
  return [
    {
      rule: 'message-unconfirmed',
      severity: 'weakens',
      title: 'The customer may have said otherwise',
      detail: `Support tickets hold text that points the other way, and Exhibita cannot confirm who wrote it: ${found.map((e) => `"${e.meta?.quote ?? describeState(e.state)}" (${e.source.key})`).join('; ')}. A person should check whether these are the customer's words.`,
      evidence: found,
    },
  ];
};

/** A message Exhibita knows the customer wrote, but whose words are gone, could have said anything (D-31). */
const messageUnreadable: Rule = (_d, evidence) => {
  const gone = evidence.filter((e) => e.type === 'customer-message' && e.state === 'no-longer-readable');
  if (gone.length === 0) return [];
  return [
    {
      rule: 'message-unreadable',
      severity: 'weakens',
      title: 'A message from the customer can no longer be read',
      detail: `Exhibita recorded that the customer wrote on ${[...new Set(gone.map((e) => e.source.key))].join(', ')}, but Jira no longer returns the text. It may have been a complaint, so a person should find out what it said.`,
      evidence: gone,
    },
  ];
};

const deliveryMismatch: Rule = (_d, evidence) => {
  const bad = evidence.filter(
    (e) =>
      (e.type === 'delivery' && e.state === 'delivered-address-mismatch') ||
      (e.type === 'delivery-signature' && e.state === 'signature-name-mismatch'),
  );
  if (bad.length === 0) return [];
  return [
    {
      rule: 'delivery-mismatch',
      severity: 'weakens',
      title: 'Proof of delivery does not match the customer',
      detail: bad.map((e) => `${describeState(e.state)} (${e.source.key})`).join('; ') + '.',
      evidence: bad,
    },
  ];
};

/**
 * Proof dated after the dispute. It stops a Fight only where the Fight rests on it. What merely supports the case is
 * a note: without it the dispute could be submitted, and nothing anybody does would ever clear it.
 */
const evidenceAfterDispute: Rule = (d, evidence, evaluation) => {
  const isLate = (e: EvidenceItem) => provedLate(e, d.receivedAt);
  const lateOf = (checks: Evaluation['checks']) => checks.flatMap((c) => (c.evidence && isLate(c.evidence) ? [c.evidence] : []));
  // What had to happen in time counts whether or not it is the one cited.
  const needed = new Set([...lateOf(evaluation.checks.filter((c) => c.required)), ...evidence.filter((e) => meaningOf(e) === 'helps-in-time' && isLate(e))]);
  const extra = new Set(lateOf(evaluation.checks).filter((e) => !needed.has(e)));
  const finding = (severity: Severity, items: EvidenceItem[], rest: string): Finding[] =>
    items.length === 0
      ? []
      : [
          {
            rule: 'evidence-after-dispute',
            severity,
            title: 'Some supporting evidence is dated after the dispute',
            detail: `${keys(items).join(', ')} ${keys(items).length === 1 ? 'was' : 'were'} recorded after the dispute arrived on ${day(d.receivedAt)}. ${rest}`,
            evidence: items,
          },
        ];
  return [
    ...finding('weakens', [...needed], 'Issuers often discount evidence created after the fact.'),
    ...finding('note', [...extra], 'This supports the case, but no required item rests on it.'),
  ];
};

/** Something that helps only if it happened before the dispute, on no recorded date: nothing shows that it did (D-20). */
const evidenceUndated: Rule = (d, evidence) => {
  const undated = evidence.filter((e) => meaningOf(e) === 'helps-in-time' && e.meta?.settledAt === null);
  if (undated.length === 0) return [];
  return [
    {
      rule: 'evidence-undated',
      severity: 'weakens',
      title: 'A refund of the extra charge has no date',
      detail: `The processor shows a refund of the extra charge (${keys(undated).join(', ')}) but gives no date, so it cannot be placed before the dispute arrived on ${day(d.receivedAt)}.`,
      evidence: undated,
    },
  ];
};

const policyNotInForce: Rule = (d, evidence) => {
  const policies = evidence.filter((e) => e.type === 'policy');
  if (policies.length === 0) return [];
  // The webhook's purchase date and the order's, carried on the policy evidence (review B11). When they
  // disagree, the policy must have been in force on both: neither date can excuse the other (F-11).
  const dates = [...new Set([d.purchasedAt, ...policies.map((e) => e.meta?.purchasedAt)])].filter((iso): iso is string => ms(iso) !== null);
  if (dates.length === 0) {
    return [
      {
        rule: 'policy-not-in-force',
        severity: 'note',
        title: 'Purchase date unknown',
        detail: `Without a purchase date we can't confirm ${keys(policies).join(', ')} was the version in force when the customer paid.`,
        evidence: policies,
      },
    ];
  }
  // A date that is missing or cannot be read is not "no limit": nothing then shows the version was in force (D-20).
  const undated = (e: EvidenceItem) => ms(e.meta?.effectiveFrom) === null || ((e.meta?.effectiveTo ?? null) !== null && ms(e.meta!.effectiveTo) === null);
  const named = (e: EvidenceItem) => `${e.source.key}${e.meta?.version ? ` (${e.meta.version})` : ''}`;
  const outside = (e: EvidenceItem) =>
    dates.find((iso) => {
      const from = ms(e.meta?.effectiveFrom);
      const to = ms(e.meta?.effectiveTo ?? null);
      const purchased = ms(iso)!;
      return (from !== null && from > purchased) || (to !== null && to <= purchased);
    });
  const unreadable = policies.filter((e) => undated(e) && outside(e) === undefined).map((e) => ({
    rule: 'policy-not-in-force' as const,
    severity: 'weakens' as const,
    title: 'The cited policy has no readable date',
    detail: `The policy page gives no readable ${ms(e.meta?.effectiveFrom) === null ? 'start' : 'end'} date for ${named(e)}, so it cannot be shown to have been in force when the customer paid. Correct the date on the policy page, then collect the evidence again.`,
    evidence: [e],
  }));
  const notInForce = policies
    .filter((e) => outside(e) !== undefined)
    .map((e) => ({
      rule: 'policy-not-in-force' as const,
      severity: 'weakens' as const,
      title: 'The cited policy was not in force at purchase',
      detail: `${named(e)} applied ${ms(e.meta?.effectiveFrom) === null ? '' : `from ${day(e.meta!.effectiveFrom!)}`}${
        ms(e.meta?.effectiveTo ?? null) === null ? '' : ` to ${day(e.meta!.effectiveTo!)}`
      }, but the customer paid on ${day(outside(e)!)}${dates.length > 1 ? ' by one of two purchase dates on record that disagree' : ''}. Only the version in force on the purchase date counts.`,
      evidence: [e],
    }));
  return [...notInForce, ...unreadable];
};

const incidentOverlapUnlinked: Rule = (d, evidence) => {
  const from = ms(d.purchasedAt) ?? ms(d.receivedAt);
  const to = ms(d.receivedAt);
  if (from === null || to === null) return [];
  return evidence
    .filter((e) => e.type === 'incident' && e.state === 'unrelated' && e.meta?.windowStart)
    .filter((e) => {
      const start = ms(e.meta!.windowStart)!;
      const end = ms(e.meta!.windowEnd ?? null) ?? Number.POSITIVE_INFINITY;
      return start <= to && end >= from;
    })
    .map((e) => ({
      rule: 'incident-overlap-unlinked' as const,
      severity: 'note' as const,
      title: 'An incident overlapped, but is not linked',
      detail: `${e.source.key} was open around the same time, but it is not linked to this order or charge, so Exhibita makes no causal claim.`,
      evidence: [e],
    }));
};

const UNREAD_INCIDENT = 'A linked incident can no longer be read';
const UNSEARCHED_TICKETS = 'Support tickets could not be searched';
/** Named in the submit gate's answer as well, where the checklist alone would not say it, with what a person has to do. */
export const ALSO_AT_GATE: Readonly<Record<string, string>> = {
  [UNREAD_INCIDENT]: 'so a person has to find out what it did',
  [UNSEARCHED_TICKETS]: 'so a person has to check whether the customer wrote about this order',
};

// Which chargeback settled a refund is in its note. It can be this very dispute, so the title does not say "another".
const TO_CHECK: Record<string, { title: string; detail: string }> = {
  'duplicate-charge-unclear': { title: 'An extra charge may still be owed back', detail: '' },
  'duplicate-charge-repaired-late': { title: 'An extra charge is not shown as refunded before the dispute', detail: 'The customer may have been right to dispute, so a person should check it.' },
  'voided-replaced-by-proactive-refund': { title: 'A refund on this charge was replaced by a queued one', detail: 'The queued refund may still be paid, so a person should check it before this dispute is answered.' },
  'voided-settled-by-dispute': { title: 'A chargeback already settled a refund on this charge', detail: '' },
  'voided-cancelled': { title: 'A refund on this charge was cancelled', detail: 'A person should check why, and whether the customer is still owed it.' },
  'completed-after-dispute': { title: 'A refund on this charge was paid after the dispute arrived', detail: 'A person should check it, so that the money does not go back twice.' },
  'completed-date-unknown': { title: 'A refund on this charge has no date', detail: 'It cannot be placed before the dispute.' },
  'linked-effect-unknown': {
    title: UNREAD_INCIDENT,
    detail: 'If it still exists, give Exhibita access to it, then collect the evidence again. If not, find out what it did to this charge: accept the dispute if the customer was right, or answer it in the processor\'s own portal.',
  },
  'not-searched': {
    title: UNSEARCHED_TICKETS,
    detail: 'If the project still exists, give Exhibita access to it or restore it from the trash, then collect the evidence again. If not, check what the customer wrote: accept the dispute if they were right, or answer it in the processor\'s own portal.',
  },
  'charge-not-found': { title: 'The processor has no record of a charge that was refunded', detail: '' },
};

/**
 * Whatever a person has to look at and no finding names yet. The rules above say it better where they apply; this
 * one is why no such fact can be lost, whatever the reason and whatever else was found (rubric/meaning.ts).
 */
function stillToCheck(evidence: readonly EvidenceItem[], found: readonly Finding[]): Finding[] {
  const named = new Set(found.filter((f) => f.severity !== 'note').flatMap((f) => f.evidence));
  const left = evidence.filter((e) => meaningOf(e) === 'person' && !named.has(e));
  return [...new Set(left.map((e) => e.state))].map((state) => {
    const items = left.filter((e) => e.state === state);
    // A search of our own has no work item to name, and its note says it all.
    const says = items.map((e) => [isOwnSearch(e.source) ? '' : `${e.source.key} is ${describeState(state)}.`, e.note ? `${e.note.replace(/\.$/, '')}.` : ''].filter(Boolean).join(' '));
    return {
      rule: 'person-must-check',
      severity: 'weakens',
      title: TO_CHECK[state]?.title ?? 'A record needs a person to check it',
      detail: [...says, TO_CHECK[state]?.detail].filter(Boolean).join(' '),
      evidence: items,
    };
  });
}

/**
 * Findings that mean the disputed amount cannot be set against what is owed: accepting is never automatic
 * then. Most basic first, because the first one found is the reason given.
 */
const BLOCKS_ACCEPT: readonly ChallengeRule[] = ['charge-unknown', 'charge-mismatch', 'currency-differs', 'refund-exceeds-dispute', 'refund-for-another-part', 'refund-on-another-charge'];

const RULES: readonly Rule[] = [
  refundNotSettled,
  chargeCredited,
  creditUnconfirmed,
  chargeUnknown,
  chargeMismatch,
  refundOutstanding,
  refundOnAnotherCharge,
  refundExceedsDispute,
  refundForAnotherPart,
  currencyDiffers,
  refundClaimedUnrecorded,
  incidentLinked,
  customerContradicts,
  messageUnconfirmed,
  messageUnreadable,
  deliveryMismatch,
  evidenceAfterDispute,
  evidenceUndated,
  policyNotInForce,
  incidentOverlapUnlinked,
];

export function challengeDispute(dispute: Dispute, evidence: readonly EvidenceItem[], evaluation: Evaluation): ChallengeResult {
  const byRule = RULES.flatMap((rule) => rule(dispute, evidence, evaluation));
  const raised = [...byRule, ...stillToCheck(evidence, byRule)];
  // A finding built on an amount in another currency is never decisive: the amounts cannot be compared.
  const otherCurrency = new Set(inAnotherCurrency(dispute, evidence));
  const mixed = (f: Finding) => f.evidence.some((e) => otherCurrency.has(e));
  const findings = raised
    .map((f): Finding => (f.severity === 'decisive' && mixed(f) ? { ...f, severity: 'weakens' } : f))
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const support = evaluation.checks
    .filter((c) => c.status === 'met' && c.evidence)
    .map((c) => ({ label: c.label, evidence: c.evidence! }));

  let recommendation = evaluation.recommendation;
  let why = evaluation.why;
  // Rules written for Visa cannot decide an unsupported network or reason, however strong a finding looks:
  // the facts are shown and a person decides (D-18, F-07).
  if (!evaluation.supported) return { findings, support, recommendation, why, changed: false };
  const decisive = findings.find((f) => f.severity === 'decisive');
  const weakening = findings.filter((f) => f.severity === 'weakens');
  if (decisive && recommendation !== 'accept') {
    recommendation = 'accept';
    why = `${decisive.detail} The customer is right on this point.`;
  } else if (recommendation === 'fight' && weakening.length > 0) {
    recommendation = 'investigate';
    why = `Challenge found ${weakening.length === 1 ? 'a problem' : `${weakening.length} problems`}: ${weakening.map((f) => f.title.toLowerCase()).join('; ')}.`;
  }

  // Accepting settles the disputed amount against what is owed, so where the two cannot be set against each
  // other accepting is not automatic either. It is also the plainest reason when the challenge stopped a fight.
  const mismatch = BLOCKS_ACCEPT.map((rule) => findings.find((f) => f.rule === rule)).find((f) => f !== undefined);
  if (mismatch && (recommendation === 'accept' || recommendation !== evaluation.recommendation)) {
    recommendation = 'investigate';
    why = mismatch.detail;
  }

  // Accepting returns the whole disputed amount, so it is never the automatic answer once the processor
  // has already credited this charge (F-03, F-04).
  if (creditedOn(dispute, evidence) > 0 && (recommendation === 'accept' || findings.some((f) => f.rule === 'charge-credited'))) {
    recommendation = 'investigate';
    why = creditSentence(dispute, evidence);
  }

  return { findings, support, recommendation, why, changed: recommendation !== evaluation.recommendation };
}
