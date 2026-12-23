import { isIsbn13 } from './isbn';

export interface SearchEntry {
  id: string;
  title: string;
  authors: string[];
  authorAliases?: string[];
  description: string;
  subjects: string[];
  categories: string[];
  publishedAt?: string | null;
}

/** An entry with a precomputed normalized haystack, prepared once before filtering. */
export interface IndexedEntry extends SearchEntry {
  haystack: string;
  normalizedSubjects?: Set<string>;
}

export interface PreparedQuery {
  words: string[];
}

export function compareByUploadDate(a: Pick<SearchEntry, 'id' | 'title' | 'publishedAt'>,
  b: Pick<SearchEntry, 'id' | 'title' | 'publishedAt'>): number {
  return (b.publishedAt ?? '').localeCompare(a.publishedAt ?? '')
    || a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id);
}

export const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase('en');

export function normalizeQuery(query: string): PreparedQuery {
  const normalized = normalize(query).replace(/(?<![\p{L}\p{N}])\d(?:[\p{Pd}\s]*\d){12}(?![\p{L}\p{N}])/gu, value => {
    const isbn = value.replace(/[\p{Pd}\s]/gu, '');
    return isIsbn13(isbn) ? isbn : value;
  });
  return { words: normalized.trim().split(/\s+/u).filter(Boolean) };
}

export function buildHaystack(entry: SearchEntry): string {
  const isbn = isIsbn13(entry.id) ? entry.id : '';
  return normalize([entry.title, ...entry.authors, ...(entry.authorAliases ?? []), entry.description, ...entry.subjects, isbn].join(' '));
}

export function indexEntry(entry: SearchEntry): IndexedEntry {
  return {
    ...entry,
    haystack: buildHaystack(entry),
    normalizedSubjects: new Set(entry.subjects.map(normalize)),
  };
}

export function matches(entry: SearchEntry & { haystack?: string; normalizedSubjects?: Set<string> }, query: string | PreparedQuery,
  subject = '', category = ''): boolean {
  if (category && !entry.categories.includes(category)) return false;
  if (subject) {
    const targetSubject = normalize(subject);
    const hasSubject = entry.normalizedSubjects
      ? entry.normalizedSubjects.has(targetSubject)
      : entry.subjects.some(item => normalize(item) === targetSubject);
    if (!hasSubject) return false;
  }
  const haystack = entry.haystack ?? buildHaystack(entry);
  const words = typeof query === 'string' ? normalizeQuery(query).words : query.words;
  return words.every(word => haystack.includes(word));
}
