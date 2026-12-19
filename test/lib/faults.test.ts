// Stress findings on intake, cluster actions and collection (T1 to T7): one call that fails, or whose answer
// is lost, must leave a state a retry finishes, never a lost dispute and never a second work item.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/faulty')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/faulty')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/faulty')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { collectAndSave } from '../../src/lib/collect';
import { loadRecord, readStoredRecord } from '../../src/lib/records';
import { validateSubmit } from '../../src/validator/submit';
import { arm, disarm } from '../support/faulty';
import { call, card, demoSite, FEW, INC, intake, LATE, later, newDispute } from '../support/faults';
import { CLAIMED_WAIT_MS, CREATING_WAIT_MS, processIntake } from '../../src/intake/consumer';
import { MIGRATIONS } from '../../src/lib/sql';
import { creatingMarker, parseMarker, pendingAge, pendingMarker } from '../../src/lib/store';
import { issueFor } from '../support/demo-site';
import { gate, httpHooks, issues, kvHooks, reply, requests, runSql, store } from '../support/forge';

const itemsFor = (id: string) => [...issues.values()].filter((i) => JSON.stringify(i.description).includes(`Processor dispute: ${id}`));

describe('intake (T1 to T4)', () => {
  beforeEach(() => demoSite(FEW));

  it('T1: the claim took effect but its answer was lost: the retry makes the work item and the event is done', async () => {
    const d = newDispute(LATE);
    arm('sql INSERT IGNORE INTO disputes', 'after', 'throw');
    await expect(intake(d)).rejects.toThrow();
    disarm();
    expect(await intake(d)).toBeUndefined();
    expect(itemsFor(d.externalId)).toHaveLength(1);
  });

  it('T2: the create answer was lost: the retry makes no second work item', async () => {
    const d = newDispute(LATE);
    arm('http jira POST /rest/api/3/issue', 'after', 'timeout');
    await intake(d).catch(() => undefined);
    disarm();
    await intake(d);
    expect(itemsFor(d.externalId)).toHaveLength(1);
  });

  it('T3: the ledger update before the create fails: the claim is given up and the retry makes the one work item', async () => {
    const d = newDispute(LATE);
    arm('sql UPDATE disputes SET issue_key', 'before', 'throw');
    await intake(d).catch(() => undefined);
    disarm();
    expect(await intake(d)).toBeUndefined();
    expect(itemsFor(d.externalId)).toHaveLength(1);
  });

  it('T4: a claim taken over while its first worker is only slow ends with one work item', async () => {
    const d = newDispute(LATE);
    const g = gate();
    let first = true;
    httpHooks.push(async (r) => { if (first && r.method === 'POST' && r.path === '/rest/api/3/issue') { first = false; await g.hold(); } });
    const a = intake(d);
    await g.arrived;
    // The first worker has been in Jira for over a minute without answering.
    runSql('UPDATE disputes SET issue_key = ? WHERE external_id = ?', `pending:${Date.now() - 11 * 60_000}`, d.externalId);
    await intake(d);
    g.open();
    await a.catch(() => undefined);
    expect(itemsFor(d.externalId)).toHaveLength(1);
    expect(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', d.externalId)[0]!.issue_key).toBe(itemsFor(d.externalId)[0]!.key);
  });
});

/** The app's read of the incident's id and title, on its own or together with others. */
const readsIncident = (r: { as: string; path: string; body: unknown }) =>
  r.as === 'app' && (r.path.startsWith('/rest/api/3/issue/INC-1?') || (r.path.endsWith('/bulkfetch') && JSON.stringify(r.body).includes('"INC-1"')));

describe('cluster actions (T5, T6)', () => {
  beforeEach(() => demoSite(FEW));

  it('T5: one failed lookup of the incident title never changes the key actions are saved under', async () => {
    const c = await card();
    let failed = 0;
    httpHooks.push((r) => (readsIncident(r) && failed++ === 0 ? reply(500, {}) : undefined));
    await call('queueRefunds', { incidentKey: INC, token: c.tokens?.refunds });
    expect(failed).toBeGreaterThan(1);
    httpHooks.length = 0;
    const c2 = await card();
    await call('queueRefunds', { incidentKey: INC, token: c2.tokens?.refunds });
    expect([...issues.values()].filter((i) => i.labels.includes('proactive-refund'))).toHaveLength(1);
  });

  it('T6: the bulk create took effect but its answer was lost: the retry files no second cost bug', async () => {
    const c = await card();
    arm('http jira POST /rest/api/3/issue/bulk$', 'after', 'timeout');
    await call('fileCostBug', { incidentKey: INC, token: c.tokens?.bug }).catch(() => undefined);
    disarm();
    await call('fileCostBug', { incidentKey: INC, token: (await card()).tokens?.bug });
    expect([...issues.values()].filter((i) => i.labels.includes('dispute-cost'))).toHaveLength(1);
  });
});

describe('collect (T7)', () => {
  beforeEach(() => demoSite(['ORD-10252']));

  it('T7: an older run that was slow to start cannot overwrite a newer finished run', async () => {
    const issue = issueFor('ORD-10252');
    expect(await validateSubmit({ issue: { key: issue.key, id: issue.id } })).toEqual({ result: true });
    const g = gate();
    let held = false;
    kvHooks.push(async (op, key, value) => { if (!held && op === 'set' && key === `record:${issue.id}` && (value as { collectedAt: unknown }).collectedAt === null) { held = true; await g.hold(); } });
    const base = (await readStoredRecord(issue.id))!;
    const a = collectAndSave(issue, base, 'DSP');
    await g.arrived;
    await collectAndSave(issue, base, 'DSP');
    expect((await readStoredRecord(issue.id))!.collectedAt).not.toBeNull();
    g.open();
    await a;
    expect((await readStoredRecord(issue.id))!.collectedAt).not.toBeNull();
  });
});

afterEach(() => vi.useRealTimers());
const ledgerKey = (id: string) => String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', id)[0]?.issue_key);
const isSearch = (r: { path: string }) => r.path.startsWith('/rest/api/3/search');

describe('D-26: intake claims', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); return demoSite(FEW); });

  it('asks for the event again while another delivery holds the claim, instead of reporting success', async () => {
    const d = newDispute(LATE);
    runSql('INSERT INTO disputes (external_id, order_id, customer_id, issue_key, received_at) VALUES (?, ?, ?, ?, ?)', d.externalId, d.orderId, d.customer, `pending:${Date.now()}:abc`, '2026-12-18 01:00:00.000');
    const answer = await intake(d);
    expect(answer).toBeDefined();
    expect(itemsFor(d.externalId)).toHaveLength(0);
    expect(ledgerKey(d.externalId)).toMatch(/^pending:\d+:abc$/);
  });

  it('waits longer on a claim whose create request may have been sent, then looks before creating', async () => {
    const d = newDispute(LATE);
    runSql('INSERT INTO disputes (external_id, order_id, customer_id, issue_key, received_at) VALUES (?, ?, ?, ?, ?)', d.externalId, d.orderId, d.customer, `pending:${Date.now() - CLAIMED_WAIT_MS - 1000}:abc:c`, '2026-12-18 01:00:00.000');
    expect(await intake(d)).toBeDefined();
    expect(itemsFor(d.externalId)).toHaveLength(0);
    vi.setSystemTime(Date.now() + CREATING_WAIT_MS);
    expect(await intake(d)).toBeUndefined();
    expect(itemsFor(d.externalId)).toHaveLength(1);
  });

  it('adopts a work item an earlier worker made whose answer was lost, rather than making another', async () => {
    const d = newDispute(LATE);
    arm('http jira POST /rest/api/3/issue', 'after', 'timeout');
    await intake(d).catch(() => undefined);
    disarm();
    expect(itemsFor(d.externalId)).toHaveLength(1);
    later();
    expect(await intake(d)).toBeUndefined();
    expect(itemsFor(d.externalId)).toHaveLength(1);
    expect(ledgerKey(d.externalId)).toBe(itemsFor(d.externalId)[0]!.key);
  });

  it('puts the dispute id on the work item when it is created, so a search can find it', async () => {
    const d = newDispute(LATE);
    let body: { properties?: { key: string; value: { dispute: { externalId: string } } }[] } | undefined;
    httpHooks.push((r) => { if (r.method === 'POST' && r.path === '/rest/api/3/issue') body = r.body as typeof body; });
    await intake(d);
    expect(body?.properties?.[0]).toMatchObject({ key: 'exhibita', value: { dispute: { externalId: d.externalId } } });
  });

  it('takes in a webhook too large for a work item property, and still reads its evidence', async () => {
    httpHooks.push((r) => (JSON.stringify(r.body ?? '').length > 32_768 ? reply(400, { errorMessages: ['The property value is too long'] }) : undefined));
    const d = newDispute(LATE);
    expect(await processIntake({ body: { dispute: d, raw: { pad: 'x'.repeat(60_000) }, demo: true } } as never)).toBeUndefined();
    const made = itemsFor(d.externalId);
    expect(made).toHaveLength(1);
    const stored = (await readStoredRecord(made[0]!.id))!;
    expect(stored.collectedAt).not.toBeNull();
    expect(JSON.stringify(stored.raw).length).toBeGreaterThan(60_000); // the stored copy keeps everything
    expect((await loadRecord(made[0]!.key)).trust).toBe('verified');
  });

  it('reads the evidence on the next delivery when the first died before finishing', async () => {
    const d = newDispute(LATE);
    await intake(d);
    const made = itemsFor(d.externalId)[0]!;
    const stored = (await readStoredRecord(made.id))!;
    store.set(`record:${made.id}`, { ...stored, evidence: [], collectedAt: null });
    expect(await intake(d)).toBeUndefined();
    expect((await readStoredRecord(made.id))!.collectedAt).not.toBeNull();
    expect((await readStoredRecord(made.id))!.evidence.length).toBeGreaterThan(0);
  });

  it('two deliveries taking over the same old claim at once make one work item', async () => {
    const d = newDispute(LATE);
    runSql('INSERT INTO disputes (external_id, order_id, customer_id, issue_key, received_at) VALUES (?, ?, ?, ?, ?)', d.externalId, d.orderId, d.customer, `pending:${Date.now() - 10 * 60_000}`, '2026-12-18 01:00:00.000');
    await Promise.allSettled([intake(d), intake(d)]);
    await intake(d);
    expect(itemsFor(d.externalId)).toHaveLength(1);
  });

  it('keeps the claim when Jira could not say whether it created the work item, and gives it up when Jira refused', async () => {
    const d = newDispute(LATE);
    httpHooks.push((r) => (r.method === 'POST' && r.path === '/rest/api/3/issue' ? reply(500, {}) : undefined));
    await expect(intake(d)).rejects.toThrow();
    expect(ledgerKey(d.externalId)).toMatch(/:c$/);
    httpHooks.length = 0;
    runSql('DELETE FROM disputes WHERE external_id = ?', d.externalId);
    httpHooks.push((r) => (r.method === 'POST' && r.path === '/rest/api/3/issue' ? reply(400, {}) : undefined));
    await expect(intake(d)).rejects.toThrow();
    expect(runSql('SELECT * FROM disputes WHERE external_id = ?', d.externalId)).toHaveLength(0);
  });

  it('creates again when the ledger names a work item that was deleted', async () => {
    const d = newDispute(LATE);
    await intake(d);
    issues.delete(ledgerKey(d.externalId));
    await intake(d);
    expect(itemsFor(d.externalId)).toHaveLength(1);
    expect(issues.has(ledgerKey(d.externalId))).toBe(true);
  });

  it('is told a UUID order id (36 characters) fits the ledger, which now holds 64', async () => {
    const d = newDispute('ORD-10001', 'dp_uuid', { orderId: '123e4567-e89b-12d3-a456-426614174000' });
    expect(await intake(d)).toBeUndefined();
    expect(runSql('SELECT order_id FROM disputes WHERE external_id = ?', 'dp_uuid')[0]!.order_id).toBe(d.orderId);
    expect(MIGRATIONS.map(([name, ddl]) => `${name} ${ddl}`).join('\n')).toMatch(/disputes MODIFY COLUMN order_id VARCHAR\(64\)[^]*customer_id VARCHAR\(64\)/);
  });
});

describe('D-26: cluster actions', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); return demoSite(FEW); });
  const tracking = () => [...issues.values()].filter((i) => i.labels.includes('proactive-refund'));
  const bugs = () => [...issues.values()].filter((i) => i.labels.includes('dispute-cost'));

  it('never saves or locks under a different key when the incident cannot be read', async () => {
    httpHooks.push((r) => (readsIncident(r) ? reply(500, {}) : undefined));
    await expect(card()).rejects.toThrow(/Reading work items/);
    expect([...new Set(runSql('SELECT claim_key FROM action_claims').map((r) => r.claim_key))]).toEqual([]);
    httpHooks.length = 0;
    await call('queueRefunds', { incidentKey: INC, token: (await card()).tokens?.refunds });
    expect(tracking()).toHaveLength(1);
  });

  it('marks each work item with a label for its incident', async () => {
    const c = await card();
    await call('queueRefunds', { incidentKey: INC, token: c.tokens?.refunds });
    await call('fileCostBug', { incidentKey: INC, token: c.tokens?.bug });
    expect(tracking()[0]!.labels.some((l) => /^exhibita-refunds-\d+$/.test(l))).toBe(true);
    expect(bugs()[0]!.labels.some((l) => /^exhibita-bug-\d+$/.test(l))).toBe(true);
  });

  it('does not create a second tracking item when saving its key failed', async () => {
    let failed = false;
    kvHooks.push((op, key) => { if (!failed && op === 'set' && key.endsWith(':refundsTracking')) { failed = true; throw new Error('storage failed'); } });
    await call('queueRefunds', { incidentKey: INC, token: (await card()).tokens?.refunds }).catch(() => undefined);
    kvHooks.length = 0;
    expect(tracking()).toHaveLength(1);
    await call('queueRefunds', { incidentKey: INC, token: (await card()).tokens?.refunds });
    expect(tracking()).toHaveLength(1);
  });

  it('does not create a second one while Jira search has not caught up with the first', async () => {
    arm('http jira POST /rest/api/3/issue/bulk$', 'after', 'timeout');
    await call('fileCostBug', { incidentKey: INC, token: (await card()).tokens?.bug }).catch(() => undefined);
    disarm();
    expect(bugs()).toHaveLength(1);
    httpHooks.push((r) => (isSearch(r) ? reply(200, { issues: [] }) : undefined)); // the index has not caught up
    await expect(call('fileCostBug', { incidentKey: INC, token: (await card()).tokens?.bug })).rejects.toThrow(/earlier attempt/);
    expect(bugs()).toHaveLength(1);
    httpHooks.length = 0;
    later(1);
    await expect(call('fileCostBug', { incidentKey: INC, token: (await card()).tokens?.bug })).resolves.toMatchObject({ key: bugs()[0]!.key });
    expect(bugs()).toHaveLength(1);
  });

  it('does not make the retry wait when Jira refused the create outright', async () => {
    httpHooks.push((r) => (r.path === '/rest/api/3/issue/bulk' ? reply(400, { errors: [{ failedElementNumber: 0, elementErrors: { summary: 'no' } }], issues: [] }) : undefined));
    await expect(call('fileCostBug', { incidentKey: INC, token: (await card()).tokens?.bug })).rejects.toThrow(/refused/);
    httpHooks.length = 0;
    await call('fileCostBug', { incidentKey: INC, token: (await card()).tokens?.bug });
    expect(bugs()).toHaveLength(1);
  });

  it('a lost answer to the action claim does not block the retry for 90 seconds', async () => {
    const c = await card();
    arm('sql INSERT IGNORE INTO action_claims', 'after', 'throw');
    await call('fileCostBug', { incidentKey: INC, token: c.tokens?.bug }).catch(() => undefined);
    disarm();
    await call('fileCostBug', { incidentKey: INC, token: (await card()).tokens?.bug });
    expect(bugs()).toHaveLength(1);
  });

  it('a call whose claim was taken over does not free its successor\'s claim', async () => {
    const c = await card();
    const g = gate();
    let first = true;
    httpHooks.push(async (r) => { if (first && r.path === '/rest/api/3/issue/bulk') { first = false; await g.hold(); } });
    const a = call('fileCostBug', { incidentKey: INC, token: c.tokens?.bug }).catch(() => undefined);
    await g.arrived;
    runSql('UPDATE action_claims SET owner = ? WHERE claim_key LIKE ?', 'someone-else', '%:bug');
    g.open();
    await a;
    expect(runSql('SELECT owner FROM action_claims').map((r) => r.owner)).toEqual(['someone-else']);
  });
});
void requests;

describe('claim markers', () => {
  it('reads every form a ledger row can hold, and nothing else', () => {
    expect(parseMarker('pending:1700000000000')).toEqual({ at: 1700000000000, nonce: '', creating: false });
    expect(parseMarker(pendingMarker(5, 'abc'))).toEqual({ at: 5, nonce: 'abc', creating: false });
    expect(parseMarker(creatingMarker(pendingMarker(5, 'abc'), 9))).toEqual({ at: 9, nonce: 'abc', creating: true });
    for (const real of ['DSP-12', null, 'pending', 'pending:x', 'xpending:5']) expect(parseMarker(real)).toBeNull();
  });
  it('fits the 32 character column', () => {
    expect(creatingMarker(pendingMarker(Date.now())).length).toBeLessThanOrEqual(32);
  });
  it('says how old a pending claim is, and null for a real work item key', () => {
    expect(pendingAge(pendingMarker(1000, 'a'), 4000)).toBe(3000);
    expect(pendingAge('DSP-3')).toBeNull();
  });
});
