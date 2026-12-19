// Sites larger than the demo: how many requests the pages and the actions make, how many of them follow one
// another, and what is said when Jira cannot return a work item just now. The counts are upper bounds, so a later
// change cannot bring back a read per incident, a write per dispute or a look at every deleted work item.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { fetchIssues } from '../../src/lib/jira';
import { clusterForIssue } from '../../src/lib/systemic';
import { systemicHandler } from '../../src/resolvers/systemic';
import { findRelatedDisputes } from '../../src/actions';
import { bulkSite, manyIncidents } from '../support/bulk-site';
import { demoSite, issueFor } from '../support/demo-site';
import { hidden, httpHooks, invoke, issues, kvReads, notJustNow, runSql, sqlHooks, type FakeRequest } from '../support/forge';
import { inWaves } from '../support/waves';

const call = async (fn: string, payload: unknown = {}): Promise<any> => {
  const r: any = await invoke(systemicHandler, fn, payload);
  if (r?.__exhibitaError) throw new Error(r.__exhibitaError);
  return r;
};
const cardIn = (view: any, incidentKey: string) => view.clusters.find((c: any) => c.cluster.incidentKey === incidentKey);
const card = async (incidentKey = 'INC-1') => cardIn(await call('getView'), incidentKey);
const reviewed = (c: any) => c.plan.accept.map(({ issueKey, token }: any) => ({ issueKey, token }));
const idOf = (key: string) => issues.get(key)!.id;
const single = (r: FakeRequest) => r.method === 'GET' && /\/issue\/(DSP|INC|DEP)-\d+\?/.test(r.path);
const disputeKeys = () => [...issues.keys()].filter((k) => k.startsWith('DSP-'));

describe('LIM-1: the requests do not grow with the number of incidents', () => {
  it('the demo takes no more than it did', async () => {
    await demoSite();
    // Four of the SQL requests read the other half of a payment taken twice, one what disputes settled, and one which
    // disputes are behind each card. They run beside others, so no wave is added.
    const view = await inWaves(() => call('getView'));
    expect([view.waves <= 18, view.sql.length <= 28, view.jira.length <= 5, view.kv <= 73], `${view.waves} ${view.sql.length} ${view.jira.length} ${view.kv}`).toEqual([true, true, true, true]);
    const tool = await inWaves(() => clusterForIssue(idOf('DSP-1')));
    expect([tool.waves <= 15, tool.sql.length <= 26, tool.jira.length <= 3], `${tool.waves} ${tool.sql.length} ${tool.jira.length}`).toEqual([true, true, true]);
    expect(cardIn(view.result, 'INC-1')).toMatchObject({ labels: { cost: '$6,062.00' }, blast: { customersNotYetDisputed: 212 } });
  });

  it('1,000 disputes over 300 incidents: the page', async () => {
    await manyIncidents(1000, 300);
    kvReads.length = 0;
    const r = await inWaves(() => call('getView'));
    expect(r.result.clusters.filter((c: any) => c.disputes.length >= 3)).toHaveLength(300);
    expect(r.result.clusters.every((c: any) => c.incidentTitle !== null)).toBe(true);
    expect(r.sql.length).toBeLessThanOrEqual(40);
    expect(r.peak.sql).toBeLessThanOrEqual(15);
    expect(r.jira.filter(single)).toEqual([]);
    expect(r.jira.length).toBeLessThanOrEqual(35);
    expect(r.peak.jira).toBeLessThanOrEqual(4);
    expect(kvReads.length).toBeLessThanOrEqual(200);
    expect(r.waves).toBeLessThanOrEqual(50);
  }, 60_000);

  it('1,000 disputes over 300 incidents: one dispute asked about builds one cluster', async () => {
    await manyIncidents(1000, 300);
    const whole = await card('INC-105');
    const key = whole.disputes[0].issueKey as string;
    const r = await inWaves(() => clusterForIssue(idOf(key)));
    expect(r.result.view).toMatchObject({ cluster: { incidentKey: 'INC-105' }, labels: whole.labels });
    expect(r.sql.length).toBeLessThanOrEqual(40);
    expect(r.jira.length).toBeLessThanOrEqual(12);
    // Nothing is read for another incident.
    expect(r.kv).toBeLessThanOrEqual(1000 + 10);
    expect(r.waves).toBeLessThanOrEqual(31);
  }, 60_000);

  it('each incident gets its own figures, as when it is asked about alone', async () => {
    await manyIncidents(60, 12);
    const token = (await card('INC-103')).tokens.refunds;
    runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) SELECT 'INC-104', id, NULL FROM refunds WHERE id IN ('REF-1002', 'REF-1003')");
    runSql("INSERT INTO incident_impacts (incident_key, refund_id, charge_id) SELECT 'INC-105', id, NULL FROM refunds WHERE id = 'REF-1003'");
    await call('queueRefunds', { incidentKey: 'INC-104', token: (await card('INC-104')).tokens.refunds });
    const view = await call('getView');
    for (const c of view.clusters.filter((x: any) => x.disputes.length > 1)) {
      const alone = (await clusterForIssue(idOf(c.disputes[0].issueKey))).view!;
      expect({ labels: c.labels, toQueue: c.toQueue, queued: c.queuedRefunds, notQueued: c.notQueued, actions: Object.keys(c.actions), token: c.tokens.refunds })
        .toEqual({ labels: alone.labels, toQueue: alone.toQueue, queued: alone.queuedRefunds, notQueued: alone.notQueued, actions: Object.keys(alone.actions).filter((a) => ['accepted', 'refundsQueued', 'costBug'].includes(a)), token: alone.queueToken });
    }
    expect(cardIn(view, 'INC-104')).toMatchObject({ queuedRefunds: 2, actions: { refundsQueued: { count: 2 } } });
    expect(cardIn(view, 'INC-105')).toMatchObject({ queuedRefunds: 0, actions: {} });
    expect(cardIn(view, 'INC-103').tokens.refunds).toBe(token);
  });

  it('what was done to an incident is never left out because storage failed', async () => {
    const { kvHooks } = await import('../support/forge');
    await manyIncidents(12, 4);
    kvHooks.push((op, key) => { if (op === 'get' && key.startsWith('cluster:') && key.endsWith(':costBug')) throw new Error('storage is down'); });
    await expect(call('getView')).rejects.toThrow();
  });
});

describe('LIM-2: a renamed disputes project', () => {
  const rename = () => { for (const i of issues.values()) if (i.key.startsWith('DSP-')) i.key = i.key.replace('DSP-', 'CBK-'); };
  const ledger = () => runSql('SELECT external_id, issue_key, order_id, charge_order_id FROM disputes ORDER BY external_id');

  it('1,000 new keys are written in a few requests, before the first accept', async () => {
    await bulkSite(1000);
    const before = await inWaves(async () => call('acceptStep', { incidentKey: 'INC-1', reviewed: reviewed(await card()).slice(0, 1) }));
    rename();
    const c = await card();
    const r = await inWaves(() => call('acceptStep', { incidentKey: 'INC-1', reviewed: reviewed(c) }));
    expect(r.result.accepted).toHaveLength(6);
    expect(r.sql.filter((q) => /^\s*UPDATE disputes/.test(q)).length).toBeLessThanOrEqual(5);
    expect(r.waves).toBeLessThanOrEqual(before.waves + 70);
    expect(ledger().every((d) => String(d.issue_key).startsWith('CBK-'))).toBe(true);
    expect(new Set(ledger().map((d) => d.issue_key)).size).toBe(1000);
  }, 60_000);

  it('a row that says something else by then is left as it is', async () => {
    await bulkSite(30);
    const [taken] = ledger();
    rename();
    const c = await card();
    let done = false;
    sqlHooks.push((q) => { if (!done && /^\s*UPDATE disputes SET issue_key/.test(q)) { done = true; runSql("UPDATE disputes SET issue_key = 'OTHER-1' WHERE external_id = ?", taken!.external_id!); } });
    await call('queueRefunds', { incidentKey: 'INC-1', token: c.tokens.refunds });
    expect(done).toBe(true);
    expect(ledger()[0]!.issue_key).toBe('OTHER-1');
    expect(ledger().slice(1).every((d) => String(d.issue_key).startsWith('CBK-'))).toBe(true);
  });

  it('orders the ledger lacks are filled in together, and a known one is never replaced', async () => {
    await bulkSite(300);
    const was = ledger();
    runSql('UPDATE disputes SET order_id = NULL');
    const c = await card();
    let done = false;
    sqlHooks.push((q) => { if (!done && /^\s*UPDATE disputes SET order_id/.test(q)) { done = true; runSql("UPDATE disputes SET order_id = 'ORD-KNOWN' WHERE external_id = ?", was[0]!.external_id!); } });
    const r = await inWaves(() => call('queueRefunds', { incidentKey: 'INC-1', token: c.tokens.refunds }));
    expect(r.sql.filter((q) => /^\s*UPDATE disputes/.test(q)).length).toBeLessThanOrEqual(2);
    expect(ledger()).toEqual([{ ...was[0], order_id: 'ORD-KNOWN' }, ...was.slice(1)]);
  });
});

describe('LIM-3: a work item Jira cannot return just now is not a missing one', () => {
  beforeEach(() => demoSite());
  /** One in the incident's cluster. */
  const dsp = () => issueFor('ORD-10001').key;
  const queueOf = async () => { const { counts, atStake } = await call('getQueue'); return { counts, atStake }; };

  it('the queue asks once more and keeps it', async () => {
    const before = await queueOf();
    notJustNow.set('DSP-7', 1);
    expect(await queueOf()).toEqual(before);
    expect(before.counts.total).toBe(63);
  });
  it('the queue says it could not be read, rather than leave it out', async () => {
    notJustNow.set('DSP-7', Infinity);
    await expect(call('getQueue')).rejects.toThrow(/just now/);
  });
  it('one that is deleted or hidden is still simply left out', async () => {
    issues.delete('DSP-7');
    hidden.add('DSP-8');
    expect((await queueOf()).counts.total).toBe(61);
  });
  it('one that was hidden since is not shown because the bulk answer could not tell', async () => {
    notJustNow.set('DSP-7', 1);
    httpHooks.push((r) => { if (r.path.includes('/issue/') && !r.path.includes('bulkfetch')) hidden.add('DSP-7'); });
    expect((await queueOf()).counts.total).toBe(62);
  });

  it('the page counts it, and withholds nothing', async () => {
    const before = await call('getView');
    notJustNow.set(dsp(), 1);
    expect(await call('getView')).toEqual(before);
  });
  it('the page fails when it stays so, for the app and for the person', async () => {
    const down = (as: 'app' | 'user') => httpHooks.push((r) => { if (r.as === as) notJustNow.set(dsp(), Infinity); else notJustNow.delete(dsp()); });
    for (const as of ['app', 'user'] as const) {
      down(as);
      await expect(call('getView')).rejects.toThrow(/just now/);
      httpHooks.length = 0;
    }
  });
  it('an action never says the person lacks access, and changes nothing', async () => {
    const c = await card();
    httpHooks.push((r) => { if (r.as === 'user') notJustNow.set(dsp(), Infinity); else notJustNow.delete(dsp()); });
    await expect(call('queueRefunds', { incidentKey: 'INC-1', token: c.tokens.refunds })).rejects.toThrow('Jira could not check which of these disputes you can see just now, so nothing was changed.');
    expect(runSql('SELECT COUNT(*) AS n FROM refund_queue')[0]!.n).toBe(0);
    expect(JSON.stringify(await findRelatedDisputes({ issueKey: 'DSP-2' } as never))).toContain('could not check');
  });
  it('an action never remembers it as gone', async () => {
    const c = await card();
    notJustNow.set(dsp(), 1);
    await call('queueRefunds', { incidentKey: 'INC-1', token: c.tokens.refunds });
    expect(runSql('SELECT COUNT(*) AS n FROM disputes WHERE missing_since IS NOT NULL')[0]!.n).toBe(0);
  });
  it('also one remembered as gone, when it is back', async () => {
    const before = await card();
    runSql('UPDATE disputes SET missing_since = ? WHERE issue_key = ?', new Date().toISOString().slice(0, 23).replace('T', ' '), dsp());
    notJustNow.set(dsp(), 1);
    expect((await card()).disputes).toEqual(before.disputes);
  });
  it('when Jira returns almost nothing, it is not asked for each one', async () => {
    for (const key of disputeKeys()) notJustNow.set(key, Infinity);
    const r = await inWaves(() => fetchIssues(disputeKeys()).then(() => 'answered', (e: Error) => e.message));
    expect(r.result).toMatch(/just now/);
    expect(r.jira).toHaveLength(1);
  });
});

describe('LIM-4: many deleted dispute work items', () => {
  const marked = () => Number(runSql('SELECT COUNT(*) AS n FROM disputes WHERE missing_since IS NOT NULL')[0]!.n);
  const askedSingly = (r: { jira: FakeRequest[] }) => r.jira.filter(single).flatMap((x) => /DSP-\d+/.exec(x.path)?.[0] ?? []);
  const singles = (r: { jira: FakeRequest[] }) => askedSingly(r).length;
  const act = async () => inWaves(async () => call('acceptStep', { incidentKey: 'INC-1', reviewed: reviewed(await card()) }));

  it('900 of 1,000: every load is bounded, loading writes nothing, and actions work through them', async () => {
    await bulkSite(1000);
    for (const key of disputeKeys().slice(0, 900)) issues.delete(key);
    const load = await inWaves(() => call('getView'));
    expect(singles(load)).toBe(100);
    expect(load.waves).toBeLessThanOrEqual(60);
    expect(load.result.clusters[0].disputes).toHaveLength(100);
    const tool = await inWaves(() => clusterForIssue(idOf(disputeKeys()[0]!)));
    expect(singles(tool)).toBe(100);
    // The page and the agent may be used by people who may not act, so neither writes anything (D-06).
    for (const r of [load, tool]) expect(r.sql.filter((q) => !/^\s*SELECT/.test(q))).toEqual([]);
    expect(marked()).toBe(0);

    const first = await act();
    expect(first.result.accepted).toHaveLength(6);
    // Only what Jira said it does not have: the other 800 were not asked about.
    expect(marked()).toBe(100);
    for (let n = 2; n <= 9; n++) { await act(); expect(marked()).toBe(n * 100); }
    const done = await inWaves(() => call('getView'));
    expect(singles(done)).toBe(0);
    expect(marked()).toBe(900);
  }, 120_000);

  it('one not asked about yet comes before one that was already found to be gone', async () => {
    await bulkSite(250);
    const gone = disputeKeys().slice(0, 150);
    for (const key of gone) issues.delete(key);
    runSql(`UPDATE disputes SET missing_since = '2026-01-01 00:00:00.000' WHERE issue_key IN (${gone.slice(0, 120).map(() => '?').join(', ')})`, ...gone.slice(0, 120));
    const asked = new Set(askedSingly(await inWaves(() => call('getView'))));
    expect(asked.size).toBe(100);
    expect(gone.slice(120).every((key) => asked.has(key))).toBe(true);
  });

  it('one that was not asked about counts as one that is gone does: unknown, so nothing is paid or cancelled for it', async () => {
    await demoSite(['ORD-10001', 'ORD-10002', 'ORD-10003']);
    const c = await card();
    await call('queueRefunds', { incidentKey: 'INC-1', token: c.tokens.refunds });
    issues.delete(issueFor('ORD-10002').key);
    const whenAsked = await card();
    // 100 rows that come first have no work item either, so this one is past what one load asks about.
    for (let n = 1; n <= 100; n++) runSql("INSERT INTO disputes (rowid, external_id, issue_key, received_at) VALUES (?, ?, ?, '2026-12-01 00:00:00.000')", -n, `dp_old_${n}`, `DSP-${9000 + n}`);
    const r = await inWaves(() => call('getView'));
    expect(askedSingly(r)).toHaveLength(100);
    expect(askedSingly(r).every((key) => key.startsWith('DSP-90') || key === 'DSP-9100')).toBe(true);
    expect(cardIn(r.result, 'INC-1')).toEqual(whenAsked);
  });
});
