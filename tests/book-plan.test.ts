import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readPlan } from '../tools/book/plan.ts';
const planId = 'p-00000000-0000-4000-8000-000000000000';
test('shared plan reader rejects invalid book ids before deriving input paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'book-plan-'));
  try {
    const dir = path.join(root, '.local', 'plans', planId);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify({ schemaVersion: 1, id: planId, status: 'prepared', createdAt: new Date().toISOString(), baseFingerprint: 'a'.repeat(64), reviewHash: 'b'.repeat(64), inventory: {}, books: [{ id: '../escape' }], changes: [{ id: '../escape', operation: 'add', warnings: [] }] }));
    await assert.rejects(readPlan(root, planId), /书目核心字段无效|计划格式/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('shared plan reader keeps invalid plan id exit code compatible', async () => {
  await assert.rejects(readPlan(os.tmpdir(), 'invalid'), error => (error as { exitCode?: number }).exitCode === 2);
});

test('readPlanStatus reports a categories-less legacy plan as stale without accepting it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'book-plan-legacy-'));
  try {
    const dir = path.join(root, '.local', 'plans', planId); await mkdir(dir, { recursive: true });
    const legacyBook = { schemaVersion: 1, id: 'legacy-book', title: '旧书', authors: [], description: '', subjects: [], cover: null,
      edition: { kind: 'transcription', model: null }, file: { sha256: 'c'.repeat(64), bytes: 10, filename: 'legacy.epub' },
      downloads: { r2Key: `books/legacy-book/${'c'.repeat(64)}.epub`, r2Url: null, mirrors: {} }, publishedAt: null, updatedAt: null };
    const plan = { schemaVersion: 1, id: planId, status: 'prepared', createdAt: new Date().toISOString(), baseFingerprint: 'a'.repeat(64),
      reviewHash: 'b'.repeat(64), inventory: { 'site/catalog/books/legacy-book.json': 'd'.repeat(64) },
      books: [legacyBook], changes: [{ id: 'legacy-book', operation: 'add', warnings: ['旧提示'] }] };
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify(plan));
    const { readPlanStatus } = await import('../tools/book/plan.ts');
    const status = await readPlanStatus(root, planId);
    assert.equal(status.kind, 'legacy-stale');
    if (status.kind === 'legacy-stale') { assert.equal(status.bookCount, 1); assert.match(status.reason, /categories/u); }
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify({ ...plan, books: [{ ...legacyBook, categories: ['not-a-category'] }] }));
    await assert.rejects(readPlanStatus(root, planId), /核心字段/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});
