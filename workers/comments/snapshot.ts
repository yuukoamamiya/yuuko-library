import { isBookId } from '../../src/lib/book-id.ts';

export const MAX_MATCHED_ISSUES = 500;
export const MAX_SNAPSHOT_BYTES = 20_000_000;
const MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1000;

type Comment = { id: number; author: string; body: string; createdAt: string; edited: boolean };
export type Thread = { issueNumber: number; locked: boolean; comments: Comment[] };
export type Snapshot = {
  syncedAt: string;
  fullSyncAt?: string;
  books: Record<string, Thread>;
  conflicts?: string[];
  etags?: { issues: string; comments: string };
};

export function utf8Length(value: string): number { return new TextEncoder().encode(value).byteLength; }

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

export function isEtag(value: unknown): value is string {
  return typeof value === 'string' && /^(?:W\/)?"[!#-~]{1,256}"$/u.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function uniqueId(value: unknown, seen: Set<number>): boolean {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || seen.has(value)) return false;
  seen.add(value);
  return true;
}

export function validSnapshot(value: unknown): value is Snapshot {
  if (!record(value) || !isIsoDate(value.syncedAt) || !record(value.books)) return false;
  if (Object.keys(value).some(key => !['syncedAt', 'fullSyncAt', 'books', 'conflicts', 'etags'].includes(key))) return false;
  const { fullSyncAt = value.syncedAt } = value;
  if (!isIsoDate(fullSyncAt) || Date.parse(fullSyncAt) > Date.parse(value.syncedAt) ||
    Date.parse(value.syncedAt) > Date.now() || Date.now() - Date.parse(fullSyncAt) > MAX_CACHE_AGE_MS) return false;
  if (value.fullSyncAt !== undefined && value.etags !== undefined) return false;

  const { books, conflicts, etags } = value;
  if (etags !== undefined && (!record(etags) || Object.keys(etags).length !== 2 || !isEtag(etags.issues) || !isEtag(etags.comments))) return false;
  if (conflicts !== undefined && (!Array.isArray(conflicts) || conflicts.length > MAX_MATCHED_ISSUES ||
    !conflicts.every(id => isBookId(id) && !Object.hasOwn(books, id)) || new Set(conflicts).size !== conflicts.length)) return false;

  const issues = new Set<number>();
  const comments = new Set<number>();
  for (const [id, thread] of Object.entries(books)) {
    if (!isBookId(id) || !record(thread) || Object.keys(thread).length !== 3 ||
      !uniqueId(thread.issueNumber, issues) || issues.size > MAX_MATCHED_ISSUES ||
      typeof thread.locked !== 'boolean' || !Array.isArray(thread.comments)) return false;
    for (const item of thread.comments) {
      // The API passes comment objects through, so never serve unexpected fields.
      if (!record(item) || Object.keys(item).length !== 5 || !uniqueId(item.id, comments) ||
        typeof item.author !== 'string' || !item.author.trim() || typeof item.body !== 'string' ||
        !isIsoDate(item.createdAt) || typeof item.edited !== 'boolean') return false;
    }
  }
  return true;
}

export function parseSnapshot(raw: string | null): Snapshot | null {
  if (!raw || utf8Length(raw) > MAX_SNAPSHOT_BYTES) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return validSnapshot(value) ? value : null;
  } catch {
    return null;
  }
}
