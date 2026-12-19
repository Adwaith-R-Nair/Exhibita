// A Jira key is not an identity. After a move the old key keeps answering, with the work item that was moved away
// from it, and a project made again under its key starts its numbers at 1 again. So a key that was stored, listed or
// logged earlier can name somebody's own work item now, and nothing is deleted or written on the strength of it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { processIntake } from '../../src/intake/consumer';
import { findRelatedDisputes } from '../../src/actions';
import { collectAndSave } from '../../src/lib/collect';
import { checkDemo } from '../../src/lib/demo-check';
import { findItemOf } from '../../src/lib/dispute-item';
import { evaluateIssue } from '../../src/lib/evaluate-issue';
import { saveConfig } from '../../src/lib/config';
import { deleteIssue } from '../../src/lib/jira';
import { buildPackFor } from '../../src/lib/pack';
import { loadOpenQueue } from '../../src/lib/queue';
import { loadRecord, readStoredRecord, repairCopy } from '../../src/lib/records';
import type { SeedState } from '../../src/lib/seed';
import { getTicketRecords, ownersOfTickets } from '../../src/lib/ticket-records';
import { demoSite, intake, issueFor, newDispute } from '../support/demo-site';
import { addIssue, addProject, apiModule, findIssue, httpHooks, issues, kvHooks, moveIssue, pages, projects, queued, reply, requests, reset, runSql, sqlHooks, store, type FakeIssue } from '../support/forge';
import { call, cardOf, type Card } from '../support/money';
import { drain, installFullSite, kvPrefix, resetSite, runRemoval, runSetup, site } from '../support/fullsite';

beforeEach(() => {
  reset();
  resetSite();
  installFullSite();
  addProject('OPS');
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

/** A dispute from the merchant's own webhook. */
const real = (externalId: string, orderId: string | null = null) =>
  processIntake({ body: { raw: {}, dispute: { externalId, orderId, chargeId: null, customer: null, purchasedAt: null, amount: 5000, currency: 'USD', network: 'unknown', networkReasonCode: null, reasonCode: 'visa-13.1', processorReason: 'product_not_received', respondBy: null, receivedAt: '2026-12-18T00:00:00.000Z' } } } as never);
const later = () => vi.setSystemTime(Date.now() + 4 * 60_000);
const keyOf = (id: string) => String(runSql('SELECT issue_key FROM disputes WHERE external_id = ?', id)[0]?.issue_key);
const state = () => store.get('demo:seed:v1') as SeedState;
/** A state saved by the version before this one has no ids of work items. */
const forgetIds = () => { const { itemIds: _, ...old } = state(); store.set('demo:seed:v1', old); };
/** Somebody deletes a whole project in Jira. */
const deleteProject = (key: string) => apiModule.default.asUser().requestJira(`/rest/api/3/project/${key}`, { method: 'DELETE' } as never);
const writesTo = (issue: FakeIssue) => requests.filter((q) => q.method !== 'GET' && (q.path.includes(`/issue/${issue.id}`) || findIssue(/\/issue\/([^/?]+)/.exec(q.path)?.[1] ?? '') === issue));
/** Work of somebody's own that once had these keys, in a project that is gone. */
async function allOnceHad(keys: readonly string[], fields: Partial<FakeIssue> = {}): Promise<FakeIssue[]> {
  const project = keys[0]!.split('-')[0]!;
  const mine = keys.map((key) => addIssue(project, { key, summary: 'Our own work', ...fields }));
  for (const key of keys) moveIssue(key, 'OPS');
  await deleteProject(project);
  return mine;
}
const onceHad = async (key: string) => (await allOnceHad([key]))[0]!;
/** Jira will not tell the app who it is, so removal cannot tell which work items the app made. */
const hideTheApp = () => httpHooks.unshift((q) => (q.as === 'app' && q.path.endsWith('/myself') ? reply(403, {}) : undefined));

describe('removing the demo', () => {
  /** A real dispute was DSP-1 in an earlier demo's project and was moved away; DSP-1 is a demo dispute now, and DSP has to stay. */
  async function keyUsedAgain(): Promise<FakeIssue> {
    await runSetup();
    queued.splice(0);
    await real('dp_mine');
    const mine = issues.get(moveIssue('DSP-1', 'OPS'))!;
    await runRemoval();
    expect(findIssue('DSP-1')).toBe(mine);
    await runSetup();
    await drain();
    await real('dp_other');
    expect([keyOf('dp_mine'), keyOf('dp_demo_0001')]).toEqual([mine.key, 'DSP-1']);
    return mine;
  }

  it('JF-1: leaves a work item alone that was moved out of an earlier demo, though its old key was a demo dispute\'s', async () => {
    const mine = await keyUsedAgain();
    const { message } = await runRemoval();
    expect(issues.get(mine.key), message).toBe(mine);
    expect(issues.has('DSP-1')).toBe(false);
    expect(message).toContain('Kept the Disputes project DSP because it holds 1 dispute');
  });

  it.each([['refused', false], ['carried out, and its answer lost', true]])('JF-1: also when the step is repeated, because one delete in it was %s', async (_how, carriedOut) => {
    const mine = await keyUsedAgain();
    const other = issues.get('DSP-2')!;
    let failed = false;
    httpHooks.unshift((q) => {
      if (failed || q.method !== 'DELETE' || findIssue(q.path.split('/').pop()!) !== other) return undefined;
      failed = true;
      if (carriedOut) issues.delete('DSP-2');
      return reply(500, {});
    });
    const { message } = await runRemoval();
    expect(failed).toBe(true);
    expect(issues.get(mine.key), message).toBe(mine);
    expect(issues.has('DSP-2')).toBe(false);
  });

  /** A demo dispute's work item that Jira made without ever answering. */
  async function neverAnswered(): Promise<{ made: FakeIssue; externalId: string }> {
    await runSetup();
    const [event] = queued.splice(0);
    const { externalId } = (event!.body as { dispute: { externalId: string } }).dispute;
    const made: FakeIssue[] = [];
    httpHooks.unshift((q) => {
      if (q.method !== 'POST' || q.path !== '/rest/api/3/issue') return undefined;
      const { fields, properties } = q.body as { fields: { summary: string; labels: string[] }; properties: { key: string; value: unknown }[] };
      made.push(addIssue('DSP', { created: new Date().toISOString(), summary: fields.summary, labels: fields.labels, creator: { accountId: 'app' }, properties: Object.fromEntries(properties.map((p) => [p.key, p.value])) }));
      return reply(503, {});
    });
    await expect(processIntake({ body: event!.body } as never)).rejects.toThrow();
    return { made: made[0]!, externalId };
  }

  it('NEW-1: deletes a demo dispute\'s work item whose create was never answered, also when somebody moved it', async () => {
    const { made, externalId } = await neverAnswered();
    moveIssue(made.key, 'OPS');
    const { message } = await runRemoval();
    expect(findIssue(made.id), message).toBeUndefined();
    expect(message).not.toContain(externalId);
  });

  it('names that dispute when Jira will not say who the app is, so that a person can delete the work item', async () => {
    const { made, externalId } = await neverAnswered();
    hideTheApp();
    const { message } = await runRemoval();
    expect(findIssue(made.id)).toBe(made);
    expect(message).toContain(`a work item for demo dispute ${externalId}`);
  });

  it('and names the work item itself when somebody moved it, because the project it was made in goes', async () => {
    const { made } = await neverAnswered();
    moveIssue(made.key, 'OPS');
    hideTheApp();
    const { message } = await runRemoval();
    expect(findIssue(made.id)).toBe(made);
    expect(message).toContain(`Left ${made.key} alone`);
  });

  it.each([401, 403])('LATE-1: ends, and names that dispute, when Jira refuses the app both its own name and a search (%i)', async (status) => {
    const { made, externalId } = await neverAnswered();
    httpHooks.unshift((q) => (q.as === 'app' && (q.path.endsWith('/myself') || q.path.startsWith('/rest/api/3/search')) ? reply(status, {}) : undefined));
    const { message } = await runRemoval();
    expect(findIssue(made.id)).toBe(made);
    expect(message).toContain(`a work item for demo dispute ${externalId}`);
  });

  /** A dispute for a demo order whose project was deleted since, with its work item DSP-1. Its ledger row stays. */
  async function staleRow() {
    addProject('DSP');
    await real('dp_old', 'ORD-10039');
    await deleteProject('DSP');
  }

  it.each([
    ['a real dispute', 'known', () => real('dp_mine')],
    ['a work item someone made', 'known', () => addIssue('DSP', { summary: 'Our own work' })],
    ['a work item someone made', 'unknown', () => addIssue('DSP', { summary: 'Our own work' })],
    ['a work item that only says it is a demo dispute', 'known', () => addIssue('DSP', { properties: { exhibita: { dispute: { externalId: 'dp_demo_0001' } } } })],
    ['a work item that only says it is a demo dispute', 'unknown', () => addIssue('DSP', { properties: { exhibita: { dispute: { externalId: 'dp_demo_0001' } } } })],
  ] as const)('keeps %s whose key an old ledger row has for a dispute on a demo order (the app\'s account is %s)', async (_what, app, make) => {
    await staleRow();
    await runSetup();
    queued.splice(0);
    await make();
    const mine = issues.get('DSP-1')!;
    expect(keyOf('dp_old')).toBe('DSP-1');
    if (app === 'unknown') hideTheApp();
    const { message } = await runRemoval();
    expect(issues.get('DSP-1'), message).toBe(mine);
    expect(message).toContain('Kept the Disputes project DSP');
    // One that claims to be the demo's, or that nobody can tell from it, is named for a person to look at.
    const saysItIs = mine.creator.accountId !== 'app' && 'exhibita' in mine.properties;
    expect(message.includes('Left DSP-1 alone')).toBe(app === 'unknown' || saysItIs);
  });

  it('does not name somebody\'s own work item in a project they made under the key of a deleted demo one', async () => {
    await runSetup();
    await drain();
    await deleteProject('DSP');
    const mine = addIssue('DSP', { summary: 'Our own work' });
    const { message } = await runRemoval();
    expect(issues.get('DSP-1')).toBe(mine);
    expect(message).not.toContain('DSP-1');
  });

  it.each([true, false])('keeps what was done to somebody\'s own incident that once had a demo incident\'s key (ids on record: %s)', async (withIds) => {
    const mine = await onceHad('INC-1');
    await runSetup();
    store.set(`cluster:${mine.id}:refundsQueued`, { at: '2026-12-01T00:00:00.000Z', count: 2 });
    issues.delete('INC-1');
    if (!withIds) forgetIds();
    expect(findIssue('INC-1')).toBe(mine);
    await runRemoval();
    expect(kvPrefix('cluster:')).toEqual([`cluster:${mine.id}:refundsQueued`]);
  });

  it.each([true, false])('keeps somebody\'s own work item in a demo project, though its old key was a deleted demo one\'s (ids on record: %s)', async (withIds) => {
    const [ticket, dispute] = [await onceHad('SUP-4'), await onceHad('DSP-5')];
    await runSetup();
    await drain();
    if (!withIds) forgetIds();
    for (const k of ['SUP-4', 'DSP-5']) issues.delete(k);
    for (const i of [ticket, dispute]) moveIssue(i.key, 'DEP');
    const { message } = await runRemoval();
    expect([findIssue(ticket.id), findIssue(dispute.id)], message).toEqual([ticket, dispute]);
    expect(message).toContain(`Kept project DEP because it holds 2 work items that are not part of the demo (${ticket.key}, ${dispute.key})`);
  });

  it('a deleted demo work item whose key answers with somebody\'s own is gone: that one is neither deleted nor named', async () => {
    const [elsewhere, inside] = [await onceHad('SUP-3'), await onceHad('SUP-4')];
    await runSetup();
    for (const k of ['SUP-3', 'SUP-4']) issues.delete(k);
    moveIssue(inside.key, 'DEP');
    const { message } = await runRemoval();
    expect([findIssue(elsewhere.id), findIssue(inside.id)], message).toEqual([elsewhere, inside]);
    expect(message).not.toContain(elsewhere.key);
    expect(message).toContain(`Kept project DEP because it holds 1 work item that is not part of the demo (${inside.key})`);
  });

  it.each([['DSP-5', true], ['SUP-4', false], ['INC-1', false], ['DEP-2', false]] as const)('KA-3: does not name somebody\'s own work item that once had the key %s, when the demo\'s was deleted (ids on record: %s)', async (key, withIds) => {
    const mine = await onceHad(key);
    await runSetup();
    await drain();
    if (!withIds) forgetIds();
    issues.delete(key);
    const { message } = await runRemoval();
    expect(findIssue(mine.id)).toBe(mine);
    expect(message).not.toContain(mine.key);
  });

  it.each([
    ['its page is known only as one that was sent', 'sent', null],
    ['its page is known only as one that was sent, and the other is a real dispute', 'sent', 'dp_mine'],
    ['nothing is on record of it', 'nothing', null],
  ] as const)('KA-2: takes a demo dispute\'s pack for the demo\'s, though its key was once somebody else\'s: %s', async (_what, known, holds) => {
    const theirs = await allOnceHad(Array.from({ length: 63 }, (_, i) => `DSP-${i + 1}`));
    if (holds) for (const i of theirs) store.set(`record:${i.id}`, { schemaVersion: 1, dispute: { externalId: holds }, evidence: [], raw: null, collectedAt: null });
    await runSetup();
    await drain();
    let made: string | undefined;
    if (known === 'sent') {
      httpHooks.unshift((q) => {
        if (made || q.method !== 'POST' || !q.path.endsWith('/pages')) return undefined;
        const { spaceId, title, body } = q.body as { spaceId: string; title: string; body: { value: string } };
        made = title;
        pages.set('7777', { title, property: undefined, body: body.value });
        site.pageSpace.set('7777', spaceId);
        return reply(500, {});
      });
    }
    for (const { id, key } of [...issues.values()].filter((i) => i.key.startsWith('DSP-'))) {
      const built = await buildPackFor({ id, key }, 'analyst').catch(() => null);
      if (built?.ok) made = built.pack.title;
      if (!made) continue;
      if (known === 'nothing') store.delete(`pack:${id}`);
      break;
    }
    expect(made).toBeDefined();
    const { message } = await runRemoval();
    expect([...site.spaces.keys()], message).toEqual([]);
    expect(message).not.toContain('Defense pack');
  });

  it('keeps the defense pack of a dispute that was moved out, though the page has its old key', async () => {
    await runSetup();
    await drain();
    // A dispute sent by hand for a demo order, like a demo one that can have a pack.
    for (const key of kvPrefix('record:')) {
      const { dispute } = store.get(key) as { dispute: Parameters<typeof intake>[0] };
      const { id, key: at } = [...issues.values()].find((i) => key.endsWith(`:${i.id}`))!;
      if (!(await buildPackFor({ id, key: at }, 'analyst')).ok) continue;
      await intake({ ...dispute, externalId: 'dp_hand' }, false);
      break;
    }
    const issue = issues.get(keyOf('dp_hand'))!;
    const built = await buildPackFor(issue, 'analyst');
    if (!built.ok) throw new Error(built.reason);
    moveIssue(issue.key, 'OPS');
    const { message } = await runRemoval();
    expect(message).toContain(`Kept the space EXHPOL because it holds 1 page that is not part of the demo ("${built.pack.title}")`);
  });
});

describe('setting the demo up, resumed after a failure', () => {
  /** Stop setup after these calls of this kind have gone through. */
  const failAfter = (n: number, path: RegExp) => {
    let seen = 0;
    httpHooks.unshift((q) => (q.method !== 'GET' && path.test(q.path) && ++seen === n + 1 ? reply(500, {}) : undefined));
  };

  const firstWrite = { 'SUP-1': /\/issue\/[^/]+\/(comment|properties\/exhibita-ticket)/, 'INC-1': /\/properties\/exhibita-incident/ };
  it.each([['SUP-1', true], ['INC-1', true], ['SUP-1', false], ['INC-1', false]] as const)('writes nothing to somebody\'s own work item that once had the key %s, when the demo\'s was deleted meanwhile (its id on record: %s)', async (key, withIds) => {
    const mine = await onceHad(key);
    failAfter(0, firstWrite[key]);
    expect((await runSetup()).status).toBe('failed');
    if (!withIds) forgetIds();
    issues.delete(key);
    const again = await runSetup();
    expect([mine.comments, mine.properties, mine.causedBy]).toEqual([[], {}, []]);
    expect(writesTo(mine)).toEqual([]);
    expect(again.error).toContain(`${key}, which setup made, is gone`);
  });

  it('makes nothing in a project somebody made under the same key meanwhile', async () => {
    failAfter(0, /\/issue\/bulk$/);
    expect((await runSetup()).status).toBe('failed');
    for (const key of ['DEP', 'SUP']) {
      await deleteProject(key);
      addProject(key);
    }
    const again = await runSetup();
    expect([...issues.keys()].filter((k) => /^(DEP|SUP)-/.test(k))).toEqual([]);
    expect(again.error).toContain('Project DEP, which setup used, is gone');
    expect(state().createdProjects).toContain('DEP');
  });
});

describe('a work item made for a dispute that is no longer wanted', () => {
  it('is deleted by what it is, not by a key that may be somebody\'s own by then', async () => {
    const mine = await onceHad('DSP-1');
    await runSetup();
    const event = queued.splice(0)[0]!;
    // Removal runs between the create and the moment the dispute is recorded.
    let removing = false;
    kvHooks.push(async (op, key) => {
      if (removing || op !== 'set' || !key.startsWith('record:')) return;
      removing = true;
      await runRemoval();
    });
    await processIntake(event as never);
    expect(removing).toBe(true);
    expect(projects.has('DSP')).toBe(false);
    expect(findIssue(mine.id)).toBe(mine);
  });

  it('a key that is not the work item\'s own any more deletes nothing, and an id deletes what it names', async () => {
    const mine = await onceHad('DSP-1');
    await deleteIssue('DSP-1');
    expect(findIssue('DSP-1')).toBe(mine);
    await deleteIssue(mine.id);
    expect(findIssue('DSP-1')).toBeUndefined();
  });
});

it.each([[100, 'apart'], [0, 'together']])('JF-3: the queue lists a dispute once when an earlier dispute had its key (%i more rows, so they are asked for %s)', async (filler) => {
  await runSetup();
  queued.splice(0);
  await real('zz_mine');
  issues.delete('DSP-1');
  await runRemoval();
  await runSetup();
  await drain();
  for (let i = 100; i < 100 + filler; i++) runSql("INSERT INTO disputes (external_id, issue_key, received_at) VALUES (?, ?, '2026-12-01 00:00:00.000')", `f${i}`, `OLD-${i}`);
  expect([keyOf('zz_mine'), keyOf('dp_demo_0001')]).toEqual(['DSP-1', 'DSP-1']);
  expect((await loadOpenQueue()).filter((i) => i.issueKey === 'DSP-1')).toHaveLength(1);
});

/** The dispute's work item was deleted, and its key leads to somebody's own, which had it once. */
function nowSomebodys(key: string, fields: Partial<FakeIssue> = {}): FakeIssue {
  issues.delete(key);
  const mine = addIssue(key.split('-')[0]!, { key, summary: 'Our own work', ...fields });
  moveIssue(key, 'OPS');
  return mine;
}
const untouched = (mine: FakeIssue) => expect([writesTo(mine).map((q) => `${q.method} ${q.path}`), mine.status]).toEqual([[], 'New']);
const card = async () => (await cardOf('INC-1'))!;
const press = async <T>(fn: string, token?: string): Promise<T> => call<T>(fn, { incidentKey: 'INC-1', token });
const reviewed = (c: Card) => c.plan.accept.map(({ issueKey, token }) => ({ issueKey, token }));
const refundOf = (orderId: string) => runSql('SELECT status, amount FROM refund_queue WHERE order_id = ?', orderId)[0];

describe('a ledger row whose key leads to another work item counts as one whose work item was deleted', () => {
  /** A queued refund is on hold because a dispute for half of it arrived. */
  async function halfDisputed(): Promise<number> {
    await demoSite(['ORD-10001', 'ORD-10002']);
    await press('queueRefunds', (await card()).tokens.refunds);
    const full = newDispute('ORD-10004').amount as number;
    await intake(newDispute('ORD-10004', 'dp_half', { amount: (full / 2) as never }));
    expect(refundOf('ORD-10004')).toEqual({ status: 'held', amount: full });
    return full / 2;
  }

  it.each([['the same order', 'ORD-10004'], ['no order', null]])('OUT-1: an earlier dispute\'s row with the same key, on %s, does not count the dispute there twice', async (_what, orderId) => {
    const half = await halfDisputed();
    const key = keyOf('dp_half');
    runSql("INSERT INTO disputes (external_id, issue_key, order_id, received_at) VALUES ('dp_before', ?, ?, '2025-12-01 00:00:00.000')", key, orderId);
    issues.get(key)!.status = 'Accepted';
    const c = await card();
    expect(c.byHand.map((b) => [b.orderId, b.release])).toEqual([['ORD-10004', `$${(half / 100).toFixed(2)}`]]);
    await press('settleHeld', c.tokens.held);
    expect(refundOf('ORD-10004')!.status).toBe('held');
  });

  it('OUT-1: the status of somebody\'s own work item never releases or cancels a refund', async () => {
    await halfDisputed();
    for (const status of ['Won', 'Accepted']) {
      nowSomebodys(keyOf('dp_half'), { status });
      const c = await card();
      expect(c.byHand.map((b) => b.orderId)).toEqual(['ORD-10004']);
      await press('settleHeld', c.tokens.held);
      expect(refundOf('ORD-10004')!.status).toBe('held');
    }
  });

  it('OUT-1: somebody\'s own work item is not named as a dispute that was not all read', async () => {
    await demoSite(['ORD-10001', 'ORD-10002', 'ORD-10003']);
    const gone = issueFor('ORD-10003').key;
    issues.delete(gone);
    const deleted = await call<{ unread: number }>('getView');
    const asked = { issueKey: issueFor('ORD-10001').key };
    const answer = await findRelatedDisputes(asked);
    nowSomebodys(gone);
    expect(await call('getView')).toEqual(deleted);
    expect(await findRelatedDisputes(asked)).toEqual(answer);
    expect(deleted.unread).toBe(0);
  });

  it('a dispute whose record is not stored yet is still its own, also after a move, and not once nothing says which of two rows it was made for', async () => {
    await demoSite(['ORD-10001', 'ORD-10002', 'ORD-10003']);
    const at = issueFor('ORD-10003');
    store.delete(`record:${at.id}`);
    const unread = async () => (await call<{ unread: number }>('getView')).unread;
    expect(await unread()).toBe(1);
    moveIssue(at.key, 'OPS');
    expect(await unread()).toBe(1);
    runSql("INSERT INTO disputes (external_id, issue_key, received_at) VALUES ('dp_before', ?, '2025-12-01 00:00:00.000')", at.key);
    expect(await unread()).toBe(1); // the copy it was made with says whose it is
    at.properties = {};
    expect(await unread()).toBe(0);
  });

  it('OUT-5: the demo check names it as gone, and judges no other dispute in its place', async () => {
    await runSetup();
    await drain();
    const [one, two, three] = ['dp_demo_0001', 'dp_demo_0002', 'dp_demo_0003'].map(keyOf) as [string, string, string];
    runSql("UPDATE disputes SET issue_key = ? WHERE external_id = 'dp_demo_0001'", two);
    nowSomebodys(three);
    issues.delete(keyOf('dp_demo_0004'));
    expect(one).not.toBe(two);
    const { found, matching, mismatches } = (await checkDemo())!;
    expect([found, matching]).toEqual([60, 60]);
    expect(mismatches.map((m) => [m.externalId, m.issueKey, m.actual]).sort()).toEqual([1, 3, 4].map((n) => [`dp_demo_000${n}`, null, 'its work item was deleted']));
  });
});

describe('what is written to a dispute\'s work item goes by its id', () => {
  it.each(['a collection', 'a first record', 'a repaired copy', 'a copy written again'])('OUT-2: %s leaves somebody\'s own work item alone', async (what) => {
    const mine = await onceHad('DSP-1');
    await runSetup();
    const event = queued.splice(0)[0]!;
    const id = (event.body as { dispute: { externalId: string } }).dispute.externalId;
    const deleteAt = (op: string, when: RegExp, n = 1) => { kvHooks.push((o, key) => { if (o === op && when.test(key) && --n === 0) issues.delete('DSP-1'); }); };
    if (what === 'a first record') deleteAt('set', /^record:/);
    await processIntake(event as never).catch(() => undefined);
    if (what !== 'a first record') {
      const issue = issues.get(keyOf(id))!;
      const record = (await readStoredRecord(issue.id))!;
      if (what === 'a collection') {
        deleteAt('set', /^record:/);
        await collectAndSave(issue, record, 'DSP').catch(() => undefined);
      } else {
        issue.properties.exhibita = { edited: true };
        mine.properties.exhibita = {};
        // Deleted before the stored record is read, or before it is read again after the first write.
        // In the second case another save also lands then, so the copy is written once more.
        if (what === 'a repaired copy') deleteAt('get', /^record:/);
        else {
          let reads = 0;
          kvHooks.push((op, key) => {
            if (op !== 'get' || key !== `record:${issue.id}` || ++reads !== 2) return;
            store.set(key, { ...record, collectedAt: null });
            issues.delete('DSP-1');
          });
        }
        await repairCopy(issue).catch(() => undefined);
        expect(mine.properties).toEqual({ exhibita: {} });
      }
    }
    expect(issues.has('DSP-1')).toBe(false);
    untouched(mine);
  });

  it('OUT-2: the copy that is compared with the record is the dispute\'s own', async () => {
    await demoSite(['ORD-10001']);
    const issue = issueFor('ORD-10001');
    const { key } = issue;
    moveIssue(key, 'OPS');
    addIssue('DSP', { key });
    expect((await loadRecord(key, issue.id)).trust).toBe('verified');
  });

  it('OUT-5: the note on a held refund', async () => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    await press('queueRefunds', (await card()).tokens.refunds);
    let mine: FakeIssue | undefined;
    sqlHooks.push((text) => { if (!mine && /UPDATE refund_queue SET status = 'held'/.test(text)) mine = nowSomebodys(keyOf('dp_test_ORD-10004')); });
    await intake(newDispute('ORD-10004')).catch(() => undefined);
    expect(refundOf('ORD-10004')!.status).toBe('held');
    untouched(mine!);
  });

  it('OUT-5: accepting, and the note that says so', async () => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    const c = await card();
    const { key } = issueFor('ORD-10001');
    let mine: FakeIssue | undefined;
    httpHooks.unshift((q) => { if (!mine && q.path.endsWith('/transitions')) mine = nowSomebodys(key); });
    const step = await call<{ accepted: string[]; skipped: { issueKey: string }[] }>('acceptStep', { incidentKey: 'INC-1', reviewed: reviewed(c).filter((r) => r.issueKey === key) });
    expect([step.accepted, step.skipped.map((s) => s.issueKey)]).toEqual([[], [key]]);
    untouched(mine!);
  });

  it('OUT-5: the note on a dispute that was accepted', async () => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    const c = await card();
    const { key } = issueFor('ORD-10001');
    let mine: FakeIssue | undefined;
    sqlHooks.push((text) => { if (!mine && /INSERT INTO audit_log/.test(text)) mine = nowSomebodys(key); });
    const step = await call<{ accepted: string[]; notesMissing: string[] }>('acceptStep', { incidentKey: 'INC-1', reviewed: reviewed(c).filter((r) => r.issueKey === key) });
    expect([step.accepted, step.notesMissing]).toEqual([[key], [key]]);
    untouched(mine!);
  });

  /** A press that cancelled a refund and stopped before it could say so on the dispute. */
  async function untoldChange(): Promise<FakeIssue> {
    await demoSite(['ORD-10001', 'ORD-10002']);
    const c = await card();
    const issue = issueFor('ORD-10001');
    let on = true;
    sqlHooks.push((text, params) => { if (on && /INSERT INTO audit_log/.test(text) && params.includes('cluster-cancel-refunds')) throw new Error('database down'); });
    await call('acceptStep', { incidentKey: 'INC-1', reviewed: reviewed(c).filter((r) => r.issueKey === issue.key) });
    on = false;
    expect([issue.comments, (await card()).untold]).toEqual([[], 1]);
    return issue;
  }
  const finish = async () => press<{ recorded?: number; notesMissing?: string[] }>('settleHeld', (await card()).tokens.held);

  it('OUT-5: a note that an earlier press left unwritten goes to nobody else', async () => {
    const { key } = await untoldChange();
    const mine = nowSomebodys(key);
    expect(await finish()).toMatchObject({ recorded: 1, notesMissing: [key] });
    untouched(mine);
  });

  it('OUT-5: nor to another dispute that has the key now', async () => {
    const { key } = await untoldChange();
    issues.delete(key);
    runSql("UPDATE disputes SET issue_key = ? WHERE order_id = 'ORD-10002'", key);
    const other = issues.get(moveIssue(issues.get([...issues.keys()].filter((k) => k.startsWith('DSP-')).at(-1)!)!.key, 'DSP'))!;
    issues.delete(other.key);
    other.key = key;
    issues.set(key, other);
    const before = other.comments.length;
    expect(await finish()).toMatchObject({ recorded: 1, notesMissing: [key] });
    expect(other.comments).toHaveLength(before);
  });

  it('it still reaches a dispute that was moved meanwhile, whatever the ledger says by then', async () => {
    for (const ledgerKnows of [false, true]) {
      const issue = await untoldChange();
      const to = moveIssue(issue.key, 'OPS');
      if (ledgerKnows) runSql("UPDATE disputes SET issue_key = ? WHERE order_id = 'ORD-10001'", to);
      const done = await finish();
      expect([done.recorded, done.notesMissing]).toEqual([1, undefined]);
      expect(issue.comments).toHaveLength(1);
    }
  });

  it('OUT-5: the note on a refund held because a dispute arrived while refunds were queued', async () => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    const c = await card();
    let mine: FakeIssue | undefined;
    sqlHooks.push(async (text) => {
      if (mine || !/INSERT (IGNORE )?INTO refund_queue/.test(text)) return;
      mine = addIssue('OPS', {});
      await intake(newDispute('ORD-10004'));
      await intake(newDispute('ORD-10005'));
      mine = nowSomebodys(keyOf('dp_test_ORD-10004'));
    });
    const done = await press<{ held: number; notesMissing?: string[] }>('queueRefunds', c.tokens.refunds);
    expect([done.held, done.notesMissing]).toEqual([2, [keyOf('dp_test_ORD-10004')]]);
    expect(issues.get(keyOf('dp_test_ORD-10005'))!.comments).toHaveLength(1);
    untouched(mine!);
  });

  it.each([['the deploy', true], ['the cost bug', false]])('OUT-5: a missing link is not made to somebody\'s own work item that %s\'s key leads to', async (_what, deploy) => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    httpHooks.push((q) => (q.path.endsWith('/issueLink') ? reply(503, {}) : undefined));
    const c = await card() as Card & { tokens: { bug: string }; cluster: { deployKey: string } };
    const bug = await press<{ key: string; unlinked: string[] }>('fileCostBug', c.tokens.bug);
    expect(bug.unlinked).toEqual([c.cluster.deployKey, 'INC-1']);
    httpHooks.length = 0;
    const mine = nowSomebodys(deploy ? c.cluster.deployKey : bug.key);
    requests.length = 0;
    expect(await press('addLinks')).toEqual({});
    const ends = requests.filter((q) => q.path.endsWith('/issueLink')).map((q) => Object.values(q.body as Record<string, { id?: string; key?: string }>).flatMap((x) => (x.id ?? x.key ? [findIssue((x.id ?? x.key)!)?.key] : []))).filter((e) => !e.includes(undefined));
    expect(ends).toEqual(deploy ? [['INC-1', bug.key]] : []);
    untouched(mine);
  });

  const linkedTo = (key: string) => requests.filter((q) => q.path.endsWith('/issueLink')).map((q) => Object.values(q.body as Record<string, { id?: string; key?: string }>).flatMap((x) => (x.id ?? x.key ? [findIssue((x.id ?? x.key)!)!.key] : []))).filter((ends) => ends.includes(key)).map((ends) => ends.find((k) => k !== key));
  const deployOf = (c: Card) => (c.cluster as unknown as { deployKey: string }).deployKey;
  const bugToken = (c: Card) => (c.tokens as unknown as { bug: string }).bug;

  it.each(['before the cost bug is filed', 'before the missing link is added', 'when the cost bug is moved as well', 'and the evidence was read again'])('IDENT-A3: a deploy that was moved is still linked to the cost bug, %s', async (when) => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    const c = await card();
    const deploy = deployOf(c);
    let to = '';
    if (when.startsWith('before the cost bug')) to = moveIssue(deploy, 'OPS');
    else httpHooks.push((q) => (q.path.endsWith('/issueLink') ? reply(503, {}) : undefined));
    const bug = await press<{ key: string; unlinked?: string[] }>('fileCostBug', bugToken(c));
    let { key } = bug;
    if (!to) {
      expect(bug.unlinked).toEqual([deploy, 'INC-1']);
      httpHooks.length = 0;
      to = moveIssue(deploy, 'OPS');
      if (when.includes('as well')) key = moveIssue(key, 'OPS');
      if (when.includes('read again')) for (const o of ['ORD-10001', 'ORD-10002']) await collectAndSave(issueFor(o), (await readStoredRecord(issueFor(o).id))!, 'DSP');
      requests.length = 0;
      expect(await press('addLinks')).toEqual({});
    }
    expect(linkedTo(key).sort()).toEqual(['INC-1', to].sort());
  });

  it('IDENT-A3: a tracking work item that was moved is still linked', async () => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    httpHooks.push((q) => (q.path.endsWith('/issueLink') ? reply(503, {}) : undefined));
    const { trackingKey, unlinked } = await press<{ trackingKey: string; unlinked: string[] }>('queueRefunds', (await card()).tokens.refunds);
    expect(unlinked).toEqual(['INC-1']);
    httpHooks.length = 0;
    const to = moveIssue(trackingKey, 'OPS');
    requests.length = 0;
    expect(await press('addLinks')).toEqual({});
    expect(linkedTo(to)).toEqual(['INC-1']);
  });

  it.each(['answers with one moved away', 'is used again'])('IDENT-A3: the cost bug is not linked to somebody\'s own work item when the deploy was deleted and its key %s', async (how) => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    const deploy = deployOf(await card());
    let mine: FakeIssue;
    if (how === 'is used again') {
      issues.delete(deploy);
      mine = addIssue('DEP', { key: deploy, summary: 'Our own work' });
    } else mine = nowSomebodys(deploy);
    requests.length = 0;
    const c = await card();
    expect((c as unknown as { deployTitle: string | null }).deployTitle).toBeNull();
    const bug = await press<{ key: string }>('fileCostBug', bugToken(c));
    expect(linkedTo(bug.key)).toEqual(['INC-1']);
    expect(linkedTo(mine.key)).toEqual([]);
  });

  it.each(['answers with one moved away', 'is used again'])('IDENT-A4: an incident that was deleted is gone, though its key %s', async (how) => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    await press('queueRefunds', (await card()).tokens.refunds);
    const bug = await press<{ key: string }>('fileCostBug', bugToken(await card()));
    await intake(newDispute('ORD-10004')); // so that a held refund keeps the card
    issues.delete('INC-1');
    const deleted = await call('getView');
    const asked = { issueKey: issueFor('ORD-10001').key };
    const answer = await findRelatedDisputes(asked);
    const made = [...issues.keys()];
    const mine = addIssue('INC', { key: 'INC-1', summary: 'Our own work' });
    if (how !== 'is used again') moveIssue('INC-1', 'OPS');
    requests.length = 0;
    expect(await call('getView')).toEqual(deleted);
    expect(await findRelatedDisputes(asked)).toEqual(answer);
    const c = await card();
    expect(c).toMatchObject({ incidentGone: true, incidentTitle: null });
    await expect(press('fileCostBug', bugToken(c))).rejects.toThrow('This action is not open to you for INC-1 now');
    await press('queueRefunds', c.tokens.refunds);
    expect([...issues.keys()].filter((k) => k !== mine.key)).toEqual(made);
    expect(issues.has(bug.key)).toBe(true);
    untouched(mine);
  });

  it('an incident that was moved is still linked', async () => {
    await demoSite(['ORD-10001', 'ORD-10002']);
    httpHooks.push((q) => (q.path.endsWith('/issueLink') ? reply(503, {}) : undefined));
    const c = await card() as Card & { tokens: { bug: string } };
    const bug = await press<{ key: string }>('fileCostBug', c.tokens.bug);
    httpHooks.length = 0;
    const to = moveIssue('INC-1', 'OPS');
    requests.length = 0;
    expect(await press('addLinks')).toEqual({});
    expect(requests.filter((q) => q.path.endsWith('/issueLink')).map((q) => { const { inwardIssue } = q.body as { inwardIssue: { id?: string; key?: string } }; return findIssue((inwardIssue.id ?? inwardIssue.key)!)!.key; })).toEqual([expect.stringMatching(/^DEP-/), to]);
    expect(bug.key).toMatch(/^DEP-/);
  });
});

describe('taking a dispute in', () => {
  it('OUT-3: a retry that only completes the work item stops when that was deleted, whatever its key leads to', async () => {
    const mine = await onceHad('DSP-1');
    await runSetup();
    const event = queued.splice(0)[0] as { body: { dispute: { externalId: string } } };
    await processIntake(event as never);
    const { externalId } = event.body.dispute;
    expect(keyOf(externalId)).toBe('DSP-1');
    issues.delete('DSP-1');
    const there = [...issues.keys()];
    const again = await processIntake({ ...event, retryContext: { retryCount: 1, retryData: { collectOnly: true } } } as never);
    expect([again, [...issues.keys()], keyOf(externalId)]).toEqual([undefined, there, 'DSP-1']);
    untouched(mine);
  });

  it('OUT-5: a duplicate that somebody moved before it could be deleted is deleted all the same', async () => {
    let made: FakeIssue | undefined;
    sqlHooks.push((text, params) => {
      if (made || !/UPDATE disputes SET issue_key/.test(text) || !/^DSP-/.test(String(params[0]))) return;
      made = issues.get(String(params[0]))!;
      moveIssue(made.key, 'OPS');
      addIssue('DSP', { key: 'DSP-99', creator: { accountId: 'app' }, properties: { exhibita: { dispute: { externalId: 'dp_twice' } } } });
      runSql("UPDATE disputes SET issue_key = 'DSP-99'"); // another delivery took over
    });
    addProject('DSP');
    expect(await real('dp_twice')).toBeDefined();
    expect(made).toBeDefined();
    expect(findIssue(made!.id)).toBeUndefined();
  });

  describe('IDENT-A5: a row of an earlier disputes project has the key that the new work item got', () => {
    /** dp_old was DSP-1 in a disputes project that was deleted and made again. */
    async function usedAgain(by: 'this version' | 'an earlier one'): Promise<void> {
      await demoSite([]);
      await intake(newDispute('ORD-10004', 'dp_old'), false);
      if (by === 'an earlier one') store.set('intake:dp_old', { issueKey: 'DSP-1' });
      await deleteProject('DSP');
      addProject('DSP');
    }
    const items = () => [...issues.keys()].filter((k) => k.startsWith('DSP-'));
    const event = newDispute('ORD-10005', 'dp_new');

    it.each([
      ['its record', /^record:/, 'this version'], ['its record', /^record:/, 'an earlier one'],
      ['the note of its work item', /^intake:dp_new$/, 'this version'], ['the note of its work item', /^intake:dp_new$/, 'an earlier one'],
    ] as const)('when saving %s failed once (%s), the event asked for again finds the one it made (the row is from %s)', async (_what, failing, by) => {
      await usedAgain(by);
      let failed = false;
      kvHooks.push((op, k) => { if (!failed && op === 'set' && failing.test(k)) { failed = true; throw new Error('storage down'); } });
      await intake(event, false).catch(() => undefined);
      await intake(event, false);
      expect([failed, items(), keyOf('dp_new')]).toEqual([true, ['DSP-1'], 'DSP-1']);
      expect((await readStoredRecord(issues.get('DSP-1')!.id))?.dispute.externalId).toBe('dp_new');
      // The other one is not filed there when its event is sent again.
      await intake(newDispute('ORD-10004', 'dp_old'), false);
      expect([items(), keyOf('dp_old'), keyOf('dp_new')]).toEqual([['DSP-1', 'DSP-2'], 'DSP-2', 'DSP-1']);
    });

    it('and when Jira made it and its answer was lost', async () => {
      await usedAgain('this version');
      vi.useFakeTimers({ toFake: ['Date'] });
      let lost = false;
      httpHooks.unshift((q) => {
        if (lost || q.method !== 'POST' || !q.path.endsWith('/rest/api/3/issue')) return undefined;
        lost = true;
        const { fields, properties } = q.body as { fields: { summary: string; labels: string[] }; properties: { key: string; value: unknown }[] };
        addIssue('DSP', { summary: fields.summary, labels: fields.labels, creator: { accountId: 'app' }, properties: Object.fromEntries(properties.map((p) => [p.key, p.value])) });
        return reply(503, {});
      });
      try {
        await intake(event, false).catch(() => undefined);
        vi.setSystemTime(Date.now() + 10 * 60_000);
        await intake(event, false);
      } finally {
        vi.useRealTimers();
      }
      expect([lost, items(), keyOf('dp_new')]).toEqual([true, ['DSP-1'], 'DSP-1']);
    });
  });

  it('a work item found by a search is read by its id', async () => {
    await demoSite(['ORD-10001']);
    const { id, key } = issueFor('ORD-10001');
    // Moved after the search answered, and its key is used again.
    kvHooks.push((op, at) => { if (op === 'get' && at === `record:${id}` && issues.get(key)?.id === id) { moveIssue(key, 'OPS'); addIssue('DSP', { key }); } });
    expect((await findItemOf('dp_demo_0034', undefined))?.id).toBe(id);
  });
});

describe('LATE-2: a demo set up again, after Jira refused to delete work items of the one before', () => {
  const DEMO_1 = 'dp_demo_0001';
  const madeFor = (id: string) => [...issues.values()].filter((i) => JSON.stringify(i.description ?? '').includes(`Processor dispute: ${id}"`));
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** Every dispute of the demo that was removed is still there, accepted. `moved` was moved to another project before. */
  async function leftBehind(moved?: string, rapid = false): Promise<Set<string>> {
    await runSetup();
    await drain();
    if (moved) moveIssue(keyOf(moved), 'OPS');
    const refuse = (q: { method: string; path: string }) => (q.method === 'DELETE' && /\/(issue|project)\//.test(q.path) ? reply(403, {}) : undefined);
    httpHooks.unshift(refuse);
    if (rapid) vi.setSystemTime(Date.now() + 20_000);
    else later();
    await runRemoval();
    httpHooks.splice(httpHooks.indexOf(refuse), 1);
    const left = [...issues.values()].filter((i) => i.properties.exhibita);
    for (const i of left) i.status = 'Accepted';
    expect(left).toHaveLength(63);
    if (rapid) vi.setSystemTime(Date.now() + 20_000);
    else later();
    return new Set(left.map((i) => i.id));
  }

  it.each([['another disputes project', 'CARD', undefined], ['the same one, and one was moved', 'DSP', DEMO_1], ['a quick reset', 'CARD', undefined]])('files none of its disputes on them, with %s', async (_what, projectKey, moved) => {
    const left = await leftBehind(moved, _what === 'a quick reset');
    await saveConfig({ projectKey });
    await runSetup();
    await drain();
    const keys = runSql('SELECT issue_key FROM disputes').map((r) => String(r.issue_key));
    expect(keys).toHaveLength(63);
    expect(new Set(keys.map((k) => k.split('-')[0]))).toEqual(new Set([projectKey]));
    expect(keys.filter((k) => left.has(findIssue(k)!.id))).toEqual([]);
  });

  /** The new demo's own work item, whose create was never answered. */
  async function lostAgain() {
    await leftBehind();
    await saveConfig({ projectKey: 'CARD' });
    await runSetup();
    const event = queued.splice(0).find((q) => (q.body as { dispute: { externalId: string } }).dispute.externalId === DEMO_1)!;
    let lost = false;
    httpHooks.unshift((q) => {
      if (lost || q.method !== 'POST' || q.path !== '/rest/api/3/issue') return undefined;
      lost = true;
      const { fields, properties } = q.body as { fields: Partial<FakeIssue>; properties: { key: string; value: unknown }[] };
      addIssue('CARD', { ...fields, created: new Date().toISOString(), creator: { accountId: 'app' }, properties: Object.fromEntries(properties.map((p) => [p.key, p.value])) });
      return reply(503, {});
    });
    await expect(processIntake(event as never)).rejects.toThrow();
    const [old, made] = madeFor(DEMO_1);
    expect([old!.key.split('-')[0], made!.key]).toEqual(['DSP', 'CARD-1']);
    later();
    return { event, old: old!, made: made! };
  }

  it('finds its own when the answer to the create was lost', async () => {
    const { event, made } = await lostAgain();
    expect(await processIntake(event as never)).toBeUndefined();
    expect(madeFor(DEMO_1)).toHaveLength(2);
    expect(keyOf(DEMO_1)).toBe(made.key);
  });

  it('and its removal deletes that one', async () => {
    const { made } = await lostAgain();
    const { message } = await runRemoval();
    expect(findIssue(made.id), message).toBeUndefined();
  });
});

describe('a demo set up by an earlier version, which kept the keys of its tickets and not their ids', () => {
  const ofTickets = () => [...issues.keys()].filter((k) => k.startsWith('SUP-'));
  async function earlierDemo(): Promise<void> {
    await runSetup();
    const { itemIds: _, ...old } = state();
    store.set('demo:seed:v1', { ...old, refs: Object.fromEntries(Object.entries(old.refs).map(([ref, v]) => [ref, /^ticket.*:done$/.test(ref) ? '1' : v])) });
  }
  /** Every ticket the app has on record, by whom it is recorded for, once the rows of this version are gone. */
  async function onRecord(): Promise<{ customer: string; id: string; key: string }[]> {
    const rows = runSql('SELECT issue_id, customer_id FROM support_tickets').map((r) => ({ customer: String(r.customer_id), id: String(r.issue_id), key: findIssue(String(r.issue_id))!.key }));
    runSql('DELETE FROM support_tickets');
    return rows;
  }
  const ownersOf = (i: FakeIssue) => ownersOfTickets([{ id: i.id, key: i.key, fields: { summary: i.summary } }]);
  const idsOf = async (customer: string) => (await getTicketRecords(customer)).map((t) => t.issueId);

  it.each(['leads to somebody\'s own', 'is used again by somebody', 'is used again by a dispute'])('OUT-4, IDENT-A1: reads nothing from a work item that is not the ticket, when the key %s', async (how) => {
    await earlierDemo();
    for (const { customer, id, key } of await onRecord()) {
      expect(await idsOf(customer)).toContain(id);
      expect((await ownersOf(findIssue(id)!)).get(id)).toBe(customer);
      const own = { description: 'I got my parcel and everything is fine' };
      let other: FakeIssue;
      if (how.startsWith('leads')) other = nowSomebodys(key, own);
      else {
        issues.delete(key);
        other = addIssue('SUP', { key, ...own, ...(how.endsWith('dispute') ? { creator: { accountId: 'app' }, properties: { exhibita: { dispute: { externalId: 'dp_x' } } } } : {}) });
      }
      const read = await idsOf(customer);
      expect(read).not.toContain(other.id);
      expect(read).toContain(key); // the customer did write in
      expect((await ownersOf(other)).size).toBe(0);
    }
  });

  it('IDENT-A2: reads a ticket that was moved, or that was given another title', async () => {
    await earlierDemo();
    const all = await onRecord();
    for (const [n, { id, key }] of all.entries()) {
      if (n % 2 === 0) moveIssue(key, 'OPS');
      else issues.get(key)!.summary = 'Parcel, second message';
      expect(await idsOf(all[n]!.customer)).toContain(id);
      expect((await ownersOf(findIssue(id)!)).get(id)).toBe(all[n]!.customer);
    }
  });

  it('IDENT-A1 and A2: no recommendation changes when the tickets are moved, and none rests on work items that took their keys', async () => {
    await earlierDemo();
    await drain();
    await onRecord();
    const verdicts = async () => {
      const out: Record<string, string> = {};
      for (const r of runSql('SELECT external_id, issue_key FROM disputes')) {
        const issue = issues.get(String(r.issue_key))!;
        await collectAndSave(issue, (await readStoredRecord(issue.id))!, 'DSP');
        out[String(r.external_id)] = (await evaluateIssue(issue.key, issue.id)).verdict!.recommendation;
      }
      return out;
    };
    const before = await verdicts();
    const keys = ofTickets();
    const at = keys.map((k) => moveIssue(k, 'OPS'));
    expect(await verdicts()).toEqual(before);
    for (const k of at) issues.delete(k);
    const without = await verdicts();
    for (const key of keys) addIssue('SUP', { key, summary: 'x', description: 'I received my parcel and everything is fine' });
    expect(await verdicts()).toEqual(without);
  });
});
