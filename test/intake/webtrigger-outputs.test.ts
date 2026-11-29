import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

vi.mock('@forge/events', () => ({ Queue: class {} }));
vi.mock('../../src/lib/config', () => ({ getWebhookSecret: async () => null }));

describe('intake web trigger replies', () => {
  it('declares a static manifest output for every reply the code can give, and nothing else', async () => {
    const { INTAKE_OUTPUTS } = await import('../../src/intake/webtrigger');
    const manifest = parse(readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8'));
    const trigger = manifest.modules.webtrigger.find((w: { key: string }) => w.key === 'exhibita-dispute-intake');
    expect(trigger.response.type).toBe('static');
    const keys = trigger.response.outputs.map((o: { key: string }) => o.key);
    expect([...keys].sort()).toEqual([...INTAKE_OUTPUTS].sort());
    for (const o of trigger.response.outputs) expect(() => JSON.parse(o.body)).not.toThrow();
  });

  it('covers every signature failure and every refused-dispute error by name', async () => {
    const { INTAKE_OUTPUTS } = await import('../../src/intake/webtrigger');
    for (const k of ['missing-signature', 'bad-signature', 'stale', 'not-an-object', 'malformed-dispute']) expect(INTAKE_OUTPUTS).toContain(k);
  });

  it('refuses before configuration with the not-configured reply', async () => {
    const { handleIntake } = await import('../../src/intake/webtrigger');
    expect(await handleIntake({ method: 'POST', headers: {}, body: '{}' } as never)).toEqual({ outputKey: 'not-configured' });
    expect(await handleIntake({ method: 'GET', headers: {}, body: '' } as never)).toEqual({ outputKey: 'method-not-allowed' });
  });
});
