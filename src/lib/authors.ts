import type { Book } from './book';
import { compareByUploadDate } from './search';
import { authorPath } from './paths';

export interface AuthorRegistryEntry { id?: string; name: string; aliases?: string[] }
export interface AuthorRegistry { schemaVersion: 1; authors: AuthorRegistryEntry[] }

export interface AuthorGroup {
  id: string;
  name: string;
  aliases: string[];
  namesInUse: string[];
  books: Book[];
  kindCounts: { 'ai-translation': number; transcription: number };
  path: string;
}

export const normalizeAuthorName = (value: string) => value.normalize('NFC').trim();

const CHARACTER_MAP: Record<string, string> = { ø: 'o', ß: 'ss', æ: 'ae', œ: 'oe', ł: 'l', đ: 'd' };

/**
 * Stable author ID: ASCII slug of the name. Names that do not decompose to ASCII
 * (most Chinese names) keep the normalized original so the URL stays readable.
 */
const ID_FORBIDDEN = /[/\\?#%\u0000-\u001f]/u;

export function authorSlug(value: string): string {
  const normalized = normalizeAuthorName(value);
  const slug = normalized
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLocaleLowerCase('en')
    .replace(/[øßæœłđ]/gu, character => CHARACTER_MAP[character] ?? character)
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  if (slug) return slug;
  const fallback = normalized.replace(/[/\\?#%\u0000-\u001f]/gu, '-').replace(/^-+|-+$/gu, '');
  if (!fallback || fallback === '.' || fallback === '..') fail(`作者署名无法生成合法页面路径：${normalized}`);
  return fallback;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function fail(message: string): never {
  throw new Error(message);
}

/** Validate `catalog/authors.json` before it can steer author-page merging. */
export function validateAuthorRegistry(value: unknown): asserts value is AuthorRegistry {
  if (!isRecord(value)) fail('作者登记表必须是对象');
  if (value.schemaVersion !== 1) fail('作者登记表 schemaVersion 必须为 1');
  if (!Array.isArray(value.authors)) fail('作者登记表 authors 必须是数组');

  const ids = new Set<string>();
  const names = new Map<string, string>();
  value.authors.forEach((raw, index) => {
    const where = `作者登记表第 ${index + 1} 项`;
    if (!isRecord(raw)) fail(`${where}必须是对象`);
    if (raw.id !== undefined) {
      if (typeof raw.id !== 'string') fail(`${where}的 id 必须是字符串`);
      if (raw.id.length === 0 || raw.id.length > 80) fail(`${where}的 id 长度必须为 1–80`);
      if (raw.id === '.' || raw.id === '..') fail(`${where}的 id 不能是 . 或 ..`);
      if (ID_FORBIDDEN.test(raw.id)) fail(`${where}的 id 不能包含 / \\ ? # %`);
      if (ids.has(raw.id)) fail(`${where}的 id 与其它条目重复：${raw.id}`);
      ids.add(raw.id);
    }
    if (typeof raw.name !== 'string' || normalizeAuthorName(raw.name) === '') fail(`${where}的 name 不能为空`);
    const name = normalizeAuthorName(raw.name);
    if (names.has(name)) fail(`${where}的 name 与其它署名冲突：${name}`);
    names.set(name, where);
    if (raw.aliases === undefined) return;
    if (!Array.isArray(raw.aliases)) fail(`${where}的 aliases 必须是数组`);
    for (const alias of raw.aliases) {
      if (typeof alias !== 'string' || normalizeAuthorName(alias) === '') fail(`${where}的 aliases 不能包含空值`);
      const normalized = normalizeAuthorName(alias);
      if (normalized === name) fail(`${where}的别名不能与自身 name 相同：${normalized}`);
      if (names.has(normalized)) fail(`${where}的别名与其它署名冲突：${normalized}`);
      names.set(normalized, where);
    }
  });
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

interface ResolvedEntry { id: string; name: string; aliases: string[] }

/**
 * Merge every book author into one group per person. Registered names/aliases are
 * authoritative; other names fall back to their slug, so script variants that slug
 * identically (e.g. Žižek/Zizek) still land on one page.
 */
export function buildAuthors(books: Book[], registry: AuthorRegistry): AuthorGroup[] {
  validateAuthorRegistry(registry);

  const entries = new Map<string, ResolvedEntry>();
  const byName = new Map<string, string>();
  for (const entry of registry.authors) {
    const id = entry.id ?? authorSlug(entry.name);
    if (entries.has(id)) fail(`作者登记表中 ID 重复：${id}`);
    const name = normalizeAuthorName(entry.name);
    const aliases = (entry.aliases ?? []).map(normalizeAuthorName);
    entries.set(id, { id, name, aliases });
    for (const value of [name, ...aliases]) byName.set(value, id);
  }

  const groups = new Map<string, AuthorGroup>();
  for (const book of books) {
    for (const rawName of book.authors) {
      const name = normalizeAuthorName(rawName);
      if (!name) continue;
      let id = byName.get(name);
      if (id === undefined) {
        id = authorSlug(name);
        const registered = entries.get(id);
        if (registered && registered.name !== name && !registered.aliases.includes(name)) {
          fail(`作者“${name}”的 ID ${id} 与登记表条目冲突，请在 catalog/authors.json 中登记或调整 id`);
        }
      }
      let group = groups.get(id);
      if (!group) {
        const entry = entries.get(id);
        group = {
          id,
          name: entry?.name ?? name,
          aliases: entry ? [...entry.aliases] : [],
          namesInUse: [],
          books: [],
          kindCounts: { 'ai-translation': 0, transcription: 0 },
          path: authorPath(id),
        };
        groups.set(id, group);
      }
      if (!group.namesInUse.includes(name)) group.namesInUse.push(name);
      if (!group.books.some(item => item.id === book.id)) group.books.push(book);
    }
  }

  const result: AuthorGroup[] = [];
  for (const group of groups.values()) {
    group.books.sort(compareByUploadDate);
    group.namesInUse = uniqueSorted(group.namesInUse);
    group.aliases = uniqueSorted([...group.aliases, ...group.namesInUse].filter(alias => alias !== group.name));
    group.kindCounts = {
      'ai-translation': group.books.filter(book => book.edition.kind === 'ai-translation').length,
      transcription: group.books.filter(book => book.edition.kind === 'transcription').length,
    };
    if (group.books.length > 0) result.push(group);
  }
  return result.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
}

/** Map every name and alias back to its group so detail pages can link book bylines. */
export function indexAuthors(authors: AuthorGroup[]): Map<string, AuthorGroup> {
  const index = new Map<string, AuthorGroup>();
  for (const author of authors) {
    for (const name of [author.name, ...author.aliases]) index.set(normalizeAuthorName(name), author);
  }
  return index;
}
