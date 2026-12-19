// Confluence wrappers: the policy space, policy pages and their versions, and page properties.
// Page versions cannot be backdated (spike S12), so each policy page carries a page property that
// records which policy version took effect when. The policy in force at purchase is read from it.

import api, { route } from '@forge/api';
import type { ObservedPolicyVersion, PolicyKind } from '../core/sources/types';
import { inUtc } from '../core/utc';

type Requester = Pick<ReturnType<typeof api.asApp>, 'requestConfluence'>;

export class ConfluenceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`${message} (HTTP ${status}): ${body.slice(0, 300)}`);
  }
}

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

async function call<T>(as: Requester, path: ReturnType<typeof route>, what: string, init?: { method: string; body?: unknown }): Promise<T> {
  const res = await as.requestConfluence(path, init ? { method: init.method, headers: JSON_HEADERS, body: init.body === undefined ? undefined : JSON.stringify(init.body) } : { headers: JSON_HEADERS });
  const text = await res.text();
  if (!res.ok) throw new ConfluenceError(what, res.status, text);
  return (text ? JSON.parse(text) : null) as T;
}

export const POLICY_PROPERTY = 'exhibita-policy';

/** Stored on each policy page: which policy version is which page version, and when each applied. */
export interface PolicyPageProperty {
  kind: PolicyKind;
  versions: { version: string; pageVersion: number; effectiveFrom: string; effectiveTo: string | null }[];
}

export interface SpaceInfo {
  id: string;
  key: string;
  homepageId?: string;
  createdAt?: string;
  description?: { plain?: { value?: string } | null } | null;
}

export async function findSpace(key: string, as: Requester = api.asUser()): Promise<SpaceInfo | null> {
  const res = await call<{ results: SpaceInfo[] }>(as, route`/wiki/api/v2/spaces?keys=${key}&description-format=plain`, `Looking up space ${key}`);
  return res.results[0] ?? null;
}

export async function createSpace(key: string, name: string, description: string, as: Requester = api.asUser()): Promise<SpaceInfo> {
  return call<SpaceInfo>(as, route`/wiki/api/v2/spaces`, `Creating space ${key}`, {
    method: 'POST',
    body: { key, name, description: { value: description, representation: 'plain' } },
  });
}

/**
 * Permanently delete a space and everything in it. Confluence does not put it in the trash, so nothing can be
 * restored. The v1 call takes only a key: the caller has just proven which space holds it.
 */
export async function deleteSpace(key: string, as: Requester = api.asUser()): Promise<void> {
  await call(as, route`/wiki/rest/api/space/${key}`, `Deleting space ${key}`, { method: 'DELETE' });
}

export interface PageInfo {
  id: string;
  title: string;
  version: { number: number; createdAt?: string };
  spaceId?: string;
  /** 'trashed' when someone has already deleted it: Confluence still answers for those. */
  status?: string;
  body?: { storage?: { value?: string } };
  _links?: { webui?: string; base?: string };
}

/** A page by its title, with its body: setup looks there for the mark of its own run. */
export async function findPage(spaceId: string, title: string, as: Requester = api.asUser()): Promise<PageInfo | null> {
  const res = await call<{ results: PageInfo[] }>(as, route`/wiki/api/v2/spaces/${spaceId}/pages?title=${title}&limit=5&body-format=storage`, `Looking up page ${title}`);
  return res.results.find((p) => p.title === title) ?? null;
}

/** Pages of 250 read before giving up on seeing a whole space. */
const LIST_PAGES = 20;

/** The pages, or the blog posts, of a space that this account may open. `complete` is false when there are more than were read. */
export async function listSpaceContent(spaceId: string, kind: 'pages' | 'blogposts', as: Requester = api.asUser()): Promise<{ items: { id: string; title: string }[]; complete: boolean }> {
  const items: { id: string; title: string }[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < LIST_PAGES; i++) {
    const res: { results: { id: string; title: string }[]; _links?: { next?: string } } = await call(
      as,
      cursor ? route`/wiki/api/v2/spaces/${spaceId}/${kind}?limit=250&cursor=${cursor}` : route`/wiki/api/v2/spaces/${spaceId}/${kind}?limit=250`,
      `Listing the ${kind} of a space`,
    );
    items.push(...res.results);
    if (!res._links?.next) return { items, complete: true };
    cursor = new URL(res._links.next, 'https://example.test').searchParams.get('cursor');
    if (!cursor) break;
  }
  return { items, complete: false };
}

export async function createPage(spaceId: string, title: string, storageBody: string, as: Requester = api.asUser()): Promise<PageInfo> {
  return call<PageInfo>(as, route`/wiki/api/v2/pages`, `Creating page ${title}`, {
    method: 'POST',
    body: { spaceId, status: 'current', title, body: { representation: 'storage', value: storageBody } },
  });
}

/**
 * Move a page to the Confluence trash. Confluence asks for the delete:page:confluence scope, which the app does
 * not have (D-30), so expect a 401 and treat the page as one for a person to delete.
 */
export async function deletePage(pageId: string, as: Requester = api.asUser()): Promise<void> {
  await call(as, route`/wiki/api/v2/pages/${pageId}`, `Removing page ${pageId}`, { method: 'DELETE' });
}

export async function updatePage(page: PageInfo, storageBody: string, message: string, as: Requester = api.asUser()): Promise<PageInfo> {
  return call<PageInfo>(as, route`/wiki/api/v2/pages/${page.id}`, `Updating page ${page.title}`, {
    method: 'PUT',
    body: { id: page.id, status: 'current', title: page.title, body: { representation: 'storage', value: storageBody }, version: { number: page.version.number + 1, message } },
  });
}

interface PropertyRead {
  id: string;
  key: string;
  value: unknown;
  version: { number: number };
}

export async function getPageProperty<T>(pageId: string, key: string, as: Requester = api.asApp()): Promise<T | null> {
  const res = await call<{ results: PropertyRead[] }>(as, route`/wiki/api/v2/pages/${pageId}/properties?key=${key}`, `Reading ${key} on page ${pageId}`);
  return (res.results[0]?.value as T | undefined) ?? null;
}

export async function setPageProperty(pageId: string, key: string, value: unknown, as: Requester = api.asUser()): Promise<void> {
  const res = await call<{ results: PropertyRead[] }>(as, route`/wiki/api/v2/pages/${pageId}/properties?key=${key}`, `Reading ${key} on page ${pageId}`);
  const existing = res.results[0];
  if (existing) {
    await call(as, route`/wiki/api/v2/pages/${pageId}/properties/${existing.id}`, `Updating ${key} on page ${pageId}`, {
      method: 'PUT',
      body: { key, value, version: { number: existing.version.number + 1 } },
    });
  } else {
    await call(as, route`/wiki/api/v2/pages/${pageId}/properties`, `Setting ${key} on page ${pageId}`, { method: 'POST', body: { key, value } });
  }
}

export async function getPage(pageId: string, as: Requester = api.asApp()): Promise<PageInfo | null> {
  const res = await as.requestConfluence(route`/wiki/api/v2/pages/${pageId}`, { headers: JSON_HEADERS });
  if (res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) throw new ConfluenceError(`Reading page ${pageId}`, res.status, text);
  return JSON.parse(text) as PageInfo;
}

/** What a page says, in storage format. Null when the page is gone or this account cannot see it. */
export async function readPageBody(pageId: string, as: Requester = api.asUser()): Promise<string | null> {
  try {
    return (await call<PageInfo>(as, route`/wiki/api/v2/pages/${pageId}?body-format=storage`, `Reading page ${pageId}`)).body?.storage?.value ?? null;
  } catch (e) {
    if (e instanceof ConfluenceError && e.status === 404) return null;
    throw e;
  }
}

/** Every version of a policy page, as the collectors see it. Empty if the page has no policy property. */
export async function readPolicyVersions(pageId: string, siteUrl: string | null, as: Requester = api.asApp()): Promise<ObservedPolicyVersion[]> {
  // The page first: a deleted page has no properties to read, and asking for them would fail instead.
  const page = await getPage(pageId, as);
  const prop = page && (await getPageProperty<PolicyPageProperty>(pageId, POLICY_PROPERTY, as));
  if (!page || !prop) return [];
  const webui = page._links?.webui;
  const url = siteUrl && webui ? `${siteUrl}/wiki${webui}` : undefined;
  return prop.versions.map((v) => ({
    pageId,
    title: page.title,
    ...(url ? { url: `${url}?pageVersion=${v.pageVersion}` } : {}),
    kind: prop.kind,
    version: v.version,
    effectiveFrom: inUtc(v.effectiveFrom),
    effectiveTo: v.effectiveTo && inUtc(v.effectiveTo),
  }));
}
