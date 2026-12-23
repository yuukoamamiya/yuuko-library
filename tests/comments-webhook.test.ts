import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import { COMMENTS_REPOSITORY } from '../src/lib/comments.ts';
import worker, { type WorkerEnv } from '../workers/comments/index.ts';

const url = 'https://library.test/api/comments/hooks/github';
const secret = randomUUID();
const repository = { full_name: COMMENTS_REPOSITORY };
const issue = { number: 7, title: 'book:one', locked: false };
const payload = { action: 'created', repository, issue, comment: { id: 12, body: '正文不直接写入 KV' } };

function signed(event = 'issue_comment', data: unknown = payload, signingKey = secret) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  return new Request(url, { method: 'POST', body, headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'X-GitHub-Event': event, 'X-GitHub-Delivery': randomUUID(),
    'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', signingKey).update(body).digest('hex'),
  } });
}

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let value: string | null = null;
  let metadata: { recent: string[] } | null = null;
  const tasks: Promise<unknown>[] = [];
  const ctx = { waitUntil(task: Promise<unknown>) { tasks.push(task); } };
  const stats = { reads: 0, writes: 0, failWrite: false, calls: 0 };
  const env: WorkerEnv = {
    GITHUB_WEBHOOK_SECRET: secret,
    COMMENTS_CACHE: {
      async get() { return value; },
      async getWithMetadata() { stats.reads++; return { value, metadata }; },
      async put(key, data, options) {
        assert.equal(key, 'comments:v1');
        if (stats.failWrite) throw new Error('simulated write failure');
        stats.writes++;
        value = data;
        metadata = options.metadata;
      },
    },
  };
  const upstream = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    stats.calls++;
    return Response.json(String(input).includes('/issues/comments?') ? [] : [issue]);
  });
  return {
    env, ctx, tasks, stats, upstream, metadata: () => metadata,
    send: (request: Request) => worker.fetch(request, env, ctx),
    async flush() {
      t.mock.timers.tick(1500);
      await Promise.all(tasks.splice(0));
    },
  };
}

test('webhook requires a configured secret, signed raw JSON and the comments repository', async t => {
  const f = fixture(t);
  assert.equal((await f.send(new Request(url))).status, 405);
  const unsigned = signed();
  unsigned.headers.delete('X-Hub-Signature-256');
  assert.equal((await f.send(unsigned)).status, 401);
  assert.equal((await f.send(signed('issue_comment', payload, randomUUID()))).status, 401);
  const altered = new Request(url, { method: 'POST', headers: signed().headers, body: JSON.stringify(payload, null, 2) });
  assert.equal((await f.send(altered)).status, 401);
  assert.equal((await f.send(signed('issue_comment', '{'))).status, 400);
  const wrongType = signed();
  wrongType.headers.set('Content-Type', 'application/x-www-form-urlencoded');
  assert.equal((await f.send(wrongType)).status, 415);
  const huge = signed('issues', 'x'.repeat(1024 * 1024 + 1));
  assert.equal((await f.send(huge)).status, 413);
  assert.equal((await f.send(signed('issue_comment', { ...payload, repository: { full_name: 'other/repo' } }))).status, 403);
  delete f.env.GITHUB_WEBHOOK_SECRET;
  assert.equal((await f.send(signed())).status, 503);
  assert.equal(f.tasks.length + f.stats.reads + f.stats.calls, 0);
});

test('a signed GitHub setup ping initializes KV without creating an issue or comment', async t => {
  const f = fixture(t);
  assert.equal((await f.send(signed('ping', { repository, zen: 'hello' }))).status, 200);
  assert.equal(f.stats.calls, 0);
  await f.flush();
  assert.equal(f.stats.writes, 1);
  assert.equal(f.stats.calls, 2);
  assert.equal((await f.send(new Request('https://library.test/api/comments/one'))).status, 200);
});

test('ignore PRs, unrelated titles, unsupported events and changes that do not affect a thread', async t => {
  const f = fixture(t);
  for (const request of [
    signed('push'), signed('issues', { ...payload, action: 'labeled' }),
    signed('issues', { ...payload, action: 'edited', changes: { body: { from: 'old' } } }),
    signed('issue_comment', { ...payload, issue: { ...issue, pull_request: {} } }),
    ...['unrelated', 'book:bad slug', 'book:9787305231149'].map(title => signed('issue_comment', { ...payload, issue: { title } })),
  ]) assert.equal((await f.send(request)).status, 204);
  assert.equal(f.tasks.length + f.stats.reads + f.stats.calls, 0);
});

test('bursts coalesce, renames away from a book trigger sync, and redeliveries skip GitHub', async t => {
  const f = fixture(t);
  for (const action of ['created', 'edited', 'deleted']) {
    assert.equal((await f.send(signed('issue_comment', { ...payload, action }))).status, 202);
  }
  for (const action of ['opened', 'deleted', 'locked', 'unlocked', 'transferred', 'closed', 'reopened']) {
    assert.equal((await f.send(signed('issues', { repository, issue, action }))).status, 202);
  }
  const rename = { repository, issue: { ...issue, title: 'other' }, action: 'edited', changes: { title: { from: issue.title } } };
  assert.equal((await f.send(signed('issues', rename))).status, 202);
  assert.equal(f.stats.calls, 0);
  await f.flush();
  assert.equal(f.stats.calls, 2);
  assert.equal(f.stats.writes, 1);
  assert.equal(f.metadata()?.recent.length, 11);
  const read = await f.send(new Request('https://library.test/api/comments/one'));
  assert.equal(read.headers.get('Cache-Control'), 'public, max-age=30');
  assert.deepEqual((await read.json()).comments, []);
  await f.send(signed());
  await f.flush();
  assert.equal(f.stats.calls, 2);
  assert.equal(f.stats.writes, 1);
  await worker.scheduled({}, f.env, f.ctx);
  await f.flush();
  assert.equal(f.stats.calls, 4);
  assert.equal(f.metadata()?.recent.length, 11);
});

test('failure does not consume the delivery or prevent a retry', async t => {
  const f = fixture(t);
  t.mock.method(console, 'error', () => {});
  f.stats.failWrite = true;
  await f.send(signed());
  await assert.rejects(f.flush(), /KV write failed/);
  assert.equal(f.metadata(), null);
  f.stats.failWrite = false;
  await f.send(signed());
  await f.flush();
  assert.equal(f.stats.writes, 1);
  assert.equal(f.metadata()?.recent.length, 1);
});

test('an event arriving after a cron fetch starts gets a trailing pass, with no concurrent writes', async t => {
  const f = fixture(t);
  const first = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  f.upstream.mock.mockImplementationOnce(async () => {
    started.resolve();
    return first.promise;
  });
  await worker.scheduled({}, f.env, f.ctx);
  await started.promise;
  const cron = f.tasks.shift()!;
  await f.send(signed());
  await f.send(signed('issues', { repository, issue, action: 'locked' }));
  t.mock.timers.tick(3000);
  assert.equal(f.stats.reads, 1);
  first.resolve(Response.json([]));
  await cron;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.stats.writes, 1);
  await f.flush();
  assert.equal(f.stats.reads, 2);
  assert.equal(f.stats.writes, 2);
  assert.equal(f.metadata()?.recent.length, 2);
  const response = await f.send(new Request('https://library.test/api/comments/one'));
  assert.equal((await response.json()).issueNumber, issue.number);
});

test('retain only bounded delivery metadata and schedule a six-hour fallback', async t => {
  const f = fixture(t);
  for (let id = 0; id < 18; id++) {
    await f.send(signed('issue_comment', { ...payload, comment: { id } }));
  }
  await f.flush();
  assert.equal(f.metadata()?.recent.length, 12);
  assert.ok(Buffer.byteLength(JSON.stringify(f.metadata())) < 1024);
  const config = JSON.parse(await readFile(new URL('../workers/comments/wrangler.jsonc', import.meta.url), 'utf8'));
  assert.deepEqual(config.triggers.crons, ['0 */6 * * *']);
});
