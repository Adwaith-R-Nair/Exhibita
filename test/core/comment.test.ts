import { describe, expect, it } from 'vitest';
import { commentRequest } from '../../src/core/comment';

const doc = { type: 'doc', version: 1, content: [] };

describe('commentRequest', () => {
  it('marks an internal note so a service project keeps it away from the customer', () => {
    expect(commentRequest(doc, 'internal')).toEqual({
      body: doc,
      properties: [{ key: 'sd.public.comment', value: { internal: true } }],
    });
  });

  it('sends a public comment with no visibility property', () => {
    expect(commentRequest(doc, 'public')).toEqual({ body: doc });
  });
});
