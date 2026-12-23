/** Format tokens shared by readers, writers and validators. */
export { BOOK_ID_RE, isBookId, MAX_BOOK_ID } from '../src/lib/book-id.ts';
export const SHA256_HEX = /^[a-f0-9]{64}$/u;
export const PLAN_ID_RE = /^p-[a-f0-9-]{36}$/u;
export const RELEASE_ID_RE = /^r-[a-f0-9-]{36}$/u;
