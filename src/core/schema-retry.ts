// A fresh install can be used before Forge delivers the install event that runs the SQL migrations (found
// on the first production install: the Exhibita page failed with "Table ... doesn't exist"). Any query
// that hits a missing table runs the migrations and is retried once. The same goes for a missing column: after
// an update the new code can run before the upgrade event has added it. Pure, so it is tested without Forge.

/** True for MySQL errors 1146 (no such table) and 1054 (unknown column), however Forge SQL wraps them. */
export function isSchemaBehindError(e: unknown): boolean {
  const debug = (e as { context?: { debug?: { code?: string; errno?: number } } } | null)?.context?.debug;
  if (debug?.code === 'ER_NO_SUCH_TABLE' || debug?.errno === 1146 || debug?.code === 'ER_BAD_FIELD_ERROR' || debug?.errno === 1054) return true;
  return /ER_NO_SUCH_TABLE|ERROR 1146|Table '[^']+' doesn't exist|ER_BAD_FIELD_ERROR|ERROR 1054|Unknown column '[^']+'/.test(String((e as { message?: string } | null)?.message ?? ''));
}

/** What a person sees when the tables could not be made just now. The cause goes to the log. */
export const SETUP_UNFINISHED_MESSAGE = 'Exhibita is still setting up its tables on this site. Try again in a minute.';

/**
 * Run `fn`; if it fails on a missing table or column, run `migrate` and try exactly once more. A failed run keeps
 * what it made, and another may be going on, so `fn` gets its second try either way.
 */
export async function withSchema<T>(fn: () => Promise<T>, migrate: () => Promise<unknown>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!isSchemaBehindError(e)) throw e;
    const failed = await migrate().then(() => null, (error: unknown) => ({ error }));
    try {
      return await fn();
    } catch (again) {
      if (!failed || !isSchemaBehindError(again)) throw again;
      console.error('The SQL migrations did not finish', failed.error);
      throw new Error(SETUP_UNFINISHED_MESSAGE, { cause: failed.error });
    }
  }
}
