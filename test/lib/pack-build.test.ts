// F5: building a defense pack. Once its page exists the pack is on record, whatever fails after, and a
// retry never makes a second page for the same evidence.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('../support/faulty')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/faulty')).sqlModule);
vi.mock('@forge/api', async () => (await import('../support/faulty')).apiModule);
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { buildPackFor } from '../../src/lib/pack';
import { panelHandler } from '../../src/resolvers/panel';
import { arm, disarm, fault, resetFault, type Err, type Mode } from '../support/faulty';
import { addIssue, addProject, gate, httpHooks, invoke, issues, kvHooks, pages, reply, requests, reset, runSql, store } from '../support/forge';
import { drain, installFullSite, kvPrefix, loseCreate, resetSite, runRemoval, runSetup, site } from '../support/fullsite';

interface Built { result?: { ok: boolean; reason?: string; note?: string; pack?: { pageId: string; url: string | null } }; view?: { pack: unknown } | null; __exhibitaError?: string }
const item = () => issues.get(String(runSql("SELECT issue_key FROM disputes WHERE order_id = 'ORD-10252'")[0]!.issue_key))!;
const context = () => ({ extension: { issue: { id: item().id, key: item().key } } });
const build = () => invoke(panelHandler, 'buildPack', {}, context()) as Promise<Built>;
const shownPack = async () => ((await invoke(panelHandler, 'getEvaluation', {}, context())) as { pack: { url: string | null } | null }).pack;
const packPages = () => [...pages].filter(([, p]) => p.title.startsWith('Defense pack')).map(([id]) => id);

beforeEach(async () => {
  disarm();
  resetFault();
  reset();
  resetSite();
  installFullSite();
  for (const m of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await runSetup();
  await drain();
}, 30_000);

describe('SHOWN-5: a pack is made only for a dispute that is still open', () => {
  const pagesMade = () => requests.filter((r) => r.method === 'POST' && r.path === '/wiki/api/v2/pages').length;
  it.each([['Submitted', /already submitted/], ['Won', /closed \(Won\)/], ['Accepted', /closed \(Accepted\)/]])('%s: refused, with the reason every surface gives', async (status, reason) => {
    item().status = status;
    const made = pagesMade();
    const r = await build();
    expect(r.result).toEqual({ ok: false, reason: expect.stringMatching(reason) });
    expect(r.view).toMatchObject({ state: 'ready', over: { text: expect.stringMatching(reason) } });
    expect(pagesMade()).toBe(made);
    expect(await shownPack()).toBeNull();
  });

  it.each(['Accepted', 'new evidence'])('rechecks eligibility after a slow pack lookup (%s)', async (change) => {
    const waiting = gate();
    httpHooks.unshift(async (r) => { if (r.path.startsWith('/wiki/api/v2/spaces?')) await waiting.hold(); });
    const pending = build();
    await waiting.arrived;
    try {
      if (change === 'Accepted') item().status = 'Accepted';
      else {
        addIssue('SUP', { summary: 'ORD-10252', description: 'My parcel never arrived.', reporter: { accountId: 'customer', accountType: 'customer' } });
        expect(await invoke(panelHandler, 'collectAgain', {}, context())).toMatchObject({ verdict: { canSubmit: false } });
      }
    } finally {
      waiting.open();
    }
    expect((await pending).result).toMatchObject({ ok: false });
    expect(packPages()).toEqual([]);
    expect(kvPrefix('pack:')).toEqual([]);
  });

  it('a status that cannot be read stops it too, as something to try again', async () => {
    const { key, id } = item();
    httpHooks.unshift((r) => (r.as === 'user' && r.path.startsWith(`/rest/api/3/issue/${key}?`) ? reply(503, 'down') : undefined));
    await expect(buildPackFor({ id, key }, 'analyst')).rejects.toThrow(/Try again/);
    expect(packPages()).toEqual([]);
  });

  it('A-1: the link to a page the builder cannot open goes without its title', async () => {
    const policy = [...pages].filter(([, p]) => p.property !== undefined).map(([id]) => id);
    for (const id of policy) pages.get(id)!.title = 'Layoffs Plan';
    await invoke(panelHandler, 'collectAgain', {}, context());
    httpHooks.unshift((r) => (r.as === 'user' && policy.some((id) => r.path === `/wiki/api/v2/pages/${id}`) ? reply(404, {}) : undefined));
    const r = await build();
    expect(r.result!.ok).toBe(true);
    const body = pages.get(r.result!.pack!.pageId)!.body!;
    expect(body).toMatch(/href="[^"]*\/pages\/\d+\?pageVersion=\d+"/);
    expect(body).not.toContain('Layoffs');
    // The fingerprint is of the stored evidence, so the pack still matches.
    expect(await shownPack()).toMatchObject({ matches: true });
  });
});

describe('F5: what fails after the page exists does not fail the pack', () => {
  it('a page that cannot be read back is still the pack on record, and the note says how to find it', async () => {
    httpHooks.unshift((r) => (r.product === 'confluence' && r.method === 'GET' && packPages().some((id) => r.path.includes(`/pages/${id}`)) ? reply(503, {}) : undefined));
    const r = await build();
    expect(r.result).toMatchObject({ ok: true, pack: { pageId: packPages()[0], url: null } });
    expect(r.result!.note).toContain(pages.get(packPages()[0]!)!.title);
    expect(await shownPack()).not.toBeNull();
  });

  it.each([['comment', /\/comment$/, /add its comment/], ['link', /\/remotelink$/, /link it on this work item/]])('a failed %s is said in words and the pack stands', async (_what, path, words) => {
    httpHooks.unshift((r) => (r.method === 'POST' && path.test(r.path) ? reply(503, {}) : undefined));
    const r = await build();
    expect(r.__exhibitaError).toBeUndefined();
    expect(r.result!.ok).toBe(true);
    expect(r.result!.note).toMatch(words);
    expect((await shownPack())!.url).toBeTruthy();
  });

  it('a panel that cannot be read again afterwards does not turn the pack into a failure', async () => {
    let made = false;
    httpHooks.unshift((r) => {
      if (made && r.method === 'GET' && r.path.includes('/properties/exhibita')) return reply(503, {});
      if (r.method === 'POST' && /\/comment$/.test(r.path)) made = true;
      return undefined;
    });
    const r = await build();
    expect(r.result!.ok).toBe(true);
    expect(r.view).toBeNull();
  });

  it('a build with nothing wrong has no note', async () => {
    const r = await build();
    expect(r.result).toMatchObject({ ok: true, pack: { url: expect.stringContaining('/pages/') } });
    expect(r.result!.note).toBeUndefined();
  });
});

describe('F5: a retry finds the page of a try that never heard back', () => {
  it('the create took effect and its answer was lost', async () => {
    loseCreate((r) => r.path === '/wiki/api/v2/pages');
    expect((await build()).__exhibitaError).toContain('HTTP 502');
    expect(await shownPack()).toBeNull();
    expect((await build()).result!.ok).toBe(true);
    expect(packPages()).toHaveLength(1);
    expect(store.get(`pack:${item().id}`)).toMatchObject({ pageId: packPages()[0] });
  });

  it('a page lost before the evidence changed is kept on record as an earlier one', async () => {
    loseCreate((r) => r.path === '/wiki/api/v2/pages');
    await build();
    const [lost] = packPages();
    const key = `record:${item().id}`;
    const record = store.get(key) as { dispute: { amount: number } };
    store.set(key, { ...record, dispute: { ...record.dispute, amount: record.dispute.amount + 1 } });
    // The next create is refused, which must not make it forget the lost one either.
    let refuse = true;
    httpHooks.unshift((r) => (refuse && r.method === 'POST' && r.path === '/wiki/api/v2/pages' ? reply(503, {}) : undefined));
    expect((await build()).__exhibitaError).toContain('HTTP 503');
    refuse = false;
    expect((await build()).result!.ok).toBe(true);
    expect(packPages()).toHaveLength(2);
    expect(store.get(`pack:${item().id}`)).toMatchObject({ earlier: [lost] });
  });

  it('two people pressing at once make one pack', async () => {
    const g = gate();
    let first = true;
    httpHooks.unshift(async (r) => {
      if (first && r.method === 'POST' && r.path === '/wiki/api/v2/pages') { first = false; await g.hold(); }
      return undefined;
    });
    const a = build();
    await g.arrived;
    const b = await build();
    g.open();
    expect((await a).result!.ok).toBe(true);
    expect(b.result).toMatchObject({ ok: false, reason: expect.stringContaining('already being built') });
    expect(packPages()).toHaveLength(1);
  });

  it('whichever one call fails or loses its answer, trying again ends with one page, on record', async () => {
    const clean = () => {
      for (const id of packPages()) { pages.delete(id); site.pageSpace.delete(id); }
      for (const k of kvPrefix('pack:')) store.delete(k);
      runSql("DELETE FROM action_claims WHERE claim_key LIKE 'pack:%'");
    };
    resetFault();
    arm(1e9, 'before', 'throw');
    await build();
    const kinds = [...fault.kinds];
    const bad: string[] = [];
    for (let at = 1; at < kinds.length; at++) {
      for (const [mode, err] of [['before', 500], ['after', 'timeout']] as [Mode, Err][]) {
        clean();
        arm(at, mode, err);
        await build();
        disarm();
        // Pressed again even if the pack is on record: the person may never have heard that it was built.
        await build();
        const on = store.get(`pack:${item().id}`) as { pageId?: string } | undefined;
        if (packPages().length !== 1 || on?.pageId !== packPages()[0]) bad.push(`#${at} ${mode} ${kinds[at]}: ${packPages().length} pages, on record ${on?.pageId}`);
      }
    }
    expect(bad).toEqual([]);
  }, 120_000);
});

describe('pressing again when the pack for this evidence is already on record', () => {
  const links = () => requests.filter((r) => r.method === 'POST' && r.path.endsWith('/remotelink'));
  const comments = () => requests.filter((r) => r.method === 'POST' && r.path.endsWith('/comment'));
  const record = () => store.get(`pack:${item().id}`) as { pageId: string; url: string | null; earlier?: string[] };

  it('gives the same pack again, with no second page or comment', async () => {
    const first = await build();
    const said = comments().length;
    const second = await build();
    expect(second.result).toEqual(first.result);
    expect(packPages()).toHaveLength(1);
    expect(comments()).toHaveLength(said);
    expect(record().earlier).toBeUndefined();
  });

  it('fills in an address that could not be read the first time, and links the page', async () => {
    let down = true;
    httpHooks.unshift((r) => (down && r.method === 'GET' && packPages().some((id) => r.path.includes(`/pages/${id}`)) ? reply(503, {}) : undefined));
    await build();
    // Still down: the page may well be there, so no second one is made, and the note still names it.
    const again = await build();
    expect(again.result).toMatchObject({ ok: true, pack: { url: null } });
    expect(again.result!.note).toContain(pages.get(packPages()[0]!)!.title);
    expect(links()).toHaveLength(0);
    down = false;
    const last = await build();
    expect(last.result).toMatchObject({ ok: true, pack: { pageId: packPages()[0], url: expect.stringContaining('/pages/') } });
    expect(last.result!.note).toBeUndefined();
    expect(links()).toHaveLength(1);
    expect(packPages()).toHaveLength(1);
    expect((await shownPack())!.url).toBeTruthy();
  });

  it.each(['deleted', 'trashed'])('makes a new page when the one on record was %s', async (how) => {
    await build();
    const [old] = packPages();
    const title = pages.get(old!)!.title;
    if (how === 'deleted') pages.delete(old!);
    else httpHooks.unshift((r) => (r.method === 'GET' && r.path.startsWith(`/wiki/api/v2/pages/${old}`) ? reply(200, { id: old, title, status: 'trashed', version: { number: 1 } }) : undefined));
    expect((await build()).result!.ok).toBe(true);
    expect(record().pageId).not.toBe(old);
    expect(record().earlier).toEqual([old]);
  });

  it('keeps a page lost in between on record when the evidence is back to what it was', async () => {
    await build();
    const [first] = packPages();
    const key = `record:${item().id}`;
    const was = store.get(key) as { dispute: { amount: number } };
    store.set(key, { ...was, dispute: { ...was.dispute, amount: was.dispute.amount + 1 } });
    loseCreate((r) => r.path === '/wiki/api/v2/pages');
    await build();
    store.set(key, was);
    const lost = packPages().find((id) => id !== first);
    expect((await build()).result!.ok).toBe(true);
    expect(packPages()).toHaveLength(2);
    expect(record()).toMatchObject({ pageId: first, earlier: [lost] });
  });
});

describe('RM-11: a second person presses Build for evidence somebody else already built a pack for', () => {
  const buildAs = (accountId: string) => invoke(panelHandler, 'buildPack', {}, { ...context(), accountId }) as Promise<Built>;
  /** Confluence answers 404 for the page to the person, and perhaps to the app. */
  const closePage = (toApp: number | null) => {
    const [first] = packPages();
    httpHooks.unshift((r) => (r.method === 'GET' && r.path.startsWith(`/wiki/api/v2/pages/${first}`) ? (r.as === 'user' ? reply(404, {}) : toApp === null ? undefined : reply(toApp, {})) : undefined));
    return first!;
  };

  it('the page is there but not for them: no second page, and they are told', async () => {
    await buildAs('ann');
    const first = closePage(null);
    const again = await buildAs('bob');
    expect(again.result).toMatchObject({ ok: true, pack: { pageId: first } });
    expect(again.result!.note).toMatch(/not allowed to open its page/);
    expect(packPages()).toEqual([first]);
  });

  it.each([[404], [403]])('neither they nor the app find it (%i): a new one is made, and the note says there may be another', async (status) => {
    await buildAs('ann');
    const first = closePage(status);
    const again = await buildAs('bob');
    expect(again.result!.ok).toBe(true);
    expect(again.result!.pack!.pageId).not.toBe(first);
    expect(again.result!.note).toMatch(/Someone else built a pack for this evidence before/);
    expect(store.get(`pack:${item().id}`)).toMatchObject({ earlier: [first] });
  });

  it('for the person who built it a page neither finds is gone, and a failed look by the app proves nothing', async () => {
    await buildAs('ann');
    const first = closePage(503);
    expect((await buildAs('ann')).result!.pack!.pageId).toBe(first);
    httpHooks.shift();
    closePage(404);
    const again = await buildAs('ann');
    expect(again.result!.pack!.pageId).not.toBe(first);
    expect(again.result!.note).toBeUndefined();
  });
});

describe('removing a dispute whose pack was never finished', () => {
  it('clears the entry, and names its earlier pages, even when Jira will not delete the work item', async () => {
    reset();
    resetSite();
    installFullSite();
    addProject('DSP');
    site.names.set('DSP', 'My Disputes');
    // The space was there before the demo, so its pages are removed one by one or named.
    site.spaces.set('EXHPOL', { id: '299', key: 'EXHPOL', name: 'Policies' });
    await runSetup();
    await drain();
    const { id, key } = item();
    // One page whose answer was lost, then a refused create once the evidence had changed.
    loseCreate((r) => r.path === '/wiki/api/v2/pages');
    await build();
    const title = pages.get(packPages()[0]!)!.title;
    const record = store.get(`record:${id}`) as { dispute: { amount: number } };
    store.set(`record:${id}`, { ...record, dispute: { ...record.dispute, amount: record.dispute.amount + 1 } });
    httpHooks.unshift((r) => {
      if (r.method === 'POST' && r.path === '/wiki/api/v2/pages') return reply(503, {});
      return r.method === 'DELETE' && r.path.includes(`/issue/${key}`) ? reply(400, {}) : undefined;
    });
    await build();
    expect(kvPrefix('pack:')).toEqual([`pack:${id}:sent`]);
    const end = await runRemoval();
    expect(end.message).toContain(key);
    expect(end.message).toContain(title);
    expect(kvPrefix('pack:')).toEqual([]);
  }, 30_000);
});

it('a page of that title which does not say it is this pack is never taken for it', async () => {
  loseCreate((r) => r.path === '/wiki/api/v2/pages');
  await build();
  const [other] = packPages();
  pages.get(other!)!.body = '<p>Notes</p>';
  expect((await build()).result!.ok).toBe(true);
  const record = store.get(`pack:${item().id}`) as { pageId: string; earlier?: string[] };
  expect(record.pageId).not.toBe(other);
  expect(record.earlier).toBeUndefined();
});

it('removal clears what a build that never finished left behind', async () => {
  loseCreate((r) => r.path === '/wiki/api/v2/pages');
  await build();
  expect(kvPrefix('pack:')).toHaveLength(1);
  expect((await runRemoval()).status).toBe('done');
  expect(kvPrefix('pack:')).toEqual([]);
}, 30_000);

it('a pack built while the demo is removed leaves nothing on record', async () => {
  const g = gate();
  const key = `pack:${item().id}`;
  let first = true;
  kvHooks.push(async (op, k) => { if (first && op === 'set' && k === key) { first = false; await g.hold(); } });
  const run = build();
  await g.arrived;
  await runRemoval();
  g.open();
  await run;
  expect(kvPrefix('pack:')).toEqual([]);
}, 30_000);

describe("MEET-1: a pack built by somebody who cannot open a cited page", () => {
  it('keeps every word of its own, and still matches the evidence for everybody', async () => {
    const policies = [...pages].filter(([, p]) => /Refund/.test(p.title));
    expect(policies.length).toBeGreaterThan(0);
    for (const [, p] of policies) p.title = 'Refund Policy';
    await invoke(panelHandler, 'collectAgain', {}, context());
    const open = await build();
    expect(open.result!.ok).toBe(true);
    // A page's address ends in its title, so that part alone is left out for a builder who cannot open it.
    const text = (id: string) => pages.get(id)!.body!.replace(/Built [^ ]+ by/, 'Built then by').replace(/(\/pages\/\d+)\/Refund\+Policy/g, '$1');
    const first = open.result!.pack!.pageId;
    store.delete(`pack:${item().id}`);
    httpHooks.unshift((r) => (r.as === 'user' && policies.some(([id]) => r.path.startsWith(`/wiki/api/v2/pages/${id}`)) ? reply(404, {}) : undefined));
    const closed = await build();
    expect(text(closed.result!.pack!.pageId)).toBe(text(first));
    expect(await shownPack()).toMatchObject({ matches: true });
    httpHooks.shift();
    expect(await shownPack()).toMatchObject({ matches: true });
  });
});
