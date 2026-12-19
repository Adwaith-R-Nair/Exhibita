// The defense pack: the evidence for a dispute Exhibita says to fight, numbered as exhibits with a source,
// date, state and Record or Inference label for each, the requirement each exhibit meets, and a SHA-256
// fingerprint of the evidence snapshot so any later change to the evidence is detectable. Built only when
// the final verdict allows submission (D-12). Never a win percentage (D-08).

import { citedAs } from './sources/item-key';
import { createHash } from 'node:crypto';
import type { ChallengeResult } from './challenge/challenge';
import { plainAmount } from './money';
import { canonicalJson, OUTDATED_MESSAGE } from './record';
import { describeState, KIND_LABEL } from './rubric/states';
import { whatToShow } from './shown';
import type { Dispute, Evaluation, EvidenceItem } from './types';
import type { Verdict } from './verdict';

const TYPE_TITLE: Record<string, string> = {
  delivery: 'Delivery',
  'delivery-signature': 'Signature at delivery',
  'customer-message': 'Customer message',
  'unattributed-message': 'Message, author not confirmed',
  refund: 'Refund status',
  'processor-refund': 'Refund at the processor',
  policy: 'Policy accepted at checkout',
  'product-description': 'Product description',
  'order-pair': 'Charges on the order',
  incident: 'Incident check',
  deploy: 'Deploy',
  '3ds': '3-D Secure',
  avs: 'Address check',
  cvv: 'Security code check',
  'prior-orders': 'Earlier orders (Compelling Evidence 3.0)',
  cancellation: 'Cancellation',
};

export interface PackExhibit {
  number: number;
  title: string;
  statement: string;
  label: string;
  source: string;
  url: string | null;
  date: string;
  quote: string | null;
}

export type DefensePack =
  | {
      ok: true;
      issueKey: string;
      title: string;
      summary: string;
      exhibits: PackExhibit[];
      requirements: { label: string; rule: string; exhibits: number[] }[];
      notes: string[];
      fingerprint: string;
      builtAt: string;
    }
  | { ok: false; reason: string };

/** SHA-256 of the dispute and its evidence, in a canonical form, so the same snapshot always hashes alike. */
export function packFingerprint(dispute: Dispute, evidence: readonly EvidenceItem[]): string {
  return createHash('sha256').update(canonicalJson({ dispute, evidence })).digest('hex');
}

const money = (d: Dispute) => plainAmount(d.amount, d.currency);

/** The sentence every pack page ends its Integrity section with. */
export const packIntegrityNote = (issueKey: string) => `If the evidence on ${issueKey} changes, the Exhibita panel reports that this pack no longer matches.`;

/** The work item a page titled like a defense pack names, or null for any other title. */
export const packTitleKey = (title: string): string | null => /^Defense pack: ([A-Z][A-Z0-9_]*-\d+), /.exec(title)?.[1] ?? null;

export function buildDefensePack(input: {
  issueKey: string;
  dispute: Dispute;
  evidence: readonly EvidenceItem[];
  evaluation: Evaluation;
  challenge: ChallengeResult;
  verdict: Verdict;
  builtAt: string;
}): DefensePack {
  const { issueKey, dispute, evidence, evaluation, challenge, verdict, builtAt } = input;
  const { answer, notice } = whatToShow({ evaluation, challenge, verdict });
  if (!answer) return { ok: false, reason: `${notice.text} A defense pack is built only once every source is read.` };
  if (verdict.outdated) return { ok: false, reason: OUTDATED_MESSAGE };
  if (!verdict.canSubmit) {
    return { ok: false, reason: `Exhibita recommends ${verdict.recommendation} for ${issueKey}: ${verdict.why} A defense pack is built only for a dispute that can be submitted.` };
  }
  // By position, not id: a repeated id must not point a requirement at the wrong exhibit.
  const numberOf = (item: EvidenceItem) => evidence.indexOf(item) + 1 || evidence.findIndex((e) => e.id === item.id) + 1 || undefined;
  const exhibits: PackExhibit[] = evidence.map((e, i) => ({
    number: i + 1,
    title: `Exhibit ${i + 1}: ${TYPE_TITLE[e.type] ?? e.type}`,
    statement: `${TYPE_TITLE[e.type] ?? e.type}: ${describeState(e.state)}.`,
    label: KIND_LABEL[e.kind],
    source: citedAs(e.source),
    url: e.source.url ?? null,
    date: Number.isNaN(Date.parse(e.at)) ? 'date unknown' : e.at.slice(0, 10),
    quote: e.meta?.quote ?? null,
  }));
  const requirements = evaluation.checks
    .filter((c) => c.status === 'met' && c.evidence)
    .map((c) => ({ label: c.required ? c.label : `${c.label} (supporting)`, rule: c.rule, exhibits: [numberOf(c.evidence!)].filter((n): n is number => n !== undefined) }));
  return {
    ok: true,
    issueKey,
    title: `Defense pack: ${issueKey}, ${money(dispute)}, ${evaluation.reasonLabel ?? dispute.processorReason}${evaluation.reasonCode ? ` (${evaluation.reasonCode})` : ''}`,
    summary: `Every required item for ${evaluation.reasonCode ?? 'this reason'} is backed by evidence (${evaluation.coverage.met} of ${evaluation.coverage.total}, ${evaluation.coverage.label}), and the challenge found nothing that makes fighting unsafe.`,
    exhibits,
    requirements,
    notes: challenge.findings.filter((f) => f.severity === 'note').map((f) => f.detail),
    fingerprint: packFingerprint(dispute, evidence),
    builtAt,
  };
}
