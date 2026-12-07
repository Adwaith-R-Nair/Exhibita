// Retry a Jira request that was rate limited or hit a brief server error. Found on a fresh site: demo
// setup wrote 63 dispute records at once, Jira answered 429 to 45 of the writes, and 35 disputes were
// left half collected with the wrong recommendation. Pure, so it is tested without Forge.

interface RetryableResponse {
  status: number;
  headers: { get(name: string): string | null };
}

const MAX_DELAY_MS = 10_000;

/** 429 means slow down; 502, 503 and 504 are a gateway or node that is briefly unavailable. */
export const isRetryable = (status: number) => status === 429 || status === 502 || status === 503 || status === 504;

/**
 * How long to wait before the next attempt. Uses Retry-After (seconds) when Jira sends it, otherwise
 * 1, 2, 4, 8 seconds, capped. Adds up to the same again as jitter, so many functions limited at the same
 * moment do not all return together and get limited again.
 */
export function retryDelayMs(attempt: number, retryAfter: string | null, random: () => number = Math.random): number {
  const seconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : null;
  const base = Math.min(seconds !== null ? seconds * 1000 : 1000 * 2 ** attempt, MAX_DELAY_MS);
  return base + Math.floor(base * random());
}

/**
 * Send the request, and send it again while the answer is retryable, up to `attempts` times in all.
 * Returns the last answer either way, so the caller's own error handling still sees a final failure.
 * Only for requests that are safe to repeat, such as a PUT of the same value.
 */
export async function withRateRetry<R extends RetryableResponse>(
  send: () => Promise<R>,
  sleep: (ms: number) => Promise<void>,
  random: () => number = Math.random,
  attempts = 5,
): Promise<R> {
  for (let attempt = 0; ; attempt++) {
    const res = await send();
    if (!isRetryable(res.status) || attempt >= attempts - 1) return res;
    await sleep(retryDelayMs(attempt, res.headers.get('retry-after'), random));
  }
}
