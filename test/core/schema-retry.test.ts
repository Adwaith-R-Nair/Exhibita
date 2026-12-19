import { describe, expect, it, vi } from 'vitest';
import { isSchemaBehindError, withSchema } from '../../src/core/schema-retry';

const missing = Object.assign(new Error('Unknown SQL execution error'), {
  context: { debug: { code: 'ER_NO_SUCH_TABLE', errno: 1146, message: "ERROR 1146 (42S02): Table 'x.disputes' doesn't exist" } },
});

describe('withSchema', () => {
  it('recognises a missing table in the shape Forge SQL reports it', () => {
    expect(isSchemaBehindError(missing)).toBe(true);
    expect(isSchemaBehindError(new Error("Table 'x.disputes' doesn't exist"))).toBe(true);
    expect(isSchemaBehindError(new Error('Duplicate entry'))).toBe(false);
    expect(isSchemaBehindError(null)).toBe(false);
  });

  it('recognises a missing column: new code can run before the upgrade event adds it', () => {
    expect(isSchemaBehindError({ context: { debug: { code: 'ER_BAD_FIELD_ERROR', errno: 1054 } } })).toBe(true);
    expect(isSchemaBehindError(new Error("Unknown column 'owner' in 'field list'"))).toBe(true);
  });

  it('runs the migrations and retries once when a table is missing', async () => {
    const fn = vi.fn().mockRejectedValueOnce(missing).mockResolvedValueOnce(['row']);
    const migrate = vi.fn().mockResolvedValue([]);
    expect(await withSchema(fn, migrate)).toEqual(['row']);
    expect(migrate).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not migrate for other errors, and gives up after one retry', async () => {
    const migrate = vi.fn().mockResolvedValue([]);
    await expect(withSchema(() => Promise.reject(new Error('Duplicate entry')), migrate)).rejects.toThrow('Duplicate entry');
    expect(migrate).not.toHaveBeenCalled();
    await expect(withSchema(() => Promise.reject(missing), migrate)).rejects.toBe(missing);
    expect(migrate).toHaveBeenCalledTimes(1);
  });
});
