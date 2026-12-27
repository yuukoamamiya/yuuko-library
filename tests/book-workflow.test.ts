import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Plan } from '../tools/book/plan.ts';
import { prepareChangelog, servePreview } from '../tools/book/workflow.ts';

test('首次修订按北京时间补上首次上架，保留历史，重复记录不追加', () => {
  const previous = { publishedAt: '2026-11-15T23:13:31.471Z' };
  const change = { note: '补上注释回链。' };
  const today = '2026-12-01';
  assert.equal(prepareChangelog(previous, undefined, today), undefined);
  const changelog = prepareChangelog(previous, change, today);
  assert.deepEqual(changelog, [{ date: '2026-11-16', note: '首次上架。' }, { date: today, ...change }]);
  const recorded = { ...previous, changelog };
  assert.deepEqual(prepareChangelog(recorded, { date: today, ...change }, '2026-12-02'), changelog);
  const later = { date: '2026-12-03', note: '更正目录。' };
  assert.deepEqual(prepareChangelog(recorded, later, '2026-12-04'), [...changelog, later]);
});

function call(port: number, requestPath: string, method = 'GET'): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const client = request({ host: '127.0.0.1', port, path: requestPath, method }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: response.headers }));
    });
    client.on('error', reject); client.end();
  });
}

test('servePreview serves GET/HEAD, rejects traversal and EPUB paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'book-preview-'));
  const dist = path.join(root, 'dist');
  let server: import('node:http').Server | undefined;
  try {
    await mkdir(path.join(dist, 'books', 'sample'), { recursive: true });
    await writeFile(path.join(dist, 'index.html'), '<h1>预览</h1>');
    await writeFile(path.join(dist, 'books', 'sample', 'index.html'), '<h1>书</h1>');
    await writeFile(path.join(dist, 'secret.epub'), 'epub');
    await writeFile(path.join(root, 'outside.txt'), 'external');
    const plan = { id: 'p-00000000-0000-4000-8000-000000000000' } as Plan;
    await servePreview(root, plan, 0, { distRoot: dist, onReady: value => { server = value; } });
    assert.ok(server);
    const port = (server!.address() as AddressInfo).port;

    const index = await call(port, '/');
    assert.equal(index.status, 200); assert.match(index.body, /预览/u);
    assert.match(String(index.headers['content-type']), /text\/html/u);
    assert.equal(index.headers['cache-control'], 'no-store');

    const page = await call(port, '/books/sample/');
    assert.equal(page.status, 200); assert.match(page.body, /书/u);

    const head = await call(port, '/', 'HEAD');
    assert.equal(head.status, 200); assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], String(Buffer.byteLength('<h1>预览</h1>')));

    assert.equal((await call(port, '/missing.html')).status, 404);
    assert.equal((await call(port, '/secret.epub')).status, 404);
    assert.equal((await call(port, '/%2e%2e/%2e%2e/outside.txt')).status, 404);
    const post = await new Promise<number>((resolve, reject) => {
      const client = request({ host: '127.0.0.1', port, path: '/', method: 'POST' }, response => { response.resume(); response.on('end', () => resolve(response.statusCode ?? 0)); });
      client.on('error', reject); client.end();
    });
    assert.equal(post, 405);
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
