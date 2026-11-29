// Project names must be unique on a site, and common ones ("Incidents", "Customer support", "Disputes")
// are often taken. Found on the first production install: setup stopped with "A project with that name
// already exists". Setup tries the plain name, then clearly labelled variants.

export const projectNameCandidates = (name: string, key: string): string[] => [name, `${name} (Exhibita)`, `${name} (${key})`];

/** True when Jira refused a project because its name is in use (400, errors.projectName). */
export function isProjectNameTaken(status: number, body: string): boolean {
  if (status !== 400) return false;
  try {
    const parsed = JSON.parse(body) as { errors?: { projectName?: string } };
    return /already exists/i.test(parsed.errors?.projectName ?? '');
  } catch {
    return false;
  }
}
