import type { APIRoute } from 'astro';
import { loadBooks } from '../lib/books';
import { loadAuthors } from '../lib/authors.server';
import { tagPages } from '../lib/taxonomy';
import { CATEGORIES } from '../lib/categories';
import { buildLlmsTxt } from '../lib/llms';
import { SITE_SUMMARY, SITE_TITLE, SITE_URL } from '../lib/site';

export const GET: APIRoute = async () => {
  const books = await loadBooks();
  const authors = await loadAuthors();
  const body = buildLlmsTxt({
    siteUrl: SITE_URL,
    siteTitle: SITE_TITLE,
    siteSummary: SITE_SUMMARY,
    books,
    authors,
    tags: tagPages(books),
    categories: CATEGORIES,
  });
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
