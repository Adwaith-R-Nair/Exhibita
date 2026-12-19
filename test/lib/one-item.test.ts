// One dispute has one work item, whatever happened between making it and the next delivery of its event: the disputes
// project is another by then, the work item was moved, its project is gone, or an earlier version left the note.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/faulty')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/faulty')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/faulty')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { processIntake } from '../../src/intake/consumer';
import { saveConfig } from '../../src/lib/config';
import { DEMO_STATE_KEY } from '../../src/lib/demo-label';
import { readStoredRecord } from '../../src/lib/records';
import { panelHandler } from '../../src/resolvers/panel';
import { demoSite, newDispute } from '../support/demo-site';
import { arm, disarm } from '../support/faulty';
import { later } from '../support/faults';
import { addIssue, addProject, apiModule, findIssue, gate, httpHooks, invoke, issues, moveIssue, reply, requests, runSql, store } from '../support/forge';

const ID = 'dp_real';
const CREATE = 'http jira POST /rest/api/3/issue$';
const deliver = (dispute = newDispute('ORD-10039', ID), retryContext?: { retryCount: number; retryData?: unknown }) => processIntake({ body: { dispute, raw: {} }, ...(retryContext ? { retryContext } : {}) } as never);
const items = () => [...issues.values()].filter((i) => JSON.stringify(i.description ?? '').includes(`Processor dispute: ${ID}`));
const ledgerKey = () => runSql('SELECT issue_key FROM disputes WHERE external_id = ?', ID)[0]?.issue_key;
const deleteProject = (key: string) => apiModule.default.asUser().requestJira(`/rest/api/3/project/${key}`, { method: 'DELETE' } as never);

/** Jira made the work item, and its answer never came. */
async function loseCreate() {
  arm(CREATE, 'after', 'timeout');
  await expect(deliver()).rejects.toThrow();
  disarm();
  expect(items()).toHaveLength(1);
  return items()[0]!;
}

/** The ledger, the record and the panel all lead to this one work item, and to no other. */
async function isItsOnly(item: { id: string }) {
  expect(items().map((i) => i.id)).toEqual([item.id]);
  const { key, id } = items()[0]!;
  expect(ledgerKey()).toBe(key);
  const record = await readStoredRecord(id);
  expect([record?.dispute.externalId, record?.collectedAt === null]).toEqual([ID, false]);
  expect(await invoke(panelHandler, 'getEvaluation', {}, { extension: { issue: { key, id } } })).toMatchObject({ state: 'ready', copyChanged: false });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await demoSite([]);
  addProject('OPS');
});
afterEach(() => { disarm(); vi.useRealTimers(); });

describe('NEW-1: the answer to the create was lost, and before the event comes again', () => {
  it('disputes go to another project: the work item stays where it was made and is used', async () => {
    const made = await loseCreate();
    await saveConfig({ projectKey: 'OPS' });
    later();
    expect(await deliver()).toBeUndefined();
    expect(made.key).toBe('DSP-1');
    await isItsOnly(made);
    expect(await deliver()).toBeUndefined();
    await isItsOnly(made);
  });

  it('disputes go to another project, two deliveries come at once, and then the setting is changed back', async () => {
    const made = await loseCreate();
    await saveConfig({ projectKey: 'OPS' });
    later();
    await Promise.all([deliver(), deliver()]);
    await saveConfig({ projectKey: 'DSP' });
    later();
    expect(await deliver()).toBeUndefined();
    await isItsOnly(made);
  });

  it('somebody moves it to a project disputes never went to', async () => {
    const made = await loseCreate();
    moveIssue(made.key, 'OPS');
    later();
    expect(await deliver()).toBeUndefined();
    await isItsOnly(made);
  });

  it.each([['it was made in', 'DSP'], ['disputes go to now', 'NEXT']])('somebody moves it, and the project %s is deleted', async (_which, deleted) => {
    const made = await loseCreate();
    moveIssue(made.key, 'OPS');
    addProject('NEXT');
    if (deleted === 'NEXT') await saveConfig({ projectKey: 'NEXT' });
    await deleteProject(deleted);
    later();
    expect(await deliver()).toBeUndefined();
    await isItsOnly(made);
  });

  it('its project is deleted with it and made again: it gets a new one, and somebody\'s own with its old key is left alone', async () => {
    await loseCreate();
    await deleteProject('DSP');
    const theirs = addIssue('DSP', { summary: 'Our own work', properties: { exhibita: { dispute: { externalId: ID } } } });
    later();
    expect(await deliver()).toBeUndefined();
    expect(theirs.key).toBe('DSP-1');
    expect(store.has(`record:${theirs.id}`)).toBe(false);
    await isItsOnly(items()[0]!);
  });

  it('a search that finds nothing yet is not believed until the wait is over', async () => {
    const made = await loseCreate();
    await saveConfig({ projectKey: 'OPS' });
    const hide = (r: { path: string }) => (r.path.startsWith('/rest/api/3/search') ? reply(200, { issues: [] }) : undefined);
    httpHooks.push(hide);
    expect(await deliver()).toBeDefined();
    httpHooks.splice(httpHooks.indexOf(hide), 1);
    later();
    expect(await deliver()).toBeUndefined();
    await isItsOnly(made);
  });
});

describe('a dispute arrives again while a reused key belongs to a creation whose answer was lost', () => {
  it.each([
    [false, false, false], [true, false, false], [false, true, false], [true, true, false],
    [false, false, true], [true, false, true], [false, true, true], [true, true, true],
  ])('keeps both disputes on their own work items (moved %s, key alone %s, new delivery first %s)', async (moved, legacy, currentFirst) => {
    const old = newDispute('ORD-10040', 'dp_previous');
    await deliver(old);
    const original = issues.get('DSP-1')!;
    if (legacy) store.set(`intake:${old.externalId}`, { issueKey: original.key });
    if (moved) moveIssue(original.key, 'OPS');
    await deleteProject('DSP');
    addProject('DSP');
    const current = await loseCreate();
    expect(current.key).toBe('DSP-1');
    expect(current.id).not.toBe(original.id);
    if (!currentFirst) await deliver(old);
    later();
    await deliver();
    if (currentFirst) await deliver(old);
    // The original may need replacing. The new item must retain the order and dispute it was made with.
    expect((await readStoredRecord(current.id))?.dispute).toMatchObject({ externalId: ID, orderId: 'ORD-10039' });
    await isItsOnly(current);
    const previous = findIssue(String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', old.externalId)[0]!.issue_key))!;
    expect((await readStoredRecord(previous.id))?.dispute).toMatchObject({ externalId: old.externalId, orderId: 'ORD-10040' });
    if (moved) expect(previous.id).toBe(original.id);
  });
});

describe('a work item in another project counts only with proof', () => {
  it('not somebody\'s own that says it holds the dispute, nor a ticket or incident the demo made', async () => {
    const copy = { exhibita: { dispute: { externalId: ID } } };
    const theirs = addIssue('OPS', { properties: copy });
    const ticket = [...issues.values()].find((i) => i.key.startsWith('SUP-'))!;
    Object.assign(ticket.properties, copy);
    store.set(DEMO_STATE_KEY, { itemIds: { [ticket.key]: ticket.id } });
    expect(await deliver()).toBeUndefined();
    expect([theirs, ticket].map((i) => store.has(`record:${i.id}`))).toEqual([false, false]);
    await isItsOnly(items()[0]!);
  });

  it('one that the note of an earlier version names by key is used, wherever disputes go now', async () => {
    expect(await deliver()).toBeUndefined();
    const made = items()[0]!;
    store.set(`intake:${ID}`, { issueKey: made.key });
    store.delete(`record:${made.id}`);
    runSql('DELETE FROM disputes WHERE external_id = ?', ID);
    await saveConfig({ projectKey: 'OPS' });
    expect(await deliver()).toBeUndefined();
    await isItsOnly(made);
  });
});

it('a worker whose answer came late does not delete its work item when that was found and then moved meanwhile', async () => {
  const g = gate();
  let first = true;
  // Jira makes it at once; only the answer takes minutes.
  httpHooks.push(async (r) => {
    if (!first || r.method !== 'POST' || r.path !== '/rest/api/3/issue') return undefined;
    first = false;
    const { key, id } = (await (await apiModule.default.asApp().requestJira(r.path, { method: 'POST', body: JSON.stringify(r.body) } as never)).json()) as { key: string; id: string };
    await g.hold();
    return reply(201, { key, id });
  });
  const slow = deliver();
  await g.arrived;
  later();
  expect(await deliver()).toBeUndefined();
  const made = items()[0]!;
  moveIssue(made.key, 'OPS');
  expect(await deliver()).toBeUndefined();
  g.open();
  await slow;
  await isItsOnly(made);
});

describe('LATE-4: a worker\'s create took so long that another delivery made the work item', () => {
  /** Delivers again whenever the queue is asked to, as Forge does. */
  async function settle(answer: Promise<unknown>) {
    for (let i = 0; i < 10; i++) {
      const again = (await answer.catch(() => ({ retryOptions: {} }))) as { retryOptions: { retryData?: unknown } } | undefined;
      if (!again) return;
      later();
      answer = deliver(undefined, { retryCount: i + 1, retryData: again.retryOptions.retryData });
    }
    throw new Error('the event is asked for without end');
  }
  async function lateCreate() {
    const g = gate();
    let first = true;
    httpHooks.push(async (r) => {
      if (first && r.method === 'POST' && r.path === '/rest/api/3/issue') { first = false; await g.hold(); }
      return undefined;
    });
    const slow = deliver();
    slow.catch(() => undefined);
    await g.arrived;
    later();
    expect(await deliver()).toBeUndefined();
    return { slow, other: items()[0]!, open: g.open };
  }
  /** The first requests like this one fail. */
  const failFirst = (times: number, status: number, like: (r: { method: string; path: string }) => boolean) =>
    httpHooks.push((r) => (times > 0 && like(r) ? (times--, reply(status, {})) : undefined));

  it.each([[503, 1], [429, 1], [503, 3]])('its own is deleted also when reading the other fails with %i, %i time(s)', async (status, times) => {
    const { slow, other, open } = await lateCreate();
    failFirst(times, status, (r) => r.method === 'GET' && r.path.includes(`/issue/${other.key}`));
    open();
    await settle(slow);
    await isItsOnly(other);
  });

  it('its own is deleted also when the first delete fails', async () => {
    const { slow, other, open } = await lateCreate();
    failFirst(1, 503, (r) => r.method === 'DELETE');
    open();
    await settle(slow);
    await isItsOnly(other);
  });

  it('a delete that Jira refuses for good is not asked for again, and the dispute keeps the one the ledger has', async () => {
    const { slow, other, open } = await lateCreate();
    failFirst(Infinity, 403, (r) => r.method === 'DELETE');
    open();
    await settle(slow);
    expect(ledgerKey()).toBe(other.key);
    expect(items()).toHaveLength(2);
  });

  it('keeps the sole survivor when the winning work item disappears before the slow worker returns', async () => {
    const { slow, other, open } = await lateCreate();
    issues.delete(other.key);
    open();
    const again = await slow;
    expect(items()).toHaveLength(1);
    const survivor = items()[0]!;
    await settle(Promise.resolve(again));
    await isItsOnly(survivor);
  });

  it('deletes the second item if removal deleted the winner before the retry', async () => {
    const { slow, other, open } = await lateCreate();
    failFirst(1, 503, (r) => r.method === 'GET' && r.path.includes(`/issue/${other.key}`));
    open();
    const again = (await slow) as unknown as { retryOptions: { retryData?: unknown } };
    issues.delete(other.key);
    store.set(DEMO_STATE_KEY, { runId: 'old', removing: true });
    await processIntake({ body: { dispute: newDispute('ORD-10039', ID), demo: true, demoRun: 'old', raw: {} },
      retryContext: { retryCount: 1, retryData: again.retryOptions.retryData } } as never);
    expect(items()).toHaveLength(0);
  });

  it('keeps the only surviving item when the other is deleted before cleanup retries', async () => {
    const { slow, other, open } = await lateCreate();
    failFirst(1, 503, (r) => r.method === 'GET' && r.path.includes(`/issue/${other.key}`));
    open();
    const again = await slow;
    issues.delete(other.key);
    const survivor = items()[0]!;
    expect(survivor).toBeDefined();
    await settle(Promise.resolve(again));
    await isItsOnly(survivor);
  });

  it('its own is kept when the ledger has come to lead to it before the event is back', async () => {
    const { slow, other, open } = await lateCreate();
    failFirst(1, 503, (r) => r.method === 'GET' && r.path.includes(`/issue/${other.key}`));
    open();
    const again = (await slow) as unknown as { retryOptions: { retryData?: unknown } };
    issues.delete(other.key);
    later();
    expect(await deliver()).toBeUndefined();
    const kept = items()[0]!;
    later();
    expect(await deliver(undefined, { retryCount: 1, retryData: again.retryOptions.retryData })).toBeUndefined();
    await isItsOnly(kept);
  });
});

describe('LATE-3: a delivery that took over the row of an earlier one and cannot make the work item', () => {
  const noOrder = () => newDispute('ORD-10039', ID, { orderId: null, chargeId: null });
  const row = () => runSql('SELECT issue_key, order_id FROM disputes WHERE external_id = ?', ID)[0];

  it('names a new delivery that cannot replace a vanished work item when the project is gone', async () => {
    const dispute = newDispute('ORD-10039', ID, { orderId: 'OTHER', chargeId: null });
    await deliver(dispute);
    await deleteProject('DSP');
    later();
    await expect(deliver(dispute)).rejects.toThrow(/not found/);
    expect(row()).toMatchObject({ issue_key: expect.stringMatching(/^pending:/), order_id: 'OTHER' });
  });

  it.each([['the create failed', 'before', 500], ['the answer to the create was lost, and its work item went with the project', 'after', 'timeout']] as const)('leaves the order it names, because the project is missing (%s)', async (_how, mode, err) => {
    arm(CREATE, mode, err);
    await expect(deliver()).rejects.toThrow();
    disarm();
    const before = row();
    await deleteProject('DSP');
    later();
    await expect(deliver(noOrder())).rejects.toThrow(/not found/);
    expect(row()).toEqual(before);
    await saveConfig({ projectKey: 'OPS' });
    expect(await deliver(noOrder())).toBeUndefined();
    expect(row()).toEqual({ issue_key: 'OPS-1', order_id: 'ORD-10039' });
    await isItsOnly(items()[0]!);
  });

  it.each([['was never made', 'before'], ['was deleted', null]] as const)('leaves the order it names, because Jira refuses the create (its work item %s)', async (_how, mode) => {
    if (mode) arm(CREATE, mode, 500);
    await deliver().catch(() => undefined);
    disarm();
    for (const i of items()) issues.delete(i.key);
    const before = row();
    later();
    arm(CREATE, 'before', 429);
    await expect(deliver(noOrder())).rejects.toThrow();
    disarm();
    expect(row()).toEqual(before);
    expect(await deliver(noOrder())).toBeUndefined();
    expect(row()).toMatchObject({ order_id: 'ORD-10039' });
    await isItsOnly(items()[0]!);
  });
});

it('a create that Jira timed out on (408) may have been carried out, so the claim is kept', async () => {
  const hook = (r: { method: string; path: string }) => (r.method === 'POST' && r.path === '/rest/api/3/issue' ? reply(408, {}) : undefined);
  httpHooks.push(hook);
  await expect(deliver()).rejects.toThrow();
  expect(ledgerKey()).toMatch(/:c$/);
});

it('a normal dispute costs one search, whatever project disputes went to before', async () => {
  await saveConfig({ projectKey: 'OPS' });
  requests.length = 0;
  expect(await deliver()).toBeUndefined();
  expect(requests.filter((r) => JSON.stringify(r.body ?? '').includes('externalId ='))).toHaveLength(1);
  expect(findIssue(String(ledgerKey()))?.key).toBe('OPS-1');
});
