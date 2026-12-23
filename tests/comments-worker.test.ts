import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/comments/index';

const isbn = '9787305231148';
const syncedAt = new Date().toISOString();

function cache(value: string | null) {
  return { get: async (key: string) => key === 'comments:v1' ? value : null, put: async () => undefined } as unknown as Parameters<typeof worker.fetch>[1]['COMMENTS_CACHE'];
}

test('worker GET serves an existing thread and a valid ID without a thread', async () => {
  const stored = JSON.stringify({ syncedAt, books: { [isbn]: { issueNumber: 12, locked: true, comments: [{ id: 2, author: 'reader', body: 'hello', createdAt: syncedAt, edited: false }] } } });
  const env = { COMMENTS_CACHE: cache(stored) } as Parameters<typeof worker.fetch>[1];
  const response = await worker.fetch(new Request(`https://library.amamiyayuuko.com/api/comments/${isbn}`), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { bookId: isbn, issueNumber: 12, locked: true, count: 1, comments: [{ id: 2, author: 'reader', body: 'hello', createdAt: syncedAt, edited: false }], syncedAt });

  const empty = await worker.fetch(new Request('https://library.amamiyayuuko.com/api/comments/long-valid-book-slug-123'), env);
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { bookId: 'long-valid-book-slug-123', issueNumber: null, locked: false, count: 0, comments: [], syncedAt });
});

test('worker GET rejects invalid IDs and methods and reports stale snapshots unavailable', async () => {
  const env = { COMMENTS_CACHE: cache(JSON.stringify({ syncedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), books: {} })) } as Parameters<typeof worker.fetch>[1];
  assert.equal((await worker.fetch(new Request('https://x/api/comments/9787305231149'), env)).status, 400);
  assert.equal((await worker.fetch(new Request('https://x/api/comments/Uppercase'), env)).status, 400);
  assert.equal((await worker.fetch(new Request('https://x/api/comments/9787305231148', { method: 'POST' }), env)).status, 405);
  assert.equal((await worker.fetch(new Request('https://x/api/comments/9787305231148'), env)).status, 503);
});

test('scheduled sync pages GitHub data and writes one snapshot, excluding PRs and inexact title tokens', async (t) => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    calls.push(url.pathname + url.search);
    let body: unknown;
    if (url.pathname.endsWith('/issues') && !url.pathname.endsWith('/comments')) {
      body = [{ number: 7, title: `book:${isbn}`, locked: false },
        { number: 8, title: `book:${isbn}0`, locked: false }, { number: 9, title: `book:${isbn}`, locked: false, pull_request: {} }];
    } else if (url.pathname.endsWith('/issues/comments')) {
      body = Number(url.searchParams.get('page')) === 1 ? [
        ...Array.from({ length: 98 }, (_, index) => ({ id: index + 10, issue_url: `https://api.github.com/repos/yuukoamamiya/yuuko-library-comments/issues/99`, user: { login: 'other' }, body: 'other issue', created_at: syncedAt, updated_at: syncedAt, minimized: null })),
        { id: 1, issue_url: `https://api.github.com/repos/yuukoamamiya/yuuko-library-comments/issues/7`, user: { login: 'reader' }, body_text: 'visible', created_at: syncedAt, updated_at: syncedAt, minimized: null },
        { id: 2, issue_url: `https://api.github.com/repos/yuukoamamiya/yuuko-library-comments/issues/7`, user: { login: 'mod' }, body: 'hidden', created_at: syncedAt, updated_at: syncedAt, minimized: { reason: 'spam' } },
      ] : [];
    } else body = [];
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  let writtenKey = '';
  let written = '';
  const env = { COMMENTS_CACHE: { get: async () => null, put: async (key: string, value: string) => { writtenKey = key; written = value; } } as unknown as Parameters<typeof worker.fetch>[1]['COMMENTS_CACHE'] } as Parameters<typeof worker.fetch>[1];
  let task: Promise<void> | undefined;
  await worker.scheduled({} as Parameters<typeof worker.scheduled>[0], env, { waitUntil: (promise: Promise<unknown>) => { task = promise.then(() => undefined); } } as unknown as Parameters<typeof worker.scheduled>[2]);
  await task;
  assert.equal(writtenKey, 'comments:v1');
  const snapshot = JSON.parse(written) as { books: Record<string, { issueNumber: number; locked: boolean; comments: { id: number; edited: boolean }[] }> };
  assert.equal(snapshot.books[isbn].issueNumber, 7);
  assert.equal(snapshot.books[isbn].comments.length, 1);
  assert.equal(snapshot.books[isbn].comments[0].id, 1);
  assert.equal(calls.filter(call => call.includes('/issues?')).length, 1);
  assert.equal(calls.filter(call => call.includes('/issues/comments?')).length, 2);
  assert.ok(calls.some(call => call.includes('/issues/comments?') && call.includes('page=1')));
  assert.ok(calls.some(call => call.includes('state=all')));
});

test('scheduled sync does not replace the prior snapshot on duplicate books or upstream failure', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let puts = 0;
  const env = { COMMENTS_CACHE: { get: async () => null, put: async () => { puts++; } } as unknown as Parameters<typeof worker.fetch>[1]['COMMENTS_CACHE'] } as Parameters<typeof worker.fetch>[1];
  globalThis.fetch = (async () => new Response(JSON.stringify([
    { number: 1, title: `book:${isbn}`, locked: false }, { number: 2, title: `book:${isbn}`, locked: false },
  ]), { headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  let task: Promise<void> | undefined;
  await worker.scheduled({} as Parameters<typeof worker.scheduled>[0], env, { waitUntil: (promise: Promise<unknown>) => { task = promise.then(() => undefined); } } as unknown as Parameters<typeof worker.scheduled>[2]);
  assert.ok(task);
  await assert.rejects(task);
  assert.equal(puts, 0);
});
