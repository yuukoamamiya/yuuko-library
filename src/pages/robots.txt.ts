import type { APIRoute } from 'astro';
import { SITE_URL } from '../lib/site';

/** AI crawlers that may index the catalog; each needs its own group with the same rules. */
const AGENTS = [
  '*',
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-User',
  'Claude-SearchBot',
  'PerplexityBot',
  'Google-Extended',
  'Applebot-Extended',
  'CCBot',
];

export const GET: APIRoute = () => {
  const groups = AGENTS.flatMap(agent => [
    `User-agent: ${agent}`,
    'Allow: /',
    'Disallow: /release.json',
    'Disallow: /search-index.json',
    '',
  ]);
  const body = [...groups, `Sitemap: ${SITE_URL}/sitemap-index.xml`, ''].join('\n');
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
