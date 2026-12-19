// Counts in words, in the right number: the incident's card, its confirmations, the tracking work item and the
// cost bug all write them with these.

/** "1 dispute", "2 disputes"; give the second form where it is not just an s. */
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
/** The verb or pronoun that goes with a count: byCount(1, 'is', 'are'). */
export const byCount = (n: number, one: string, many: string): string => (n === 1 ? one : many);
export const wasOrWere = (n: number): string => byCount(n, 'was', 'were');
