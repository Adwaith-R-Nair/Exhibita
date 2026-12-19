// Title hiding leaves Exhibita's own words alone and misses no title it wrote itself (D-29).

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import * as actions from '../../src/actions';
import { collectAndSave } from '../../src/lib/collect';
import { readStoredRecord } from '../../src/lib/records';
import { panelHandler } from '../../src/resolvers/panel';
import { systemicHandler } from '../../src/resolvers/systemic';
import { demoSite, issueFor } from '../support/demo-site';
import { hidden, httpHooks, invoke, issues, pages, published, reply, requests, store } from '../support/forge';

beforeEach(() => { for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
const panel = async (order: string) => {
  const t = issueFor(order);
  return invoke(panelHandler, 'getEvaluation', {}, { extension: { issue: { key: t.key, id: t.id } } }) as Promise<{ evidence: { type: string; state: string; source: { key: string; title?: string } }[] }>;
};

describe('S3: a short title is hidden where Exhibita writes it', () => {
  it.each(['DNS', 'DB', 'Q4', 'C++', 'DNS outage'])('%s', async (title) => {
    await demoSite(['ORD-10001']);
    issues.get('INC-1')!.summary = title;
    const d = issueFor('ORD-10001');
    await collectAndSave(d, (await readStoredRecord(d.id))!, 'DSP');
    const wrote = `INC-1 (${title})`;
    expect(JSON.stringify(await panel('ORD-10001'))).toContain(wrote);
    hidden.add('INC-1');
    const out = JSON.stringify([await panel('ORD-10001'), await actions.getCaseAgainst({ issueKey: d.key }), await actions.evaluateRubric({ issueKey: d.key })]);
    expect(out).toContain('INC-1 (a title you cannot see)');
    expect(out).not.toContain(wrote);
  });

  it('and the same letters elsewhere in the text are left alone', async () => {
    await demoSite(['ORD-10001']);
    issues.get('INC-1')!.summary = 'the';
    const d = issueFor('ORD-10001');
    await collectAndSave(d, (await readStoredRecord(d.id))!, 'DSP');
    hidden.add('INC-1');
    expect(JSON.stringify(await panel('ORD-10001'))).toContain('the customer');
  });
});

describe('SHOWN-1, A-1: a page title the reader cannot see is not in any field, its address included', () => {
  it('panel, its stages and every agent tool, while the stored evidence keeps the address it had', async () => {
    await demoSite(['ORD-10252']);
    for (const p of pages.values()) p.title = `Layoffs Plan: ${p.title}`;
    const d = issueFor('ORD-10252');
    const ctx = { extension: { issue: { key: d.key, id: d.id } } };
    await collectAndSave(d, (await readStoredRecord(d.id))!, 'DSP');
    const policy = async () => (await panel('ORD-10252')).evidence.find((e) => e.type === 'policy')!.source as { key: string; title: string; url: string };
    const open = await policy();
    expect(open.title).toContain('Layoffs');
    expect(open.url).toContain('Layoffs');
    const stored = JSON.stringify(store.get(`record:${d.id}`));

    httpHooks.push((r) => (r.as === 'user' && /^\/wiki\/api\/v2\/pages\/\d+$/.test(r.path) ? reply(404, {}) : undefined));
    const closed = await policy();
    expect(closed).toEqual({ ...open, title: 'a title you cannot see', url: `https://example.atlassian.net/wiki/spaces/EX/pages/${open.key}?pageVersion=${/pageVersion=(\d+)/.exec(open.url)![1]}` });
    const { run } = published.at(-1)!.message as { run: string };
    const all = [
      await panel('ORD-10252'),
      await invoke(panelHandler, 'getEvaluation', { run, stage: 'policies' }, ctx),
      await invoke(panelHandler, 'stageAnswer', { run, stage: 'policies' }, ctx),
      ...(await Promise.all([actions.getDisputeContext, actions.evaluateRubric, actions.getCaseAgainst, actions.findRelatedDisputes].map((tool) => tool({ issueKey: d.key })))),
    ];
    expect(JSON.stringify(all)).not.toContain('Layoffs');
    expect(JSON.stringify(store.get(`record:${d.id}`))).toBe(stored);
  });
});

describe("ACC-10: a search Exhibita ran is its own words, not somebody's title", () => {
  it('reads the same for a user who can open everything, with nothing to check in Jira', async () => {
    await demoSite(['ORD-10252']);
    requests.length = 0;
    const out = await panel('ORD-10252');
    const absence = out.evidence.filter((e) => /^(tickets|incidents)\?/.test(e.source.key));
    expect(absence.length).toBeGreaterThan(0);
    for (const e of absence) expect(e.source.title).not.toMatch(/cannot see/);
    expect(JSON.stringify(out)).not.toContain('a title you cannot see');
    expect(JSON.stringify(requests.filter((r) => r.path.includes('bulkfetch')))).not.toContain('?order=');
  });
});

describe("MEET-1: only a cited title is hidden, never the app's own words, ids or values", () => {
  interface Finding { severity: string; title: string; detail: string; evidence: unknown[] }
  const ask = async (order: string) => {
    const d = issueFor(order);
    const view = (await panel(order)) as unknown as { findings: Finding[]; evidence: { id: string; type: string; state: string; source: { key: string } }[]; dispute: unknown; evaluation: unknown };
    return { view, context: await actions.getDisputeContext({ issueKey: d.key }), rubric: await actions.evaluateRubric({ issueKey: d.key }), against: await actions.getCaseAgainst({ issueKey: d.key }) };
  };
  it.each(['Decisive', 'Refund', 'Credit not processed', 'accept'])('an incident called "%s" that the reader cannot open', async (title) => {
    await demoSite(['ORD-10001']);
    issues.get('INC-1')!.summary = title;
    const d = issueFor('ORD-10001');
    await collectAndSave(d, (await readStoredRecord(d.id))!, 'DSP');
    const open = await ask('ORD-10001');
    hidden.add('INC-1');
    const closed = await ask('ORD-10001');
    // The same answer, word for word, but for the one title in the places Exhibita writes it.
    const expected = JSON.parse(JSON.stringify(open).replaceAll(`INC-1 (${title})`, 'INC-1 (a title you cannot see)').replaceAll(`"title":"${title}","url":"https://example.atlassian.net/browse/INC-1"`, '"title":"a title you cannot see","url":"https://example.atlassian.net/browse/INC-1"'));
    expect(JSON.parse(JSON.stringify(closed))).toEqual(expected);
    expect(JSON.stringify(closed)).not.toEqual(JSON.stringify(open));
  });

  it('one Jira check and one read of each cited page, however often a title is cited', async () => {
    await demoSite(['ORD-10001']);
    requests.length = 0;
    await panel('ORD-10001');
    const asked = requests.filter((r) => r.as === 'user' && (r.path.includes('bulkfetch') || r.product === 'confluence')).map((r) => r.path);
    expect(asked.filter((p) => p.includes('bulkfetch'))).toHaveLength(1);
    expect(new Set(asked).size).toBe(asked.length);
  });
});

describe('SURF-10: an incident that was moved is still the incident somebody can see', () => {
  type View = { clusters: { incidentTitle: string | null }[] };
  it('keeps its title for a reader who can open it, and hides it from one who cannot', async () => {
    await demoSite(['ORD-10001', 'ORD-10002', 'ORD-10003']);
    const incident = issues.get('INC-1')!;
    incident.key = 'OPS-4';
    const key = issueFor('ORD-10001').key;
    const all = async () => JSON.stringify([await panel('ORD-10001'), await actions.evaluateRubric({ issueKey: key }), await actions.findRelatedDisputes({ issueKey: key })]);
    expect(await all()).not.toContain('a title you cannot see');
    expect(((await actions.findRelatedDisputes({ issueKey: key })) as { incident: { title: string } }).incident.title).toBe(incident.summary);
    expect(((await invoke(systemicHandler, 'getView')) as View).clusters[0]!.incidentTitle).toBe(incident.summary);
    hidden.add('OPS-4');
    expect(await all()).not.toContain(incident.summary);
    expect(((await invoke(systemicHandler, 'getView')) as View).clusters[0]!.incidentTitle).toBeNull();
  });

  it('asks Jira once when items are only hidden, not one by one', async () => {
    await demoSite(['ORD-10001']);
    hidden.add('INC-1');
    const key = issueFor('ORD-10001').key;
    requests.length = 0;
    await actions.evaluateRubric({ issueKey: key });
    expect(requests.filter((r) => r.as === 'user' && r.path.includes('/issue/INC-1'))).toEqual([]);
  });
});
