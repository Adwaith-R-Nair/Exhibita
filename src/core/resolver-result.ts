// Errors thrown by a Forge resolver reach the page prefixed and cut to about 150 characters, which lost
// the second half of plain-English instructions (found on the first production install). Resolvers
// return the full message as data instead, and the page's call helper turns it back into an error.

export const ERROR_KEY = '__exhibitaError';

export type Failure = { [ERROR_KEY]: string };

export const toFailure = (e: unknown): Failure => ({ [ERROR_KEY]: e instanceof Error ? e.message : String(e) });

/** The resolver's result, or a thrown Error carrying its full message. */
export function unwrapResult<T>(result: unknown): T {
  if (result && typeof result === 'object' && ERROR_KEY in result) throw new Error(String((result as Failure)[ERROR_KEY]));
  return result as T;
}

/** Errors the platform raises itself (timeouts, crashes) arrive with a technical prefix; say them plainly. */
export function plainInvokeError(message: string): string {
  if (/timed out after/i.test(message)) {
    return 'Jira took longer than Forge allows for one request (25 seconds). Try again: work already done is kept, and setup resumes where it stopped.';
  }
  return message.replace(/^There was an error invoking the function - (RequestId: \S+ )?(Error: )?/, '');
}
