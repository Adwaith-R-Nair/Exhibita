// Which of the things a customer can write speak against the merchant, by dispute reason.

import type { MessageLabel } from '../classify/lexicon';
import type { Dispute } from '../types';
import { checklistFor } from './reasons';

type About = Pick<Dispute, 'reasonCode' | 'network' | 'networkReasonCode'>;

/** Messages that contradict the merchant, by reason. Default covers unknown reasons. */
const CONTRADICTING: Record<string, readonly MessageLabel[]> = {
  'visa-13.1': ['denied-receipt', 'received-incomplete'],
  'visa-13.3': ['complained', 'requested-refund'],
  'visa-12.6.1': [],
  'visa-10.4': [],
  'visa-13.2': ['requested-refund', 'cancelled', 'tried-to-cancel'],
  'visa-13.6': ['refund-not-received'],
};
const CONTRADICTING_DEFAULT: readonly MessageLabel[] = ['denied-receipt', 'complained', 'requested-refund'];

export const contradictingMessages = (d: About): readonly string[] => CONTRADICTING[checklistFor(d)?.key ?? ''] ?? CONTRADICTING_DEFAULT;

/**
 * Messages about a refund that matter, whatever the reason, when no refund is on record. On credit not processed,
 * where the missing refund is the whole defense, asking for one counts too, and saying that it never arrived
 * already contradicts us there: one sentence is one finding.
 */
export const refundClaims = (d: About): readonly string[] =>
  checklistFor(d)?.key === 'visa-13.6' ? ['refund-promised', 'requested-refund'] : ['refund-promised', 'refund-not-received'];

/** Everything that would count against the merchant if the customer wrote it. */
export const messagesAgainst = (d: About, noRefundOnRecord: boolean): readonly string[] =>
  [...contradictingMessages(d), ...(noRefundOnRecord ? refundClaims(d) : [])];
