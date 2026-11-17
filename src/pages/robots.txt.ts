import type { APIRoute } from 'astro';
import config from '../../site.config.json';

export const GET: APIRoute = () => {
  const base = config.siteUrl.replace(/\/+$/u, '');
  const body = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /release.json',
    'Disallow: /search-index.json',
    '',
    `Sitemap: ${base}/sitemap-index.xml`,
    '',
  ].join('\n');
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
