// Links between Exhibita's own pages, derived from a module's localId
// (ari:cloud:ecosystem::extension/{appId}/{environmentId}/static/{moduleKey}).

export function appUrls(localId: string | undefined): { page: string; setup: string } | null {
  const m = /extension\/([^/]+)\/([^/]+)\/static\//.exec(localId ?? '');
  return m ? { page: `/jira/apps/${m[1]}/${m[2]}`, setup: `/jira/settings/apps/${m[1]}/${m[2]}` } : null;
}
