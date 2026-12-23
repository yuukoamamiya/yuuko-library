import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import worker, { type WorkerEnv } from '../workers/comments/index';

const isbn = '9787305231148';
const syncedAt = new Date().toISOString();

function cache(value: string | null): WorkerEnv['COMMENTS_CACHE'] {
  return {
    get: async key => key === 'comments:v1' ? value : null,
    getWithMetadata: async () => ({ value, metadata: null }),
    put: async () => undefined,
  };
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

const issue = { number: 7, title: `book:${isbn}`, locked: false };
const comment = {
  id: 8, issue_url: 'https://api.github.com/repos/yuukoamamiya/yuuko-library-comments/issues/7',
  user: { login: 'reader' }, body: 'before', created_at: syncedAt, updated_at: syncedAt,
};
const cachedComment = { id: 8, author: 'reader', body: 'before', createdAt: syncedAt, edited: false };
const thread = { issueNumber: 7, locked: false, comments: [cachedComment] };
const snapshot = { syncedAt, books: { [isbn]: thread } };
const etags = { issues: 'W/"issues-1"', comments: '"comments-1"' };

function page(items: unknown[], etag?: string, next = false) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (etag) headers.set('ETag', etag);
  if (next) headers.set('Link', '<https://api.github.com/unused>; rel="next"');
  return new Response(JSON.stringify(items), { headers });
}

type Call = { resource: 'issues' | 'comments'; page: number; validator: string | null };
function cron(t: TestContext, initial: string | null = null) {
  let stored = initial;
  const env: WorkerEnv = {
    COMMENTS_CACHE: {
      get: async () => stored,
      getWithMetadata: async () => ({ value: stored, metadata: null }),
      put: async (key, value) => { assert.equal(key, 'comments:v1'); stored = value; },
    },
    GITHUB_TOKEN: randomUUID(),
  };
  const calls: Call[] = [];
  const fetchMock = t.mock.method(globalThis, 'fetch');
  return {
    credential: env.GITHUB_TOKEN!,
    read: (id = isbn) => worker.fetch(new Request(`https://x/api/comments/${id}`), env),
    raw: () => stored,
    async run(reply: (request: Call) => Response) {
      calls.length = 0;
      fetchMock.mock.mockImplementation(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        assert.equal(url.origin, 'https://api.github.com');
        assert.equal(init?.redirect, 'manual');
        if (url.pathname.endsWith('/issues')) assert.equal(url.searchParams.get('state'), 'all');
        const call: Call = {
          resource: url.pathname.endsWith('/comments') ? 'comments' : 'issues',
          page: Number(url.searchParams.get('page')), validator: new Headers(init?.headers).get('If-None-Match'),
        };
        calls.push(call);
        return reply(call);
      });
      let task: Promise<unknown> | undefined;
      await worker.scheduled({}, env, { waitUntil: promise => { task = promise; } });
      assert.ok(task);
      await task;
      return [...calls];
    },
  };
}

test('scheduled sync follows full pages and excludes PRs, minimized comments and unrelated issues', async t => {
  const job = cron(t);
  const calls = await job.run(({ resource, page: number }) => {
    if (resource === 'issues') return page([issue, { ...issue, number: 9, pull_request: {} },
      { ...issue, number: 10, title: `book:${isbn} extra` }], etags.issues);
    return page(number === 1 ? [
      ...Array.from({ length: 98 }, (_, i) => ({ ...comment, id: 10 + i, issue_url: comment.issue_url.replace(/7$/u, '10') })),
      { ...comment, body_text: 'visible' },
      { ...comment, id: 9, body: undefined, minimized: { reason: 'spam' } },
    ] : [], etags.comments);
  });
  assert.equal(calls.filter(call => call.resource === 'issues').length, 1);
  assert.deepEqual(calls.filter(call => call.resource === 'comments').map(call => call.page), [1, 2]);
  const stored = JSON.parse(job.raw()!);
  assert.deepEqual(stored.books, { [isbn]: { ...thread, comments: [{ ...cachedComment, body: 'visible' }] } });
  assert.equal(stored.etags, undefined);
});

test('scheduled sync rejects corrupt lists and unexpected 304 without writing KV', async t => {
  const job = cron(t);
  t.mock.method(console, 'error', () => {});
  for (const items of [[{ ...comment, body: undefined }], [comment, comment], [{ ...comment, id: -1 }]]) {
    await assert.rejects(job.run(({ resource }) => page(resource === 'issues' ? [issue] : items)), /comment/u);
  }
  await assert.rejects(job.run(() => new Response(null, { status: 304 })), /304/u);
  await assert.rejects(job.run(() => Response.redirect('https://other.example/', 302)), /302/u);
  await assert.rejects(job.run(() => page([], undefined, true)), /request limit/u);
  assert.equal(job.raw(), null);
});

test('GET validates the whole v1 snapshot and never forwards corrupt fields', async () => {
  const malformed = [
    null, [], {}, { ...snapshot, unexpected: true }, { syncedAt, books: [] }, { syncedAt, books: { Upper: thread } },
    { ...snapshot, syncedAt: new Date(Date.now() + 60_000).toISOString() },
    { ...snapshot, conflicts: [isbn] }, { ...snapshot, etags: { ...etags, issues: '*' } },
    { ...snapshot, books: { other: thread, [isbn]: thread } },
    ...[null, [], { ...thread, extra: true }, { ...thread, issueNumber: -1 }, { ...thread, locked: 0 }, { ...thread, comments: {} },
      { ...thread, comments: [cachedComment, cachedComment] }].map(value => ({ syncedAt, books: { [isbn]: value } })),
    ...[null, { id: 0 }, { id: 1.5 }, { author: ' ' }, { author: false }, { body: null },
      { createdAt: '2026-02-30T10:11:12Z' }, { createdAt: '2026' }, { edited: 0 }, { extra: 'unexpected' }]
      .map(patch => ({ syncedAt, books: { [isbn]: { ...thread, comments: [patch && { ...cachedComment, ...patch }] } } })),
  ];
  for (const raw of [null, '{', ...malformed.map(value => JSON.stringify(value))]) {
    const response = await worker.fetch(new Request(`https://x/api/comments/${isbn}`), { COMMENTS_CACHE: cache(raw) });
    assert.equal(response.status, 503, raw ?? 'missing');
    const message = await response.json();
    assert.deepEqual(message, { error: 'unavailable' });
  }
});

test('the ID boundary is shared by issue matching and GET', async t => {
  const job = cron(t);
  const longest = 'a'.repeat(80);
  const invalid = [longest + 'a', '9787305231149', 'a--b', 'Upper'];
  await job.run(({ resource }) => page(resource === 'issues' ? [longest, ...invalid].map((id, i) =>
    ({ ...issue, title: `book:${id}`, number: i + 1 })) : []));
  assert.deepEqual(Object.keys(JSON.parse(job.raw()!).books), [longest]);
  assert.equal((await job.read(longest)).status, 200);
  for (const id of invalid) assert.equal((await job.read(id)).status, 400);
});

test('conflicting books fail closed until resolved, other books continue syncing', async t => {
  const job = cron(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  const duplicate = { ...issue, number: 9 };
  const other = { ...issue, number: 10, title: 'book:other' };
  await job.run(({ resource }) => page(resource === 'issues' ? [issue, duplicate, { ...duplicate, number: 11 }, other]
    : [comment, { ...comment, id: 10, issue_url: comment.issue_url.replace(/7$/u, '10') }], etags[resource]));
  assert.equal((await job.read()).status, 503);
  assert.equal((await (await job.read('other')).json()).count, 1);
  assert.equal(JSON.parse(job.raw()!).books[isbn], undefined);
  assert.match(JSON.stringify(warnings.mock.calls), /issue conflict/u);
  await job.run(() => new Response(null, { status: 304 }));
  assert.equal((await job.read()).status, 503);
  await job.run(({ resource }) => page(resource === 'issues' ? [issue] : [comment]));
  assert.equal((await job.read()).status, 200);
  assert.equal((await (await job.read('other')).json()).issueNumber, null);
});

test('single-page ETags are sent in pairs, both 304 refresh only syncedAt', async t => {
  const job = cron(t, JSON.stringify(snapshot));
  const first = await job.run(({ resource }) => page(resource === 'issues' ? [issue] : [comment], etags[resource]));
  assert.ok(first.every(call => call.validator === null));
  const prior = JSON.parse(job.raw()!);
  assert.deepEqual(prior.etags, etags);
  const later = Date.parse(prior.syncedAt) + 60_000;
  t.mock.timers.enable({ apis: ['Date'], now: later });
  const second = await job.run(() => new Response(null, { status: 304 }));
  assert.deepEqual(second.map(call => call.validator), [etags.issues, etags.comments]);
  assert.deepEqual(JSON.parse(job.raw()!), { ...prior, syncedAt: new Date(later).toISOString() });
  assert.deepEqual(await (await job.read()).json(), { bookId: isbn, ...thread, count: 1, syncedAt: new Date(later).toISOString() });
});

test('partial 304 refetches the unchanged list and reflects edits, locks, deletions and retitled issues', async t => {
  const job = cron(t, JSON.stringify({ ...snapshot, etags }));
  const changed = { ...comment, body: 'after', updated_at: new Date(Date.parse(syncedAt) + 1000).toISOString() };
  const locked = { ...issue, locked: true };
  const commentsOnly = await job.run(({ resource, validator }) => {
    if (resource === 'issues') return validator ? new Response(null, { status: 304 }) : page([issue], etags.issues);
    return page([changed], '"comments-2"');
  });
  assert.deepEqual(commentsOnly.at(-1), { resource: 'issues', page: 1, validator: null });
  assert.deepEqual((await (await job.read()).json()).comments, [{ ...cachedComment, body: 'after', edited: true }]);
  const issuesOnly = await job.run(({ resource, validator }) => {
    if (resource === 'comments') return validator ? new Response(null, { status: 304 }) : page([changed], '"comments-2"');
    return page([locked], '"issues-2"');
  });
  assert.deepEqual(issuesOnly.at(-1), { resource: 'comments', page: 1, validator: null });
  assert.equal((await (await job.read()).json()).locked, true);
  await job.run(({ resource, validator }) => {
    if (resource === 'issues') return validator ? new Response(null, { status: 304 }) : page([locked], '"issues-2"');
    return page([], '"comments-3"');
  });
  assert.equal((await (await job.read()).json()).count, 0);
  await job.run(({ resource }) => page(resource === 'issues' ? [{ ...issue, title: 'unmatched' }] : [comment], etags[resource]));
  await job.run(({ resource, validator }) => {
    if (resource === 'comments') return validator ? new Response(null, { status: 304 }) : page([comment], etags.comments);
    return page([issue], '"issues-3"');
  });
  assert.equal((await (await job.read()).json()).count, 1);
});

test('later GitHub pages are scanned on every sync even with unchanged first-page ETags', async t => {
  const job = cron(t);
  for (const body of ['initial', 'edited']) {
    const calls = await job.run(({ resource, page: number }) => {
      if (number === 1) return page([], etags[resource], true);
      return page(resource === 'issues' ? [issue] : [{ ...comment, body }], '"later"');
    });
    assert.equal(calls.length, 4);
    assert.ok(calls.every(call => !call.validator));
    assert.equal(JSON.parse(job.raw()!).etags, undefined);
    assert.equal((await (await job.read()).json()).comments[0].body, body);
  }
});

test('corrupt and stale snapshots rebuild unconditionally, missing ETags disable reuse', async t => {
  t.mock.method(console, 'warn', () => {});
  for (const old of [{ ...snapshot, etags, books: [] }, { ...snapshot, etags, syncedAt: '2020-01-01T00:00:00Z' }]) {
    const job = cron(t, JSON.stringify(old));
    const calls = await job.run(({ resource }) => resource === 'issues' ? page([issue], etags.issues) : page([]));
    assert.ok(calls.every(call => !call.validator));
    assert.equal(JSON.parse(job.raw()!).etags, undefined);
    assert.equal((await job.read()).status, 200);
  }
});

test('upstream failures leave the snapshot untouched and never log response or credential details', async t => {
  const previous = JSON.stringify({ ...snapshot, etags });
  const job = cron(t, previous);
  const errors = t.mock.method(console, 'error', () => {});
  for (const failure of [
    () => new Response('private-body', { status: 403, headers: {
      'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000', 'retry-after': 'private-body',
    } }),
    () => new Response('private-body', { status: 503 }),
    () => new Response('private-body', { headers: { 'Content-Type': 'application/json' } }),
    () => { throw new Error('private-body'); },
  ]) {
    await assert.rejects(job.run(({ resource, validator }) => {
      if (resource === 'comments') return page([], '"other"');
      if (validator) return new Response(null, { status: 304 });
      return failure();
    }), /GitHub issues page 1/u);
    assert.equal(job.raw(), previous);
  }
  const logs = JSON.stringify(errors.mock.calls.map(call => call.arguments));
  assert.match(logs, /503/u);
  assert.match(logs, /403 x-ratelimit-remaining=0 x-ratelimit-reset=1800000000/u);
  assert.doesNotMatch(logs, /private-body/u);
  assert.ok(!logs.includes(job.credential));
});
