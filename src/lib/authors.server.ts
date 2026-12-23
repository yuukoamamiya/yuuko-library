import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadBooks } from './books';
import { buildAuthors, validateAuthorRegistry, type AuthorGroup, type AuthorRegistry } from './authors';

const EMPTY_REGISTRY: AuthorRegistry = { schemaVersion: 1, authors: [] };
const INVALID = 'catalog/authors.json 格式无效';

export async function readRegistry(root: string): Promise<AuthorRegistry> {
  let text: string;
  try {
    text = await readFile(path.join(root, 'catalog/authors.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_REGISTRY;
    throw new Error(INVALID);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(INVALID);
  }
  try {
    validateAuthorRegistry(value);
  } catch (error) {
    throw new Error(`${INVALID}：${(error as Error).message}`);
  }
  return value;
}

function cached<T>(cache: Map<string, Promise<T>>, root: string, load: () => Promise<T>): Promise<T> {
  let pending = cache.get(root);
  if (!pending) {
    pending = load();
    cache.set(root, pending);
    pending.catch(() => { if (cache.get(root) === pending) cache.delete(root); });
  }
  return pending;
}

const registryCache = new Map<string, Promise<AuthorRegistry>>();
const authorsCache = new Map<string, Promise<AuthorGroup[]>>();

const siteRoot = () => process.env.BOOK_SITE_ROOT ?? process.cwd();

export function loadAuthorRegistry(): Promise<AuthorRegistry> {
  const root = siteRoot();
  return cached(registryCache, root, () => readRegistry(root));
}

export function loadAuthors(): Promise<AuthorGroup[]> {
  const root = siteRoot();
  return cached(authorsCache, root, async () => buildAuthors(await loadBooks(), await loadAuthorRegistry()));
}
