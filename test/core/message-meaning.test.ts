// What a message means is known from how it was made (test/support/said.ts), and the classifier must agree:
// nothing that says "it never came" may count as a confirmation, or pass without a label against us.
// Set MESSAGES for a long run, for example MESSAGES=200000, and SEED for other messages.

import { describe, expect, it } from 'vitest';
import { classifyMessage, type MessageLabel } from '../../src/core/classify/lexicon';
import { against, AGAINST, besides, ORDINARY, plain, seeded, unasserted, type Said } from '../support/said';

const COUNT = Number(process.env.MESSAGES ?? 6_000);
const SEED = Number(process.env.SEED ?? 1);
const THIS_ORDER = 'ORD-10001';
const labels = (text: string): MessageLabel[] => [...new Set(classifyMessage(text, THIS_ORDER).map((m) => m.label))].sort();

function wrongOnes(make: (next: () => number) => Said, share: number): string[] {
  const next = seeded(SEED * 7919 + Math.round(share * 1000));
  const wrong: string[] = [];
  for (let i = 0; i < COUNT * share; i++) {
    const said = make(next);
    const found = labels(said.text);
    const missing = said.needs.length > 0 && !said.needs.some((l) => found.includes(l));
    if (missing || said.never.some((l) => found.includes(l))) wrong.push(`${JSON.stringify(said.text)} => ${found.join(', ') || 'nothing'}`);
  }
  if (process.env.SHOW) console.log(`${wrong.length} of ${Math.ceil(COUNT * share)}\n${wrong.slice(0, Number(process.env.SHOW)).join('\n')}`);
  return wrong;
}

describe('messages whose meaning is known', () => {
  const long = { timeout: 600_000 };
  it('keeps what is said against us, and never reads a confirmation into it', long, () => expect(wrongOnes(against, 0.6).slice(0, 20)).toEqual([]));
  it('takes nothing as a confirmation that the customer does not plainly say', long, () => expect(wrongOnes(unasserted, 0.2).slice(0, 20)).toEqual([]));
  it('still reads a plain confirmation', long, () => expect(wrongOnes(plain, 0.1).slice(0, 20)).toEqual([]));
  it('keeps a cancellation, a request or a complaint when "not" is about something else', long, () => expect(wrongOnes(besides, 0.1).slice(0, 20)).toEqual([]));
  it.each(ORDINARY)('nothing against us in: %s', (text) => expect(labels(text).filter((l) => AGAINST.includes(l))).toEqual([]));
});
