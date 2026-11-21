import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { replaceFileAtomically } from '../tools/atomic.ts';

async function fixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'atomic-'));
  const source = path.join(dir, 'source.tmp'); const target = path.join(dir, 'target.json');
  await writeFile(source, 'new'); await writeFile(target, 'old');
  return { dir, source, target, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}
const locked = (code: string) => { const error = new Error('locked') as NodeJS.ErrnoException; error.code = code; return error; };

test('EPERM retries with exponential backoff and jitter, then succeeds', async () => {
  const t = await fixture();
  try {
    let attempts = 0; const waits: number[] = [];
    await replaceFileAtomically(t.source, t.target, async (from, to) => {
      attempts++;
      if (attempts < 4) throw locked('EPERM');
      await rename(from, to);
    }, async milliseconds => { waits.push(milliseconds); }, 10, 150, () => 0.5);
    assert.equal(attempts, 4);
    // 150, 300, 600 base plus floor(0.5 * 51) = 25 ms jitter.
    assert.deepEqual(waits, [175, 325, 625]);
    assert.equal(await readFile(t.target, 'utf8'), 'new');
  } finally { await t.cleanup(); }
});

test('exhausted retries throw the original error and preserve both files', async () => {
  const t = await fixture();
  try {
    let attempts = 0;
    await assert.rejects(replaceFileAtomically(t.source, t.target, async () => { attempts++; throw locked('EBUSY'); },
      async () => {}, 3, 1, () => 0), { code: 'EBUSY' });
    assert.equal(attempts, 3);
    assert.equal(await readFile(t.source, 'utf8'), 'new');
    assert.equal(await readFile(t.target, 'utf8'), 'old');
  } finally { await t.cleanup(); }
});

test('non-transient rename errors throw immediately without waiting', async () => {
  const t = await fixture();
  try {
    let attempts = 0; let waits = 0;
    await assert.rejects(replaceFileAtomically(t.source, t.target, async () => { attempts++; throw locked('ENOENT'); },
      async () => { waits++; }, 10, 150, () => 0), { code: 'ENOENT' });
    assert.equal(attempts, 1); assert.equal(waits, 0);
  } finally { await t.cleanup(); }
});
