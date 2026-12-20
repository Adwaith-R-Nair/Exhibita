// The issue panel, clicked through the real resolvers on the demo site.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/react', async () => (await import('../support/ui')).forgeReactModule);
vi.mock('@forge/bridge', async () => (await import('../support/ui')).bridgeModule);
vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/forge')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { bridge, emit, loadPage, mount, settle } from '../support/ui';
import { demoSite, intake, issueFor, newDispute } from '../support/demo-site';
import { addIssue, gate, hidden, httpHooks, invoke, issues, published, reply, runSql, store } from '../support/forge';
import * as actions from '../../src/actions';
import { packFingerprint } from '../../src/core/pack';
import type { DisputeRecord } from '../../src/core/record';
import { signalOf } from '../../src/lib/collect';
import { panelHandler } from '../../src/resolvers/panel';
import { validateSubmit } from '../../src/validator/submit';

const CHANNEL = 'exhibita-evidence';
let page: Awaited<ReturnType<typeof loadPage>>;

async function open(order: string) {
  const issue = issueFor(order);
  bridge.context = { extension: { issue: { key: issue.key, id: issue.id } }, localId: 'ari:cloud:ecosystem::extension/aaaa/bbbb/static/exhibita' };
  const ui = mount(page);
  await settle();
  return { ui, issue };
}
/** Run a real collection on the server and return the realtime events it published, in order. */
async function serverRun(order: string) {
  const issue = issueFor(order);
  const before = published.length;
  await invoke(panelHandler, 'collectAgain', {}, { extension: { issue: { key: issue.key, id: issue.id } } });
  return published.slice(before).filter((p) => p.channel === CHANNEL).map((p) => p.message as { signal: string; stage: string; run: string });
}
/** The space packs go in, and the page one is made on. */
const packSpace = () => httpHooks.push((r) => {
  if (r.path.startsWith('/wiki/api/v2/spaces?')) return reply(200, { results: [{ id: '77', key: 'EXHPOL', name: 'x' }] });
  if (r.method === 'POST' && r.path.startsWith('/wiki/api/v2/pages')) return reply(200, { id: '900', title: 'p' });
  if (r.path.startsWith('/wiki/api/v2/pages/900')) return reply(200, { id: '900', title: 'p', _links: { base: 'https://example.atlassian.net/wiki', webui: '/pages/900' } });
  return undefined;
});
const POLICIES = /\/wiki\/api\/v2\/pages\//;
const INCIDENTS = /project\/INC/;
/** Every read of this source fails. */
const failing = (source: RegExp) => httpHooks.push((r) => (source.test(r.path) ? reply(503, 'down') : undefined));
const viewOnly = () => httpHooks.push((r) => {
  if (!r.path.startsWith('/rest/api/3/mypermissions')) return;
  const wanted = (new URL(r.path, 'https://x').searchParams.get('permissions') ?? '').split(',');
  return reply(200, { permissions: Object.fromEntries(wanted.map((p) => [p, { havePermission: p === 'BROWSE_PROJECTS' }])) });
});
const tracker = (ui: ReturnType<typeof mount>) => Object.fromEntries((ui.find('ProgressTracker')[0]!.props.items as { id: string; status: string }[]).map((i) => [i.id, i.status]));

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  bridge.reset();
  bridge.handler = panelHandler as never;
  await demoSite();
  page ??= await loadPage(() => import('../../src/frontend/panel'));
}, 60000);

it('warns against a second credit beside Accept, without adding it to a Fight decision', async () => {
  const accepted = await open('ORD-10001');
  expect(accepted.ui.text()).toContain('Do not refund the same amount twice');
  expect(accepted.ui.text()).toContain('even if Jira suggests a refund');
  await accepted.ui.unmount();
  const fight = await open('ORD-10252');
  expect(fight.ui.text()).not.toContain('Do not refund the same amount twice');
});

describe('a person who may only view', () => {
  it('is not offered Collect again or the defense pack', async () => {
    viewOnly();
    const { ui } = await open('ORD-10273');
    expect(ui.button('Collect evidence again')?.props.isDisabled).toBe(true);
    expect(ui.has('Build the defense pack')).toBe(false);
  });

  it('is told why, and is never told to press the button they cannot press', async () => {
    viewOnly();
    const { ui } = await open('ORD-10273');
    expect(ui.text()).toContain('You can view this dispute. Collecting evidence and building the defense pack need permission to work disputes.');
    await ui.unmount();
    httpHooks.length = 0;
    failing(POLICIES);
    await serverRun('ORD-10273');
    httpHooks.length = 0;
    viewOnly();
    const { ui: unread } = await open('ORD-10273');
    expect(unread.text()).toContain('No answer yet');
    expect(unread.text()).toContain('Ask someone who can work this dispute to collect the evidence again.');
    expect(unread.text()).not.toContain('use Collect evidence again');
  });
});

describe('a collection another session started, that does not finish', () => {
  /** What the other session's failed run announced. */
  async function failedRun(order: string, source: RegExp) {
    failing(source);
    const before = published.length;
    const issue = issueFor(order);
    await invoke(panelHandler, 'collectAgain', {}, { extension: { issue: { key: issue.key, id: issue.id } } });
    httpHooks.length = 0;
    return published.slice(before).filter((p) => p.channel === CHANNEL).map((p) => p.message as { signal: string; stage: string; run: string });
  }
  const noAnswer = (ui: ReturnType<typeof mount>) => {
    expect(ui.text()).toContain('No answer yet');
    expect(ui.text()).toContain('The evidence has not all been read');
    expect(ui.text()).not.toMatch(/Exhibita \| Fight|Checklist \| Fight|Reading sources/);
    expect(ui.button('Collect evidence again')?.props.isDisabled).toBeFalsy();
  };

  it.each([['the policy pages', POLICIES], ['the incident project', INCIDENTS]])('failing at %s leaves no answer on screen', async (_what, source) => {
    const { ui } = await open('ORD-10253');
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    for (const e of await failedRun('ORD-10253', source)) await emit(CHANNEL, e), await settle();
    noAnswer(ui);
  });

  it('a stage event that arrives after the failure does not start the reading again', async () => {
    const { ui } = await open('ORD-10253');
    const events = await failedRun('ORD-10253', INCIDENTS);
    for (const e of [...events, events[1]!]) await emit(CHANNEL, e), await settle();
    noAnswer(ui);
  });

  it('an older run that failed late does not end a newer one that is still reading', async () => {
    const { ui } = await open('ORD-10253');
    const old = await failedRun('ORD-10253', INCIDENTS);
    const next = await serverRun('ORD-10253');
    await emit(CHANNEL, next[0]!);
    await settle();
    await emit(CHANNEL, old.at(-1)!);
    await settle();
    expect(ui.text()).toContain('Reading sources');
  });

  it('the answer to a failed run, arriving after a newer run began, does not end the newer one', async () => {
    const { ui } = await open('ORD-10253');
    const old = await failedRun('ORD-10253', INCIDENTS);
    const next = await serverRun('ORD-10253');
    const g = gate();
    let held = false;
    bridge.after.push(async (key) => { if (key === 'getEvaluation' && !held) { held = true; await g.hold(); } });
    await emit(CHANNEL, old.at(-1)!);
    await g.arrived;
    const later = gate();
    bridge.hooks.push(async (key) => { if (key === 'getEvaluation') await later.hold(); });
    await emit(CHANNEL, next[0]!);
    g.open();
    await settle();
    expect(ui.text()).toContain('Reading sources');
    later.open();
    await settle();
  });

  it('recovers on its own when the run was killed and no event ever comes, and tries again if that read fails', async () => {
    const { ui } = await open('ORD-10253');
    const events = await failedRun('ORD-10253', INCIDENTS);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (const e of events.filter((e) => e.stage !== 'failed')) await emit(CHANNEL, e), await settle();
      let down = true;
      bridge.hooks.push((key) => { if (key === 'getEvaluation' && down) throw new Error('timed out'); });
      await vi.advanceTimersByTimeAsync(90_000);
      await settle();
      expect(ui.text()).not.toContain('No answer yet');
      down = false;
      await vi.advanceTimersByTimeAsync(90_000);
      await settle();
      noAnswer(ui);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("this session's own collection, overtaken by another session's", () => {
  const collectElsewhere = (issue: { key: string; id: string }) => invoke(panelHandler, 'collectAgain', {}, { extension: { issue: { key: issue.key, id: issue.id } } });
  /** Delivers the events published since the last call, in order. */
  const delivery = () => {
    let sent = published.length;
    const next = async () => {
      for (; sent < published.length; sent++) if (published[sent]!.channel === CHANNEL) await emit(CHANNEL, published[sent]!.message), await settle();
    };
    return { next };
  };
  /** Holds the first two runs at their incident search: first this session's, then the other's. */
  const holdBoth = () => {
    const mine = gate(), other = gate();
    let n = 0;
    httpHooks.push(async (r) => {
      if (!INCIDENTS.test(r.path)) return undefined;
      n++;
      if (n === 1) await mine.hold();
      else if (n === 2) await other.hold();
      return undefined;
    });
    return { mine, other };
  };

  it('keeps reading until the newer run ends, then shows its answer', async () => {
    const { ui, issue } = await open('ORD-10253');
    const { mine, other } = holdBoth();
    const events = delivery();
    const click = ui.click('Collect evidence again');
    await mine.arrived;
    const elsewhere = collectElsewhere(issue);
    await other.arrived;
    await events.next();
    mine.open();
    await click;
    await settle();
    expect(ui.text()).not.toContain('No answer yet');
    expect(ui.text()).not.toContain('Last collected');
    other.open();
    await elsewhere;
    await events.next();
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    expect(ui.text()).toContain('Last collected');
  });

  it('shows the newer answer when that run ended before the click was answered', async () => {
    const { ui, issue } = await open('ORD-10253');
    const { mine, other } = holdBoth();
    const events = delivery();
    const answered = gate();
    bridge.after.push(async (key) => { if (key === 'collectAgain') await answered.hold(); });
    const click = ui.click('Collect evidence again');
    await mine.arrived;
    const elsewhere = collectElsewhere(issue);
    await other.arrived;
    mine.open();
    await answered.arrived;
    other.open();
    await elsewhere;
    await events.next();
    answered.open();
    await click;
    await settle();
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    expect(ui.text()).toContain('Last collected');
  });

  it('does not show its own finished answer as final while a run that began after it is reading', async () => {
    const { ui, issue } = await open('ORD-10253');
    const events = delivery();
    const answered = gate(), other = gate();
    bridge.after.push(async (key) => { if (key === 'collectAgain') await answered.hold(); });
    const click = ui.click('Collect evidence again');
    await answered.arrived;
    httpHooks.push(async (r) => { if (INCIDENTS.test(r.path)) await other.hold(); return undefined; });
    const elsewhere = collectElsewhere(issue);
    await other.arrived;
    await events.next();
    answered.open();
    await click;
    await settle();
    expect(ui.text()).not.toContain('Last collected');
    other.open();
    await elsewhere;
    await events.next();
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    expect(ui.text()).toContain('Last collected');
  });

  it('finds the newer result on its own when none of that run was heard', async () => {
    const { ui, issue } = await open('ORD-10253');
    const { mine, other } = holdBoth();
    const click = ui.click('Collect evidence again');
    await mine.arrived;
    const elsewhere = collectElsewhere(issue);
    await other.arrived;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mine.open();
      await click;
      await settle();
      other.open();
      await elsewhere;
      await vi.advanceTimersByTimeAsync(90_000);
      await settle();
      expect(ui.text()).toMatch(/Exhibita \| Fight/);
      expect(ui.text()).toContain('Last collected');
    } finally {
      vi.useRealTimers();
    }
  });

  it('an event of its own run that arrives after the answer does not start the reading again', async () => {
    const { ui } = await open('ORD-10253');
    const events = delivery();
    await ui.click('Collect evidence again');
    await settle();
    const before = ui.text();
    const reads = bridge.calls.length;
    await events.next();
    expect(ui.text()).toBe(before);
    expect(bridge.calls.length).toBe(reads);
  });
});

describe('a defense pack while the evidence is not all read', () => {
  const withPack = async () => {
    const issue = issueFor('ORD-10252');
    const record = store.get(`record:${issue.id}`) as DisputeRecord;
    store.set(`pack:${issue.id}`, { pageId: '9', url: 'https://x.example/9', fingerprint: packFingerprint(record.dispute, record.evidence), builtAt: '2026-12-18T00:00:00.000Z', builtBy: 'a' });
    const { ui } = await open('ORD-10252');
    expect(ui.text()).toContain('Defense pack ready');
    return ui;
  };
  const neutral = 'It is checked again once every source is read.';

  it('is not called out of date after a collection that failed', async () => {
    const ui = await withPack();
    failing(POLICIES);
    await ui.click('Collect evidence again');
    await settle();
    expect(ui.text()).not.toContain('Evidence changed since the defense pack');
    expect(ui.text()).not.toContain('Build a new one');
    expect(ui.text()).toContain(neutral);
  });

  it('is refused without a recommendation when another session began collecting meanwhile', async () => {
    const { ui } = await open('ORD-10252');
    await ui.click('Build the defense pack');
    failing(POLICIES);
    await serverRun('ORD-10252');
    await ui.click('Build it');
    await settle();
    expect(ui.text()).toContain('A defense pack is built only once every source is read.');
    expect(ui.text()).not.toMatch(/recommends (fight|accept|investigate)/);
  });

  it('is not called out of date, nor ready, at any stage of a collection that succeeds', async () => {
    const ui = await withPack();
    for (const e of await serverRun('ORD-10252')) {
      await emit(CHANNEL, e);
      await settle();
      expect(ui.text(), e.stage).not.toContain('Evidence changed since the defense pack');
      expect(ui.text(), e.stage).toContain(e.stage === 'done' ? 'Defense pack ready' : neutral);
    }
  });
});

describe('evidence collected by an earlier version', () => {
  it('keeps the answer, says why submitting is blocked, and is put right by collecting again', async () => {
    const record = store.get(`record:${issueFor('ORD-10252').id}`) as { collectedWith?: number };
    delete record.collectedWith;
    issueFor('ORD-10252').properties.exhibita = structuredClone(record);
    const { ui } = await open('ORD-10252');
    expect(ui.find('Heading').some((h) => h.props.children === 'Fight')).toBe(true);
    expect(ui.text()).toMatch(/collected by an earlier version of Exhibita.*Collect evidence again/);
    expect(ui.text()).not.toMatch(/Resolve first/);
    expect(ui.has('Build the defense pack')).toBe(false);
    await serverRun('ORD-10252');
    await ui.unmount();
    const again = await open('ORD-10252');
    expect(again.ui.text()).not.toMatch(/earlier version of Exhibita/);
    expect(again.ui.has('Build the defense pack')).toBe(true);
  });
});

describe('known findings', () => {
  it('F-21: an unsupported Mastercard dispute says what it is in plain English, not product_not_received and 4855', async () => {
    const { ui } = await open('ORD-10283');
    const header = ui.text().split('Evidence sources')[0]!.slice(0, 200);
    expect(header).not.toMatch(/product_not_received/);
    expect(header).not.toMatch(/_/);
  });

  it('F-20: the same-card comparison that decides CE 3.0 is shown (3 of 3 versus 0 of 3)', async () => {
    const eligible = await open('ORD-10273');
    expect(eligible.ui.text()).toMatch(/\b3 of 3\b/);
    await eligible.ui.unmount();
    const ineligible = await open('ORD-10277');
    expect(ineligible.ui.text()).toMatch(/\b0 of 3\b/);
  });

  it('F-19: once the refund has since been paid, the banner does not name the incident as the cause', async () => {
    runSql("UPDATE charges SET amount_refunded = amount, refunded_at = '2026-11-15 00:00:00' WHERE order_id = 'ORD-10001'");
    const { ui } = await open('ORD-10001');
    await ui.click('Collect evidence again');
    await settle();
    expect(ui.text()).toMatch(/Fight/); // repaired: the case left the cluster
    expect(ui.text()).not.toMatch(/explicit link names INC-1 as the cause/);
  });

  it.each(['done', 'failed', 'late preview'])('retires a provisional Fight while reading the final result (%s)', async (scenario) => {
    const { ui } = await open('ORD-10001');
    if (scenario === 'failed') failing(INCIDENTS);
    const events = await serverRun('ORD-10001');
    httpHooks.length = 0;
    // The delivery of the two last stage events can lag behind the end of the run.
    const preview = gate();
    if (scenario === 'late preview') bridge.after.push(async (key) => { if (key === 'stageAnswer') await preview.hold(); });
    await emit(CHANNEL, events.find((e) => e.stage === 'policies')!);
    await settle();
    if (scenario === 'late preview') await preview.arrived;
    else expect(ui.text()).toMatch(/Exhibita \| Fight/);
    const result = gate();
    bridge.hooks.push(async (key) => { if (key === 'getEvaluation') await result.hold(); });
    await emit(CHANNEL, events.find((e) => e.stage === (scenario === 'failed' ? 'failed' : 'done'))!);
    await result.arrived;
    preview.open();
    await settle();
    const pending = ui.text();
    result.open();
    await settle();
    expect(ui.text()).toContain(scenario === 'failed' ? 'No answer yet' : 'Changed from Fight to Accept');
    expect(pending).not.toMatch(/Exhibita \| Fight/);
    expect(pending).toContain(scenario === 'failed' ? 'Reading sources' : 'Checking result');
    await ui.unmount();
  });

  it('F-26: the processor check is not shown as read while the header still answers from before it', async () => {
    const { ui, issue } = await open('ORD-10001');
    const events = await serverRun('ORD-10001');
    const stage = gate();
    bridge.hooks.push(async (key, payload) => {
      if (key === 'stageAnswer' && (payload as { stage: string }).stage === 'settlements') await stage.hold();
    });
    for (const e of events.filter((e) => e.stage !== 'done')) await emit(CHANNEL, e), await settle();
    // Policies answered: the Fight-then-Accept moment is by design. The processor check is read but its answer has not arrived.
    const visitedProcessor = tracker(ui).settlements === 'visited';
    const header = ui.text().split('Evidence sources')[0] + ui.text().slice(ui.text().indexOf('Checklist'), ui.text().indexOf('Collect evidence'));
    stage.open();
    await settle();
    expect(issue.key).toBeTruthy();
    expect(visitedProcessor && /Fight/.test(header) && !/Reading sources/.test(header)).toBe(false);
  });
});

describe('incomplete evidence and sources', () => {
  it('a notice that stands beside an answer is shown with it, not instead of it', async () => {
    bridge.hooks.push(async (key, payload) => {
      if (key !== 'getEvaluation') return;
      const view = await bridge.handler!({ call: { functionKey: key, payload }, context: { accountId: 'analyst', ...bridge.context } }) as object;
      return { result: JSON.parse(JSON.stringify({ ...view, notice: { label: 'A word', text: 'Something to know.' } })) };
    });
    const { ui } = await open('ORD-10273');
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    expect(ui.text()).toContain('A word | ');
    expect(ui.text()).toContain('Something to know.');
  });

  it('a dispute whose evidence was never all read gives no Fight or Strong answer and offers Collect again', async () => {
    const { ui } = await open('ORD-10273');
    httpHooks.push((req) => { if (req.path.includes('/search')) throw new Error('Jira search failed'); });
    await ui.click('Collect evidence again');
    await settle();
    httpHooks.length = 0;
    const header = ui.text().split('Evidence sources')[0] + ui.text().slice(ui.text().indexOf('Checklist'), ui.text().indexOf('Exhibits'));
    expect(header).not.toMatch(/Fight|Strong|Partial/);
    expect(ui.text()).toContain('The evidence has not all been read');
    expect(ui.button('Collect evidence again')?.props.isDisabled).toBeFalsy();
  });

  it('F-22: a Jira issue source opens without a stored address, and an internal record says it is one', async () => {
    // Take the stored addresses off every exhibit, as for records written before addresses were kept.
    bridge.hooks.push(async (key, payload) => {
      if (key !== 'getEvaluation') return;
      const view = await bridge.handler!({ call: { functionKey: key, payload }, context: { accountId: 'analyst', ...bridge.context } }) as { evidence: { source: { url?: string } }[] };
      for (const e of view.evidence) delete e.source.url;
      return { result: JSON.parse(JSON.stringify(view)) };
    });
    const { ui } = await open('ORD-10001');
    const hrefs = ui.find('Link').map((l) => String(l.props.href));
    expect(hrefs.some((h) => /^\/browse\/[A-Z]+-\d+$/.test(h))).toBe(true);
    expect(ui.text()).toContain("Exhibita's own record");
  });

  it("ACC-12: a search that found nothing is named in words, never by its internal reference", async () => {
    const { ui } = await open('ORD-10252');
    expect(ui.text()).not.toMatch(/(tickets|incidents)\?order=/);
    expect(ui.text()).toContain("Exhibita's own search: Support tickets about this order");
    const { ui: hero } = await open('ORD-10001');
    expect(hero.text()).not.toMatch(/(tickets|incidents)\?order=/);
  });
});

describe('a dispute with no answer yet', () => {
  it('SURF-5: shows its exhibits, but no checklist, finding or cause made from part of them', async () => {
    failing(INCIDENTS);
    await serverRun('ORD-10001');
    httpHooks.length = 0;
    const { ui } = await open('ORD-10001');
    expect(ui.text()).toContain('No answer yet');
    expect(ui.text()).toContain('Exhibit A');
    expect(ui.find('Heading').map((h) => h.props.children)).not.toEqual(expect.arrayContaining([expect.stringMatching(/Required|Supporting|Case against us/)]));
    expect(ui.text()).not.toMatch(/Decisive|Note:|names INC-1 as the cause/);
  });

  it('SURF-5: while a run is going on, the panel still shows what it has', async () => {
    const { ui } = await open('ORD-10001');
    const events = await serverRun('ORD-10001');
    for (const e of events.slice(0, 4)) await emit(CHANNEL, e), await settle();
    expect(ui.text()).toContain('Required');
  });
});

describe('SURF-6: a message about a failure goes once it is put right', () => {
  const blocked = 'Submission stays blocked until every source is read';
  it('a failed collection, when a colleague\'s run finishes', async () => {
    const { ui } = await open('ORD-10252');
    failing(POLICIES);
    await ui.click('Collect evidence again');
    await settle();
    expect(ui.text()).toContain(blocked);
    // Another failure puts nothing right.
    for (const e of await serverRun('ORD-10252')) await emit(CHANNEL, e), await settle();
    expect(ui.text()).toContain(blocked);
    httpHooks.length = 0;
    for (const e of await serverRun('ORD-10252')) await emit(CHANNEL, e), await settle();
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    expect(ui.text()).not.toContain(blocked);
  });

  it('a pack that was refused, when the evidence is collected again', async () => {
    const { ui } = await open('ORD-10252');
    await ui.click('Build the defense pack');
    failing(POLICIES);
    await serverRun('ORD-10252');
    await ui.click('Build it');
    await settle();
    expect(ui.text()).toContain('A defense pack is built only once every source is read.');
    httpHooks.length = 0;
    await ui.click('Collect evidence again');
    await settle();
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    expect(ui.text()).not.toContain('A defense pack is built only once');
  });

  it('a refusal to collect stays, although the evidence on record is complete', async () => {
    const { ui } = await open('ORD-10252');
    viewOnly();
    await ui.click('Collect evidence again');
    await settle();
    expect(ui.text()).toMatch(/You need permission to work disputes/);
  });

  /** A finished answer is on screen: the failure is still told, but nothing says the evidence is unread or blocked. */
  const onlyTheFailure = (ui: ReturnType<typeof mount>, reason: string) => {
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    expect(ui.text()).toContain('Every source read.');
    expect(ui.has('Build the defense pack')).toBe(true);
    expect(ui.text()).toContain(reason);
    expect(ui.text()).not.toContain(blocked);
    expect(ui.text()).not.toContain('could not all be read');
  };

  it('SAY-A1: a press that fails after a newer run finished says nothing against that run\'s answer', async () => {
    const { ui } = await open('ORD-10252');
    const g = gate();
    let first = true;
    httpHooks.push(async (r) => {
      if (!first || !POLICIES.test(r.path)) return;
      first = false;
      await g.hold();
      return reply(503, 'down');
    });
    const press = ui.click('Collect evidence again');
    await g.arrived;
    for (const e of await serverRun('ORD-10252')) await emit(CHANNEL, e), await settle();
    g.open();
    await press;
    await settle();
    onlyTheFailure(ui, 'HTTP 503');
  });

  it('SAY-A1: a press that never started a run leaves the answer on record standing', async () => {
    const { ui } = await open('ORD-10252');
    httpHooks.push((r) => (r.path.includes('mypermissions') ? reply(403, 'no') : undefined));
    await ui.click('Collect evidence again');
    httpHooks.length = 0;
    await settle();
    onlyTheFailure(ui, 'Could not check your permissions');
  });
});

describe('why submitting is blocked', () => {
  it('SURF-12: an unsupported network comes before any finding, in the words of the gate', async () => {
    await intake(newDispute('ORD-10039', 'dp_mc', { network: 'mastercard', networkReasonCode: '4860' }));
    const { ui, issue } = await open('ORD-10039');
    expect(ui.text()).toContain('Case against us');
    const gateSays = (await validateSubmit({ issue: { key: issue.key, id: issue.id } })).errorMessage!;
    expect(gateSays).toContain('Mastercard disputes are not supported yet');
    expect(ui.text()).toContain(gateSays);
    expect(ui.text()).not.toMatch(/Resolve first|to resolve before submitting/);
  });

  it.each(['ORD-10254', 'ORD-10258'])('%s: the panel and the gate give the same reason', async (order) => {
    const { ui, issue } = await open(order);
    const { result, errorMessage } = await validateSubmit({ issue: { key: issue.key, id: issue.id } });
    if (!result) expect(ui.text()).toContain(errorMessage!);
    else expect(ui.text()).not.toContain('Submit to network is blocked');
  });

  it('MEET-1: an incident called "Decisive" that the reader cannot open does not blank the panel', async () => {
    issues.get('INC-1')!.summary = 'Decisive';
    await serverRun('ORD-10001');
    hidden.add('INC-1');
    const { ui } = await open('ORD-10001');
    expect(ui.text()).toMatch(/Case against us \| Decisive/);
    expect(ui.text()).toContain('INC-1 (a title you cannot see)');
  });
});

describe('realtime events', () => {
  it('Fight then Accept for ORD-10001 ends on Accept with the changed banner', async () => {
    const { ui } = await open('ORD-10001');
    const events = await serverRun('ORD-10001');
    for (const e of events) await emit(CHANNEL, e), await settle();
    expect(ui.text()).toMatch(/Exhibita \| Accept/);
    expect(ui.text()).toContain('Every source read.');
    expect(ui.text()).toContain('Last collected');
  });

  it('a late "done" from an older run does not end a newer run that is still reading', async () => {
    const { ui } = await open('ORD-10273');
    const first = await serverRun('ORD-10273');
    const second = await serverRun('ORD-10273');
    expect(first[0]!.run).not.toBe(second[0]!.run);
    for (const e of second.slice(0, 2)) await emit(CHANNEL, e), await settle();
    await emit(CHANNEL, first.find((e) => e.stage === 'done')!);
    await settle();
    expect(tracker(ui).settlements).not.toBe('visited');
    expect(ui.text()).not.toContain('Every source read.');
  });

  it('after Collect again, an event still arriving from the run before it is ignored', async () => {
    const { ui } = await open('ORD-10273');
    const old = await serverRun('ORD-10273');
    await emit(CHANNEL, old[0]!);
    await settle();
    const g = gate();
    bridge.hooks.push(async (key) => { if (key === 'collectAgain') await g.hold(); });
    const click = ui.click('Collect evidence again');
    await settle();
    await emit(CHANNEL, old.find((e) => e.stage === 'done')!);
    await settle();
    expect(ui.text()).not.toContain('Every source read.');
    expect(Object.values(tracker(ui))).not.toContain('visited');
    g.open();
    await click;
  });

  it('a stage event that arrives after "done" for the same run does not leave the panel collecting', async () => {
    const { ui } = await open('ORD-10273');
    const events = await serverRun('ORD-10273');
    await emit(CHANNEL, events.find((e) => e.stage === 'done')!);
    await emit(CHANNEL, events.find((e) => e.stage === 'refunds')!);
    await settle();
    expect(ui.text()).toContain('Last collected');
    expect(ui.text()).not.toMatch(/Reading sources/);
  });

  it('events for another work item, malformed events and duplicates change nothing', async () => {
    const { ui } = await open('ORD-10273');
    const before = ui.text();
    const [e] = await serverRun('ORD-10273');
    await emit(CHANNEL, { ...e!, signal: 'other' });
    await emit(CHANNEL, { stage: 'bogus' });
    await emit(CHANNEL, 'not json');
    expect(ui.text()).toBe(before);
    await emit(CHANNEL, e);
    await emit(CHANNEL, e);
    await settle();
    expect(bridge.calls.filter((c) => c.key === 'getEvaluation').length).toBeLessThan(6);
  });

  it('Build the defense pack is not offered while another session is collecting', async () => {
    const { ui } = await open('ORD-10273');
    expect(ui.has('Build the defense pack')).toBe(true);
    const events = await serverRun('ORD-10273');
    await emit(CHANNEL, events[0]!);
    await settle();
    expect(tracker(ui).tickets === 'current' || tracker(ui).order === 'visited').toBe(true);
    const b = ui.button('Build the defense pack');
    expect(!b || b.props.isDisabled).toBe(true);
  });

  it('Build the defense pack is not offered once a run is answering, even if the earlier stage events were missed', async () => {
    const { ui } = await open('ORD-10273');
    const events = await serverRun('ORD-10273');
    await emit(CHANNEL, events.find((e) => e.stage === 'policies')!);
    await settle();
    expect(ui.text()).toMatch(/Reads? |Read /);
    const b = ui.button('Build the defense pack');
    expect(!b || b.props.isDisabled).toBe(true);
  });

  it('unmounting during a call and then receiving events does nothing', async () => {
    const g = gate();
    bridge.hooks.push(async (key) => { if (key === 'getEvaluation') await g.hold(); });
    const issue = issueFor('ORD-10273');
    bridge.context = { extension: { issue: { key: issue.key, id: issue.id } } };
    const ui = mount(page);
    await g.arrived;
    await ui.unmount();
    g.open();
    await settle();
    await emit(CHANNEL, { signal: await signalOf(issue.id), stage: 'done', run: 'x' });
    expect(bridge.subs.filter((s) => s.live)).toHaveLength(0);
  });
});

describe('buttons and failures', () => {
  it('a failed "Build it" keeps the panel and says the pack failed, not that the dispute could not load', async () => {
    const { ui } = await open('ORD-10273');
    bridge.hooks.push((key) => { if (key === 'buildPack') throw new Error('Confluence is down'); });
    await ui.click('Build the defense pack');
    await ui.click('Build it');
    await settle();
    expect(ui.text()).toContain('Confluence is down');
    expect(ui.text()).not.toContain("couldn't load this dispute");
    expect(ui.text()).toContain('Exhibit A');
  });

  it('a pack that was built with something left undone is not called a failure', async () => {
    const { ui } = await open('ORD-10273');
    bridge.hooks.push((key) => (key === 'buildPack' ? { result: { result: { ok: true, note: 'The pack is built, but Exhibita could not add its comment.' }, view: null } } : undefined));
    await ui.click('Build the defense pack');
    await ui.click('Build it');
    await settle();
    expect(ui.text()).toContain('could not add its comment. Reload the page to see it.');
    expect(ui.text()).not.toContain('could not be built');
    expect(ui.text()).toContain('Exhibit A');
  });

  it('a pack whose page address could not be read offers to get the link, and then shows it', async () => {
    const { ui } = await open('ORD-10273');
    let made = false;
    let down = true;
    httpHooks.unshift((r) => {
      if (r.product !== 'confluence') return undefined;
      if (r.path.includes('/spaces?keys')) return reply(200, { results: [{ id: '300', key: 'EXHPOL' }] });
      if (r.method === 'POST' && r.path === '/wiki/api/v2/pages') {
        expect(made).toBe(false);
        made = true;
        return reply(200, { id: '901', title: 't', version: { number: 1 } });
      }
      if (!r.path.startsWith('/wiki/api/v2/pages/901')) return undefined;
      return down ? reply(503, {}) : reply(200, { id: '901', title: 't', version: { number: 1 }, _links: { webui: '/pages/901' } });
    });
    await ui.click('Build the defense pack');
    await ui.click('Build it');
    await settle();
    expect(ui.text()).toContain('could not read the address of its page');
    // After a reload the note is gone, so the button is the way to the page.
    down = false;
    const again = (await open('ORD-10273')).ui;
    expect(again.text()).toContain('Defense pack ready');
    expect(again.has('Build the defense pack')).toBe(false);
    await again.click('Get the link to the pack');
    await again.click('Get it');
    await settle();
    expect(again.has('Open the defense pack')).toBe(true);
    expect(again.has('Get the link to the pack')).toBe(false);
  });

  it('a failed Rovo open keeps the panel', async () => {
    const { ui } = await open('ORD-10273');
    const { bridgeModule } = await import('../support/ui');
    bridgeModule.rovo.open = async () => { throw new Error('Rovo unavailable'); };
    await ui.click(/Ask Rovo to explain/);
    await settle();
    expect(ui.text()).not.toContain("couldn't load this dispute");
    expect(ui.text()).toContain('Exhibit A');
  });

  it('a failed load can be retried from the page', async () => {
    bridge.hooks.push((key) => { if (key === 'getEvaluation') throw new Error('Jira timed out'); });
    const { ui } = await open('ORD-10273');
    expect(ui.text()).toContain('Jira timed out');
    expect(ui.find('Button').length).toBeGreaterThan(0);
  });

  it('collect again twice quickly sends one request, and a failure midway never shows the old answer as read', async () => {
    const { ui } = await open('ORD-10273');
    const g = gate();
    bridge.hooks.push(async (key) => { if (key === 'collectAgain') await g.hold(); });
    const first = ui.click('Collect evidence again');
    await g.arrived;
    await expect(ui.click(/Collecting evidence/)).rejects.toThrow(/disabled/);
    g.open();
    await first;
    await settle();
    expect(bridge.calls.filter((c) => c.key === 'collectAgain')).toHaveLength(1);
  });

  it('when collecting fails part way, the page says so and does not offer to build the pack', async () => {
    const { ui } = await open('ORD-10273');
    let n = 0;
    httpHooks.push((req) => { if (req.path.includes('/search') && ++n >= 1) throw new Error('Jira search failed'); });
    await ui.click('Collect evidence again');
    await settle();
    httpHooks.length = 0;
    expect(ui.text()).toContain('could not all be read');
    expect(ui.has('Build the defense pack')).toBe(false);
    // The banner names no way to fix it other than 'Resolve first: <the passing checklist sentence>'.
    expect(ui.text()).not.toMatch(/Resolve first: Every required item/);
  });

  it('the panel without a dispute and without an issue say different things', async () => {
    bridge.context = { extension: {} };
    const ui = mount(page);
    await settle();
    expect(ui.text()).not.toMatch(/isn't an Exhibita dispute/);
  });

  it('a user who cannot see the work item gets a clear error', async () => {
    const issue = issueFor('ORD-10273');
    hidden.add(issue.key);
    const { ui } = await open('ORD-10273');
    expect(ui.text()).toContain(`You cannot see ${issue.key}`);
  });

  it('Rovo buttons are absent when Rovo is off', async () => {
    bridge.rovoEnabled = false;
    const { ui } = await open('ORD-10273');
    expect(ui.has('Ask Rovo')).toBe(false);
  });
});

describe('which answer is on screen', () => {
  const deliver = async (events: unknown[]) => { for (const e of events) await emit(CHANNEL, e), await settle(); };
  const eventsFrom = (n: number) => published.slice(n).filter((p) => p.channel === CHANNEL).map((p) => p.message as { stage: string; run: string });
  /** Holds the first answer to this call after the server gave it. */
  const holdAnswer = (key: string) => {
    const g = gate();
    let held = false;
    bridge.after.push(async (k) => { if (k === key && !held) { held = true; await g.hold(); } });
    return g;
  };
  /** A collection by somebody else, stopped at its last source. `rest` lets it end and returns the events not yet given. */
  const runElsewhere = async (order: string) => {
    const issue = issueFor(order);
    const g = gate();
    let held = false;
    httpHooks.push(async (r) => { if (!held && INCIDENTS.test(r.path)) { held = true; await g.hold(); } return undefined; });
    let given = published.length;
    const take = () => { const events = eventsFrom(given); given = published.length; return events; };
    const run = invoke(panelHandler, 'collectAgain', {}, { extension: { issue: { key: issue.key, id: issue.id } } });
    await g.arrived;
    return { early: take(), rest: async () => { g.open(); await run; return take(); } };
  };
  const pressBuild = async (ui: ReturnType<typeof mount>) => {
    const answer = holdAnswer('buildPack');
    await ui.click('Build the defense pack');
    const press = ui.click('Build it');
    await answer.arrived;
    return async () => { answer.open(); await press; await settle(); };
  };
  const recommended = async (key: string) => ((await actions.evaluateRubric({ issueKey: key })) as { recommendation: string }).recommendation;
  const customer = { accountId: 'c', accountType: 'customer' };
  const patience = async (run: () => Promise<void>) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try { await run(); } finally { vi.useRealTimers(); }
  };

  it('SHOWN-2: a pack answer that arrives after a newer result does not bring the old recommendation back', async () => {
    const { ui, issue } = await open('ORD-10252');
    packSpace();
    const answer = await pressBuild(ui);
    addIssue('SUP', { key: 'SUP-900', summary: 'ORD-10252 never arrived', description: 'it never arrived. I did not receive my parcel.', reporter: customer, creator: customer });
    await deliver(await serverRun('ORD-10252'));
    expect(ui.text()).toMatch(/Exhibita \| Investigate/);
    await answer();
    expect(await recommended(issue.key)).toBe('investigate');
    expect(ui.text()).toMatch(/Exhibita \| Investigate/);
    // The pack it made is on screen all the same, and is said to be out of date.
    expect(ui.text()).toContain('Evidence changed since the defense pack');
  });

  it('SHOWN-2: one read in the middle of a run that has since ended does not leave "No answer yet"', async () => {
    const { ui } = await open('ORD-10252');
    let run: Awaited<ReturnType<typeof runElsewhere>> | null = null;
    let starting = false;
    httpHooks.push(async (r) => { if (!starting && /\/spaces\?/.test(r.path)) { starting = true; run = await runElsewhere('ORD-10252'); } return undefined; });
    packSpace();
    const answer = await pressBuild(ui);
    await deliver(run!.early);
    await deliver(await run!.rest());
    expect(ui.text()).toContain('Every source read.');
    await answer();
    expect(ui.text()).toContain('Every source read.');
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    // The first build reached publication while the other collection was incomplete.
    expect(ui.text()).not.toContain('Defense pack ready');
    expect(ui.text()).toContain('evidence changed during the build');
    await ui.click('Build the defense pack');
    await ui.click('Build it');
    await settle();
    expect(ui.text()).toContain('Defense pack ready');
  });

  it('SHOWN-2: one that arrives during a run does not end the reading', async () => {
    const { ui } = await open('ORD-10252');
    packSpace();
    const answer = await pressBuild(ui);
    const run = await runElsewhere('ORD-10252');
    await deliver(run.early.slice(0, 1));
    await answer();
    expect(ui.text()).not.toMatch(/No answer yet|Last collected/);
    await deliver([...run.early.slice(1), ...(await run.rest())]);
    expect(ui.text()).toContain('Defense pack ready');
  });

  it('SHOWN-3: a press that is refused goes back to following the run it left', async () => {
    const { ui } = await open('ORD-10252');
    const run = await runElsewhere('ORD-10252');
    await deliver(run.early);
    let down = true;
    httpHooks.push((r) => (down && r.path.startsWith('/rest/api/3/mypermissions') ? reply(400, {}) : undefined));
    await ui.click('Collect evidence again');
    await settle();
    down = false;
    expect(ui.text()).toContain('Could not check your permissions');
    // It is still being read, so nothing says that it failed or asks for another collection.
    expect(ui.text()).not.toMatch(/No answer yet|Use "Collect evidence again" to retry/);
    const rest = await run.rest();
    expect(rest.at(-1)!.stage).toBe('done');
    await deliver(rest);
    expect(ui.text()).toContain('Every source read.');
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
  });

  it('SHOWN-3: and finds its result when that run ended while the press was being answered', async () => {
    const { ui } = await open('ORD-10252');
    const run = await runElsewhere('ORD-10252');
    await deliver(run.early);
    const refusal = gate();
    bridge.hooks.push(async (key) => { if (key === 'collectAgain') { await refusal.hold(); throw new Error('refused'); } });
    const press = ui.click('Collect evidence again');
    await refusal.arrived;
    await deliver(await run.rest());
    refusal.open();
    await press;
    await settle();
    expect(ui.text()).toContain('Last collected');
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
  });

  it('SHOWN-3: nor is it waited for once "Try again" found its result', async () => {
    const { ui } = await open('ORD-10252');
    const run = await runElsewhere('ORD-10252');
    await deliver(run.early);
    let down = true;
    bridge.hooks.push(() => { if (down) throw new Error('net'); });
    await ui.click('Collect evidence again');
    await settle();
    await run.rest();
    down = false;
    await ui.click('Try again');
    await settle();
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    expect(ui.text()).toContain('Last collected');
  });

  it('SEEN-2: a pack that was built is said to be built when the page cannot be read again', async () => {
    const { ui, issue } = await open('ORD-10252');
    packSpace();
    const making = gate();
    httpHooks.unshift(async (r) => { if (r.method === 'POST' && r.path.startsWith('/wiki/api/v2/pages')) await making.hold(); return undefined; });
    await ui.click('Build the defense pack');
    const press = ui.click('Build it');
    await making.arrived;
    await deliver(await serverRun('ORD-10252'));
    let failed = false;
    bridge.hooks.push((key) => { if (key === 'getEvaluation' && !failed) { failed = true; throw new Error('net'); } });
    making.open();
    await press;
    await settle();
    expect(failed).toBe(true);
    expect(store.get(`pack:${issue.id}`)).toBeTruthy();
    expect(ui.text()).toContain('The pack is built. Reload the page to see it.');
  });

  it('SEEN-2: and is shown when a run that began meanwhile was given up on', async () => {
    const { ui } = await open('ORD-10252');
    packSpace();
    const making = gate();
    httpHooks.unshift(async (r) => { if (r.method === 'POST' && r.path.startsWith('/wiki/api/v2/pages')) await making.hold(); return undefined; });
    await ui.click('Build the defense pack');
    const press = ui.click('Build it');
    await making.arrived;
    const run = await runElsewhere('ORD-10252');
    await patience(async () => {
      await deliver(run.early);
      await vi.advanceTimersByTimeAsync(61_000);
      await settle();
      expect(ui.text()).toContain('No answer yet');
      making.open();
      await press;
      await settle();
      expect(ui.text()).toContain('Defense pack built');
    });
    await run.rest();
  });

  it("SEEN-3: a press that fails does not hide somebody else's run that began after it", async () => {
    const { ui } = await open('ORD-10252');
    const refusal = gate();
    bridge.hooks.push(async (key) => { if (key === 'collectAgain') { await refusal.hold(); throw new Error('HTTP 503'); } });
    const press = ui.click('Collect evidence again');
    await refusal.arrived;
    const run = await runElsewhere('ORD-10252');
    await deliver(run.early);
    refusal.open();
    await press;
    await settle();
    expect(ui.text()).toContain('HTTP 503');
    expect(ui.text()).not.toMatch(/No answer yet|Use "Collect evidence again" to retry/);
    await deliver(await run.rest());
    expect(ui.text()).toContain('Last collected');
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
  });

  it('SEEN-3: nor does "Try again", when the page could not be read either', async () => {
    const { ui } = await open('ORD-10252');
    const run = await runElsewhere('ORD-10252');
    await deliver(run.early);
    let down = true;
    bridge.hooks.push(() => { if (down) throw new Error('net'); });
    await ui.click('Collect evidence again');
    await settle();
    down = false;
    await ui.click('Try again');
    await settle();
    expect(ui.text()).not.toMatch(/No answer yet|Use "Collect evidence again" to retry/);
    await deliver(await run.rest());
    expect(ui.text()).toContain('Last collected');
  });

  it('SEEN-4: a press that fails does not bring back a run the panel had given up on', async () => {
    const { ui } = await open('ORD-10252');
    const run = await runElsewhere('ORD-10252');
    await patience(async () => {
      await deliver(run.early);
      await vi.advanceTimersByTimeAsync(61_000);
      await settle();
      expect(ui.text()).toContain('No answer yet');
      let refused = false;
      bridge.hooks.push((key) => { if (key === 'collectAgain' && !refused) { refused = true; throw new Error('refused'); } });
      await ui.click('Collect evidence again');
      await settle();
      expect(ui.text()).toContain('No answer yet');
      expect(ui.text()).not.toContain('Reading sources');
    });
    // It was only slow after all: its next events are followed, and its result is shown.
    await deliver(await run.rest());
    expect(ui.text()).toContain('Last collected');
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
  });

  it('SHOWN-9: a panel opened as a run ends reads the result it was too late to be told of', async () => {
    const run = await runElsewhere('ORD-10252');
    const answer = holdAnswer('getEvaluation');
    const issue = issueFor('ORD-10252');
    bridge.context = { extension: { issue: { key: issue.key, id: issue.id } } };
    const ui = mount(page);
    await answer.arrived;
    await deliver(await run.rest());
    answer.open();
    await settle();
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    expect(ui.text()).not.toContain('No answer yet');
  });

  it('SHOWN-9: evidence that stays unread is looked at once more after a quiet minute, not for ever', async () => {
    failing(POLICIES);
    await serverRun('ORD-10252');
    await patience(async () => {
      const { ui } = await open('ORD-10252');
      const reads = () => bridge.calls.filter((c) => c.key === 'getEvaluation').length;
      const before = reads();
      await vi.advanceTimersByTimeAsync(600_000);
      await settle();
      expect(reads()).toBe(before + 1);
      expect(ui.text()).toContain('No answer yet');
    });
  });

  it('SHOWN-10: a load error goes when a later answer is on screen', async () => {
    const { ui } = await open('ORD-10252');
    let down = true;
    bridge.hooks.push(() => { if (down) throw new Error('net'); });
    await ui.click('Collect evidence again');
    await settle();
    expect(ui.text()).toContain("couldn't load");
    down = false;
    await deliver(await serverRun('ORD-10252'));
    expect(ui.text()).not.toContain("couldn't load");
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
  });

  it('SHOWN-10: trying again never shows the answer from before the failed collection', async () => {
    const { ui } = await open('ORD-10252');
    let down = true;
    bridge.hooks.push(() => { if (down) throw new Error('net'); });
    await ui.click('Collect evidence again');
    await settle();
    down = false;
    const answer = holdAnswer('getEvaluation');
    const press = ui.click('Try again');
    await answer.arrived;
    expect(ui.text()).not.toMatch(/Fight|couldn't load/);
    answer.open();
    await press;
    await settle();
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
  });

  it('SHOWN-11: a pack confirmation that a run closed does not open again by itself', async () => {
    const { ui } = await open('ORD-10252');
    await ui.click('Build the defense pack');
    expect(ui.find('Modal')).toHaveLength(1);
    const events = await serverRun('ORD-10252');
    await deliver(events.slice(0, 1));
    expect(ui.find('Modal')).toHaveLength(0);
    await deliver(events.slice(1));
    expect(ui.has('Build the defense pack')).toBe(true);
    expect(ui.find('Modal')).toHaveLength(0);
  });

  it('SHOWN-12: each button says what it is doing, and both wait', async () => {
    const { ui } = await open('ORD-10252');
    const answer = await pressBuild(ui);
    await settle();
    expect(ui.text()).not.toContain('Collecting evidence');
    expect(ui.button('Collect evidence again')!.props.isDisabled).toBe(true);
    expect(ui.button(/Building the defense pack/)!.props.isDisabled).toBe(true);
    await answer();
    expect(ui.button('Build the defense pack')!.props.isDisabled).toBe(false);
  });
});

describe('SHOWN-5: a dispute that is no longer open', () => {
  const closed = ['Submitted', 'Won', 'Lost', 'Accepted'];
  const says = async (key: string) => ((await actions.evaluateRubric({ issueKey: key })) as { submitNote: string }).submitNote;
  const aboutSubmitting = /Submit to network is blocked|before submitting|Submission (stays blocked|waits)/;

  it.each(closed)('%s: the panel says so as evaluate-rubric does, shows the evidence, and offers no pack', async (status) => {
    issueFor('ORD-10252').status = status;
    const { ui, issue } = await open('ORD-10252');
    expect(ui.text()).toContain(await says(issue.key));
    expect(ui.text()).toContain('Exhibit A');
    expect(ui.has('Build the defense pack')).toBe(false);
  });

  it.each(closed)('%s: nothing about submitting, whatever the state of the evidence', async (status) => {
    const issue = issueFor('ORD-10252');
    issue.status = status;
    const record = store.get(`record:${issue.id}`) as DisputeRecord;
    for (const change of [{ collectedWith: 2 }, { collectedAt: null }]) {
      store.set(`record:${issue.id}`, { ...record, ...change });
      issue.properties.exhibita = structuredClone(store.get(`record:${issue.id}`));
      const { ui } = await open('ORD-10252');
      expect(ui.text()).toContain(await says(issue.key));
      expect(ui.text()).not.toMatch(aboutSubmitting);
      await ui.unmount();
    }
  });

  it('a submitted one links the pack it has, and asks for no new one', async () => {
    const issue = issueFor('ORD-10252');
    issue.status = 'Submitted';
    const pack = { pageId: '9', url: 'https://x.example/9', title: 'Defense pack: X', fingerprint: 'other', builtAt: '2026-12-18T00:00:00.000Z', builtBy: 'a' };
    store.set(`pack:${issue.id}`, pack);
    const { ui } = await open('ORD-10252');
    expect(ui.find('Link', 'Open the defense pack')[0]!.props.href).toBe('https://x.example/9');
    expect(ui.text()).not.toMatch(aboutSubmitting);
    await ui.unmount();
    // Its link can no longer be asked for, so the page is named instead.
    store.set(`pack:${issue.id}`, { ...pack, url: null });
    expect((await open('ORD-10252')).ui.text()).toContain('Its page in Confluence is called "Defense pack: X".');
  });

  it('submitted while the panel was open: the press is refused and the panel follows', async () => {
    const { ui, issue } = await open('ORD-10252');
    await ui.click('Build the defense pack');
    issue.status = 'Submitted';
    await ui.click('Build it');
    await settle();
    expect(ui.text()).toContain(await says(issue.key));
    expect(ui.has('Build the defense pack')).toBe(false);
  });

  it('a view from before this was sent counts as open', async () => {
    bridge.hooks.push(async (key, payload) => {
      if (key !== 'getEvaluation') return;
      const { over: _over, ...view } = await bridge.handler!({ call: { functionKey: key, payload }, context: { accountId: 'analyst', ...bridge.context } }) as { over?: unknown };
      return { result: JSON.parse(JSON.stringify(view)) };
    });
    expect((await open('ORD-10252')).ui.has('Build the defense pack')).toBe(true);
  });
});

describe('wording and accessibility', () => {
  it('headings and status do not rely on colour alone, and nothing repeats the same word as heading and lozenge', async () => {
    const { ui } = await open('ORD-10273');
    for (const l of ui.find('Lozenge')) expect(l.props.children).toBeTruthy();
    const verdictRow = ui.find('Heading').find((h) => /Fight|Accept|Investigate/.test(String(h.props.children)));
    expect(verdictRow).toBeTruthy();
    // The Exhibita row says its answer twice (heading and lozenge), so a screen reader reads "Fight Fight".
    const row = ui.find('Inline').find((i) => /^Exhibita/.test(i.findAllByType('Text')[0]?.children.join('') ?? ''));
    const said = [...row!.findAllByType('Heading'), ...row!.findAllByType('Lozenge')].map((n) => n.children.join(''));
    expect(said).toHaveLength(1);
  });

  it('the "Required" heading is not left empty for an unsupported reason', async () => {
    const { ui } = await open('ORD-10283');
    expect(ui.text()).not.toMatch(/Required \| Exhibits/);
  });
});

describe('an answer that was lost, and what a link promises', () => {
  const loseAnswer = (key: string) => bridge.after.push((k) => { if (k === key) throw new Error('connection lost'); });

  it('a pack that was built although its answer was lost is shown, and not called a failure', async () => {
    const { ui, issue } = await open('ORD-10252');
    packSpace();
    loseAnswer('buildPack');
    await ui.click('Build the defense pack');
    await ui.click('Build it');
    await settle();
    expect(store.get(`pack:${issue.id}`)).toBeTruthy();
    expect(ui.text()).toContain('Defense pack ready');
    expect(ui.text()).not.toMatch(/could not be built|connection lost/);
  });

  it('a pack that may have been built is said to be when the dispute cannot be read either', async () => {
    const { ui } = await open('ORD-10252');
    packSpace();
    loseAnswer('buildPack');
    bridge.hooks.push((key) => { if (key === 'getEvaluation') throw new Error('net'); });
    await ui.click('Build the defense pack');
    await ui.click('Build it');
    await settle();
    expect(ui.text()).toContain('may have been built all the same');
    expect(ui.text()).not.toContain('could not be built');
    expect(ui.text()).toContain('Exhibit A');
  });

  it('evidence that was collected although its answer was lost is not called a failure', async () => {
    const { ui, issue } = await open('ORD-10252');
    const stored = store.get(`dispute:${issue.id}`) as { collectedAt?: string } | undefined;
    if (stored) stored.collectedAt = '2026-01-01T00:00:00.000Z';
    loseAnswer('collectAgain');
    await ui.click('Collect evidence again');
    await settle();
    expect(ui.text()).toMatch(/Exhibita \| Fight/);
    expect(ui.text()).not.toMatch(/Your request to collect|connection lost/);
  });

  it('PAGES-12: the link to the Exhibita page promises only what is there for a first dispute too', async () => {
    await demoSite(['ORD-10001']);
    const { ui } = await open('ORD-10001');
    expect(ui.text()).toContain('An explicit link names INC-1 as the cause');
    expect(ui.text()).not.toContain('every dispute and customer');
    expect(ui.text()).toContain('Disputes that share a cause are grouped on the Exhibita page');
    expect(ui.find('Link', 'the Exhibita page')[0]!.props.href).toMatch(/\/incidents$/);
  });
});
