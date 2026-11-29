import { describe, expect, it } from 'vitest';
import { explainConfluenceFailure } from '../../src/core/setup/confluence-access';

describe('explainConfluenceFailure', () => {
  it('tells the admin to install Exhibita in Confluence when only the Jira install exists', () => {
    const m = explainConfluenceFailure(403, '{"code":403,"message":"The app is not installed on this instance"}');
    expect(m).toMatch(/install it in Confluence too/);
    expect(m).not.toMatch(/HTTP/);
  });
  it('names the status for other refusals and for unexpected answers', () => {
    expect(explainConfluenceFailure(403, 'forbidden')).toMatch(/refused access \(HTTP 403\)/);
    expect(explainConfluenceFailure(502, '')).toMatch(/HTTP 502/);
  });
});
