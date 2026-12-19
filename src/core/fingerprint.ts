// A short, stable fingerprint of a value, used as the token a confirmation carries.
import { createHash } from 'node:crypto';

export const fingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
