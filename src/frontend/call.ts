import { invoke } from '@forge/bridge';
import { plainInvokeError, unwrapResult } from '../core/resolver-result';

type Payload = Parameters<typeof invoke>[1];

/** Nothing came back from the server, so whatever was asked may have been done all the same. */
export class NoAnswerError extends Error {
  readonly timedOut: boolean;

  constructor(raw: string) {
    super(plainInvokeError(raw));
    this.timedOut = /\btimed out after 25(?:\.0+)? seconds?\b/i.test(raw);
  }
}

/**
 * Call a resolver and get its result typed. We never request invoke metadata, so the body is the result.
 * Resolvers return failures as data so the full message survives; this throws it as an Error. Errors the
 * platform raises itself, such as timeouts, are reworded plainly.
 */
export async function call<T>(functionKey: string, payload?: Payload): Promise<T> {
  let result: unknown;
  try {
    result = await invoke<T>(functionKey, payload);
  } catch (e) {
    throw new NoAnswerError(e instanceof Error ? e.message : String(e));
  }
  return unwrapResult<T>(result);
}
