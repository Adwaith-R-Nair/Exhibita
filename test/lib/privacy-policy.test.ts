// What docs/PRIVACY.md says about stored data, held against what a dispute really leaves in app storage.
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);

import { processIntake } from '../../src/intake/consumer';
import { demoSite, issueFor, newDispute } from '../support/demo-site';
import { store } from '../support/forge';

it('says that the original event is kept whole, with the customer details in it, and names every kind of entry', async () => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await demoSite([]);
  const before = new Set(store.keys());
  const raw = { type: 'charge.dispute.created', data: { object: { evidence: { customer_name: 'Pat Doe', customer_email_address: 'pat@example.com', customer_purchase_ip: '203.0.113.9' } } } };
  await processIntake({ body: { dispute: newDispute('ORD-10039'), raw } } as never);
  const { id } = issueFor('ORD-10039');
  const kept = [...store].filter(([, value]) => JSON.stringify(value)?.includes('pat@example.com')).map(([key]) => key.replace(/:final:.*/, ':final'));
  expect(kept.sort()).toEqual([`progress:${id}:final`, `record:${id}`]);

  const policy = readFileSync('docs/PRIVACY.md', 'utf8');
  expect(policy).toMatch(/original event is also kept unchanged[^.]*with the dispute record in app storage and in the copy of the latest finished run/);
  expect(policy).toMatch(/can include a name, an email address or an IP address/);
  const kinds = new Set([...store.keys()].filter((k) => !before.has(k)).map((k) => `${k.split(':')[0]}:`));
  expect(kinds.size).toBeGreaterThan(2);
  // The record itself is described as "an evidence record per dispute".
  expect([...kinds].filter((kind) => kind !== 'record:' && !policy.includes(`\`${kind}\``))).toEqual([]);
});
