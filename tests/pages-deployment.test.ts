import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { deploymentDecision, withProjectLock, matchingDeployments, type RemoteDeployment } from '../tools/pages/deployment.ts';
import type { Release } from '../tools/pages/release.ts';

test('同一项目互斥发布，失败后释放锁', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pages-lock-'));
  try {
    await withProjectLock(root, 'library', async () => {
      await assert.rejects(withProjectLock(root, 'library', async () => {}), /锁定/u);
      await withProjectLock(root, 'another-library', async () => {});
    });
    await assert.rejects(withProjectLock(root, 'library', async () => { throw new Error('模拟失败'); }), /模拟失败/u);
    await withProjectLock(root, 'library', async () => {});
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('成功部署不重复提交；进行中和未知状态停止；确认失败才允许显式重试', () => {
  const remote: RemoteDeployment = { id: 'deployment', branch: 'main', message: 'Publish release', status: 'success', url: 'https://example.com' };
  assert.equal(deploymentDecision(null, [], false), 'deploy');
  assert.equal(deploymentDecision(null, [remote], true), 'verify');
  assert.equal(deploymentDecision({ status: 'published' }, [], false), 'verify');
  for (const status of ['active', 'queued', 'unknown']) {
    assert.throws(() => deploymentDecision(null, [{ ...remote, status }], true), /进行或状态未知/u);
  }
  assert.throws(() => deploymentDecision({ status: 'uncertain' }, [], true), /禁止盲目重试/u);
  assert.throws(() => deploymentDecision(null, [{ ...remote, status: 'failure' }], false), /显式重试/u);
  assert.equal(deploymentDecision({ status: 'uncertain' }, [{ ...remote, status: 'failure' }], true), 'deploy');
  assert.equal(matchingDeployments({ id: 'release', branch: 'main' } as Release,
    [remote, { ...remote, branch: 'other' }, { ...remote, message: 'Other release' }]).length, 1);
});

test('remoteDeployments paginates and retries a 429 rate limit before continuing', async () => {
  const { remoteDeployments } = await import('../tools/pages/deployment.ts');
  const firstPage = Array.from({ length: 25 }, (_, index) => ({ id: `d-${index}`, url: `https://example.com/${index}`, latest_stage: { status: 'success' },
    deployment_trigger: { metadata: { branch: 'main', commit_message: `Publish r-${index}` } } }));
  const secondPage = [{ id: 'd-25', url: 'https://example.com/25', latest_stage: { status: 'failure' },
    deployment_trigger: { metadata: { branch: 'main', commit_message: 'Publish r-25' } } }];
  let calls = 0;
  const fetcher = (async (input: URL | RequestInfo) => {
    calls++;
    const page = new URL(String(input)).searchParams.get('page');
    if (calls === 1) return new Response(JSON.stringify({ success: false, errors: [{ code: 10000 }] }), { status: 429 });
    return new Response(JSON.stringify({ success: true, result: page === '1' ? firstPage : secondPage }), { status: 200 });
  }) as typeof fetch;
  const records = await remoteDeployments(process.cwd(), 'a'.repeat(32), 'library', { token: 'test-token', fetcher });
  assert.equal(records.length, 26);
  assert.equal(records[0].id, 'd-0'); assert.equal(records.at(-1)?.status, 'failure');
  assert.equal(calls, 3, '429 is retried, then both pages are read');
});
