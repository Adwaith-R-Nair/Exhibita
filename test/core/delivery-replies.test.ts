import { expect, it } from 'vitest';
import { classifyMessage } from '../../src/core/classify/lexicon';
import { repeatedAnswer, unanswered, incomplete, unrelated, received } from '../support/said';

const labels = (text: string) => classifyMessage(text, 'ORD-10001').map((m) => m.label);

// First call in a fresh worker. A warmed runtime can hide stack overflows.
it('reads a 32,000 character answer without losing the denial', () => {
  expect(labels(repeatedAnswer(8000))).toContain('denied-receipt');
});
it.each(unanswered)('hears the denial in %s', (text) => {
  expect(labels(text)).toContain('denied-receipt');
  expect(labels(text)).not.toContain('acknowledged-receipt');
});
it.each(incomplete)('hears the missing contents in %s', (text) => {
  expect(labels(text)).toEqual(expect.arrayContaining(['received-incomplete', 'complained']));
  expect(labels(text)).not.toContain('acknowledged-receipt');
});
it.each(unrelated)('does not cite %s', (text) => expect(labels(text)).not.toContain('acknowledged-receipt'));
it.each(received)('keeps the confirmation in %s', (text) => expect(labels(text)).toEqual(['acknowledged-receipt']));
