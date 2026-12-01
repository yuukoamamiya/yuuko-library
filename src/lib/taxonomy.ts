import type { Book } from './book';
import { compareByUploadDate } from './search';
import { tagPath } from './paths';

/** Tags below this book count keep filtering on the shelf instead of getting their own page. */
export const TAG_PAGE_MIN_BOOKS = 2;

export interface TagEntry { tag: string; books: Book[]; path: string }

export function buildTags(books: Book[]): TagEntry[] {
  const groups = new Map<string, Book[]>();
  for (const book of books) {
    for (const tag of new Set(book.subjects)) {
      const group = groups.get(tag);
      if (group) group.push(book);
      else groups.set(tag, [book]);
    }
  }
  return [...groups.entries()]
    .map(([tag, grouped]) => ({ tag, books: [...grouped].sort(compareByUploadDate), path: tagPath(tag) }))
    .sort((a, b) => a.tag.localeCompare(b.tag, 'zh-CN'));
}

/** Only tags carried by at least {@link TAG_PAGE_MIN_BOOKS} books are worth a static page. */
export const tagPages = (books: Book[]) => buildTags(books).filter(entry => entry.books.length >= TAG_PAGE_MIN_BOOKS);

export const tagPageSet = (books: Book[]) => new Set(tagPages(books).map(entry => entry.tag));
