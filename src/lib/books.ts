import { readCatalogBooks } from './catalog.server';
import type { Book, DownloadMirror } from './book';
import { mirrorLabel, validateMirror } from './mirrors';

export { type Book, type DownloadMirror, type MirrorArchive } from './book';
export { editionLabel } from './edition';

export const subjectsOf = (book: Book) => book.subjects;
export const sizeLabel = (bytes: number) => bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export const compareByUpdated = (a: Book, b: Book) => (b.updatedAt ?? b.publishedAt ?? '').localeCompare(a.updatedAt ?? a.publishedAt ?? '')
  || a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id);

const warnedInvalidMirrors = new Set<string>();

/** Drop mirrors that no longer validate, copying only when something was actually removed. */
function renderBook(book: Book): Book {
  const dropped: string[] = [];
  const mirrors: Record<string, DownloadMirror> = {};
  for (const [provider, mirror] of Object.entries(book.downloads.mirrors)) {
    try { validateMirror(mirror, book.file.sha256); mirrors[provider] = mirror; }
    catch { dropped.push(provider); }
  }
  if (dropped.length === 0) return book;
  if (!warnedInvalidMirrors.has(book.id)) {
    warnedInvalidMirrors.add(book.id);
    console.warn(`书目 ${book.id} 的${dropped.map(mirrorLabel).join('、')}下载记录无效，页面暂不显示该下载链接。`);
  }
  return { ...book, downloads: { ...book.downloads, mirrors } };
}

async function loadUncached(root: string): Promise<Book[]> {
  return (await readCatalogBooks(root)).map(renderBook).sort(compareByUpdated);
}

const cache = new Map<string, Promise<Book[]>>();

export function loadBooks(): Promise<Book[]> {
  const root = process.env.BOOK_SITE_ROOT ?? process.cwd();
  let pending = cache.get(root);
  if (!pending) {
    pending = loadUncached(root);
    cache.set(root, pending);
    pending.catch(() => { if (cache.get(root) === pending) cache.delete(root); });
  }
  return pending;
}
