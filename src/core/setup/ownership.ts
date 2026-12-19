// What setup may call its own (D-30). A thing is the demo's only with proof that setup made it: the id Jira or
// Confluence returned for the create, or, when that answer was lost, the mark of this run that setup wrote into
// it. A key, a name or a label proves nothing: someone else can hold the same one.

/** Written into every project, space and page setup creates. Unique to the run, so it answers "did that create happen?". */
export const setupMark = (run: string) => `Exhibita setup ${run}`;

export const carriesMark = (text: string | null | undefined, run: string) => !!text && text.includes(setupMark(run));

/** A refused create made nothing, so it leaves no claim. After a timeout (408) or a 5xx the thing may exist. */
export const nothingWasMade = (status: number) => status >= 400 && status < 500 && status !== 408;

/** An answer that may be different in a minute. Any other 4xx is final, and asking again would never end. */
export const isTemporary = (status: number) => status === 408 || status === 425 || status === 429 || status >= 500;

/** Who did something, and when (ISO 8601). */
export interface ActedAt {
  by: string;
  at: string;
}

/** The audit entry of an action is written within moments of the stored one. */
const LOGGED_WITHIN_MS = 10_000;

/**
 * Whether the disputes someone accepted were a demo incident's, for a stored entry that names no incident or work
 * item: every accept the audit log has for that person at that moment was for a demo incident. One for any other
 * incident leaves it unclear, so the entry is not the demo's.
 */
export function acceptedForDemo(accepted: ActedAt, logged: readonly (ActedAt & { demo: boolean })[]): boolean {
  const same = logged.filter((l) => l.by === accepted.by && Math.abs(Date.parse(l.at) - Date.parse(accepted.at)) <= LOGGED_WITHIN_MS);
  return same.length > 0 && same.every((l) => l.demo);
}

/** A work item found in a project setup made. */
export interface FoundItem {
  id: string;
  key: string;
  summary: string;
  /** Who created it, which nobody can edit. */
  creatorId: string | null;
  /** The processor dispute its record names, if it has one. */
  disputeId: string | null;
  labels: readonly string[];
  createdAt: string | null;
}

/** What a project that stays holds besides the demo. */
export interface Keeps {
  disputes: number;
  /** How many of those disputes had a stored record, and which had none. Of one nobody may read it is not known. */
  recorded: number;
  unrecorded: { id: string; key: string }[];
  /** Keys of somebody's own work items, and of those nobody can prove to be the demo's. */
  others: string[];
  unclear: string[];
}

export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
export const some = (names: readonly string[]) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;

/**
 * Why a project stays, in words. Each sentence must be true of every work item it counts: a dispute with no stored
 * record was swept by the version before this one, or is still on its way in, and one that nothing proves to be the
 * demo's is not called anybody else's. `stillNone` holds the ids of the unrecorded ones that have no record now.
 */
export function keepsInWords(k: Keeps, stillNone: ReadonlySet<string>): string {
  const none = k.unrecorded.filter((d) => stillNone.has(d.id)).map((d) => d.key);
  const recorded = k.recorded + k.unrecorded.length - none.length;
  const counts = [...(k.disputes ? [plural(k.disputes, 'dispute')] : []), ...(k.others.length ? [plural(k.others.length, 'work item')] : [])].join(' and ');
  const holds = [
    ...(counts ? [`${counts} that ${k.disputes + k.others.length === 1 ? 'is' : 'are'} not part of the demo${k.others.length ? ` (${some(k.others)})` : ''}`] : []),
    ...(k.unclear.length ? [`${plural(k.unclear.length, 'work item')} that may be the demo's, though setup cannot prove it (${some(k.unclear)})`] : []),
  ].join(', and ');
  // With anything else in the sentence, "its" could be read as that one's.
  const whose = k.others.length + k.unclear.length > 0 ? `the records of the dispute${k.disputes === 1 ? '' : 's'}` : `${k.disputes === 1 ? 'its' : 'their'} records`;
  const stay = recorded === 0 ? '' : `; ${recorded < k.disputes ? `the records of ${recorded} of the disputes` : whose} stay`;
  return [
    `it holds ${holds}${stay}.`,
    ...(k.unclear.length ? [`Delete ${some(k.unclear)} in Jira if you do not need ${k.unclear.length === 1 ? 'it' : 'them'}.`] : []),
    ...(none.length ? [`Exhibita has no stored record of ${none.join(', ')}. If the dispute queue does not show ${none.length === 1 ? 'it' : 'them'} in a few minutes, send ${none.length === 1 ? 'its dispute webhook' : 'their dispute webhooks'} again.`] : []),
  ].join(' ');
}

/** A work item the incidents page asked Jira for, whose answer never came. */
export interface Unanswered {
  /** The label it was sent with, which holds the incident's id. */
  label: string;
  /** What its title was sent beginning with: one of these. */
  titles: readonly string[];
  /** When it was sent. */
  at: string;
}

/** How far Jira's or Confluence's clock may be from the app's. */
const CLOCKS_APART_MS = 60_000;

/**
 * Whether a work item is what that request made. It was made as the person who pressed the button, so its creator
 * says nothing, and anyone can edit a label: label, title and time must all fit.
 */
export const answers = (item: FoundItem, sent: Unanswered): boolean =>
  item.disputeId === null && item.labels.includes(sent.label) && sent.titles.some((t) => item.summary.startsWith(t)) && item.createdAt !== null && Date.parse(item.createdAt) >= Date.parse(sent.at) - CLOCKS_APART_MS;

/** Demo dispute ids repeat. Only take over a work item known to date from this setup. */
export const madeSince = (createdAt: string | null, since: string): boolean => createdAt !== null && Date.parse(createdAt) >= Date.parse(since);

/**
 * Jira's search can trail a new work item, so for this long after a create was sent a search that finds nothing
 * does not show that nothing was made. Intake waits as long before it creates again.
 */
const SEARCH_TRAILS_MS = 3 * 60_000;
export const mayStillAppear = (sentAt: number, now: number): boolean => now - sentAt < SEARCH_TRAILS_MS;

/** What two accounts see, each thing once. The first account's view of it counts. */
export const seenByEither = <T extends { id: string }>(first: readonly T[], second: readonly T[]): T[] => [...new Map([...second, ...first].map((x) => [x.id, x])).values()];

/** How soon after a space is made Confluence has finished writing its home page. */
const HOME_WRITTEN_WITHIN_MS = 30_000;

/** Whether a space's home page is still the one Confluence put there: last written when the space was made. */
export const isUntouchedHome = (spaceMadeAt: string | undefined, lastWrittenAt: string | undefined): boolean =>
  !!spaceMadeAt && !!lastWrittenAt && Math.abs(Date.parse(lastWrittenAt) - Date.parse(spaceMadeAt)) <= HOME_WRITTEN_WITHIN_MS;

export interface DemoItems {
  /** Keys the demo recorded making. */
  recorded: ReadonlySet<string>;
  /** Keys of disputes in the ledger that are not the demo's. */
  real: ReadonlySet<string>;
  /** Titles of the generated deploys, incidents and tickets. */
  titles: ReadonlySet<string>;
  isDemoDispute: (externalId: string) => boolean;
  /** The app's own account, or null when Jira would not say. */
  appAccountId: string | null;
  unanswered: readonly Unanswered[];
}

/**
 * Whether the demo made this work item, in a project already proven to be setup's. One whose create reply was
 * lost is not recorded: either it is what the incidents page asked for, or the app made it and it holds a generated
 * title or a demo dispute. Where the project proves nothing, pass no recorded keys: they can be someone else's there.
 */
export function isDemoItem(item: FoundItem, demo: DemoItems): boolean {
  if (demo.real.has(item.key)) return false;
  if (demo.recorded.has(item.key) || demo.unanswered.some((sent) => answers(item, sent))) return true;
  if (demo.appAccountId === null || item.creatorId !== demo.appAccountId) return false;
  return item.disputeId !== null ? demo.isDemoDispute(item.disputeId) : demo.titles.has(item.summary);
}

/**
 * What to call a work item that keeps its project, so that what the admin reads is true of it. `recordOf` is the
 * dispute its stored record names and `rowOf` the one the ledger has under its key; only the first is proof, because
 * a row can be older than the project. It is 'unclear' when it looks like the demo's and nobody else is known to have
 * made it, and a 'dispute' only when the record says so, or the app made it, or the ledger and the work item agree.
 */
export function keptAs(item: FoundItem, recordOf: string | null, rowOf: string | null, demo: DemoItems): 'dispute' | 'work item' | 'unclear' {
  if (recordOf !== null) return demo.isDemoDispute(recordOf) ? 'unclear' : 'dispute';
  const byApp = demo.appAccountId === null ? null : item.creatorId === demo.appAccountId;
  if (byApp === false) return 'work item';
  if (item.disputeId !== null ? demo.isDemoDispute(item.disputeId) : byApp === null && demo.titles.has(item.summary)) return 'unclear';
  if (byApp) return item.disputeId !== null || rowOf !== null ? 'dispute' : 'work item';
  return rowOf !== null && rowOf === item.disputeId ? 'dispute' : 'work item';
}
