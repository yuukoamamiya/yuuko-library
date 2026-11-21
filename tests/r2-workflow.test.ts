import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex } from '../tools/hash.ts';
import { disposition, type ObjectStore, type ObjectHeaders } from '../tools/r2/transfer.ts';
import type { Book } from '../src/lib/books.ts';
import type { Plan } from '../tools/book/plan.ts';

test('R2 workflow exports callable services without running the CLI', async () => {
  const { executeR2, safeMessage } = await import('../tools/r2/workflow.ts');
  assert.equal(typeof executeR2, 'function');
  assert.equal(safeMessage(new Error('ignored')), 'R2 操作失败；请检查网络、权限和本地配置');
  await assert.rejects(executeR2('D:/missing-workspace', 'nonsense'), /命令无效/u);
});

test('shared upload report contract rejects invalid schema, command, status, counts, and IDs', async () => {
  const { validateUploadReport } = await import('../tools/r2/report.ts');
  const expected = { planId: 'p-id', reviewHash: 'a'.repeat(64), bookIds: ['one'] };
  const good = { schemaVersion: 1, command: 'upload', planId: expected.planId, reviewHash: expected.reviewHash,
    bucket: 'books', origin: 'https://books.example', startedAt: 'now', finishedAt: 'now', status: 'verified',
    expected: 1, verified: [{ id: 'one' }], failures: [] };
  assert.equal(validateUploadReport(good, expected).status, 'verified');
  for (const value of [
    { ...good, schemaVersion: 2 },
    { ...good, command: 'check' },
    { ...good, status: 'running' },
    { ...good, expected: 2 },
    { ...good, verified: [{ id: 'other' }] },
    { ...good, verified: [{ id: 'one' }, { id: 'one' }], expected: 2 },
    { ...good, failures: [{ id: 'one', message: 'failed' }] },
  ]) assert.throws(() => validateUploadReport(value, expected));
});

const origin = 'https://books.example.com';
function fixtureBook(id: string, payload: Buffer): Book {
  const sha = sha256Hex(payload);
  return { schemaVersion: 1, id, title: `书 ${id}`, authors: [], description: '', subjects: [], categories: ['history'], cover: null,
    edition: { kind: 'transcription', model: null }, file: { sha256: sha, bytes: payload.length, filename: `${id}.epub` },
    downloads: { r2Key: `books/${id}/${sha}.epub`, r2Url: `${origin}/books/${id}/${sha}.epub`, mirrors: {} },
    publishedAt: null, updatedAt: null };
}
async function workflowFixture(count = 4) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'r2-workflow-'));
  const planId = 'p-00000000-0000-4000-8000-000000000000';
  const dir = path.join(root, '.local/plans', planId);
  await mkdir(path.join(dir, 'inputs'), { recursive: true });
  const books: Book[] = [];
  for (let index = 0; index < count; index++) {
    const payload = Buffer.from(`epub payload ${index}`);
    const book = fixtureBook(`book-${index}`, payload);
    books.push(book);
    await writeFile(path.join(dir, 'inputs', `${book.id}.epub`), payload);
  }
  const plan = { schemaVersion: 1, id: planId, status: 'prepared', createdAt: new Date().toISOString(),
    baseFingerprint: 'a'.repeat(64), reviewHash: 'b'.repeat(64), inventory: {}, books, changes: [] } as unknown as Plan;
  return { root, plan, dir, books, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}
function memoryStore() {
  const objects = new Map<string, ObjectHeaders>();
  const store: ObjectStore = {
    async head(key) { return objects.get(key) ?? null; },
    async put(key, _bytes, headers) { objects.set(key, headers); },
  };
  return { store, objects };
}
const okFetcher = (book: Book, payload: Buffer): typeof fetch => (async () => new Response(new Uint8Array(payload), { status: 200, headers: {
  'content-type': 'application/epub+zip',
  'content-disposition': disposition(book.id, book.file.filename),
  'content-length': String(payload.length),
} })) as typeof fetch;

test('executeR2 uploads the pilot, shards the rest, records the report and uses the requested book id', async () => {
  const t = await workflowFixture(4);
  try {
    const { store, objects } = memoryStore();
    let reads = 0;
    const fetcher = (async (input: string | URL | Request) => {
      reads++;
      const id = String(input).split('/books/')[1].split('/')[0];
      const book = t.books.find(item => item.id === id)!;
      const payload = await readFile(path.join(t.dir, 'inputs', `${id}.epub`));
      return new Response(new Uint8Array(payload), { status: 200, headers: { 'content-type': 'application/epub+zip',
        'content-disposition': disposition(book.id, book.file.filename), 'content-length': String(payload.length) } });
    }) as typeof fetch;
    const result: any = await (await import('../tools/r2/workflow.ts')).executeR2(t.root, 'upload', t.plan.id, undefined, () => {},
      { config: { downloadsUrl: origin }, settings: { endpoint: 'https://account.r2.cloudflarestorage.com', bucket: 'books', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
        store, plan: { plan: t.plan, dir: t.dir }, fetcher, reportDir: path.join(t.root, 'reports') });
    assert.equal(result.status, 'verified');
    assert.equal(result.verified, 4); assert.equal(result.uploaded, 4);
    assert.equal(reads, 4); assert.equal(objects.size, 4);
    const report = JSON.parse(await readFile(path.join(t.root, 'reports', `${t.plan.id}-upload.json`), 'utf8'));
    assert.equal(report.status, 'verified'); assert.equal(report.verified.length, 4);
    const single: any = await (await import('../tools/r2/workflow.ts')).executeR2(t.root, 'upload', t.plan.id, t.books[1].id, () => {},
      { config: { downloadsUrl: origin }, settings: { endpoint: 'https://account.r2.cloudflarestorage.com', bucket: 'books', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
        store: memoryStore().store, plan: { plan: t.plan, dir: t.dir }, fetcher, reportDir: path.join(t.root, 'reports') });
    assert.equal(single.verified, 1);
    await readFile(path.join(t.root, 'reports', `${t.plan.id}-${t.books[1].id}-upload.json`), 'utf8');
  } finally { await t.cleanup(); }
});

test('executeR2 pilot gate stops the batch when the first public GET fails', async () => {
  const t = await workflowFixture(4);
  try {
    const { store } = memoryStore(); let reads = 0;
    const fetcher = (async () => { reads++; return new Response('missing', { status: 404 }); }) as typeof fetch;
    const result: any = await (await import('../tools/r2/workflow.ts')).executeR2(t.root, 'upload', t.plan.id, undefined, () => {},
      { config: { downloadsUrl: origin }, settings: { endpoint: 'https://account.r2.cloudflarestorage.com', bucket: 'books', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
        store, plan: { plan: t.plan, dir: t.dir }, fetcher, reportDir: path.join(t.root, 'reports') });
    assert.equal(result.status, 'failed'); assert.equal(result.verified, 0);
    assert.equal(reads, 1, 'other books must not be attempted after the pilot fails');
    assert.equal(result.failures[0].id, t.books[0].id);
    assert.equal(result.failures[0].code, 'r2.transfer');
  } finally { await t.cleanup(); }
});

test('executeR2 records a report-write failure without aborting the batch', async () => {
  const t = await workflowFixture(2);
  try {
    const reportDir = path.join(t.root, 'reports');
    await mkdir(path.join(reportDir, `${t.plan.id}-upload.json.tmp`), { recursive: true });
    const result: any = await (await import('../tools/r2/workflow.ts')).executeR2(t.root, 'upload', t.plan.id, undefined, () => {},
      { config: { downloadsUrl: origin }, settings: { endpoint: 'https://account.r2.cloudflarestorage.com', bucket: 'books', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
        store: memoryStore().store, plan: { plan: t.plan, dir: t.dir },
        fetcher: okFetcher(t.books[0], Buffer.from('unused')), reportDir });
    assert.equal(result.status, 'failed');
    assert.ok(result.failures.some((item: { id: string; code?: string }) => item.id === 'report' && item.code === 'r2.unknown'));
  } finally { await t.cleanup(); }
});

test('executeR2 reports failure when only the final checkpoint fails and keeps verified upload facts', async () => {
  const t = await workflowFixture(1);
  try {
    const reportDir = path.join(t.root, 'reports');
    let writes = 0;
    const result: any = await (await import('../tools/r2/workflow.ts')).executeR2(t.root, 'upload', t.plan.id, undefined, () => {},
      { config: { downloadsUrl: origin }, settings: { endpoint: 'https://account.r2.cloudflarestorage.com', bucket: 'books', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
        store: memoryStore().store, plan: { plan: t.plan, dir: t.dir },
        fetcher: okFetcher(t.books[0], await readFile(path.join(t.dir, 'inputs', `${t.books[0].id}.epub`))), reportDir,
        writeReport: async (reportPath, value) => {
          writes++;
          if (writes === 3) throw new Error('disk full');
          await writeFile(reportPath, value, 'utf8');
        } });
    assert.equal(writes, 3, 'initial, per-book, and final checkpoint');
    assert.equal(result.status, 'failed');
    assert.equal(result.verified, 1);
    assert.equal(result.uploaded, 1);
    assert.ok(result.failures.some((item: { id: string }) => item.id === 'report'));
    const persisted = JSON.parse(await readFile(path.join(reportDir, `${t.plan.id}-upload.json`), 'utf8'));
    assert.equal(persisted.verified.length, 1, 'the earlier durable checkpoint retains the remote upload fact');
    assert.equal(persisted.verified[0].id, t.books[0].id);
  } finally { await t.cleanup(); }
});

test('executeR2 refuses to run while another live process holds the bucket lock', async () => {
  const t = await workflowFixture(1);
  try {
    const reportDir = path.join(t.root, 'reports'); await mkdir(reportDir, { recursive: true });
    await writeFile(path.join(reportDir, 'books.lock'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    await assert.rejects((await import('../tools/r2/workflow.ts')).executeR2(t.root, 'upload', t.plan.id, undefined, () => {},
      { config: { downloadsUrl: origin }, settings: { endpoint: 'https://account.r2.cloudflarestorage.com', bucket: 'books', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
        store: memoryStore().store, plan: { plan: t.plan, dir: t.dir }, fetcher: okFetcher(t.books[0], Buffer.from('x')), reportDir }),
      /正在被更新/u);
  } finally { await t.cleanup(); }
});
