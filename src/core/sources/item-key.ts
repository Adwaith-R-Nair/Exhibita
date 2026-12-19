// What an evidence source's key says about it.

const WORK_ITEM = /^[A-Z][A-Z0-9_]*-\d+$/;

/** A Jira work item key, such as SUP-12. */
export const isWorkItemKey = (key: string): boolean => WORK_ITEM.test(key);

/**
 * A search Exhibita ran that found nothing, kept as the source of a recorded absence ("tickets?order=ORD-1").
 * There is no work item behind it: its title is Exhibita's own fixed words, so there is nothing to open and
 * nothing to hide.
 */
export const isOwnSearch = (source: { kind: string; key: string }): boolean =>
  (source.kind === 'jira' || source.kind === 'jsm') && /^(tickets|incidents)\?/.test(source.key);

/** How an exhibit's source is cited in text: its key, or plain words for a search, whose key is only a storage detail. */
export const citedAs = (source: { kind: string; key: string; title?: string }): string =>
  isOwnSearch(source) ? `Exhibita's own search: ${source.title ?? 'nothing found'}` : source.key;
