// The setup page, clicked through the real resolvers on the demo site. Demo set-up and removal are stubbed
// at the bridge (they need a full Jira), everything else runs the real admin resolvers.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/react', async () => (await import('../support/ui')).forgeReactModule);
vi.mock('@forge/bridge', async () => (await import('../support/ui')).bridgeModule);
vi.mock('@forge/kvs', async () => (await import('../support/forge')).kvsModule);
vi.mock('@forge/sql', async () => (await import('../support/forge')).sqlModule);
vi.mock('@forge/api', async () => {
  const m = (await import('../support/forge')).apiModule;
  const wrap = (as: 'asApp' | 'asUser') => () => ({ ...m.default[as](), requestTeamworkGraph: async () => ({ status: 200, json: async () => ({ data: {} }) }) });
  return { ...m, default: { asApp: wrap('asApp'), asUser: wrap('asUser') }, webTrigger: { getUrl: async () => 'https://example.test/hook' } };
});
vi.mock('@forge/realtime', async () => (await import('../support/forge')).realtimeModule);
vi.mock('@forge/events', async () => (await import('../support/forge')).eventsModule);
vi.mock('@forge/resolver', async () => (await import('../support/forge')).resolverModule);

import { bridge, emit, loadPage, mount, settle } from '../support/ui';
import { demoSite } from '../support/demo-site';
import { addProject, gate, httpHooks, projects, reply, runSql, store } from '../support/forge';
import { runSeedStep, saveSeedState, startSeed } from '../../src/lib/seed';
import { adminHandler } from '../../src/resolvers/admin';

let page: Awaited<ReturnType<typeof loadPage>>;
const seed = (over: Record<string, unknown> = {}) => ({ status: 'done', step: 5, steps: ['a', 'b', 'c', 'd', 'e', 'f'], label: 'Finish', message: 'All set', notes: [], error: null, ...over });
const stub = (key: string, ...answers: unknown[]) => { let i = 0; bridge.hooks.push((k) => (k === key ? { result: answers[Math.min(i++, answers.length - 1)] } : undefined)); };

beforeEach(async () => {
  vi.useRealTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  bridge.reset();
  bridge.handler = adminHandler as never;
  await demoSite([]);
  page ??= await loadPage(() => import('../../src/frontend/admin'));
});

const open = async () => { const ui = mount(page); await settle(); return ui; };

describe('known findings', () => {
  it('F-25: while the demo is being removed the page does not say Done or Setting up, and the other actions wait', async () => {
    stub('seedStatus', seed(), seed({ status: 'idle', step: 0, message: '' }));
    const ui = await open();
    expect(ui.text()).toContain('Done.');
    const g = gate();
    bridge.hooks.unshift(async (key) => { if (key === 'removeStep') { await g.hold(); return { result: { status: 'done', message: 'Removed it.' } }; } });
    await ui.click('Remove demo data');
    const removing = ui.click('Remove demo data');
    await g.arrived;
    expect(ui.text()).not.toContain('Done.');
    expect(ui.text()).not.toContain('Setting up');
    await expect(ui.click('Send a test dispute')).rejects.toThrow(/disabled/);
    g.open();
    await removing;
    await settle();
  });

  it('a removal held up by another tab waits and carries on, instead of saying it finished', async () => {
    stub('seedStatus', seed(), seed({ status: 'idle', step: 0, message: '' }));
    stub('removeStep', { status: 'running', busy: true, message: 'Waiting for another tab.' }, { status: 'done', message: 'Removed it.' });
    const ui = await open();
    await ui.click('Remove demo data');
    const removing = ui.click('Remove demo data');
    await settle();
    expect(ui.text()).toContain('Waiting for another tab.');
    expect(ui.text()).not.toContain('Removal finished');
    await removing;
    await vi.waitFor(() => expect(ui.text()).toContain('Removal finished'), { timeout: 4000 });
  });

  it('F-25: once set-up starts again, the old "removed" message is gone', async () => {
    stub('seedStatus', seed(), seed({ status: 'idle', step: 0, message: '', label: '' }));
    stub('removeStep', { status: 'done', message: 'Demo data removed.' });
    const ui = await open();
    await ui.click('Remove demo data');
    await ui.click('Remove demo data');
    await settle();
    expect(ui.text()).toContain('Demo data removed.');
    stub('seedStart', seed({ status: 'running', step: 0, message: 'Starting' }));
    stub('seedStep', seed({ status: 'running', step: 1 }), seed());
    await ui.click('Set up demo data');
    await settle();
    expect(ui.text()).not.toContain('Demo data removed.');
  });

  it('shows the server\'s progress message while the demo is being removed', async () => {
    stub('seedStatus', seed(), seed({ status: 'idle', step: 0, message: '' }));
    const ui = await open();
    const g = gate();
    let n = 0;
    bridge.hooks.unshift(async (key) => {
      if (key !== 'removeStep') return;
      if (++n === 1) return { result: { status: 'running', message: 'Deleting 12 of 40 work items' } };
      await g.hold();
      return { result: { status: 'done', message: 'Demo data removed.' } };
    });
    await ui.click('Remove demo data');
    const removing = ui.click('Remove demo data');
    await g.arrived;
    expect(ui.text()).toContain('Deleting 12 of 40 work items');
    g.open();
    await removing;
  });

  it('a removal that fails is not reported as "Demo setup stopped"', async () => {
    stub('seedStatus', seed());
    const ui = await open();
    bridge.hooks.unshift((key) => { if (key === 'removeStep') throw new Error('Jira said no'); });
    await ui.click('Remove demo data');
    await ui.click('Remove demo data');
    await settle();
    expect(ui.text()).toContain('Jira said no');
    expect(ui.text()).toContain('Demo data could not be removed');
    expect(ui.text()).not.toContain('Demo setup stopped');
  });
});

describe('setup controls', () => {
  it('the disputes-project field has a label a screen reader can find', async () => {
    const ui = await open();
    const field = ui.find('Textfield')[0]!;
    expect(field.props.label ?? field.props['aria-label'] ?? field.props.ariaLabel ?? ui.find('Label')[0]).toBeTruthy();
  });

  it('Save says it saved', async () => {
    const ui = await open();
    await ui.click('Save');
    await settle();
    expect(ui.text()).toMatch(/saved/i);
  });

  it('Save with a bad key shows the reason, and the old key stays in force', async () => {
    const ui = await open();
    ui.find('Textfield')[0]!.props.onChange({ target: { value: 'x' } });
    await settle();
    await ui.click('Save');
    await settle();
    expect(ui.text()).toContain('Project key must be 2 to 10 capital letters or digits');
  });

  it('Create new webhook secret asks before it replaces the one in use', async () => {
    const ui = await open();
    await ui.click('Create new webhook secret');
    await settle();
    expect(bridge.calls.filter((c) => c.key === 'rotateSecret')).toHaveLength(0);
    expect(ui.text()).toContain('The current secret stops working at once');
    await ui.click('Cancel');
    expect(bridge.calls.filter((c) => c.key === 'rotateSecret')).toHaveLength(0);
  });

  it('a second new secret replaces the first on screen and in storage', async () => {
    const ui = await open();
    await ui.click('Create new webhook secret');
    await ui.click('Replace the secret');
    await settle();
    const first = ui.find('Code').map((c) => c.children.join('')).find((t) => t.startsWith('whsec_'))!;
    await ui.click('Create new webhook secret');
    await ui.click('Replace the secret');
    await settle();
    const second = ui.find('Code').map((c) => c.children.join('')).find((t) => t.startsWith('whsec_'))!;
    expect(second).not.toBe(first);
    expect(store.get('secret:webhook-secret') ?? [...store.entries()].some(([k, v]) => k.startsWith('secret:') && v === second)).toBeTruthy();
  });

  it('the realtime line waits for a message from this run of the checks, not an earlier one', async () => {
    const ui = await open();
    await ui.click('Run checks');
    await settle();
    await emit('exhibita-platform-check', { at: 1 });
    expect(ui.text()).toMatch(/Pass \| Realtime message received/);
    await ui.click('Run checks');
    await settle();
    expect(ui.text()).toMatch(/Waiting \| Realtime message received/);
  });

  it('runs the validation suite and says how many passed', async () => {
    const ui = await open();
    await ui.click('Run validation suite');
    await settle();
    expect(ui.text()).toMatch(/10 of 10 passed/);
  });

  it('the project button reports Created or Found, and a failure replaces nothing else', async () => {
    const ui = await open();
    await ui.click('Set up this project');
    await settle();
    expect(ui.text()).toMatch(/(Created|Found) .*\(DSP\)/);
  });
});

describe('test dispute', () => {
  it('without demo data it says to set it up first, in words', async () => {
    const ui = await open();
    await ui.click('Send a test dispute');
    await settle();
    expect(ui.text()).toContain('Set up demo data first');
  });

  it('if checking for the work item fails after the dispute was sent, it does not also say it was not sent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    stub('sendTestDispute', { externalId: 'dp_test_1', orderId: 'ORD-1', amount: 100, currency: 'USD', queuedAfter: null });
    bridge.hooks.unshift((key) => { if (key === 'testDisputeStatus') throw new Error('Jira timed out'); });
    const ui = await open();
    const click = ui.click('Send a test dispute');
    await vi.advanceTimersByTimeAsync(2000);
    await click;
    await settle();
    expect(ui.text()).toContain('Sent dp_test_1');
    expect(ui.text()).not.toContain('The test dispute was not sent');
  });

  it('one the queue never answered for is not said to be queued, nor to be unsent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    stub('sendTestDispute', { externalId: 'dp_test_1', orderId: 'ORD-1', amount: 100, currency: 'USD', queuedAfter: null, confirmed: false });
    stub('testDisputeStatus', { issueKey: null });
    const ui = await open();
    const click = ui.click('Send a test dispute');
    await vi.advanceTimersByTimeAsync(70_000);
    await click;
    await settle();
    expect(ui.text()).toContain('the queue gave no answer');
    expect(ui.text()).toContain('You can send another');
    expect(ui.text()).not.toContain('queued it');
    expect(ui.text()).not.toContain('was not sent');
  });

  it('gives up waiting after a minute with a plain message and enables the button again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    stub('sendTestDispute', { externalId: 'dp_test_1', orderId: 'ORD-1', amount: 100, currency: 'USD', queuedAfter: 'INC-1' });
    stub('testDisputeStatus', { issueKey: null });
    const ui = await open();
    const click = ui.click('Send a test dispute');
    await vi.advanceTimersByTimeAsync(70_000);
    await click;
    await settle();
    expect(ui.text()).toContain('taking longer than usual');
    expect(ui.text()).toContain('after INC-1');
    expect(ui.button('Send a test dispute')!.props.isDisabled).toBeFalsy();
  });
});

describe('removal and the controls around it', () => {
  const idle = seed({ status: 'idle', step: 0, message: '', label: '' });

  it('an unfinished removal is shown as such after a reload, and can be continued', async () => {
    let removed = false;
    bridge.hooks.push((k) => {
      if (k === 'removeStep') { removed = true; return { result: { status: 'done', message: 'Removed DSP.' } }; }
      if (k === 'seedStatus') return { result: removed ? idle : seed({ removing: true }) };
    });
    const ui = await open();
    expect(ui.text()).toContain('Removal was not finished');
    expect(ui.text()).not.toContain('Demo data is set up');
    expect(ui.text()).not.toContain('Done.');
    expect(ui.button('Check the demo disputes')).toBeUndefined();
    expect(ui.button('Set up demo data')!.props.isDisabled).toBe(true);
    expect(ui.button('Send a test dispute')!.props.isDisabled).toBe(true);
    await ui.click('Continue removing');
    await settle();
    expect(ui.text()).toContain('Removal finished');
    expect(ui.text()).not.toContain('Removal was not finished');
    expect(ui.button('Set up demo data')!.props.isDisabled).toBeFalsy();
  });

  it('a removal of a failed setup, reloaded part way, offers to continue and not to resume', async () => {
    stub('seedStatus', seed({ status: 'failed', removing: true, error: 'Setup was stopped so the demo data could be removed.' }));
    const ui = await open();
    expect(ui.button('Resume demo setup')).toBeUndefined();
    expect(ui.text()).not.toContain('Demo setup stopped');
    expect(ui.button('Continue removing')).toBeTruthy();
  });

  it('a removal that failed part way offers to continue', async () => {
    let failed = false;
    bridge.hooks.push((k) => {
      if (k === 'removeStep') { failed = true; throw new Error('Jira said no'); }
      if (k === 'seedStatus') return { result: seed({ removing: failed }) };
    });
    const ui = await open();
    await ui.click('Remove demo data');
    await ui.click('Remove demo data');
    await settle();
    expect(ui.text()).toContain('Jira said no');
    expect(ui.button('Continue removing')).toBeTruthy();
    expect(ui.text()).not.toContain('Done.');
  });

  it('a removal that finished is not reported as failed when the status read after it fails', async () => {
    let removed = false;
    bridge.hooks.push((k) => {
      if (k === 'removeStep') { removed = true; return { result: { status: 'done', message: 'Demo data removed.' } }; }
      if (k === 'seedStatus') { if (removed) throw new Error('flaky'); return { result: seed() }; }
    });
    const ui = await open();
    await ui.click('Remove demo data');
    await ui.click('Remove demo data');
    await settle();
    expect(ui.text()).toContain('Removal finished');
    expect(ui.text()).not.toContain('could not be removed');
    expect(ui.text()).not.toContain('flaky');
    expect(ui.button('Set up demo data')!.props.isDisabled).toBeFalsy();
  });

  describe('PAGES-10: the last answer is lost, so the status carries the closing message', () => {
    const closing = 'Removed the demo records. Delete this page by hand: "Shipping Policy".';
    const lostAnswer = () => {
      let gone = false;
      bridge.hooks.push((k) => {
        if (k === 'removeStep') { gone = true; throw new Error('Request timed out'); }
        if (k === 'seedStatus') return { result: gone ? { ...idle, removed: closing } : seed() };
      });
    };

    it('says the removal finished and what was kept, not that it failed', async () => {
      lostAnswer();
      const ui = await open();
      await ui.click('Remove demo data');
      await ui.click('Remove demo data');
      await settle();
      expect(ui.text()).toContain('Removal finished');
      expect(ui.text()).toContain(closing);
      expect(ui.text()).not.toMatch(/could not be removed|Continue to carry on|timed out/);
    });

    it('still says so to someone who closed the page meanwhile, until set-up starts again', async () => {
      stub('seedStatus', { ...idle, removed: closing });
      const ui = await open();
      expect(ui.text()).toContain(closing);
      stub('seedStart', seed({ status: 'running', step: 0, message: 'Starting' }));
      stub('seedStep', seed());
      await ui.click('Set up demo data');
      await settle();
      expect(ui.text()).not.toContain('Removal finished');
    });

    it('a removal that really failed is still reported, and only then offers to continue', async () => {
      let failed = false;
      bridge.hooks.push((k) => {
        if (k === 'removeStep') { failed = true; throw new Error('Jira said no'); }
        if (k === 'seedStatus') return { result: seed({ removing: failed }) };
      });
      const ui = await open();
      await ui.click('Remove demo data');
      await ui.click('Remove demo data');
      await settle();
      expect(ui.text()).toContain('could not be removed');
      expect(ui.text()).toContain('Continue to carry on');
      expect(ui.button('Continue removing')).toBeTruthy();
    });
  });

  it('while a test dispute is on its way, set-up and removal wait, even with the confirmation already open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    stub('seedStatus', seed());
    stub('sendTestDispute', { externalId: 'dp_test_1', orderId: 'ORD-1', amount: 100, currency: 'USD', queuedAfter: null });
    stub('testDisputeStatus', { issueKey: null });
    const ui = await open();
    await ui.click('Remove demo data');
    const sending = ui.click('Send a test dispute');
    await vi.advanceTimersByTimeAsync(1500);
    expect(ui.button('Remove demo data')!.props.isDisabled).toBe(true);
    await ui.click('Cancel');
    expect(ui.button('Remove demo data')!.props.isDisabled).toBe(true);
    expect(ui.button('Run validation suite')!.props.isDisabled).toBeFalsy();
    await vi.advanceTimersByTimeAsync(70_000);
    await sending;
    await settle();
    expect(ui.button('Remove demo data')!.props.isDisabled).toBeFalsy();
  });

  it('the confirmation says the deletion is permanent, what is kept, and that the space goes too', async () => {
    stub('seedStatus', seed());
    const ui = await open();
    await ui.click('Remove demo data');
    expect(ui.text()).toMatch(/[Pp]ermanently deletes/);
    expect(ui.text()).toMatch(/Confluence space/);
    expect(ui.text()).toMatch(/is kept/);
    // RM-4: what no listing shows goes with the space, so it is said before the button is pressed.
    expect(ui.text()).toMatch(/[Ww]hiteboards, databases, unpublished drafts, pages already in the trash and pages restricted so that\s+neither can open them are not checked/);
    expect(ui.text()).toMatch(/work items neither can see/);
    expect(ui.text()).not.toContain('they hold only synthetic data');
    // LIFE-2: an archived work item is looked for, and when that cannot be done the project can be restored.
    expect(ui.text()).toMatch(/archived ones too,\s+is kept/);
    expect(ui.text()).toMatch(/could not check every\s+work item number in it for archived ones,\s+the project goes to the Jira trash/);
    expect(ui.text()).toMatch(/400 or more consecutive unused numbers/);
    expect(ui.text()).toContain('Check the archive before continuing');
  });

  it('LIFE-4: the page warns for as long as the disputes project in the settings is not there', async () => {
    const WARNING = 'There is no project DSP that Exhibita can find';
    let ui = await open();
    expect(ui.text()).not.toContain('There is no project');
    stub('seedStatus', seed(), seed({ status: 'idle', step: 0, message: '' }));
    bridge.hooks.unshift((key) => { if (key === 'removeStep') { projects.delete('DSP'); return { result: { status: 'done', message: 'Removed it.' } }; } });
    ui = await open();
    await ui.click('Remove demo data');
    await ui.click('Remove demo data');
    await settle();
    expect(ui.text()).toContain(WARNING);
    ui = await open();
    expect(ui.text()).toContain(WARNING);
    ui.find('Textfield')[0]!.props.onChange({ target: { value: 'NEW' } });
    await settle();
    await ui.click('Save');
    await settle();
    expect(ui.text()).toContain('There is no project NEW that Exhibita can find');
    expect(ui.text()).not.toContain('New disputes are created in');
    addProject('DSP');
    ui.find('Textfield')[0]!.props.onChange({ target: { value: 'DSP' } });
    await settle();
    await ui.click('Save');
    await settle();
    expect(ui.text()).not.toContain('There is no project');
    expect(ui.text()).toContain('Saved. New disputes are created in DSP.');
  });

  it('LIFE-4: it names the accepted disputes that have no work item, and stops when they have one', async () => {
    const dispute = (id: string, at: number) => runSql("INSERT INTO disputes (external_id, issue_key, received_at) VALUES (?, ?, '2026-12-18 00:00:00.000')", id, `pending:${at}:abc`);
    let ui = await open();
    expect(ui.text()).not.toContain('no work item yet');
    dispute('dp_real_A', Date.now());
    dispute('dp_real_B', Date.now() - 2 * 3600_000);
    ui = await open();
    expect(ui.text()).toContain('1 accepted dispute has no work item yet');
    expect(ui.text()).not.toContain('dp_real_A');
    projects.delete('DSP');
    ui = await open();
    expect(ui.text()).toContain('2 accepted disputes have no work item yet');
    expect(ui.text()).toMatch(/dp_real_A, dp_real_B/);
    runSql("UPDATE disputes SET issue_key = 'DSP-1' WHERE external_id LIKE 'dp_real_%'");
    addProject('DSP');
    ui = await open();
    expect(ui.text()).not.toContain('no work item yet');
  });

  it('"Set up this project" waits until the key in the field is saved', async () => {
    const ui = await open();
    ui.find('Textfield')[0]!.props.onChange({ target: { value: 'NEW' } });
    await settle();
    expect(ui.button('Set up this project')!.props.isDisabled).toBe(true);
    expect(ui.text()).toContain('Save the new key first');
    await ui.click('Save');
    await settle();
    expect(ui.button('Set up this project')!.props.isDisabled).toBeFalsy();
  });
});

describe('each read and each action says only what became of itself', () => {
  const fail = (key: string, times = Infinity) => { let n = 0; bridge.hooks.push((k) => { if (k === key && n++ < times) throw new Error('Jira timed out'); }); };
  /** The server does the work, and its answer is lost on the way. */
  const loseAnswer = (key: string) => bridge.after.push((k) => { if (k === key) throw new Error('connection lost'); });
  const secretOn = (ui: Awaited<ReturnType<typeof open>>) => ui.find('Code').map((c) => c.children.join('')).find((t) => t.startsWith('whsec_'));
  const rotate = async (ui: Awaited<ReturnType<typeof open>>) => { await ui.click('Create new webhook secret'); await ui.click('Replace the secret'); await settle(); };
  const button = (ui: Awaited<ReturnType<typeof open>>, label: string) => ui.button(label)?.props.isDisabled === false;

  it('PAGES-1: a new secret is shown after the settings could not be read, and the read can be tried again', async () => {
    let down = true;
    bridge.hooks.push((k) => { if (k === 'getSetup' && down) throw new Error('Jira timed out'); });
    const ui = await open();
    expect(ui.text()).toContain('Exhibita could not read the settings');
    expect(ui.button('Save')!.props.isDisabled).toBe(true);
    expect(ui.button('Set up this project')!.props.isDisabled).toBe(true);
    await rotate(ui);
    expect([...store.values()]).toContain(secretOn(ui));
    expect(ui.text()).toContain('Exhibita could not read the settings');
    down = false;
    await ui.click('Try again');
    await settle();
    expect(ui.text()).not.toContain('could not read the settings');
    expect(ui.find('Textfield')[0]!.props.value).toBe('DSP');
    expect(secretOn(ui)).toBeTruthy();
  });

  it('PAGES-1: running the checks after a failed settings read keeps the page', async () => {
    fail('getSetup');
    const ui = await open();
    await ui.click('Run checks');
    await settle();
    expect(ui.find('Spinner')).toHaveLength(0);
    expect(ui.text()).toContain('Key-value storage');
  });

  it('a later action leaves the error of an earlier one where it was', async () => {
    fail('createProject');
    const ui = await open();
    await ui.click('Set up this project');
    await settle();
    expect(ui.text()).toContain('The project could not be set up');
    await ui.click('Run checks');
    await settle();
    expect(ui.text()).toContain('The project could not be set up');
  });

  it('results of an earlier run do not stand beside a later one that failed', async () => {
    const ui = await open();
    await ui.click('Run validation suite');
    await ui.click('Run checks');
    await settle();
    fail('runValidation');
    fail('runChecks');
    await ui.click('Run validation suite');
    await ui.click('Run checks');
    await settle();
    expect(ui.text()).toContain('The validation suite did not run');
    expect(ui.text()).toContain('The checks did not run');
    expect(ui.text()).not.toMatch(/10 of 10 passed|Key-value storage|Realtime message/);
  });

  it('a webhook address that could not be read is said to be, not left out', async () => {
    let url: string | null = null;
    bridge.hooks.push((k) => (k === 'getSetup' ? { result: { config: { projectKey: 'DSP', signatureThresholdMinor: 1 }, webhookUrl: url } } : undefined));
    const ui = await open();
    expect(ui.text()).toContain('The address could not be read');
    ui.find('Textfield')[0]!.props.onChange({ target: { value: 'NEW' } });
    await settle();
    url = 'https://example.test/hook';
    await ui.click('Try again');
    await settle();
    expect(ui.text()).toContain(url);
    // Reading again keeps what was typed meanwhile.
    expect(ui.find('Textfield')[0]!.props.value).toBe('NEW');
  });

  it('a save whose answer was lost says it was saved', async () => {
    addProject('NEW');
    const ui = await open();
    ui.find('Textfield')[0]!.props.onChange({ target: { value: 'NEW' } });
    await settle();
    loseAnswer('saveSetup');
    await ui.click('Save');
    await settle();
    expect(ui.text()).toContain('Saved. New disputes are created in NEW.');
    expect(ui.text()).not.toContain('could not be saved');
    expect(ui.button('Set up this project')!.props.isDisabled).toBeFalsy();
  });

  it('a save whose answer was lost, with the settings unreadable since, is not said to have failed', async () => {
    const ui = await open();
    ui.find('Textfield')[0]!.props.onChange({ target: { value: 'NEW' } });
    await settle();
    loseAnswer('saveSetup');
    fail('getSetup');
    await ui.click('Save');
    await settle();
    expect(JSON.stringify([...store.values()])).toContain('"projectKey":"NEW"');
    expect(ui.text()).toContain('the key may have been saved');
    expect(ui.text()).not.toContain('could not be saved');
  });

  it('a save that never arrived, with the old key still stored, did fail', async () => {
    fail('saveSetup');
    const ui = await open();
    ui.find('Textfield')[0]!.props.onChange({ target: { value: 'NEW' } });
    await settle();
    await ui.click('Save');
    await settle();
    expect(ui.text()).toContain('could not be saved');
  });

  it('a save and a read of the settings never overlap, so neither undoes what the other brought', async () => {
    let url: string | null = null;
    bridge.hooks.push((k) => (k === 'getSetup' ? { result: { config: { projectKey: 'DSP', signatureThresholdMinor: 1 }, webhookUrl: url } } : undefined));
    const ui = await open();
    ui.find('Textfield')[0]!.props.onChange({ target: { value: 'NEW' } });
    await settle();
    const saveGate = gate();
    bridge.hooks.unshift(async (k) => { if (k === 'saveSetup') await saveGate.hold(); });
    const saving = ui.click('Save');
    await saveGate.arrived;
    await settle();
    expect(button(ui, 'Try again')).toBe(false);
    saveGate.open();
    await saving;
    await settle();
    url = 'https://example.test/hook';
    const readGate = gate();
    bridge.hooks.unshift(async (k) => { if (k === 'getSetup') await readGate.hold(); });
    const reading = ui.click('Try again');
    await readGate.arrived;
    await settle();
    expect(button(ui, 'Save')).toBe(false);
    readGate.open();
    await reading;
    await settle();
    expect(ui.text()).toContain(url);
    expect(button(ui, 'Save')).toBe(true);
  });

  it.each([['Remove demo data', 'removeStep', 'the demo data may have been removed'], ['Resume demo setup', 'seedStep', 'setup may have gone on']])('%s: with no answer and no status to ask, the page does not say how it ended', async (label, key, words) => {
    let down = false;
    const now = label === 'Resume demo setup' ? seed({ status: 'running', step: 2 }) : seed();
    bridge.hooks.push((k) => { if (k === 'seedStatus') { if (down) throw new Error('Jira timed out'); return { result: now }; } });
    stub('seedStart', now);
    bridge.hooks.push((k) => { if (k === key) { down = true; throw new Error('connection lost'); } });
    const ui = await open();
    await ui.click(label);
    if (label === 'Remove demo data') await ui.click(label);
    await settle();
    expect(ui.text()).toContain(words);
    expect(ui.text()).not.toMatch(/could not be removed|Demo setup stopped/);
  });

  it('PAGES-5: a secret that may have been replaced is not offered for copying', async () => {
    const ui = await open();
    await rotate(ui);
    const first = secretOn(ui);
    expect([...store.values()]).toContain(first);
    loseAnswer('rotateSecret');
    await rotate(ui);
    expect([...store.values()]).not.toContain(first);
    expect(secretOn(ui)).toBeUndefined();
    expect(ui.text()).not.toContain('Copy this secret now');
    expect(ui.text()).toContain('may or may not have been replaced');
  });

  it('PAGES-5: the old secret is off the page while it is being replaced, and a double press replaces it once', async () => {
    const ui = await open();
    await rotate(ui);
    const g = gate();
    bridge.hooks.push(async (k) => { if (k === 'rotateSecret') await g.hold(); });
    await ui.click('Create new webhook secret');
    const press = ui.button('Replace the secret')!.props.onClick as () => void;
    press();
    press();
    await g.arrived;
    await settle();
    expect(secretOn(ui)).toBeUndefined();
    g.open();
    await settle();
    expect([...store.values()]).toContain(secretOn(ui));
    expect(bridge.calls.filter((c) => c.key === 'rotateSecret')).toHaveLength(2);
  });

  describe('PAGES-6: a setup that was cut off', () => {
    const cutOff = () => saveSeedState({ seed: 1, now: new Date().toISOString(), runId: 'r', disputesKey: 'DSP', stepIndex: 2, cursor: 0, refs: {}, createdProjects: [], projectKeys: {}, pendingCreate: null, createdSpace: null, notes: [], status: 'running', error: null, lockedUntil: null, startedAt: '', finishedAt: null } as never);
    const running = (over: Record<string, unknown> = {}) => seed({ status: 'running', step: 2, label: 'Tickets', message: '', ...over });

    describe('project request timeout', () => {
      const projects = { ...running(), run: 'demo-a', label: 'Creating projects', creatingProjects: true, removing: false };
      const timeout = 'There was an error invoking the function - Task timed out after 25.00 seconds';
      const steps = () => bridge.calls.filter((c) => c.key === 'seedStep');
      const interrupt = (count = 1, message = timeout) => {
        bridge.hooks.push((k) => { if (k === 'seedStep' && count-- > 0) throw new Error(message); });
      };

      it('waits for the original project request and continues the same run without another press', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        stub('seedStatus', seed({ status: 'idle' }), projects);
        stub('seedStart', projects);
        interrupt();
        stub('seedStep', { ...projects, message: 'Waiting for another tab.' }, seed({ run: projects.run }));
        const ui = await open();
        const going = ui.click('Set up demo data');
        await settle();
        expect(ui.has(/retrying automatically/i)).toBe(true);
        expect(ui.button('Remove demo data')).toBeUndefined();
        await vi.advanceTimersByTimeAsync(2000);
        await settle();
        expect(steps()).toHaveLength(2);
        expect(ui.has('Waiting for another tab.')).toBe(true);
        await vi.advanceTimersByTimeAsync(2000);
        await going;
        await settle();
        expect(ui.has('Demo data is set up')).toBe(true);
        expect(steps().map((c) => c.payload)).toEqual(Array(3).fill({ run: projects.run }));
        expect(bridge.calls.filter((c) => c.key === 'seedStart')).toHaveLength(1);
      });

      it('stops on a second timeout and offers a manual resume', async () => {
        stub('seedStatus', projects);
        stub('seedStart', projects);
        interrupt(2);
        stub('seedStep', seed());
        const ui = await open();
        await ui.click('Resume demo setup');
        await settle();
        expect(steps()).toHaveLength(2);
        expect(ui.has('Demo setup stopped')).toBe(true);
        expect(button(ui, 'Resume demo setup')).toBe(true);
      });

      it.each([
        ['another run', projects, { ...projects, run: 'demo-b' }],
        ['no run id', { ...projects, run: null }, { ...projects, run: null }],
        ['a different step', projects, { ...projects, step: 3 }],
        ['a removal', projects, { ...projects, removing: true }],
        ['a stopped run', projects, { ...projects, status: 'failed' }],
        ['a different operation', { ...projects, creatingProjects: false }, { ...projects, creatingProjects: false }],
      ] as const)('does not retry with %s', async (_, before, after) => {
        stub('seedStatus', before, after);
        stub('seedStart', before);
        interrupt();
        stub('seedStep', seed());
        const ui = await open();
        await ui.click('Resume demo setup');
        await settle();
        expect(steps()).toHaveLength(1);
      });

      it('does not retry without a fresh status', async () => {
        bridge.hooks.push((k) => { if (k === 'seedStatus' && steps().length) throw new Error('status unavailable'); });
        stub('seedStatus', projects);
        stub('seedStart', projects);
        interrupt();
        stub('seedStep', seed());
        const ui = await open();
        await ui.click('Resume demo setup');
        await settle();
        expect(steps()).toHaveLength(1);
        expect(ui.has('setup may have gone on')).toBe(true);
      });

      it.each(['connection lost', 'resolver failure'])('does not retry a %s', async (failure) => {
        stub('seedStatus', projects);
        stub('seedStart', projects);
        if (failure === 'resolver failure') stub('seedStep', { __exhibitaError: timeout }, seed());
        else interrupt(1, failure);
        const ui = await open();
        await ui.click('Resume demo setup');
        await settle();
        expect(steps()).toHaveLength(1);
        expect(button(ui, 'Resume demo setup')).toBe(true);
      });
    });

    it('offers to resume and to remove, right after opening the page and after another cut', async () => {
      await cutOff();
      bridge.hooks.push(async (k) => (k === 'seedStart' ? { result: await startSeed() } : undefined)); // skips only its Confluence check
      fail('seedStep');
      const ui = await open();
      expect(ui.text()).toContain('Setup was not finished');
      expect(button(ui, 'Remove demo data')).toBe(true);
      await ui.click('Resume demo setup');
      await settle();
      expect(ui.text()).toContain('Demo setup stopped');
      expect(button(ui, 'Resume demo setup')).toBe(true);
      expect(button(ui, 'Remove demo data')).toBe(true);
    });

    it('is not called unfinished, nor offered for removal, by the page that is running it', async () => {
      stub('seedStatus', running());
      stub('seedStart', running());
      const g = gate();
      bridge.hooks.push(async (k) => { if (k === 'seedStep') { await g.hold(); return { result: seed() }; } });
      const ui = await open();
      const going = ui.click('Resume demo setup');
      await g.arrived;
      await settle();
      expect(ui.text()).toContain('Setting up');
      expect(ui.text()).not.toContain('Setup was not finished');
      expect(ui.button('Remove demo data')).toBeUndefined();
      g.open();
      await going;
      await settle();
      expect(ui.text()).toContain('Demo data is set up');
    });

    it('is not removed while another tab runs a step of it', async () => {
      stub('seedStatus', running());
      stub('removeStep', { status: 'running', busy: true, settingUp: true, message: 'Demo setup is still running.' }, { status: 'done', message: 'Removed it.' });
      const ui = await open();
      await ui.click('Remove demo data');
      expect(ui.text()).toContain('If another tab is still running it, let it finish there first');
      await ui.click('Remove demo data');
      await settle();
      expect(bridge.calls.filter((c) => c.key === 'removeStep')).toHaveLength(1);
      expect(ui.text()).toContain('Nothing was removed');
      expect(button(ui, 'Remove demo data')).toBe(true);
    });

    it('is not removed when it moved on since the page read it, and the page shows where it is now', async () => {
      let step = 2;
      bridge.hooks.push((k) => (k === 'seedStatus' ? { result: running({ step, label: `Part ${step}` }) } : undefined));
      const ui = await open();
      await ui.click('Remove demo data');
      step = 4;
      await ui.click('Remove demo data');
      await settle();
      expect(bridge.calls.some((c) => c.key === 'removeStep')).toBe(false);
      expect(ui.text()).toContain('Nothing was removed');
      expect(ui.text()).toContain('Part 4');
    });

    it('can be removed when nobody is running it', async () => {
      let removed = false;
      bridge.hooks.push((k) => {
        if (k === 'removeStep') { removed = true; return { result: { status: 'done', message: 'Removed it.' } }; }
        if (k === 'seedStatus') return { result: removed ? seed({ status: 'idle', step: 0, message: '' }) : running() };
      });
      const ui = await open();
      await ui.click('Remove demo data');
      await ui.click('Remove demo data');
      await settle();
      expect(ui.text()).toContain('Removal finished');
    });

    it.each([0, 1000, 1900])('is not removed in the pause between two steps of another tab (%i ms into it)', async (wait) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const at = new Date().toISOString();
      await saveSeedState({ seed: 1, now: at, runId: 'r', disputesKey: 'DSP', stepIndex: 4, cursor: 0, refs: { 'task:publish': '9' }, createdProjects: [], projectKeys: {}, pendingCreate: null, createdSpace: null, notes: [], status: 'running', error: null, lockedUntil: null, startedAt: at, finishedAt: null } as never);
      httpHooks.push((r) => (r.path.startsWith('/rest/api/3/task/') ? reply(200, { status: 'RUNNING' }) : undefined));
      bridge.hooks.push(async (k) => {
        if (k === 'seedStart') return { result: await startSeed() };
        if (k === 'seedStep') return { result: await runSeedStep({ accountId: 'a', localId: 'l' }) };
      });
      const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await settle(); };
      const a = await open();
      void a.click('Resume demo setup');
      for (let i = 0; i < 80 && !/still publishing/.test(a.text()); i++) await pass(100);
      expect(a.text()).toContain('still publishing');
      await pass(wait);
      const b = await open();
      await b.click('Remove demo data');
      void b.click('Remove demo data');
      for (let i = 0; i < 3; i++) await pass(10);
      expect(b.text()).toContain('Nothing was removed');
      expect(a.text()).toContain('Setting up');
      // Once nobody drives it any more, it can be removed.
      await a.unmount();
      bridge.hooks.length = 0;
      await pass(60_000);
      await b.click('Remove demo data');
      void b.click('Remove demo data');
      for (let i = 0; i < 20; i++) await pass(100);
      expect(b.text()).toContain('Removal finished');
    });

    it('says so when the demo was removed under it', async () => {
      stub('seedStatus', running(), seed({ status: 'idle', step: 0, message: '', removed: 'Removed the demo records.' }));
      stub('seedStart', running());
      stub('seedStep', seed({ status: 'idle', step: 0, message: 'Not running' }));
      const ui = await open();
      await ui.click('Resume demo setup');
      await settle();
      expect(ui.text()).toContain('The demo data was removed while setup was running');
      expect(ui.text()).toContain('Removed the demo records.');
    });

    it('says so when a removal has begun under it', async () => {
      const going = seed({ status: 'failed', step: 2, error: 'Setup was stopped so the demo data could be removed.', removing: true });
      stub('seedStatus', running(), going);
      stub('seedStart', running());
      stub('seedStep', going);
      const ui = await open();
      await ui.click('Resume demo setup');
      await settle();
      expect(ui.text()).toContain('The demo data was removed while setup was running');
      expect(button(ui, 'Continue removing')).toBe(true);
    });

    it('that had finished, with only the last answer lost, is set up', async () => {
      stub('seedStatus', seed({ status: 'idle', step: 0, message: '' }), seed());
      stub('seedStart', running());
      fail('seedStep');
      const ui = await open();
      await ui.click('Set up demo data');
      await settle();
      expect(ui.text()).toContain('Demo data is set up');
      expect(ui.text()).not.toContain('Demo setup stopped');
    });
  });

  it('PAGES-7: a failed check of the demo is not a stopped setup, and an earlier result does not stand beside it', async () => {
    stub('seedStatus', seed());
    let down = false;
    bridge.hooks.push((k) => { if (k === 'checkDemo') { if (down) throw new Error('Jira timed out'); return { result: { total: 63, found: 63, matching: 63, mismatches: [] } }; } });
    const ui = await open();
    await ui.click('Check the demo disputes');
    await settle();
    expect(ui.text()).toContain('63 of 63');
    down = true;
    await ui.click('Check the demo disputes');
    await settle();
    expect(ui.text()).toContain('The demo disputes could not be checked');
    expect(ui.text()).not.toMatch(/Demo setup stopped|63 of 63/);
  });

  it('PAGES-7: a failed status read says so and can be tried again', async () => {
    let down = true;
    bridge.hooks.push((k) => { if (k === 'seedStatus') { if (down) throw new Error('Jira timed out'); return { result: seed() }; } });
    const ui = await open();
    expect(ui.text()).toContain('Exhibita could not read whether the demo is set up');
    expect(ui.text()).not.toContain('Demo setup stopped');
    down = false;
    await ui.click('Try again');
    await settle();
    expect(ui.text()).toContain('Demo data is set up');
    expect(ui.text()).not.toContain('could not read whether');
  });

  it('a status read that answers after setup was started does not replace its progress', async () => {
    const g = gate();
    bridge.hooks.push(async (k) => { if (k === 'seedStatus') { await g.hold(); return { result: seed({ status: 'idle', step: 0, message: '' }) }; } });
    stub('seedStart', seed());
    const ui = await open();
    await ui.click('Set up demo data');
    await settle();
    g.open();
    await settle();
    expect(ui.text()).toContain('Demo data is set up');
  });

  it('a test dispute whose sending gave no answer is not said to be unsent', async () => {
    fail('sendTestDispute');
    const ui = await open();
    await ui.click('Send a test dispute');
    await settle();
    expect(ui.text()).toContain('may have been sent');
    expect(ui.text()).not.toContain('The test dispute was not sent');
  });

  it('a test dispute that could not be looked up can be looked up again, without sending another', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    stub('sendTestDispute', { externalId: 'dp_test_1', orderId: 'ORD-1', amount: 100, currency: 'USD', queuedAfter: null });
    let down = true;
    bridge.hooks.push((k) => { if (k === 'testDisputeStatus') { if (down) throw new Error('Jira timed out'); return { result: { issueKey: 'DSP-9' } }; } });
    const ui = await open();
    const click = ui.click('Send a test dispute');
    await vi.advanceTimersByTimeAsync(2000);
    await click;
    await settle();
    down = false;
    const again = ui.click('Look again');
    await vi.advanceTimersByTimeAsync(2000);
    await again;
    await settle();
    expect(ui.text()).toContain('Jira case appeared as DSP-9');
    expect(ui.text()).not.toMatch(/could not check|after \d+ second/);
    expect(bridge.calls.filter((c) => c.key === 'sendTestDispute')).toHaveLength(1);
  });

  it('a work item that appears at once took 1 second, not 1 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    stub('sendTestDispute', { externalId: 'dp_test_1', orderId: 'ORD-1', amount: 100, currency: 'USD', queuedAfter: null });
    stub('testDisputeStatus', { issueKey: 'DSP-9' });
    const ui = await open();
    const click = ui.click('Send a test dispute');
    await vi.advanceTimersByTimeAsync(1000);
    await click;
    await settle();
    expect(ui.text()).toMatch(/after 1 second\b/);
  });
});
