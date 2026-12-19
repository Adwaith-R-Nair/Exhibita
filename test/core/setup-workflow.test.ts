import { describe, expect, it } from 'vitest';
import {
  disputeWorkflowCreateBody,
  hasSubmitValidator,
  isAcceptedStatus,
  isLostStatus,
  isSubmittedStatus,
  isWonStatus,
  planStatuses,
  SUBMIT_TRANSITION,
  validatorExtensionKey,
} from '../../src/core/setup/workflow';

const ADMIN = 'ari:cloud:ecosystem::extension/0c0185eb-c3c6-4f56-a94d-39c45b26a884/0b237eec-c604-4ab1-9f4b-1c16a2e73d72/static/exhibita-admin';
const VALIDATOR = 'ari:cloud:ecosystem::extension/0c0185eb-c3c6-4f56-a94d-39c45b26a884/0b237eec-c604-4ab1-9f4b-1c16a2e73d72/static/exhibita-submit-validator';

describe('validatorExtensionKey', () => {
  it('swaps the module key of the calling module for the validator (matches what Jira stored in S8)', () => {
    expect(validatorExtensionKey(ADMIN, 'exhibita-submit-validator')).toBe(VALIDATOR);
  });
  it('refuses anything that is not an extension ARI', () => {
    expect(() => validatorExtensionKey('exhibita-admin', 'x')).toThrow();
  });
});

describe('disputeWorkflowCreateBody', () => {
  let n = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const body = disputeWorkflowCreateBody({ statuses: planStatuses([{ id: '10010', name: 'New', category: 'TODO', global: true }]), validatorKey: VALIDATOR, uuid });
  const wf = body.workflows[0]!;

  it('puts the Exhibita validator on Submit to network and nowhere else', () => {
    const withValidator = wf.transitions.filter((t) => t.validators.length > 0);
    expect(withValidator.map((t) => t.name)).toEqual([SUBMIT_TRANSITION]);
    expect(withValidator[0]!.validators[0]).toEqual({ ruleKey: 'forge:expression-validator', parameters: { key: VALIDATOR, config: '' } });
  });

  it('reuses statuses that already exist and creates the rest', () => {
    expect(body.statuses.find((s) => s.name === 'New')).toMatchObject({ id: '10010' });
    expect(body.statuses.find((s) => s.name === 'Won')).not.toHaveProperty('id');
  });

  it('links every transition to statuses declared in the workflow', () => {
    const refs = new Set(wf.statuses.map((s) => s.statusReference));
    for (const t of wf.transitions) {
      expect(refs.has(t.toStatusReference)).toBe(true);
      for (const l of t.links as { fromStatusReference: string }[]) expect(refs.has(l.fromStatusReference)).toBe(true);
    }
  });

  it('lets a dispute be submitted from Collecting evidence or Ready to submit', () => {
    const submit = wf.transitions.find((t) => t.name === SUBMIT_TRANSITION)!;
    const name = (ref: string) => body.statuses.find((s) => s.statusReference === ref)!.name;
    expect((submit.links as { fromStatusReference: string }[]).map((l) => name(l.fromStatusReference))).toEqual(['Collecting evidence', 'Ready to submit']);
  });
});

describe('hasSubmitValidator', () => {
  it('finds our validator by key on the submit transition only', () => {
    const rule = { ruleKey: 'forge:expression-validator', parameters: { key: VALIDATOR } };
    expect(hasSubmitValidator([{ name: SUBMIT_TRANSITION, validators: [rule] }], VALIDATOR)).toBe(true);
    expect(hasSubmitValidator([{ name: 'Accept dispute', validators: [rule] }], VALIDATOR)).toBe(false);
    expect(hasSubmitValidator([{ name: SUBMIT_TRANSITION, validators: [] }], VALIDATOR)).toBe(false);
  });
});

describe('planStatuses (found live on a site with its own "Accepted" status)', () => {
  const g = (id: string, name: string, category: string) => ({ id, name, category, global: true });

  it('reuses a global status with the same name and category', () => {
    const plan = planStatuses([g('10010', 'New', 'TODO')]);
    expect(plan.new).toEqual({ id: '10010', name: 'New' });
  });

  it('uses a clearly named variant when the name exists with a different meaning', () => {
    const plan = planStatuses([g('3', 'Accepted', 'IN_PROGRESS')]);
    expect(plan.accepted).toEqual({ name: 'Accepted (dispute)' });
  });

  it('reuses that variant on a later run', () => {
    const plan = planStatuses([g('3', 'Accepted', 'IN_PROGRESS'), g('77', 'Accepted (dispute)', 'DONE')]);
    expect(plan.accepted).toEqual({ id: '77', name: 'Accepted (dispute)' });
  });

  it('never reuses a project-scoped status', () => {
    const plan = planStatuses([{ id: '9', name: 'Won', category: 'DONE', global: false }]);
    expect(plan.won).toEqual({ name: 'Won (dispute)' });
  });

  it('feeds the workflow body: reused statuses carry their id, created ones their chosen name', () => {
    let n = 0;
    const body = disputeWorkflowCreateBody({ statuses: planStatuses([g('3', 'Accepted', 'IN_PROGRESS'), g('10010', 'New', 'TODO')]), validatorKey: VALIDATOR, uuid: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` });
    expect(body.statuses.find((s) => s.name === 'Accepted (dispute)')).not.toHaveProperty('id');
    expect(body.statuses.find((s) => s.name === 'New')).toMatchObject({ id: '10010' });
  });

  it('recognises either name as the accepted status', () => {
    expect(isAcceptedStatus('Accepted')).toBe(true);
    expect(isAcceptedStatus('Accepted (dispute)')).toBe(true);
    // A site's existing status can differ in case; planStatuses reuses it under the site's spelling.
    expect(isAcceptedStatus('accepted')).toBe(true);
    expect(isAcceptedStatus('ACCEPTED (DISPUTE)')).toBe(true);
    expect(isAcceptedStatus('Accepted by finance')).toBe(false);
  });

  it('recognises won, lost and submitted under either name, and only those', () => {
    const cases = [
      [isWonStatus, 'Won'],
      [isLostStatus, 'Lost'],
      [isSubmittedStatus, 'Submitted'],
    ] as const;
    for (const [is, name] of cases) {
      expect(is(name)).toBe(true);
      expect(is(`${name} (dispute)`)).toBe(true);
      expect(is(` ${name.toLowerCase()} `)).toBe(true);
      expect(is(`${name.toUpperCase()} (DISPUTE)`)).toBe(true);
      expect(is(`${name} by finance`)).toBe(false);
      expect(is('')).toBe(false);
    }
    expect(isWonStatus('Lost')).toBe(false);
    expect(isLostStatus('Accepted')).toBe(false);
    expect(isSubmittedStatus('Ready to submit')).toBe(false);
    expect(isAcceptedStatus('Won')).toBe(false);
  });
});
