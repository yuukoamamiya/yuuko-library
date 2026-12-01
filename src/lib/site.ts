import config from '../../site.config.json';

/** Accept only an https origin; reject credentials, paths, queries and fragments. */
function normalizeSiteUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('siteUrl 配置缺失');
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error('siteUrl 配置不是有效 URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || (url.pathname !== '/' && url.pathname !== '')) throw new Error('siteUrl 必须是 https 站点根地址');
  return url.origin;
}

export const SITE_TITLE = config.title;
export const SITE_NOTICE = config.description;
export const SITE_SUMMARY = '雨宫优子图书馆收录哲学、政治经济学、历史等方向的 EPUB 电子书，提供书目信息与下载。';
export const SITE_URL = normalizeSiteUrl(config.siteUrl);
