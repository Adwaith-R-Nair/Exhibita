import { describe, expect, it } from 'vitest';
import { toFailure, unwrapResult } from '../../src/core/resolver-result';

describe('resolver results', () => {
  it('carries a long error message through in full', () => {
    const long = 'Exhibita is installed in Jira but not in Confluence on this site. '.repeat(4);
    expect(() => unwrapResult(toFailure(new Error(long)))).toThrow(long);
  });
  it('passes ordinary results through, including null and arrays', () => {
    expect(unwrapResult({ ok: true })).toEqual({ ok: true });
    expect(unwrapResult(null)).toBeNull();
    expect(unwrapResult([1])).toEqual([1]);
  });
  it('turns a thrown non-Error into its text', () => {
    expect(() => unwrapResult(toFailure('plain text'))).toThrow('plain text');
  });
});

describe('plainInvokeError', () => {
  it('explains a platform timeout in plain words', async () => {
    const { plainInvokeError } = await import('../../src/core/resolver-result');
    expect(plainInvokeError('There was an error invoking the function - RequestId: 9196b7d0 Error: Task timed out after 25.00 seconds')).toMatch(/longer than Forge allows/);
  });
  it('strips the invoke prefix from other platform errors', async () => {
    const { plainInvokeError } = await import('../../src/core/resolver-result');
    expect(plainInvokeError('There was an error invoking the function - Unknown SQL execution error')).toBe('Unknown SQL execution error');
    expect(plainInvokeError('Already plain')).toBe('Already plain');
  });
});
