import { describe, expect, it } from 'vitest';
import { isProjectNameTaken, projectNameCandidates } from '../../src/core/setup/project-names';

describe('project names', () => {
  it('tries the plain name, then labelled variants', () => {
    expect(projectNameCandidates('Incidents', 'INC2')).toEqual(['Incidents', 'Incidents (Exhibita)', 'Incidents (INC2)']);
  });
  it('recognises Jira refusing a taken name, and nothing else', () => {
    expect(isProjectNameTaken(400, '{"errorMessages":[],"errors":{"projectName":"A project with that name already exists."}}')).toBe(true);
    expect(isProjectNameTaken(400, '{"errors":{"projectKey":"Project \'DSP\' uses this project key."}}')).toBe(false);
    expect(isProjectNameTaken(400, 'not json')).toBe(false);
    expect(isProjectNameTaken(403, '{"errors":{"projectName":"A project with that name already exists."}}')).toBe(false);
  });
});
