/**
 * A time read from Jira or Confluence, in UTC like every other time Exhibita holds. Jira writes the time zone of the
 * account that reads it, so the first ten characters can be another day. Text that is not a time is kept as it is.
 */
export function inUtc(time: string): string {
  const t = Date.parse(time);
  return Number.isNaN(t) ? time : new Date(t).toISOString();
}
