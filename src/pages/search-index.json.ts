import type { APIRoute } from 'astro';
import { loadAuthors } from '../lib/authors.server';
import { loadBooks } from '../lib/books';
import { buildSearchEntries } from '../lib/search-entries';

export const GET: APIRoute = async () => {
  const [books, authors] = await Promise.all([loadBooks(), loadAuthors()]);
  return new Response(JSON.stringify(buildSearchEntries(books, authors)),
    { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
};
