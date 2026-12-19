// The harness itself: the real intake and collection code must reach the demo's known verdicts on it.
// If this fails, do not trust the other tests in this folder.

import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { evaluateIssue } from '../../src/lib/evaluate-issue';
import { systemicView } from '../../src/lib/systemic';
import { CLUSTER_SIZE, demoSite } from '../support/demo-site';
import { issues } from '../support/forge';

describe('the demo world through the real platform code', () => {
  beforeAll(() => demoSite());

  it('reaches 40 Accept, 12 Fight and 11 Investigate', async () => {
    const counts = { accept: 0, fight: 0, investigate: 0 };
    const keys = [...issues.keys()].filter((k) => k.startsWith('DSP-'));
    expect(keys).toHaveLength(63);
    for (const key of keys) {
      const e = await evaluateIssue(key);
      expect(e.trust).toBe('verified');
      counts[e.verdict!.recommendation] += 1;
    }
    expect(counts).toEqual({ accept: 40, fight: 12, investigate: 11 });
  });

  it('traces 38 disputes and 212 customers to one incident', async () => {
    const { clusters } = await systemicView();
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.disputes).toHaveLength(CLUSTER_SIZE);
    expect(clusters[0]!.blast.customersNotYetDisputed).toBe(212);
    expect(clusters[0]!.labels).toEqual({ disputed: '$5,492.00', cost: '$6,062.00', owed: '$30,859.00' });
  });
});
