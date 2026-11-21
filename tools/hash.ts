import { createHash } from 'node:crypto';

export const sha256Hex = (value: Buffer | string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

/** Deterministic JSON with recursively sorted object keys; arrays keep their order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, (item as Record<string, unknown>)[key]]))
    : item);
}
