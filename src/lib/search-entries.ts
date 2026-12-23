import { indexAuthors, normalizeAuthorName, type AuthorGroup } from './authors';
import type { Book } from './book';
import type { SearchEntry } from './search';
import { truncateText } from './seo';

export function buildSearchEntries(books: Book[], authors: AuthorGroup[]): SearchEntry[] {
  const authorIndex = indexAuthors(authors);
  return books.map(({ id, title, authors, description, subjects, categories, publishedAt }) => {
    const bylines = new Set(authors.map(normalizeAuthorName));
    const authorAliases = new Set<string>();
    for (const byline of bylines) {
      const group = authorIndex.get(byline);
      if (!group) continue;
      for (const name of [group.name, ...group.aliases]) {
        if (!bylines.has(name)) authorAliases.add(name);
      }
    }
    return {
      id, title, authors, authorAliases: [...authorAliases],
      description: truncateText(description, 500), subjects, categories, publishedAt,
    };
  });
}
