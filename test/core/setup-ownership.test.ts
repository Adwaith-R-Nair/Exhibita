import { describe, expect, it } from 'vitest';
import { acceptedForDemo, carriesMark, isDemoItem, isTemporary, isUntouchedHome, mayStillAppear, nothingWasMade, seenByEither, setupMark, type DemoItems, type FoundItem } from '../../src/core/setup/ownership';
import { DISPUTE_WORKFLOW_NAME, draftIsOnlyOurs } from '../../src/core/setup/workflow';

describe('the mark of a run', () => {
  it('is found in what that run made, and not in another run\'s or in nothing', () => {
    const text = `Card disputes. ${setupMark('run-a')}.`;
    expect(carriesMark(text, 'run-a')).toBe(true);
    expect(carriesMark(text, 'run-b')).toBe(false);
    expect([carriesMark('', 'run-a'), carriesMark(null, 'run-a'), carriesMark(undefined, 'run-a')]).toEqual([false, false, false]);
  });
});

describe('what an HTTP status says', () => {
  it.each([[400, true, false], [401, true, false], [403, true, false], [404, true, false], [408, false, true], [409, true, false], [429, true, true], [500, false, true], [502, false, true], [503, false, true]])(
    '%i: nothing was made %s, temporary %s', (status, refused, temporary) => {
      expect([nothingWasMade(status), isTemporary(status)]).toEqual([refused, temporary]);
    });
});

describe('acceptedForDemo', () => {
  const entry = { by: 'admin', at: '2026-12-18T10:00:00.000Z' };
  const row = (at: string, demo = true, by = 'admin') => ({ by, at: `2026-12-18T${at}Z`, demo });
  it.each<[string, ReturnType<typeof row>[], boolean]>([
    ['nothing in the log', [], false],
    ['logged just after, as the released version did', [row('10:00:00.700')], true],
    ['logged just before, as this version does', [row('09:59:58.000')], true],
    ['too long after', [row('10:00:11.000')], false],
    ['another person', [row('10:00:00.700', true, 'other')], false],
    ['another incident at the same moment as a demo one', [row('10:00:00.700'), row('10:00:02.000', false)], false],
    ['another incident at another time', [row('10:00:00.700'), row('11:00:00.000', false)], true],
  ])('%s', (_what, log, expected) => expect(acceptedForDemo(entry, log)).toBe(expected));

  it('an entry whose time cannot be read is never the demo\'s', () => {
    expect(acceptedForDemo({ by: 'admin', at: '' }, [row('10:00:00.700')])).toBe(false);
  });
});

describe('isDemoItem', () => {
  const demo: DemoItems = { recorded: new Set(['SUP-1']), real: new Set(['SUP-2']), titles: new Set(['Where is my refund?']), isDemoDispute: (id) => id === 'dp_demo', appAccountId: 'app', unanswered: [] };
  const item = (patch: Partial<FoundItem>): FoundItem => ({ id: '9', key: 'SUP-9', summary: 'x', creatorId: 'person', disputeId: null, labels: [], createdAt: null, ...patch });

  it.each<[string, Partial<FoundItem>, boolean]>([
    ['recorded', { key: 'SUP-1' }, true],
    ['a real dispute in the ledger, whatever else it says', { key: 'SUP-2', creatorId: 'app', disputeId: 'dp_demo' }, false],
    ['made by a person', {}, false],
    ['made by a person with a demo title', { summary: 'Where is my refund?' }, false],
    ['made by the app with a demo title', { creatorId: 'app', summary: 'Where is my refund?' }, true],
    ['made by the app with another title', { creatorId: 'app' }, false],
    ['made by the app for a demo dispute', { creatorId: 'app', disputeId: 'dp_demo' }, true],
    ['made by the app for a real dispute not in the ledger yet', { creatorId: 'app', disputeId: 'dp_live', summary: 'Where is my refund?' }, false],
  ])('%s', (_what, patch, expected) => expect(isDemoItem(item(patch), demo)).toBe(expected));

  it('when the app\'s own account is unknown, only recorded items are the demo\'s', () => {
    expect(isDemoItem(item({ creatorId: null, summary: 'Where is my refund?' }), { ...demo, appAccountId: null })).toBe(false);
  });
});

describe('what an unanswered request made', () => {
  const sent = { label: 'exhibita-refunds-7', titles: ['Proactive refunds for INC-1:'], at: '2026-12-18T10:00:00.000Z' };
  const demo: DemoItems = { recorded: new Set(), real: new Set(), titles: new Set(), isDemoDispute: () => true, appAccountId: 'app', unanswered: [sent] };
  const made: FoundItem = { id: '9', key: 'SUP-28', summary: 'Proactive refunds for INC-1: 3 customers', creatorId: 'person', disputeId: null, labels: ['exhibita', sent.label], createdAt: '2026-12-18T12:00:01.000+0200' };
  it.each<[string, Partial<FoundItem>, boolean]>([
    ['label, title and time fit', {}, true],
    ['Jira\'s clock is a little behind', { createdAt: '2026-12-18T09:59:30.000Z' }, true],
    ['made before it was sent', { createdAt: '2026-12-18T09:58:00.000Z' }, false],
    ['no time given', { createdAt: null }, false],
    ['another title', { summary: 'Copy of Proactive refunds for INC-1: 3 customers' }, false],
    ['another incident\'s label', { labels: ['exhibita-refunds-77'] }, false],
    ['a dispute', { disputeId: 'dp_live' }, false],
  ])('%s', (_what, patch, expected) => expect(isDemoItem({ ...made, ...patch }, demo)).toBe(expected));
});

describe('what two accounts see, and when', () => {
  it('holds each thing once, as the first account sees it', () => {
    expect(seenByEither([{ id: '1', t: 'a' }], [{ id: '1', t: 'b' }, { id: '2', t: 'b' }])).toEqual([{ id: '1', t: 'a' }, { id: '2', t: 'b' }]);
  });

  it('a search that finds nothing is believed after three minutes', () => {
    expect([mayStillAppear(0, 179_999), mayStillAppear(0, 180_000)]).toEqual([true, false]);
  });

  it('a home page is untouched only when it was last written as the space was made', () => {
    const space = '2026-12-18T10:00:00.000Z';
    expect([isUntouchedHome(space, '2026-12-18T10:00:05.000Z'), isUntouchedHome(space, '2026-12-18T10:05:00.000Z'), isUntouchedHome(undefined, space), isUntouchedHome(space, undefined)]).toEqual([true, false, false, false]);
  });
});

describe('draftIsOnlyOurs', () => {
  const live = { defaultWorkflow: 'jira', issueTypeMappings: { '1': 'A' } };
  it.each([
    ['an untouched draft', { ...live }, true],
    ['only the dispute type mapped', { defaultWorkflow: 'jira', issueTypeMappings: { '1': 'A', '7': DISPUTE_WORKFLOW_NAME } }, true],
    ['another type changed', { defaultWorkflow: 'jira', issueTypeMappings: { '1': 'B', '7': DISPUTE_WORKFLOW_NAME } }, false],
    ['a mapping removed', { defaultWorkflow: 'jira', issueTypeMappings: {} }, false],
    ['another default', { defaultWorkflow: 'B', issueTypeMappings: { '1': 'A' } }, false],
    ['the dispute type mapped to something else', { defaultWorkflow: 'jira', issueTypeMappings: { '1': 'A', '7': 'B' } }, false],
  ])('%s', (_what, draft, expected) => expect(draftIsOnlyOurs(live, draft, '7')).toBe(expected));
});
