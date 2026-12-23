import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { type WorkerEnv } from '../workers/comments/index';

const isbn = '9787305231148';
const syncedAt = new Date().toISOString();

function cache(value: string | null): WorkerEnv['COMMENTS_CACHE'] {
  return { get: async (key: string) => key === 'comments:v1' ? value : null, put: async () => undefined };
}

test('worker GET serves an existing thread and a valid ID without a thread', async () => {
  const stored = JSON.stringify({ syncedAt, books: { [isbn]: { issueNumber: 12, locked: true, comments: [{ id: 2, author: 'reader', body: 'hello', createdAt: syncedAt, edited: false }] } } });
  const env: WorkerEnv = { COMMENTS_CACHE: cache(stored) };
  const response = await worker.fetch(new Request(`https://library.amamiyayuuko.com/api/comments/${isbn}`), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { bookId: isbn, issueNumber: 12, locked: true, count: 1, comments: [{ id: 2, author: 'reader', body: 'hello', createdAt: syncedAt, edited: false }], syncedAt });

  const empty = await worker.fetch(new Request('https://library.amamiyayuuko.com/api/comments/long-valid-book-slug-123'), env);
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { bookId: 'long-valid-book-slug-123', issueNumber: null, locked: false, count: 0, comments: [], syncedAt });

  const constructor = await worker.fetch(new Request('https://library.amamiyayuuko.com/api/comments/constructor'), { COMMENTS_CACHE: cache(JSON.stringify({ syncedAt, books: {} })) });
  assert.equal(constructor.status, 200);
  assert.deepEqual(await constructor.json(), { bookId: 'constructor', issueNumber: null, locked: false, count: 0, comments: [], syncedAt });
});

test('worker GET rejects invalid IDs and methods and reports stale snapshots unavailable', async () => {
  const env: WorkerEnv = { COMMENTS_CACHE: cache(JSON.stringify({ syncedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), books: {} })) };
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
        { id: 2, issue_url: `https://api.github.com/repos/yuukoamamiya/yuuko-library-comments/issues/7`, user: { login: 'mod' }, created_at: syncedAt, updated_at: syncedAt, minimized: { reason: 'spam' } },
      ] : [];
    } else body = [];
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  let writtenKey = '';
  let written = '';
  const env: WorkerEnv = { COMMENTS_CACHE: { get: async () => null, put: async (key, value) => { writtenKey = key; written = value; } } };
  let task: Promise<void> | undefined;
  await worker.scheduled({}, env, { waitUntil: (promise: Promise<unknown>) => { task = promise.then(() => undefined); } });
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
  const env: WorkerEnv = { COMMENTS_CACHE: { get: async () => null, put: async () => { puts++; } } };
  globalThis.fetch = (async () => new Response(JSON.stringify([
    { number: 1, title: `book:${isbn}`, locked: false }, { number: 2, title: `book:${isbn}`, locked: false },
  ]), { headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  let task: Promise<void> | undefined;
  await worker.scheduled({}, env, { waitUntil: (promise: Promise<unknown>) => { task = promise.then(() => undefined); } });
  assert.ok(task);
  await assert.rejects(task);
  assert.equal(puts, 0);
});

test('scheduled sync leaves KV untouched after an upstream HTTP failure', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let puts = 0;
  const env: WorkerEnv = { COMMENTS_CACHE: { get: async () => null, put: async () => { puts++; } } };
  globalThis.fetch = (async () => new Response('unavailable', { status: 503, headers: { 'Content-Type': 'text/plain' } })) as typeof fetch;
  let task: Promise<void> | undefined;
  await worker.scheduled({}, env, { waitUntil: promise => { task = promise.then(() => undefined); } });
  assert.ok(task);
  await assert.rejects(task);
  assert.equal(puts, 0);
});

test('scheduled sync rejects a visible comment with a missing body without writing KV', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let puts = 0;
  const env: WorkerEnv = { COMMENTS_CACHE: { get: async () => null, put: async () => { puts++; } } };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
    const body = path.endsWith('/issues/comments')
      ? [{ id: 1, issue_url: 'https://api.github.com/repos/yuukoamamiya/yuuko-library-comments/issues/7', user: { login: 'reader' }, created_at: syncedAt, updated_at: syncedAt, minimized: null }]
      : [{ number: 7, title: `book:${isbn}`, locked: false }];
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  let task: Promise<void> | undefined;
  await worker.scheduled({}, env, { waitUntil: promise => { task = promise.then(() => undefined); } });
  assert.ok(task);
  await assert.rejects(task);
  assert.equal(puts, 0);
});
