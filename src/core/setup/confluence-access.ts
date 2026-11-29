// What to tell an admin when Exhibita cannot reach Confluence. Exhibita is installed separately in Jira and
// in Confluence; a site with only the Jira install answers 403 "The app is not installed on this
// instance", which says nothing about what to do (found on the first production install).

export function explainConfluenceFailure(status: number, body: string): string {
  if (/not installed/i.test(body)) {
    return 'Exhibita is installed in Jira but not in Confluence on this site. It reads refund policies and writes defense packs in Confluence, so install it in Confluence too: use the same installation link and choose Confluence, then try again.';
  }
  if (status === 401 || status === 403) {
    return `Confluence refused access (HTTP ${status}). Check that Confluence is on this site and that you can create spaces, then try again.`;
  }
  return `Confluence did not answer as expected (HTTP ${status}). Try again in a minute.`;
}
