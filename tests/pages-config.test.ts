import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePagesConfig } from '../tools/pages/config.ts';
const base = { title: 'x', description: 'x', siteUrl: 'https://library.example.com', downloadsUrl: 'https://download.example.com', r2Bucket: 'books', r2Endpoint: 'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com', cloudflareAccountId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', pagesProject: 'library', cloudflareZone: 'example.com', productionBranch: 'main' };
test('Pages config reads an explicit Cloudflare account', () => assert.equal(validatePagesConfig(base).cloudflareAccountId, base.cloudflareAccountId));
test('Pages config has no R2 dependency', () => { const { siteUrl, cloudflareAccountId, pagesProject, cloudflareZone, productionBranch } = base; assert.equal(validatePagesConfig({ siteUrl, cloudflareAccountId, pagesProject, cloudflareZone, productionBranch }).pagesProject, 'library'); });
test('invalid Pages account config fails locally', () => assert.throws(() => validatePagesConfig({ ...base, cloudflareAccountId: '' }), /cloudflareAccountId/u));
test('site hostname must belong to configured zone', () => assert.throws(() => validatePagesConfig({ ...base, siteUrl: 'https://example.net' }), /siteUrl/u));

test('Cloudflare API adapter supports a mocked fetch without logging tokens', async () => { const { requestCloudflare } = await import('../tools/pages/cloudflare-api.ts'); let seen=''; const result = await requestCloudflare<{ ok: boolean }>('zones', 'secret-test', { fetcher: (async (_url, init) => { seen = String(init?.headers && (init.headers as Record<string,string>).Authorization); return new Response(JSON.stringify({ success: true, result: { ok: true } }), { status: 200 }); }) as typeof fetch }); assert.deepEqual(result, { ok: true }); assert.equal(seen, 'Bearer secret-test'); });

test('Cloudflare GET retries transient server errors', async () => {
  const { requestCloudflare } = await import('../tools/pages/cloudflare-api.ts'); let calls = 0;
  const fetcher = (async () => { calls++; return calls === 1
    ? new Response(JSON.stringify({ success: false, errors: [{ code: 1 }] }), { status: 500 })
    : new Response(JSON.stringify({ success: true, result: ['ok'] }), { status: 200 }); }) as typeof fetch;
  assert.deepEqual(await requestCloudflare('zones', 'secret-test', { fetcher }), ['ok']); assert.equal(calls, 2);
});

test('Cloudflare POST timeout and 5xx stop without retry and hide credentials', async () => {
  const { requestCloudflare } = await import('../tools/pages/cloudflare-api.ts');
  for (const fail of [async () => { throw new DOMException('secret-test', 'TimeoutError'); },
    async () => new Response(JSON.stringify({ success: false, errors: [{ code: 1 }] }), { status: 500 })]) {
    let calls = 0;
    await assert.rejects(requestCloudflare('zones', 'secret-test', { method: 'POST', payload: {}, fetcher: (async () => { calls++; return fail(); }) as typeof fetch }),
      (error: Error & { code?: string }) => { assert.equal(error.code, 'cloudflare.write.uncertain'); assert.match(error.message, /先查询远端状态/u); assert.doesNotMatch(error.message, /secret-test/u); return true; });
    assert.equal(calls, 1);
  }
});

test('Cloudflare malformed write response is uncertain while malformed GET stays a response error', async () => {
  const { requestCloudflare } = await import('../tools/pages/cloudflare-api.ts');
  const invalidJson = (async () => new Response('{invalid', { status: 200 })) as typeof fetch;
  await assert.rejects(requestCloudflare('zones', 'secret-test', { method: 'POST', fetcher: invalidJson }),
    (error: Error & { code?: string }) => { assert.equal(error.code, 'cloudflare.write.uncertain'); assert.match(error.message, /先查询远端状态/u); assert.doesNotMatch(error.message, /secret-test/u); return true; });
  await assert.rejects(requestCloudflare('zones', 'secret-test', { fetcher: invalidJson }),
    (error: Error & { code?: string }) => { assert.equal(error.code, 'cloudflare.response'); assert.doesNotMatch(error.message, /secret-test/u); return true; });
});

test('Pages config rejects non-string project fields before coercion', () => assert.throws(() => validatePagesConfig({ ...base, pagesProject: 123 }), /非空字符串/u));
