// A fresh install can be used before Forge delivers the install event that runs the SQL migrations (found
// on the first production install: the Exhibita page failed with "Table ... doesn't exist"). Any query
// that hits a missing table runs the migrations and is retried once. Pure, so it is tested without Forge.

/** True for MySQL error 1146 (ER_NO_SUCH_TABLE), however Forge SQL wraps it. */
export function isMissingTableError(e: unknown): boolean {
  const debug = (e as { context?: { debug?: { code?: string; errno?: number } } } | null)?.context?.debug;
  if (debug?.code === 'ER_NO_SUCH_TABLE' || debug?.errno === 1146) return true;
  return /ER_NO_SUCH_TABLE|ERROR 1146|Table '[^']+' doesn't exist/.test(String((e as { message?: string } | null)?.message ?? ''));
}

/** Run `fn`; if it fails on a missing table, run `migrate` and try exactly once more. */
export async function withSchema<T>(fn: () => Promise<T>, migrate: () => Promise<unknown>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!isMissingTableError(e)) throw e;
    await migrate();
    return fn();
  }
}
