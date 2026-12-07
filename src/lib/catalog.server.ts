import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { BOOK_ID_RE, MAX_BOOK_ID, validateBookCore, type Book } from './book';

/** Node-only catalog IO shared by the site renderer and maintenance tools. */
export type CatalogRecord = { book: Book; bytes: Buffer };
export { MAX_BOOK_ID } from './book';

const idPattern = BOOK_ID_RE;
const READ_CONCURRENCY = 16;

async function requireDirectory(directory: string) {
  let info;
  try { info = await lstat(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`书目缺失：${directory}`);
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`书目路径不能是链接或非目录：${directory}`);
}

async function requireRegularFile(file: string) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`书目目标不能是链接或非普通文件：${file}`);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export async function ensureCatalogDirectory(root: string, create = false) {
  const catalog = path.join(root, 'catalog');
  const books = path.join(catalog, 'books');
  await requireDirectory(root);
  if (create) await mkdir(catalog, { recursive: true });
  await requireDirectory(catalog);
  if (create) await mkdir(books, { recursive: true });
  await requireDirectory(books);
  return books;
}

export async function assertCatalogTarget(root: string, id: string) {
  if (id.length > MAX_BOOK_ID || !idPattern.test(id)) throw new Error('书籍 ID 格式无效');
  const directory = await ensureCatalogDirectory(root, true);
  const file = path.join(directory, `${id}.json`);
  await requireRegularFile(file);
  return file;
}

function parseBook(bytes: Buffer, expectedId: string): Book {
  const value: unknown = JSON.parse(bytes.toString('utf8'));
  validateBookCore(value);
  if (value.id !== expectedId) throw new Error(`书目文件名与 ID 不一致：${expectedId}`);
  return value;
}

async function readBytes(file: string, expectedId: string): Promise<Buffer | null> {
  if (expectedId.length > MAX_BOOK_ID || !idPattern.test(expectedId)) throw new Error('书籍 ID 格式无效');
  await requireRegularFile(file);
  try { return await readFile(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function readCatalogNames(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
    .catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? [] : Promise.reject(error));
  // Keep symlinked/dir entries: readBytes rejects them instead of silently skipping catalog files.
  return entries.filter(entry => entry.name.endsWith('.json')).map(entry => entry.name).sort();
}

export async function readCatalogRecord(root: string, id: string): Promise<CatalogRecord | null> {
  const directory = await ensureCatalogDirectory(root);
  const bytes = await readBytes(path.join(directory, `${id}.json`), id);
  return bytes === null ? null : { book: parseBook(bytes, id), bytes };
}

export async function readCatalogRecords(root: string): Promise<CatalogRecord[]> {
  const directory = await ensureCatalogDirectory(root);
  const names = await readCatalogNames(directory);
  const records = await mapConcurrent(names, READ_CONCURRENCY, async (name) => {
    const id = name.slice(0, -5);
    if (id.length > MAX_BOOK_ID || !idPattern.test(id)) throw new Error(`书目文件名无效：${name}`);
    const bytes = await readBytes(path.join(directory, name), id);
    return bytes === null ? null : { book: parseBook(bytes, id), bytes };
  });
  return records.filter((record): record is CatalogRecord => record !== null);
}

/** Lightweight reader for rendering: parses each book without retaining the source bytes. */
export async function readCatalogBooks(root: string): Promise<Book[]> {
  const directory = await ensureCatalogDirectory(root);
  const names = await readCatalogNames(directory);
  const books = await mapConcurrent(names, READ_CONCURRENCY, async (name) => {
    const id = name.slice(0, -5);
    if (id.length > MAX_BOOK_ID || !idPattern.test(id)) throw new Error(`书目文件名无效：${name}`);
    const bytes = await readBytes(path.join(directory, name), id);
    return bytes === null ? null : parseBook(bytes, id);
  });
  return books.filter((book): book is Book => book !== null);
}
