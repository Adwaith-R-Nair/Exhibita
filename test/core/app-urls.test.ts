import { describe, expect, it } from 'vitest';
import { appUrls } from '../../src/core/app-urls';

describe('appUrls', () => {
  it('derives the Exhibita page and setup page from a module localId', () => {
    expect(appUrls('ari:cloud:ecosystem::extension/app-1/env-2/static/exhibita-page')).toEqual({
      page: '/jira/apps/app-1/env-2',
      setup: '/jira/settings/apps/app-1/env-2',
    });
  });
  it('returns null when the localId has an unexpected shape', () => {
    expect(appUrls(undefined)).toBeNull();
    expect(appUrls('something-else')).toBeNull();
  });
});
