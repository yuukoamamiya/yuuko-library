import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withFileLock } from '../tools/locks.ts';

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'file-lock-'));
  const lock = path.join(root, 'resource.lock');
  return { lock, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('exclusive creation allows one concurrent owner and removes its lock afterward', async () => {
  const t = await fixture();
  try {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const first = withFileLock(t.lock, async () => { entered(); await gate; });
    await started;
    await assert.rejects(withFileLock(t.lock, async () => assert.fail('second owner must not run')), (error: any) => error.code === 'lock.held');
    release();
    await first;
    await assert.rejects(readFile(t.lock), { code: 'ENOENT' });
  } finally { await t.cleanup(); }
});

test('TTL never takes over a live process lock', async () => {
  const t = await fixture();
  try {
    await writeFile(t.lock, JSON.stringify({ pid: process.pid, startedAt: 'old', token: 'owner' }));
    const old = new Date(Date.now() - 60_000);
    await utimes(t.lock, old, old);
    await assert.rejects(withFileLock(t.lock, { ttlMs: 1 }, async () => assert.fail('live owner must not be replaced')),
      (error: any) => error.code === 'lock.held');
    assert.equal(JSON.parse(await readFile(t.lock, 'utf8')).token, 'owner');
  } finally { await t.cleanup(); }
});

test('an empty initialization lock is treated as unknown and preserved', async () => {
  const t = await fixture();
  try {
    await writeFile(t.lock, '');
    await assert.rejects(withFileLock(t.lock, async () => assert.fail('unknown lock must not be replaced')),
      (error: any) => error.code === 'lock.held');
    assert.equal(await readFile(t.lock, 'utf8'), '');
  } finally { await t.cleanup(); }
});

test('release leaves a lock record with a different owner token untouched', async () => {
  const t = await fixture();
  try {
    await withFileLock(t.lock, async () => {
      await writeFile(t.lock, JSON.stringify({ pid: process.pid, startedAt: 'replacement', token: 'replacement' }));
    });
    assert.equal(JSON.parse(await readFile(t.lock, 'utf8')).token, 'replacement');
  } finally { await t.cleanup(); }
});

test('a dead-owner lock is reported for manual inspection rather than removed', async () => {
  const t = await fixture();
  try {
    await writeFile(t.lock, JSON.stringify({ pid: 2_147_483_647, startedAt: 'old', token: 'dead' }));
    await assert.rejects(withFileLock(t.lock, async () => assert.fail('stale lock must not be reclaimed')), (error: any) => error.code === 'lock.stale');
    assert.equal(JSON.parse(await readFile(t.lock, 'utf8')).token, 'dead');
  } finally { await t.cleanup(); }
});
