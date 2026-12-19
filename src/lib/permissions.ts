// Authorisation checks made as the calling user. Module visibility is not authorisation, so anything
// that changes state or reveals a dispute checks the user's own Jira permissions first (review A2, A3).

import api, { route } from '@forge/api';
import { isTemporary as isTemporaryStatus } from '../core/setup/ownership';
import { getIssue, JiraError, projectExists, type IssueInfo } from './jira';

export class NotAllowedError extends Error {}

/** The project the settings name is not in Jira, so nobody can be allowed anything in it. */
export class NoProjectError extends NotAllowedError {}

/** For a check Jira could not make. It says nothing about what the person may do, so it is never read as a refusal or as leave. */
const COULD_NOT_CHECK = 'Jira could not check this just now. Try again in a minute.';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Atlassian sometimes answers 403 "Tenant is restricted" while it maintains or migrates a site, and 429 or
 * 5xx under load. Those are temporary; a permission check must not turn them into "you are not allowed".
 */
const isTemporary = (status: number, body: string) => isTemporaryStatus(status) || (status === 403 && /tenant is restricted/i.test(body));

async function checkWithRetry(path: ReturnType<typeof route>): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await api.asUser().requestJira(path, { headers: { Accept: 'application/json' } });
    if (res.ok) return res as unknown as Response;
    const body = await res.text();
    if (!isTemporary(res.status, body) || attempt >= 2) {
      if (isTemporary(res.status, body)) throw new Error('Atlassian is doing maintenance on this site right now. Wait a minute, then try again.');
      throw Object.assign(new NotAllowedError(`Could not check your permissions (HTTP ${res.status}).`), { status: res.status });
    }
    await sleep(1500 * (attempt + 1));
  }
}

/** The caller must hold Administer Jira. Used by every state-changing setup-page call. */
export async function requireSiteAdmin(): Promise<void> {
  const res = await checkWithRetry(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  const body = (await res.json()) as { permissions?: { ADMINISTER?: { havePermission?: boolean } } };
  if (!body.permissions?.ADMINISTER?.havePermission) throw new NotAllowedError('Only Jira administrators can change Exhibita setup.');
}

/**
 * The work item as the calling user sees it now, or null when they cannot see it, as Jira itself decides. One that
 * was moved is found by its old key and answers with its current one. Throws when Jira could not say.
 */
export async function issueForUser(issueKey: string): Promise<IssueInfo | null> {
  try {
    return await getIssue(issueKey, api.asUser());
  } catch (error) {
    if (error instanceof JiraError && !isTemporary(error.status, error.body)) return null;
    console.warn(`Could not check whether the user can see ${issueKey}`, error);
    throw new Error(COULD_NOT_CHECK);
  }
}

/** How a refusal by Jira begins, as opposed to a check that could not be made. */
const REFUSED = 'You need permission to';

async function requireAll(path: ReturnType<typeof route>, permissions: readonly string[], refusal: string): Promise<void> {
  const body = (await (await checkWithRetry(path)).json()) as { permissions?: Record<string, { havePermission?: boolean }> };
  if (permissions.some((p) => !body.permissions?.[p]?.havePermission)) throw new NotAllowedError(`${REFUSED} ${refusal}`);
}

/** The caller must hold these project permissions (for example BROWSE_PROJECTS, TRANSITION_ISSUES). */
export async function requireProjectPermissions(projectKey: string, permissions: readonly string[], what: string): Promise<void> {
  const refusal = `${what} in ${projectKey}.`;
  try {
    await requireAll(route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=${permissions.join(',')}`, permissions, refusal);
  } catch (error) {
    // Jira answers 404 both for a project that is not there and for one this person may not see.
    if ((error as { status?: number }).status !== 404) throw error;
    const exists = await projectExists(projectKey);
    if (exists === null) throw new Error(COULD_NOT_CHECK);
    if (exists) throw new NotAllowedError(`${REFUSED} ${refusal}`);
    throw new NoProjectError(`There is no project ${projectKey} in Jira, where Exhibita keeps disputes. A Jira administrator can create it or choose another on the Exhibita setup page.`);
  }
}

/** Whether the calling user can browse the project, as Jira decides. Throws when Jira could not say. */
export async function canBrowseProject(projectKey: string): Promise<boolean> {
  try {
    await requireProjectPermissions(projectKey, ['BROWSE_PROJECTS'], 'see disputes');
    return true;
  } catch (error) {
    if (error instanceof NoProjectError) throw error;
    if (error instanceof NotAllowedError) return false;
    console.warn(`Could not check whether the user can browse ${projectKey}`, error);
    throw new Error(COULD_NOT_CHECK);
  }
}

/** What a person needs to work a dispute: see it, move it and comment on it. Panel buttons and bulk actions share it. */
export const DISPUTE_WORK_PERMISSIONS = ['BROWSE_PROJECTS', 'TRANSITION_ISSUES', 'ADD_COMMENTS'] as const;

/** The caller must be able to work disputes in the disputes project. The actions on a whole cluster check this. */
export async function requireDisputeWork(projectKey: string): Promise<void> {
  await requireProjectPermissions(projectKey, DISPUTE_WORK_PERMISSIONS, 'work disputes');
}

/**
 * The caller must be able to work this dispute. Anything that changes what the submit gate rests on checks this.
 * Jira is asked about the work item itself: it may be in another project than the one on the setup page now.
 */
export async function requireWorkOn(issueKey: string): Promise<void> {
  await requireAll(
    route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=${DISPUTE_WORK_PERMISSIONS.join(',')}`,
    DISPUTE_WORK_PERMISSIONS,
    `work disputes in the project ${issueKey} is in.`,
  );
}

/**
 * Whether the caller may work this dispute, for the page to hide buttons. False only when Jira says no: a check
 * that could not be made says nothing (null), because the server decides again when a button is pressed.
 */
export async function canWorkOn(issueKey: string): Promise<boolean | null> {
  try {
    await requireWorkOn(issueKey);
    return true;
  } catch (error) {
    return error instanceof NotAllowedError && error.message.startsWith(REFUSED) ? false : null;
  }
}
