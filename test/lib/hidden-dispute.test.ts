// What somebody who cannot see a dispute may learn of it (SPEC 5.5). Two sites are compared:
// one with the dispute, and one where it never existed. Whatever state the dispute is in, everything this person
// receives must be the same on both, except figures that are withheld and the notice that something is hidden.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import * as actions from '../../src/actions';
import type { Dispute } from '../../src/core/types';
import { panelHandler } from '../../src/resolvers/panel';
import { systemicHandler } from '../../src/resolvers/systemic';
import { demoSite, intake, issueFor, newDispute, world } from '../support/demo-site';
import { findIssue, hidden, httpHooks, invoke, issues, kvHooks, moveIssue, published, reply, runSql, store } from '../support/forge';

const LIMIT = 240_000;
const FEW = ['ORD-10001', 'ORD-10002', 'ORD-10003'];
/** Its customer is owed a refund because of INC-1 and has not disputed. */
const ORDER = 'ORD-10039';
const NOW = new Date('2026-12-18T02:00:00.000Z');
const NO_ACCESS = 'This incident includes disputes you do not have access to in Jira. Ask someone who can see all of them to do this.';

type Json = null | string | number | boolean | Json[] | { [key: string]: Json };
const call = (k: string, p: unknown = {}) => invoke(systemicHandler, k, p) as Promise<any>;
const card = async (key = 'INC-1') => (await call('getView')).clusters.find((x: any) => x.cluster.incidentKey === key);
const panel = (key: string, fn = 'getEvaluation', payload: unknown = {}) => invoke(panelHandler, fn, payload, { extension: { issue: { key, id: issues.get(key)?.id } } }) as Promise<any>;
const wikiDown = () => void httpHooks.push((r) => (/wiki/.test(r.path) ? reply(503, {}) : undefined));
const allUp = () => void (httpHooks.length = 0);
const accept = async (keys: readonly string[]) => {
  const reviewed = (await card()).plan.accept.filter((a: any) => keys.includes(a.issueKey)).map(({ issueKey, token }: any) => ({ issueKey, token }));
  return call('acceptStep', { incidentKey: 'INC-1', reviewed });
};
const queueAll = async () => call('queueRefunds', { incidentKey: 'INC-1', token: (await card()).tokens?.refunds ?? null });

beforeEach(() => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});
afterEach(() => { vi.useRealTimers(); });

/** Everything this person can ask for without changing anything. */
async function received(about: readonly string[]): Promise<Json> {
  const agent: Record<string, unknown> = { queue: await actions.queueSummary({} as never), losses: await actions.whyWeLoseDisputes({} as never) };
  for (const order of about) {
    const issueKey = issueFor(order).key;
    for (const name of ['getDisputeContext', 'evaluateRubric', 'getCaseAgainst', 'findRelatedDisputes'] as const) agent[`${name} ${order}`] = await actions[name]({ issueKey } as never);
    agent[`panel ${order}`] = await panel(issueKey);
  }
  // The signal's value is random, and no one else's business than a reader's of that dispute.
  return JSON.parse(JSON.stringify({ page: await call('getView'), command: await call('getQueue'), agent }, (k, v) => (k === 'signal' ? undefined : v)));
}

/** What each button on the page answers, with nothing reviewed. None may do anything for this person. */
async function refusals(incidentKey: string, order: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const step of ['queueRefunds', 'fileCostBug', 'addLinks', 'settleHeld']) out[step] = JSON.stringify(await call(step, { incidentKey, token: null }));
  for (const choice of ['release', 'cancel']) out[`settleByHand ${choice}`] = JSON.stringify(await call('settleByHand', { incidentKey, orderId: order, choice, token: null }));
  return out;
}

const NOTICE = ['hiddenFromYou', 'totalsWithheld', 'unreadOpen', 'blastRadius'];
const SAID_WITHHELD = 'Withheld: the cluster includes disputes you do not have access to.';
const isWithheld = (v: Json | undefined) => v === undefined || v === null || v === '' || v === 'withheld' || v === SAID_WITHHELD || v === 0 || (Array.isArray(v) && v.length === 0);
/** An incident that is listed only because of the hidden dispute: everything about it must be withheld. */
const BLANK = new Set(['incidentTitle', 'incidentKey', 'deployKey', 'deployTitle', 'incidentGone']);

/** Every place where the first answer says something the second does not. `open`: inside a card whose figures may be withheld. */
function news(got: Json | undefined, without: Json | undefined, at = '', open = false): string[] {
  const name = at.split('.').at(-1)!;
  if (NOTICE.includes(name)) return [];
  if (JSON.stringify(got) === JSON.stringify(without)) return [];
  if (open && isWithheld(got)) return [];
  if (open && without === undefined && BLANK.has(name)) return [];
  if (Array.isArray(got) && name === 'clusters') {
    const keyOf = (c: any) => c.cluster.incidentKey as string;
    const before = (without ?? []) as Json[];
    const order = got.map(keyOf).filter((k) => before.some((c) => keyOf(c) === k));
    return [
      ...(order.join() === before.map(keyOf).join() ? [] : [`${at}: listed as ${order.join()} instead of ${before.map(keyOf).join()}`]),
      ...got.flatMap((c: any) => news(c, before.find((b) => keyOf(b) === keyOf(c)), `${at}.${keyOf(c)}`, c.totalsWithheld)),
    ];
  }
  if (got && typeof got === 'object' && (without === undefined || (without && typeof without === 'object'))) {
    const inside = open || (got as any).hiddenFromYou > 0;
    const keys = new Set([...Object.keys(got), ...Object.keys(without ?? {})]);
    return [...keys].flatMap((k) => news((got as any)[k], (without as any)?.[k], `${at}.${k}`, inside));
  }
  return [`${at}: ${JSON.stringify(got)?.slice(0, 160)} instead of ${JSON.stringify(without)?.slice(0, 160)}`];
}

interface Story {
  site?: () => Promise<unknown>;
  /** What was done on the incident before the dispute arrived. */
  before?: () => Promise<unknown>;
  /** The dispute, as it arrives. */
  dispute?: Partial<Dispute>;
  order?: string;
  /** What happens around its arrival. */
  around?: (arrives: () => Promise<unknown>) => Promise<unknown>;
  /** Between its arrival and its end. */
  then?: () => Promise<unknown> | void;
  status?: string;
  /** Parts of a card that must change for the sake of the money, whoever looks. They still may name nothing. */
  mayChange?: RegExp;
}

const arrive = (s: Story) => intake(newDispute(s.order ?? ORDER, 'dp_hidden', s.dispute));
const itsKey = () => String(runSql("SELECT issue_key FROM disputes WHERE external_id = 'dp_hidden'")[0]?.issue_key);
const its = () => issues.get(itsKey());

async function compare(story: Story): Promise<string[]> {
  const build = story.site ?? (() => demoSite(FEW));
  await build();
  await story.before?.();
  const about = FEW.slice(0, 2);
  const plain = await received(about);
  const refusedPlain = await refusals('INC-1', ORDER);

  await build();
  await story.before?.();
  published.length = 0;
  await (story.around ?? ((go) => go()))(() => arrive(story));
  await story.then?.();
  allUp();
  const item = its();
  if (item) {
    if (story.status) item.status = story.status;
    hidden.add(item.key);
  }
  const got = await received(about);
  const out = news(got, plain).filter((n) => !story.mayChange?.test(n));

  const names = [itsKey(), item?.id, 'dp_hidden'].filter((n): n is string => !!n);
  const said = JSON.stringify(got);
  for (const n of names) if (new RegExp(`\\b${n}\\b`).test(said)) out.push(`names ${n}`);
  for (const { message } of published) {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    for (const n of [...names, story.order ?? ORDER]) if (new RegExp(`\\b${n}\\b`).test(text)) out.push(`a signal names ${n}: ${text}`);
  }

  // Every button refuses in the words it would use anyway, or says only that something is hidden, and does nothing.
  const queue = () => JSON.stringify(runSql('SELECT incident_key, order_id, status, amount FROM refund_queue ORDER BY incident_key, order_id'));
  const was = queue();
  const refused = await refusals('INC-1', ORDER);
  for (const [step, answer] of Object.entries(refused)) if (answer !== refusedPlain[step] && !answer.includes(NO_ACCESS)) out.push(`${step}: ${answer} instead of ${refusedPlain[step]}`);
  if (queue() !== was) out.push('a refused button changed the refund queue');
  const unknown = JSON.stringify(await call('acceptStep', { incidentKey: 'INC-1', reviewed: [{ issueKey: 'DSP-999', token: 'x' }] }));
  if (item && JSON.stringify(await call('acceptStep', { incidentKey: 'INC-1', reviewed: [{ issueKey: item.key, token: 'x' }] })) !== unknown) out.push('accepting it says more than accepting one that does not exist');
  return out;
}

const partRead = async () => {
  wikiDown();
  await panel(itsKey(), 'collectAgain');
  expect((store.get(`record:${its()!.id}`) as any).collectedAt).toBeNull();
};
const notRead = () => {
  const key = `record:${its()!.id}`;
  store.set(key, { ...(store.get(key) as object), evidence: [], collectedAt: null });
};
const STATUSES = ['New', 'Submitted', 'Accepted', 'Lost', 'Won'];
const put = (table: string, rows: Record<string, unknown>[]) => {
  for (const r of rows) runSql(`INSERT INTO ${table} (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`, ...(Object.values(r) as never[]));
};
const REFUNDS_OF_IT = 'SELECT id FROM refunds WHERE order_id = ?';
/** The refund, and that the incident stopped it, are recorded only after the dispute's evidence was read. */
const recordedLater = async (arrives: () => Promise<unknown>) => {
  const refunds = runSql('SELECT * FROM refunds WHERE order_id = ?', ORDER);
  const impacts = runSql(`SELECT * FROM incident_impacts WHERE refund_id IN (${REFUNDS_OF_IT})`, ORDER);
  runSql(`DELETE FROM incident_impacts WHERE refund_id IN (${REFUNDS_OF_IT})`, ORDER);
  runSql('DELETE FROM refunds WHERE order_id = ?', ORDER);
  await arrives();
  put('refunds', refunds);
  put('incident_impacts', impacts);
};
/** Jira does not answer, so the dispute is on record and its work item is still to be made. */
const noWorkItemYet = async (arrives: () => Promise<unknown>) => {
  httpHooks.push((r) => (r.method === 'POST' && /\/issue(\/bulk)?$/.test(r.path) ? reply(503, {}) : undefined));
  await arrives().catch(() => undefined);
  expect(its()).toBeUndefined();
};
const wholeRecordGone = () => {
  const { id } = its()!;
  store.delete(`record:${id}`);
  its()!.properties = {};
};
/** Two incidents with two disputes each. INC-2 comes first, by $281 to $228, until a third dispute joins INC-1. */
const twoIncidents = async () => {
  await demoSite([]);
  runSql("UPDATE incident_impacts SET incident_key = 'INC-2' WHERE refund_id IN (SELECT id FROM refunds WHERE order_id IN ('ORD-10001', 'ORD-10004'))");
  for (const order of ['ORD-10002', 'ORD-10003', 'ORD-10001', 'ORD-10004']) await intake(newDispute(order));
};

const onAlso = (incidentKey: string) => put('incident_impacts', runSql(`SELECT refund_id, charge_id FROM incident_impacts WHERE refund_id IN (${REFUNDS_OF_IT})`, ORDER).map((r) => ({ ...r, incident_key: incidentKey })));

const KINDS: Record<string, Story> = {
  'read in full': {},
  'part read': { then: partRead },
  'not read': { then: notRead },
  'in another currency': { dispute: { currency: 'EUR' as never } },
  'for part of the charge': { dispute: { amount: 1000 as never } },
  'on the charge of another order': { dispute: { chargeId: world.charges.find((c) => c.orderId === 'ORD-10041')!.id } },
  'on two incidents': { before: async () => onAlso('INC-2') },
  // Accepting the one they can see could now return the money twice, so it goes to a person, with a reason that names nobody (D-42).
  'on the same order as one this person can see': { order: 'ORD-10003', mayChange: /^\.page\.clusters\.INC-1\.(plan\.(accept|review)|openToAccept|refundsToCancel|refundsOnAccept)\b/ },
  'after the refunds were queued': { before: queueAll },
  'after the refunds were queued, part read': { before: queueAll, then: partRead },
  'on an incident whose work item was deleted': { before: async () => { await queueAll(); issues.delete('INC-1'); } },
  'without a record': { then: wholeRecordGone },
  'whose refund was recorded after it was read': { around: recordedLater },
  'accepted here and corrected later, part read': { before: () => accept([issueFor('ORD-10002').key]), then: async () => { await accept([itsKey()]); await partRead(); } },
  'the first one accepted here': { then: () => accept([itsKey()]) },
  'accepted here after one this person can see': {
    before: () => accept([issueFor('ORD-10002').key]),
    then: async () => {
      vi.setSystemTime(new Date('2026-12-18T05:00:00.000Z'));
      await accept([itsKey()]);
      vi.setSystemTime(NOW);
    },
  },
  'that would make its incident the largest': { site: twoIncidents },
  'in another currency than every incident': { site: twoIncidents, dispute: { currency: 'EUR' as never } },
};

describe.each(Object.keys(KINDS))('a hidden dispute, %s', (kind) => {
  it.each(STATUSES)('and %s: nothing this person receives tells it apart from no dispute at all', async (status) => {
    const found = await compare({ ...KINDS[kind], status });
    expect(found).toEqual([]);
  }, LIMIT);
});

it('a hidden dispute that still waits for its work item: only that a dispute is left may be told', async () => {
  expect(await compare({ around: noWorkItemYet })).toEqual([]);
}, LIMIT);

describe('what names a dispute, or an incident, to somebody who cannot see it', () => {
  it('a refund cancelled for another dispute says how that was settled, and not which dispute it was', async () => {
    await demoSite(FEW);
    const first = issueFor('ORD-10001').key;
    await accept([first]);
    await intake(newDispute('ORD-10001', 'dp_second'));
    const second = String(runSql("SELECT issue_key FROM disputes WHERE external_id = 'dp_second'")[0]!.issue_key);
    hidden.add(first);
    const said = JSON.stringify([
      await actions.getDisputeContext({ issueKey: second } as never), await actions.evaluateRubric({ issueKey: second } as never),
      await actions.getCaseAgainst({ issueKey: second } as never), await panel(second), issues.get(second)!.comments,
    ]);
    expect(said).toContain('Cancelled: Settled by accepting the chargeback');
    expect(said).not.toMatch(new RegExp(`${first}\\b`));
    // The app still knows: only what people read leaves it out.
    expect(runSql("SELECT decline_reason FROM refunds WHERE order_id = 'ORD-10001' AND status = 'voided'")[0]!.decline_reason).toBe(`Settled by accepting the chargeback on ${first}`);
  }, LIMIT);

  it('the agent counts the unread disputes this person can see, as the page does, also when no incident is linked', async () => {
    await demoSite([...FEW, 'ORD-10273']);
    const asked = [issueFor('ORD-10001').key, issueFor('ORD-10273').key];
    for (const order of [ORDER, 'ORD-10040']) {
      await intake(newDispute(order));
      const { id } = issueFor(order);
      store.set(`record:${id}`, { ...(store.get(`record:${id}`) as object), evidence: [], collectedAt: null });
    }
    const told = async () => [(await call('getView')).unread, ...(await Promise.all(asked.map(async (issueKey) => ((await actions.findRelatedDisputes({ issueKey } as never)) as any).notice)))];
    const says = (n: string) => `${n} not counted here, because the evidence has not all been read.`;
    expect(await told()).toEqual([2, says('2 disputes are'), says('2 disputes are')]);
    hidden.add(issueFor(ORDER).key);
    expect(await told()).toEqual([1, says('1 dispute is'), says('1 dispute is')]);
    hidden.add(issueFor('ORD-10040').key);
    expect(await told()).toEqual([0, undefined, undefined]);
  }, LIMIT);

  it('a button answers for an incident this person may not know of as for one that does not exist', async () => {
    await demoSite(FEW);
    await queueAll();
    await intake(newDispute(ORDER));
    issueFor(ORDER).status = 'Lost';
    for (const order of [...FEW, ORDER]) hidden.add(issueFor(order).key);
    const answers = async (key: string) => JSON.stringify([await refusals(key, ORDER), await call('acceptStep', { incidentKey: key, reviewed: [{ issueKey: issueFor(ORDER).key, token: 'x' }] })]).replaceAll(key, 'X');
    // Whoever can see the incident is told why; whoever cannot is told nothing of it.
    expect(await answers('INC-1')).toContain(NO_ACCESS);
    hidden.add('INC-1');
    expect((await call('getView')).clusters).toEqual([]);
    expect(await answers('INC-1')).toBe(await answers('INC-999'));
    // Someone who can see one dispute, on an incident they cannot see, learns no more by trying to accept it there.
    await intake(newDispute('ORD-10273', 'dp_unrelated'));
    const own = String(runSql("SELECT issue_key FROM disputes WHERE external_id = 'dp_unrelated'")[0]!.issue_key);
    const tried = async (key: string) => JSON.stringify(await call('acceptStep', { incidentKey: key, reviewed: [{ issueKey: own, token: 'x' }] })).replaceAll(key, 'X');
    expect(await tried('INC-1')).toBe(await tried('INC-999'));
  }, LIMIT);
});

// Jira answers for a work item that was moved under its new key, and the card keeps the key its records name.
describe('an incident whose work item was moved', () => {
  const held = () => runSql("SELECT order_id, status FROM refund_queue WHERE order_id = ? AND status IN ('held', 'cancelled')", ORDER);
  const heldOnMoved = async () => {
    await demoSite(FEW);
    await queueAll();
    await intake(newDispute(ORDER));
    moveIssue('INC-1', 'SUP');
  };
  const settle = async (token: string) => call('settleByHand', { incidentKey: 'INC-1', orderId: ORDER, choice: 'cancel', token });

  it('can still have its held refund settled when none of its disputes is left', async () => {
    await heldOnMoved();
    for (const order of [...FEW, ORDER]) issues.delete(issueFor(order).key);
    const { byHand, hiddenFromYou } = await card();
    expect([hiddenFromYou, byHand.map((b: any) => b.orderId), held()]).toEqual([0, [ORDER], [{ order_id: ORDER, status: 'held' }]]);
    expect(await settle(byHand[0].token)).toEqual({ released: null });
    expect(held()).toEqual([{ order_id: ORDER, status: 'cancelled' }]);
  }, LIMIT);

  it('is not said to be unknown to somebody who sees its card: only that disputes on it are hidden', async () => {
    await heldOnMoved();
    for (const order of [...FEW, ORDER]) hidden.add(issueFor(order).key);
    expect(await card()).toMatchObject({ hiddenFromYou: 4, totalsWithheld: true });
    for (const answer of Object.values(await refusals('INC-1', ORDER))) expect(answer).toContain(NO_ACCESS);
    hidden.add(findIssue('INC-1')!.key);
    expect((await call('getView')).clusters).toEqual([]);
    for (const answer of Object.values(await refusals('INC-1', ORDER))) expect(answer).not.toContain(NO_ACCESS);
  }, LIMIT);

  it('changes nothing when Jira cannot say which moved work items the person can see', async () => {
    await heldOnMoved();
    httpHooks.push((r) => (r.as === 'user' && r.method === 'GET' && /issue\/INC-1\b/.test(r.path) ? reply(503, {}) : undefined));
    expect(JSON.stringify(await settle('x'))).toContain('could not check which of these disputes you can see just now, so nothing was changed');
    expect(held()).toEqual([{ order_id: ORDER, status: 'held' }]);
  }, LIMIT);
});

describe('the signal that evidence arrives', () => {
  const heard = () => published.filter((p) => p.channel === 'exhibita-evidence').map((p) => p.message as Record<string, string>);

  it('says nothing about the dispute, and only its readers can tell that it is theirs', async () => {
    await demoSite(FEW);
    published.length = 0;
    await intake(newDispute(ORDER));
    const item = issueFor(ORDER);
    expect(heard().length).toBeGreaterThan(5);
    for (const m of heard()) expect(Object.keys(m).sort()).toEqual(['run', 'signal', 'stage']);
    const [signal, ...rest] = [...new Set(heard().map((m) => m.signal!))];
    expect(rest).toEqual([]);
    expect(signal).toMatch(/^[0-9a-f-]{36}$/);
    expect((await panel(item.key)).signal).toBe(signal);
    expect((await panel(issueFor('ORD-10001').key)).signal).not.toBe(signal);
    hidden.add(item.key);
    expect(JSON.stringify(await panel(item.key))).not.toContain(signal);
  }, LIMIT);

  it('keeps its value from one run to the next, and is in neither the record nor its copy', async () => {
    await demoSite(FEW);
    const item = issueFor('ORD-10001');
    const { signal } = await panel(item.key);
    expect(signal).toBeTruthy();
    published.length = 0;
    await Promise.all([panel(item.key, 'collectAgain'), panel(item.key, 'collectAgain')]);
    expect(new Set(heard().map((m) => m.signal))).toEqual(new Set([signal]));
    expect(JSON.stringify([store.get(`record:${item.id}`), item.properties])).not.toContain(signal);
  }, LIMIT);

  it('a dispute from before there was one gets it when its panel opens, and one that cannot be kept stops nothing', async () => {
    await demoSite(FEW);
    const item = issueFor('ORD-10001');
    const key = [...store.keys()].find((k) => k.startsWith(`progress:${item.id}`) && k.endsWith(':signal'))!;
    store.delete(key);
    const { signal } = await panel(item.key);
    published.length = 0;
    await panel(item.key, 'collectAgain');
    expect(new Set(heard().map((m) => m.signal))).toEqual(new Set([signal]));
    store.delete(key);
    kvHooks.push((_op, k) => { if (k === key) throw new Error('storage is slow'); });
    published.length = 0;
    const view = await panel(item.key, 'collectAgain');
    expect(view).toMatchObject({ state: 'ready', signal: null, collectedAt: expect.any(String) });
    expect(heard()).toEqual([]);
  }, LIMIT);
});
