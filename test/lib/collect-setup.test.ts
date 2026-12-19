// The ticket records of a demo, from the real setup to the real removal (D-31).

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { TICKETS } from '../../src/core/sources/codec';
import { admin, drain, installFullSite, kvKeys, resetSite, runRemoval, runSetup } from '../support/fullsite';
import { httpHooks, issues, reset, runSql, sqlHooks } from '../support/forge';
import { world } from '../support/demo-site';

beforeEach(() => {
  reset();
  resetSite();
  installFullSite();
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
const rows = () => runSql('SELECT * FROM support_tickets').map((r) => TICKETS.fromDb(r));

describe('setup records every ticket it creates', () => {
  it('with the same content as the copy on the ticket, and removal forgets them', async () => {
    expect((await runSetup()).status).toBe('done');
    await drain();
    expect(rows()).toHaveLength(world.tickets.length);
    for (const { issueId, ...record } of rows()) {
      const ticket = [...issues.values()].find((i) => i.id === issueId)!;
      expect(ticket.properties['exhibita-ticket']).toEqual(record);
    }
    expect((await runRemoval()).status).toBe('done');
    expect(rows()).toEqual([]);
    expect(kvKeys().filter((k) => !k.startsWith('config'))).toEqual([]);
  }, 60_000);

  it.each<[string, () => void]>([
    ['the stored record could not be written', () => {
      let failed = 0;
      sqlHooks.push((text) => { if (text.includes('support_tickets') && text.startsWith('INSERT') && failed++ === 3) throw new Error('sql is down'); });
    }],
    ['the copy on the ticket could not be written', () => {
      let failed = 0;
      httpHooks.unshift((r) => { if (r.method === 'PUT' && r.path.endsWith('/properties/exhibita-ticket') && failed++ === 3) throw new Error('no answer'); });
    }],
  ])('once each, when a step stopped because %s', async (_what, breakIt) => {
    breakIt();
    expect((await runSetup()).status).toBe('failed');
    await admin('seedStart');
    for (let i = 0; i < 400; i++) if ((await admin('seedStep')).status !== 'running') break;
    expect(rows()).toHaveLength(world.tickets.length);
    expect([...issues.values()].filter((i) => i.properties['exhibita-ticket'])).toHaveLength(world.tickets.length);
  }, 60_000);
});
