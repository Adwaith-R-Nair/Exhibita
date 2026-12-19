// A small harness to click through the three pages. @forge/react is a reconciler with no DOM, so the tests
// mock it with plain host components (below) and render with react-test-renderer. @forge/bridge is mocked
// so invoke() runs the REAL resolver handlers against the in-memory site in support/forge.ts.
//
// In a test file, before importing anything else:
//   vi.mock('@forge/react', async () => (await import('../support/ui')).forgeReactModule);
//   vi.mock('@forge/bridge', async () => (await import('../support/ui')).bridgeModule);
//   (plus the @forge/kvs, sql, api, realtime, events, resolver mocks from support/forge.ts)
// Then: const page = await loadPage(() => import('../../src/frontend/systemic')); const ui = mount(page);
//
// Model notes: Tabs keep every panel mounted and hide the unselected ones (what the live site showed in
// F-29); set ui_options.unmountHiddenTabs to try the other model. Disabled buttons do not fire clicks.

import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export const uiOptions = { unmountHiddenTabs: false };

// --- @forge/react: each component becomes one host element carrying its props -------------------------
const host = (name: string) => {
  const C = (props: { children?: React.ReactNode } & Record<string, unknown>) => React.createElement(name, props, props.children);
  C.displayName = name;
  return C;
};
const names = ['Box', 'Button', 'Code', 'Heading', 'Icon', 'Inline', 'Label', 'Link', 'Lozenge', 'ProgressBar', 'ProgressTracker', 'SectionMessage', 'Spinner', 'Stack', 'Text', 'Textfield', 'Tooltip', 'Modal', 'ModalBody', 'ModalFooter', 'ModalHeader', 'ModalTitle', 'Tab', 'TabList'] as const;
const comps = Object.fromEntries(names.map((n) => [n, host(n)])) as Record<(typeof names)[number], ReturnType<typeof host>>;

function Tabs(props: { children?: React.ReactNode; selected?: number; onChange?: (i: number) => void }) {
  const kids = React.Children.toArray(props.children) as React.ReactElement<{ children?: React.ReactNode }>[];
  let panel = -1;
  return React.createElement('Tabs', props,
    kids.map((k, n) => {
      if (k.type === comps.TabList) {
        return React.cloneElement(k, { key: n }, React.Children.map(k.props.children, (t, i) => React.cloneElement(t as React.ReactElement<Record<string, unknown>>, { index: i, selected: i === props.selected, onClick: () => props.onChange?.(i) })));
      }
      panel += 1;
      const hidden = panel !== (props.selected ?? 0);
      return uiOptions.unmountHiddenTabs && hidden ? null : React.createElement('TabPanel', { key: n, hidden }, k.props.children);
    }));
}
const TabPanel = host('TabPanel');

function DynamicTable(props: { head?: { cells: { content: React.ReactNode }[] }; rows?: { key?: string; cells: { content: React.ReactNode }[] }[]; emptyView?: React.ReactNode }) {
  const rows = props.rows ?? [];
  return React.createElement('DynamicTable', props,
    rows.length === 0 ? props.emptyView : [
      React.createElement('TableHead', { key: 'head' }, props.head?.cells.map((c, i) => React.createElement('Th', { key: i }, c.content))),
      ...rows.map((r, i) => React.createElement('Row', { key: r.key ?? i }, r.cells.map((c, j) => React.createElement('Cell', { key: j }, c.content)))),
    ]);
}

let captured: React.ReactElement | null = null;
export const forgeReactModule = {
  default: { render: (el: React.ReactElement) => void (captured = el) },
  ...comps, Tabs, TabPanel, DynamicTable,
  ModalTransition: ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children),
};

/** Import a page and return the element it asked to render. */
export async function loadPage(importPage: () => Promise<unknown>): Promise<React.ReactElement> {
  await importPage();
  if (!captured) throw new Error('The page did not call ForgeReconciler.render');
  return captured;
}

// --- @forge/bridge: invoke runs the real resolver -----------------------------------------------------
type Hook = (key: string, payload: unknown) => Promise<unknown> | unknown;
export const bridge = {
  /** The resolver definitions the pages call, set by the test (systemicHandler, panelHandler or adminHandler). */
  handler: null as null | ((req: { call: { functionKey: string; payload?: unknown }; context: unknown }) => Promise<unknown>),
  context: {} as Record<string, unknown>,
  /** Runs before each call. Return { result } to answer instead of the resolver, throw to fail the call, or await to hold it. */
  hooks: [] as ((key: string, payload: unknown) => Promise<{ result: unknown } | void> | { result: unknown } | void)[],
  /** Runs after the resolver answered, may hold the answer back. */
  after: [] as ((key: string, payload: unknown, result: unknown) => Promise<void> | void)[],
  calls: [] as { key: string; payload: unknown }[],
  subs: [] as { channel: string; cb: (m: unknown) => void; live: boolean }[],
  pathname: '/jira/apps/x/y/exhibita',
  rovoEnabled: true,
  rovoOpened: [] as unknown[],
  reset() {
    this.hooks.length = 0; this.after.length = 0; this.calls.length = 0; this.subs.length = 0; this.context = {}; this.pathname = '/jira/apps/x/y/exhibita'; this.rovoEnabled = true; this.rovoOpened.length = 0;
  },
};
export const bridgeModule = {
  invoke: async (key: string, payload?: unknown) => {
    bridge.calls.push({ key, payload });
    for (const h of [...bridge.hooks]) {
      const answered = await (h as Hook)(key, payload) as { result: unknown } | void;
      if (answered) return answered.result;
    }
    const result = await bridge.handler!({ call: { functionKey: key, payload }, context: { accountId: 'analyst', ...bridge.context } });
    for (const h of [...bridge.after]) await h(key, payload, result);
    return JSON.parse(JSON.stringify(result ?? null));
  },
  realtime: {
    subscribeGlobal: async (channel: string, cb: (m: unknown) => void) => {
      const sub = { channel, cb, live: true };
      bridge.subs.push(sub);
      return { unsubscribe: async () => void (sub.live = false) };
    },
  },
  view: { createHistory: async () => ({ location: { pathname: bridge.pathname } }) },
  router: { navigate: async () => undefined },
  rovo: { isEnabled: async () => bridge.rovoEnabled, open: async (o: unknown) => void bridge.rovoOpened.push(o) },
};
/** Deliver a realtime message to every live subscriber on the channel, as a string like the platform does. */
export const emit = async (channel: string, message: unknown) => {
  await act(async () => { for (const s of bridge.subs.filter((s) => s.live && s.channel === channel)) s.cb(JSON.stringify(message)); });
};

// --- Driving the page ----------------------------------------------------------------------------------
const hiddenNode = (n: ReactTestInstance) => n.type === 'TabPanel' && n.props.hidden;
function textOf(n: ReactTestInstance | string): string {
  if (typeof n === 'string') return n;
  if (hiddenNode(n)) return '';
  return n.children.map(textOf).join('');
}
const visible = (n: ReactTestInstance): boolean => !(n.parent && (hiddenNode(n.parent) || !visible(n.parent)));

/** Let every pending promise settle (the resolvers are async but never wait on a timer). */
export const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setImmediate(r)); });
};

export interface Ui {
  renderer: ReactTestRenderer;
  /** All visible text, with a space between blocks. */
  text(): string;
  has(s: string | RegExp): boolean;
  find(type: string, match?: string | RegExp): ReactTestInstance[];
  /** Click the visible, enabled button (or tab or link) whose text matches. Throws if there is none, or only a disabled one. */
  click(label: string | RegExp, type?: string): Promise<void>;
  button(label: string | RegExp): ReactTestInstance | undefined;
  unmount(): Promise<void>;
}

export function mount(element: React.ReactElement): Ui {
  let renderer!: ReactTestRenderer;
  act(() => { renderer = create(element); });
  const matches = (n: ReactTestInstance, m?: string | RegExp) => !m || (typeof m === 'string' ? textOf(n).trim() === m : m.test(textOf(n)));
  const find = (type: string, m?: string | RegExp) => renderer.root.findAll((n) => n.type === type && visible(n) && matches(n, m), { deep: false });
  const ui: Ui = {
    renderer,
    text: () => (renderer.toJSON() ? flat(renderer.root) : ''),
    has: (s) => (typeof s === 'string' ? ui.text().includes(s) : s.test(ui.text())),
    find,
    button: (label) => find('Button', label)[0] ?? find('Tab', label)[0],
    async click(label, type = 'Button') {
      const [b] = find(type, label);
      if (!b) throw new Error(`No visible ${type} matching ${String(label)}.\n${ui.text()}`);
      if (b.props.isDisabled) throw new Error(`${type} ${String(label)} is disabled`);
      await act(async () => { await b.props.onClick?.({}); });
    },
    unmount: async () => { await act(async () => renderer.unmount()); },
  };
  return ui;
}
function flat(n: ReactTestInstance): string {
  const parts: string[] = [];
  const walk = (x: ReactTestInstance | string) => {
    if (typeof x === 'string') { parts.push(x); return; }
    if (hiddenNode(x)) return;
    const block = ['Stack', 'Inline', 'SectionMessage', 'Box', 'Heading', 'Text', 'Button', 'Lozenge', 'Row', 'Cell', 'Th', 'ModalTitle', 'ModalBody'].includes(String(x.type));
    if (block) parts.push(' | ');
    if (x.type === 'SectionMessage' && typeof x.props.title === 'string') parts.push(x.props.title + ' | ');
    x.children.forEach(walk);
    if (block) parts.push(' | ');
  };
  walk(n);
  return parts.join('').replace(/(\s*\|\s*)+/g, ' | ');
}
