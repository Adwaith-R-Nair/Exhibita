import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

vi.mock('@forge/events', () => ({ Queue: class {} }));
let secret: string | null = null;
vi.mock('../../src/lib/config', () => ({ getWebhookSecret: async () => secret }));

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

  it('GATE-3: a dispute event it does not take in is answered 200 with what is true of it, and noted in the log', async () => {
    const { handleIntake } = await import('../../src/intake/webtrigger');
    const manifest = parse(readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8'));
    const outputs = manifest.modules.webtrigger.find((w: { key: string }) => w.key === 'exhibita-dispute-intake').response.outputs;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = (type: unknown) => {
      const body = JSON.stringify({ type, data: { object: { id: 'dp_1', object: 'dispute' } } });
      const t = Math.floor(Date.now() / 1000);
      const signature = `t=${t},v1=${createHmac('sha256', secret!).update(`${t}.${body}`).digest('hex')}`;
      return handleIntake({ method: 'POST', headers: { 'stripe-signature': [signature] }, body } as never);
    };
    secret = 'whsec_test';
    try {
      expect(await send('charge.dispute.closed')).toEqual({ outputKey: 'ignored' });
      const { statusCode, body } = outputs.find((o: { key: string }) => o.key === 'ignored');
      expect(statusCode).toBe(200);
      expect(body).not.toMatch(/not a dispute event/i);
      expect(body).toMatch(/charge\.dispute\.created only.*not kept/);
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/charge\.dispute\.closed.*not recorded/)]);
      warn.mockClear();
      await send(`charge.dispute.${'x\n'.repeat(500)}`);
      expect(String(warn.mock.calls[0]![0])).toMatch(/^[^\n]{1,250}$/);
      warn.mockClear();
      for (const other of ['charge.refunded', 5, null]) expect(await send(other)).toEqual({ outputKey: 'ignored' });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      secret = null;
      warn.mockRestore();
    }
  });
});
