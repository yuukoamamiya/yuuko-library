import { type Book } from '../../src/lib/books.ts';
import path from 'node:path';
import { unlink } from 'node:fs/promises';
import { assertIndex, canonical, digest, releaseDir, syncCatalog, type Release } from './release.ts';
import { projectStateDir, readOptional, withProjectLock, writeState } from './deployment.ts';
import { readPagesConfig } from './config.ts';
import { inspectPublishedPage } from '../published-page.ts';
import { ToolError } from '../errors.ts';
import { fetchWithRetry } from '../net.ts';
import { assertHttpsOrigin } from '../site-config.ts';

export function siteUrl(value: string): URL {
  try { return assertHttpsOrigin(value, '站点'); }
  catch (error) { throw new ToolError(`需要 HTTPS 站点根地址：${(error as Error).message}`, { code: 'pages.url' }); }
}
export async function verifyRelease(release: Release, url: URL, request: typeof fetch = fetch) {
  async function get(relative: string) {
    const target = new URL(relative, url);
    target.searchParams.set('verify', release.id);
    const response = await fetchWithRetry(target, {
      timeoutMs: 30000, redirect: 'error', fetcher: request, retries: 3, retryOn: [429, 500, 502, 503, 504],
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ToolError(`线上资源读取失败：${relative}`, { code: 'pages.verify' });
    }
    return response;
  }
  let marker: any;
  try { marker = await (await get('/release.json')).json(); }
  catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError('线上发布标记 JSON 解析失败', { code: 'pages.verify', cause: error });
  }
  if (marker.schemaVersion !== 2 || marker.releaseId !== release.id || marker.books !== release.catalog.length
    || marker.changedBooks !== release.books.length || marker.catalogDigest !== release.catalogDigest
    || canonical(marker.provenance) !== canonical(release.provenance)) throw new ToolError('线上发布标识或源码溯源不匹配', { code: 'pages.verify' });
  const html = await (await get('/')).text();
  if (!html.includes('雨宫优子图书馆') || inspectPublishedPage(html).preview) throw new ToolError('线上首页校验失败', { code: 'pages.verify' });
  const bytes = Buffer.from(await (await get('/search-index.json')).arrayBuffer());
  let index: Pick<Book, 'id'>[];
  try { index = JSON.parse(bytes.toString('utf8')) as Pick<Book, 'id'>[]; }
  catch (error) { throw new ToolError('线上检索索引 JSON 解析失败', { code: 'pages.verify', cause: error }); }
  assertIndex(release.catalog, index);
  if (digest(bytes) !== release.indexDigest) throw new ToolError('线上检索索引摘要不匹配', { code: 'pages.verify' });
  let cursor = 0;
  const workers = Math.min(6, release.catalog.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < release.catalog.length) {
      const book = release.catalog[cursor++];
      const page = await (await get(`/books/${book.id}/`)).text();
      const { preview, download } = inspectPublishedPage(page, book.downloads.r2Url);
      if (preview || !download) throw new ToolError(`线上详情或下载链接不匹配：${book.id}`, { code: 'pages.verify' });
    }
  }));
}

export async function verifyDeployment(root: string, release: Release, target: string, request: typeof fetch = fetch) {
  const url = siteUrl(target);
  const config = await readPagesConfig(root);
  const info = { releaseId: release.id, url: url.origin, books: release.catalog.length, changedBooks: release.books.length };
  if (url.origin !== siteUrl(config.siteUrl).origin) {
    await verifyRelease(release, url, request);
    return { ...info, status: 'verified-read-only', verifiedAt: new Date().toISOString(), localCatalogSynced: false,
      next: `仅完成只读验证。请在生产站点 ${config.siteUrl} 运行 verify 以同步正式书目。` };
  }
  return withProjectLock(root, release.project, async () => {
    await verifyRelease(release, url, request);
    await syncCatalog(root, release);
    const result = { ...info, status: 'published', verifiedAt: new Date().toISOString(), localCatalogSynced: true };
    await writeState(path.join(releaseDir(root, release.id), 'deployment.json'), result);
    const activeFile = path.join(projectStateDir(root, release.project), 'active.json');
    const active = await readOptional(activeFile);
    if (active?.releaseId === release.id) await unlink(activeFile);
    return result;
  });
}
