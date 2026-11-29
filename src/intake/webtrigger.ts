// Web trigger: receives processor dispute webhooks, verifies their signature, replies fast, and queues
// the real work. The raw body is passed through unchanged so it can be kept for audit.
//
// Replies are static (declared in manifest.yml under response.outputs): the function only picks one by
// key, so nothing it reads can leave through the response. That keeps Exhibita eligible for Runs on
// Atlassian. Details that would help an integrator (which field was malformed) go to the app log.

import type { WebTriggerRequest } from '@forge/api';
import { Queue } from '@forge/events';
import { normalizeDisputeEvent } from '../core/intake/normalize';
import { verifySignature } from '../core/intake/signature';
import { getWebhookSecret } from '../lib/config';

export const INTAKE_QUEUE = 'exhibita-intake';

/** Every reply the intake can give. Each must match an output key in manifest.yml (checked by a test). */
export const INTAKE_OUTPUTS = [
  'queued',
  'ignored',
  'method-not-allowed',
  'not-configured',
  'missing-signature',
  'bad-signature',
  'stale',
  'invalid-json',
  'not-an-object',
  'malformed-dispute',
] as const;
export type IntakeOutput = (typeof INTAKE_OUTPUTS)[number];

const reply = (outputKey: IntakeOutput) => ({ outputKey });

/** Header names are case-insensitive; Forge passes them lower-cased. Stripe's own name is accepted too. */
const signatureHeader = (headers: Record<string, string[] | undefined>) =>
  headers['x-exhibita-signature']?.[0] ?? headers['stripe-signature']?.[0];

export async function handleIntake(request: WebTriggerRequest): Promise<{ outputKey: IntakeOutput }> {
  if (request.method !== 'POST') return reply('method-not-allowed');

  const expected = await getWebhookSecret();
  if (!expected) return reply('not-configured');
  const check = verifySignature(signatureHeader(request.headers), request.body, expected, Math.floor(Date.now() / 1000));
  if (!check.ok) return reply(check.reason);

  let payload: unknown;
  try {
    payload = JSON.parse(request.body);
  } catch {
    return reply('invalid-json');
  }

  const normalized = normalizeDisputeEvent(payload);
  if (!normalized.ok) {
    // Other event types are acknowledged so the processor doesn't keep retrying them.
    if (normalized.error === 'ignored-event-type') return reply('ignored');
    console.warn(`Intake refused a dispute event: ${normalized.error}${normalized.detail ? `: ${normalized.detail}` : ''}`);
    return reply(normalized.error);
  }

  await new Queue({ key: INTAKE_QUEUE }).push({ body: { dispute: normalized.dispute, raw: payload } });
  return reply('queued');
}
