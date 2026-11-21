import type { APIRoute } from 'astro';
import { loadBooks } from '../lib/books';

const truncate = (value: string, limit: number) => Array.from(value).slice(0, limit).join('');

export const GET: APIRoute = async () => {
  const books = await loadBooks();
  return new Response(JSON.stringify(books.map(({ id, title, authors, description, subjects, categories, publishedAt }) =>
    ({ id, title, authors, description: truncate(description, 500), subjects, categories, publishedAt }))),
  { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
};
