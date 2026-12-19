// When the queue is asked to deliver an intake event again, and when asking cannot help. Forge delivers an event
// again for 24 hours, waits at most 900 seconds before each try, and then drops it (async events reference), so
// asking ends by itself. Pure, so it is tested without Forge.

export const RETRY_FIRST_SECONDS = 30;
/** Forge lowers anything longer to this. */
export const RETRY_MAX_SECONDS = 900;

/**
 * How long to wait after this many retries: 30 seconds, doubled each time, up to the longest Forge allows. Up to
 * the same again is added, so a burst of disputes that ran out of quota together does not all come back together.
 */
export function retryDelaySeconds(retries: number | undefined, random: () => number = Math.random): number {
  const n = Math.min(10, Math.max(0, Math.floor(retries || 0)));
  const base = RETRY_FIRST_SECONDS * 2 ** n;
  return Math.min(RETRY_MAX_SECONDS, base + Math.floor(base * random()));
}

/** Storage's refusals of a value too large or too deep: the same evidence would be refused every time. */
const PERMANENT = new Set(['MAX_SIZE', 'MAX_DEPTH']);

/**
 * Whether Jira refused this for good: the same request would be refused every time, so asking again only repeats the
 * event for a day. A timeout and "slow down" are the two refusals that pass.
 */
export function refusedForGood(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** Whether the same event could do better later. An unknown failure may, so only the known permanent ones say no. */
export function canHeal(error: unknown): boolean {
  let e = error as { code?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; e && depth < 5; depth++) {
    if (PERMANENT.has(String(e.code))) return false;
    e = e.cause as typeof e;
  }
  return true;
}
