import { type Book } from '../../src/lib/books.ts';
import { assertIndex, canonical, digest, type Release } from './release.ts';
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
    if (!response.ok) throw new ToolError(`线上资源读取失败：${relative}`, { code: 'pages.verify' });
    return response;
  }
  const marker = await (await get('/release.json')).json();
  if (marker.schemaVersion !== 2 || marker.releaseId !== release.id || marker.books !== release.catalog.length
    || marker.changedBooks !== release.books.length || marker.catalogDigest !== release.catalogDigest
    || canonical(marker.provenance) !== canonical(release.provenance)) throw new ToolError('线上发布标识或源码溯源不匹配', { code: 'pages.verify' });
  const html = await (await get('/')).text();
  if (!html.includes('雨宫优子图书馆') || html.includes('本地预览 · 尚未发布')) throw new ToolError('线上首页校验失败', { code: 'pages.verify' });
  const bytes = Buffer.from(await (await get('/search-index.json')).arrayBuffer());
  const index = JSON.parse(bytes.toString('utf8')) as Pick<Book, 'id'>[];
  assertIndex(release.catalog, index);
  if (digest(bytes) !== release.indexDigest) throw new ToolError('线上检索索引摘要不匹配', { code: 'pages.verify' });
  for (const book of release.catalog) {
    const page = await (await get(`/books/${book.id}/`)).text();
    if (!book.downloads.r2Url || !page.includes(book.downloads.r2Url) || page.includes('noindex, nofollow')
      || !page.includes('class="download-button"')) throw new ToolError(`线上详情或下载链接不匹配：${book.id}`, { code: 'pages.verify' });
  }
}
