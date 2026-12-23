import { isIsbn13 } from './isbn.ts';

export const MAX_BOOK_ID = 80;
export const BOOK_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** Shared syntax only. Catalog preparation also checks the no-ISBN registry. */
export function isBookId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_BOOK_ID && BOOK_ID_RE.test(value)
    && (!/^\d{13}$/u.test(value) || isIsbn13(value));
}
