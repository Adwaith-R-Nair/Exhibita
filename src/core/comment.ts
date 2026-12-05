// Who can read a comment Exhibita posts. In a Jira Service Management project a comment is a reply to
// the customer unless it carries the "sd.public.comment" property marked internal. Exhibita's own
// notes (why a refund is on hold, a defense pack built, why a dispute was accepted) are analyst
// reasoning, so they are internal notes; only the demo's seeded customer messages are public.

export type CommentVisibility = 'internal' | 'public';

export const INTERNAL_COMMENT_PROPERTY = 'sd.public.comment';

/** The body of a create-comment request with its visibility made explicit. */
export function commentRequest<T>(body: T, visibility: CommentVisibility): { body: T; properties?: { key: string; value: { internal: true } }[] } {
  return visibility === 'internal' ? { body, properties: [{ key: INTERNAL_COMMENT_PROPERTY, value: { internal: true } }] } : { body };
}
