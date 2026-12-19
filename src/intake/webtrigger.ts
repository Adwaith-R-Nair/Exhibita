// Web trigger: receives processor dispute webhooks, verifies their signature, replies fast, and queues
// the real work. The payload goes with it for audit, unless it is too large for one event (core/intake/event).
//
// Replies are static (declared in manifest.yml under response.outputs): the function only picks one by
// key, so nothing it reads can leave through the response. That keeps Exhibita eligible for Runs on
// Atlassian. Details that would help an integrator (which field was malformed) go to the app log.

import type { WebTriggerRequest } from '@forge/api';
import { Queue } from '@forge/events';
import { eventBody } from '../core/intake/event';
import { normalizeDisputeEvent } from '../core/intake/normalize';
import { verifySignature } from '../core/intake/signature';
import { getConfig, getWebhookSecret } from '../lib/config';
import { projectExists } from '../lib/jira';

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

/** The event was handed to the queue and no answer came back, so it may or may not arrive (D-26). */
export class NoQueueAnswerError extends Error {
  constructor(cause: unknown) {
    super(`The queue did not confirm the dispute: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

const reply = (outputKey: IntakeOutput) => ({ outputKey });

/** Header names are case-insensitive; Forge passes them lower-cased. Stripe's own name is accepted too. */
const signatureHeader = (headers: Record<string, string[] | undefined>) =>
  headers['x-exhibita-signature']?.[0] ?? headers['stripe-signature']?.[0];

export async function handleIntake(request: WebTriggerRequest): Promise<{ outputKey: IntakeOutput }> {
  return receive(request);
}

/**
 * The same path for the setup page's test dispute, which also names the demo run it belongs to. The
 * webhook's own entry above never takes it from the request, so no sender can set a demoRun (F-18).
 */
export const handleTestIntake = (request: WebTriggerRequest, demoRun: string | undefined) => receive(request, demoRun);

async function receive(request: WebTriggerRequest, demoRun?: string): Promise<{ outputKey: IntakeOutput }> {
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
    if (normalized.error === 'ignored-event-type') {
      const { type } = payload as { type?: unknown };
      // An outcome or a new deadline sent this way is lost, so an admin can find out why it is not in Exhibita.
      if (typeof type === 'string' && type.startsWith('charge.dispute.')) console.warn(`A dispute event of type ${JSON.stringify(type.slice(0, 60))} is not recorded: only charge.dispute.created is taken in`);
      return reply('ignored');
    }
    console.warn(`Intake refused a dispute event: ${normalized.error}${normalized.detail ? `: ${normalized.detail}` : ''}`);
    return reply(normalized.error);
  }

  // Taken in, it would be tried for a day and then dropped, with nobody told. Refused, the processor sends it again. A
  // demo's dispute goes where its demo is.
  if (demoRun === undefined) {
    const { projectKey } = await getConfig();
    if ((await projectExists(projectKey)) === false) {
      console.warn(`Intake refused dispute ${normalized.dispute.externalId}: there is no project ${projectKey}. Create or choose one on the Exhibita setup page.`);
      return reply('not-configured');
    }
  }

  const body = eventBody({ dispute: normalized.dispute, ...(demoRun ? { demoRun } : {}) }, payload, request.body);
  if (body.raw !== payload) console.warn(`The webhook for dispute ${normalized.dispute.externalId} is too large to keep whole; its size and fingerprint are kept instead`);
  await new Queue({ key: INTAKE_QUEUE }).push({ body }).catch((e: unknown) => {
    throw new NoQueueAnswerError(e);
  });
  return reply('queued');
}
