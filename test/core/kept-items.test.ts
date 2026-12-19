// What removal calls a work item that keeps its project, and whether a work item is older than a demo.

import { describe, expect, it } from 'vitest';
import { keepsInWords, keptAs, madeSince, type DemoItems, type FoundItem, type Keeps } from '../../src/core/setup/ownership';

const item = (over: Partial<FoundItem>): FoundItem => ({ id: '1', key: 'DSP-1', summary: 'mine', creatorId: 'app', labels: [], createdAt: null, disputeId: null, ...over });
const demo = (appAccountId: string | null = 'app') => ({ appAccountId, isDemoDispute: (id: string) => id.startsWith('dp_demo'), titles: new Set(['Where is it?']) }) as unknown as DemoItems;

describe('keptAs', () => {
  it.each([
    ['its record names a real dispute', item({ creatorId: 'ann' }), 'dp_real', null, demo(), 'dispute'],
    ['its record names a demo dispute', item({}), 'dp_demo_1', null, demo(), 'unclear'],
    ['the app made it for a real dispute', item({ disputeId: 'dp_real' }), null, null, demo(), 'dispute'],
    ['the app made it and only the ledger knows it', item({}), null, 'dp_real', demo(), 'dispute'],
    ['a person made it, whatever it says it holds', item({ creatorId: 'ann', disputeId: 'dp_real' }), null, 'dp_real', demo(), 'work item'],
    ['nobody knows who made it, and it says it holds a demo dispute', item({ disputeId: 'dp_demo_1' }), null, null, demo(null), 'unclear'],
    ['nobody knows who made it, and it has a demo title', item({ summary: 'Where is it?' }), null, null, demo(null), 'unclear'],
    ['nobody knows who made it, and the ledger agrees with it', item({ disputeId: 'dp_real' }), null, 'dp_real', demo(null), 'dispute'],
    ['nobody knows who made it, and only it says so', item({ disputeId: 'dp_real' }), null, null, demo(null), 'work item'],
    ['nobody knows who made it, and nothing speaks for the demo', item({}), null, null, demo(null), 'work item'],
  ] as const)('%s', (_, found, record, row, of, want) => expect(keptAs(found, record, row, of)).toBe(want));
});

describe('keepsInWords', () => {
  const keeps = (over: Partial<Keeps>): Keeps => ({ disputes: 0, recorded: 0, unrecorded: [], others: [], unclear: [], ...over });
  const D1 = { id: '1', key: 'DSP-1' };
  it.each([
    ['one dispute', keeps({ disputes: 1, recorded: 1 }), [], 'it holds 1 dispute that is not part of the demo; its records stay.'],
    ['disputes', keeps({ disputes: 2, recorded: 2 }), [], 'it holds 2 disputes that are not part of the demo; their records stay.'],
    ['one nobody may read: nothing is said of its record', keeps({ disputes: 1 }), [], 'it holds 1 dispute that is not part of the demo.'],
    ['a dispute beside a work item', keeps({ disputes: 1, recorded: 1, others: ['DSP-9'] }), [], 'it holds 1 dispute and 1 work item that are not part of the demo (DSP-9); the records of the dispute stay.'],
    ['a dispute beside an unclear one', keeps({ disputes: 1, recorded: 1, unclear: ['DSP-3'] }), [], "it holds 1 dispute that is not part of the demo, and 1 work item that may be the demo's, though setup cannot prove it (DSP-3); the records of the dispute stay. Delete DSP-3 in Jira if you do not need it."],
    ['one that has a record by now', keeps({ disputes: 1, unrecorded: [D1] }), [], 'it holds 1 dispute that is not part of the demo; its records stay.'],
    ['one that still has none, beside an unclear one', keeps({ disputes: 2, recorded: 1, unrecorded: [D1], unclear: ['DSP-3'] }), ['1'], "it holds 2 disputes that are not part of the demo, and 1 work item that may be the demo's, though setup cannot prove it (DSP-3); the records of 1 of the disputes stay. Delete DSP-3 in Jira if you do not need it. Exhibita has no stored record of DSP-1. If the dispute queue does not show it in a few minutes, send its dispute webhook again."],
  ] as const)('%s', (_, k, none, want) => expect(keepsInWords(k, new Set(none))).toBe(want));
});

it('madeSince requires a demo item dated at or after this setup', () => {
  const at = '2026-12-18T10:00:00.000Z';
  expect(['2026-12-18T10:00:01.000Z', '2026-12-18T09:59:30.000Z', null].map((t) => madeSince(t, at))).toEqual([true, false, false]);
  expect(madeSince('2026-12-01T10:00:00.000Z', at)).toBe(false);
});
