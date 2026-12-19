// What every surface may say about a dispute, from one place: whether it can be submitted, why not, and what is withheld.

import { describe, expect, it } from 'vitest';
import type { Finding } from '../../src/core/challenge/challenge';
import { NETWORK_UNCONFIRMED } from '../../src/core/rubric/evaluate';
import { hiddenBehind, hideTitles, knownTo, notOpen, readyNow, standingOf, untitled, whatStopsIt, whyBlocked } from '../../src/core/shown';
import type { Evaluation, EvidenceItem } from '../../src/core/types';
import type { Verdict } from '../../src/core/verdict';

const evaluation = (patch: Partial<Evaluation> = {}): Evaluation => ({
  supported: true, reasonKey: 'visa-13.1', reasonCode: 'Visa 13.1', reasonLabel: 'Item not received', checks: [], coverage: { met: 3, total: 3, label: 'Strong' },
  recommendation: 'fight', why: 'All met.', canSubmit: true, blockers: [], ...patch,
});
const verdict = (patch: Partial<Verdict> = {}): Verdict => ({ recommendation: 'investigate', why: 'Because.', canSubmit: false, changed: false, incomplete: false, outdated: false, ...patch });
const finding = { rule: 'customer-contradicts', severity: 'weakens', title: 'The customer says otherwise', detail: '', evidence: [] } as Finding;
const why = (network: 'visa' | 'unknown' | 'mastercard', e: Partial<Evaluation>, v: Partial<Verdict> = {}, findings: Finding[] = []) =>
  whyBlocked({ dispute: { network }, evaluation: evaluation(e), findings, verdict: verdict(v) });

describe('why a dispute may not be submitted', () => {
  it('nothing to say when it may', () => {
    expect(why('visa', {}, { canSubmit: true, recommendation: 'fight' })).toBeNull();
  });
  it('a missing item keeps its count', () => {
    expect(why('visa', { canSubmit: false, coverage: { met: 2, total: 3, label: 'Partial' }, blockers: ['Proof of delivery'] })).toBe('Evidence incomplete (2 of 3 required). Add: Proof of delivery');
  });
  it('an unknown network is given before a finding, and never as something to add', () => {
    const said = why('unknown', { canSubmit: false, blockers: [NETWORK_UNCONFIRMED] }, { changed: true }, [finding])!;
    expect(said).toMatch(/^Every required item is met, but the card network is not known\..*Resend the dispute event with the card brand\..*The customer says otherwise$/);
    expect(said).not.toContain(NETWORK_UNCONFIRMED);
  });
  it('a network with no checklist is the only reason given', () => {
    const said = why('mastercard', { supported: false, canSubmit: false, why: 'Mastercard disputes are not supported yet; review by hand.' }, {}, [finding])!;
    expect(said).toContain('Mastercard disputes are not supported yet');
    expect(said).not.toContain(finding.title);
  });
  it('a finding is named, and a note is not', () => {
    expect(why('visa', {}, { changed: true }, [finding, { ...finding, severity: 'note', title: 'A note' }])).toBe('Challenge found a problem to resolve before submitting: The customer says otherwise');
  });
  it('in a table: only where every item is met', () => {
    const short = (network: 'visa' | 'unknown', e: Partial<Evaluation>, v: Partial<Verdict>) => whatStopsIt({ dispute: { network }, evaluation: evaluation(e), verdict: verdict(v) });
    expect(short('unknown', { blockers: [NETWORK_UNCONFIRMED] }, { changed: true })).toBe('the card network is not confirmed');
    expect(short('visa', {}, { changed: true })).toBe('the challenge found a problem');
    expect(short('visa', {}, { changed: true, recommendation: 'accept' })).toBeNull();
    expect(short('visa', {}, { outdated: true, recommendation: 'fight' })).toBe('the evidence must be collected again');
    expect(short('unknown', { blockers: ['Proof of delivery'] }, {})).toBeNull();
    expect(short('visa', {}, { canSubmit: true, recommendation: 'fight' })).toBeNull();
  });
});

describe('where a dispute stands', () => {
  it.each([['Collecting evidence', false, 'open'], ['Submitted', false, 'submitted'], ['Submitted (dispute)', false, 'submitted'], ['Won', true, 'closed'], ['Submitted', true, 'closed']] as const)('%s, done %s: %s', (status, done, standing) => {
    expect(standingOf(status, done)).toBe(standing);
    expect(readyNow(verdict({ canSubmit: true }), standing)).toBe(standing === 'open');
    expect(readyNow(verdict(), standing)).toBe(false);
    expect(notOpen(status, done) === null).toBe(standing === 'open');
  });
  it('and the one sentence that says so', () => {
    expect(notOpen('Submitted', false)!.text).toBe("This dispute was already submitted and waits for the network's answer.");
    expect(notOpen('Won', true)!.text).toBe('This dispute is closed (Won), so there is nothing left to submit.');
  });
});

describe('what a reader may not see', () => {
  it('a dispute that moves the figures counts once, however many of them it moves', () => {
    const incident = { movedBy: ['DSP-1', 'DSP-2', 'DSP-2', 'DSP-3'] };
    expect(hiddenBehind(incident, new Set(['DSP-1']))).toBe(2);
    expect(hiddenBehind(incident, new Set(['DSP-1', 'DSP-2', 'DSP-3']))).toBe(0);
  });
  it('an incident is known to whoever sees it or a dispute behind it, and to everybody when nothing is left to see', () => {
    const incident = { incidentKey: 'INC-1', movedBy: ['DSP-1', 'DSP-2'] };
    expect(['INC-1', 'DSP-2', 'DSP-9'].map((key) => knownTo(incident, new Set([key])))).toEqual([true, true, false]);
    expect(knownTo({ incidentKey: null, movedBy: ['DSP-1'] }, new Set())).toBe(false);
    expect(knownTo({ incidentKey: null, movedBy: [] }, new Set())).toBe(true);
  });
  it('only the title of a hidden source changes', () => {
    const e = (key: string, title?: string) => ({ id: key, type: 'incident', state: 'Refund', kind: 'fact', at: '', source: { kind: 'jira', key, ...(title ? { title } : {}) }, meta: { quote: 'Refund' } }) as unknown as EvidenceItem;
    const all = [e('INC-1', 'Refund'), e('INC-2', 'Refund'), e('INC-3')];
    expect(hideTitles(all, (s) => s.key === 'INC-2')).toEqual([e('INC-1', 'a title you cannot see'), all[1], all[2]]);
    expect(untitled(all)).toEqual([e('INC-1'), e('INC-2'), all[2]]);
  });
  const site = 'https://s.atlassian.net/wiki';
  it.each([
    [`${site}/spaces/HR/pages/123/Layoffs+Plan?pageVersion=2`, `${site}/spaces/HR/pages/123?pageVersion=2`],
    [`${site}/spaces/~712020%3Aab/pages/123/Layoffs+Plan`, `${site}/spaces/~712020%3Aab/pages/123`],
    [`${site}/spaces/HR/pages/123?pageVersion=2`, `${site}/spaces/HR/pages/123?pageVersion=2`],
    [`${site}/spaces/HR/pages/123/Layoffs?src=Layoffs&pageVersion=2#Layoffs`, `${site}/spaces/HR/pages/123?pageVersion=2`],
    // Forms that do not name the page by its id before its title are dropped, not guessed at.
    [`${site}/display/HR/Layoffs+Plan?pageVersion=2`, undefined],
    [`${site}/display/HR/Layoffs/pages/123`, undefined],
    [`${site}/spaces/HR/pages/9/Layoffs/pages/123`, undefined],
    [`${site}/spaces/HR/pages/1234/Layoffs`, undefined],
  ])('SHOWN-1: the address of a hidden page goes without its title: %s', (url, left) => {
    const page = (title: string, at?: string) => ({ id: 'p', type: 'policy', state: 'accepted-at-checkout', kind: 'fact', at: '', source: { kind: 'confluence', key: '123', title, ...(at ? { url: at } : {}) } }) as unknown as EvidenceItem;
    expect(hideTitles([page('Layoffs Plan', url)], () => true)[0]!.source.url).toBe(url);
    const [shown] = hideTitles([page('Layoffs Plan', url)], () => false);
    expect(shown).toEqual(page('a title you cannot see', left));
    expect(JSON.stringify([shown, untitled([page('Layoffs Plan', url)])])).not.toContain('Layoffs');
  });
  it('SHOWN-1: the address of a hidden work item holds only its key, and stays', () => {
    const item = { id: 'i', type: 'incident', state: 's', kind: 'fact', at: '', source: { kind: 'jira', key: 'INC-1', title: 'T', url: 'https://s.atlassian.net/browse/INC-1' } } as unknown as EvidenceItem;
    expect(hideTitles([item], () => false)[0]!.source.url).toBe('https://s.atlassian.net/browse/INC-1');
  });
});
