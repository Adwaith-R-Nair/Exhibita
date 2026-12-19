// App configuration in Forge KVS. The webhook secret is stored with setSecret so it is encrypted at rest.

import { kvs } from '@forge/kvs';
import { randomBytes } from 'node:crypto';
import { claimAction, newOwner, releaseAction } from './store';

export interface AppConfig {
  projectKey: string;
  /** Orders at or above this many cents need a signed proof of delivery. */
  signatureThresholdMinor: number;
}

const CONFIG_KEY = 'config:v1';
const SECRET_KEY = 'webhook-secret:v1';

export const DEFAULT_CONFIG: AppConfig = { projectKey: 'DSP', signatureThresholdMinor: 15_000 };

const KNOWN_KEYS = Object.keys(DEFAULT_CONFIG);
const validKey = (v: unknown): v is string => typeof v === 'string' && /^[A-Z][A-Z0-9_]{1,9}$/.test(v);
const validThreshold = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** What is stored, field by field: a value that fails its check falls back to the default, so one bad field cannot break the rest. */
export async function getConfig(): Promise<AppConfig> {
  const stored = ((await kvs.get<Record<string, unknown>>(CONFIG_KEY)) ?? {}) as Record<string, unknown>;
  return {
    projectKey: validKey(stored.projectKey) ? stored.projectKey : DEFAULT_CONFIG.projectKey,
    signatureThresholdMinor: validThreshold(stored.signatureThresholdMinor) ? stored.signatureThresholdMinor : DEFAULT_CONFIG.signatureThresholdMinor,
  };
}

/** Check a change before anything is stored. Messages never repeat what the caller sent. */
export function validateConfigPatch(patch: unknown): Partial<AppConfig> {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new Error(`Settings must be an object with ${KNOWN_KEYS.join(' and ')}.`);
  }
  const given = patch as Record<string, unknown>;
  if (Object.keys(given).some((k) => !KNOWN_KEYS.includes(k))) {
    throw new Error(`Only these settings can be saved: ${KNOWN_KEYS.join(' and ')}.`);
  }
  if ('projectKey' in given && !validKey(given.projectKey)) throw new Error('Project key must be 2 to 10 capital letters or digits');
  if ('signatureThresholdMinor' in given && !validThreshold(given.signatureThresholdMinor)) {
    throw new Error('The signature threshold must be a whole number of cents, zero or more.');
  }
  return given as Partial<AppConfig>;
}

export async function saveConfig(patch: unknown): Promise<AppConfig> {
  const next = { ...(await getConfig()), ...validateConfigPatch(patch) };
  await kvs.set(CONFIG_KEY, next);
  return next;
}

export async function getWebhookSecret(): Promise<string | undefined> {
  return kvs.getSecret<string>(SECRET_KEY);
}

/** Create a new random secret, replacing any old one. Returned once so the admin can copy it. */
export async function rotateWebhookSecret(): Promise<string> {
  const secret = `whsec_${randomBytes(24).toString('base64url')}`;
  await kvs.setSecret(SECRET_KEY, secret);
  return secret;
}

const SECRET_CLAIM = 'webhook-secret-create';

/**
 * The secret, created if there is none yet. Two callers at once must not each create one, or the one that
 * lost would sign with a secret that no longer exists. One wins an atomic claim; the other waits for it.
 */
export async function ensureWebhookSecret(waitMs = 100, tries = 50): Promise<string> {
  const have = await getWebhookSecret();
  if (have) return have;
  const owner = newOwner();
  if (await claimAction(SECRET_CLAIM, 30_000, owner)) {
    try {
      return (await getWebhookSecret()) ?? (await rotateWebhookSecret());
    } finally {
      await releaseAction(SECRET_CLAIM, owner).catch(() => undefined);
    }
  }
  for (let i = 0; i < tries; i++) {
    await new Promise((r) => setTimeout(r, waitMs));
    const secret = await getWebhookSecret();
    if (secret) return secret;
  }
  throw new Error('The webhook secret is still being created. Try again in a moment.');
}
