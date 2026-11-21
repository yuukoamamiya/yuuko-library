/** Format tokens shared by readers, writers and validators. */
export const BOOK_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export const SHA256_HEX = /^[a-f0-9]{64}$/u;
export const PLAN_ID_RE = /^p-[a-f0-9-]{36}$/u;
export const RELEASE_ID_RE = /^r-[a-f0-9-]{36}$/u;
