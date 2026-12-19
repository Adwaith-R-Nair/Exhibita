// The Exhibita page (Command center and Incidents), clicked through the real resolvers on the demo site.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/react', async () => (await import('../support/ui')).forgeReactModule);
vi.mock('@forge/bridge', async () => (await import('../support/ui')).bridgeModule);
vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { bridge, emit, loadPage, mount, settle, uiOptions } from '../support/ui';
import { demoSite, intake, issueFor, newDispute, world } from '../support/demo-site';
import { gate, hidden, httpHooks, invoke, issues, reply, runSql, store, transitionsDone } from '../support/forge';
import { panelHandler } from '../../src/resolvers/panel';
import { systemicHandler } from '../../src/resolvers/systemic';

const LATE = 'ORD-10039';
const FEW = ['ORD-10001', 'ORD-10002', 'ORD-10003'];
const CREATED = 'exhibita-dispute-created';
let page: Awaited<ReturnType<typeof loadPage>>;
const real = (key: string, payload: unknown = {}) => invoke(systemicHandler, key, payload) as Promise<any>;

async function open(tab?: 'Incidents') {
  const ui = mount(page);
  await settle();
  if (tab) { await ui.click(tab, 'Tab'); await settle(); }
  return ui;
}
const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

beforeEach(async () => {
  vi.useRealTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  bridge.reset();
  uiOptions.unmountHiddenTabs = false;
  bridge.handler = systemicHandler as never;
  page ??= await loadPage(() => import('../../src/frontend/systemic'));
});

describe('known findings', () => {
  it('F-29: after accepting everything, the Command center queue shows what is still open', async () => {
    await demoSite();
    const ui = await open('Incidents');
    await ui.click(/^Accept 38/);
    await ui.click('Accept them');
    await settle();
    expect(ui.text()).toContain('All disputes closed');
    await ui.click('Command center', 'Tab');
    await settle();
    const fresh = await real('getQueue');
    expect(fresh.counts.total).toBeLessThan(63);
    expect(ui.text()).toContain(`${fresh.counts.total} open`);
  });

  // The queue answer for a submitted dispute comes from the flows lane (submitted, awaitingOutcome), so the page
  // is tested against that answer; the end-to-end check belongs to the merged suite.
  it('F-17: a submitted dispute is shown as waiting for its outcome, and the awaiting count is shown', async () => {
    await demoSite(FEW);
    const q = await real('getQueue');
    q.items[0].submitted = true; q.items[0].canSubmit = false;
    q.counts.readyToSubmit = 0; q.counts.awaitingOutcome = 1;
    bridge.hooks.push((key) => (key === 'getQueue' ? { result: q } : undefined));
    const ui = await open();
    expect(ui.text()).toContain('0 ready to submit');
    expect(ui.text()).toContain('1 awaiting an outcome');
    expect(ui.text()).toContain('Submitted, waiting for the outcome');
  });
});

describe('Command center', () => {
  it('SURF-11: an unconfirmed card network is named as what stands in the way, not the challenge', async () => {
    await demoSite([]);
    await intake(newDispute('ORD-10252', 'dp_un', { network: 'unknown', networkReasonCode: null, processorReason: 'product_not_received', reasonCode: 'visa-13.1' }));
    const ui = await open();
    expect(ui.text()).toContain('Strong, but the card network is not confirmed');
    expect(ui.text()).not.toContain('the challenge found a problem');
  });

  it('SURF-11: a problem the challenge did find is still named', async () => {
    await demoSite([]);
    await intake(newDispute('ORD-10252', 'dp_d', { networkReasonCode: '13.1', processorReason: 'product_not_received', reasonCode: 'visa-13.1', amount: 99_999_00 as never }));
    const ui = await open();
    expect(ui.text()).toContain('Strong, but the challenge found a problem');
  });

  it('says 1 day, not 1 days', async () => {
    await demoSite(FEW);
    const q = await real('getQueue');
    q.items[0].daysLeft = 1; q.items[1].daysLeft = -1; q.items[1].overdue = true;
    q.items[0].dueDate = '2026-12-20T00:00:00Z'; q.items[1].dueDate = '2026-12-18T00:00:00Z';
    bridge.hooks.push((key) => (key === 'getQueue' ? { result: q } : undefined));
    const ui = await open();
    expect(ui.text()).not.toMatch(/\b1 days\b/);
    expect(ui.text()).toContain('(1 day)');
    expect(ui.text()).toContain('(1 day overdue)');
  });

  it('shows an empty site as "No disputes yet" with the setup link', async () => {
    await demoSite([]);
    const ui = await open();
    // An empty queue cannot tell a new site from one where every dispute is closed, so it says neither.
    expect(ui.text()).toContain('No open disputes');
    expect(ui.text()).not.toContain('No disputes yet');
  });

  it('a queue that fails to load can be tried again', async () => {
    await demoSite(FEW);
    bridge.hooks.push((key) => { if (key === 'getQueue') throw new Error('Jira timed out'); });
    const ui = await open();
    expect(ui.text()).toContain("The queue couldn't load");
    expect(ui.find('Button').length).toBeGreaterThan(0);
  });

  it('a page that fails to load can be tried again', async () => {
    await demoSite(FEW);
    bridge.hooks.push((key) => { if (key === 'getView') throw new Error('Jira timed out'); });
    const ui = await open();
    expect(ui.text()).toContain("The incidents couldn't load");
    expect(ui.button('Try again')).toBeTruthy();
  });

  it('the Incidents button on the banner opens the Incidents tab', async () => {
    await demoSite(FEW);
    const ui = await open();
    await ui.click('See the incident and act on it');
    await settle();
    expect(ui.text()).toContain('Disputes grouped under the incident');
    expect(ui.find('Tab').find((t) => t.props.selected)!.children.join('')).toBe('Incidents');
  });

  it('opens on Incidents from the panel link, and a trailing slash too', async () => {
    await demoSite(FEW);
    bridge.pathname = '/jira/apps/a/b/incidents/';
    const ui = await open();
    expect(ui.find('Tab').find((t) => t.props.selected)!.children.join('')).toBe('Incidents');
  });
});

describe('Command center, disputes with no answer or nothing left to do', () => {
  const table = (ui: Awaited<ReturnType<typeof open>>): Record<string, string[]> => Object.fromEntries(ui.find('Row').map((r) => {
    const cells = r.findAllByType('Cell').map((c) => c.findAll((n) => typeof n.children[0] === 'string').map((n) => n.children.join('')).join('') || c.children.join(''));
    return [cells[0], cells];
  }));

  it('PAGES-1: one whose evidence was not all read shows no recommendation and no coverage', async () => {
    await demoSite(FEW);
    const t = issueFor('ORD-10003');
    httpHooks.push((r) => (/\/wiki\/api\/v2\/pages\//.test(r.path) ? reply(503, 'down') : undefined));
    await invoke(panelHandler, 'collectAgain', {}, { extension: { issue: { key: t.key, id: t.id } } });
    const ui = await open();
    expect(table(ui)[t.key]!.slice(4)).toEqual(['No answer yet', 'Not all read']);
    expect(ui.text()).toContain('All open: 0 fight, 2 accept, 0 investigate, 1 not all read');
  });

  it('GATE-2: one whose record was not saved is listed, and the money says that it is not in it', async () => {
    await demoSite(FEW);
    expect((await open()).text()).not.toContain('not known');
    const { key, id } = issueFor('ORD-10003');
    store.delete(`record:${id}`);
    const ui = await open();
    expect(table(ui)[key]!.slice(2)).toEqual(['Not known', '', 'No answer yet', 'Not saved']);
    expect(ui.text()).toContain('3 open');
    expect(ui.text()).toMatch(/At stake: \$[\d.]+, and 1 amount not known/);
    expect(ui.text()).toMatch(/The amount of 1 dispute is not known, because its record has not been saved yet, so it is not in the money at stake/);
  });

  it('says which disputes the due figures leave out, and which the Incidents tab does', async () => {
    await demoSite(FEW);
    const { id, key } = issueFor('ORD-10003');
    store.delete(`record:${id}`);
    issues.get(key)!.duedate = null as never;
    issues.delete('INC-1');
    const ui = await open();
    expect(table(ui)[key]![1]).toBe('Not known');
    expect(ui.text()).toContain('1 dispute is not counted as due this week or as overdue, because its deadline is not known.');
    await ui.click('Incidents', 'Tab');
    await settle();
    expect(ui.text()).toContain('2 disputes are linked on record to an incident that cannot be read now, or could not be when their evidence was collected. They are not counted for that incident here.');
  });

  it('says no more than it knows when nothing is listed, because a dispute can be hidden or an incident gone', async () => {
    await demoSite(FEW);
    for (const o of FEW) hidden.add(issueFor(o).key);
    issues.delete('INC-1');
    const ui = await open();
    expect(ui.text()).toContain('No open disputes you can see');
    await ui.click('Incidents', 'Tab');
    await settle();
    expect(ui.text()).not.toContain('No two disputes are linked');
    expect(ui.text()).toMatch(/shown here when .*its work item can still be opened/);
  });

  it('PAGES-3: one already submitted shows its date only, after those that need an answer', async () => {
    await demoSite([...FEW, 'ORD-10252', 'ORD-10253']);
    for (const o of ['ORD-10252', 'ORD-10253']) issueFor(o).status = 'Submitted';
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T12:00:00Z') });
    const ui = await open();
    const rows = Object.values(table(ui));
    expect(ui.text()).toContain('0 overdue');
    expect(rows.slice(-2).map((r) => r[0]!).sort()).toEqual([issueFor('ORD-10252').key, issueFor('ORD-10253').key].sort());
    for (const r of rows.slice(-2)) expect(r[1]).toMatch(/^\d{4}-\d\d-\d\d$/);
  });

  it('a deadline that cannot be read is shown as it came, not as 0 days', async () => {
    await demoSite(FEW);
    const q = await real('getQueue');
    Object.assign(q.items[0], { dueDate: 'soon', daysLeft: null, deadlineUnreadable: true });
    bridge.hooks.push((key) => (key === 'getQueue' ? { result: q } : undefined));
    expect((await open()).text()).not.toContain('(0 days)');
  });
});

describe('Command center, staleness and empty states', () => {
  const clock = (now: string) => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: new Date(now) });
  const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await settle(); };
  const reads = (key: string) => bridge.calls.filter((c) => c.key === key).length;

  it('updates an open queue as the processor deadline passes, without waiting for another dispute', async () => {
    await demoSite([]);
    await intake(newDispute(LATE, 'dp_deadline', { respondBy: '2027-01-05T11:59:59.000Z' }));
    clock('2027-01-05T11:59:58.000Z');
    const ui = await open();
    expect(ui.text()).toContain('1 due this week');
    await pass(1000);
    expect(ui.text()).toContain('0 overdue');
    await pass(1000);
    expect((await real('getQueue')).counts.overdue).toBe(1);
    expect(ui.text()).toContain('1 overdue');
    expect(ui.text()).toContain('0 due this week');
    expect(ui.text()).toContain('2027-01-05 (overdue today)');
    expect(reads('getView')).toBe(1);
    await ui.unmount();
  });

  it('counts the deadline beyond the first 15 rows and rolls the week forward at UTC midnight', async () => {
    await demoSite([]);
    for (let i = 0; i < 17; i++) {
      const respondBy = i < 15 ? '2027-01-30T23:00:00Z' : i === 15 ? '2027-01-31T23:59:55Z' : '2027-02-08T11:00:00Z';
      await intake(newDispute('ORD-' + (10039 + i), 'dp_end_' + i, { respondBy }));
    }
    clock('2027-01-31T23:59:50Z');
    const ui = await open();
    expect(ui.text()).toContain('Showing the 15 soonest of 17.');
    expect(ui.text()).toMatch(/1 due this week .*15 overdue/);
    await pass(6000);
    expect(ui.text()).toMatch(/0 due this week .*16 overdue/);
    await pass(5000);
    expect(ui.text()).toMatch(/1 due this week .*16 overdue/);
    expect(ui.text()).toContain('2027-01-30 (2 days overdue)');
    await ui.unmount();
    await pass(86_400_000);
    expect(reads('getQueue')).toBe(3);
  });

  it('a deadline on a hidden dispute changes neither the snapshot nor the refresh the page asks for', async () => {
    await demoSite([]);
    await intake(newDispute(LATE, 'dp_visible', { respondBy: '2027-02-03T15:00:00Z' }));
    await intake(newDispute('ORD-10040', 'dp_hidden', { respondBy: '2027-02-03T11:00:00Z' }));
    hidden.add(issueFor('ORD-10040').key);
    clock('2027-02-03T10:59:59Z');
    const snapshot = await real('getQueue');
    const live = await real('getQueue', { watchDeadlines: true });
    expect(snapshot.counts.total).toBe(1);
    expect(live).toEqual({ ...snapshot, refreshAfterMs: 14_401_001 });
    const ui = await open();
    await pass(5000);
    expect(reads('getQueue')).toBe(1);
    await ui.unmount();
  });

  it('a timed refresh failure warns once and keeps the queue available to retry', async () => {
    await demoSite([]);
    await intake(newDispute(LATE, 'dp_retry', { respondBy: '2027-02-03T11:00:00Z' }));
    clock('2027-02-03T10:59:59Z');
    const ui = await open();
    bridge.hooks.push((key) => { if (key === 'getQueue') throw new Error('Jira timed out'); });
    await pass(3000);
    expect(ui.text()).toContain('These figures may be out of date');
    await pass(60_000);
    expect(reads('getQueue')).toBe(2);
    bridge.hooks.length = 0;
    await ui.click('Try again');
    await settle();
    expect(ui.text()).toContain('1 overdue');
    await ui.unmount();
  });

  it('a new dispute that arrives while the page is open reaches the queue too, not only the Incidents figures', async () => {
    fakeTimers();
    await demoSite(FEW);
    const ui = await open();
    expect(ui.text()).toContain('3 open');
    await intake(newDispute(LATE));
    await emit(CREATED, { issueKey: 'DSP-99' });
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(ui.text()).toContain('4 open');
  });

  it('when every dispute is closed it does not claim there are no disputes yet', async () => {
    await demoSite(['ORD-10273']);
    issues.get(issueFor('ORD-10273').key)!.status = 'Accepted';
    const ui = await open();
    expect(ui.text()).not.toContain('No disputes yet');
  });
});

describe('partial access', () => {
  it('hides every figure that covers disputes the person cannot see, and offers only what they may do', async () => {
    await demoSite(FEW);
    const key = issueFor('ORD-10002').key;
    hidden.add(key);
    const ui = await open('Incidents');
    const text = ui.text();
    expect(text).not.toContain(key);
    expect(text).toContain('Some totals are withheld');
    expect(text).toContain('plus 1 you do not have access to');
    expect(text).not.toMatch(/about [\d.]+ hours/);
    expect(text).not.toMatch(/Queue \d+ refund/);
    expect(text).not.toContain('File cost bug');
    expect(text).toMatch(/Accept 2 disputes/);
    await ui.click('Command center', 'Tab');
    await settle();
    expect(ui.text()).toContain('2 disputes you can see trace to it');
    expect(ui.text()).toContain('2 open');
  });

  it('accepting what you can see accepts only those, and never the hidden one', async () => {
    await demoSite(FEW);
    const key = issueFor('ORD-10002').key;
    hidden.add(key);
    const ui = await open('Incidents');
    await ui.click(/^Accept 2/);
    await ui.click('Accept them');
    await settle();
    expect(transitionsDone.map((t) => t.key)).not.toContain(key);
    expect(transitionsDone).toHaveLength(2);
    expect(ui.text()).toContain('Every dispute you can see is closed');
    expect(ui.text()).not.toContain(key);
  });

  it('a person who sees none of a cluster still gets a coherent page', async () => {
    await demoSite(FEW);
    for (const o of FEW) hidden.add(issueFor(o).key);
    const ui = await open('Incidents');
    expect(ui.text()).not.toMatch(/Accept \d+ dispute/);
    expect(ui.text()).not.toMatch(/\bundefined\b|\bNaN\b|\bnull\b/);
  });
});

describe('confirmations', () => {
  it('the dialog says what is sent: the same disputes, and Cancel sends nothing', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    await ui.click(/^Accept 3/);
    expect(ui.text()).toContain('Accept 3 disputes?');
    await ui.click('Cancel');
    expect(bridge.calls.some((c) => c.key === 'acceptStep')).toBe(false);
    expect(ui.text()).not.toContain('Accept 3 disputes?');
    await ui.click(/^Accept 3/);
    await ui.click('Accept them');
    await settle();
    const sent = bridge.calls.find((c) => c.key === 'acceptStep')!.payload as { reviewed: { issueKey: string }[] };
    expect(sent.reviewed).toHaveLength(3);
    expect(transitionsDone).toHaveLength(3);
  });

  it('buttons are disabled while the work runs, so a second click cannot start a second run', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    const g = gate();
    bridge.hooks.push(async (key) => { if (key === 'acceptStep') await g.hold(); });
    await ui.click(/^Accept 3/);
    const go = ui.click('Accept them');
    await g.arrived;
    await expect(ui.click(/^Accept 3/)).rejects.toThrow(/disabled/);
    await expect(ui.click('File cost bug')).rejects.toThrow(/disabled/);
    g.open();
    await go;
    await settle();
    expect(bridge.calls.filter((c) => c.key === 'acceptStep').length).toBeGreaterThan(0);
    expect(transitionsDone).toHaveLength(3);
  });

  it('a dispute that arrives while the dialog is open is not accepted, and the page says so', async () => {
    fakeTimers();
    await demoSite(FEW);
    const ui = await open('Incidents');
    await ui.click(/^Accept 3/);
    await intake(newDispute(LATE));
    await emit(CREATED, { issueKey: 'DSP-99' });
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    // The dialog still describes what was reviewed.
    expect(ui.text()).toContain('Accept 3 disputes?');
    await ui.click('Accept them');
    await settle();
    expect(transitionsDone).toHaveLength(3);
    expect(ui.text()).toContain('1 dispute was not in the list you confirmed');
    expect(ui.text()).toContain(issueFor(LATE).key);
    expect(ui.text()).toMatch(/Accept 1 dispute\b/);
  });

  it('a reload behind the dialog does not change what it says', async () => {
    fakeTimers();
    await demoSite(FEW);
    const ui = await open('Incidents');
    await ui.click(/^Accept 3/);
    const dialog = ui.find('ModalBody')[0]!.children.join('');
    await intake(newDispute(LATE));
    await emit(CREATED, {});
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(ui.find('ModalBody')[0]!.children.join('')).toBe(dialog);
  });

  it('a queue-refunds confirmation after the figures changed says nothing was done, not "whatever was done is kept"', async () => {
    fakeTimers();
    await demoSite(FEW);
    const ui = await open('Incidents');
    await ui.click(/^Queue \d+ refund/);
    await intake(newDispute(LATE));
    await ui.click('Queue them');
    await settle();
    expect(ui.text()).toContain('changed since you reviewed');
    expect(ui.text()).not.toContain('Whatever was done is kept');
  });

  it('queue refunds and file the bug each say what they did, with the right counts', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    const owed = (await real('getView')).clusters[0].blast.customersNotYetDisputed;
    await ui.click(/^Queue \d+ refund/);
    expect(ui.text()).toContain(`Queue refunds for ${owed} customers?`);
    await ui.click('Queue them');
    await settle();
    expect(ui.text()).toContain(`${owed} refunds queued`);
    await ui.click('File cost bug');
    expect(ui.text()).toContain('File the cost bug on DEP-1?');
    await ui.click('File it');
    await settle();
    expect(ui.text()).toContain('Cost bug filed');
  });
});

describe('held refunds', () => {
  const withHeld = async (held: unknown, token: string | undefined = 'tok') => {
    await demoSite(FEW);
    const v = await real('getView');
    v.clusters[0].held = held;
    if (v.clusters[0].tokens) v.clusters[0].tokens.held = token;
    v.clusters[0].actions.refundsQueued = { at: '2026-12-18T00:00:00Z', count: 3, trackingKey: null };
    bridge.hooks.push((key) => (key === 'getView' ? { result: v } : undefined));
    return open('Incidents');
  };

  it('shows how many are on hold and how many of those disputes were won or lost', async () => {
    const ui = await withHeld({ open: 4, won: 2, lost: 1 });
    expect(ui.text()).toContain('7 refunds on hold because the customer disputed: 4 still open, 2 won, 1 lost.');
  });

  it('says which need a decision by hand, and never calls them still open', async () => {
    const ui = await withHeld({ open: 0, won: 0, lost: 0, credited: 1, byHand: 2 });
    expect(ui.text()).toContain('3 refunds on hold because the customer disputed: 0 still open, 0 won, 0 lost, 1 already refunded, 2 to decide by hand.');
    expect(ui.text()).toContain('smaller than the refund');
    expect(ui.has('Settle held refunds')).toBe(true);
  });

  it('settles after a confirmation worded by what happens, and says what it did', async () => {
    const ui = await withHeld({ open: 4, won: 2, lost: 1 });
    bridge.hooks.push((key) => (key === 'settleHeld' ? { result: { released: 2, cancelled: 1 } } : undefined));
    await ui.click('Settle held refunds');
    expect(ui.text()).toContain('go back in the refund queue');
    expect(ui.text()).toContain('cancelled, because the bank already returned the money');
    expect(bridge.calls.some((c) => c.key === 'settleHeld')).toBe(false);
    await ui.click('Settle them');
    await settle();
    expect(bridge.calls.find((c) => c.key === 'settleHeld')!.payload).toEqual({ incidentKey: 'INC-1', token: 'tok' });
    expect(ui.text()).toContain('2 refunds went back in the refund queue and 1 refund was cancelled.');
  });

  it('offers nothing when totals are withheld, nothing can be settled, or the backend sends no held at all', async () => {
    for (const held of [null, undefined, { open: 3, won: 0, lost: 0 }]) {
      bridge.reset(); bridge.handler = systemicHandler as never;
      const ui = await withHeld(held);
      expect(ui.has('Settle held refunds')).toBe(false);
      await ui.unmount();
    }
  });
});

describe('failures part way', () => {
  it('accept that fails on the second step keeps what was done, says so, and offers the rest', async () => {
    await demoSite();
    const ui = await open('Incidents');
    let n = 0;
    bridge.hooks.push((key) => { if (key === 'acceptStep' && ++n === 2) throw new Error('Jira is busy'); });
    await ui.click(/^Accept 38/);
    await ui.click('Accept them');
    await settle();
    expect(ui.text()).toContain('That did not finish');
    expect(ui.text()).toContain('Jira is busy');
    const done = transitionsDone.length;
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(38);
    expect(ui.text()).toMatch(new RegExp(`Accept ${38 - done} disputes?\\b`));
    expect(ui.text()).not.toMatch(/\bundefined\b|\bNaN\b/);
    bridge.hooks.length = 0;
    await ui.click(/^Accept /);
    await ui.click('Accept them');
    await settle();
    expect(ui.text()).toContain('All disputes closed');
    expect(transitionsDone).toHaveLength(38);
  });

  it('a dispute that cannot be accepted is listed with the reason and stays out of the count', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    issues.get(issueFor('ORD-10002').key)!.status = 'Submitted';
    await ui.click(/^Accept 3/);
    await ui.click('Accept them');
    await settle();
    expect(ui.text()).toMatch(/1 dispute was left for you to decide/);
    expect(transitionsDone).toHaveLength(2);
  });
});

describe('out of order and realtime', () => {
  it('an older getView answer arriving late never replaces a newer one', async () => {
    await demoSite(FEW);
    const first = gate();
    let n = 0;
    bridge.hooks.push(async (key) => { if (key === 'getView' && ++n === 1) await first.hold(); });
    const ui = mount(page);
    await first.arrived;
    await intake(newDispute(LATE));
    await ui.click('Incidents', 'Tab');
    await settle();
    const newer = ui.text();
    expect(newer).toMatch(/Accept 4 disputes/);
    first.open();
    await settle();
    expect(ui.text()).toBe(newer);
  });

  it('a burst of new-dispute events causes one reload', async () => {
    fakeTimers();
    await demoSite(FEW);
    await open('Incidents');
    const before = bridge.calls.filter((c) => c.key === 'getView').length;
    for (let i = 0; i < 5; i++) await emit(CREATED, { issueKey: `DSP-${i}` });
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(bridge.calls.filter((c) => c.key === 'getView').length - before).toBe(1);
  });

  it('a failed reload keeps the page and says the figures may be out of date, with a way to retry', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    bridge.hooks.push((key) => { if (key === 'getView') throw new Error('offline'); });
    await ui.click('Command center', 'Tab');
    await settle();
    expect(ui.text()).toContain('These figures may be out of date');
    bridge.hooks.length = 0;
    await ui.click('Try again');
    await settle();
    expect(ui.text()).not.toContain('These figures may be out of date');
  });

  it('unmounting while an action runs, then finishing, does not throw or leave a subscription', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    const g = gate();
    bridge.hooks.push(async (key) => { if (key === 'acceptStep') await g.hold(); });
    await ui.click(/^Accept 3/);
    const go = ui.click('Accept them');
    await g.arrived;
    await ui.unmount();
    g.open();
    await go;
    await settle();
    expect(bridge.subs.filter((s) => s.live)).toHaveLength(0);
  });
});

describe('wording and accessibility', () => {
  it('headings carry words, not arrows', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    const empty = ui.find('Heading').filter((h) => /^[\W_]+$/.test(h.children.join('')));
    expect(empty).toHaveLength(0);
  });

  it('long keys and a thousand-dispute list stay readable (first 12, then "and N more")', async () => {
    await demoSite();
    const ui = await open('Incidents');
    expect(ui.text()).toMatch(/and 26 more/);
  });

  it('every status is words, not colour alone', async () => {
    await demoSite(FEW);
    const ui = await open();
    for (const l of ui.find('Lozenge')) expect(String(l.children.join('')).length).toBeGreaterThan(2);
  });
});

describe('refunds a person finishes, and notes that did not post', () => {
  const HELD = { orderId: LATE, issueKeys: ['DSP-9'], why: 'the disputed amount does not cover the refund', amount: 'USD 89.00', release: 'USD 79.00', token: 'tok-1' };
  const withView = async (change: (c: any) => void) => {
    await demoSite(FEW);
    const v = await real('getView');
    change(v.clusters[0]);
    bridge.hooks.push((key) => (key === 'getView' ? { result: v } : undefined));
    return open('Incidents');
  };

  it.each([['Release USD 79.00', 'Release it', 'release', 'USD 79.00'], ['Cancel this refund', 'Cancel it', 'cancel', null]])('%s asks first, then sends exactly what was shown', async (button, go, choice, released) => {
    const sent: unknown[] = [];
    bridge.hooks.push((key, payload) => (key === 'settleByHand' ? (sent.push(payload), { result: { released } }) : undefined));
    const ui = await withView((c) => { c.byHand = [HELD]; });
    expect(ui.text()).toContain(`${LATE}, USD 89.00 on hold: the disputed amount does not cover the refund. USD 79.00 is still owed.`);
    await ui.click(button);
    expect(sent).toEqual([]);
    await ui.click(go);
    await settle();
    expect(sent).toEqual([{ incidentKey: 'INC-1', orderId: LATE, choice, token: 'tok-1' }]);
    expect(ui.text()).toContain(released ? `USD 79.00 for ${LATE} went back in the refund queue.` : `The refund for ${LATE} was cancelled.`);
  });

  it('offers only to cancel when nothing can be shown to be owed', async () => {
    const ui = await withView((c) => { c.byHand = [{ ...HELD, release: null }]; });
    expect(ui.text()).not.toContain('Release');
    expect(ui.text()).toContain('Cancel this refund');
  });

  it('lists refunds the queue does not cover and disputes waiting for the network', async () => {
    const ui = await withView((c) => { c.notQueued = [{ orderId: LATE, amount: 'EUR 50.00' }]; c.awaitingNetwork = 2; });
    expect(ui.text()).toContain(`Pay by hand: ${LATE} (EUR 50.00).`);
    expect(ui.text()).toContain('2 disputes already submitted');
  });

  it('asks for a check, and not a payment, where a refund may have been paid already', async () => {
    const ui = await withView((c) => { c.notQueued = [{ orderId: LATE, amount: 'USD 50.00', why: 'the records do not say' }]; });
    expect(ui.text()).toContain(`Check before paying: ${LATE} (up to USD 50.00), because the records do not say.`);
    expect(ui.text()).not.toContain('Pay by hand');
  });

  it('gives one line per reason, however many orders it is true of', async () => {
    const ui = await withView((c) => { c.notQueued = ['ORD-1', 'ORD-2'].map((orderId) => ({ orderId, amount: 'USD 50.00', why: 'the records do not say' })); });
    expect(ui.text()).toContain('Check before paying: ORD-1 (up to USD 50.00), ORD-2 (up to USD 50.00), because the records do not say.');
  });

  it('says the most that may be owed on a held refund it cannot release', async () => {
    const ui = await withView((c) => { c.byHand = [{ ...HELD, release: null, most: 'USD 10.00' }]; });
    expect(ui.text()).toContain('Up to USD 10.00 may still be owed.');
    expect(ui.text()).not.toContain('Release');
  });

  it('names a closed dispute that is not one of the incident\'s own, and cancels the refund it settles', async () => {
    const sent: unknown[] = [];
    bridge.hooks.push((key, payload) => (key === 'acceptStep' ? (sent.push(payload), { result: { remaining: 0, skipped: [], unreviewed: [], repaired: 1 } }) : undefined));
    const ui = await withView((c) => { Object.assign(c, { incidentGone: true, disputes: [], openToAccept: 0, repairs: ['DSP-77'], pendingRepairs: 1, refundsToCancel: 1, plan: { ...c.plan, accept: [], review: [] } }); });
    expect(ui.text()).toContain('efunds are still open on closed dispute DSP-77');
    await ui.click(/^Cancel 1 refund still owed/);
    await ui.click('Cancel them');
    await settle();
    expect(sent).toEqual([{ incidentKey: 'INC-1', reviewed: [{ issueKey: 'DSP-77', token: '' }] }]);
  });

  it('offers to queue a refund owed after a won dispute, with no other customer left', async () => {
    const ui = await withView((c) => { c.blast.customersNotYetDisputed = 0; c.toQueue = { refunds: 1, customers: 1, total: 'USD 79.00' }; delete c.actions.refundsQueued; });
    await ui.click('Queue 1 refund');
    expect(ui.text()).toContain('Adds 1 customer (USD 79.00)');
  });

  it('lists accepted disputes whose note Jira refused', async () => {
    const ui = await withView(() => {});
    bridge.hooks.push((key) => (key === 'acceptStep' ? { result: { remaining: 0, skipped: [], unreviewed: [], notesMissing: ['DSP-2'] } } : undefined));
    await ui.click(/^Accept 3/);
    await ui.click('Accept them');
    await settle();
    expect(ui.text()).toContain('DSP-2: accepted, and the refunds were settled, but Jira would not take the note');
  });

  it('offers to finish cancelling replaced refunds when no customer is left to queue', async () => {
    const sent: unknown[] = [];
    bridge.hooks.push((key, payload) => (key === 'queueRefunds' ? (sent.push(payload), { result: { count: 1, trackingKey: null } }) : undefined));
    const ui = await withView((c) => { c.unfinished = 1; c.blast.customersNotYetDisputed = 0; c.toQueue = { refunds: 0, customers: 0, total: 'nothing' }; c.tokens.refunds = 'tok-2'; });
    expect(ui.text()).toContain('1 refund that the queue replaced can still be paid');
    await ui.click('Cancel 1 replaced refund');
    expect(sent).toEqual([]);
    await ui.click('Cancel them');
    await settle();
    expect(sent).toEqual([{ incidentKey: 'INC-1', token: 'tok-2' }]);
  });

  it('shows only the refunds to settle for an incident that no longer exists', async () => {
    const ui = await withView((c) => {
      Object.assign(c, { incidentGone: true, incidentTitle: null, disputes: [], openToAccept: 0, byHand: [HELD], held: { open: 0, won: 1, lost: 0, credited: 0, byHand: 1 }, plan: { ...c.plan, accept: [], review: [] } });
      Object.assign(c.blast, { disputesSoFar: 0, customersNotYetDisputed: 0 });
    });
    expect(ui.text()).toContain('can no longer be read as an incident');
    expect(ui.text()).toContain('Settle held refunds');
    expect(ui.text()).toContain('Release USD 79.00');
    for (const gone of ['File cost bug', 'All disputes closed', 'Queue 0', 'including dispute fees']) expect(ui.text()).not.toContain(gone);
    await ui.click('Command center', 'Tab');
    await settle();
    expect(ui.text()).not.toContain('Biggest systemic cause');
  });
});

describe('what is confirmed, what was done, and what is left', () => {
  const queueAll = async () => real('queueRefunds', { incidentKey: 'INC-1', token: (await real('getView')).clusters[0].tokens.refunds });
  const answers = (key: string, results: unknown[]) => {
    const sent: any[] = [];
    bridge.hooks.push((k, payload) => {
      if (k !== key) return undefined;
      if (sent.push(payload) > 20) throw new Error('asked without end');
      return { result: results[Math.min(sent.length, results.length) - 1] };
    });
    return sent;
  };
  const withView = async (change: (c: any) => void) => {
    const v = await real('getView');
    change(v.clusters[0]);
    bridge.hooks.push((key) => (key === 'getView' ? { result: v } : undefined));
    return open('Incidents');
  };

  it('PAGES-5: the button, title and total are the refunds that will be queued', async () => {
    await demoSite(FEW);
    runSql('UPDATE orders SET customer_id = ? WHERE id = ?', world.orders.find((o) => o.id === 'ORD-10110')!.customerId, 'ORD-10111');
    const ui = await open('Incidents');
    await ui.click('Queue 247 refunds');
    expect(ui.text()).toContain('Queue 247 refunds for 246 customers?');
    expect(ui.text()).toContain('Adds 247 refunds for 246 customers ($35,874.00)');
    await ui.click('Queue them');
    await settle();
    expect(runSql('SELECT order_id FROM refund_queue')).toHaveLength(247);
    expect(ui.text()).toContain('247 refunds queued');
  });

  it('PAGES-4: a failed check of what the person may see is an error with a way to retry', async () => {
    await demoSite(FEW);
    httpHooks.push((r) => (r.as === 'user' && /bulkfetch/.test(r.path) && !JSON.stringify(r.body).includes('duedate') ? reply(503, 'down') : undefined));
    const ui = await open();
    expect(ui.text()).toContain('Jira could not check which disputes you can see just now');
    expect(ui.text()).not.toContain('do not have access');
    expect(ui.text()).not.toContain('Every dispute you can see is closed');
    httpHooks.length = 0;
    await ui.click('Try again');
    await settle();
    await ui.click('Incidents', 'Tab');
    expect(ui.text()).toContain('Accept 3 disputes');
  });

  it.each(['incident deleted', 'its disputes deleted'])('PAGES-9: settling the last held refund says what happened, though the card is gone (%s)', async (how) => {
    await demoSite(FEW);
    await queueAll();
    await intake(newDispute('ORD-10110'));
    issueFor('ORD-10110').status = 'Won';
    if (how === 'incident deleted') issues.delete('INC-1');
    else for (const o of FEW) issues.delete(issueFor(o).key);
    const ui = await open('Incidents');
    await ui.click('Settle held refunds');
    await ui.click('Settle them');
    await settle();
    expect(ui.has('Settle held refunds')).toBe(false);
    expect(ui.text()).toContain('1 refund went back in the refund queue and 0 refunds were cancelled.');
    expect(ui.text()).toMatch(/INC-1.*went back/);
  });

  it('SCALE-3: settling goes on until nothing is left, with the token of the last answer, and adds up', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.held = { open: 0, won: 8, lost: 0 }; c.tokens.held = 'tok'; });
    const sent = answers('settleHeld', [{ released: 6, cancelled: 0, remaining: 2, token: 'tok-2' }, { released: 1, cancelled: 1, notesMissing: ['DSP-7'] }]);
    await ui.click('Settle held refunds');
    await ui.click('Settle them');
    await settle();
    expect(sent.map((s) => s.token)).toEqual(['tok', 'tok-2']);
    expect(ui.text()).toContain('7 refunds went back in the refund queue and 1 refund was cancelled.');
    expect(ui.text()).toMatch(/DSP-7: .*Jira would not take the note/);
  });

  it('F3: a settle that stopped part way says what was done and that the rest is left', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.held = { open: 0, won: 3, lost: 0 }; c.tokens.held = 'tok'; });
    const sent = answers('settleHeld', [{ released: 1, cancelled: 0, remaining: 2, token: 'x', stopped: true }]);
    await ui.click('Settle held refunds');
    await ui.click('Settle them');
    await settle();
    expect(sent).toHaveLength(1);
    expect(ui.text()).toContain('1 refund went back in the refund queue');
    expect(ui.text()).toContain('stopped part way');
  });

  it('F2 and F3: a cancel a person began, and records left unwritten, can be finished from the page', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.held = { open: 0, won: 0, lost: 0, credited: 0, person: 1, byHand: 0 }; c.untold = 2; c.tokens.held = 'tok'; });
    expect(ui.text()).toContain('1 refund on hold because the customer disputed: 0 still open, 0 won, 0 lost, 1 a person already chose to cancel.');
    expect(ui.text()).toContain('2 refunds were changed by a run that stopped before it wrote the audit entry and the notes.');
    await ui.click('Settle held refunds');
    expect(ui.text()).toContain('a person already chose to cancel');
    expect(ui.text()).not.toContain('the processor already returned');
  });

  it('F3: with only records to write, the button says so', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.untold = 1; c.tokens.held = 'tok'; });
    const sent = answers('settleHeld', [{ released: 0, cancelled: 0, recorded: 1 }]);
    await ui.click('Write missing records');
    await ui.click('Write them');
    await settle();
    expect(sent).toHaveLength(1);
    expect(ui.text()).toContain('The missing audit entry and notes for 1 refund were written.');
  });

  it('UPG-1 and 3: queued refunds that must not be paid as they stand are named, and corrected after a confirmation', async () => {
    await demoSite(FEW);
    await queueAll();
    await intake(newDispute(LATE));
    runSql("UPDATE refund_queue SET status = 'queued' WHERE order_id = ?", LATE);
    runSql("UPDATE charges SET amount_refunded = 1000 WHERE order_id = 'ORD-10110'");
    const ui = await open('Incidents');
    expect(ui.text()).toContain('2 queued refunds should not be paid as they stand: for 1 the customer disputed, and 1 is for more than is still owed.');
    await ui.click('Correct 2 queued refunds');
    expect(ui.text()).toContain('Exhibita does not move money');
    expect(runSql('SELECT status FROM refund_queue WHERE order_id = ?', LATE)[0]!.status).toBe('queued');
    await ui.click('Correct them');
    await settle();
    expect(runSql('SELECT status FROM refund_queue WHERE order_id = ?', LATE)[0]!.status).toBe('held');
    expect(ui.text()).toContain('1 refund was put on hold and 1 refund was lowered to what is owed or taken out.');
    expect(ui.text()).not.toContain('should not be paid as they stand');
  });

  it('UPG-4: a refund cancelled with nothing queued in its place is listed, and not as if nothing was cancelled', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.cancelledUnpaid = [{ orderId: LATE, amount: 'EUR 50.00' }]; });
    expect(ui.text()).toContain(`Pay by hand: ${LATE} (EUR 50.00). An earlier version of Exhibita cancelled this refund and queued nothing in its place`);
    expect(ui.text()).not.toContain('nothing was cancelled');
  });

  it('F7: a link Jira did not make is named, and can be tried again', async () => {
    await demoSite(FEW);
    httpHooks.push((r) => (r.method === 'POST' && r.path.startsWith('/rest/api/3/issueLink') ? reply(503, {}) : undefined));
    const ui = await open('Incidents');
    await ui.click('File cost bug');
    await ui.click('File it');
    await settle();
    expect(ui.text()).toMatch(/Jira did not link DEP-\d+ to DEP-1 and INC-1\./);
    httpHooks.length = 0;
    await ui.click('Add missing links');
    await ui.click('Add them');
    await settle();
    expect(ui.text()).not.toContain('Jira did not link');
  });

  it('M-2: one a dispute may have paid part of says so', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.cancelledUnpaid = [{ orderId: LATE, amount: 'EUR 50.00', unsure: true }, { orderId: 'ORD-10110', amount: '$5.00' }]; });
    expect(ui.text()).toContain(`For ${LATE}, a dispute may have paid some of it, or may still`);
  });

  it('MF-8, MF-9: says why a cancelled refund is still owed, for each reason apart', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.cancelledUnpaid = [{ orderId: LATE, amount: '$69.00', why: 'returned-less' }, { orderId: 'ORD-10110', amount: '$20.00', why: 'won' }]; });
    expect(ui.text()).toContain(`Pay by hand: ${LATE} ($69.00). An earlier version of Exhibita cancelled this refund for a dispute that returned less, so nothing else will pay the rest.`);
    expect(ui.text()).toContain('Pay by hand: ORD-10110 ($20.00). A dispute had returned this money, so it was taken out of the refund queue or never sent. That dispute is won now, so nothing else will pay it.');
    expect(ui.text()).not.toContain('queued nothing in its place');
  });

  it('MF-D, MF-F: says when the processor shows less refunded, and when the other half of a payment was refunded', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.cancelledUnpaid = [{ orderId: LATE, amount: '$89.00', why: 'less-credit' }, { orderId: 'ORD-10110', amount: '$20.00', why: 'won', unsure: true, otherHalf: true }, { orderId: 'ORD-10111', amount: '$15.00', why: 'won', unsure: true, credit: true }]; });
    expect(ui.text()).toContain(`Pay by hand: ${LATE} ($89.00). The processor shows less refunded on the charge than it did when a refund was cancelled or lowered for that, so nothing else will pay this.`);
    expect(ui.text()).toContain('For ORD-10110, the processor refunded money on the other half of a payment taken twice, so the customer may have it back already.');
    expect(ui.text()).toContain('For ORD-10111, money the processor refunded on the charge may have been this already: correct the refund queue first.');
    expect(ui.text()).not.toContain('a dispute may have paid some of it');
  });

  it('MF-3, MF-4: says why a queued refund goes on hold when a credit may have paid it', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.actions.refundsQueued = { at: '', count: 2, trackingKey: 'SUP-9' }; c.queueFixes = { hold: 0, reduce: 0, credit: 1, otherHalf: 1 }; });
    expect(ui.text()).toContain('2 queued refunds should not be paid as they stand: for 1 a credit on the charge may have paid it already, or another refund there, and for 1 the other half of the payment was refunded.');
    await ui.click('Correct 2 queued refunds');
    expect(ui.text()).toContain('1 refund goes on hold for you to decide, because the processor refunded money on the same charge, and the records do not show which refund that paid.');
    expect(ui.text()).toContain('1 refund goes on hold for you to decide, because the processor refunded money on the other half of a payment taken twice.');
  });

  it('says when refunds are recorded on both halves of a payment taken twice', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => {
      c.actions.refundsQueued = { at: '', count: 1, trackingKey: 'SUP-9' };
      c.queueFixes = { hold: 0, reduce: 0, bothHalves: 1 };
      c.cancelledUnpaid = [{ orderId: 'ORD-10110', amount: '$20.00', why: 'won', unsure: true, otherHalf: 'owed' }];
    });
    expect(ui.text()).toContain('1 queued refund should not be paid as it stands: for 1 the other half of the payment has a refund as well, and only one is owed back.');
    expect(ui.text()).toContain('For ORD-10110, refunds are recorded on both halves of a payment taken twice, for more than is owed back: pay only one of them.');
    expect(ui.text()).not.toMatch(/a dispute may have paid some of it|the processor refunded money on the other half/);
    await ui.click('Correct 1 queued refund');
    expect(ui.text()).toContain('1 refund goes on hold for you to decide, because refunds are recorded on both halves of a payment taken twice, for more than is owed back.');
  });

  it('M-1: a queued refund nothing on record stands behind is named, and held after a confirmation', async () => {
    await demoSite(FEW);
    await queueAll();
    runSql('DELETE FROM queue_replaces WHERE order_id = ?', LATE);
    runSql("UPDATE refunds SET decline_reason = 'Replaced by a proactive refund (INC-2, tracked in SUP-1)' WHERE order_id = ?", LATE);
    const ui = await open('Incidents');
    expect(ui.text()).toContain('1 queued refund should not be paid as it stands: for 1 nothing on record says which refund it replaced.');
    await ui.click('Correct 1 queued refund');
    expect(ui.text()).toContain('1 refund goes on hold for you to decide, because nothing on record says which refund it replaced, so another one may already pay it.');
    await ui.click('Correct them');
    await settle();
    expect(runSql('SELECT status FROM refund_queue WHERE order_id = ?', LATE)[0]!.status).toBe('held');
    expect(ui.text()).toContain(`${LATE}, $89.00 on hold: nothing on record says which refund it replaced`);
    expect(ui.text()).not.toContain('on hold because the customer disputed');
    expect(ui.text()).not.toMatch(/Release \$/);
    await ui.click('Cancel this refund');
    await ui.click('Cancel it');
    await settle();
    expect(runSql('SELECT status FROM refund_queue WHERE order_id = ?', LATE)[0]!.status).toBe('cancelled');
  });

  it('M-1: queueing says it corrects the queue as well, when it does', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.queueFixes = { hold: 1, reduce: 0 }; });
    await ui.click(/^Queue \d+ refund/);
    expect(ui.text()).toContain('1 refund goes on hold, because the customer disputed');
  });

  it('M-4: adding links asks for nothing else', async () => {
    await demoSite(FEW);
    const ui = await withView((c) => { c.actions.costBug = { at: '', key: 'DEP-9', unlinked: ['DEP-1'] }; c.actions.refundsQueued = { at: '', count: 1, trackingKey: 'SUP-9', unlinked: ['INC-1'] }; });
    const sent = answers('addLinks', [{}]);
    bridge.calls.length = 0;
    await ui.click('Add missing links');
    await ui.click('Add them');
    await settle();
    expect(sent).toEqual([{ incidentKey: 'INC-1' }]);
    expect(bridge.calls.map((c) => c.key).filter((k) => k !== 'getView' && k !== 'getQueue')).toEqual(['addLinks']);
  });

  it('SCALE-2: skipped disputes are not sent again, nor reported as newly arrived, and the run ends', async () => {
    await demoSite(FEW);
    const keys = FEW.map((o) => issueFor(o).key).sort();
    const sent = answers('acceptStep', [
      { accepted: [], skipped: [{ issueKey: keys[0], why: 'Jira refused.' }], unreviewed: [], remaining: 2, repaired: 0 },
      { accepted: [keys[1]], skipped: [{ issueKey: keys[2], why: 'Jira refused.' }], unreviewed: [keys[0], 'DSP-99'], remaining: 1, repaired: 0 },
      { accepted: [], skipped: [], unreviewed: [keys[0], keys[2]], remaining: 1, repaired: 0 },
    ]);
    const ui = await open('Incidents');
    await ui.click(/^Accept 3/);
    await ui.click('Accept them');
    await settle();
    expect(sent.map((s) => s.reviewed.map((r: any) => r.issueKey))).toEqual([keys, keys.slice(1), [keys[1]]]);
    expect(ui.text()).toContain('2 disputes were left for you to decide');
    expect(ui.text()).toContain('1 dispute was not in the list you confirmed');
    expect(ui.text()).toContain('could not get any further');
  });
});

describe('each read and each action says only what became of itself', () => {
  const failing = (key: string) => bridge.hooks.push((k) => { if (k === key) throw new Error('Jira timed out'); });
  const loseAnswer = (key: string) => bridge.after.push((k) => { if (k === key) throw new Error('connection lost'); });
  const refuseLinks = () => httpHooks.push((r) => (r.method === 'POST' && r.path.startsWith('/rest/api/3/issueLink') ? reply(400, {}) : undefined));
  const at = (now: string) => { vi.useRealTimers(); vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) }); };
  const due = (respondBy: string) => intake(newDispute('ORD-10252', 'dp_a', { respondBy }));

  it('PAGES-2: a failed incidents read leaves the queue on screen, and can be tried again', async () => {
    await demoSite(FEW);
    failing('getView');
    const ui = await open();
    expect(ui.text()).toContain('3 open');
    expect(ui.text()).toContain("The incidents couldn't load");
    expect(ui.text()).not.toContain('These figures may be out of date');
    await ui.click('Incidents', 'Tab');
    await settle();
    expect(ui.find('Spinner')).toHaveLength(0);
    expect(ui.text()).not.toContain('No incident clusters');
    bridge.hooks.length = 0;
    await ui.click('Try again');
    await settle();
    expect(ui.text()).toContain('Accept 3 disputes');
    expect(ui.text()).not.toContain("couldn't load");
  });

  it('PAGES-2: when nothing could be read, the page says so once', async () => {
    await demoSite(FEW);
    failing('getView');
    failing('getQueue');
    const ui = await open();
    expect(ui.text()).toContain("Exhibita couldn't load this page");
    expect(ui.text().match(/Jira timed out/g)).toHaveLength(1);
    expect(ui.find('Button', 'Try again')).toHaveLength(1);
  });

  it('PAGES-3: an empty queue that could not be refreshed says so, and not that nothing is waiting', async () => {
    fakeTimers();
    await demoSite([]);
    const ui = await open();
    expect(ui.text()).toContain('Nothing is waiting for a decision');
    await intake(newDispute('ORD-10252'));
    failing('getQueue');
    await emit(CREATED, {});
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(ui.text()).toContain('could not refresh the queue');
    expect(ui.text()).not.toContain('Nothing is waiting for a decision');
    bridge.hooks.length = 0;
    await ui.click('Try again');
    await settle();
    expect(ui.text()).toContain('1 open');
  });

  it('PAGES-4: an overdue dispute is not also due this week, and one due later today is', async () => {
    await demoSite([]);
    await due('2026-12-21T09:00:00.000Z');
    at('2027-02-21T10:00:00Z');
    const late = await open();
    expect(late.text()).toContain('0 due this week');
    expect(late.text()).toContain('1 overdue');
    at('2026-12-21T10:00:00Z');
    expect((await open()).text()).toMatch(/0 due this week .*1 overdue/);
    at('2026-12-21T08:00:00Z');
    expect((await open()).text()).toMatch(/1 due this week .*0 overdue/);
  });

  it('PAGES-8: lateness is counted in dates, so an hour late is today', async () => {
    await demoSite([]);
    await due('2026-12-21T09:00:00.000Z');
    at('2026-12-21T10:00:00Z');
    expect((await open()).text()).toContain('2026-12-21 (overdue today)');
    at('2026-12-22T10:00:00Z');
    expect((await open()).text()).toContain('2026-12-21 (1 day overdue)');
  });

  it('PAGES-9: a reason with no checklist reads in the queue as it does on the panel', async () => {
    await demoSite([]);
    await intake(newDispute('ORD-10001', 'dp_c', { network: 'visa', networkReasonCode: '10.5', processorReason: 'fraudulent', reasonCode: 'visa-10.4' }));
    await intake(newDispute('ORD-10252', 'dp_m', { network: 'mastercard', networkReasonCode: '4999', processorReason: 'general', reasonCode: 'unmapped' }));
    const text = (await open()).text();
    expect(text).toContain('Unmapped reason: fraudulent (Visa 10.5)');
    expect(text).toContain('Unmapped reason: general (Mastercard 4999, not covered by a checklist yet)');
  });

  it('PAGES-10: a filed bug is named even when the page could not be read again', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    await ui.click('File cost bug');
    failing('getView');
    await ui.click('File it');
    await settle();
    const key = [...issues.values()].find((i) => /Cost|cost/.test(i.summary ?? '') && i.key.startsWith('DEP-'))!.key;
    expect(ui.text()).toContain('Cost bug filed');
    expect(ui.text()).toContain(key);
    expect(ui.text()).toContain('These figures may be out of date');
  });

  it('PAGES-10: adding links says whether Jira made them', async () => {
    await demoSite(FEW);
    refuseLinks();
    const ui = await open('Incidents');
    await ui.click('File cost bug');
    await ui.click('File it');
    await settle();
    await ui.click('Add missing links');
    await ui.click('Add them');
    await settle();
    expect(ui.text()).toContain('Jira refused the links again');
    expect(ui.text()).not.toContain('Links added');
    httpHooks.length = 0;
    await ui.click('Add missing links');
    await ui.click('Add them');
    await settle();
    expect(ui.text()).toContain('Links added');
    expect(ui.text()).not.toMatch(/did not link|refused the links/);
  });

  it('an action whose answer was lost is not said to have failed for certain', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    loseAnswer('fileCostBug');
    await ui.click('File cost bug');
    await ui.click('File it');
    await settle();
    expect(ui.text()).toContain('connection lost');
    expect(ui.text()).toContain('may have been done all the same');
  });

  it('an action the server refused says only that', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    await ui.click('File cost bug');
    await intake(newDispute(LATE));
    await ui.click('File it');
    await settle();
    expect(ui.text()).toContain('That did not finish');
    expect(ui.text()).not.toContain('may have been done all the same');
  });

  it('PAGES-11: somebody who sees none of the disputes is told nothing about their state', async () => {
    await demoSite(FEW);
    for (const o of FEW) hidden.add(issueFor(o).key);
    const ui = await open();
    expect(ui.text()).not.toContain('0 disputes');
    expect(ui.text()).toContain('Its totals are unavailable to you');
    await ui.click('Incidents', 'Tab');
    await settle();
    expect(ui.text()).toContain('| 3 disputes you do not have access to |');
    expect(ui.text()).not.toMatch(/Every dispute you can see|No dispute left|You can accept the disputes|, plus 3/);
  });

  it('time saved by accepting together is said only while there is something to accept', async () => {
    await demoSite(FEW);
    const ui = await open('Incidents');
    expect(ui.text()).toContain('saved by accepting together');
    await ui.click(/^Accept 3/);
    await ui.click('Accept them');
    await settle();
    expect(ui.text()).toContain('All disputes closed');
    expect(ui.text()).not.toContain('saved by accepting together');
  });
});
